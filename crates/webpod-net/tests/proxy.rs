mod common;

use std::net::Ipv4Addr;

use common::{Ev, Harness, head, parse_response, read_response};
use smoltcp::socket::{dns, tcp};
use smoltcp::wire::{DnsQueryType, IpAddress};
use webpod_net::{
    EgressError, EgressErrorKind, HostMatch, HttpResponseHead, Protocol, RESPONSE_HIGH_WATER,
    RequestBody, Route, Router, Rule, Target,
};

#[test]
fn dhcp_lease_and_dns_fake_ip() {
    let mut h = Harness::new_unconfigured(Router::default());
    let (cidr, router, dns) = h.dhcp();
    assert_eq!(cidr.address(), Ipv4Addr::new(192, 168, 127, 2));
    assert_eq!(cidr.prefix_len(), 24);
    assert_eq!(router, Some(Ipv4Addr::new(192, 168, 127, 1)));
    assert_eq!(dns, vec![Ipv4Addr::new(192, 168, 127, 1)]);

    let servers = [IpAddress::Ipv4(Ipv4Addr::new(192, 168, 127, 1))];
    let dh = h.sockets.add(dns::Socket::new(&servers, vec![]));
    let q = h
        .sockets
        .get_mut::<dns::Socket>(dh)
        .start_query(h.iface.context(), "registry.npmjs.org", DnsQueryType::A)
        .unwrap();
    let mut addrs = None;
    for _ in 0..500 {
        h.step();
        match h.sockets.get_mut::<dns::Socket>(dh).get_query_result(q) {
            Ok(a) => {
                addrs = Some(a);
                break;
            }
            Err(dns::GetQueryResultError::Pending) => {}
            Err(e) => panic!("dns: {e:?}"),
        }
    }
    let addrs = addrs.expect("dns answer");
    let IpAddress::Ipv4(ip) = addrs[0];
    assert_eq!(ip.octets()[0..2], [198, 18]);
    assert_eq!(h.stack.dns.pool.name_of(ip), Some("registry.npmjs.org"));
}

#[test]
fn http_get_non_2xx_keeps_body_headers_and_streams() {
    let mut h = Harness::new(Router::default());
    let ip = h.stack.dns.resolve("example.com");
    let s = h.connect(ip, 80);
    h.send(
        s,
        b"GET /missing?x=1 HTTP/1.1\r\nHost: example.com\r\nUser-Agent: curl/8\r\nAccept: */*\r\n\r\n",
    );
    h.run_until(|h| !h.egress.starts().is_empty());
    let (id, req) = h.egress.starts()[0].clone();
    assert_eq!(req.method, "GET");
    assert_eq!(req.url, "http://example.com/missing?x=1");
    assert_eq!(req.body, RequestBody::Empty);
    assert!(
        req.headers
            .iter()
            .any(|(n, v)| n == "User-Agent" && v == "curl/8")
    );
    assert!(
        !req.headers
            .iter()
            .any(|(n, _)| n.eq_ignore_ascii_case("host"))
    );
    assert!(h.egress.has(&Ev::BodyEnd(id)));

    // Head first: the guest must see the status line before any body arrives.
    h.stack.http_response_head(
        id,
        head(
            404,
            &[
                ("Content-Type", "application/json"),
                ("Vary", "Accept, Origin"),
                ("ETag", "\"abc\""),
            ],
        ),
    );
    h.run(10);
    let early = h.recv_all(s);
    let early = String::from_utf8(early).unwrap();
    assert!(early.starts_with("HTTP/1.1 404 Not Found\r\n"), "{early}");
    assert!(early.ends_with("\r\n\r\n"));

    h.stack.http_response_data(id, b"{\"error\":");
    h.run(3);
    h.stack.http_response_data(id, b"\"not found\"}");
    h.stack.http_response_end(id);
    let mut all = early.into_bytes();
    let resp = loop {
        all.extend(h.recv_all(s));
        if let Some(r) = parse_response(&all) {
            break r;
        }
        h.step();
    };
    assert_eq!(resp.status, 404);
    assert_eq!(resp.body, b"{\"error\":\"not found\"}");
    assert_eq!(resp.header("content-type"), Some("application/json"));
    assert_eq!(resp.header("etag"), Some("\"abc\""));
    assert_eq!(resp.all("vary"), vec!["Accept", "Origin"]);
    assert_eq!(resp.header("connection"), Some("keep-alive"));
}

