//! One relay session: a WebSocket carrying many streams.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use futures_util::{SinkExt, StreamExt};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpStream, UdpSocket};
use tokio::sync::{Notify, mpsc};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use webpod_relay_proto::policy::{AllowRule, Denial, Policy};
use webpod_relay_proto::{
    Code, FEATURE_UDP, Frame, MAX_DATA, MAX_DATAGRAM, Proto, SUBPROTOCOL, VERSION,
};

use crate::Shared;
use crate::auth::{self, Claims};

type Error = Box<dyn std::error::Error + Send + Sync>;

/// Largest WebSocket message a client may send. The largest frames are HELLO (6 + 4 + a token of at
/// most 64 KiB) and DATA (6 + MAX_DATA); tungstenite's default (64 MiB) would let unauthenticated
/// connections make the relay buffer that much each.
const MAX_MESSAGE: usize = 128 * 1024;

/// Relay -> client credit for one stream.
struct Credit {
    avail: AtomicU64,
    notify: Notify,
}

impl Credit {
    fn add(&self, n: u64) {
        self.avail.fetch_add(n, Ordering::AcqRel);
        self.notify.notify_one();
    }
    async fn wait(&self) -> u64 {
        loop {
            let n = self.avail.load(Ordering::Acquire);
            if n > 0 {
                return n;
            }
            self.notify.notified().await;
        }
    }
    fn take(&self, n: u64) {
        self.avail.fetch_sub(n, Ordering::AcqRel);
    }
}

/// Byte rate limit shared by a session's streams (token bucket).
struct Rate {
    bps: Option<u64>,
    state: std::sync::Mutex<(f64, Instant)>,
    budget: Option<u64>,
    used: AtomicU64,
}

impl Rate {
    /// Account for `n` bytes; sleeps to respect the rate. Returns false once the budget is spent.
    async fn spend(&self, n: u64) -> bool {
        let used = self.used.fetch_add(n, Ordering::AcqRel) + n;
        if self.budget.is_some_and(|b| used > b) {
            return false;
        }
        let Some(bps) = self.bps else {
            return true;
        };
        let wait = {
            let mut s = self.state.lock().expect("rate lock");
            let now = Instant::now();
            let elapsed = now.duration_since(s.1).as_secs_f64();
            s.0 = (s.0 + elapsed * bps as f64).min(bps as f64);
            s.1 = now;
            s.0 -= n as f64;
            if s.0 < 0.0 {
                Duration::from_secs_f64(-s.0 / bps as f64)
            } else {
                Duration::ZERO
            }
        };
        if !wait.is_zero() {
            tokio::time::sleep(wait).await;
        }
        true
    }
}

enum Up {
    Data(Vec<u8>),
    Fin,
}

struct StreamCtl {
    tx: mpsc::UnboundedSender<Up>,
    credit: Arc<Credit>,
    /// Client -> relay bytes not yet acknowledged with WINDOW.
    unacked: Arc<AtomicU64>,
    /// Set once the stream's tenant slot is given back: by its task when it ends, or by the
    /// session when it resets or aborts it, whichever comes first.
    released: Arc<AtomicBool>,
    task: JoinHandle<()>,
}

