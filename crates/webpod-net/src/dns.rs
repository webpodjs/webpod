//! DNS server for the guest: fake-IP answers for every name, so connections can later be mapped
//! back to the name the guest asked for (needed for fetch URLs, SNI routing and relays).

use core::net::Ipv4Addr;
use std::collections::HashMap;

use crate::config::{NetConfig, prefix_mask};

const TYPE_A: u16 = 1;
const TYPE_PTR: u16 = 12;
const TYPE_AAAA: u16 = 28;
const TYPE_SVCB: u16 = 64;
const TYPE_HTTPS: u16 = 65;
const CLASS_IN: u16 = 1;

/// What to do with a guest's query.
#[derive(Debug, PartialEq, Eq)]
pub enum DnsAction {
    /// Send this answer.
    Reply(Vec<u8>),
    /// Ask the upstream resolver: a type the gateway does not answer itself.
    Forward(ForwardQuery),
    /// Not a query to answer.
    Drop,
}

/// A guest query for the upstream resolver.
#[derive(Debug, PartialEq, Eq)]
pub struct ForwardQuery {
    pub id: u16,
    pub flags: u16,
    pub name: String,
    pub qtype: u16,
    /// The answer's size limit: the query's EDNS0 UDP size (at most 4096), else 512.
    pub limit: usize,
}

const RCODE_NOERROR: u8 = 0;
const RCODE_FORMERR: u8 = 1;
const RCODE_NXDOMAIN: u8 = 3;
const RCODE_NOTIMP: u8 = 4;

/// Bidirectional name <-> fake IP table.
#[derive(Debug)]
pub struct FakeIpPool {
    base: u32,
    size: u32,
    next: u32,
    by_name: HashMap<String, u32>,
    by_ip: HashMap<u32, String>,
}

impl FakeIpPool {
    pub fn new(net: Ipv4Addr, prefix_len: u8) -> Self {
        let mask = u32::from(prefix_mask(prefix_len));
        let size = (!mask).wrapping_add(1);
        assert!(size >= 4, "fake IP network too small");
        Self {
            base: u32::from(net) & mask,
            size,
            next: 1,
            by_name: HashMap::new(),
            by_ip: HashMap::new(),
        }
    }

    /// Names that currently have a fake IP.
    pub fn len(&self) -> usize {
        self.by_name.len()
    }

    pub fn is_empty(&self) -> bool {
        self.by_name.is_empty()
    }

    /// Whether `ip` belongs to the fake IP network.
    pub fn contains(&self, ip: Ipv4Addr) -> bool {
        u32::from(ip).wrapping_sub(self.base) < self.size
    }

    /// The name a fake IP was handed out for.
    pub fn name_of(&self, ip: Ipv4Addr) -> Option<&str> {
        self.by_ip.get(&u32::from(ip)).map(String::as_str)
    }

    /// The fake IP of `name`, allocating one if needed. When the pool is exhausted the oldest
    /// addresses are reused.
    pub fn lookup_or_alloc(&mut self, name: &str) -> Ipv4Addr {
        let name = normalize(name);
        if let Some(&ip) = self.by_name.get(&name) {
            return Ipv4Addr::from(ip);
        }
        let ip = self.base + self.next;
        self.next += 1;
        if self.next >= self.size - 1 {
            self.next = 1;
        }
        if let Some(old) = self.by_ip.remove(&ip) {
            self.by_name.remove(&old);
        }
        self.by_name.insert(name.clone(), ip);
        self.by_ip.insert(ip, name);
        Ipv4Addr::from(ip)
    }
}

fn normalize(name: &str) -> String {
    name.trim_end_matches('.').to_ascii_lowercase()
}

/// Answers guest DNS queries.
#[derive(Debug)]
pub struct DnsServer {
    pub pool: FakeIpPool,
    hosts: HashMap<String, Ipv4Addr>,
    ttl: u32,
}

struct Question {
    name: String,
    qtype: u16,
    qclass: u16,
    /// Offset just past the question section.
    end: usize,
}

impl DnsServer {
    pub fn new(config: &NetConfig) -> Self {
        Self {
            pool: FakeIpPool::new(config.fake_ip_net, config.fake_ip_prefix_len),
            hosts: config
                .hosts
                .iter()
                .map(|(n, ip)| (normalize(n), *ip))
                .collect(),
            ttl: config.dns_ttl,
        }
    }

