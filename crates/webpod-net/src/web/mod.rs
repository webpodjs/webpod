//! Browser egress: [`Egress`] on top of `fetch()` and `WebSocket`. Compiled only for
//! `wasm32`; works in a window or a worker (it looks up `fetch` on the global object).
//!
//! The egress runs requests as local futures and queues their completions. The host loop is:
//!
//! ```text
//! on frames from the guest, on WebEgress notify, on stack.poll_delay() timer:
//!     egress.apply(&mut stack);              // deliver completions
//!     stack.poll(now, &mut port, &mut egress);
//!     egress.refresh(&stack);                // hand out response-body credit (backpressure)
//! ```
//!
//! Behaviour:
//! - Status line and headers are delivered when `fetch()` resolves; the body is read from the
//!   `ReadableStream` chunk by chunk, only while the stack has room for it.
//! - Every status keeps its body; all readable headers are passed on (the stack splits combined
//!   list values). `credentials: "omit"`, `cache: "no-store"`, `redirect: "follow"`,
//!   `referrerPolicy: "no-referrer"` (the host page URL is not leaked to targets). The guest's
//!   `User-Agent` is not passed on: the browser's goes instead (Chromium would drop it anyway;
//!   in Firefox and Safari it would cost every cross-origin request a preflight). The CORS proxy
//!   route keeps it.
//! - Request bodies are buffered (up to [`WebEgressConfig::max_buffered_upload`]) unless
//!   [`WebEgressConfig::stream_uploads`] is set, the feature test passes and the target is
//!   `https:` (streaming needs HTTP/2; only Chromium supports it, Playwright WebKit misreports
//!   it, Firefox would silently send `"[object ReadableStream]"`). A buffered copy is kept so a
//!   failed streaming attempt is retried once, buffered, before any response arrived. Buffered
//!   bodies from 64 KiB up go to `fetch()` as a `Blob`: Chromium hands an
//!   ArrayBuffer body to its network service on the calling thread (the net Worker stalled about
//!   1 s per 32 MiB), a Blob off it.
//! - Firefox resolves `fetch()` only when the first body byte arrives, so the guest sees the
//!   status line no earlier than that.
//! - On an https page, `http://` and `ws://` targets are upgraded (mixed content would be
//!   blocked anyway), except localhost.
//! - Browsers allow six HTTP/1.1 connections per origin: a request that starts while six others
//!   to the same `http:` origin are still open gets `X-Webpod-Warning` (the first of a burst also
//!   a log line), so a stall behind long polls or SSE streams is visible from the guest.
//! - Failures are mapped to [`EgressError`] (the stack turns them into 502 + X-Webpod-Error) and
//!   logged at warn level with the request's origin (browsers do not say why a fetch failed, so
//!   the console line is often the only hint).

mod inbound;
mod relay;

pub use inbound::InboundBridge;
pub use relay::{RelayConfig, TokenSource};

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::rc::Rc;
use std::task::{Context, Poll, Waker};

use js_sys::{Array, Function, Object, Reflect, Uint8Array};
use wasm_bindgen::prelude::*;
use wasm_bindgen::{JsCast, JsValue};
use wasm_bindgen_futures::{JsFuture, spawn_local};
use web_sys::{
    AbortController, BinaryType, Blob, CloseEvent, Headers, MessageEvent, ReadableStream,
    ReadableStreamDefaultController, ReadableStreamDefaultReader, ReferrerPolicy, Request,
    RequestCache, RequestCredentials, RequestInit, RequestMode, RequestRedirect, Response,
    WebSocket,
};
use webpod_relay_proto::Proto;

use crate::egress::{
    Egress, EgressError, EgressErrorKind, ExchangeId, HttpRequest, HttpResponseHead, RequestBody,
    StreamId, Target, WebSocketId, WebSocketRequest,
};
use crate::headers::{
    is_cors_safelisted, is_forbidden_request_header, isomorphic_decode, isomorphic_encode,
};
use crate::router::Route;
use crate::stack::NetStack;
use crate::ws::WsMessage;

#[derive(Clone, Debug)]
pub struct WebEgressConfig {
    /// Stream request bodies with `duplex: "half"` when the browser supports it.
    pub stream_uploads: bool,
    /// Largest request body buffered when not streaming.
    pub max_buffered_upload: usize,
    /// Upgrade `http:`/`ws:` to `https:`/`wss:` on secure pages (except localhost).
    pub upgrade_insecure: bool,
    /// Relays by name, for `Route::Relay(name)`.
    pub relays: Vec<(String, RelayConfig)>,
    /// `Route::CorsProxy` bases that are cors-anywhere style prefixes (`<base><url>`) rather than
    /// webpod CORS proxies (docs/design/cors-proxy-protocol.md).
    pub prefix_proxies: Vec<String>,
    /// Bearer tokens for webpod CORS proxies, by base URL.
    pub cors_proxy_tokens: Vec<(String, String)>,
}

impl Default for WebEgressConfig {
    fn default() -> Self {
        Self {
            stream_uploads: false,
            max_buffered_upload: 256 * 1024 * 1024,
            upgrade_insecure: true,
            relays: Vec::new(),
            prefix_proxies: Vec::new(),
            cors_proxy_tokens: Vec::new(),
        }
    }
}

