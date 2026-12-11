//! The gateway: a smoltcp interface in "any IP" mode that terminates every guest connection.

use core::net::Ipv4Addr;
use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};

use rustls::ServerConnection;

use smoltcp::iface::{Config, Interface, SocketHandle, SocketSet};
use smoltcp::phy::{self, ChecksumCapabilities, Device, DeviceCapabilities, Medium};
use smoltcp::socket::{tcp, udp};
use smoltcp::time::{Duration, Instant};
use smoltcp::wire::{
    ArpOperation, ArpPacket, DhcpMessageType, DhcpOption, DhcpPacket, DhcpRepr, EthernetAddress,
    EthernetFrame, EthernetProtocol, HardwareAddress, IpAddress, IpCidr, IpEndpoint,
    IpListenEndpoint, IpProtocol, Ipv4Packet, TcpPacket, UdpPacket,
};

use crate::config::NetConfig;
use crate::dns::{DnsAction, DnsServer};
use crate::dns_forward::{
    Command as DnsCommand, DnsForwarder, HostAnswer, Origin as DnsOrigin, RData, Record,
};
use crate::egress::{
    Egress, EgressError, EgressErrorKind, ExchangeId, HttpRequest, HttpResponseHead, RequestBody,
    StreamId, Target, WebSocketId, WebSocketRequest,
};
use crate::headers::{self, is_hop_by_hop, split_combined};
use crate::http::{
    self, BodyDecoder, Framing, ParseError, RequestHead, ResponseFraming, encode_body,
    encode_response_head, error_response,
};
use crate::lan::{self, Allow, Peer};
use crate::router::{Protocol, Route, Router};
use crate::sniff::{Sniffed, sniff};
use crate::tls::TlsInterceptor;
use crate::udp::{self as udpflow, UDP_IDLE, UDP_WINDOW, UdpFlow, UdpKey, UdpOut};
use crate::ws::{self, FrameDecoder, WsEvent, WsMessage};

/// Ethernet frame exchange with the guest NIC (virtio-net or any other transport).
///
/// "rx" and "tx" are from the point of view of the stack.
pub trait FramePort {
    /// Next frame sent by the guest, if any.
    fn rx_frame(&mut self) -> Option<Vec<u8>>;
    /// Deliver a frame to the guest.
    fn tx_frame(&mut self, frame: &[u8]);
}

/// Gauges of a [`NetStack`], for leak and load checks (soak tests, diagnostics).
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct NetStats {
    /// Guest TCP connections the gateway terminates (all kinds).
    pub tcp_flows: usize,
    pub http_exchanges: usize,
    /// Raw streams (relays).
    pub streams: usize,
    pub websockets: usize,
    /// Guest UDP flows through relays.
    pub udp_flows: usize,
    /// Page connections to the guest.
    pub inbound: usize,
    /// smoltcp sockets, listeners and the DNS / DHCP sockets included.
    pub sockets: usize,
    /// Aborted sockets waiting for their RST.
    pub orphans: usize,
    /// Bytes held in connection buffers (both directions).
    pub buffered: usize,
    /// Names holding a fake IP.
    pub fake_ips: usize,
    pub peers: usize,
    /// Frames queued in the gateway (from and to the guest, for peers).
    pub queued_frames: usize,
}

/// A [`FramePort`] backed by two queues; handy for tests and simple glue code.
#[derive(Debug, Default)]
pub struct QueuePort {
    /// Frames from the guest, waiting for the stack.
    pub to_stack: VecDeque<Vec<u8>>,
    /// Frames from the stack, waiting for the guest.
    pub to_guest: VecDeque<Vec<u8>>,
}

impl FramePort for QueuePort {
    fn rx_frame(&mut self) -> Option<Vec<u8>> {
        self.to_stack.pop_front()
    }
    fn tx_frame(&mut self, frame: &[u8]) {
        self.to_guest.push_back(frame.to_vec());
    }
}

/// Bytes buffered towards the guest per connection before the egress is asked to pause.
pub const RESPONSE_HIGH_WATER: usize = 256 * 1024;
/// Bytes buffered from the guest per connection before we stop reading (TCP backpressure).
const REQUEST_HIGH_WATER: usize = 256 * 1024;
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(30);

struct QueueDevice {
    rx: VecDeque<Vec<u8>>,
    tx: VecDeque<Vec<u8>>,
    mtu: usize,
}

impl Device for QueueDevice {
    type RxToken<'a> = RxToken;
    type TxToken<'a> = TxToken<'a>;

    fn capabilities(&self) -> DeviceCapabilities {
        let mut caps = DeviceCapabilities::default();
        caps.medium = Medium::Ethernet;
        caps.max_transmission_unit = self.mtu + 14;
        caps.checksum = ChecksumCapabilities::default();
        caps
    }

    fn receive(&mut self, _: Instant) -> Option<(RxToken, TxToken<'_>)> {
        let buffer = self.rx.pop_front()?;
        Some((
            RxToken { buffer },
            TxToken {
                queue: &mut self.tx,
            },
        ))
    }

    fn transmit(&mut self, _: Instant) -> Option<TxToken<'_>> {
        Some(TxToken {
            queue: &mut self.tx,
        })
    }
}

struct RxToken {
    buffer: Vec<u8>,
}

impl phy::RxToken for RxToken {
    fn consume<R, F: FnOnce(&[u8]) -> R>(self, f: F) -> R {
        f(&self.buffer)
    }
}

struct TxToken<'a> {
    queue: &'a mut VecDeque<Vec<u8>>,
}

impl phy::TxToken for TxToken<'_> {
    fn consume<R, F: FnOnce(&mut [u8]) -> R>(self, len: usize, f: F) -> R {
        let mut buf = vec![0; len];
        let r = f(&mut buf);
        self.queue.push_back(buf);
        r
    }
}

type Tuple = (IpEndpoint, IpEndpoint);

/// A connection the gateway terminates: a guest TCP socket, or a host process's stream ( host
/// mode: node running on the page, whose sockets come to the gateway as byte streams).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum FlowKey {
    Guest(SocketHandle),
    Host(HostConnId),
}

/// Identifies a host process's connection (see [`NetStack::host_connect`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct HostConnId(pub u64);

/// What happened to host connections, drained with [`NetStack::host_events`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum HostEvent {
    /// Bytes for the host process. Acknowledge them with [`NetStack::host_ack`] once delivered:
    /// at most [`HOST_WINDOW`] bytes are unacknowledged.
    Data(HostConnId, Vec<u8>),
    /// The far end closed its sending side (FIN).
    End(HostConnId),
    /// Refused or reset; the id is gone. The reason says why (routing policy, unsupported).
    Reset(HostConnId, String),
    /// A connection to a port the host listens on ([`NetStack::host_listen`]): from the page
    /// ([`NetStack::inbound_connect`]) or from the guest to the gateway. It comes before any other
    /// event of the id, which is then used like one of [`NetStack::host_connect`].
    Accept(HostConnId, u16),
}

/// Unacknowledged bytes towards a host connection before the gateway stops sending.
pub const HOST_WINDOW: usize = 1 << 20;

/// The host side of a host connection: what the process sent, and its window.
#[derive(Default)]
struct HostPipe {
    inbox: VecDeque<u8>,
    /// The process closed its sending side.
    eof_in: bool,
    /// The process destroyed the connection.
    aborted: bool,
    /// The process closed the connection after its FIN (close(2) after shutdown): what it sent is still
    /// delivered, what would reach it is dropped, nothing more is reported.
    closed: bool,
    /// We sent End.
    sent_end: bool,
    unacked: usize,
}

/// Where a flow's bytes come from and go to.
trait FlowIo {
    /// Appends at most about room bytes from the peer to dst.
    fn recv(&mut self, dst: &mut Vec<u8>, room: usize);
    /// The peer closed its sending side and everything it sent has been taken.
    fn eof(&self) -> bool;
    fn may_send(&self) -> bool;
    /// Sends what fits; returns how many bytes were taken.
    fn send(&mut self, data: &[u8]) -> usize;
    fn abort(&mut self, reason: Option<&str>);
    fn close(&mut self);
}

impl FlowIo for tcp::Socket<'_> {
    fn recv(&mut self, dst: &mut Vec<u8>, room: usize) {
        let start = dst.len();
        while self.can_recv() && dst.len() - start < room {
            let _ = tcp::Socket::recv(self, |buf| {
                dst.extend_from_slice(buf);
                (buf.len(), ())
            });
        }
    }
    fn eof(&self) -> bool {
        !self.may_recv()
    }
    fn may_send(&self) -> bool {
        tcp::Socket::may_send(self)
    }
    fn send(&mut self, data: &[u8]) -> usize {
        self.send_slice(data).unwrap_or(0)
    }
    fn abort(&mut self, _reason: Option<&str>) {
        tcp::Socket::abort(self);
    }
    fn close(&mut self) {
        tcp::Socket::close(self);
    }
}

struct HostIo<'a> {
    id: HostConnId,
    pipe: &'a mut HostPipe,
    events: &'a mut Vec<HostEvent>,
}

impl FlowIo for HostIo<'_> {
    fn recv(&mut self, dst: &mut Vec<u8>, room: usize) {
        let n = room.min(self.pipe.inbox.len());
        dst.extend(self.pipe.inbox.drain(..n));
    }
    fn eof(&self) -> bool {
        self.pipe.eof_in && self.pipe.inbox.is_empty()
    }
    fn may_send(&self) -> bool {
        !self.pipe.sent_end && !self.pipe.aborted
    }
    fn send(&mut self, data: &[u8]) -> usize {
        if self.pipe.closed {
            return data.len();
        }
        let n = data
            .len()
            .min(HOST_WINDOW.saturating_sub(self.pipe.unacked));
        if n > 0 {
            self.events
                .push(HostEvent::Data(self.id, data[..n].to_vec()));
            self.pipe.unacked += n;
        }
        n
    }
    fn abort(&mut self, reason: Option<&str>) {
        if !self.pipe.aborted && !self.pipe.closed {
            self.events.push(HostEvent::Reset(
                self.id,
                reason.unwrap_or("connection reset").into(),
            ));
        }
    }
    fn close(&mut self) {
        if !self.pipe.closed {
            self.events.push(HostEvent::End(self.id));
        }
        self.pipe.sent_end = true;
    }
}

/// Identifies a host-initiated connection to a guest port (inbound networking).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct InboundId(pub u64);

/// Progress of inbound connections, drained with [`NetStack::inbound_events`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InboundEvent {
    /// The guest accepted the connection.
    Connected(InboundId),
    /// Data is waiting; read it with [`NetStack::inbound_read`]. Edge-triggered: raised again
    /// only after the buffer was drained.
    Readable(InboundId),
    /// Room is available again after a short [`NetStack::inbound_write`].
    Writable(InboundId),
    /// The guest closed its sending side and every byte has been read.
    Closed(InboundId),
    /// Refused (nothing listening), reset, or timed out. The id is gone.
    Reset(InboundId),
}

impl Inbound {
    fn new(side: InboundSide) -> Self {
        Self {
            side,
            connected: false,
            readable_notified: false,
            eof_notified: false,
            want_write: false,
        }
    }
}

struct Inbound {
    side: InboundSide,
    connected: bool,
    readable_notified: bool,
    eof_notified: bool,
    want_write: bool,
}

/// Where an inbound connection goes: a guest port, or a port the host listens on.
#[derive(Clone, Copy)]
enum InboundSide {
    Guest(SocketHandle),
    Host(HostConnId),
}

/// A guest connection to the gateway on a port the host listens on (the agent's forwarder of the
/// guest's localhost, docs/design/agent-protocol.md HostListen), or one the gateway opened for a host
/// connection into the guest ([`NetStack::host_connect_guest`]), spliced to a host connection.
struct Splice {
    tuple: Tuple,
    created: Instant,
    /// Set once the guest's handshake completed and the host was told (from the start when the
    /// gateway dialed).
    conn: Option<HostConnId>,
    /// The handshake completed.
    established: bool,
    /// The guest's FIN was passed on.
    sent_end: bool,
    /// The process's FIN was passed on.
    closed: bool,
}

/// The parts of a [`Flow`] an egress completion may touch.
struct ExFlow<'a> {
    out: &'a mut Vec<u8>,
    abort: &'a mut bool,
    marks: &'a mut Marks,
}