    /// Adds or replaces a static entry (another pod's guest on the page LAN).
    pub fn set_host(&mut self, name: &str, ip: Ipv4Addr) {
        self.hosts.insert(normalize(name), ip);
    }

    pub fn remove_host(&mut self, name: &str) {
        self.hosts.remove(&normalize(name));
    }

    /// Resolve the address the guest would get for `name` (allocating a fake IP if needed).
    pub fn resolve(&mut self, name: &str) -> Ipv4Addr {
        let name = normalize(name);
        if let Some(ip) = self.hosts.get(&name) {
            return *ip;
        }
        if name == "localhost" || name.ends_with(".localhost") {
            return Ipv4Addr::LOCALHOST;
        }
        if let Ok(ip) = name.parse::<Ipv4Addr>() {
            return ip;
        }
        self.pool.lookup_or_alloc(&name)
    }

    /// Handle one DNS query message and build the response. Returns `None` for messages that
    /// must not be answered (responses, truncated garbage).
    pub fn handle(&mut self, msg: &[u8]) -> Option<Vec<u8>> {
        match self.handle_query(msg, false) {
            DnsAction::Reply(r) => Some(r),
            _ => None,
        }
    }

    /// As [`Self::handle`]; with `forward`, the queries [`Self::is_upstream`] says are the upstream
    /// resolver's are [`DnsAction::Forward`].
    pub fn handle_query(&mut self, msg: &[u8], forward: bool) -> DnsAction {
        self.answer(msg, forward).unwrap_or(DnsAction::Drop)
    }

    /// Whether a query is for the upstream resolver: every type but A and AAAA, and SVCB and
    /// HTTPS (their address hints and ECH keys would take clients past the fake IPs and the TLS
    /// interception), of a name that is not the gateway's own (a host entry, localhost, an
    /// address); a PTR of an address that is neither one the gateway gave nor a local one (RFC
    /// 6303: private, loopback, ...).
    pub fn is_upstream(&self, name: &str, qtype: u16) -> bool {
        let name = normalize(name);
        if self.hosts.contains_key(&name)
            || name == "localhost"
            || name.ends_with(".localhost")
            || name.parse::<Ipv4Addr>().is_ok()
        {
            return false;
        }
        match qtype {
            TYPE_A | TYPE_AAAA | TYPE_SVCB | TYPE_HTTPS => false,
            TYPE_PTR => {
                reverse_ip(&name).is_none_or(|ip| !local_address(ip) && self.ptr(&name).is_none())
            }
            _ => true,
        }
    }

    fn answer(&mut self, msg: &[u8], forward: bool) -> Option<DnsAction> {
        let reply = |r: Vec<u8>| Some(DnsAction::Reply(r));
        if msg.len() < 12 {
            return None;
        }
        let flags = u16::from_be_bytes([msg[2], msg[3]]);
        if flags & 0x8000 != 0 {
            return None;
        }
        let opcode = ((flags >> 11) & 0xf) as u8;
        let qdcount = u16::from_be_bytes([msg[4], msg[5]]);
        if opcode != 0 {
            return reply(build(msg, flags, RCODE_NOTIMP, None, &[]));
        }
        if qdcount != 1 {
            return reply(build(msg, flags, RCODE_FORMERR, None, &[]));
        }
        let Some(q) = parse_question(msg) else {
            return reply(build(msg, flags, RCODE_FORMERR, None, &[]));
        };
        let question = &msg[12..q.end];
        if q.qclass != CLASS_IN {
            return reply(build(msg, flags, RCODE_NOERROR, Some(question), &[]));
        }
        if forward && self.is_upstream(&q.name, q.qtype) {
            // The query's EDNS0 OPT record (its class: the UDP size it takes).
            let edns = crate::dns_forward::parse(msg).and_then(|m| {
                m.additional
                    .iter()
                    .find(|r| r.rtype == crate::dns_forward::TYPE_OPT)
                    .map(|r| usize::from(r.class))
            });
            return Some(DnsAction::Forward(ForwardQuery {
                id: u16::from_be_bytes([msg[0], msg[1]]),
                flags,
                name: q.name,
                qtype: q.qtype,
                limit: edns.map_or(512, |n| n.clamp(512, 4096)),
            }));
        }
        let answers: Vec<Answer> = match q.qtype {
            TYPE_A => {
                let ip = self.resolve(&q.name);
                vec![Answer {
                    rtype: TYPE_A,
                    data: ip.octets().to_vec(),
                }]
            }
            TYPE_PTR => match self.ptr(&q.name) {
                Some(name) => vec![Answer {
                    rtype: TYPE_PTR,
                    data: encode_name(&name)?,
                }],
                None => return reply(build(msg, flags, RCODE_NXDOMAIN, Some(question), &[])),
            },
            // AAAA, HTTPS, MX, ...: no data (the guest falls back to IPv4 / A records).
            _ => Vec::new(),
        };
        let answers: Vec<(u16, u32, &[u8])> = answers
            .iter()
            .map(|a| (a.rtype, self.ttl, a.data.as_slice()))
            .collect();
        reply(build(msg, flags, RCODE_NOERROR, Some(question), &answers))
    }

