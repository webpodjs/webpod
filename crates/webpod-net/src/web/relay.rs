//! Relay egress: raw TCP streams over one WebSocket per relay (docs/design/relay-protocol.md).

use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::rc::Rc;

use js_sys::{Function, Promise, Reflect, Uint8Array};
use wasm_bindgen::prelude::*;
use wasm_bindgen::{JsCast, JsValue};
use wasm_bindgen_futures::{JsFuture, spawn_local};
use web_sys::{BinaryType, CloseEvent, MessageEvent, WebSocket};
use webpod_relay_proto::{Code, Frame, MAX_DATA, Proto, SUBPROTOCOL, VERSION};

use super::{Completion, Shared};
use crate::egress::{EgressError, EgressErrorKind, StreamId, Target};
use crate::stack::NetStack;

/// Where a relay token comes from.
#[derive(Clone, Debug)]
pub enum TokenSource {
    Static(String),
    /// Called for every (re)connection; returns a token string or a Promise of one. Issue tokens
    /// from your backend (docs/design/relay-protocol.md, "Issuing tokens").
    Callback(Function),
}

/// One configured relay.
#[derive(Clone, Debug)]
pub struct RelayConfig {
    /// `wss://relay.example/v1/connect`
    pub url: String,
    pub token: TokenSource,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    Idle,
    Connecting,
    Ready,
}

struct RStream {
    id: StreamId,
    /// Relay credit for our DATA.
    send_credit: u64,
    /// Credit we granted the relay, and what it sent so far.
    granted: u64,
    received: u64,
    fin_sent: bool,
    fin_recv: bool,
    /// A UDP flow: one DATA frame per datagram, dropped when out of credit.
    udp: bool,
    /// UDP bytes queued before WELCOME, taken from the initial window when it arrives.
    early: u64,
}

/// UDP bytes a flow may queue while its relay connection is still opening.
const UDP_EARLY: u64 = 64 * 1024;

struct ConnState {
    phase: Phase,
    ws: Option<WebSocket>,
    window: u64,
    /// Frames waiting for WELCOME.
    pending: Vec<Vec<u8>>,
    by_wire: HashMap<u32, RStream>,
    next_wire: u32,
    /// Do not reconnect before this time (ms since page load), after failures.
    retry_at: f64,
    backoff: f64,
    _handlers: Vec<Closure<dyn FnMut(JsValue)>>,
}

/// All relays of a WebEgress.
pub(super) struct Relays {
    shared: Rc<Shared>,
    configs: HashMap<String, RelayConfig>,
    conns: HashMap<String, Rc<RefCell<ConnState>>>,
    /// StreamId -> (relay, wire id).
    streams: HashMap<StreamId, (String, u32)>,
}

fn now() -> f64 {
    Reflect::get(&js_sys::global(), &"performance".into())
        .ok()
        .and_then(|p| {
            let f: Function = Reflect::get(&p, &"now".into()).ok()?.dyn_into().ok()?;
            f.call0(&p).ok()?.as_f64()
        })
        .unwrap_or(0.0)
}

fn code_error(code: u16, reason: &str) -> EgressError {
    let kind = match Code::from_u16(code) {
        Some(Code::Denied | Code::Quota | Code::TooManyStreams) => EgressErrorKind::Denied,
        Some(Code::Timeout) => EgressErrorKind::Timeout,
        Some(Code::Unsupported) => EgressErrorKind::Unsupported,
        _ => EgressErrorKind::Network,
    };
    let what = Code::from_u16(code).map_or("error", Code::as_str);
    EgressError::new(kind, format!("relay: {what}: {reason}"))
}

impl Relays {
    pub(super) fn new(shared: Rc<Shared>, configs: Vec<(String, RelayConfig)>) -> Self {
        Self {
            shared,
            configs: configs.into_iter().collect(),
            conns: HashMap::new(),
            streams: HashMap::new(),
        }
    }

