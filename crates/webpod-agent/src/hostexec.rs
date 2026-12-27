//! Host mode: the agent side of the \`node\` shim (src/shim.rs). A shim connects to the
//! host-exec socket and hands over its argv, env, cwd and fds 0/1/2 (SCM_RIGHTS); the agent asks the
//! host to run it (GuestMsg::HostSpawn), then carries the process's stdio between those fds and the
//! host, and tells the shim how it ended (or to run the guest's node instead: Fallback).
//!
//! The agent never reads fd 0 beyond the credit the host gives (HostStdinAck, starting at 0), and
//! closes its copies of the shim's fds before it reports the exit, so \`node x | cat\` ends as usual.

use std::collections::HashMap;
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, OwnedFd, RawFd};
use std::os::unix::net::{UnixListener, UnixStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Condvar, LazyLock, Mutex};
use std::thread::{self, JoinHandle};

use webpod_agent_proto::{
    ExitStatus, GuestMsg, HostMsg, HostRunner, HostSpawnRequest, LANDLOCK_RUNNER, MAX_CHUNK,
    MAX_FRAME, Message, OutputStream, PtySize, STDIO_RUNNER,
};

use crate::session::Out;
use crate::sys;

pub const DEFAULT_SOCKET: &str = "/run/webpod/hostexec.sock";

/// The socket path: \`WEBPOD_HOSTEXEC_SOCK\`, else [\`DEFAULT_SOCKET\`].
pub fn socket_path() -> String {
    std::env::var("WEBPOD_HOSTEXEC_SOCK").unwrap_or_else(|_| DEFAULT_SOCKET.into())
}

// ---- the shim <-> agent messages (local to the guest: u32 LE length, tag, fields) ----

/// Shim -> agent.
#[derive(Debug, PartialEq, Eq)]
pub enum ToAgent {
    /// With the shim's fds 0, 1, 2 attached. \`entry\`: the script, resolved (none for -e / -p).
    Spawn {
        argv: Vec<String>,
        env: Vec<(String, String)>,
        cwd: String,
        entry: Option<String>,
    },
    Signal(u8),
}

/// Agent -> shim.
#[derive(Debug, PartialEq, Eq)]
pub enum ToShim {
    Started,
    Fallback(String),
    Exited(ExitStatus),
}

fn put_str(out: &mut Vec<u8>, s: &str) {
    out.extend_from_slice(&(s.len() as u32).to_le_bytes());
    out.extend_from_slice(s.as_bytes());
}

fn frame(body: Vec<u8>) -> Vec<u8> {
    let mut out = (body.len() as u32).to_le_bytes().to_vec();
    out.extend(body);
    out
}

struct Fields<'a>(&'a [u8]);

impl Fields<'_> {
    fn take(&mut self, n: usize) -> io::Result<&[u8]> {
        if self.0.len() < n {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "truncated host-exec message",
            ));
        }
        let (h, t) = self.0.split_at(n);
        self.0 = t;
        Ok(h)
    }
    fn u8(&mut self) -> io::Result<u8> {
        Ok(self.take(1)?[0])
    }
    fn u32(&mut self) -> io::Result<u32> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap()))
    }
    fn str(&mut self) -> io::Result<String> {
        let n = self.u32()? as usize;
        String::from_utf8(self.take(n)?.to_vec())
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "bad UTF-8"))
    }
    fn count(&mut self) -> io::Result<usize> {
        let n = self.u32()? as usize;
        if n > self.0.len() / 4 {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "bad count"));
        }
        Ok(n)
    }
}

impl ToAgent {
    pub fn to_frame(&self) -> Vec<u8> {
        let mut b = Vec::new();
        match self {
            ToAgent::Spawn {
                argv,
                env,
                cwd,
                entry,
            } => {
                b.push(1);
                b.extend_from_slice(&(argv.len() as u32).to_le_bytes());
                argv.iter().for_each(|a| put_str(&mut b, a));
                b.extend_from_slice(&(env.len() as u32).to_le_bytes());
                for (k, v) in env {
                    put_str(&mut b, k);
                    put_str(&mut b, v);
                }
                put_str(&mut b, cwd);
                match entry {
                    Some(e) => {
                        b.push(1);
                        put_str(&mut b, e);
                    }
                    None => b.push(0),
                }
            }
            ToAgent::Signal(sig) => b.extend([2, *sig]),
        }
        frame(b)
    }

