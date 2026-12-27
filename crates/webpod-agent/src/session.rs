//! One host connection: dispatches host messages and streams process I/O back.

use std::collections::HashMap;
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, OwnedFd};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;

use webpod_agent_proto::{
    DEFAULT_WINDOW, ExitStatus, GuestMsg, HostMsg, MAX_CHUNK, MAX_FRAME, OUTPUT_FRAME_HEADER,
    OutputStream, PROTOCOL_VERSION, ReadFrame, SpawnRequest, finish_output_frame,
    read_message_or_skip, write_message,
};

use crate::ca;
use crate::fs::{self, Watches};
use crate::hostexec;
use crate::image;
use crate::landlock;
use crate::leftovers;
use crate::listen;
use crate::ops;
use crate::ports;
use crate::sys;
use crate::unix;

/// Output credit granted by the host for one stream.
pub(crate) struct Window {
    state: Mutex<(u32, bool)>,
    cond: Condvar,
}

impl Window {
    pub(crate) fn new() -> Self {
        Self {
            state: Mutex::new((DEFAULT_WINDOW, false)),
            cond: Condvar::new(),
        }
    }

    /// Waits for credit and takes up to `max` bytes of it; `None` once closed.
    pub(crate) fn take(&self, max: u32) -> Option<u32> {
        let mut st = self.state.lock().unwrap();
        while st.0 == 0 && !st.1 {
            st = self.cond.wait(st).unwrap();
        }
        if st.1 {
            return None;
        }
        let n = st.0.min(max);
        st.0 -= n;
        Some(n)
    }

    pub(crate) fn release(&self, n: u32) {
        let mut st = self.state.lock().unwrap();
        st.0 = st.0.saturating_add(n);
        self.cond.notify_all();
    }

    pub(crate) fn close(&self) {
        self.state.lock().unwrap().1 = true;
        self.cond.notify_all();
    }
}

struct Proc {
    /// False once a Resume ended the session that started it: nothing more is reported for it.
    live: std::sync::atomic::AtomicBool,
    pid: u32,
    stdin: Mutex<Option<Sender<Vec<u8>>>>,
    windows: [Window; 2],
    pty_master: Option<OwnedFd>,
}

impl Proc {
    fn window(&self, stream: OutputStream) -> &Window {
        &self.windows[stream as usize - 1]
    }
}

type Procs = Arc<Mutex<HashMap<u32, Arc<Proc>>>>;

/// What the writer thread sends: messages, and Output frames the output loops built in place.
enum Outgoing {
    Msg(GuestMsg),
    Frame(Vec<u8>),
    /// The session is over: the writer stops after what was queued before, and closes the transport.
    Close,
}

/// The host has gone: nothing more can be sent.
#[derive(Debug)]
pub struct Closed;

/// The writer thread's queue.
#[derive(Clone)]
pub struct Out(Sender<Outgoing>);

impl Out {
    pub fn send(&self, msg: GuestMsg) -> Result<(), Closed> {
        self.0.send(Outgoing::Msg(msg)).map_err(|_| Closed)
    }

    fn frame(&self, frame: Vec<u8>) {
        self.0.send(Outgoing::Frame(frame)).ok();
    }
}

/// Where a session's streams start (docs/design/agent-protocol.md, "Framing").
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Start {
    /// The boot's first: both streams start at a frame.
    First,
    /// The first of an agent process after one that died, in the middle of a frame it may have been writing: the
    /// preamble goes first, and the input is dropped up to the host's Rejoin.
    AfterDeadAgent,
    /// After another session of this process: the input is dropped up to the host's Rejoin.
    Again,
}

/// Zero bytes before the Hello of an agent process after one that died: they complete a frame it cut short (at most
/// MAX_FRAME and its length), and the host takes the zero-length frames after it for this preamble (`resync`).
const PREAMBLE: usize = MAX_FRAME + 8;