/// When a flow reached each step (first time only), logged at debug level when it is removed.
#[derive(Default)]
struct Marks(Vec<(&'static str, Instant)>);

impl Marks {
    fn mark(&mut self, name: &'static str, at: Instant) {
        if !self.0.iter().any(|(n, _)| *n == name) {
            self.0.push((name, at));
        }
    }

    fn line(&self, from: Instant) -> String {
        self.0
            .iter()
            .map(|(n, t)| format!("{n} +{}", (*t - from).total_millis()))
            .collect::<Vec<_>>()
            .join(", ")
    }
}

struct WsFlow<'a> {
    out: &'a mut Vec<u8>,
    close_when_flushed: &'a mut bool,
}

impl Flow {
    fn pending_out(&self) -> usize {
        self.out.len() + self.raw_out.len()
    }

    /// Nothing more to do but flush and close (or reset): `Done`, keeping what to release.
    fn finish(&mut self) {
        let kind = std::mem::replace(&mut self.kind, FlowKind::Done);
        if !matches!(kind, FlowKind::Sniff | FlowKind::Done) {
            self.retired = Some(kind);
        }
    }
}

struct Flow {
    /// (guest endpoint, destination endpoint).
    tuple: Tuple,
    target: Target,
    /// Destination is in the fake-IP range but has no name mapping.
    unknown_fake_ip: bool,
    created: Instant,
    accepted_at: Option<Instant>,
    kind: FlowKind,
    /// Plaintext from the guest (decrypted when `tls` is set).
    inbuf: Vec<u8>,
    /// Plaintext towards the guest (encrypted into `raw_out` when `tls` is set).
    out: Vec<u8>,
    tls: Option<Box<ServerConnection>>,
    raw_in: Vec<u8>,
    raw_out: Vec<u8>,
    close_notify_sent: bool,
    guest_eof: bool,
    close_when_flushed: bool,
    closed: bool,
    abort: bool,
    /// What the flow was before `finish` made it `Done` (an error answer, a TLS failure, an
    /// abort): its exchange, stream or WebSocket is released with the flow all the same.
    retired: Option<FlowKind>,
    marks: Marks,
    /// A host connection after tls.connect: the process sends the plaintext of TLS (design
    /// e4-host-node.md §7.1), handled as intercepted HTTPS without TLS of our own.
    plaintext_tls: bool,
    /// Why the connection was refused, for host connections (guests just see a reset).
    refusal: Option<String>,
}

enum FlowKind {
    Sniff,
    Http(HttpConn),
    Stream(StreamConn),
    WebSocket(WsConn),
    Done,
}

struct WsConn {
    id: WebSocketId,
    key: String,
    opened: bool,
    decoder: FrameDecoder,
    /// The guest sent a close frame.
    guest_closed: bool,
    /// We sent a close frame to the guest.
    close_sent: bool,
    /// The egress has been told to close, or reported closure itself.
    upstream_done: bool,
}

struct HttpConn {
    scheme: &'static str,
    /// Route fixed at connection level (TLS interception); plain HTTP routes per request.
    route: Option<Route>,
    exchange: Option<Exchange>,
    closing: bool,
}

struct Exchange {
    id: ExchangeId,
    method: String,
    minor: u8,
    keep_alive: bool,
    body: BodyDecoder,
    upload_done: bool,
    framing: Option<ResponseFraming>,
    finished: bool,
}

struct StreamConn {
    id: StreamId,
    sent_close: bool,
}

/// Where a forwarded guest query's answer goes.
enum DnsReplyTo {
    Udp(udp::UdpMetadata),
    Tcp(SocketHandle),
}

/// A guest's DNS over TCP connection to the gateway (c-ares asks again over TCP when an answer is
/// truncated).
struct DnsTcp {
    tuple: (IpEndpoint, IpEndpoint),
    rx: Vec<u8>,
    out: Vec<u8>,
    /// Queries waiting for the forwarder.
    pending: usize,
    last: Instant,
}

/// A guest DNS over TCP connection without a query for this long is closed.
const DNS_TCP_IDLE: Duration = Duration::from_secs(30);
/// The guest's DNS over TCP connections at once; more are refused.
const MAX_DNS_TCP: usize = 16;
/// The forwarder's receive window on its relay stream (answers are taken as they come).
const DNS_WINDOW: usize = 64 * 1024;
/// Why a host process's query has no data without a forwarder.
const NO_UPSTREAM: &str = "the pod has no DNS resolver for records other than A and AAAA \
    (it needs a relay: network.relay, and network.dns not false)";

/// The pod's network gateway.
pub struct NetStack {
    config: NetConfig,
    iface: Interface,
    device: QueueDevice,
    sockets: SocketSet<'static>,
    dns_handle: SocketHandle,
    dhcp_handle: SocketHandle,
    /// The DNS server and its fake-IP table.
    pub dns: DnsServer,
    /// The upstream resolver of the records the gateway does not answer itself, and the
    /// relay the routes last sent it to.
    dns_fwd: Option<(DnsForwarder, String)>,
    /// Where the answers of forwarded guest queries go.
    dns_reply_to: HashMap<u64, DnsReplyTo>,
    /// The guest's DNS over TCP connections to the gateway.
    dns_tcp: HashMap<SocketHandle, DnsTcp>,
    /// Bytes for the forwarder's relay stream the egress has not taken yet.
    dns_tx: VecDeque<(StreamId, Vec<u8>)>,
    /// Host processes' answers not from the forwarder (no upstream, the gateway's own names).
    host_dns: Vec<HostAnswer>,
    /// Egress policy; may be changed at any time.
    pub router: Router,
    tls: Option<TlsInterceptor>,
    flows: HashMap<FlowKey, Flow>,
    exchanges: HashMap<ExchangeId, FlowKey>,
    streams: HashMap<StreamId, FlowKey>,
    websockets: HashMap<WebSocketId, FlowKey>,
    host_pipes: HashMap<HostConnId, HostPipe>,
    host_events: Vec<HostEvent>,
    inbound: HashMap<InboundId, Inbound>,
    inbound_events: Vec<InboundEvent>,
    /// Ports host processes listen on.
    host_listeners: std::collections::BTreeSet<u16>,
    splices: HashMap<SocketHandle, Splice>,
    /// Host connections joined to each other (host_connect_local).
    local_pairs: Vec<(HostConnId, HostConnId)>,
    /// Aborted inbound sockets waiting for their RST to be sent.
    orphans: Vec<SocketHandle>,
    /// Guest UDP flows relayed through the egress, and their stream ids.
    udp_flows: HashMap<UdpKey, UdpFlow>,
    udp_streams: HashMap<StreamId, UdpKey>,
    /// Datagrams taken from the guest during this poll, for the egress.
    udp_out: Vec<UdpOut>,
    /// Other pods on the page LAN (NET-506), routed at L3 through the host.
    peers: Vec<Peer>,
    /// Guest frames for peers, taken by [`Self::take_forwarded`].
    forwarded: Vec<(u32, Vec<u8>)>,
    /// The guest NIC's address, learned from its frames.
    guest_mac: Option<EthernetAddress>,
    /// Which peers the guest may open connections to (None: all).
    lan_allow: Option<Allow>,
    /// UDP flows peers opened to the guest (peer address, peer port, guest port): replies pass
    /// the allow list.
    lan_replies: HashMap<(Ipv4Addr, u16, u16), Instant>,
    next_ephemeral: u16,
    next_id: u64,
    now: Instant,
}

impl NetStack {
    pub fn new(config: NetConfig, router: Router) -> Self {
        let mut device = QueueDevice {
            rx: VecDeque::new(),
            tx: VecDeque::new(),
            mtu: config.mtu,
        };
        let mut cfg = Config::new(HardwareAddress::Ethernet(EthernetAddress(
            config.gateway_mac,
        )));
        cfg.random_seed = config.random_seed;
        let mut iface = Interface::new(cfg, &mut device, Instant::ZERO);
        iface.update_ip_addrs(|addrs| {
            addrs
                .push(IpCidr::new(
                    IpAddress::Ipv4(config.gateway_ip),
                    config.prefix_len,
                ))
                .expect("address table full");
        });
        iface
            .routes_mut()
            .add_default_ipv4_route(config.gateway_ip)
            .expect("route table full");
        iface.set_any_ip(true);

        let mut sockets = SocketSet::new(Vec::new());
        let dns_handle = sockets.add(udp_socket(53));
        let dhcp_handle = sockets.add(udp_socket(67));
        Self {
            dns: DnsServer::new(&config),
            dns_fwd: None,
            dns_reply_to: HashMap::new(),
            dns_tcp: HashMap::new(),
            dns_tx: VecDeque::new(),
            host_dns: Vec::new(),
            config,
            iface,
            device,
            sockets,
            dns_handle,
            dhcp_handle,
            router,
            tls: None,
            flows: HashMap::new(),
            exchanges: HashMap::new(),
            streams: HashMap::new(),
            websockets: HashMap::new(),
            host_pipes: HashMap::new(),
            host_events: Vec::new(),
            inbound: HashMap::new(),
            inbound_events: Vec::new(),
            host_listeners: Default::default(),
            splices: HashMap::new(),
            local_pairs: Vec::new(),
            orphans: Vec::new(),
            udp_flows: HashMap::new(),
            udp_streams: HashMap::new(),
            udp_out: Vec::new(),
            peers: Vec::new(),
            forwarded: Vec::new(),
            guest_mac: None,
            lan_allow: None,
            lan_replies: HashMap::new(),
            next_ephemeral: 0,
            next_id: 1,
            now: Instant::ZERO,
        }
    }

    pub fn config(&self) -> &NetConfig {
        &self.config
    }

    /// Enable HTTPS interception. Without it, TLS connections whose route is HTTP-level are
    /// reset (only relay routes can carry TLS).
    pub fn set_tls_interceptor(&mut self, tls: Option<TlsInterceptor>) {
        self.tls = tls;
    }

    pub fn tls_interceptor(&self) -> Option<&TlsInterceptor> {
        self.tls.as_ref()
    }

    /// Set the wall clock (seconds since the Unix epoch) used for certificate validity and
    /// TLS. Required on `wasm32-unknown-unknown`, which has no system clock.
    pub fn set_unix_time(&mut self, secs: u64) {
        if let Some(tls) = &self.tls {
            tls.clock().set_unix_time(secs);
        }
    }

    /// Routes another pod's link (`guest_ip`/`prefix_len`) to peer `id` and names its guest
    /// `name` in DNS (NET-506). The guest's frames to that subnet bypass the gateway and are
    /// returned by [`Self::take_forwarded`]; the host hands them to the peer, whose stack
    /// delivers them with [`Self::deliver_forwarded`]. Any protocol works between the guests.
    pub fn add_peer(&mut self, id: u32, name: &str, guest_ip: Ipv4Addr, prefix_len: u8) {
        self.remove_peer(id);
        let mask = u32::from(crate::config::prefix_mask(prefix_len));
        self.dns.set_host(name, guest_ip);
        self.peers.push(Peer {
            id,
            net: u32::from(guest_ip) & mask,
            mask,
            name: name.to_string(),
        });
    }

    pub fn remove_peer(&mut self, id: u32) {
        if let Some(i) = self.peers.iter().position(|p| p.id == id) {
            let peer = self.peers.remove(i);
            self.dns.remove_host(&peer.name);
        }
    }

    /// Guest frames for peers since the last call: (peer id, Ethernet frame).
    pub fn take_forwarded(&mut self) -> Vec<(u32, Vec<u8>)> {
        std::mem::take(&mut self.forwarded)
    }

    /// Whether guest frames for peers are waiting.
    pub fn has_forwarded(&self) -> bool {
        !self.forwarded.is_empty()
    }

    /// A frame forwarded by a peer for this guest: the gateway routes it (its MAC addresses,
    /// TTL - 1). Returns false if it was dropped (not for this guest, TTL expired, guest NIC
    /// not seen yet). Sent with the next [`Self::poll`].
    pub fn deliver_forwarded(&mut self, frame: &[u8]) -> bool {
        let Some(guest_mac) = self.guest_mac else {
            return false;
        };
        let mut buf = frame.to_vec();
        let Ok(mut eth) = EthernetFrame::new_checked(&mut buf[..]) else {
            return false;
        };
        if eth.ethertype() != EthernetProtocol::Ipv4 {
            return false;
        }
        eth.set_src_addr(EthernetAddress(self.config.gateway_mac));
        eth.set_dst_addr(guest_mac);
        let Ok(mut ip) = Ipv4Packet::new_checked(eth.payload_mut()) else {
            return false;
        };
        if ip.dst_addr() != self.config.guest_ip || ip.hop_limit() <= 1 {
            return false;
        }
        if ip.next_header() == IpProtocol::Udp && self.lan_allow.is_some() {
            let src = ip.src_addr();
            if let Ok(u) = UdpPacket::new_checked(&ip.payload_mut()[..]) {
                let key = (src, u.src_port(), u.dst_port());
                if self.lan_replies.len() > 4096 {
                    let now = self.now;
                    self.lan_replies.retain(|_, t| now - *t < UDP_IDLE);
                }
                self.lan_replies.insert(key, self.now);
            }
        }
        ip.set_hop_limit(ip.hop_limit() - 1);
        ip.fill_checksum();
        self.device.tx.push_back(buf);
        true
    }

    fn peer_index(&self, dst: Ipv4Addr) -> Option<usize> {
        let dst = u32::from(dst);
        self.peers.iter().position(|p| dst & p.mask == p.net)
    }

    /// Whether the guest may send this packet to peer `i`: new connections (TCP SYN, UDP
    /// not answering the peer, ICMP echo) need an allow entry; the rest of a connection passes.
    fn lan_permits(&self, i: usize, ip: &Ipv4Packet<&[u8]>) -> bool {
        let Some(allow) = &self.lan_allow else {
            return true;
        };
        let name = &self.peers[i].name;
        match ip.next_header() {
            IpProtocol::Tcp => TcpPacket::new_checked(ip.payload())
                .is_ok_and(|t| !(t.syn() && !t.ack()) || allow.permits(name, Some(t.dst_port()))),
            IpProtocol::Udp => UdpPacket::new_checked(ip.payload()).is_ok_and(|u| {
                let reply = self
                    .lan_replies
                    .get(&(ip.dst_addr(), u.dst_port(), u.src_port()))
                    .is_some_and(|t| self.now - *t < UDP_IDLE);
                reply || allow.permits(name, Some(u.dst_port()))
            }),
            IpProtocol::Icmp => ip.payload().first() != Some(&8) || allow.permits(name, None),
            _ => allow.permits(name, None),
        }
    }

    /// Limits the peers and ports the guest may open connections to (`["pod-b:8000",
    /// "db:5432-5433", "*:22", "cache"]`); `None` allows every peer, an empty list none.
    pub fn set_lan_allow(&mut self, allow: Option<&[String]>) {
        self.lan_allow = allow.map(Allow::parse);
    }

    pub fn stats(&self) -> NetStats {
        NetStats {
            tcp_flows: self.flows.len(),
            http_exchanges: self.exchanges.len(),
            streams: self.streams.len(),
            websockets: self.websockets.len(),
            udp_flows: self.udp_flows.len(),
            inbound: self.inbound.len(),
            sockets: self.sockets.iter().count(),
            orphans: self.orphans.len(),
            buffered: self
                .flows
                .values()
                .map(|f| f.inbuf.len() + f.out.len() + f.raw_in.len() + f.raw_out.len())
                .sum(),
            fake_ips: self.dns.pool.len(),
            peers: self.peers.len(),
            queued_frames: self.device.rx.len() + self.device.tx.len() + self.forwarded.len(),
        }
    }

    /// Number of live guest TCP connections.
    pub fn connection_count(&self) -> usize {
        self.flows.len()
    }

    /// Process frames from the guest, run timers, issue egress commands and send frames to the
    /// guest. Call whenever frames arrive, after delivering egress completions, and at the
    /// time given by [`Self::poll_delay`].
    pub fn poll(&mut self, now_ms: u64, port: &mut impl FramePort, egress: &mut impl Egress) {
        let now = Instant::from_millis(now_ms as i64);
        self.now = now;
        while let Some(frame) = port.rx_frame() {
            if self.admit_frame(&frame) {
                self.device.rx.push_back(frame);
            }
        }
        self.relay_datagrams(egress);
        self.iface.poll(now, &mut self.device, &mut self.sockets);
        self.service_udp();
        self.service_dns(egress);
        self.service_flows(egress);
        self.service_splices();
        self.service_local_pairs();
        self.iface.poll(now, &mut self.device, &mut self.sockets);
        self.service_inbound();
        while let Some(frame) = self.device.tx.pop_front() {
            port.tx_frame(&frame);
        }
    }

    /// Milliseconds until [`Self::poll`] should be called again if nothing else happens.
    pub fn poll_delay(&mut self, now_ms: u64) -> Option<u64> {
        let now = Instant::from_millis(now_ms as i64);
        let mut delay = self
            .iface
            .poll_delay(now, &self.sockets)
            .map(|d| d.total_millis());
        for flow in self.flows.values() {
            if let (FlowKind::Sniff, Some(at)) = (&flow.kind, flow.accepted_at) {
                let due = (at + sniff_limit(flow, &self.config, &self.router))
                    .total_millis()
                    .saturating_sub(now.total_millis());
                let due = due.max(0) as u64;
                delay = Some(delay.map_or(due, |d| d.min(due)));
            }
        }
        let dns_due = self.dns_fwd.as_ref().and_then(|(f, _)| f.next_deadline());
        let tcp_due = self.dns_tcp.values().map(|c| c.last + DNS_TCP_IDLE).min();
        for at in [dns_due, tcp_due].into_iter().flatten() {
            let due = (at.total_millis() - now.total_millis()).max(0) as u64;
            delay = Some(delay.map_or(due, |d| d.min(due)));
        }
        delay
    }

    // ---- inbound: host -> guest connections --------------------------------------------

    /// Whether a guest is on the link ([`NetConfig::guest`]): one that joins later (a host-only
    /// pod's, attached: docs/design/attach-guest.md) gets the inbound connections to the ports no
    /// host process listens on from then on.
    pub fn set_guest(&mut self, on: bool) {
        self.config.guest = on;
    }

    /// Open a TCP connection from the gateway to `port` on the guest, or to the host process
    /// listening on `port` ([`Self::host_listen`]). Progress is reported by
    /// [`Self::inbound_events`] after the next polls. Without a guest ([`NetConfig::guest`]) a
    /// port nobody listens on is reset at once.
    pub fn inbound_connect(&mut self, port: u16) -> InboundId {
        let id = InboundId(self.next_id);
        self.next_id += 1;
        if !self.config.guest && !self.host_listeners.contains(&port) {
            self.inbound_events.push(InboundEvent::Reset(id));
            return id;
        }
        if self.host_listeners.contains(&port) {
            let conn = HostConnId(self.next_id);
            self.next_id += 1;
            self.host_pipes.insert(conn, HostPipe::default());
            self.host_events.push(HostEvent::Accept(conn, port));
            self.inbound
                .insert(id, Inbound::new(InboundSide::Host(conn)));
            return id;
        }
        let mut socket = tcp::Socket::new(
            tcp::SocketBuffer::new(vec![0; self.config.tcp_rx_buffer]),
            tcp::SocketBuffer::new(vec![0; self.config.tcp_tx_buffer]),
        );
        socket.set_nagle_enabled(false);
        let local_port = 49152 + (self.next_ephemeral % 16384);
        self.next_ephemeral = self.next_ephemeral.wrapping_add(1);
        let remote = IpEndpoint::new(IpAddress::Ipv4(self.config.guest_ip), port);
        let local = IpListenEndpoint {
            addr: Some(IpAddress::Ipv4(self.config.gateway_ip)),
            port: local_port,
        };
        if socket.connect(self.iface.context(), remote, local).is_err() {
            self.inbound_events.push(InboundEvent::Reset(id));
            return id;
        }
        let handle = self.sockets.add(socket);
        self.inbound
            .insert(id, Inbound::new(InboundSide::Guest(handle)));
        id
    }

    /// Take the inbound events raised since the last call.
    pub fn inbound_events(&mut self) -> Vec<InboundEvent> {
        std::mem::take(&mut self.inbound_events)
    }

    /// Read up to `max` bytes the guest sent. Unread data stays in the TCP receive window, so a
    /// slow reader throttles the guest.
    pub fn inbound_read(&mut self, id: InboundId, max: usize) -> Vec<u8> {
        let Some(c) = self.inbound.get_mut(&id) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        match c.side {
            InboundSide::Host(conn) => {
                if let Some(p) = self.host_pipes.get_mut(&conn) {
                    let n = max.min(p.inbox.len());
                    out.extend(p.inbox.drain(..n));
                    if p.inbox.is_empty() {
                        c.readable_notified = false;
                    }
                }
            }
            InboundSide::Guest(handle) => {
                let socket = self.sockets.get_mut::<tcp::Socket>(handle);
                while out.len() < max && socket.can_recv() {
                    let want = max - out.len();
                    let _ = socket.recv(|buf| {
                        let n = buf.len().min(want);
                        out.extend_from_slice(&buf[..n]);
                        (n, ())
                    });
                }
                if !socket.can_recv() {
                    c.readable_notified = false;
                }
            }
        }
        out
    }

    /// Queue bytes for the guest; returns how many were accepted (the rest must be retried
    /// after [`InboundEvent::Writable`]).
    pub fn inbound_write(&mut self, id: InboundId, data: &[u8]) -> usize {
        let Some(c) = self.inbound.get_mut(&id) else {
            return 0;
        };
        let n = match c.side {
            InboundSide::Host(conn) => match self.host_pipes.get_mut(&conn) {
                Some(p) if p.closed => data.len(),
                Some(p) if !p.sent_end && !p.aborted => {
                    let n = data.len().min(HOST_WINDOW.saturating_sub(p.unacked));
                    if n > 0 {
                        self.host_events
                            .push(HostEvent::Data(conn, data[..n].to_vec()));
                        p.unacked += n;
                    }
                    n
                }
                _ => 0,
            },
            InboundSide::Guest(handle) => {
                let socket = self.sockets.get_mut::<tcp::Socket>(handle);
                if socket.may_send() {
                    socket.send_slice(data).unwrap_or(0)
                } else {
                    0
                }
            }
        };
        if n < data.len() {
            c.want_write = true;
        }
        n
    }

    /// Free space in the send buffer of an inbound connection.
    pub fn inbound_send_capacity(&self, id: InboundId) -> usize {
        self.inbound.get(&id).map_or(0, |c| match c.side {
            InboundSide::Host(conn) => self.host_pipes.get(&conn).map_or(0, |p| {
                if p.closed {
                    HOST_WINDOW
                } else if p.sent_end || p.aborted {
                    0
                } else {
                    HOST_WINDOW.saturating_sub(p.unacked)
                }
            }),
            InboundSide::Guest(handle) => {
                let s = self.sockets.get::<tcp::Socket>(handle);
                if s.may_send() {
                    s.send_capacity() - s.send_queue()
                } else {
                    0
                }
            }
        })
    }

    /// Close the sending side (FIN). Reading continues until [`InboundEvent::Closed`].
    pub fn inbound_close(&mut self, id: InboundId) {
        match self.inbound.get(&id).map(|c| c.side) {
            Some(InboundSide::Host(conn)) => {
                if let Some(p) = self.host_pipes.get_mut(&conn) {
                    if !p.sent_end && !p.aborted {
                        p.sent_end = true;
                        if !p.closed {
                            self.host_events.push(HostEvent::End(conn));
                        }
                    }
                }
            }
            Some(InboundSide::Guest(handle)) => {
                self.sockets.get_mut::<tcp::Socket>(handle).close();
            }
            None => {}
        }
    }

    /// Reset and forget the connection.
    pub fn inbound_abort(&mut self, id: InboundId) {
        let Some(c) = self.inbound.remove(&id) else {
            return;
        };
        match c.side {
            InboundSide::Host(conn) => {
                if let Some(p) = self.host_pipes.remove(&conn) {
                    if !p.aborted && !p.closed {
                        self.host_events
                            .push(HostEvent::Reset(conn, "connection reset".into()));
                    }
                }
            }
            InboundSide::Guest(handle) => {
                self.sockets.get_mut::<tcp::Socket>(handle).abort();
                // Let the RST go out on the next poll; the socket is removed when it is closed.
                self.orphans.push(handle);
            }
        }
    }

    fn service_inbound(&mut self) {
        let mut gone = Vec::new();
        for (id, c) in self.inbound.iter_mut() {
            let InboundSide::Guest(handle) = c.side else {
                continue;
            };
            let socket = self.sockets.get_mut::<tcp::Socket>(handle);
            let state = socket.state();
            if !c.connected && socket.may_send() {
                c.connected = true;
                self.inbound_events.push(InboundEvent::Connected(*id));
            }
            if socket.can_recv() && !c.readable_notified {
                c.readable_notified = true;
                self.inbound_events.push(InboundEvent::Readable(*id));
            }
            if c.want_write && socket.can_send() {
                c.want_write = false;
                self.inbound_events.push(InboundEvent::Writable(*id));
            }
            let fin_seen = matches!(
                state,
                tcp::State::CloseWait
                    | tcp::State::LastAck
                    | tcp::State::Closing
                    | tcp::State::TimeWait
            );
            if fin_seen && !socket.can_recv() && !c.eof_notified {
                c.eof_notified = true;
                self.inbound_events.push(InboundEvent::Closed(*id));
            }
            match state {
                tcp::State::Closed => {
                    if !c.eof_notified {
                        self.inbound_events.push(InboundEvent::Reset(*id));
                    }
                    gone.push(*id);
                }
                tcp::State::TimeWait => gone.push(*id),
                _ => {}
            }
        }
        for id in gone {
            if let Some(Inbound {
                side: InboundSide::Guest(handle),
                ..
            }) = self.inbound.remove(&id)
            {
                self.sockets.remove(handle);
            }
        }
        self.service_host_inbound();
        let sockets = &mut self.sockets;
        self.orphans.retain(|h| {
            let s = sockets.get::<tcp::Socket>(*h);
            // An aborted socket stays Closed with its endpoint until the RST went out.
            let done = match s.state() {
                tcp::State::Closed => s.remote_endpoint().is_none(),
                tcp::State::TimeWait => true,
                _ => false,
            };
            if done {
                sockets.remove(*h);
            }
            !done
        });
    }

    /// Inbound connections to host listeners: the host pipe is the other end.
    fn service_host_inbound(&mut self) {
        let mut gone = Vec::new();
        for (id, c) in self.inbound.iter_mut() {
            let InboundSide::Host(conn) = c.side else {
                continue;
            };
            let Some(p) = self.host_pipes.get(&conn) else {
                gone.push(*id);
                continue;
            };
            if p.aborted {
                self.inbound_events.push(InboundEvent::Reset(*id));
                gone.push(*id);
                continue;
            }
            if !c.connected {
                c.connected = true;
                self.inbound_events.push(InboundEvent::Connected(*id));
            }
            if !p.inbox.is_empty() && !c.readable_notified {
                c.readable_notified = true;
                self.inbound_events.push(InboundEvent::Readable(*id));
            }
            if c.want_write && !p.sent_end && (p.closed || p.unacked < HOST_WINDOW) {
                c.want_write = false;
                self.inbound_events.push(InboundEvent::Writable(*id));
            }
            if p.eof_in && p.inbox.is_empty() && !c.eof_notified {
                c.eof_notified = true;
                self.inbound_events.push(InboundEvent::Closed(*id));
            }
            if c.eof_notified && (p.sent_end || p.closed) {
                gone.push(*id);
            }
        }
        for id in gone {
            if let Some(Inbound {
                side: InboundSide::Host(conn),
                ..
            }) = self.inbound.remove(&id)
            {
                self.host_pipes.remove(&conn);
            }
        }
    }

    // ---- host listeners: ports of host processes -------------------------

    /// A host process listens on `port` (0: any free one): connections to it from the page
    /// ([`Self::inbound_connect`]) and from the guest to the gateway's address go to the host
    /// as [`HostEvent::Accept`] instead of the guest. Returns the port, or Err("EADDRINUSE") when
    /// a host process listens on it already.
    pub fn host_listen(&mut self, port: u16) -> Result<u16, String> {
        let port = if port == 0 {
            let from = u32::from(self.next_ephemeral);
            (0..28232u32)
                .map(|i| (32768 + (i + from) % 28232) as u16)
                .find(|p| !self.host_listeners.contains(p))
                .ok_or_else(|| "EADDRINUSE".to_string())?
        } else {
            port
        };
        if !self.host_listeners.insert(port) {
            return Err("EADDRINUSE".into());
        }
        Ok(port)
    }

    /// The host stops listening on `port`; accepted connections go on.
    pub fn host_unlisten(&mut self, port: u16) {
        self.host_listeners.remove(&port);
    }

    /// A host process connects to `port` of this pod's localhost where another host process listens
    /// ([`Self::host_listen`]): the two connections are joined here, the listener gets a
    /// [`HostEvent::Accept`]. Err (connection refused) when nothing listens there.
    pub fn host_connect_local(&mut self, port: u16) -> Result<HostConnId, String> {
        if !self.host_listeners.contains(&port) {
            return Err(format!("connection refused: localhost:{port}"));
        }
        let a = HostConnId(self.next_id);
        let b = HostConnId(self.next_id + 1);
        self.next_id += 2;
        self.host_pipes.insert(a, HostPipe::default());
        self.host_pipes.insert(b, HostPipe::default());
        self.host_events.push(HostEvent::Accept(b, port));
        self.local_pairs.push((a, b));
        Ok(a)
    }

    /// A host connection into the guest: the gateway connects to `port` on the guest's address (the
    /// agent's one-time listener of HostConnect, which carries it on to the guest's localhost). A
    /// refusal or timeout comes as [`HostEvent::Reset`].
    pub fn host_connect_guest(&mut self, port: u16) -> HostConnId {
        let conn = HostConnId(self.next_id);
        self.next_id += 1;
        self.host_pipes.insert(conn, HostPipe::default());
        let mut socket = tcp::Socket::new(
            tcp::SocketBuffer::new(vec![0; self.config.tcp_rx_buffer]),
            tcp::SocketBuffer::new(vec![0; self.config.tcp_tx_buffer]),
        );
        socket.set_nagle_enabled(false);
        let local_port = 49152 + (self.next_ephemeral % 16384);
        self.next_ephemeral = self.next_ephemeral.wrapping_add(1);
        let remote = IpEndpoint::new(IpAddress::Ipv4(self.config.guest_ip), port);
        let local = IpEndpoint::new(IpAddress::Ipv4(self.config.gateway_ip), local_port);
        if socket
            .connect(self.iface.context(), remote, IpListenEndpoint::from(local))
            .is_err()
        {
            refuse(&mut self.host_pipes, &mut self.host_events, conn);
            return conn;
        }
        let handle = self.sockets.add(socket);
        self.splices.insert(
            handle,
            Splice {
                tuple: (remote, local),
                created: self.now,
                conn: Some(conn),
                established: false,
                sent_end: false,
                closed: false,
            },
        );
        conn
    }

    /// Host connections joined to each other (localhost of the pod): what one side sent is the other's
    /// data, within its window; FIN and reset pass across.
    fn service_local_pairs(&mut self) {
        let pipes = &mut self.host_pipes;
        let events = &mut self.host_events;
        self.local_pairs.retain(|&(a, b)| {
            let (Some(mut pa), Some(mut pb)) = (pipes.remove(&a), pipes.remove(&b)) else {
                pipes.remove(&a);
                pipes.remove(&b);
                return false;
            };
            let keep = join_pipes((a, &mut pa), (b, &mut pb), events);
            if keep {
                pipes.insert(a, pa);
                pipes.insert(b, pb);
            }
            keep
        });
    }

    /// Guest connections to the gateway on host-listened ports.
    fn service_splices(&mut self) {
        let mut gone = Vec::new();
        for (handle, s) in self.splices.iter_mut() {
            let socket = self.sockets.get_mut::<tcp::Socket>(*handle);
            match socket.state() {
                tcp::State::Listen | tcp::State::SynReceived | tcp::State::SynSent => {
                    if self.now - s.created > HANDSHAKE_TIMEOUT {
                        socket.abort();
                        if let Some(c) = s.conn.take() {
                            refuse(&mut self.host_pipes, &mut self.host_events, c);
                        }
                        gone.push((*handle, true));
                    }
                    continue;
                }
                tcp::State::Closed if !s.established => {
                    // The guest refused the gateway's connection.
                    if let Some(c) = s.conn.take() {
                        refuse(&mut self.host_pipes, &mut self.host_events, c);
                    }
                    gone.push((*handle, false));
                    continue;
                }
                _ => s.established = true,
            }
            let conn = match s.conn {
                Some(c) => c,
                None => {
                    if !self.host_listeners.contains(&s.tuple.1.port) {
                        socket.abort();
                        gone.push((*handle, true));
                        continue;
                    }
                    let c = HostConnId(self.next_id);
                    self.next_id += 1;
                    self.host_pipes.insert(c, HostPipe::default());
                    self.host_events.push(HostEvent::Accept(c, s.tuple.1.port));
                    s.conn = Some(c);
                    c
                }
            };
            let Some(p) = self.host_pipes.get_mut(&conn) else {
                socket.abort();
                gone.push((*handle, true));
                continue;
            };
            if p.aborted {
                socket.abort();
                self.host_pipes.remove(&conn);
                gone.push((*handle, true));
                continue;
            }
            // Guest -> host, within the process's window.
            let mut io = HostIo {
                id: conn,
                pipe: p,
                events: &mut self.host_events,
            };
            let mut buf = Vec::new();
            let room = HOST_WINDOW.saturating_sub(io.pipe.unacked);
            if room > 0 {
                FlowIo::recv(socket, &mut buf, room);
            }
            if !buf.is_empty() {
                io.send(&buf);
            }
            if !socket.may_recv() && !socket.can_recv() && !s.sent_end {
                s.sent_end = true;
                io.close();
            }
            // Host -> guest.
            if !io.pipe.inbox.is_empty() && socket.may_send() {
                let (a, b) = io.pipe.inbox.as_slices();
                let mut n = socket.send_slice(a).unwrap_or(0);
                if n == a.len() && !b.is_empty() {
                    n += socket.send_slice(b).unwrap_or(0);
                }
                io.pipe.inbox.drain(..n);
            }
            if io.pipe.eof_in && io.pipe.inbox.is_empty() && !s.closed {
                s.closed = true;
                socket.close();
            }
            if matches!(socket.state(), tcp::State::Closed | tcp::State::TimeWait) {
                if !(s.sent_end && s.closed) {
                    io.abort(None);
                }
                self.host_pipes.remove(&conn);
                gone.push((*handle, false));
            }
        }
        for (handle, aborted) in gone {
            self.splices.remove(&handle);
            if aborted {
                self.orphans.push(handle);
            } else {
                self.sockets.remove(handle);
            }
        }
    }

    // ---- host connections: sockets of host processes ---------------------

    /// The address a host process gets for name: the guest's DNS answer (fake IP).
    pub fn host_lookup(&mut self, name: &str) -> Ipv4Addr {
        self.dns.resolve(name)
    }

    /// Forward the records the gateway does not answer itself (SRV, TXT, MX, ...:
    /// [`DnsServer::is_upstream`]) to `upstream` over DNS over TCP, for the guest and host
    /// processes, while the routes send TCP to `upstream` through a relay ([`Router::route`], at
    /// each query); None, or otherwise: they have no data.
    pub fn set_dns_forward(&mut self, upstream: Option<Target>) {
        self.dns_fwd = upstream.map(|t| (DnsForwarder::new(t), String::new()));
    }

    /// The relay the routes send the upstream resolver's TCP to, or why there is none (no
    /// forwarder, a deny rule, `mode: "none"` without a route for it, ...).
    fn dns_route(&self) -> Result<String, String> {
        let Some((f, _)) = &self.dns_fwd else {
            return Err(NO_UPSTREAM.into());
        };
        let t = f.upstream();
        match self.router.route(t, Protocol::Tcp) {
            Route::Relay(name) => Ok(name),
            Route::Deny => Err(format!("the routes deny {}:{}", t.host, t.port)),
            _ => Err(format!(
                "the routes do not send {}:{} to a relay",
                t.host, t.port
            )),
        }
    }

    /// Whether guest queries go upstream now ([`Self::dns_route`]); the relay is noted for the
    /// forwarder's next stream.
    fn dns_forwarding(&mut self) -> bool {
        match (self.dns_route(), &mut self.dns_fwd) {
            (Ok(name), Some((_, relay))) => {
                *relay = name;
                true
            }
            _ => false,
        }
    }

    /// A host process's query for name's records of type qtype (a reverse lookup is a PTR
    /// query): its answer comes from [`Self::take_host_dns`] after a later poll (or this one's).
    pub fn host_query(&mut self, id: u64, name: &str, qtype: u16) {
        let name = name.trim_end_matches('.').to_ascii_lowercase();
        let answer = |result| HostAnswer {
            id,
            name: name.clone(),
            qtype,
            result,
            reason: None,
        };
        if qtype == crate::dns_forward::TYPE_PTR {
            if let Some(n) = self.dns.ptr(&name) {
                let ttl = self.config.dns_ttl;
                let record = Record {
                    name: name.clone(),
                    rtype: qtype,
                    class: 1,
                    ttl,
                    data: RData::Name(n),
                };
                self.host_dns.push(answer(Ok(vec![record])));
                return;
            }
        }
        if !self.dns_forwarding() {
            let reason = self.dns_route().err();
            self.host_dns.push(HostAnswer {
                reason,
                ..answer(Err("ENODATA"))
            });
            return;
        }
        match &mut self.dns_fwd {
            Some((f, _)) if self.dns.is_upstream(&name, qtype) => {
                let mut ids = stream_ids(&mut self.next_id);
                f.query(self.now, &name, qtype, DnsOrigin::Host(id), &mut ids);
            }
            _ => self.host_dns.push(answer(Err("ENODATA"))),
        }
    }

    /// Host processes' answers since the last call ([`Self::host_query`]).
    pub fn take_host_dns(&mut self) -> Vec<HostAnswer> {
        let mut out = std::mem::take(&mut self.host_dns);
        if let Some((f, _)) = &mut self.dns_fwd {
            out.extend(f.take_host_answers());
        }
        out
    }

    /// A host process connects to ip:port; the connection is routed as a guest connection to
    /// that address would be. Loopback is neither the browser's nor (yet) the guest's: refused
    /// (Err with the reason). Progress comes as [`HostEvent`]s.
    pub fn host_connect(&mut self, ip: Ipv4Addr, port: u16) -> Result<HostConnId, String> {
        if ip.is_loopback() || ip.is_unspecified() || ip.is_broadcast() || ip.is_multicast() {
            return Err(format!("connection refused: {ip}"));
        }
        let id = HostConnId(self.next_id);
        self.next_id += 1;
        let unknown_fake_ip = self.dns.pool.contains(ip) && self.dns.pool.name_of(ip).is_none();
        let host = self.host_for(ip);
        let mut marks = Marks::default();
        marks.mark("accepted", self.now);
        let any = IpEndpoint::new(IpAddress::Ipv4(Ipv4Addr::UNSPECIFIED), 0);
        self.flows.insert(
            FlowKey::Host(id),
            Flow {
                tuple: (any, IpEndpoint::new(IpAddress::Ipv4(ip), port)),
                target: Target { host, port },
                unknown_fake_ip,
                created: self.now,
                accepted_at: Some(self.now),
                kind: FlowKind::Sniff,
                inbuf: Vec::new(),
                out: Vec::new(),
                tls: None,
                raw_in: Vec::new(),
                raw_out: Vec::new(),
                close_notify_sent: false,
                guest_eof: false,
                close_when_flushed: false,
                closed: false,
                abort: false,
                retired: None,
                marks,
                plaintext_tls: false,
                refusal: None,
            },
        );
        self.host_pipes.insert(id, HostPipe::default());
        Ok(id)
    }

    /// tls.connect on a host connection, before it sent anything: from now on it carries the
    /// plaintext of TLS to servername (the SNI it would send). Fails after plaintext bytes
    /// (STARTTLS), which host mode does not support.
    pub fn host_start_tls(
        &mut self,
        id: HostConnId,
        servername: Option<&str>,
    ) -> Result<(), String> {
        let (Some(flow), Some(pipe)) = (
            self.flows.get_mut(&FlowKey::Host(id)),
            self.host_pipes.get(&id),
        ) else {
            return Err("no such connection".into());
        };
        if !matches!(flow.kind, FlowKind::Sniff) || !flow.inbuf.is_empty() || !pipe.inbox.is_empty()
        {
            return Err("unsupported: TLS after plaintext (STARTTLS) needs regular node".into());
        }
        flow.plaintext_tls = true;
        if let Some(name) = servername.filter(|n| !n.is_empty() && n.parse::<Ipv4Addr>().is_err()) {
            flow.target.host = name.trim_end_matches('.').to_ascii_lowercase();
            flow.unknown_fake_ip = false;
        }
        Ok(())
    }

    /// Bytes the host process wrote.
    pub fn host_send(&mut self, id: HostConnId, data: &[u8]) {
        if let Some(p) = self.host_pipes.get_mut(&id) {
            p.inbox.extend(data);
        }
    }

    /// The host process closed its sending side.
    pub fn host_end(&mut self, id: HostConnId) {
        if let Some(p) = self.host_pipes.get_mut(&id) {
            p.eof_in = true;
        }
    }

    /// The host process destroyed the connection; nothing more is reported for it. After its
    /// [`Self::host_end`] that is a close: what it sent is still delivered (a server's response, then
    /// the close), else a reset.
    pub fn host_abort(&mut self, id: HostConnId) {
        if let Some(p) = self.host_pipes.get_mut(&id) {
            if p.eof_in {
                p.closed = true;
            } else {
                p.aborted = true;
            }
        }
    }

    /// The host process took this many bytes of [`HostEvent::Data`]: they leave the window.
    pub fn host_ack(&mut self, id: HostConnId, bytes: usize) {
        if let Some(p) = self.host_pipes.get_mut(&id) {
            p.unacked = p.unacked.saturating_sub(bytes);
        }
    }

    /// Take the host connection events raised since the last call.
    pub fn host_events(&mut self) -> Vec<HostEvent> {
        std::mem::take(&mut self.host_events)
    }

    /// Live host connections.
    pub fn host_connection_count(&self) -> usize {
        self.host_pipes.len()
    }

    // ---- egress completions -------------------------------------------------------------

    /// How many response body bytes the stack wants for `id` right now. Egresses should stop
    /// reading the upstream body while this is 0 and resume after the next poll.
    pub fn http_response_capacity(&self, id: ExchangeId) -> usize {
        self.exchanges
            .get(&id)
            .and_then(|h| self.flows.get(h))
            .map_or(0, |f| RESPONSE_HIGH_WATER.saturating_sub(f.pending_out()))
    }

    /// Status line and headers are available (send them as soon as `fetch()` resolves; do not
    /// wait for the body).
    pub fn http_response_head(&mut self, id: ExchangeId, head: HttpResponseHead) {
        let now = self.now;
        let Some((flow, ex)) = self.exchange_mut(id) else {
            return;
        };
        if ex.framing.is_some() {
            return;
        }
        let mut head = head;
        head.headers = split_combined(head.headers);
        flow.marks.mark("response-head", now);
        let (bytes, framing, keep_alive) =
            encode_response_head(&head, &ex.method, ex.minor, ex.keep_alive);
        ex.keep_alive = keep_alive;
        ex.framing = Some(framing);
        flow.out.extend_from_slice(&bytes);
    }

    /// A piece of the response body (any status, including non-2xx).
    pub fn http_response_data(&mut self, id: ExchangeId, data: &[u8]) {
        let Some((flow, ex)) = self.exchange_mut(id) else {
            return;
        };
        if let Some(framing) = ex.framing.as_mut() {
            if !encode_body(framing, data, flow.out) {
                log::debug!("exchange {id:?}: body longer than Content-Length, truncated");
            }
        }
    }

    /// The response body is complete.
    pub fn http_response_end(&mut self, id: ExchangeId) {
        let now = self.now;
        let Some((flow, ex)) = self.exchange_mut(id) else {
            return;
        };
        flow.marks.mark("response-end", now);
        match ex.framing {
            None => {
                flow.out.extend_from_slice(&error_response(
                    502,
                    "protocol",
                    "egress ended without a response",
                    false,
                ));
                ex.keep_alive = false;
            }
            Some(ResponseFraming::Chunked) => flow.out.extend_from_slice(b"0\r\n\r\n"),
            Some(ResponseFraming::Length(rem)) if rem > 0 => {
                // Upstream was shorter than announced: the guest must see a broken transfer.
                *flow.abort = true;
            }
            Some(ResponseFraming::Close) => ex.keep_alive = false,
            Some(_) => {}
        }
        if !ex.upload_done {
            ex.keep_alive = false;
        }
        ex.finished = true;
        self.exchanges.remove(&id);
    }

    /// The exchange failed. Before the head was sent the guest gets a synthesized error
    /// response (502, or 504 on timeout) with `X-Webpod-Error`; afterwards the connection is
    /// reset so the guest notices the truncated body.
    pub fn http_response_error(&mut self, id: ExchangeId, error: EgressError) {
        let Some((flow, ex)) = self.exchange_mut(id) else {
            return;
        };
        if ex.framing.is_none() {
            let status = if error.kind == EgressErrorKind::Timeout {
                504
            } else {
                502
            };
            flow.out.extend_from_slice(&error_response(
                status,
                error.kind.as_str(),
                &error.message,
                false,
            ));
            ex.keep_alive = false;
        } else {
            *flow.abort = true;
        }
        ex.finished = true;
        self.exchanges.remove(&id);
    }

    /// Data from the upstream end of a raw stream.
    pub fn stream_data(&mut self, id: StreamId, data: &[u8]) {
        if let Some((f, _)) = self.dns_fwd.as_mut().filter(|(f, _)| f.owns(id)) {
            f.on_data(self.now, data);
            return;
        }
        if let Some(key) = self.udp_streams.get(&id).copied() {
            self.deliver_datagram(key, data);
            return;
        }
        if let Some(flow) = self.streams.get(&id).and_then(|h| self.flows.get_mut(h)) {
            flow.out.extend_from_slice(data);
        }
    }

    /// Free space (bytes) towards the guest for a stream; pause the upstream at 0.
    pub fn stream_capacity(&self, id: StreamId) -> usize {
        if self.udp_streams.contains_key(&id) {
            return UDP_WINDOW;
        }
        if self.dns_fwd.as_ref().is_some_and(|(f, _)| f.owns(id)) {
            return DNS_WINDOW;
        }
        self.streams
            .get(&id)
            .and_then(|h| self.flows.get(h))
            .map_or(0, |f| RESPONSE_HIGH_WATER.saturating_sub(f.pending_out()))
    }

    /// The upstream closed its sending side.
    pub fn stream_closed(&mut self, id: StreamId) {
        if self.dns_stream_ended(id, None) {
            return;
        }
        if let Some(key) = self.udp_streams.remove(&id) {
            self.udp_flows.remove(&key);
            return;
        }
        if let Some(flow) = self.streams.get(&id).and_then(|h| self.flows.get_mut(h)) {
            flow.close_when_flushed = true;
        }
    }

    /// The upstream failed; the guest connection is reset.
    pub fn stream_error(&mut self, id: StreamId, error: EgressError) {
        log::debug!("stream {id:?}: {}: {}", error.kind.as_str(), error.message);
        if self.dns_stream_ended(id, Some(&error)) {
            return;
        }
        if let Some(key) = self.udp_streams.remove(&id) {
            self.udp_flows.remove(&key);
            return;
        }
        if let Some(flow) = self.streams.get(&id).and_then(|h| self.flows.get_mut(h)) {
            flow.abort = true;
        }
    }

    /// The upstream WebSocket is open; the guest gets `101 Switching Protocols`.
    pub fn ws_opened(&mut self, id: WebSocketId, protocol: Option<&str>) {
        let Some((flow, w)) = self.ws_mut(id) else {
            return;
        };
        if w.opened {
            return;
        }
        w.opened = true;
        let mut head = format!(
            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {}\r\n",
            ws::accept_key(&w.key)
        );
        if let Some(p) = protocol.filter(|p| !p.is_empty()) {
            head.push_str(&format!("Sec-WebSocket-Protocol: {p}\r\n"));
        }
        head.push_str("\r\n");
        flow.out.extend_from_slice(head.as_bytes());
    }

    /// A message from the upstream WebSocket.
    pub fn ws_message(&mut self, id: WebSocketId, message: &WsMessage) {
        if let Some((flow, w)) = self.ws_mut(id) {
            if w.opened && !w.close_sent {
                ws::encode_message(message, flow.out);
            }
        }
    }

    /// The upstream closed (`code`/`reason` from its close frame, if any).
    pub fn ws_closed(&mut self, id: WebSocketId, code: Option<u16>, reason: &str) {
        let Some((flow, w)) = self.ws_mut(id) else {
            return;
        };
        w.upstream_done = true;
        if !w.opened {
            flow.out.extend_from_slice(&error_response(
                502,
                EgressErrorKind::Network.as_str(),
                "websocket closed before opening",
                false,
            ));
            *flow.close_when_flushed = true;
            return;
        }
        if !w.close_sent {
            ws::encode_close(code, reason, flow.out);
            w.close_sent = true;
        }
        if w.guest_closed {
            *flow.close_when_flushed = true;
        }
        self.websockets.remove(&id);
    }

    /// The upstream WebSocket failed. Before opening the guest gets a 502 with
    /// `X-Webpod-Error`; afterwards a 1011 close frame.
    pub fn ws_error(&mut self, id: WebSocketId, error: EgressError) {
        let Some((flow, w)) = self.ws_mut(id) else {
            return;
        };
        w.upstream_done = true;
        if w.opened {
            if !w.close_sent {
                ws::encode_close(Some(1011), &error.message, flow.out);
                w.close_sent = true;
            }
        } else {
            flow.out.extend_from_slice(&error_response(
                502,
                error.kind.as_str(),
                &error.message,
                false,
            ));
        }
        *flow.close_when_flushed = true;
        self.websockets.remove(&id);
    }

    /// Free space towards the guest for a WebSocket; pause the upstream at 0.
    pub fn ws_capacity(&self, id: WebSocketId) -> usize {
        self.websockets
            .get(&id)
            .and_then(|h| self.flows.get(h))
            .map_or(0, |f| RESPONSE_HIGH_WATER.saturating_sub(f.pending_out()))
    }

    fn ws_mut(&mut self, id: WebSocketId) -> Option<(WsFlow<'_>, &mut WsConn)> {
        let h = self.websockets.get(&id)?;
        let Flow {
            kind,
            out,
            close_when_flushed,
            ..
        } = self.flows.get_mut(h)?;
        let FlowKind::WebSocket(w) = kind else {
            return None;
        };
        (w.id == id).then_some((
            WsFlow {
                out,
                close_when_flushed,
            },
            w,
        ))
    }

    fn exchange_mut(&mut self, id: ExchangeId) -> Option<(ExFlow<'_>, &mut Exchange)> {
        let h = self.exchanges.get(&id)?;
        let Flow {
            kind,
            out,
            abort,
            marks,
            ..
        } = self.flows.get_mut(h)?;
        let FlowKind::Http(conn) = kind else {
            return None;
        };
        let ex = conn.exchange.as_mut().filter(|e| e.id == id)?;
        Some((ExFlow { out, abort, marks }, ex))
    }

    // ---- ingress ------------------------------------------------------------------------

    /// Inspect a guest frame before smoltcp sees it. Returns false to drop it.
    fn admit_frame(&mut self, frame: &[u8]) -> bool {
        let Ok(eth) = EthernetFrame::new_checked(frame) else {
            return false;
        };
        if eth.src_addr().is_unicast() {
            self.guest_mac = Some(eth.src_addr());
        }
        match eth.ethertype() {
            EthernetProtocol::Arp => {
                let Ok(arp) = ArpPacket::new_checked(eth.payload()) else {
                    return false;
                };
                if arp.operation() == ArpOperation::Request {
                    let sender = ipv4(arp.source_protocol_addr());
                    let target = ipv4(arp.target_protocol_addr());
                    // AnyIP would answer every request; never claim the guest's own address
                    // (gratuitous ARP, duplicate address probes).
                    if target == sender || sender.is_unspecified() || target == self.config.guest_ip
                    {
                        return false;
                    }
                }
                true
            }
            EthernetProtocol::Ipv4 => {
                let Ok(ip) = Ipv4Packet::new_checked(eth.payload()) else {
                    return false;
                };
                if let Some(i) = self.peer_index(ip.dst_addr()) {
                    if self.lan_permits(i, &ip) {
                        self.forwarded.push((self.peers[i].id, frame.to_vec()));
                    } else {
                        log::debug!(
                            "lan: {} not allowed by network.lan.allow",
                            self.peers[i].name
                        );
                        if let Ok(syn) = TcpPacket::new_checked(ip.payload()) {
                            if ip.next_header() == IpProtocol::Tcp && syn.syn() && !syn.ack() {
                                let rst = lan::refuse(
                                    EthernetAddress(self.config.gateway_mac),
                                    eth.src_addr(),
                                    &ip,
                                    &syn,
                                );
                                self.device.tx.push_back(rst);
                            }
                        }
                    }
                    return false;
                }
                if ip.next_header() == IpProtocol::Udp {
                    return self.admit_udp(eth.src_addr(), &ip);
                }
                if ip.next_header() != IpProtocol::Tcp {
                    return true;
                }
                if let Ok(tcp) = TcpPacket::new_checked(ip.payload()) {
                    if tcp.syn() && !tcp.ack() {
                        let guest = IpEndpoint::new(IpAddress::Ipv4(ip.src_addr()), tcp.src_port());
                        let dst = IpEndpoint::new(IpAddress::Ipv4(ip.dst_addr()), tcp.dst_port());
                        self.prepare_listener(guest, dst);
                    }
                }
                true
            }
            _ => false,
        }
    }

    /// Guest UDP. DHCP, DNS and datagrams without a relay route go to the gateway's own sockets
    /// (DNS answers, DHCP, ICMP port unreachable); datagrams routed to a relay are taken here.
    /// DNS (port 53) is only relayed by an explicit rule, never by the UDP default: names must
    /// keep resolving to fake IPs for the HTTP routes to work.
    fn admit_udp(&mut self, mac: EthernetAddress, ip: &Ipv4Packet<&[u8]>) -> bool {
        if ip.more_frags() || ip.frag_offset() != 0 {
            return true;
        }
        let Ok(datagram) = UdpPacket::new_checked(ip.payload()) else {
            return true;
        };
        let dst = ip.dst_addr();
        let mask = u32::from(self.config.subnet_mask());
        let on_link = u32::from(dst) & mask == u32::from(self.config.gateway_ip) & mask;
        let broadcast = on_link && u32::from(dst) | mask == u32::MAX;
        if dst.is_unspecified()
            || dst.is_broadcast()
            || dst.is_multicast()
            || broadcast
            || dst == self.config.gateway_ip
        {
            return true;
        }
        let target = Target {
            host: self.host_for(dst),
            port: datagram.dst_port(),
        };
        let route = if target.port == 53 {
            self.router.explicit(&target, Protocol::Udp)
        } else {
            Some(self.router.route(&target, Protocol::Udp))
        };
        let Some(route @ Route::Relay(_)) = route else {
            return true;
        };
        if self.dns.pool.contains(dst) && self.dns.pool.name_of(dst).is_none() {
            // A fake IP we never handed out: no name to give the relay.
            return false;
        }
        self.udp_out.push(UdpOut {
            key: (ip.src_addr(), datagram.src_port(), dst, datagram.dst_port()),
            mac,
            route,
            target,
            payload: datagram.payload().to_vec(),
        });
        false
    }

    /// Hands the datagrams taken this poll to the egress, opening flows as needed, and ends
    /// idle flows.
    fn relay_datagrams(&mut self, egress: &mut impl Egress) {
        for d in std::mem::take(&mut self.udp_out) {
            let id = match self.udp_flows.get_mut(&d.key) {
                Some(flow) => {
                    flow.last = self.now;
                    flow.guest_mac = d.mac;
                    flow.id
                }
                None => {
                    let id = StreamId(self.next_id);
                    self.next_id += 1;
                    if !egress.datagram_open(id, &d.route, &d.target) {
                        log::debug!("udp to {}:{}: no relay", d.target.host, d.target.port);
                        continue;
                    }
                    self.udp_flows.insert(
                        d.key,
                        UdpFlow {
                            id,
                            guest_mac: d.mac,
                            last: self.now,
                        },
                    );
                    self.udp_streams.insert(id, d.key);
                    id
                }
            };
            egress.stream_send(id, &d.payload);
        }
        let now = self.now;
        let idle: Vec<UdpKey> = self
            .udp_flows
            .iter()
            .filter(|(_, f)| now - f.last >= UDP_IDLE)
            .map(|(k, _)| *k)
            .collect();
        for key in idle {
            if let Some(flow) = self.udp_flows.remove(&key) {
                self.udp_streams.remove(&flow.id);
                egress.stream_close(flow.id);
            }
        }
    }

    /// A datagram from the egress for the guest end of a flow.
    fn deliver_datagram(&mut self, key: UdpKey, data: &[u8]) {
        let Some(flow) = self.udp_flows.get_mut(&key) else {
            return;
        };
        flow.last = self.now;
        if data.len() + 28 > self.config.mtu {
            log::debug!(
                "udp: {}-byte datagram exceeds the link MTU, dropped",
                data.len()
            );
            return;
        }
        let (guest, guest_port, dst, dst_port) = key;
        let frame = udpflow::datagram_frame(
            EthernetAddress(self.config.gateway_mac),
            flow.guest_mac,
            dst,
            dst_port,
            guest,
            guest_port,
            data,
        );
        self.device.tx.push_back(frame);
    }

    /// Make sure a listening socket exists for a new guest connection to `dst`.
    fn prepare_listener(&mut self, guest: IpEndpoint, dst: IpEndpoint) {
        if self.flows.values().any(|f| f.tuple == (guest, dst))
            || self.splices.values().any(|s| s.tuple == (guest, dst))
        {
            return;
        }
        if self.dns_tcp.values().any(|c| c.tuple == (guest, dst)) {
            return;
        }
        let to_host = dst.addr == IpAddress::Ipv4(self.config.gateway_ip)
            && self.host_listeners.contains(&dst.port);
        if dst.addr == IpAddress::Ipv4(self.config.gateway_ip)
            && dst.port == 53
            && !to_host
            && self.dns_route().is_ok()
        {
            if self.dns_tcp.len() >= MAX_DNS_TCP {
                log::debug!("dns: more than {MAX_DNS_TCP} TCP connections from the guest, refused");
                return;
            }
            let mut socket = tcp::Socket::new(
                tcp::SocketBuffer::new(vec![0; 4096]),
                tcp::SocketBuffer::new(vec![0; 64 * 1024]),
            );
            socket.set_nagle_enabled(false);
            if socket
                .listen(IpListenEndpoint {
                    addr: Some(dst.addr),
                    port: 53,
                })
                .is_ok()
            {
                let handle = self.sockets.add(socket);
                self.dns_tcp.insert(
                    handle,
                    DnsTcp {
                        tuple: (guest, dst),
                        rx: Vec::new(),
                        out: Vec::new(),
                        pending: 0,
                        last: self.now,
                    },
                );
            }
            return;
        }
        let IpAddress::Ipv4(dst_ip) = dst.addr;
        let mut socket = tcp::Socket::new(
            tcp::SocketBuffer::new(vec![0; self.config.tcp_rx_buffer]),
            tcp::SocketBuffer::new(vec![0; self.config.tcp_tx_buffer]),
        );
        socket.set_nagle_enabled(false);
        if socket
            .listen(IpListenEndpoint {
                addr: Some(dst.addr),
                port: dst.port,
            })
            .is_err()
        {
            return;
        }
        let handle = self.sockets.add(socket);
        if to_host {
            self.splices.insert(
                handle,
                Splice {
                    tuple: (guest, dst),
                    created: self.now,
                    conn: None,
                    established: false,
                    sent_end: false,
                    closed: false,
                },
            );
            return;
        }
        let host = self.host_for(dst_ip);
        let unknown_fake_ip =
            self.dns.pool.contains(dst_ip) && self.dns.pool.name_of(dst_ip).is_none();
        self.flows.insert(
            FlowKey::Guest(handle),
            Flow {
                tuple: (guest, dst),
                target: Target {
                    host,
                    port: dst.port,
                },
                unknown_fake_ip,
                created: self.now,
                accepted_at: None,
                kind: FlowKind::Sniff,
                inbuf: Vec::new(),
                out: Vec::new(),
                tls: None,
                raw_in: Vec::new(),
                raw_out: Vec::new(),
                close_notify_sent: false,
                guest_eof: false,
                close_when_flushed: false,
                closed: false,
                abort: false,
                retired: None,
                marks: Marks::default(),
                plaintext_tls: false,
                refusal: None,
            },
        );
    }

    /// The name the guest used for `ip` (fake-IP reverse lookup), or the IP literal.
    fn host_for(&self, ip: Ipv4Addr) -> String {
        if ip == self.config.gateway_ip {
            return "host.webpod.internal".into();
        }
        self.dns
            .pool
            .name_of(ip)
            .map_or_else(|| ip.to_string(), str::to_string)
    }

    fn service_udp(&mut self) {
        let forward = self.dns_forwarding();
        let socket = self.sockets.get_mut::<udp::Socket>(self.dns_handle);
        // The largest answer the link takes in one frame.
        let link = self.config.mtu.saturating_sub(28).max(512);
        while let Ok((data, meta)) = socket.recv() {
            let data = data.to_vec();
            let mut reply = udp::UdpMetadata::from(meta.endpoint);
            reply.local_address = meta.local_address;
            match self.dns.handle_query(&data, forward) {
                DnsAction::Reply(resp) => {
                    if socket.send_slice(&resp, reply).is_err() {
                        log::debug!("dns: reply dropped (buffer full)");
                    }
                }
                DnsAction::Forward(q) => {
                    let token = self.next_id;
                    self.next_id += 1;
                    self.dns_reply_to.insert(token, DnsReplyTo::Udp(reply));
                    let origin = DnsOrigin::Guest {
                        id: q.id,
                        flags: q.flags,
                        qname: q.name.clone(),
                        reply_to: token,
                        limit: q.limit.min(link),
                    };
                    if let Some((f, _)) = &mut self.dns_fwd {
                        let mut ids = stream_ids(&mut self.next_id);
                        f.query(self.now, &q.name, q.qtype, origin, &mut ids);
                    }
                }
                DnsAction::Drop => {}
            }
        }
        let socket = self.sockets.get_mut::<udp::Socket>(self.dhcp_handle);
        while let Ok((data, _)) = socket.recv() {
            let data = data.to_vec();
            if let Some(resp) = dhcp_reply(&self.config, &data) {
                let mut to = udp::UdpMetadata::from(IpEndpoint::new(
                    IpAddress::Ipv4(Ipv4Addr::BROADCAST),
                    68,
                ));
                to.local_address = Some(IpAddress::Ipv4(self.config.gateway_ip));
                if socket.send_slice(&resp, to).is_err() {
                    log::debug!("dhcp: reply dropped (buffer full)");
                }
            }
        }
    }

    /// The forwarder: the guest's DNS over TCP queries, its timers and relay stream, the
    /// guest's answers.
    fn service_dns(&mut self, egress: &mut impl Egress) {
        if self.dns_fwd.is_none() {
            return;
        }
        let now = self.now;
        self.read_dns_tcp();
        let Some((f, relay)) = &mut self.dns_fwd else {
            return;
        };
        let mut ids = stream_ids(&mut self.next_id);
        f.poll(now, &mut ids);
        loop {
            let commands = f.take_commands();
            if commands.is_empty() {
                break;
            }
            for c in commands {
                match c {
                    DnsCommand::Open(id, target) => {
                        if !egress.stream_open(id, &Route::Relay(relay.clone()), &target) {
                            let e = EgressError::new(
                                EgressErrorKind::Unsupported,
                                format!("no relay {relay:?}"),
                            );
                            f.on_closed(now, Some(&e), &mut ids);
                        }
                    }
                    DnsCommand::Send(id, bytes) => self.dns_tx.push_back((id, bytes)),
                    DnsCommand::Close(id) => {
                        self.dns_tx.retain(|(s, _)| *s != id);
                        egress.stream_close(id);
                    }
                }
            }
        }
        drop(ids);
        // What the egress does not take now (no credit, the relay not connected yet) waits for the
        // next poll.
        while let Some((id, mut bytes)) = self.dns_tx.pop_front() {
            let n = egress.stream_send(id, &bytes);
            if n < bytes.len() {
                bytes.drain(..n);
                self.dns_tx.push_front((id, bytes));
                break;
            }
        }
        let socket = self.sockets.get_mut::<udp::Socket>(self.dns_handle);
        for (token, msg) in f.take_guest_replies() {
            match self.dns_reply_to.remove(&token) {
                Some(DnsReplyTo::Udp(to)) => {
                    if socket.send_slice(&msg, to).is_err() {
                        log::debug!("dns: reply dropped (buffer full)");
                    }
                }
                Some(DnsReplyTo::Tcp(h)) => {
                    if let Some(c) = self.dns_tcp.get_mut(&h) {
                        c.pending = c.pending.saturating_sub(1);
                        c.out.extend_from_slice(&(msg.len() as u16).to_be_bytes());
                        c.out.extend_from_slice(&msg);
                    }
                }
                None => {}
            }
        }
        self.write_dns_tcp();
    }

    /// Queries on the guest's DNS over TCP connections (2-byte length prefixes): answered here, or
    /// forwarded.
    fn read_dns_tcp(&mut self) {
        let now = self.now;
        let forward = self.dns_forwarding();
        let handles: Vec<SocketHandle> = self.dns_tcp.keys().copied().collect();
        for h in handles {
            let socket = self.sockets.get_mut::<tcp::Socket>(h);
            let Some(conn) = self.dns_tcp.get_mut(&h) else {
                continue;
            };
            while socket.can_recv() {
                if socket
                    .recv(|b| {
                        conn.rx.extend_from_slice(b);
                        (b.len(), ())
                    })
                    .is_err()
                {
                    break;
                }
            }
            while conn.rx.len() >= 2 {
                let len = usize::from(u16::from_be_bytes([conn.rx[0], conn.rx[1]]));
                if conn.rx.len() < 2 + len {
                    break;
                }
                let msg: Vec<u8> = conn.rx.drain(..2 + len).skip(2).collect();
                conn.last = now;
                match self.dns.handle_query(&msg, forward) {
                    DnsAction::Reply(r) => {
                        conn.out.extend_from_slice(&(r.len() as u16).to_be_bytes());
                        conn.out.extend_from_slice(&r);
                    }
                    DnsAction::Forward(q) => {
                        let token = self.next_id;
                        self.next_id += 1;
                        self.dns_reply_to.insert(token, DnsReplyTo::Tcp(h));
                        conn.pending += 1;
                        let origin = DnsOrigin::Guest {
                            id: q.id,
                            flags: q.flags,
                            qname: q.name.clone(),
                            reply_to: token,
                            limit: usize::from(u16::MAX),
                        };
                        if let Some((f, _)) = &mut self.dns_fwd {
                            f.query(
                                now,
                                &q.name,
                                q.qtype,
                                origin,
                                &mut stream_ids(&mut self.next_id),
                            );
                        }
                    }
                    DnsAction::Drop => {}
                }
            }
        }
    }

    /// Answers out on the guest's DNS over TCP connections; a connection the guest is done with (or
    /// idle) is closed, a closed one forgotten.
    fn write_dns_tcp(&mut self) {
        let now = self.now;
        let mut gone = Vec::new();
        for (h, conn) in &mut self.dns_tcp {
            let socket = self.sockets.get_mut::<tcp::Socket>(*h);
            if !conn.out.is_empty() && socket.can_send() {
                if let Ok(n) = socket.send_slice(&conn.out) {
                    conn.out.drain(..n);
                }
            }
            let done = socket.state() == tcp::State::CloseWait || now >= conn.last + DNS_TCP_IDLE;
            if done && conn.pending == 0 && conn.out.is_empty() {
                socket.close();
            }
            if !socket.is_open() {
                gone.push(*h);
            }
        }
        for h in gone {
            self.dns_tcp.remove(&h);
            self.sockets.remove(h);
            self.dns_reply_to
                .retain(|_, to| !matches!(to, DnsReplyTo::Tcp(x) if *x == h));
        }
    }

    /// The forwarder's relay stream ended (closed, or failed): its queries go again on a new one,
    /// or fail.
    fn dns_stream_ended(&mut self, id: StreamId, error: Option<&EgressError>) -> bool {
        let Some((f, _)) = self.dns_fwd.as_mut().filter(|(f, _)| f.owns(id)) else {
            return false;
        };
        self.dns_tx.retain(|(s, _)| *s != id);
        f.on_closed(self.now, error, &mut stream_ids(&mut self.next_id));
        true
    }

    fn service_flows(&mut self, egress: &mut impl Egress) {
        let keys: Vec<FlowKey> = self.flows.keys().copied().collect();
        for key in keys {
            let flow = self.flows.get_mut(&key).expect("flow exists");
            let mut ctx = Ctx {
                handle: key,
                now: self.now,
                config: &self.config,
                router: &self.router,
                tls: self.tls.as_ref(),
                exchanges: &mut self.exchanges,
                streams: &mut self.streams,
                websockets: &mut self.websockets,
                next_id: &mut self.next_id,
                egress,
            };
            let remove = match key {
                FlowKey::Guest(handle) => {
                    service_flow(flow, self.sockets.get_mut::<tcp::Socket>(handle), &mut ctx)
                }
                FlowKey::Host(id) => {
                    let pipe = self.host_pipes.get_mut(&id).expect("host pipe exists");
                    service_host_flow(flow, id, pipe, &mut self.host_events, &mut ctx)
                }
            };
            if remove {
                let mut flow = self.flows.remove(&key).expect("flow exists");
                flow.marks.mark("removed", self.now);
                log::debug!(
                    "flow {}:{}{}{}: {}",
                    flow.target.host,
                    flow.target.port,
                    if flow.tls.is_some() { " (tls)" } else { "" },
                    if matches!(key, FlowKey::Host(_)) {
                        " (host)"
                    } else {
                        ""
                    },
                    flow.marks.line(flow.created)
                );
                let aborted = flow.abort;
                release_flow(
                    &flow,
                    egress,
                    &mut self.exchanges,
                    &mut self.streams,
                    &mut self.websockets,
                );
                match key {
                    // Keep an aborted socket until its RST has been sent.
                    FlowKey::Guest(handle) if aborted => self.orphans.push(handle),
                    FlowKey::Guest(handle) => {
                        self.sockets.remove(handle);
                    }
                    FlowKey::Host(id) => {
                        self.host_pipes.remove(&id);
                    }
                }
            }
        }
    }
}

/// New stream ids for the forwarder, from the stack's counter.
fn stream_ids(next: &mut u64) -> impl FnMut() -> StreamId + '_ {
    move || {
        *next += 1;
        StreamId(*next - 1)
    }
}