    fn decode(body: &[u8]) -> io::Result<Self> {
        let mut f = Fields(body);
        Ok(match f.u8()? {
            1 => {
                let argv = (0..f.count()?)
                    .map(|_| f.str())
                    .collect::<io::Result<_>>()?;
                let env = (0..f.count()?)
                    .map(|_| Ok((f.str()?, f.str()?)))
                    .collect::<io::Result<_>>()?;
                let cwd = f.str()?;
                let entry = if f.u8()? == 1 { Some(f.str()?) } else { None };
                ToAgent::Spawn {
                    argv,
                    env,
                    cwd,
                    entry,
                }
            }
            2 => ToAgent::Signal(f.u8()?),
            t => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("host-exec tag {t}"),
                ));
            }
        })
    }
}

impl ToShim {
    pub fn to_frame(&self) -> Vec<u8> {
        let mut b = Vec::new();
        match self {
            ToShim::Started => b.push(0x81),
            ToShim::Fallback(reason) => {
                b.push(0x82);
                put_str(&mut b, reason);
            }
            ToShim::Exited(ExitStatus::Code(c)) => {
                b.extend([0x83, 0]);
                b.extend_from_slice(&c.to_le_bytes());
            }
            ToShim::Exited(ExitStatus::Signal(s)) => {
                b.extend([0x83, 1]);
                b.extend_from_slice(&i32::from(*s).to_le_bytes());
            }
        }
        frame(b)
    }

    pub fn decode(body: &[u8]) -> io::Result<Self> {
        let mut f = Fields(body);
        Ok(match f.u8()? {
            0x81 => ToShim::Started,
            0x82 => ToShim::Fallback(f.str()?),
            0x83 => {
                let kind = f.u8()?;
                let v = f.u32()? as i32;
                ToShim::Exited(if kind == 1 {
                    ExitStatus::Signal(v as u8)
                } else {
                    ExitStatus::Code(v)
                })
            }
            t => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("host-exec tag {t}"),
                ));
            }
        })
    }
}

/// Reads one frame body; \`None\` at EOF between frames.
pub fn read_frame(r: &mut impl Read) -> io::Result<Option<Vec<u8>>> {
    let mut head = [0u8; 4];
    let mut got = 0;
    while got < 4 {
        match r.read(&mut head[got..])? {
            0 if got == 0 => return Ok(None),
            0 => return Err(io::ErrorKind::UnexpectedEof.into()),
            n => got += n,
        }
    }
    let len = u32::from_le_bytes(head) as usize;
    if len == 0 || len > 2 * MAX_FRAME {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "bad host-exec frame",
        ));
    }
    let mut body = vec![0; len];
    r.read_exact(&mut body)?;
    Ok(Some(body))
}

// ---- the agent side ----

/// What the host said it can run (HostExecInfo).
struct Info {
    node: bool,
    /// Its runners: `node`, and what an older host does not run (`node --test`, `node --watch`: shim.rs runners_needed).
    runners: Vec<String>,
    mounts: Vec<String>,
    excludes: Vec<String>,
}

/// Stdin credit from the host; \`closed\` once the process is over.
#[derive(Default)]
struct Credit {
    state: Mutex<(u32, bool)>,
    cond: Condvar,
}

/// A writer thread's queue: what to write, for which stream.
type Writer = Sender<(OutputStream, Vec<u8>)>;

/// One host-mode process: the shim's connection and fds, the threads carrying its stdio.
struct HProc {
    id: u32,
    shim: Mutex<UnixStream>,
    /// The agent's copies of the shim's fds 0, 1, 2; dropped before the shim hears the exit.
    fds: Mutex<Option<[OwnedFd; 3]>>,
    started: AtomicBool,
    over: AtomicBool,
    credit: Credit,
    /// Written to stop the stdin thread's poll.
    cancel: Mutex<Option<OwnedFd>>,
    cancel_rx: OwnedFd,
    /// stdout's and stderr's writer threads (one for both when they are one file).
    writers: Mutex<[Option<Writer>; 2]>,
    threads: Mutex<Vec<JoinHandle<()>>>,
    /// Terminal settings before raw mode, per fd, restored at the end.
    saved: Mutex<[Option<libc::termios>; 3]>,
}

impl HProc {
    fn tell(&self, msg: ToShim) {
        self.shim.lock().unwrap().write_all(&msg.to_frame()).ok();
    }

