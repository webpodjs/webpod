use std::io;

use js_sys::{AsyncIterator, Promise, Reflect, Uint8Array};
use wasm_bindgen::{JsCast, JsValue};
use web_sys::{FileSystemDirectoryHandle, FileSystemReadWriteOptions, FileSystemSyncAccessHandle};

use super::chunk_cache::{file, made, make_file, make_subdir, subdir};
use super::js::{await_promise, get, js_err, large_quota, storage, writable_create, write_whole};
use crate::error::{Error, Result};
use crate::snapshot::{
    BlobStore, Snapshots, WithSharedChunks, join_all, referenced_chunks, sweep_shared,
};

/// A [`BlobStore`] in an OPFS directory: key `a/b/c` is file `c` in subdirectory `a/b`.
/// Writes use sync access handles (dedicated worker), or `createWritable` where WebKit would count
/// a sync-written file as 1 MiB (`writable_create`); reads use `File.arrayBuffer()`.
#[derive(Clone)]
pub struct OpfsBlobStore {
    root: FileSystemDirectoryHandle,
}

fn split(key: &str) -> Result<(Vec<&str>, &str)> {
    let mut parts: Vec<&str> = key.split('/').collect();
    let name = parts
        .pop()
        .filter(|n| !n.is_empty())
        .ok_or_else(|| Error::Io(format!("bad key {key:?}")))?;
    if parts
        .iter()
        .any(|p| p.is_empty() || *p == "." || *p == "..")
    {
        return Err(Error::Io(format!("bad key {key:?}")));
    }
    Ok((parts, name))
}

impl OpfsBlobStore {
    /// Opens (creating) `path` (`/`-separated) under the OPFS root.
    pub async fn open(path: &str) -> Result<Self> {
        let mut dir: FileSystemDirectoryHandle = await_promise(storage()?.get_directory())
            .await?
            .unchecked_into();
        for part in path.split('/').filter(|p| !p.is_empty()) {
            dir = make_subdir(&dir, part).await?;
        }
        Ok(Self { root: dir })
    }

    pub fn root(&self) -> &FileSystemDirectoryHandle {
        &self.root
    }

    /// A store in directory `root`.
    pub fn in_dir(root: FileSystemDirectoryHandle) -> Self {
        Self { root }
    }

    async fn dir(&self, parts: &[&str], create: bool) -> Result<Option<FileSystemDirectoryHandle>> {
        let mut d = self.root.clone();
        for p in parts {
            match subdir(&d, p, create).await? {
                Some(s) => d = s,
                None => return Ok(None),
            }
        }
        Ok(Some(d))
    }
}

/// Writes `data` as the whole content of `name` in `dir`; a write that fails leaves it empty
/// (not there, [`OpfsBlobStore::contains`]).
pub(crate) async fn write_file(
    dir: &FileSystemDirectoryHandle,
    name: &str,
    data: &[u8],
) -> Result<()> {
    let fh = make_file(dir, name).await?;
    if writable_create() {
        return write_whole(&fh, data).await;
    }
    let h: FileSystemSyncAccessHandle = await_promise(fh.create_sync_access_handle())
        .await?
        .unchecked_into();
    let res = (|| {
        h.truncate_with_f64(0.0)?;
        let o = FileSystemReadWriteOptions::new();
        let mut done = 0;
        while done < data.len() {
            o.set_at(done as f64);
            let n = h.write_with_u8_array_and_options(&data[done..], &o)? as usize;
            if n == 0 {
                let e = js_sys::Error::new("OPFS write made no progress");
                e.set_name("QuotaExceededError");
                return Err(e.into());
            }
            done += n;
        }
        h.flush()
    })()
    .map_err(js_err);
    if res.is_err() {
        let _ = h.truncate_with_f64(0.0);
    }
    h.close();
    res
}

impl BlobStore for OpfsBlobStore {
    async fn get(&mut self, key: &str) -> Result<Option<Vec<u8>>> {
        let (parts, name) = split(key)?;
        let Some(d) = self.dir(&parts, false).await? else {
            return Ok(None);
        };
        let Some(fh) = file(&d, name, false).await? else {
            return Ok(None);
        };
        let f = await_promise(fh.get_file()).await?;
        let ab: js_sys::Function = get(&f, "arrayBuffer")?.unchecked_into();
        let p: Promise = ab.call0(&f).map_err(js_err)?.unchecked_into();
        Ok(Some(Uint8Array::new(&await_promise(p).await?).to_vec()))
    }

    async fn put(&mut self, key: &str, data: &[u8]) -> Result<()> {
        let (parts, name) = split(key)?;
        let d = made(self.dir(&parts, true).await?, key)?;
        write_file(&d, name, data).await
    }

