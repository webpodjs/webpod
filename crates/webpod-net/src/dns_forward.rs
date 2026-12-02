//! The DNS records the gateway does not answer itself (SRV, TXT, MX, NS, CNAME, CAA,...),
//! forwarded to an upstream resolver over DNS over TCP (RFC 7766) through the pod's relay: one
//! connection per upstream, opened at the first query and closed after [`IDLE`] without one, its
//! queries pipelined (2-byte length prefixes, answered in any order, matched by id). A and AAAA
//! records never come from upstream: they are taken out of every answer (the program asks for the A
//! of a name next and gets its fake IP, so its connections stay routed by name). Answers are cached
//! by (name, type) for their TTL, at most [`MAX_TTL`] ([`MAX_NEGATIVE_TTL`] for no data),
//! [`CACHE_ENTRIES`] and [`CACHE_BYTES`] in all.
//!
//! Queries come from the guest (its UDP DNS, answered in [`DnsForwarder::take_guest_replies`]) and
//! from host processes ([`DnsForwarder::take_host_answers`]; [`node_result`] gives their records
//! as node's `dns.resolve*` does).

use std::collections::{HashMap, VecDeque};

use smoltcp::time::{Duration, Instant};

use crate::egress::{EgressError, EgressErrorKind, StreamId, Target};

pub(crate) const TYPE_A: u16 = 1;
pub(crate) const TYPE_NS: u16 = 2;
pub(crate) const TYPE_CNAME: u16 = 5;
pub(crate) const TYPE_SOA: u16 = 6;
pub(crate) const TYPE_PTR: u16 = 12;
pub(crate) const TYPE_MX: u16 = 15;
pub(crate) const TYPE_TXT: u16 = 16;
pub(crate) const TYPE_AAAA: u16 = 28;
pub(crate) const TYPE_SRV: u16 = 33;
pub(crate) const TYPE_NAPTR: u16 = 35;
pub(crate) const TYPE_OPT: u16 = 41;
pub(crate) const TYPE_TLSA: u16 = 52;
pub(crate) const TYPE_ANY: u16 = 255;
pub(crate) const TYPE_CAA: u16 = 257;
const CLASS_IN: u16 = 1;

const RCODE_SERVFAIL: u8 = 2;

/// A query unanswered after this fails (the guest gets SERVFAIL, a host process ETIMEOUT).
pub const QUERY_TIMEOUT: Duration = Duration::from_secs(5);
/// The upstream connection closes after this long without a query.
pub const IDLE: Duration = Duration::from_secs(30);
/// Queries in flight at once; more wait.
pub const MAX_IN_FLIGHT: usize = 64;
/// Questions waiting for room; more fail at once.
pub const MAX_WAITING: usize = 1024;
pub const MAX_TTL: u32 = 300;
pub const MAX_NEGATIVE_TTL: u32 = 60;
pub const CACHE_ENTRIES: usize = 512;
pub const CACHE_BYTES: usize = 256 * 1024;
/// After the relay stream failed, its queries go again this much later: the relay's client
/// reconnects after a backoff, of 1 s at first.
pub const RESEND_AFTER: Duration = Duration::from_millis(1100);
/// After the relay refused the upstream (its destination policy), queries fail at once for this
/// long.
const REFUSED_FOR: Duration = Duration::from_secs(30);

