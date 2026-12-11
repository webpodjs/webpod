//! Host listeners (\`host-listen\`, docs/design/agent-protocol.md "Host listen"): a host process listening
//! on a port has the agent hold the same address and port in the guest, so the guest's own programs see
//! it taken (EADDRINUSE both ways), and forward every connection the guest makes to it to the gateway
//! on that port, where the net Worker hands it to the host process: \`curl localhost:5173\` in the guest
//! reaches vite running on the host.
//!
//! One thread per listener blocks in accept (HostUnlisten shuts the socket down to end it); each
//! forwarded connection is two threads, one per direction, as the agent's process output.
//!
//! The other way (HostConnect): a host process connects to the guest's localhost:port. The agent
//! connects there itself (so a server bound to 127.0.0.1 is reached as from the guest), then offers
//! that connection on a one-time listener of the guest's address, which the gateway dials; the first
//! connection from the gateway is joined to it.

use std::collections::{HashMap, VecDeque};
use std::io::{self, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Shutdown, SocketAddr, TcpListener, TcpStream};
use std::os::fd::AsRawFd;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::thread;
use std::time::{Duration, Instant};

struct State {
    /// HostListen req -> its socket.
    listeners: HashMap<u32, Arc<TcpListener>>,
    /// Forwarded connections (guest side, gateway side), to end with the host.
    conns: HashMap<u64, (TcpStream, TcpStream)>,
}

static STATE: LazyLock<Mutex<State>> = LazyLock::new(|| {
    Mutex::new(State {
        listeners: HashMap::new(),
        conns: HashMap::new(),
    })
});
static NEXT_CONN: AtomicU64 = AtomicU64::new(1);
/// The inodes of the agent's own listeners as they were made, the last OWN_KEEP: the kernel's listen events
/// (ports.rs) name a socket by its inode, and a HostConnect offer may be gone by the time they are read.
static OWN_MADE: Mutex<VecDeque<u64>> = Mutex::new(VecDeque::new());
const OWN_KEEP: usize = 1024;

/// A listener of the agent's own was made: its inode, for was_own.
fn made_own(l: &TcpListener) {
    // SAFETY: fstat(2) of a socket we own, into a zeroed stat.
    let mut s: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(l.as_raw_fd(), &mut s) } != 0 {
        return;
    }
    let mut own = OWN_MADE.lock().unwrap();
    if own.len() == OWN_KEEP {
        own.pop_front();
    }
    own.push_back(s.st_ino);
}

/// Whether the socket of this inode is (or was) one of the agent's own listeners.
pub fn was_own(inode: u64) -> bool {
    OWN_MADE.lock().unwrap().contains(&inode)
}

/// HostListen: (errno, port held). The socket is bound like node binds (SO_REUSEADDR; \`::\` takes
/// IPv4 too unless the guest's bindv6only says otherwise).
pub fn listen(req: u32, addr: &str, port: u16, uid: u32) -> (i32, u16) {
    let ip: IpAddr = match addr.parse() {
        Ok(ip) => ip,
        Err(_) => return (libc::EINVAL, 0),
    };
    if uid != 0 && port != 0 && port < unprivileged_port_start() {
        return (libc::EACCES, 0);
    }
    let listener = match bind(ip, port) {
        Ok(l) => Arc::new(l),
        Err(e) => return (e.raw_os_error().unwrap_or(libc::EIO), 0),
    };
    made_own(&listener);
    let bound = match listener.local_addr() {
        Ok(a) => a.port(),
        Err(e) => return (e.raw_os_error().unwrap_or(libc::EIO), 0),
    };
    let old = STATE
        .lock()
        .unwrap()
        .listeners
        .insert(req, listener.clone());
    if let Some(old) = old {
        stop(&old);
    }
    thread::spawn(move || accept_loop(&listener, bound));
    (0, bound)
}

/// A guest kernel without IPv6 (the default one: CONFIG_IPV6 is off) cannot bind `::` or `::1`: their IPv4
/// counterparts then, as node itself listens on 0.0.0.0 where `::` fails. The host process keeps its address.
fn bind(ip: IpAddr, port: u16) -> io::Result<TcpListener> {
    match TcpListener::bind(SocketAddr::new(ip, port)) {
        Err(e) if e.raw_os_error() == Some(libc::EAFNOSUPPORT) => {
            let v4 = match ip {
                IpAddr::V6(v6) if v6.is_unspecified() => Ipv4Addr::UNSPECIFIED,
                IpAddr::V6(v6) if v6.is_loopback() => Ipv4Addr::LOCALHOST,
                _ => return Err(e),
            };
            TcpListener::bind(SocketAddr::new(IpAddr::V4(v4), port))
        }
        r => r,
    }
}

