//! MessagePort bridge for inbound networking: the page (Service Worker preview, `pod.fetch`,
//! `pod.net.connect`) hands a dedicated `MessagePort` per request or connection to the net
//! Worker, which passes it to [`InboundBridge::open`].
//!
//! Protocol (structured clone; chunks are `ArrayBuffer`s or `Uint8Array`s, transferred):
//!
//! | direction  | HTTP request                                                                  | TCP connection                              |
//! |------------|-------------------------------------------------------------------------------|---------------------------------------------|
//! | page → net | `{t:"http", port, method, target, headers:[[n,v]], bodyLength: n \| null}`  | `{t:"connect", port}`                     |
//! |            | `{t:"body", chunk}`, `{t:"end"}`, `{t:"cancel"}`                           | `{t:"data", chunk}`, `{t:"close"}`, `{t:"abort"}`, `{t:"ack", bytes}` |
//! | net → page | `{t:"head", status, statusText, headers}`, `{t:"data", chunk}`, `{t:"end"}`, `{t:"error", message}` | `{t:"connected"}`, `{t:"data", chunk}`, `{t:"closed"}`, `{t:"reset"}` |
//!
//! WebSocket (preview WebSocket shim): page → net `{t:"ws", port, target, protocols, headers}`,
//! `{t:"send", text}` or `{t:"send", chunk}`, `{t:"close", code?, reason?}`; net → page
//! `{t:"open", protocol}`, `{t:"message", text}` or `{t:"message", chunk}`,
//! `{t:"closed", code, reason}`, `{t:"error", message}`.
//!
//! `bodyLength: 0` means no body (send `end` anyway or not at all); `null` means a chunked
//! upload. For HTTP and TCP the page grants receive credit with `{t:"ack", bytes}` as it
//! consumes data (initially [`HTTP_INITIAL_CREDIT`] / [`TCP_INITIAL_CREDIT`] bytes); unread
//! data stays in the guest's TCP window, so a slow page throttles the guest instead of growing
//! buffers.

use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::rc::Rc;

use js_sys::{Array, Function, Object, Reflect, Uint8Array};
use wasm_bindgen::prelude::*;
use wasm_bindgen::{JsCast, JsValue};
use web_sys::{MessageEvent, MessagePort};

use crate::inbound::{
    GuestEvent, GuestRequest, HttpClient, RequestId, WsClient, WsClientEvent, WsConnId, WsRequest,
};
use crate::stack::{InboundEvent, InboundId, NetStack};
use crate::ws::WsMessage;

/// Receive credit a TCP port starts with.
pub const TCP_INITIAL_CREDIT: usize = 256 * 1024;
/// Response credit an HTTP port starts with (raw bytes read from the guest, head included).
pub const HTTP_INITIAL_CREDIT: usize = 256 * 1024;

enum Cmd {
    Http(GuestRequest),
    Body(Vec<u8>),
    End,
    Cancel,
    Connect(u16),
    Data(Vec<u8>),
    Close(Option<u16>, String),
    Abort,
    Ws(WsRequest),
    Send(WsMessage),
    Ack(usize),
    Invalid(String),
}

enum Kind {
    Idle,
    Http(RequestId),
    Ws(WsConnId),
    Tcp {
        conn: InboundId,
        credit: usize,
        /// Page data not yet accepted by the TCP send buffer.
        pending: Vec<u8>,
        close_after_flush: bool,
    },
}

struct Entry {
    port: MessagePort,
    kind: Kind,
    _onmessage: Closure<dyn FnMut(JsValue)>,
}

#[derive(Default)]
struct Queue {
    cmds: RefCell<VecDeque<(u64, Cmd)>>,
    notify: RefCell<Option<Function>>,
}

/// Serves inbound requests arriving on MessagePorts.
pub struct InboundBridge {
    queue: Rc<Queue>,
    entries: HashMap<u64, Entry>,
    http: HashMap<RequestId, u64>,
    tcp: HashMap<InboundId, u64>,
    sockets: HashMap<WsConnId, u64>,
    client: HttpClient,
    ws: WsClient,
    next: u64,
}

