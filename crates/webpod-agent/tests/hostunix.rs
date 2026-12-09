//! Host unix sockets end to end: the real agent (--stdio, a fake host here) binds a host process's unix socket path
//! in the "guest" (this machine's file system), takes the guest's connections to it, and connects host processes to
//! guest sockets; the bytes go over the agent channel.
#![cfg(target_os = "linux")]

use std::cell::RefCell;
use std::collections::VecDeque;
use std::io::{BufReader, ErrorKind, Read, Write};
use std::net::Shutdown;
use std::os::fd::AsRawFd;
use std::os::linux::net::SocketAddrExt;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::os::unix::net::{SocketAddr, UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::{Duration, Instant};

use webpod_agent_proto::{
    DEFAULT_WINDOW, GuestMsg, HostMsg, PROTOCOL_VERSION, read_message, write_message,
};

const TIMEOUT: Duration = Duration::from_secs(10);

struct Agent {
    child: Child,
    tx: Option<ChildStdin>,
    rx: Receiver<GuestMsg>,
    /// Received, not taken yet.
    pending: RefCell<VecDeque<GuestMsg>>,
}

impl Agent {
    fn start() -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_webpod-agent"))
            .arg("--stdio")
            .env(
                "WEBPOD_HOSTEXEC_SOCK",
                std::env::temp_dir().join(format!(
                    "webpod-hu-{}-{:?}.sock",
                    std::process::id(),
                    thread::current().id()
                )),
            )
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let tx = child.stdin.take();
        let mut out = BufReader::new(child.stdout.take().unwrap());
        let (msg_tx, rx) = mpsc::channel();
        thread::spawn(move || {
            while let Ok(Some(m)) = read_message::<GuestMsg, _>(&mut out) {
                if msg_tx.send(m).is_err() {
                    return;
                }
            }
        });
        let mut a = Agent {
            child,
            tx,
            rx,
            pending: RefCell::default(),
        };
        a.hello();
        a.send(HostMsg::Hello {
            version: PROTOCOL_VERSION,
        });
        a
    }

    fn hello(&self) {
        match self.take(|m| matches!(m, GuestMsg::Hello { .. })) {
            GuestMsg::Hello { agent, .. } => {
                assert!(agent.split(' ').any(|w| w == "host-unix"), "{agent}")
            }
            _ => unreachable!(),
        }
    }

    fn send(&mut self, msg: HostMsg) {
        write_message(self.tx.as_mut().unwrap(), &msg).unwrap();
    }

    /// The first message `want` takes, the ones received before it kept for later.
    fn take(&self, want: impl Fn(&GuestMsg) -> bool) -> GuestMsg {
        self.take_within(TIMEOUT, want)
            .expect("the agent did not send it in time")
    }

    fn take_within(&self, limit: Duration, want: impl Fn(&GuestMsg) -> bool) -> Option<GuestMsg> {
        let mut pending = self.pending.borrow_mut();
        if let Some(i) = pending.iter().position(&want) {
            return pending.remove(i);
        }
        let until = Instant::now() + limit;
        loop {
            let left = until.saturating_duration_since(Instant::now());
            match self.rx.recv_timeout(left) {
                Ok(m) if want(&m) => return Some(m),
                Ok(m) => pending.push_back(m),
                Err(_) => return None,
            }
        }
    }

    /// UnixListen, answered: its errno.
    fn listen(&mut self, req: u32, path: &str, uid: u32, gid: u32, umask: u32) -> i32 {
        self.send(HostMsg::UnixListen {
            req,
            path: path.into(),
            uid,
            gid,
            umask,
        });
        match self.take(|m| matches!(m, GuestMsg::UnixListening { req: r, .. } if *r == req)) {
            GuestMsg::UnixListening { errno, .. } => errno,
            _ => unreachable!(),
        }
    }

    /// The next UnixAccepted of listener `req`: its connection.
    fn accepted(&self, req: u32) -> u32 {
        match self.take(|m| matches!(m, GuestMsg::UnixAccepted { req: r, .. } if *r == req)) {
            GuestMsg::UnixAccepted { conn, .. } => conn,
            _ => unreachable!(),
        }
    }

    /// UnixConnect, answered: (errno, conn).
    fn connect(&mut self, req: u32, path: &str, uid: u32, gid: u32) -> (i32, u32) {
        self.send(HostMsg::UnixConnect {
            req,
            path: path.into(),
            uid,
            gid,
        });
        match self.take(|m| matches!(m, GuestMsg::UnixConnected { req: r, .. } if *r == req)) {
            GuestMsg::UnixConnected { errno, conn, .. } => (errno, conn),
            _ => unreachable!(),
        }
    }

    /// Exactly `n` bytes of the guest's UnixData for `conn`, acknowledged.
    fn read(&mut self, conn: u32, n: usize) -> Vec<u8> {
        let mut got = Vec::new();
        while got.len() < n {
            match self.take(|m| matches!(m, GuestMsg::UnixData { conn: c, .. } if *c == conn)) {
                GuestMsg::UnixData { data, .. } => {
                    self.send(HostMsg::UnixAck {
                        conn,
                        bytes: data.len() as u32,
                    });
                    got.extend(data);
                }
                _ => unreachable!(),
            }
        }
        assert_eq!(got.len(), n);
        got
    }

    fn write(&mut self, conn: u32, data: &[u8]) {
        self.send(HostMsg::UnixData {
            conn,
            data: data.to_vec(),
        });
    }

    fn ended(&self, conn: u32) {
        self.take(|m| matches!(m, GuestMsg::UnixEnd { conn: c } if *c == conn));
    }
}

