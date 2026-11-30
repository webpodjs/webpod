mod common;

use common::{Ev, Harness, read_response};
use smoltcp::iface::SocketHandle;
use smoltcp::socket::tcp;
use webpod_net::ws::{accept_key, encode_client_frame};
use webpod_net::{
    EgressError, EgressErrorKind, HostMatch, Protocol, Route, Router, Rule, WebSocketId, WsMessage,
};

const KEY: &str = "dGhlIHNhbXBsZSBub25jZQ==";

fn upgrade_request(host: &str, extra: &str) -> Vec<u8> {
    format!(
        "GET /ws?room=1 HTTP/1.1\r\nHost: {host}\r\nUpgrade: websocket\r\nConnection: keep-alive, Upgrade\r\nSec-WebSocket-Key: {KEY}\r\nSec-WebSocket-Version: 13\r\nOrigin: http://{host}\r\n{extra}\r\n"
    )
    .into_bytes()
}

fn ws_open_event(h: &Harness) -> Option<(WebSocketId, Route, webpod_net::WebSocketRequest)> {
    h.egress.events.iter().find_map(|e| match e {
        Ev::WsOpen(id, r, req) => Some((*id, r.clone(), req.clone())),
        _ => None,
    })
}

/// Read server frames (unmasked) from the guest socket: (opcode, payload).
fn read_frames(
    h: &mut Harness,
    s: SocketHandle,
    buf: &mut Vec<u8>,
    want: usize,
) -> Vec<(u8, Vec<u8>)> {
    let mut frames = Vec::new();
    for _ in 0..1000 {
        buf.extend(h.recv_all(s));
        loop {
            if buf.len() < 2 {
                break;
            }
            let op = buf[0] & 0x0f;
            assert_eq!(buf[1] & 0x80, 0, "server frames are unmasked");
            let (len, hdr) = match buf[1] & 0x7f {
                126 => (u16::from_be_bytes([buf[2], buf[3]]) as usize, 4),
                127 => (
                    u64::from_be_bytes(buf[2..10].try_into().unwrap()) as usize,
                    10,
                ),
                n => (n as usize, 2),
            };
            if buf.len() < hdr + len {
                break;
            }
            frames.push((op, buf[hdr..hdr + len].to_vec()));
            buf.drain(..hdr + len);
        }
        if frames.len() >= want {
            return frames;
        }
        h.step();
    }
    panic!("expected {want} frames, got {frames:?}");
}

fn open(h: &mut Harness, host: &str) -> (SocketHandle, WebSocketId, Vec<u8>) {
    h.egress.events.clear();
    let ip = h.stack.dns.resolve(host);
    let s = h.connect(ip, 80);
    h.send(
        s,
        &upgrade_request(host, "Sec-WebSocket-Protocol: echo.v1, chat\r\n"),
    );
    h.run_until(|h| ws_open_event(h).is_some());
    let (id, route, req) = ws_open_event(h).unwrap();
    assert_eq!(route, Route::BrowserWebSocket);
    assert_eq!(req.url, format!("ws://{host}/ws?room=1"));
    assert_eq!(req.protocols, vec!["echo.v1", "chat"]);
    assert!(req.headers.iter().any(|(n, _)| n == "Origin"));
    assert!(
        !req.headers
            .iter()
            .any(|(n, _)| n.to_ascii_lowercase().starts_with("sec-websocket"))
    );
    h.stack.ws_opened(id, Some("echo.v1"));
    let mut buf = Vec::new();
    let head = loop {
        buf.extend(h.recv_all(s));
        if let Some(p) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            let head = String::from_utf8(buf[..p + 4].to_vec()).unwrap();
            buf.drain(..p + 4);
            break head;
        }
        h.step();
    };
    assert!(
        head.starts_with("HTTP/1.1 101 Switching Protocols\r\n"),
        "{head}"
    );
    assert!(head.contains(&format!("Sec-WebSocket-Accept: {}\r\n", accept_key(KEY))));
    assert!(head.contains("Sec-WebSocket-Protocol: echo.v1\r\n"));
    (s, id, buf)
}

