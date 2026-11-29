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
        let mut head = format!("{} {} HTTP/1.1\r\n", req.method, req.target);
        if headers::get(&req.headers, "host").is_none() {
            head.push_str(&format!("Host: localhost:{}\r\n", req.port));
        }
        for (n, v) in &req.headers {
            if is_hop_by_hop(n) || n.eq_ignore_ascii_case("content-length") {
                continue;
            }
            let v: String = v.chars().filter(|c| *c != '\r' && *c != '\n').collect();
            head.push_str(&format!("{n}: {v}\r\n"));
        }
        match req.body_length {
            Some(0) => {}
            Some(n) => head.push_str(&format!("Content-Length: {n}\r\n")),
            None => head.push_str("Transfer-Encoding: chunked\r\n"),
        }
        head.push_str("Connection: close\r\n\r\n");
        self.by_conn.insert(conn, id);
        self.reqs.insert(
            id,
            Req {
                conn,
                head_only: req.method.eq_ignore_ascii_case("HEAD"),
                chunked_upload,
                pending_out: head.into_bytes(),
                upload_done: req.body_length == Some(0),
                inbuf: Vec::new(),
                phase: Phase::Head,
            },
        );
        id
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
                    loop {
                        let data = stack.inbound_read(conn, READ_CHUNK);
                        if data.is_empty() {
                            break;
                        }
                        r.inbuf.extend_from_slice(&data);
                    }
                    if let Err(e) = parse(id, r, &mut out) {
                        out.push(GuestEvent::Error(id, e));
                        r.phase = Phase::Done;
                        stack.inbound_abort(conn);
                    }
                }
                3 => {
                    match &r.phase {
                        Phase::UntilClose => out.push(GuestEvent::End(id)),
                        Phase::Done => {}
                        _ => out.push(GuestEvent::Error(
                            id,
                            "guest closed the connection before the response was complete".into(),
                        )),
                    }
                    r.phase = Phase::Done;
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
                let status_text = resp.reason.unwrap_or("").to_string();
                let headers: Vec<(String, String)> = resp
                    .headers
                    .iter()
                    .map(|h| {
                        (
                            h.name.to_string(),
                            String::from_utf8_lossy(h.value).trim().to_string(),
                        )
                    })
                    .collect();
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