// ---- the wire format (RFC 1035), names decompressed on parse and written uncompressed ----

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RData {
    /// NS, CNAME, PTR.
    Name(String),
    Mx {
        preference: u16,
        exchange: String,
    },
    Srv {
        priority: u16,
        weight: u16,
        port: u16,
        target: String,
    },
    Soa {
        mname: String,
        rname: String,
        serial: u32,
        refresh: u32,
        retry: u32,
        expire: u32,
        minimum: u32,
    },
    Naptr {
        order: u16,
        preference: u16,
        flags: Vec<u8>,
        service: Vec<u8>,
        regexp: Vec<u8>,
        replacement: String,
    },
    /// Its character-strings.
    Txt(Vec<Vec<u8>>),
    Caa {
        flags: u8,
        tag: Vec<u8>,
        value: Vec<u8>,
    },
    Tlsa {
        usage: u8,
        selector: u8,
        mtype: u8,
        data: Vec<u8>,
    },
    /// Every other type (A, HINFO, HTTPS, ...), as it came.
    Raw(Vec<u8>),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Record {
    pub name: String,
    pub rtype: u16,
    pub class: u16,
    pub ttl: u32,
    pub data: RData,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Message {
    pub id: u16,
    pub flags: u16,
    pub question: Option<(String, u16, u16)>,
    pub answers: Vec<Record>,
    pub authority: Vec<Record>,
    pub additional: Vec<Record>,
}

impl Message {
    pub fn rcode(&self) -> u8 {
        (self.flags & 0x000f) as u8
    }
}

fn u16_at(m: &[u8], pos: usize) -> Option<u16> {
    Some(u16::from_be_bytes([*m.get(pos)?, *m.get(pos + 1)?]))
}

fn u32_at(m: &[u8], pos: usize) -> Option<u32> {
    Some(u32::from_be_bytes([
        *m.get(pos)?,
        *m.get(pos + 1)?,
        *m.get(pos + 2)?,
        *m.get(pos + 3)?,
    ]))
}

/// A name at pos (compression pointers followed, at most 128 hops): the name and the position after
/// it.
fn read_name(m: &[u8], mut pos: usize) -> Option<(String, usize)> {
    let mut labels: Vec<String> = Vec::new();
    let mut end = None;
    let mut hops = 0;
    // Its length in wire form (labels and their length bytes), at most 255.
    let mut length = 1;
    loop {
        let len = *m.get(pos)? as usize;
        if len & 0xc0 == 0xc0 {
            let to = ((len & 0x3f) << 8) | *m.get(pos + 1)? as usize;
            end.get_or_insert(pos + 2);
            hops += 1;
            if hops > 128 {
                return None;
            }
            pos = to;
            continue;
        }
        if len & 0xc0 != 0 {
            return None;
        }
        pos += 1;
        if len == 0 {
            break;
        }
        length += 1 + len;
        if length > 255 {
            return None;
        }
        labels.push(String::from_utf8_lossy(m.get(pos..pos + len)?).into_owned());
        pos += len;
    }
    Some((labels.join("."), end.unwrap_or(pos)))
}

fn write_name(out: &mut Vec<u8>, name: &str) {
    for label in name.split('.').filter(|l| !l.is_empty()) {
        let l = &label.as_bytes()[..label.len().min(63)];
        out.push(l.len() as u8);
        out.extend_from_slice(l);
    }
    out.push(0);
}

/// A character-string (a length byte, then that many bytes) at pos.
fn read_chars(m: &[u8], pos: usize) -> Option<(Vec<u8>, usize)> {
    let len = *m.get(pos)? as usize;
    Some((m.get(pos + 1..pos + 1 + len)?.to_vec(), pos + 1 + len))
}

fn write_chars(out: &mut Vec<u8>, s: &[u8]) {
    let s = &s[..s.len().min(255)];
    out.push(s.len() as u8);
    out.extend_from_slice(s);
}

fn read_rdata(m: &[u8], rtype: u16, start: usize, len: usize) -> Option<RData> {
    let end = start + len;
    let raw = m.get(start..end)?;
    let name_in = |pos: usize| -> Option<String> {
        read_name(m, pos).filter(|(_, p)| *p <= end).map(|(n, _)| n)
    };
    Some(match rtype {
        TYPE_NS | TYPE_CNAME | TYPE_PTR => RData::Name(name_in(start)?),
        TYPE_MX => RData::Mx {
            preference: u16_at(m, start)?,
            exchange: name_in(start + 2)?,
        },
        TYPE_SRV => RData::Srv {
            priority: u16_at(m, start)?,
            weight: u16_at(m, start + 2)?,
            port: u16_at(m, start + 4)?,
            target: name_in(start + 6)?,
        },
        TYPE_SOA => {
            let (mname, p) = read_name(m, start)?;
            let (rname, p) = read_name(m, p)?;
            if p + 20 > end {
                return None;
            }
            RData::Soa {
                mname,
                rname,
                serial: u32_at(m, p)?,
                refresh: u32_at(m, p + 4)?,
                retry: u32_at(m, p + 8)?,
                expire: u32_at(m, p + 12)?,
                minimum: u32_at(m, p + 16)?,
            }
        }
        TYPE_NAPTR => {
            let (flags, p) = read_chars(m, start + 4)?;
            let (service, p) = read_chars(m, p)?;
            let (regexp, p) = read_chars(m, p)?;
            RData::Naptr {
                order: u16_at(m, start)?,
                preference: u16_at(m, start + 2)?,
                flags,
                service,
                regexp,
                replacement: name_in(p)?,
            }
        }
        TYPE_TXT => {
            let mut strings = Vec::new();
            let mut p = start;
            while p < end {
                let (s, next) = read_chars(m, p).filter(|(_, n)| *n <= end)?;
                strings.push(s);
                p = next;
            }
            RData::Txt(strings)
        }
        TYPE_CAA => {
            let (tag, p) = read_chars(raw, 1)?;
            RData::Caa {
                flags: *raw.first()?,
                tag,
                value: raw.get(p..)?.to_vec(),
            }
        }
        TYPE_TLSA if raw.len() >= 3 => RData::Tlsa {
            usage: raw[0],
            selector: raw[1],
            mtype: raw[2],
            data: raw[3..].to_vec(),
        },
        _ => RData::Raw(raw.to_vec()),
    })
}

fn write_rdata(out: &mut Vec<u8>, data: &RData) {
    match data {
        RData::Name(n) => write_name(out, n),
        RData::Mx {
            preference,
            exchange,
        } => {
            out.extend_from_slice(&preference.to_be_bytes());
            write_name(out, exchange);
        }
        RData::Srv {
            priority,
            weight,
            port,
            target,
        } => {
            for v in [priority, weight, port] {
                out.extend_from_slice(&v.to_be_bytes());
            }
            write_name(out, target);
        }
        RData::Soa {
            mname,
            rname,
            serial,
            refresh,
            retry,
            expire,
            minimum,
        } => {
            write_name(out, mname);
            write_name(out, rname);
            for v in [serial, refresh, retry, expire, minimum] {
                out.extend_from_slice(&v.to_be_bytes());
            }
        }
        RData::Naptr {
            order,
            preference,
            flags,
            service,
            regexp,
            replacement,
        } => {
            out.extend_from_slice(&order.to_be_bytes());
            out.extend_from_slice(&preference.to_be_bytes());
            write_chars(out, flags);
            write_chars(out, service);
            write_chars(out, regexp);
            write_name(out, replacement);
        }
        RData::Txt(strings) => {
            for s in strings {
                write_chars(out, s);
            }
        }
        RData::Caa { flags, tag, value } => {
            out.push(*flags);
            write_chars(out, tag);
            out.extend_from_slice(value);
        }
        RData::Tlsa {
            usage,
            selector,
            mtype,
            data,
        } => {
            out.extend_from_slice(&[*usage, *selector, *mtype]);
            out.extend_from_slice(data);
        }
        RData::Raw(b) => out.extend_from_slice(b),
    }
}

fn read_records(m: &[u8], mut pos: usize, n: u16) -> Option<(Vec<Record>, usize)> {
    let mut out = Vec::new();
    for _ in 0..n {
        let (name, p) = read_name(m, pos)?;
        let rtype = u16_at(m, p)?;
        let class = u16_at(m, p + 2)?;
        let ttl = u32_at(m, p + 4)?;
        let len = u16_at(m, p + 8)? as usize;
        let data = read_rdata(m, rtype, p + 10, len)?;
        out.push(Record {
            name,
            rtype,
            class,
            ttl,
            data,
        });
        pos = p + 10 + len;
    }
    Some((out, pos))
}

/// Parses a whole message (one question at most).
pub fn parse(m: &[u8]) -> Option<Message> {
    let id = u16_at(m, 0)?;
    let flags = u16_at(m, 2)?;
    let (qd, an, ns, ar) = (u16_at(m, 4)?, u16_at(m, 6)?, u16_at(m, 8)?, u16_at(m, 10)?);
    if qd > 1 {
        return None;
    }
    let mut pos = 12;
    let mut question = None;
    if qd == 1 {
        let (name, p) = read_name(m, pos)?;
        question = Some((name, u16_at(m, p)?, u16_at(m, p + 2)?));
        pos = p + 4;
    }
    let (answers, pos) = read_records(m, pos, an)?;
    let (authority, pos) = read_records(m, pos, ns)?;
    let (additional, _) = read_records(m, pos, ar)?;
    Some(Message {
        id,
        flags,
        question,
        answers,
        authority,
        additional,
    })
}

fn write_record(out: &mut Vec<u8>, r: &Record, ttl_less: u32) {
    write_name(out, &r.name);
    out.extend_from_slice(&r.rtype.to_be_bytes());
    out.extend_from_slice(&r.class.to_be_bytes());
    // OPT's TTL is its extended flags, not a TTL.
    let ttl = if r.rtype == TYPE_OPT {
        r.ttl
    } else {
        r.ttl.saturating_sub(ttl_less)
    };
    out.extend_from_slice(&ttl.to_be_bytes());
    let at = out.len();
    out.extend_from_slice(&[0, 0]);
    write_rdata(out, &r.data);
    let len = (out.len() - at - 2) as u16;
    out[at..at + 2].copy_from_slice(&len.to_be_bytes());
}

/// The message in wire format, each TTL less ttl_less.
pub fn encode(msg: &Message, ttl_less: u32) -> Vec<u8> {
    let mut out = Vec::with_capacity(512);
    out.extend_from_slice(&msg.id.to_be_bytes());
    out.extend_from_slice(&msg.flags.to_be_bytes());
    for n in [
        msg.question.is_some() as usize,
        msg.answers.len(),
        msg.authority.len(),
        msg.additional.len(),
    ] {
        out.extend_from_slice(&(n as u16).to_be_bytes());
    }
    if let Some((name, qtype, qclass)) = &msg.question {
        write_name(&mut out, name);
        out.extend_from_slice(&qtype.to_be_bytes());
        out.extend_from_slice(&qclass.to_be_bytes());
    }
    for r in msg
        .answers
        .iter()
        .chain(&msg.authority)
        .chain(&msg.additional)
    {
        write_record(&mut out, r, ttl_less);
    }
    out
}

/// At most limit bytes: records left out from the end (additional, then authority, then answers),
/// TC set when an answer had to go (RFC 2181 9: missing additional records are no truncation).
pub fn encode_within(msg: &Message, ttl_less: u32, limit: usize) -> Vec<u8> {
    let mut m = msg.clone();
    loop {
        let out = encode(&m, ttl_less);
        if out.len() <= limit {
            return out;
        }
        if m.additional.pop().is_some() || m.authority.pop().is_some() {
            continue;
        }
        if m.answers.pop().is_none() {
            return out;
        }
        m.flags |= 0x0200;
    }
}

/// Takes A and AAAA out of every section (their addresses are the gateway's to give: fake IPs).
pub fn strip_addresses(msg: &mut Message) {
    let keep = |r: &Record| r.rtype != TYPE_A && r.rtype != TYPE_AAAA;
    msg.answers.retain(keep);
    msg.authority.retain(keep);
    msg.additional.retain(keep);
}

/// A query for (name, qtype) with this id (RD set), and an EDNS0 OPT record offering 4096 bytes.
pub fn query(id: u16, name: &str, qtype: u16) -> Vec<u8> {
    let msg = Message {
        id,
        flags: 0x0100,
        question: Some((name.to_string(), qtype, CLASS_IN)),
        additional: vec![Record {
            name: String::new(),
            rtype: TYPE_OPT,
            class: 4096,
            ttl: 0,
            data: RData::Raw(Vec::new()),
        }],
        ..Message::default()
    };
    encode(&msg, 0)
}

// ---- node's results (what c-ares's answers become in node: dns.resolveSrv's objects, ...) ----

/// A value of a node dns result.
#[derive(Clone, Debug, PartialEq)]
pub enum NodeValue {
    Str(String),
    Num(f64),
    /// An ArrayBuffer (TLSA's data).
    Bytes(Vec<u8>),
    List(Vec<NodeValue>),
    /// An object, its keys in order.
    Obj(Vec<(String, NodeValue)>),
}

fn text(s: &str) -> NodeValue {
    NodeValue::Str(s.to_string())
}

/// c-ares's strings as node makes them: a character per byte.
fn latin1(b: &[u8]) -> NodeValue {
    NodeValue::Str(b.iter().map(|&c| char::from(c)).collect())
}

fn num(n: impl Into<f64>) -> NodeValue {
    NodeValue::Num(n.into())
}

fn obj(fields: Vec<(&str, NodeValue)>) -> NodeValue {
    NodeValue::Obj(
        fields
            .into_iter()
            .map(|(k, v)| (k.to_string(), v))
            .collect(),
    )
}

/// A record as node's resolve<Type> has it; None for the types node has no result for (HINFO, ...).
fn node_record(r: &Record) -> Option<NodeValue> {
    Some(match &r.data {
        RData::Name(n) => text(n),
        RData::Mx {
            preference,
            exchange,
        } => obj(vec![
            ("exchange", text(exchange)),
            ("priority", num(*preference)),
        ]),
        RData::Srv {
            priority,
            weight,
            port,
            target,
        } => obj(vec![
            ("name", text(target)),
            ("port", num(*port)),
            ("priority", num(*priority)),
            ("weight", num(*weight)),
        ]),
        RData::Soa {
            mname,
            rname,
            serial,
            refresh,
            retry,
            expire,
            minimum,
        } => obj(vec![
            ("nsname", text(mname)),
            ("hostmaster", text(rname)),
            ("serial", num(*serial)),
            ("refresh", num(*refresh)),
            ("retry", num(*retry)),
            ("expire", num(*expire)),
            ("minttl", num(*minimum)),
        ]),
        RData::Naptr {
            order,
            preference,
            flags,
            service,
            regexp,
            replacement,
        } => obj(vec![
            ("flags", latin1(flags)),
            ("service", latin1(service)),
            ("regexp", latin1(regexp)),
            ("replacement", text(replacement)),
            ("order", num(*order)),
            ("preference", num(*preference)),
        ]),
        RData::Txt(strings) => NodeValue::List(strings.iter().map(|s| latin1(s)).collect()),
        RData::Caa { flags, tag, value } => {
            let NodeValue::Str(tag) = latin1(tag) else {
                unreachable!()
            };
            NodeValue::Obj(vec![("critical".into(), num(*flags)), (tag, latin1(value))])
        }
        RData::Tlsa {
            usage,
            selector,
            mtype,
            data,
        } => obj(vec![
            ("certUsage", num(*usage)),
            ("selector", num(*selector)),
            ("match", num(*mtype)),
            ("data", NodeValue::Bytes(data.clone())),
        ]),
        RData::Raw(_) => return None,
    })
}

/// Where the CNAME chain from name ends, as c-ares's hostent names it (else the last CNAME's
/// target).
fn canonical(name: &str, records: &[Record]) -> Option<String> {
    let target = |r: &Record| match &r.data {
        RData::Name(t) if r.rtype == TYPE_CNAME => Some(t.clone()),
        _ => None,
    };
    let mut at: Option<String> = None;
    for _ in 0..16 {
        let from = at.as_deref().unwrap_or(name);
        match records
            .iter()
            .filter(|r| r.rtype == TYPE_CNAME)
            .find(|r| r.name.eq_ignore_ascii_case(from))
            .and_then(target)
        {
            Some(t) => at = Some(t),
            None => break,
        }
    }
    at.or_else(|| records.iter().rev().find_map(target))
}

/// What node's resolve* gives for a host answer's records (qtype's; for ANY all of them):
/// resolveSoa an object, resolveCname the name the chain ends at, the others a list; resolveAny
/// objects with their type, in c-ares's order (A or CNAME, AAAA, MX, NS, TXT, SRV, PTR, NAPTR, SOA,
/// TLSA, CAA), the types node does not know left out.
pub fn node_result(name: &str, qtype: u16, records: &[Record]) -> NodeValue {
    match qtype {
        TYPE_SOA => records
            .iter()
            .filter(|r| r.rtype == TYPE_SOA)
            .find_map(node_record)
            .unwrap_or(NodeValue::List(Vec::new())),
        TYPE_CNAME => NodeValue::List(canonical(name, records).iter().map(|n| text(n)).collect()),
        TYPE_ANY => {
            let mut out = Vec::new();
            if let Some(n) = canonical(name, records) {
                out.push(obj(vec![("value", text(&n)), ("type", text("CNAME"))]));
            }
            // TLSA without its type, as node has it.
            let order = [
                (TYPE_MX, "MX"),
                (TYPE_NS, "NS"),
                (TYPE_TXT, "TXT"),
                (TYPE_SRV, "SRV"),
                (TYPE_PTR, "PTR"),
                (TYPE_NAPTR, "NAPTR"),
                (TYPE_SOA, "SOA"),
                (TYPE_TLSA, ""),
                (TYPE_CAA, "CAA"),
            ];
            for (t, label) in order {
                for v in records
                    .iter()
                    .filter(|r| r.rtype == t)
                    .filter_map(node_record)
                {
                    let v = match t {
                        TYPE_NS | TYPE_PTR => obj(vec![("value", v)]),
                        TYPE_TXT => obj(vec![("entries", v)]),
                        _ => v,
                    };
                    out.push(match v {
                        NodeValue::Obj(mut fields) if !label.is_empty() => {
                            fields.push(("type".into(), text(label)));
                            NodeValue::Obj(fields)
                        }
                        v => v,
                    });
                    if t == TYPE_SOA {
                        break;
                    }
                }
            }
            NodeValue::List(out)
        }
        _ => NodeValue::List(records.iter().filter_map(node_record).collect()),
    }
}

// ---- the forwarder ----

/// Who asked.
#[derive(Clone, Debug)]
pub enum Origin {
    /// The guest's UDP query: its id, flags and name (as it wrote it), the reply's address (opaque
    /// here: the stack's), the size it takes.
    Guest {
        id: u16,
        flags: u16,
        qname: String,
        reply_to: u64,
        limit: usize,
    },
    /// A host process's query (its id).
    Host(u64),
}

/// A host process's answer: the records of the type it asked for (every one for ANY), or c-ares's
/// error code.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HostAnswer {
    pub id: u64,
    /// The name asked for (lower case).
    pub name: String,
    pub qtype: u16,
    pub result: Result<Vec<Record>, &'static str>,
    /// Why, when it failed for a reason other than DNS's (the relay refused the upstream).
    pub reason: Option<String>,
}

/// What the stack must do for the forwarder.
#[derive(Debug, PartialEq, Eq)]
pub enum Command {
    Open(StreamId, Target),
    Send(StreamId, Vec<u8>),
    Close(StreamId),
}

#[derive(Clone)]
struct Cached {
    msg: Message,
    at: Instant,
    ttl: u32,
    bytes: usize,
    used: u64,
}

struct Pending {
    key: (String, u16),
    origins: Vec<Origin>,
    wire: Vec<u8>,
    deadline: Instant,
    retried: bool,
    /// When it goes again, after its stream failed.
    resend_at: Option<Instant>,
}

struct Conn {
    id: StreamId,
    rx: Vec<u8>,
}

pub struct DnsForwarder {
    upstream: Target,
    conn: Option<Conn>,
    in_flight: HashMap<u16, Pending>,
    by_key: HashMap<(String, u16), u16>,
    waiting: VecDeque<((String, u16), Vec<Origin>)>,
    cache: HashMap<(String, u16), Cached>,
    cache_bytes: usize,
    uses: u64,
    next_id: u16,
    last_query: Instant,
    refused: Option<(Instant, String)>,
    commands: Vec<Command>,
    guest_replies: Vec<(u64, Vec<u8>)>,
    host_answers: Vec<HostAnswer>,
}

fn key_of(name: &str, qtype: u16) -> (String, u16) {
    (name.trim_end_matches('.').to_ascii_lowercase(), qtype)
}

/// The cache's TTL for an answer: its records' least, at most MAX_TTL; for none, the SOA's minimum,
/// at most MAX_NEGATIVE_TTL.
fn ttl_of(msg: &Message) -> u32 {
    if msg.answers.is_empty() {
        let soa = msg.authority.iter().find_map(|r| match &r.data {
            RData::Soa { minimum, .. } => Some((*minimum).min(r.ttl)),
            _ => None,
        });
        return soa.unwrap_or(0).min(MAX_NEGATIVE_TTL);
    }
    msg.answers
        .iter()
        .map(|r| r.ttl)
        .min()
        .unwrap_or(0)
        .min(MAX_TTL)
}

fn host_error(rcode: u8) -> &'static str {
    match rcode {
        1 => "EFORMERR",
        2 => "ESERVFAIL",
        3 => "ENOTFOUND",
        4 => "ENOTIMP",
        5 => "EREFUSED",
        _ => "EBADRESP",
    }
}

