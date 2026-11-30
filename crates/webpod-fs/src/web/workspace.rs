use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::rc::Rc;

use js_sys::{AsyncIterator, Function, Promise, Reflect};
use wasm_bindgen::{JsCast, JsValue};
use wasm_bindgen_futures::{JsFuture, spawn_local};
use web_sys::{FileSystemDirectoryHandle, FileSystemReadWriteOptions, FileSystemSyncAccessHandle};

use super::chunk_cache::{file, subdir};
use super::js::{await_promise, js_err, storage};
use super::{VolumeLock, probe_opfs_sync};
use crate::error::{Error, Result};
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
            return Err(Error::Io("OPFS write made no progress (quota?)".into()));
        }
        done += n;
    }
    Ok(())
}

/// Workspace file contents in OPFS: `<dir>/<inode>`, with an LRU of open sync handles.
///
/// Creating an OPFS file and its sync access handle takes about 1 ms (two round trips to the
/// browser process), and closing one 0.2 ms; npm extracting a package tree creates a thousand
/// such files. So new objects ([`ContentStore::create`]) are made in the background, up to
/// [`CREATING_MAX`] at a time, their first bytes held in memory until the handle is open, and
/// evicted handles are closed after the request that evicted them. `flush` of such an object
/// waits for it, so durability is unchanged.
pub struct OpfsContent {
    dir: FileSystemDirectoryHandle,
    open: VecDeque<(Ino, FileSystemSyncAccessHandle)>,
    bg: Rc<RefCell<Background>>,
}

/// Objects created in the background in parallel at most.
const CREATING_MAX: usize = 16;
/// Bytes held for objects not created yet; beyond it, writes wait for creations.
const BUFFERED_MAX: usize = 64 << 20;
/// Evicted handles closed per task.
const CLOSE_BATCH: usize = 8;

/// A content object being created: its bytes so far (from offset 0), held until its handle is
/// open.
#[derive(Default)]
struct Creating {
    data: Vec<u8>,
    started: bool,
    removed: bool,
    /// The creation failed: the bytes stay here and `flush` reports it.
    error: Option<String>,
    waiters: Vec<Function>,
}

#[derive(Default)]
struct Background {
    creating: HashMap<Ino, Creating>,
    queue: VecDeque<Ino>,
    running: usize,
    buffered: usize,
    /// Handles of objects created in the background, not yet taken into the LRU.
    created: Vec<(Ino, FileSystemSyncAccessHandle)>,
    /// Evicted handles to close (an object reopened meanwhile takes its handle back).
    closing: VecDeque<(Ino, FileSystemSyncAccessHandle)>,
    closer: bool,
    /// The store was dropped: creations still running close their handle.
    dropped: bool,
}

/// A promise resolved by the returned function.
fn signal() -> (Promise, Function) {
    let mut resolve = None;
    let p = Promise::new(&mut |res, _| resolve = Some(res));
    (p, resolve.expect("executor runs synchronously"))
}

/// Resolves after `ms` (a macrotask even for 0, so that queued requests go first).
async fn sleep_ms(ms: u32) {
    let p = Promise::new(&mut |res, _| {
        if let Some(f) = Reflect::get(&js_sys::global(), &"setTimeout".into())
            .ok()
            .and_then(|f| f.dyn_into::<Function>().ok())
        {
            let _ = f.call2(&JsValue::NULL, &res, &JsValue::from(ms));
        } else {
            let _ = res.call0(&JsValue::NULL);
        }
    });
    let _ = JsFuture::from(p).await;
}

/// Removes `ino`'s object; one that does not exist counts as removed.
async fn remove_entry(dir: &FileSystemDirectoryHandle, ino: Ino) -> Result<()> {
    match await_promise(dir.remove_entry(&ino.to_string())).await {
        Ok(_) => Ok(()),
        Err(Error::Io(m)) if m.starts_with("NotFoundError") => Ok(()),
        Err(e) => Err(e),
    }
}