impl Drop for Agent {
    fn drop(&mut self) {
        self.child.kill().ok();
        self.child.wait().ok();
    }
}

/// A directory of its own for a test's socket files.
fn dir(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("webpod-hu-{name}-{}", std::process::id()));
    std::fs::remove_dir_all(&d).ok();
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn s(p: &Path) -> &str {
    p.to_str().unwrap()
}

/// A socket file nobody listens on (as the host process's bind leaves it on the share).
fn stale_socket(path: &Path) {
    drop(UnixListener::bind(path).unwrap());
    // (another test's agent that is starting may hold the socket for a moment: between its fork and its exec)
    soon(
        "the dropped listener still listens",
        || matches!(UnixStream::connect(path), Err(e) if e.kind() == ErrorKind::ConnectionRefused),
    );
}

fn client(path: &Path) -> UnixStream {
    let c = UnixStream::connect(path).unwrap();
    c.set_read_timeout(Some(TIMEOUT)).unwrap();
    c
}

fn read_n(s: &mut UnixStream, n: usize) -> Vec<u8> {
    let mut b = vec![0; n];
    s.read_exact(&mut b).unwrap();
    b
}

fn soon(what: &str, mut f: impl FnMut() -> bool) {
    let until = Instant::now() + TIMEOUT;
    while !f() {
        assert!(Instant::now() < until, "{what}");
        thread::sleep(Duration::from_millis(20));
    }
}

fn is_root() -> bool {
    // SAFETY: geteuid cannot fail.
    unsafe { libc::geteuid() == 0 }
}