/// Runs a session until the host disconnects, then kills the processes it started.
pub fn run<R: Read, W: Write + Send + 'static>(
    mut reader: R,
    writer: W,
    start: Start,
) -> io::Result<()> {
    let (tx, rx) = mpsc::channel::<Outgoing>();
    let out = Out(tx);
    let writer_thread = thread::spawn(move || write_loop(writer, rx));
    let session = sys::random_u64();
    if start == Start::AfterDeadAgent {
        out.frame(vec![0; PREAMBLE]);
    }
    out.send(hello(session, false)).ok();
    hostexec::attach(out.clone());

    let procs: Procs = Arc::default();
    let watches = Watches::default();
    let synced = match start {
        Start::First => skip_late_go(&mut reader),
        Start::AfterDeadAgent | Start::Again => skip_to_rejoin(&mut reader, session, &out),
    };
    let result = match synced {
        Ok(Some(rest)) => {
            let mut reader = io::Cursor::new(rest).chain(reader);
            loop {
                match read_message_or_skip::<HostMsg, _>(&mut reader) {
                    Ok(Some(ReadFrame::Message(msg))) => {
                        handle(msg, session, &procs, &watches, &out)
                    }
                    // The session goes on (its processes too): what the frame asked for goes unanswered.
                    Ok(Some(ReadFrame::Skipped(why))) => {
                        eprintln!("webpod-agent: skipped {why}");
                        out.send(GuestMsg::Error {
                            message: format!("skipped {why}"),
                        })
                        .ok();
                    }
                    Ok(None) => break Ok(()),
                    Err(e) => break Err(e),
                }
            }
        }
        Ok(None) => Ok(()),
        Err(e) => Err(e),
    };

    hostexec::reset(true);
    listen::reset();
    unix::reset();
    ports::reset();
    watches.stop_all();
    for proc in procs.lock().unwrap().values() {
        // Its group: a shell's children too (`npm run dev`'s node, holding its port).
        sys::kill_group(proc.pid, libc::SIGKILL as u8);
        proc.windows.iter().for_each(Window::close);
    }
    // The writer stops at Close, after what is queued, and closes the transport: a virtio port takes one open at a
    // time, so the next session's open failed (EBUSY) while an output thread of a killed process still held an Out
    // (a grandchild keeping its pipe open), and no new session said hello. Not joined: such a thread can keep
    // writing into the channel for a long time, and the host is gone anyway.
    out.0.send(Outgoing::Close).ok();
    drop(writer_thread);
    result
}

fn write_loop<W: Write>(mut writer: W, rx: Receiver<Outgoing>) {
    for item in rx {
        let written = match &item {
            Outgoing::Msg(msg) => write_message(&mut writer, msg),
            Outgoing::Frame(frame) => writer.write_all(frame),
            Outgoing::Close => return,
        };
        if written.and_then(|()| writer.flush()).is_err() {
            return;
        }
    }
}