struct Ctx {
    shared: Arc<Shared>,
    out: mpsc::Sender<Vec<u8>>,
    claims: Claims,
    session: String,
    policy: Policy,
    rate: Arc<Rate>,
    window: u32,
    done: mpsc::UnboundedSender<u32>,
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn session_id() -> String {
    let mut b = [0u8; 8];
    let _ = ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut b);
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// Echo our subprotocol when offered (the signature is tungstenite's handshake callback).
#[allow(clippy::result_large_err)]
fn negotiate(req: &Request, mut resp: Response) -> Result<Response, ErrorResponse> {
    let offered = req
        .headers()
        .get_all("sec-websocket-protocol")
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .any(|p| p.trim() == SUBPROTOCOL);
    if offered {
        resp.headers_mut().insert(
            "sec-websocket-protocol",
            HeaderValue::from_static(SUBPROTOCOL),
        );
    }
    Ok(resp)
}

pub(crate) async fn run(
    tcp: TcpStream,
    peer: SocketAddr,
    shared: Arc<Shared>,
) -> Result<(), Error> {
    tcp.set_nodelay(true)?;
    let config = &shared.config;
    let ws_config = WebSocketConfig::default()
        .max_message_size(Some(MAX_MESSAGE))
        .max_frame_size(Some(MAX_MESSAGE));
    let ws = tokio::time::timeout(
        config.hello_timeout,
        tokio_tungstenite::accept_hdr_async_with_config(tcp, negotiate, Some(ws_config)),
    )
    .await
    .map_err(|_| "WebSocket handshake timed out")??;
    let (mut sink, mut stream) = ws.split();

    // HELLO
    let first = tokio::time::timeout(config.hello_timeout, stream.next()).await;
    let token = match first {
        Ok(Some(Ok(Message::Binary(b)))) => match Frame::decode(&b) {
            Ok(Frame::Hello { token, .. }) => Some(token),
            _ => None,
        },
        _ => None,
    };
    let claims = match token
        .map(|t| auth::verify(&t, &config.verifier, now_secs(), config.max_token_lifetime))
    {
        Some(Ok(c)) => c,
        other => {
            let reason = match other {
                Some(Err(e)) => e.to_string(),
                _ => "expected HELLO with a token".into(),
            };
            let goaway = Frame::GoAway {
                code: Code::AuthFailed as u16,
                reason: reason.clone(),
            };
            let _ = sink.send(Message::binary(goaway.encode())).await;
            let _ = sink.close().await;
            eprintln!("webpod-relay: {peer}: authentication failed: {reason}");
            return Ok(());
        }
    };

    let mut policy = config.policy.clone();
    policy.allow = claims
        .allow
        .iter()
        .filter_map(|r| AllowRule::parse(r))
        .collect();
    let max_streams = claims.streams.map_or(config.max_streams, |s| {
        (s.min(u32::from(config.max_streams))) as u16
    });
    let udp = config.udp && claims.udp != Some(false);
    let welcome = Frame::Welcome {
        version: VERSION,
        window: config.window,
        max_streams,
        features: if udp { FEATURE_UDP } else { 0 },
    };
    sink.send(Message::binary(welcome.encode())).await?;

    let (out_tx, mut out_rx) = mpsc::channel::<Vec<u8>>(1024);
    let writer = tokio::spawn(async move {
        while let Some(msg) = out_rx.recv().await {
            if sink.send(Message::binary(msg)).await.is_err() {
                break;
            }
        }
        let _ = sink.close().await;
    });
    let (done_tx, mut done_rx) = mpsc::unbounded_channel::<u32>();
    let ctx = Arc::new(Ctx {
        shared: shared.clone(),
        out: out_tx.clone(),
        session: session_id(),
        policy,
        rate: Arc::new(Rate {
            bps: claims.bps,
            state: std::sync::Mutex::new((claims.bps.unwrap_or(0) as f64, Instant::now())),
            budget: claims.bytes,
            used: AtomicU64::new(0),
        }),
        window: config.window,
        done: done_tx,
        claims,
    });

    let mut streams: HashMap<u32, StreamCtl> = HashMap::new();
    let mut last_rx = Instant::now();
    let mut heartbeat = tokio::time::interval(config.heartbeat);
    let mut nonce = 0u64;
    let result: Result<(), Error> = loop {
        tokio::select! {
            msg = stream.next() => {
                let Some(msg) = msg else { break Ok(()) };
                let msg = match msg { Ok(m) => m, Err(e) => break Err(e.into()) };
                last_rx = Instant::now();
                let bytes = match msg {
                    Message::Binary(b) => b,
                    Message::Close(_) => break Ok(()),
                    Message::Ping(_) | Message::Pong(_) => continue,
                    _ => {
                        let _ = out_tx.send(Frame::GoAway { code: Code::Protocol as u16, reason: "text messages are not allowed".into() }.encode()).await;
                        break Ok(());
                    }
                };
                let frame = match Frame::decode(&bytes) {
                    Ok(f) => f,
                    Err(e) => {
                        let _ = out_tx.send(Frame::GoAway { code: Code::Protocol as u16, reason: format!("{e:?}") }.encode()).await;
                        break Ok(());
                    }
                };
                if let Some(fatal) = handle(frame, &ctx, &mut streams, max_streams, udp).await {
                    let _ = out_tx.send(Frame::GoAway { code: Code::Protocol as u16, reason: fatal.into() }.encode()).await;
                    break Ok(());
                }
            }
            Some(id) = done_rx.recv() => {
                streams.remove(&id);
            }
            _ = heartbeat.tick() => {
                let silent = last_rx.elapsed();
                if silent > config.heartbeat * 3 {
                    break Ok(());
                }
                if silent >= config.heartbeat {
                    nonce += 1;
                    let _ = out_tx.send(Frame::Ping { nonce }.encode()).await;
                }
            }
        }
    };
    for (_, s) in streams.drain() {
        s.task.abort();
        release_tenant(&shared, &ctx.claims.sub, &s.released);
    }
    drop(out_tx);
    drop(ctx);
    let _ = writer.await;
    result
}

/// Gives back a stream's tenant slot, once per stream.
fn release_tenant(shared: &Shared, tenant: &str, released: &AtomicBool) {
    if released.swap(true, Ordering::AcqRel) {
        return;
    }
    let mut t = shared.tenants.lock().expect("tenant lock");
    if let Some(n) = t.get_mut(tenant) {
        *n = n.saturating_sub(1);
        if *n == 0 {
            t.remove(tenant);
        }
    }
}

/// Handle one client frame. Returns a reason for a fatal protocol error.
async fn handle(
    frame: Frame,
    ctx: &Arc<Ctx>,
    streams: &mut HashMap<u32, StreamCtl>,
    max_streams: u16,
    udp: bool,
) -> Option<&'static str> {
    let rst = |stream: u32, code: Code, reason: &str| {
        Frame::Rst {
            stream,
            code: code as u16,
            reason: reason.into(),
        }
        .encode()
    };
    match frame {
        Frame::Open {
            stream,
            proto,
            port,
            host,
        } => {
            if stream % 2 == 0 || streams.contains_key(&stream) {
                return Some("bad stream id in OPEN");
            }
            if streams.len() >= usize::from(max_streams) {
                let _ = ctx
                    .out
                    .send(rst(stream, Code::TooManyStreams, "too many streams"))
                    .await;
                return None;
            }
            if proto == Proto::Udp && !udp {
                let _ = ctx
                    .out
                    .send(rst(stream, Code::Unsupported, "UDP is disabled"))
                    .await;
                return None;
            }
            let over_limit = {
                let mut t = ctx.shared.tenants.lock().expect("tenant lock");
                let n = t.entry(ctx.claims.sub.clone()).or_insert(0);
                if *n >= ctx.shared.config.max_streams_per_tenant {
                    true
                } else {
                    *n += 1;
                    false
                }
            };
            if over_limit {
                let _ = ctx
                    .out
                    .send(rst(stream, Code::Quota, "tenant stream limit"))
                    .await;
                return None;
            }
            let (tx, rx) = mpsc::unbounded_channel();
            let credit = Arc::new(Credit {
                avail: AtomicU64::new(u64::from(ctx.window)),
                notify: Notify::new(),
            });
            let unacked = Arc::new(AtomicU64::new(0));
            let released = Arc::new(AtomicBool::new(false));
            let c = ctx.clone();
            let (cr, un, rel) = (credit.clone(), unacked.clone(), released.clone());
            let task = tokio::spawn(async move {
                let started = Instant::now();
                let mut stats = Stats::default();
                let result = match proto {
                    Proto::Tcp => {
                        tcp_stream(&c, stream, &host, port, rx, &cr, &un, &mut stats).await
                    }
                    Proto::Udp => {
                        udp_stream(&c, stream, &host, port, rx, &cr, &un, &mut stats).await
                    }
                };
                let code = match &result {
                    Ok(()) => None,
                    Err((code, reason)) => {
                        let _ = c
                            .out
                            .send(
                                Frame::Rst {
                                    stream,
                                    code: *code as u16,
                                    reason: reason.clone(),
                                }
                                .encode(),
                            )
                            .await;
                        Some(*code)
                    }
                };
                audit(&c, stream, proto, &host, port, &stats, started, code);
                release_tenant(&c.shared, &c.claims.sub, &rel);
                let _ = c.done.send(stream);
            });
            streams.insert(
                stream,
                StreamCtl {
                    tx,
                    credit,
                    unacked,
                    released,
                    task,
                },
            );
        }
        Frame::Data { stream, data } => {
            if let Some(s) = streams.get(&stream) {
                let pending =
                    s.unacked.fetch_add(data.len() as u64, Ordering::AcqRel) + data.len() as u64;
                if pending > u64::from(ctx.window) {
                    let _ = ctx
                        .out
                        .send(rst(stream, Code::Protocol, "window exceeded"))
                        .await;
                    if let Some(s) = streams.remove(&stream) {
                        s.task.abort();
                        release_tenant(&ctx.shared, &ctx.claims.sub, &s.released);
                    }
                    return None;
                }
                let _ = s.tx.send(Up::Data(data));
            }
        }
        Frame::Fin { stream } => {
            if let Some(s) = streams.get(&stream) {
                let _ = s.tx.send(Up::Fin);
            }
        }
        Frame::Rst { stream, .. } => {
            if let Some(s) = streams.remove(&stream) {
                s.task.abort();
                release_tenant(&ctx.shared, &ctx.claims.sub, &s.released);
            }
        }
        Frame::Window { stream, increment } => {
            if let Some(s) = streams.get(&stream) {
                s.credit.add(u64::from(increment));
            }
        }
        Frame::Ping { nonce } => {
            let _ = ctx.out.send(Frame::Pong { nonce }.encode()).await;
        }
        Frame::Pong { .. } => {}
        Frame::Hello { .. }
        | Frame::Welcome { .. }
        | Frame::GoAway { .. }
        | Frame::Opened { .. } => return Some("unexpected frame"),
    }
    None
}