fn udp_socket(port: u16) -> udp::Socket<'static> {
    let mut s = udp::Socket::new(
        udp::PacketBuffer::new(vec![udp::PacketMetadata::EMPTY; 32], vec![0; 32 * 1024]),
        udp::PacketBuffer::new(vec![udp::PacketMetadata::EMPTY; 32], vec![0; 32 * 1024]),
    );
    s.bind(port).expect("bind udp");
    s
}

fn ipv4(bytes: &[u8]) -> Ipv4Addr {
    let mut o = [0u8; 4];
    o.copy_from_slice(&bytes[..4]);
    Ipv4Addr::from(o)
}

fn dhcp_reply(config: &NetConfig, data: &[u8]) -> Option<Vec<u8>> {
    let packet = DhcpPacket::new_checked(data).ok()?;
    let req = DhcpRepr::parse(&packet).ok()?;
    let message_type = match req.message_type {
        DhcpMessageType::Discover => DhcpMessageType::Offer,
        DhcpMessageType::Request => {
            let wanted = req.requested_ip.unwrap_or(req.client_ip);
            if req
                .server_identifier
                .is_some_and(|s| s != config.gateway_ip)
            {
                return None;
            }
            if wanted == config.guest_ip {
                DhcpMessageType::Ack
            } else {
                DhcpMessageType::Nak
            }
        }
        DhcpMessageType::Inform => DhcpMessageType::Ack,
        _ => return None,
    };
    let nak = message_type == DhcpMessageType::Nak;
    let dns = config.gateway_ip.octets();
    let mtu = (config.mtu as u16).to_be_bytes();
    let extra = [
        DhcpOption {
            kind: 6,
            data: &dns,
        },
        DhcpOption {
            kind: 26,
            data: &mtu,
        },
    ];
    let repr = DhcpRepr {
        message_type,
        transaction_id: req.transaction_id,
        secs: 0,
        client_hardware_address: req.client_hardware_address,
        client_ip: Ipv4Addr::UNSPECIFIED,
        your_ip: if nak || req.message_type == DhcpMessageType::Inform {
            Ipv4Addr::UNSPECIFIED
        } else {
            config.guest_ip
        },
        server_ip: config.gateway_ip,
        router: (!nak).then_some(config.gateway_ip),
        subnet_mask: (!nak).then(|| config.subnet_mask()),
        relay_agent_ip: Ipv4Addr::UNSPECIFIED,
        broadcast: req.broadcast,
        requested_ip: None,
        client_identifier: None,
        server_identifier: Some(config.gateway_ip),
        parameter_request_list: None,
        dns_servers: None,
        max_size: None,
        lease_duration: (!nak).then_some(config.lease_secs),
        renew_duration: None,
        rebind_duration: None,
        additional_options: if nak { &[] } else { &extra },
    };
    let mut buf = vec![0; repr.buffer_len()];
    repr.emit(&mut DhcpPacket::new_unchecked(&mut buf)).ok()?;
    Some(buf)
}

