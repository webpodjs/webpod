//! Browser-side network stack: smoltcp, DNS (fake-IP / DoH), transparent HTTP(S) proxy, egress routing (fetch / WebSocket / CORS proxy / relay).
//!
//! [`NetStack`] is the guest's default gateway. It speaks Ethernet with the guest through a
//! [`FramePort`], answers ARP / DHCP / DNS / ICMP echo, and terminates every TCP connection
//! (whatever its destination IP). Each connection is sniffed and then either proxied at the
//! HTTP level or forwarded as a raw stream, as decided by the [`Router`]; guest UDP with a relay
//! route is forwarded datagram by datagram. All upstream I/O is
//! delegated to the host through the [`Egress`] trait, so the crate has no I/O of its own and
//! builds for `wasm32-unknown-unknown`.

pub mod config;
pub mod dns;
pub mod dns_forward;
pub mod egress;
pub mod headers;
pub mod http;
pub mod inbound;
mod lan;
pub mod router;
pub mod sniff;
mod stack;
pub mod tls;
mod udp;
#[cfg(target_arch = "wasm32")]
pub mod web;
pub mod ws;

pub use config::NetConfig;
pub use egress::{
    Egress, EgressError, EgressErrorKind, ExchangeId, HttpRequest, HttpResponseHead, RequestBody,
    StreamId, Target, WebSocketId, WebSocketRequest,
};
pub use router::{HostMatch, Protocol, Route, Router, Rule, SIMPLE_FETCH_HOSTS};
pub use stack::{
    FramePort, HOST_WINDOW, HostConnId, HostEvent, InboundEvent, InboundId, NetStack, NetStats,
    QueuePort, RESPONSE_HIGH_WATER,
};
pub use ws::WsMessage;
