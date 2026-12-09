//! Host unix sockets (`host-unix`, docs/design/agent-protocol.md "Host unix sockets"): a host process listening
//! on a unix socket has the agent bind the same path in the guest (replacing the socket file the host process's
//! bind made on the share), so the guest's programs connect to it; a host process connects to a guest program's
//! socket through the agent (UnixConnect). Each connection's bytes go over the agent's channel (UnixData, UnixAck,
//! UnixEnd, UnixClose), at most DEFAULT_WINDOW unacknowledged per direction.
//!
//! One thread per listener blocks in accept (UnixUnlisten shuts the socket down to end it). Each connection is two
//! threads: the reader takes credit before it reads, as a process's output does, and the writer writes what the host
//! sent and acknowledges it once written. Binds and connects run on a thread of their own with the host process's
//! user as the thread's effective one (a socket file is theirs, a peer's SO_PEERCRED says them).

use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::net::Shutdown;
use std::os::fd::AsRawFd;
use std::os::linux::net::SocketAddrExt;
use std::os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt};
use std::os::unix::net::{SocketAddr, UnixListener, UnixStream};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, LazyLock, Mutex};
use std::thread;

use webpod_agent_proto::{GuestMsg, MAX_CHUNK};

use crate::session::{Out, Window};

/// A socket file's path, with the file's device and inode.
type SocketFile = (String, (u64, u64));

struct Listener {
    sock: Arc<UnixListener>,
    /// Its socket file: removed at the end while it is still this one.
    file: Option<SocketFile>,
    /// The accept thread, joined when the listener closes: its handle of the socket goes with it, so that the name
    /// is free once UnixUnlisten is done (an abstract one has no file to replace).
    thread: Option<thread::JoinHandle<()>>,
}

/// What the writer thread does, in the order the host sent it.
enum ToGuest {
    Data(Vec<u8>),
    End,
    Close,
}

struct Conn {
    out: Out,
    /// For the shutdowns; the threads have their own handles.
    stream: UnixStream,
    /// Guest -> host credit.
    window: Window,
    tx: Mutex<Option<Sender<ToGuest>>>,
    /// The guest's EOF was sent (UnixEnd), the host's UnixEnd written: with both the connection is done.
    ended: Mutex<(bool, bool)>,
}

struct State {
    listeners: HashMap<u32, Listener>,
    conns: HashMap<u32, Arc<Conn>>,
    /// Bumped by reset(): a connect that started before it does not answer the next host.
    generation: u64,
}

static STATE: LazyLock<Mutex<State>> = LazyLock::new(|| {
    Mutex::new(State {
        listeners: HashMap::new(),
        conns: HashMap::new(),
        generation: 0,
    })
});
static NEXT_CONN: AtomicU32 = AtomicU32::new(1);

/// The listen backlog, node's.
const BACKLOG: i32 = 511;

/// UnixListen: 0, or bind(2)'s errno.
pub fn listen(req: u32, path: &str, uid: u32, gid: u32, umask: u32, out: &Out) -> i32 {
    let p = path.to_owned();
    let (sock, file) = match as_user(uid, gid, move || bind(&p, umask)) {
        Ok(b) => b,
        Err(e) => return errno(&e),
    };
    let sock = Arc::new(sock);
    let old = STATE.lock().unwrap().listeners.insert(
        req,
        Listener {
            sock: sock.clone(),
            file,
            thread: None,
        },
    );
    if let Some(old) = old {
        close_listener(old);
    }
    // (in the listeners first: a connection accepted at once is for this one)
    let accepting = {
        let (sock, out) = (sock.clone(), out.clone());
        thread::spawn(move || accept_loop(req, &sock, &out))
    };
    if let Some(l) = STATE.lock().unwrap().listeners.get_mut(&req)
        && Arc::ptr_eq(&l.sock, &sock)
    {
        l.thread = Some(accepting);
    }
    0
}

/// UnixUnlisten: the listener closes, its socket file goes; connections accepted already go on.
pub fn unlisten(req: u32) {
    let l = STATE.lock().unwrap().listeners.remove(&req);
    if let Some(l) = l {
        close_listener(l);
    }
}