struct Ctx<'a, E: Egress> {
    handle: FlowKey,
    now: Instant,
    config: &'a NetConfig,
    router: &'a Router,
    tls: Option<&'a TlsInterceptor>,
    exchanges: &'a mut HashMap<ExchangeId, FlowKey>,
    streams: &'a mut HashMap<StreamId, FlowKey>,
    websockets: &'a mut HashMap<WebSocketId, FlowKey>,
    next_id: &'a mut u64,
    egress: &'a mut E,
}

impl<E: Egress> Ctx<'_, E> {
    fn id(&mut self) -> u64 {
        let id = *self.next_id;
        *self.next_id += 1;
        id
    }
}

/// Drive one connection. Returns true when it is finished and can be removed.
fn service_flow<E: Egress>(
    flow: &mut Flow,
    socket: &mut tcp::Socket,
    ctx: &mut Ctx<'_, E>,
) -> bool {
    match socket.state() {
        tcp::State::Listen | tcp::State::SynReceived => {
            return ctx.now - flow.created > HANDSHAKE_TIMEOUT;
        }
        tcp::State::Closed | tcp::State::TimeWait => return true,
        _ => {}
    }
    if flow.accepted_at.is_none() {
        flow.accepted_at = Some(ctx.now);
        flow.marks.mark("accepted", ctx.now);
        if let Some(remote) = socket.remote_endpoint() {
            flow.tuple.0 = remote;
        }
    }

    drive(flow, socket, ctx)
}