impl Default for InboundBridge {
    fn default() -> Self {
        Self::new()
    }
}

impl InboundBridge {
    /// Open page connections (ports with a live exchange, stream or WebSocket).
    pub fn connections(&self) -> usize {
        self.entries.len()
    }

    pub fn new() -> Self {
        Self {
            queue: Rc::new(Queue::default()),
            entries: HashMap::new(),
            http: HashMap::new(),
            tcp: HashMap::new(),
            sockets: HashMap::new(),
            client: HttpClient::new(),
            ws: WsClient::new(),
            next: 0,
        }
    }

    /// Called when commands arrive; schedule the host loop from it.
    pub fn set_notify(&self, f: Option<Function>) {
        *self.queue.notify.borrow_mut() = f;
    }

    /// Serve one request or connection on `port`.
    pub fn open(&mut self, port: MessagePort) {
        self.next += 1;
        let key = self.next;
        let q = self.queue.clone();
        let onmessage = Closure::<dyn FnMut(JsValue)>::new(move |ev: JsValue| {
            let Ok(ev) = ev.dyn_into::<MessageEvent>() else {
                return;
            };
            let cmd = parse(&ev.data());
            let was_empty = {
                let mut c = q.cmds.borrow_mut();
                let e = c.is_empty();
                c.push_back((key, cmd));
                e
            };
            if was_empty {
                if let Some(f) = q.notify.borrow().as_ref() {
                    let _ = f.call0(&JsValue::NULL);
                }
            }
        });
        port.set_onmessage(Some(onmessage.as_ref().unchecked_ref()));
        port.start();
        self.entries.insert(
            key,
            Entry {
                port,
                kind: Kind::Idle,
                _onmessage: onmessage,
            },
        );
    }

    /// Number of open requests and connections.
    pub fn active(&self) -> usize {
        self.entries.len()
    }

    /// Apply page commands, then turn the stack's inbound events into port messages. Call after
    /// every [`NetStack::poll`] (this bridge is the only consumer of
    /// [`NetStack::inbound_events`]).
    pub fn process(&mut self, stack: &mut NetStack) {
        loop {
            let next = self.queue.cmds.borrow_mut().pop_front();
            let Some((key, cmd)) = next else {
                break;
            };
            self.command(stack, key, cmd);
        }
        let events = stack.inbound_events();
        for ev in self.client.process(stack, &events) {
            self.http_event(ev);
        }
        for ev in self.ws.process(stack, &events) {
            self.ws_event(ev);
        }
        for ev in events {
            self.tcp_event(stack, ev);
        }
    }