    /// (connections to relays, streams on them).
    pub(super) fn counts(&self) -> (usize, usize) {
        (self.conns.len(), self.streams.len())
    }

    pub(super) fn open(
        &mut self,
        id: StreamId,
        relay: &str,
        target: &Target,
        proto: Proto,
    ) -> bool {
        let Some(config) = self.configs.get(relay).cloned() else {
            log::warn!("relay {relay:?} is not configured");
            return false;
        };
        let conn = self
            .conns
            .entry(relay.to_string())
            .or_insert_with(|| {
                Rc::new(RefCell::new(ConnState {
                    phase: Phase::Idle,
                    ws: None,
                    window: 0,
                    pending: Vec::new(),
                    by_wire: HashMap::new(),
                    next_wire: 1,
                    retry_at: 0.0,
                    backoff: 1000.0,
                    _handlers: Vec::new(),
                }))
            })
            .clone();
        {
            let mut c = conn.borrow_mut();
            if c.phase == Phase::Idle {
                if now() < c.retry_at {
                    drop(c);
                    self.shared.push(Completion::StreamError(
                        id,
                        EgressError::new(
                            EgressErrorKind::Network,
                            "relay unreachable; retrying after backoff",
                        ),
                    ));
                    return true;
                }
                c.phase = Phase::Connecting;
                drop(c);
                connect(conn.clone(), config, self.shared.clone(), relay.to_string());
            }
        }
        let mut c = conn.borrow_mut();
        let wire = c.next_wire;
        c.next_wire += 2;
        let window = c.window;
        c.by_wire.insert(
            wire,
            RStream {
                id,
                send_credit: window,
                granted: window,
                received: 0,
                fin_sent: false,
                fin_recv: false,
                udp: proto == Proto::Udp,
                early: 0,
            },
        );
        let host: String = target.host.chars().take(255).collect();
        send(
            &mut c,
            Frame::Open {
                stream: wire,
                proto,
                port: target.port,
                host,
            }
            .encode(),
        );
        self.streams.insert(id, (relay.to_string(), wire));
        true
    }

    pub(super) fn send_data(&mut self, id: StreamId, data: &[u8]) -> usize {
        let Some((relay, wire)) = self.streams.get(&id) else {
            return data.len(); // unknown stream: drop silently, it is being torn down
        };
        let Some(conn) = self.conns.get(relay) else {
            return 0;
        };
        let mut c = conn.borrow_mut();
        let ready = c.phase == Phase::Ready;
        let wire = *wire;
        let Some(s) = c.by_wire.get_mut(&wire) else {
            return data.len();
        };
        if s.udp {
            // One datagram per frame; without credit (or too large) it is dropped, like UDP.
            // Before WELCOME (the relay connection is still opening) a few are queued, so the
            // first datagram of a flow is not lost; they count against the initial window.
            let len = data.len() as u64;
            let fits = data.len() <= MAX_DATA
                && if ready {
                    s.send_credit >= len
                } else {
                    s.early + len <= UDP_EARLY
                };
            if fits {
                if ready {
                    s.send_credit -= len;
                } else {
                    s.early += len;
                }
                let f = Frame::encode_data(wire, data);
                send(&mut c, f);
            }
            return data.len();
        }
        if !ready {
            return 0;
        }
        let n = (s.send_credit as usize).min(data.len());
        s.send_credit -= n as u64;
        for chunk in data[..n].chunks(MAX_DATA) {
            let f = Frame::encode_data(wire, chunk);
            send(&mut c, f);
        }
        n
    }

    pub(super) fn fin(&mut self, id: StreamId) {
        let mut done = false;
        if let Some((relay, wire)) = self.streams.get(&id) {
            if let Some(conn) = self.conns.get(relay) {
                let mut c = conn.borrow_mut();
                send(&mut c, Frame::Fin { stream: *wire }.encode());
                if let Some(s) = c.by_wire.get_mut(wire) {
                    s.fin_sent = true;
                    done = s.fin_recv;
                }
            }
        }
        if done {
            self.forget(id);
        }
    }