pub(crate) enum Completion {
    Head(ExchangeId, HttpResponseHead),
    Data(ExchangeId, Vec<u8>),
    End(ExchangeId),
    Error(ExchangeId, EgressError),
    WsOpened(WebSocketId, String),
    WsMessage(WebSocketId, WsMessage),
    WsClosed(WebSocketId, Option<u16>, String),
    WsError(WebSocketId, EgressError),
    StreamData(StreamId, Vec<u8>),
    StreamClosed(StreamId),
    StreamError(StreamId, EgressError),
    /// Nothing to deliver, but the stack should poll (relay credit came back).
    Wake,
}

#[derive(Default)]
pub(crate) struct Shared {
    queue: RefCell<VecDeque<Completion>>,
    notify: RefCell<Option<Function>>,
    /// Response body bytes read from fetch() and not copied into wasm memory yet (read_body copies
    /// a chunk as the stack makes room, and WebKit hands over many MiB at once), now and at most.
    held: Cell<usize>,
    held_peak: Cell<usize>,
}

impl Shared {
    fn hold(&self, n: usize) {
        let h = self.held.get() + n;
        self.held.set(h);
        self.held_peak.set(self.held_peak.get().max(h));
    }

    fn unhold(&self, n: usize) {
        self.held.set(self.held.get().saturating_sub(n));
    }

    pub(crate) fn push(&self, c: Completion) {
        let was_empty = {
            let mut q = self.queue.borrow_mut();
            let e = q.is_empty();
            q.push_back(c);
            e
        };
        if was_empty {
            if let Some(f) = self.notify.borrow().as_ref() {
                let _ = f.call0(&JsValue::NULL);
            }
        }
    }
}

/// Per-exchange state shared with its fetch future.
struct ExState {
    /// Response body bytes the stack can take before the reader pauses.
    budget: Cell<usize>,
    waker: RefCell<Option<Waker>>,
    cancelled: Cell<bool>,
    abort: Option<AbortController>,
}

impl ExState {
    fn wake(&self) {
        if let Some(w) = self.waker.borrow_mut().take() {
            w.wake();
        }
    }
}

/// Resolves when the exchange has body credit or is cancelled.
struct Credit(Rc<ExState>);

impl Future for Credit {
    type Output = ();
    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<()> {
        if self.0.cancelled.get() || self.0.budget.get() > 0 {
            Poll::Ready(())
        } else {
            *self.0.waker.borrow_mut() = Some(cx.waker().clone());
            Poll::Pending
        }
    }
}

enum Upload {
    Buffer(Vec<u8>),
    Stream(ReadableStreamDefaultController),
}

struct Exchange {
    url: String,
    method: String,
    headers: Vec<(String, String)>,
    upload: Upload,
    state: Rc<ExState>,
    failed: bool,
    /// Buffered copy of a streamed body, for the fallback retry (None once over the limit).
    copy: Option<Vec<u8>>,
    upload_ended: bool,
    head_seen: bool,
    retried: bool,
    retry_on_end: bool,
    /// `http:` origin, for the per-origin connection count.
    origin: Option<String>,
    /// Requests already open to the same origin when this one started (if over the limit).
    crowded: Option<usize>,
    /// Sent through a webpod CORS proxy: the response is an envelope.
    proxied: bool,
    /// Only CORS-safelisted request headers (`Route::SimpleFetch`).
    simple: bool,
}

/// Connections a browser opens per HTTP/1.1 origin.
const HTTP1_CONNECTIONS_PER_ORIGIN: usize = 6;

/// Buffered request bodies from this size up are passed to `fetch()` as a `Blob`.
const BLOB_UPLOAD_MIN: usize = 64 * 1024;

/// A buffered request body for `fetch()` (None when empty).
fn upload_body(body: &[u8]) -> Option<JsValue> {
    if body.is_empty() {
        return None;
    }
    if body.len() >= BLOB_UPLOAD_MIN {
        // SAFETY: only the Blob constructor reads the view, and it copies it; nothing allocates
        // in wasm memory while the view exists.
        let view: JsValue = unsafe { Uint8Array::view(body) }.into();
        if let Ok(b) = Blob::new_with_u8_array_sequence(&Array::of1(&view)) {
            return Some(b.into());
        }
    }
    Some(Uint8Array::from(body).into())
}

/// `scheme://authority` of a URL (logs leave out paths and queries, which may carry secrets).
fn url_origin(url: &str) -> &str {
    let Some(i) = url.find("://") else {
        return url;
    };
    let end = url[i + 3..]
        .find(['/', '?', '#'])
        .map_or(url.len(), |j| i + 3 + j);
    &url[..end]
}

fn http_origin(url: &str) -> Option<String> {
    let rest = url.strip_prefix("http://")?;
    let authority = rest.split(['/', '?', '#']).next()?;
    Some(authority.to_ascii_lowercase())
}

fn new_state() -> Rc<ExState> {
    Rc::new(ExState {
        budget: Cell::new(crate::stack::RESPONSE_HIGH_WATER),
        waker: RefCell::new(None),
        cancelled: Cell::new(false),
        abort: AbortController::new().ok(),
    })
}