/// UnixConnect, answered by UnixConnected (on the caller's thread: a connect to a full backlog waits).
pub fn connect(req: u32, path: &str, uid: u32, gid: u32, out: &Out) {
    let generation = STATE.lock().unwrap().generation;
    let p = path.to_owned();
    match as_user(uid, gid, move || connect_to(&p)) {
        Ok(stream) => {
            let conn = NEXT_CONN.fetch_add(1, Ordering::Relaxed);
            start(
                conn,
                stream,
                out,
                GuestMsg::UnixConnected {
                    req,
                    errno: 0,
                    conn,
                },
                |st| st.generation == generation,
            );
        }
        Err(e) => {
            let st = STATE.lock().unwrap();
            if st.generation == generation {
                out.send(GuestMsg::UnixConnected {
                    req,
                    errno: errno(&e),
                    conn: 0,
                })
                .ok();
            }
        }
    }
}

/// UnixData: written by the connection's writer thread, then acknowledged.
pub fn data(conn: u32, data: Vec<u8>) {
    to_guest(conn, ToGuest::Data(data));
}

/// UnixAck: the host took that much of the guest's data.
pub fn ack(conn: u32, bytes: u32) {
    if let Some(c) = STATE.lock().unwrap().conns.get(&conn) {
        c.window.release(bytes);
    }
}

/// UnixEnd: the host side's shutdown, once what it sent before is written.
pub fn end(conn: u32) {
    to_guest(conn, ToGuest::End);
}

/// UnixClose: what the host sent before is still written, then the socket closes; nothing more is read from it.
pub fn close(conn: u32) {
    let c = STATE.lock().unwrap().conns.remove(&conn);
    if let Some(c) = c {
        c.window.close();
        c.stream.shutdown(Shutdown::Read).ok();
        if let Some(tx) = c.tx.lock().unwrap().take() {
            tx.send(ToGuest::Close).ok();
        }
    }
}

/// The host went away or was replaced (Resume): every listener and connection ends, nothing more is sent.
pub fn reset() {
    let (listeners, conns): (Vec<_>, Vec<_>) = {
        let mut st = STATE.lock().unwrap();
        st.generation += 1;
        (
            st.listeners.drain().map(|(_, l)| l).collect(),
            st.conns.drain().map(|(_, c)| c).collect(),
        )
    };
    for l in listeners {
        close_listener(l);
    }
    for c in conns {
        finish(&c);
    }
}

fn to_guest(conn: u32, item: ToGuest) {
    if let Some(c) = STATE.lock().unwrap().conns.get(&conn)
        && let Some(tx) = c.tx.lock().unwrap().as_ref()
    {
        tx.send(item).ok();
    }
}

fn errno(e: &io::Error) -> i32 {
    e.raw_os_error().unwrap_or(match e.kind() {
        // std's own checks: a path too long for sun_path, a NUL in it.
        io::ErrorKind::InvalidInput => libc::EINVAL,
        _ => libc::EIO,
    })
}

/// Runs `f` on a thread whose effective user and group are `uid`/`gid` (only that thread's: the raw syscalls, not
/// libc's, which change every thread's). An agent that is not root runs it as itself.
fn as_user<T: Send + 'static>(
    uid: u32,
    gid: u32,
    f: impl FnOnce() -> io::Result<T> + Send + 'static,
) -> io::Result<T> {
    // SAFETY: geteuid cannot fail.
    if unsafe { libc::geteuid() } != 0 || (uid == 0 && gid == 0) {
        return f();
    }
    thread::spawn(move || {
        let groups = [gid];
        // SAFETY: plain syscalls on this thread's credentials; `groups` outlives the call.
        unsafe {
            if libc::syscall(libc::SYS_setgroups, 1, groups.as_ptr()) != 0
                || libc::syscall(libc::SYS_setresgid, -1i32, gid, -1i32) != 0
                || libc::syscall(libc::SYS_setresuid, -1i32, uid, -1i32) != 0
            {
                return Err(io::Error::last_os_error());
            }
        }
        f()
    })
    .join()
    .unwrap_or_else(|_| Err(io::Error::other("the bind's thread panicked")))
}

fn abstract_addr(name: &str) -> io::Result<SocketAddr> {
    SocketAddr::from_abstract_name(name.as_bytes())
}