    fn command(&mut self, stack: &mut NetStack, key: u64, cmd: Cmd) {
        let Some(entry) = self.entries.get_mut(&key) else {
            return;
        };
        match (&mut entry.kind, cmd) {
            (Kind::Idle, Cmd::Http(req)) => {
                let no_body = req.body_length == Some(0);
                let id = self.client.start(stack, req);
                self.client.limit(id, HTTP_INITIAL_CREDIT);
                if no_body {
                    self.client.body_end(stack, id);
                }
                entry.kind = Kind::Http(id);
                self.http.insert(id, key);
            }
            (Kind::Idle, Cmd::Ws(req)) => {
                let id = self.ws.open(stack, req);
                entry.kind = Kind::Ws(id);
                self.sockets.insert(id, key);
            }
            (Kind::Ws(id), Cmd::Send(m)) => self.ws.send(stack, *id, &m),
            (Kind::Ws(id), Cmd::Close(code, reason)) => self.ws.close(stack, *id, code, &reason),
            (Kind::Ws(id), Cmd::Abort | Cmd::Cancel) => {
                let id = *id;
                self.ws.abort(stack, id);
                self.sockets.remove(&id);
                self.drop_entry(key);
            }
            (Kind::Idle, Cmd::Connect(port)) => {
                let conn = stack.inbound_connect(port);
                entry.kind = Kind::Tcp {
                    conn,
                    credit: TCP_INITIAL_CREDIT,
                    pending: Vec::new(),
                    close_after_flush: false,
                };
                self.tcp.insert(conn, key);
            }
            (Kind::Http(id), Cmd::Body(chunk)) => self.client.body(stack, *id, &chunk),
            (Kind::Http(id), Cmd::End) => self.client.body_end(stack, *id),
            (Kind::Http(id), Cmd::Ack(bytes)) => {
                let id = *id;
                for ev in self.client.grant(stack, id, bytes) {
                    self.http_event(ev);
                }
            }
            (Kind::Http(id), Cmd::Cancel) => {
                let id = *id;
                self.client.cancel(stack, id);
                self.http.remove(&id);
                self.drop_entry(key);
            }
            (Kind::Tcp { pending, .. }, Cmd::Data(chunk)) => {
                pending.extend_from_slice(&chunk);
                flush_tcp(stack, &mut entry.kind);
            }
            (
                Kind::Tcp {
                    close_after_flush, ..
                },
                Cmd::Close(..),
            ) => {
                *close_after_flush = true;
                flush_tcp(stack, &mut entry.kind);
            }
            (Kind::Tcp { conn, .. }, Cmd::Abort) => {
                let conn = *conn;
                stack.inbound_abort(conn);
                self.tcp.remove(&conn);
                self.drop_entry(key);
            }
            (Kind::Tcp { conn, credit, .. }, Cmd::Ack(bytes)) => {
                *credit += bytes;
                let conn = *conn;
                self.pump_tcp(stack, conn);
            }
            (_, Cmd::Invalid(m)) => {
                post(
                    &entry.port,
                    &msg("error", &[("message", JsValue::from_str(&m))]),
                    None,
                );
            }
            (_, _) => {}
        }
    }

    fn http_event(&mut self, ev: GuestEvent) {
        let (id, done) = match &ev {
            GuestEvent::Head { id, .. } | GuestEvent::Data(id, _) => (*id, false),
            GuestEvent::End(id) | GuestEvent::Error(id, _) => (*id, true),
        };
        let Some(&key) = self.http.get(&id) else {
            return;
        };
        let Some(entry) = self.entries.get(&key) else {
            return;
        };
        match ev {
            GuestEvent::Head {
                status,
                status_text,
                headers,
                ..
            } => {
                let h = Array::new();
                for (n, v) in headers {
                    let pair = Array::new();
                    pair.push(&JsValue::from_str(&n));
                    pair.push(&JsValue::from_str(&v));
                    h.push(&pair);
                }
                post(
                    &entry.port,
                    &msg(
                        "head",
                        &[
                            ("status", JsValue::from(status)),
                            ("statusText", JsValue::from_str(&status_text)),
                            ("headers", h.into()),
                        ],
                    ),
                    None,
                );
            }
            GuestEvent::Data(_, data) => send_chunk(&entry.port, &data),
            GuestEvent::End(_) => post(&entry.port, &msg("end", &[]), None),
            GuestEvent::Error(_, m) => post(
                &entry.port,
                &msg("error", &[("message", JsValue::from_str(&m))]),
                None,
            ),
        }
        if done {
            self.http.remove(&id);
            self.drop_entry(key);
        }
    }

