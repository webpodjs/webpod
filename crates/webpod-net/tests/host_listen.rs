//! Host listeners: a host process listening on a port gets the page's connections
//! to it (pod.fetch, previews, pod.net.connect) and the guest's connections to the gateway on that
//! port (the agent's forwarder of the guest's localhost), as host connections.

mod common;

use common::Harness;
use smoltcp::socket::tcp;
use webpod_net::inbound::{GuestEvent, GuestRequest, HttpClient};
use webpod_net::{HOST_WINDOW, HostConnId, HostEvent, InboundEvent, NetConfig, Router};

/// Host events until f says done (data acknowledged as it comes).
fn run_host(h: &mut Harness, all: &mut Vec<HostEvent>, mut f: impl FnMut(&[HostEvent]) -> bool) {
    for _ in 0..2000 {
        for e in h.stack.host_events() {
            if let HostEvent::Data(id, d) = &e {
                h.stack.host_ack(*id, d.len());
            }
            all.push(e);
        }
        if f(all) {
            return;
        }
        h.step();
    }
    panic!("condition not reached: {all:?}");
}

fn accepted(evs: &[HostEvent]) -> Vec<(HostConnId, u16)> {
    evs.iter()
        .filter_map(|e| match e {
            HostEvent::Accept(c, p) => Some((*c, *p)),
            _ => None,
        })
        .collect()
}

fn data_of(evs: &[HostEvent], id: HostConnId) -> Vec<u8> {
    evs.iter()
        .filter_map(|e| match e {
            HostEvent::Data(i, d) if *i == id => Some(d.clone()),
            _ => None,
        })
        .flatten()
        .collect()
}

fn inbound(
    h: &mut Harness,
    all: &mut Vec<InboundEvent>,
    mut f: impl FnMut(&mut Harness, &[InboundEvent]) -> bool,
) {
    for _ in 0..2000 {
        all.extend(h.stack.inbound_events());
        if f(h, all) {
            return;
        }
        h.step();
    }
    panic!("condition not reached: {all:?}");
}

#[test]
fn without_a_guest_a_port_nobody_listens_on_is_refused_at_once() {
    let cfg = NetConfig {
        guest: false,
        ..NetConfig::default()
    };
    let mut h = Harness::with_config(cfg, Router::default());
    let id = h.stack.inbound_connect(3000);
    assert_eq!(h.stack.inbound_events(), vec![InboundEvent::Reset(id)]);
    // A host process's port is still joined to it.
    assert_eq!(h.stack.host_listen(5173), Ok(5173));
    let id = h.stack.inbound_connect(5173);
    let mut hev = Vec::new();
    run_host(&mut h, &mut hev, |e| !accepted(e).is_empty());
    let mut iev = Vec::new();
    inbound(&mut h, &mut iev, |_, e| {
        e.contains(&InboundEvent::Connected(id))
    });
}

#[test]
fn a_guest_that_joins_later_gets_the_other_ports() {
    let cfg = NetConfig {
        guest: false,
        ..NetConfig::default()
    };
    let mut h = Harness::with_config(cfg, Router::default());
    let id = h.stack.inbound_connect(3000);
    assert_eq!(h.stack.inbound_events(), vec![InboundEvent::Reset(id)]);
    h.stack.set_guest(true);
    let id = h.stack.inbound_connect(3000);
    assert!(!h.stack.inbound_events().contains(&InboundEvent::Reset(id)));
}