#[test]
fn a_guest_connection_reaches_the_host_listener() {
    let mut a = Agent::start();
    let d = dir("accept");
    let path = d.join("ipc.sock");
    stale_socket(&path);
    assert_eq!(a.listen(1, s(&path), 0, 0, 0o022), 0);
    assert_eq!(
        std::fs::symlink_metadata(&path)
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o755
    );
    let mut c = client(&path);
    let conn = a.accepted(1);
    c.write_all(b"ping").unwrap();
    assert_eq!(a.read(conn, 4), b"ping");
    a.write(conn, b"pong");
    assert_eq!(read_n(&mut c, 4), b"pong");
    a.take(|m| matches!(m, GuestMsg::UnixAck { conn: c, bytes: 4 } if *c == conn));
    // Half-close goes through both ways.
    c.shutdown(Shutdown::Write).unwrap();
    a.ended(conn);
    a.write(conn, b"bye");
    a.send(HostMsg::UnixEnd { conn });
    let mut tail = Vec::new();
    c.read_to_end(&mut tail).unwrap();
    assert_eq!(tail, b"bye");
    // A second connection, at once.
    let mut c2 = client(&path);
    let conn2 = a.accepted(1);
    assert_ne!(conn2, conn);
    a.write(conn2, b"2");
    assert_eq!(read_n(&mut c2, 1), b"2");
}

#[test]
fn a_taken_or_unusable_path_is_an_error() {
    let mut a = Agent::start();
    let d = dir("taken");
    // A guest program listens there.
    let held = d.join("held.sock");
    let _guest = UnixListener::bind(&held).unwrap();
    assert_eq!(a.listen(1, s(&held), 0, 0, 0), libc::EADDRINUSE);
    assert!(
        UnixStream::connect(&held).is_ok(),
        "the guest's listener was replaced"
    );
    // Not a socket.
    let file = d.join("file");
    std::fs::write(&file, "x").unwrap();
    assert_eq!(a.listen(2, s(&file), 0, 0, 0), libc::EADDRINUSE);
    assert_eq!(std::fs::read(&file).unwrap(), b"x");
    // No such directory; not absolute.
    assert_eq!(a.listen(3, s(&d.join("no/x.sock")), 0, 0, 0), libc::ENOENT);
    assert_eq!(a.listen(4, "x.sock", 0, 0, 0), libc::EINVAL);
}

#[test]
fn unlisten_removes_the_socket_file_and_keeps_connections() {
    let mut a = Agent::start();
    let d = dir("unlisten");
    let path = d.join("u.sock");
    assert_eq!(a.listen(1, s(&path), 0, 0, 0), 0);
    let mut c = client(&path);
    let conn = a.accepted(1);
    a.send(HostMsg::UnixUnlisten { req: 1 });
    soon("the socket file is still there", || !path.exists());
    assert_eq!(
        UnixStream::connect(&path).unwrap_err().kind(),
        ErrorKind::NotFound
    );
    c.write_all(b"still").unwrap();
    assert_eq!(a.read(conn, 5), b"still");
    a.write(conn, b"here");
    assert_eq!(read_n(&mut c, 4), b"here");
    // A socket file someone else bound there meanwhile stays.
    assert_eq!(a.listen(2, s(&path), 0, 0, 0), 0);
    std::fs::remove_file(&path).unwrap();
    let other = UnixListener::bind(&path).unwrap();
    a.send(HostMsg::UnixUnlisten { req: 2 });
    a.send(HostMsg::UnixUnlisten { req: 77 });
    assert_eq!(a.listen(3, s(&d.join("next.sock")), 0, 0, 0), 0);
    assert!(path.exists());
    drop(other);
    // Listen, close, listen on one path.
    let again = d.join("again.sock");
    for req in 10..20 {
        assert_eq!(a.listen(req, s(&again), 0, 0, 0), 0, "round {req}");
        a.send(HostMsg::UnixUnlisten { req });
    }
    assert_eq!(a.listen(30, s(&again), 0, 0, 0), 0);
    let _c = client(&again);
    a.accepted(30);
}