#[test]
fn keep_alive_and_pipelining() {
    let mut h = Harness::new(Router::default());
    let ip = h.stack.dns.resolve("api.example.com");
    let s = h.connect(ip, 8080);
    h.send(
        s,
        b"GET /1 HTTP/1.1\r\nHost: api.example.com:8080\r\n\r\nGET /2 HTTP/1.1\r\nHost: api.example.com:8080\r\n\r\n",
    );
    h.run_until(|h| !h.egress.starts().is_empty());
    h.run(5);
    // Second request waits for the first response.
    assert_eq!(h.egress.starts().len(), 1);
    let (id1, r1) = h.egress.starts()[0].clone();
    assert_eq!(r1.url, "http://api.example.com:8080/1");
    // As a CORS proxy hands it over (not decoded): its Content-Length frames the body.
    h.stack.http_response_head(
        id1,
        HttpResponseHead {
            body_decoded: false,
            ..head(200, &[("Content-Length", "3")])
        },
    );
    h.stack.http_response_data(id1, b"one");
    h.stack.http_response_end(id1);
    h.run_until(|h| h.egress.starts().len() == 2);
    let (id2, r2) = h.egress.starts()[1].clone();
    assert_eq!(r2.url, "http://api.example.com:8080/2");
    h.stack.http_response_head(id2, head(200, &[]));
    h.stack.http_response_data(id2, b"two");
    h.stack.http_response_end(id2);

    let mut buf = Vec::new();
    let (a, b) = loop {
        buf.extend(h.recv_all(s));
        if let Some(a) = parse_response(&buf) {
            if let Some(b) = parse_response(&a.rest) {
                break (a, b);
            }
        }
        h.step();
    };
    assert_eq!(a.body, b"one");
    assert_eq!(a.header("content-length"), Some("3"));
    assert_eq!(b.body, b"two");
    assert_eq!(b.header("transfer-encoding"), Some("chunked"));
    assert_eq!(h.stack.connection_count(), 1);
}

#[test]
fn chunked_upload_with_expect_continue() {
    let mut h = Harness::new(Router::default());
    let ip = h.stack.dns.resolve("upload.example.com");
    let s = h.connect(ip, 80);
    h.send(
        s,
        b"POST /up HTTP/1.1\r\nHost: upload.example.com\r\nTransfer-Encoding: chunked\r\nExpect: 100-continue\r\nContent-Type: text/plain\r\n\r\n",
    );
    h.run_until(|h| !h.egress.starts().is_empty());
    let (id, req) = h.egress.starts()[0].clone();
    assert_eq!(req.body, RequestBody::Streaming);
    assert!(
        !req.headers
            .iter()
            .any(|(n, _)| n.eq_ignore_ascii_case("expect")
                || n.eq_ignore_ascii_case("transfer-encoding"))
    );
    let cont = loop {
        let b = h.recv_all(s);
        if !b.is_empty() {
            break b;
        }
        h.step();
    };
    assert_eq!(cont, b"HTTP/1.1 100 Continue\r\n\r\n");
    h.send(s, b"5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n");
    h.run_until(|h| h.egress.has(&Ev::BodyEnd(id)));
    assert_eq!(h.egress.body_of(id), b"hello world");

    h.stack
        .http_response_head(id, head(201, &[("Content-Length", "0")]));
    h.stack.http_response_end(id);
    let r = read_response(&mut h, s);
    assert_eq!(r.status, 201);
}

