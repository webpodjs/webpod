use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::rc::Rc;

use js_sys::{AsyncIterator, Function, Promise, Reflect};
use wasm_bindgen::{JsCast, JsValue};
use wasm_bindgen_futures::{JsFuture, spawn_local};
use web_sys::{FileSystemDirectoryHandle, FileSystemReadWriteOptions, FileSystemSyncAccessHandle};

use super::VolumeLock;
use super::chunk_cache::{file, made, make_subdir, subdir};
use super::js::{
    await_promise, js_err, log_reserve, no_space, no_space_if_full, room_for, sleep_ms, storage,
    storage_stalled, within, writable_create, write_whole_from,
};
use super::opfs::{OpfsProbe, probe_opfs, probe_opfs_again};
use super::room;
use crate::error::{Error, Result};
use crate::workspace::log::{reserve_room, reserve_to};
use crate::workspace::pack_tail::{PackTail, Split, TAIL_MAX};
use crate::workspace::read_cache::{Cached, ReadCache};
use crate::workspace::{
    ContentStore, Errno, Ino, LogFile, MemoryContent, MemoryLogFile, Timespec, Workspace,
    WorkspaceOptions,
};

/// Open sync access handles kept by [`OpfsContent`].
const OPEN_HANDLES: usize = 64;

async fn open_sync(
    dir: &FileSystemDirectoryHandle,
    name: &str,
    create: bool,
) -> Result<Option<FileSystemSyncAccessHandle>> {
    let Some(fh) = file(dir, name, create).await? else {
        return Ok(None);
    };
    Ok(Some(
        await_promise(fh.create_sync_access_handle())
            .await?
            .unchecked_into(),
    ))
}

fn read_at(h: &FileSystemSyncAccessHandle, offset: u64, buf: &mut [u8]) -> Result<usize> {
    let o = FileSystemReadWriteOptions::new();
    let mut done = 0;
    while done < buf.len() {
        o.set_at((offset + done as u64) as f64);
        let n = h
            .read_with_u8_array_and_options(&mut buf[done..], &o)
            .map_err(js_err)? as usize;
        if n == 0 {
            break;
        }
        done += n;
    }
    Ok(done)
}

fn write_at(h: &FileSystemSyncAccessHandle, offset: u64, data: &[u8]) -> Result<()> {
    let o = FileSystemReadWriteOptions::new();
    let mut done = 0;
    while done < data.len() {
        o.set_at((offset + done as u64) as f64);
        let n = h
            .write_with_u8_array_and_options(&data[done..], &o)
            .map_err(js_err)? as usize;
        if n == 0 {
            return Err(no_space("OPFS write made no progress".into()));
        }
        done += n;
    }
    Ok(())
}

/// `buf` at `offset` of `file` (`h`'s): `fill` bytes from there read and kept for the next reads
/// (`None`: `buf`'s alone, a read too large for the cache).
fn cached_read(
    cache: &mut ReadCache,
    file: Cached,
    h: &FileSystemSyncAccessHandle,
    offset: u64,
    buf: &mut [u8],
    fill: Option<usize>,
) -> Result<usize> {
    let Some(fill) = fill else {
        return read_at(h, offset, buf);
    };
    let mut bytes = vec![0; fill];
    let got = read_at(h, offset, &mut bytes)?;
    bytes.truncate(got);
    let n = got.min(buf.len());
    buf[..n].copy_from_slice(&bytes[..n]);
    cache.keep(file, offset, bytes);
    Ok(n)
}

/// Workspace file contents in OPFS: `<dir>/<inode>`, with an LRU of open sync handles.
///
/// Creating an OPFS file and its sync access handle takes about 1 ms (two round trips to the
/// browser process), and closing one 0.2 ms; npm extracting a package tree creates a thousand
/// such files. So new objects ([`ContentStore::create`]) are made in the background, up to
/// [`CREATING_MAX`] at a time, their first bytes held in memory until the handle is open, and
/// evicted handles are closed after the request that evicted them. `flush` of such an object
/// waits for it, so durability is unchanged.
///
/// Where WebKit would count each object written through a sync access handle as 1 MiB
/// ([`writable_create`]), a new object waits until its file is closed (its last 9P fid clunked,
/// or the page's last write: [`ContentStore::released`]), flushed, or its bytes are needed
/// elsewhere (the buffered bound), and is then written whole with `createWritable`. One a flush
/// made while its file was open keeps its bytes here, and is written whole again at its close
/// when they changed, up to [`WRITABLE_ROUNDS`] flushes that find them changed. Later
/// writes to a closed one, and to one past the buffered bound, go through a sync access handle as
/// before (reads alone cost nothing), which WebKit counts the next power of two above the file's
/// last byte while it is open: it is closed at the file's close.
pub struct OpfsContent {
    /// Its objects' directory, `blobs/`: made by [`ContentStore::prepare`] when it is not there,
    /// so that a store whose open is refused gets none.
    dir: Option<FileSystemDirectoryHandle>,
    open: VecDeque<(Ino, FileSystemSyncAccessHandle)>,
    /// Objects written through a sync access handle since their file was last closed.
    written: HashSet<Ino>,
    bg: Rc<RefCell<Background>>,
    /// Packs ([`OpfsContent::with_packs`]).
    packs: Option<Packs>,
    /// Ranges of objects and packs small reads read ([`READ_BLOCK`] from each miss's offset).
    cache: ReadCache,
    /// The pack appended to's last appends, not written yet ([`PackTail`]).
    tail: Option<PackTail>,
}

/// What a small read of an object or a pack that misses [`OpfsContent`]'s cache reads, and how
/// many such ranges it keeps (4 MiB). rg over the TypeScript repository (70,000 files, most in
/// packs) in an incognito context, where each OPFS read is an IPC: 70,600 reads, 9.3 s, before.
const READ_BLOCK: usize = 128 << 10;
const READ_RANGES: usize = 32;

/// A store's packs (docs/design/workspace-packs.md): `<store>/<pod>/packs/<n>`, made when the
/// first one is, each held open with a sync access handle (a pack is written at its end and
/// read anywhere; there are few).
struct Packs {
    pod: FileSystemDirectoryHandle,
    dir: Option<FileSystemDirectoryHandle>,
    handles: HashMap<u32, FileSystemSyncAccessHandle>,
}

impl Packs {
    async fn dir(&mut self, create: bool) -> Result<Option<FileSystemDirectoryHandle>> {
        if self.dir.is_none() {
            self.dir = subdir(&self.pod, "packs", create).await?;
        }
        Ok(self.dir.clone())
    }

    async fn handle(&mut self, n: u32) -> Result<FileSystemSyncAccessHandle> {
        if let Some(h) = self.handles.get(&n) {
            return Ok(h.clone());
        }
        let dir = self
            .dir(false)
            .await?
            .ok_or_else(|| Error::Io(format!("no pack {n}")))?;
        let h = open_sync(&dir, &n.to_string(), false)
            .await?
            .ok_or_else(|| Error::Io(format!("no pack {n}")))?;
        self.handles.insert(n, h.clone());
        Ok(h)
    }
}

impl Drop for Packs {
    fn drop(&mut self) {
        for (_, h) in self.handles.drain() {
            let _ = h.flush();
            h.close();
        }
    }
}

/// Objects created in the background in parallel at most (the FS Worker lowers it in WebKit,
/// [`OpfsContent::set_creating_max`]).
pub const CREATING_MAX: usize = 16;
/// Bytes held for objects not created yet; beyond it, writes wait for creations. The FS Worker
/// lowers it on constrained devices ([`OpfsContent::set_buffered_max`]).
pub const BUFFERED_MAX: usize = 64 << 20;
/// Evicted handles closed per task.
const CLOSE_BATCH: usize = 8;
/// Unlinked files' objects removed at once in the background: each removal takes the
/// Worker's time from the requests (Firefox: an unlink of a file with an object answered in 0.7 ms
/// with one remover, 0.9 with two, 2.0 with eight; 6.9 removed at once).
const REMOVERS: usize = 2;
/// How long a write that found the origin full waits for the removals queued (ms; thousands take
/// longer in Firefox).
const DRAIN_MS: u32 = 5_000;
/// Evicted handles left for the closer at most; older ones are closed at once. Safari fails
/// `createSyncAccessHandle` with "I/O error" when npm left a few hundred waiting.
const CLOSING_MAX: usize = 16;
/// Waits before the retries of a failed `getFileHandle` / `createSyncAccessHandle` (ms), for an
/// open a request waits for, and for a background creation (its bytes stay buffered meanwhile).
/// Safari refused every attempt for over 600 ms on a fresh origin's first page.
const OPEN_RETRIES: &[u32] = &[20, 100, 500, 1000];
const CREATE_RETRIES: &[u32] = &[20, 100, 500, 1000, 2000, 4000];

/// A content object being created: its bytes so far (from offset 0), held until its handle is
/// open.
#[derive(Default)]
struct Creating {
    data: Vec<u8>,
    /// Bumped by every change of `data`: a `createWritable` write of an older copy is done again.
    version: u64,
    /// Not queued yet: waits for its file to be closed or flushed (writable creations).
    deferred: bool,
    started: bool,
    removed: bool,
    /// Its file was closed ([`ContentStore::released`]).
    released: bool,
    /// A flush wants it durable while its file is open: written with `createWritable`, its bytes
    /// stay here for the write at its close (written through a sync access handle after a
    /// flush, a new file was charged as such, the next power of two).
    keep: bool,
    /// So written, `kept` times: its object holds `data` as of `made_version`.
    made: bool,
    made_version: u64,
    kept: u32,
    /// Changed at more flushes than [`WRITABLE_ROUNDS`] while open (a log): through a sync
    /// access handle, as before.
    sah: bool,
    /// The creation failed: the bytes stay here and `flush` reports it.
    error: Option<Error>,
    waiters: Vec<Function>,
}

impl Creating {
    /// Kept and its object as it is: nothing to write.
    fn made_as_is(&self) -> bool {
        self.made && !self.started && self.error.is_none() && self.version == self.made_version
    }
}

/// A removal started: an attempt running, or else a retry waiting; those waiting for the
/// attempt. `seq` tells it from a later removal of the same inode's object (once this one was
/// cancelled, see [`OpfsContent::unremoved`]).
struct Removal {
    running: bool,
    seq: u64,
    waiters: Vec<Function>,
}