    async fn contains(&mut self, key: &str) -> Result<bool> {
        let (parts, name) = split(key)?;
        let Some(d) = self.dir(&parts, false).await? else {
            return Ok(false);
        };
        let Some(fh) = file(&d, name, false).await? else {
            return Ok(false);
        };
        // An empty file is a write cut short (the page closed between creating it and writing):
        // not there, so an import downloads it again. Blobs are never empty.
        let f = await_promise(fh.get_file()).await?;
        Ok(get(&f, "size")?.as_f64().unwrap_or(0.0) > 0.0)
    }

    async fn delete(&mut self, key: &str) -> Result<()> {
        let (parts, name) = split(key)?;
        let Some(d) = self.dir(&parts, false).await? else {
            return Ok(());
        };
        match await_promise(d.remove_entry(name)).await {
            Ok(_) => Ok(()),
            Err(Error::Io(m)) if m.starts_with("NotFoundError") => Ok(()),
            Err(e) => Err(e),
        }
    }

    async fn list(&mut self, prefix: &str) -> Result<Vec<String>> {
        let parts: Vec<&str> = prefix.split('/').filter(|p| !p.is_empty()).collect();
        let Some(d) = self.dir(&parts, false).await? else {
            return Ok(Vec::new());
        };
        let keys: AsyncIterator = d.keys().unchecked_into();
        let mut out = Vec::new();
        loop {
            let next: Promise = keys.next().map_err(js_err)?.unchecked_into();
            let r = await_promise(next).await?;
            if Reflect::get(&r, &"done".into())
                .map_err(js_err)?
                .is_truthy()
            {
                break;
            }
            if let Some(name) = Reflect::get(&r, &"value".into())
                .map_err(js_err)?
                .as_string()
            {
                out.push(format!("{prefix}/{name}"));
            }
        }
        out.sort();
        Ok(out)
    }
}

/// OPFS directory of the snapshot chunks shared by the origin's pods.
pub const SHARED_CHUNKS_DIR: &str = "webpod-snapshot-chunks";
/// OPFS directory of the pods' snapshot stores (`<pod>/index`, `<pod>/manifests/`, ...).
pub const SNAPSHOTS_DIR: &str = "webpod-snapshots";

/// The origin's snapshot chunks in OPFS, `webpod-snapshot-chunks/<hh>/<hash>` (as the image chunk
/// cache, `webpod-chunks`), under the keys `chunks/<hash>`. A chunk is written whole or not at
/// all: through `createWritable` (a swap file, in place at `close`) where there is one, so another
/// tab never reads half of it; an empty file (a write that did not finish) is no chunk. Not in
/// WebKit with a large quota ([`large_quota`]: each stream leaves a copy in the browser's
/// temporary directory) nor without `createWritable` (iOS 18): one sync access handle
/// write there (WebKit grants its capacity before it writes), emptied if it fails; a chunk read
/// is verified ([`crate::snapshot`]'s `get_chunk`).
#[derive(Clone)]
pub struct OpfsSharedChunks {
    root: FileSystemDirectoryHandle,
}

impl OpfsSharedChunks {
    pub async fn open() -> Result<Self> {
        let top: FileSystemDirectoryHandle = await_promise(storage()?.get_directory())
            .await?
            .unchecked_into();
        Ok(Self {
            root: make_subdir(&top, SHARED_CHUNKS_DIR).await?,
        })
    }

    /// (shard, file name) of `chunks/<hash>`.
    fn names(key: &str) -> Result<(&str, &str)> {
        let hex = key
            .strip_prefix("chunks/")
            .filter(|h| h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit()))
            .ok_or_else(|| Error::Io(format!("bad chunk key {key:?}")))?;
        Ok((&hex[..2], hex))
    }

    async fn handle(
        &self,
        key: &str,
        create: bool,
    ) -> Result<Option<web_sys::FileSystemFileHandle>> {
        let (shard, name) = Self::names(key)?;
        let Some(d) = subdir(&self.root, shard, create).await? else {
            return Ok(None);
        };
        file(&d, name, create).await
    }
}

/// A file's bytes, `None` when it is empty.
async fn read_nonempty(fh: &web_sys::FileSystemFileHandle) -> Result<Option<Vec<u8>>> {
    Ok(read_nonempty_js(fh)
        .await?
        .map(|b| Uint8Array::new(&b).to_vec()))
}