#[test]
fn egress_error_becomes_502_with_diagnostics() {
    let mut h = Harness::new(Router::default());
    let ip = h.stack.dns.resolve("nocors.example.com");
    let s = h.connect(ip, 80);
    h.send(s, b"GET / HTTP/1.1\r\nHost: nocors.example.com\r\n\r\n");
    h.run_until(|h| !h.egress.starts().is_empty());
    let (id, _) = h.egress.starts()[0].clone();
    h.stack.http_response_error(
        id,
        EgressError::new(EgressErrorKind::Cors, "blocked by CORS policy"),
    );
    let r = read_response(&mut h, s);
    assert_eq!(r.status, 502);
    assert_eq!(r.header("x-webpod-error"), Some("cors"));
    assert!(String::from_utf8_lossy(&r.body).contains("blocked by CORS policy"));
    // Error responses close the connection.
    h.run_until(|h| !h.tcp(s).may_recv());
}

#[test]
fn decoded_body_is_rechunked_and_mid_body_error_resets() {
    let mut h = Harness::new(Router::default());
    let ip = h.stack.dns.resolve("gz.example.com");
    let s = h.connect(ip, 80);
    h.send(s, b"GET / HTTP/1.1\r\nHost: gz.example.com\r\n\r\n");
    h.run_until(|h| !h.egress.starts().is_empty());
    let (id, _) = h.egress.starts()[0].clone();
    h.stack.http_response_head(
        id,
        head(
            200,
            &[("Content-Encoding", "gzip"), ("Content-Length", "20")],
        ),
    );
    h.stack
        .http_response_data(id, b"decompressed text that is longer than 20");
    h.stack.http_response_end(id);
    let r = read_response(&mut h, s);
    assert_eq!(r.body, b"decompressed text that is longer than 20");
    assert_eq!(r.header("content-encoding"), None);
    assert_eq!(r.header("x-webpod-content-encoding"), Some("gzip"));

    // Second request: error after the head -> connection reset.
    h.send(s, b"GET /2 HTTP/1.1\r\nHost: gz.example.com\r\n\r\n");
    h.run_until(|h| h.egress.starts().len() == 2);
    let (id, _) = h.egress.starts()[1].clone();
    h.stack
        .http_response_head(id, head(200, &[("Content-Length", "100")]));
    h.stack.http_response_data(id, b"partial");
    h.stack
        .http_response_error(id, EgressError::new(EgressErrorKind::Network, "reset"));
    h.run_until(|h| h.tcp(s).state() == tcp::State::Closed);
}

///: a browser's fetch decodes the body and hands over Content-Length but not
/// Content-Encoding (no CORS-safelisted header) unless the server exposes it: the length is the
/// gzip body's, shorter than the decoded one, which the guest gets whole, chunked.
#[test]
fn decoded_body_with_a_hidden_coding_is_not_cut() {
    let mut h = Harness::new(Router::default());
    let ip = h.stack.dns.resolve("pypi.example.com");
    let s = h.connect(ip, 80);
    h.send(
        s,
        b"GET /pypi/six/json HTTP/1.1\r\nHost: pypi.example.com\r\n\r\n",
    );
    h.run_until(|h| !h.egress.starts().is_empty());
    let (id, _) = h.egress.starts()[0].clone();
    h.stack.http_response_head(
        id,
        head(
            200,
            &[
                ("Content-Type", "application/json"),
                ("Content-Length", "12"),
            ],
        ),
    );
    let body =
        b"{\"info\":{\"name\":\"six\",\"summary\":\"Python 2 and 3 compatibility utilities\"}}";
    h.stack.http_response_data(id, &body[..40]);
    h.run(3);
    h.stack.http_response_data(id, &body[40..]);
    h.stack.http_response_end(id);
    let r = read_response(&mut h, s);
    assert_eq!(r.body, body);
    assert_eq!(r.header("content-length"), None);
    assert_eq!(r.header("transfer-encoding"), Some("chunked"));
    assert_eq!(r.header("connection"), Some("keep-alive"));
}