/// How long a HostConnect's one-time listener waits for the gateway.
const OFFER_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// How long a connection waits for the gateway to be known: the guest's DHCP lease (its address and default route)
/// may come after a host process listens, as boot does not wait for it (pod-init) and a resumed snapshot gets one
/// within a second or so. A guest connection made meanwhile was reset.
const GATEWAY_WAIT: Duration = Duration::from_secs(10);

/// HostConnect: (errno, port of the one-time listener) once 127.0.0.1:port took the connection.
pub fn connect(port: u16) -> (i32, u16) {
    // The gateway dials the offer at the guest's address: only once it has one.
    if wait_for(GATEWAY_WAIT, gateway).is_none() {
        return (libc::ENETUNREACH, 0);
    }
    let upstream = match TcpStream::connect((Ipv4Addr::LOCALHOST, port)) {
        Ok(s) => s,
        Err(e) => return (e.raw_os_error().unwrap_or(libc::ECONNREFUSED), 0),
    };
    let offer = match TcpListener::bind((Ipv4Addr::UNSPECIFIED, 0)) {
        Ok(l) => Arc::new(l),
        Err(e) => return (e.raw_os_error().unwrap_or(libc::EIO), 0),
    };
    made_own(&offer);
    let via = match offer.local_addr() {
        Ok(a) => a.port(),
        Err(e) => return (e.raw_os_error().unwrap_or(libc::EIO), 0),
    };
    // Nobody came within the time: accept fails (EAGAIN, Linux takes SO_RCVTIMEO for accept), the offer ends and
    // the connection with it. No timer thread: vite's proxy opens a connection per request.
    let tv = libc::timeval {
        tv_sec: OFFER_TIMEOUT.as_secs() as libc::time_t,
        tv_usec: 0,
    };
    // SAFETY: setsockopt with a valid timeval on a socket we own.
    unsafe {
        libc::setsockopt(
            offer.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_RCVTIMEO,
            (&raw const tv).cast(),
            std::mem::size_of::<libc::timeval>() as libc::socklen_t,
        )
    };
    let id = NEXT_CONN.fetch_add(1, Ordering::Relaxed) as u32 | 0x8000_0000;
    STATE.lock().unwrap().listeners.insert(id, offer.clone());
    thread::spawn(move || {
        let gw = gateway().map(IpAddr::V4);
        let accepted = loop {
            match offer.accept() {
                // Only the gateway's: another pod of the page LAN reaches this address too.
                Ok((s, from)) if Some(from.ip()) == gw => break Some(s),
                Ok((s, _)) => drop(s),
                Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                // Timed out (WouldBlock), or shut down by a reset.
                Err(_) => break None,
            }
        };
        stop(&offer);
        STATE.lock().unwrap().listeners.remove(&id);
        match accepted {
            // The accepted socket has the offer's SO_RCVTIMEO (Linux copies it): without clearing it, a connection
            // idle for OFFER_TIMEOUT would end (its read times out, and an error ends both directions).
            Some(s) if s.set_read_timeout(None).is_ok() => splice(s, upstream),
            Some(s) => {
                reset_stream(&s);
                reset_stream(&upstream);
            }
            None => reset_stream(&upstream),
        }
    });
    (0, via)
}

/// The inodes of the agent's own listening sockets (HostListen's, HostConnect's offers): ports.rs leaves them out.
pub fn own_inodes() -> std::collections::HashSet<u64> {
    let st = STATE.lock().unwrap();
    st.listeners
        .values()
        .filter_map(|l| {
            // SAFETY: fstat(2) of a socket we own, into a zeroed stat.
            let mut s: libc::stat = unsafe { std::mem::zeroed() };
            (unsafe { libc::fstat(l.as_raw_fd(), &mut s) } == 0).then_some(s.st_ino)
        })
        .collect()
}

/// HostUnlisten: the socket is closed; connections forwarded already go on.
pub fn unlisten(req: u32) {
    let l = STATE.lock().unwrap().listeners.remove(&req);
    if let Some(l) = l {
        stop(&l);
    }
}

/// The host went away or was replaced (Resume): every listener and forwarded connection ends.
pub fn reset() {
    let (listeners, conns): (Vec<_>, Vec<_>) = {
        let mut st = STATE.lock().unwrap();
        (
            st.listeners.drain().map(|(_, l)| l).collect(),
            st.conns.drain().map(|(_, c)| c).collect(),
        )
    };
    for l in listeners {
        stop(&l);
    }
    for (a, b) in conns {
        a.shutdown(Shutdown::Both).ok();
        b.shutdown(Shutdown::Both).ok();
    }
}

/// Ends the accept of a listener (Linux: accept on a shut down socket fails with EINVAL). The fd
/// is closed by the last Arc, the accept thread's.
fn stop(l: &TcpListener) {
    // SAFETY: shutdown(2) on a socket we own.
    unsafe { libc::shutdown(l.as_raw_fd(), libc::SHUT_RDWR) };
}