    fn ws_event(&mut self, ev: WsClientEvent) {
        let (id, done) = match &ev {
            WsClientEvent::Open { id, .. } | WsClientEvent::Message(id, _) => (*id, false),
            WsClientEvent::Closed { id, .. } | WsClientEvent::Error(id, _) => (*id, true),
        };
        let Some(&key) = self.sockets.get(&id) else {
            return;
        };
        let Some(entry) = self.entries.get(&key) else {
            return;
        };
        match ev {
            WsClientEvent::Open { protocol, .. } => post(
                &entry.port,
                &msg(
                    "open",
                    &[(
                        "protocol",
                        JsValue::from_str(protocol.as_deref().unwrap_or("")),
                    )],
                ),
                None,
            ),
            WsClientEvent::Message(_, WsMessage::Text(t)) => post(
                &entry.port,
                &msg("message", &[("text", JsValue::from_str(&t))]),
                None,
            ),
            WsClientEvent::Message(_, WsMessage::Binary(b)) => {
                let chunk = Uint8Array::from(&b[..]);
                let buffer = chunk.buffer();
                post(
                    &entry.port,
                    &msg("message", &[("chunk", chunk.into())]),
                    Some(buffer.into()),
                );
            }
            WsClientEvent::Closed { code, reason, .. } => post(
                &entry.port,
                &msg(
                    "closed",
                    &[
                        ("code", code.map_or(JsValue::from(1005), JsValue::from)),
                        ("reason", JsValue::from_str(&reason)),
                    ],
                ),
                None,
            ),
            WsClientEvent::Error(_, m) => post(
                &entry.port,
                &msg("error", &[("message", JsValue::from_str(&m))]),
                None,
            ),
        }
        if done {
            self.sockets.remove(&id);
            self.drop_entry(key);
        }
    }

    fn tcp_event(&mut self, stack: &mut NetStack, ev: InboundEvent) {
        let conn = match ev {
            InboundEvent::Connected(c)
            | InboundEvent::Readable(c)
            | InboundEvent::Writable(c)
            | InboundEvent::Closed(c)
            | InboundEvent::Reset(c) => c,
        };
        let Some(&key) = self.tcp.get(&conn) else {
            return;
        };
        let Some(entry) = self.entries.get(&key) else {
            return;
        };
        match ev {
            InboundEvent::Connected(_) => {
                post(&entry.port, &msg("connected", &[]), None);
                if let Some(e) = self.entries.get_mut(&key) {
                    flush_tcp(stack, &mut e.kind);
                }
            }
            InboundEvent::Readable(_) => self.pump_tcp(stack, conn),
            InboundEvent::Writable(_) => {
                if let Some(e) = self.entries.get_mut(&key) {
                    flush_tcp(stack, &mut e.kind);
                }
            }
            InboundEvent::Closed(_) => {
                self.pump_tcp(stack, conn);
                if let Some(e) = self.entries.get(&key) {
                    post(&e.port, &msg("closed", &[]), None);
                }
            }
            InboundEvent::Reset(_) => {
                post(&entry.port, &msg("reset", &[]), None);
                self.tcp.remove(&conn);
                self.drop_entry(key);
            }
        }
    }

    fn pump_tcp(&mut self, stack: &mut NetStack, conn: InboundId) {
        let Some(&key) = self.tcp.get(&conn) else {
            return;
        };
        let Some(entry) = self.entries.get_mut(&key) else {
            return;
        };
        let Kind::Tcp { credit, .. } = &mut entry.kind else {
            return;
        };
        while *credit > 0 {
            let data = stack.inbound_read(conn, (*credit).min(64 * 1024));
            if data.is_empty() {
                break;
            }
            *credit -= data.len();
            send_chunk(&entry.port, &data);
        }
    }

    fn drop_entry(&mut self, key: u64) {
        if let Some(e) = self.entries.remove(&key) {
            e.port.set_onmessage(None);
            e.port.close();
        }
    }
}

/// Write pending page data; send FIN once everything is out if the page closed.
fn flush_tcp(stack: &mut NetStack, kind: &mut Kind) {
    let Kind::Tcp {
        conn,
        pending,
        close_after_flush,
        ..
    } = kind
    else {
        return;
    };
    if !pending.is_empty() {
        let n = stack.inbound_write(*conn, pending);
        pending.drain(..n);
    }
    if pending.is_empty() && *close_after_flush {
        stack.inbound_close(*conn);
        *close_after_flush = false;
    }
}

fn msg(t: &str, fields: &[(&str, JsValue)]) -> Object {
    let o = Object::new();
    let _ = Reflect::set(&o, &"t".into(), &JsValue::from_str(t));
    for (k, v) in fields {
        let _ = Reflect::set(&o, &JsValue::from_str(k), v);
    }
    o
}

