//! HTTP/1.1 client from the host to services in the guest (preview iframes through a Service
//! Worker, `pod.fetch("http://localhost:PORT/...")`), built on the raw inbound TCP API of
//! [`NetStack`].
//!
//! One request per connection (`Connection: close`): previews are dominated by many small
//! independent requests and the TCP handshake is local and cheap.
//!
//! Usage after every [`NetStack::poll`]:
//!
//! ```text
//! let events = stack.inbound_events();
//! for ev in client.process(&mut stack, &events) { /* deliver to the page */ }
//! ```

use std::collections::HashMap;

use crate::headers::{self, is_hop_by_hop};
use crate::http::{BodyDecoder, Framing};
use crate::stack::{InboundEvent, InboundId, NetStack};
use crate::ws::{self, FrameDecoder, WsEvent, WsMessage};

/// Identifies one request made with [`HttpClient`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct RequestId(pub u64);

/// A request to a guest port.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GuestRequest {
    pub port: u16,
    pub method: String,
    /// Origin-form target (`/path?query`).
    pub target: String,
    /// End-to-end headers. Host is set to `localhost:PORT` unless given here.
    pub headers: Vec<(String, String)>,
    /// `Some(n)`: exactly n body bytes follow; `None` with a body: chunked upload; use
    /// `Some(0)` for no body.
    pub body_length: Option<u64>,
}

/// Progress of a request.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum GuestEvent {
    Head {
        id: RequestId,
        status: u16,
        status_text: String,
        headers: Vec<(String, String)>,
    },
    Data(RequestId, Vec<u8>),
    End(RequestId),
    /// Connection refused (nothing listening), reset, or malformed response.
    Error(RequestId, String),
}

enum Phase {
    Head,
    Body(BodyDecoder),
    /// Body delimited by connection close.
    UntilClose,
    Done,
}

struct Req {
    conn: InboundId,
    head_only: bool,
    chunked_upload: bool,
    /// Bytes not yet accepted by the TCP send buffer.
    pending_out: Vec<u8>,
    upload_done: bool,
    inbuf: Vec<u8>,
    phase: Phase,
    /// Response bytes (as read from TCP) the consumer still accepts; `None` = unlimited.
    credit: Option<usize>,
    /// The guest's EOF arrived while reading was paused for credit.
    eof_pending: bool,
}

/// HTTP/1.1 client for guest services.
#[derive(Default)]
pub struct HttpClient {
    reqs: HashMap<RequestId, Req>,
    by_conn: HashMap<InboundId, RequestId>,
    next: u64,
}

const READ_CHUNK: usize = 64 * 1024;

impl HttpClient {
    pub fn new() -> Self {
        Self::default()
    }

    /// Start a request. Send the body with [`Self::body`] / [`Self::body_end`].
    pub fn start(&mut self, stack: &mut NetStack, req: GuestRequest) -> RequestId {
        self.next += 1;
        let id = RequestId(self.next);
        let conn = stack.inbound_connect(req.port);
        let chunked_upload = req.body_length.is_none();
        let mut head = format!("{} {} HTTP/1.1\r\n", req.method, req.target).into_bytes();
        if headers::get(&req.headers, "host").is_none() {
            head.extend_from_slice(format!("Host: localhost:{}\r\n", req.port).as_bytes());
        }
        for (n, v) in &req.headers {
            if is_hop_by_hop(n) || n.eq_ignore_ascii_case("content-length") {
                continue;
            }
            push_field(&mut head, n, v);
        }
        match req.body_length {
            Some(0) => {}
            Some(n) => head.extend_from_slice(format!("Content-Length: {n}\r\n").as_bytes()),
            None => head.extend_from_slice(b"Transfer-Encoding: chunked\r\n"),
        }
        head.extend_from_slice(b"Connection: close\r\n\r\n");
        self.by_conn.insert(conn, id);
        self.reqs.insert(
            id,
            Req {
                conn,
                head_only: req.method.eq_ignore_ascii_case("HEAD"),
                chunked_upload,
                pending_out: head,
                upload_done: req.body_length == Some(0),
                inbuf: Vec::new(),
                phase: Phase::Head,
                credit: None,
                eof_pending: false,
            },
        );
        id
    }