fn unprivileged_port_start() -> u16 {
    std::fs::read_to_string("/proc/sys/net/ipv4/ip_unprivileged_port_start")
        .ok()
        .and_then(|s| s.trim().parse().ok())
        .unwrap_or(1024)
}

/// `f()`'s first value, asked again every 50 ms for at most `max`.
fn wait_for<T>(max: Duration, f: impl Fn() -> Option<T>) -> Option<T> {
    let until = Instant::now() + max;
    loop {
        if let Some(v) = f() {
            return Some(v);
        }
        if Instant::now() >= until {
            return None;
        }
        thread::sleep(Duration::from_millis(50));
    }
}

/// The gateway the guest's connections go to: \`WEBPOD_GATEWAY\` (tests: an address, or \`@<file>\` with one, none
/// while the file is not there: a guest without its lease yet), else the default route's.
fn gateway() -> Option<Ipv4Addr> {
    if let Ok(v) = std::env::var("WEBPOD_GATEWAY") {
        if let Some(path) = v.strip_prefix('@') {
            return std::fs::read_to_string(path).ok()?.trim().parse().ok();
        }
        if let Ok(ip) = v.parse() {
            return Some(ip);
        }
    }
    let routes = std::fs::read_to_string("/proc/net/route").ok()?;
    routes.lines().skip(1).find_map(|line| {
        let f: Vec<&str> = line.split_whitespace().collect();
        if f.len() > 2 && f[1] == "00000000" {
            u32::from_str_radix(f[2], 16)
                .ok()
                .map(|g| Ipv4Addr::from(g.to_le_bytes()))
        } else {
            None
        }
    })
}

fn accept_loop(listener: &TcpListener, port: u16) {
    loop {
        match listener.accept() {
            Ok((guest, _)) => {
                thread::spawn(move || forward(guest, port));
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            // Shut down by HostUnlisten or reset (or out of fds: the guest's connect fails).
            Err(_) => return,
        }
    }
}

fn forward(guest: TcpStream, port: u16) {
    let Some(gw) = wait_for(GATEWAY_WAIT, gateway) else {
        reset_stream(&guest);
        return;
    };
    let upstream = match TcpStream::connect((gw, port)) {
        Ok(s) => s,
        Err(_) => {
            reset_stream(&guest);
            return;
        }
    };
    splice(guest, upstream);
}

/// Joins two connections until both directions ended.
fn splice(guest: TcpStream, upstream: TcpStream) {
    guest.set_nodelay(true).ok();
    upstream.set_nodelay(true).ok();
    let (Ok(g2), Ok(u2), Ok(g3), Ok(u3)) = (
        guest.try_clone(),
        upstream.try_clone(),
        guest.try_clone(),
        upstream.try_clone(),
    ) else {
        return;
    };
    let id = NEXT_CONN.fetch_add(1, Ordering::Relaxed);
    STATE.lock().unwrap().conns.insert(id, (g3, u3));
    let up = thread::spawn(move || copy(g2, u2));
    copy(upstream, guest);
    up.join().ok();
    STATE.lock().unwrap().conns.remove(&id);
}

/// One direction: EOF is passed on as a half-close; an error ends both directions.
fn copy(mut from: TcpStream, mut to: TcpStream) {
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        match from.read(&mut buf) {
            Ok(0) => {
                to.shutdown(Shutdown::Write).ok();
                return;
            }
            Ok(n) => {
                if to.write_all(&buf[..n]).is_err() {
                    break;
                }
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(_) => break,
        }
    }
    reset_stream(&from);
    reset_stream(&to);
}

/// Close with a reset (SO_LINGER 0), as a refused or broken connection.
fn reset_stream(s: &TcpStream) {
    let linger = libc::linger {
        l_onoff: 1,
        l_linger: 0,
    };
    // SAFETY: setsockopt with a valid linger struct on a socket we own.
    unsafe {
        libc::setsockopt(
            s.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_LINGER,
            (&raw const linger).cast(),
            std::mem::size_of::<libc::linger>() as libc::socklen_t,
        )
    };
    s.shutdown(Shutdown::Both).ok();
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[test]
    fn wait_for_asks_again_until_there_is_a_value_or_the_time_is_up() {
        let n = Cell::new(0);
        let t0 = Instant::now();
        let third = || {
            n.set(n.get() + 1);
            (n.get() == 3).then_some(7)
        };
        assert_eq!(wait_for(Duration::from_secs(5), third), Some(7));
        assert_eq!(n.get(), 3);
        assert!(t0.elapsed() >= Duration::from_millis(100));
        let t0 = Instant::now();
        assert_eq!(wait_for(Duration::from_millis(120), || None::<u8>), None);
        assert!(t0.elapsed() >= Duration::from_millis(120));
    }
}