/// [`read_nonempty`] as the ArrayBuffer the browser read.
async fn read_nonempty_js(fh: &web_sys::FileSystemFileHandle) -> Result<Option<JsValue>> {
    let f = await_promise(fh.get_file()).await?;
    if get(&f, "size")?.as_f64().unwrap_or(0.0) == 0.0 {
        return Ok(None);
    }
    let ab: js_sys::Function = get(&f, "arrayBuffer")?.unchecked_into();
    let p: Promise = ab.call0(&f).map_err(js_err)?.unchecked_into();
    Ok(Some(await_promise(p).await?))
}

/// Chunk reads [`OpfsSharedChunks::get_each`] keeps going ahead of the one it hands on.
const READ_AHEAD: usize = 64;

impl BlobStore for OpfsSharedChunks {
    async fn get(&mut self, key: &str) -> Result<Option<Vec<u8>>> {
        match self.handle(key, false).await? {
            Some(fh) => read_nonempty(&fh).await,
            None => Ok(None),
        }
    }

    /// The reads at once: each is the browser's I/O (a boot snapshot's RAM is hundreds of chunks).
    async fn get_many(&mut self, keys: &[String]) -> Result<Vec<Option<Vec<u8>>>> {
        let this = &*self;
        let reads = keys
            .iter()
            .map(|k| async move {
                match this.handle(k, false).await? {
                    Some(fh) => read_nonempty(&fh).await,
                    None => Ok(None),
                }
            })
            .collect();
        join_all(reads).await.into_iter().collect()
    }

    /// The reads started [`READ_AHEAD`] at a time and handed on in order, each as it is read, while
    /// the ones after it go on (the browser reads them while the caller decodes; a boot snapshot's
    /// RAM is hundreds of chunks).
    async fn get_each(
        &mut self,
        keys: &[String],
        f: &mut dyn FnMut(usize, Option<Vec<u8>>) -> Result<()>,
    ) -> Result<()> {
        // (shard, file name) of each; each shard's directory looked up once.
        let targets = keys
            .iter()
            .map(|k| Self::names(k))
            .collect::<Result<Vec<_>>>()?;
        let shards: Vec<&str> = targets
            .iter()
            .map(|(s, _)| *s)
            .collect::<std::collections::BTreeSet<_>>()
            .into_iter()
            .collect();
        let found = join_all(
            shards
                .iter()
                .map(|s| subdir(&self.root, s, false))
                .collect(),
        )
        .await;
        let mut dirs = std::collections::BTreeMap::new();
        for (s, d) in shards.into_iter().zip(found) {
            dirs.insert(s, d?);
        }
        let start = |(shard, name): &(&str, &str)| {
            let (dir, name) = (dirs[shard].clone(), name.to_string());
            wasm_bindgen_futures::future_to_promise(async move {
                let read = match dir {
                    Some(d) => match file(&d, &name, false).await {
                        Ok(Some(fh)) => read_nonempty_js(&fh).await,
                        Ok(None) => Ok(None),
                        Err(e) => Err(e),
                    },
                    None => Ok(None),
                };
                read.map(|b| b.unwrap_or(JsValue::NULL))
                    .map_err(|e| JsValue::from_str(&e.to_string()))
            })
        };
        let mut ahead = std::collections::VecDeque::new();
        let mut next = targets.iter();
        ahead.extend(next.by_ref().take(READ_AHEAD).map(start));
        let mut i = 0;
        while let Some(p) = ahead.pop_front() {
            let b = await_promise(p).await?;
            ahead.extend(next.next().map(start));
            f(i, (!b.is_null()).then(|| Uint8Array::new(&b).to_vec()))?;
            i += 1;
        }
        Ok(())
    }

    async fn put(&mut self, key: &str, data: &[u8]) -> Result<()> {
        let fh = made(self.handle(key, true).await?, key)?;
        let atomic = !large_quota() && get(&fh, "createWritable").is_ok_and(|f| f.is_function());
        let r = if atomic {
            write_whole(&fh, data).await
        } else {
            let (shard, name) = Self::names(key)?;
            let d = make_subdir(&self.root, shard).await?;
            write_file(&d, name, data).await
        };
        match r {
            // Another tab wrote it meanwhile (the same bytes: the key is their hash).
            Err(_) if self.contains(key).await? => Ok(()),
            r => r,
        }
    }

    async fn contains(&mut self, key: &str) -> Result<bool> {
        let Some(fh) = self.handle(key, false).await? else {
            return Ok(false);
        };
        let f = await_promise(fh.get_file()).await?;
        Ok(get(&f, "size")?.as_f64().unwrap_or(0.0) > 0.0)
    }