/// One turn of two joined host connections: what one sent goes to the other within its window, FIN
/// and reset pass across. False when both are over (or one was reset).
fn join_pipes(
    (a, pa): (HostConnId, &mut HostPipe),
    (b, pb): (HostConnId, &mut HostPipe),
    events: &mut Vec<HostEvent>,
) -> bool {
    fn step(
        x: &mut HostPipe,
        to: HostConnId,
        y: &mut HostPipe,
        events: &mut Vec<HostEvent>,
    ) -> bool {
        if x.aborted {
            if !y.aborted && !y.closed {
                events.push(HostEvent::Reset(to, "connection reset".into()));
            }
            return false;
        }
        let mut io = HostIo {
            id: to,
            pipe: y,
            events,
        };
        if !x.inbox.is_empty() && io.may_send() {
            let (s1, s2) = x.inbox.as_slices();
            let mut n = io.send(s1);
            if n == s1.len() && !s2.is_empty() {
                n += io.send(s2);
            }
            x.inbox.drain(..n);
        }
        if x.eof_in && x.inbox.is_empty() && !io.pipe.sent_end {
            io.close();
        }
        true
    }
    if !step(pa, b, pb, events) || !step(pb, a, pa, events) {
        return false;
    }
    let done = |p: &HostPipe| p.inbox.is_empty() && p.eof_in && (p.sent_end || p.closed);
    !(done(pa) && done(pb))
}