#[test]
fn guest_disconnect_cancels_exchange() {
    let mut h = Harness::new(Router::default());
    let ip = h.stack.dns.resolve("slow.example.com");
    let s = h.connect(ip, 80);
    h.send(s, b"GET /sse HTTP/1.1\r\nHost: slow.example.com\r\n\r\n");
    h.run_until(|h| !h.egress.starts().is_empty());
    let (id, _) = h.egress.starts()[0].clone();
    h.tcp(s).abort();
    h.run_until(|h| h.egress.has(&Ev::Cancel(id)));
    assert_eq!(h.stack.connection_count(), 0);
    // Late completions are ignored.
    h.stack.http_response_head(id, head(200, &[]));
    h.stack.http_response_data(id, b"x");
    h.stack.http_response_end(id);
    h.run(5);
}

#[test]
fn backpressure_capacity() {
    let mut h = Harness::new(Router::default());
    let ip = h.stack.dns.resolve("big.example.com");
    let s = h.connect(ip, 80);
    h.send(s, b"GET /big HTTP/1.1\r\nHost: big.example.com\r\n\r\n");
    h.run_until(|h| !h.egress.starts().is_empty());
    let (id, _) = h.egress.starts()[0].clone();
    let full = h.stack.http_response_capacity(id);
    assert_eq!(full, RESPONSE_HIGH_WATER);
    h.stack.http_response_head(id, head(200, &[]));
    let chunk = vec![b'x'; 64 * 1024];
    let mut sent = 0usize;
    while h.stack.http_response_capacity(id) > 0 {
        h.stack.http_response_data(id, &chunk);
        sent += chunk.len();
    }
    assert!(h.stack.http_response_capacity(id) == 0);
    // Draining by the guest frees capacity again.
    let mut got = 0usize;
    for _ in 0..2000 {
        got += h.recv_all(s).len();
        h.step();
        if h.stack.http_response_capacity(id) == full {
            break;
        }
    }
    assert_eq!(h.stack.http_response_capacity(id), full);
    h.stack.http_response_end(id);
    for _ in 0..200 {
        got += h.recv_all(s).len();
        h.step();
    }
    assert!(got > sent, "head + chunk framing + body: {got} > {sent}");
}

#[test]
fn raw_tcp_denied_by_default_and_relayed_when_routed() {
    let mut h = Harness::new(Router::default());
    let ip = h.stack.dns.resolve("db.example.com");
    let s = h.connect(ip, 5432);
    h.send(s, b"\x00\x00\x00\x08\x04\xd2\x16\x2f");
    h.run_until(|h| h.tcp(s).state() == tcp::State::Closed);

    let mut router = Router::default();
    router.rules.push(Rule {
        host: HostMatch::Any,
        ports: Some((22, 22)),
        protocol: Some(Protocol::Tcp),
        route: Route::Relay("edge".into()),
    });
    let mut h = Harness::new(router);
    h.egress.streams_supported = true;
    let ip = h.stack.dns.resolve("github.com");
    let s = h.connect(ip, 22);
    // SSH: the server speaks first, so the sniff timeout decides.
    h.run_until(|h| h.egress.events.iter().any(|e| matches!(e, Ev::Open(..))));
    let Some(Ev::Open(sid, route, target)) = h.egress.events.first().cloned() else {
        panic!()
    };
    assert_eq!(route, Route::Relay("edge".into()));
    assert_eq!(
        target,
        Target {
            host: "github.com".into(),
            port: 22
        }
    );
    h.stack.stream_data(sid, b"SSH-2.0-Relay\r\n");
    let mut got = Vec::new();
    h.run_until(|h| {
        got.extend(h.recv_all(s));
        got == b"SSH-2.0-Relay\r\n"
    });
    h.send(s, b"SSH-2.0-Guest\r\n");
    h.run_until(|h| h.egress.has(&Ev::Send(sid, b"SSH-2.0-Guest\r\n".to_vec())));
    h.tcp(s).close();
    h.run_until(|h| h.egress.has(&Ev::Close(sid)));
    h.stack.stream_closed(sid);
    h.run_until(|h| h.stack.connection_count() == 0);
}