    fn fd(&self, n: usize) -> Option<RawFd> {
        self.fds.lock().unwrap().as_ref().map(|f| f[n].as_raw_fd())
    }

    fn dup(&self, n: usize) -> Option<File> {
        let fds = self.fds.lock().unwrap();
        fds.as_ref()
            .and_then(|f| f[n].try_clone().ok())
            .map(File::from)
    }
}

#[derive(Default)]
struct State {
    out: Option<Out>,
    info: Option<Info>,
    next_id: u32,
    procs: HashMap<u32, Arc<HProc>>,
}

static STATE: LazyLock<Mutex<State>> = LazyLock::new(Mutex::default);

/// Listens on the host-exec socket (mode 0666, its directory 0755) for shims, for the agent's life.
pub fn listen(path: &str) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let p = std::path::Path::new(path);
    if let Some(dir) = p.parent() {
        std::fs::create_dir_all(dir)?;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o755)).ok();
    }
    std::fs::remove_file(p).ok();
    let listener = UnixListener::bind(p)?;
    std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o666))?;
    thread::spawn(move || {
        for conn in listener.incoming().flatten() {
            thread::spawn(move || serve(conn));
        }
    });
    Ok(())
}

/// A host session starts: host mode waits for its HostExecInfo.
pub fn attach(out: Out) {
    let mut st = STATE.lock().unwrap();
    st.out = Some(out);
    st.info = None;
}

/// The host went away (\`detach\`) or was replaced (Resume): a process not started yet runs in the guest
/// instead (nothing happened yet), a started one ends as by SIGHUP; host mode waits for a new HostExecInfo.
pub fn reset(detach: bool) {
    let procs: Vec<_> = {
        let mut st = STATE.lock().unwrap();
        st.info = None;
        if detach {
            st.out = None;
        }
        st.procs.drain().map(|(_, p)| p).collect()
    };
    for p in procs {
        // Off the session's thread: the writers may still be draining into a slow pipe.
        thread::spawn(move || {
            if p.started.load(Ordering::SeqCst) {
                finish(p, ExitStatus::Signal(libc::SIGHUP as u8));
            } else {
                fallback(&p, "the host went away".into());
            }
        });
    }
}

fn lookup(id: u32) -> Option<Arc<HProc>> {
    STATE.lock().unwrap().procs.get(&id).cloned()
}

fn send(msg: GuestMsg) {
    let out = STATE.lock().unwrap().out.clone();
    if let Some(out) = out {
        out.send(msg).ok();
    }
}

/// The host-mode messages of the session.
pub fn handle(msg: HostMsg) {
    match msg {
        HostMsg::HostExecInfo {
            runners,
            mounts,
            excludes,
        } => {
            STATE.lock().unwrap().info = Some(Info {
                node: runners.iter().any(|r| r == "node"),
                runners,
                mounts,
                excludes,
            });
        }
        HostMsg::HostStarted { id } => {
            if let Some(p) = lookup(id) {
                start(&p);
            }
        }
        HostMsg::HostFallback { id, reason } => {
            if let Some(p) = lookup(id)
                && !p.started.load(Ordering::SeqCst)
            {
                STATE.lock().unwrap().procs.remove(&id);
                fallback(&p, reason);
            }
        }
        HostMsg::HostOutput { id, stream, data } => {
            if let Some(p) = lookup(id) {
                let w = p.writers.lock().unwrap();
                if let Some(tx) = &w[stream as usize - 1] {
                    tx.send((stream, data)).ok();
                }
            }
        }
        HostMsg::HostStdinAck { id, bytes } => {
            if let Some(p) = lookup(id) {
                let mut c = p.credit.state.lock().unwrap();
                c.0 = c.0.saturating_add(bytes);
                p.credit.cond.notify_all();
            }
        }
        HostMsg::HostTty { id, fd, raw } => {
            if let Some(p) = lookup(id)
                && let Some(n) = (fd < 3).then_some(fd as usize)
                && let Some(raw_fd) = p.fd(n)
            {
                let mut saved = p.saved.lock().unwrap();
                if raw {
                    if let Ok(t) = sys::tcgetattr(raw_fd) {
                        saved[n].get_or_insert(t);
                        sys::tcsetattr(raw_fd, &sys::raw_mode(t)).ok();
                    }
                } else if let Some(t) = saved[n].take() {
                    sys::tcsetattr(raw_fd, &t).ok();
                }
            }
        }
        HostMsg::HostExited { id, status } => {
            let p = STATE.lock().unwrap().procs.remove(&id);
            if let Some(p) = p {
                // Off the session's reader: the writers may still be draining into a slow pipe.
                thread::spawn(move || finish(p, status));
            }
        }
        _ => {}
    }
}

