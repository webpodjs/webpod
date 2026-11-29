//! Test harness: a guest smoltcp interface wired to a NetStack, with a recording egress.

#![allow(dead_code)]

use std::collections::VecDeque;
use std::net::Ipv4Addr;

use smoltcp::iface::{Config, Interface, SocketHandle, SocketSet};
use smoltcp::phy::{self, Device, DeviceCapabilities, Medium};
use smoltcp::socket::{dhcpv4, tcp, udp};
use smoltcp::time::Instant;
use smoltcp::wire::{EthernetAddress, HardwareAddress, IpAddress, IpCidr, IpEndpoint, Ipv4Cidr};
use webpod_net::http::{BodyDecoder, Framing};
use webpod_net::{
    Egress, ExchangeId, HttpRequest, HttpResponseHead, NetConfig, NetStack, QueuePort, Route,
    Router, StreamId, Target, WebSocketId, WebSocketRequest, WsMessage,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Ev {
    Start(ExchangeId, Route, HttpRequest),
    Body(ExchangeId, Vec<u8>),
    BodyEnd(ExchangeId),
    Cancel(ExchangeId),
    Open(StreamId, Route, Target),
    DatagramOpen(StreamId, Route, Target),
    Send(StreamId, Vec<u8>),
    Close(StreamId),
    WsOpen(WebSocketId, Route, WebSocketRequest),
    WsSend(WebSocketId, WsMessage),
    WsClose(WebSocketId, Option<u16>, String),
}

#[derive(Default)]
pub struct MockEgress {
    pub events: Vec<Ev>,
    pub streams_supported: bool,
    pub ws_supported: bool,
    pub datagrams_supported: bool,
    /// Bytes stream_send accepts before refusing (None: unlimited).
    pub stream_credit: Option<usize>,
}

impl Egress for MockEgress {
    fn http_start(&mut self, id: ExchangeId, route: &Route, request: HttpRequest) {
        self.events.push(Ev::Start(id, route.clone(), request));
    }
    fn http_body(&mut self, id: ExchangeId, chunk: &[u8]) {
        self.events.push(Ev::Body(id, chunk.to_vec()));
    }
    fn http_body_end(&mut self, id: ExchangeId) {
        self.events.push(Ev::BodyEnd(id));
    }
    fn http_cancel(&mut self, id: ExchangeId) {
        self.events.push(Ev::Cancel(id));
    }
    fn stream_open(&mut self, id: StreamId, route: &Route, target: &Target) -> bool {
        self.events
            .push(Ev::Open(id, route.clone(), target.clone()));
        self.streams_supported
    }
    fn stream_send(&mut self, id: StreamId, data: &[u8]) -> usize {
        let n = data.len().min(self.stream_credit.unwrap_or(usize::MAX));
        if n > 0 {
            self.events.push(Ev::Send(id, data[..n].to_vec()));
        }
        if let Some(c) = &mut self.stream_credit {
            *c -= n;
        }
        n
    }
    fn stream_close(&mut self, id: StreamId) {
        self.events.push(Ev::Close(id));
    }
    fn datagram_open(&mut self, id: StreamId, route: &Route, target: &Target) -> bool {
        self.events
            .push(Ev::DatagramOpen(id, route.clone(), target.clone()));
        self.datagrams_supported
    }
    fn ws_open(&mut self, id: WebSocketId, route: &Route, request: WebSocketRequest) -> bool {
        self.events.push(Ev::WsOpen(id, route.clone(), request));
        self.ws_supported
    }
    fn ws_send(&mut self, id: WebSocketId, message: &WsMessage) {
        self.events.push(Ev::WsSend(id, message.clone()));
    }
    fn ws_close(&mut self, id: WebSocketId, code: Option<u16>, reason: &str) {
        self.events.push(Ev::WsClose(id, code, reason.to_string()));
    }
}

impl MockEgress {
    pub fn starts(&self) -> Vec<(ExchangeId, HttpRequest)> {
        self.events
            .iter()
            .filter_map(|e| match e {
                Ev::Start(id, _, r) => Some((*id, r.clone())),
                _ => None,
            })
            .collect()
    }
    pub fn body_of(&self, id: ExchangeId) -> Vec<u8> {
        self.events
            .iter()
            .filter_map(|e| match e {
                Ev::Body(i, b) if *i == id => Some(b.clone()),
                _ => None,
            })
            .flatten()
            .collect()
    }
    pub fn has(&self, ev: &Ev) -> bool {
        self.events.contains(ev)
    }
}

#[derive(Default)]
pub struct GuestDevice {
    pub rx: VecDeque<Vec<u8>>,
    pub tx: VecDeque<Vec<u8>>,
}

pub struct GRx(Vec<u8>);
pub struct GTx<'a>(&'a mut VecDeque<Vec<u8>>);

