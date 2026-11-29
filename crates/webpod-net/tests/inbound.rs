mod common;

use common::Harness;
use smoltcp::iface::SocketHandle;
use smoltcp::socket::tcp;
use webpod_net::http::{BodyDecoder, parse_request};
use webpod_net::inbound::{GuestEvent, GuestRequest, HttpClient, RequestId};
use webpod_net::{InboundEvent, Router};

fn listen(h: &mut Harness, port: u16) -> SocketHandle {
    let mut s = tcp::Socket::new(
        tcp::SocketBuffer::new(vec![0; 64 * 1024]),
        tcp::SocketBuffer::new(vec![0; 64 * 1024]),
    );
    s.listen(port).unwrap();
    h.sockets.add(s)
}

/// A request the guest server received: (method, target, headers, body).
type Seen = (String, String, Vec<(String, String)>, Vec<u8>);

/// Guest HTTP server on one socket: reads a full request, then plays `script` (step delay,
/// bytes) and closes if `close`.
struct GuestServer {
    sock: SocketHandle,
    buf: Vec<u8>,
    seen: Option<Seen>,
    script: Vec<(usize, Vec<u8>)>,
    close: bool,
    steps: usize,
}

impl GuestServer {
    fn new(h: &mut Harness, port: u16, script: Vec<(usize, Vec<u8>)>, close: bool) -> Self {
        Self {
            sock: listen(h, port),
            buf: Vec::new(),
            seen: None,
            script,
            close,
            steps: 0,
        }
    }

    fn service(&mut self, h: &mut Harness) {
        self.buf.extend(h.recv_all(self.sock));
        if self.seen.is_none() {
            if let Ok(Some((head, n))) = parse_request(&self.buf) {
                let mut d = BodyDecoder::new(head.framing);
                let mut body = Vec::new();
                let used = d.feed(&self.buf[n..], &mut body).unwrap();
                if d.is_done() {
                    self.buf.drain(..n + used);
                    self.seen = Some((head.method, head.target, head.headers, body));
                }
            }
            return;
        }
        self.steps += 1;
        while let Some((delay, _)) = self.script.first() {
            if self.steps < *delay {
                break;
            }
            let (_, bytes) = self.script.remove(0);
            let s = h.tcp(self.sock);
            assert_eq!(s.send_slice(&bytes).unwrap(), bytes.len());
        }
        if self.script.is_empty() && self.close {
            h.tcp(self.sock).close();
            self.close = false;
        }
    }
}

fn run(
    h: &mut Harness,
    client: &mut HttpClient,
    server: &mut GuestServer,
    until: impl Fn(&[GuestEvent]) -> bool,
) -> Vec<GuestEvent> {
    let mut all = Vec::new();
    for _ in 0..3000 {
        h.step();
        server.service(h);
        let evs = h.stack.inbound_events();
        all.extend(client.process(&mut h.stack, &evs));
        if until(&all) {
            return all;
        }
    }
    panic!("not reached: {all:?}");
}

fn ended(id: RequestId) -> impl Fn(&[GuestEvent]) -> bool {
    move |evs| {
        evs.iter()
            .any(|e| matches!(e, GuestEvent::End(i) | GuestEvent::Error(i, _) if *i == id))
    }
}

fn body_of(evs: &[GuestEvent], id: RequestId) -> Vec<u8> {
    evs.iter()
        .filter_map(|e| match e {
            GuestEvent::Data(i, d) if *i == id => Some(d.clone()),
            _ => None,
        })
        .flatten()
        .collect()
}

fn get(port: u16, target: &str) -> GuestRequest {
    GuestRequest {
        port,
        method: "GET".into(),
        target: target.into(),
        headers: vec![("Accept".into(), "text/html".into())],
        body_length: Some(0),
    }
}

#[test]
fn raw_inbound_connection_round_trip_and_close() {
    let mut h = Harness::new(Router::default());
    let srv = listen(&mut h, 9000);
    let id = h.stack.inbound_connect(9000);
    let mut events = Vec::new();
    h.run_until(|h| {
        events.extend(h.stack.inbound_events());
        events.contains(&InboundEvent::Connected(id))
    });
    assert_eq!(h.stack.inbound_write(id, b"ping"), 4);
    let mut got = Vec::new();
    h.run_until(|h| {
        got.extend(h.recv_all(srv));
        got == b"ping"
    });
    h.tcp(srv).send_slice(b"PONG").unwrap();
    h.tcp(srv).close();
    let mut data = Vec::new();
    let mut closed = false;
    h.run_until(|h| {
        for ev in h.stack.inbound_events() {
            match ev {
                InboundEvent::Readable(i) if i == id => data.extend(h.stack.inbound_read(id, 2)),
                InboundEvent::Closed(i) if i == id => closed = true,
                _ => {}
            }
        }
        // Small reads leave data behind: keep reading.
        data.extend(h.stack.inbound_read(id, 2));
        closed
    });
    assert_eq!(data, b"PONG");
    h.stack.inbound_close(id);
    h.run(20);
    assert!(
        h.stack
            .inbound_events()
            .iter()
            .all(|e| !matches!(e, InboundEvent::Reset(_)))
    );
}

