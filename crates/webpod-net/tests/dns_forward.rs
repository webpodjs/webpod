//! DNS records the gateway does not answer itself, forwarded upstream through the relay.

mod common;

use std::net::Ipv4Addr;

use common::{Ev, Harness};
use webpod_net::dns_forward::{Message, RData, Record, encode, parse};
use webpod_net::{
    EgressError, EgressErrorKind, HostMatch, Protocol, Route, Router, Rule, StreamId, Target,
};

const TYPE_A: u16 = 1;
const TYPE_PTR: u16 = 12;
const TYPE_TXT: u16 = 16;
const TYPE_AAAA: u16 = 28;
const TYPE_SRV: u16 = 33;
const TYPE_OPT: u16 = 41;
const GATEWAY: Ipv4Addr = Ipv4Addr::new(192, 168, 127, 1);

fn rec(name: &str, rtype: u16, data: RData) -> Record {
    Record {
        name: name.into(),
        rtype,
        class: 1,
        ttl: 120,
        data,
    }
}

fn srv(target: &str) -> Record {
    rec(
        "_sip._tcp.t200.test",
        TYPE_SRV,
        RData::Srv {
            priority: 10,
            weight: 60,
            port: 5060,
            target: target.into(),
        },
    )
}

fn a(name: &str) -> Record {
    rec(name, TYPE_A, RData::Raw(vec![192, 0, 2, 11]))
}

fn big_txt() -> Vec<Record> {
    (0..12)
        .map(|i| {
            rec(
                "big.t200.test",
                TYPE_TXT,
                RData::Txt(vec![format!("record {i} {}", "x".repeat(60)).into_bytes()]),
            )
        })
        .collect()
}

fn query(id: u16, name: &str, qtype: u16, edns: Option<u16>) -> Vec<u8> {
    // EDNS0: an OPT record, its class the UDP size the guest takes.
    let opt = edns.map(|size| Record {
        name: String::new(),
        rtype: TYPE_OPT,
        class: size,
        ttl: 0,
        data: RData::Raw(Vec::new()),
    });
    let m = Message {
        id,
        flags: 0x0100,
        question: Some((name.into(), qtype, 1)),
        additional: opt.into_iter().collect(),
        ..Message::default()
    };
    encode(&m, 0)
}

fn framed(m: &[u8]) -> Vec<u8> {
    let mut out = (m.len() as u16).to_be_bytes().to_vec();
    out.extend_from_slice(m);
    out
}

/// Upstream's answer to the forwarder's query (framed, as on the stream).
fn answer(sent: &[u8], rcode: u16, answers: Vec<Record>, additional: Vec<Record>) -> Vec<u8> {
    let q = parse(&sent[2..]).unwrap();
    framed(&encode(
        &Message {
            id: q.id,
            flags: 0x8180 | rcode,
            question: q.question,
            answers,
            additional,
            ..Message::default()
        },
        0,
    ))
}

fn forwarding() -> Harness {
    let router = Router {
        default_tcp: Route::Relay("edge".into()),
        default_udp: Route::Relay("edge".into()),
        ..Router::default()
    };
    let mut h = Harness::new(router);
    h.egress.streams_supported = true;
    h.stack.set_dns_forward(Some(Target {
        host: "9.9.9.9".into(),
        port: 53,
    }));
    h
}

fn opens(h: &Harness) -> Vec<(StreamId, Route, Target)> {
    h.egress
        .events
        .iter()
        .filter_map(|e| match e {
            Ev::Open(id, r, t) => Some((*id, r.clone(), t.clone())),
            _ => None,
        })
        .collect()
}

fn sends(h: &Harness, id: StreamId) -> Vec<Vec<u8>> {
    h.egress
        .events
        .iter()
        .filter_map(|e| match e {
            Ev::Send(i, b) if *i == id => Some(b.clone()),
            _ => None,
        })
        .collect()
}

/// The guest's answer on UDP socket s.
fn guest_answer(h: &mut Harness, s: smoltcp::iface::SocketHandle) -> Message {
    let mut got = None;
    h.run_until(|h| {
        got = h.udp_recv(s);
        got.is_some()
    });
    let (data, from) = got.unwrap();
    assert_eq!(from.port, 53);
    parse(&data).unwrap()
}