struct Background {
    creating: HashMap<Ino, Creating>,
    queue: VecDeque<Ino>,
    running: usize,
    buffered: usize,
    buffered_max: usize,
    buffered_peak: usize,
    /// New objects wait for their close while at most this many bytes even without
    /// `writable_create` ([`ContentStore::defer_creates`]: packs).
    defer_up_to: Option<usize>,
    creating_max: usize,
    /// Handles in the store's LRU (kept here for the creations' bound on open handles).
    open_len: usize,
    /// Handles of objects created in the background, not yet taken into the LRU.
    created: Vec<(Ino, FileSystemSyncAccessHandle)>,
    /// Objects created with `createWritable`, those written again because their bytes changed
    /// meanwhile, and those that kept changing and got a sync access handle after all; the
    /// `write()` calls of those streams (more than one for a large object).
    writable: u32,
    writable_again: u32,
    writable_gave_up: u32,
    writable_writes: u32,
    /// Objects whose bytes stayed after a flush wrote them while their file was open.
    writable_kept: u32,
    /// Objects created through a sync access handle.
    sync_created: u32,
    /// Objects to remove (unlinked files': in the background), with the handles the store
    /// had on each; the removals started and not done; the tasks removing ([`REMOVERS`] at most)
    /// and those waiting for them to be done ([`made_room`]).
    removing: BTreeMap<Ino, u32>,
    removals: HashMap<Ino, Removal>,
    removal_seq: u64,
    removers: usize,
    drained: Vec<Function>,
    /// Evicted handles to close (an object reopened meanwhile takes its handle back).
    closing: VecDeque<(Ino, FileSystemSyncAccessHandle)>,
    closer: bool,
    /// The store was dropped: creations still running close their handle.
    dropped: bool,
    /// A creation failed for want of space and none succeeded since: creates are tried at once
    /// (their ENOSPC goes to the create; one that succeeds ends it) and failed objects take no
    /// more bytes.
    full: bool,
    failures: Failures,
    /// `Date.now()` when the store was made.
    started_ms: f64,
}

/// OPFS calls that failed, for the FS Worker's stats (Safari's refused removals).
#[derive(Debug, Clone, Default)]
pub struct Failures {
    /// `removeEntry` failures (not NotFound), the last one's error, and how many sync access
    /// handles this store had on that file before closing them for the removal.
    pub remove: u32,
    pub remove_last: String,
    pub remove_last_handles: u32,
    /// Removals that failed, then succeeded when retried.
    pub remove_retried: u32,
    /// `getFileHandle` / `createSyncAccessHandle` failures and the last one's error.
    pub open: u32,
    pub open_last: String,
    /// Opens that failed, then succeeded when retried.
    pub open_retried: u32,
    /// At the last failed open: the sync access handles this store had open (LRU, created,
    /// closing, creations running) and the milliseconds since the store was made.
    pub open_last_handles: u32,
    pub open_last_at_ms: f64,
    /// Writes to objects that failed, and the last one's error.
    pub write: u32,
    pub write_last: String,
}

/// The DOMException name of an OPFS error (`js_err` formats it as "<name>: <message>").
fn error_name(e: &Error) -> String {
    match e {
        Error::Io(m) | Error::NoSpace(m) => {
            m.split(':').next().unwrap_or_default().trim().to_string()
        }
        e => e.to_string(),
    }
}

impl Default for Background {
    fn default() -> Self {
        Self {
            creating: HashMap::new(),
            queue: VecDeque::new(),
            running: 0,
            buffered: 0,
            buffered_max: BUFFERED_MAX,
            buffered_peak: 0,
            defer_up_to: None,
            creating_max: CREATING_MAX,
            open_len: 0,
            created: Vec::new(),
            writable: 0,
            writable_again: 0,
            writable_gave_up: 0,
            writable_writes: 0,
            writable_kept: 0,
            sync_created: 0,
            removing: BTreeMap::new(),
            removals: HashMap::new(),
            removal_seq: 0,
            removers: 0,
            drained: Vec::new(),
            closing: VecDeque::new(),
            closer: false,
            dropped: false,
            full: false,
            failures: Failures::default(),
            started_ms: js_sys::Date::now(),
        }
    }
}

/// What [`OpfsContent`] holds in the background, for the FS Worker's stats.
#[derive(Debug, Clone, Default)]
pub struct ContentStats {
    /// Bytes held for objects being created, now and at most so far, and the limit.
    pub buffered: usize,
    pub buffered_peak: usize,
    pub buffered_max: usize,
    /// Objects being created (or queued, or whose creation failed), and made ones whose bytes
    /// are held for their file's close.
    pub creating: usize,
    pub kept: usize,
    /// Handles of created objects not in the LRU yet, and evicted handles not closed yet.
    pub created: usize,
    pub closing: usize,
    /// Objects of unlinked files still to be removed.
    pub removing: usize,
    /// Objects created with `createWritable` (written again / given a sync access handle after
    /// all, see [`OpfsContent`]; their streams' `write()` calls; kept after a flush while open)
    /// and through a sync access handle.
    pub writable: u32,
    pub writable_again: u32,
    pub writable_gave_up: u32,
    pub writable_writes: u32,
    pub writable_kept: u32,
    pub sync_created: u32,
    /// A creation failed for want of space and none succeeded since.
    pub full: bool,
    pub failures: Failures,
}

/// A promise resolved by the returned function.
fn signal() -> (Promise, Function) {
    let mut resolve = None;
    let p = Promise::new(&mut |res, _| resolve = Some(res));
    (p, resolve.expect("executor runs synchronously"))
}

/// Removes `ino`'s object; one that does not exist counts as removed.
async fn remove_entry(dir: &FileSystemDirectoryHandle, ino: Ino) -> Result<()> {
    match await_promise(dir.remove_entry(&ino.to_string())).await {
        Ok(_) => Ok(()),
        Err(Error::Io(m)) if m.starts_with("NotFoundError") => Ok(()),
        Err(e) => Err(e),
    }
}

/// [`open_sync`], retried after [`OPEN_RETRIES`] when it fails: WebKit refuses
/// `createSyncAccessHandle` now and then under load ("I/O error") and grants it a moment
/// later. Failures are counted in `bg`'s stats.
async fn open_retrying(
    dir: &FileSystemDirectoryHandle,
    name: &str,
    create: bool,
    bg: &Rc<RefCell<Background>>,
    retries: &[u32],
) -> Result<Option<FileSystemSyncAccessHandle>> {
    let mut waits = retries.iter();
    loop {
        match open_sync(dir, name, create).await {
            Ok(h) => {
                if waits.len() < retries.len() {
                    bg.borrow_mut().failures.open_retried += 1;
                }
                return Ok(h);
            }
            Err(e) => {
                {
                    let b = &mut *bg.borrow_mut();
                    let handles = b.open_len + b.created.len() + b.closing.len() + b.running;
                    let f = &mut b.failures;
                    f.open += 1;
                    f.open_last = error_name(&e);
                    f.open_last_handles = handles as u32;
                    f.open_last_at_ms = js_sys::Date::now() - b.started_ms;
                }
                // A full origin stays full: no point in waiting (ENOSPC). WebKit refuses
                // createSyncAccessHandle there with InvalidStateError: the estimate tells.
                let e = no_space_if_full(e).await;
                match waits.next() {
                    Some(&ms) if !matches!(e, Error::NoSpace(_)) => sleep_ms(ms).await,
                    _ => return Err(e),
                }
            }
        }
    }
}

/// How a background creation made its object.
enum Made {
    /// Through a sync access handle (kept for the next writes), its bytes written.
    Handle(FileSystemSyncAccessHandle),
    /// Written whole with `createWritable` as of this version, no handle open.
    Written(u64),
}

/// `createWritable` writes of an object whose bytes keep changing meanwhile, before it gets a sync
/// access handle instead.
const WRITABLE_ROUNDS: usize = 3;

/// After an ENOSPC: whether room was made to try again, by the removals of objects queued or
/// running (an unlinked file's room comes back once its object is gone; [`DRAIN_MS`] at
/// most) or by the image chunk cache.
async fn made_room(bg: &Rc<RefCell<Background>>, need: usize) -> bool {
    let removed = within(DRAIN_MS, Background::drain(bg))
        .await
        .unwrap_or(true);
    room::make_room(need).await || removed
}

/// Records a failed write to an object, as ENOSPC when the origin is full.
async fn write_failed(bg: &Rc<RefCell<Background>>, e: Error) -> Error {
    let e = no_space_if_full(e).await;
    let f = &mut bg.borrow_mut().failures;
    f.write += 1;
    f.write_last = error_name(&e);
    e
}

/// Creates `ino`'s object through a sync access handle and writes its bytes so far. A new object
/// starts empty, even over an orphan left with this name (a removal that failed, see remove); a
/// truncate costs about 0.25 ms in Chromium, so only when there is something to cut, or
/// when the bytes are a power of two of 1 MiB or more: WebKit charges a sync access handle's file
/// the next power of two above the furthest byte written, twice such an object, unless it was
/// truncated to one byte less first (opfs-quota.md §2: "truncate(4 MiB - 1), then write 4 MiB").
async fn create_sync(
    dir: &FileSystemDirectoryHandle,
    ino: Ino,
    bg: &Rc<RefCell<Background>>,
) -> Result<Made> {
    let h = made(
        open_retrying(dir, &ino.to_string(), true, bg, CREATE_RETRIES).await?,
        &ino.to_string(),
    )?;
    let written = match bg.borrow().creating.get(&ino) {
        Some(c) if !c.removed => h
            .get_size()
            .map_err(js_err)
            .and_then(|n| {
                let len = c.data.len();
                if len >= 1 << 20 && len.is_power_of_two() {
                    h.truncate_with_f64((len - 1) as f64).map_err(js_err)
                } else if n > 0.0 {
                    h.truncate_with_f64(0.0).map_err(js_err)
                } else {
                    Ok(())
                }
            })
            .and_then(|_| write_at(&h, 0, &c.data)),
        _ => Ok(()),
    };
    match written {
        Ok(()) => {
            bg.borrow_mut().sync_created += 1;
            Ok(Made::Handle(h))
        }
        Err(e) => {
            h.close();
            Err(write_failed(bg, e).await)
        }
    }
}

/// Creates `ino`'s object with its bytes so far through `createWritable` (see [`OpfsContent`]),
/// again when they changed during the write; one still changing after [`WRITABLE_ROUNDS`] gets a
/// sync access handle ([`create_sync`]).
async fn create_writable(
    dir: &FileSystemDirectoryHandle,
    ino: Ino,
    bg: &Rc<RefCell<Background>>,
) -> Result<Made> {
    let mut waits = CREATE_RETRIES.iter();
    let fh = loop {
        match file(dir, &ino.to_string(), true).await {
            Ok(fh) => break made(fh, &ino.to_string())?,
            Err(e) => {
                let e = no_space_if_full(e).await;
                match waits.next() {
                    Some(&ms) if !matches!(e, Error::NoSpace(_)) => sleep_ms(ms).await,
                    _ => return Err(e),
                }
            }
        }
    };
    if let Some(version) = writable_rounds(&fh, ino, bg).await? {
        return Ok(Made::Written(version));
    }
    bg.borrow_mut().writable_gave_up += 1;
    create_sync(dir, ino, bg).await
}