/// A host connection that never got through: reset, and gone.
fn refuse(
    pipes: &mut HashMap<HostConnId, HostPipe>,
    events: &mut Vec<HostEvent>,
    conn: HostConnId,
) {
    if let Some(p) = pipes.remove(&conn) {
        if !p.aborted && !p.closed {
            events.push(HostEvent::Reset(conn, "connection refused".into()));
        }
    }
}

/// Drive a host connection. Returns true when it is finished and can be removed.
fn service_host_flow<E: Egress>(
    flow: &mut Flow,
    id: HostConnId,
    pipe: &mut HostPipe,
    events: &mut Vec<HostEvent>,
    ctx: &mut Ctx<'_, E>,
) -> bool {
    if pipe.aborted {
        flow.finish();
        return true;
    }
    let mut io = HostIo { id, pipe, events };
    if drive(flow, &mut io, ctx) {
        return true;
    }
    // Both sides closed and everything delivered.
    flow.closed && io.eof()
}

/// Move bytes between a connection and its flow, and advance the flow. Returns true when the
/// connection was aborted.
fn drive<E: Egress>(flow: &mut Flow, io: &mut impl FlowIo, ctx: &mut Ctx<'_, E>) -> bool {
    // Read from the peer.
    let room = REQUEST_HIGH_WATER.saturating_sub(flow.inbuf.len() + flow.raw_in.len());
    if room > 0 {
        let dst = if flow.tls.is_some() {
            &mut flow.raw_in
        } else {
            &mut flow.inbuf
        };
        io.recv(dst, room);
    }
    let raw_eof = io.eof();
    if !flow.inbuf.is_empty() || !flow.raw_in.is_empty() {
        flow.marks.mark("first-byte", ctx.now);
    }
    if flow.tls.is_some() {
        tls_decrypt(flow);
    }
    if raw_eof {
        flow.guest_eof = true;
        flow.marks.mark("guest-fin", ctx.now);
    }

    if !flow.closed && !flow.abort {
        advance(flow, ctx);
        // The connection may have switched to TLS interception: decrypt what was sniffed.
        if flow.tls.is_some() && !flow.raw_in.is_empty() {
            tls_decrypt(flow);
            if !flow.abort {
                advance(flow, ctx);
            }
        }
    }
    if flow.tls.is_some() {
        tls_encrypt(flow);
        if flow.tls.as_ref().is_some_and(|t| !t.is_handshaking()) {
            flow.marks.mark("handshake-done", ctx.now);
        }
        if flow.close_notify_sent {
            flow.marks.mark("close-notify", ctx.now);
        }
    }
    if flow.guest_eof {
        flow.marks.mark("guest-eof", ctx.now);
    }

    // Write to the guest.
    let pending = if flow.tls.is_some() {
        &mut flow.raw_out
    } else {
        &mut flow.out
    };
    if !pending.is_empty() && io.may_send() {
        let n = io.send(pending);
        pending.drain(..n);
    }
    if flow.abort {
        io.abort(flow.refusal.as_deref());
        flow.finish();
        return true;
    }
    if flow.close_when_flushed && flow.pending_out() == 0 && !flow.closed {
        io.close();
        flow.closed = true;
        flow.marks.mark("fin", ctx.now);
    }
    false
}