impl DnsForwarder {
    pub fn new(upstream: Target) -> Self {
        Self {
            upstream,
            conn: None,
            in_flight: HashMap::new(),
            by_key: HashMap::new(),
            waiting: VecDeque::new(),
            cache: HashMap::new(),
            cache_bytes: 0,
            uses: 0,
            next_id: 0x5150,
            last_query: Instant::ZERO,
            refused: None,
            commands: Vec::new(),
            guest_replies: Vec::new(),
            host_answers: Vec::new(),
        }
    }

    pub fn upstream(&self) -> &Target {
        &self.upstream
    }

    /// Whether stream belongs to the forwarder.
    pub fn owns(&self, stream: StreamId) -> bool {
        self.conn.as_ref().is_some_and(|c| c.id == stream)
    }

    /// A query for (name, qtype). new_stream: an id for a new upstream connection, if one is
    /// needed.
    pub fn query(
        &mut self,
        now: Instant,
        name: &str,
        qtype: u16,
        origin: Origin,
        new_stream: &mut dyn FnMut() -> StreamId,
    ) {
        let key = key_of(name, qtype);
        if let Some(c) = self.cache.get_mut(&key) {
            let age = (now - c.at).secs() as u32;
            if age < c.ttl {
                self.uses += 1;
                c.used = self.uses;
                let msg = c.msg.clone();
                self.answer(&origin, &key, &msg, age);
                return;
            }
        }
        if let Some((at, why)) = &self.refused {
            if now < *at + REFUSED_FOR {
                let why = why.clone();
                self.fail(&origin, &key, "ESERVFAIL", Some(why));
                return;
            }
            self.refused = None;
        }
        self.last_query = now;
        if let Some(id) = self.by_key.get(&key) {
            if let Some(p) = self.in_flight.get_mut(id) {
                p.origins.push(origin);
                return;
            }
        }
        if self.in_flight.len() >= MAX_IN_FLIGHT {
            if let Some((_, origins)) = self.waiting.iter_mut().find(|(k, _)| *k == key) {
                origins.push(origin);
            } else if self.waiting.len() >= MAX_WAITING {
                let why = format!("more than {MAX_WAITING} DNS questions waiting");
                self.fail(&origin, &key, "ESERVFAIL", Some(why));
            } else {
                self.waiting.push_back((key, vec![origin]));
            }
            return;
        }
        self.send_new(now, key, vec![origin], new_stream);
    }

    fn send_new(
        &mut self,
        now: Instant,
        key: (String, u16),
        origins: Vec<Origin>,
        new_stream: &mut dyn FnMut() -> StreamId,
    ) {
        let mut id = self.next_id;
        while self.in_flight.contains_key(&id) {
            id = id.wrapping_add(1);
        }
        self.next_id = id.wrapping_add(0x3b1d);
        let wire = query(id, &key.0, key.1);
        self.send(&wire, new_stream);
        self.by_key.insert(key.clone(), id);
        self.in_flight.insert(
            id,
            Pending {
                key,
                origins,
                wire,
                deadline: now + QUERY_TIMEOUT,
                retried: false,
                resend_at: None,
            },
        );
    }

