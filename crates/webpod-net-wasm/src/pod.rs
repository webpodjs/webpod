use std::collections::VecDeque;

use std::net::Ipv4Addr;

use js_sys::{Array, Function, Reflect, Uint8Array};
use wasm_bindgen::prelude::*;
use web_sys::MessagePort;
use webpod_net::dns_forward::{NodeValue, node_result};
use webpod_net::tls::{Clock, PodCa, TlsInterceptor};
use webpod_net::web::{InboundBridge, RelayConfig, TokenSource, WebEgress, WebEgressConfig};
use webpod_net::{
    FramePort, HostConnId, HostEvent, HostMatch, NetConfig, NetStack, Protocol, Route, Router,
    Rule, Target,
};

/// The upstream resolver of the records the gateway does not answer itself, when a relay is
/// configured and `network.dns.upstream` does not say otherwise: Quad9 (Cloudflare's 1.1.1.1
/// is out of reach of a relay on Cloudflare Workers, whose connect() refuses Cloudflare's own
/// addresses).
const DEFAULT_DNS_UPSTREAM: &str = "9.9.9.9:53";

/// `host:port`, `[ipv6]:port` or a bare host (port 53). A name is resolved by the relay, not here.
fn upstream_target(s: &str) -> Result<Target, JsValue> {
    let bad = || {
        JsValue::from_str(&format!(
            "network.dns.upstream {s:?}: expected \"host:port\""
        ))
    };
    let (host, port) = if let Some(rest) = s.strip_prefix('[') {
        let (h, p) = rest.split_once(']').ok_or_else(bad)?;
        (h, p.strip_prefix(':'))
    } else {
        match s.rsplit_once(':') {
            Some((h, p)) if !h.contains(':') => (h, Some(p)),
            _ => (s, None),
        }
    };
    let port = port.map_or(Ok(53), |p| {
        p.parse::<u16>().ok().filter(|p| *p != 0).ok_or_else(bad)
    })?;
    if host.is_empty() {
        return Err(bad());
    }
    Ok(Target {
        host: host.to_string(),
        port,
    })
}

fn to_js(v: &NodeValue) -> JsValue {
    match v {
        NodeValue::Str(s) => JsValue::from_str(s),
        NodeValue::Num(n) => JsValue::from_f64(*n),
        NodeValue::Bytes(b) => Uint8Array::from(&b[..]).buffer().into(),
        NodeValue::List(l) => l.iter().map(to_js).collect::<Array>().into(),
        NodeValue::Obj(fields) => {
            let o = js_sys::Object::new();
            for (k, v) in fields {
                let _ = Reflect::set(&o, &JsValue::from_str(k), &to_js(v));
            }
            o.into()
        }
    }
}

/// Link MTU unless `network.mtu` says otherwise: the QEMU-Wasm engine's virtio-net `host_mtu`
/// default. Every frame costs guest CPU under TCG, so 64 KiB frames download about 3x faster than
/// 1500-byte ones (bench/net/guest-curl.mjs).
const DEFAULT_MTU: usize = 65520;

#[derive(Default)]
struct Frames {
    rx: VecDeque<Vec<u8>>,
    tx: Vec<Vec<u8>>,
}

impl FramePort for Frames {
    fn rx_frame(&mut self) -> Option<Vec<u8>> {
        self.rx.pop_front()
    }
    fn tx_frame(&mut self, frame: &[u8]) {
        self.tx.push(frame.to_vec());
    }
}

fn get(o: &JsValue, k: &str) -> JsValue {
    Reflect::get(o, &JsValue::from_str(k)).unwrap_or(JsValue::UNDEFINED)
}

fn get_str(o: &JsValue, k: &str) -> Option<String> {
    get(o, k).as_string()
}

fn route(via: &str, strip: Option<&str>, cors: &Option<String>) -> Result<Route, JsValue> {
    Ok(match (via, strip) {
        ("fetch", Some("non-safelisted")) => Route::SimpleFetch,
        (_, Some(s)) => {
            return Err(JsValue::from_str(&format!(
                "route stripHeaders {s:?}: only \"non-safelisted\", with via \"fetch\""
            )));
        }
        ("fetch", None) => Route::BrowserFetch,
        ("websocket", None) => Route::BrowserWebSocket,
        ("cors-proxy", None) => Route::CorsProxy(
            cors.clone()
                .ok_or_else(|| JsValue::from_str("a cors-proxy route needs network.corsProxy"))?,
        ),
        ("relay", None) => Route::Relay("relay".into()),
        ("deny", None) => Route::Deny,
        (other, None) => return Err(JsValue::from_str(&format!("unknown route via {other:?}"))),
    })
}