#[test]
fn a_host_connect_reaches_a_guest_socket() {
    let mut a = Agent::start();
    let d = dir("connect");
    let path = d.join("app.sock");
    let server = UnixListener::bind(&path).unwrap();
    let (errno, conn) = a.connect(5, s(&path), 0, 0);
    assert_eq!(errno, 0);
    let (mut inside, _) = server.accept().unwrap();
    inside.set_read_timeout(Some(TIMEOUT)).unwrap();
    a.write(conn, b"GET /");
    assert_eq!(read_n(&mut inside, 5), b"GET /");
    inside.write_all(b"200").unwrap();
    assert_eq!(a.read(conn, 3), b"200");
    // The host's close: what it sent before still arrives, then EOF; the guest's writes then fail.
    a.write(conn, b"last");
    a.send(HostMsg::UnixClose { conn });
    let mut rest = Vec::new();
    inside.read_to_end(&mut rest).unwrap();
    assert_eq!(rest, b"last");
    soon("a write to the closed connection succeeds", || {
        inside.write_all(b"x").is_err()
    });
    // Nothing there; nobody listens.
    assert_eq!(a.connect(6, s(&d.join("none.sock")), 0, 0).0, libc::ENOENT);
    let stale = d.join("stale.sock");
    stale_socket(&stale);
    assert_eq!(a.connect(7, s(&stale), 0, 0), (libc::ECONNREFUSED, 0));
}

#[test]
fn the_guest_closing_ends_the_connection() {
    let mut a = Agent::start();
    let d = dir("close");
    let path = d.join("c.sock");
    assert_eq!(a.listen(1, s(&path), 0, 0, 0), 0);
    let c = client(&path);
    let conn = a.accepted(1);
    drop(c);
    a.ended(conn);
    // Written to a socket nobody has any more: EPIPE, the host is told.
    a.write(conn, b"anyone?");
    a.take(|m| matches!(m, GuestMsg::UnixClose { conn: c } if *c == conn));
    // A guest that closes with bytes it did not read: a reset.
    let mut c = client(&path);
    let conn = a.accepted(1);
    a.write(conn, b"unread");
    a.take(|m| matches!(m, GuestMsg::UnixAck { conn: c, .. } if *c == conn));
    c.write_all(b"x").unwrap();
    drop(c);
    let m = a.take(|m| {
        matches!(m, GuestMsg::UnixClose { conn: c } | GuestMsg::UnixEnd { conn: c } if *c == conn)
    });
    assert!(matches!(
        m,
        GuestMsg::UnixClose { .. } | GuestMsg::UnixEnd { .. }
    ));
}

#[test]
fn the_guest_writer_waits_for_the_hosts_credit() {
    let mut a = Agent::start();
    let d = dir("credit");
    let path = d.join("big.sock");
    assert_eq!(a.listen(1, s(&path), 0, 0, 0), 0);
    let c = client(&path);
    let conn = a.accepted(1);
    let big: Vec<u8> = (0..4u32 << 20).map(|i| (i % 251) as u8).collect();
    let (b2, mut c2) = (big.clone(), c.try_clone().unwrap());
    let w = thread::spawn(move || {
        c2.write_all(&b2).unwrap();
        c2.shutdown(Shutdown::Write).unwrap();
    });
    // Without acks: one window's worth, no more.
    let mut first = Vec::new();
    while first.len() < DEFAULT_WINDOW as usize {
        match a.take(|m| matches!(m, GuestMsg::UnixData { conn: c, .. } if *c == conn)) {
            GuestMsg::UnixData { data, .. } => first.extend(data),
            _ => unreachable!(),
        }
    }
    assert_eq!(first.len(), DEFAULT_WINDOW as usize);
    assert!(
        a.take_within(Duration::from_millis(300), |m| matches!(
            m,
            GuestMsg::UnixData { .. }
        ))
        .is_none(),
        "data beyond the window"
    );
    a.send(HostMsg::UnixAck {
        conn,
        bytes: DEFAULT_WINDOW,
    });
    let rest = a.read(conn, big.len() - first.len());
    a.ended(conn);
    first.extend(rest);
    assert!(first == big);
    w.join().unwrap();
    // The other way: a big write arrives whole (at most MAX_CHUNK a frame).
    for chunk in big[..1 << 20].chunks(webpod_agent_proto::MAX_CHUNK) {
        a.write(conn, chunk);
    }
    let mut c3 = c.try_clone().unwrap();
    assert!(read_n(&mut c3, 1 << 20) == big[..1 << 20]);
}

