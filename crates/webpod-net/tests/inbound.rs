mod common;

use common::Harness;
use smoltcp::iface::SocketHandle;
use smoltcp::socket::tcp;
use webpod_net::http::{BodyDecoder, parse_request};
use webpod_net::inbound::{
    GuestEvent, GuestRequest, HttpClient, RequestId, WsClient, WsClientEvent, WsRequest,
};
use webpod_net::ws::{FrameDecoder, WsEvent, accept_key, encode_close, encode_message};
use webpod_net::{InboundEvent, Router, WsMessage};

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

/// Guest WebSocket echo server on one socket; "close-me" makes it close with 4001 "bye".
struct GuestWs {
    sock: SocketHandle,
    buf: Vec<u8>,
    upgraded: bool,
    reject: bool,
    decoder: FrameDecoder,
    got_close: Option<Option<u16>>,
    pending: Vec<u8>,
}

impl GuestWs {
    fn new(h: &mut Harness, port: u16, reject: bool) -> Self {
        Self {
            sock: listen(h, port),
            buf: Vec::new(),
            upgraded: false,
            reject,
            decoder: FrameDecoder::default(),
            got_close: None,
            pending: Vec::new(),
        }
    }

    fn service(&mut self, h: &mut Harness) {
        self.buf.extend(h.recv_all(self.sock));
        let mut out = Vec::new();
        if !self.upgraded {
            let Ok(Some((head, n))) = parse_request(&self.buf) else {
                return;
            };
            self.buf.drain(..n);
            if self.reject {
                out.extend_from_slice(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
            } else {
                let key = head
                    .headers
                    .iter()
                    .find(|(n, _)| n.eq_ignore_ascii_case("sec-websocket-key"))
                    .unwrap()
                    .1
                    .clone();
                out.extend(format!("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {}\r\nSec-WebSocket-Protocol: vite-hmr\r\n\r\n", accept_key(&key)).bytes());
                self.upgraded = true;
            }
        } else {
            let mut evs = Vec::new();
            let n = self.decoder.decode(&self.buf, &mut evs).unwrap();
            self.buf.drain(..n);
            for ev in evs {
                match ev {
                    WsEvent::Message(WsMessage::Text(t)) if t == "close-me" => {
                        encode_close(Some(4001), "bye", &mut out)
                    }
                    WsEvent::Message(m) => encode_message(&m, &mut out),
                    WsEvent::Close(code, _) => {
                        self.got_close = Some(code);
                        encode_close(code, "", &mut out);
                    }
                    _ => {}
                }
            }
        }
        self.pending.extend(out);
        if !self.pending.is_empty() {
            let n = h.tcp(self.sock).send_slice(&self.pending).unwrap_or(0);
            self.pending.drain(..n);
        }
    }
}

fn ws_run(
    h: &mut Harness,
    client: &mut WsClient,
    server: &mut GuestWs,
    until: impl Fn(&[WsClientEvent]) -> bool,
) -> Vec<WsClientEvent> {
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

fn ws_req(port: u16) -> WsRequest {
    WsRequest {
        port,
        target: "/?token=abc".into(),
        protocols: vec!["vite-hmr".into()],
        headers: vec![("Origin".into(), "http://localhost:5173".into())],
    }
}

#[test]
fn websocket_client_echo_and_server_close() {
    let mut h = Harness::new(Router::default());
    let mut server = GuestWs::new(&mut h, 5173, false);
    let mut client = WsClient::new();
    let id = client.open(&mut h.stack, ws_req(5173));
    let evs = ws_run(&mut h, &mut client, &mut server, |e| !e.is_empty());
    assert_eq!(
        evs[0],
        WsClientEvent::Open {
            id,
            protocol: Some("vite-hmr".into())
        }
    );
    client.send(
        &mut h.stack,
        id,
        &WsMessage::Text("{\"type\":\"ping\"}".into()),
    );
    let big = vec![7u8; 100_000];
    client.send(&mut h.stack, id, &WsMessage::Binary(big.clone()));
    let evs = ws_run(&mut h, &mut client, &mut server, |e| e.len() >= 2);
    assert_eq!(
        evs[0],
        WsClientEvent::Message(id, WsMessage::Text("{\"type\":\"ping\"}".into()))
    );
    assert_eq!(evs[1], WsClientEvent::Message(id, WsMessage::Binary(big)));
    client.send(&mut h.stack, id, &WsMessage::Text("close-me".into()));
    let evs = ws_run(&mut h, &mut client, &mut server, |e| !e.is_empty());
    assert_eq!(
        evs[0],
        WsClientEvent::Closed {
            id,
            code: Some(4001),
            reason: "bye".into()
        }
    );
}

#[test]
fn websocket_client_close_and_rejection() {
    let mut h = Harness::new(Router::default());
    let mut server = GuestWs::new(&mut h, 5174, false);
    let mut client = WsClient::new();
    let id = client.open(&mut h.stack, ws_req(5174));
    ws_run(&mut h, &mut client, &mut server, |e| !e.is_empty());
    client.close(&mut h.stack, id, Some(1000), "bye");
    let evs = ws_run(&mut h, &mut client, &mut server, |e| !e.is_empty());
    assert!(
        matches!(
            evs[0],
            WsClientEvent::Closed {
                code: Some(1000),
                ..
            }
        ),
        "{evs:?}"
    );
    assert_eq!(server.got_close, Some(Some(1000)));

    let mut server = GuestWs::new(&mut h, 5175, true);
    let id = client.open(&mut h.stack, ws_req(5175));
    let evs = ws_run(&mut h, &mut client, &mut server, |e| !e.is_empty());
    assert!(
        matches!(&evs[0], WsClientEvent::Error(i, m) if *i == id && m.contains("404")),
        "{evs:?}"
    );
}

#[test]
fn http_credit_backpressure() {
    let mut h = Harness::new(Router::default());
    let body = vec![b'q'; 300_000];
    let mut resp =
        format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n", body.len()).into_bytes();
    resp.extend_from_slice(&body);
    // The guest server writes as the socket allows.
    let mut server = GuestServer::new(&mut h, 8100, vec![], false);
    let mut client = HttpClient::new();
    let id = client.start(&mut h.stack, get(8100, "/big"));
    client.limit(id, 4096);
    let mut events = Vec::new();
    let mut pending = resp;
    let mut granted = 4096usize;
    let mut stalled_seen = false;
    for _ in 0..5000 {
        h.step();
        server.service(&mut h);
        if server.seen.is_some() && !pending.is_empty() {
            let n = h.tcp(server.sock).send_slice(&pending).unwrap_or(0);
            pending.drain(..n);
            if pending.is_empty() {
                h.tcp(server.sock).close();
            }
        }
        let evs = h.stack.inbound_events();
        events.extend(client.process(&mut h.stack, &evs));
        let got: usize = body_of(&events, id).len();
        // Never more than granted (plus the head) has been read.
        assert!(got <= granted, "{got} > {granted}");
        if !pending.is_empty()
            && h.tcp(server.sock).send_queue() > 0
            && got + 200_000 < granted + 300_000
        {
            stalled_seen |= h.tcp(server.sock).send_capacity() == h.tcp(server.sock).send_queue();
        }
        if events.contains(&GuestEvent::End(id)) {
            break;
        }
        // A slow consumer: 16 KiB more every 20 steps.
        if h.now % 100 == 0 {
            granted += 16 * 1024;
            events.extend(client.grant(&mut h.stack, id, 16 * 1024));
        }
    }
    assert!(events.contains(&GuestEvent::End(id)), "{:?}", events.len());
    assert_eq!(body_of(&events, id).len(), 300_000);
    assert!(
        stalled_seen,
        "the guest's send buffer should fill while credit is exhausted"
    );
}

/// A guest server that answers one request with `response` and keeps the request's bytes as it got them.
struct RawServer {
    sock: SocketHandle,
    got: Vec<u8>,
    response: Vec<u8>,
    sent: bool,
}

impl RawServer {
    fn service(&mut self, h: &mut Harness) {
        self.got.extend(h.recv_all(self.sock));
        if !self.sent && self.got.windows(4).any(|w| w == b"\r\n\r\n") {
            let s = h.tcp(self.sock);
            assert_eq!(s.send_slice(&self.response).unwrap(), self.response.len());
            s.close();
            self.sent = true;
        }
    }
}

#[test]
fn http_field_bytes_are_bytestrings_both_ways() {
    //: a value's bytes from 0x80 (raw UTF-8, latin1, C1, 0xA0 at its end) and the reason phrase's
    // reach the page as a browser's Headers has them, one char per byte; the page's ByteString values
    // reach the guest as their bytes.
    let mut h = Harness::new(Router::default());
    let response = [
        &b"HTTP/1.1 200 \xe6\x88\x90\xe5\x8a\x9f \xe2\x82\xac\r\n"[..],
        b"Content-Disposition: attachment; filename=\"\xe4\xb8\xad\xe6\x96\x87.txt\"\r\n",
        b"X-Latin1: \xe9\xe0\xff\r\nX-C1: \x80\x85\x9f\r\nX-Nbsp: a\xa0 \r\nContent-Length: 2\r\n\r\nok",
    ]
    .concat();
    let mut server = RawServer {
        sock: listen(&mut h, 8100),
        got: Vec::new(),
        response,
        sent: false,
    };
    let mut client = HttpClient::new();
    let id = client.start(
        &mut h.stack,
        GuestRequest {
            port: 8100,
            method: "GET".into(),
            target: "/h".into(),
            headers: vec![
                ("X-In".into(), "\u{e9}\u{80}\u{ff}".into()),
                // Not a ByteString (a caller's own string): its UTF-8, as before.
                ("X-Wide".into(), "\u{4e2d}".into()),
                ("X-Crlf".into(), "a\r\nInjected: 1".into()),
            ],
            body_length: Some(0),
        },
    );
    let mut evs = Vec::new();
    for _ in 0..3000 {
        h.step();
        server.service(&mut h);
        let e = h.stack.inbound_events();
        evs.extend(client.process(&mut h.stack, &e));
        if ended(id)(&evs) {
            break;
        }
    }
    let got = server.got.clone();
    let has = |needle: &[u8]| got.windows(needle.len()).any(|w| w == needle);
    assert!(
        has(b"\r\nX-In: \xe9\x80\xff\r\n"),
        "{:?}",
        String::from_utf8_lossy(&got)
    );
    assert!(has(b"\r\nX-Wide: \xe4\xb8\xad\r\n"));
    assert!(has(b"\r\nX-Crlf: aInjected: 1\r\n"));
    let Some(GuestEvent::Head {
        status,
        status_text,
        headers,
        ..
    }) = evs.iter().find(|e| matches!(e, GuestEvent::Head { .. }))
    else {
        panic!("{evs:?}")
    };
    let latin1 = |b: &[u8]| b.iter().map(|&c| char::from(c)).collect::<String>();
    assert_eq!(*status, 200);
    assert_eq!(
        *status_text,
        latin1(b"\xe6\x88\x90\xe5\x8a\x9f \xe2\x82\xac")
    );
    let get = |n: &str| {
        headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(n))
            .map(|(_, v)| v.clone())
    };
    assert_eq!(
        get("content-disposition"),
        Some(latin1(
            b"attachment; filename=\"\xe4\xb8\xad\xe6\x96\x87.txt\""
        ))
    );
    assert_eq!(get("x-latin1"), Some("\u{e9}\u{e0}\u{ff}".into()));
    assert_eq!(get("x-c1"), Some("\u{80}\u{85}\u{9f}".into()));
    assert_eq!(get("x-nbsp"), Some("a\u{a0}".into()));
    assert_eq!(body_of(&evs, id), b"ok");
}