/// Link of the pod with LAN index `index` (0..1024): 198.19.0.0/16 cut into /26s (the upper half
/// of the benchmarking range, which no real network uses; fake IPs take the lower half), gateway
/// .1, guest .2. The SDK derives the index from the pod's host name, so addresses stay put across
/// reboots and snapshot restores.
const LAN_PREFIX: u8 = 26;

fn lan_link(index: u32) -> (Ipv4Addr, Ipv4Addr) {
    let net = u32::from(Ipv4Addr::new(198, 19, 0, 0)) | ((index & 0x3ff) << 6);
    (Ipv4Addr::from(net | 1), Ipv4Addr::from(net | 2))
}

fn protocol(p: &str) -> Result<Protocol, JsValue> {
    Ok(match p {
        "http" => Protocol::Http,
        "tls" => Protocol::Tls,
        "websocket" => Protocol::WebSocket,
        "tcp" => Protocol::Tcp,
        "udp" => Protocol::Udp,
        other => return Err(JsValue::from_str(&format!("unknown protocol {other:?}"))),
    })
}

/// One guest NIC's network: gateway stack, egress and inbound bridge.
#[wasm_bindgen]
pub struct NetPod {
    stack: NetStack,
    egress: WebEgress,
    bridge: InboundBridge,
    frames: Frames,
    ca_bundle: String,
}