fn bind(path: &str, umask: u32) -> io::Result<(UnixListener, Option<SocketFile>)> {
    if let Some(name) = path.strip_prefix('\0') {
        let l = UnixListener::bind_addr(&abstract_addr(name)?)?;
        backlog(&l);
        return Ok((l, None));
    }
    if !path.starts_with('/') {
        return Err(io::Error::from_raw_os_error(libc::EINVAL));
    }
    let l = match UnixListener::bind(path) {
        Err(e) if e.kind() == io::ErrorKind::AddrInUse && stale(path) => {
            std::fs::remove_file(path)?;
            UnixListener::bind(path)?
        }
        r => r?,
    };
    backlog(&l);
    // As the host process's bind made it (the agent's own umask is not theirs).
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o777 & !umask)).ok();
    let m = std::fs::symlink_metadata(path)?;
    Ok((l, Some((path.to_owned(), (m.dev(), m.ino())))))
}

fn backlog(l: &UnixListener) {
    // SAFETY: listen(2) again on a listening socket we own only changes its backlog.
    unsafe { libc::listen(l.as_raw_fd(), BACKLOG) };
}

/// A socket file no socket of the guest's listens on: the host process's bind made it on the share, or one left by a
/// process that died. A connect that does not wait tells: refused, it is stale; taken (or a full backlog), it is not.
fn stale(path: &str) -> bool {
    let is_socket = std::fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_socket());
    if !is_socket {
        return false;
    }
    // SAFETY: socket(2); the fd is owned from here on.
    let fd = unsafe {
        libc::socket(
            libc::AF_UNIX,
            libc::SOCK_STREAM | libc::SOCK_NONBLOCK | libc::SOCK_CLOEXEC,
            0,
        )
    };
    if fd < 0 {
        return false;
    }
    // SAFETY: fd is a socket we just made.
    let fd = unsafe { <std::os::fd::OwnedFd as std::os::fd::FromRawFd>::from_raw_fd(fd) };
    // SAFETY: an all-zero sockaddr_un is valid; the path is copied in within its bounds.
    let mut addr: libc::sockaddr_un = unsafe { std::mem::zeroed() };
    addr.sun_family = libc::AF_UNIX as libc::sa_family_t;
    let bytes = path.as_bytes();
    if bytes.len() >= addr.sun_path.len() {
        return false;
    }
    for (d, s) in addr.sun_path.iter_mut().zip(bytes) {
        *d = *s as libc::c_char;
    }
    // SAFETY: connect(2) with a valid sockaddr_un and its size.
    let r = unsafe {
        libc::connect(
            fd.as_raw_fd(),
            (&raw const addr).cast(),
            std::mem::size_of::<libc::sockaddr_un>() as libc::socklen_t,
        )
    };
    r != 0 && io::Error::last_os_error().raw_os_error() == Some(libc::ECONNREFUSED)
}

fn connect_to(path: &str) -> io::Result<UnixStream> {
    match path.strip_prefix('\0') {
        Some(name) => UnixStream::connect_addr(&abstract_addr(name)?),
        None => UnixStream::connect(path),
    }
}

/// Ends the accept (Linux: accept on a shut down unix socket fails with EINVAL) and closes the socket (the accept
/// thread's handle with its end, then this one), and removes the socket file if it is still the one bound.
fn close_listener(mut l: Listener) {
    // SAFETY: shutdown(2) on a socket we own.
    unsafe { libc::shutdown(l.sock.as_raw_fd(), libc::SHUT_RDWR) };
    if let Some(t) = l.thread.take() {
        t.join().ok();
    }
    if let Some((path, id)) = l.file.take()
        && std::fs::symlink_metadata(&path).is_ok_and(|m| (m.dev(), m.ino()) == id)
    {
        std::fs::remove_file(&path).ok();
    }
}