#[test]
fn websocket_bridge_echo_and_server_close() {
    let mut h = Harness::new(Router::default());
    h.egress.ws_supported = true;
    let (s, id, mut buf) = open(&mut h, "echo.example.com");

    let mut frames = encode_client_frame(true, 0x1, "héllo".as_bytes(), [1, 2, 3, 4]);
    frames.extend(encode_client_frame(false, 0x2, &[1, 2], [9, 8, 7, 6]));
    frames.extend(encode_client_frame(true, 0x0, &[3], [5, 5, 5, 5]));
    frames.extend(encode_client_frame(true, 0x9, b"pp", [0, 1, 0, 1]));
    h.send(s, &frames);
    h.run_until(|h| {
        h.egress
            .has(&Ev::WsSend(id, WsMessage::Binary(vec![1, 2, 3])))
    });
    assert!(
        h.egress
            .has(&Ev::WsSend(id, WsMessage::Text("héllo".into())))
    );

    let big = vec![0x5a; 100_000];
    h.stack
        .ws_message(id, &WsMessage::Text("from upstream".into()));
    h.stack.ws_message(id, &WsMessage::Binary(big.clone()));
    let got = read_frames(&mut h, s, &mut buf, 3);
    assert_eq!(got[0], (0xA, b"pp".to_vec()));
    assert_eq!(got[1], (0x1, b"from upstream".to_vec()));
    assert_eq!(got[2], (0x2, big));

    // Server closes with an application code.
    h.stack.ws_closed(id, Some(4001), "bye");
    let got = read_frames(&mut h, s, &mut buf, 1);
    assert_eq!(got[0].0, 0x8);
    assert_eq!(&got[0].1[..2], &4001u16.to_be_bytes());
    assert_eq!(&got[0].1[2..], b"bye");
    let mut close = 4001u16.to_be_bytes().to_vec();
    close.extend_from_slice(b"bye");
    h.send(s, &encode_client_frame(true, 0x8, &close, [1, 1, 1, 1]));
    h.run_until(|h| !h.tcp(s).may_recv());
    h.tcp(s).close();
    h.run_until(|h| h.stack.connection_count() == 0);
    assert!(!h.egress.events.iter().any(|e| matches!(e, Ev::WsClose(..))));
}

#[test]
fn guest_close_and_disconnect_notify_egress() {
    let mut h = Harness::new(Router::default());
    h.egress.ws_supported = true;
    let (s, id, mut buf) = open(&mut h, "a.example.com");
    let mut close = 1000u16.to_be_bytes().to_vec();
    close.extend_from_slice(b"done");
    h.send(s, &encode_client_frame(true, 0x8, &close, [2, 2, 2, 2]));
    h.run_until(|h| h.egress.has(&Ev::WsClose(id, Some(1000), "done".into())));
    let got = read_frames(&mut h, s, &mut buf, 1);
    assert_eq!(got[0].0, 0x8);
    assert_eq!(&got[0].1[..2], &1000u16.to_be_bytes());

    let (s, id, _) = open(&mut h, "b.example.com");
    h.tcp(s).abort();
    h.run_until(|h| h.egress.has(&Ev::WsClose(id, None, String::new())));
}

#[test]
fn websocket_errors() {
    // Unsupported egress -> 501.
    let mut h = Harness::new(Router::default());
    let ip = h.stack.dns.resolve("x.example.com");
    let s = h.connect(ip, 80);
    h.send(s, &upgrade_request("x.example.com", ""));
    let r = read_response(&mut h, s);
    assert_eq!(r.status, 501);

    // Upstream failure before open -> 502 with diagnostics.
    let mut h = Harness::new(Router::default());
    h.egress.ws_supported = true;
    let ip = h.stack.dns.resolve("y.example.com");
    let s = h.connect(ip, 80);
    h.send(s, &upgrade_request("y.example.com", ""));
    h.run_until(|h| ws_open_event(h).is_some());
    let (id, _, _) = ws_open_event(&h).unwrap();
    h.stack
        .ws_error(id, EgressError::new(EgressErrorKind::Network, "refused"));
    let r = read_response(&mut h, s);
    assert_eq!(r.status, 502);
    assert_eq!(r.header("x-webpod-error"), Some("network"));
    // The flow finished early (an error answer): once it goes, nothing of it stays behind.
    h.tcp(s).close();
    h.run_until(|h| h.stack.stats().tcp_flows == 0);
    let st = h.stack.stats();
    assert_eq!((st.websockets, st.http_exchanges, st.streams), (0, 0, 0));

    // Denied by policy.
    let mut router = Router::default();
    router.rules.push(Rule {
        host: HostMatch::Any,
        ports: None,
        protocol: Some(Protocol::WebSocket),
        route: Route::Deny,
    });
    let mut h = Harness::new(router);
    h.egress.ws_supported = true;
    let ip = h.stack.dns.resolve("z.example.com");
    let s = h.connect(ip, 80);
    h.send(s, &upgrade_request("z.example.com", ""));
    let r = read_response(&mut h, s);
    assert_eq!(r.header("x-webpod-error"), Some("denied"));
    assert!(ws_open_event(&h).is_none());

    // Unmasked client frame -> 1002 close.
    let mut h = Harness::new(Router::default());
    h.egress.ws_supported = true;
    let (s, id, mut buf) = open(&mut h, "p.example.com");
    h.send(s, &[0x81, 0x01, b'a']);
    let got = read_frames(&mut h, s, &mut buf, 1);
    assert_eq!(&got[0].1[..2], &1002u16.to_be_bytes());
    h.run_until(|h| {
        h.egress
            .events
            .iter()
            .any(|e| matches!(e, Ev::WsClose(i, ..) if *i == id))
    });
    h.run_until(|h| h.tcp(s).state() != tcp::State::Established);
}