/// Feed TLS records from the guest to rustls and collect the plaintext.
fn tls_decrypt(flow: &mut Flow) {
    let Some(tls) = flow.tls.as_mut() else {
        return;
    };
    let mut input = &flow.raw_in[..];
    let mut failed = false;
    while !input.is_empty() {
        match tls.read_tls(&mut input) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        if let Err(e) = tls.process_new_packets() {
            log::warn!(
                "tls {}:{}: {e} (does the guest trust the pod CA?)",
                flow.target.host,
                flow.target.port
            );
            failed = true;
            break;
        }
        let mut buf = [0u8; 16 * 1024];
        loop {
            match tls.reader().read(&mut buf) {
                Ok(0) => {
                    // close_notify from the guest.
                    flow.guest_eof = true;
                    break;
                }
                Ok(n) => flow.inbuf.extend_from_slice(&buf[..n]),
                Err(_) => break,
            }
        }
    }
    let used = flow.raw_in.len() - input.len();
    flow.raw_in.drain(..used);
    if failed {
        // Send the alert rustls queued, then close.
        flow.raw_in.clear();
        flow.inbuf.clear();
        flow.out.clear();
        flow.finish();
        flow.close_when_flushed = true;
        flow.close_notify_sent = true;
    }
}

/// Encrypt pending plaintext (and close_notify) into `raw_out`.
fn tls_encrypt(flow: &mut Flow) {
    let Some(tls) = flow.tls.as_mut() else {
        return;
    };
    if !flow.out.is_empty() && tls.writer().write_all(&flow.out).is_ok() {
        flow.out.clear();
    }
    if flow.close_when_flushed && flow.out.is_empty() && !flow.close_notify_sent {
        tls.send_close_notify();
        flow.close_notify_sent = true;
    }
    while tls.wants_write() {
        if tls.write_tls(&mut flow.raw_out).is_err() {
            break;
        }
    }
}

/// Release egress resources of a removed connection.
fn release_flow(
    flow: &Flow,
    egress: &mut impl Egress,
    exchanges: &mut HashMap<ExchangeId, FlowKey>,
    streams: &mut HashMap<StreamId, FlowKey>,
    websockets: &mut HashMap<WebSocketId, FlowKey>,
) {
    release_kind(&flow.kind, egress, exchanges, streams, websockets);
    if let Some(kind) = &flow.retired {
        release_kind(kind, egress, exchanges, streams, websockets);
    }
}

fn release_kind(
    kind: &FlowKind,
    egress: &mut impl Egress,
    exchanges: &mut HashMap<ExchangeId, FlowKey>,
    streams: &mut HashMap<StreamId, FlowKey>,
    websockets: &mut HashMap<WebSocketId, FlowKey>,
) {
    match kind {
        FlowKind::Http(conn) => {
            if let Some(ex) = &conn.exchange {
                if exchanges.remove(&ex.id).is_some() {
                    egress.http_cancel(ex.id);
                }
            }
        }
        FlowKind::Stream(s) => {
            if streams.remove(&s.id).is_some() && !s.sent_close {
                egress.stream_close(s.id);
            }
        }
        FlowKind::WebSocket(w) => {
            if websockets.remove(&w.id).is_some() && !w.upstream_done {
                egress.ws_close(w.id, None, "");
            }
        }
        FlowKind::Sniff | FlowKind::Done => {}
    }
}

/// Ports of protocols where the server speaks first (FTP, SSH, SMTP, POP3, IMAP, MySQL, VNC):
/// there is nothing to sniff (an SSH client may wait for the server's banner), so they go to
/// their TCP route at once (reset when it is denied).
const SERVER_FIRST_PORTS: &[u16] = &[21, 22, 25, 110, 143, 587, 3306, 5900];

/// Ports where the client always speaks first with a TLS ClientHello.
const TLS_PORTS: &[u16] = &[443, 465, 853, 993, 995, 8443];

/// How long a new connection may stay silent before it is classified as raw TCP. Emulated
/// clients can take seconds to send their first bytes (a TLS ClientHello waits for key
/// generation, more so on slow phones or with several pods running), so wherever the client is
/// known to speak first, or raw TCP to the target is denied anyway, the stack waits for the first
/// byte (up to `sniff_wait_ms`) instead of resetting. Only connections that a relay could carry
/// as raw TCP give up after `sniff_timeout_ms` (server-first protocols on unlisted ports).
fn sniff_limit(flow: &Flow, config: &NetConfig, router: &Router) -> Duration {
    let port = flow.target.port;
    let tcp = if flow.unknown_fake_ip {
        Route::Deny
    } else {
        router.route(&flow.target, Protocol::Tcp)
    };
    let ms = if SERVER_FIRST_PORTS.contains(&port) {
        0
    } else if TLS_PORTS.contains(&port) || tcp == Route::Deny || tcp.is_http_level() {
        config.sniff_wait_ms
    } else {
        config.sniff_timeout_ms
    };
    Duration::from_millis(ms)
}

fn advance<E: Egress>(flow: &mut Flow, ctx: &mut Ctx<'_, E>) {
    if let FlowKind::Sniff = flow.kind {
        let limit = sniff_limit(flow, ctx.config, ctx.router);
        let timed_out = flow.accepted_at.is_some_and(|t| ctx.now - t >= limit);
        let sniffed = match sniff(&flow.inbuf) {
            Some(s) => s,
            None if flow.guest_eof && flow.inbuf.is_empty() => {
                flow.close_when_flushed = true;
                flow.finish();
                return;
            }
            None if timed_out || flow.guest_eof => Sniffed::Other,
            None => return,
        };
        if flow.plaintext_tls {
            enter_plaintext_tls(flow, sniffed, ctx);
        } else {
            enter(flow, sniffed, ctx);
        }
    }
    match &mut flow.kind {
        FlowKind::Http(_) => advance_http(flow, ctx),
        FlowKind::Stream(_) => advance_stream(flow, ctx),
        FlowKind::WebSocket(_) => advance_ws(flow, ctx),
        FlowKind::Sniff | FlowKind::Done => {}
    }
}

fn enter<E: Egress>(flow: &mut Flow, sniffed: Sniffed, ctx: &mut Ctx<'_, E>) {
    match sniffed {
        Sniffed::Http => {
            let route = ctx.router.route(&flow.target, Protocol::Http);
            if matches!(route, Route::Relay(_)) {
                open_stream(flow, route, ctx);
            } else {
                flow.kind = FlowKind::Http(HttpConn {
                    scheme: "http",
                    route: None,
                    exchange: None,
                    closing: false,
                });
            }
        }
        Sniffed::Tls(sni) => {
            flow.marks.mark("client-hello", ctx.now);
            let has_sni = sni.is_some();
            if let Some(name) = sni {
                flow.target.host = name;
                flow.unknown_fake_ip = false;
            }
            let route = ctx.router.route(&flow.target, Protocol::Tls);
            if !route.is_http_level() {
                open_stream(flow, route, ctx);
                return;
            }
            let Some(tls) = ctx.tls else {
                log::warn!(
                    "tls to {}:{}: interception disabled, connection reset",
                    flow.target.host,
                    flow.target.port
                );
                flow.abort = true;
                return;
            };
            match tls.accept(has_sni, &flow.target.host) {
                Ok(conn) => {
                    flow.tls = Some(Box::new(conn));
                    // Everything read so far is the ClientHello: hand it to rustls.
                    flow.raw_in = std::mem::take(&mut flow.inbuf);
                    flow.kind = FlowKind::Http(HttpConn {
                        scheme: "https",
                        route: Some(route),
                        exchange: None,
                        closing: false,
                    });
                }
                Err(e) => {
                    log::warn!("tls: {e}");
                    flow.abort = true;
                }
            }
        }
        Sniffed::Other => {
            let route = ctx.router.route(&flow.target, Protocol::Tcp);
            open_stream(flow, route, ctx);
        }
    }
}

