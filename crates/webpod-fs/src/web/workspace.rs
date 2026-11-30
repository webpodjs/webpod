use std::collections::VecDeque;

use js_sys::{AsyncIterator, Promise, Reflect};
use wasm_bindgen::JsCast;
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
pub struct OpfsContent {
    dir: FileSystemDirectoryHandle,
    open: VecDeque<(Ino, FileSystemSyncAccessHandle)>,
}

impl OpfsContent {
    pub fn new(dir: FileSystemDirectoryHandle) -> Self {
        Self {
            dir,
            open: VecDeque::new(),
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
        } else {
            let Some(h) = open_sync(&self.dir, &ino.to_string(), create).await? else {
                return Ok(None);
            };
            self.open.push_back((ino, h));
            while self.open.len() > OPEN_HANDLES {
                let (_, old) = self.open.pop_front().expect("non-empty");
                let _ = old.flush();
                old.close();
            }
        }
        Ok(self.open.back().map(|(_, h)| h))
    }

    fn close_handle(&mut self, ino: Ino) {
        if let Some(i) = self.open.iter().position(|(n, _)| *n == ino) {
            let (_, h) = self.open.remove(i).expect("present");
            let _ = h.flush();
            h.close();
        }
    }
}

impl Drop for OpfsContent {
    fn drop(&mut self) {
        for (_, h) in self.open.drain(..) {
            let _ = h.flush();
            h.close();
        }
    }
}

impl ContentStore for OpfsContent {
    async fn read(&mut self, ino: Ino, offset: u64, buf: &mut [u8]) -> Result<usize> {
        match self.handle(ino, false).await? {
            Some(h) => read_at(h, offset, buf),
            None => Ok(0),
        }
    }

    async fn write(&mut self, ino: Ino, offset: u64, data: &[u8]) -> Result<()> {
        let h = self.handle(ino, true).await?.expect("created");
        write_at(h, offset, data)
    }

    async fn truncate(&mut self, ino: Ino, size: u64) -> Result<()> {
        if let Some(h) = self.handle(ino, false).await? {
            if h.get_size().map_err(js_err)? as u64 > size {
                h.truncate_with_f64(size as f64).map_err(js_err)?;
            }
        }
        Ok(())
    }

    async fn remove(&mut self, ino: Ino) -> Result<()> {
        self.close_handle(ino);
        match await_promise(self.dir.remove_entry(&ino.to_string())).await {
            Ok(_) => Ok(()),
            Err(Error::Io(m)) if m.starts_with("NotFoundError") => Ok(()),
            Err(e) => Err(e),
        }
    }

    async fn flush(&mut self, ino: Ino) -> Result<()> {
        if let Some((_, h)) = self.open.iter().find(|(n, _)| *n == ino) {
            h.flush().map_err(js_err)?;
        }
        Ok(())
    }

    async fn list(&mut self) -> Result<Vec<Ino>> {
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