#[test]
fn page_connections_reach_the_host_listener() {
    let mut h = Harness::new(Router::default());
    assert_eq!(h.stack.host_listen(5173), Ok(5173));
    let id = h.stack.inbound_connect(5173);
    let mut hev = Vec::new();
    run_host(&mut h, &mut hev, |e| !accepted(e).is_empty());
    let (c, port) = accepted(&hev)[0];
    assert_eq!(port, 5173);
    let mut iev = Vec::new();
    inbound(&mut h, &mut iev, |_, e| {
        e.contains(&InboundEvent::Connected(id))
    });

    // page -> process
    assert_eq!(h.stack.inbound_write(id, b"GET / HTTP/1.1\r\n\r\n"), 18);
    run_host(&mut h, &mut hev, |e| data_of(e, c).len() == 18);
    // process -> page
    h.stack.host_send(c, b"HTTP/1.1 200 OK\r\n\r\nhi");
    inbound(&mut h, &mut iev, |_, e| {
        e.contains(&InboundEvent::Readable(id))
    });
    assert_eq!(
        h.stack.inbound_read(id, 1 << 16),
        b"HTTP/1.1 200 OK\r\n\r\nhi"
    );

    // Both sides close: gone.
    h.stack.host_end(c);
    inbound(&mut h, &mut iev, |_, e| {
        e.contains(&InboundEvent::Closed(id))
    });
    h.stack.inbound_close(id);
    run_host(&mut h, &mut hev, |e| e.contains(&HostEvent::End(c)));
    h.run(2);
    assert_eq!(h.stack.stats().inbound, 0);
    assert_eq!(h.stack.host_connection_count(), 0);
}

#[test]
fn pod_fetch_to_a_host_server() {
    let mut h = Harness::new(Router::default());
    h.stack.host_listen(3000).unwrap();
    let mut client = HttpClient::new();
    let req = client.start(
        &mut h.stack,
        GuestRequest {
            port: 3000,
            method: "GET".into(),
            target: "/x".into(),
            headers: vec![],
            body_length: Some(0),
        },
    );
    client.body_end(&mut h.stack, req);
    let mut hev = Vec::new();
    let mut got = Vec::new();
    let mut served = false;
    let mut conn = None;
    for _ in 0..2000 {
        let evs = h.stack.inbound_events();
        got.extend(client.process(&mut h.stack, &evs));
        for e in h.stack.host_events() {
            if let HostEvent::Data(id, d) = &e {
                h.stack.host_ack(*id, d.len());
            }
            hev.push(e);
        }
        if let Some((c, _)) = accepted(&hev).first().copied() {
            conn = Some(c);
            let seen = String::from_utf8(data_of(&hev, c)).unwrap();
            if !served && seen.ends_with("\r\n\r\n") {
                assert!(seen.starts_with("GET /x HTTP/1.1\r\n"), "{seen}");
                assert!(seen.contains("Host: localhost:3000\r\n"), "{seen}");
                h.stack.host_send(
                    c,
                    b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello",
                );
                h.stack.host_end(c);
                served = true;
            }
        }
        if got.iter().any(|e| matches!(e, GuestEvent::End(_))) {
            break;
        }
        h.step();
    }
    assert!(conn.is_some());
    assert!(
        matches!(&got[0], GuestEvent::Head { status: 200, .. }),
        "{got:?}"
    );
    let body: Vec<u8> = got
        .iter()
        .filter_map(|e| match e {
            GuestEvent::Data(_, d) => Some(d.clone()),
            _ => None,
        })
        .flatten()
        .collect();
    assert_eq!(body, b"hello");
}

#[test]
fn guest_connections_to_the_gateway_reach_the_host_listener() {
    let mut h = Harness::new(Router::default());
    let gw = NetConfig::default().gateway_ip;
    h.stack.host_listen(5173).unwrap();
    let s = h.connect(gw, 5173);
    let mut hev = Vec::new();
    run_host(&mut h, &mut hev, |e| !accepted(e).is_empty());
    let (c, port) = accepted(&hev)[0];
    assert_eq!(port, 5173);

    h.send(s, b"ping");
    run_host(&mut h, &mut hev, |e| data_of(e, c) == b"ping");
    h.stack.host_send(c, b"pong");
    let mut back = Vec::new();
    h.run_until(|h| {
        back.extend(h.recv_all(s));
        back == b"pong"
    });

    // The guest closes first, then the process.
    h.tcp(s).close();
    run_host(&mut h, &mut hev, |e| e.contains(&HostEvent::End(c)));
    h.stack.host_end(c);
    h.run_until(|h| !h.tcp(s).may_recv());
    h.run(50);
    assert_eq!(h.stack.host_connection_count(), 0);
    assert_eq!(h.stack.connection_count(), 0);
}

