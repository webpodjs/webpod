//! Guest UDP through a relay route (NET-411).

mod common;

use std::net::Ipv4Addr;

use common::{Ev, Harness};
use smoltcp::wire::{IpAddress, IpEndpoint};
use webpod_net::{HostMatch, Protocol, Route, Router, Rule, StreamId, Target};

fn relayed() -> Harness {
    let router = Router {
        default_udp: Route::Relay("edge".into()),
        ..Router::default()
    };
    let mut h = Harness::new(router);
    h.egress.datagrams_supported = true;
    h
}

fn opens(h: &Harness) -> Vec<(StreamId, Target)> {
    h.egress
        .events
        .iter()
        .filter_map(|e| match e {
            Ev::DatagramOpen(id, _, t) => Some((*id, t.clone())),
            _ => None,
        })
        .collect()
}

#[test]
fn datagrams_go_to_the_relay_and_replies_come_back() {
    let mut h = relayed();
    let ip = h.stack.dns.resolve("ntp.example.com");
    let s = h.udp_bind(40123);
    h.udp_send(s, (ip, 123), b"ping 1");
    h.run_until(|h| !opens(h).is_empty());
    let all = opens(&h);
    assert_eq!(all.len(), 1, "{:?}", h.egress.events);
    let (id, target) = all[0].clone();
    assert_eq!(
        target,
        Target {
            host: "ntp.example.com".into(),
            port: 123
        }
    );
    h.run_until(|h| h.egress.has(&Ev::Send(id, b"ping 1".to_vec())));
    // Same 4-tuple: same flow.
    h.udp_send(s, (ip, 123), b"ping 2");
    h.run_until(|h| h.egress.has(&Ev::Send(id, b"ping 2".to_vec())));
    assert_eq!(opens(&h).len(), 1);
    assert_eq!(h.stack.stream_capacity(id), 256 * 1024);

    // Replies come from the address the guest sent to.
    h.stack.stream_data(id, b"pong 1");
    h.stack.stream_data(id, b"pong 2");
    let mut got = Vec::new();
    h.run_until(|h| {
        while let Some(d) = h.udp_recv(s) {
            got.push(d);
        }
        got.len() == 2
    });
    let from = IpEndpoint::new(IpAddress::Ipv4(ip), 123);
    assert_eq!(
        got,
        vec![(b"pong 1".to_vec(), from), (b"pong 2".to_vec(), from)]
    );

    // The relay ends the flow: the next datagram opens a new one.
    h.stack.stream_closed(id);
    h.udp_send(s, (ip, 123), b"ping 3");
    h.run_until(|h| opens(h).len() == 2);
    assert_ne!(opens(&h)[1].0, id);
}

#[test]
fn idle_flows_are_closed() {
    let mut h = relayed();
    let s = h.udp_bind(40124);
    h.udp_send(s, (Ipv4Addr::new(203, 0, 113, 9), 4500), b"x");
    h.run_until(|h| !opens(h).is_empty());
    let id = opens(&h)[0].0;
    assert_eq!(opens(&h)[0].1.host, "203.0.113.9");
    h.run(12_100); // 60.5 s
    assert!(h.egress.has(&Ev::Close(id)));
    assert_eq!(h.stack.stream_capacity(id), 0);
}

#[test]
fn dns_stays_local_unless_a_rule_relays_it() {
    let mut h = relayed();
    let s = h.udp_bind(40125);
    h.udp_send(s, (Ipv4Addr::new(8, 8, 8, 8), 53), b"not relayed");
    h.run(50);
    assert!(opens(&h).is_empty(), "{:?}", h.egress.events);

    let mut router = Router::default();
    router.rules.push(Rule {
        host: HostMatch::parse("8.8.8.8"),
        ports: Some((53, 53)),
        protocol: Some(Protocol::Udp),
        route: Route::Relay("edge".into()),
    });
    let mut h = Harness::new(router);
    h.egress.datagrams_supported = true;
    let s = h.udp_bind(40126);
    h.udp_send(s, (Ipv4Addr::new(8, 8, 8, 8), 53), b"query");
    h.run_until(|h| !opens(h).is_empty());
    assert_eq!(opens(&h)[0].1.host, "8.8.8.8");
}

#[test]
fn udp_without_a_relay_route_is_not_relayed() {
    let mut h = Harness::new(Router::default());
    h.egress.datagrams_supported = true;
    let s = h.udp_bind(40127);
    h.udp_send(s, (Ipv4Addr::new(203, 0, 113, 9), 9999), b"x");
    // Broadcast never leaves the link either.
    let mut h2 = relayed();
    let b = h2.udp_bind(40128);
    h2.udp_send(b, (Ipv4Addr::new(255, 255, 255, 255), 9999), b"x");
    h.run(50);
    h2.run(50);
    assert!(h.egress.events.is_empty(), "{:?}", h.egress.events);
    assert!(opens(&h2).is_empty(), "{:?}", h2.egress.events);
    // An address ending in .255 off the link is not a broadcast.
    h2.udp_send(b, (Ipv4Addr::new(203, 0, 113, 255), 9999), b"x");
    h2.run_until(|h| !opens(h).is_empty());
}