struct Socket {
    ws: WebSocket,
    _handlers: Vec<Closure<dyn FnMut(JsValue)>>,
}

/// [`Egress`] for the browser.
pub struct WebEgress {
    config: WebEgressConfig,
    shared: Rc<Shared>,
    exchanges: HashMap<ExchangeId, Exchange>,
    sockets: HashMap<WebSocketId, Socket>,
    streaming_supported: bool,
    secure_page: bool,
    /// Open fetches per `http:` origin.
    open_per_origin: HashMap<String, usize>,
    relays: relay::Relays,
}

/// Gauges of a [`WebEgress`] (soak tests, diagnostics).
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct EgressStats {
    /// fetch() calls in flight.
    pub fetches: usize,
    pub websockets: usize,
    pub relay_connections: usize,
    pub relay_streams: usize,
    /// Completions not yet applied to the stack, and the response body bytes among them.
    pub queued_completions: usize,
    pub queued_bytes: usize,
    /// Response body bytes read from fetch() and not in wasm memory yet (see `Shared::held`), now
    /// and at most so far.
    pub held_bytes: usize,
    pub held_peak: usize,
}

impl WebEgress {
    pub fn stats(&self) -> EgressStats {
        let (relay_connections, relay_streams) = self.relays.counts();
        EgressStats {
            fetches: self.exchanges.len(),
            websockets: self.sockets.len(),
            relay_connections,
            relay_streams,
            queued_completions: self.shared.queue.borrow().len(),
            queued_bytes: self
                .shared
                .queue
                .borrow()
                .iter()
                .map(|c| match c {
                    Completion::Data(_, d) | Completion::StreamData(_, d) => d.len(),
                    _ => 0,
                })
                .sum(),
            held_bytes: self.shared.held.get(),
            held_peak: self.shared.held_peak.get(),
        }
    }

    pub fn new(config: WebEgressConfig) -> Self {
        let shared = Rc::new(Shared::default());
        Self {
            streaming_supported: config.stream_uploads && supports_request_streams(),
            secure_page: is_secure_page(),
            relays: relay::Relays::new(shared.clone(), config.relays.clone()),
            config,
            shared,
            exchanges: HashMap::new(),
            sockets: HashMap::new(),
            open_per_origin: HashMap::new(),
        }
    }

    fn release_origin(&mut self, id: ExchangeId) {
        let origin = self.exchanges.get(&id).and_then(|e| e.origin.clone());
        if let Some(o) = origin {
            if let Some(n) = self.open_per_origin.get_mut(&o) {
                *n = n.saturating_sub(1);
                if *n == 0 {
                    self.open_per_origin.remove(&o);
                }
            }
        }
    }

    /// Called (at most once per batch) when completions become available; schedule the host
    /// loop from it (e.g. `queueMicrotask`).
    pub fn set_notify(&self, f: Option<Function>) {
        *self.shared.notify.borrow_mut() = f;
    }

    /// Whether streaming uploads are in use.
    pub fn streams_uploads(&self) -> bool {
        self.streaming_supported
    }

    /// Deliver queued completions to the stack. Returns how many were applied.
    pub fn apply(&mut self, stack: &mut NetStack) -> usize {
        let mut n = 0;
        loop {
            let next = self.shared.queue.borrow_mut().pop_front();
            let Some(c) = next else {
                break;
            };
            n += 1;
            match c {
                Completion::Head(id, mut head) => {
                    if let Some(ex) = self.exchanges.get_mut(&id) {
                        ex.head_seen = true;
                        if let (Some(n), Some(o)) = (ex.crowded, &ex.origin) {
                            head.headers.push((
                                "X-Webpod-Warning".into(),
                                format!(
                                    "browser-connection-limit: {n} other requests to {o} were open; browsers allow {HTTP1_CONNECTIONS_PER_ORIGIN} HTTP/1.1 connections per origin, so this one may have waited"
                                ),
                            ));
                        }
                    }
                    stack.http_response_head(id, head)
                }
                Completion::Error(id, e) if self.retry_buffered(id, &e) => {
                    log::info!(
                        "fetch: streaming upload failed ({}); retrying buffered",
                        e.message
                    );
                }
                Completion::Data(id, data) => stack.http_response_data(id, &data),
                Completion::End(id) => {
                    self.release_origin(id);
                    self.exchanges.remove(&id);
                    stack.http_response_end(id);
                }
                Completion::Error(id, e) => {
                    self.release_origin(id);
                    if let Some(ex) = self.exchanges.remove(&id) {
                        log::warn!("{} {}: {}", ex.method, url_origin(&ex.url), e.message);
                    }
                    stack.http_response_error(id, e);
                }
                Completion::WsOpened(id, p) => stack.ws_opened(id, Some(&p)),
                Completion::WsMessage(id, m) => stack.ws_message(id, &m),
                Completion::WsClosed(id, code, reason) => {
                    self.sockets.remove(&id);
                    stack.ws_closed(id, code, &reason);
                }
                Completion::WsError(id, e) => {
                    self.sockets.remove(&id);
                    stack.ws_error(id, e);
                }
                Completion::StreamData(id, d) => stack.stream_data(id, &d),
                Completion::StreamClosed(id) => {
                    self.relays.closed(id);
                    stack.stream_closed(id);
                }
                Completion::StreamError(id, e) => {
                    self.relays.forget(id);
                    stack.stream_error(id, e);
                }
                Completion::Wake => {}
            }
        }
        n
    }