/// HostStarted: the shim hears it; output writers and the (credit-driven) stdin reader start.
fn start(p: &Arc<HProc>) {
    if p.started.swap(true, Ordering::SeqCst) {
        return;
    }
    let mut threads = p.threads.lock().unwrap();
    // A writer for each of stdout and stderr, so that one whose reader stops reading does not hold
    // up the other; one for both when they are one file (a terminal, `2>&1`), which then has them in
    // the order the process wrote them (a prompt on stderr after the output before it on stdout).
    // (stderr's own if stdout's has none: its fd could not be duplicated)
    let one = matches!((p.fd(1), p.fd(2)), (Some(a), Some(b)) if sys::same_file(a, b));
    let mut writers = [None, None];
    for i in 0..2 {
        if one && i == 1 && writers[0].is_some() {
            writers[1] = writers[0].clone();
            break;
        }
        let (tx, rx) = mpsc::channel::<(OutputStream, Vec<u8>)>();
        let Some(mut file) = p.dup(i + 1) else {
            continue;
        };
        let id = p.id;
        threads.push(thread::spawn(move || {
            let mut broken = [false; 2];
            for (stream, data) in rx {
                // A closed reader (node x | head -1): the host hears it once (its writes then fail
                // with EPIPE); the rest is dropped, credit still returned.
                let b = &mut broken[stream as usize - 1];
                if !*b && file.write_all(&data).is_err() {
                    *b = true;
                    send(GuestMsg::HostOutputClosed { id, stream });
                }
                send(GuestMsg::HostOutputAck {
                    id,
                    stream,
                    bytes: data.len() as u32,
                });
            }
        }));
        writers[i] = Some(tx);
    }
    *p.writers.lock().unwrap() = writers;
    if let Some(file) = p.dup(0) {
        let p2 = p.clone();
        threads.push(thread::spawn(move || stdin_loop(&p2, file)));
    }
    drop(threads);
    p.tell(ToShim::Started);
}

/// Reads fd 0 only while the host gave credit, and stops (without reading) when the process is over.
fn stdin_loop(p: &HProc, mut file: File) {
    let mut buf = vec![0u8; MAX_CHUNK];
    loop {
        let want = {
            let mut c = p.credit.state.lock().unwrap();
            while c.0 == 0 && !c.1 {
                c = p.credit.cond.wait(c).unwrap();
            }
            if c.1 {
                return;
            }
            c.0.min(MAX_CHUNK as u32) as usize
        };
        match sys::poll_any(&[file.as_raw_fd(), p.cancel_rx.as_raw_fd()]) {
            Ok(r) if r[1] => return,
            Ok(_) => {}
            Err(_) => return,
        }
        let n = loop {
            match file.read(&mut buf[..want]) {
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                r => break r.unwrap_or(0),
            }
        };
        if n == 0 {
            send(GuestMsg::HostCloseStdin { id: p.id });
            return;
        }
        p.credit.state.lock().unwrap().0 -= n as u32;
        send(GuestMsg::HostStdin {
            id: p.id,
            data: buf[..n].to_vec(),
        });
    }
}

/// Stops the stdio threads, restores the terminal, closes the agent's copies of the fds.
fn stop(p: &HProc) {
    if p.over.swap(true, Ordering::SeqCst) {
        return;
    }
    {
        let mut c = p.credit.state.lock().unwrap();
        c.1 = true;
        p.credit.cond.notify_all();
    }
    if let Some(w) = p.cancel.lock().unwrap().take() {
        File::from(w).write_all(&[1]).ok();
    }
    *p.writers.lock().unwrap() = [None, None];
    for t in p.threads.lock().unwrap().drain(..) {
        t.join().ok();
    }
    let mut saved = p.saved.lock().unwrap();
    for n in 0..3 {
        if let (Some(t), Some(fd)) = (saved[n].take(), p.fd(n)) {
            sys::tcsetattr(fd, &t).ok();
        }
    }
    p.fds.lock().unwrap().take();
}

fn finish(p: Arc<HProc>, status: ExitStatus) {
    stop(&p);
    p.tell(ToShim::Exited(status));
}

