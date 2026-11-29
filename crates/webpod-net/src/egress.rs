//! Egress interface: how proxied traffic leaves the pod.
//!
//! The stack never performs I/O itself. While polling it issues commands through [`Egress`];
//! the host (for example the browser glue calling `fetch()`) completes them asynchronously by
//! calling back into [`crate::NetStack`]:
//!
//! | command (stack -> host)        | completion (host -> stack)                                   |
//! |--------------------------------|--------------------------------------------------------------|
//! | [`Egress::http_start`]        | [`crate::NetStack::http_response_head`], `_data`, `_end`, `_error` |
//! | [`Egress::http_body`] / `_end` | (request body upload)                                       |
//! | [`Egress::stream_open`]       | [`crate::NetStack::stream_data`], `stream_closed`, `stream_error` |
//!
//! Response bodies are pushed in chunks as they arrive (streaming), with backpressure through
//! [`crate::NetStack::http_response_capacity`].

use crate::router::Route;
use crate::ws::WsMessage;

/// Identifies one proxied HTTP request/response exchange.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct ExchangeId(pub u64);

/// Identifies one raw byte stream (non-HTTP TCP, or TLS that is tunnelled rather than
/// intercepted).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct StreamId(pub u64);

/// Identifies one bridged WebSocket.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct WebSocketId(pub u64);

/// A WebSocket the guest wants to open.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WebSocketRequest {
    /// `ws://...` or `wss://...`.
    pub url: String,
    /// Offered subprotocols (`Sec-WebSocket-Protocol`), in order.
    pub protocols: Vec<String>,
    /// Other end-to-end request headers (Origin, Cookie, Authorization, ...). A browser
    /// `WebSocket` cannot send them; relay egresses can.
    pub headers: Vec<(String, String)>,
}

/// How the request body will be delivered through [`Egress::http_body`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RequestBody {
    /// No body; `http_body_end` follows immediately.
    Empty,
    /// Exactly this many bytes.
    Length(u64),
    /// Unknown length (chunked upload). Egresses that cannot stream uploads must buffer.
    Streaming,
}

/// A request to send upstream.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HttpRequest {
    pub method: String,
    /// Absolute URL (`http://host[:port]/path?query` or `https://...`).
    pub url: String,
    /// End-to-end headers in wire order; hop-by-hop headers and Host are removed. Headers a
    /// browser may not set are kept; see [`crate::headers::is_forbidden_request_header`].
    pub headers: Vec<(String, String)>,
    pub body: RequestBody,
}

/// Response head delivered by the egress.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct HttpResponseHead {
    pub status: u16,
    /// Reason phrase; derived from the status when empty.
    pub status_text: String,
    /// All readable response headers. Values combined by the browser (`a, b`) are split back
    /// into separate lines for list-valued headers.
    pub headers: Vec<(String, String)>,
    /// The body bytes that will be delivered are already content-decoded (browser `fetch`
    /// always decodes gzip/br/deflate). If so, Content-Encoding/Content-Length are rewritten.
    pub body_decoded: bool,
    /// The egress followed redirects; `url` is the final URL.
    pub redirected: bool,
    pub url: Option<String>,
}

/// Why an egress could not complete a request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EgressErrorKind {
    /// DNS failure, connection refused or reset, TLS failure upstream.
    Network,
    /// The browser refused the request because of CORS (the usual cause of `TypeError: Failed
    /// to fetch`). Hint: configure a CORS proxy or relay for this host.
    Cors,
    Timeout,
    /// Blocked by routing policy.
    Denied,
    /// The egress does not support this kind of request.
    Unsupported,
    /// Cancelled by the host.
    Aborted,
    Other,
}

impl EgressErrorKind {
    pub fn as_str(self) -> &'static str {
        match self {
            EgressErrorKind::Network => "network",
            EgressErrorKind::Cors => "cors",
            EgressErrorKind::Timeout => "timeout",
            EgressErrorKind::Denied => "denied",
            EgressErrorKind::Unsupported => "unsupported",
            EgressErrorKind::Aborted => "aborted",
            EgressErrorKind::Other => "other",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EgressError {
    pub kind: EgressErrorKind,
    pub message: String,
}

impl EgressError {
    pub fn new(kind: EgressErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }
}

/// Destination of a connection as seen by the router.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Target {
    /// Domain name (from DNS fake-IP, SNI or Host header) or the IP literal.
    pub host: String,
    pub port: u16,
}

/// Commands issued by the stack to the host. All methods must return quickly; completion is
/// reported back asynchronously through the [`crate::NetStack`] methods.
pub trait Egress {
    /// Start an HTTP exchange. The request body follows through [`Self::http_body`] and
    /// [`Self::http_body_end`].
    fn http_start(&mut self, id: ExchangeId, route: &Route, request: HttpRequest);
    fn http_body(&mut self, id: ExchangeId, chunk: &[u8]);
    fn http_body_end(&mut self, id: ExchangeId);
    /// The guest went away; stop the request and drop any further completions for `id`.
    fn http_cancel(&mut self, id: ExchangeId);

    /// Open a raw byte stream to `target` (relays). Return false if unsupported; the guest
    /// connection is then reset.
    fn stream_open(&mut self, id: StreamId, route: &Route, target: &Target) -> bool {
        let _ = (id, route, target);
        false
    }
    /// Bytes from the guest. Returns how many were accepted; the stack offers the rest again
    /// on a later poll (keeping it in the guest's TCP window), so an egress without send credit
    /// applies backpressure by returning less. Call `NetStack::poll` when credit comes back.
    fn stream_send(&mut self, id: StreamId, data: &[u8]) -> usize {
        let _ = id;
        data.len()
    }
    /// The guest closed its sending side.
    fn stream_close(&mut self, id: StreamId) {
        let _ = id;
    }

    /// Open a datagram flow (guest UDP) to `target` through a relay route. Datagrams use the
    /// stream methods: one [`Self::stream_send`] per datagram (the egress may drop it, as UDP
    /// does; the return value is ignored), [`Self::stream_close`] when the flow goes idle, and
    /// one [`crate::NetStack::stream_data`] per datagram back. Return false if unsupported; the
    /// datagram is dropped.
    fn datagram_open(&mut self, id: StreamId, route: &Route, target: &Target) -> bool {
        let _ = (id, route, target);
        false
    }

    /// Open a WebSocket. Return false if unsupported (the guest gets 501). Completion:
    /// [`crate::NetStack::ws_opened`] or [`crate::NetStack::ws_error`].
    fn ws_open(&mut self, id: WebSocketId, route: &Route, request: WebSocketRequest) -> bool {
        let _ = (id, route, request);
        false
    }
    fn ws_send(&mut self, id: WebSocketId, message: &WsMessage) {
        let _ = (id, message);
    }
    /// The guest closed the WebSocket (or its connection). `code` is the guest's close code,
    /// if any; browsers only accept 1000 and 3000-4999 in `WebSocket.close()`, so map others
    /// to 1000. No further completions are needed except an optional
    /// [`crate::NetStack::ws_closed`] carrying the upstream close code.
    fn ws_close(&mut self, id: WebSocketId, code: Option<u16>, reason: &str) {
        let _ = (id, code, reason);
    }
}