    /// Refresh response-body credit from the stack's buffers and resume paused readers.
    pub fn refresh(&mut self, stack: &NetStack) {
        self.relays.refresh(stack);
        for (id, ex) in &self.exchanges {
            let cap = stack.http_response_capacity(*id);
            ex.state.budget.set(cap);
            if cap > 0 {
                ex.state.wake();
            }
        }
    }

    /// After a failed streaming upload, retry once with the buffered copy. Returns true if the
    /// error is absorbed by the retry.
    fn retry_buffered(&mut self, id: ExchangeId, e: &EgressError) -> bool {
        let Some(ex) = self.exchanges.get_mut(&id) else {
            return false;
        };
        let streamed = matches!(ex.upload, Upload::Stream(_));
        if !streamed
            || ex.head_seen
            || ex.retried
            || ex.copy.is_none()
            || !matches!(e.kind, EgressErrorKind::Network | EgressErrorKind::Other)
        {
            return false;
        }
        // The feature test lied (or the origin is HTTP/1.1): stop streaming from now on.
        self.streaming_supported = false;
        ex.retried = true;
        ex.failed = false;
        ex.state = new_state();
        if ex.upload_ended {
            let body = ex.copy.take().unwrap_or_default();
            ex.upload = Upload::Buffer(Vec::new());
            self.start_fetch(id, upload_body(&body), false);
        } else {
            ex.retry_on_end = true;
        }
        true
    }

    fn upgrade(&self, url: &str, from: &str, to: &str) -> String {
        if !self.config.upgrade_insecure || !self.secure_page {
            return url.to_string();
        }
        match url.strip_prefix(from) {
            Some(rest) if !is_local(rest) => format!("{to}{rest}"),
            _ => url.to_string(),
        }
    }

    fn start_fetch(&mut self, id: ExchangeId, body: Option<JsValue>, duplex: bool) {
        let Some(ex) = self.exchanges.get(&id) else {
            return;
        };
        let init = RequestInit::new();
        init.set_method(&ex.method);
        init.set_redirect(RequestRedirect::Follow);
        init.set_credentials(RequestCredentials::Omit);
        init.set_cache(RequestCache::NoStore);
        init.set_mode(RequestMode::Cors);
        init.set_referrer_policy(ReferrerPolicy::NoReferrer);
        init.set_referrer("");
        if let Some(a) = &ex.state.abort {
            init.set_signal(Some(&a.signal()));
        }
        let headers = match Headers::new() {
            Ok(h) => h,
            Err(e) => return self.fail(id, js_error(&e)),
        };
        // The Fetch standard allows 1024 bytes of safelisted header values in a simple request.
        let mut safelisted = 0;
        for (n, v) in &ex.headers {
            // The browser sends its own User-Agent: Chromium ignores one set by the page, Firefox
            // and Safari send it but only after a preflight, which many origins refuse.
            if is_forbidden_request_header(n) || n.eq_ignore_ascii_case("user-agent") {
                continue;
            }
            if ex.simple {
                // A ByteString's bytes: its chars.
                let len = v.chars().count();
                if !is_cors_safelisted(n, v) || safelisted + len > 1024 {
                    log::debug!("fetch: dropping {n} (no preflight on this route)");
                    continue;
                }
                safelisted += len;
            }
            if headers.append(n, v).is_err() {
                log::debug!("fetch: dropping header {n}");
            }
        }
        init.set_headers(&headers);
        if let Some(b) = &body {
            init.set_body(b);
        }
        if duplex {
            let _ = Reflect::set(&init, &"duplex".into(), &"half".into());
        }
        let request = match Request::new_with_str_and_init(&ex.url, &init) {
            Ok(r) => r,
            Err(e) => return self.fail(id, js_error(&e)),
        };
        let shared = self.shared.clone();
        let state = ex.state.clone();
        spawn_local(run_fetch(shared, id, state, request, ex.proxied));
    }

    fn fail(&mut self, id: ExchangeId, e: EgressError) {
        if let Some(ex) = self.exchanges.get_mut(&id) {
            if !ex.failed {
                ex.failed = true;
                self.shared.push(Completion::Error(id, e));
            }
        }
    }
}

