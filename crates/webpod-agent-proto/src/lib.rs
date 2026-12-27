//! Wire protocol between the host (webpod-host) and the in-guest agent.
//!
//! Transport: any reliable byte stream (virtio-vsock, or a virtio-console port as an early
//! fallback). Each frame is `u32 LE length` followed by `length` bytes: a one-byte tag and the
//! message body. Integers are little-endian; strings and byte strings are `u32 LE length` + bytes.
//!
//! Session: the guest connects (or accepts) and sends [`GuestMsg::Hello`]; the host answers with
//! [`HostMsg::Hello`]. The host then sends [`HostMsg::Spawn`] with an id it chooses, unique per
//! session; every later message about that process carries the id.
//!
//! Flow control: per process and output stream, the guest may have at most [`DEFAULT_WINDOW`]
//! bytes of [`GuestMsg::Output`] not yet returned by [`HostMsg::OutputAck`]. Likewise the host may
//! have at most [`DEFAULT_WINDOW`] bytes of [`HostMsg::Stdin`] not yet returned by
//! [`GuestMsg::StdinAck`]. [`GuestMsg::Exited`] is sent only after all output of the process.
//!
//! File system: [`HostMsg::Fs`] carries a request id chosen by the host and one [`FsOp`]; the
//! guest answers each with exactly one [`GuestMsg::FsResult`], in any order. Reads and writes are
//! positional chunks (at most [`MAX_FS_CHUNK`] bytes), so large files stream without guest-side
//! state. [`FsOp::Watch`] registers an inotify watch whose coalesced changes arrive as
//! [`GuestMsg::FsEvents`] until [`FsOp::Unwatch`].
//!
//! [`HostMsg::FsNotify`] (no reply) reports changes the host made behind the guest's back (shared
//! workspace written from the page); the agent replays each through the guest VFS so inotify
//! watchers notice: modify -> utimensat with unchanged times (IN_ATTRIB), create -> rename away and
//! back (IN_MOVED_FROM/TO), delete -> create-exclusive + unlink (IN_CREATE + IN_DELETE).
//!
//! Snapshots: [`HostMsg::Freeze`] / [`HostMsg::Thaw`] quiesce file systems around a disk snapshot
//! (auto-thaw after a timeout); after restoring a memory snapshot [`HostMsg::Reseed`] resets the
//! clock and reseeds the kernel RNG, and [`HostMsg::Mount`] (re)mounts e.g. the 9p workspace. Each
//! is answered by [`GuestMsg::Result`] with the same request id.
//!
//! TLS interception: [`HostMsg::InstallCa`] hands the agent the Pod's root CA certificate (PEM,
//! never the key). The agent appends it to every trust store it finds and sets the CA environment
//! variables for processes it spawns, then answers with [`GuestMsg::CaInstalled`] (plain file
//! operations, fast). Distribution tools and JDK imports follow in the background and end with
//! [`GuestMsg::CaSettled`] for the same request.
//!
//! Host mode: `node` in the guest is a shim that hands the
//! process to the host, which runs it in the page. The host announces what it can run with
//! [`HostMsg::HostExecInfo`] (only to agents that name `host-exec` in Hello); the agent then sends
//! [`GuestMsg::HostSpawn`] with an id it chooses (its own space, not the host's Spawn ids). The host
//! answers [`HostMsg::HostStarted`] or, before that only, [`HostMsg::HostFallback`] (the shim runs the
//! guest's node instead). Output goes the other way than for Spawn: [`HostMsg::HostOutput`] within
//! [`DEFAULT_WINDOW`] returned by [`GuestMsg::HostOutputAck`] once written. Stdin is read on demand:
//! its credit starts at 0 and the host grants it with [`HostMsg::HostStdinAck`] while the process
//! reads stdin, so the agent never takes bytes from fd 0 that the process did not ask for.
//! A stream whose reader went away is reported once with [`GuestMsg::HostOutputClosed`].
//! A host whose HostExecInfo names the runner [`STDIO_RUNNER`] gets what the shim's fds 0 to 2 are in
//! HostSpawn's `stdio` ([`stdio_kind`]): a `< /dev/null` is no stdin there.
//!
//! Landlock (agents with `landlock`): a Spawn's `landlock` layers confine the process and all it
//! starts (the agent applies them); a shim among them reaches a host that names the runner
//! [`LANDLOCK_RUNNER`] with the same layers in its HostSpawn, any other host not at all.
//! [`HostMsg::HostExited`] comes after all output of the process.
//!
//! Host listeners (agents with `host-listen`): a host process listening on a port has the agent hold
//! that port in the guest ([`HostMsg::HostListen`], answered by [`GuestMsg::HostListening`]) and
//! forward the guest's connections to it to the gateway on the same port, where the host takes
//! them; [`HostMsg::HostUnlisten`] (same request id) ends that.
//!
//! Host unix sockets (agents with `host-unix`): a host process listening on a unix socket has the
//! agent bind the same path in the guest ([`HostMsg::UnixListen`], answered by
//! [`GuestMsg::UnixListening`]); a guest process's connection to it comes as
//! [`GuestMsg::UnixAccepted`], a host process's connection to a guest socket is
//! [`HostMsg::UnixConnect`]. The bytes of a connection go over this channel both ways (UnixData,
//! within [`DEFAULT_WINDOW`] returned by UnixAck), UnixEnd shuts one direction down, UnixClose both.

use std::fmt;

pub const PROTOCOL_VERSION: u16 = 1;
/// Largest frame body (tag + message) either side accepts.
pub const MAX_FRAME: usize = 1 << 20;
/// Largest data chunk carried by one Stdin or Output message.
pub const MAX_CHUNK: usize = 64 * 1024;
/// Initial flow-control window per stream, in bytes.
pub const DEFAULT_WINDOW: u32 = 256 * 1024;
/// Largest data chunk of one [`FsOp::Read`] reply or [`FsOp::Write`] request.
pub const MAX_FS_CHUNK: u32 = 512 * 1024;
/// vsock port the agent uses by default.
pub const DEFAULT_VSOCK_PORT: u32 = 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PtySize {
    pub cols: u16,
    pub rows: u16,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpawnRequest {
    pub id: u32,
    pub command: String,
    pub args: Vec<String>,
    /// Added to (and overriding) the agent's base environment.
    pub env: Vec<(String, String)>,
    pub cwd: Option<String>,
    /// Run on a new PTY; stdout then carries the terminal output and stderr stays empty.
    pub pty: Option<PtySize>,
    /// `uid[:gid]` or `name[:group]`; defaults to the image's User (/etc/webpod/image.json).
    pub user: Option<String>,
    /// Layers of Landlock rules the process runs under, each restricting it further (agents with
    /// `landlock`); none: not confined. A guest process's `node` the shim hands to the host gets
    /// the same layers in its HostSpawn.
    pub landlock: Vec<LandlockLayer>,
}

/// One layer of Landlock rules (a `landlock-run`'s grants): everything not granted is denied.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct LandlockLayer {
    pub rules: Vec<LandlockRule>,
}

/// A grant beneath `path`: read, list and execute, or (`rw`) every access; `dir`: whether the
/// path is a directory (a file's grant has a file's rights only).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LandlockRule {
    pub path: String,
    pub rw: bool,
    pub dir: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutputStream {
    Stdout = 1,
    Stderr = 2,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExitStatus {
    Code(i32),
    /// Terminated by this signal number.
    Signal(u8),
}

/// What runs a host-mode process.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostRunner {
    Node = 1,
}

/// A process the guest hands to the host (host mode): the shim's own identity and stdio.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostSpawnRequest {
    /// Chosen by the agent, unique per session.
    pub id: u32,
    pub runner: HostRunner,
    /// As the shim got it; `argv[0]` is how it was called.
    pub argv: Vec<String>,
    pub env: Vec<(String, String)>,
    pub cwd: String,
    pub umask: u32,
    pub uid: u32,
    pub gid: u32,
    pub groups: Vec<u32>,
    /// The shim's pid and parent pid in the guest.
    pub pid: u32,
    pub ppid: u32,
    /// Whether fd 0, 1 and 2 are terminals.
    pub tty: [bool; 3],
    /// The terminal's size; zeros when no fd is a terminal.
    pub size: PtySize,
    /// What fd 0, 1 and 2 are ([`stdio_kind`]), for a host whose HostExecInfo has the runner
    /// [`STDIO_RUNNER`]; none from older agents and to older hosts.
    pub stdio: Option<[u8; 3]>,
    /// The Landlock layers the shim runs under (a process the host spawned with them, or one of
    /// its descendants): the host process is confined to them too. Sent with `stdio` only.
    pub landlock: Vec<LandlockLayer>,
}

/// HostSpawnRequest's `stdio`: what one of the shim's fds 0 to 2 is.
pub mod stdio_kind {
    pub const OTHER: u8 = 0;
    pub const TERMINAL: u8 = 1;
    /// `/dev/null` (character device 1:3).
    pub const NULL: u8 = 2;
    /// Another character device.
    pub const CHAR: u8 = 3;
    pub const PIPE: u8 = 4;
    pub const SOCKET: u8 = 5;
    pub const FILE: u8 = 6;
    pub const DIR: u8 = 7;
}

/// The runner a host names in HostExecInfo when it takes HostSpawn's `stdio`.
pub const STDIO_RUNNER: &str = "stdio";