impl phy::RxToken for GRx {
    fn consume<R, F: FnOnce(&[u8]) -> R>(self, f: F) -> R {
        f(&self.0)
    }
}
impl phy::TxToken for GTx<'_> {
    fn consume<R, F: FnOnce(&mut [u8]) -> R>(self, len: usize, f: F) -> R {
        let mut b = vec![0; len];
        let r = f(&mut b);
        self.0.push_back(b);
        r
    }
}
impl Device for GuestDevice {
    type RxToken<'a> = GRx;
    type TxToken<'a> = GTx<'a>;
    fn capabilities(&self) -> DeviceCapabilities {
        let mut c = DeviceCapabilities::default();
        c.medium = Medium::Ethernet;
        c.max_transmission_unit = 1514;
        c
    }
    fn receive(&mut self, _: Instant) -> Option<(GRx, GTx<'_>)> {
        let b = self.rx.pop_front()?;
        Some((GRx(b), GTx(&mut self.tx)))
    }
    fn transmit(&mut self, _: Instant) -> Option<GTx<'_>> {
        Some(GTx(&mut self.tx))
    }
}

pub struct Harness {
    pub stack: NetStack,
    pub port: QueuePort,
    pub egress: MockEgress,
    pub iface: Interface,
    pub dev: GuestDevice,
    pub sockets: SocketSet<'static>,
    pub now: u64,
    next_port: u16,
}

pub const GUEST_MAC: [u8; 6] = [0x02, 0, 0, 0, 0, 0x02];

impl Harness {
    /// Guest with no address (use DHCP).
    pub fn new_unconfigured(router: Router) -> Self {
        Self::unconfigured_with(NetConfig::default(), router)
    }

    fn unconfigured_with(config: NetConfig, router: Router) -> Self {
        let mut dev = GuestDevice::default();
        let mut cfg = Config::new(HardwareAddress::Ethernet(EthernetAddress(GUEST_MAC)));
        cfg.random_seed = 7;
        let iface = Interface::new(cfg, &mut dev, Instant::ZERO);
        Self {
            stack: NetStack::new(config, router),
            port: QueuePort::default(),
            egress: MockEgress::default(),
            iface,
            dev,
            sockets: SocketSet::new(Vec::new()),
            now: 0,
            next_port: 40000,
        }
    }

    /// Guest statically configured like the DHCP lease.
    pub fn new(router: Router) -> Self {
        Self::with_config(NetConfig::default(), router)
    }

    /// The same with another link configuration (gateway and guest addresses).
    pub fn with_config(cfg: NetConfig, router: Router) -> Self {
        let mut h = Self::unconfigured_with(cfg.clone(), router);
        h.iface.update_ip_addrs(|a| {
            a.push(IpCidr::new(IpAddress::Ipv4(cfg.guest_ip), cfg.prefix_len))
                .unwrap();
        });
        h.iface
            .routes_mut()
            .add_default_ipv4_route(cfg.gateway_ip)
            .unwrap();
        h
    }

    pub fn step(&mut self) {
        let now = Instant::from_millis(self.now as i64);
        self.iface.poll(now, &mut self.dev, &mut self.sockets);
        while let Some(f) = self.dev.tx.pop_front() {
            self.port.to_stack.push_back(f);
        }
        self.stack.poll(self.now, &mut self.port, &mut self.egress);
        while let Some(f) = self.port.to_guest.pop_front() {
            self.dev.rx.push_back(f);
        }
        self.iface.poll(now, &mut self.dev, &mut self.sockets);
        self.now += 5;
    }

    pub fn run(&mut self, steps: usize) {
        for _ in 0..steps {
            self.step();
        }
    }

    pub fn run_until(&mut self, mut f: impl FnMut(&mut Self) -> bool) {
        for _ in 0..2000 {
            if f(self) {
                return;
            }
            self.step();
        }
        panic!("condition not reached");
    }

    pub fn connect(&mut self, ip: Ipv4Addr, port: u16) -> SocketHandle {
        let h = self.connect_start(ip, port);
        self.run_until(|h2| h2.sockets.get::<tcp::Socket>(h).may_send());
        h
    }

    /// Starts a connection without stepping (for tests driving several harnesses).
    pub fn connect_start(&mut self, ip: Ipv4Addr, port: u16) -> SocketHandle {
        let mut s = tcp::Socket::new(
            tcp::SocketBuffer::new(vec![0; 256 * 1024]),
            tcp::SocketBuffer::new(vec![0; 256 * 1024]),
        );
        self.next_port += 1;
        s.connect(
            self.iface.context(),
            (IpAddress::Ipv4(ip), port),
            self.next_port,
        )
        .unwrap();
        self.sockets.add(s)
    }

    pub fn send(&mut self, h: SocketHandle, data: &[u8]) {
        let mut off = 0;
        while off < data.len() {
            let s = self.sockets.get_mut::<tcp::Socket>(h);
            off += s.send_slice(&data[off..]).unwrap();
            self.step();
        }
    }

    pub fn recv_all(&mut self, h: SocketHandle) -> Vec<u8> {
        let s = self.sockets.get_mut::<tcp::Socket>(h);
        let mut out = Vec::new();
        while s.can_recv() {
            s.recv(|b| {
                out.extend_from_slice(b);
                (b.len(), ())
            })
            .unwrap();
        }
        out
    }