    /// The name of a reverse name (`d.c.b.a.in-addr.arpa`) when the address is one the gateway gave
    /// (a fake IP, a host entry).
    pub fn ptr(&self, name: &str) -> Option<String> {
        let ip = reverse_ip(&normalize(name))?;
        if let Some(n) = self.pool.name_of(ip) {
            return Some(n.to_string());
        }
        self.hosts
            .iter()
            .find(|(_, a)| **a == ip)
            .map(|(n, _)| n.clone())
    }
}

/// The address of a reverse name (`d.c.b.a.in-addr.arpa`).
fn reverse_ip(name: &str) -> Option<Ipv4Addr> {
    let rev = name.strip_suffix(".in-addr.arpa")?;
    let parts: Vec<&str> = rev.split('.').collect();
    if parts.len() != 4 {
        return None;
    }
    let mut octets = [0u8; 4];
    for (i, p) in parts.iter().rev().enumerate() {
        octets[i] = p.parse().ok()?;
    }
    Some(Ipv4Addr::from(octets))
}

/// Addresses no public resolver has reverse names for (RFC 6303): private, loopback, link-local,
/// shared (100.64/10), benchmarking (198.18/15: the fake IPs, the page LAN).
fn local_address(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    ip.is_private()
        || ip.is_loopback()
        || ip.is_link_local()
        || ip.is_unspecified()
        || (o[0] == 100 && o[1] & 0xc0 == 64)
        || (o[0] == 198 && o[1] & 0xfe == 18)
}

struct Answer {
    rtype: u16,
    data: Vec<u8>,
}

fn parse_question(msg: &[u8]) -> Option<Question> {
    let mut pos = 12;
    let mut labels: Vec<String> = Vec::new();
    loop {
        let len = *msg.get(pos)? as usize;
        pos += 1;
        if len == 0 {
            break;
        }
        // Compression pointers are not valid in a lone question.
        if len & 0xc0 != 0 {
            return None;
        }
        let label = msg.get(pos..pos + len)?;
        labels.push(String::from_utf8_lossy(label).into_owned());
        pos += len;
        if pos > 12 + 255 {
            return None;
        }
    }
    let qtype = u16::from_be_bytes([*msg.get(pos)?, *msg.get(pos + 1)?]);
    let qclass = u16::from_be_bytes([*msg.get(pos + 2)?, *msg.get(pos + 3)?]);
    Some(Question {
        name: labels.join("."),
        qtype,
        qclass,
        end: pos + 4,
    })
}

fn encode_name(name: &str) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    for label in name.split('.').filter(|l| !l.is_empty()) {
        if label.len() > 63 {
            return None;
        }
        out.push(label.len() as u8);
        out.extend_from_slice(label.as_bytes());
    }
    out.push(0);
    Some(out)
}

