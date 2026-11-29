//! Pods on a page LAN (NET-506): guests on different links reach each other through their
//! gateways, which route frames between the stacks.

mod common;

use std::net::Ipv4Addr;

use common::Harness;
use smoltcp::socket::tcp;
use smoltcp::wire::{IpAddress, IpEndpoint};
use webpod_net::{NetConfig, Router};

const A: Ipv4Addr = Ipv4Addr::new(192, 168, 127, 2);
const B: Ipv4Addr = Ipv4Addr::new(192, 168, 128, 2);

fn lan() -> (Harness, Harness) {
    let mut a = Harness::new(Router::default());
    let cfg = NetConfig {
        gateway_ip: Ipv4Addr::new(192, 168, 128, 1),
        guest_ip: B,
        ..NetConfig::default()
    };
    let mut b = Harness::with_config(cfg, Router::default());
    a.stack.add_peer(2, "pod-b", B, 24);
    b.stack.add_peer(1, "pod-a", A, 24);
    // Each gateway learns its guest's NIC from its first frame (DHCP in a real guest).
    for h in [&mut a, &mut b] {
        let s = h.udp_bind(9);
        let gw = h.stack.config().gateway_ip;
        h.udp_send(s, (gw, 9), b"hello");
        h.run(5);
    }
    (a, b)
}

/// One round on both links, frames between the gateways handed over like the host does.
fn pump(a: &mut Harness, b: &mut Harness) -> usize {
    a.step();
    b.step();
    let mut moved = 0;
    for (peer, f) in a.stack.take_forwarded() {
        assert_eq!(peer, 2);
        moved += usize::from(b.stack.deliver_forwarded(&f));
    }
    for (peer, f) in b.stack.take_forwarded() {
        assert_eq!(peer, 1);
        moved += usize::from(a.stack.deliver_forwarded(&f));
    }
    moved
}