#[test]
fn refused_port_resets() {
    let mut h = Harness::new(Router::default());
    let id = h.stack.inbound_connect(9999);
    let mut events = Vec::new();
    h.run_until(|h| {
        events.extend(h.stack.inbound_events());
        events.contains(&InboundEvent::Reset(id))
    });
    assert!(!events.contains(&InboundEvent::Connected(id)));
}

#[test]
fn http_get_streams_head_before_body() {
    let mut h = Harness::new(Router::default());
    let mut server = GuestServer::new(
        &mut h,
        8000,
        vec![
            (
                1,
                b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nSet-Cookie: a=1\r\nSet-Cookie: b=2\r\n\r\n6\r\ndata 1\r\n".to_vec(),
            ),
            (60, b"6\r\ndata 2\r\n0\r\n\r\n".to_vec()),
        ],
        false,
    );
    let mut client = HttpClient::new();
    let id = client.start(&mut h.stack, get(8000, "/events?x=1"));
    let evs = run(&mut h, &mut client, &mut server, |e| {
        e.iter().any(|e| matches!(e, GuestEvent::Data(..)))
    });
    let GuestEvent::Head {
        status, headers, ..
    } = &evs[0]
    else {
        panic!("{evs:?}")
    };
    assert_eq!(*status, 200);
    assert_eq!(
        headers
            .iter()
            .filter(|(n, _)| n.eq_ignore_ascii_case("set-cookie"))
            .count(),
        2
    );
    assert!(
        !headers
            .iter()
            .any(|(n, _)| n.eq_ignore_ascii_case("transfer-encoding"))
    );
    assert!(!evs.iter().any(|e| matches!(e, GuestEvent::End(_))));
    let (method, target, req_headers, _) = server.seen.clone().unwrap();
    assert_eq!((method.as_str(), target.as_str()), ("GET", "/events?x=1"));
    assert!(
        req_headers
            .iter()
            .any(|(n, v)| n == "Host" && v == "localhost:8000")
    );
    assert!(
        req_headers
            .iter()
            .any(|(n, v)| n == "Connection" && v == "close")
    );

    let rest = run(&mut h, &mut client, &mut server, ended(id));
    let mut all = evs;
    all.extend(rest);
    assert_eq!(body_of(&all, id), b"data 1data 2");
    assert!(all.contains(&GuestEvent::End(id)));
}

#[test]
fn http_post_bodies_and_statuses() {
    let mut h = Harness::new(Router::default());
    let mut server = GuestServer::new(
        &mut h,
        8080,
        vec![(1, b"HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 404 Not Found\r\nContent-Length: 9\r\n\r\nnot found".to_vec())],
        false,
    );
    let mut client = HttpClient::new();
    let id = client.start(
        &mut h.stack,
        GuestRequest {
            port: 8080,
            method: "POST".into(),
            target: "/api".into(),
            headers: vec![("Content-Type".into(), "application/json".into())],
            body_length: Some(11),
        },
    );
    client.body(&mut h.stack, id, b"{\"a\":");
    client.body(&mut h.stack, id, b"12345}");
    client.body_end(&mut h.stack, id);
    let evs = run(&mut h, &mut client, &mut server, ended(id));
    assert!(
        matches!(&evs[0], GuestEvent::Head { status: 404, .. }),
        "{evs:?}"
    );
    assert_eq!(body_of(&evs, id), b"not found");
    assert_eq!(server.seen.as_ref().unwrap().3, b"{\"a\":12345}");

    // Chunked upload, close-delimited response.
    let mut server = GuestServer::new(
        &mut h,
        8081,
        vec![(
            1,
            b"HTTP/1.0 200 OK\r\nContent-Type: text/plain\r\n\r\nuntil close".to_vec(),
        )],
        true,
    );
    let id = client.start(
        &mut h.stack,
        GuestRequest {
            port: 8081,
            method: "PUT".into(),
            target: "/f".into(),
            headers: vec![],
            body_length: None,
        },
    );
    let big = vec![b'z'; 200_000];
    client.body(&mut h.stack, id, &big);
    client.body_end(&mut h.stack, id);
    let evs = run(&mut h, &mut client, &mut server, ended(id));
    assert_eq!(server.seen.as_ref().unwrap().3.len(), 200_000);
    assert_eq!(body_of(&evs, id), b"until close");
    assert!(evs.contains(&GuestEvent::End(id)));

    // HEAD: no body even with Content-Length.
    let mut server = GuestServer::new(
        &mut h,
        8082,
        vec![(
            1,
            b"HTTP/1.1 200 OK\r\nContent-Length: 1234\r\n\r\n".to_vec(),
        )],
        false,
    );
    let mut req = get(8082, "/");
    req.method = "HEAD".into();
    let id = client.start(&mut h.stack, req);
    let evs = run(&mut h, &mut client, &mut server, ended(id));
    assert!(evs.contains(&GuestEvent::End(id)));
    assert!(body_of(&evs, id).is_empty());
}

#[test]
fn http_to_closed_port_errors() {
    let mut h = Harness::new(Router::default());
    let mut client = HttpClient::new();
    let id = client.start(&mut h.stack, get(3000, "/"));
    let mut server = GuestServer::new(&mut h, 3999, vec![], false);
    let evs = run(&mut h, &mut client, &mut server, ended(id));
    assert!(
        matches!(&evs[0], GuestEvent::Error(i, m) if *i == id && m.contains("listening")),
        "{evs:?}"
    );
}