/// [`create_writable`]'s writes, each copying the object's bytes a piece at a time (pooled buffers
/// outside wasm memory) into one Blob, written at once (a large one in a few:
/// [`write_whole_from`]): the version written once a write held the bytes as they are, or as they
/// were when it began for a file still open that a flush wants durable (its later bytes wait for
/// the next flush or its close), or once the object was removed meanwhile (the caller
/// removes the file); `None` when they kept changing for [`WRITABLE_ROUNDS`] writes.
async fn writable_rounds(
    fh: &web_sys::FileSystemFileHandle,
    ino: Ino,
    bg: &Rc<RefCell<Background>>,
) -> Result<Option<u64>> {
    for round in 0..WRITABLE_ROUNDS {
        let (version, len, made) = match bg.borrow().creating.get(&ino) {
            Some(c) if !c.removed => (c.version, c.data.len(), c.made),
            // Removed meanwhile: the caller removes the file.
            _ => return Ok(Some(0)),
        };
        if round > 0 || made {
            bg.borrow_mut().writable_again += 1;
        }
        // The bytes as they are then: a change meanwhile bumps the version, and the object is
        // written again.
        let written = write_whole_from(fh, len, |off, buf| {
            let bg = bg.borrow();
            let Some(c) = bg.creating.get(&ino).filter(|c| !c.removed) else {
                return false;
            };
            let end = c.data.len().min(off + buf.length() as usize).max(off);
            buf.subarray(0, (end - off) as u32)
                .copy_from(&c.data[off..end]);
            true
        })
        .await;
        let writes = match written {
            Err(e) => return Err(write_failed(bg, e).await),
            Ok(None) => return Ok(Some(version)),
            Ok(Some(n)) => n,
        };
        let mut b = bg.borrow_mut();
        b.writable_writes += writes;
        if b.creating
            .get(&ino)
            .is_none_or(|c| c.removed || c.version == version || (c.keep && !c.released))
        {
            if !made {
                b.writable += 1;
            }
            return Ok(Some(version));
        }
    }
    Ok(None)
}

impl Background {
    /// Queues deferred creations ([`OpfsContent`]): `ino`'s (first in the queue when `first`),
    /// or every one (oldest first). Whether one was queued.
    fn undefer(&mut self, ino: Option<Ino>, first: bool) -> bool {
        let inos: Vec<Ino> = match ino {
            Some(i) => self
                .creating
                .get(&i)
                .filter(|c| c.deferred)
                .map(|_| vec![i])
                .unwrap_or_default(),
            None => {
                let mut v: Vec<Ino> = self
                    .creating
                    .iter()
                    .filter(|(_, c)| c.deferred)
                    .map(|(i, _)| *i)
                    .collect();
                v.sort_unstable();
                v
            }
        };
        for &i in &inos {
            self.creating.get_mut(&i).expect("present").deferred = false;
            if first {
                self.queue.push_front(i);
            } else {
                self.queue.push_back(i);
            }
        }
        !inos.is_empty()
    }

    /// Starts queued creations up to [`CREATING_MAX`].
    fn pump(this: &Rc<RefCell<Self>>, dir: &FileSystemDirectoryHandle) {
        loop {
            let (ino, sah) = {
                let mut b = this.borrow_mut();
                if b.running >= b.creating_max {
                    return;
                }
                let Some(ino) = b.queue.pop_front() else {
                    return;
                };
                b.running += 1;
                let mut sah = false;
                if let Some(c) = b.creating.get_mut(&ino) {
                    c.started = true;
                    sah = c.sah;
                }
                (ino, sah)
            };
            let (bg, dir2) = (this.clone(), dir.clone());
            spawn_local(async move {
                let create = || async {
                    if writable_create() && !sah {
                        create_writable(&dir2, ino, &bg).await
                    } else {
                        create_sync(&dir2, ino, &bg).await
                    }
                };
                let before = {
                    let f = &bg.borrow().failures;
                    (f.write, f.write_last.clone())
                };
                let mut res = create().await;
                // A full origin: again once room was made; the failure it then makes
                // up for is not counted.
                if matches!(res, Err(Error::NoSpace(_))) {
                    let len = bg.borrow().creating.get(&ino).map_or(0, |c| c.data.len());
                    if made_room(&bg, len).await {
                        res = create().await;
                        if res.is_ok() {
                            let f = &mut bg.borrow_mut().failures;
                            (f.write, f.write_last) = before;
                        }
                    }
                }
                let mut b = bg.borrow_mut();
                b.running -= 1;
                let Some(mut c) = b.creating.remove(&ino) else {
                    if let Ok(Made::Handle(h)) = res {
                        h.close();
                    }
                    drop(b);
                    Self::pump(&bg, &dir2);
                    return;
                };
                let waiters = std::mem::take(&mut c.waiters);
                let mut remove = false;
                match res {
                    Ok(made) if c.removed => {
                        if let Made::Handle(h) = made {
                            h.close();
                        }
                        b.full = false;
                        b.buffered -= c.data.len();
                        b.removing.insert(ino, 0);
                        remove = true;
                    }
                    Ok(Made::Handle(h)) if b.dropped => {
                        let _ = h.flush();
                        h.close();
                    }
                    Ok(Made::Handle(h)) => {
                        b.full = false;
                        b.buffered -= c.data.len();
                        b.created.push((ino, h));
                    }
                    // Its file still open, written for a flush: its bytes stay for the write at
                    // its close, unless they are needed elsewhere.
                    Ok(Made::Written(version))
                        if c.keep && !c.released && !b.dropped && b.buffered <= b.buffered_max =>
                    {
                        b.full = false;
                        b.writable_kept += 1;
                        c.made = true;
                        c.made_version = version;
                        c.kept += 1;
                        c.keep = false;
                        c.started = false;
                        c.deferred = true;
                        b.creating.insert(ino, c);
                    }
                    // Written as it was when the write began, for a flush, but not kept: again now.
                    Ok(Made::Written(version)) if version != c.version && !b.dropped => {
                        b.full = false;
                        c.made = true;
                        c.made_version = version;
                        c.keep = false;
                        c.started = false;
                        c.deferred = false;
                        b.queue.push_front(ino);
                        b.creating.insert(ino, c);
                    }
                    // createWritable wrote these very bytes (create_writable checked).
                    Ok(Made::Written(_)) => {
                        b.full = false;
                        b.buffered -= c.data.len();
                    }
                    Err(e) => {
                        if matches!(e, Error::NoSpace(_)) {
                            b.full = true;
                        }
                        c.error = Some(e);
                        c.started = false;
                        b.creating.insert(ino, c);
                    }
                }
                // Created objects wait for their next use outside the LRU; with the LRU's, at
                // most OPEN_HANDLES handles stay open (npm writes most of its files once).
                let mut evict = false;
                while !b.created.is_empty() && b.created.len() + b.open_len > OPEN_HANDLES {
                    let old = b.created.remove(0);
                    b.closing.push_back(old);
                    evict = true;
                }
                b.trim_closing();
                drop(b);
                if evict {
                    Self::schedule_close(&bg);
                }
                if remove {
                    Self::start_removals(&bg, &dir2);
                }
                for w in waiters {
                    let _ = w.call0(&JsValue::NULL);
                }
                Self::pump(&bg, &dir2);
            });
        }
    }

    /// Removes the queued objects, [`REMOVERS`] at a time. Stops once the store is dropped: what is
    /// left is collected on the next open, like any orphan (another tab may hold the volume then).
    fn start_removals(this: &Rc<RefCell<Self>>, dir: &FileSystemDirectoryHandle) {
        loop {
            {
                let mut b = this.borrow_mut();
                if b.removers >= REMOVERS || b.removing.is_empty() || b.dropped {
                    return;
                }
                b.removers += 1;
            }
            let (bg, dir) = (this.clone(), dir.clone());
            spawn_local(async move {
                loop {
                    let next = {
                        let mut b = bg.borrow_mut();
                        loop {
                            if b.dropped {
                                break None;
                            }
                            match b.removing.pop_first() {
                                // Being removed already: an attempt running, or a retry waiting.
                                Some((ino, _)) if b.removals.contains_key(&ino) => {}
                                Some((ino, handles)) => {
                                    b.removal_seq += 1;
                                    let seq = b.removal_seq;
                                    let r = Removal {
                                        running: true,
                                        seq,
                                        waiters: Vec::new(),
                                    };
                                    b.removals.insert(ino, r);
                                    break Some((ino, handles, seq));
                                }
                                None => break None,
                            }
                        }
                    };
                    let Some((ino, handles, seq)) = next else {
                        let drained = {
                            let mut b = bg.borrow_mut();
                            b.removers -= 1;
                            if b.removers == 0 {
                                std::mem::take(&mut b.drained)
                            } else {
                                Vec::new()
                            }
                        };
                        for w in drained {
                            let _ = w.call0(&JsValue::NULL);
                        }
                        return;
                    };
                    let r = remove_entry(&dir, ino).await;
                    if let Err(e) = &r {
                        let f = &mut bg.borrow_mut().failures;
                        f.remove += 1;
                        f.remove_last = error_name(e);
                        f.remove_last_handles = handles;
                    }
                    if !Self::attempted(&bg, ino, seq, r.is_ok()) {
                        Self::retry_removal(&bg, &dir, ino, seq);
                    }
                }
            });
        }
    }

    /// After an attempt of removal `seq` of `ino`'s object: done (`ok`), or to be retried unless
    /// it was cancelled meanwhile (the object made again); whether it is done.
    fn attempted(this: &Rc<RefCell<Self>>, ino: Ino, seq: u64, ok: bool) -> bool {
        let (done, waiters) = {
            let mut b = this.borrow_mut();
            match b.removals.get_mut(&ino).filter(|r| r.seq == seq) {
                Some(r) if !ok => {
                    r.running = false;
                    (false, std::mem::take(&mut r.waiters))
                }
                Some(_) => (true, b.removals.remove(&ino).expect("present").waiters),
                None => (true, Vec::new()),
            }
        };
        for w in waiters {
            let _ = w.call0(&JsValue::NULL);
        }
        done
    }