/// A server answers, ends and closes at once (node's http server with Connection: close): the page
/// still reads the whole response, slowly, and the guest too.
#[test]
fn a_close_after_the_end_delivers_what_was_sent() {
    let mut h = Harness::new(Router::default());
    h.stack.host_listen(5173).unwrap();
    let big: Vec<u8> = (0..3_000_000u32).map(|i| (i % 253) as u8).collect();
    let id = h.stack.inbound_connect(5173);
    let mut hev = Vec::new();
    run_host(&mut h, &mut hev, |e| !accepted(e).is_empty());
    let c = accepted(&hev)[0].0;
    h.stack.host_send(c, &big);
    h.stack.host_end(c);
    h.stack.host_abort(c);
    let mut got = Vec::new();
    let mut iev = Vec::new();
    for _ in 0..2000 {
        iev.extend(h.stack.inbound_events());
        got.extend(h.stack.inbound_read(id, 64 * 1024));
        assert!(!iev.contains(&InboundEvent::Reset(id)));
        if iev.contains(&InboundEvent::Closed(id)) {
            break;
        }
        h.step();
    }
    assert!(got == big, "{} of {} bytes", got.len(), big.len());
    // Nothing more for the process; the connection is gone (a late close is nothing).
    h.stack.inbound_close(id);
    h.run(2);
    assert!(h.stack.host_events().iter().all(|e| !matches!(
        e,
        HostEvent::Data(..) | HostEvent::End(_) | HostEvent::Reset(..)
    )));
    assert_eq!(h.stack.stats().inbound, 0);
    assert_eq!(h.stack.host_connection_count(), 0);

    // The guest's side (spliced): the same.
    let gw = NetConfig::default().gateway_ip;
    let s = h.connect(gw, 5173);
    let mut hev = Vec::new();
    run_host(&mut h, &mut hev, |e| !accepted(e).is_empty());
    let g = accepted(&hev)[0].0;
    h.stack.host_send(g, &big);
    h.stack.host_end(g);
    h.stack.host_abort(g);
    let mut back = Vec::new();
    h.run_until(|h| {
        back.extend(h.recv_all(s));
        !h.tcp(s).may_recv()
    });
    assert!(back == big, "{} of {} bytes", back.len(), big.len());
    // Without the end first, a close is a reset.
    let s2 = h.connect(gw, 5173);
    let mut hev = Vec::new();
    run_host(&mut h, &mut hev, |e| !accepted(e).is_empty());
    h.stack.host_abort(accepted(&hev)[0].0);
    h.run_until(|h| h.tcp(s2).state() == tcp::State::Closed);
}