impl Background {
    /// Starts queued creations up to [`CREATING_MAX`].
    fn pump(this: &Rc<RefCell<Self>>, dir: &FileSystemDirectoryHandle) {
        loop {
            let ino = {
                let mut b = this.borrow_mut();
                if b.running >= CREATING_MAX {
                    return;
                }
                let Some(ino) = b.queue.pop_front() else {
                    return;
                };
                b.running += 1;
                if let Some(c) = b.creating.get_mut(&ino) {
                    c.started = true;
                }
                ino
            };
            let (bg, dir2) = (this.clone(), dir.clone());
            spawn_local(async move {
                let res = open_sync(&dir2, &ino.to_string(), true).await;
                let mut b = bg.borrow_mut();
                b.running -= 1;
                let Some(mut c) = b.creating.remove(&ino) else {
                    drop(b);
                    Self::pump(&bg, &dir2);
                    return;
                };
                let res = res.and_then(|h| {
                    let h = h.expect("created");
                    if !c.removed {
                        write_at(&h, 0, &c.data)?;
                    }
                    Ok(h)
                });
                let waiters = std::mem::take(&mut c.waiters);
                match res {
                    Ok(h) if c.removed => {
                        h.close();
                        b.buffered -= c.data.len();
                        let d = dir2.clone();
                        spawn_local(async move {
                            for ms in [0, 20, 200, 2000] {
                                sleep_ms(ms).await;
                                if remove_entry(&d, ino).await.is_ok() {
                                    return;
                                }
                            }
                        });
                    }
                    Ok(h) if b.dropped => {
                        let _ = h.flush();
                        h.close();
                    }
                    Ok(h) => {
                        b.buffered -= c.data.len();
                        b.created.push((ino, h));
                    }
                    Err(e) => {
                        c.error = Some(e.to_string());
                        b.creating.insert(ino, c);
                    }
                }
                drop(b);
                for w in waiters {
                    let _ = w.call0(&JsValue::NULL);
                }
                Self::pump(&bg, &dir2);
            });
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
    pub fn new(dir: FileSystemDirectoryHandle) -> Self {
        Self {
            dir,
            open: VecDeque::new(),
            bg: Rc::default(),
        }
    }

    fn push_open(&mut self, ino: Ino, h: FileSystemSyncAccessHandle) {
        self.open.push_back((ino, h));
        let mut evicted = false;
        while self.open.len() > OPEN_HANDLES {
            let old = self.open.pop_front().expect("non-empty");
            self.bg.borrow_mut().closing.push_back(old);
            evicted = true;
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
            None => match open_sync(&self.dir, &ino.to_string(), create).await? {
                Some(h) => h,
                None => return Ok(None),
            },
        };
        self.push_open(ino, h);
        Ok(self.open.back().map(|(_, h)| h))
    }

    fn close_handle(&mut self, ino: Ino) {
        if let Some(i) = self.open.iter().position(|(n, _)| *n == ino) {
            let (_, h) = self.open.remove(i).expect("present");
            let _ = h.flush();
            h.close();
        }
        let mut b = self.bg.borrow_mut();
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

    /// Waits until at most [`BUFFERED_MAX`] bytes are held for objects being created.
    async fn backpressure(&mut self) -> Result<()> {
        loop {
            let p = {
                let mut b = self.bg.borrow_mut();
                if b.buffered <= BUFFERED_MAX {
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

    /// Waits for every creation in progress.
    async fn settle(&mut self) {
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
        {
            let mut b = self.bg.borrow_mut();
            if b.creating.contains_key(&ino) {
                return Ok(());
            }
            b.creating.insert(ino, Creating::default());
            b.queue.push_back(ino);
        }
        Background::pump(&self.bg, &self.dir);
        Ok(())
    }

    async fn read(&mut self, ino: Ino, offset: u64, buf: &mut [u8]) -> Result<usize> {
        if let Some(c) = self.bg.borrow().creating.get(&ino) {
            let start = (offset as usize).min(c.data.len());
            let n = (c.data.len() - start).min(buf.len());
            buf[..n].copy_from_slice(&c.data[start..start + n]);
            return Ok(n);
        }
        match self.handle(ino, false).await? {
            Some(h) => read_at(h, offset, buf),
            None => Ok(0),
        }
    }

    async fn write(&mut self, ino: Ino, offset: u64, data: &[u8]) -> Result<()> {
        let buffered = {
            let mut b = self.bg.borrow_mut();
            match b.creating.get_mut(&ino) {
                Some(c) => {
                    let end = offset as usize + data.len();
                    let growth = end.saturating_sub(c.data.len());
                    if c.data.len() < end {
                        c.data.resize(end, 0);
                    }
                    c.data[offset as usize..end].copy_from_slice(data);
                    b.buffered += growth;
                    true
                }
                None => false,
            }
        };
        if buffered {
            return self.backpressure().await;
        }
        let h = self.handle(ino, true).await?.expect("created");
        write_at(h, offset, data)
    }

    async fn truncate(&mut self, ino: Ino, size: u64) -> Result<()> {
        {
            let mut b = self.bg.borrow_mut();
            if let Some(c) = b.creating.get_mut(&ino) {
                let len = c.data.len();
                if len as u64 > size {
                    c.data.truncate(size as usize);
                    b.buffered -= len - size as usize;
                }
                return Ok(());
            }
        }
        if let Some(h) = self.handle(ino, false).await? {
            if h.get_size().map_err(js_err)? as u64 > size {
                h.truncate_with_f64(size as f64).map_err(js_err)?;
            }
        }
        Ok(())
    }

    async fn remove(&mut self, ino: Ino) -> Result<()> {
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
                if c.error.is_none() {
                    return Ok(()); // never started: no file
                }
            }
        }
        self.close_handle(ino);
        if remove_entry(&self.dir, ino).await.is_err() {
            // WebKit refuses to remove a file whose sync access handle was closed just now
            // (Safari 27.2: unlink failed with EIO). The inode is gone from the metadata
            // already, so the unlink stands: retry in the background; an object still left is
            // collected on the next open, like any orphan.
            let dir = self.dir.clone();
            spawn_local(async move {
                for ms in [20, 200, 2000] {
                    sleep_ms(ms).await;
                    if remove_entry(&dir, ino).await.is_ok() {
                        return;
                    }
                }
            });
        }
        Ok(())
    }

    async fn flush(&mut self, ino: Ino) -> Result<()> {
        let wait = self.bg.borrow_mut().wait(ino);
        if let Some(p) = wait {
            let _ = JsFuture::from(p).await;
        }
        if let Some(c) = self.bg.borrow().creating.get(&ino) {
            if let Some(e) = &c.error {
                return Err(Error::Io(format!("creating content object {ino}: {e}")));
            }
        }
        if let Some((_, h)) = self.open.iter().find(|(n, _)| *n == ino) {
            h.flush().map_err(js_err)?;
        } else if let Some((_, h)) = self.bg.borrow().created.iter().find(|(n, _)| *n == ino) {
            h.flush().map_err(js_err)?;
        }
        Ok(())
    }

    async fn list(&mut self) -> Result<Vec<Ino>> {
        self.settle().await;
        let keys: AsyncIterator = self.dir.keys().unchecked_into();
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
}

/// One half of the metadata log, an OPFS file held open with a sync access handle.
pub struct OpfsLogFile {
    h: FileSystemSyncAccessHandle,
}

impl OpfsLogFile {
    pub async fn open(dir: &FileSystemDirectoryHandle, name: &str) -> Result<Self> {
        Ok(Self {
            h: open_sync(dir, name, true).await?.expect("created"),
        })
    }
}

impl Drop for OpfsLogFile {
    fn drop(&mut self) {
        let _ = self.h.flush();
        self.h.close();
    }
}

impl LogFile for OpfsLogFile {
    async fn read_all(&mut self) -> Result<Vec<u8>> {
        let mut buf = vec![0; self.h.get_size().map_err(js_err)? as usize];
        let n = read_at(&self.h, 0, &mut buf)?;
        buf.truncate(n);
        Ok(buf)
    }
    async fn write_at(&mut self, offset: u64, data: &[u8]) -> Result<()> {
        write_at(&self.h, offset, data)
    }
    async fn truncate(&mut self, len: u64) -> Result<()> {
        self.h.truncate_with_f64(len as f64).map_err(js_err)
    }
    async fn flush(&mut self) -> Result<()> {
        self.h.flush().map_err(js_err)
    }
}

/// Content store of an opened workspace: OPFS, or memory where OPFS does not work.
pub enum AnyContent {
    Opfs(OpfsContent),
    Memory(MemoryContent),
}

/// Log file of an opened workspace.
pub enum AnyLogFile {
    Opfs(OpfsLogFile),
    Memory(MemoryLogFile),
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
    async fn flush(&mut self, ino: Ino) -> Result<()> {
        either!(self, c => c.flush(ino).await, Opfs, Memory, AnyContent)
    }
    async fn list(&mut self) -> Result<Vec<Ino>> {
        either!(self, c => c.list().await, Opfs, Memory, AnyContent)
    }
}

impl LogFile for AnyLogFile {
    async fn read_all(&mut self) -> Result<Vec<u8>> {
        either!(self, l => l.read_all().await, Opfs, Memory, AnyLogFile)
    }
    async fn write_at(&mut self, offset: u64, data: &[u8]) -> Result<()> {
        either!(self, l => l.write_at(offset, data).await, Opfs, Memory, AnyLogFile)
    }
    async fn truncate(&mut self, len: u64) -> Result<()> {
        either!(self, l => l.truncate(len).await, Opfs, Memory, AnyLogFile)
    }
    async fn flush(&mut self) -> Result<()> {
        either!(self, l => l.flush().await, Opfs, Memory, AnyLogFile)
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
    let memory = |opts| async {
        Workspace::open(
            AnyContent::Memory(MemoryContent::default()),
            [
                AnyLogFile::Memory(Default::default()),
                AnyLogFile::Memory(Default::default()),
            ],
            opts,
        )
        .await
    };
    if !probe_opfs_sync().await {
        return Ok((memory(opts).await?, None, Ephemeral::NoOpfs));
    }
    let Some(lock) = VolumeLock::try_acquire(&lock_name(pod_id)).await? else {
        return Ok((memory(opts).await?, None, Ephemeral::Locked));
    };
    let (content, logs) = opfs_stores(pod_id).await?;
    let ws = Workspace::open(content, logs, opts).await?;
    Ok((ws, Some(lock), Ephemeral::No))
}

/// The Web Lock of a pod's workspace: one tab (FS Worker) at a time opens it.
pub fn lock_name(pod_id: &str) -> String {
    format!("webpod:ws:{pod_id}")
}

/// The OPFS stores of `pod_id`'s workspace (`webpod-ws/<pod_id>/{meta.a,meta.b,blobs/}`).
async fn opfs_stores(pod_id: &str) -> Result<(AnyContent, [AnyLogFile; 2])> {
    let root: FileSystemDirectoryHandle = await_promise(storage()?.get_directory())
        .await?
        .unchecked_into();
    let top = subdir(&root, "webpod-ws", true).await?.expect("created");
    let dir = subdir(&top, pod_id, true).await?.expect("created");
    let blobs = subdir(&dir, "blobs", true).await?.expect("created");
    let logs = [
        AnyLogFile::Opfs(OpfsLogFile::open(&dir, "meta.a").await?),
        AnyLogFile::Opfs(OpfsLogFile::open(&dir, "meta.b").await?),
    ];
    Ok((AnyContent::Opfs(OpfsContent::new(blobs)), logs))
}

/// Opens the workspace of `pod_id` from OPFS for a tab that has just taken its lock
/// ([`lock_name`]) over from another, with `pins` (its 9P session's) pinned, skipping those it
/// does not have (docs/design/workspace-fs.md §4).
pub async fn open_taken_over(
    pod_id: &str,
    opts: WorkspaceOptions,
    pins: &[Ino],
) -> std::result::Result<WebWorkspace, Errno> {
    let (content, logs) = opfs_stores(pod_id).await?;
    Workspace::open_taking_over(content, logs, opts, pins).await
}