/// One byte of the input; None at its end.
fn read_byte<R: Read>(reader: &mut R) -> io::Result<Option<u8>> {
    let mut b = [0u8; 1];
    loop {
        match reader.read(&mut b) {
            Ok(0) => return Ok(None),
            Ok(_) => return Ok(Some(b[0])),
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
}

/// The host's go for the initramfs' hold (`go <unix ms> <entropy>`, engines/qemu-wasm/guest/init) is the first
/// session's first input when it came after the hold stopped waiting: dropped, up to its newline. No frame starts with
/// `go ` (its length would be above MAX_FRAME). Returns what was read past it; None at the end of the input.
fn skip_late_go<R: Read>(reader: &mut R) -> io::Result<Option<Vec<u8>>> {
    const GO: &[u8] = b"go ";
    let mut head = Vec::with_capacity(GO.len());
    while head.len() < GO.len() {
        match read_byte(reader)? {
            Some(b) => head.push(b),
            None => return Ok((!head.is_empty()).then_some(head)),
        }
        if !GO.starts_with(&head) {
            return Ok(Some(head));
        }
    }
    loop {
        match read_byte(reader)? {
            Some(b'\n') => break,
            Some(_) => {}
            None => return Ok(None),
        }
    }
    eprintln!("webpod-agent: dropped the host's go for the initramfs' hold, which came after it");
    Ok(Some(Vec::new()))
}

/// Drops the input up to the host's Rejoin for `session` (length 11, its tag, the version, `session`): what the host
/// sent the last session, from wherever that one stopped reading. Returns what follows it; None at the end of the input.
fn skip_to_rejoin<R: Read>(reader: &mut R, session: u64, out: &Out) -> io::Result<Option<Vec<u8>>> {
    const HEAD: [u8; 5] = [11, 0, 0, 0, 0x21];
    const LEN: usize = 15;
    let nonce = session.to_le_bytes();
    let mut buf = Vec::new();
    let mut chunk = vec![0u8; 64 * 1024];
    let mut dropped = 0;
    loop {
        let n = match reader.read(&mut chunk) {
            Ok(0) => return Ok(None),
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        };
        buf.extend_from_slice(&chunk[..n]);
        let found = (0..(buf.len() + 1).saturating_sub(LEN))
            .find(|&i| buf[i..i + 5] == HEAD && buf[i + 7..i + LEN] == nonce);
        if let Some(i) = found {
            if dropped + i > 0 {
                eprintln!(
                    "webpod-agent: dropped {} bytes before the host's Rejoin",
                    dropped + i
                );
            }
            let version = u16::from_le_bytes([buf[i + 5], buf[i + 6]]);
            if version != PROTOCOL_VERSION {
                let message = format!(
                    "protocol version {version} unsupported, agent speaks {PROTOCOL_VERSION}"
                );
                out.send(GuestMsg::Error { message }).ok();
            }
            return Ok(Some(buf.split_off(i + LEN)));
        }
        // Keep what may be the start of a Rejoin split between two reads.
        let keep = buf.len().min(LEN - 1);
        dropped += buf.len() - keep;
        buf.drain(..buf.len() - keep);
    }
}

/// Words after the version in Hello's agent string name optional behaviour (docs/design/agent-protocol.md).
const FEATURES: &str = "ca-gate fs-replay fs-sync mount-bind host-exec host-listen kill resync resume-hello rejoin listen-watch host-unix fs-watched landlock";

/// The session's Hello: `session=<hex>` for the host's Rejoin; `resumed` when it answers a Resume.
fn hello(session: u64, resumed: bool) -> GuestMsg {
    // The kernel's pid_max: the host numbers its own processes above it (docs/design/agent-protocol.md).
    let pid_max = std::fs::read_to_string("/proc/sys/kernel/pid_max")
        .ok()
        .and_then(|s| s.trim().parse::<u32>().ok())
        .map(|n| format!(" pid-max={n}"))
        .unwrap_or_default();
    GuestMsg::Hello {
        version: PROTOCOL_VERSION,
        agent: format!(
            "webpod-agent {} {FEATURES}{pid_max} session={session:016x}{}",
            env!("CARGO_PKG_VERSION"),
            if resumed { " resumed" } else { "" }
        ),
    }
}

/// CA installs whose fast path is still running: a spawn waits for them (`ca-gate`), so a host
/// may hand out a Pod before the CA is in place and its first curl still trusts it.
static CA_PENDING: (Mutex<u32>, Condvar) = (Mutex::new(0), Condvar::new());

/// One CA install in progress, until dropped (also when the install panics).
struct CaPending;

impl CaPending {
    fn start() -> Self {
        *CA_PENDING.0.lock().unwrap() += 1;
        CaPending
    }
}

impl Drop for CaPending {
    fn drop(&mut self) {
        let (n, cond) = &CA_PENDING;
        let mut n = n.lock().unwrap();
        *n = n.saturating_sub(1);
        if *n == 0 {
            cond.notify_all();
        }
    }
}

/// Blocks until no CA install is running (at most `limit`: a stuck install must not hang spawns).
fn wait_ca_installed(limit: std::time::Duration) {
    let (n, cond) = &CA_PENDING;
    let n = n.lock().unwrap();
    let _ = cond.wait_timeout_while(n, limit, |n| *n > 0).unwrap();
}

/// Ends everything the previous host started: its processes (their groups) are killed, its watches stopped.
fn reset(procs: &Procs, watches: &Watches) {
    watches.stop_all();
    for proc in procs.lock().unwrap().drain().map(|(_, p)| p) {
        proc.live.store(false, std::sync::atomic::Ordering::SeqCst);
        sys::kill_group(proc.pid, libc::SIGKILL as u8);
        proc.windows.iter().for_each(Window::close);
    }
}

fn handle(msg: HostMsg, session: u64, procs: &Procs, watches: &Watches, out: &Out) {
    let lookup = |id: u32| {
        let proc = procs.lock().unwrap().get(&id).cloned();
        if proc.is_none() {
            out.send(GuestMsg::Error {
                message: format!("unknown process {id}"),
            })
            .ok();
        }
        proc
    };
    match msg {
        HostMsg::Hello { version } | HostMsg::Rejoin { version, .. }
            if version != PROTOCOL_VERSION =>
        {
            let message =
                format!("protocol version {version} unsupported, agent speaks {PROTOCOL_VERSION}");
            out.send(GuestMsg::Error { message }).ok();
        }
        HostMsg::Hello { .. } | HostMsg::Rejoin { .. } => {}
        HostMsg::Resume => {
            reset(procs, watches);
            hostexec::reset(false);
            listen::reset();
            unix::reset();
            ports::reset();
            out.send(hello(session, true)).ok();
        }
        HostMsg::Spawn(req) => {
            // Messages after it (stdin, ...) wait too: they refer to the process.
            wait_ca_installed(std::time::Duration::from_secs(30));
            ports::boost();
            spawn(req, procs, out)
        }
        HostMsg::Stdin { id, data } => {
            if let Some(proc) = lookup(id) {
                let sent = proc
                    .stdin
                    .lock()
                    .unwrap()
                    .as_ref()
                    .is_some_and(|tx| tx.send(data).is_ok());
                if !sent {
                    out.send(GuestMsg::Error {
                        message: format!("stdin of process {id} is closed"),
                    })
                    .ok();
                }
            }
        }
        HostMsg::CloseStdin { id } => {
            if let Some(proc) = lookup(id) {
                proc.stdin.lock().unwrap().take();
            }
        }
        HostMsg::Signal { id, signal } => {
            if let Some(proc) = lookup(id)
                && let Err(e) = sys::kill(proc.pid, signal)
            {
                out.send(GuestMsg::Error {
                    message: format!("kill {id}: {e}"),
                })
                .ok();
            }
        }
        HostMsg::Resize { id, size } => {
            if let Some(proc) = lookup(id) {
                let res = match &proc.pty_master {
                    Some(fd) => sys::set_winsize(fd.as_raw_fd(), size.cols, size.rows),
                    None => Err(io::Error::other("no pty")),
                };
                if let Err(e) = res {
                    out.send(GuestMsg::Error {
                        message: format!("resize {id}: {e}"),
                    })
                    .ok();
                }
            }
        }
        HostMsg::OutputAck { id, stream, bytes } => {
            if let Some(proc) = procs.lock().unwrap().get(&id) {
                proc.window(stream).release(bytes);
            }
        }
        HostMsg::Freeze {
            req,
            paths,
            timeout_ms,
        } => {
            let timeout = std::time::Duration::from_millis(u64::from(timeout_ms));
            reply(out, req, move || ops::freeze(&paths, timeout));
        }
        HostMsg::Thaw { req } => reply(out, req, || {
            ops::thaw();
            Ok(())
        }),
        HostMsg::Reseed {
            req,
            unix_ms,
            entropy,
        } => reply(out, req, move || ops::reseed(unix_ms, &entropy)),
        HostMsg::Mount {
            req,
            source,
            target,
            fstype,
            options,
        } => reply(out, req, move || {
            ops::mount(&source, &target, &fstype, &options)
        }),
        HostMsg::FsNotify { changes } => fs::replay_later(changes, None),
        HostMsg::FsReplay { req, changes } => fs::replay_later(changes, Some((out.clone(), req))),
        HostMsg::InstallCa { req, pem } => {
            let out = out.clone();
            let pending = CaPending::start();
            thread::spawn(move || {
                let root = std::env::var_os("WEBPOD_AGENT_SYSROOT").unwrap_or_else(|| "/".into());
                let report = ca::install(Path::new(&root), &pem);
                drop(pending);
                out.send(GuestMsg::CaInstalled {
                    req,
                    bundle: report.bundle.clone(),
                    warnings: report.warnings,
                })
                .ok();
                if let Some(bundle) = report.bundle.as_deref() {
                    let mut warnings = if report.needs_settle {
                        ca::settle(&pem)
                    } else {
                        Vec::new()
                    };
                    if report.needs_settle || report.needs_index {
                        warnings.extend(ca::index(Path::new(&root), bundle, &pem));
                    }
                    out.send(GuestMsg::CaSettled { req, warnings }).ok();
                }
            });
        }
        m @ (HostMsg::HostExecInfo { .. }
        | HostMsg::HostStarted { .. }
        | HostMsg::HostFallback { .. }
        | HostMsg::HostOutput { .. }
        | HostMsg::HostStdinAck { .. }
        | HostMsg::HostTty { .. }
        | HostMsg::HostExited { .. }) => hostexec::handle(m),
        // Inline: a HostUnlisten and the HostListen after it (vite's listen, close, listen) keep their order.
        HostMsg::HostListen {
            req,
            addr,
            port,
            uid,
        } => {
            let (errno, port) = listen::listen(req, &addr, port, uid);
            out.send(GuestMsg::HostListening { req, errno, port }).ok();
        }
        HostMsg::HostUnlisten { req } => listen::unlisten(req),
        // Inline as well: a UnixUnlisten and the UnixListen of the same path after it keep their order.
        HostMsg::UnixListen {
            req,
            path,
            uid,
            gid,
            umask,
        } => {
            let errno = unix::listen(req, &path, uid, gid, umask, out);
            out.send(GuestMsg::UnixListening { req, errno }).ok();
        }
        HostMsg::UnixUnlisten { req } => unix::unlisten(req),
        HostMsg::UnixConnect {
            req,
            path,
            uid,
            gid,
        } => {
            let out = out.clone();
            thread::spawn(move || unix::connect(req, &path, uid, gid, &out));
        }
        HostMsg::UnixData { conn, data } => unix::data(conn, data),
        HostMsg::UnixAck { conn, bytes } => unix::ack(conn, bytes),
        HostMsg::UnixEnd { conn } => unix::end(conn),
        HostMsg::UnixClose { conn } => unix::close(conn),
        HostMsg::WatchListen { req, interval_ms } => ports::watch(req, interval_ms, out),
        HostMsg::Kill {
            req,
            pid,
            signal,
            uid,
        } => {
            let errno = match sys::kill_as(pid, signal, uid) {
                Ok(()) => 0,
                Err(e) => e.raw_os_error().unwrap_or(libc::EINVAL),
            };
            out.send(GuestMsg::Killed { req, errno }).ok();
        }
        // Off the session's thread: the connect to the guest's localhost may take a moment.
        HostMsg::HostConnect { req, port } => {
            let out = out.clone();
            thread::spawn(move || {
                let (errno, port) = listen::connect(port);
                out.send(GuestMsg::HostConnected { req, errno, port }).ok();
            });
        }
        HostMsg::Fs { req, op } => {
            let (out, watches) = (out.clone(), watches.clone());
            thread::spawn(move || {
                let result = fs::run(op, &watches, &out);
                out.send(GuestMsg::FsResult { req, result }).ok();
            });
        }
    }
}

/// Runs `op` off the reader thread and answers with GuestMsg::Result.
fn reply(out: &Out, req: u32, op: impl FnOnce() -> io::Result<()> + Send + 'static) {
    let out = out.clone();
    thread::spawn(move || {
        let (errno, message) = match op() {
            Ok(()) => (0, String::new()),
            Err(e) => (e.raw_os_error().unwrap_or(libc::EIO), e.to_string()),
        };
        out.send(GuestMsg::Result {
            req,
            errno,
            message,
        })
        .ok();
    });
}

struct Started {
    child: Child,
    stdin: File,
    stdout: File,
    stderr: Option<File>,
    pty_master: Option<OwnedFd>,
}

fn start(req: &SpawnRequest) -> io::Result<Started> {
    let mut cmd = Command::new(&req.command);
    cmd.args(&req.args);
    // SAFETY: the hook only makes async-signal-safe syscalls.
    unsafe { cmd.pre_exec(sys::default_signals) };
    // Landlock's layers (src/landlock.rs), while the child is still root (its cgroup), before its user's.
    let confined = if req.landlock.is_empty() {
        None
    } else {
        Some(landlock::prepare(&req.landlock)?)
    };
    if let Some(c) = &confined {
        let (procs, rulesets) = c.fds();
        // SAFETY: the hook only makes async-signal-safe syscalls.
        unsafe { cmd.pre_exec(move || landlock::apply(procs, &rulesets)) };
    }
    let image = image::config().as_ref();
    let mut base = Vec::new();
    if let Some(image) = image {
        base = image::base_env(image);
        cmd.env_clear().envs(base.iter().map(|(k, v)| (k, v)));
    }
    let user = req
        .user
        .as_deref()
        .or(image.and_then(|i| i.user.as_deref()));
    let root = std::env::var_os("WEBPOD_AGENT_SYSROOT").unwrap_or_else(|| "/".into());
    if let Some(spec) = user {
        let id = image::resolve_user(Path::new(&root), spec)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e))?;
        if let Some(home) = &id.home {
            cmd.env("HOME", home);
        }
        if let Some(name) = &id.name {
            cmd.env("USER", name).env("LOGNAME", name);
        }
        let (uid, gid, groups) = (id.uid, id.gid, id.groups);
        // An agent that is not root can still spawn as its own user (and only as that one).
        // SAFETY: geteuid and getegid cannot fail.
        let me =
            unsafe { libc::geteuid() != 0 && libc::geteuid() == uid && libc::getegid() == gid };
        if !me {
            // SAFETY: the hook only makes async-signal-safe syscalls.
            unsafe { cmd.pre_exec(move || sys::drop_privileges(uid, gid, &groups)) };
        }
    } else if image.is_some() {
        // The agent's own user (root): its HOME, USER and LOGNAME too, as a container runtime sets them, where the
        // image's env has none (the environment above is the image's alone:, a terminal's shell had no HOME).
        // SAFETY: getuid cannot fail.
        let uid = unsafe { libc::getuid() };
        if let Ok(id) = image::resolve_user(Path::new(&root), &uid.to_string()) {
            let unset = |k: &str| !base.iter().any(|(n, _)| n == k);
            for (k, v) in [
                ("HOME", id.home.as_deref()),
                ("USER", id.name.as_deref()),
                ("LOGNAME", id.name.as_deref()),
            ] {
                if let Some(v) = v.filter(|_| unset(k)) {
                    cmd.env(k, v);
                }
            }
        }
    }
    cmd.envs(ca::base_env())
        .envs(req.env.iter().map(|(k, v)| (k, v)));
    match req
        .cwd
        .as_deref()
        .or(image.and_then(|i| i.working_dir.as_deref()))
    {
        Some(cwd) => {
            cmd.current_dir(cwd);
        }
        None if image.is_some() => {
            cmd.current_dir("/");
        }
        None => {}
    }
    match req.pty {
        Some(size) => {
            let (master, slave) = sys::openpty(size.cols, size.rows)?;
            cmd.stdin(slave.try_clone()?)
                .stdout(slave.try_clone()?)
                .stderr(slave);
            // SAFETY: the hook only makes async-signal-safe syscalls.
            unsafe { cmd.pre_exec(sys::become_session_leader) };
            let child = cmd.spawn()?;
            drop(cmd);
            let stdin = File::from(master.try_clone()?);
            let stdout = File::from(master.try_clone()?);
            Ok(Started {
                child,
                stdin,
                stdout,
                stderr: None,
                pty_master: Some(master),
            })
        }
        None => {
            // A process group of its own: a Kill of -pid reaches what it starts too (a shell's
            // children), and its `kill 0` not the agent.
            cmd.stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .process_group(0);
            let mut child = cmd.spawn()?;
            let stdin = File::from(OwnedFd::from(child.stdin.take().unwrap()));
            let stdout = File::from(OwnedFd::from(child.stdout.take().unwrap()));
            let stderr = File::from(OwnedFd::from(child.stderr.take().unwrap()));
            Ok(Started {
                child,
                stdin,
                stdout,
                stderr: Some(stderr),
                pty_master: None,
            })
        }
    }
}