#[test]
fn guest_queries_for_other_records_go_upstream_through_the_relay() {
    let mut h = forwarding();
    let s = h.udp_bind(40200);
    h.udp_send(
        s,
        (GATEWAY, 53),
        &query(0x4242, "_sip._tcp.T200.test", TYPE_SRV, None),
    );
    h.run_until(|h| !opens(h).is_empty());
    let (id, route, target) = opens(&h)[0].clone();
    assert_eq!(route, Route::Relay("edge".into()));
    assert_eq!(
        target,
        Target {
            host: "9.9.9.9".into(),
            port: 53
        }
    );
    h.run_until(|h| !sends(h, id).is_empty());
    let sent = sends(&h, id)[0].clone();
    let q = parse(&sent[2..]).unwrap();
    assert_eq!(
        q.question,
        Some(("_sip._tcp.t200.test".into(), TYPE_SRV, 1))
    );
    assert_ne!(q.id, 0x4242);
    assert_eq!(h.stack.stream_capacity(id), 64 * 1024);
    h.stack.stream_data(
        id,
        &answer(
            &sent,
            0,
            vec![srv("sip1.t200.test"), a("sip1.t200.test")],
            vec![a("sip1.t200.test")],
        ),
    );
    let m = guest_answer(&mut h, s);
    assert_eq!(m.id, 0x4242);
    assert_eq!(
        m.question,
        Some(("_sip._tcp.T200.test".into(), TYPE_SRV, 1))
    );
    assert_eq!(m.answers, vec![srv("sip1.t200.test")]);
    assert!(m.additional.is_empty());

    // A stays the gateway's (a fake IP); the gateway's own names and PTRs of its addresses too.
    h.udp_send(s, (GATEWAY, 53), &query(1, "sip1.t200.test", TYPE_A, None));
    let m = guest_answer(&mut h, s);
    assert_eq!(
        m.answers[0].data,
        RData::Raw(h.stack.dns.resolve("sip1.t200.test").octets().to_vec())
    );
    h.udp_send(
        s,
        (GATEWAY, 53),
        &query(2, "host.webpod.internal", TYPE_TXT, None),
    );
    let m = guest_answer(&mut h, s);
    assert_eq!((m.rcode(), m.answers.len()), (0, 0));
    h.udp_send(
        s,
        (GATEWAY, 53),
        &query(3, "5.127.168.192.in-addr.arpa", TYPE_PTR, None),
    );
    assert_eq!(guest_answer(&mut h, s).rcode(), 3);
    h.udp_send(
        s,
        (GATEWAY, 53),
        &query(4, "sip1.t200.test", TYPE_AAAA, None),
    );
    assert_eq!(guest_answer(&mut h, s).answers.len(), 0);
    // HTTPS records' address hints and ECH keys would bypass the fake IPs and the interception: no
    // data.
    h.udp_send(s, (GATEWAY, 53), &query(5, "t200.test", 65, None));
    assert_eq!(guest_answer(&mut h, s).answers.len(), 0);
    assert_eq!(sends(&h, id).len(), 1, "{:?}", h.egress.events);
}

#[test]
fn without_a_forwarder_other_records_have_no_data() {
    let mut h = Harness::new(Router {
        default_tcp: Route::Relay("edge".into()),
        ..Router::default()
    });
    h.egress.streams_supported = true;
    let s = h.udp_bind(40201);
    h.udp_send(
        s,
        (GATEWAY, 53),
        &query(7, "_sip._tcp.t200.test", TYPE_SRV, None),
    );
    let m = guest_answer(&mut h, s);
    assert_eq!((m.id, m.rcode(), m.answers.len()), (7, 0, 0));
    h.stack.host_query(1, "_sip._tcp.t200.test", TYPE_SRV);
    let got = h.stack.take_host_dns();
    assert_eq!(got[0].result, Err("ENODATA"));
    assert!(got[0].reason.as_ref().unwrap().contains("needs a relay"));
    assert!(opens(&h).is_empty());
}