#[test]
fn a_large_transfer_respects_the_window() {
    let mut h = Harness::new(Router::default());
    h.stack.host_listen(8080).unwrap();
    let id = h.stack.inbound_connect(8080);
    let mut hev = Vec::new();
    for e in h.stack.host_events() {
        hev.push(e);
    }
    let (c, _) = accepted(&hev)[0];
    let big = vec![7u8; HOST_WINDOW + 1000];
    let n = h.stack.inbound_write(id, &big);
    assert_eq!(n, HOST_WINDOW);
    assert_eq!(h.stack.inbound_send_capacity(id), 0);
    let mut iev = Vec::new();
    h.step();
    iev.extend(h.stack.inbound_events());
    assert!(!iev.contains(&InboundEvent::Writable(id)));
    let taken: usize = h
        .stack
        .host_events()
        .iter()
        .map(|e| match e {
            HostEvent::Data(_, d) => d.len(),
            _ => 0,
        })
        .sum();
    assert_eq!(taken, HOST_WINDOW);
    h.stack.host_ack(c, 4096);
    inbound(&mut h, &mut iev, |_, e| {
        e.contains(&InboundEvent::Writable(id))
    });
    assert_eq!(h.stack.inbound_write(id, &big[n..]), 1000);

    // A guest sending more than the window is held back until acknowledged.
    let gw = NetConfig::default().gateway_ip;
    let s = h.connect(gw, 8080);
    h.step();
    let mut hev = Vec::new();
    for e in h.stack.host_events() {
        hev.push(e);
    }
    let g = accepted(&hev)[0].0;
    let chunk = vec![1u8; 128 * 1024];
    let mut sent = 0;
    let mut got = 0;
    for _ in 0..4000 {
        if sent < 3 * HOST_WINDOW && h.tcp(s).can_send() {
            let k = h.tcp(s).send_slice(&chunk).unwrap();
            sent += k;
        }
        for e in h.stack.host_events() {
            if let HostEvent::Data(i, d) = e {
                assert_eq!(i, g);
                got += d.len();
            }
        }
        // Nothing acknowledged: at most one window arrives.
        assert!(got <= HOST_WINDOW);
        if got == HOST_WINDOW {
            break;
        }
        h.step();
    }
    assert_eq!(got, HOST_WINDOW);
    h.stack.host_ack(g, got);
    let mut more = 0;
    for _ in 0..200 {
        h.step();
        for e in h.stack.host_events() {
            if let HostEvent::Data(_, d) = e {
                more += d.len();
            }
        }
        if more > 0 {
            break;
        }
    }
    assert!(more > 0);
}

#[test]
fn ports_and_their_owners() {
    let mut h = Harness::new(Router::default());
    assert_eq!(h.stack.host_listen(5173), Ok(5173));
    assert_eq!(h.stack.host_listen(5173), Err("EADDRINUSE".into()));
    let any = h.stack.host_listen(0).unwrap();
    assert!(any >= 32768 && any != 5173);
    assert_ne!(h.stack.host_listen(0).unwrap(), any);

    // listen -> close -> listen (vite 8's probe): the current registration counts.
    let id = h.stack.inbound_connect(5173);
    let mut hev = Vec::new();
    run_host(&mut h, &mut hev, |e| !accepted(e).is_empty());
    let (c, _) = accepted(&hev)[0];
    h.stack.host_unlisten(5173);
    // Not listened: the page's connection goes to the guest (nothing there: reset).
    let refused = h.stack.inbound_connect(5173);
    let mut iev = Vec::new();
    inbound(&mut h, &mut iev, |_, e| {
        e.contains(&InboundEvent::Reset(refused))
    });
    assert_eq!(h.stack.host_listen(5173), Ok(5173));
    let again = h.stack.inbound_connect(5173);
    run_host(&mut h, &mut hev, |e| accepted(e).len() == 2);
    // The connection accepted before the close goes on.
    h.stack.host_send(c, b"still here");
    inbound(&mut h, &mut iev, |_, e| {
        e.contains(&InboundEvent::Readable(id))
    });
    assert_eq!(h.stack.inbound_read(id, 100), b"still here");

    // The process destroys a connection: the page sees a reset.
    h.stack.host_abort(c);
    inbound(&mut h, &mut iev, |_, e| {
        e.contains(&InboundEvent::Reset(id))
    });
    // The page aborts one: the process sees a reset.
    h.stack.inbound_abort(again);
    let c2 = accepted(&hev)[1].0;
    run_host(&mut h, &mut hev, |e| {
        e.iter()
            .any(|x| matches!(x, HostEvent::Reset(i, _) if *i == c2))
    });
    h.run(2);
    assert_eq!(h.stack.stats().inbound, 0);
    assert_eq!(h.stack.host_connection_count(), 0);
}