    async fn delete(&mut self, key: &str) -> Result<()> {
        let (shard, name) = Self::names(key)?;
        let Some(d) = subdir(&self.root, shard, false).await? else {
            return Ok(());
        };
        match await_promise(d.remove_entry(name)).await {
            Ok(_) => Ok(()),
            Err(Error::Io(m)) if m.starts_with("NotFoundError") => Ok(()),
            Err(e) => Err(e),
        }
    }

    /// `chunks`: every chunk (each shard's files).
    async fn list(&mut self, prefix: &str) -> Result<Vec<String>> {
        if prefix != "chunks" {
            return Ok(Vec::new());
        }
        let mut out = Vec::new();
        for shard in entry_names(&self.root).await? {
            let Ok(Some(d)) = subdir(&self.root, &shard, false).await else {
                continue; // not a directory
            };
            for name in entry_names(&d).await? {
                if name.len() == 64 && name.bytes().all(|b| b.is_ascii_hexdigit()) {
                    out.push(format!("chunks/{name}"));
                }
            }
        }
        out.sort();
        Ok(out)
    }
}

/// The names of a directory's entries.
pub(crate) async fn entry_names(d: &FileSystemDirectoryHandle) -> Result<Vec<String>> {
    let keys: AsyncIterator = d.keys().unchecked_into();
    let mut out = Vec::new();
    loop {
        let next: Promise = keys.next().map_err(js_err)?.unchecked_into();
        let r = await_promise(next).await?;
        if Reflect::get(&r, &"done".into())
            .map_err(js_err)?
            .is_truthy()
        {
            break;
        }
        if let Some(name) = Reflect::get(&r, &"value".into())
            .map_err(js_err)?
            .as_string()
        {
            out.push(name);
        }
    }
    Ok(out)
}

/// What [`gc_shared_chunks`] did: pods read, chunks kept and deleted, whether its gate stopped it.
#[derive(Debug, Default, Clone, Copy)]
pub struct SharedGc {
    pub pods: usize,
    pub kept: usize,
    pub deleted: usize,
    pub stopped: bool,
}

/// Chunks swept between two calls of [`gc_shared_chunks`]'s gate.
const SWEEP_BATCH: usize = 64;

/// Deletes the shared snapshot chunks that no pod's snapshot references: reads every pod's
/// index and manifests under `webpod-snapshots/`, then sweeps `webpod-snapshot-chunks/`. Only while
/// nothing adds snapshots (the FS Worker holds the Web Lock `webpod:snapshot-chunks` exclusively):
/// chunks are stored before the index that refers to them. Fails, deleting nothing, when a pod's
/// snapshots cannot be read. `gate` is awaited before each pod and each few chunks, so that the
/// sweep runs when the pod is quiet; it stops the sweep when it resolves to false.
pub async fn gc_shared_chunks(mut gate: impl AsyncFnMut() -> bool) -> Result<SharedGc> {
    let top: FileSystemDirectoryHandle = await_promise(storage()?.get_directory())
        .await?
        .unchecked_into();
    let mut gc = SharedGc::default();
    if subdir(&top, SHARED_CHUNKS_DIR, false).await?.is_none() {
        return Ok(gc);
    }
    let mut live = std::collections::BTreeSet::new();
    if let Some(all) = subdir(&top, SNAPSHOTS_DIR, false).await? {
        for name in entry_names(&all).await? {
            if !gate().await {
                gc.stopped = true;
                return Ok(gc);
            }
            let Ok(Some(dir)) = subdir(&all, &name, false).await else {
                continue; // not a directory
            };
            referenced_chunks(&mut Snapshots::new(OpfsBlobStore::in_dir(dir)), &mut live).await?;
            gc.pods += 1;
        }
    }
    let mut shared = OpfsSharedChunks::open().await?;
    let keys = shared.list("chunks").await?;
    for batch in keys.chunks(SWEEP_BATCH) {
        if !gate().await {
            gc.stopped = true;
            break;
        }
        let (kept, deleted) = sweep_shared(&mut shared, &live, batch).await?;
        gc.kept += kept;
        gc.deleted += deleted;
    }
    Ok(gc)
}

/// A pod's snapshot store in OPFS: its own directory, the origin's shared chunks.
pub type OpfsPodSnapshots = WithSharedChunks<OpfsBlobStore, OpfsSharedChunks>;

/// The pod snapshot store: OPFS, or IndexedDB where OPFS sync handles do not work. A clone is
/// another handle on the same storage.
#[derive(Clone)]
pub enum AnyBlobStore {
    Opfs(OpfsPodSnapshots),
    Idb(super::IdbBlobStore),
}