/// A host connection's plaintext of TLS: HTTP goes to the TLS route as intercepted HTTPS does;
/// anything else would need real TLS upstream, which host mode does not do.
fn enter_plaintext_tls<E: Egress>(flow: &mut Flow, sniffed: Sniffed, ctx: &mut Ctx<'_, E>) {
    let route = ctx.router.route(&flow.target, Protocol::Tls);
    let refuse = |flow: &mut Flow, why: &str| {
        log::debug!(
            "host tls to {}:{}: {why}",
            flow.target.host,
            flow.target.port
        );
        flow.refusal = Some(why.into());
        flow.abort = true;
    };
    if !matches!(sniffed, Sniffed::Http) {
        return refuse(
            flow,
            "unsupported: TLS that does not carry HTTP needs regular node",
        );
    }
    if route == Route::Deny {
        return refuse(flow, "denied by the network policy");
    }
    if !route.is_http_level() {
        return refuse(flow, "unsupported: TLS through a relay needs regular node");
    }
    flow.kind = FlowKind::Http(HttpConn {
        scheme: "https",
        route: Some(route),
        exchange: None,
        closing: false,
    });
}

fn open_stream<E: Egress>(flow: &mut Flow, route: Route, ctx: &mut Ctx<'_, E>) {
    if route == Route::Deny || route.is_http_level() {
        log::debug!("tcp to {}:{} denied", flow.target.host, flow.target.port);
        flow.refusal = Some(if route == Route::Deny {
            "denied by the network policy".into()
        } else {
            "no route for raw TCP (configure a relay)".into()
        });
        flow.abort = true;
        return;
    }
    if flow.unknown_fake_ip {
        // A fake IP we never handed out (or forgot): there is no name to give the relay.
        log::warn!(
            "tcp to {}:{}: unknown fake IP, connection reset",
            flow.target.host,
            flow.target.port
        );
        flow.refusal = Some("unknown fake IP".into());
        flow.abort = true;
        return;
    }
    let id = StreamId(ctx.id());
    if !ctx.egress.stream_open(id, &route, &flow.target) {
        flow.abort = true;
        return;
    }
    ctx.streams.insert(id, ctx.handle);
    flow.kind = FlowKind::Stream(StreamConn {
        id,
        sent_close: false,
    });
}

fn advance_stream<E: Egress>(flow: &mut Flow, ctx: &mut Ctx<'_, E>) {
    let FlowKind::Stream(s) = &mut flow.kind else {
        return;
    };
    if !flow.inbuf.is_empty() {
        let n = ctx
            .egress
            .stream_send(s.id, &flow.inbuf)
            .min(flow.inbuf.len());
        flow.inbuf.drain(..n);
    }
    if flow.guest_eof && flow.inbuf.is_empty() && !s.sent_close {
        ctx.egress.stream_close(s.id);
        s.sent_close = true;
    }
}

fn advance_ws<E: Egress>(flow: &mut Flow, ctx: &mut Ctx<'_, E>) {
    let FlowKind::WebSocket(w) = &mut flow.kind else {
        return;
    };
    if w.opened && !w.guest_closed {
        let mut events = Vec::new();
        let result = w.decoder.decode(&flow.inbuf, &mut events);
        for ev in events {
            match ev {
                WsEvent::Message(m) => {
                    if !w.upstream_done {
                        ctx.egress.ws_send(w.id, &m);
                    }
                }
                WsEvent::Ping(p) => ws::encode_frame(0xA, &p, &mut flow.out),
                WsEvent::Pong => {}
                WsEvent::Close(code, reason) => {
                    w.guest_closed = true;
                    if w.close_sent {
                        // Reply to our close: done.
                        flow.close_when_flushed = true;
                    } else if !w.upstream_done {
                        ctx.egress.ws_close(w.id, code, &reason);
                        w.upstream_done = true;
                        // Answer right away; the upstream close completes on its own.
                        ws::encode_close(code, "", &mut flow.out);
                        w.close_sent = true;
                        flow.close_when_flushed = true;
                    } else {
                        flow.close_when_flushed = true;
                    }
                }
            }
        }
        match result {
            Ok(n) => {
                flow.inbuf.drain(..n);
            }
            Err(v) => {
                log::debug!("websocket {:?}: guest protocol error: {}", w.id, v.1);
                if !w.close_sent {
                    ws::encode_close(Some(v.0), v.1, &mut flow.out);
                    w.close_sent = true;
                }
                if !w.upstream_done {
                    ctx.egress.ws_close(w.id, Some(1000), v.1);
                    w.upstream_done = true;
                }
                flow.inbuf.clear();
                flow.close_when_flushed = true;
            }
        }
    }
    if flow.guest_eof {
        if !w.upstream_done {
            ctx.egress.ws_close(w.id, None, "");
            w.upstream_done = true;
        }
        flow.close_when_flushed = true;
    }
}

fn start_websocket<E: Egress>(flow: &mut Flow, head: RequestHead, ctx: &mut Ctx<'_, E>) {
    let FlowKind::Http(conn) = &mut flow.kind else {
        return;
    };
    let scheme = if conn.scheme == "https" { "wss" } else { "ws" };
    let default_port = if conn.scheme == "https" { 443 } else { 80 };
    let fail = |flow: &mut Flow, status: u16, kind: &str, msg: &str| {
        flow.out
            .extend_from_slice(&error_response(status, kind, msg, false));
        flow.inbuf.clear();
        flow.close_when_flushed = true;
        flow.finish();
    };
    let Some(key) = headers::get(&head.headers, "sec-websocket-key").map(str::to_string) else {
        return fail(flow, 400, "protocol", "missing Sec-WebSocket-Key");
    };
    let authority = headers::get(&head.headers, "host")
        .map(str::to_string)
        .unwrap_or_else(|| flow.target.host.clone());
    let target = target_of_authority(&authority, default_port);
    let url = format!("{scheme}://{authority}{}", head.target);
    let route = ctx.router.route(&target, Protocol::WebSocket);
    if route == Route::Deny {
        let msg = format!("{}:{} blocked by egress policy", target.host, target.port);
        return fail(flow, 502, EgressErrorKind::Denied.as_str(), &msg);
    }
    let protocols: Vec<String> = head
        .headers
        .iter()
        .filter(|(n, _)| n.eq_ignore_ascii_case("sec-websocket-protocol"))
        .flat_map(|(_, v)| v.split(','))
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty())
        .collect();
    let req_headers: Vec<(String, String)> = head
        .headers
        .into_iter()
        .filter(|(n, _)| {
            let n = n.to_ascii_lowercase();
            !is_hop_by_hop(&n) && n != "host" && !n.starts_with("sec-websocket-")
        })
        .collect();
    let id = WebSocketId(ctx.id());
    let request = WebSocketRequest {
        url,
        protocols,
        headers: req_headers,
    };
    if !ctx.egress.ws_open(id, &route, request) {
        return fail(
            flow,
            501,
            EgressErrorKind::Unsupported.as_str(),
            "websocket egress not available",
        );
    }
    ctx.websockets.insert(id, ctx.handle);
    flow.kind = FlowKind::WebSocket(WsConn {
        id,
        key,
        opened: false,
        decoder: FrameDecoder::default(),
        guest_closed: false,
        close_sent: false,
        upstream_done: false,
    });
}

fn advance_http<E: Egress>(flow: &mut Flow, ctx: &mut Ctx<'_, E>) {
    loop {
        let FlowKind::Http(conn) = &mut flow.kind else {
            return;
        };
        match &mut conn.exchange {
            None => {
                if conn.closing {
                    return;
                }
                if flow.inbuf.is_empty() {
                    if flow.guest_eof {
                        conn.closing = true;
                        flow.close_when_flushed = true;
                    }
                    return;
                }
                match http::parse_request(&flow.inbuf) {
                    Ok(None) => {
                        if flow.guest_eof {
                            conn.closing = true;
                            flow.close_when_flushed = true;
                        }
                        return;
                    }
                    Err(e) => {
                        let (status, msg) = match e {
                            ParseError::TooLarge => (431, "request head too large"),
                            ParseError::Invalid(m) => (400, m),
                        };
                        flow.out
                            .extend_from_slice(&error_response(status, "protocol", msg, false));
                        flow.inbuf.clear();
                        conn.closing = true;
                        flow.close_when_flushed = true;
                        return;
                    }
                    Ok(Some((head, n))) => {
                        flow.inbuf.drain(..n);
                        flow.marks.mark("request", ctx.now);
                        start_exchange(flow, head, ctx);
                    }
                }
            }
            Some(ex) => {
                if !ex.upload_done {
                    let mut chunk = Vec::new();
                    match ex.body.feed(&flow.inbuf, &mut chunk) {
                        Ok(n) => {
                            flow.inbuf.drain(..n);
                        }
                        Err(_) => {
                            flow.abort = true;
                            return;
                        }
                    }
                    if !chunk.is_empty() {
                        ctx.egress.http_body(ex.id, &chunk);
                    }
                    if ex.body.is_done() {
                        ex.upload_done = true;
                        ctx.egress.http_body_end(ex.id);
                    } else if flow.guest_eof {
                        // Truncated upload: give up on this exchange.
                        flow.abort = true;
                        return;
                    }
                }
                if flow.guest_eof {
                    ex.keep_alive = false;
                }
                if !ex.finished {
                    return;
                }
                let keep_alive = ex.keep_alive;
                conn.exchange = None;
                if !keep_alive {
                    conn.closing = true;
                    flow.close_when_flushed = true;
                    return;
                }
            }
        }
    }
}

fn start_exchange<E: Egress>(flow: &mut Flow, head: RequestHead, ctx: &mut Ctx<'_, E>) {
    let FlowKind::Http(conn) = &mut flow.kind else {
        return;
    };
    let reject = |flow_out: &mut Vec<u8>, status: u16, kind: &str, msg: &str| {
        flow_out.extend_from_slice(&error_response(status, kind, msg, false));
    };

    let is_websocket = head.method.eq_ignore_ascii_case("GET")
        && headers::has_token(&head.headers, "connection", "upgrade")
        && headers::has_token(&head.headers, "upgrade", "websocket");
    if is_websocket {
        return start_websocket(flow, head, ctx);
    }
    // Other upgrades (h2c) are optional for a server: the request proceeds as plain HTTP/1.1
    // because Upgrade is hop-by-hop and is not forwarded.
    if head.method.eq_ignore_ascii_case("CONNECT") {
        reject(
            &mut flow.out,
            501,
            "unsupported",
            "CONNECT is not supported (the proxy is transparent)",
        );
        conn.closing = true;
        flow.close_when_flushed = true;
        flow.inbuf.clear();
        return;
    }

    // Absolute-form targets (explicit proxy use) carry the URL; otherwise use Host.
    let (url, target) = if head.target.starts_with("http://") || head.target.starts_with("https://")
    {
        let t = target_of_url(&head.target).unwrap_or_else(|| flow.target.clone());
        (head.target.clone(), t)
    } else {
        let default_port = if conn.scheme == "https" { 443 } else { 80 };
        let authority = headers::get(&head.headers, "host")
            .map(str::to_string)
            .unwrap_or_else(|| {
                if flow.target.port == default_port {
                    flow.target.host.clone()
                } else {
                    format!("{}:{}", flow.target.host, flow.target.port)
                }
            });
        let target = target_of_authority(&authority, default_port);
        (
            format!("{}://{}{}", conn.scheme, authority, head.target),
            target,
        )
    };

    let route = conn
        .route
        .clone()
        .unwrap_or_else(|| ctx.router.route(&target, Protocol::Http));
    let id = ExchangeId(ctx.id());
    let mut ex = Exchange {
        id,
        method: head.method.clone(),
        minor: head.minor_version,
        keep_alive: head.keep_alive,
        body: BodyDecoder::new(head.framing),
        upload_done: head.framing == Framing::None,
        framing: None,
        finished: false,
    };

    if !route.is_http_level() {
        // Denied, or a raw relay route that cannot carry a single request.
        let msg = format!("{}:{} blocked by egress policy", target.host, target.port);
        flow.out.extend_from_slice(&error_response(
            502,
            EgressErrorKind::Denied.as_str(),
            &msg,
            false,
        ));
        ex.keep_alive = false;
        ex.finished = true;
        ex.upload_done = true;
        // Discard the rest of this connection's input.
        flow.inbuf.clear();
        conn.exchange = Some(ex);
        return;
    }

    let nominated: Vec<String> = head
        .headers
        .iter()
        .filter(|(n, _)| n.eq_ignore_ascii_case("connection"))
        .flat_map(|(_, v)| v.split(',').map(|t| t.trim().to_ascii_lowercase()))
        .collect();
    let req_headers: Vec<(String, String)> = head
        .headers
        .into_iter()
        .filter(|(n, _)| {
            !is_hop_by_hop(n)
                && !n.eq_ignore_ascii_case("host")
                && !n.eq_ignore_ascii_case("expect")
                && !n.eq_ignore_ascii_case("content-length")
                && !nominated.contains(&n.to_ascii_lowercase())
        })
        .collect();
    let body = match head.framing {
        Framing::None => RequestBody::Empty,
        Framing::Length(n) => RequestBody::Length(n),
        Framing::Chunked => RequestBody::Streaming,
    };
    if head.expect_continue && body != RequestBody::Empty {
        flow.out.extend_from_slice(b"HTTP/1.1 100 Continue\r\n\r\n");
    }
    ctx.exchanges.insert(id, ctx.handle);
    ctx.egress.http_start(
        id,
        &route,
        HttpRequest {
            method: head.method,
            url,
            headers: req_headers,
            body,
        },
    );
    if ex.upload_done {
        ctx.egress.http_body_end(id);
    }
    conn.exchange = Some(ex);
}

fn target_of_authority(authority: &str, default_port: u16) -> Target {
    // [v6]:port is not expected (IPv4-only stack) but keep it intact.
    match authority.rsplit_once(':') {
        Some((h, p)) if !h.contains(']') || h.ends_with(']') => match p.parse() {
            Ok(port) => Target {
                host: h.to_ascii_lowercase(),
                port,
            },
            Err(_) => Target {
                host: authority.to_ascii_lowercase(),
                port: default_port,
            },
        },
        _ => Target {
            host: authority.to_ascii_lowercase(),
            port: default_port,
        },
    }
}

fn target_of_url(url: &str) -> Option<Target> {
    let (scheme, rest) = url.split_once("://")?;
    let authority = rest.split(['/', '?', '#']).next()?;
    let authority = authority.rsplit('@').next()?;
    Some(target_of_authority(
        authority,
        if scheme.eq_ignore_ascii_case("https") {
            443
        } else {
            80
        },
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn authority_parsing() {
        assert_eq!(
            target_of_authority("Example.com:8080", 80),
            Target {
                host: "example.com".into(),
                port: 8080
            }
        );
        assert_eq!(target_of_authority("a.b", 443).port, 443);
        let t = target_of_url("http://u:p@x.org:81/path?q").unwrap();
        assert_eq!((t.host.as_str(), t.port), ("x.org", 81));
    }
}