    /// WebKit refuses to remove a file whose sync access handle was closed just now (Safari 27.2:
    /// unlink failed with EIO): again a moment later, unless the object is made again
    /// meanwhile ([`OpfsContent::unremoved`]); one still left is collected on the next open, like
    /// any orphan.
    fn retry_removal(
        this: &Rc<RefCell<Self>>,
        dir: &FileSystemDirectoryHandle,
        ino: Ino,
        seq: u64,
    ) {
        let (bg, dir) = (this.clone(), dir.clone());
        spawn_local(async move {
            for ms in [20, 200, 2000] {
                sleep_ms(ms).await;
                {
                    let mut b = bg.borrow_mut();
                    if b.dropped {
                        return;
                    }
                    // Cancelled meanwhile: a later removal of the inode's object is not this one's.
                    let Some(r) = b.removals.get_mut(&ino).filter(|r| r.seq == seq) else {
                        return;
                    };
                    r.running = true;
                }
                let ok = remove_entry(&dir, ino).await.is_ok();
                if ok {
                    bg.borrow_mut().failures.remove_retried += 1;
                }
                if Self::attempted(&bg, ino, seq, ok) {
                    return;
                }
            }
            Self::attempted(&bg, ino, seq, true);
        });
    }

    /// Waits for the removals queued or running: whether there were any.
    async fn drain(this: &Rc<RefCell<Self>>) -> bool {
        let p = {
            let mut b = this.borrow_mut();
            if b.dropped || (b.removing.is_empty() && b.removers == 0) {
                return false;
            }
            let (p, f) = signal();
            b.drained.push(f);
            p
        };
        let _ = JsFuture::from(p).await;
        true
    }

    /// Closes the oldest evicted handles at once beyond [`CLOSING_MAX`].
    fn trim_closing(&mut self) {
        while self.closing.len() > CLOSING_MAX {
            let (_, h) = self.closing.pop_front().expect("non-empty");
            let _ = h.flush();
            h.close();
        }
    }

    /// Closes evicted handles a few per task, after the requests queued now.
    fn schedule_close(this: &Rc<RefCell<Self>>) {
        if std::mem::replace(&mut this.borrow_mut().closer, true) {
            return;
        }
        let bg = this.clone();
        spawn_local(async move {
            loop {
                sleep_ms(0).await;
                let mut b = bg.borrow_mut();
                for _ in 0..CLOSE_BATCH {
                    let Some((_, h)) = b.closing.pop_front() else {
                        break;
                    };
                    let _ = h.flush();
                    h.close();
                }
                if b.closing.is_empty() {
                    b.closer = false;
                    return;
                }
            }
        });
    }

    /// A promise for the end of `ino`'s creation, if it is being created.
    fn wait(&mut self, ino: Ino) -> Option<Promise> {
        let c = self.creating.get_mut(&ino)?;
        if c.error.is_some() {
            return None;
        }
        let (p, resolve) = signal();
        c.waiters.push(resolve);
        Some(p)
    }
}

impl OpfsContent {
    /// A store whose objects are in `dir` (`None`: not made yet, see [`OpfsContent::dir`]).
    pub fn new(dir: Option<FileSystemDirectoryHandle>) -> Self {
        Self {
            dir,
            open: VecDeque::new(),
            written: HashSet::new(),
            bg: Rc::default(),
            packs: None,
            cache: ReadCache::new(READ_BLOCK, READ_RANGES),
            tail: None,
        }
    }

    /// A store whose objects are in `dir`, `pod`'s `blobs/` (`None`: not made yet), that keeps
    /// packs in `pod`'s `packs/` too.
    pub fn with_packs(
        dir: Option<FileSystemDirectoryHandle>,
        pod: FileSystemDirectoryHandle,
    ) -> Self {
        let mut c = Self::new(dir);
        c.packs = Some(Packs {
            pod,
            dir: None,
            handles: HashMap::new(),
        });
        c
    }

    /// Writes `data` at `offset` of pack `n` (a full origin: again once room was made).
    async fn write_pack(&mut self, n: u32, offset: u64, data: &[u8]) -> Result<()> {
        let h = self.packs()?.handle(n).await?;
        let mut r = write_at(&h, offset, data);
        if matches!(r, Err(Error::NoSpace(_))) && made_room(&self.bg, data.len()).await {
            r = write_at(&h, offset, data);
        }
        // (a write that failed may have written some of its bytes)
        match r {
            Ok(()) => {
                self.cache.wrote(Cached::Pack(n), offset, data);
                Ok(())
            }
            Err(e) => {
                self.cache.forget(Cached::Pack(n));
                Err(no_space_if_full(e).await)
            }
        }
    }

    /// Pack `n`'s file at `offset` (through the read cache).
    async fn read_pack(&mut self, n: u32, offset: u64, buf: &mut [u8]) -> Result<usize> {
        let file = Cached::Pack(n);
        if self.cache.read(file, offset, buf) {
            return Ok(buf.len());
        }
        let fill = self.cache.fill_len(buf.len());
        let h = self.packs()?.handle(n).await?;
        cached_read(&mut self.cache, file, &h, offset, buf, fill)
    }

    /// The tail written, if there is one; it stays when that fails (its bytes are earlier files').
    async fn write_tail(&mut self) -> Result<()> {
        let Some(t) = self.tail.take() else {
            return Ok(());
        };
        let written = self.write_pack(t.pack, t.start, &t.bytes).await;
        if written.is_err() {
            self.tail = Some(t);
        }
        written
    }

    /// The objects' directory, made at the open ([`ContentStore::prepare`]) before anything is
    /// created, opened or removed in it.
    fn dir(&self) -> &FileSystemDirectoryHandle {
        self.dir.as_ref().expect("blobs/ made at the open")
    }

    fn packs(&mut self) -> Result<&mut Packs> {
        self.packs
            .as_mut()
            .ok_or_else(|| Error::Io("this content store keeps no packs".into()))
    }

    /// Sync access handles this store has open on `ino` (LRU, created, closing).
    fn handles_on(&self, ino: Ino) -> u32 {
        let b = self.bg.borrow();
        (self.open.iter().filter(|(n, _)| *n == ino).count()
            + b.created.iter().filter(|(n, _)| *n == ino).count()
            + b.closing.iter().filter(|(n, _)| *n == ino).count()) as u32
    }

    /// Before `ino`'s object is made or opened again (an inode's bytes spilled, packed and unpacked,
    /// restored; an orphan's number given again after an open): its removal still queued is done
    /// now, a running one waited for, and one waiting to be retried is not retried anymore (a new
    /// object starts empty).
    async fn unremoved(&mut self, ino: Ino) {
        loop {
            let p = {
                let mut b = self.bg.borrow_mut();
                match b.removals.get_mut(&ino) {
                    Some(r) if r.running => {
                        let (p, f) = signal();
                        r.waiters.push(f);
                        p
                    }
                    Some(_) => {
                        b.removals.remove(&ino);
                        break;
                    }
                    None => break,
                }
            };
            let _ = JsFuture::from(p).await;
        }
        let Some(handles) = self.bg.borrow_mut().removing.remove(&ino) else {
            return;
        };
        if let Err(e) = remove_entry(self.dir(), ino).await {
            let f = &mut self.bg.borrow_mut().failures;
            f.remove += 1;
            f.remove_last = error_name(&e);
            f.remove_last_handles = handles;
        }
    }

    /// Bytes held for objects being created before writes wait ([`BUFFERED_MAX`] by default).
    pub fn set_buffered_max(&mut self, bytes: usize) {
        self.bg.borrow_mut().buffered_max = bytes;
    }

    /// Objects created in the background in parallel ([`CREATING_MAX`] by default, at least 1).
    pub fn set_creating_max(&mut self, n: usize) {
        self.bg.borrow_mut().creating_max = n.max(1);
    }

    pub fn stats(&self) -> ContentStats {
        let b = self.bg.borrow();
        ContentStats {
            buffered: b.buffered,
            buffered_peak: b.buffered_peak,
            buffered_max: b.buffered_max,
            creating: b.creating.values().filter(|c| !c.made_as_is()).count(),
            kept: b.creating.values().filter(|c| c.made_as_is()).count(),
            created: b.created.len(),
            closing: b.closing.len(),
            removing: b.removing.len() + b.removals.len(),
            writable: b.writable,
            writable_again: b.writable_again,
            writable_gave_up: b.writable_gave_up,
            writable_writes: b.writable_writes,
            writable_kept: b.writable_kept,
            sync_created: b.sync_created,
            full: b.full,
            failures: b.failures.clone(),
        }
    }

    fn push_open(&mut self, ino: Ino, h: FileSystemSyncAccessHandle) {
        self.open.push_back((ino, h));
        let mut evicted = false;
        {
            let mut b = self.bg.borrow_mut();
            while self.open.len() > OPEN_HANDLES {
                let old = self.open.pop_front().expect("non-empty");
                b.closing.push_back(old);
                evicted = true;
            }
            while !b.created.is_empty() && b.created.len() + self.open.len() > OPEN_HANDLES {
                let old = b.created.remove(0);
                b.closing.push_back(old);
                evicted = true;
            }
            b.trim_closing();
            b.open_len = self.open.len();
        }
        if evicted {
            Background::schedule_close(&self.bg);
        }
    }

    async fn handle(
        &mut self,
        ino: Ino,
        create: bool,
    ) -> Result<Option<&FileSystemSyncAccessHandle>> {
        if let Some(i) = self.open.iter().position(|(n, _)| *n == ino) {
            let e = self.open.remove(i).expect("present");
            self.open.push_back(e);
            return Ok(self.open.back().map(|(_, h)| h));
        }
        let taken = {
            let mut b = self.bg.borrow_mut();
            if let Some(i) = b.created.iter().position(|(n, _)| *n == ino) {
                Some(b.created.swap_remove(i).1)
            } else if let Some(i) = b.closing.iter().position(|(n, _)| *n == ino) {
                b.closing.remove(i).map(|(_, h)| h)
            } else {
                None
            }
        };
        let h = match taken {
            Some(h) => h,
            None => {
                self.unremoved(ino).await;
                match open_retrying(self.dir(), &ino.to_string(), create, &self.bg, OPEN_RETRIES)
                    .await?
                {
                    Some(h) => h,
                    None => return Ok(None),
                }
            }
        };
        self.push_open(ino, h);
        Ok(self.open.back().map(|(_, h)| h))
    }

    /// Flushes and closes `ino`'s sync access handle, if this store has one open.
    fn close_written(&mut self, ino: Ino) {
        let found = if let Some(i) = self.open.iter().position(|(n, _)| *n == ino) {
            let h = self.open.remove(i).map(|(_, h)| h);
            self.bg.borrow_mut().open_len = self.open.len();
            h
        } else {
            let mut b = self.bg.borrow_mut();
            if let Some(i) = b.created.iter().position(|(n, _)| *n == ino) {
                Some(b.created.swap_remove(i).1)
            } else if let Some(i) = b.closing.iter().position(|(n, _)| *n == ino) {
                b.closing.remove(i).map(|(_, h)| h)
            } else {
                None
            }
        };
        if let Some(h) = found {
            let _ = h.flush();
            h.close();
        }
    }

