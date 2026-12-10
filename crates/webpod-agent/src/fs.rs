//! File system operations and inotify watches on behalf of the host.

use std::collections::{HashMap, HashSet};
use std::fs::{self, DirBuilder, File, Metadata, OpenOptions, Permissions};
use std::io::{self, Read};
use std::os::fd::{AsRawFd, OwnedFd};
use std::os::unix::fs::{DirBuilderExt, FileExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use webpod_agent_proto::{
    DirEntry, FileStat, FileType, FsError, FsEvent, FsEventKind, FsOp, FsReply, GuestMsg,
    MAX_FS_CHUNK,
};

use crate::session::Out;
use crate::sys;

/// Active watches of a session, by host-chosen id.
#[derive(Default, Clone)]
pub struct Watches(Arc<Mutex<HashMap<u32, Arc<AtomicBool>>>>);

impl Watches {
    pub fn stop_all(&self) {
        for stop in self.0.lock().unwrap().drain().map(|(_, s)| s) {
            stop.store(true, Ordering::Relaxed);
        }
    }
}

fn err(e: io::Error) -> FsError {
    FsError {
        errno: e.raw_os_error().unwrap_or(libc::EIO),
        message: e.to_string(),
    }
}

fn errno(errno: i32, message: impl Into<String>) -> FsError {
    FsError {
        errno,
        message: message.into(),
    }
}

fn abs(path: &str) -> Result<&Path, FsError> {
    if path.starts_with('/') {
        Ok(Path::new(path))
    } else {
        Err(errno(
            libc::EINVAL,
            format!("path must be absolute: {path}"),
        ))
    }
}

fn file_type(ft: fs::FileType) -> FileType {
    if ft.is_symlink() {
        FileType::Symlink
    } else if ft.is_dir() {
        FileType::Dir
    } else if ft.is_file() {
        FileType::File
    } else {
        FileType::Other
    }
}

fn stat(meta: &Metadata) -> FileStat {
    FileStat {
        file_type: file_type(meta.file_type()),
        mode: meta.mode() & 0o7777,
        size: meta.size(),
        mtime_ms: meta.mtime() * 1000 + meta.mtime_nsec() / 1_000_000,
    }
}

/// Runs one request. Blocking; the session calls it off the reader thread.
pub fn run(op: FsOp, watches: &Watches, out: &Out) -> Result<FsReply, FsError> {
    match op {
        FsOp::Stat { path, follow } => {
            let p = abs(&path)?;
            let meta = if follow {
                fs::metadata(p)
            } else {
                fs::symlink_metadata(p)
            };
            Ok(FsReply::Stat(stat(&meta.map_err(err)?)))
        }
        FsOp::ReadDir { path } => {
            let mut entries = Vec::new();
            for e in fs::read_dir(abs(&path)?).map_err(err)? {
                let e = e.map_err(err)?;
                let ft = e.file_type().map_err(err)?;
                entries.push(DirEntry {
                    name: e.file_name().to_string_lossy().into_owned(),
                    file_type: file_type(ft),
                });
            }
            entries.sort_by(|a, b| a.name.cmp(&b.name));
            Ok(FsReply::Entries(entries))
        }
        FsOp::Mkdir {
            path,
            mode,
            recursive,
        } => {
            DirBuilder::new()
                .recursive(recursive)
                .mode(mode)
                .create(abs(&path)?)
                .map_err(err)?;
            Ok(FsReply::Unit)
        }
        FsOp::Remove { path, recursive } => {
            let p = abs(&path)?;
            let meta = fs::symlink_metadata(p).map_err(err)?;
            let res = match (meta.is_dir(), recursive) {
                (true, true) => fs::remove_dir_all(p),
                (true, false) => fs::remove_dir(p),
                (false, _) => fs::remove_file(p),
            };
            res.map_err(err)?;
            Ok(FsReply::Unit)
        }
        FsOp::Rename { from, to } => {
            fs::rename(abs(&from)?, abs(&to)?).map_err(err)?;
            Ok(FsReply::Unit)
        }
        FsOp::Chmod { path, mode } => {
            fs::set_permissions(abs(&path)?, Permissions::from_mode(mode)).map_err(err)?;
            Ok(FsReply::Unit)
        }
        FsOp::Symlink { target, path } => {
            std::os::unix::fs::symlink(target, abs(&path)?).map_err(err)?;
            Ok(FsReply::Unit)
        }
        FsOp::ReadLink { path } => {
            let target = fs::read_link(abs(&path)?).map_err(err)?;
            Ok(FsReply::Path(target.to_string_lossy().into_owned()))
        }
        FsOp::Read { path, offset, len } => {
            let file = File::open(abs(&path)?).map_err(err)?;
            if file.metadata().map_err(err)?.is_dir() {
                return Err(errno(libc::EISDIR, format!("{path} is a directory")));
            }
            let mut buf = vec![0u8; len.min(MAX_FS_CHUNK) as usize];
            let mut got = 0;
            while got < buf.len() {
                match file.read_at(&mut buf[got..], offset + got as u64) {
                    Ok(0) => break,
                    Ok(n) => got += n,
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                    Err(e) => return Err(err(e)),
                }
            }
            buf.truncate(got);
            Ok(FsReply::Data(buf))
        }
        FsOp::Write {
            path,
            offset,
            data,
            create,
            truncate,
            mode,
        } => {
            let file = OpenOptions::new()
                .write(true)
                .create(create)
                .truncate(truncate)
                .mode(mode)
                .open(abs(&path)?)
                .map_err(err)?;
            file.write_all_at(&data, offset).map_err(err)?;
            Ok(FsReply::Unit)
        }
        FsOp::Watch {
            watch,
            path,
            recursive,
        } => {
            let root = abs(&path)?.to_path_buf();
            let mut watcher = Watcher::new(root, recursive).map_err(err)?;
            let stop = Arc::new(AtomicBool::new(false));
            {
                let mut map = watches.0.lock().unwrap();
                if map.contains_key(&watch) {
                    return Err(errno(libc::EEXIST, format!("watch {watch} exists")));
                }
                map.insert(watch, stop.clone());
            }
            let out = out.clone();
            thread::spawn(move || watcher.run(watch, &stop, &out));
            Ok(FsReply::Unit)
        }
        FsOp::Sync { path } if path.is_empty() => {
            // SAFETY: sync takes no arguments and cannot fail.
            unsafe { libc::sync() };
            Ok(FsReply::Unit)
        }
        FsOp::Sync { path } => {
            let path = abs(&path)?;
            File::open(path).and_then(|f| f.sync_all()).map_err(err)?;
            // Its directory entry too: a new file is then there under its name after a crash.
            if let Some(dir) = path.parent() {
                File::open(dir).and_then(|d| d.sync_all()).map_err(err)?;
            }
            Ok(FsReply::Unit)
        }
        FsOp::Unwatch { watch } => match watches.0.lock().unwrap().remove(&watch) {
            Some(stop) => {
                stop.store(true, Ordering::Relaxed);
                Ok(FsReply::Unit)
            }
            None => Err(errno(libc::EINVAL, format!("unknown watch {watch}"))),
        },
    }
}

const WATCH_MASK: u32 = libc::IN_CREATE
    | libc::IN_DELETE
    | libc::IN_MODIFY
    | libc::IN_CLOSE_WRITE
    | libc::IN_ATTRIB
    | libc::IN_MOVED_FROM
    | libc::IN_MOVED_TO
    | libc::IN_DELETE_SELF
    | libc::IN_MOVE_SELF;
/// Quiet period that ends a batch, and the longest a batch may be held.
const SETTLE: Duration = Duration::from_millis(30);
const MAX_HOLD: Duration = Duration::from_millis(200);
const MAX_BATCH: usize = 512;

struct Watcher {
    fd: OwnedFd,
    root: PathBuf,
    recursive: bool,
    dirs: HashMap<i32, PathBuf>,
}

impl Watcher {
    fn new(root: PathBuf, recursive: bool) -> io::Result<Self> {
        fs::symlink_metadata(&root)?;
        let mut w = Watcher {
            fd: sys::inotify_init()?,
            root: root.clone(),
            recursive,
            dirs: HashMap::new(),
        };
        w.add(&root, true)?;
        Ok(w)
    }

    /// Watches `path` and, when recursive, every directory below it (symlinks not followed).
    fn add(&mut self, path: &Path, strict: bool) -> io::Result<()> {
        let wd = match sys::inotify_add_watch(
            self.fd.as_raw_fd(),
            path,
            WATCH_MASK | libc::IN_DONT_FOLLOW,
        ) {
            Ok(wd) => wd,
            Err(_) if !strict => return Ok(()),
            Err(e) => return Err(e),
        };
        self.dirs.insert(wd, path.to_path_buf());
        if self.recursive && fs::symlink_metadata(path).is_ok_and(|m| m.is_dir()) {
            if let Ok(entries) = fs::read_dir(path) {
                for e in entries.flatten() {
                    if e.file_type().is_ok_and(|t| t.is_dir()) {
                        self.add(&e.path(), false)?;
                    }
                }
            }
        }
        Ok(())
    }

    fn run(&mut self, watch: u32, stop: &AtomicBool, out: &Out) {
        let mut batch: Vec<FsEvent> = Vec::new();
        let mut since = Instant::now();
        let mut buf = vec![0u8; 64 * 1024];
        let mut file = File::from(self.fd.try_clone().expect("dup inotify fd"));
        while !stop.load(Ordering::Relaxed) {
            let ready =
                sys::poll_readable(self.fd.as_raw_fd(), SETTLE.as_millis() as i32).unwrap_or(false);
            if ready {
                match file.read(&mut buf) {
                    Ok(n) => self.parse(&buf[..n], &mut batch),
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => {}
                    Err(_) => return,
                }
                if batch.len() == 1 {
                    since = Instant::now();
                }
            }
            let flush = !batch.is_empty()
                && (!ready || batch.len() >= MAX_BATCH || since.elapsed() >= MAX_HOLD);
            if flush
                && out
                    .send(GuestMsg::FsEvents {
                        watch,
                        events: std::mem::take(&mut batch),
                    })
                    .is_err()
            {
                return;
            }
        }
    }

    fn parse(&mut self, mut buf: &[u8], batch: &mut Vec<FsEvent>) {
        const HEADER: usize = std::mem::size_of::<libc::inotify_event>();
        while buf.len() >= HEADER {
            let field = |at: usize| u32::from_ne_bytes(buf[at..at + 4].try_into().unwrap());
            let (wd, mask, len) = (field(0) as i32, field(4), field(12) as usize);
            let name = &buf[HEADER..(HEADER + len).min(buf.len())];
            let name = &name[..name.iter().position(|&b| b == 0).unwrap_or(name.len())];
            buf = &buf[(HEADER + len).min(buf.len())..];

            if mask & libc::IN_Q_OVERFLOW != 0 {
                push(batch, FsEventKind::Overflow, &self.root);
                continue;
            }
            let Some(dir) = self.dirs.get(&wd) else {
                continue;
            };
            let path = if name.is_empty() {
                dir.clone()
            } else {
                use std::os::unix::ffi::OsStrExt;
                dir.join(std::ffi::OsStr::from_bytes(name))
            };
            if mask & libc::IN_IGNORED != 0 {
                self.dirs.remove(&wd);
            } else if mask & (libc::IN_CREATE | libc::IN_MOVED_TO) != 0 {
                push(batch, FsEventKind::Create, &path);
                if self.recursive && mask & libc::IN_ISDIR != 0 {
                    self.add(&path, false).ok();
                }
            } else if mask & (libc::IN_DELETE | libc::IN_MOVED_FROM) != 0 {
                push(batch, FsEventKind::Delete, &path);
            } else if mask & (libc::IN_DELETE_SELF | libc::IN_MOVE_SELF) != 0 {
                if path == self.root {
                    push(batch, FsEventKind::Delete, &path);
                }
            } else {
                push(batch, FsEventKind::Modify, &path);
            }
        }
    }
}

/// Appends an event unless it adds nothing to the batch (same event, or a modify of a file
/// created in this batch).
fn push(batch: &mut Vec<FsEvent>, kind: FsEventKind, path: &Path) {
    let path = path.to_string_lossy();
    let redundant = batch
        .iter()
        .rev()
        .find(|e| e.path == path)
        .is_some_and(|last| {
            last.kind == kind || (kind == FsEventKind::Modify && last.kind == FsEventKind::Create)
        });
    if !redundant {
        batch.push(FsEvent {
            kind,
            path: path.into_owned(),
        });
    }
}

/// A replay to acknowledge (FsReplay): answered with GuestMsg::Result once done.
pub type Ack = (Out, u32);

/// Queues changes for [`replay`] on one thread, in order: replays of related paths (a directory
/// and a file in it, a create and a later delete of one path) must neither overlap nor swap. With
/// `ack` (FsReplay), the batch is skipped while nothing watches its file system with inotify (a
/// watcher that starts later reads the tree as it is), and so is each change no inotify watch can
/// see ([`replay_seen`]); answered either way: one with nothing replayed [`SKIPPED_SPACING`]
/// after the last such one at the soonest. The answer of a batch skipped because nothing watches
/// its file system says so (`message` "unwatched", feature `fs-watched`): for a second after it,
/// the SDK makes a page `mkdir -p`'s levels at once rather than one at a time for a watcher.
pub fn replay_later(changes: Vec<FsEvent>, ack: Option<Ack>) {
    type Batch = (Vec<FsEvent>, Option<Ack>);
    static QUEUE: OnceLock<Mutex<mpsc::Sender<Batch>>> = OnceLock::new();
    let queue = QUEUE.get_or_init(|| {
        let (tx, rx) = mpsc::channel::<Batch>();
        thread::spawn(move || {
            let mut marks = InotifyMarks::default();
            let mut skipped: Option<Instant> = None;
            let mut made = HashMap::new();
            for (changes, ack) in rx {
                let mut unwatched = false;
                let replayed = if ack.is_none() {
                    replay(&changes);
                    true
                } else if marks.watched(&changes) {
                    let dev = changes
                        .first()
                        .and_then(|c| Path::new(&c.path).parent())
                        .and_then(|dir| marks.device(dir));
                    match (dev, WatchedInodes::scan()) {
                        (Some(dev), Ok(mut seen)) if seen.only_inotify && seen.on(dev) => {
                            replay_seen(&changes, &mut seen, &mut made) > 0
                        }
                        // Watched in a way the inotify marks do not show: all of it.
                        _ => {
                            replay(&changes);
                            true
                        }
                    }
                } else {
                    unwatched = true;
                    false
                };
                if !replayed {
                    if let Some(wait) =
                        skipped.and_then(|t| SKIPPED_SPACING.checked_sub(t.elapsed()))
                    {
                        thread::sleep(wait);
                    }
                    skipped = Some(Instant::now());
                }
                if let Some((out, req)) = ack {
                    let message = if unwatched { UNWATCHED } else { "" };
                    out.send(GuestMsg::Result {
                        req,
                        errno: 0,
                        message: message.into(),
                    })
                    .ok();
                }
            }
        });
        Mutex::new(tx)
    });
    let _ = queue.lock().map(|tx| tx.send((changes, ack)));
}

/// The file systems with an inotify mark in the guest (any process). The webpod guest kernel lists
/// them in [`WATCHED_LIST`] (guest/patches/0002-fsnotify-watched.patch), read for every batch;
/// with another kernel they are read from `/proc/*/fdinfo`: again after [`MARKS_WATCHED_TTL`] when
/// the device had a mark, after [`MARKS_UNWATCHED_TTL`] when it had none (a watcher starting
/// meanwhile misses at most that much).
struct InotifyMarks {
    /// [`WATCHED_LIST`], or none once the kernel did not have it.
    list: Option<PathBuf>,
    devices: HashSet<u64>,
    read: Option<Instant>,
    /// The device of the last batch's directory (a stat on 9P costs ~10 ms under TCG).
    dir: Option<(PathBuf, u64, Instant)>,
}

impl Default for InotifyMarks {
    fn default() -> Self {
        Self {
            list: Some(PathBuf::from(WATCHED_LIST)),
            devices: HashSet::new(),
            read: None,
            dir: None,
        }
    }
}

/// The answer of an FsReplay batch skipped because nothing watches its file system with inotify.
pub const UNWATCHED: &str = "unwatched";

/// The SDK sends the next batch once this one is answered: skipped batches answered at once made a
/// host npm install send one per guest round trip (2 200 for ng's, each costing the guest; 300 with
/// the fdinfo scan, about 340 with this). A guest process the SDK starts waits for the batches
/// before it (settle) up to this much longer.
const SKIPPED_SPACING: Duration = Duration::from_millis(50);

/// The s_dev (hex) of each file system with an fsnotify mark now, one per line: one small read,
/// where the fdinfo scan made the engine compile about a thousand TBs during an npm install.
const WATCHED_LIST: &str = "/proc/fs/fsnotify_watched";
/// How long a read of the inotify marks answers for a device that had one.
const MARKS_WATCHED_TTL: Duration = Duration::from_millis(200);
/// How long it answers for a device that had none: short, as a batch it answers for is skipped.
const MARKS_UNWATCHED_TTL: Duration = Duration::from_millis(50);

impl InotifyMarks {
    /// Something watches the file system of `changes` (or it cannot tell).
    fn watched(&mut self, changes: &[FsEvent]) -> bool {
        let Some(dir) = changes.first().and_then(|c| Path::new(&c.path).parent()) else {
            return true;
        };
        if let Some(list) = &self.list {
            match watched_list(list) {
                // Nothing watched at all: not even the stat of the directory.
                Ok(devices) if devices.is_empty() => return false,
                Ok(devices) => {
                    return self.device(dir).is_none_or(|dev| devices.contains(&dev));
                }
                Err(e) if e.kind() == io::ErrorKind::NotFound => self.list = None,
                Err(_) => return true,
            }
        }
        let Some(dev) = self.device(dir) else {
            return true;
        };
        let ttl = if self.devices.contains(&dev) {
            MARKS_WATCHED_TTL
        } else {
            MARKS_UNWATCHED_TTL
        };
        if self.read.is_none_or(|t| t.elapsed() > ttl) {
            match inotify_devices() {
                Ok(d) => self.devices = d,
                Err(_) => return true,
            }
            self.read = Some(Instant::now());
        }
        self.devices.contains(&dev)
    }

    /// The device of `dir`, the last one's again for 2 s.
    fn device(&mut self, dir: &Path) -> Option<u64> {
        match &self.dir {
            Some((d, dev, at)) if d == dir && at.elapsed() < Duration::from_secs(2) => Some(*dev),
            _ => {
                let dev = device_of(dir)?;
                self.dir = Some((dir.to_path_buf(), dev, Instant::now()));
                Some(dev)
            }
        }
    }
}

/// The devices of [`WATCHED_LIST`].
fn watched_list(path: &Path) -> io::Result<HashSet<u64>> {
    Ok(fs::read_to_string(path)?
        .lines()
        .filter_map(|l| u64::from_str_radix(l.trim(), 16).ok())
        .collect())
}

/// The kernel device number (as `/proc/*/fdinfo` shows it) of the file system holding `path`, or
/// of its nearest existing ancestor.
fn device_of(path: &Path) -> Option<u64> {
    let dev = path
        .ancestors()
        .find_map(|p| fs::symlink_metadata(p).ok())?
        .dev();
    Some((u64::from(libc::major(dev)) << 20) | u64::from(libc::minor(dev)))
}

/// Devices with an inotify mark: `sdev:` of every `inotify` line of every inotify fd.
fn inotify_devices() -> io::Result<HashSet<u64>> {
    let mut devices = HashSet::new();
    for proc in fs::read_dir("/proc")?.flatten() {
        if !proc
            .file_name()
            .to_str()
            .is_some_and(|n| n.bytes().all(|b| b.is_ascii_digit()))
        {
            continue;
        }
        let Ok(fds) = fs::read_dir(proc.path().join("fd")) else {
            continue;
        };
        for fd in fds.flatten() {
            if fs::read_link(fd.path()).ok().as_deref() != Some(Path::new("anon_inode:inotify")) {
                continue;
            }
            let Ok(info) = fs::read_to_string(proc.path().join("fdinfo").join(fd.file_name()))
            else {
                continue;
            };
            for line in info.lines().filter(|l| l.starts_with("inotify ")) {
                let sdev = line
                    .split_whitespace()
                    .find_map(|f| f.strip_prefix("sdev:"));
                if let Some(d) = sdev.and_then(|v| u64::from_str_radix(v, 16).ok()) {
                    devices.insert(d);
                }
            }
        }
    }
    Ok(devices)
}

/// The inodes with an inotify watch in the guest: `ino:` and `sdev:` of every `inotify` line of
/// every inotify fd's fdinfo.
struct WatchedInodes {
    /// `/proc/<pid>/fdinfo/<fd>` of each inotify fd the scan found, read again by [`Self::reread`].
    fds: Vec<PathBuf>,
    inodes: HashSet<(u64, u64)>,
    /// No fanotify fd: inotify's marks are all there is to see (dnotify's, never used now, aside).
    only_inotify: bool,
}

/// How long a directory a replay made, in a watched one, may take to get a watch of its own: a
/// recursive watcher adds one when it reads the create (a native one misses what is made in it
/// before that too). Its changes until then wait; then they are replayed, or skipped as unwatched.
const MADE_DIR_WAIT: Duration = Duration::from_millis(250);
const MADE_DIR_POLL: Duration = Duration::from_millis(25);

impl WatchedInodes {
    /// Every process's inotify fds and their marks.
    fn scan() -> io::Result<Self> {
        let mut w = WatchedInodes {
            fds: Vec::new(),
            inodes: HashSet::new(),
            only_inotify: true,
        };
        for proc in fs::read_dir("/proc")?.flatten() {
            if !proc
                .file_name()
                .to_str()
                .is_some_and(|n| n.bytes().all(|b| b.is_ascii_digit()))
            {
                continue;
            }
            let Ok(fds) = fs::read_dir(proc.path().join("fd")) else {
                continue;
            };
            for fd in fds.flatten() {
                match fs::read_link(fd.path())
                    .ok()
                    .as_deref()
                    .and_then(Path::to_str)
                {
                    Some("anon_inode:inotify") => {
                        w.fds.push(proc.path().join("fdinfo").join(fd.file_name()))
                    }
                    Some("anon_inode:[fanotify]") => w.only_inotify = false,
                    _ => {}
                }
            }
        }
        w.reread();
        Ok(w)
    }

    /// The marks of the fds found by the scan, read again.
    fn reread(&mut self) {
        self.inodes.clear();
        for info in &self.fds {
            let Ok(info) = fs::read_to_string(info) else {
                continue;
            };
            for line in info.lines().filter(|l| l.starts_with("inotify ")) {
                let field = |k: &str| {
                    line.split_whitespace()
                        .find_map(|f| f.strip_prefix(k))
                        .and_then(|v| u64::from_str_radix(v, 16).ok())
                };
                if let (Some(dev), Some(ino)) = (field("sdev:"), field("ino:")) {
                    self.inodes.insert((dev, ino));
                }
            }
        }
    }

    /// Something on device `dev` has a mark.
    fn on(&self, dev: u64) -> bool {
        self.inodes.iter().any(|&(d, _)| d == dev)
    }
}

/// The device (as fdinfo shows it) and inode of `path`.
fn inode_of(path: &Path, follow: bool) -> Option<(u64, u64)> {
    let meta = if follow {
        fs::metadata(path)
    } else {
        fs::symlink_metadata(path)
    }
    .ok()?;
    let dev = (u64::from(libc::major(meta.dev())) << 20) | u64::from(libc::minor(meta.dev()));
    Some((dev, meta.ino()))
}

/// Replays the changes an inotify watch can see: in a directory with a watch, or a modify of a
/// file with one (a create or delete makes another inode, which none watches yet). A host's npm
/// install into a node_modules its watchers ignore is then a stat of each directory, not four 9P
/// round trips per file. A directory a replay makes in a watched one is waited for up to
/// [`MADE_DIR_WAIT`] (`made`, kept across batches) before what is in it counts as unwatched.
/// Returns how many it replayed.
fn replay_seen(
    changes: &[FsEvent],
    seen: &mut WatchedInodes,
    made: &mut HashMap<PathBuf, Instant>,
) -> usize {
    made.retain(|_, at| at.elapsed() < MADE_DIR_WAIT);
    // Directories: watched or not, for this batch.
    let mut dirs: HashMap<PathBuf, bool> = HashMap::new();
    let mut replayed = 0;
    for change in changes {
        let path = Path::new(&change.path);
        let Some(dir) = path.parent().filter(|_| path.is_absolute()) else {
            continue;
        };
        let watched = match dirs.get(dir) {
            Some(&w) => w,
            None => {
                let w = dir_watched(dir, seen, made);
                dirs.insert(dir.to_path_buf(), w);
                w
            }
        };
        let watched = watched
            || (change.kind == FsEventKind::Modify
                && inode_of(path, false).is_some_and(|id| seen.inodes.contains(&id)));
        if !watched {
            continue;
        }
        replayed += 1;
        if replay_change(change) {
            made.insert(path.to_path_buf(), Instant::now());
            dirs.remove(path);
        }
    }
    replayed
}

/// `dir` has a watch; one a replay made (`made`) is waited for until [`MADE_DIR_WAIT`] is over.
fn dir_watched(dir: &Path, seen: &mut WatchedInodes, made: &HashMap<PathBuf, Instant>) -> bool {
    let Some(id) = inode_of(dir, true) else {
        return false;
    };
    if seen.inodes.contains(&id) {
        return true;
    }
    let Some(at) = made.get(dir) else {
        return false;
    };
    while at.elapsed() < MADE_DIR_WAIT {
        thread::sleep(MADE_DIR_POLL);
        seen.reread();
        if seen.inodes.contains(&id) {
            return true;
        }
    }
    false
}

/// Replays changes made outside the guest so inotify watchers see them (workspace-fs.md §3).
/// Best effort: a path that no longer matches the change (e.g. modified, then deleted) is skipped.
pub fn replay(changes: &[FsEvent]) {
    for change in changes {
        replay_change(change);
    }
}

/// Replays one change; true for the create of a directory.
fn replay_change(change: &FsEvent) -> bool {
    let path = Path::new(&change.path);
    if !path.is_absolute() {
        return false;
    }
    match change.kind {
        FsEventKind::Modify => {
            let _ = touch_in_place(path);
            false
        }
        FsEventKind::Create => match fs::symlink_metadata(path) {
            Ok(meta) => {
                let _ = replay_create_with(path, &meta, || {});
                meta.is_dir()
            }
            Err(_) => false,
        },
        FsEventKind::Delete => {
            let _ = replay_delete(path, || {});
            false
        }
        FsEventKind::Overflow => false,
    }
}

/// A create. A file (or symlink, ...) is renamed away and linked back (`IN_MOVED_FROM`,
/// `IN_CREATE`), which never replaces: if `path` was created again in between (a newer version,
/// written by the page or by a guest process), that one stays and the renamed-away one is dropped.
/// 9P has no `RENAME_NOREPLACE` (v9fs refuses rename flags), but `link` fails with `EEXIST` on
/// the server. A directory: see [`replay_create_dir`]. `between` runs while the entry is away
/// (tests).
#[cfg(test)]
fn replay_create(path: &Path, between: impl FnOnce()) -> io::Result<()> {
    replay_create_with(path, &fs::symlink_metadata(path)?, between)
}

/// [`replay_create`] of `path`, whose metadata is `meta`.
fn replay_create_with(path: &Path, meta: &Metadata, between: impl FnOnce()) -> io::Result<()> {
    if meta.is_dir() {
        return replay_create_dir(path, meta, between);
    }
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(".~wp");
    let tmp = PathBuf::from(tmp);
    fs::rename(path, &tmp)?;
    between();
    match fs::hard_link(&tmp, path) {
        Ok(()) => fs::remove_file(&tmp),
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => fs::remove_file(&tmp),
        // No hard links on this file system: rename back, without replacing where it can.
        Err(_) => match sys::rename_noreplace(&tmp, path) {
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => fs::remove_file(&tmp),
            Err(e) if matches!(e.raw_os_error(), Some(libc::EINVAL | libc::ENOSYS)) => {
                fs::rename(&tmp, path)
            }
            r => r,
        },
    }
}

/// A delete: the path is created and unlinked again (`IN_CREATE`, `IN_DELETE`), as long as it is
/// still the file made here, as it was made: one made at the path meanwhile stays, and so does this
/// one once another process opened it to write (`O_TRUNC` changes its ctime) or wrote to it, as a
/// host process that writes the path again finds it. `between` runs while it exists (tests).
fn replay_delete(path: &Path, between: impl FnOnce()) -> io::Result<()> {
    // Held open until the check, so that its inode number cannot be reused by another file.
    let file = OpenOptions::new().write(true).create_new(true).open(path)?;
    let mine = file.metadata()?;
    between();
    let now = fs::symlink_metadata(path)?;
    let stamp = |m: &Metadata| {
        (
            m.dev(),
            m.ino(),
            m.len(),
            m.mtime(),
            m.mtime_nsec(),
            m.ctime(),
            m.ctime_nsec(),
        )
    };
    // Empty when it was made: one written before that look is another's already.
    if mine.len() == 0 && stamp(&now) == stamp(&mine) {
        fs::remove_file(path)?;
    }
    drop(file);
    Ok(())
}

/// A created directory. An empty one (the usual case: the page made it, the files come after its
/// replay) is removed and made again with its mode, owner and times (`IN_DELETE`, then
/// `IN_CREATE | IN_ISDIR`, on which recursive watchers add a watch for it). One with entries is
/// touched in place (`IN_ATTRIB`; watchers that rescan a directory on any event find it):
/// renaming or removing it would hide its tree for a moment. If it is made again meanwhile, that
/// one stays.
fn replay_create_dir(path: &Path, meta: &Metadata, between: impl FnOnce()) -> io::Result<()> {
    if fs::read_dir(path)?.next().is_some() || fs::remove_dir(path).is_err() {
        return touch_in_place(path);
    }
    between();
    match DirBuilder::new().mode(0o700).create(path) {
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => return Ok(()),
        r => r?,
    }
    std::os::unix::fs::chown(path, Some(meta.uid()), Some(meta.gid()))?;
    fs::set_permissions(path, Permissions::from_mode(meta.mode() & 0o7777))?;
    set_times(path, meta)
}

/// utimensat with the current times: IN_ATTRIB without changing anything.
fn touch_in_place(path: &Path) -> io::Result<()> {
    set_times(path, &fs::symlink_metadata(path)?)
}

/// Sets the access and modification times of `path` (not following a symlink) to `meta`'s.
fn set_times(path: &Path, meta: &Metadata) -> io::Result<()> {
    use std::os::unix::ffi::OsStrExt;
    let times = [
        libc::timespec {
            tv_sec: meta.atime(),
            tv_nsec: meta.atime_nsec(),
        },
        libc::timespec {
            tv_sec: meta.mtime(),
            tv_nsec: meta.mtime_nsec(),
        },
    ];
    let c = std::ffi::CString::new(path.as_os_str().as_bytes())?;
    // SAFETY: valid NUL-terminated path and two timespecs.
    let ret = unsafe {
        libc::utimensat(
            libc::AT_FDCWD,
            c.as_ptr(),
            times.as_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
        )
    };
    if ret < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("webpod-replay-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn names(dir: &Path) -> Vec<String> {
        let mut v: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        v.sort();
        v
    }

    #[test]
    fn create_replay_links_the_file_back() {
        let d = scratch("create");
        let p = d.join("f");
        fs::write(&p, b"page").unwrap();
        let ino = fs::metadata(&p).unwrap().ino();
        replay_create(&p, || {}).unwrap();
        assert_eq!(fs::read(&p).unwrap(), b"page");
        assert_eq!(fs::metadata(&p).unwrap().ino(), ino);
        assert_eq!(fs::metadata(&p).unwrap().nlink(), 1);
        assert_eq!(names(&d), ["f"]);
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn create_replay_keeps_a_version_written_meanwhile() {
        let d = scratch("newer");
        let p = d.join("f");
        fs::write(&p, b"old").unwrap();
        // Written again while the replay has it renamed away: the newer one stays.
        replay_create(&p, || fs::write(&p, b"newer").unwrap()).unwrap();
        assert_eq!(fs::read(&p).unwrap(), b"newer");
        assert_eq!(names(&d), ["f"]);
        fs::remove_dir_all(&d).unwrap();
    }

    /// The (mask, name) events queued on a non-blocking inotify fd.
    fn inotify_events(fd: &OwnedFd) -> Vec<(u32, String)> {
        let mut buf = vec![0u8; 64 * 1024];
        let mut out = Vec::new();
        let n = File::from(fd.try_clone().unwrap())
            .read(&mut buf)
            .unwrap_or(0);
        let mut at = 0;
        const HEADER: usize = std::mem::size_of::<libc::inotify_event>();
        while at + HEADER <= n {
            let field = |o: usize| u32::from_ne_bytes(buf[at + o..at + o + 4].try_into().unwrap());
            let (mask, len) = (field(4), field(12) as usize);
            let name = &buf[at + HEADER..at + HEADER + len];
            let name = &name[..name.iter().position(|&b| b == 0).unwrap_or(len)];
            out.push((mask, String::from_utf8_lossy(name).into_owned()));
            at += HEADER + len;
        }
        out
    }

    #[test]
    fn create_replay_makes_an_empty_directory_again() {
        let d = scratch("emptydir");
        let sub = d.join("sub");
        fs::create_dir(&sub).unwrap();
        fs::set_permissions(&sub, Permissions::from_mode(0o750)).unwrap();
        let before = fs::metadata(&sub).unwrap();
        let fd = sys::inotify_init().unwrap();
        sys::inotify_add_watch(fd.as_raw_fd(), &d, WATCH_MASK).unwrap();
        replay_create(&sub, || {}).unwrap();
        let after = fs::metadata(&sub).unwrap();
        assert!(after.is_dir());
        assert_eq!(after.mode() & 0o7777, 0o750);
        assert_eq!((after.uid(), after.gid()), (before.uid(), before.gid()));
        assert_eq!(
            (after.mtime(), after.mtime_nsec()),
            (before.mtime(), before.mtime_nsec())
        );
        // A recursive watcher of the parent sees a directory created, and adds a watch for it.
        let created = libc::IN_CREATE | libc::IN_ISDIR;
        assert!(
            inotify_events(&fd)
                .iter()
                .any(|(m, n)| m & created == created && n == "sub"),
            "no IN_CREATE|IN_ISDIR for sub"
        );
        // Made again meanwhile (by the page or a guest process): that one stays.
        replay_create(&sub, || fs::create_dir(&sub).unwrap()).unwrap();
        assert!(fs::metadata(&sub).unwrap().is_dir());
        assert_eq!(names(&d), ["sub"]);
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn create_replay_touches_a_directory_with_entries_in_place() {
        let d = scratch("fulldir");
        let sub = d.join("sub");
        fs::create_dir(&sub).unwrap();
        fs::write(sub.join("x"), b"x").unwrap();
        let before = fs::metadata(&sub).unwrap();
        let fd = sys::inotify_init().unwrap();
        sys::inotify_add_watch(fd.as_raw_fd(), &d, WATCH_MASK).unwrap();
        // Nothing under it disappears, even for a moment.
        replay_create(&sub, || panic!("a directory with entries stays")).unwrap();
        let after = fs::metadata(&sub).unwrap();
        assert_eq!(after.ino(), before.ino());
        assert_eq!(
            (after.mtime(), after.mtime_nsec()),
            (before.mtime(), before.mtime_nsec())
        );
        assert_eq!(names(&sub), ["x"]);
        let attrib = libc::IN_ATTRIB | libc::IN_ISDIR;
        assert_eq!(
            inotify_events(&fd),
            [(attrib, "sub".to_string())],
            "only IN_ATTRIB on sub"
        );
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn delete_replay_leaves_a_file_made_meanwhile() {
        let d = scratch("delete");
        let p = d.join("gone");
        replay_delete(&p, || {}).unwrap();
        assert!(names(&d).is_empty());
        // Recreated while the replay's own file was there: it is not unlinked.
        replay_delete(&p, || {
            fs::remove_file(&p).unwrap();
            fs::write(&p, b"new").unwrap();
        })
        .unwrap();
        assert_eq!(fs::read(&p).unwrap(), b"new");
        // Exists already: nothing to replay.
        assert!(replay_delete(&p, || panic!("not created")).is_err());
        fs::remove_file(&p).unwrap();
        // Written meanwhile through the replay's own file (another process opened the path, which it
        // found): that process's file stays.
        replay_delete(&p, || fs::write(&p, b"host").unwrap()).unwrap();
        assert_eq!(fs::read(&p).unwrap(), b"host");
        fs::remove_file(&p).unwrap();
        // Opened to write, nothing written yet: O_TRUNC marks it, it stays too.
        let mut kept = None;
        replay_delete(&p, || {
            kept = Some(
                OpenOptions::new()
                    .write(true)
                    .truncate(true)
                    .open(&p)
                    .unwrap(),
            )
        })
        .unwrap();
        assert!(p.exists());
        drop(kept);
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn inotify_marks_are_found_by_device() {
        let d = scratch("marks");
        let dev = device_of(&d.join("not/yet/there")).expect("an ancestor exists");
        assert_eq!(device_of(&d), Some(dev));
        let fd = sys::inotify_init().unwrap();
        sys::inotify_add_watch(fd.as_raw_fd(), &d, WATCH_MASK).unwrap();
        assert!(inotify_devices().unwrap().contains(&dev), "our own mark");
        let mut marks = InotifyMarks {
            list: None,
            ..Default::default()
        };
        let change = FsEvent {
            kind: FsEventKind::Create,
            path: d.join("f").to_string_lossy().into_owned(),
        };
        assert!(marks.watched(&[change]));
        // Nothing to tell a device from: replayed.
        assert!(marks.watched(&[]));
        drop(fd);
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn a_watcher_added_after_a_read_counts_soon() {
        let d = scratch("marks-later");
        let change = FsEvent {
            kind: FsEventKind::Create,
            path: d.join("f").to_string_lossy().into_owned(),
        };
        let mut marks = InotifyMarks {
            list: None,
            ..Default::default()
        };
        // Unwatched unless something on this machine watches the same file system.
        let _ = marks.watched(std::slice::from_ref(&change));
        let fd = sys::inotify_init().unwrap();
        sys::inotify_add_watch(fd.as_raw_fd(), &d, WATCH_MASK).unwrap();
        thread::sleep(MARKS_UNWATCHED_TTL + Duration::from_millis(10));
        assert!(marks.watched(&[change]), "a new mark is read again soon");
        drop(fd);
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn the_kernel_list_of_watched_file_systems_is_read_for_every_batch() {
        let d = scratch("marks-list");
        let list = d.join("fsnotify_watched");
        let change = FsEvent {
            kind: FsEventKind::Create,
            path: d.join("sub/f").to_string_lossy().into_owned(),
        };
        let dev = device_of(&d).unwrap();
        let mut marks = InotifyMarks {
            list: Some(list.clone()),
            ..Default::default()
        };
        fs::write(&list, "").unwrap();
        assert!(
            !marks.watched(std::slice::from_ref(&change)),
            "nothing watched"
        );
        assert!(marks.dir.is_none(), "no stat while nothing is watched");
        fs::write(&list, format!("{:x}\n", dev + 1)).unwrap();
        assert!(
            !marks.watched(std::slice::from_ref(&change)),
            "another file system"
        );
        fs::write(&list, format!("{:x}\n{dev:x}\n", dev + 1)).unwrap();
        assert!(
            marks.watched(std::slice::from_ref(&change)),
            "at once, no TTL"
        );
        // A kernel without the list: the fdinfo scan from then on.
        fs::remove_file(&list).unwrap();
        let fd = sys::inotify_init().unwrap();
        sys::inotify_add_watch(fd.as_raw_fd(), &d, WATCH_MASK).unwrap();
        assert!(marks.watched(&[change]));
        assert!(marks.list.is_none());
        drop(fd);
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn watched_inodes_are_read_from_fdinfo() {
        let d = scratch("inodes");
        let (a, b) = (d.join("a"), d.join("b"));
        fs::create_dir(&a).unwrap();
        fs::create_dir(&b).unwrap();
        let fd = sys::inotify_init().unwrap();
        sys::inotify_add_watch(fd.as_raw_fd(), &a, WATCH_MASK).unwrap();
        let seen = WatchedInodes::scan().unwrap();
        let id = inode_of(&a, true).unwrap();
        assert!(seen.inodes.contains(&id), "our own watch");
        assert!(!seen.inodes.contains(&inode_of(&b, true).unwrap()));
        assert!(seen.on(id.0));
        drop(fd);
        fs::remove_dir_all(&d).unwrap();
    }

    fn change(kind: FsEventKind, path: &Path) -> FsEvent {
        FsEvent {
            kind,
            path: path.to_string_lossy().into_owned(),
        }
    }

    #[test]
    fn a_batch_replays_only_what_a_watch_can_see() {
        let d = scratch("seen");
        let (a, b) = (d.join("a"), d.join("b"));
        fs::create_dir(&a).unwrap();
        fs::create_dir(&b).unwrap();
        for f in [a.join("f"), b.join("f"), b.join("w")] {
            fs::write(f, b"x").unwrap();
        }
        let ctime = |p: &Path| {
            let m = fs::symlink_metadata(p).unwrap();
            (m.ctime(), m.ctime_nsec())
        };
        let before = ctime(&b.join("f"));
        // A directory watched, and a file in an unwatched one.
        let fd = sys::inotify_init().unwrap();
        sys::inotify_add_watch(fd.as_raw_fd(), &a, WATCH_MASK).unwrap();
        sys::inotify_add_watch(fd.as_raw_fd(), &b.join("w"), WATCH_MASK).unwrap();
        let changes = [
            change(FsEventKind::Create, &a.join("f")),
            change(FsEventKind::Create, &b.join("f")),
            change(FsEventKind::Modify, &b.join("f")),
            change(FsEventKind::Modify, &b.join("w")),
        ];
        let mut seen = WatchedInodes::scan().unwrap();
        assert_eq!(replay_seen(&changes, &mut seen, &mut HashMap::new()), 2);
        assert_eq!(ctime(&b.join("f")), before, "b/f is not touched");
        let events = inotify_events(&fd);
        assert!(
            events.contains(&(libc::IN_MOVED_FROM, "f".into())),
            "{events:?}"
        );
        assert!(
            events.contains(&(libc::IN_CREATE, "f".into())),
            "{events:?}"
        );
        assert!(
            events.contains(&(libc::IN_ATTRIB, String::new())),
            "b/w: {events:?}"
        );
        drop(fd);
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn a_directory_a_replay_makes_waits_for_its_watch() {
        let d = scratch("made");
        let (sub, other) = (d.join("sub"), d.join("other"));
        for dir in [&sub, &other] {
            fs::create_dir(dir).unwrap();
            fs::write(dir.join("f"), b"x").unwrap();
        }
        let fd = sys::inotify_init().unwrap();
        sys::inotify_add_watch(fd.as_raw_fd(), &d, WATCH_MASK).unwrap();
        let mut seen = WatchedInodes::scan().unwrap();
        let mut made = HashMap::new();
        // A recursive watcher adds a watch for sub a moment after the replay of its create.
        let raw = fd.as_raw_fd();
        let watcher = {
            let sub = sub.clone();
            thread::spawn(move || {
                thread::sleep(Duration::from_millis(60));
                sys::inotify_add_watch(raw, &sub, WATCH_MASK).unwrap();
            })
        };
        let changes = [
            change(FsEventKind::Create, &sub),
            change(FsEventKind::Create, &sub.join("f")),
        ];
        assert_eq!(replay_seen(&changes, &mut seen, &mut made), 2);
        watcher.join().unwrap();
        let events = inotify_events(&fd);
        assert!(
            events.contains(&(libc::IN_MOVED_FROM, "f".into())),
            "{events:?}"
        );
        // One that gets no watch: what is in it is skipped once MADE_DIR_WAIT is over.
        let t = Instant::now();
        let changes = [
            change(FsEventKind::Create, &other),
            change(FsEventKind::Create, &other.join("f")),
        ];
        assert_eq!(replay_seen(&changes, &mut seen, &mut made), 1);
        assert!(t.elapsed() >= MADE_DIR_WAIT);
        drop(fd);
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn rename_noreplace_refuses_an_existing_target() {
        let d = scratch("noreplace");
        let (a, b) = (d.join("a"), d.join("b"));
        fs::write(&a, b"a").unwrap();
        fs::write(&b, b"b").unwrap();
        let e = sys::rename_noreplace(&a, &b).unwrap_err();
        assert_eq!(e.kind(), io::ErrorKind::AlreadyExists);
        fs::remove_file(&b).unwrap();
        sys::rename_noreplace(&a, &b).unwrap();
        assert_eq!(fs::read(&b).unwrap(), b"a");
        fs::remove_dir_all(&d).unwrap();
    }
}