#[test]
fn abstract_names_are_bound_too() {
    let mut a = Agent::start();
    let name = format!("webpod-hu-abstract-{}", std::process::id());
    assert_eq!(a.listen(1, &format!("\0{name}"), 0, 0, 0), 0);
    let addr = SocketAddr::from_abstract_name(name.as_bytes()).unwrap();
    let mut c = UnixStream::connect_addr(&addr).unwrap();
    c.set_read_timeout(Some(TIMEOUT)).unwrap();
    let conn = a.accepted(1);
    a.write(conn, b"abs");
    assert_eq!(read_n(&mut c, 3), b"abs");
    a.send(HostMsg::UnixUnlisten { req: 1 });
    // Free again: a guest program binds it (another test's agent that is starting may hold the socket for a moment).
    let mut free = None;
    soon("the abstract name is still bound", || {
        free = UnixListener::bind_addr(&addr).ok();
        free.is_some()
    });
    // And connected to.
    let server = free.unwrap();
    let (errno, _) = a.connect(2, &format!("\0{name}"), 0, 0);
    assert_eq!(errno, 0);
    server.accept().unwrap();
}

#[test]
fn resume_and_disconnect_close_everything() {
    let mut a = Agent::start();
    let d = dir("resume");
    let path = d.join("r.sock");
    assert_eq!(a.listen(1, s(&path), 0, 0, 0), 0);
    let mut c = client(&path);
    a.accepted(1);
    a.send(HostMsg::Resume);
    a.hello();
    soon("the socket file is still there", || !path.exists());
    let mut b = [0u8; 1];
    assert!(matches!(c.read(&mut b), Ok(0) | Err(_)));
    // The host goes away: the same.
    assert_eq!(a.listen(2, s(&path), 0, 0, 0), 0);
    a.tx = None;
    soon("the socket file is still there", || !path.exists());
}

/// As root, the agent binds and connects as the host process's user: the socket file is theirs, a client's
/// SO_PEERCRED says them, and a socket they may not write to is EACCES.
#[test]
fn binds_and_connects_as_the_processes_user() {
    if !is_root() {
        eprintln!("skipped: not root");
        return;
    }
    let mut a = Agent::start();
    let d = dir("user");
    std::fs::set_permissions(&d, std::fs::Permissions::from_mode(0o1777)).unwrap();
    let path = d.join("mine.sock");
    assert_eq!(a.listen(1, s(&path), 1000, 1001, 0o077), 0);
    let m = std::fs::symlink_metadata(&path).unwrap();
    assert_eq!((m.uid(), m.gid(), m.mode() & 0o777), (1000, 1001, 0o700));
    let c = client(&path);
    a.accepted(1);
    let mut cred = libc::ucred {
        pid: 0,
        uid: 0,
        gid: 0,
    };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    // SAFETY: getsockopt into a ucred of the given size.
    let r = unsafe {
        libc::getsockopt(
            c.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&raw mut cred).cast(),
            &mut len,
        )
    };
    assert_eq!(r, 0);
    assert_eq!((cred.uid, cred.gid), (1000, 1001));
    // root's socket, mode 0700: not for user 1000.
    let private = d.join("root.sock");
    let _server = UnixListener::bind(&private).unwrap();
    std::fs::set_permissions(&private, std::fs::Permissions::from_mode(0o700)).unwrap();
    assert_eq!(a.connect(2, s(&private), 1000, 1000).0, libc::EACCES);
    assert_eq!(a.connect(3, s(&private), 0, 0).0, 0);
    // A directory user 1000 may not write to.
    let closed = d.join("closed");
    std::fs::create_dir(&closed).unwrap();
    std::fs::set_permissions(&closed, std::fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(
        a.listen(4, s(&closed.join("x.sock")), 1000, 1000, 0),
        libc::EACCES
    );
}