    fn close_handle(&mut self, ino: Ino) {
        if let Some(i) = self.open.iter().position(|(n, _)| *n == ino) {
            let (_, h) = self.open.remove(i).expect("present");
            let _ = h.flush();
            h.close();
        }
        let mut b = self.bg.borrow_mut();
        b.open_len = self.open.len();
        let found = if let Some(i) = b.created.iter().position(|(n, _)| *n == ino) {
            Some(b.created.swap_remove(i).1)
        } else if let Some(i) = b.closing.iter().position(|(n, _)| *n == ino) {
            b.closing.remove(i).map(|(_, h)| h)
        } else {
            None
        };
        if let Some(h) = found {
            h.close();
        }
    }

    /// Queues the deferred creations (all, or `ino`'s first) and starts what it can.
    fn undefer(&mut self, ino: Option<Ino>) {
        if self.bg.borrow_mut().undefer(ino, ino.is_some()) {
            Background::pump(&self.bg, self.dir());
        }
    }

    /// Lets the kept objects' bytes go: those their objects have as they are at once, the
    /// others once written again (not kept then).
    fn let_kept_go(&mut self) {
        let mut b = self.bg.borrow_mut();
        let as_is: Vec<Ino> = b
            .creating
            .iter()
            .filter(|(_, c)| c.made_as_is())
            .map(|(i, _)| *i)
            .collect();
        for ino in as_is {
            let c = b.creating.remove(&ino).expect("present");
            b.buffered -= c.data.len();
        }
        for c in b.creating.values_mut() {
            c.keep = false;
        }
    }

    /// Waits until at most [`BUFFERED_MAX`] bytes are held for objects being created.
    async fn backpressure(&mut self) -> Result<()> {
        if self.bg.borrow().buffered > self.bg.borrow().buffered_max {
            self.let_kept_go();
            self.undefer(None);
        }
        loop {
            let p = {
                let mut b = self.bg.borrow_mut();
                if b.buffered <= b.buffered_max {
                    return Ok(());
                }
                let Some(ino) = b
                    .creating
                    .iter()
                    .find(|(_, c)| c.error.is_none())
                    .map(|(i, _)| *i)
                else {
                    return Ok(()); // only failed ones left: their flush reports it
                };
                b.wait(ino)
            };
            if let Some(p) = p {
                let _ = JsFuture::from(p).await;
            }
        }
    }

    /// Waits for every creation in progress (the deferred ones started).
    async fn settle(&mut self) {
        self.let_kept_go();
        self.undefer(None);
        loop {
            let p = {
                let mut b = self.bg.borrow_mut();
                let Some(ino) = b
                    .creating
                    .iter()
                    .find(|(_, c)| c.error.is_none())
                    .map(|(i, _)| *i)
                else {
                    return;
                };
                b.wait(ino)
            };
            if let Some(p) = p {
                let _ = JsFuture::from(p).await;
            }
        }
    }
}

impl Drop for OpfsContent {
    fn drop(&mut self) {
        for (_, h) in self.open.drain(..) {
            let _ = h.flush();
            h.close();
        }
        let b = &mut *self.bg.borrow_mut();
        b.dropped = true;
        let left: Vec<_> = b.created.drain(..).chain(b.closing.drain(..)).collect();
        for (_, h) in left {
            let _ = h.flush();
            h.close();
        }
    }
}

impl ContentStore for OpfsContent {
    async fn create(&mut self, ino: Ino) -> Result<()> {
        if self.bg.borrow().creating.contains_key(&ino) {
            return Ok(());
        }
        self.cache.forget(Cached::Object(ino));
        self.unremoved(ino).await;
        // A full origin: made at once instead of in the background, so that the create gets
        // the ENOSPC and no bytes are held for an object that cannot be made.
        if self.bg.borrow().full {
            match open_retrying(self.dir(), &ino.to_string(), true, &self.bg, &[]).await {
                Ok(h) => {
                    let h = made(h, &ino.to_string())?;
                    // A new object starts empty, even over an orphan left with this name.
                    h.truncate_with_f64(0.0).map_err(js_err)?;
                    self.bg.borrow_mut().full = false;
                    self.push_open(ino, h);
                    return Ok(());
                }
                Err(e @ Error::NoSpace(_)) => return Err(e),
                Err(_) => {} // to the background, with its retries
            }
        }
        {
            let mut b = self.bg.borrow_mut();
            // createWritable writes an object whole: it waits for its file to be closed; so does
            // one that may go into a pack (defer_creates).
            let deferred = writable_create() || b.defer_up_to.is_some();
            b.creating.insert(
                ino,
                Creating {
                    deferred,
                    ..Creating::default()
                },
            );
            if !deferred {
                b.queue.push_back(ino);
            }
        }
        Background::pump(&self.bg, self.dir());
        Ok(())
    }

    async fn released(&mut self, ino: Ino) -> Result<()> {
        let creating = {
            let mut b = self.bg.borrow_mut();
            match b.creating.get_mut(&ino) {
                // Kept since a flush, not changed since: its object has these bytes.
                Some(c) if c.made_as_is() => {
                    let c = b.creating.remove(&ino).expect("present");
                    b.buffered -= c.data.len();
                    return Ok(());
                }
                Some(c) => {
                    c.released = true;
                    c.keep = false;
                    true
                }
                None => false,
            }
        };
        if creating {
            self.undefer(Some(ino));
        } else if self.written.remove(&ino) && writable_create() {
            // Made, and written through a sync access handle since (past the bytes held for
            // creations, or changed): WebKit counts such a handle's file the next power of two
            // above its last byte while the handle is open, its size once it is closed.
            self.close_written(ino);
        }
        Ok(())
    }

    async fn read(&mut self, ino: Ino, offset: u64, buf: &mut [u8]) -> Result<usize> {
        if let Some(c) = self.bg.borrow().creating.get(&ino) {
            let start = (offset as usize).min(c.data.len());
            let n = (c.data.len() - start).min(buf.len());
            buf[..n].copy_from_slice(&c.data[start..start + n]);
            return Ok(n);
        }
        let file = Cached::Object(ino);
        if self.cache.read(file, offset, buf) {
            return Ok(buf.len());
        }
        let fill = self.cache.fill_len(buf.len());
        let Some(h) = self.handle(ino, false).await?.cloned() else {
            return Ok(0);
        };
        cached_read(&mut self.cache, file, &h, offset, buf, fill)
    }

    async fn write(&mut self, ino: Ino, offset: u64, data: &[u8]) -> Result<()> {
        let (buffered, past) = {
            let mut b = self.bg.borrow_mut();
            let full = b.full;
            match b.creating.get_mut(&ino) {
                Some(c) => {
                    // Its creation failed for want of space: no more bytes held for it.
                    if let (true, Some(Error::NoSpace(m))) = (full, &c.error) {
                        return Err(Error::NoSpace(format!(
                            "creating content object {ino}: {m}"
                        )));
                    }
                    let end = offset as usize + data.len();
                    let growth = end.saturating_sub(c.data.len());
                    if c.data.len() < end {
                        c.data.resize(end, 0);
                    }
                    c.data[offset as usize..end].copy_from_slice(data);
                    c.version += 1;
                    let past =
                        c.deferred && !writable_create() && b.defer_up_to.is_some_and(|m| end > m);
                    b.buffered += growth;
                    b.buffered_peak = b.buffered_peak.max(b.buffered);
                    (true, past)
                }
                None => (false, false),
            }
        };
        // Too large for a pack: made now, as it would be without packs.
        if past {
            self.undefer(Some(ino));
        }
        if buffered {
            return self.backpressure().await;
        }
        let mut written = write_at(
            made(self.handle(ino, true).await?, &ino.to_string())?,
            offset,
            data,
        );
        // A full origin: again once room was made.
        if matches!(written, Err(Error::NoSpace(_))) && made_room(&self.bg, data.len()).await {
            written = write_at(
                made(self.handle(ino, true).await?, &ino.to_string())?,
                offset,
                data,
            );
        }
        self.written.insert(ino);
        // (a write that failed may have written some of its bytes)
        match &written {
            Ok(()) => self.cache.wrote(Cached::Object(ino), offset, data),
            Err(_) => self.cache.forget(Cached::Object(ino)),
        }
        match written {
            Ok(()) => Ok(()),
            Err(e) => {
                let e = no_space_if_full(e).await;
                let f = &mut self.bg.borrow_mut().failures;
                f.write += 1;
                f.write_last = error_name(&e);
                Err(e)
            }
        }
    }

    async fn truncate(&mut self, ino: Ino, size: u64) -> Result<()> {
        {
            let mut b = self.bg.borrow_mut();
            if let Some(c) = b.creating.get_mut(&ino) {
                let len = c.data.len();
                if len as u64 > size {
                    c.data.truncate(size as usize);
                    c.version += 1;
                    b.buffered -= len - size as usize;
                }
                return Ok(());
            }
        }
        if let Some(h) = self.handle(ino, false).await? {
            if h.get_size().map_err(js_err)? as u64 > size {
                h.truncate_with_f64(size as f64).map_err(js_err)?;
                self.cache.truncated(Cached::Object(ino), size);
            }
        }
        Ok(())
    }

    async fn remove(&mut self, ino: Ino) -> Result<()> {
        self.written.remove(&ino);
        self.cache.forget(Cached::Object(ino));
        {
            let mut b = self.bg.borrow_mut();
            if let Some(c) = b.creating.get_mut(&ino) {
                if c.started && c.error.is_none() {
                    // The creation removes it when it completes.
                    c.removed = true;
                    let len = std::mem::take(&mut c.data).len();
                    b.buffered -= len;
                    return Ok(());
                }
                let c = b.creating.remove(&ino).expect("present");
                b.buffered -= c.data.len();
                b.queue.retain(|i| *i != ino);
                if c.error.is_none() && !c.made {
                    return Ok(()); // never started: no file
                }
            }
        }
        // The inode is gone from the metadata already (logged): the unlink stands, and its object
        // goes in the background (removeEntry took 0.7 ms in Chromium and WebKit, 6.9 ms in
        // Firefox, for each file a rm -rf removes); one the page left before it was removed is
        // collected on the next open, like any orphan.
        let handles = self.handles_on(ino);
        self.close_handle(ino);
        self.bg.borrow_mut().removing.insert(ino, handles);
        Background::start_removals(&self.bg, self.dir());
        Ok(())
    }