impl Egress for WebEgress {
    fn http_start(&mut self, id: ExchangeId, route: &Route, request: HttpRequest) {
        let mut proxied = false;
        let mut headers = request.headers;
        let url = match route {
            Route::BrowserFetch | Route::SimpleFetch => {
                self.upgrade(&request.url, "http://", "https://")
            }
            Route::CorsProxy(base) if self.config.prefix_proxies.contains(base) => {
                format!("{base}{}", request.url)
            }
            Route::CorsProxy(base) => {
                // webpod CORS proxy: every header (forbidden ones included) travels as JSON.
                proxied = true;
                let list = Array::new();
                for (n, v) in &headers {
                    let pair = Array::new();
                    pair.push(&JsValue::from_str(n));
                    pair.push(&JsValue::from_str(&envelope_text(v)));
                    list.push(&pair);
                }
                let json = js_sys::JSON::stringify(&list)
                    .ok()
                    .and_then(|s| s.as_string())
                    .unwrap_or_else(|| "[]".into());
                let content_type = headers
                    .iter()
                    .find(|(n, _)| n.eq_ignore_ascii_case("content-type"))
                    .map(|(_, v)| v.clone());
                let mut h = vec![
                    ("X-Webpod-Url".to_string(), request.url.clone()),
                    ("X-Webpod-Request-Headers".to_string(), json),
                    ("X-Webpod-Redirect".to_string(), "manual".to_string()),
                ];
                if let Some(ct) = content_type {
                    h.push(("Content-Type".into(), ct));
                }
                if let Some((_, t)) = self
                    .config
                    .cors_proxy_tokens
                    .iter()
                    .find(|(b, _)| b == base)
                {
                    h.push(("Authorization".into(), format!("Bearer {t}")));
                }
                headers = h;
                format!("{}/v1/fetch", base.trim_end_matches('/'))
            }
            _ => {
                self.shared.push(Completion::Error(
                    id,
                    EgressError::new(
                        EgressErrorKind::Unsupported,
                        format!("route {route:?} is not available in the browser egress"),
                    ),
                ));
                return;
            }
        };
        let stream = self.streaming_supported
            && request.body != RequestBody::Empty
            && url.starts_with("https://");
        // A known length is reserved once: growing the buffer by doubling would hold up to twice
        // the body in wasm memory, which never shrinks.
        let reserve = match request.body {
            RequestBody::Length(n) if !stream => (n as usize).min(self.config.max_buffered_upload),
            _ => 0,
        };
        let mut ex = Exchange {
            url,
            method: request.method,
            headers,
            upload: Upload::Buffer(Vec::with_capacity(reserve)),
            state: new_state(),
            failed: false,
            copy: stream.then(Vec::new),
            upload_ended: false,
            head_seen: false,
            retried: false,
            retry_on_end: false,
            origin: None,
            crowded: None,
            proxied,
            simple: *route == Route::SimpleFetch,
        };
        if let Some(o) = http_origin(&ex.url) {
            let n = self.open_per_origin.entry(o.clone()).or_insert(0);
            if *n >= HTTP1_CONNECTIONS_PER_ORIGIN {
                // One warning per burst (every request still carries X-Webpod-Warning).
                if *n == HTTP1_CONNECTIONS_PER_ORIGIN {
                    log::warn!(
                        "fetch: {n} requests to http://{o} already open; the browser limits HTTP/1.1 to {HTTP1_CONNECTIONS_PER_ORIGIN} connections per origin, so further ones wait"
                    );
                }
                ex.crowded = Some(*n);
            }
            *n += 1;
            ex.origin = Some(o);
        }
        if stream {
            match readable_stream() {
                Ok((rs, controller)) => {
                    ex.upload = Upload::Stream(controller);
                    self.exchanges.insert(id, ex);
                    self.start_fetch(id, Some(rs.into()), true);
                    return;
                }
                Err(e) => log::debug!("fetch: cannot create upload stream: {e:?}"),
            }
        }
        self.exchanges.insert(id, ex);
    }

    fn http_body(&mut self, id: ExchangeId, chunk: &[u8]) {
        let max = self.config.max_buffered_upload;
        let Some(ex) = self.exchanges.get_mut(&id) else {
            return;
        };
        if ex.failed {
            return;
        }
        match &mut ex.upload {
            Upload::Buffer(buf) => {
                if buf.len() + chunk.len() > max {
                    buf.clear();
                    self.fail(
                        id,
                        EgressError::new(
                            EgressErrorKind::Unsupported,
                            format!(
                                "request body exceeds the {max}-byte buffering limit (streaming uploads unavailable in this browser)"
                            ),
                        ),
                    );
                } else {
                    buf.extend_from_slice(chunk);
                }
            }
            Upload::Stream(c) => {
                let _ = c.enqueue_with_chunk(&Uint8Array::from(chunk));
                if let Some(copy) = &mut ex.copy {
                    if copy.len() + chunk.len() > max {
                        ex.copy = None;
                    } else {
                        copy.extend_from_slice(chunk);
                    }
                }
            }
        }
    }

    fn http_body_end(&mut self, id: ExchangeId) {
        let Some(ex) = self.exchanges.get_mut(&id) else {
            return;
        };
        if ex.failed {
            return;
        }
        match &mut ex.upload {
            Upload::Buffer(buf) => {
                let body = upload_body(buf);
                buf.clear();
                buf.shrink_to_fit();
                self.start_fetch(id, body, false);
            }
            Upload::Stream(c) => {
                let _ = c.close();
                ex.upload_ended = true;
                if ex.retry_on_end {
                    ex.retry_on_end = false;
                    let body = ex.copy.take().unwrap_or_default();
                    ex.upload = Upload::Buffer(Vec::new());
                    self.start_fetch(id, upload_body(&body), false);
                }
            }
        }
    }

