//! Test harness: a guest smoltcp interface wired to a NetStack, with a recording egress.

#![allow(dead_code)]

use std::collections::VecDeque;
use std::net::Ipv4Addr;

use smoltcp::iface::{Config, Interface, SocketHandle, SocketSet};
use smoltcp::phy::{self, Device, DeviceCapabilities, Medium};
use smoltcp::socket::{dhcpv4, tcp};
use smoltcp::time::Instant;
use smoltcp::wire::{EthernetAddress, HardwareAddress, IpAddress, IpCidr, Ipv4Cidr};
use webpod_net::{
    Egress, ExchangeId, HttpRequest, NetConfig, NetStack, QueuePort, Route, Router, StreamId,
    Target,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Ev {
    Start(ExchangeId, Route, HttpRequest),
    Body(ExchangeId, Vec<u8>),
    BodyEnd(ExchangeId),
    Cancel(ExchangeId),
    Open(StreamId, Route, Target),
    Send(StreamId, Vec<u8>),
    Close(StreamId),
}

#[derive(Default)]
pub struct MockEgress {
    pub events: Vec<Ev>,
    pub streams_supported: bool,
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
    fn stream_send(&mut self, id: StreamId, data: &[u8]) {
        self.events.push(Ev::Send(id, data.to_vec()));
    }
    fn stream_close(&mut self, id: StreamId) {
        self.events.push(Ev::Close(id));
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
        let mut dev = GuestDevice::default();
        let mut cfg = Config::new(HardwareAddress::Ethernet(EthernetAddress(GUEST_MAC)));
        cfg.random_seed = 7;
        let iface = Interface::new(cfg, &mut dev, Instant::ZERO);
        Self {
            stack: NetStack::new(NetConfig::default(), router),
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
        let mut h = Self::new_unconfigured(router);
        let cfg = NetConfig::default();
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
        let h = self.sockets.add(s);
        self.run_until(|h2| h2.sockets.get::<tcp::Socket>(h).may_send());
        h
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