    async fn flush(&mut self, ino: Ino) -> Result<()> {
        loop {
            {
                let mut b = self.bg.borrow_mut();
                if let Some(c) = b.creating.get_mut(&ino) {
                    if c.made_as_is() {
                        break;
                    }
                    // Its file still open: its bytes stay once written, unless they kept
                    // changing at its flushes (a log), which a sync access handle takes.
                    if !c.released {
                        if c.made && c.kept >= WRITABLE_ROUNDS as u32 {
                            c.sah = true;
                        } else {
                            c.keep = true;
                        }
                    }
                }
            }
            self.undefer(Some(ino));
            // A creation that failed is tried again once per flush.
            let retry = {
                let mut b = self.bg.borrow_mut();
                match b.creating.get_mut(&ino) {
                    Some(c) if c.error.is_some() && !c.started => {
                        c.error = None;
                        b.queue.push_back(ino);
                        true
                    }
                    _ => false,
                }
            };
            if retry {
                Background::pump(&self.bg, self.dir());
            }
            let wait = self.bg.borrow_mut().wait(ino);
            if let Some(p) = wait {
                let _ = JsFuture::from(p).await;
            }
            if let Some(c) = self.bg.borrow().creating.get(&ino) {
                match &c.error {
                    Some(Error::NoSpace(m)) => {
                        return Err(Error::NoSpace(format!(
                            "creating content object {ino}: {m}"
                        )));
                    }
                    Some(e) => {
                        return Err(Error::Io(format!("creating content object {ino}: {e}")));
                    }
                    None => {}
                }
                // Kept as it was when a write begun before this flush began: again.
                if c.made && !c.started && c.version != c.made_version {
                    continue;
                }
            }
            break;
        }
        if let Some((_, h)) = self.open.iter().find(|(n, _)| *n == ino) {
            h.flush().map_err(js_err)?;
        } else if let Some((_, h)) = self.bg.borrow().created.iter().find(|(n, _)| *n == ino) {
            h.flush().map_err(js_err)?;
        }
        Ok(())
    }

    async fn prepare(&mut self) -> Result<()> {
        if self.dir.is_none() {
            let pod = self.packs()?.pod.clone();
            self.dir = Some(make_subdir(&pod, "blobs").await?);
        }
        Ok(())
    }

    async fn list(&mut self) -> Result<Vec<Ino>> {
        self.settle().await;
        let Some(dir) = &self.dir else {
            return Ok(Vec::new());
        };
        let keys: AsyncIterator = dir.keys().unchecked_into();
        let mut out = Vec::new();
        loop {
            let next: Promise = keys.next().map_err(js_err)?.unchecked_into();
            let r = await_promise(next).await?;
            if Reflect::get(&r, &"done".into())
                .map_err(js_err)?
                .is_truthy()
            {
                return Ok(out);
            }
            let name = Reflect::get(&r, &"value".into())
                .map_err(js_err)?
                .as_string()
                .unwrap_or_default();
            if let Ok(ino) = name.parse() {
                out.push(ino);
            }
        }
    }

    fn has_packs(&self) -> bool {
        self.packs.is_some()
    }

    fn defer_creates(&mut self, up_to: Option<usize>) {
        self.bg.borrow_mut().defer_up_to = up_to;
    }

    async fn drop_unwritten(&mut self, ino: Ino) -> Result<bool> {
        let mut b = self.bg.borrow_mut();
        // Kept since a flush: its object goes as one made (the caller's), its bytes now.
        if b.creating
            .get(&ino)
            .is_some_and(|c| c.made && !c.started && c.error.is_none())
        {
            let c = b.creating.remove(&ino).expect("present");
            b.buffered -= c.data.len();
            b.queue.retain(|i| *i != ino);
            return Ok(false);
        }
        let unwritten = b
            .creating
            .get(&ino)
            .is_some_and(|c| !c.started && c.error.is_none() && !c.made);
        if unwritten {
            let c = b.creating.remove(&ino).expect("present");
            b.buffered -= c.data.len();
            b.queue.retain(|i| *i != ino);
            drop(b);
            for w in c.waiters {
                let _ = w.call0(&JsValue::NULL);
            }
        }
        Ok(unwritten)
    }

    /// Not presized: WebKit charges a sync access handle's file the next power of two above its
    /// last byte, so a pack costs at most twice what it holds, and its size when full (appends
    /// stop before `size`: its last byte is below it).
    async fn pack_create(&mut self, n: u32, _size: u64) -> Result<()> {
        self.cache.forget(Cached::Pack(n));
        if self.tail.as_ref().is_some_and(|t| t.pack == n) {
            self.tail = None;
        }
        let p = self.packs()?;
        let dir = p.dir(true).await?.expect("made");
        let name = n.to_string();
        let h = made(open_sync(&dir, &name, true).await?, &name)?;
        // An orphan's bytes (a removal that failed): a new pack starts empty.
        let cut = h.get_size().and_then(|s| {
            if s > 0.0 {
                h.truncate_with_f64(0.0)
            } else {
                Ok(())
            }
        });
        if let Err(e) = cut {
            h.close();
            return Err(no_space_if_full(js_err(e)).await);
        }
        if let Some(old) = p.handles.insert(n, h) {
            old.close();
        }
        Ok(())
    }

    /// An append that goes on from the tail joins it, written with it once it makes [`TAIL_MAX`]
    /// bytes (a failure takes the append back out: the caller's file goes elsewhere, the earlier
    /// ones stay for the next try). Any other write writes the tail first; a small one starts the
    /// next tail.
    async fn pack_write(&mut self, n: u32, offset: u64, data: &[u8]) -> Result<()> {
        if let Some(t) = self.tail.as_mut().filter(|t| t.continues(n, offset)) {
            let keep = t.bytes.len();
            t.bytes.extend_from_slice(data);
            if t.bytes.len() < TAIL_MAX {
                return Ok(());
            }
            let written = self.write_tail().await;
            if written.is_err() {
                if let Some(t) = self.tail.as_mut() {
                    t.bytes.truncate(keep);
                }
            }
            return written;
        }
        self.write_tail().await?;
        if data.len() < TAIL_MAX {
            self.tail = Some(PackTail {
                pack: n,
                start: offset,
                bytes: data.to_vec(),
            });
            return Ok(());
        }
        self.write_pack(n, offset, data).await
    }

    async fn pack_read(&mut self, n: u32, offset: u64, buf: &mut [u8]) -> Result<usize> {
        let split = self
            .tail
            .as_ref()
            .filter(|t| t.pack == n)
            .map(|t| t.split(offset, buf.len()));
        match split {
            Some(Split::Tail) => Ok(self.tail.as_ref().expect("there").copy(offset, buf)),
            Some(Split::Both(head)) => {
                let got = self.read_pack(n, offset, &mut buf[..head]).await?;
                if got < head {
                    return Ok(got);
                }
                let t = self.tail.as_ref().expect("there");
                Ok(head + t.copy(t.start, &mut buf[head..]))
            }
            _ => self.read_pack(n, offset, buf).await,
        }
    }

    /// The tail first: the records that point into the pack come after its flush.
    async fn pack_flush(&mut self, n: u32) -> Result<()> {
        if self.tail.as_ref().is_some_and(|t| t.pack == n) {
            self.write_tail().await?;
        }
        let Some(h) = self.packs()?.handles.get(&n).cloned() else {
            return Ok(());
        };
        match h.flush().map_err(js_err) {
            Ok(()) => Ok(()),
            Err(e) => Err(no_space_if_full(e).await),
        }
    }

    async fn pack_remove(&mut self, n: u32) -> Result<()> {
        self.cache.forget(Cached::Pack(n));
        if self.tail.as_ref().is_some_and(|t| t.pack == n) {
            self.tail = None;
        }
        let p = self.packs()?;
        if let Some(h) = p.handles.remove(&n) {
            h.close();
        }
        let Some(dir) = p.dir(false).await? else {
            return Ok(());
        };
        match await_promise(dir.remove_entry(&n.to_string())).await {
            Ok(_) => Ok(()),
            Err(Error::Io(m)) if m.starts_with("NotFoundError") => Ok(()),
            Err(e) => Err(e),
        }
    }

    async fn pack_list(&mut self) -> Result<Vec<u32>> {
        let Some(packs) = self.packs.as_mut() else {
            return Ok(Vec::new());
        };
        let Some(dir) = packs.dir(false).await? else {
            return Ok(Vec::new());
        };
        let keys: AsyncIterator = dir.keys().unchecked_into();
        let mut out = Vec::new();
        loop {
            let next: Promise = keys.next().map_err(js_err)?.unchecked_into();
            let r = await_promise(next).await?;
            if Reflect::get(&r, &"done".into())
                .map_err(js_err)?
                .is_truthy()
            {
                out.sort_unstable();
                return Ok(out);
            }
            let name = Reflect::get(&r, &"value".into())
                .map_err(js_err)?
                .as_string()
                .unwrap_or_default();
            if let Ok(n) = name.parse() {
                out.push(n);
            }
        }
    }

    async fn pack_len(&mut self, n: u32) -> Result<u64> {
        let h = self.packs()?.handle(n).await?;
        let len = h.get_size().map_err(js_err)? as u64;
        Ok(match &self.tail {
            Some(t) if t.pack == n => len.max(t.end()),
            _ => len,
        })
    }

    async fn room_for(&mut self, bytes: u64) -> bool {
        room_for(bytes).await
    }

    fn known_full(&self) -> bool {
        self.bg.borrow().full || room::known_full()
    }
}

/// One half of the metadata log, an OPFS file held open with a sync access handle. In WebKit
/// ([`log_reserve`]) it keeps room after its records, zeros: WebKit charges such a file the power of
/// two above its last byte, and on a full origin the record that needed the next one failed with
/// ENOSPC, an unlink's too: nothing could be removed, also after a reload. Made `2^k - 1`
/// bytes long while the origin has room (charged `2^k`), as soon as less than an eighth of it is
/// left after the records ([`reserve_to`]), it takes the records written into it later.
pub struct OpfsLogFile {
    h: FileSystemSyncAccessHandle,
    /// The file's size: its records, then zeros.
    size: u64,
    /// After an extension the origin had no room for, where the records must end before it is
    /// tried again.
    retry_at: u64,
}

/// What an [`OpfsLogFile`] reads and zeroes at a time.
const LOG_CHUNK: usize = 1 << 20;