    fn http_cancel(&mut self, id: ExchangeId) {
        self.release_origin(id);
        if let Some(ex) = self.exchanges.remove(&id) {
            ex.state.cancelled.set(true);
            if let Some(a) = &ex.state.abort {
                a.abort();
            }
            ex.state.wake();
        }
    }

    fn ws_open(&mut self, id: WebSocketId, route: &Route, request: WebSocketRequest) -> bool {
        if *route != Route::BrowserWebSocket {
            return false;
        }
        let url = self.upgrade(&request.url, "ws://", "wss://");
        let protocols = Array::new();
        for p in &request.protocols {
            protocols.push(&JsValue::from_str(p));
        }
        let ws = match WebSocket::new_with_str_sequence(&url, &protocols) {
            Ok(ws) => ws,
            Err(e) => {
                self.shared.push(Completion::WsError(id, js_error(&e)));
                return true;
            }
        };
        ws.set_binary_type(BinaryType::Arraybuffer);
        let opened = Rc::new(Cell::new(false));

        let (s, o, w) = (self.shared.clone(), opened.clone(), ws.clone());
        let onopen = Closure::<dyn FnMut(JsValue)>::new(move |_| {
            o.set(true);
            s.push(Completion::WsOpened(id, w.protocol()));
        });
        let s = self.shared.clone();
        let onmessage = Closure::<dyn FnMut(JsValue)>::new(move |ev: JsValue| {
            let Ok(ev) = ev.dyn_into::<MessageEvent>() else {
                return;
            };
            let data = ev.data();
            let msg = if let Some(t) = data.as_string() {
                WsMessage::Text(t)
            } else {
                WsMessage::Binary(Uint8Array::new(&data).to_vec())
            };
            s.push(Completion::WsMessage(id, msg));
        });
        let (s, o) = (self.shared.clone(), opened);
        let onclose = Closure::<dyn FnMut(JsValue)>::new(move |ev: JsValue| {
            let Ok(ev) = ev.dyn_into::<CloseEvent>() else {
                return;
            };
            if o.get() {
                let code = match ev.code() {
                    1005 | 1006 => None,
                    c => Some(c),
                };
                s.push(Completion::WsClosed(id, code, ev.reason()));
            } else {
                s.push(Completion::WsError(
                    id,
                    EgressError::new(
                        EgressErrorKind::Network,
                        format!(
                            "websocket connection failed (code {}); the browser hides the reason",
                            ev.code()
                        ),
                    ),
                ));
            }
        });
        ws.set_onopen(Some(onopen.as_ref().unchecked_ref()));
        ws.set_onmessage(Some(onmessage.as_ref().unchecked_ref()));
        ws.set_onclose(Some(onclose.as_ref().unchecked_ref()));
        self.sockets.insert(
            id,
            Socket {
                ws,
                _handlers: vec![onopen, onmessage, onclose],
            },
        );
        true
    }

    fn stream_open(&mut self, id: StreamId, route: &Route, target: &Target) -> bool {
        match route {
            Route::Relay(name) => self.relays.open(id, name, target, Proto::Tcp),
            _ => false,
        }
    }

    fn datagram_open(&mut self, id: StreamId, route: &Route, target: &Target) -> bool {
        match route {
            Route::Relay(name) => self.relays.open(id, name, target, Proto::Udp),
            _ => false,
        }
    }

    fn stream_send(&mut self, id: StreamId, data: &[u8]) -> usize {
        self.relays.send_data(id, data)
    }

    fn stream_close(&mut self, id: StreamId) {
        self.relays.fin(id);
    }

    fn ws_send(&mut self, id: WebSocketId, message: &WsMessage) {
        if let Some(s) = self.sockets.get(&id) {
            let r = match message {
                WsMessage::Text(t) => s.ws.send_with_str(t),
                WsMessage::Binary(b) => s.ws.send_with_u8_array(b),
            };
            if r.is_err() {
                log::debug!("websocket {id:?}: send failed");
            }
        }
    }

    fn ws_close(&mut self, id: WebSocketId, code: Option<u16>, reason: &str) {
        if let Some(s) = self.sockets.remove(&id) {
            // Browsers only accept 1000 and 3000-4999.
            let code = match code {
                Some(c) if c == 1000 || (3000..=4999).contains(&c) => c,
                _ => 1000,
            };
            let mut r = reason;
            while r.len() > 123 {
                let mut cut = 123;
                while !r.is_char_boundary(cut) {
                    cut -= 1;
                }
                r = &r[..cut];
            }
            let _ = s.ws.close_with_code_and_reason(code, r);
            s.ws.set_onopen(None);
            s.ws.set_onmessage(None);
            s.ws.set_onclose(None);
        }
    }
}

/// A field value for a webpod CORS proxy's JSON envelope, whose strings are text: the value's bytes (a
/// ByteString's) read as UTF-8, as the proxies take them (webpod-cors-proxy's `HeaderValue::from_str`;
/// a response's values come back as the UTF-8 of their bytes, `proxy_head`).
fn envelope_text(value: &str) -> String {
    let mut bytes = Vec::new();
    isomorphic_encode(value, &mut bytes);
    String::from_utf8_lossy(&bytes).into_owned()
}

