//! The guest's listening TCP sockets (\`listen-watch\`, docs/design/listen-events.md): what the host's
//! \`pod.net.on("listen")\` reports of the guest's own programs. WatchListen asks for them every
//! \`interval_ms\` (0: once): the agent answers with all of them (\`full\`), then sends the ones that opened
//! or closed since, when any did.
//!
//! The sockets come from a sock_diag dump (NETLINK_SOCK_DIAG, SOCK_DIAG_BY_FAMILY, LISTEN only: the kernel
//! walks its listening hash and sends address, port, uid and inode), else from /proc/net/tcp and tcp6.
//! The agent's own listeners (HostListen's, HostConnect's offers: listen.rs) are left out by their inodes.
//! A socket seen for the first time gets its process from the \`socket:[inode]\` links of /proc/*/fd, once:
//! its pid and command line.
//!
//! One thread polls while the host watches; a later WatchListen (or the session's end) ends it. Right
//! after the agent starts a process (Spawn), it polls every 250 ms for 5 s: that is when servers start.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::sync::{LazyLock, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use webpod_agent_proto::{GuestMsg, ListenEntry};

use crate::listen;
use crate::session::Out;

/// A listening socket: its address, port, owner's uid and inode (its identity while it lives).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Sock {
    pub addr: IpAddr,
    pub port: u16,
    pub uid: u32,
    pub inode: u64,
}

/// The poll thread that may send: a WatchListen or reset() bumps it, and a thread whose generation is older
/// sends nothing more (the check and the send under this lock).
static GENERATION: Mutex<u64> = Mutex::new(0);
/// Until when the poll is the fast one (boost).
static FAST_UNTIL: LazyLock<Mutex<Option<Instant>>> = LazyLock::new(|| Mutex::new(None));
const FAST: Duration = Duration::from_millis(250);
const FAST_FOR: Duration = Duration::from_secs(5);
const COMMAND_MAX: usize = 512;

/// WatchListen: the full table at once, then (interval_ms > 0) its changes until the next WatchListen.
pub fn watch(req: u32, interval_ms: u32, out: &Out) {
    let mine = {
        let mut g = GENERATION.lock().unwrap();
        *g += 1;
        *g
    };
    let out = out.clone();
    thread::spawn(move || {
        let mut known = table(&mut HashMap::new());
        if !send(mine, &out, req, true, known.values().cloned().collect()) || interval_ms == 0 {
            return;
        }
        let slow = Duration::from_millis(interval_ms as u64);
        loop {
            let fast = FAST_UNTIL
                .lock()
                .unwrap()
                .is_some_and(|t| Instant::now() < t);
            thread::sleep(if fast { slow.min(FAST) } else { slow });
            if *GENERATION.lock().unwrap() != mine {
                return;
            }
            let before: HashMap<u64, ListenEntry> = known.clone();
            let now = table(&mut known);
            let changes = diff(&before, &now);
            known = now;
            if !changes.is_empty() && !send(mine, &out, 0, false, changes) {
                return;
            }
        }
    });
}

/// A process was started: poll fast for a while.
pub fn boost() {
    *FAST_UNTIL.lock().unwrap() = Some(Instant::now() + FAST_FOR);
}

/// The host went away or was replaced (Resume): no more reports.
pub fn reset() {
    *GENERATION.lock().unwrap() += 1;
}

fn send(mine: u64, out: &Out, req: u32, full: bool, sockets: Vec<ListenEntry>) -> bool {
    let g = GENERATION.lock().unwrap();
    *g == mine && out.send(GuestMsg::Listening { req, full, sockets }).is_ok()
}