    /// The relay sent FIN: forget the stream once both directions are closed.
    pub(super) fn closed(&mut self, id: StreamId) {
        let done = self.streams.get(&id).is_some_and(|(relay, wire)| {
            self.conns
                .get(relay)
                .and_then(|c| c.borrow().by_wire.get(wire).map(|s| s.fin_sent))
                .unwrap_or(true)
        });
        if done {
            self.forget(id);
        }
    }

    pub(super) fn forget(&mut self, id: StreamId) {
        if let Some((relay, wire)) = self.streams.remove(&id) {
            if let Some(conn) = self.conns.get(&relay) {
                conn.borrow_mut().by_wire.remove(&wire);
            }
        }
    }

    /// Grant the relay as much credit as the stack has room for.
    pub(super) fn refresh(&mut self, stack: &NetStack) {
        for conn in self.conns.values() {
            let mut c = conn.borrow_mut();
            if c.phase != Phase::Ready {
                continue;
            }
            let mut frames = Vec::new();
            for (wire, s) in c.by_wire.iter_mut() {
                let room = stack.stream_capacity(s.id) as u64;
                let outstanding = s.granted.saturating_sub(s.received);
                if room > outstanding && room - outstanding >= 16 * 1024 {
                    let inc = (room - outstanding).min(u64::from(u32::MAX));
                    s.granted += inc;
                    frames.push(
                        Frame::Window {
                            stream: *wire,
                            increment: inc as u32,
                        }
                        .encode(),
                    );
                }
            }
            for f in frames {
                send(&mut c, f);
            }
        }
    }
}

fn send(c: &mut ConnState, frame: Vec<u8>) {
    match (&c.ws, c.phase) {
        (Some(ws), Phase::Ready) => {
            let _ = ws.send_with_u8_array(&frame);
        }
        _ => c.pending.push(frame),
    }
}

/// Fail every stream of a connection and return to Idle (with backoff).
fn drop_connection(conn: &Rc<RefCell<ConnState>>, shared: &Shared, why: &str) {
    let mut c = conn.borrow_mut();
    for (_, s) in c.by_wire.drain() {
        shared.push(Completion::StreamError(
            s.id,
            EgressError::new(EgressErrorKind::Network, format!("relay: {why}")),
        ));
    }
    c.pending.clear();
    if let Some(ws) = c.ws.take() {
        ws.set_onopen(None);
        ws.set_onmessage(None);
        ws.set_onclose(None);
        let _ = ws.close();
    }
    c.phase = Phase::Idle;
    c.retry_at = now() + c.backoff;
    c.backoff = (c.backoff * 2.0).min(30_000.0);
    c._handlers.clear();
}