    fn send(&mut self, wire: &[u8], new_stream: &mut dyn FnMut() -> StreamId) {
        let id = match &self.conn {
            Some(c) => c.id,
            None => {
                let id = new_stream();
                self.conn = Some(Conn { id, rx: Vec::new() });
                self.commands.push(Command::Open(id, self.upstream.clone()));
                id
            }
        };
        let mut framed = (wire.len() as u16).to_be_bytes().to_vec();
        framed.extend_from_slice(wire);
        self.commands.push(Command::Send(id, framed));
    }

    /// Bytes from the upstream connection.
    pub fn on_data(&mut self, now: Instant, data: &[u8]) {
        let Some(conn) = &mut self.conn else { return };
        conn.rx.extend_from_slice(data);
        let mut messages = Vec::new();
        while conn.rx.len() >= 2 {
            let len = u16::from_be_bytes([conn.rx[0], conn.rx[1]]) as usize;
            if conn.rx.len() < 2 + len {
                break;
            }
            messages.push(conn.rx[2..2 + len].to_vec());
            conn.rx.drain(..2 + len);
        }
        for m in messages {
            self.on_message(now, &m);
        }
    }

    fn on_message(&mut self, now: Instant, wire: &[u8]) {
        let Some(mut msg) = parse(wire) else {
            log::debug!("dns forward: unparsable answer ({} bytes)", wire.len());
            return;
        };
        let Some(p) = self.in_flight.remove(&msg.id) else {
            return;
        };
        if msg
            .question
            .as_ref()
            .is_some_and(|(n, t, _)| key_of(n, *t) != p.key)
        {
            log::debug!(
                "dns forward: an answer for another question (id {})",
                msg.id
            );
            self.in_flight.insert(msg.id, p);
            return;
        }
        self.by_key.remove(&p.key);
        strip_addresses(&mut msg);
        // Truncated over TCP: whatever came.
        msg.flags &= !0x0200;
        msg.additional.retain(|r| r.rtype != TYPE_OPT);
        let rcode = msg.rcode();
        if rcode == 0 || rcode == 3 {
            self.store(now, p.key.clone(), &msg);
        }
        for o in &p.origins {
            self.answer(o, &p.key, &msg, 0);
        }
    }

    fn store(&mut self, now: Instant, key: (String, u16), msg: &Message) {
        let ttl = ttl_of(msg);
        if ttl == 0 {
            return;
        }
        let bytes = encode(msg, 0).len() + key.0.len();
        if let Some(old) = self.cache.remove(&key) {
            self.cache_bytes -= old.bytes;
        }
        while !self.cache.is_empty()
            && (self.cache.len() >= CACHE_ENTRIES || self.cache_bytes + bytes > CACHE_BYTES)
        {
            let oldest = self
                .cache
                .iter()
                .min_by_key(|(_, c)| c.used)
                .map(|(k, _)| k.clone());
            if let Some(k) = oldest {
                if let Some(c) = self.cache.remove(&k) {
                    self.cache_bytes -= c.bytes;
                }
            }
        }
        if bytes > CACHE_BYTES {
            return;
        }
        self.uses += 1;
        self.cache_bytes += bytes;
        self.cache.insert(
            key,
            Cached {
                msg: msg.clone(),
                at: now,
                ttl,
                bytes,
                used: self.uses,
            },
        );
    }

    fn answer(&mut self, origin: &Origin, key: &(String, u16), msg: &Message, age: u32) {
        match origin {
            Origin::Guest {
                id,
                flags,
                qname,
                reply_to,
                limit,
            } => {
                let mut m = msg.clone();
                m.id = *id;
                // QR, the query's opcode and RD, RA, upstream's rcode.
                m.flags = 0x8000 | (flags & 0x7900) | 0x0080 | (msg.flags & 0x000f);
                m.question = Some((qname.clone(), key.1, CLASS_IN));
                self.guest_replies
                    .push((*reply_to, encode_within(&m, age, *limit)));
            }
            Origin::Host(id) => {
                let rcode = msg.rcode();
                // As c-ares: no answer records is ENODATA; then ANY takes them all (node keeps the
                // types it knows), the other types theirs (a CNAME chain's records of the type).
                let result = if rcode != 0 {
                    Err(host_error(rcode))
                } else if msg.answers.is_empty() {
                    Err("ENODATA")
                } else {
                    let records: Vec<Record> = msg
                        .answers
                        .iter()
                        .filter(|r| key.1 == TYPE_ANY || r.rtype == key.1)
                        .map(|r| Record {
                            ttl: r.ttl.saturating_sub(age),
                            ..r.clone()
                        })
                        .collect();
                    if records.is_empty() && key.1 != TYPE_ANY {
                        Err("ENODATA")
                    } else {
                        Ok(records)
                    }
                };
                self.host_answers.push(HostAnswer {
                    id: *id,
                    name: key.0.clone(),
                    qtype: key.1,
                    result,
                    reason: None,
                });
            }
        }
    }

    fn fail(
        &mut self,
        origin: &Origin,
        key: &(String, u16),
        host_code: &'static str,
        reason: Option<String>,
    ) {
        match origin {
            Origin::Guest {
                id,
                flags,
                reply_to,
                ..
            } => {
                let mut out = Vec::with_capacity(12);
                out.extend_from_slice(&id.to_be_bytes());
                out.extend_from_slice(
                    &(0x8000 | (flags & 0x7900) | 0x0080 | u16::from(RCODE_SERVFAIL)).to_be_bytes(),
                );
                out.extend_from_slice(&[0; 8]);
                self.guest_replies.push((*reply_to, out));
            }
            Origin::Host(id) => self.host_answers.push(HostAnswer {
                id: *id,
                name: key.0.clone(),
                qtype: key.1,
                result: Err(host_code),
                reason,
            }),
        }
    }

    /// The upstream connection ended: its queries go once more on a new one (at once when it
    /// closed, [`RESEND_AFTER`] later when it failed), or fail.
    pub fn on_closed(
        &mut self,
        now: Instant,
        error: Option<&EgressError>,
        new_stream: &mut dyn FnMut() -> StreamId,
    ) {
        // Closed by upstream (idle): this side closes too.
        if let (Some(c), None) = (self.conn.take(), error) {
            self.commands.push(Command::Close(c.id));
        }
        if let Some(e) = error.filter(|e| e.kind == EgressErrorKind::Denied) {
            let why = format!(
                "the relay refused {}:{}: {}",
                self.upstream.host, self.upstream.port, e.message
            );
            log::warn!("dns forward: {why}");
            self.refused = Some((now, why.clone()));
            for (_, p) in std::mem::take(&mut self.in_flight) {
                for o in &p.origins {
                    self.fail(o, &p.key, "ESERVFAIL", Some(why.clone()));
                }
            }
            self.by_key.clear();
            for (key, origins) in std::mem::take(&mut self.waiting) {
                for o in &origins {
                    self.fail(o, &key, "ESERVFAIL", Some(why.clone()));
                }
            }
            return;
        }
        let mut again: Vec<(u16, Pending)> = self.in_flight.drain().collect();
        again.sort_by_key(|(id, _)| *id);
        for (id, mut p) in again {
            if p.retried {
                self.by_key.remove(&p.key);
                for o in &p.origins {
                    self.fail(o, &p.key, "ECONNREFUSED", error.map(|e| e.message.clone()));
                }
                continue;
            }
            p.retried = true;
            if error.is_none() {
                p.deadline = now + QUERY_TIMEOUT;
                let wire = p.wire.clone();
                self.send(&wire, new_stream);
            } else {
                p.resend_at = Some(now + RESEND_AFTER);
                p.deadline = now + RESEND_AFTER + QUERY_TIMEOUT;
            }
            self.in_flight.insert(id, p);
        }
    }

    /// Timeouts, queries to send again, queries that waited for room, the idle connection's close.
    pub fn poll(&mut self, now: Instant, new_stream: &mut dyn FnMut() -> StreamId) {
        let why = format!(
            "no answer from {}:{} in {} s",
            self.upstream.host,
            self.upstream.port,
            QUERY_TIMEOUT.secs()
        );
        let late: Vec<u16> = self
            .in_flight
            .iter()
            .filter(|(_, p)| now >= p.deadline)
            .map(|(id, _)| *id)
            .collect();
        for id in late {
            if let Some(p) = self.in_flight.remove(&id) {
                self.by_key.remove(&p.key);
                for o in &p.origins {
                    self.fail(o, &p.key, "ETIMEOUT", Some(why.clone()));
                }
            }
        }
        let again: Vec<u16> = self
            .in_flight
            .iter()
            .filter(|(_, p)| p.resend_at.is_some_and(|t| now >= t))
            .map(|(id, _)| *id)
            .collect();
        for id in again {
            if let Some(p) = self.in_flight.get_mut(&id) {
                p.resend_at = None;
                let wire = p.wire.clone();
                self.send(&wire, new_stream);
            }
        }
        while self.in_flight.len() < MAX_IN_FLIGHT {
            let Some((key, origins)) = self.waiting.pop_front() else {
                break;
            };
            // The first asks, the others join it.
            for o in origins {
                self.query(now, &key.0, key.1, o, new_stream);
            }
        }
        if self.in_flight.is_empty() && self.waiting.is_empty() && now >= self.last_query + IDLE {
            if let Some(c) = self.conn.take() {
                self.commands.push(Command::Close(c.id));
            }
        }
    }

    /// When poll must run next (a deadline, the idle close).
    pub fn next_deadline(&self) -> Option<Instant> {
        let d = self
            .in_flight
            .values()
            .map(|p| p.resend_at.unwrap_or(p.deadline))
            .min();
        let idle = self.conn.as_ref().map(|_| self.last_query + IDLE);
        match (d, idle) {
            (Some(a), Some(b)) => Some(if a < b { a } else { b }),
            (a, b) => a.or(b),
        }
    }