impl OpfsLogFile {
    /// Room after the records, now that they end at `end` (see [`OpfsLogFile`]).
    fn reserve(&mut self, end: u64) {
        if end < self.retry_at {
            return;
        }
        let Some(to) = reserve_to(self.size, end) else {
            return;
        };
        match self.h.truncate_with_f64(to as f64) {
            Ok(()) => {
                self.size = to;
                self.retry_at = 0;
            }
            // A full origin: tried again once the records have gone on a little.
            Err(_) => self.retry_at = end + (reserve_room(to) / 16),
        }
    }
}

impl Drop for OpfsLogFile {
    fn drop(&mut self) {
        let _ = self.h.flush();
        self.h.close();
    }
}

impl LogFile for OpfsLogFile {
    /// Up to a whole zero MiB (aligned): room kept after the records (no record holds that many
    /// zeros: inline contents are 16 KiB at most, an xattr's value 64 KiB).
    async fn read_all(&mut self) -> Result<Vec<u8>> {
        let size = self.h.get_size().map_err(js_err)? as usize;
        let mut buf = Vec::new();
        while buf.len() < size {
            let at = buf.len();
            let n = (size - at).min(LOG_CHUNK);
            buf.resize(at + n, 0);
            let mut got = read_at(&self.h, at as u64, &mut buf[at..])?;
            // Ended before the size the handle gave (it has the file to itself): once more, then an
            // error rather than a log cut short, whose open would take what follows for a torn tail
            // (cut off), or a pair with none for a fresh store.
            if got < n {
                got += read_at(&self.h, (at + got) as u64, &mut buf[at + got..])?;
            }
            if got < n {
                return Err(Error::Io(format!(
                    "a metadata log file read {} of its {size} bytes",
                    at + got
                )));
            }
            if n == LOG_CHUNK && buf[at..].iter().all(|&b| b == 0) {
                buf.truncate(at);
                break;
            }
        }
        Ok(buf)
    }
    async fn write_at(&mut self, offset: u64, data: &[u8]) -> Result<()> {
        let mut r = write_at(&self.h, offset, data);
        // A full origin: again once the image chunk cache has given way.
        if matches!(r, Err(Error::NoSpace(_))) && room::make_room(data.len()).await {
            r = write_at(&self.h, offset, data);
        }
        match r {
            Ok(()) => {
                let end = offset + data.len() as u64;
                self.size = self.size.max(end);
                if log_reserve() {
                    self.reserve(end);
                }
                Ok(())
            }
            Err(e) => Err(no_space_if_full(e).await),
        }
    }
    async fn truncate(&mut self, len: u64) -> Result<()> {
        self.h.truncate_with_f64(len as f64).map_err(js_err)?;
        self.size = len;
        Ok(())
    }
    async fn flush(&mut self) -> Result<()> {
        match self.h.flush().map_err(js_err) {
            Ok(()) => Ok(()),
            Err(e) => Err(no_space_if_full(e).await),
        }
    }
    async fn size(&mut self) -> Result<u64> {
        Ok(self.h.get_size().map_err(js_err)? as u64)
    }
    /// Zeroed, the file kept as long as it is, where it keeps room ([`log_reserve`]): truncated
    /// and made again, its room would take what a full origin has not got (and after a reload
    /// WebKit charges it again).
    async fn cut(&mut self, len: u64, upto: u64) -> Result<()> {
        if !log_reserve() || self.size <= len {
            return self.truncate(len).await;
        }
        let upto = upto.min(self.size);
        let zeros = vec![0; ((upto.saturating_sub(len)) as usize).min(LOG_CHUNK)];
        let mut at = len;
        while at < upto {
            let n = ((upto - at) as usize).min(LOG_CHUNK);
            write_at(&self.h, at, &zeros[..n])?;
            at += n as u64;
        }
        Ok(())
    }
}

/// Content store of an opened workspace: OPFS, or memory where OPFS does not work.
pub enum AnyContent {
    Opfs(OpfsContent),
    Memory(MemoryContent),
}

/// Log file of an opened workspace.
pub enum AnyLogFile {
    Memory(MemoryLogFile),
    /// A store's files (`meta.a`, `meta.b`, `meta2.a`, `meta2.b`): made when first written, read
    /// as empty while there are none.
    Lazy(LazyOpfsLogFile),
}

/// An [`OpfsLogFile`] opened when it is read, and made only when something is written to it: a
/// workspace at version 1 gets no version 2 files (docs/design/workspace-packs.md), and a store
/// whose open is refused no file at all (docs/design/workspace-fs.md).
///
/// A write, truncate or flush that fails other than for want of space closes its handle and opens
/// the file again [`REOPEN_MS`] later, then tries once more: WebKit fails a handle it closed
/// (invalidated) or whose write(2) failed with `InvalidStateError`, and a write a log record
/// retries is the same bytes at the same offset. A file it had is not made again: one gone (the
/// site's data deleted) stays gone, and the error stands.
pub struct LazyOpfsLogFile {
    dir: FileSystemDirectoryHandle,
    name: &'static str,
    file: Option<OpfsLogFile>,
    /// It has had a file.
    had: bool,
}

/// How long a log file whose handle failed waits before it opens the file again (ms).
const REOPEN_MS: u32 = 20;

impl LazyOpfsLogFile {
    pub fn new(dir: FileSystemDirectoryHandle, name: &'static str) -> Self {
        Self {
            dir,
            name,
            file: None,
            had: false,
        }
    }

    /// The file, opened (`create`: made, unless it had one) if it is not yet; `None` when there is
    /// none.
    async fn file(&mut self, create: bool) -> Result<Option<&mut OpfsLogFile>> {
        if self.file.is_none() {
            if let Some(h) = open_sync(&self.dir, self.name, create && !self.had).await? {
                let size = h.get_size().map_err(js_err)? as u64;
                self.file = Some(OpfsLogFile {
                    h,
                    size,
                    retry_at: 0,
                });
                self.had = true;
            }
        }
        Ok(self.file.as_mut())
    }

    /// The file to write to: made if it never was, an error if it is gone.
    async fn made(&mut self) -> Result<&mut OpfsLogFile> {
        let name = self.name;
        self.file(true)
            .await?
            .ok_or_else(|| Error::Io(format!("{name}: gone (the site's data deleted?)")))
    }

    /// After `e`: whether the file was opened again, its handle closed first (see
    /// [`LazyOpfsLogFile`]); not for want of space, nor without a handle.
    async fn reopened(&mut self, e: &Error) -> bool {
        if matches!(e, Error::NoSpace(_)) || self.file.take().is_none() {
            return false;
        }
        sleep_ms(REOPEN_MS).await;
        matches!(self.file(false).await, Ok(Some(_)))
    }
}

impl LogFile for LazyOpfsLogFile {
    async fn read_all(&mut self) -> Result<Vec<u8>> {
        match self.file(false).await? {
            Some(f) => f.read_all().await,
            None => Ok(Vec::new()),
        }
    }
    async fn write_at(&mut self, offset: u64, data: &[u8]) -> Result<()> {
        let r = self.made().await?.write_at(offset, data).await;
        if let Err(e) = &r {
            if self.reopened(e).await {
                return self.made().await?.write_at(offset, data).await;
            }
        }
        r
    }
    async fn truncate(&mut self, len: u64) -> Result<()> {
        let r = match self.file(len > 0).await? {
            Some(f) => f.truncate(len).await,
            None => return Ok(()),
        };
        if let Err(e) = &r {
            if self.reopened(e).await {
                return self.made().await?.truncate(len).await;
            }
        }
        r
    }
    async fn cut(&mut self, len: u64, upto: u64) -> Result<()> {
        let r = match self.file(false).await? {
            Some(f) => f.cut(len, upto).await,
            None => return Ok(()),
        };
        if let Err(e) = &r {
            if self.reopened(e).await {
                return self.made().await?.cut(len, upto).await;
            }
        }
        r
    }
    async fn flush(&mut self) -> Result<()> {
        let r = match self.file.as_mut() {
            Some(f) => f.flush().await,
            None => return Ok(()),
        };
        if let Err(e) = &r {
            if self.reopened(e).await {
                return self.made().await?.flush().await;
            }
        }
        r
    }
    async fn size(&mut self) -> Result<u64> {
        match self.file(false).await? {
            Some(f) => f.size().await,
            None => Ok(0),
        }
    }
}

macro_rules! either {
    ($s:expr, $x:ident => $e:expr, $A:ident, $B:ident, $T:ident) => {
        match $s {
            $T::$A($x) => $e,
            $T::$B($x) => $e,
        }
    };
}

impl ContentStore for AnyContent {
    async fn create(&mut self, ino: Ino) -> Result<()> {
        either!(self, c => c.create(ino).await, Opfs, Memory, AnyContent)
    }
    async fn read(&mut self, ino: Ino, offset: u64, buf: &mut [u8]) -> Result<usize> {
        either!(self, c => c.read(ino, offset, buf).await, Opfs, Memory, AnyContent)
    }
    async fn write(&mut self, ino: Ino, offset: u64, data: &[u8]) -> Result<()> {
        either!(self, c => c.write(ino, offset, data).await, Opfs, Memory, AnyContent)
    }
    async fn truncate(&mut self, ino: Ino, size: u64) -> Result<()> {
        either!(self, c => c.truncate(ino, size).await, Opfs, Memory, AnyContent)
    }
    async fn remove(&mut self, ino: Ino) -> Result<()> {
        either!(self, c => c.remove(ino).await, Opfs, Memory, AnyContent)
    }
    async fn released(&mut self, ino: Ino) -> Result<()> {
        either!(self, c => c.released(ino).await, Opfs, Memory, AnyContent)
    }
    async fn flush(&mut self, ino: Ino) -> Result<()> {
        either!(self, c => c.flush(ino).await, Opfs, Memory, AnyContent)
    }
    async fn prepare(&mut self) -> Result<()> {
        either!(self, c => c.prepare().await, Opfs, Memory, AnyContent)
    }
    async fn list(&mut self) -> Result<Vec<Ino>> {
        either!(self, c => c.list().await, Opfs, Memory, AnyContent)
    }
    fn has_packs(&self) -> bool {
        either!(self, c => c.has_packs(), Opfs, Memory, AnyContent)
    }
    fn defer_creates(&mut self, up_to: Option<usize>) {
        either!(self, c => c.defer_creates(up_to), Opfs, Memory, AnyContent)
    }
    async fn drop_unwritten(&mut self, ino: Ino) -> Result<bool> {
        either!(self, c => c.drop_unwritten(ino).await, Opfs, Memory, AnyContent)
    }
    async fn pack_create(&mut self, n: u32, size: u64) -> Result<()> {
        either!(self, c => c.pack_create(n, size).await, Opfs, Memory, AnyContent)
    }
    async fn pack_write(&mut self, n: u32, offset: u64, data: &[u8]) -> Result<()> {
        either!(self, c => c.pack_write(n, offset, data).await, Opfs, Memory, AnyContent)
    }
    async fn pack_read(&mut self, n: u32, offset: u64, buf: &mut [u8]) -> Result<usize> {
        either!(self, c => c.pack_read(n, offset, buf).await, Opfs, Memory, AnyContent)
    }
    async fn pack_flush(&mut self, n: u32) -> Result<()> {
        either!(self, c => c.pack_flush(n).await, Opfs, Memory, AnyContent)
    }
    async fn pack_remove(&mut self, n: u32) -> Result<()> {
        either!(self, c => c.pack_remove(n).await, Opfs, Memory, AnyContent)
    }
    async fn pack_list(&mut self) -> Result<Vec<u32>> {
        either!(self, c => c.pack_list().await, Opfs, Memory, AnyContent)
    }
    async fn pack_len(&mut self, n: u32) -> Result<u64> {
        either!(self, c => c.pack_len(n).await, Opfs, Memory, AnyContent)
    }
    async fn room_for(&mut self, bytes: u64) -> bool {
        either!(self, c => c.room_for(bytes).await, Opfs, Memory, AnyContent)
    }
    fn known_full(&self) -> bool {
        either!(self, c => c.known_full(), Opfs, Memory, AnyContent)
    }
}