fn accept_loop(req: u32, sock: &Arc<UnixListener>, out: &Out) {
    loop {
        match sock.accept() {
            Ok((s, _)) => {
                let conn = NEXT_CONN.fetch_add(1, Ordering::Relaxed);
                start(conn, s, out, GuestMsg::UnixAccepted { req, conn }, |st| {
                    st.listeners
                        .get(&req)
                        .is_some_and(|l| Arc::ptr_eq(&l.sock, sock))
                });
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            // Shut down by UnixUnlisten or reset (or out of fds: the guest's connect fails).
            Err(_) => return,
        }
    }
}

/// A connection: `first` (its UnixAccepted or UnixConnected) goes before anything else of it, if `still` holds (else
/// the listener or the host it was for is gone, and the connection with it).
fn start(
    id: u32,
    stream: UnixStream,
    out: &Out,
    first: GuestMsg,
    still: impl FnOnce(&State) -> bool,
) {
    let (Ok(reader), Ok(writer), Ok(own)) =
        (stream.try_clone(), stream.try_clone(), stream.try_clone())
    else {
        return;
    };
    let (tx, rx) = mpsc::channel();
    let conn = Arc::new(Conn {
        out: out.clone(),
        stream: own,
        window: Window::new(),
        tx: Mutex::new(Some(tx)),
        ended: Mutex::new((false, false)),
    });
    {
        let mut st = STATE.lock().unwrap();
        if !still(&st) || out.send(first).is_err() {
            return;
        }
        st.conns.insert(id, conn.clone());
    }
    drop(stream);
    thread::spawn({
        let conn = conn.clone();
        move || read_loop(id, &conn, reader)
    });
    thread::spawn(move || write_loop(id, &conn, rx, writer));
}

/// Sends `msg` if `conn` is still the connection `id` (not closed, not ended by a reset meanwhile).
fn send(id: u32, conn: &Arc<Conn>, msg: GuestMsg) -> bool {
    let st = STATE.lock().unwrap();
    st.conns.get(&id).is_some_and(|c| Arc::ptr_eq(c, conn)) && conn.out.send(msg).is_ok()
}

/// Takes `conn` out of the connections if it is still `id`; true if it was.
fn remove(id: u32, conn: &Arc<Conn>) -> bool {
    let mut st = STATE.lock().unwrap();
    if st.conns.get(&id).is_some_and(|c| Arc::ptr_eq(c, conn)) {
        st.conns.remove(&id);
        true
    } else {
        false
    }
}

/// Nothing more goes either way: both threads end.
fn finish(conn: &Conn) {
    conn.window.close();
    conn.tx.lock().unwrap().take();
    conn.stream.shutdown(Shutdown::Both).ok();
}

/// An error on the guest's socket (a reset, a write to a closed peer): the host is told, the connection ends.
fn fail(id: u32, conn: &Arc<Conn>) {
    {
        let mut st = STATE.lock().unwrap();
        if st.conns.get(&id).is_some_and(|c| Arc::ptr_eq(c, conn)) {
            st.conns.remove(&id);
            conn.out.send(GuestMsg::UnixClose { conn: id }).ok();
        }
    }
    finish(conn);
}

/// One direction is done (`guest`: the guest's EOF went to the host; else the host's end was written); both, and the
/// connection is.
fn half(id: u32, conn: &Arc<Conn>, guest: bool) {
    let done = {
        let mut e = conn.ended.lock().unwrap();
        if guest {
            e.0 = true;
        } else {
            e.1 = true;
        }
        e.0 && e.1
    };
    if done && remove(id, conn) {
        finish(conn);
    }
}

fn read_loop(id: u32, conn: &Arc<Conn>, mut s: UnixStream) {
    while let Some(credit) = conn.window.take(MAX_CHUNK as u32) {
        let mut buf = vec![0u8; credit as usize];
        match s.read(&mut buf) {
            Ok(0) => {
                if send(id, conn, GuestMsg::UnixEnd { conn: id }) {
                    half(id, conn, true);
                }
                return;
            }
            Ok(n) => {
                conn.window.release(credit - n as u32);
                buf.truncate(n);
                if !send(
                    id,
                    conn,
                    GuestMsg::UnixData {
                        conn: id,
                        data: buf,
                    },
                ) {
                    return;
                }
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => conn.window.release(credit),
            Err(_) => return fail(id, conn),
        }
    }
}

fn write_loop(id: u32, conn: &Arc<Conn>, rx: Receiver<ToGuest>, mut s: UnixStream) {
    for item in rx {
        match item {
            ToGuest::Data(d) => {
                if s.write_all(&d).is_err() {
                    return fail(id, conn);
                }
                send(
                    id,
                    conn,
                    GuestMsg::UnixAck {
                        conn: id,
                        bytes: d.len() as u32,
                    },
                );
            }
            ToGuest::End => {
                s.shutdown(Shutdown::Write).ok();
                return half(id, conn, false);
            }
            ToGuest::Close => {
                s.shutdown(Shutdown::Both).ok();
                return;
            }
        }
    }
}