/// The runner a host names in HostExecInfo when it takes HostSpawn's `landlock` (and confines the
/// process to it): a shim under Landlock layers runs the guest's node with any other.
pub const LANDLOCK_RUNNER: &str = "landlock";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileType {
    File = 1,
    Dir = 2,
    Symlink = 3,
    Other = 4,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FileStat {
    pub file_type: FileType,
    /// Permission bits (`mode & 0o7777`).
    pub mode: u32,
    pub size: u64,
    /// Modification time, milliseconds since the Unix epoch.
    pub mtime_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DirEntry {
    pub name: String,
    pub file_type: FileType,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FsOp {
    /// `follow: false` is lstat.
    Stat {
        path: String,
        follow: bool,
    },
    ReadDir {
        path: String,
    },
    Mkdir {
        path: String,
        mode: u32,
        recursive: bool,
    },
    /// File, symlink or empty directory; with `recursive`, any directory.
    Remove {
        path: String,
        recursive: bool,
    },
    Rename {
        from: String,
        to: String,
    },
    Chmod {
        path: String,
        mode: u32,
    },
    Symlink {
        target: String,
        path: String,
    },
    ReadLink {
        path: String,
    },
    /// Replies [`FsReply::Data`] with up to `len` bytes; empty at end of file.
    Read {
        path: String,
        offset: u64,
        len: u32,
    },
    /// `create` makes the file with `mode` if missing; `truncate` empties it first.
    Write {
        path: String,
        offset: u64,
        data: Vec<u8>,
        create: bool,
        truncate: bool,
        mode: u32,
    },
    Watch {
        watch: u32,
        path: String,
        recursive: bool,
    },
    Unwatch {
        watch: u32,
    },
    /// `fsync` of `path` and of its directory (it is then on disk, under its name); an empty
    /// `path` syncs every file system (`sync`). Agents with the `fs-sync` feature.
    Sync {
        path: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FsReply {
    Unit,
    Stat(FileStat),
    Entries(Vec<DirEntry>),
    Path(String),
    Data(Vec<u8>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FsError {
    /// Linux errno.
    pub errno: i32,
    pub message: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FsEventKind {
    Create = 1,
    Modify = 2,
    Delete = 3,
    /// Events were lost; rescan `path`.
    Overflow = 4,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FsEvent {
    pub kind: FsEventKind,
    pub path: String,
}

/// A listening TCP socket of the guest (agents with `listen-watch`, [`GuestMsg::Listening`]): opened, or closed
/// since the last report.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListenEntry {
    pub open: bool,
    /// The address it is bound to ("0.0.0.0", "127.0.0.1", "::").
    pub addr: String,
    pub port: u16,
    pub uid: u32,
    /// Its process, 0 when not known.
    pub pid: u32,
    /// Its process's command line (space-separated, at most 512 bytes), empty when not known.
    pub command: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostMsg {
    Hello {
        version: u16,
    },
    Spawn(SpawnRequest),
    Stdin {
        id: u32,
        data: Vec<u8>,
    },
    CloseStdin {
        id: u32,
    },
    Signal {
        id: u32,
        signal: u8,
    },
    Resize {
        id: u32,
        size: PtySize,
    },
    OutputAck {
        id: u32,
        stream: OutputStream,
        bytes: u32,
    },
    Fs {
        req: u32,
        op: FsOp,
    },
    InstallCa {
        req: u32,
        pem: String,
    },
    /// Changes made outside the guest; Overflow entries are ignored.
    FsNotify {
        changes: Vec<FsEvent>,
    },
    /// FsNotify answered with Result once replayed, in order with the other FsReplay and FsNotify
    /// batches; skipped (still answered) while nothing in the guest watches that file system with
    /// inotify. Agents with the `fs-replay` feature.
    FsReplay {
        req: u32,
        changes: Vec<FsEvent>,
    },
    /// sync, then FIFREEZE each mount point; thawed automatically after `timeout_ms`.
    Freeze {
        req: u32,
        paths: Vec<String>,
        timeout_ms: u32,
    },
    /// Thaws everything frozen by Freeze (idempotent).
    Thaw {
        req: u32,
    },
    /// Sets the wall clock and mixes `entropy` into the kernel RNG (credited when allowed).
    Reseed {
        req: u32,
        unix_ms: u64,
        entropy: Vec<u8>,
    },
    /// A new host took over the channel (memory snapshot restored into a fresh engine): the agent
    /// drops the old session's processes and watches and answers with a new GuestMsg::Hello.
    Resume,
    /// The host's Hello to a session whose Hello named `session=<hex>` (agents with `rejoin`). A session after the
    /// boot's first may start in the middle of what the host sent the last one: it drops its input up to this frame.
    Rejoin {
        version: u16,
        session: u64,
    },
    /// mount(2); creates `target` if missing.
    Mount {
        req: u32,
        source: String,
        target: String,
        fstype: String,
        options: String,
    },
    /// Host mode is available (agents with `host-exec`; sent again when it changes): the runners
    /// it has, and the path prefixes its processes see (`mounts`, except under `excludes`). A
    /// process whose cwd or entry is elsewhere runs in the guest.
    HostExecInfo {
        runners: Vec<String>,
        mounts: Vec<String>,
        excludes: Vec<String>,
    },
    /// The host runs HostSpawn `id`.
    HostStarted {
        id: u32,
    },
    /// The host does not run HostSpawn `id` (only before HostStarted): the guest's node runs it.
    HostFallback {
        id: u32,
        reason: String,
    },
    /// Output of a host process, for the shim's fd 1 or 2.
    HostOutput {
        id: u32,
        stream: OutputStream,
        data: Vec<u8>,
    },
    /// Stdin credit: the agent may read and send this many more bytes of the shim's fd 0.
    HostStdinAck {
        id: u32,
        bytes: u32,
    },
    /// Raw mode on (`raw`) or off for terminal `fd` (setRawMode).
    HostTty {
        id: u32,
        fd: u8,
        raw: bool,
    },
    /// The host process ended; after all its HostOutput.
    HostExited {
        id: u32,
        status: ExitStatus,
    },
    /// A host process (identity `uid`) listens on addr:port (port 0: the guest picks): hold it in
    /// the guest and forward connections to the gateway's port (agents with `host-listen`).
    /// Answered by [`GuestMsg::HostListening`].
    HostListen {
        req: u32,
        addr: String,
        port: u16,
        uid: u32,
    },
    /// Ends HostListen `req`; connections forwarded already go on. No answer.
    HostUnlisten {
        req: u32,
    },
    /// A host process connects to the guest's localhost:`port`: connect there, and offer the
    /// connection on a one-time listener the gateway dials. Answered by [`GuestMsg::HostConnected`].
    HostConnect {
        req: u32,
        port: u16,
    },
    /// kill(2) in the guest: `signal` (0: only the check) to `pid`, a process group when below -1,
    /// with the permission of user `uid` (0: the agent's). Answered by [`GuestMsg::Killed`]
    /// (agents with `kill`).
    Kill {
        req: u32,
        pid: i32,
        signal: u8,
        uid: u32,
    },
    /// Watch the guest's listening TCP sockets every `interval_ms` (0: stop watching): answered at once by
    /// [`GuestMsg::Listening`] `{ req, full: true }`, then changes as `{ req: 0, full: false }` (agents with
    /// `listen-watch`).
    WatchListen {
        req: u32,
        interval_ms: u32,
    },
    /// A host process listens on the unix socket `path` (absolute; a leading NUL: abstract): bind it in
    /// the guest as `uid`/`gid`, mode 0777 & !`umask` (agents with `host-unix`). Answered by
    /// [`GuestMsg::UnixListening`]; guest connections to it come as [`GuestMsg::UnixAccepted`].
    UnixListen {
        req: u32,
        path: String,
        uid: u32,
        gid: u32,
        umask: u32,
    },
    /// Ends UnixListen `req`: the listener closes and its socket file goes; connections accepted
    /// already go on. No answer.
    UnixUnlisten {
        req: u32,
    },
    /// A host process connects to the guest's unix socket `path` as `uid`/`gid`. Answered by
    /// [`GuestMsg::UnixConnected`].
    UnixConnect {
        req: u32,
        path: String,
        uid: u32,
        gid: u32,
    },
    /// Bytes the host side wrote to unix connection `conn`, within the credit UnixAck returns.
    UnixData {
        conn: u32,
        data: Vec<u8>,
    },
    /// The host side took `bytes` of the guest's UnixData for `conn`.
    UnixAck {
        conn: u32,
        bytes: u32,
    },
    /// The host side shut its writing down; the other direction stays open.
    UnixEnd {
        conn: u32,
    },
    /// The host side closed (or reset) `conn`. No answer.
    UnixClose {
        conn: u32,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GuestMsg {
    Hello {
        version: u16,
        agent: String,
    },
    Spawned {
        id: u32,
        pid: u32,
    },
    SpawnFailed {
        id: u32,
        errno: i32,
        message: String,
    },
    Output {
        id: u32,
        stream: OutputStream,
        data: Vec<u8>,
    },
    StdinAck {
        id: u32,
        bytes: u32,
    },
    Exited {
        id: u32,
        status: ExitStatus,
    },
    /// A message the agent could not act on (unknown id, bad frame, ...).
    Error {
        message: String,
    },
    FsResult {
        req: u32,
        result: Result<FsReply, FsError>,
    },
    FsEvents {
        watch: u32,
        events: Vec<FsEvent>,
    },
    /// `bundle` is the system bundle now containing the CA, or None if nothing was installed.
    /// `warnings` lists trust stores that could not be updated.
    CaInstalled {
        req: u32,
        bundle: Option<String>,
        warnings: Vec<String>,
    },
    /// Background trust-store work for an installed CA finished (sent after every successful
    /// CaInstalled, immediately when there was nothing to do).
    CaSettled {
        req: u32,
        warnings: Vec<String>,
    },
    /// Outcome of Freeze / Thaw / Reseed / Mount / FsReplay: errno 0 = success.
    Result {
        req: u32,
        errno: i32,
        message: String,
    },
    /// The shim asks the host to run a process (after HostExecInfo).
    HostSpawn(HostSpawnRequest),
    /// Bytes of the shim's fd 0, within the credit HostStdinAck gave.
    HostStdin {
        id: u32,
        data: Vec<u8>,
    },
    /// The shim's fd 0 is at EOF.
    HostCloseStdin {
        id: u32,
    },
    /// A signal for the host process (forwarded by the shim, or SIGKILL when the shim is gone).
    HostSignal {
        id: u32,
        signal: u8,
    },
    /// The terminal changed size (the shim got SIGWINCH).
    HostResize {
        id: u32,
        size: PtySize,
    },
    /// HostOutput written to the shim's fd: credit back.
    HostOutputAck {
        id: u32,
        stream: OutputStream,
        bytes: u32,
    },
    /// The shim's fd 1 or 2 has no reader any more (EPIPE): later writes of the process to that
    /// stream fail with EPIPE, as in the guest. HostOutput for it is still acknowledged (and dropped).
    HostOutputClosed {
        id: u32,
        stream: OutputStream,
    },
    /// Answers HostListen `req`: errno 0 and the port held (the one picked for port 0), or why not
    /// (EADDRINUSE, EACCES, ...).
    HostListening {
        req: u32,
        errno: i32,
        port: u16,
    },
    /// Answers HostConnect `req`: errno 0 and the one-time listener's port on the guest's address, or
    /// why the guest's localhost refused (ECONNREFUSED, ...).
    HostConnected {
        req: u32,
        errno: i32,
        port: u16,
    },
    /// Answers Kill `req`: 0, or kill(2)'s errno (ESRCH, EPERM, EINVAL).
    Killed {
        req: u32,
        errno: i32,
    },
    /// The guest's listening TCP sockets: all of them (`full`, answering WatchListen `req`), or those that opened
    /// or closed since the last report (`req` 0). The agent's own listeners are left out.
    Listening {
        req: u32,
        full: bool,
        sockets: Vec<ListenEntry>,
    },
    /// Answers UnixListen `req`: 0, or bind(2)'s errno (EADDRINUSE: a guest program holds the path).
    UnixListening {
        req: u32,
        errno: i32,
    },
    /// A guest process connected to UnixListen `req`'s socket: `conn` (unique within the session)
    /// names the connection from then on.
    UnixAccepted {
        req: u32,
        conn: u32,
    },
    /// Answers UnixConnect `req`: 0 and the connection, or connect(2)'s errno (ECONNREFUSED, ENOENT, ...).
    UnixConnected {
        req: u32,
        errno: i32,
        conn: u32,
    },
    /// Bytes a guest process wrote to unix connection `conn`, within the credit UnixAck returns.
    UnixData {
        conn: u32,
        data: Vec<u8>,
    },
    /// Written to the guest's socket: `bytes` of the host's UnixData for `conn` credited back.
    UnixAck {
        conn: u32,
        bytes: u32,
    },
    /// The guest process shut its writing down (EOF); the other direction stays open.
    UnixEnd {
        conn: u32,
    },
    /// The guest's side of `conn` closed (or reset). No answer.
    UnixClose {
        conn: u32,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DecodeError {
    /// Frame length is zero or above [`MAX_FRAME`].
    BadLength(usize),
    UnknownTag(u8),
    Truncated,
    TrailingBytes,
    BadUtf8,
    BadValue(&'static str),
}

impl fmt::Display for DecodeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            DecodeError::BadLength(n) => write!(f, "bad frame length {n}"),
            DecodeError::UnknownTag(t) => write!(f, "unknown message tag {t:#04x}"),
            DecodeError::Truncated => f.write_str("truncated message"),
            DecodeError::TrailingBytes => f.write_str("trailing bytes after message"),
            DecodeError::BadUtf8 => f.write_str("invalid UTF-8 string"),
            DecodeError::BadValue(what) => write!(f, "invalid {what}"),
        }
    }
}

impl std::error::Error for DecodeError {}

/// A message that can be framed.
pub trait Message: Sized {
    fn encode_body(&self, out: &mut Vec<u8>);
    fn decode_body(body: &[u8]) -> Result<Self, DecodeError>;

    /// Appends a complete frame (length prefix included) to `out`.
    fn encode(&self, out: &mut Vec<u8>) {
        let start = out.len();
        out.extend_from_slice(&[0; 4]);
        self.encode_body(out);
        let len = (out.len() - start - 4) as u32;
        out[start..start + 4].copy_from_slice(&len.to_le_bytes());
    }

    fn to_frame(&self) -> Vec<u8> {
        let mut out = Vec::new();
        self.encode(&mut out);
        out
    }
}

struct Writer<'a>(&'a mut Vec<u8>);

impl Writer<'_> {
    fn u8(&mut self, v: u8) -> &mut Self {
        self.0.push(v);
        self
    }
    fn u16(&mut self, v: u16) -> &mut Self {
        self.0.extend_from_slice(&v.to_le_bytes());
        self
    }
    fn u32(&mut self, v: u32) -> &mut Self {
        self.0.extend_from_slice(&v.to_le_bytes());
        self
    }
    fn i32(&mut self, v: i32) -> &mut Self {
        self.0.extend_from_slice(&v.to_le_bytes());
        self
    }
    fn u64(&mut self, v: u64) -> &mut Self {
        self.0.extend_from_slice(&v.to_le_bytes());
        self
    }
    fn i64(&mut self, v: i64) -> &mut Self {
        self.0.extend_from_slice(&v.to_le_bytes());
        self
    }
    fn bool(&mut self, v: bool) -> &mut Self {
        self.u8(v as u8)
    }
    fn bytes(&mut self, v: &[u8]) -> &mut Self {
        self.u32(v.len() as u32);
        self.0.extend_from_slice(v);
        self
    }
    fn str(&mut self, v: &str) -> &mut Self {
        self.bytes(v.as_bytes())
    }
    fn pty(&mut self, v: PtySize) -> &mut Self {
        self.u16(v.cols).u16(v.rows)
    }
    fn strs(&mut self, v: &[String]) -> &mut Self {
        self.u32(v.len() as u32);
        for s in v {
            self.str(s);
        }
        self
    }
    fn status(&mut self, v: ExitStatus) -> &mut Self {
        match v {
            ExitStatus::Code(code) => self.u8(0).i32(code),
            ExitStatus::Signal(sig) => self.u8(1).u8(sig),
        }
    }
    /// Layers: u32 count, each a u32 count of rules, each its path and flags (1: rw, 2: dir).
    fn landlock(&mut self, v: &[LandlockLayer]) -> &mut Self {
        self.u32(v.len() as u32);
        for layer in v {
            self.u32(layer.rules.len() as u32);
            for rule in &layer.rules {
                self.str(&rule.path)
                    .u8(rule.rw as u8 | (rule.dir as u8) << 1);
            }
        }
        self
    }
}

struct Reader<'a>(&'a [u8]);

impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8], DecodeError> {
        if self.0.len() < n {
            return Err(DecodeError::Truncated);
        }
        let (head, tail) = self.0.split_at(n);
        self.0 = tail;
        Ok(head)
    }
    fn u8(&mut self) -> Result<u8, DecodeError> {
        Ok(self.take(1)?[0])
    }
    fn u16(&mut self) -> Result<u16, DecodeError> {
        Ok(u16::from_le_bytes(self.take(2)?.try_into().unwrap()))
    }
    fn u32(&mut self) -> Result<u32, DecodeError> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap()))
    }
    fn i32(&mut self) -> Result<i32, DecodeError> {
        Ok(i32::from_le_bytes(self.take(4)?.try_into().unwrap()))
    }
    fn u64(&mut self) -> Result<u64, DecodeError> {
        Ok(u64::from_le_bytes(self.take(8)?.try_into().unwrap()))
    }
    fn i64(&mut self) -> Result<i64, DecodeError> {
        Ok(i64::from_le_bytes(self.take(8)?.try_into().unwrap()))
    }
    fn bool(&mut self) -> Result<bool, DecodeError> {
        match self.u8()? {
            0 => Ok(false),
            1 => Ok(true),
            _ => Err(DecodeError::BadValue("bool")),
        }
    }
    fn file_type(&mut self) -> Result<FileType, DecodeError> {
        Ok(match self.u8()? {
            1 => FileType::File,
            2 => FileType::Dir,
            3 => FileType::Symlink,
            4 => FileType::Other,
            _ => return Err(DecodeError::BadValue("file type")),
        })
    }
    fn bytes(&mut self) -> Result<&'a [u8], DecodeError> {
        let n = self.u32()? as usize;
        self.take(n)
    }
    fn str(&mut self) -> Result<String, DecodeError> {
        String::from_utf8(self.bytes()?.to_vec()).map_err(|_| DecodeError::BadUtf8)
    }
    fn len(&mut self) -> Result<usize, DecodeError> {
        let n = self.u32()? as usize;
        // Each element takes at least 4 bytes, so a larger count cannot be valid.
        if n > self.0.len() / 4 {
            return Err(DecodeError::Truncated);
        }
        Ok(n)
    }
    fn pty(&mut self) -> Result<PtySize, DecodeError> {
        Ok(PtySize {
            cols: self.u16()?,
            rows: self.u16()?,
        })
    }
    fn stream(&mut self) -> Result<OutputStream, DecodeError> {
        match self.u8()? {
            1 => Ok(OutputStream::Stdout),
            2 => Ok(OutputStream::Stderr),
            _ => Err(DecodeError::BadValue("output stream")),
        }
    }
    fn strs(&mut self) -> Result<Vec<String>, DecodeError> {
        (0..self.len()?).map(|_| self.str()).collect()
    }
    fn status(&mut self) -> Result<ExitStatus, DecodeError> {
        match self.u8()? {
            0 => Ok(ExitStatus::Code(self.i32()?)),
            1 => Ok(ExitStatus::Signal(self.u8()?)),
            _ => Err(DecodeError::BadValue("exit status")),
        }
    }
    fn landlock(&mut self) -> Result<Vec<LandlockLayer>, DecodeError> {
        (0..self.len()?)
            .map(|_| {
                let rules = (0..self.len()?)
                    .map(|_| {
                        let path = self.str()?;
                        let flags = self.u8()?;
                        if flags > 3 {
                            return Err(DecodeError::BadValue("landlock rule"));
                        }
                        Ok(LandlockRule {
                            path,
                            rw: flags & 1 != 0,
                            dir: flags & 2 != 0,
                        })
                    })
                    .collect::<Result<_, _>>()?;
                Ok(LandlockLayer { rules })
            })
            .collect()
    }
    fn finish<T>(self, v: T) -> Result<T, DecodeError> {
        if self.0.is_empty() {
            Ok(v)
        } else {
            Err(DecodeError::TrailingBytes)
        }
    }
}

mod tag {
    pub const H_HELLO: u8 = 0x01;
    pub const H_SPAWN: u8 = 0x02;
    pub const H_STDIN: u8 = 0x03;
    pub const H_CLOSE_STDIN: u8 = 0x04;
    pub const H_SIGNAL: u8 = 0x05;
    pub const H_RESIZE: u8 = 0x06;
    pub const H_OUTPUT_ACK: u8 = 0x07;
    pub const H_FS: u8 = 0x08;
    pub const H_INSTALL_CA: u8 = 0x09;
    pub const H_FS_NOTIFY: u8 = 0x0a;
    pub const H_FREEZE: u8 = 0x0b;
    pub const H_THAW: u8 = 0x0c;
    pub const H_RESEED: u8 = 0x0d;
    pub const H_MOUNT: u8 = 0x0e;
    pub const H_RESUME: u8 = 0x0f;
    pub const H_FS_REPLAY: u8 = 0x10;
    pub const H_HOST_EXEC_INFO: u8 = 0x11;
    pub const H_HOST_STARTED: u8 = 0x12;
    pub const H_HOST_FALLBACK: u8 = 0x13;
    pub const H_HOST_OUTPUT: u8 = 0x14;
    pub const H_HOST_STDIN_ACK: u8 = 0x15;
    pub const H_HOST_TTY: u8 = 0x16;
    pub const H_HOST_EXITED: u8 = 0x17;
    pub const H_HOST_LISTEN: u8 = 0x18;
    pub const H_HOST_UNLISTEN: u8 = 0x19;
    pub const H_HOST_CONNECT: u8 = 0x1a;
    // 0x1b-0x1f: reserved for host mode (HostChildSpawn, ...).
    pub const H_KILL: u8 = 0x20;
    pub const H_REJOIN: u8 = 0x21;
    pub const H_WATCH_LISTEN: u8 = 0x22;
    pub const H_UNIX_LISTEN: u8 = 0x23;
    pub const H_UNIX_UNLISTEN: u8 = 0x24;
    pub const H_UNIX_CONNECT: u8 = 0x25;
    pub const H_UNIX_DATA: u8 = 0x26;
    pub const H_UNIX_ACK: u8 = 0x27;
    pub const H_UNIX_END: u8 = 0x28;
    pub const H_UNIX_CLOSE: u8 = 0x29;

    pub const G_HELLO: u8 = 0x81;
    pub const G_SPAWNED: u8 = 0x82;
    pub const G_SPAWN_FAILED: u8 = 0x83;
    pub const G_OUTPUT: u8 = 0x84;
    pub const G_STDIN_ACK: u8 = 0x85;
    pub const G_EXITED: u8 = 0x86;
    pub const G_ERROR: u8 = 0x87;
    pub const G_FS_RESULT: u8 = 0x88;
    pub const G_FS_EVENTS: u8 = 0x89;
    pub const G_CA_INSTALLED: u8 = 0x8a;
    pub const G_CA_SETTLED: u8 = 0x8b;
    pub const G_RESULT: u8 = 0x8c;
    pub const G_HOST_SPAWN: u8 = 0x8d;
    pub const G_HOST_STDIN: u8 = 0x8e;
    pub const G_HOST_CLOSE_STDIN: u8 = 0x8f;
    pub const G_HOST_SIGNAL: u8 = 0x90;
    pub const G_HOST_RESIZE: u8 = 0x91;
    pub const G_HOST_OUTPUT_ACK: u8 = 0x92;
    pub const G_HOST_OUTPUT_CLOSED: u8 = 0x93;
    // 0x94: reserved (HostChildEvent).
    pub const G_HOST_LISTENING: u8 = 0x95;
    pub const G_HOST_CONNECTED: u8 = 0x96;
    pub const G_KILLED: u8 = 0x97;
    pub const G_LISTENING: u8 = 0x98;
    pub const G_UNIX_LISTENING: u8 = 0x99;
    pub const G_UNIX_ACCEPTED: u8 = 0x9a;
    pub const G_UNIX_CONNECTED: u8 = 0x9b;
    pub const G_UNIX_DATA: u8 = 0x9c;
    pub const G_UNIX_ACK: u8 = 0x9d;
    pub const G_UNIX_END: u8 = 0x9e;
    pub const G_UNIX_CLOSE: u8 = 0x9f;
}

impl Message for HostMsg {
    fn encode_body(&self, out: &mut Vec<u8>) {
        let mut w = Writer(out);
        match self {
            HostMsg::Hello { version } => {
                w.u8(tag::H_HELLO).u16(*version);
            }
            HostMsg::Spawn(req) => {
                w.u8(tag::H_SPAWN)
                    .u32(req.id)
                    .str(&req.command)
                    .u32(req.args.len() as u32);
                for arg in &req.args {
                    w.str(arg);
                }
                w.u32(req.env.len() as u32);
                for (k, v) in &req.env {
                    w.str(k).str(v);
                }
                match &req.cwd {
                    Some(cwd) => w.u8(1).str(cwd),
                    None => w.u8(0),
                };
                match req.pty {
                    Some(size) => w.u8(1).pty(size),
                    None => w.u8(0),
                };
                match &req.user {
                    Some(user) => w.u8(1).str(user),
                    None => w.u8(0),
                };
                if !req.landlock.is_empty() {
                    w.landlock(&req.landlock);
                }
            }
            HostMsg::Stdin { id, data } => {
                w.u8(tag::H_STDIN).u32(*id).bytes(data);
            }
            HostMsg::CloseStdin { id } => {
                w.u8(tag::H_CLOSE_STDIN).u32(*id);
            }
            HostMsg::Signal { id, signal } => {
                w.u8(tag::H_SIGNAL).u32(*id).u8(*signal);
            }
            HostMsg::Resize { id, size } => {
                w.u8(tag::H_RESIZE).u32(*id).pty(*size);
            }
            HostMsg::OutputAck { id, stream, bytes } => {
                w.u8(tag::H_OUTPUT_ACK)
                    .u32(*id)
                    .u8(*stream as u8)
                    .u32(*bytes);
            }
            HostMsg::Fs { req, op } => {
                w.u8(tag::H_FS).u32(*req);
                encode_fs_op(&mut w, op);
            }
            HostMsg::InstallCa { req, pem } => {
                w.u8(tag::H_INSTALL_CA).u32(*req).str(pem);
            }
            HostMsg::FsNotify { changes } => {
                w.u8(tag::H_FS_NOTIFY);
                encode_events(&mut w, changes);
            }
            HostMsg::FsReplay { req, changes } => {
                w.u8(tag::H_FS_REPLAY).u32(*req);
                encode_events(&mut w, changes);
            }
            HostMsg::Freeze {
                req,
                paths,
                timeout_ms,
            } => {
                w.u8(tag::H_FREEZE).u32(*req).u32(paths.len() as u32);
                for p in paths {
                    w.str(p);
                }
                w.u32(*timeout_ms);
            }
            HostMsg::Thaw { req } => {
                w.u8(tag::H_THAW).u32(*req);
            }
            HostMsg::Resume => {
                w.u8(tag::H_RESUME);
            }
            HostMsg::Rejoin { version, session } => {
                w.u8(tag::H_REJOIN).u16(*version).u64(*session);
            }
            HostMsg::Reseed {
                req,
                unix_ms,
                entropy,
            } => {
                w.u8(tag::H_RESEED).u32(*req).u64(*unix_ms).bytes(entropy);
            }
            HostMsg::Mount {
                req,
                source,
                target,
                fstype,
                options,
            } => {
                w.u8(tag::H_MOUNT)
                    .u32(*req)
                    .str(source)
                    .str(target)
                    .str(fstype)
                    .str(options);
            }
            HostMsg::HostExecInfo {
                runners,
                mounts,
                excludes,
            } => {
                w.u8(tag::H_HOST_EXEC_INFO)
                    .strs(runners)
                    .strs(mounts)
                    .strs(excludes);
            }
            HostMsg::HostStarted { id } => {
                w.u8(tag::H_HOST_STARTED).u32(*id);
            }
            HostMsg::HostFallback { id, reason } => {
                w.u8(tag::H_HOST_FALLBACK).u32(*id).str(reason);
            }
            HostMsg::HostOutput { id, stream, data } => {
                w.u8(tag::H_HOST_OUTPUT)
                    .u32(*id)
                    .u8(*stream as u8)
                    .bytes(data);
            }
            HostMsg::HostStdinAck { id, bytes } => {
                w.u8(tag::H_HOST_STDIN_ACK).u32(*id).u32(*bytes);
            }
            HostMsg::HostTty { id, fd, raw } => {
                w.u8(tag::H_HOST_TTY).u32(*id).u8(*fd).bool(*raw);
            }
            HostMsg::HostExited { id, status } => {
                w.u8(tag::H_HOST_EXITED).u32(*id).status(*status);
            }
            HostMsg::HostListen {
                req,
                addr,
                port,
                uid,
            } => {
                w.u8(tag::H_HOST_LISTEN)
                    .u32(*req)
                    .str(addr)
                    .u16(*port)
                    .u32(*uid);
            }
            HostMsg::HostUnlisten { req } => {
                w.u8(tag::H_HOST_UNLISTEN).u32(*req);
            }
            HostMsg::HostConnect { req, port } => {
                w.u8(tag::H_HOST_CONNECT).u32(*req).u16(*port);
            }
            HostMsg::Kill {
                req,
                pid,
                signal,
                uid,
            } => {
                w.u8(tag::H_KILL).u32(*req).i32(*pid).u8(*signal).u32(*uid);
            }
            HostMsg::WatchListen { req, interval_ms } => {
                w.u8(tag::H_WATCH_LISTEN).u32(*req).u32(*interval_ms);
            }
            HostMsg::UnixListen {
                req,
                path,
                uid,
                gid,
                umask,
            } => {
                w.u8(tag::H_UNIX_LISTEN)
                    .u32(*req)
                    .str(path)
                    .u32(*uid)
                    .u32(*gid)
                    .u32(*umask);
            }
            HostMsg::UnixUnlisten { req } => {
                w.u8(tag::H_UNIX_UNLISTEN).u32(*req);
            }
            HostMsg::UnixConnect {
                req,
                path,
                uid,
                gid,
            } => {
                w.u8(tag::H_UNIX_CONNECT)
                    .u32(*req)
                    .str(path)
                    .u32(*uid)
                    .u32(*gid);
            }
            HostMsg::UnixData { conn, data } => {
                w.u8(tag::H_UNIX_DATA).u32(*conn).bytes(data);
            }
            HostMsg::UnixAck { conn, bytes } => {
                w.u8(tag::H_UNIX_ACK).u32(*conn).u32(*bytes);
            }
            HostMsg::UnixEnd { conn } => {
                w.u8(tag::H_UNIX_END).u32(*conn);
            }
            HostMsg::UnixClose { conn } => {
                w.u8(tag::H_UNIX_CLOSE).u32(*conn);
            }
        }
    }

    fn decode_body(body: &[u8]) -> Result<Self, DecodeError> {
        let mut r = Reader(body);
        let msg = match r.u8()? {
            tag::H_HELLO => HostMsg::Hello { version: r.u16()? },
            tag::H_SPAWN => {
                let id = r.u32()?;
                let command = r.str()?;
                let args = (0..r.len()?).map(|_| r.str()).collect::<Result<_, _>>()?;
                let env = (0..r.len()?)
                    .map(|_| Ok((r.str()?, r.str()?)))
                    .collect::<Result<_, _>>()?;
                let cwd = if r.u8()? != 0 { Some(r.str()?) } else { None };
                let pty = if r.u8()? != 0 { Some(r.pty()?) } else { None };
                let user = if r.u8()? != 0 { Some(r.str()?) } else { None };
                let landlock = if r.0.is_empty() {
                    Vec::new()
                } else {
                    r.landlock()?
                };
                HostMsg::Spawn(SpawnRequest {
                    id,
                    command,
                    args,
                    env,
                    cwd,
                    pty,
                    user,
                    landlock,
                })
            }
            tag::H_STDIN => HostMsg::Stdin {
                id: r.u32()?,
                data: r.bytes()?.to_vec(),
            },
            tag::H_CLOSE_STDIN => HostMsg::CloseStdin { id: r.u32()? },
            tag::H_SIGNAL => HostMsg::Signal {
                id: r.u32()?,
                signal: r.u8()?,
            },
            tag::H_RESIZE => HostMsg::Resize {
                id: r.u32()?,
                size: r.pty()?,
            },
            tag::H_OUTPUT_ACK => HostMsg::OutputAck {
                id: r.u32()?,
                stream: r.stream()?,
                bytes: r.u32()?,
            },
            tag::H_FS => HostMsg::Fs {
                req: r.u32()?,
                op: decode_fs_op(&mut r)?,
            },
            tag::H_INSTALL_CA => HostMsg::InstallCa {
                req: r.u32()?,
                pem: r.str()?,
            },
            tag::H_FS_NOTIFY => HostMsg::FsNotify {
                changes: decode_events(&mut r)?,
            },
            tag::H_FS_REPLAY => HostMsg::FsReplay {
                req: r.u32()?,
                changes: decode_events(&mut r)?,
            },
            tag::H_FREEZE => HostMsg::Freeze {
                req: r.u32()?,
                paths: (0..r.len()?).map(|_| r.str()).collect::<Result<_, _>>()?,
                timeout_ms: r.u32()?,
            },
            tag::H_THAW => HostMsg::Thaw { req: r.u32()? },
            tag::H_RESUME => HostMsg::Resume,
            tag::H_REJOIN => HostMsg::Rejoin {
                version: r.u16()?,
                session: r.u64()?,
            },
            tag::H_RESEED => HostMsg::Reseed {
                req: r.u32()?,
                unix_ms: r.u64()?,
                entropy: r.bytes()?.to_vec(),
            },
            tag::H_MOUNT => HostMsg::Mount {
                req: r.u32()?,
                source: r.str()?,
                target: r.str()?,
                fstype: r.str()?,
                options: r.str()?,
            },
            tag::H_HOST_EXEC_INFO => HostMsg::HostExecInfo {
                runners: r.strs()?,
                mounts: r.strs()?,
                excludes: r.strs()?,
            },
            tag::H_HOST_STARTED => HostMsg::HostStarted { id: r.u32()? },
            tag::H_HOST_FALLBACK => HostMsg::HostFallback {
                id: r.u32()?,
                reason: r.str()?,
            },
            tag::H_HOST_OUTPUT => HostMsg::HostOutput {
                id: r.u32()?,
                stream: r.stream()?,
                data: r.bytes()?.to_vec(),
            },
            tag::H_HOST_STDIN_ACK => HostMsg::HostStdinAck {
                id: r.u32()?,
                bytes: r.u32()?,
            },
            tag::H_HOST_TTY => HostMsg::HostTty {
                id: r.u32()?,
                fd: r.u8()?,
                raw: r.bool()?,
            },
            tag::H_HOST_EXITED => HostMsg::HostExited {
                id: r.u32()?,
                status: r.status()?,
            },
            tag::H_HOST_LISTEN => HostMsg::HostListen {
                req: r.u32()?,
                addr: r.str()?,
                port: r.u16()?,
                uid: r.u32()?,
            },
            tag::H_HOST_UNLISTEN => HostMsg::HostUnlisten { req: r.u32()? },
            tag::H_HOST_CONNECT => HostMsg::HostConnect {
                req: r.u32()?,
                port: r.u16()?,
            },
            tag::H_KILL => HostMsg::Kill {
                req: r.u32()?,
                pid: r.i32()?,
                signal: r.u8()?,
                uid: r.u32()?,
            },
            tag::H_WATCH_LISTEN => HostMsg::WatchListen {
                req: r.u32()?,
                interval_ms: r.u32()?,
            },
            tag::H_UNIX_LISTEN => HostMsg::UnixListen {
                req: r.u32()?,
                path: r.str()?,
                uid: r.u32()?,
                gid: r.u32()?,
                umask: r.u32()?,
            },
            tag::H_UNIX_UNLISTEN => HostMsg::UnixUnlisten { req: r.u32()? },
            tag::H_UNIX_CONNECT => HostMsg::UnixConnect {
                req: r.u32()?,
                path: r.str()?,
                uid: r.u32()?,
                gid: r.u32()?,
            },
            tag::H_UNIX_DATA => HostMsg::UnixData {
                conn: r.u32()?,
                data: r.bytes()?.to_vec(),
            },
            tag::H_UNIX_ACK => HostMsg::UnixAck {
                conn: r.u32()?,
                bytes: r.u32()?,
            },
            tag::H_UNIX_END => HostMsg::UnixEnd { conn: r.u32()? },
            tag::H_UNIX_CLOSE => HostMsg::UnixClose { conn: r.u32()? },
            t => return Err(DecodeError::UnknownTag(t)),
        };
        r.finish(msg)
    }
}

fn encode_events(w: &mut Writer<'_>, events: &[FsEvent]) {
    w.u32(events.len() as u32);
    for e in events {
        w.u8(e.kind as u8).str(&e.path);
    }
}

fn decode_events(r: &mut Reader<'_>) -> Result<Vec<FsEvent>, DecodeError> {
    (0..r.len()?)
        .map(|_| {
            let kind = match r.u8()? {
                1 => FsEventKind::Create,
                2 => FsEventKind::Modify,
                3 => FsEventKind::Delete,
                4 => FsEventKind::Overflow,
                _ => return Err(DecodeError::BadValue("fs event kind")),
            };
            Ok(FsEvent {
                kind,
                path: r.str()?,
            })
        })
        .collect()
}

fn encode_fs_op(w: &mut Writer<'_>, op: &FsOp) {
    match op {
        FsOp::Stat { path, follow } => w.u8(0).str(path).bool(*follow),
        FsOp::ReadDir { path } => w.u8(1).str(path),
        FsOp::Mkdir {
            path,
            mode,
            recursive,
        } => w.u8(2).str(path).u32(*mode).bool(*recursive),
        FsOp::Remove { path, recursive } => w.u8(3).str(path).bool(*recursive),
        FsOp::Rename { from, to } => w.u8(4).str(from).str(to),
        FsOp::Chmod { path, mode } => w.u8(5).str(path).u32(*mode),
        FsOp::Symlink { target, path } => w.u8(6).str(target).str(path),
        FsOp::ReadLink { path } => w.u8(7).str(path),
        FsOp::Read { path, offset, len } => w.u8(8).str(path).u64(*offset).u32(*len),
        FsOp::Write {
            path,
            offset,
            data,
            create,
            truncate,
            mode,
        } => w
            .u8(9)
            .str(path)
            .u64(*offset)
            .bytes(data)
            .bool(*create)
            .bool(*truncate)
            .u32(*mode),
        FsOp::Watch {
            watch,
            path,
            recursive,
        } => w.u8(10).u32(*watch).str(path).bool(*recursive),
        FsOp::Unwatch { watch } => w.u8(11).u32(*watch),
        FsOp::Sync { path } => w.u8(12).str(path),
    };
}

fn decode_fs_op(r: &mut Reader<'_>) -> Result<FsOp, DecodeError> {
    Ok(match r.u8()? {
        0 => FsOp::Stat {
            path: r.str()?,
            follow: r.bool()?,
        },
        1 => FsOp::ReadDir { path: r.str()? },
        2 => FsOp::Mkdir {
            path: r.str()?,
            mode: r.u32()?,
            recursive: r.bool()?,
        },
        3 => FsOp::Remove {
            path: r.str()?,
            recursive: r.bool()?,
        },
        4 => FsOp::Rename {
            from: r.str()?,
            to: r.str()?,
        },
        5 => FsOp::Chmod {
            path: r.str()?,
            mode: r.u32()?,
        },
        6 => FsOp::Symlink {
            target: r.str()?,
            path: r.str()?,
        },
        7 => FsOp::ReadLink { path: r.str()? },
        8 => FsOp::Read {
            path: r.str()?,
            offset: r.u64()?,
            len: r.u32()?,
        },
        9 => FsOp::Write {
            path: r.str()?,
            offset: r.u64()?,
            data: r.bytes()?.to_vec(),
            create: r.bool()?,
            truncate: r.bool()?,
            mode: r.u32()?,
        },
        10 => FsOp::Watch {
            watch: r.u32()?,
            path: r.str()?,
            recursive: r.bool()?,
        },
        11 => FsOp::Unwatch { watch: r.u32()? },
        12 => FsOp::Sync { path: r.str()? },
        _ => return Err(DecodeError::BadValue("fs op")),
    })
}

fn encode_fs_result(w: &mut Writer<'_>, result: &Result<FsReply, FsError>) {
    match result {
        Err(e) => {
            w.u8(0).i32(e.errno).str(&e.message);
        }
        Ok(FsReply::Unit) => {
            w.u8(1);
        }
        Ok(FsReply::Stat(st)) => {
            w.u8(2)
                .u8(st.file_type as u8)
                .u32(st.mode)
                .u64(st.size)
                .i64(st.mtime_ms);
        }
        Ok(FsReply::Entries(entries)) => {
            w.u8(3).u32(entries.len() as u32);
            for e in entries {
                w.str(&e.name).u8(e.file_type as u8);
            }
        }
        Ok(FsReply::Path(p)) => {
            w.u8(4).str(p);
        }
        Ok(FsReply::Data(d)) => {
            w.u8(5).bytes(d);
        }
    }
}

fn decode_fs_result(r: &mut Reader<'_>) -> Result<Result<FsReply, FsError>, DecodeError> {
    Ok(Ok(match r.u8()? {
        0 => {
            return Ok(Err(FsError {
                errno: r.i32()?,
                message: r.str()?,
            }));
        }
        1 => FsReply::Unit,
        2 => FsReply::Stat(FileStat {
            file_type: r.file_type()?,
            mode: r.u32()?,
            size: r.u64()?,
            mtime_ms: r.i64()?,
        }),
        3 => FsReply::Entries(
            (0..r.len()?)
                .map(|_| {
                    Ok(DirEntry {
                        name: r.str()?,
                        file_type: r.file_type()?,
                    })
                })
                .collect::<Result<_, _>>()?,
        ),
        4 => FsReply::Path(r.str()?),
        5 => FsReply::Data(r.bytes()?.to_vec()),
        _ => return Err(DecodeError::BadValue("fs result")),
    }))
}

impl Message for GuestMsg {
    fn encode_body(&self, out: &mut Vec<u8>) {
        let mut w = Writer(out);
        match self {
            GuestMsg::Hello { version, agent } => {
                w.u8(tag::G_HELLO).u16(*version).str(agent);
            }
            GuestMsg::Spawned { id, pid } => {
                w.u8(tag::G_SPAWNED).u32(*id).u32(*pid);
            }
            GuestMsg::SpawnFailed { id, errno, message } => {
                w.u8(tag::G_SPAWN_FAILED).u32(*id).i32(*errno).str(message);
            }
            GuestMsg::Output { id, stream, data } => {
                w.u8(tag::G_OUTPUT).u32(*id).u8(*stream as u8).bytes(data);
            }
            GuestMsg::StdinAck { id, bytes } => {
                w.u8(tag::G_STDIN_ACK).u32(*id).u32(*bytes);
            }
            GuestMsg::Exited { id, status } => {
                w.u8(tag::G_EXITED).u32(*id);
                match status {
                    ExitStatus::Code(code) => w.u8(0).i32(*code),
                    ExitStatus::Signal(sig) => w.u8(1).u8(*sig),
                };
            }
            GuestMsg::Error { message } => {
                w.u8(tag::G_ERROR).str(message);
            }
            GuestMsg::FsResult { req, result } => {
                w.u8(tag::G_FS_RESULT).u32(*req);
                encode_fs_result(&mut w, result);
            }
            GuestMsg::FsEvents { watch, events } => {
                w.u8(tag::G_FS_EVENTS).u32(*watch);
                encode_events(&mut w, events);
            }
            GuestMsg::CaInstalled {
                req,
                bundle,
                warnings,
            } => {
                w.u8(tag::G_CA_INSTALLED).u32(*req);
                match bundle {
                    Some(b) => w.u8(1).str(b),
                    None => w.u8(0),
                };
                w.u32(warnings.len() as u32);
                for warning in warnings {
                    w.str(warning);
                }
            }
            GuestMsg::Result {
                req,
                errno,
                message,
            } => {
                w.u8(tag::G_RESULT).u32(*req).i32(*errno).str(message);
            }
            GuestMsg::CaSettled { req, warnings } => {
                w.u8(tag::G_CA_SETTLED).u32(*req).u32(warnings.len() as u32);
                for warning in warnings {
                    w.str(warning);
                }
            }
            GuestMsg::HostSpawn(req) => {
                w.u8(tag::G_HOST_SPAWN)
                    .u32(req.id)
                    .u8(req.runner as u8)
                    .strs(&req.argv)
                    .u32(req.env.len() as u32);
                for (k, v) in &req.env {
                    w.str(k).str(v);
                }
                w.str(&req.cwd)
                    .u32(req.umask)
                    .u32(req.uid)
                    .u32(req.gid)
                    .u32(req.groups.len() as u32);
                for g in &req.groups {
                    w.u32(*g);
                }
                w.u32(req.pid).u32(req.ppid);
                for t in req.tty {
                    w.bool(t);
                }
                w.pty(req.size);
                for k in req.stdio.into_iter().flatten() {
                    w.u8(k);
                }
                if req.stdio.is_some() && !req.landlock.is_empty() {
                    w.landlock(&req.landlock);
                }
            }
            GuestMsg::HostStdin { id, data } => {
                w.u8(tag::G_HOST_STDIN).u32(*id).bytes(data);
            }
            GuestMsg::HostCloseStdin { id } => {
                w.u8(tag::G_HOST_CLOSE_STDIN).u32(*id);
            }
            GuestMsg::HostSignal { id, signal } => {
                w.u8(tag::G_HOST_SIGNAL).u32(*id).u8(*signal);
            }
            GuestMsg::HostResize { id, size } => {
                w.u8(tag::G_HOST_RESIZE).u32(*id).pty(*size);
            }
            GuestMsg::HostOutputAck { id, stream, bytes } => {
                w.u8(tag::G_HOST_OUTPUT_ACK)
                    .u32(*id)
                    .u8(*stream as u8)
                    .u32(*bytes);
            }
            GuestMsg::HostOutputClosed { id, stream } => {
                w.u8(tag::G_HOST_OUTPUT_CLOSED).u32(*id).u8(*stream as u8);
            }
            GuestMsg::HostListening { req, errno, port } => {
                w.u8(tag::G_HOST_LISTENING).u32(*req).i32(*errno).u16(*port);
            }
            GuestMsg::HostConnected { req, errno, port } => {
                w.u8(tag::G_HOST_CONNECTED).u32(*req).i32(*errno).u16(*port);
            }
            GuestMsg::Killed { req, errno } => {
                w.u8(tag::G_KILLED).u32(*req).i32(*errno);
            }
            GuestMsg::Listening { req, full, sockets } => {
                w.u8(tag::G_LISTENING)
                    .u32(*req)
                    .bool(*full)
                    .u32(sockets.len() as u32);
                for s in sockets {
                    w.bool(s.open)
                        .str(&s.addr)
                        .u16(s.port)
                        .u32(s.uid)
                        .u32(s.pid)
                        .str(&s.command);
                }
            }
            GuestMsg::UnixListening { req, errno } => {
                w.u8(tag::G_UNIX_LISTENING).u32(*req).i32(*errno);
            }
            GuestMsg::UnixAccepted { req, conn } => {
                w.u8(tag::G_UNIX_ACCEPTED).u32(*req).u32(*conn);
            }
            GuestMsg::UnixConnected { req, errno, conn } => {
                w.u8(tag::G_UNIX_CONNECTED).u32(*req).i32(*errno).u32(*conn);
            }
            GuestMsg::UnixData { conn, data } => {
                w.u8(tag::G_UNIX_DATA).u32(*conn).bytes(data);
            }
            GuestMsg::UnixAck { conn, bytes } => {
                w.u8(tag::G_UNIX_ACK).u32(*conn).u32(*bytes);
            }
            GuestMsg::UnixEnd { conn } => {
                w.u8(tag::G_UNIX_END).u32(*conn);
            }
            GuestMsg::UnixClose { conn } => {
                w.u8(tag::G_UNIX_CLOSE).u32(*conn);
            }
        }
    }

    fn decode_body(body: &[u8]) -> Result<Self, DecodeError> {
        let mut r = Reader(body);
        let msg = match r.u8()? {
            tag::G_HELLO => GuestMsg::Hello {
                version: r.u16()?,
                agent: r.str()?,
            },
            tag::G_SPAWNED => GuestMsg::Spawned {
                id: r.u32()?,
                pid: r.u32()?,
            },
            tag::G_SPAWN_FAILED => GuestMsg::SpawnFailed {
                id: r.u32()?,
                errno: r.i32()?,
                message: r.str()?,
            },
            tag::G_OUTPUT => GuestMsg::Output {
                id: r.u32()?,
                stream: r.stream()?,
                data: r.bytes()?.to_vec(),
            },
            tag::G_STDIN_ACK => GuestMsg::StdinAck {
                id: r.u32()?,
                bytes: r.u32()?,
            },
            tag::G_EXITED => {
                let id = r.u32()?;
                let status = match r.u8()? {
                    0 => ExitStatus::Code(r.i32()?),
                    1 => ExitStatus::Signal(r.u8()?),
                    _ => return Err(DecodeError::BadValue("exit status")),
                };
                GuestMsg::Exited { id, status }
            }
            tag::G_ERROR => GuestMsg::Error { message: r.str()? },
            tag::G_FS_RESULT => GuestMsg::FsResult {
                req: r.u32()?,
                result: decode_fs_result(&mut r)?,
            },
            tag::G_FS_EVENTS => GuestMsg::FsEvents {
                watch: r.u32()?,
                events: decode_events(&mut r)?,
            },
            tag::G_CA_INSTALLED => {
                let req = r.u32()?;
                let bundle = if r.bool()? { Some(r.str()?) } else { None };
                let warnings = (0..r.len()?).map(|_| r.str()).collect::<Result<_, _>>()?;
                GuestMsg::CaInstalled {
                    req,
                    bundle,
                    warnings,
                }
            }
            tag::G_RESULT => GuestMsg::Result {
                req: r.u32()?,
                errno: r.i32()?,
                message: r.str()?,
            },
            tag::G_CA_SETTLED => GuestMsg::CaSettled {
                req: r.u32()?,
                warnings: (0..r.len()?).map(|_| r.str()).collect::<Result<_, _>>()?,
            },
            tag::G_HOST_SPAWN => {
                let id = r.u32()?;
                let runner = match r.u8()? {
                    1 => HostRunner::Node,
                    _ => return Err(DecodeError::BadValue("host runner")),
                };
                let argv = r.strs()?;
                let env = (0..r.len()?)
                    .map(|_| Ok((r.str()?, r.str()?)))
                    .collect::<Result<_, _>>()?;
                let cwd = r.str()?;
                let (umask, uid, gid) = (r.u32()?, r.u32()?, r.u32()?);
                let groups = (0..r.len()?).map(|_| r.u32()).collect::<Result<_, _>>()?;
                let (pid, ppid) = (r.u32()?, r.u32()?);
                let tty = [r.bool()?, r.bool()?, r.bool()?];
                let size = r.pty()?;
                let stdio = if r.0.is_empty() {
                    None
                } else {
                    Some([r.u8()?, r.u8()?, r.u8()?])
                };
                let landlock = if r.0.is_empty() {
                    Vec::new()
                } else {
                    r.landlock()?
                };
                GuestMsg::HostSpawn(HostSpawnRequest {
                    id,
                    runner,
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
                })
            }
            tag::G_HOST_STDIN => GuestMsg::HostStdin {
                id: r.u32()?,
                data: r.bytes()?.to_vec(),
            },
            tag::G_HOST_CLOSE_STDIN => GuestMsg::HostCloseStdin { id: r.u32()? },
            tag::G_HOST_SIGNAL => GuestMsg::HostSignal {
                id: r.u32()?,
                signal: r.u8()?,
            },
            tag::G_HOST_RESIZE => GuestMsg::HostResize {
                id: r.u32()?,
                size: r.pty()?,
            },
            tag::G_HOST_OUTPUT_ACK => GuestMsg::HostOutputAck {
                id: r.u32()?,
                stream: r.stream()?,
                bytes: r.u32()?,
            },
            tag::G_HOST_OUTPUT_CLOSED => GuestMsg::HostOutputClosed {
                id: r.u32()?,
                stream: r.stream()?,
            },
            tag::G_HOST_LISTENING => GuestMsg::HostListening {
                req: r.u32()?,
                errno: r.i32()?,
                port: r.u16()?,
            },
            tag::G_HOST_CONNECTED => GuestMsg::HostConnected {
                req: r.u32()?,
                errno: r.i32()?,
                port: r.u16()?,
            },
            tag::G_KILLED => GuestMsg::Killed {
                req: r.u32()?,
                errno: r.i32()?,
            },
            tag::G_LISTENING => {
                let req = r.u32()?;
                let full = r.bool()?;
                let n = r.len()?;
                let mut sockets = Vec::with_capacity(n);
                for _ in 0..n {
                    sockets.push(ListenEntry {
                        open: r.bool()?,
                        addr: r.str()?,
                        port: r.u16()?,
                        uid: r.u32()?,
                        pid: r.u32()?,
                        command: r.str()?,
                    });
                }
                GuestMsg::Listening { req, full, sockets }
            }
            tag::G_UNIX_LISTENING => GuestMsg::UnixListening {
                req: r.u32()?,
                errno: r.i32()?,
            },
            tag::G_UNIX_ACCEPTED => GuestMsg::UnixAccepted {
                req: r.u32()?,
                conn: r.u32()?,
            },
            tag::G_UNIX_CONNECTED => GuestMsg::UnixConnected {
                req: r.u32()?,
                errno: r.i32()?,
                conn: r.u32()?,
            },
            tag::G_UNIX_DATA => GuestMsg::UnixData {
                conn: r.u32()?,
                data: r.bytes()?.to_vec(),
            },
            tag::G_UNIX_ACK => GuestMsg::UnixAck {
                conn: r.u32()?,
                bytes: r.u32()?,
            },
            tag::G_UNIX_END => GuestMsg::UnixEnd { conn: r.u32()? },
            tag::G_UNIX_CLOSE => GuestMsg::UnixClose { conn: r.u32()? },
            t => return Err(DecodeError::UnknownTag(t)),
        };
        r.finish(msg)
    }
}

/// Incremental frame splitter for non-blocking transports (e.g. bytes arriving from a virtqueue).
#[derive(Debug, Default)]
pub struct FrameDecoder {
    buf: Vec<u8>,
}

impl FrameDecoder {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&mut self, bytes: &[u8]) {
        self.buf.extend_from_slice(bytes);
    }

    /// Returns the next complete message, if any. An error means the stream is unusable.
    pub fn next_message<M: Message>(&mut self) -> Result<Option<M>, DecodeError> {
        let Some(head) = self.buf.get(..4) else {
            return Ok(None);
        };
        let len = u32::from_le_bytes(head.try_into().unwrap()) as usize;
        if len == 0 || len > MAX_FRAME {
            return Err(DecodeError::BadLength(len));
        }
        if self.buf.len() < 4 + len {
            return Ok(None);
        }
        let msg = M::decode_body(&self.buf[4..4 + len]);
        self.buf.drain(..4 + len);
        msg.map(Some)
    }
}

/// Reads one message from a blocking reader. Returns `Ok(None)` on clean EOF between frames.
pub fn read_message<M: Message, R: std::io::Read>(reader: &mut R) -> std::io::Result<Option<M>> {
    let mut head = [0u8; 4];
    let mut got = 0;
    while got < 4 {
        match reader.read(&mut head[got..])? {
            0 if got == 0 => return Ok(None),
            0 => return Err(std::io::ErrorKind::UnexpectedEof.into()),
            n => got += n,
        }
    }
    let len = u32::from_le_bytes(head) as usize;
    if len == 0 || len > MAX_FRAME {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            DecodeError::BadLength(len),
        ));
    }
    let mut body = vec![0; len];
    reader.read_exact(&mut body)?;
    M::decode_body(&body)
        .map(Some)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))
}