#[test]
fn guest_connections_after_unlisten_are_not_spliced() {
    let mut h = Harness::new(Router::default());
    let gw = NetConfig::default().gateway_ip;
    h.stack.host_listen(5173).unwrap();
    let s = h.connect(gw, 5173);
    let mut hev = Vec::new();
    run_host(&mut h, &mut hev, |e| !accepted(e).is_empty());
    let c = accepted(&hev)[0].0;
    h.stack.host_unlisten(5173);

    // A new connection is the gateway's as before (the router's, not the process's).
    let _s2 = h.connect(gw, 5173);
    h.run(20);
    assert_eq!(accepted(&h.stack.host_events()).len(), 0);
    assert_eq!(h.stack.connection_count(), 1);

    // The process destroys the first one: the guest sees a reset.
    h.stack.host_abort(c);
    h.run_until(|h| h.tcp(s).state() == tcp::State::Closed);
}

/// A host process connects to the pod's localhost where another host process listens: joined in the
/// gateway, without the guest.
#[test]
fn host_to_host_on_localhost() {
    let mut h = Harness::new(Router::default());
    assert!(h.stack.host_connect_local(5173).is_err());
    h.stack.host_listen(5173).unwrap();
    let a = h.stack.host_connect_local(5173).unwrap();
    let mut hev = Vec::new();
    run_host(&mut h, &mut hev, |e| !accepted(e).is_empty());
    let (b, port) = accepted(&hev)[0];
    assert_eq!(port, 5173);
    let big: Vec<u8> = (0..3_000_000u32).map(|i| (i % 251) as u8).collect();
    h.stack.host_send(a, &big);
    h.stack.host_send(b, b"pong");
    run_host(&mut h, &mut hev, |e| {
        data_of(e, b).len() == big.len() && data_of(e, a) == b"pong"
    });
    assert!(data_of(&hev, b) == big);
    h.stack.host_end(a);
    run_host(&mut h, &mut hev, |e| e.contains(&HostEvent::End(b)));
    h.stack.host_send(b, b"late");
    h.stack.host_end(b);
    run_host(&mut h, &mut hev, |e| e.contains(&HostEvent::End(a)));
    assert_eq!(data_of(&hev, a), b"ponglate");
    h.run(2);
    assert_eq!(h.stack.host_connection_count(), 0);

    // A reset passes across.
    let a = h.stack.host_connect_local(5173).unwrap();
    let mut hev = Vec::new();
    run_host(&mut h, &mut hev, |e| !accepted(e).is_empty());
    let b = accepted(&hev)[0].0;
    h.stack.host_abort(b);
    run_host(&mut h, &mut hev, |e| {
        e.iter()
            .any(|x| matches!(x, HostEvent::Reset(i, _) if *i == a))
    });
    h.run(2);
    assert_eq!(h.stack.host_connection_count(), 0);
}

/// A host connection into the guest (HostConnect's one-time listener): the gateway dials the guest's
/// port and splices it to the process.
#[test]
fn host_into_the_guest() {
    let mut h = Harness::new(Router::default());
    let l = h.listen(4000);
    let c = h.stack.host_connect_guest(4000);
    h.run_until(|h| h.tcp(l).may_send());
    h.stack.host_send(c, b"GET /");
    let mut got = Vec::new();
    h.run_until(|h| {
        got.extend(h.recv_all(l));
        got == b"GET /"
    });
    h.send(l, b"200 OK");
    h.tcp(l).close();
    let mut hev = Vec::new();
    run_host(&mut h, &mut hev, |e| {
        data_of(e, c) == b"200 OK" && e.contains(&HostEvent::End(c))
    });
    h.stack.host_end(c);
    h.run(60);
    assert_eq!(h.stack.host_connection_count(), 0);

    // Nothing listening there: refused.
    let r = h.stack.host_connect_guest(4001);
    let mut hev = Vec::new();
    run_host(&mut h, &mut hev, |e| {
        e.iter().any(
            |x| matches!(x, HostEvent::Reset(i, why) if *i == r && why == "connection refused"),
        )
    });
    assert_eq!(h.stack.host_connection_count(), 0);
}