/// Unwrap a webpod CORS proxy envelope: `Ok(head)`, or the proxy's own error.
async fn proxy_head(resp: &Response) -> Result<HttpResponseHead, EgressError> {
    let h = resp.headers();
    let status = h.get("x-webpod-status").ok().flatten();
    let Some(status) = status.and_then(|s| s.parse::<u16>().ok()) else {
        let kind = h
            .get("x-webpod-proxy-error")
            .ok()
            .flatten()
            .unwrap_or_default();
        let body = match resp.text() {
            Ok(p) => JsFuture::from(p)
                .await
                .ok()
                .and_then(|t| t.as_string())
                .unwrap_or_default(),
            Err(_) => String::new(),
        };
        let message = js_sys::JSON::parse(&body)
            .ok()
            .and_then(|v| Reflect::get(&v, &"message".into()).ok())
            .and_then(|m| m.as_string())
            .unwrap_or(body);
        let k = match kind.as_str() {
            "denied" | "unauthorized" | "rate-limited" => EgressErrorKind::Denied,
            "timeout" => EgressErrorKind::Timeout,
            "" => EgressErrorKind::Other,
            _ => EgressErrorKind::Network,
        };
        let kind = if kind.is_empty() {
            format!("HTTP {}", resp.status())
        } else {
            kind
        };
        return Err(EgressError::new(
            k,
            format!("cors proxy: {kind}: {message}"),
        ));
    };
    let mut headers = Vec::new();
    if let Some(json) = h.get("x-webpod-response-headers").ok().flatten() {
        if let Ok(list) = js_sys::JSON::parse(&json) {
            if Array::is_array(&list) {
                for pair in Array::from(&list).iter() {
                    let pair = Array::from(&pair);
                    if let (Some(n), Some(v)) = (pair.get(0).as_string(), pair.get(1).as_string()) {
                        // The envelope's text is the value's UTF-8 (envelope_text): its bytes.
                        headers.push((n, isomorphic_decode(v.as_bytes())));
                    }
                }
            }
        }
    }
    let final_url = h.get("x-webpod-final-url").ok().flatten();
    Ok(HttpResponseHead {
        status,
        status_text: h
            .get("x-webpod-status-text")
            .ok()
            .flatten()
            .unwrap_or_default(),
        headers,
        // The proxy passes the target's bytes undecoded (no Content-Encoding of its own), unless
        // its HTTP client decodes bodies (Cloudflare) and says so.
        body_decoded: h.get("x-webpod-body-decoded").ok().flatten().as_deref() == Some("1"),
        redirected: final_url.is_some(),
        url: final_url,
    })
}

async fn run_fetch(
    shared: Rc<Shared>,
    id: ExchangeId,
    state: Rc<ExState>,
    request: Request,
    proxied: bool,
) {
    let fetch: Function = match Reflect::get(&js_sys::global(), &"fetch".into()) {
        Ok(f) if f.is_function() => f.unchecked_into(),
        _ => {
            return shared.push(Completion::Error(
                id,
                EgressError::new(EgressErrorKind::Unsupported, "fetch() unavailable"),
            ));
        }
    };
    let promise = match fetch.call1(&js_sys::global(), &request) {
        Ok(p) => p,
        Err(e) => return shared.push(Completion::Error(id, js_error(&e))),
    };
    let resp: Response = match JsFuture::from(js_sys::Promise::from(promise)).await {
        Ok(r) => r.unchecked_into(),
        Err(e) => {
            if !state.cancelled.get() {
                shared.push(Completion::Error(id, js_error(&e)));
            }
            return;
        }
    };
    if state.cancelled.get() {
        return;
    }
    if proxied {
        match proxy_head(&resp).await {
            Ok(head) => shared.push(Completion::Head(id, head)),
            Err(e) => return shared.push(Completion::Error(id, e)),
        }
        return read_body(&shared, id, &state, &resp).await;
    }
    let mut headers = Vec::new();
    if let Ok(Some(iter)) = js_sys::try_iter(&resp.headers()) {
        for entry in iter.flatten() {
            let pair: Array = entry.unchecked_into();
            if let (Some(n), Some(v)) = (pair.get(0).as_string(), pair.get(1).as_string()) {
                headers.push((n, v));
            }
        }
    }
    let redirected = resp.redirected();
    shared.push(Completion::Head(
        id,
        HttpResponseHead {
            status: resp.status(),
            status_text: resp.status_text(),
            headers,
            body_decoded: true,
            redirected,
            url: redirected.then(|| resp.url()),
        },
    ));
    read_body(&shared, id, &state, &resp).await;
}

/// Response body pieces copied into wasm memory at a time (see read_body).
const MIN_PIECE: usize = 16 * 1024;
const MAX_PIECE: usize = 256 * 1024;