#[test]
fn udp_answers_fit_the_query_and_tcp_gets_them_whole() {
    let mut h = forwarding();
    let s = h.udp_bind(40202);
    h.udp_send(s, (GATEWAY, 53), &query(1, "big.t200.test", TYPE_TXT, None));
    h.run_until(|h| !opens(h).is_empty());
    let id = opens(&h)[0].0;
    h.run_until(|h| !sends(h, id).is_empty());
    let sent = sends(&h, id)[0].clone();
    h.stack
        .stream_data(id, &answer(&sent, 0, big_txt(), vec![]));
    let m = guest_answer(&mut h, s);
    assert_ne!(m.flags & 0x0200, 0, "TC");
    assert!(m.answers.len() < 12);
    // With EDNS0's 4096 bytes: whole (from the cache).
    h.udp_send(
        s,
        (GATEWAY, 53),
        &query(2, "big.t200.test", TYPE_TXT, Some(4096)),
    );
    let m = guest_answer(&mut h, s);
    assert_eq!((m.flags & 0x0200, m.answers.len()), (0, 12));

    // As c-ares asks again: over TCP to the gateway, two queries on the connection.
    let c = h.connect(GATEWAY, 53);
    let mut both = framed(&query(3, "big.t200.test", TYPE_TXT, None));
    both.extend(framed(&query(4, "sip1.t200.test", TYPE_A, None)));
    h.send(c, &both);
    let mut buf = Vec::new();
    let mut got = Vec::new();
    h.run_until(|h| {
        buf.extend(h.recv_all(c));
        while buf.len() >= 2 && buf.len() >= 2 + usize::from(u16::from_be_bytes([buf[0], buf[1]])) {
            let n = 2 + usize::from(u16::from_be_bytes([buf[0], buf[1]]));
            got.push(parse(&buf[2..n]).unwrap());
            buf.drain(..n);
        }
        got.len() == 2
    });
    got.sort_by_key(|m| m.id);
    assert_eq!(
        (got[0].id, got[0].flags & 0x0200, got[0].answers.len()),
        (3, 0, 12)
    );
    assert_eq!((got[1].id, got[1].answers.len()), (4, 1));
    assert_eq!(sends(&h, id).len(), 1);
    // The guest closes; so does the gateway, and forgets the connection.
    let sockets = h.stack.stats().sockets;
    h.tcp(c).close();
    h.run_until(|h| h.stack.stats().sockets < sockets);
}

#[test]
fn host_processes_ask_the_same_forwarder() {
    let mut h = forwarding();
    h.stack.host_query(1, "_sip._tcp.t200.test.", TYPE_SRV);
    h.run_until(|h| !opens(h).is_empty());
    let id = opens(&h)[0].0;
    h.run_until(|h| !sends(h, id).is_empty());
    let sent = sends(&h, id)[0].clone();
    h.stack
        .stream_data(id, &answer(&sent, 0, vec![srv("sip1.t200.test")], vec![]));
    let got = h.stack.take_host_dns();
    assert_eq!(got[0].id, 1);
    assert_eq!(got[0].result, Ok(vec![srv("sip1.t200.test")]));
    // The guest's next one comes from the cache.
    let s = h.udp_bind(40203);
    h.udp_send(
        s,
        (GATEWAY, 53),
        &query(9, "_sip._tcp.t200.test", TYPE_SRV, None),
    );
    assert_eq!(guest_answer(&mut h, s).answers.len(), 1);
    assert_eq!(sends(&h, id).len(), 1);
    // A reverse lookup of a fake IP is the gateway's.
    let o = h.stack.dns.resolve("db.t200.test").octets();
    h.stack.host_query(
        2,
        &format!("{}.{}.{}.{}.in-addr.arpa", o[3], o[2], o[1], o[0]),
        TYPE_PTR,
    );
    let got = h.stack.take_host_dns();
    assert_eq!(
        got[0].result.as_ref().unwrap()[0].data,
        RData::Name("db.t200.test".into())
    );
}