#[test]
fn slow_first_bytes_are_still_sniffed_when_raw_tcp_is_denied() {
    // An emulated guest can take seconds between connect and its first bytes (a TLS client
    // generating its key share): with raw TCP denied the stack keeps waiting instead of
    // resetting, and only gives up after sniff_wait_ms.
    let mut h = Harness::new(Router::default());
    let ip = h.stack.dns.resolve("slow.example.com");
    let s = h.connect(ip, 80);
    h.run(2000); // 10 s of silence
    assert!(h.tcp(s).may_send(), "still open after 10 s");
    h.send(s, b"GET / HTTP/1.1\r\nHost: slow.example.com\r\n\r\n");
    h.run_until(|h| !h.egress.starts().is_empty());

    let silent = h.connect(ip, 80);
    h.run(12_100); // 60.5 s
    assert_eq!(h.tcp(silent).state(), tcp::State::Closed);
}

#[test]
fn tls_ports_wait_for_the_client_even_with_a_relay() {
    // A relay could carry the connection raw, but on TLS ports the client speaks first: wait
    // for the ClientHello rather than tunnel a slow client past interception.
    let router = Router {
        default_tcp: Route::Relay("edge".into()),
        ..Router::default()
    };
    let mut h = Harness::new(router);
    h.egress.streams_supported = true;
    let ip = h.stack.dns.resolve("api.example.com");
    let s = h.connect(ip, 443);
    h.run(1000); // 5 s
    assert!(h.egress.events.is_empty(), "{:?}", h.egress.events);
    assert!(h.tcp(s).may_send());
    // Elsewhere a silent connection goes to the relay after sniff_timeout_ms.
    let other = h.connect(ip, 7000);
    h.run(500); // 2.5 s
    assert!(
        h.egress
            .events
            .iter()
            .any(|e| matches!(e, Ev::Open(_, _, t) if t.port == 7000))
    );
    assert!(h.tcp(other).may_send());
}

#[test]
fn server_first_ports_without_a_route_are_reset_at_once() {
    let mut h = Harness::new(Router::default());
    let ip = h.stack.dns.resolve("mail.example.com");
    let s = h.connect(ip, 25);
    h.run(40); // 200 ms
    assert_eq!(h.tcp(s).state(), tcp::State::Closed);
}

#[test]
fn server_first_ports_go_to_their_relay_without_waiting() {
    let router = Router {
        default_tcp: Route::Relay("edge".into()),
        ..Router::default()
    };
    let mut h = Harness::new(router);
    h.egress.streams_supported = true;
    let ip = h.stack.dns.resolve("mail.example.com");
    let _s = h.connect(ip, 25);
    let t0 = h.now;
    h.run_until(|h| h.egress.events.iter().any(|e| matches!(e, Ev::Open(..))));
    assert!(h.now - t0 < 100, "opened after {} ms", h.now - t0);
}

#[test]
fn tls_sni_routes_to_relay() {
    let mut router = Router::default();
    router.rules.push(Rule {
        host: HostMatch::parse("*.internal.example"),
        ports: None,
        protocol: Some(Protocol::Tls),
        route: Route::Relay("selfhosted".into()),
    });
    let mut h = Harness::new(router);
    h.egress.streams_supported = true;
    // Connect by raw IP; the name only comes from SNI.
    let s = h.connect(Ipv4Addr::new(203, 0, 113, 7), 443);
    let hello = client_hello("git.internal.example");
    h.send(s, &hello);
    h.run_until(|h| h.egress.events.iter().any(|e| matches!(e, Ev::Open(..))));
    let Some(Ev::Open(sid, _, target)) = h.egress.events.first().cloned() else {
        panic!()
    };
    assert_eq!(target.host, "git.internal.example");
    assert_eq!(target.port, 443);
    h.run_until(|h| h.egress.has(&Ev::Send(sid, hello.clone())));
}