    /// Switch `id` to credit mode: at most `initial` response bytes are read from the guest
    /// until [`Self::grant`] adds more. Unread bytes stay in the TCP window (backpressure).
    pub fn limit(&mut self, id: RequestId, initial: usize) {
        if let Some(r) = self.reqs.get_mut(&id) {
            r.credit = Some(initial);
        }
    }

    /// Allow `bytes` more response bytes and read what is waiting.
    pub fn grant(&mut self, stack: &mut NetStack, id: RequestId, bytes: usize) -> Vec<GuestEvent> {
        let mut out = Vec::new();
        let Some(r) = self.reqs.get_mut(&id) else {
            return out;
        };
        if let Some(c) = &mut r.credit {
            *c = c.saturating_add(bytes);
        }
        self.read_and_parse(stack, id, &mut out);
        out
    }

    fn read_and_parse(&mut self, stack: &mut NetStack, id: RequestId, out: &mut Vec<GuestEvent>) {
        let Some(r) = self.reqs.get_mut(&id) else {
            return;
        };
        let conn = r.conn;
        loop {
            let max = r.credit.map_or(READ_CHUNK, |c| c.min(READ_CHUNK));
            if max == 0 {
                break;
            }
            let data = stack.inbound_read(conn, max);
            if data.is_empty() {
                break;
            }
            if let Some(c) = &mut r.credit {
                *c -= data.len();
            }
            r.inbuf.extend_from_slice(&data);
        }
        if let Err(e) = parse(id, r, out) {
            out.push(GuestEvent::Error(id, e));
            r.phase = Phase::Done;
            stack.inbound_abort(conn);
        } else if r.eof_pending && r.credit != Some(0) {
            r.eof_pending = false;
            finish_eof(id, r, out);
        }
        if matches!(r.phase, Phase::Done) {
            stack.inbound_close(conn);
            self.reqs.remove(&id);
            self.by_conn.remove(&conn);
        }
    }

    /// Request body bytes.
    pub fn body(&mut self, stack: &mut NetStack, id: RequestId, data: &[u8]) {
        let Some(r) = self.reqs.get_mut(&id) else {
            return;
        };
        if data.is_empty() || r.upload_done {
            return;
        }
        if r.chunked_upload {
            r.pending_out
                .extend_from_slice(format!("{:x}\r\n", data.len()).as_bytes());
            r.pending_out.extend_from_slice(data);
            r.pending_out.extend_from_slice(b"\r\n");
        } else {
            r.pending_out.extend_from_slice(data);
        }
        flush(stack, r);
    }

    pub fn body_end(&mut self, stack: &mut NetStack, id: RequestId) {
        let Some(r) = self.reqs.get_mut(&id) else {
            return;
        };
        if r.chunked_upload && !r.upload_done {
            r.pending_out.extend_from_slice(b"0\r\n\r\n");
        }
        r.upload_done = true;
        flush(stack, r);
    }

    /// Bytes buffered for upload (apply backpressure to the page above some threshold).
    pub fn pending_upload(&self, id: RequestId) -> usize {
        self.reqs.get(&id).map_or(0, |r| r.pending_out.len())
    }

    pub fn cancel(&mut self, stack: &mut NetStack, id: RequestId) {
        if let Some(r) = self.reqs.remove(&id) {
            self.by_conn.remove(&r.conn);
            stack.inbound_abort(r.conn);
        }
    }

    /// Whether `conn` belongs to this client (other inbound users can skip those events).
    pub fn owns(&self, conn: InboundId) -> bool {
        self.by_conn.contains_key(&conn)
    }