fn build(
    query: &[u8],
    qflags: u16,
    rcode: u8,
    question: Option<&[u8]>,
    answers: &[(u16, u32, &[u8])],
) -> Vec<u8> {
    let mut out = Vec::with_capacity(512);
    out.extend_from_slice(&query[0..2]);
    // QR=1, opcode copied, AA=1, RD copied, RA=1.
    let flags = 0x8000 | (qflags & 0x7800) | 0x0400 | (qflags & 0x0100) | 0x0080 | u16::from(rcode);
    out.extend_from_slice(&flags.to_be_bytes());
    out.extend_from_slice(&u16::from(question.is_some()).to_be_bytes());
    out.extend_from_slice(&(answers.len() as u16).to_be_bytes());
    out.extend_from_slice(&[0, 0, 0, 0]);
    if let Some(q) = question {
        out.extend_from_slice(q);
    }
    for (rtype, ttl, data) in answers {
        out.extend_from_slice(&[0xc0, 0x0c]);
        out.extend_from_slice(&rtype.to_be_bytes());
        out.extend_from_slice(&CLASS_IN.to_be_bytes());
        out.extend_from_slice(&ttl.to_be_bytes());
        out.extend_from_slice(&(data.len() as u16).to_be_bytes());
        out.extend_from_slice(data);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn query(id: u16, name: &str, qtype: u16) -> Vec<u8> {
        let mut q = Vec::new();
        q.extend_from_slice(&id.to_be_bytes());
        q.extend_from_slice(&0x0100u16.to_be_bytes());
        q.extend_from_slice(&[0, 1, 0, 0, 0, 0, 0, 0]);
        q.extend_from_slice(&encode_name(name).unwrap());
        q.extend_from_slice(&qtype.to_be_bytes());
        q.extend_from_slice(&CLASS_IN.to_be_bytes());
        q
    }

    fn answer_ip(resp: &[u8]) -> Ipv4Addr {
        let n = resp.len();
        Ipv4Addr::new(resp[n - 4], resp[n - 3], resp[n - 2], resp[n - 1])
    }

    #[test]
    fn fake_ip_is_stable_and_reversible() {
        let mut dns = DnsServer::new(&NetConfig::default());
        let a = answer_ip(&dns.handle(&query(1, "Example.COM.", TYPE_A)).unwrap());
        let b = answer_ip(&dns.handle(&query(2, "example.com", TYPE_A)).unwrap());
        assert_eq!(a, b);
        assert!(dns.pool.contains(a));
        assert_eq!(dns.pool.name_of(a), Some("example.com"));
        let c = answer_ip(&dns.handle(&query(3, "other.org", TYPE_A)).unwrap());
        assert_ne!(a, c);
        let o = a.octets();
        let ptr = format!("{}.{}.{}.{}.in-addr.arpa", o[3], o[2], o[1], o[0]);
        let resp = dns.handle(&query(4, &ptr, TYPE_PTR)).unwrap();
        assert!(resp.ends_with(&encode_name("example.com").unwrap()));
    }

    #[test]
    fn response_header_and_special_names() {
        let mut dns = DnsServer::new(&NetConfig::default());
        let resp = dns.handle(&query(0xabcd, "localhost", TYPE_A)).unwrap();
        assert_eq!(&resp[0..2], &[0xab, 0xcd]);
        assert_eq!(resp[3] & 0x0f, RCODE_NOERROR);
        assert_eq!(u16::from_be_bytes([resp[6], resp[7]]), 1);
        assert_eq!(answer_ip(&resp), Ipv4Addr::LOCALHOST);
        let resp = dns
            .handle(&query(1, "host.webpod.internal", TYPE_A))
            .unwrap();
        assert_eq!(answer_ip(&resp), Ipv4Addr::new(192, 168, 127, 1));
        let resp = dns.handle(&query(1, "10.1.2.3", TYPE_A)).unwrap();
        assert_eq!(answer_ip(&resp), Ipv4Addr::new(10, 1, 2, 3));
        // AAAA: NOERROR / no data.
        let resp = dns.handle(&query(1, "example.com", 28)).unwrap();
        assert_eq!(resp[3] & 0x0f, RCODE_NOERROR);
        assert_eq!(u16::from_be_bytes([resp[6], resp[7]]), 0);
    }

    #[test]
    fn pool_wraps_and_evicts() {
        let mut pool = FakeIpPool::new(Ipv4Addr::new(10, 0, 0, 0), 30);
        let a = pool.lookup_or_alloc("a");
        let _b = pool.lookup_or_alloc("b");
        let c = pool.lookup_or_alloc("c");
        assert_eq!(a, c);
        assert_eq!(pool.name_of(a), Some("c"));
        assert!(!pool.by_name.contains_key("a"));
    }
}