async fn read_body(shared: &Shared, id: ExchangeId, state: &Rc<ExState>, resp: &Response) {
    if let Some(body) = resp.body() {
        let reader: ReadableStreamDefaultReader = body.get_reader().unchecked_into();
        loop {
            Credit(state.clone()).await;
            if state.cancelled.get() {
                // The abort (http_cancel) errored the stream, so cancel() rejects: awaited, its
                // rejection is handled (dropped, it would be an unhandled rejection in the net Worker).
                let _ = JsFuture::from(reader.cancel()).await;
                return;
            }
            let r = match JsFuture::from(reader.read()).await {
                Ok(r) => r,
                Err(e) => {
                    if !state.cancelled.get() {
                        shared.push(Completion::Error(id, js_error(&e)));
                    }
                    return;
                }
            };
            if Reflect::get(&r, &"done".into())
                .ok()
                .and_then(|d| d.as_bool())
                .unwrap_or(true)
            {
                break;
            }
            let Ok(value) = Reflect::get(&r, &"value".into()) else {
                break;
            };
            // Browsers choose the chunk size (WebKit hands over many MiB at once from a fast
            // server): copy it into wasm memory piece by piece, as the stack makes room, so
            // memory stays bounded by the credit rather than by the largest chunk.
            let value = Uint8Array::new(&value);
            let len = value.length() as usize;
            shared.hold(len);
            let mut off = 0;
            while off < len {
                if off > 0 {
                    Credit(state.clone()).await;
                }
                if state.cancelled.get() {
                    shared.unhold(len - off);
                    let _ = JsFuture::from(reader.cancel()).await;
                    return;
                }
                let n = (len - off).min(state.budget.get().clamp(MIN_PIECE, MAX_PIECE));
                let piece = value.subarray(off as u32, (off + n) as u32).to_vec();
                off += n;
                shared.unhold(n);
                state.budget.set(state.budget.get().saturating_sub(n));
                shared.push(Completion::Data(id, piece));
            }
        }
    }
    if !state.cancelled.get() {
        shared.push(Completion::End(id));
    }
}

fn readable_stream() -> Result<(ReadableStream, ReadableStreamDefaultController), JsValue> {
    let slot: Rc<RefCell<Option<ReadableStreamDefaultController>>> = Rc::new(RefCell::new(None));
    let s = slot.clone();
    let start = Closure::once_into_js(move |c: JsValue| {
        *s.borrow_mut() = Some(c.unchecked_into());
    });
    let source = Object::new();
    Reflect::set(&source, &"start".into(), &start)?;
    let rs = ReadableStream::new_with_underlying_source(&source)?;
    let controller = slot
        .borrow_mut()
        .take()
        .ok_or_else(|| JsValue::from_str("ReadableStream start() not called"))?;
    Ok((rs, controller))
}

/// Feature test for fetch upload streaming (`duplex: "half"`).
fn supports_request_streams() -> bool {
    let probe = || -> Result<bool, JsValue> {
        let accessed = Rc::new(Cell::new(false));
        let a = accessed.clone();
        let getter = Closure::<dyn FnMut() -> JsValue>::new(move || {
            a.set(true);
            JsValue::from_str("half")
        });
        let init = Object::new();
        Reflect::set(&init, &"method".into(), &"POST".into())?;
        Reflect::set(&init, &"body".into(), &ReadableStream::new()?.into())?;
        let desc = Object::new();
        Reflect::set(&desc, &"get".into(), getter.as_ref())?;
        Object::define_property(&init, &"duplex".into(), &desc);
        let req = Request::new_with_str_and_init("https://webpod.invalid/", init.unchecked_ref())?;
        let has_ct = req.headers().has("Content-Type")?;
        Ok(accessed.get() && !has_ct)
    };
    probe().unwrap_or(false)
}

fn is_secure_page() -> bool {
    Reflect::get(&js_sys::global(), &"location".into())
        .ok()
        .and_then(|l| Reflect::get(&l, &"protocol".into()).ok())
        .and_then(|p| p.as_string())
        .is_some_and(|p| p == "https:")
}

fn is_local(rest: &str) -> bool {
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = host.rsplit('@').next().unwrap_or(host);
    let host = host.split(':').next().unwrap_or(host);
    host == "localhost" || host == "127.0.0.1" || host.ends_with(".localhost")
}

fn js_error(e: &JsValue) -> EgressError {
    let name = Reflect::get(e, &"name".into())
        .ok()
        .and_then(|v| v.as_string())
        .unwrap_or_default();
    let message = Reflect::get(e, &"message".into())
        .ok()
        .and_then(|v| v.as_string())
        .or_else(|| e.as_string())
        .unwrap_or_else(|| "unknown error".into());
    match name.as_str() {
        "AbortError" => EgressError::new(EgressErrorKind::Aborted, message),
        "TimeoutError" => EgressError::new(EgressErrorKind::Timeout, message),
        "TypeError" => EgressError::new(
            EgressErrorKind::Network,
            format!(
                "fetch failed: {message} (CORS refusal, mixed content, DNS or connection failure; the browser does not say which. Configure a CORS proxy or relay for this host if it lacks CORS headers)"
            ),
        ),
        _ => EgressError::new(EgressErrorKind::Other, format!("{name}: {message}")),
    }
}