    /// Advance requests with the inbound events from the last poll.
    pub fn process(&mut self, stack: &mut NetStack, events: &[InboundEvent]) -> Vec<GuestEvent> {
        let mut out = Vec::new();
        for ev in events {
            let (conn, kind) = match *ev {
                InboundEvent::Connected(c) => (c, 0),
                InboundEvent::Readable(c) => (c, 1),
                InboundEvent::Writable(c) => (c, 2),
                InboundEvent::Closed(c) => (c, 3),
                InboundEvent::Reset(c) => (c, 4),
            };
            let Some(&id) = self.by_conn.get(&conn) else {
                continue;
            };
            let Some(r) = self.reqs.get_mut(&id) else {
                continue;
            };
            match kind {
                0 | 2 => flush(stack, r),
                1 => {
                    self.read_and_parse(stack, id, &mut out);
                    continue;
                }
                3 => {
                    if r.credit == Some(0) {
                        // Unread data may still be in the window; finish after the next grant.
                        r.eof_pending = true;
                        continue;
                    }
                    finish_eof(id, r, &mut out);
                    stack.inbound_close(conn);
                }
                _ => {
                    if !matches!(r.phase, Phase::Done) {
                        let msg = if matches!(r.phase, Phase::Head) && r.inbuf.is_empty() {
                            "connection refused or reset (is the guest listening on this port?)"
                        } else {
                            "connection reset by the guest"
                        };
                        out.push(GuestEvent::Error(id, msg.into()));
                    }
                    r.phase = Phase::Done;
                }
            }
            if matches!(r.phase, Phase::Done) {
                if !matches!(ev, InboundEvent::Reset(_)) {
                    stack.inbound_close(conn);
                }
                self.reqs.remove(&id);
                self.by_conn.remove(&conn);
            }
        }
        out
    }
}

/// The guest closed its side: complete a close-delimited body, otherwise report truncation.
fn finish_eof(id: RequestId, r: &mut Req, out: &mut Vec<GuestEvent>) {
    match &r.phase {
        Phase::UntilClose => out.push(GuestEvent::End(id)),
        Phase::Done => {}
        _ => out.push(GuestEvent::Error(
            id,
            "guest closed the connection before the response was complete".into(),
        )),
    }
    r.phase = Phase::Done;
}

/// A field line of a request to the guest: the value's bytes are its ByteString's
/// ([`headers::isomorphic_encode`]), as a browser sends a `Headers` value.
fn push_field(out: &mut Vec<u8>, name: &str, value: &str) {
    out.extend_from_slice(name.as_bytes());
    out.extend_from_slice(b": ");
    headers::isomorphic_encode(value, out);
    out.extend_from_slice(b"\r\n");
}