#[wasm_bindgen]
impl NetPod {
    /// `network`: `{ mode?: "browser" | "none", mtu?, corsProxy?: { url, token? }, relay?: { url,
    /// token? }, dns?: { upstream? } | false, routes?: [{ host?, ports?: [lo, hi], protocol?, via,
    /// stripHeaders? }] }` (see packages/net-worker/README.md). `ca_bundle`: a previously exported
    /// CA (PEM, certificate and key) or empty to generate one. `get_token`: called for relay tokens
    /// when `relay.token` is absent (returns a string or a Promise). `unix_secs`: wall clock (wasm has
    /// none).
    #[wasm_bindgen(constructor)]
    pub fn new(
        network: JsValue,
        ca_bundle: String,
        get_token: Option<Function>,
        unix_secs: f64,
    ) -> Result<NetPod, JsValue> {
        let mut config = NetConfig {
            mtu: DEFAULT_MTU,
            ..NetConfig::default()
        };
        if let Some(mtu) = get(&network, "mtu").as_f64() {
            config.mtu = mtu as usize;
        }
        // A host-only pod's net Worker: no guest on the link.
        if get(&network, "guest").as_bool() == Some(false) {
            config.guest = false;
        }
        let none = get_str(&network, "mode").as_deref() == Some("none");
        // Page LAN (NET-506): { index, hostname, allow? } from the SDK.
        let lan = get(&network, "lan");
        let lan_allow = get(&lan, "allow");
        let lan_allow: Option<Vec<String>> = Array::is_array(&lan_allow).then(|| {
            Array::from(&lan_allow)
                .iter()
                .filter_map(|v| v.as_string())
                .collect()
        });
        if let Some(index) = get(&lan, "index").as_f64() {
            let (gateway, guest) = lan_link(index as u32);
            config.gateway_ip = gateway;
            config.guest_ip = guest;
            config.prefix_len = LAN_PREFIX;
        }

        let cors = get(&network, "corsProxy");
        let cors_url = get_str(&cors, "url").or_else(|| cors.as_string());
        let cors_token = get_str(&cors, "token");
        let relay = get(&network, "relay");
        let relay_url = get_str(&relay, "url");
        // { upstream? } | false: only through the relay, while the routes send the upstream's TCP
        // there (not with mode "none" unless a route does).
        let dns = get(&network, "dns");
        let dns_upstream = match (&relay_url, dns.as_bool()) {
            (Some(_), None) => Some(upstream_target(
                &get_str(&dns, "upstream").unwrap_or_else(|| DEFAULT_DNS_UPSTREAM.into()),
            )?),
            _ => None,
        };

        let mut router = Router::default();
        if none {
            router.default_http = Route::Deny;
            router.default_tls = Route::Deny;
            router.default_websocket = Route::Deny;
        }
        if relay_url.is_some() && !none {
            // Raw TCP and UDP go to the relay (DNS stays with the gateway unless a rule says so).
            router.default_tcp = Route::Relay("relay".into());
            router.default_udp = Route::Relay("relay".into());
        }
        let routes = get(&network, "routes");
        if Array::is_array(&routes) {
            for r in Array::from(&routes).iter() {
                let via =
                    get_str(&r, "via").ok_or_else(|| JsValue::from_str("route without via"))?;
                let ports = get(&r, "ports");
                let ports = if Array::is_array(&ports) {
                    let a = Array::from(&ports);
                    Some((
                        a.get(0).as_f64().unwrap_or(1.0) as u16,
                        a.get(1).as_f64().unwrap_or(65535.0) as u16,
                    ))
                } else {
                    ports.as_f64().map(|p| (p as u16, p as u16))
                };
                router.rules.push(Rule {
                    host: get_str(&r, "host").map_or(HostMatch::Any, |h| HostMatch::parse(&h)),
                    ports,
                    protocol: get_str(&r, "protocol").map(|p| protocol(&p)).transpose()?,
                    route: route(&via, get_str(&r, "stripHeaders").as_deref(), &cors_url)?,
                });
            }
        }
        if !none {
            // npm and PyPI work without a CORS proxy (no Authorization: private packages need one).
            router.add_registry_rules();
        }

        let mut egress_cfg = WebEgressConfig::default();
        if let (Some(url), Some(t)) = (&cors_url, cors_token) {
            egress_cfg.cors_proxy_tokens.push((url.clone(), t));
        }
        if let Some(url) = relay_url {
            let token = match get_str(&relay, "token") {
                Some(t) => TokenSource::Static(t),
                None => TokenSource::Callback(
                    get_token
                        .ok_or_else(|| JsValue::from_str("relay needs a token or getToken"))?,
                ),
            };
            egress_cfg
                .relays
                .push(("relay".into(), RelayConfig { url, token }));
        }

        let now = unix_secs.max(1.0) as u64;
        let ca = if ca_bundle.is_empty() {
            PodCa::generate(now)
        } else {
            PodCa::import_pem(&ca_bundle).or_else(|_| PodCa::generate(now))
        }
        .map_err(|e| JsValue::from_str(&e.to_string()))?;
        let ca_bundle = ca.export_pem();
        let clock = Clock::default();
        clock.set_unix_time(now);
        let tls = TlsInterceptor::new(ca, clock).map_err(|e| JsValue::from_str(&e.to_string()))?;

        let mut stack = NetStack::new(config, router);
        stack.set_tls_interceptor(Some(tls));
        stack.set_dns_forward(dns_upstream);
        stack.set_lan_allow(lan_allow.as_deref());
        Ok(NetPod {
            stack,
            egress: WebEgress::new(egress_cfg),
            bridge: InboundBridge::new(),
            frames: Frames::default(),
            ca_bundle,
        })
    }

    /// The pod CA certificate (PEM) to install in the guest's trust stores.
    pub fn ca_certificate(&self) -> String {
        self.stack
            .tls_interceptor()
            .map(|t| t.ca().cert_pem().to_string())
            .unwrap_or_default()
    }

    /// Certificate and private key, for the Worker to persist (never handed to the page).
    pub fn ca_bundle(&self) -> String {
        self.ca_bundle.clone()
    }

    /// Called (at most once per batch) when egress completions or page commands arrive.
    pub fn set_notify(&self, f: Option<Function>) {
        self.egress.set_notify(f.clone());
        self.bridge.set_notify(f);
    }

    pub fn set_unix_time(&mut self, secs: f64) {
        self.stack.set_unix_time(secs as u64);
    }

    /// An Ethernet frame from the guest.
    pub fn push(&mut self, frame: &[u8]) {
        self.frames.rx.push_back(frame.to_vec());
    }

    /// Run the stack; returns whether anything happened (frames in or out, completions, page
    /// commands), in which case the Worker should poll again right away.
    pub fn poll(&mut self, now_ms: f64) -> bool {
        let had_rx = !self.frames.rx.is_empty();
        let applied = self.egress.apply(&mut self.stack);
        self.stack
            .poll(now_ms as u64, &mut self.frames, &mut self.egress);
        self.bridge.process(&mut self.stack);
        self.egress.refresh(&self.stack);
        had_rx || applied > 0 || !self.frames.tx.is_empty() || self.stack.has_forwarded()
    }