fn spawn(req: SpawnRequest, procs: &Procs, out: &Out) {
    let id = req.id;
    if procs.lock().unwrap().contains_key(&id) {
        let message = format!("process id {id} is in use");
        out.send(GuestMsg::SpawnFailed {
            id,
            errno: libc::EEXIST,
            message,
        })
        .ok();
        return;
    }
    let started = match start(&req) {
        Ok(s) => s,
        Err(e) => {
            let errno = e.raw_os_error().unwrap_or(libc::EINVAL);
            out.send(GuestMsg::SpawnFailed {
                id,
                errno,
                message: e.to_string(),
            })
            .ok();
            return;
        }
    };
    let Started {
        mut child,
        stdin,
        stdout,
        stderr,
        pty_master,
    } = started;
    let pid = child.id();
    leftovers::started(pid);
    let (stdin_tx, stdin_rx) = mpsc::channel();
    let proc = Arc::new(Proc {
        live: std::sync::atomic::AtomicBool::new(true),
        pid,
        stdin: Mutex::new(Some(stdin_tx)),
        windows: [Window::new(), Window::new()],
        pty_master,
    });
    procs.lock().unwrap().insert(id, proc.clone());
    out.send(GuestMsg::Spawned { id, pid }).ok();

    let is_pty = proc.pty_master.is_some();
    thread::spawn({
        let out = out.clone();
        move || stdin_loop(id, stdin, stdin_rx, is_pty, &out)
    });
    let mut readers = vec![thread::spawn({
        let (out, proc) = (out.clone(), proc.clone());
        move || output_loop(id, OutputStream::Stdout, stdout, &proc, &out)
    })];
    if let Some(stderr) = stderr {
        readers.push(thread::spawn({
            let (out, proc) = (out.clone(), proc.clone());
            move || output_loop(id, OutputStream::Stderr, stderr, &proc, &out)
        }));
    }
    let procs = procs.clone();
    let out = out.clone();
    let confined = !req.landlock.is_empty();
    thread::spawn(move || {
        let status = child.wait();
        leftovers::reaped(pid);
        if confined {
            landlock::sweep();
        }
        for r in readers {
            r.join().ok();
        }
        if !proc.live.load(std::sync::atomic::Ordering::SeqCst) {
            return; // ended by a Resume; its id may already belong to the new host
        }
        procs.lock().unwrap().remove(&id);
        let status = match status {
            Ok(s) => match (s.code(), s.signal()) {
                (Some(code), _) => ExitStatus::Code(code),
                (None, Some(sig)) => ExitStatus::Signal(sig as u8),
                (None, None) => ExitStatus::Code(-1),
            },
            Err(_) => ExitStatus::Code(-1),
        };
        out.send(GuestMsg::Exited { id, status }).ok();
    });
}