    pub fn listen(&mut self, port: u16) -> SocketHandle {
        let mut s = tcp::Socket::new(
            tcp::SocketBuffer::new(vec![0; 256 * 1024]),
            tcp::SocketBuffer::new(vec![0; 256 * 1024]),
        );
        s.listen(port).unwrap();
        self.sockets.add(s)
    }

    pub fn udp_bind(&mut self, port: u16) -> SocketHandle {
        let mut s = udp::Socket::new(
            udp::PacketBuffer::new(vec![udp::PacketMetadata::EMPTY; 16], vec![0; 64 * 1024]),
            udp::PacketBuffer::new(vec![udp::PacketMetadata::EMPTY; 16], vec![0; 64 * 1024]),
        );
        s.bind(port).unwrap();
        self.sockets.add(s)
    }

    pub fn udp_send(&mut self, h: SocketHandle, to: (Ipv4Addr, u16), data: &[u8]) {
        let ep = IpEndpoint::new(IpAddress::Ipv4(to.0), to.1);
        self.sockets
            .get_mut::<udp::Socket>(h)
            .send_slice(data, ep)
            .unwrap();
    }

    pub fn udp_recv(&mut self, h: SocketHandle) -> Option<(Vec<u8>, IpEndpoint)> {
        self.sockets
            .get_mut::<udp::Socket>(h)
            .recv()
            .ok()
            .map(|(d, meta)| (d.to_vec(), meta.endpoint))
    }

    pub fn tcp(&mut self, h: SocketHandle) -> &mut tcp::Socket<'static> {
        self.sockets.get_mut::<tcp::Socket>(h)
    }

    /// Run DHCP with a smoltcp client; returns the leased (address, router, dns).
    pub fn dhcp(&mut self) -> (Ipv4Cidr, Option<Ipv4Addr>, Vec<Ipv4Addr>) {
        let dh = self.sockets.add(dhcpv4::Socket::new());
        for _ in 0..2000 {
            self.step();
            if let Some(dhcpv4::Event::Configured(cfg)) =
                self.sockets.get_mut::<dhcpv4::Socket>(dh).poll()
            {
                let cidr = cfg.address;
                let router = cfg.router;
                let dns = cfg.dns_servers.iter().copied().collect();
                self.iface.update_ip_addrs(|a| {
                    a.push(IpCidr::Ipv4(cidr)).unwrap();
                });
                if let Some(r) = router {
                    self.iface.routes_mut().add_default_ipv4_route(r).unwrap();
                }
                return (cidr, router, dns);
            }
        }
        panic!("no DHCP lease");
    }
}

pub struct Response {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    /// Bytes after this response (next pipelined response).
    pub rest: Vec<u8>,
}

impl Response {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(n, _)| n.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
    pub fn all(&self, name: &str) -> Vec<&str> {
        self.headers
            .iter()
            .filter(|(n, _)| n.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
            .collect()
    }
}

/// Parse one complete response; None if incomplete.
pub fn parse_response(buf: &[u8]) -> Option<Response> {
    let mut hdrs = [httparse::EMPTY_HEADER; 64];
    let mut r = httparse::Response::new(&mut hdrs);
    let n = match r.parse(buf).ok()? {
        httparse::Status::Complete(n) => n,
        httparse::Status::Partial => return None,
    };
    let headers: Vec<(String, String)> = r
        .headers
        .iter()
        .map(|h| {
            (
                h.name.to_string(),
                String::from_utf8_lossy(h.value).to_string(),
            )
        })
        .collect();
    let status = r.code.unwrap();
    let get = |k: &str| {
        headers
            .iter()
            .find(|(n, _)| n.eq_ignore_ascii_case(k))
            .map(|(_, v)| v.clone())
    };
    let framing = if get("transfer-encoding").is_some_and(|v| v.contains("chunked")) {
        Framing::Chunked
    } else if let Some(l) = get("content-length") {
        Framing::Length(l.parse().unwrap())
    } else {
        Framing::None
    };
    let framing = if status == 204 || status == 304 {
        Framing::None
    } else {
        framing
    };
    let mut d = BodyDecoder::new(framing);
    let mut body = Vec::new();
    let used = d.feed(&buf[n..], &mut body).ok()?;
    if !d.is_done() {
        return None;
    }
    Some(Response {
        status,
        headers,
        body,
        rest: buf[n + used..].to_vec(),
    })
}

pub fn head(status: u16, headers: &[(&str, &str)]) -> HttpResponseHead {
    HttpResponseHead {
        status,
        headers: headers
            .iter()
            .map(|(a, b)| (a.to_string(), b.to_string()))
            .collect(),
        body_decoded: true,
        ..Default::default()
    }
}

pub fn read_response(h: &mut Harness, s: SocketHandle) -> Response {
    let mut buf = Vec::new();
    for _ in 0..2000 {
        buf.extend(h.recv_all(s));
        if let Some(r) = parse_response(&buf) {
            return r;
        }
        h.step();
    }
    panic!("no response; got {:?}", String::from_utf8_lossy(&buf));
}