fn send_chunk(port: &MessagePort, data: &[u8]) {
    let chunk = Uint8Array::from(data);
    let buffer = chunk.buffer();
    post(
        port,
        &msg("data", &[("chunk", chunk.into())]),
        Some(buffer.into()),
    );
}

fn post(port: &MessagePort, m: &Object, transfer: Option<JsValue>) {
    let r = match transfer {
        Some(t) => port.post_message_with_transferable(m, &Array::of1(&t)),
        None => port.post_message(m),
    };
    if r.is_err() {
        log::debug!("inbound: postMessage failed");
    }
}

fn field(v: &JsValue, k: &str) -> JsValue {
    Reflect::get(v, &JsValue::from_str(k)).unwrap_or(JsValue::UNDEFINED)
}

fn bytes(v: &JsValue) -> Vec<u8> {
    if v.is_undefined() || v.is_null() {
        return Vec::new();
    }
    Uint8Array::new(v).to_vec()
}

fn parse(data: &JsValue) -> Cmd {
    let t = field(data, "t").as_string().unwrap_or_default();
    let port = || field(data, "port").as_f64().map(|p| p as u16);
    match t.as_str() {
        "http" => {
            let Some(port) = port() else {
                return Cmd::Invalid("http: missing port".into());
            };
            let mut headers = Vec::new();
            let h = field(data, "headers");
            if Array::is_array(&h) {
                for pair in Array::from(&h).iter() {
                    let pair = Array::from(&pair);
                    if let (Some(n), Some(v)) = (pair.get(0).as_string(), pair.get(1).as_string()) {
                        headers.push((n, v));
                    }
                }
            }
            let len = field(data, "bodyLength");
            Cmd::Http(GuestRequest {
                port,
                method: field(data, "method")
                    .as_string()
                    .unwrap_or_else(|| "GET".into()),
                target: field(data, "target")
                    .as_string()
                    .unwrap_or_else(|| "/".into()),
                headers,
                body_length: if len.is_null() || len.is_undefined() {
                    None
                } else {
                    len.as_f64().map(|n| n as u64)
                },
            })
        }
        "body" => Cmd::Body(bytes(&field(data, "chunk"))),
        "end" => Cmd::End,
        "cancel" => Cmd::Cancel,
        "connect" => match port() {
            Some(p) => Cmd::Connect(p),
            None => Cmd::Invalid("connect: missing port".into()),
        },
        "data" => Cmd::Data(bytes(&field(data, "chunk"))),
        "close" => Cmd::Close(
            field(data, "code").as_f64().map(|c| c as u16),
            field(data, "reason").as_string().unwrap_or_default(),
        ),
        "ws" => {
            let Some(port) = port() else {
                return Cmd::Invalid("ws: missing port".into());
            };
            let strings = |k: &str| -> Vec<String> {
                let v = field(data, k);
                if Array::is_array(&v) {
                    Array::from(&v)
                        .iter()
                        .filter_map(|x| x.as_string())
                        .collect()
                } else {
                    Vec::new()
                }
            };
            let mut headers = Vec::new();
            let h = field(data, "headers");
            if Array::is_array(&h) {
                for pair in Array::from(&h).iter() {
                    let pair = Array::from(&pair);
                    if let (Some(n), Some(v)) = (pair.get(0).as_string(), pair.get(1).as_string()) {
                        headers.push((n, v));
                    }
                }
            }
            Cmd::Ws(WsRequest {
                port,
                target: field(data, "target")
                    .as_string()
                    .unwrap_or_else(|| "/".into()),
                protocols: strings("protocols"),
                headers,
            })
        }
        "send" => match field(data, "text").as_string() {
            Some(t) => Cmd::Send(WsMessage::Text(t)),
            None => Cmd::Send(WsMessage::Binary(bytes(&field(data, "chunk")))),
        },
        "abort" => Cmd::Abort,
        "ack" => Cmd::Ack(field(data, "bytes").as_f64().unwrap_or(0.0) as usize),
        other => Cmd::Invalid(format!("unknown message type {other:?}")),
    }
}