#[test]
fn queries_wait_for_the_relay_and_fail_with_why_when_it_refuses() {
    let mut h = forwarding();
    h.egress.stream_credit = Some(0);
    h.stack.host_query(1, "t200.test", TYPE_TXT);
    h.run_until(|h| !opens(h).is_empty());
    let id = opens(&h)[0].0;
    h.run(5);
    assert!(sends(&h, id).is_empty());
    h.egress.stream_credit = None;
    h.run_until(|h| !sends(h, id).is_empty());
    let s = h.udp_bind(40204);
    h.udp_send(s, (GATEWAY, 53), &query(5, "t200.test", 15, None));
    h.run_until(|h| sends(h, id).len() == 2);
    h.stack.stream_error(
        id,
        EgressError::new(EgressErrorKind::Denied, "relay: denied: port 53"),
    );
    let m = guest_answer(&mut h, s);
    assert_eq!((m.id, m.rcode()), (5, 2));
    let got = h.stack.take_host_dns();
    assert_eq!(got[0].result, Err("ESERVFAIL"));
    assert_eq!(
        got[0].reason.as_deref(),
        Some("the relay refused 9.9.9.9:53: relay: denied: port 53")
    );
    assert_eq!(h.stack.stream_capacity(id), 0);
}

#[test]
fn the_routes_decide_whether_queries_go_upstream() {
    let upstream = || {
        Some(Target {
            host: "9.9.9.9".into(),
            port: 53,
        })
    };
    // A deny rule that takes in the upstream (here every host): no forwarding, for the guest and
    // host processes alike.
    let mut router = Router {
        default_tcp: Route::Relay("edge".into()),
        ..Router::default()
    };
    router.rules.push(Rule {
        host: HostMatch::Any,
        ports: None,
        protocol: None,
        route: Route::Deny,
    });
    let mut h = Harness::new(router);
    h.egress.streams_supported = true;
    h.stack.set_dns_forward(upstream());
    let s = h.udp_bind(40205);
    h.udp_send(s, (GATEWAY, 53), &query(1, "t200.test", TYPE_TXT, None));
    let m = guest_answer(&mut h, s);
    assert_eq!((m.rcode(), m.answers.len()), (0, 0));
    h.stack.host_query(1, "t200.test", TYPE_TXT);
    let got = h.stack.take_host_dns();
    assert_eq!(got[0].result, Err("ENODATA"));
    assert_eq!(got[0].reason.as_deref(), Some("the routes deny 9.9.9.9:53"));
    h.run(20);
    assert!(opens(&h).is_empty(), "{:?}", h.egress.events);

    // As mode "none": TCP denied by default; a route for the upstream opens it, through its relay.
    let mut router = Router {
        default_http: Route::Deny,
        default_tls: Route::Deny,
        ..Router::default()
    };
    let mut h = Harness::new(router.clone());
    h.stack.set_dns_forward(upstream());
    h.stack.host_query(1, "t200.test", TYPE_TXT);
    assert_eq!(
        h.stack.take_host_dns()[0].reason.as_deref(),
        Some("the routes deny 9.9.9.9:53")
    );
    router.rules.push(Rule {
        host: HostMatch::parse("9.9.9.9"),
        ports: Some((53, 53)),
        protocol: Some(Protocol::Tcp),
        route: Route::Relay("dns".into()),
    });
    let mut h = Harness::new(router);
    h.egress.streams_supported = true;
    h.stack.set_dns_forward(upstream());
    h.stack.host_query(1, "t200.test", TYPE_TXT);
    h.run_until(|h| !opens(h).is_empty());
    assert_eq!(opens(&h)[0].1, Route::Relay("dns".into()));
}

#[test]
fn guest_dns_over_tcp_connections_are_bounded() {
    let mut h = forwarding();
    let conns: Vec<_> = (0..17).map(|_| h.connect_start(GATEWAY, 53)).collect();
    h.run(40);
    let open = conns
        .iter()
        .filter(|c| {
            h.sockets
                .get::<smoltcp::socket::tcp::Socket>(**c)
                .may_send()
        })
        .count();
    assert_eq!(open, 16);
}
