//! The net Worker's wasm module (`packages/net-worker`): one [`NetPod`] per guest NIC, wiring
//! webpod-net's `NetStack` (gateway, DNS, transparent HTTP(S) proxy, TLS interception) to the
//! browser egress (`fetch`, `WebSocket`, CORS proxy, relays) and to page-initiated connections
//! (`InboundBridge`). The Worker moves Ethernet frames between the engine's rings and
//! [`NetPod::push`] / [`NetPod::take`] and calls [`NetPod::poll`].

#[cfg(target_arch = "wasm32")]
mod logger;
#[cfg(target_arch = "wasm32")]
mod pod;

#[cfg(target_arch = "wasm32")]
pub use logger::set_logger;
#[cfg(target_arch = "wasm32")]
pub use pod::NetPod;
