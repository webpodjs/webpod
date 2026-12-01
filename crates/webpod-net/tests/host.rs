//! Host connections: sockets of node processes running on the page reach the
//! gateway as byte streams and go through the same router and egress as guest connections.

mod common;

use std::net::Ipv4Addr;

use common::{Ev, Harness, head, parse_response};
use webpod_net::{
    HOST_WINDOW, HostConnId, HostEvent, HostMatch, Protocol, Route, Router, Rule, Target,
};

/// Steps until f says done, collecting the host events (acknowledging data as it comes).
fn run_host(h: &mut Harness, mut f: impl FnMut(&[HostEvent]) -> bool) -> Vec<HostEvent> {
    let mut all = Vec::new();
    for _ in 0..2000 {
        for e in h.stack.host_events() {
            if let HostEvent::Data(id, d) = &e {
                h.stack.host_ack(*id, d.len());
            }
            all.push(e);
        }
        if f(&all) {
            return all;
        }
        h.step();
    }
    panic!("condition not reached: {all:?}");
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

fn reset_of(evs: &[HostEvent], id: HostConnId) -> Option<String> {
    evs.iter().find_map(|e| match e {
        HostEvent::Reset(i, why) if *i == id => Some(why.clone()),
        _ => None,
    })
}

#[test]
fn https_through_plaintext_tls_is_fetched() {
    let mut h = Harness::new(Router::default());
    let ip = h.stack.host_lookup("registry.npmjs.org");
    assert_eq!(h.stack.dns.pool.name_of(ip), Some("registry.npmjs.org"));
    let c = h.stack.host_connect(ip, 443).unwrap();
    h.stack
        .host_start_tls(c, Some("registry.npmjs.org"))
        .unwrap();
    h.stack.host_send(
        c,
        b"GET /react HTTP/1.1\r\nHost: registry.npmjs.org\r\nAccept: application/json\r\nConnection: keep-alive\r\n\r\n",
    );
    h.run_until(|h| !h.egress.starts().is_empty());
    let (id, req) = h.egress.starts()[0].clone();
    assert_eq!(req.method, "GET");
    assert_eq!(req.url, "https://registry.npmjs.org/react");
    assert!(matches!(
        &h.egress.events[0],
        Ev::Start(_, Route::BrowserFetch, _)
    ));

    h.stack
        .http_response_head(id, head(200, &[("Content-Type", "application/json")]));
    h.stack.http_response_data(id, b"{\"name\":\"react\"}");
    h.stack.http_response_end(id);
    let evs = run_host(&mut h, |evs| parse_response(&data_of(evs, c)).is_some());
    let resp = parse_response(&data_of(&evs, c)).unwrap();
    assert_eq!(resp.status, 200);
    assert_eq!(resp.body, b"{\"name\":\"react\"}");
    assert_eq!(resp.header("content-type"), Some("application/json"));

    // The process closes; the connection goes away.
    h.stack.host_end(c);
    run_host(&mut h, |evs| evs.contains(&HostEvent::End(c)));
    h.run(5);
    assert_eq!(h.stack.host_connection_count(), 0);
    assert_eq!(h.stack.connection_count(), 0);
}

#[test]
fn plain_http_and_the_sni_less_name_of_a_fake_ip() {
    let mut h = Harness::new(Router::default());
    let ip = h.stack.host_lookup("example.com");
    let c = h.stack.host_connect(ip, 80).unwrap();
    h.stack
        .host_send(c, b"GET /x HTTP/1.1\r\nHost: example.com\r\n\r\n");
    h.run_until(|h| !h.egress.starts().is_empty());
    assert_eq!(h.egress.starts()[0].1.url, "http://example.com/x");

    // tls.connect without a servername: the fake IP's name.
    let c = h.stack.host_connect(ip, 443).unwrap();
    h.stack.host_start_tls(c, None).unwrap();
    h.stack
        .host_send(c, b"GET /y HTTP/1.1\r\nHost: example.com\r\n\r\n");
    h.run_until(|h| h.egress.starts().len() == 2);
    assert_eq!(h.egress.starts()[1].1.url, "https://example.com/y");
}

#[test]
fn routing_policy_applies_to_host_connections() {
    let mut router = Router::default();
    router.rules.push(Rule {
        host: HostMatch::parse("*.internal.example"),
        ports: None,
        protocol: None,
        route: Route::Deny,
    });
    router.rules.push(Rule {
        host: HostMatch::parse("pkgs.example"),
        ports: None,
        protocol: Some(Protocol::Tls),
        route: Route::CorsProxy("https://proxy.example".into()),
    });
    let mut h = Harness::new(router);

    // Denied HTTPS: reset, with the reason.
    let ip = h.stack.host_lookup("db.internal.example");
    let c = h.stack.host_connect(ip, 443).unwrap();
    h.stack
        .host_start_tls(c, Some("db.internal.example"))
        .unwrap();
    h.stack
        .host_send(c, b"GET / HTTP/1.1\r\nHost: db.internal.example\r\n\r\n");
    let evs = run_host(&mut h, |evs| reset_of(evs, c).is_some());
    assert_eq!(
        reset_of(&evs, c).as_deref(),
        Some("denied by the network policy")
    );

    // Denied plain HTTP: the 502 a guest gets.
    let c = h.stack.host_connect(ip, 80).unwrap();
    h.stack
        .host_send(c, b"GET / HTTP/1.1\r\nHost: db.internal.example\r\n\r\n");
    let evs = run_host(&mut h, |evs| parse_response(&data_of(evs, c)).is_some());
    let resp = parse_response(&data_of(&evs, c)).unwrap();
    assert_eq!(resp.status, 502);
    assert_eq!(resp.header("x-webpod-error"), Some("denied"));

    // A CORS proxy route for TLS.
    let ip = h.stack.host_lookup("pkgs.example");
    let c = h.stack.host_connect(ip, 443).unwrap();
    h.stack.host_start_tls(c, Some("pkgs.example")).unwrap();
    h.stack
        .host_send(c, b"GET /a HTTP/1.1\r\nHost: pkgs.example\r\n\r\n");
    h.run_until(|h| !h.egress.starts().is_empty());
    assert!(
        matches!(&h.egress.events[0], Ev::Start(_, Route::CorsProxy(u), r) if u == "https://proxy.example" && r.url == "https://pkgs.example/a")
    );
    assert!(h.egress.starts().len() == 1);
}

#[test]
fn loopback_is_refused() {
    let mut h = Harness::new(Router::default());
    assert_eq!(h.stack.host_lookup("localhost"), Ipv4Addr::LOCALHOST);
    let err = h.stack.host_connect(Ipv4Addr::LOCALHOST, 5173).unwrap_err();
    assert!(err.starts_with("connection refused"), "{err}");
    assert_eq!(h.stack.host_connection_count(), 0);
    assert!(h.egress.events.is_empty());
}

#[test]
fn raw_tcp_is_denied_by_default_and_relayed_when_routed() {
    let mut h = Harness::new(Router::default());
    let ip = h.stack.host_lookup("db.example.com");
    let c = h.stack.host_connect(ip, 5432).unwrap();
    h.stack.host_send(c, b"\x00\x00\x00\x08\x04\xd2\x16\x2f");
    let evs = run_host(&mut h, |evs| reset_of(evs, c).is_some());
    assert_eq!(
        reset_of(&evs, c).as_deref(),
        Some("denied by the network policy")
    );

    let router = Router {
        default_tcp: Route::Relay("relay".into()),
        ..Default::default()
    };
    let mut h = Harness::new(router);
    h.egress.streams_supported = true;
    let ip = h.stack.host_lookup("github.com");
    let c = h.stack.host_connect(ip, 22).unwrap();
    h.run_until(|h| h.egress.events.iter().any(|e| matches!(e, Ev::Open(..))));
    let Some(Ev::Open(sid, route, target)) = h.egress.events.first().cloned() else {
        panic!()
    };
    assert_eq!(route, Route::Relay("relay".into()));
    assert_eq!(
        target,
        Target {
            host: "github.com".into(),
            port: 22
        }
    );
    h.stack.stream_data(sid, b"SSH-2.0-Relay\r\n");
    let evs = run_host(&mut h, |evs| data_of(evs, c) == b"SSH-2.0-Relay\r\n");
    assert!(reset_of(&evs, c).is_none());
    h.stack.host_send(c, b"SSH-2.0-Host\r\n");
    h.run_until(|h| h.egress.has(&Ev::Send(sid, b"SSH-2.0-Host\r\n".to_vec())));
    h.stack.host_end(c);
    h.run_until(|h| h.egress.has(&Ev::Close(sid)));
    h.stack.stream_closed(sid);
    run_host(&mut h, |evs| evs.contains(&HostEvent::End(c)));
    h.run(5);
    assert_eq!(h.stack.host_connection_count(), 0);
}

#[test]
fn what_host_mode_cannot_carry_is_refused_with_a_reason() {
    let mut router = Router::default();
    router.rules.push(Rule {
        host: HostMatch::parse("relayed.example"),
        ports: None,
        protocol: Some(Protocol::Tls),
        route: Route::Relay("relay".into()),
    });
    let mut h = Harness::new(router);

    // TLS that is not HTTP (a database over TLS).
    let ip = h.stack.host_lookup("db.example.com");
    let c = h.stack.host_connect(ip, 5432).unwrap();
    h.stack.host_start_tls(c, Some("db.example.com")).unwrap();
    h.stack.host_send(c, b"\x00\x00\x00\x08\x04\xd2\x16\x2f");
    let evs = run_host(&mut h, |evs| reset_of(evs, c).is_some());
    assert!(
        reset_of(&evs, c)
            .unwrap()
            .starts_with("unsupported: TLS that does not carry HTTP")
    );

    // TLS whose route is a relay: the relay needs the real TLS bytes.
    let ip = h.stack.host_lookup("relayed.example");
    let c = h.stack.host_connect(ip, 443).unwrap();
    h.stack.host_start_tls(c, Some("relayed.example")).unwrap();
    h.stack
        .host_send(c, b"GET / HTTP/1.1\r\nHost: relayed.example\r\n\r\n");
    let evs = run_host(&mut h, |evs| reset_of(evs, c).is_some());
    assert!(
        reset_of(&evs, c)
            .unwrap()
            .starts_with("unsupported: TLS through a relay")
    );

    // STARTTLS: TLS after plaintext.
    let ip = h.stack.host_lookup("mail.example.com");
    let c = h.stack.host_connect(ip, 587).unwrap();
    h.stack.host_send(c, b"EHLO x\r\n");
    assert!(h.stack.host_start_tls(c, Some("mail.example.com")).is_err());
    assert!(h.egress.starts().is_empty());
}

#[test]
fn abort_cancels_the_exchange() {
    let mut h = Harness::new(Router::default());
    let ip = h.stack.host_lookup("example.com");
    let c = h.stack.host_connect(ip, 80).unwrap();
    h.stack
        .host_send(c, b"GET /slow HTTP/1.1\r\nHost: example.com\r\n\r\n");
    h.run_until(|h| !h.egress.starts().is_empty());
    let id = h.egress.starts()[0].0;
    h.stack.host_abort(c);
    h.run_until(|h| h.egress.has(&Ev::Cancel(id)));
    assert_eq!(h.stack.host_connection_count(), 0);
    // Nothing is reported for a connection the process destroyed.
    assert!(h.stack.host_events().is_empty());
}

#[test]
fn the_window_holds_data_until_acknowledged() {
    let mut h = Harness::new(Router::default());
    let ip = h.stack.host_lookup("example.com");
    let c = h.stack.host_connect(ip, 80).unwrap();
    h.stack
        .host_send(c, b"GET /big HTTP/1.1\r\nHost: example.com\r\n\r\n");
    h.run_until(|h| !h.egress.starts().is_empty());
    let id = h.egress.starts()[0].0;
    let body = vec![7u8; 3 * HOST_WINDOW];
    h.stack.http_response_head(
        id,
        head(200, &[("Content-Length", &body.len().to_string())]),
    );
    let mut sent = 0;
    let mut got = 0;
    for _ in 0..4000 {
        while sent < body.len() && h.stack.http_response_capacity(id) > 0 {
            let n = h
                .stack
                .http_response_capacity(id)
                .min(body.len() - sent)
                .min(64 * 1024);
            h.stack.http_response_data(id, &body[sent..sent + n]);
            sent += n;
        }
        if sent == body.len() {
            h.stack.http_response_end(id);
        }
        h.step();
        let mut unacked = 0;
        for e in h.stack.host_events() {
            if let HostEvent::Data(_, d) = e {
                unacked += d.len();
            }
        }
        // Not acknowledged yet: never more than the window outstanding.
        assert!(unacked <= HOST_WINDOW, "{unacked} bytes outstanding");
        h.stack.host_ack(c, unacked);
        got += unacked;
        if got > body.len() {
            break;
        }
    }
    assert!(got > body.len(), "head and body delivered ({got} bytes)");
}