/// What opened (in \`now\`, not in \`before\`) and what closed (the other way), by inode.
fn diff(before: &HashMap<u64, ListenEntry>, now: &HashMap<u64, ListenEntry>) -> Vec<ListenEntry> {
    let mut out: Vec<ListenEntry> = before
        .iter()
        .filter(|(k, _)| !now.contains_key(k))
        .map(|(_, e)| ListenEntry {
            open: false,
            ..e.clone()
        })
        .collect();
    out.extend(
        now.iter()
            .filter(|(k, _)| !before.contains_key(k))
            .map(|(_, e)| e.clone()),
    );
    out
}

/// The listening sockets now, but the agent's own, by inode; a socket in \`known\` keeps its process, a new one's
/// is looked up. (A failed dump is an empty table: the next poll tries again.)
fn table(known: &mut HashMap<u64, ListenEntry>) -> HashMap<u64, ListenEntry> {
    let own = listen::own_inodes();
    let socks: Vec<Sock> = dump()
        .unwrap_or_default()
        .into_iter()
        .filter(|s| !own.contains(&s.inode))
        .collect();
    let new: HashSet<u64> = socks
        .iter()
        .map(|s| s.inode)
        .filter(|i| !known.contains_key(i))
        .collect();
    let owners = if new.is_empty() {
        HashMap::new()
    } else {
        owners(&new)
    };
    socks
        .into_iter()
        .map(|s| {
            let e = known.remove(&s.inode).unwrap_or_else(|| {
                let pid = owners.get(&s.inode).copied().unwrap_or(0);
                ListenEntry {
                    open: true,
                    addr: s.addr.to_string(),
                    port: s.port,
                    uid: s.uid,
                    pid,
                    command: if pid != 0 {
                        command(pid)
                    } else {
                        String::new()
                    },
                }
            });
            (s.inode, e)
        })
        .collect()
}

/// The guest's listening TCP sockets: a sock_diag dump, else /proc/net/tcp and tcp6.
pub fn dump() -> io::Result<Vec<Sock>> {
    diag().or_else(|_| proc_net())
}

const SOCK_DIAG_BY_FAMILY: u16 = 20;
const NLMSG_ERROR: u16 = 2;
const NLMSG_DONE: u16 = 3;
const TCP_LISTEN: u32 = 10;