impl AnyBlobStore {
    /// `webpod-snapshots/<pod>` in OPFS, with the chunks in `webpod-snapshot-chunks`, else
    /// IndexedDB database `webpod-snapshots-<pod>` (chunks and all).
    pub async fn open_snapshots(pod: &str) -> Result<Self> {
        if super::probe_opfs_sync().await {
            Ok(Self::Opfs(WithSharedChunks {
                pod: OpfsBlobStore::open(&format!("{SNAPSHOTS_DIR}/{pod}")).await?,
                shared: OpfsSharedChunks::open().await?,
            }))
        } else {
            Ok(Self::Idb(
                super::IdbBlobStore::open(&format!("webpod-snapshots-{pod}")).await?,
            ))
        }
    }
}

macro_rules! any {
    ($s:expr, $x:ident => $e:expr) => {
        match $s {
            AnyBlobStore::Opfs($x) => $e,
            AnyBlobStore::Idb($x) => $e,
        }
    };
}

impl BlobStore for AnyBlobStore {
    async fn get(&mut self, key: &str) -> Result<Option<Vec<u8>>> {
        any!(self, s => s.get(key).await)
    }
    async fn put(&mut self, key: &str, data: &[u8]) -> Result<()> {
        any!(self, s => s.put(key, data).await)
    }
    async fn contains(&mut self, key: &str) -> Result<bool> {
        any!(self, s => s.contains(key).await)
    }
    async fn delete(&mut self, key: &str) -> Result<()> {
        any!(self, s => s.delete(key).await)
    }
    async fn list(&mut self, prefix: &str) -> Result<Vec<String>> {
        any!(self, s => s.list(prefix).await)
    }
    async fn discard(&mut self, key: &str) -> Result<()> {
        any!(self, s => s.discard(key).await)
    }
    async fn get_many(&mut self, keys: &[String]) -> Result<Vec<Option<Vec<u8>>>> {
        any!(self, s => s.get_many(keys).await)
    }
    async fn get_each(
        &mut self,
        keys: &[String],
        f: &mut dyn FnMut(usize, Option<Vec<u8>>) -> Result<()>,
    ) -> Result<()> {
        any!(self, s => s.get_each(keys, f).await)
    }
}

/// `std::io::Write` into an OPFS file through a sync access handle (exports).
pub struct OpfsWriter {
    h: FileSystemSyncAccessHandle,
    pos: u64,
}

impl OpfsWriter {
    pub async fn create(dir: &FileSystemDirectoryHandle, name: &str) -> Result<Self> {
        let fh = make_file(dir, name).await?;
        let h: FileSystemSyncAccessHandle = await_promise(fh.create_sync_access_handle())
            .await?
            .unchecked_into();
        h.truncate_with_f64(0.0).map_err(js_err)?;
        Ok(Self { h, pos: 0 })
    }

    /// Flushes and closes; returns the file size.
    pub fn finish(self) -> Result<u64> {
        self.h.flush().map_err(js_err)?;
        self.h.close();
        Ok(self.pos)
    }
}

impl io::Write for OpfsWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let o = FileSystemReadWriteOptions::new();
        o.set_at(self.pos as f64);
        let n = self
            .h
            .write_with_u8_array_and_options(buf, &o)
            .map_err(|e| io::Error::other(format!("{e:?}")))? as usize;
        if n == 0 && !buf.is_empty() {
            return Err(io::Error::other("OPFS write made no progress (quota?)"));
        }
        self.pos += n as u64;
        Ok(n)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.h
            .flush()
            .map_err(|e| io::Error::other(format!("{e:?}")))
    }
}

/// `std::io::Read` over a `File`/`Blob` with `FileReaderSync` (workers only; imports).
pub struct BlobReader {
    blob: web_sys::Blob,
    reader: web_sys::FileReaderSync,
    pos: f64,
}

impl BlobReader {
    pub fn new(blob: web_sys::Blob) -> Result<Self> {
        Ok(Self {
            reader: web_sys::FileReaderSync::new().map_err(js_err)?,
            blob,
            pos: 0.0,
        })
    }
}

impl io::Read for BlobReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let end = (self.pos + buf.len() as f64).min(self.blob.size());
        if end <= self.pos {
            return Ok(0);
        }
        let err = |e: wasm_bindgen::JsValue| io::Error::other(format!("{e:?}"));
        let part = self
            .blob
            .slice_with_f64_and_f64(self.pos, end)
            .map_err(err)?;
        let ab = self.reader.read_as_array_buffer(&part).map_err(err)?;
        let a = Uint8Array::new(&ab);
        let n = a.length() as usize;
        a.copy_to(&mut buf[..n]);
        self.pos += n as f64;
        Ok(n)
    }
}
