mod common;

use std::io::{Read, Write};
use std::net::Ipv4Addr;
use std::sync::Arc;

use common::{Harness, head, parse_response};
use rustls::pki_types::{CertificateDer, ServerName};
use rustls::{ClientConfig, ClientConnection, RootCertStore};
use smoltcp::iface::SocketHandle;
use webpod_net::tls::{Clock, PodCa, TlsInterceptor};
use webpod_net::{HostMatch, Protocol, Route, Router, Rule};

fn intercepting_harness() -> (Harness, CertificateDer<'static>) {
    let mut h = Harness::new(Router::default());
    let clock = Clock::default();
    let ca = PodCa::generate(clock.unix_time().unwrap()).unwrap();
    let der = ca.cert_der().clone();
    h.stack
        .set_tls_interceptor(Some(TlsInterceptor::new(ca, clock).unwrap()));
    (h, der)
}

fn client(roots: &[CertificateDer<'static>], name: ServerName<'static>) -> ClientConnection {
    let mut store = RootCertStore::empty();
    for r in roots {
        store.add(r.clone()).unwrap();
    }
    let mut cfg =
        ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_root_certificates(store)
            .with_no_client_auth();
    cfg.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
    ClientConnection::new(Arc::new(cfg), name).unwrap()
}

/// Move TLS records between the client and the guest socket; returns decrypted plaintext.
fn pump(h: &mut Harness, s: SocketHandle, c: &mut ClientConnection) -> Result<Vec<u8>, String> {
    let mut wire = Vec::new();
    while c.wants_write() {
        c.write_tls(&mut wire).unwrap();
    }
    if !wire.is_empty() {
        h.send(s, &wire);
    }
    h.step();
    let raw = h.recv_all(s);
    let mut rd = &raw[..];
    let mut plain = Vec::new();
    while !rd.is_empty() {
        c.read_tls(&mut rd).map_err(|e| e.to_string())?;
        c.process_new_packets().map_err(|e| e.to_string())?;
        let mut buf = [0u8; 16384];
        while let Ok(n) = c.reader().read(&mut buf) {
            if n == 0 {
                break;
            }
            plain.extend_from_slice(&buf[..n]);
        }
    }
    Ok(plain)
}

#[test]
fn https_is_intercepted_with_pod_ca() {
    let (mut h, ca) = intercepting_harness();
    let ip = h.stack.dns.resolve("secure.example.com");
    let s = h.connect(ip, 443);
    let mut c = client(&[ca], ServerName::try_from("secure.example.com").unwrap());
    c.writer()
        .write_all(
            b"GET /secret HTTP/1.1\r\nHost: secure.example.com\r\nAuthorization: Bearer t\r\n\r\n",
        )
        .unwrap();
    for _ in 0..500 {
        pump(&mut h, s, &mut c).unwrap();
        if !h.egress.starts().is_empty() {
            break;
        }
    }
    assert_eq!(c.alpn_protocol(), Some(&b"http/1.1"[..]));
    let (id, req) = h.egress.starts()[0].clone();
    assert_eq!(req.url, "https://secure.example.com/secret");
    assert!(
        req.headers
            .iter()
            .any(|(n, v)| n == "Authorization" && v == "Bearer t")
    );

    h.stack.http_response_head(
        id,
        head(
            401,
            &[
                ("Content-Type", "text/plain"),
                ("WWW-Authenticate", "Bearer"),
            ],
        ),
    );
    h.stack.http_response_data(id, b"denied");
    h.stack.http_response_end(id);
    let mut plain = Vec::new();
    let resp = loop {
        plain.extend(pump(&mut h, s, &mut c).unwrap());
        if let Some(r) = parse_response(&plain) {
            break r;
        }
    };
    assert_eq!(resp.status, 401);
    assert_eq!(resp.body, b"denied");
    assert_eq!(resp.header("www-authenticate"), Some("Bearer"));

    // A second request on the same TLS session (keep-alive).
    c.writer()
        .write_all(b"GET /again HTTP/1.1\r\nHost: secure.example.com\r\n\r\n")
        .unwrap();
    for _ in 0..500 {
        pump(&mut h, s, &mut c).unwrap();
        if h.egress.starts().len() == 2 {
            break;
        }
    }
    assert_eq!(
        h.egress.starts()[1].1.url,
        "https://secure.example.com/again"
    );
}

#[test]
fn ip_literal_without_sni_gets_ip_certificate() {
    let (mut h, ca) = intercepting_harness();
    let ip = Ipv4Addr::new(203, 0, 113, 9);
    let s = h.connect(ip, 8443);
    let mut c = client(
        &[ca],
        ServerName::IpAddress(std::net::IpAddr::V4(ip).into()),
    );
    c.writer()
        .write_all(b"GET / HTTP/1.1\r\nHost: 203.0.113.9:8443\r\n\r\n")
        .unwrap();
    for _ in 0..500 {
        pump(&mut h, s, &mut c).unwrap();
        if !h.egress.starts().is_empty() {
            break;
        }
    }
    assert_eq!(h.egress.starts()[0].1.url, "https://203.0.113.9:8443/");
}

#[test]
fn untrusted_client_fails_handshake_without_egress() {
    let (mut h, _ca) = intercepting_harness();
    let other = PodCa::generate(Clock::default().unix_time().unwrap()).unwrap();
    let ip = h.stack.dns.resolve("secure.example.com");
    let s = h.connect(ip, 443);
    let mut c = client(
        &[other.cert_der().clone()],
        ServerName::try_from("secure.example.com").unwrap(),
    );
    c.writer()
        .write_all(b"GET / HTTP/1.1\r\nHost: secure.example.com\r\n\r\n")
        .unwrap();
    let mut failed = false;
    for _ in 0..200 {
        if pump(&mut h, s, &mut c).is_err() {
            failed = true;
            break;
        }
    }
    assert!(failed, "client must reject a certificate from another CA");
    for _ in 0..50 {
        let mut wire = Vec::new();
        while c.wants_write() {
            c.write_tls(&mut wire).unwrap();
        }
        if !wire.is_empty() {
            h.send(s, &wire);
        }
        h.step();
    }
    assert!(h.egress.starts().is_empty());
    // The flow finished early (TLS failure): once it goes, nothing of it stays behind.
    h.tcp(s).close();
    h.run_until(|h| h.stack.stats().tcp_flows == 0);
    let st = h.stack.stats();
    assert_eq!((st.websockets, st.http_exchanges, st.streams), (0, 0, 0));
}

#[test]
fn tls_without_interceptor_or_with_relay_route() {
    // No interceptor: HTTP-level TLS route resets.
    let mut h = Harness::new(Router::default());
    let ip = h.stack.dns.resolve("secure.example.com");
    let s = h.connect(ip, 443);
    let mut c = client(&[], ServerName::try_from("secure.example.com").unwrap());
    let mut wire = Vec::new();
    while c.wants_write() {
        c.write_tls(&mut wire).unwrap();
    }
    h.send(s, &wire);
    h.run_until(|h| h.tcp(s).state() == smoltcp::socket::tcp::State::Closed);

    // Relay route wins over interception.
    let mut router = Router::default();
    router.rules.push(Rule {
        host: HostMatch::parse("pinned.example.com"),
        ports: None,
        protocol: Some(Protocol::Tls),
        route: Route::Relay("edge".into()),
    });
    let (mut h, _) = intercepting_harness();
    h.stack.router = router;
    h.egress.streams_supported = true;
    let ip = h.stack.dns.resolve("pinned.example.com");
    let s = h.connect(ip, 443);
    let mut c = client(&[], ServerName::try_from("pinned.example.com").unwrap());
    let mut wire = Vec::new();
    while c.wants_write() {
        c.write_tls(&mut wire).unwrap();
    }
    h.send(s, &wire);
    h.run_until(|h| {
        h.egress
            .events
            .iter()
            .any(|e| matches!(e, common::Ev::Open(..)))
    });
}