fn fallback(p: &HProc, reason: String) {
    stop(p);
    p.tell(ToShim::Fallback(reason));
}

fn under(path: &str, prefix: &str) -> bool {
    let prefix = prefix.trim_end_matches('/');
    prefix.is_empty()
        || path == prefix
        || path
            .strip_prefix(prefix)
            .is_some_and(|r| r.starts_with('/'))
}

/// /proc/<pid>/status: (ppid, umask, groups).
fn proc_status(pid: u32) -> (u32, u32, Vec<u32>) {
    let text = std::fs::read_to_string(format!("/proc/{pid}/status")).unwrap_or_default();
    let field = |name: &str| {
        text.lines()
            .find_map(|l| l.strip_prefix(name))
            .map(str::trim)
            .unwrap_or("")
    };
    let ppid = field("PPid:").parse().unwrap_or(0);
    let umask = u32::from_str_radix(field("Umask:"), 8).unwrap_or(0o022);
    let groups = field("Groups:")
        .split_whitespace()
        .filter_map(|g| g.parse().ok())
        .collect();
    (ppid, umask, groups)
}

/// One shim connection: its Spawn (with fds), then its signals until it goes away.
fn serve(conn: UnixStream) {
    let sock = conn.as_raw_fd();
    let mut buf = vec![0u8; 64 * 1024];
    let Ok((n, fds)) = sys::recv_with_fds(sock, &mut buf, 3) else {
        return;
    };
    let mut first = &buf[..n];
    let mut reader = (&mut first).chain(&conn);
    let Ok(Some(body)) = read_frame(&mut reader) else {
        return;
    };
    let Ok(ToAgent::Spawn {
        argv,
        env,
        cwd,
        entry,
    }) = ToAgent::decode(&body)
    else {
        return;
    };
    let tell = |msg: ToShim| (&conn).write_all(&msg.to_frame()).ok();
    let Ok(fds) = <[OwnedFd; 3]>::try_from(fds) else {
        tell(ToShim::Fallback("no stdio fds".into()));
        return;
    };
    let Ok((pid, uid, gid)) = sys::peer_cred(sock) else {
        return;
    };

    let node_options = env
        .iter()
        .find(|(k, _)| k == "NODE_OPTIONS")
        .map(|(_, v)| v.as_str());
    let needed = crate::shim::runners_needed(argv.get(1..).unwrap_or_default(), node_options);
    let refuse = {
        let st = STATE.lock().unwrap();
        match (&st.out, &st.info) {
            (None, _) => Some("no host".to_string()),
            (_, None) => Some("the host has no host mode".to_string()),
            (_, Some(i)) if !i.node => Some("the host cannot run node".to_string()),
            (_, Some(i))
                if let Some(r) = needed.iter().find(|r| !i.runners.iter().any(|x| x == *r)) =>
            {
                Some(format!("the host does not run {r}"))
            }
            (_, Some(i)) => [Some(&cwd), entry.as_ref()]
                .into_iter()
                .flatten()
                .find_map(|p| {
                    let seen = i.mounts.iter().any(|m| under(p, m))
                        && !i.excludes.iter().any(|x| under(p, x));
                    // (the cwd's words are a tool launcher's in the guest too: src/tools/run.cjs's hint)
                    let what = if p == &cwd { "its directory " } else { "" };
                    (!seen).then(|| {
                        format!("{what}{p} is not in a host share ({})", i.mounts.join(", "))
                    })
                }),
        }
    };
    // A shim under Landlock layers (a confined spawn's process or one of its descendants: src/landlock.rs): its host
    // process gets them, from a host that takes them; else the guest's node, which they confine.
    let landlock = crate::landlock::layers_of(pid);
    let refuse = refuse.or_else(|| {
        let st = STATE.lock().unwrap();
        let takes = |r: &str| {
            st.info
                .as_ref()
                .is_some_and(|i| i.runners.iter().any(|x| x == r))
        };
        (!landlock.is_empty() && !(takes(STDIO_RUNNER) && takes(LANDLOCK_RUNNER)))
            .then(|| "the host does not confine it to its landlock-run rules".to_string())
    });
    if let Some(reason) = refuse {
        tell(ToShim::Fallback(reason));
        return;
    }
    let (ppid, umask, groups) = proc_status(pid);
    let tty = [0, 1, 2].map(|i| sys::isatty(fds[i].as_raw_fd()));
    let size = (0..3)
        .find(|&i| tty[i])
        .and_then(|i| sys::get_winsize(fds[i].as_raw_fd()).ok())
        .map_or(PtySize { cols: 0, rows: 0 }, |(cols, rows)| PtySize {
            cols,
            rows,
        });
    let Ok((cancel_rx, cancel_tx)) = sys::pipe() else {
        return;
    };
    let Ok(shim) = conn.try_clone() else { return };

    let (p, out) = {
        let mut st = STATE.lock().unwrap();
        st.next_id = st.next_id.wrapping_add(1).max(1);
        let id = st.next_id;
        // What fds 0 to 2 are, to a host that takes it (an older one fails a HostSpawn with more).
        let stdio = st
            .info
            .as_ref()
            .is_some_and(|i| i.runners.iter().any(|r| r == STDIO_RUNNER))
            .then(|| [0, 1, 2].map(|i| sys::stdio_kind(fds[i].as_raw_fd())));
        let req = GuestMsg::HostSpawn(HostSpawnRequest {
            id,
            runner: HostRunner::Node,
            argv,
            env,
            cwd,
            umask,
            uid,
            gid,
            groups,
            pid,
            ppid,
            tty,
            size,
            stdio,
            landlock,
        });
        if req.to_frame().len() - 4 > MAX_FRAME {
            drop(st);
            tell(ToShim::Fallback(
                "arguments and environment too large".into(),
            ));
            return;
        }
        let p = Arc::new(HProc {
            id,
            shim: Mutex::new(shim),
            fds: Mutex::new(Some(fds)),
            started: AtomicBool::new(false),
            over: AtomicBool::new(false),
            credit: Credit::default(),
            cancel: Mutex::new(Some(cancel_tx)),
            cancel_rx,
            writers: Mutex::new([None, None]),
            threads: Mutex::new(Vec::new()),
            saved: Mutex::new([None, None, None]),
        });
        st.procs.insert(id, p.clone());
        let out = st.out.clone().unwrap();
        out.send(req).ok();
        (p, out)
    };

    // Signals from the shim; EOF: the shim is gone (killed): the host process is killed too.
    let mut reader = &conn;
    loop {
        match read_frame(&mut reader).and_then(|b| b.map(|b| ToAgent::decode(&b)).transpose()) {
            Ok(Some(ToAgent::Signal(sig))) => {
                if i32::from(sig) == libc::SIGWINCH {
                    let size = (0..3).find_map(|i| {
                        let fd = p.fd(i).filter(|&fd| sys::isatty(fd))?;
                        sys::get_winsize(fd).ok()
                    });
                    if let Some((cols, rows)) = size {
                        out.send(GuestMsg::HostResize {
                            id: p.id,
                            size: PtySize { cols, rows },
                        })
                        .ok();
                    }
                } else {
                    out.send(GuestMsg::HostSignal {
                        id: p.id,
                        signal: sig,
                    })
                    .ok();
                }
            }
            Ok(Some(ToAgent::Spawn { .. })) => {}
            Ok(None) | Err(_) => break,
        }
    }
    let gone = STATE.lock().unwrap().procs.remove(&p.id);
    if gone.is_some() {
        out.send(GuestMsg::HostSignal {
            id: p.id,
            signal: libc::SIGKILL as u8,
        })
        .ok();
        stop(&p);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_messages_round_trip() {
        let spawn = ToAgent::Spawn {
            argv: vec!["node".into(), "a.js".into()],
            env: vec![("A".into(), "1".into())],
            cwd: "/workspace".into(),
            entry: Some("/workspace/a.js".into()),
        };
        for m in [spawn, ToAgent::Signal(2)] {
            let f = m.to_frame();
            assert_eq!(
                ToAgent::decode(&read_frame(&mut &f[..]).unwrap().unwrap()).unwrap(),
                m
            );
        }
        for m in [
            ToShim::Started,
            ToShim::Fallback("why".into()),
            ToShim::Exited(ExitStatus::Code(-3)),
            ToShim::Exited(ExitStatus::Signal(15)),
        ] {
            let f = m.to_frame();
            assert_eq!(
                ToShim::decode(&read_frame(&mut &f[..]).unwrap().unwrap()).unwrap(),
                m
            );
        }
    }

    #[test]
    fn prefixes() {
        assert!(under("/workspace", "/workspace"));
        assert!(under("/workspace/a", "/workspace/"));
        assert!(!under("/workspacex", "/workspace"));
        assert!(under("/any", "/"));
    }
}