/// A response's fields, their values ByteStrings of their bytes (raw UTF-8 and latin1 alike), as a
/// browser's `Headers` has them: decoded as UTF-8, a value with a byte from 0x80 was no ByteString,
/// and `Headers.append` refused it (pod.fetch and the preview worker dropped it).
fn field_values(fields: &[httparse::Header<'_>]) -> Vec<(String, String)> {
    fields
        .iter()
        .map(|h| {
            (
                h.name.to_string(),
                headers::isomorphic_decode(headers::trim_ows(h.value)),
            )
        })
        .collect()
}

/// The reason phrase's bytes in a status line ("HTTP/1.1 200 OK": what follows the code and its space).
fn reason_bytes(head: &[u8]) -> &[u8] {
    let line = head.split(|&b| b == b'\n').next().unwrap_or_default();
    let line = line.strip_suffix(b"\r").unwrap_or(line);
    line.splitn(3, |&b| b == b' ').nth(2).unwrap_or_default()
}

fn flush(stack: &mut NetStack, r: &mut Req) {
    if r.pending_out.is_empty() {
        return;
    }
    let n = stack.inbound_write(r.conn, &r.pending_out);
    r.pending_out.drain(..n);
}

fn parse(id: RequestId, r: &mut Req, out: &mut Vec<GuestEvent>) -> Result<(), String> {
    loop {
        match &mut r.phase {
            Phase::Head => {
                let mut hdrs = [httparse::EMPTY_HEADER; 128];
                let mut resp = httparse::Response::new(&mut hdrs);
                let n = match resp.parse(&r.inbuf) {
                    Ok(httparse::Status::Complete(n)) => n,
                    Ok(httparse::Status::Partial) => {
                        if r.inbuf.len() > crate::http::MAX_HEAD {
                            return Err("response head too large".into());
                        }
                        return Ok(());
                    }
                    Err(e) => return Err(format!("malformed response from guest: {e}")),
                };
                let status = resp.code.unwrap_or(0);
                // The reason's bytes, which httparse gives as "" when one is from 0x80.
                let status_text = headers::isomorphic_decode(reason_bytes(&r.inbuf[..n]));
                let headers = field_values(resp.headers);
                r.inbuf.drain(..n);
                if (100..200).contains(&status) && status != 101 {
                    // Interim response (100 Continue, 103 Early Hints): wait for the final one.
                    continue;
                }
                let chunked = headers
                    .iter()
                    .filter(|(n, _)| n.eq_ignore_ascii_case("transfer-encoding"))
                    .any(|(_, v)| v.to_ascii_lowercase().contains("chunked"));
                let length = headers::get(&headers, "content-length").and_then(|v| v.parse().ok());
                let next = if r.head_only || status == 204 || status == 304 {
                    Phase::Body(BodyDecoder::new(Framing::None))
                } else if chunked {
                    Phase::Body(BodyDecoder::new(Framing::Chunked))
                } else if let Some(n) = length {
                    Phase::Body(BodyDecoder::new(Framing::Length(n)))
                } else {
                    Phase::UntilClose
                };
                let headers = headers
                    .into_iter()
                    .filter(|(n, _)| !is_hop_by_hop(n))
                    .collect();
                out.push(GuestEvent::Head {
                    id,
                    status,
                    status_text,
                    headers,
                });
                r.phase = next;
            }
            Phase::Body(d) => {
                let mut body = Vec::new();
                let n = d
                    .feed(&r.inbuf, &mut body)
                    .map_err(|e| format!("malformed response body: {e:?}"))?;
                r.inbuf.drain(..n);
                if !body.is_empty() {
                    out.push(GuestEvent::Data(id, body));
                }
                if d.is_done() {
                    out.push(GuestEvent::End(id));
                    r.phase = Phase::Done;
                }
                return Ok(());
            }
            Phase::UntilClose => {
                if !r.inbuf.is_empty() {
                    out.push(GuestEvent::Data(id, std::mem::take(&mut r.inbuf)));
                }
                return Ok(());
            }
            Phase::Done => return Ok(()),
        }
    }
}

// ---- WebSocket client (preview WebSocket shim, HMR) ----------------------------------------

/// Identifies one WebSocket opened with [`WsClient`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct WsConnId(pub u64);

/// A WebSocket to a guest port.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WsRequest {
    pub port: u16,
    /// Origin-form target (`/path?query`).
    pub target: String,
    pub protocols: Vec<String>,
    /// Extra handshake headers (Origin, Cookie, ...). Host defaults to `localhost:PORT`.
    pub headers: Vec<(String, String)>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WsClientEvent {
    Open {
        id: WsConnId,
        protocol: Option<String>,
    },
    Message(WsConnId, WsMessage),
    /// Closed by either side; `code` is None when the connection ended without a close frame.
    Closed {
        id: WsConnId,
        code: Option<u16>,
        reason: String,
    },
    Error(WsConnId, String),
}

enum WsPhase {
    Handshake,
    Open,
    Done,
}

struct WsConn {
    conn: InboundId,
    key: String,
    phase: WsPhase,
    inbuf: Vec<u8>,
    pending_out: Vec<u8>,
    decoder: FrameDecoder,
    close_sent: bool,
}

/// WebSocket client for guest services.
#[derive(Default)]
pub struct WsClient {
    conns: HashMap<WsConnId, WsConn>,
    by_conn: HashMap<InboundId, WsConnId>,
    next: u64,
    rng: u64,
}

impl WsClient {
    pub fn new() -> Self {
        let mut seed = [0u8; 8];
        let _ = ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut seed);
        Self {
            rng: u64::from_le_bytes(seed) | 1,
            ..Self::default()
        }
    }

    fn random(&mut self) -> u64 {
        // xorshift64*: masks only need to be unpredictable to the guest, not secret.
        self.rng ^= self.rng >> 12;
        self.rng ^= self.rng << 25;
        self.rng ^= self.rng >> 27;
        self.rng.wrapping_mul(0x2545_f491_4f6c_dd1d)
    }

    fn mask(&mut self) -> [u8; 4] {
        (self.random() as u32).to_le_bytes()
    }

    pub fn open(&mut self, stack: &mut NetStack, req: WsRequest) -> WsConnId {
        self.next += 1;
        let id = WsConnId(self.next);
        let conn = stack.inbound_connect(req.port);
        let mut key_bytes = [0u8; 16];
        key_bytes[..8].copy_from_slice(&self.random().to_le_bytes());
        key_bytes[8..].copy_from_slice(&self.random().to_le_bytes());
        let key = ws::base64_encode(&key_bytes);
        let mut head = format!(
            "GET {} HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n",
            req.target
        )
        .into_bytes();
        if headers::get(&req.headers, "host").is_none() {
            head.extend_from_slice(format!("Host: localhost:{}\r\n", req.port).as_bytes());
        }
        if !req.protocols.is_empty() {
            push_field(
                &mut head,
                "Sec-WebSocket-Protocol",
                &req.protocols.join(", "),
            );
        }
        for (n, v) in &req.headers {
            let lower = n.to_ascii_lowercase();
            if is_hop_by_hop(&lower) || lower.starts_with("sec-websocket-") {
                continue;
            }
            push_field(&mut head, n, v);
        }
        head.extend_from_slice(b"\r\n");
        self.by_conn.insert(conn, id);
        self.conns.insert(
            id,
            WsConn {
                conn,
                key,
                phase: WsPhase::Handshake,
                inbuf: Vec::new(),
                pending_out: head,
                decoder: FrameDecoder::server_frames(),
                close_sent: false,
            },
        );
        id
    }

    pub fn send(&mut self, stack: &mut NetStack, id: WsConnId, message: &WsMessage) {
        let mask = self.mask();
        let Some(c) = self.conns.get_mut(&id) else {
            return;
        };
        if c.close_sent || matches!(c.phase, WsPhase::Done) {
            return;
        }
        let (op, data) = match message {
            WsMessage::Text(t) => (0x1, t.as_bytes()),
            WsMessage::Binary(b) => (0x2, b.as_slice()),
        };
        c.pending_out
            .extend(ws::encode_client_frame(true, op, data, mask));
        ws_flush(stack, c);
    }

    /// Start the closing handshake.
    pub fn close(&mut self, stack: &mut NetStack, id: WsConnId, code: Option<u16>, reason: &str) {
        let mask = self.mask();
        let Some(c) = self.conns.get_mut(&id) else {
            return;
        };
        if c.close_sent {
            return;
        }
        c.close_sent = true;
        if matches!(c.phase, WsPhase::Handshake) {
            self.abort(stack, id);
            return;
        }
        let mut payload = Vec::new();
        if let Some(code) = code {
            payload.extend_from_slice(&code.to_be_bytes());
            payload.extend_from_slice(&reason.as_bytes()[..reason.len().min(123)]);
        }
        c.pending_out
            .extend(ws::encode_client_frame(true, 0x8, &payload, mask));
        ws_flush(stack, c);
    }

    pub fn abort(&mut self, stack: &mut NetStack, id: WsConnId) {
        if let Some(c) = self.conns.remove(&id) {
            self.by_conn.remove(&c.conn);
            stack.inbound_abort(c.conn);
        }
    }

    pub fn owns(&self, conn: InboundId) -> bool {
        self.by_conn.contains_key(&conn)
    }

    pub fn process(&mut self, stack: &mut NetStack, events: &[InboundEvent]) -> Vec<WsClientEvent> {
        let mut out = Vec::new();
        for ev in events {
            let conn = match *ev {
                InboundEvent::Connected(c)
                | InboundEvent::Readable(c)
                | InboundEvent::Writable(c)
                | InboundEvent::Closed(c)
                | InboundEvent::Reset(c) => c,
            };
            let Some(&id) = self.by_conn.get(&conn) else {
                continue;
            };
            let pong_mask = self.mask();
            let Some(c) = self.conns.get_mut(&id) else {
                continue;
            };
            match ev {
                InboundEvent::Connected(_) | InboundEvent::Writable(_) => ws_flush(stack, c),
                InboundEvent::Readable(_) => {
                    loop {
                        let data = stack.inbound_read(conn, READ_CHUNK);
                        if data.is_empty() {
                            break;
                        }
                        c.inbuf.extend_from_slice(&data);
                    }
                    if let Err(e) = ws_parse(id, c, pong_mask, &mut out) {
                        out.push(WsClientEvent::Error(id, e));
                        c.phase = WsPhase::Done;
                        stack.inbound_abort(conn);
                    }
                    ws_flush(stack, c);
                }
                InboundEvent::Closed(_) => {
                    if !matches!(c.phase, WsPhase::Done) {
                        if matches!(c.phase, WsPhase::Handshake) {
                            out.push(WsClientEvent::Error(
                                id,
                                "guest closed the connection during the WebSocket handshake".into(),
                            ));
                        } else {
                            out.push(WsClientEvent::Closed {
                                id,
                                code: None,
                                reason: String::new(),
                            });
                        }
                    }
                    c.phase = WsPhase::Done;
                }
                InboundEvent::Reset(_) => {
                    if !matches!(c.phase, WsPhase::Done) {
                        out.push(WsClientEvent::Error(
                            id,
                            if matches!(c.phase, WsPhase::Handshake) {
                                "connection refused or reset (is the guest listening on this port?)"
                                    .into()
                            } else {
                                "connection reset by the guest".into()
                            },
                        ));
                    }
                    c.phase = WsPhase::Done;
                }
            }
            if matches!(c.phase, WsPhase::Done) {
                if !matches!(ev, InboundEvent::Reset(_)) {
                    ws_flush(stack, c);
                    stack.inbound_close(conn);
                }
                self.conns.remove(&id);
                self.by_conn.remove(&conn);
            }
        }
        out
    }
}

