//! File system operations and inotify watches on behalf of the host.

use std::collections::HashMap;
use std::fs::{self, DirBuilder, File, Metadata, OpenOptions, Permissions};
use std::io::{self, Read};
use std::os::fd::{AsRawFd, OwnedFd};
use std::os::unix::fs::{DirBuilderExt, FileExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use webpod_agent_proto::{
    DirEntry, FileStat, FileType, FsError, FsEvent, FsEventKind, FsOp, FsReply, GuestMsg,
    MAX_FS_CHUNK,
};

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
pub fn run(op: FsOp, watches: &Watches, out: &Sender<GuestMsg>) -> Result<FsReply, FsError> {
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

    fn run(&mut self, watch: u32, stop: &AtomicBool, out: &Sender<GuestMsg>) {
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

/// Replays changes made outside the guest so inotify watchers see them (workspace-fs.md §3).
/// Best effort: a path that no longer matches the change (e.g. modified, then deleted) is skipped.
pub fn replay(changes: &[FsEvent]) {
    for change in changes {
        let path = Path::new(&change.path);
        if !path.is_absolute() {
            continue;
        }
        let _ = match change.kind {
            FsEventKind::Modify => touch_in_place(path),
            FsEventKind::Create => {
                let mut tmp = path.as_os_str().to_owned();
                tmp.push(".~wp");
                fs::rename(path, &tmp).and_then(|()| fs::rename(&tmp, path))
            }
            FsEventKind::Delete => OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(path)
                .and_then(|_| fs::remove_file(path)),
            FsEventKind::Overflow => Ok(()),
        };
    }
}

/// utimensat with the current times: IN_ATTRIB without changing anything.
fn touch_in_place(path: &Path) -> io::Result<()> {
    use std::os::unix::ffi::OsStrExt;
    let meta = fs::symlink_metadata(path)?;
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