    pub fn take_commands(&mut self) -> Vec<Command> {
        std::mem::take(&mut self.commands)
    }

    pub fn take_guest_replies(&mut self) -> Vec<(u64, Vec<u8>)> {
        std::mem::take(&mut self.guest_replies)
    }

    pub fn take_host_answers(&mut self) -> Vec<HostAnswer> {
        std::mem::take(&mut self.host_answers)
    }

    pub fn has_host_answers(&self) -> bool {
        !self.host_answers.is_empty()
    }

    /// Entries and bytes in the cache.
    pub fn cache_size(&self) -> (usize, usize) {
        (self.cache.len(), self.cache_bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ZONE: &str = "t200.test";

    fn rec(name: &str, rtype: u16, ttl: u32, data: RData) -> Record {
        Record {
            name: name.into(),
            rtype,
            class: CLASS_IN,
            ttl,
            data,
        }
    }

    fn addr(name: &str, rtype: u16) -> Record {
        let data = if rtype == TYPE_A {
            vec![192, 0, 2, 1]
        } else {
            vec![0x20, 1, 0xd, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]
        };
        rec(name, rtype, 120, RData::Raw(data))
    }

    fn srv(priority: u16, weight: u16, port: u16, target: &str) -> Record {
        rec(
            "_sip._tcp.t200.test",
            TYPE_SRV,
            120,
            RData::Srv {
                priority,
                weight,
                port,
                target: target.into(),
            },
        )
    }

    fn txt(name: &str, ttl: u32, strings: &[&str]) -> Record {
        rec(
            name,
            TYPE_TXT,
            ttl,
            RData::Txt(strings.iter().map(|s| s.as_bytes().to_vec()).collect()),
        )
    }

    fn soa(minimum: u32) -> Record {
        let data = RData::Soa {
            mname: "ns1.t200.test".into(),
            rname: "hostmaster.t200.test".into(),
            serial: 2026120201,
            refresh: 7200,
            retry: 900,
            expire: 1209600,
            minimum,
        };
        rec(ZONE, TYPE_SOA, 300, data)
    }

    /// Upstream's answer (framed) to the forwarder's query wire: its id and question.
    fn answer_to(
        wire: &[u8],
        rcode: u8,
        answers: Vec<Record>,
        authority: Vec<Record>,
        additional: Vec<Record>,
    ) -> Vec<u8> {
        let q = parse(wire).unwrap();
        let m = Message {
            id: q.id,
            flags: 0x8180 | u16::from(rcode),
            question: q.question,
            answers,
            authority,
            additional,
        };
        let w = encode(&m, 0);
        let mut out = (w.len() as u16).to_be_bytes().to_vec();
        out.extend(w);
        out
    }

    struct Up {
        f: DnsForwarder,
        next: u64,
        now: Instant,
    }

    impl Up {
        fn new() -> Self {
            Self {
                f: DnsForwarder::new(Target {
                    host: "9.9.9.9".into(),
                    port: 53,
                }),
                next: 100,
                now: Instant::from_secs(1000),
            }
        }

        fn ask(&mut self, name: &str, qtype: u16, origin: Origin) {
            let next = &mut self.next;
            self.f.query(self.now, name, qtype, origin, &mut || {
                *next += 1;
                StreamId(*next)
            });
        }

        fn poll(&mut self) {
            let next = &mut self.next;
            self.f.poll(self.now, &mut || {
                *next += 1;
                StreamId(*next)
            });
        }

        fn closed(&mut self, error: Option<EgressError>) {
            let next = &mut self.next;
            self.f.on_closed(self.now, error.as_ref(), &mut || {
                *next += 1;
                StreamId(*next)
            });
        }

        /// The commands since the last call; the queries sent (unframed).
        fn commands(&mut self) -> (Vec<Command>, Vec<Vec<u8>>) {
            let all = self.f.take_commands();
            let sent = all
                .iter()
                .filter_map(|c| match c {
                    Command::Send(_, b) => {
                        assert_eq!(usize::from(u16::from_be_bytes([b[0], b[1]])), b.len() - 2);
                        Some(b[2..].to_vec())
                    }
                    _ => None,
                })
                .collect();
            (all, sent)
        }

        fn sent(&mut self) -> Vec<Vec<u8>> {
            self.commands().1
        }

        fn after(&mut self, secs: u64) {
            self.now += Duration::from_secs(secs);
        }

        fn host(&mut self) -> Vec<HostAnswer> {
            self.f.take_host_answers()
        }

        fn guest(&mut self) -> Vec<(u64, Message)> {
            self.f
                .take_guest_replies()
                .into_iter()
                .map(|(t, w)| (t, parse(&w).unwrap()))
                .collect()
        }
    }

    fn guest(id: u16, reply_to: u64, limit: usize) -> Origin {
        Origin::Guest {
            id,
            flags: 0x0100,
            qname: "_SIP._tcp.T200.test".into(),
            reply_to,
            limit,
        }
    }

    fn json(v: &NodeValue) -> String {
        match v {
            NodeValue::Str(s) => format!("\"{s}\""),
            NodeValue::Num(n) => format!("{n}"),
            NodeValue::Bytes(b) => format!(
                "\"AB{}\"",
                b.iter()
                    .take(4)
                    .map(|x| format!("{x:02x}"))
                    .collect::<String>()
            ),
            NodeValue::List(l) => format!("[{}]", l.iter().map(json).collect::<Vec<_>>().join(",")),
            NodeValue::Obj(o) => format!(
                "{{{}}}",
                o.iter()
                    .map(|(k, v)| format!("\"{k}\":{}", json(v)))
                    .collect::<Vec<_>>()
                    .join(",")
            ),
        }
    }

    #[test]
    fn wire_round_trip_and_compressed_names() {
        let records = vec![
            srv(10, 60, 5060, "sip1.t200.test"),
            rec(
                ZONE,
                TYPE_MX,
                120,
                RData::Mx {
                    preference: 10,
                    exchange: "mx1.t200.test".into(),
                },
            ),
            rec(ZONE, TYPE_NS, 120, RData::Name("ns1.t200.test".into())),
            txt(ZONE, 120, &["chunk one", "chunk two", ""]),
            rec(
                ZONE,
                TYPE_CAA,
                120,
                RData::Caa {
                    flags: 128,
                    tag: b"iodef".to_vec(),
                    value: b"mailto:x@t200.test".to_vec(),
                },
            ),
            rec(
                ZONE,
                TYPE_TLSA,
                120,
                RData::Tlsa {
                    usage: 3,
                    selector: 1,
                    mtype: 1,
                    data: vec![0xab; 32],
                },
            ),
            rec(
                ZONE,
                TYPE_NAPTR,
                120,
                RData::Naptr {
                    order: 100,
                    preference: 10,
                    flags: b"S".to_vec(),
                    service: b"SIP+D2U".to_vec(),
                    regexp: Vec::new(),
                    replacement: "_sip._udp.t200.test".into(),
                },
            ),
            soa(30),
            rec(ZONE, 13, 120, RData::Raw(b"\x07RFC8482\x00".to_vec())),
            addr("mx1.t200.test", TYPE_A),
        ];
        let m = Message {
            id: 7,
            flags: 0x8180,
            question: Some((ZONE.into(), TYPE_ANY, CLASS_IN)),
            answers: records,
            ..Message::default()
        };
        assert_eq!(parse(&encode(&m, 0)), Some(m.clone()));
        // TTLs less the age, OPT's left alone.
        let mut m2 = m.clone();
        m2.additional
            .push(rec("", TYPE_OPT, 0x8000, RData::Raw(Vec::new())));
        let aged = parse(&encode(&m2, 100)).unwrap();
        assert_eq!(aged.answers[0].ttl, 20);
        assert_eq!(aged.answers[7].ttl, 200);
        assert_eq!(aged.additional[0].ttl, 0x8000);

        // Compression pointers: the question's name (offset 12), and a suffix of it.
        let mut w = vec![0, 9, 0x81, 0x80, 0, 1, 0, 1, 0, 0, 0, 0];
        w.extend([
            5, b'a', b'l', b'i', b'a', b's', 4, b't', b'2', b'0', b'0', 4, b't', b'e', b's', b't',
            0, 0, 5, 0, 1,
        ]);
        w.extend([0xc0, 12, 0, 5, 0, 1, 0, 0, 0, 60, 0, 2, 0xc0, 18]);
        let p = parse(&w).unwrap();
        assert_eq!(
            p.question,
            Some(("alias.t200.test".into(), TYPE_CNAME, CLASS_IN))
        );
        assert_eq!(
            p.answers,
            vec![rec(
                "alias.t200.test",
                TYPE_CNAME,
                60,
                RData::Name(ZONE.into())
            )]
        );
        // A name longer than 255 bytes.
        let long = [
            "x".repeat(63),
            "x".repeat(63),
            "x".repeat(63),
            "x".repeat(63),
            "x".repeat(63),
        ]
        .join(".");
        let m3 = Message {
            id: 1,
            flags: 0x8180,
            question: Some((long, TYPE_TXT, CLASS_IN)),
            ..Message::default()
        };
        assert_eq!(parse(&encode(&m3, 0)), None);
        // A pointer loop, a truncated message.
        let mut bad = w.clone();
        bad[w.len() - 1] = (w.len() - 2) as u8;
        assert_eq!(parse(&bad), None);
        assert_eq!(parse(&w[..w.len() - 3]), None);
    }

    #[test]
    fn guest_answers_lose_their_addresses_and_keep_the_rest() {
        let mut up = Up::new();
        up.ask("_sip._tcp.t200.test", TYPE_SRV, guest(0x1234, 9, 512));
        let (cmds, sent) = up.commands();
        assert!(
            matches!(&cmds[0], Command::Open(_, t) if t.host == "9.9.9.9" && t.port == 53),
            "{cmds:?}"
        );
        let q = parse(&sent[0]).unwrap();
        assert_eq!(
            q.question,
            Some(("_sip._tcp.t200.test".into(), TYPE_SRV, CLASS_IN))
        );
        assert_eq!(q.flags, 0x0100);
        assert_eq!(q.additional[0].rtype, TYPE_OPT);
        let answers = vec![
            rec(
                "_sip._tcp.t200.test",
                TYPE_CNAME,
                120,
                RData::Name("_sip._tcp.alias.t200.test".into()),
            ),
            srv(10, 60, 5060, "sip1.t200.test"),
            addr("sip1.t200.test", TYPE_A),
        ];
        let authority = vec![rec(ZONE, TYPE_NS, 120, RData::Name("ns1.t200.test".into()))];
        let additional = vec![
            addr("sip1.t200.test", TYPE_A),
            addr("sip1.t200.test", TYPE_AAAA),
            rec("", TYPE_OPT, 0, RData::Raw(Vec::new())),
        ];
        up.f.on_data(
            up.now,
            &answer_to(&sent[0], 0, answers, authority, additional),
        );
        let replies = up.guest();
        assert_eq!(replies.len(), 1);
        let (to, m) = &replies[0];
        assert_eq!(*to, 9);
        assert_eq!(m.id, 0x1234);
        assert_eq!(m.flags, 0x8180);
        assert_eq!(
            m.question,
            Some(("_SIP._tcp.T200.test".into(), TYPE_SRV, CLASS_IN))
        );
        assert_eq!(
            m.answers.iter().map(|r| r.rtype).collect::<Vec<_>>(),
            vec![TYPE_CNAME, TYPE_SRV]
        );
        assert_eq!(m.authority.len(), 1);
        assert!(m.additional.is_empty());
    }

    #[test]
    fn queries_are_pipelined_and_answers_matched_by_id_in_any_order() {
        let mut up = Up::new();
        up.ask("_sip._tcp.t200.test", TYPE_SRV, Origin::Host(1));
        up.ask(ZONE, TYPE_TXT, Origin::Host(2));
        let (cmds, sent) = up.commands();
        assert_eq!(
            cmds.iter()
                .filter(|c| matches!(c, Command::Open(..)))
                .count(),
            1
        );
        assert_eq!(sent.len(), 2);
        assert_ne!(sent[0][..2], sent[1][..2]);
        let mut both = answer_to(
            &sent[1],
            0,
            vec![txt(ZONE, 120, &["v=spf1 -all"])],
            vec![],
            vec![],
        );
        both.extend(answer_to(
            &sent[0],
            0,
            vec![srv(10, 60, 5060, "sip1.t200.test")],
            vec![],
            vec![],
        ));
        // In pieces, cut anywhere.
        for chunk in both.chunks(7) {
            up.f.on_data(up.now, chunk);
        }
        let got = up.host();
        assert_eq!(got.iter().map(|a| a.id).collect::<Vec<_>>(), vec![2, 1]);
        assert_eq!(
            got[0].result.as_ref().unwrap()[0].data,
            RData::Txt(vec![b"v=spf1 -all".to_vec()])
        );
        assert_eq!(got[1].name, "_sip._tcp.t200.test");
        // An answer nobody asked for is dropped.
        up.f.on_data(up.now, &answer_to(&sent[0], 0, vec![], vec![], vec![]));
        assert!(up.host().is_empty());
    }

    #[test]
    fn one_question_in_flight_then_the_cache() {
        let mut up = Up::new();
        up.ask("_sip._tcp.t200.test", TYPE_SRV, Origin::Host(1));
        up.ask("_SIP._tcp.t200.test.", TYPE_SRV, guest(5, 9, 512));
        let sent = up.sent();
        assert_eq!(sent.len(), 1);
        up.f.on_data(
            up.now,
            &answer_to(
                &sent[0],
                0,
                vec![srv(10, 60, 5060, "sip1.t200.test")],
                vec![],
                vec![],
            ),
        );
        assert_eq!(up.host().len(), 1);
        assert_eq!(up.guest().len(), 1);
        // From the cache, the TTL less the time since.
        up.after(50);
        up.ask("_sip._tcp.t200.test", TYPE_SRV, guest(6, 10, 512));
        up.ask("_sip._tcp.t200.test", TYPE_SRV, Origin::Host(2));
        assert!(up.sent().is_empty());
        assert_eq!(up.guest()[0].1.answers[0].ttl, 70);
        assert_eq!(up.host()[0].result.as_ref().unwrap()[0].ttl, 70);
        assert_eq!(up.f.cache_size().0, 1);
        // Expired.
        up.after(71);
        up.ask("_sip._tcp.t200.test", TYPE_SRV, Origin::Host(3));
        assert_eq!(up.sent().len(), 1);
    }

    #[test]
    fn ttls_are_capped_and_no_data_cached_by_the_soa() {
        let mut up = Up::new();
        up.ask(ZONE, TYPE_TXT, Origin::Host(1));
        let sent = up.sent();
        up.f.on_data(
            up.now,
            &answer_to(&sent[0], 0, vec![txt(ZONE, 86400, &["a"])], vec![], vec![]),
        );
        up.after(MAX_TTL as u64 - 1);
        up.ask(ZONE, TYPE_TXT, Origin::Host(2));
        assert!(up.sent().is_empty());
        up.after(2);
        up.ask(ZONE, TYPE_TXT, Origin::Host(3));
        assert_eq!(up.sent().len(), 1);

        // NXDOMAIN: ENOTFOUND, cached for the SOA's minimum, at most MAX_NEGATIVE_TTL.
        let mut up = Up::new();
        up.ask("nx.t200.test", TYPE_TXT, Origin::Host(1));
        let sent = up.sent();
        up.f.on_data(
            up.now,
            &answer_to(&sent[0], 3, vec![], vec![soa(3600)], vec![]),
        );
        assert_eq!(up.host()[0].result, Err("ENOTFOUND"));
        up.after(MAX_NEGATIVE_TTL as u64 - 1);
        up.ask("nx.t200.test", TYPE_TXT, guest(1, 1, 512));
        assert!(up.sent().is_empty());
        assert_eq!(up.guest()[0].1.rcode(), 3);
        up.after(2);
        up.ask("nx.t200.test", TYPE_TXT, Origin::Host(2));
        assert_eq!(up.sent().len(), 1);

        // No data: ENODATA for the SOA's minimum (30 s); SERVFAIL: not cached.
        let mut up = Up::new();
        up.ask(ZONE, TYPE_SRV, Origin::Host(1));
        up.ask("servfail.t200.test", TYPE_TXT, Origin::Host(2));
        let sent = up.sent();
        up.f.on_data(
            up.now,
            &answer_to(&sent[0], 0, vec![], vec![soa(30)], vec![]),
        );
        up.f.on_data(up.now, &answer_to(&sent[1], 2, vec![], vec![], vec![]));
        let got = up.host();
        assert_eq!(got[0].result, Err("ENODATA"));
        assert_eq!(got[1].result, Err("ESERVFAIL"));
        up.after(29);
        up.ask(ZONE, TYPE_SRV, Origin::Host(3));
        up.ask("servfail.t200.test", TYPE_TXT, Origin::Host(4));
        assert_eq!(up.sent().len(), 1);
        up.after(2);
        up.ask(ZONE, TYPE_SRV, Origin::Host(5));
        assert_eq!(up.sent().len(), 1);
    }

    #[test]
    fn the_cache_forgets_the_least_recently_used() {
        let mut up = Up::new();
        let name = |i: usize| format!("n{i}.t200.test");
        for i in 0..=CACHE_ENTRIES {
            if i == CACHE_ENTRIES {
                // n0 used again: n1 goes instead.
                up.ask(&name(0), TYPE_TXT, Origin::Host(0));
                assert!(up.sent().is_empty());
            }
            up.ask(&name(i), TYPE_TXT, Origin::Host(i as u64));
            let sent = up.sent();
            up.f.on_data(
                up.now,
                &answer_to(
                    &sent[0],
                    0,
                    vec![txt(&name(i), 120, &["x"])],
                    vec![],
                    vec![],
                ),
            );
        }
        assert_eq!(up.f.cache_size().0, CACHE_ENTRIES);
        assert!(up.f.cache_size().1 <= CACHE_BYTES);
        up.ask(&name(0), TYPE_TXT, Origin::Host(1));
        assert!(up.sent().is_empty());
        up.ask(&name(1), TYPE_TXT, Origin::Host(1));
        assert_eq!(up.sent().len(), 1);
    }

    #[test]
    fn unanswered_queries_time_out() {
        let mut up = Up::new();
        up.ask("slow.t200.test", TYPE_TXT, Origin::Host(1));
        up.ask("slow.t200.test", TYPE_TXT, guest(3, 4, 512));
        assert_eq!(up.f.next_deadline(), Some(up.now + QUERY_TIMEOUT));
        up.after(4);
        up.poll();
        assert!(up.host().is_empty());
        up.after(1);
        up.poll();
        let got = up.host();
        assert_eq!(got[0].result, Err("ETIMEOUT"));
        assert_eq!(
            got[0].reason.as_deref(),
            Some("no answer from 9.9.9.9:53 in 5 s")
        );
        let g = up.guest();
        assert_eq!((g[0].0, g[0].1.id, g[0].1.rcode()), (4, 3, RCODE_SERVFAIL));
    }

    #[test]
    fn a_closed_connection_takes_its_queries_once_more() {
        let mut up = Up::new();
        up.ask(ZONE, TYPE_TXT, Origin::Host(1));
        let (cmds, sent) = up.commands();
        let Command::Open(first, _) = cmds[0] else {
            panic!()
        };
        assert!(up.f.owns(first));
        // Upstream closed it (idle): this side closes too, a new one carries the query.
        up.closed(None);
        let (cmds, again) = up.commands();
        assert_eq!(cmds[0], Command::Close(first));
        assert!(matches!(cmds[1], Command::Open(id, _) if id != first && up.f.owns(id)));
        assert_eq!(again, sent);
        // Failing again: ECONNREFUSED, why.
        up.closed(Some(EgressError::new(
            EgressErrorKind::Network,
            "relay: unreachable",
        )));
        let got = up.host();
        assert_eq!(got[0].result, Err("ECONNREFUSED"));
        assert_eq!(got[0].reason.as_deref(), Some("relay: unreachable"));
        assert!(up.f.take_commands().is_empty());
    }

    #[test]
    fn waiting_questions_join_and_are_bounded() {
        let mut up = Up::new();
        for i in 0..MAX_IN_FLIGHT {
            up.ask(&format!("n{i}.t200.test"), TYPE_TXT, Origin::Host(i as u64));
        }
        let sent = up.sent();
        // The same question twice while waiting: one entry.
        up.ask("w.t200.test", TYPE_TXT, Origin::Host(1000));
        up.ask("W.t200.test", TYPE_TXT, guest(7, 8, 512));
        for i in 1..MAX_WAITING {
            up.ask(
                &format!("w{i}.t200.test"),
                TYPE_TXT,
                Origin::Host(2000 + i as u64),
            );
        }
        assert!(up.host().is_empty());
        // Full: the next fails at once.
        up.ask("over.t200.test", TYPE_TXT, Origin::Host(9999));
        let got = up.host();
        assert_eq!((got[0].id, got[0].result.clone()), (9999, Err("ESERVFAIL")));
        assert!(got[0].reason.as_ref().unwrap().contains("waiting"));
        // Room: the waiting question goes, once, for both.
        up.f.on_data(
            up.now,
            &answer_to(
                &sent[0],
                0,
                vec![txt("n0.t200.test", 120, &["x"])],
                vec![],
                vec![],
            ),
        );
        up.host();
        up.poll();
        let more = up.sent();
        assert_eq!(more.len(), 1);
        up.f.on_data(
            up.now,
            &answer_to(
                &more[0],
                0,
                vec![txt("w.t200.test", 120, &["w"])],
                vec![],
                vec![],
            ),
        );
        assert_eq!(
            up.host().iter().map(|a| a.id).collect::<Vec<_>>(),
            vec![1000]
        );
        assert_eq!(up.guest().len(), 1);
    }

    #[test]
    fn a_failed_connection_takes_its_queries_again_once_the_relay_is_back() {
        let mut up = Up::new();
        up.ask(ZONE, TYPE_TXT, Origin::Host(1));
        let sent = up.sent();
        // The relay's WebSocket went (its client reconnects after a backoff): not at once, a little
        // later.
        let lost = || {
            EgressError::new(
                EgressErrorKind::Network,
                "relay: connection to the relay lost",
            )
        };
        up.closed(Some(lost()));
        assert!(up.f.take_commands().is_empty());
        assert_eq!(up.f.next_deadline(), Some(up.now + RESEND_AFTER));
        up.ask(ZONE, TYPE_TXT, guest(1, 2, 512));
        up.now += RESEND_AFTER;
        up.poll();
        let (cmds, again) = up.commands();
        assert!(matches!(cmds[0], Command::Open(..)));
        assert_eq!(again, sent);
        up.f.on_data(
            up.now,
            &answer_to(&again[0], 0, vec![txt(ZONE, 120, &["a"])], vec![], vec![]),
        );
        assert!(up.host()[0].result.is_ok());
        assert_eq!(up.guest().len(), 1);
        // Once only.
        up.ask("other.t200.test", TYPE_TXT, Origin::Host(2));
        up.sent();
        up.closed(Some(lost()));
        up.now += RESEND_AFTER;
        up.poll();
        up.sent();
        up.closed(Some(lost()));
        assert_eq!(up.host()[0].result, Err("ECONNREFUSED"));
    }

    #[test]
    fn a_refused_upstream_fails_at_once_and_says_why() {
        let mut up = Up::new();
        up.ask(ZONE, TYPE_TXT, Origin::Host(1));
        up.ask(ZONE, TYPE_MX, guest(2, 3, 512));
        up.sent();
        up.closed(Some(EgressError::new(
            EgressErrorKind::Denied,
            "relay: denied: not in the token's allow list",
        )));
        let got = up.host();
        assert_eq!(got[0].result, Err("ESERVFAIL"));
        let why = got[0].reason.clone().unwrap();
        assert!(
            why.starts_with("the relay refused 9.9.9.9:53: relay: denied"),
            "{why}"
        );
        assert_eq!(up.guest()[0].1.rcode(), RCODE_SERVFAIL);
        // For a while, without asking the relay.
        up.after(10);
        up.ask(ZONE, TYPE_NS, Origin::Host(2));
        assert_eq!(up.host()[0].reason.as_deref(), Some(why.as_str()));
        assert!(up.f.take_commands().is_empty());
        up.after(21);
        up.ask(ZONE, TYPE_NS, Origin::Host(3));
        assert_eq!(up.sent().len(), 1);
    }

    #[test]
    fn the_idle_connection_closes() {
        let mut up = Up::new();
        up.ask(ZONE, TYPE_TXT, Origin::Host(1));
        let (cmds, sent) = up.commands();
        let Command::Open(id, _) = cmds[0] else {
            panic!()
        };
        up.f.on_data(
            up.now,
            &answer_to(&sent[0], 0, vec![txt(ZONE, 1, &["a"])], vec![], vec![]),
        );
        assert_eq!(up.f.next_deadline(), Some(up.now + IDLE));
        up.after(29);
        up.poll();
        assert!(up.f.take_commands().is_empty());
        up.after(1);
        up.poll();
        assert_eq!(up.f.take_commands(), vec![Command::Close(id)]);
        assert!(!up.f.owns(id));
        assert_eq!(up.f.next_deadline(), None);
    }

    #[test]
    fn at_most_max_in_flight() {
        let mut up = Up::new();
        for i in 0..=MAX_IN_FLIGHT {
            up.ask(&format!("n{i}.t200.test"), TYPE_TXT, Origin::Host(i as u64));
        }
        let sent = up.sent();
        assert_eq!(sent.len(), MAX_IN_FLIGHT);
        up.f.on_data(
            up.now,
            &answer_to(
                &sent[0],
                0,
                vec![txt("n0.t200.test", 120, &["x"])],
                vec![],
                vec![],
            ),
        );
        up.poll();
        let more = up.sent();
        assert_eq!(
            parse(&more[0]).unwrap().question.unwrap().0,
            format!("n{MAX_IN_FLIGHT}.t200.test")
        );
    }

    #[test]
    fn answers_too_large_for_the_guest_are_truncated() {
        let big: Vec<Record> = (0..12)
            .map(|i| {
                txt(
                    "big.t200.test",
                    120,
                    &[&format!("record {i} {}", "x".repeat(60))],
                )
            })
            .collect();
        let m = Message {
            id: 1,
            flags: 0x8180,
            question: Some(("big.t200.test".into(), TYPE_TXT, CLASS_IN)),
            answers: big,
            ..Message::default()
        };
        let whole = encode(&m, 0);
        assert!(whole.len() > 512);
        let cut = parse(&encode_within(&m, 0, 512)).unwrap();
        assert!(encode_within(&m, 0, 512).len() <= 512);
        assert_ne!(cut.flags & 0x0200, 0);
        assert!(!cut.answers.is_empty() && cut.answers.len() < 12);
        assert_eq!(encode_within(&m, 0, 4096), whole);
        // Additional records go first, without TC.
        let mut m2 = m.clone();
        m2.answers.truncate(2);
        m2.additional = (0..20).map(|_| addr("x.t200.test", TYPE_AAAA)).collect();
        let cut = parse(&encode_within(&m2, 0, 512)).unwrap();
        assert_eq!(cut.flags & 0x0200, 0);
        assert_eq!(cut.answers.len(), 2);
        assert!(cut.additional.len() < 20);
    }

    #[test]
    fn node_results_as_node_has_them() {
        // The outputs of node 22's dns.resolve* for the same records (packages/e2e/lib/dns.mjs's
        // zone).
        let shape = |qtype: u16, name: &str, records: Vec<Record>| {
            let m = Message {
                id: 1,
                flags: 0x8180,
                question: Some((name.into(), qtype, CLASS_IN)),
                answers: records,
                ..Message::default()
            };
            let m = parse(&encode(&m, 0)).unwrap();
            let kept: Vec<Record> = m
                .answers
                .into_iter()
                .filter(|r| qtype == TYPE_ANY || r.rtype == qtype)
                .collect();
            json(&node_result(name, qtype, &kept))
        };
        assert_eq!(
            shape(
                TYPE_SRV,
                "_sip._tcp.alias.t200.test",
                vec![
                    rec(
                        "_sip._tcp.alias.t200.test",
                        TYPE_CNAME,
                        120,
                        RData::Name("_sip._tcp.t200.test".into())
                    ),
                    srv(10, 60, 5060, "sip1.t200.test"),
                    srv(20, 40, 5061, "sip2.t200.test")
                ]
            ),
            r#"[{"name":"sip1.t200.test","port":5060,"priority":10,"weight":60},{"name":"sip2.t200.test","port":5061,"priority":20,"weight":40}]"#
        );
        assert_eq!(
            shape(
                TYPE_TXT,
                ZONE,
                vec![
                    txt(ZONE, 120, &["v=spf1 -all"]),
                    txt(ZONE, 120, &["chunk one", "chunk two"])
                ]
            ),
            r#"[["v=spf1 -all"],["chunk one","chunk two"]]"#
        );
        assert_eq!(
            shape(
                TYPE_MX,
                ZONE,
                vec![
                    rec(
                        ZONE,
                        TYPE_MX,
                        1,
                        RData::Mx {
                            preference: 10,
                            exchange: "mx1.t200.test".into()
                        }
                    ),
                    rec(
                        ZONE,
                        TYPE_MX,
                        1,
                        RData::Mx {
                            preference: 20,
                            exchange: "mx2.t200.test".into()
                        }
                    )
                ]
            ),
            r#"[{"exchange":"mx1.t200.test","priority":10},{"exchange":"mx2.t200.test","priority":20}]"#
        );
        assert_eq!(
            shape(
                TYPE_NS,
                ZONE,
                vec![
                    rec(ZONE, TYPE_NS, 1, RData::Name("ns1.t200.test".into())),
                    rec(ZONE, TYPE_NS, 1, RData::Name("ns2.t200.test".into()))
                ]
            ),
            r#"["ns1.t200.test","ns2.t200.test"]"#
        );
        assert_eq!(
            shape(
                TYPE_CNAME,
                "alias.t200.test",
                vec![
                    rec("alias.t200.test", TYPE_CNAME, 1, RData::Name(ZONE.into())),
                    addr(ZONE, TYPE_A)
                ]
            ),
            r#"["t200.test"]"#
        );
        // A chain: where it ends.
        assert_eq!(
            shape(
                TYPE_CNAME,
                "a.t200.test",
                vec![
                    rec(
                        "a.t200.test",
                        TYPE_CNAME,
                        1,
                        RData::Name("b.t200.test".into())
                    ),
                    rec("b.t200.test", TYPE_CNAME, 1, RData::Name(ZONE.into()))
                ]
            ),
            r#"["t200.test"]"#
        );
        assert_eq!(
            shape(
                TYPE_CAA,
                ZONE,
                vec![
                    rec(
                        ZONE,
                        TYPE_CAA,
                        1,
                        RData::Caa {
                            flags: 0,
                            tag: b"issue".to_vec(),
                            value: b"letsencrypt.org".to_vec()
                        }
                    ),
                    rec(
                        ZONE,
                        TYPE_CAA,
                        1,
                        RData::Caa {
                            flags: 128,
                            tag: b"iodef".to_vec(),
                            value: b"mailto:security@t200.test".to_vec()
                        }
                    )
                ]
            ),
            r#"[{"critical":0,"issue":"letsencrypt.org"},{"critical":128,"iodef":"mailto:security@t200.test"}]"#
        );
        let naptr = |order, preference, service: &str, replacement: &str| {
            rec(
                ZONE,
                TYPE_NAPTR,
                1,
                RData::Naptr {
                    order,
                    preference,
                    flags: b"S".to_vec(),
                    service: service.as_bytes().to_vec(),
                    regexp: Vec::new(),
                    replacement: replacement.into(),
                },
            )
        };
        assert_eq!(
            shape(
                TYPE_NAPTR,
                ZONE,
                vec![naptr(100, 10, "SIP+D2U", "_sip._udp.t200.test")]
            ),
            r#"[{"flags":"S","service":"SIP+D2U","regexp":"","replacement":"_sip._udp.t200.test","order":100,"preference":10}]"#
        );
        assert_eq!(
            shape(TYPE_SOA, ZONE, vec![soa(30)]),
            r#"{"nsname":"ns1.t200.test","hostmaster":"hostmaster.t200.test","serial":2026120201,"refresh":7200,"retry":900,"expire":1209600,"minttl":30}"#
        );
        let tlsa = |n| {
            rec(
                ZONE,
                TYPE_TLSA,
                1,
                RData::Tlsa {
                    usage: 3,
                    selector: 1,
                    mtype: 1,
                    data: vec![0xab; n],
                },
            )
        };
        assert_eq!(
            shape(TYPE_TLSA, "_443._tcp.t200.test", vec![tlsa(32)]),
            r#"[{"certUsage":3,"selector":1,"match":1,"data":"ABabababab"}]"#
        );
        assert_eq!(
            shape(
                TYPE_PTR,
                "10.2.0.192.in-addr.arpa",
                vec![rec(
                    "10.2.0.192.in-addr.arpa",
                    TYPE_PTR,
                    1,
                    RData::Name(ZONE.into())
                )]
            ),
            r#"["t200.test"]"#
        );
        // ANY: in c-ares's order whatever the answer's (A and AAAA taken out before), TLSA without
        // its type, HINFO left out.
        let all = "all.t200.test";
        let r = |rtype, data| rec(all, rtype, 120, data);
        let any = vec![
            tlsa(4),
            r(TYPE_PTR, RData::Name("p.t200.test".into())),
            r(
                TYPE_SRV,
                RData::Srv {
                    priority: 1,
                    weight: 2,
                    port: 3,
                    target: "s.t200.test".into(),
                },
            ),
            r(
                TYPE_CAA,
                RData::Caa {
                    flags: 0,
                    tag: b"issue".to_vec(),
                    value: b"x".to_vec(),
                },
            ),
            r(
                TYPE_SOA,
                RData::Soa {
                    mname: "a".into(),
                    rname: "b".into(),
                    serial: 1,
                    refresh: 2,
                    retry: 3,
                    expire: 4,
                    minimum: 5,
                },
            ),
            r(
                TYPE_NAPTR,
                RData::Naptr {
                    order: 1,
                    preference: 2,
                    flags: b"S".to_vec(),
                    service: b"X".to_vec(),
                    regexp: Vec::new(),
                    replacement: "r.t200.test".into(),
                },
            ),
            txt(all, 120, &["t"]),
            r(TYPE_NS, RData::Name("n.t200.test".into())),
            r(
                TYPE_MX,
                RData::Mx {
                    preference: 1,
                    exchange: "m.t200.test".into(),
                },
            ),
            r(13, RData::Raw(b"\x03cpu\x02os".to_vec())),
        ];
        assert_eq!(
            shape(TYPE_ANY, all, any),
            r#"[{"exchange":"m.t200.test","priority":1,"type":"MX"},{"value":"n.t200.test","type":"NS"},{"entries":["t"],"type":"TXT"},{"name":"s.t200.test","port":3,"priority":1,"weight":2,"type":"SRV"},{"value":"p.t200.test","type":"PTR"},{"flags":"S","service":"X","regexp":"","replacement":"r.t200.test","order":1,"preference":2,"type":"NAPTR"},{"nsname":"a","hostmaster":"b","serial":1,"refresh":2,"retry":3,"expire":4,"minttl":5,"type":"SOA"},{"certUsage":3,"selector":1,"match":1,"data":"ABabababab"},{"critical":0,"issue":"x","type":"CAA"}]"#
        );
        assert_eq!(
            shape(
                TYPE_ANY,
                "cn.t200.test",
                vec![rec("cn.t200.test", TYPE_CNAME, 1, RData::Name(all.into()))]
            ),
            r#"[{"value":"all.t200.test","type":"CNAME"}]"#
        );
        assert_eq!(
            shape(
                TYPE_ANY,
                "rfc8482.t200.test",
                vec![rec(
                    "rfc8482.t200.test",
                    13,
                    1,
                    RData::Raw(b"\x07RFC8482\x00".to_vec())
                )]
            ),
            "[]"
        );
    }

    #[test]
    fn any_and_no_records_as_c_ares_says() {
        let mut up = Up::new();
        up.ask("rfc8482.t200.test", TYPE_ANY, Origin::Host(1));
        up.ask("empty.t200.test", TYPE_ANY, Origin::Host(2));
        up.ask("only-a.t200.test", TYPE_ANY, Origin::Host(3));
        let sent = up.sent();
        up.f.on_data(
            up.now,
            &answer_to(
                &sent[0],
                0,
                vec![rec(
                    "rfc8482.t200.test",
                    13,
                    1,
                    RData::Raw(b"\x07RFC8482\x00".to_vec()),
                )],
                vec![],
                vec![],
            ),
        );
        up.f.on_data(
            up.now,
            &answer_to(&sent[1], 0, vec![], vec![soa(30)], vec![]),
        );
        up.f.on_data(
            up.now,
            &answer_to(
                &sent[2],
                0,
                vec![addr("only-a.t200.test", TYPE_A)],
                vec![],
                vec![],
            ),
        );
        let got = up.host();
        assert_eq!(got[0].result.as_ref().map(|r| r.len()), Ok(1));
        assert_eq!(got[1].result, Err("ENODATA"));
        // Its addresses are the gateway's to give: nothing left.
        assert_eq!(got[2].result, Err("ENODATA"));
    }
}