#[test]
fn guests_reach_each_other_by_name_over_tcp_and_udp() {
    let (mut a, mut b) = lan();
    // DNS answers the peer's real address, not a fake IP.
    assert_eq!(a.stack.dns.resolve("pod-b"), B);
    assert_eq!(b.stack.dns.resolve("POD-A."), A);

    let server = b.listen(8000);
    let client = a.connect_start(B, 8000);
    let mut moved = 0;
    for _ in 0..400 {
        moved += pump(&mut a, &mut b);
        if a.tcp(client).may_send() {
            break;
        }
    }
    assert!(a.tcp(client).may_send(), "connected through the gateways");
    assert!(moved >= 2);
    // The server sees the client's own address: routed, not proxied.
    assert_eq!(
        b.tcp(server).remote_endpoint(),
        Some(IpEndpoint::new(
            IpAddress::Ipv4(A),
            a.tcp(client).local_endpoint().unwrap().port
        ))
    );
    a.tcp(client)
        .send_slice(b"GET / HTTP/1.1\r\nHost: pod-b:8000\r\n\r\n")
        .unwrap();
    let mut got = Vec::new();
    for _ in 0..400 {
        pump(&mut a, &mut b);
        got.extend(b.recv_all(server));
        if got.ends_with(b"\r\n\r\n") {
            break;
        }
    }
    assert!(got.starts_with(b"GET / HTTP/1.1"));
    b.tcp(server)
        .send_slice(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
        .unwrap();
    let mut back = Vec::new();
    for _ in 0..400 {
        pump(&mut a, &mut b);
        back.extend(a.recv_all(client));
        if back.ends_with(b"ok") {
            break;
        }
    }
    assert!(back.ends_with(b"\r\n\r\nok"));
    // No egress was involved on either side.
    assert!(a.egress.events.is_empty() && b.egress.events.is_empty());

    let ua = a.udp_bind(5353);
    let ub = b.udp_bind(5353);
    a.udp_send(ua, (B, 5353), b"datagram");
    let mut d = None;
    for _ in 0..100 {
        pump(&mut a, &mut b);
        d = b.udp_recv(ub);
        if d.is_some() {
            break;
        }
    }
    assert_eq!(
        d,
        Some((
            b"datagram".to_vec(),
            IpEndpoint::new(IpAddress::Ipv4(A), 5353)
        ))
    );
    assert_eq!(b.tcp(server).state(), tcp::State::Established);
}

#[test]
fn removed_peers_are_no_longer_routed() {
    let (mut a, mut b) = lan();
    a.stack.remove_peer(2);
    assert_ne!(
        a.stack.dns.resolve("pod-b"),
        B,
        "the name falls back to a fake IP"
    );
    let ua = a.udp_bind(5353);
    a.udp_send(ua, (B, 5353), b"x");
    for _ in 0..20 {
        pump(&mut a, &mut b);
    }
    assert!(!a.stack.has_forwarded());
    // Frames for another address, or with an exhausted TTL, are not delivered.
    let frame = {
        let (mut a2, _b2) = lan();
        let s = a2.udp_bind(7);
        a2.udp_send(s, (B, 7), b"y");
        a2.step();
        a2.stack.take_forwarded().pop().unwrap().1
    };
    assert!(b.stack.deliver_forwarded(&frame));
    let mut other = frame.clone();
    other[14 + 16..14 + 20].copy_from_slice(&[192, 168, 128, 9]);
    assert!(!b.stack.deliver_forwarded(&other));
    let mut ttl1 = frame.clone();
    ttl1[14 + 8] = 1;
    assert!(!b.stack.deliver_forwarded(&ttl1));
}

fn connect(
    a: &mut Harness,
    b: &mut Harness,
    to: Ipv4Addr,
    port: u16,
) -> smoltcp::iface::SocketHandle {
    let c = a.connect_start(to, port);
    for _ in 0..400 {
        pump(a, b);
        let st = a.tcp(c).state();
        if a.tcp(c).may_send() || st == tcp::State::Closed {
            break;
        }
    }
    c
}

#[test]
fn allow_list_limits_new_connections_not_replies() {
    let (mut a, mut b) = lan();
    a.stack.set_lan_allow(Some(&["pod-b:8000".to_string()]));
    b.stack.set_lan_allow(Some(&[]));
    let _http = b.listen(8000);
    let _other = b.listen(9000);
    let ok = connect(&mut a, &mut b, B, 8000);
    assert!(a.tcp(ok).may_send(), "pod-b:8000 is allowed");
    let refused = connect(&mut a, &mut b, B, 9000);
    assert_eq!(
        a.tcp(refused).state(),
        tcp::State::Closed,
        "refused by a's gateway"
    );
    let _back = a.listen(7000);
    let from_b = connect(&mut b, &mut a, A, 7000);
    assert_eq!(
        b.tcp(from_b).state(),
        tcp::State::Closed,
        "b may not open connections"
    );

    // UDP: b answers a datagram a was allowed to send, although b may not open flows itself.
    let ua = a.udp_bind(40000);
    let ub = b.udp_bind(8000);
    a.udp_send(ua, (B, 8000), b"q");
    let mut got = None;
    for _ in 0..50 {
        pump(&mut a, &mut b);
        got = b.udp_recv(ub);
        if got.is_some() {
            break;
        }
    }
    let (_, from) = got.expect("allowed datagram");
    b.udp_send(ub, (A, from.port), b"r");
    let mut reply = None;
    for _ in 0..50 {
        pump(&mut a, &mut b);
        reply = a.udp_recv(ua);
        if reply.is_some() {
            break;
        }
    }
    assert_eq!(reply.map(|r| r.0), Some(b"r".to_vec()));
    a.udp_send(ua, (B, 5353), b"not allowed");
    pump(&mut a, &mut b);
    assert!(!a.stack.has_forwarded());
}