fn connect(conn: Rc<RefCell<ConnState>>, config: RelayConfig, shared: Rc<Shared>, name: String) {
    spawn_local(async move {
        let token = match &config.token {
            TokenSource::Static(t) => Ok(t.clone()),
            TokenSource::Callback(f) => match f.call0(&JsValue::NULL) {
                Ok(v) if v.is_instance_of::<Promise>() => JsFuture::from(Promise::from(v))
                    .await
                    .map(|t| t.as_string().unwrap_or_default()),
                Ok(v) => Ok(v.as_string().unwrap_or_default()),
                Err(e) => Err(e),
            },
        };
        let Ok(token) = token else {
            drop_connection(&conn, &shared, "getToken() failed");
            return;
        };
        let ws = match WebSocket::new_with_str(&config.url, SUBPROTOCOL) {
            Ok(ws) => ws,
            Err(_) => {
                drop_connection(&conn, &shared, "invalid relay URL");
                return;
            }
        };
        ws.set_binary_type(BinaryType::Arraybuffer);
        let w = ws.clone();
        let onopen = Closure::<dyn FnMut(JsValue)>::new(move |_| {
            let _ = w.send_with_u8_array(
                &Frame::Hello {
                    version: VERSION,
                    token: token.clone(),
                }
                .encode(),
            );
        });
        let (c2, s2) = (conn.clone(), shared.clone());
        let onmessage = Closure::<dyn FnMut(JsValue)>::new(move |ev: JsValue| {
            let Ok(ev) = ev.dyn_into::<MessageEvent>() else {
                return;
            };
            let bytes = Uint8Array::new(&ev.data()).to_vec();
            match Frame::decode(&bytes) {
                Ok(f) => on_frame(&c2, &s2, f),
                Err(e) => drop_connection(&c2, &s2, &format!("bad frame from relay: {e:?}")),
            }
        });
        let (c3, s3, n3) = (conn.clone(), shared.clone(), name.clone());
        let onclose = Closure::<dyn FnMut(JsValue)>::new(move |ev: JsValue| {
            let code = ev.dyn_into::<CloseEvent>().map(|e| e.code()).unwrap_or(0);
            log::warn!("relay {n3:?}: connection closed ({code})");
            drop_connection(&c3, &s3, "connection to the relay lost");
        });
        ws.set_onopen(Some(onopen.as_ref().unchecked_ref()));
        ws.set_onmessage(Some(onmessage.as_ref().unchecked_ref()));
        ws.set_onclose(Some(onclose.as_ref().unchecked_ref()));
        let mut c = conn.borrow_mut();
        c.ws = Some(ws);
        c._handlers = vec![onopen, onmessage, onclose];
    });
}

fn on_frame(conn: &Rc<RefCell<ConnState>>, shared: &Shared, frame: Frame) {
    match frame {
        Frame::Welcome { window, .. } => {
            let mut c = conn.borrow_mut();
            c.phase = Phase::Ready;
            c.backoff = 1000.0;
            let window = u64::from(window);
            // Streams opened before WELCOME assumed a zero window.
            for s in c.by_wire.values_mut() {
                s.send_credit =
                    (s.send_credit + window).saturating_sub(std::mem::take(&mut s.early));
                s.granted += window;
            }
            c.window = window;
            let pending: VecDeque<Vec<u8>> = std::mem::take(&mut c.pending).into();
            if let Some(ws) = &c.ws {
                for f in pending {
                    let _ = ws.send_with_u8_array(&f);
                }
            }
            drop(c);
            shared.push(Completion::Wake);
        }
        Frame::GoAway { code, reason } => {
            let e = code_error(code, &reason);
            log::warn!("{}", e.message);
            drop_connection(conn, shared, &e.message);
        }
        Frame::Ping { nonce } => {
            let c = conn.borrow();
            if let Some(ws) = &c.ws {
                let _ = ws.send_with_u8_array(&Frame::Pong { nonce }.encode());
            }
        }
        Frame::Pong { .. } | Frame::Opened { .. } => {}
        Frame::Data { stream, data } => {
            let mut c = conn.borrow_mut();
            if let Some(s) = c.by_wire.get_mut(&stream) {
                s.received += data.len() as u64;
                shared.push(Completion::StreamData(s.id, data));
            }
        }
        Frame::Fin { stream } => {
            if let Some(s) = conn.borrow_mut().by_wire.get_mut(&stream) {
                s.fin_recv = true;
                shared.push(Completion::StreamClosed(s.id));
            }
        }
        Frame::Rst {
            stream,
            code,
            reason,
        } => {
            if let Some(s) = conn.borrow_mut().by_wire.remove(&stream) {
                shared.push(Completion::StreamError(s.id, code_error(code, &reason)));
            }
        }
        Frame::Window { stream, increment } => {
            if let Some(s) = conn.borrow_mut().by_wire.get_mut(&stream) {
                s.send_credit += u64::from(increment);
            }
            shared.push(Completion::Wake);
        }
        Frame::Hello { .. } | Frame::Open { .. } => {
            drop_connection(conn, shared, "unexpected frame from relay");
        }
    }
}