/// What [`read_message_or_skip`] read: a message, or a frame it passed over (`why`), its bytes read so that the
/// stream stays in step.
#[derive(Debug)]
pub enum ReadFrame<M> {
    Message(M),
    Skipped(String),
}

/// As [`read_message`], but a frame above [`MAX_FRAME`] (its body read and dropped, a chunk at a time) or one that
/// does not decode (an unknown tag, a short body) is [`ReadFrame::Skipped`] instead of an error: the length prefix
/// is the sender's on a reliable stream, so the next frame starts after it. A zero length is still an error.
pub fn read_message_or_skip<M: Message, R: std::io::Read>(
    reader: &mut R,
) -> std::io::Result<Option<ReadFrame<M>>> {
    let mut head = [0u8; 4];
    let mut got = 0;
    while got < 4 {
        match reader.read(&mut head[got..])? {
            0 if got == 0 => return Ok(None),
            0 => return Err(std::io::ErrorKind::UnexpectedEof.into()),
            n => got += n,
        }
    }
    let len = u32::from_le_bytes(head) as usize;
    if len == 0 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            DecodeError::BadLength(len),
        ));
    }
    if len > MAX_FRAME {
        let mut chunk = vec![0; MAX_CHUNK];
        let mut left = len;
        while left > 0 {
            let n = reader.read(&mut chunk[..left.min(MAX_CHUNK)])?;
            if n == 0 {
                return Err(std::io::ErrorKind::UnexpectedEof.into());
            }
            left -= n;
        }
        return Ok(Some(ReadFrame::Skipped(format!(
            "a frame of {len} bytes, above {MAX_FRAME}"
        ))));
    }
    let mut body = vec![0; len];
    reader.read_exact(&mut body)?;
    Ok(Some(match M::decode_body(&body) {
        Ok(m) => ReadFrame::Message(m),
        Err(e) => ReadFrame::Skipped(format!("a frame of {len} bytes that does not decode ({e})")),
    }))
}