fn diag() -> io::Result<Vec<Sock>> {
    // SAFETY: socket(2); the fd is owned from here on.
    let fd = unsafe {
        libc::socket(
            libc::AF_NETLINK,
            libc::SOCK_DGRAM | libc::SOCK_CLOEXEC,
            libc::NETLINK_SOCK_DIAG,
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: fd is a socket we just made.
    let fd = unsafe { OwnedFd::from_raw_fd(fd) };
    let mut out = diag_family(&fd, libc::AF_INET as u8)?;
    // (a kernel without IPv6, the guest's: no such family, nothing to add)
    if let Ok(v6) = diag_family(&fd, libc::AF_INET6 as u8) {
        out.extend(v6);
    }
    Ok(out)
}

/// One family's dump: nlmsghdr + inet_diag_req_v2 (TCP, LISTEN), then the inet_diag_msg records until DONE.
fn diag_family(fd: &OwnedFd, family: u8) -> io::Result<Vec<Sock>> {
    let mut req = Vec::with_capacity(72);
    req.extend_from_slice(&72u32.to_ne_bytes());
    req.extend_from_slice(&SOCK_DIAG_BY_FAMILY.to_ne_bytes());
    req.extend_from_slice(&((libc::NLM_F_REQUEST | libc::NLM_F_DUMP) as u16).to_ne_bytes());
    req.extend_from_slice(&1u32.to_ne_bytes());
    req.extend_from_slice(&0u32.to_ne_bytes());
    req.extend_from_slice(&[family, libc::IPPROTO_TCP as u8, 0, 0]);
    req.extend_from_slice(&(1u32 << TCP_LISTEN).to_ne_bytes());
    req.extend_from_slice(&[0; 48]);
    // SAFETY: a zeroed sockaddr_nl (the kernel, no groups), and a buffer of req.len() bytes.
    let sent = unsafe {
        let mut kernel: libc::sockaddr_nl = std::mem::zeroed();
        kernel.nl_family = libc::AF_NETLINK as u16;
        libc::sendto(
            fd.as_raw_fd(),
            req.as_ptr().cast(),
            req.len(),
            0,
            (&raw const kernel).cast(),
            std::mem::size_of::<libc::sockaddr_nl>() as libc::socklen_t,
        )
    };
    if sent < 0 {
        return Err(io::Error::last_os_error());
    }
    let mut buf = vec![0u8; 32 * 1024];
    let mut out = Vec::new();
    loop {
        // SAFETY: recv into a buffer we own, of its length.
        let n = unsafe { libc::recv(fd.as_raw_fd(), buf.as_mut_ptr().cast(), buf.len(), 0) };
        if n < 0 {
            let e = io::Error::last_os_error();
            if e.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return Err(e);
        }
        if n == 0 {
            return Ok(out);
        }
        if parse_diag(&buf[..n as usize], &mut out)? {
            return Ok(out);
        }
    }
}

/// The records of one recv: true at NLMSG_DONE; an NLMSG_ERROR is its errno.
pub fn parse_diag(mut b: &[u8], out: &mut Vec<Sock>) -> io::Result<bool> {
    let u32_at = |b: &[u8], i: usize| u32::from_ne_bytes(b[i..i + 4].try_into().unwrap());
    while b.len() >= 16 {
        let len = u32_at(b, 0) as usize;
        let kind = u16::from_ne_bytes(b[4..6].try_into().unwrap());
        if len < 16 || len > b.len() {
            return Err(io::Error::from(io::ErrorKind::InvalidData));
        }
        let body = &b[16..len];
        match kind {
            NLMSG_DONE => return Ok(true),
            NLMSG_ERROR => {
                let errno = if body.len() >= 4 {
                    -(u32_at(body, 0) as i32)
                } else {
                    libc::EIO
                };
                return Err(io::Error::from_raw_os_error(errno));
            }
            SOCK_DIAG_BY_FAMILY if body.len() >= 72 => {
                let port = u16::from_be_bytes([body[4], body[5]]);
                let addr = match body[0] as i32 {
                    libc::AF_INET => {
                        IpAddr::V4(Ipv4Addr::new(body[8], body[9], body[10], body[11]))
                    }
                    _ => IpAddr::V6(Ipv6Addr::from(<[u8; 16]>::try_from(&body[8..24]).unwrap())),
                };
                out.push(Sock {
                    addr,
                    port,
                    uid: u32_at(body, 64),
                    inode: u32_at(body, 68) as u64,
                });
            }
            _ => {}
        }
        let next = (len + 3) & !3;
        b = if next >= b.len() { &[] } else { &b[next..] };
    }
    Ok(false)
}

fn proc_net() -> io::Result<Vec<Sock>> {
    let mut out = parse_proc_net(&fs::read_to_string("/proc/net/tcp")?);
    if let Ok(t) = fs::read_to_string("/proc/net/tcp6") {
        out.extend(parse_proc_net(&t));
    }
    Ok(out)
}

/// /proc/net/tcp's (or tcp6's) rows in state 0A: the address is u32 words in host order (127.0.0.1 is 0100007F).
pub fn parse_proc_net(text: &str) -> Vec<Sock> {
    let word = |h: &str| u32::from_str_radix(h, 16).ok().map(|w| w.to_le_bytes());
    text.lines()
        .skip(1)
        .filter_map(|l| {
            let f: Vec<&str> = l.split_whitespace().collect();
            if f.len() < 10 || f[3] != "0A" {
                return None;
            }
            let (a, p) = f[1].split_once(':')?;
            let addr = match a.len() {
                8 => IpAddr::V4(Ipv4Addr::from(word(a)?)),
                32 => {
                    let mut b = [0u8; 16];
                    for i in 0..4 {
                        b[i * 4..i * 4 + 4].copy_from_slice(&word(&a[i * 8..i * 8 + 8])?);
                    }
                    IpAddr::V6(Ipv6Addr::from(b))
                }
                _ => return None,
            };
            Some(Sock {
                addr,
                port: u16::from_str_radix(p, 16).ok()?,
                uid: f[7].parse().ok()?,
                inode: f[9].parse().ok()?,
            })
        })
        .collect()
}

/// The processes of these socket inodes, by the \`socket:[inode]\` links of /proc/<pid>/fd (one walk).
fn owners(inodes: &HashSet<u64>) -> HashMap<u64, u32> {
    let mut out = HashMap::new();
    let Ok(procs) = fs::read_dir("/proc") else {
        return out;
    };
    for p in procs.flatten() {
        let Some(pid) = p.file_name().to_str().and_then(|s| s.parse::<u32>().ok()) else {
            continue;
        };
        let Ok(fds) = fs::read_dir(format!("/proc/{pid}/fd")) else {
            continue;
        };
        for fd in fds.flatten() {
            let Ok(link) = fs::read_link(fd.path()) else {
                continue;
            };
            let inode = link
                .to_str()
                .and_then(|s| s.strip_prefix("socket:["))
                .and_then(|s| s.strip_suffix(']'))
                .and_then(|s| s.parse::<u64>().ok());
            if let Some(i) = inode.filter(|i| inodes.contains(i)) {
                out.entry(i).or_insert(pid);
            }
        }
        if out.len() == inodes.len() {
            break;
        }
    }
    out
}

/// A process's command line, space-separated, at most COMMAND_MAX bytes (at a character's boundary).
fn command(pid: u32) -> String {
    let raw = fs::read(format!("/proc/{pid}/cmdline")).unwrap_or_default();
    let mut s = String::from_utf8_lossy(&raw)
        .split('\0')
        .filter(|a| !a.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    if s.len() > COMMAND_MAX {
        let mut end = COMMAND_MAX;
        while !s.is_char_boundary(end) {
            end -= 1;
        }
        s.truncate(end);
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::os::unix::fs::MetadataExt;

    fn inode_of(l: &TcpListener) -> u64 {
        fs::metadata(format!("/proc/self/fd/{}", l.as_raw_fd()))
            .unwrap()
            .ino()
    }

    #[test]
    fn the_dump_has_a_listener_with_its_inode_and_process() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let inode = inode_of(&l);
        for socks in [diag().unwrap(), proc_net().unwrap()] {
            let s = socks
                .iter()
                .find(|s| s.inode == inode)
                .expect("the listener is in the dump");
            assert_eq!((s.addr, s.port), ("127.0.0.1".parse().unwrap(), port));
        }
        let owners = owners(&HashSet::from([inode]));
        assert_eq!(owners.get(&inode), Some(&std::process::id()));
        assert!(
            command(std::process::id()).contains("webpod_agent"),
            "{}",
            command(std::process::id())
        );
    }

    #[test]
    fn a_table_leaves_out_what_closed_and_diffs_by_inode() {
        let mut known = HashMap::new();
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let inode = inode_of(&l);
        let first = table(&mut known);
        let e = first.get(&inode).expect("listed").clone();
        assert_eq!(e.pid, std::process::id());
        drop(l);
        let mut known = first.clone();
        let second = table(&mut known);
        assert!(!second.contains_key(&inode));
        assert_eq!(
            diff(&first, &second)
                .into_iter()
                .filter(|x| x.port == e.port)
                .collect::<Vec<_>>(),
            vec![ListenEntry { open: false, ..e }]
        );
    }

    #[test]
    fn proc_net_rows_in_state_0a() {
        let tcp = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n   0: 0100007F:0F9F 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 4242 1 0000000000000000 100 0 0 10 0\n   1: 0100007F:0F9F 0100007F:9C40 01 00000000:00000000 00:00000000 00000000     0        0 4243 1 0000000000000000 20 4 30 10 -1\n";
        assert_eq!(
            parse_proc_net(tcp),
            vec![Sock {
                addr: "127.0.0.1".parse().unwrap(),
                port: 3999,
                uid: 1000,
                inode: 4242
            }]
        );
        let tcp6 = "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n   0: 00000000000000000000000001000000:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 77 1 0000000000000000 100 0 0 10 0\n";
        assert_eq!(
            parse_proc_net(tcp6),
            vec![Sock {
                addr: "::1".parse().unwrap(),
                port: 8080,
                uid: 0,
                inode: 77
            }]
        );
    }

    #[test]
    fn diag_records_and_errors() {
        // one inet_diag_msg (AF_INET, LISTEN, 0.0.0.0:8000, uid 5, inode 99), then DONE
        let mut b = Vec::new();
        b.extend_from_slice(&(16u32 + 72).to_ne_bytes());
        b.extend_from_slice(&SOCK_DIAG_BY_FAMILY.to_ne_bytes());
        b.extend_from_slice(&[0; 10]);
        let mut msg = vec![0u8; 72];
        msg[0] = libc::AF_INET as u8;
        msg[1] = 10;
        msg[4..6].copy_from_slice(&8000u16.to_be_bytes());
        msg[64..68].copy_from_slice(&5u32.to_ne_bytes());
        msg[68..72].copy_from_slice(&99u32.to_ne_bytes());
        b.extend_from_slice(&msg);
        b.extend_from_slice(&20u32.to_ne_bytes());
        b.extend_from_slice(&NLMSG_DONE.to_ne_bytes());
        b.extend_from_slice(&[0; 14]);
        let mut out = Vec::new();
        assert!(parse_diag(&b, &mut out).unwrap());
        assert_eq!(
            out,
            vec![Sock {
                addr: "0.0.0.0".parse().unwrap(),
                port: 8000,
                uid: 5,
                inode: 99
            }]
        );
        let mut e = Vec::new();
        e.extend_from_slice(&20u32.to_ne_bytes());
        e.extend_from_slice(&NLMSG_ERROR.to_ne_bytes());
        e.extend_from_slice(&[0; 10]);
        e.extend_from_slice(&(-(libc::EINVAL)).to_ne_bytes());
        assert_eq!(
            parse_diag(&e, &mut Vec::new()).unwrap_err().raw_os_error(),
            Some(libc::EINVAL)
        );
    }

    #[test]
    fn the_agents_own_listeners_are_left_out() {
        let (errno, port) = listen::listen(4001, "127.0.0.1", 0, 0);
        assert_eq!(errno, 0);
        let listed = table(&mut HashMap::new());
        assert!(
            !listed
                .values()
                .any(|e| e.port == port && e.addr == "127.0.0.1")
        );
        listen::unlisten(4001);
    }

    /// The cost of one poll (cargo test bench_poll -- --ignored --nocapture): a dump with n listeners open.
    #[test]
    #[ignore]
    fn bench_poll() {
        let ls: Vec<TcpListener> = (0..20)
            .map(|_| TcpListener::bind("127.0.0.1:0").unwrap())
            .collect();
        let mut known = table(&mut HashMap::new());
        for (name, f) in [
            ("diag", diag as fn() -> io::Result<Vec<Sock>>),
            ("proc", proc_net),
        ] {
            let t = Instant::now();
            for _ in 0..1000 {
                f().unwrap();
            }
            eprintln!(
                "{name}: {:?} per dump ({} listeners open)",
                t.elapsed() / 1000,
                ls.len()
            );
        }
        let t = Instant::now();
        for _ in 0..1000 {
            known = table(&mut known);
        }
        eprintln!(
            "table (dump, own inodes, no new socket): {:?} per poll",
            t.elapsed() / 1000
        );
    }
}