fn ws_flush(stack: &mut NetStack, c: &mut WsConn) {
    if !c.pending_out.is_empty() {
        let n = stack.inbound_write(c.conn, &c.pending_out);
        c.pending_out.drain(..n);
    }
}

fn ws_parse(
    id: WsConnId,
    c: &mut WsConn,
    pong_mask: [u8; 4],
    out: &mut Vec<WsClientEvent>,
) -> Result<(), String> {
    if matches!(c.phase, WsPhase::Handshake) {
        let mut hdrs = [httparse::EMPTY_HEADER; 64];
        let mut resp = httparse::Response::new(&mut hdrs);
        let n = match resp.parse(&c.inbuf) {
            Ok(httparse::Status::Complete(n)) => n,
            Ok(httparse::Status::Partial) => return Ok(()),
            Err(e) => return Err(format!("malformed handshake response: {e}")),
        };
        let status = resp.code.unwrap_or(0);
        let headers = field_values(resp.headers);
        if status != 101 {
            return Err(format!(
                "WebSocket handshake rejected by the guest: HTTP {status}"
            ));
        }
        if headers::get(&headers, "sec-websocket-accept") != Some(ws::accept_key(&c.key).as_str()) {
            return Err("WebSocket handshake: bad Sec-WebSocket-Accept".into());
        }
        let protocol = headers::get(&headers, "sec-websocket-protocol").map(str::to_string);
        c.inbuf.drain(..n);
        c.phase = WsPhase::Open;
        out.push(WsClientEvent::Open { id, protocol });
    }
    if !matches!(c.phase, WsPhase::Open) {
        return Ok(());
    }
    let mut events = Vec::new();
    let n = c
        .decoder
        .decode(&c.inbuf, &mut events)
        .map_err(|v| format!("WebSocket protocol error from the guest: {}", v.1))?;
    c.inbuf.drain(..n);
    for ev in events {
        match ev {
            WsEvent::Message(m) => out.push(WsClientEvent::Message(id, m)),
            WsEvent::Ping(p) => c
                .pending_out
                .extend(ws::encode_client_frame(true, 0xA, &p, pong_mask)),
            WsEvent::Pong => {}
            WsEvent::Close(code, reason) => {
                if !c.close_sent {
                    let mut payload = Vec::new();
                    if let Some(code) = code {
                        payload.extend_from_slice(&code.to_be_bytes());
                    }
                    c.pending_out
                        .extend(ws::encode_client_frame(true, 0x8, &payload, pong_mask));
                    c.close_sent = true;
                }
                out.push(WsClientEvent::Closed { id, code, reason });
                c.phase = WsPhase::Done;
                break;
            }
        }
    }
    Ok(())
}