/// Bytes of an Output frame before its data: length prefix, tag, id, stream, data length.
pub const OUTPUT_FRAME_HEADER: usize = 4 + 1 + 4 + 1 + 4;

/// Completes an Output frame whose data was written in place after [`OUTPUT_FRAME_HEADER`] bytes:
/// the result equals `GuestMsg::Output { id, stream, data }.to_frame()` without copying the data.
pub fn finish_output_frame(frame: &mut [u8], id: u32, stream: OutputStream) {
    assert!(
        frame.len() >= OUTPUT_FRAME_HEADER,
        "frame shorter than its header"
    );
    let body = (frame.len() - 4) as u32;
    let data = (frame.len() - OUTPUT_FRAME_HEADER) as u32;
    frame[0..4].copy_from_slice(&body.to_le_bytes());
    frame[4] = tag::G_OUTPUT;
    frame[5..9].copy_from_slice(&id.to_le_bytes());
    frame[9] = stream as u8;
    frame[10..14].copy_from_slice(&data.to_le_bytes());
}

/// Writes one framed message to a blocking writer.
pub fn write_message<M: Message, W: std::io::Write>(
    writer: &mut W,
    msg: &M,
) -> std::io::Result<()> {
    writer.write_all(&msg.to_frame())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn host_samples() -> Vec<HostMsg> {
        vec![
            HostMsg::Hello {
                version: PROTOCOL_VERSION,
            },
            HostMsg::Spawn(SpawnRequest {
                id: 7,
                command: "sh".into(),
                args: vec!["-c".into(), "echo ✓".into()],
                env: vec![("A".into(), "1".into()), ("B".into(), String::new())],
                cwd: Some("/workspace".into()),
                pty: Some(PtySize { cols: 80, rows: 24 }),
                user: Some("node".into()),
                landlock: vec![],
            }),
            HostMsg::Spawn(SpawnRequest {
                id: 9,
                command: "sh".into(),
                args: vec![],
                env: vec![],
                cwd: None,
                pty: None,
                user: None,
                landlock: vec![
                    LandlockLayer {
                        rules: vec![
                            LandlockRule {
                                path: "/".into(),
                                rw: false,
                                dir: true,
                            },
                            LandlockRule {
                                path: "/workspace".into(),
                                rw: true,
                                dir: true,
                            },
                            LandlockRule {
                                path: "/dev/null".into(),
                                rw: true,
                                dir: false,
                            },
                        ],
                    },
                    LandlockLayer { rules: vec![] },
                ],
            }),
            HostMsg::Spawn(SpawnRequest {
                id: 8,
                command: "true".into(),
                args: vec![],
                env: vec![],
                cwd: None,
                pty: None,
                user: None,
                landlock: vec![],
            }),
            HostMsg::Stdin {
                id: 7,
                data: vec![0, 1, 2, 255],
            },
            HostMsg::CloseStdin { id: 7 },
            HostMsg::Signal { id: 7, signal: 2 },
            HostMsg::Resize {
                id: 7,
                size: PtySize {
                    cols: 120,
                    rows: 40,
                },
            },
            HostMsg::OutputAck {
                id: 7,
                stream: OutputStream::Stderr,
                bytes: 4096,
            },
            HostMsg::Fs {
                req: 1,
                op: FsOp::Stat {
                    path: "/a".into(),
                    follow: false,
                },
            },
            HostMsg::Fs {
                req: 2,
                op: FsOp::ReadDir { path: "/".into() },
            },
            HostMsg::Fs {
                req: 3,
                op: FsOp::Mkdir {
                    path: "/a/b".into(),
                    mode: 0o755,
                    recursive: true,
                },
            },
            HostMsg::Fs {
                req: 4,
                op: FsOp::Remove {
                    path: "/a".into(),
                    recursive: true,
                },
            },
            HostMsg::Fs {
                req: 5,
                op: FsOp::Rename {
                    from: "/a".into(),
                    to: "/b".into(),
                },
            },
            HostMsg::Fs {
                req: 6,
                op: FsOp::Chmod {
                    path: "/a".into(),
                    mode: 0o4755,
                },
            },
            HostMsg::Fs {
                req: 7,
                op: FsOp::Symlink {
                    target: "../x".into(),
                    path: "/l".into(),
                },
            },
            HostMsg::Fs {
                req: 8,
                op: FsOp::ReadLink { path: "/l".into() },
            },
            HostMsg::Fs {
                req: 9,
                op: FsOp::Read {
                    path: "/f".into(),
                    offset: 1 << 40,
                    len: MAX_FS_CHUNK,
                },
            },
            HostMsg::Fs {
                req: 10,
                op: FsOp::Write {
                    path: "/f".into(),
                    offset: 3,
                    data: vec![1, 2, 3],
                    create: true,
                    truncate: false,
                    mode: 0o600,
                },
            },
            HostMsg::Fs {
                req: 11,
                op: FsOp::Watch {
                    watch: 1,
                    path: "/w".into(),
                    recursive: true,
                },
            },
            HostMsg::Fs {
                req: 12,
                op: FsOp::Unwatch { watch: 1 },
            },
            HostMsg::Fs {
                req: 13,
                op: FsOp::Sync { path: "/f".into() },
            },
            HostMsg::InstallCa {
                req: 13,
                pem: "-----BEGIN CERTIFICATE-----\n".into(),
            },
            HostMsg::Freeze {
                req: 20,
                paths: vec!["/data".into(), "/".into()],
                timeout_ms: 10_000,
            },
            HostMsg::Thaw { req: 21 },
            HostMsg::Resume,
            HostMsg::Rejoin {
                version: PROTOCOL_VERSION,
                session: 0x0123_4567_89ab_cdef,
            },
            HostMsg::Reseed {
                req: 22,
                unix_ms: 1_800_000_000_000,
                entropy: vec![7; 32],
            },
            HostMsg::Mount {
                req: 23,
                source: "webpod-ws".into(),
                target: "/workspace".into(),
                fstype: "9p".into(),
                options: "trans=virtio,version=9p2000.L".into(),
            },
            HostMsg::FsNotify {
                changes: vec![
                    FsEvent {
                        kind: FsEventKind::Modify,
                        path: "/workspace/a".into(),
                    },
                    FsEvent {
                        kind: FsEventKind::Delete,
                        path: "/workspace/b".into(),
                    },
                ],
            },
            HostMsg::FsReplay {
                req: 24,
                changes: vec![FsEvent {
                    kind: FsEventKind::Create,
                    path: "/workspace/c".into(),
                }],
            },
            HostMsg::HostExecInfo {
                runners: vec!["node".into()],
                mounts: vec!["/workspace".into()],
                excludes: vec!["/workspace/node_modules".into()],
            },
            HostMsg::HostExecInfo {
                runners: vec![],
                mounts: vec![],
                excludes: vec![],
            },
            HostMsg::HostStarted { id: 3 },
            HostMsg::HostFallback {
                id: 4,
                reason: "--inspect".into(),
            },
            HostMsg::HostOutput {
                id: 3,
                stream: OutputStream::Stderr,
                data: b"err\n".to_vec(),
            },
            HostMsg::HostStdinAck {
                id: 3,
                bytes: DEFAULT_WINDOW,
            },
            HostMsg::HostTty {
                id: 3,
                fd: 0,
                raw: true,
            },
            HostMsg::HostExited {
                id: 3,
                status: ExitStatus::Code(7),
            },
            HostMsg::HostExited {
                id: 5,
                status: ExitStatus::Signal(15),
            },
            HostMsg::HostListen {
                req: 9,
                addr: "127.0.0.1".into(),
                port: 5173,
                uid: 1000,
            },
            HostMsg::HostListen {
                req: 10,
                addr: "::".into(),
                port: 0,
                uid: 0,
            },
            HostMsg::HostUnlisten { req: 9 },
            HostMsg::HostConnect {
                req: 11,
                port: 3000,
            },
            HostMsg::Kill {
                req: 12,
                pid: -321,
                signal: 15,
                uid: 1000,
            },
            HostMsg::WatchListen {
                req: 13,
                interval_ms: 1000,
            },
            HostMsg::WatchListen {
                req: 14,
                interval_ms: 0,
            },
            HostMsg::UnixListen {
                req: 15,
                path: "/tmp/vscode-ipc-1.sock".into(),
                uid: 1000,
                gid: 1000,
                umask: 0o022,
            },
            HostMsg::UnixListen {
                req: 16,
                path: "\0abstract".into(),
                uid: 0,
                gid: 0,
                umask: 0,
            },
            HostMsg::UnixUnlisten { req: 15 },
            HostMsg::UnixConnect {
                req: 17,
                path: "/workspace/app.sock".into(),
                uid: 1000,
                gid: 100,
            },
            HostMsg::UnixData {
                conn: 3,
                data: b"{\"jsonrpc\":\"2.0\"}".to_vec(),
            },
            HostMsg::UnixData {
                conn: 3,
                data: vec![],
            },
            HostMsg::UnixAck {
                conn: 3,
                bytes: 65536,
            },
            HostMsg::UnixEnd { conn: 3 },
            HostMsg::UnixClose { conn: 3 },
        ]
    }

    fn guest_samples() -> Vec<GuestMsg> {
        vec![
            GuestMsg::Hello {
                version: PROTOCOL_VERSION,
                agent: "webpod-agent 0.0.0".into(),
            },
            GuestMsg::Spawned { id: 7, pid: 42 },
            GuestMsg::SpawnFailed {
                id: 8,
                errno: 2,
                message: "No such file".into(),
            },
            GuestMsg::Output {
                id: 7,
                stream: OutputStream::Stdout,
                data: b"hi\n".to_vec(),
            },
            GuestMsg::StdinAck { id: 7, bytes: 4 },
            GuestMsg::Exited {
                id: 7,
                status: ExitStatus::Code(-1),
            },
            GuestMsg::Exited {
                id: 7,
                status: ExitStatus::Signal(9),
            },
            GuestMsg::Error {
                message: "unknown process 9".into(),
            },
            GuestMsg::FsResult {
                req: 1,
                result: Ok(FsReply::Unit),
            },
            GuestMsg::FsResult {
                req: 2,
                result: Ok(FsReply::Stat(FileStat {
                    file_type: FileType::Symlink,
                    mode: 0o777,
                    size: u64::MAX,
                    mtime_ms: -5,
                })),
            },
            GuestMsg::FsResult {
                req: 3,
                result: Ok(FsReply::Entries(vec![
                    DirEntry {
                        name: "a".into(),
                        file_type: FileType::Dir,
                    },
                    DirEntry {
                        name: "b".into(),
                        file_type: FileType::Other,
                    },
                ])),
            },
            GuestMsg::FsResult {
                req: 4,
                result: Ok(FsReply::Path("../x".into())),
            },
            GuestMsg::FsResult {
                req: 5,
                result: Ok(FsReply::Data(vec![9; 10])),
            },
            GuestMsg::FsResult {
                req: 6,
                result: Err(FsError {
                    errno: 2,
                    message: "nope".into(),
                }),
            },
            GuestMsg::FsEvents {
                watch: 1,
                events: vec![
                    FsEvent {
                        kind: FsEventKind::Create,
                        path: "/w/a".into(),
                    },
                    FsEvent {
                        kind: FsEventKind::Overflow,
                        path: "/w".into(),
                    },
                ],
            },
            GuestMsg::CaInstalled {
                req: 7,
                bundle: Some("/etc/ssl/certs/ca-certificates.crt".into()),
                warnings: vec!["keytool failed".into()],
            },
            GuestMsg::CaInstalled {
                req: 8,
                bundle: None,
                warnings: vec![],
            },
            GuestMsg::CaSettled {
                req: 7,
                warnings: vec!["keytool: no".into()],
            },
            GuestMsg::Result {
                req: 20,
                errno: 95,
                message: "not supported".into(),
            },
            GuestMsg::HostSpawn(HostSpawnRequest {
                id: 1,
                runner: HostRunner::Node,
                argv: vec!["node".into(), "app.js".into(), "✓".into()],
                env: vec![
                    ("PATH".into(), "/usr/bin".into()),
                    ("E".into(), String::new()),
                ],
                cwd: "/workspace/app".into(),
                umask: 0o022,
                uid: 1000,
                gid: 1000,
                groups: vec![1000, 27],
                pid: 321,
                ppid: 300,
                tty: [true, true, false],
                size: PtySize {
                    cols: 132,
                    rows: 43,
                },
                stdio: Some([stdio_kind::TERMINAL, stdio_kind::TERMINAL, stdio_kind::NULL]),
                landlock: vec![],
            }),
            GuestMsg::HostSpawn(HostSpawnRequest {
                id: 3,
                runner: HostRunner::Node,
                argv: vec!["node".into()],
                env: vec![],
                cwd: "/".into(),
                umask: 0o022,
                uid: 0,
                gid: 0,
                groups: vec![],
                pid: 323,
                ppid: 300,
                tty: [false; 3],
                size: PtySize { cols: 0, rows: 0 },
                stdio: Some([stdio_kind::PIPE; 3]),
                landlock: vec![LandlockLayer {
                    rules: vec![LandlockRule {
                        path: "/tmp".into(),
                        rw: true,
                        dir: true,
                    }],
                }],
            }),
            GuestMsg::HostSpawn(HostSpawnRequest {
                id: 2,
                runner: HostRunner::Node,
                argv: vec!["node".into()],
                env: vec![],
                cwd: "/".into(),
                umask: 0o022,
                uid: 0,
                gid: 0,
                groups: vec![],
                pid: 322,
                ppid: 300,
                tty: [false; 3],
                size: PtySize { cols: 0, rows: 0 },
                stdio: None,
                landlock: vec![],
            }),
            GuestMsg::HostStdin {
                id: 1,
                data: vec![3, 4],
            },
            GuestMsg::HostCloseStdin { id: 1 },
            GuestMsg::HostSignal { id: 1, signal: 9 },
            GuestMsg::HostResize {
                id: 1,
                size: PtySize { cols: 80, rows: 24 },
            },
            GuestMsg::HostOutputAck {
                id: 1,
                stream: OutputStream::Stdout,
                bytes: 12,
            },
            GuestMsg::HostOutputClosed {
                id: 1,
                stream: OutputStream::Stderr,
            },
            GuestMsg::HostListening {
                req: 9,
                errno: 0,
                port: 5173,
            },
            GuestMsg::HostListening {
                req: 10,
                errno: 98,
                port: 0,
            },
            GuestMsg::HostConnected {
                req: 11,
                errno: 0,
                port: 40123,
            },
            GuestMsg::Killed { req: 12, errno: 3 },
            GuestMsg::Listening {
                req: 13,
                full: true,
                sockets: vec![ListenEntry {
                    open: true,
                    addr: "0.0.0.0".into(),
                    port: 8000,
                    uid: 0,
                    pid: 120,
                    command: "python3 -m http.server".into(),
                }],
            },
            GuestMsg::Listening {
                req: 0,
                full: false,
                sockets: vec![ListenEntry {
                    open: false,
                    addr: "127.0.0.1".into(),
                    port: 3000,
                    uid: 1000,
                    pid: 0,
                    command: String::new(),
                }],
            },
            GuestMsg::Listening {
                req: 14,
                full: true,
                sockets: vec![],
            },
            GuestMsg::UnixListening { req: 15, errno: 0 },
            GuestMsg::UnixListening { req: 16, errno: 98 },
            GuestMsg::UnixAccepted { req: 15, conn: 1 },
            GuestMsg::UnixConnected {
                req: 17,
                errno: 0,
                conn: 2,
            },
            GuestMsg::UnixConnected {
                req: 18,
                errno: 111,
                conn: 0,
            },
            GuestMsg::UnixData {
                conn: 1,
                data: vec![0, 1, 2, 255],
            },
            GuestMsg::UnixAck { conn: 2, bytes: 4 },
            GuestMsg::UnixEnd { conn: 1 },
            GuestMsg::UnixClose { conn: 2 },
        ]
    }

    #[test]
    fn round_trips_through_streaming_decoder() {
        let mut bytes = Vec::new();
        for m in host_samples() {
            m.encode(&mut bytes);
        }
        let mut dec = FrameDecoder::new();
        let mut out = Vec::new();
        // Feed one byte at a time to exercise partial frames.
        for b in bytes {
            dec.push(&[b]);
            while let Some(m) = dec.next_message::<HostMsg>().unwrap() {
                out.push(m);
            }
        }
        assert_eq!(out, host_samples());
    }

    #[test]
    fn round_trips_through_blocking_io() {
        let mut bytes = Vec::new();
        for m in guest_samples() {
            write_message(&mut bytes, &m).unwrap();
        }
        let mut cursor = std::io::Cursor::new(bytes);
        let mut out = Vec::new();
        while let Some(m) = read_message::<GuestMsg, _>(&mut cursor).unwrap() {
            out.push(m);
        }
        assert_eq!(out, guest_samples());
    }

    #[test]
    fn rejects_malformed_frames() {
        assert_eq!(
            HostMsg::decode_body(&[0x7f]),
            Err(DecodeError::UnknownTag(0x7f))
        );
        assert_eq!(
            HostMsg::decode_body(&[tag::H_CLOSE_STDIN, 1, 0]),
            Err(DecodeError::Truncated)
        );
        assert_eq!(
            HostMsg::decode_body(&[tag::H_CLOSE_STDIN, 1, 0, 0, 0, 9]),
            Err(DecodeError::TrailingBytes)
        );
        assert_eq!(
            HostMsg::decode_body(&[tag::H_OUTPUT_ACK, 0, 0, 0, 0, 3, 0, 0, 0, 0]),
            Err(DecodeError::BadValue("output stream"))
        );
        assert_eq!(
            GuestMsg::decode_body(&[tag::G_HOST_SPAWN, 1, 0, 0, 0, 2]),
            Err(DecodeError::BadValue("host runner"))
        );
        assert_eq!(
            HostMsg::decode_body(&[tag::H_HOST_TTY, 1, 0, 0, 0, 0, 2]),
            Err(DecodeError::BadValue("bool"))
        );
        // Huge element count must not allocate.
        let mut spawn = vec![tag::H_SPAWN, 0, 0, 0, 0, 0, 0, 0, 0];
        spawn.extend_from_slice(&u32::MAX.to_le_bytes());
        assert_eq!(HostMsg::decode_body(&spawn), Err(DecodeError::Truncated));
        let mut dec = FrameDecoder::new();
        dec.push(&((MAX_FRAME + 1) as u32).to_le_bytes());
        assert_eq!(
            dec.next_message::<HostMsg>(),
            Err(DecodeError::BadLength(MAX_FRAME + 1))
        );
    }

    #[test]
    fn output_frames_built_in_place() {
        for data in [&b""[..], b"x", &[7u8; 5000][..]] {
            let mut frame = vec![0u8; OUTPUT_FRAME_HEADER];
            frame.extend_from_slice(data);
            finish_output_frame(&mut frame, 0xdead_beef, OutputStream::Stderr);
            let msg = GuestMsg::Output {
                id: 0xdead_beef,
                stream: OutputStream::Stderr,
                data: data.to_vec(),
            };
            assert_eq!(frame, msg.to_frame());
        }
    }

    #[test]
    fn frames_above_max_or_not_decoding_are_skipped() {
        // A frame above MAX_FRAME (its body read), one with an unknown tag, then a message: the stream stays in step.
        let mut bytes = ((MAX_FRAME + 10) as u32).to_le_bytes().to_vec();
        bytes.extend(std::iter::repeat_n(7u8, MAX_FRAME + 10));
        bytes.extend_from_slice(&2u32.to_le_bytes());
        bytes.extend_from_slice(&[0x7f, 0]);
        bytes.extend(HostMsg::CloseStdin { id: 9 }.to_frame());
        let mut r = std::io::Cursor::new(bytes);
        let mut next = || read_message_or_skip::<HostMsg, _>(&mut r).unwrap();
        assert!(matches!(next(), Some(ReadFrame::Skipped(why)) if why.contains("above")));
        assert!(matches!(next(), Some(ReadFrame::Skipped(why)) if why.contains("does not decode")));
        assert!(matches!(
            next(),
            Some(ReadFrame::Message(HostMsg::CloseStdin { id: 9 }))
        ));
        assert!(next().is_none());
        // A zero length is no frame: the stream is broken.
        let mut zero = std::io::Cursor::new(vec![0, 0, 0, 0]);
        assert!(read_message_or_skip::<HostMsg, _>(&mut zero).is_err());
    }

    #[test]
    fn clean_and_unclean_eof() {
        let mut empty = std::io::Cursor::new(Vec::new());
        assert!(read_message::<HostMsg, _>(&mut empty).unwrap().is_none());
        let mut partial = std::io::Cursor::new(vec![5, 0]);
        assert!(read_message::<HostMsg, _>(&mut partial).is_err());
    }
}