fn stdin_loop(id: u32, mut stdin: File, rx: Receiver<Vec<u8>>, is_pty: bool, out: &Out) {
    for data in &rx {
        if stdin.write_all(&data).is_err() {
            break;
        }
        out.send(GuestMsg::StdinAck {
            id,
            bytes: data.len() as u32,
        })
        .ok();
    }
    // Keep acking after the child stopped reading so the host's window does not stall.
    for data in rx.try_iter() {
        out.send(GuestMsg::StdinAck {
            id,
            bytes: data.len() as u32,
        })
        .ok();
    }
    if is_pty {
        // A PTY cannot be half-closed; EOT ends input for canonical-mode readers.
        stdin.write_all(&[4]).ok();
    }
}

fn read_retrying(src: &mut File, buf: &mut [u8]) -> io::Result<usize> {
    loop {
        match src.read(buf) {
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            r => return r,
        }
    }
}

/// Bulk output (a read at least this large) also takes what else is already in the pipe.
const COALESCE_MIN: usize = 4096;

fn output_loop(id: u32, stream: OutputStream, mut src: File, proc: &Proc, out: &Out) {
    let window = proc.window(stream);
    while let Some(credit) = window.take(MAX_CHUNK as u32) {
        let credit = credit as usize;
        // The Output frame is built around the read: no copy between the pipe and the transport.
        let mut frame = vec![0u8; OUTPUT_FRAME_HEADER + credit];
        let mut n = match read_retrying(&mut src, &mut frame[OUTPUT_FRAME_HEADER..]) {
            // EOF, or EIO from a PTY master once the last slave fd is closed.
            Ok(0) | Err(_) => return,
            Ok(n) => n,
        };
        // Fewer, larger frames for bulk output, without waiting for more (poll timeout 0).
        while n >= COALESCE_MIN
            && n < credit
            && sys::poll_readable(src.as_raw_fd(), 0).unwrap_or(false)
        {
            match read_retrying(&mut src, &mut frame[OUTPUT_FRAME_HEADER + n..]) {
                Ok(0) | Err(_) => break,
                Ok(m) => n += m,
            }
        }
        window.release((credit - n) as u32);
        if !proc.live.load(std::sync::atomic::Ordering::SeqCst) {
            continue;
        }
        frame.truncate(OUTPUT_FRAME_HEADER + n);
        finish_output_frame(&mut frame, id, stream);
        out.frame(frame);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::{Duration, Instant};

    /// A transport's write half that says when it is dropped.
    struct Tracked(Arc<AtomicBool>);
    impl Write for Tracked {
        fn write(&mut self, b: &[u8]) -> io::Result<usize> {
            Ok(b.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }
    impl Drop for Tracked {
        fn drop(&mut self) {
            self.0.store(true, Ordering::SeqCst);
        }
    }

    /// Its frames, then the end of the stream a while later (the process has started its grandchild by then).
    struct Then(io::Cursor<Vec<u8>>);
    impl Read for Then {
        fn read(&mut self, b: &mut [u8]) -> io::Result<usize> {
            let n = self.0.read(b)?;
            if n == 0 {
                thread::sleep(Duration::from_millis(500));
            }
            Ok(n)
        }
    }

    /// A session that ends closes its transport at once, though the output thread of a process it killed still
    /// holds an Out (a grandchild keeps the pipe open): a virtio port opens again only once closed.
    #[test]
    fn an_ended_session_closes_its_transport() {
        let mut frames = Vec::new();
        let spawn = HostMsg::Spawn(SpawnRequest {
            id: 1,
            command: "sh".into(),
            args: vec!["-c".into(), "sleep 5 & echo started".into()],
            env: vec![],
            cwd: None,
            pty: None,
            user: None,
            landlock: vec![],
        });
        write_message(&mut frames, &spawn).unwrap();
        let dropped = Arc::new(AtomicBool::new(false));
        run(
            Then(io::Cursor::new(frames)),
            Tracked(dropped.clone()),
            Start::First,
        )
        .unwrap();
        let t = Instant::now();
        while !dropped.load(Ordering::SeqCst) && t.elapsed() < Duration::from_secs(2) {
            thread::sleep(Duration::from_millis(10));
        }
        assert!(
            dropped.load(Ordering::SeqCst),
            "the transport is still open"
        );
    }
}