#[derive(Default)]
struct Stats {
    addr: Option<IpAddr>,
    up: u64,
    down: u64,
}

fn json_str(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| "\"\"".into())
}

#[allow(clippy::too_many_arguments)]
fn audit(
    ctx: &Ctx,
    stream: u32,
    proto: Proto,
    host: &str,
    port: u16,
    stats: &Stats,
    started: Instant,
    code: Option<Code>,
) {
    let line = format!(
        "{{\"ts\":{},\"tenant\":{},\"session\":\"{}\",\"stream\":{stream},\"proto\":\"{}\",\"host\":{},\"port\":{port},\"addr\":{},\"up\":{},\"down\":{},\"ms\":{},\"result\":{}}}",
        now_secs(),
        json_str(&ctx.claims.sub),
        ctx.session,
        if proto == Proto::Tcp { "tcp" } else { "udp" },
        json_str(host),
        stats.addr.map_or("null".into(), |a| format!("\"{a}\"")),
        stats.up,
        stats.down,
        started.elapsed().as_millis(),
        code.map_or("\"ok\"".into(), |c| json_str(c.as_str())),
    );
    (ctx.shared.config.audit)(&line);
}

type StreamResult = Result<(), (Code, String)>;

/// Resolve `host` and return the first address the policy allows.
async fn resolve(ctx: &Ctx, host: &str, port: u16) -> Result<SocketAddr, (Code, String)> {
    ctx.policy
        .check_port(port)
        .map_err(|_| (Code::Denied, format!("port {port} is blocked")))?;
    let literal = host.trim_start_matches('[').trim_end_matches(']');
    let addrs: Vec<SocketAddr> = if let Ok(ip) = literal.parse::<IpAddr>() {
        vec![SocketAddr::new(ip, port)]
    } else {
        match tokio::time::timeout(
            ctx.shared.config.connect_timeout,
            tokio::net::lookup_host((host, port)),
        )
        .await
        {
            Ok(Ok(a)) => a.collect(),
            Ok(Err(e)) => return Err((Code::DnsFailed, format!("{host}: {e}"))),
            Err(_) => return Err((Code::Timeout, format!("{host}: DNS timeout"))),
        }
    };
    let mut denial = None;
    for a in &addrs {
        match ctx.policy.check_addr(host, a.ip(), port) {
            Ok(()) => return Ok(*a),
            Err(d) => denial = Some(d),
        }
    }
    Err(match denial {
        Some(Denial::PrivateAddress) => (
            Code::Denied,
            format!("{host} resolves to a private or reserved address"),
        ),
        Some(Denial::NotAllowed) => (
            Code::Denied,
            format!("{host}:{port} is not allowed by the token"),
        ),
        Some(Denial::BlockedPort) => (Code::Denied, format!("port {port} is blocked")),
        None => (Code::DnsFailed, format!("{host}: no addresses")),
    })
}