    /// Frames for the guest produced by the last polls.
    pub fn take(&mut self) -> Array {
        let out = Array::new();
        for f in self.frames.tx.drain(..) {
            out.push(&Uint8Array::from(&f[..]));
        }
        out
    }

    /// Milliseconds until the stack wants to be polled again (-1: no timer).
    pub fn delay(&mut self, now_ms: f64) -> f64 {
        self.stack
            .poll_delay(now_ms as u64)
            .map_or(-1.0, |d| d as f64)
    }

    /// Gauges for leak and load checks: the stack's, the egress's, page connections, queued
    /// frames and the wasm memory size (bytes).
    pub fn stats(&self) -> JsValue {
        let s = self.stack.stats();
        let e = self.egress.stats();
        let o = js_sys::Object::new();
        let set = |k: &str, v: usize| {
            let _ = Reflect::set(&o, &k.into(), &JsValue::from_f64(v as f64));
        };
        set("tcpFlows", s.tcp_flows);
        set("httpExchanges", s.http_exchanges);
        set("streams", s.streams);
        set("websockets", s.websockets);
        set("udpFlows", s.udp_flows);
        set("inbound", s.inbound);
        set("sockets", s.sockets);
        set("orphans", s.orphans);
        set("buffered", s.buffered);
        set("fakeIps", s.fake_ips);
        set("peers", s.peers);
        set(
            "queuedFrames",
            s.queued_frames + self.frames.rx.len() + self.frames.tx.len(),
        );
        set("fetches", e.fetches);
        set("egressWebsockets", e.websockets);
        set("relayConnections", e.relay_connections);
        set("relayStreams", e.relay_streams);
        set("queuedCompletions", e.queued_completions);
        set("queuedBytes", e.queued_bytes);
        set("heldBytes", e.held_bytes);
        set("heldPeak", e.held_peak);
        set("pageConnections", self.bridge.connections());
        let memory: js_sys::WebAssembly::Memory = wasm_bindgen::memory().unchecked_into();
        let bytes = js_sys::ArrayBuffer::from(memory.buffer()).byte_length();
        set("wasmMemory", bytes as usize);
        o.into()
    }

    /// A page connection (preview, pod.fetch, pod.net.connect).
    pub fn open_inbound(&mut self, port: MessagePort) {
        self.bridge.open(port);
    }

    /// Another pod on the page LAN: its guest is `hostname` at its LAN index's address.
    pub fn add_peer(&mut self, id: u32, hostname: String, index: u32) {
        let (_, guest) = lan_link(index);
        self.stack.add_peer(id, &hostname, guest, LAN_PREFIX);
    }

    pub fn remove_peer(&mut self, id: u32) {
        self.stack.remove_peer(id);
    }

    /// Guest frames for peers: `[[peerId, Uint8Array], ...]`, to post to their Workers.
    pub fn take_forwarded(&mut self) -> Array {
        let out = Array::new();
        for (id, f) in self.stack.take_forwarded() {
            out.push(&Array::of2(&id.into(), &Uint8Array::from(&f[..])));
        }
        out
    }

    /// A frame a peer forwarded for this guest.
    pub fn push_forwarded(&mut self, frame: &[u8]) -> bool {
        self.stack.deliver_forwarded(frame)
    }

    // ---- host connections ----

    /// The IPv4 address a host process gets for `name` (the guest's DNS answer).
    pub fn host_lookup(&mut self, name: &str) -> String {
        self.stack.host_lookup(name).to_string()
    }

    /// A host process's query (dns.resolveSrv,...) for name's records of DNS type `qtype`
    /// (33: SRV, ...; a reverse lookup is a PTR query of its in-addr.arpa name). The answer comes
    /// from [`Self::take_host_dns`].
    pub fn host_query(&mut self, id: f64, name: &str, qtype: u16) {
        self.stack.host_query(id as u64, name, qtype);
    }