#[test]
fn denied_http_route_gets_502() {
    let mut router = Router::default();
    router.rules.push(Rule {
        host: HostMatch::parse("169.254.0.0/16"),
        ports: None,
        protocol: None,
        route: Route::Deny,
    });
    let mut h = Harness::new(router);
    let s = h.connect(Ipv4Addr::new(169, 254, 169, 254), 80);
    h.send(
        s,
        b"GET /latest/meta-data HTTP/1.1\r\nHost: 169.254.169.254\r\n\r\n",
    );
    let r = read_response(&mut h, s);
    assert_eq!(r.status, 502);
    assert_eq!(r.header("x-webpod-error"), Some("denied"));
    assert!(h.egress.starts().is_empty());
}

fn client_hello(sni: &str) -> Vec<u8> {
    let name = sni.as_bytes();
    let mut ext = vec![0, 0];
    ext.extend_from_slice(&((name.len() + 5) as u16).to_be_bytes());
    ext.extend_from_slice(&((name.len() + 3) as u16).to_be_bytes());
    ext.push(0);
    ext.extend_from_slice(&(name.len() as u16).to_be_bytes());
    ext.extend_from_slice(name);
    let mut body = vec![3, 3];
    body.extend_from_slice(&[7u8; 32]);
    body.push(0);
    body.extend_from_slice(&[0, 2, 0x13, 0x01, 1, 0]);
    body.extend_from_slice(&(ext.len() as u16).to_be_bytes());
    body.extend_from_slice(&ext);
    let mut hs = vec![1];
    hs.extend_from_slice(&(body.len() as u32).to_be_bytes()[1..]);
    hs.extend_from_slice(&body);
    let mut rec = vec![0x16, 3, 1];
    rec.extend_from_slice(&(hs.len() as u16).to_be_bytes());
    rec.extend_from_slice(&hs);
    rec
}

#[test]
fn relay_stream_backpressure_and_unknown_fake_ip() {
    let mut router = Router::default();
    router.rules.push(Rule {
        host: HostMatch::Any,
        ports: Some((6379, 6379)),
        protocol: Some(Protocol::Tcp),
        route: Route::Relay("edge".into()),
    });
    let mut h = Harness::new(router);
    h.egress.streams_supported = true;
    h.egress.stream_credit = Some(1000);
    let ip = h.stack.dns.resolve("redis.example.com");
    let s = h.connect(ip, 6379);
    h.send(s, &[b'x'; 5000]);
    h.run_until(|h| h.egress.events.iter().any(|e| matches!(e, Ev::Send(..))));
    h.run(20);
    let sent: usize = h
        .egress
        .events
        .iter()
        .filter_map(|e| match e {
            Ev::Send(_, d) => Some(d.len()),
            _ => None,
        })
        .sum();
    assert_eq!(sent, 1000, "egress accepted only its credit");
    // Credit comes back: the rest flows, then the guest's FIN.
    h.egress.stream_credit = None;
    h.tcp(s).close();
    h.run_until(|h| h.egress.events.iter().any(|e| matches!(e, Ev::Close(_))));
    let sent: usize = h
        .egress
        .events
        .iter()
        .filter_map(|e| match e {
            Ev::Send(_, d) => Some(d.len()),
            _ => None,
        })
        .sum();
    assert_eq!(sent, 5000);

    // A fake IP nobody resolved: reset locally, never opened on the relay.
    let before = h.egress.events.len();
    let s = h.connect(Ipv4Addr::new(198, 18, 200, 1), 6379);
    h.send(s, b"PING\r\n");
    h.run_until(|h| h.tcp(s).state() == tcp::State::Closed);
    assert!(
        !h.egress.events[before..]
            .iter()
            .any(|e| matches!(e, Ev::Open(..)))
    );
}

