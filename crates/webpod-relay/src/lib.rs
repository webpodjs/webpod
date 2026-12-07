//! Self-hosted full-featured relay (TCP / UDP / inbound port forwarding).
//!
//! Speaks webpod relay protocol v1 (docs/design/relay-protocol.md) over plain WebSocket; put it behind a
//! TLS-terminating reverse proxy (`wss://`). Every session authenticates with a JWT in its first
//! frame; every destination passes the SSRF policy after DNS resolution; streams have per-direction
//! credit, sessions have stream, rate and byte limits, and each stream ends with an audit line.

pub mod auth;
mod session;

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::net::TcpListener;
use webpod_relay_proto::policy::Policy;

pub use auth::{Claims, Verifier, sign_hs256};

/// Relay configuration.
pub struct Config {
    pub verifier: Verifier,
    /// Longest accepted token lifetime (`exp - now`), seconds.
    pub max_token_lifetime: u64,
    /// Operator destination policy; token `allow` claims narrow it further.
    pub policy: Policy,
    /// Initial per-stream window, both directions.
    pub window: u32,
    /// Max concurrent streams per session (tokens may lower it).
    pub max_streams: u16,
    /// Max concurrent streams per tenant across sessions.
    pub max_streams_per_tenant: usize,
    pub udp: bool,
    pub connect_timeout: Duration,
    pub tcp_idle_timeout: Duration,
    pub udp_idle_timeout: Duration,
    pub hello_timeout: Duration,
    /// Send PING after this much silence; close after three times as long.
    pub heartbeat: Duration,
    /// Receives one JSON line per finished stream.
    pub audit: Arc<dyn Fn(&str) + Send + Sync>,
}

impl Config {
    pub fn new(verifier: Verifier) -> Self {
        Self {
            verifier,
            max_token_lifetime: 3600,
            policy: Policy::default(),
            window: webpod_relay_proto::DEFAULT_WINDOW,
            max_streams: 256,
            max_streams_per_tenant: 1024,
            udp: true,
            connect_timeout: Duration::from_secs(10),
            tcp_idle_timeout: Duration::from_secs(300),
            udp_idle_timeout: Duration::from_secs(60),
            hello_timeout: Duration::from_secs(10),
            heartbeat: Duration::from_secs(20),
            audit: Arc::new(|line| println!("{line}")),
        }
    }
}

pub(crate) struct Shared {
    pub(crate) config: Config,
    /// Open streams per tenant.
    pub(crate) tenants: Mutex<HashMap<String, usize>>,
}

/// Accept WebSocket sessions on `listener` until the task is dropped.
pub async fn serve(listener: TcpListener, config: Config) -> std::io::Result<()> {
    let shared = Arc::new(Shared {
        config,
        tenants: Mutex::new(HashMap::new()),
    });
    loop {
        let (tcp, peer) = listener.accept().await?;
        let shared = shared.clone();
        tokio::spawn(async move {
            if let Err(e) = session::run(tcp, peer, shared).await {
                eprintln!("webpod-relay: session {peer}: {e}");
            }
        });
    }
}

/// Bind and serve (convenience for the binary and tests).
pub async fn bind(
    addr: SocketAddr,
    config: Config,
) -> std::io::Result<(SocketAddr, tokio::task::JoinHandle<std::io::Result<()>>)> {
    let listener = TcpListener::bind(addr).await?;
    let local = listener.local_addr()?;
    Ok((local, tokio::spawn(serve(listener, config))))
}