#[allow(clippy::too_many_arguments)]
async fn tcp_stream(
    ctx: &Ctx,
    stream: u32,
    host: &str,
    port: u16,
    mut rx: mpsc::UnboundedReceiver<Up>,
    credit: &Credit,
    unacked: &AtomicU64,
    stats: &mut Stats,
) -> StreamResult {
    let addr = resolve(ctx, host, port).await?;
    stats.addr = Some(addr.ip());
    let sock =
        match tokio::time::timeout(ctx.shared.config.connect_timeout, TcpStream::connect(addr))
            .await
        {
            Ok(Ok(s)) => s,
            Ok(Err(e)) if e.kind() == std::io::ErrorKind::ConnectionRefused => {
                return Err((Code::Refused, format!("{addr}: connection refused")));
            }
            Ok(Err(e)) => return Err((Code::Unreachable, format!("{addr}: {e}"))),
            Err(_) => return Err((Code::Timeout, format!("{addr}: connect timeout"))),
        };
    let _ = sock.set_nodelay(true);
    let _ = ctx
        .out
        .send(
            Frame::Opened {
                stream,
                addr: addr.ip(),
            }
            .encode(),
        )
        .await;
    let (mut rd, mut wr) = sock.into_split();
    let idle = ctx.shared.config.tcp_idle_timeout;
    let last = Arc::new(std::sync::Mutex::new(Instant::now()));
    let touch = |l: &std::sync::Mutex<Instant>| *l.lock().expect("idle lock") = Instant::now();

    let down = async {
        let mut buf = vec![0u8; MAX_DATA];
        let mut total = 0u64;
        loop {
            let avail = credit.wait().await;
            let n = (avail as usize).min(MAX_DATA);
            let got = match rd.read(&mut buf[..n]).await {
                Ok(0) => {
                    let _ = ctx.out.send(Frame::Fin { stream }.encode()).await;
                    return Ok(total);
                }
                Ok(g) => g,
                Err(e) => return Err((Code::PeerReset, e.to_string())),
            };
            touch(&last);
            credit.take(got as u64);
            if !ctx.rate.spend(got as u64).await {
                return Err((Code::Quota, "session byte budget exhausted".into()));
            }
            total += got as u64;
            if ctx
                .out
                .send(Frame::encode_data(stream, &buf[..got]))
                .await
                .is_err()
            {
                return Err((Code::PeerReset, "session closed".into()));
            }
        }
    };
    let up = async {
        let mut total = 0u64;
        while let Some(m) = rx.recv().await {
            match m {
                Up::Data(d) => {
                    if !ctx.rate.spend(d.len() as u64).await {
                        return Err((Code::Quota, "session byte budget exhausted".into()));
                    }
                    if let Err(e) = wr.write_all(&d).await {
                        return Err((Code::PeerReset, e.to_string()));
                    }
                    touch(&last);
                    total += d.len() as u64;
                    unacked.fetch_sub(d.len() as u64, Ordering::AcqRel);
                    let _ = ctx
                        .out
                        .send(
                            Frame::Window {
                                stream,
                                increment: d.len() as u32,
                            }
                            .encode(),
                        )
                        .await;
                }
                Up::Fin => {
                    let _ = wr.shutdown().await;
                    return Ok(total);
                }
            }
        }
        Err((Code::PeerReset, "stream reset by the client".into()))
    };
    let watchdog = async {
        loop {
            tokio::time::sleep(idle / 4).await;
            if last.lock().expect("idle lock").elapsed() > idle {
                return (Code::Timeout, "idle timeout".to_string());
            }
        }
    };
    tokio::pin!(down, up, watchdog);
    let (mut down_done, mut up_done) = (None, None);
    while down_done.is_none() || up_done.is_none() {
        tokio::select! {
            r = &mut down, if down_done.is_none() => match r {
                Ok(n) => { stats.down = n; down_done = Some(()); }
                Err(e) => return Err(e),
            },
            r = &mut up, if up_done.is_none() => match r {
                Ok(n) => { stats.up = n; up_done = Some(()); }
                Err(e) => return Err(e),
            },
            e = &mut watchdog => return Err(e),
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn udp_stream(
    ctx: &Ctx,
    stream: u32,
    host: &str,
    port: u16,
    mut rx: mpsc::UnboundedReceiver<Up>,
    credit: &Credit,
    unacked: &AtomicU64,
    stats: &mut Stats,
) -> StreamResult {
    let addr = resolve(ctx, host, port).await?;
    stats.addr = Some(addr.ip());
    let bind: SocketAddr = if addr.is_ipv4() {
        "0.0.0.0:0".parse().expect("addr")
    } else {
        "[::]:0".parse().expect("addr")
    };
    let sock = UdpSocket::bind(bind)
        .await
        .map_err(|e| (Code::Unreachable, e.to_string()))?;
    sock.connect(addr)
        .await
        .map_err(|e| (Code::Unreachable, e.to_string()))?;
    let _ = ctx
        .out
        .send(
            Frame::Opened {
                stream,
                addr: addr.ip(),
            }
            .encode(),
        )
        .await;
    let idle = ctx.shared.config.udp_idle_timeout;
    let mut buf = vec![0u8; MAX_DATAGRAM];
    loop {
        tokio::select! {
            r = sock.recv(&mut buf) => {
                let n = r.map_err(|e| (Code::PeerReset, e.to_string()))?;
                // Datagrams beyond the client's credit are dropped (UDP semantics).
                if credit.avail.load(Ordering::Acquire) >= n as u64 {
                    credit.take(n as u64);
                    if !ctx.rate.spend(n as u64).await {
                        return Err((Code::Quota, "session byte budget exhausted".into()));
                    }
                    stats.down += n as u64;
                    let _ = ctx.out.send(Frame::encode_data(stream, &buf[..n])).await;
                }
            }
            m = rx.recv() => match m {
                Some(Up::Data(d)) => {
                    if !ctx.rate.spend(d.len() as u64).await {
                        return Err((Code::Quota, "session byte budget exhausted".into()));
                    }
                    let _ = sock.send(&d).await;
                    stats.up += d.len() as u64;
                    unacked.fetch_sub(d.len() as u64, Ordering::AcqRel);
                    let _ = ctx.out.send(Frame::Window { stream, increment: d.len() as u32 }.encode()).await;
                }
                Some(Up::Fin) => {
                    let _ = ctx.out.send(Frame::Fin { stream }.encode()).await;
                    return Ok(());
                }
                None => return Err((Code::PeerReset, "stream reset by the client".into())),
            },
            _ = tokio::time::sleep(idle) => return Err((Code::Timeout, "idle timeout".into())),
        }
    }
}