#[test]
fn stream_error_resets_silent_guest_connection() {
    let mut router = Router::default();
    router.rules.push(Rule {
        host: HostMatch::Any,
        ports: None,
        protocol: Some(Protocol::Tcp),
        route: Route::Relay("edge".into()),
    });
    let mut h = Harness::new(router);
    h.egress.streams_supported = true;
    let s = h.connect(Ipv4Addr::new(10, 0, 0, 1), 80);
    h.run_until(|h| h.egress.events.iter().any(|e| matches!(e, Ev::Open(..))));
    let Some(Ev::Open(sid, ..)) = h.egress.events.first().cloned() else {
        panic!()
    };
    h.stack
        .stream_error(sid, EgressError::new(EgressErrorKind::Denied, "policy"));
    h.run_until(|h| h.tcp(s).state() == tcp::State::Closed);
    // The reset flow takes its stream with it (an aborted flow kept it: soak SOAK-LEAK in Firefox).
    h.run_until(|h| h.stack.stats().tcp_flows == 0);
    assert_eq!(h.stack.stats().streams, 0);
}

#[test]
fn egress_field_bytes_are_bytestrings_both_ways() {
    //: a guest request's header bytes reach the egress (browser fetch) as a ByteString, one char per byte, which
    // Headers.append takes (decoded as UTF-8, a value from 0x80 was none and was dropped); a response's ByteString values
    // and reason phrase reach the guest as their bytes (they were their chars' UTF-8).
    let mut h = Harness::new(Router::default());
    let ip = h.stack.dns.resolve("bytes.example.com");
    let s = h.connect(ip, 80);
    h.send(
        s,
        b"GET /f HTTP/1.1\r\nHost: bytes.example.com\r\nX-In: \xe9\x80\xff\r\nX-Utf8: \xe4\xb8\xad\r\nX-Nbsp: a\xa0 \r\n\r\n",
    );
    h.run_until(|h| !h.egress.starts().is_empty());
    let (id, req) = h.egress.starts()[0].clone();
    let get = |n: &str| {
        req.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(n))
            .map(|(_, v)| v.clone())
    };
    assert_eq!(get("x-in").as_deref(), Some("\u{e9}\u{80}\u{ff}"));
    assert_eq!(get("x-utf8").as_deref(), Some("\u{e4}\u{b8}\u{ad}"));
    assert_eq!(get("x-nbsp").as_deref(), Some("a\u{a0}"));
    let mut resp = head(
        200,
        &[
            (
                "Content-Disposition",
                "attachment; filename=\"\u{e4}\u{b8}\u{ad}.txt\"",
            ),
            ("X-Latin1", "\u{e9}\u{ff}"),
            ("Content-Length", "2"),
        ],
    );
    resp.status_text = "\u{e6}\u{88}\u{90}\u{e5}\u{8a}\u{9f}".into();
    resp.body_decoded = false;
    h.stack.http_response_head(id, resp);
    h.stack.http_response_data(id, b"ok");
    h.stack.http_response_end(id);
    let mut all = Vec::new();
    for _ in 0..2000 {
        all.extend(h.recv_all(s));
        if all.windows(4).any(|w| w == b"\r\n\r\n") && all.ends_with(b"ok") {
            break;
        }
        h.step();
    }
    let has = |needle: &[u8]| all.windows(needle.len()).any(|w| w == needle);
    assert!(
        all.starts_with(b"HTTP/1.1 200 \xe6\x88\x90\xe5\x8a\x9f\r\n"),
        "{:?}",
        String::from_utf8_lossy(&all)
    );
    assert!(has(
        b"\r\nContent-Disposition: attachment; filename=\"\xe4\xb8\xad.txt\"\r\n"
    ));
    assert!(has(b"\r\nX-Latin1: \xe9\xff\r\n"));
}