    /// Host processes' answers: `[[id, code, null, reason?] | [id, null, result], ...]`, `code`
    /// c-ares's (ENODATA, ENOTFOUND, ESERVFAIL, ETIMEOUT, ...), `result` what node's resolve* gives
    /// (resolveSoa's object, the others' lists), `reason` why it failed when the relay is the
    /// cause.
    pub fn take_host_dns(&mut self) -> Array {
        let out = Array::new();
        for a in self.stack.take_host_dns() {
            let id = JsValue::from_f64(a.id as f64);
            let row = match &a.result {
                Ok(records) => Array::of3(
                    &id,
                    &JsValue::NULL,
                    &to_js(&node_result(&a.name, a.qtype, records)),
                ),
                Err(code) => {
                    let row = Array::of3(&id, &JsValue::from_str(code), &JsValue::NULL);
                    if let Some(r) = &a.reason {
                        row.push(&JsValue::from_str(r));
                    }
                    row
                }
            };
            out.push(&row);
        }
        out
    }

    /// Opens a host connection to an IPv4 address; returns its id, or throws the reason it is
    /// refused.
    pub fn host_connect(&mut self, address: &str, port: u16) -> Result<f64, JsValue> {
        let ip: Ipv4Addr = address
            .parse()
            .map_err(|_| JsValue::from_str(&format!("not an IPv4 address: {address}")))?;
        self.stack
            .host_connect(ip, port)
            .map(|id| id.0 as f64)
            .map_err(|e| JsValue::from_str(&e))
    }

    /// `tls.connect` on a host connection: returns the reason it cannot, or undefined.
    pub fn host_start_tls(&mut self, id: f64, servername: Option<String>) -> Option<String> {
        self.stack
            .host_start_tls(HostConnId(id as u64), servername.as_deref())
            .err()
    }

    pub fn host_send(&mut self, id: f64, data: &[u8]) {
        self.stack.host_send(HostConnId(id as u64), data);
    }

    pub fn host_end(&mut self, id: f64) {
        self.stack.host_end(HostConnId(id as u64));
    }

    pub fn host_abort(&mut self, id: f64) {
        self.stack.host_abort(HostConnId(id as u64));
    }

    pub fn host_ack(&mut self, id: f64, bytes: f64) {
        self.stack.host_ack(HostConnId(id as u64), bytes as usize);
    }

    /// A host process listens on `port` (0: any free one): returns the port, or throws
    /// "EADDRINUSE". Connections to it come as `[id, "accept", port]` host events.
    pub fn host_listen(&mut self, port: u16) -> Result<u16, JsValue> {
        self.stack
            .host_listen(port)
            .map_err(|e| JsValue::from_str(&e))
    }

    pub fn host_unlisten(&mut self, port: u16) {
        self.stack.host_unlisten(port);
    }

    /// A host connection to the pod's localhost:port where a host process listens (joined here);
    /// throws "connection refused" when none does.
    pub fn host_connect_local(&mut self, port: u16) -> Result<f64, JsValue> {
        self.stack
            .host_connect_local(port)
            .map(|id| id.0 as f64)
            .map_err(|e| JsValue::from_str(&e))
    }

    /// A guest joins the link after a `start` without one ([`NetStack::set_guest`]): the net
    /// Worker's attach.
    pub fn set_guest(&mut self, on: bool) {
        self.stack.set_guest(on);
    }

    /// A host connection into the guest: the gateway dials `port` on the guest's address (the
    /// agent's HostConnect listener).
    pub fn host_connect_guest(&mut self, port: u16) -> f64 {
        self.stack.host_connect_guest(port).0 as f64
    }

    /// What happened to host connections since the last call: `[[id, "data", Uint8Array] |
    /// [id, "end"] | [id, "reset", reason] | [id, "accept", port], ...]`.
    pub fn take_host_events(&mut self) -> Array {
        let out = Array::new();
        for e in self.stack.host_events() {
            let row = match e {
                HostEvent::Data(id, d) => Array::of3(
                    &(id.0 as f64).into(),
                    &"data".into(),
                    &Uint8Array::from(&d[..]),
                ),
                HostEvent::End(id) => Array::of2(&(id.0 as f64).into(), &"end".into()),
                HostEvent::Reset(id, why) => {
                    Array::of3(&(id.0 as f64).into(), &"reset".into(), &why.into())
                }
                HostEvent::Accept(id, port) => {
                    Array::of3(&(id.0 as f64).into(), &"accept".into(), &port.into())
                }
            };
            out.push(&row);
        }
        out
    }
}