macro_rules! log_file {
    ($s:expr, $x:ident => $e:expr) => {
        match $s {
            AnyLogFile::Memory($x) => $e,
            AnyLogFile::Lazy($x) => $e,
        }
    };
}

impl LogFile for AnyLogFile {
    async fn read_all(&mut self) -> Result<Vec<u8>> {
        log_file!(self, l => l.read_all().await)
    }
    async fn write_at(&mut self, offset: u64, data: &[u8]) -> Result<()> {
        log_file!(self, l => l.write_at(offset, data).await)
    }
    async fn truncate(&mut self, len: u64) -> Result<()> {
        log_file!(self, l => l.truncate(len).await)
    }
    async fn flush(&mut self) -> Result<()> {
        log_file!(self, l => l.flush().await)
    }
    async fn cut(&mut self, len: u64, upto: u64) -> Result<()> {
        log_file!(self, l => l.cut(len, upto).await)
    }
    async fn size(&mut self) -> Result<u64> {
        log_file!(self, l => l.size().await)
    }
}

impl AnyContent {
    /// See [`OpfsContent::set_buffered_max`]; the memory store holds nothing in the background.
    pub fn set_buffered_max(&mut self, bytes: usize) {
        if let AnyContent::Opfs(c) = self {
            c.set_buffered_max(bytes);
        }
    }

    /// See [`OpfsContent::set_creating_max`].
    pub fn set_creating_max(&mut self, n: usize) {
        if let AnyContent::Opfs(c) = self {
            c.set_creating_max(n);
        }
    }

    pub fn stats(&self) -> ContentStats {
        match self {
            AnyContent::Opfs(c) => c.stats(),
            AnyContent::Memory(_) => ContentStats::default(),
        }
    }
}

/// A workspace opened in the browser.
pub type WebWorkspace = Workspace<AnyContent, AnyLogFile>;

/// Why a workspace is not persistent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ephemeral {
    No,
    /// OPFS sync access handles do not work in this context.
    NoOpfs,
    /// Another tab or worker holds the workspace (FS-050, phase 1).
    Locked,
    /// Kept in memory by design (a share such as `/tmp`, [`open_memory`]).
    Memory,
    /// The origin's storage did not answer (`storage_stalled`).
    Stalled,
}

/// `Date.now()` as a timestamp.
pub fn now() -> Timespec {
    let ms = js_sys::Date::now();
    let sec = (ms / 1000.0).floor();
    Timespec {
        sec: sec as i64,
        nsec: ((ms - sec * 1000.0) * 1e6) as u32,
    }
}

/// Opens the workspace of `pod_id` from OPFS (`webpod-ws/<pod_id>/{meta.a,meta.b,blobs/}`),
/// taking the Web Lock `webpod:ws:<pod_id>`. Falls back to an in-memory workspace when OPFS
/// does not work or another context holds the lock; the reason is returned.
pub async fn open_workspace(
    pod_id: &str,
    opts: WorkspaceOptions,
) -> std::result::Result<(WebWorkspace, Option<VolumeLock>, Ephemeral), Errno> {
    open_store(WORKSPACE_STORE, pod_id, opts).await
}

/// The OPFS directory of the workspaces (`webpod-ws/<pod_id>/`).
pub const WORKSPACE_STORE: &str = "webpod-ws";

/// A workspace kept in OPFS under `<store>/<pod_id>/` (`webpod-ws` for the shared workspace,
/// `webpod-home` for host processes' `$HOME`), with its Web Lock ([`store_lock_name`]); in
/// memory when OPFS does not work or another context holds the lock, as [`open_workspace`].
pub async fn open_store(
    store: &str,
    pod_id: &str,
    opts: WorkspaceOptions,
) -> std::result::Result<(WebWorkspace, Option<VolumeLock>, Ephemeral), Errno> {
    // The lock first: a context that another holds it from is told so (Locked: the pod's other
    // tab, which serves it), whatever its probe of OPFS would say.
    let lock = match VolumeLock::try_acquire_within(&store_lock_name(store, pod_id)).await? {
        Ok(Some(lock)) => lock,
        Ok(None) => return Ok((open_memory(opts, None).await?, None, Ephemeral::Locked)),
        Err(()) => return Ok((open_memory(opts, None).await?, None, Ephemeral::Stalled)),
    };
    let mut probe = probe_opfs().await;
    // Refused while the store is there: tried again before it goes to memory (empty there).
    if probe == OpfsProbe::No && storage_stalled().is_none() && store_made(store, pod_id).await {
        probe = probe_opfs_again().await;
    }
    if probe == OpfsProbe::No {
        let why = match storage_stalled() {
            Some(_) => Ephemeral::Stalled,
            None => Ephemeral::NoOpfs,
        };
        drop(lock);
        return Ok((open_memory(opts, None).await?, None, why));
    }
    // A full origin: a store that is there opens from it; one not made yet, whose files
    // cannot be made, in memory.
    if probe == OpfsProbe::Full && !store_made(store, pod_id).await {
        drop(lock);
        return Ok((open_memory(opts, None).await?, None, Ephemeral::NoOpfs));
    }
    let (content, logs, v2) = opfs_stores(store, pod_id).await?;
    let ws = Workspace::open_v2(content, logs, v2, opts).await?;
    Ok((ws, Some(lock), Ephemeral::No))
}

/// A workspace in memory: gone with the FS Worker. `limit`: the most bytes of file contents it
/// holds in its content store (ENOSPC past it); small files kept inline add at most 64 MiB.
pub async fn open_memory(
    opts: WorkspaceOptions,
    limit: Option<usize>,
) -> std::result::Result<WebWorkspace, Errno> {
    let content = limit.map_or_else(MemoryContent::default, MemoryContent::with_limit);
    Workspace::open(
        AnyContent::Memory(content),
        [
            AnyLogFile::Memory(Default::default()),
            AnyLogFile::Memory(Default::default()),
        ],
        opts,
    )
    .await
}

/// The Web Lock of a pod's workspace: one tab (FS Worker) at a time opens it.
pub fn lock_name(pod_id: &str) -> String {
    store_lock_name(WORKSPACE_STORE, pod_id)
}

/// The Web Lock of `pod_id`'s workspace in `store`: `webpod:ws:<pod_id>` for `webpod-ws`,
/// `webpod:home:<pod_id>` for `webpod-home`.
pub fn store_lock_name(store: &str, pod_id: &str) -> String {
    format!(
        "webpod:{}:{pod_id}",
        store.strip_prefix("webpod-").unwrap_or(store)
    )
}

/// Whether `<store>/<pod_id>/meta.a` is there (the store was made).
async fn store_made(store: &str, pod_id: &str) -> bool {
    let found = async {
        let root: FileSystemDirectoryHandle = await_promise(storage()?.get_directory())
            .await?
            .unchecked_into();
        let Some(top) = subdir(&root, store, false).await? else {
            return Ok(false);
        };
        let Some(dir) = subdir(&top, pod_id, false).await? else {
            return Ok(false);
        };
        Ok::<bool, Error>(file(&dir, "meta.a", false).await?.is_some())
    };
    found.await.unwrap_or(false)
}

/// The OPFS stores of `pod_id`'s workspace in `store` (`<store>/<pod_id>/{meta.a,meta.b,blobs/}`).
/// A store's content (with its packs) and log files: version 1's, `meta.a` and `meta.b`, and
/// version 2's, `meta2.a` and `meta2.b` (docs/design/workspace-packs.md). Nothing in the store is
/// made here: its files when first written, `blobs/` once it opens ([`ContentStore::prepare`]).
#[allow(clippy::type_complexity)]
async fn opfs_stores(
    store: &str,
    pod_id: &str,
) -> Result<(AnyContent, [AnyLogFile; 2], [AnyLogFile; 2])> {
    let root: FileSystemDirectoryHandle = await_promise(storage()?.get_directory())
        .await?
        .unchecked_into();
    let top = make_subdir(&root, store).await?;
    let dir = make_subdir(&top, pod_id).await?;
    // (made once the store opens: a refused open leaves it as it was)
    let blobs = subdir(&dir, "blobs", false).await?;
    let logs = [
        AnyLogFile::Lazy(LazyOpfsLogFile::new(dir.clone(), "meta.a")),
        AnyLogFile::Lazy(LazyOpfsLogFile::new(dir.clone(), "meta.b")),
    ];
    let v2 = [
        AnyLogFile::Lazy(LazyOpfsLogFile::new(dir.clone(), "meta2.a")),
        AnyLogFile::Lazy(LazyOpfsLogFile::new(dir.clone(), "meta2.b")),
    ];
    Ok((
        AnyContent::Opfs(OpfsContent::with_packs(blobs, dir)),
        logs,
        v2,
    ))
}

/// Opens the workspace of `pod_id` from OPFS for a tab that has just taken its lock
/// ([`lock_name`]) over from another, with `pins` (its 9P session's) pinned, skipping those it
/// does not have (docs/design/workspace-fs.md §4).
pub async fn open_taken_over(
    pod_id: &str,
    opts: WorkspaceOptions,
    pins: &[Ino],
) -> std::result::Result<WebWorkspace, Errno> {
    let (content, logs, v2) = opfs_stores(WORKSPACE_STORE, pod_id).await?;
    Workspace::open_v2_taking_over(content, logs, v2, opts, pins).await
}
