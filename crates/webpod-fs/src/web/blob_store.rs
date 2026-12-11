use std::cell::RefCell;
use std::collections::HashMap;
use std::io;
use std::rc::Rc;

use js_sys::{AsyncIterator, Promise, Reflect, Uint8Array};
use wasm_bindgen::{JsCast, JsValue};
use web_sys::{FileSystemDirectoryHandle, FileSystemReadWriteOptions, FileSystemSyncAccessHandle};

use super::chunk_cache::{file, made, make_file, make_subdir, subdir};
use super::idb::idb_exists;
use super::js::{
    await_promise, get, js_err, large_quota, room_for, storage, storage_stalled, writable_create,
    write_blob, write_blob_header_last, write_whole,
};
use super::opfs::{OpfsProbe, REFUSED_RETRY_MS, REFUSED_TRIES, probe_opfs_again};
use crate::error::{Error, Result};
use crate::image::Manifest;
use crate::snapshot::{
    BlobStore, MemoryBlobStore, ReadRange, Snapshots, WithSharedChunks, join_all, ram_pack_chunks,
    ram_pack_head_len, ram_pack_header, ram_pack_index, ram_pack_key, referenced_chunks,
    sweep_shared,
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
        nonempty(&fh).await
    }

    /// The lookups at once, each directory looked up once (a pod's own `chunks/`, absent in a pod of 0.3 on).
    async fn contains_many(&mut self, keys: &[String]) -> Result<Vec<bool>> {
        let split_keys = keys.iter().map(|k| split(k)).collect::<Result<Vec<_>>>()?;
        let parents: Vec<&[&str]> = split_keys
            .iter()
            .map(|(p, _)| &p[..])
            .collect::<std::collections::BTreeSet<_>>()
            .into_iter()
            .collect();
        let found = join_all(parents.iter().map(|p| self.dir(p, false)).collect()).await;
        let mut dirs = std::collections::BTreeMap::new();
        for (p, d) in parents.into_iter().zip(found) {
            dirs.insert(p, d?);
        }
        let dirs = &dirs;
        let looks = split_keys
            .iter()
            .map(|(parts, name)| async move {
                match &dirs[&parts[..]] {
                    Some(d) => match file(d, name, false).await? {
                        Some(fh) => nonempty(&fh).await,
                        None => Ok(false),
                    },
                    None => Ok(false),
                }
            })
            .collect();
        join_all(looks).await.into_iter().collect()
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
/// A store's snapshot index, there once it has a snapshot (`snapshot::index`).
const INDEX_KEY: &str = "index";

/// Whether OPFS holds snapshots of `pod`: its index in `webpod-snapshots/<pod>/`. A listing, which
/// needs no sync access handle; false when OPFS cannot be read at all.
async fn opfs_snapshots(pod: &str) -> bool {
    let found = async {
        let root: FileSystemDirectoryHandle = await_promise(storage()?.get_directory())
            .await?
            .unchecked_into();
        let Some(top) = subdir(&root, SNAPSHOTS_DIR, false).await? else {
            return Ok(false);
        };
        let Some(dir) = subdir(&top, pod, false).await? else {
            return Ok(false);
        };
        Ok::<bool, Error>(file(&dir, INDEX_KEY, false).await?.is_some())
    };
    found.await.unwrap_or(false)
}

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
        if key.starts_with("packs/") {
            return self.pack_handle(key, create).await;
        }
        let (shard, name) = Self::names(key)?;
        let Some(d) = subdir(&self.root, shard, create).await? else {
            return Ok(None);
        };
        file(&d, name, create).await
    }

    /// The file name of a RAM pack's key, `packs/<manifest id>` (`webpod-snapshot-chunks/packs/`).
    fn pack_name(key: &str) -> Result<&str> {
        key.strip_prefix("packs/")
            .filter(|h| h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit()))
            .ok_or_else(|| Error::Io(format!("bad pack key {key:?}")))
    }

    async fn pack_handle(
        &self,
        key: &str,
        create: bool,
    ) -> Result<Option<web_sys::FileSystemFileHandle>> {
        let name = Self::pack_name(key)?;
        let Some(d) = subdir(&self.root, PACKS_DIR, create).await? else {
            return Ok(None);
        };
        file(&d, name, create).await
    }

    /// Whether `fh` is `m`'s pack whole: its header and index (written last) are there and
    /// `m`'s, every chunk within the file.
    async fn pack_complete(fh: &web_sys::FileSystemFileHandle, m: &Manifest) -> Result<bool> {
        let f: web_sys::File = await_promise(fh.get_file()).await?.unchecked_into();
        let size = f.size() as u64;
        let head = ram_pack_head_len(m) as u64;
        if size < head {
            return Ok(false);
        }
        let part = f.slice_with_f64_and_f64(0.0, head as f64).map_err(js_err)?;
        let ab: js_sys::Function = get(&part, "arrayBuffer")?.unchecked_into();
        let p: Promise = ab.call0(&part).map_err(js_err)?.unchecked_into();
        let bytes = Uint8Array::new(&await_promise(p).await?).to_vec();
        let read = |o: u64, n: usize| {
            let o = usize::try_from(o).ok()?;
            bytes.get(o..o.checked_add(n)?).map(<[u8]>::to_vec)
        };
        Ok(ram_pack_index(&read, size, m).is_some())
    }
}

/// The directory of the RAM packs in [`OpfsSharedChunks`]'s, beside the chunks' shards.
const PACKS_DIR: &str = "packs";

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

/// Whether a file has bytes: an empty one is a write cut short (the page closed between creating it and writing).
async fn nonempty(fh: &web_sys::FileSystemFileHandle) -> Result<bool> {
    let f = await_promise(fh.get_file()).await?;
    Ok(get(&f, "size")?.as_f64().unwrap_or(0.0) > 0.0)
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

    /// The file read whole as the browser's ArrayBuffer, its ranges copied out as `f` asks (a
    /// RAM pack's chunks one at a time: no copy of it all in wasm memory).
    async fn with_blob(
        &mut self,
        key: &str,
        f: &mut dyn FnMut(u64, ReadRange<'_>) -> Result<()>,
    ) -> Result<bool> {
        let Some(fh) = self.handle(key, false).await? else {
            return Ok(false);
        };
        let Some(b) = read_nonempty_js(&fh).await? else {
            return Ok(false);
        };
        let a = Uint8Array::new(&b);
        let size = u64::from(a.length());
        f(size, &|o, n| {
            let end = o.checked_add(n as u64).filter(|&e| e <= size)?;
            Some(a.subarray(o as u32, end as u32).to_vec())
        })?;
        Ok(true)
    }

    /// From the chunks' files as they are, one Blob of them after the header and index, which the
    /// browser copies into the pack (nothing of them in wasm memory): one stream's writes
    /// (`createWritable`, a swap file, in place at `close`) where chunks are written so, else one
    /// sync access handle's, the header last (a pack cut short has none, and is read past). Not
    /// when the origin has no room for it; one already whole is kept.
    async fn put_ram_pack(&mut self, m: &Manifest) -> Result<bool> {
        let key = ram_pack_key(m);
        if let Some(fh) = self.pack_handle(&key, false).await?
            && Self::pack_complete(&fh, m).await?
        {
            return Ok(true);
        }
        let chunks = ram_pack_chunks(m);
        let (mut files, mut sizes) = (
            Vec::with_capacity(chunks.len()),
            Vec::with_capacity(chunks.len()),
        );
        for (h, _) in &chunks {
            let Some(fh) = self.handle(&crate::snapshot::chunk_key(h), false).await? else {
                return Ok(false);
            };
            let f: web_sys::File = await_promise(fh.get_file()).await?.unchecked_into();
            if f.size() == 0.0 {
                return Ok(false);
            }
            sizes.push((*h, f.size() as u32));
            files.push(f);
        }
        let head = ram_pack_header(m, &sizes);
        let total = head.len() as u64 + sizes.iter().map(|(_, n)| u64::from(*n)).sum::<u64>();
        if !room_for(total).await {
            return Ok(false);
        }
        let parts = js_sys::Array::new();
        parts.push(&Uint8Array::from(&head[..]));
        for f in &files {
            parts.push(f);
        }
        let blob = web_sys::Blob::new_with_blob_sequence(&parts).map_err(js_err)?;
        let dir = make_subdir(&self.root, PACKS_DIR).await?;
        let fh = make_file(&dir, Self::pack_name(&key)?).await?;
        if !large_quota() && get(&fh, "createWritable").is_ok_and(|f| f.is_function()) {
            write_blob(&fh, &blob).await?;
        } else {
            write_blob_header_last(&fh, &blob, head.len()).await?;
        }
        Ok(true)
    }

    async fn put(&mut self, key: &str, data: &[u8]) -> Result<()> {
        let fh = made(self.handle(key, true).await?, key)?;
        let atomic = !large_quota() && get(&fh, "createWritable").is_ok_and(|f| f.is_function());
        let r = if atomic {
            write_whole(&fh, data).await
        } else {
            let (dir, name) = match key.strip_prefix("packs/") {
                Some(_) => (PACKS_DIR, Self::pack_name(key)?),
                None => Self::names(key)?,
            };
            let d = make_subdir(&self.root, dir).await?;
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
        nonempty(&fh).await
    }

    /// The lookups at once, each shard's directory looked up once (a boot snapshot's RAM is hundreds of chunks, more
    /// than a thousand of 64 KiB: one at a time, a first boot's 1,470 took 0.45 s).
    async fn contains_many(&mut self, keys: &[String]) -> Result<Vec<bool>> {
        let shards: Vec<&str> = keys
            .iter()
            .filter_map(|k| Self::names(k).ok().map(|(s, _)| s))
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
        let (this, dirs) = (&*self, &dirs);
        let looks = keys
            .iter()
            .map(|k| async move {
                let fh = match Self::names(k) {
                    Ok((shard, name)) => match &dirs[shard] {
                        Some(d) => file(d, name, false).await?,
                        None => None,
                    },
                    // (a RAM pack's key)
                    Err(_) => this.handle(k, false).await?,
                };
                match fh {
                    Some(fh) => nonempty(&fh).await,
                    None => Ok(false),
                }
            })
            .collect();
        join_all(looks).await.into_iter().collect()
    }

    async fn delete(&mut self, key: &str) -> Result<()> {
        let (dir, name) = match key.strip_prefix("packs/") {
            Some(_) => (PACKS_DIR, Self::pack_name(key)?),
            None => Self::names(key)?,
        };
        let Some(d) = subdir(&self.root, dir, false).await? else {
            return Ok(());
        };
        match await_promise(d.remove_entry(name)).await {
            Ok(_) => Ok(()),
            Err(Error::Io(m)) if m.starts_with("NotFoundError") => Ok(()),
            Err(e) => Err(e),
        }
    }

    /// `chunks`: every chunk (each shard's files); `packs`: every RAM pack.
    async fn list(&mut self, prefix: &str) -> Result<Vec<String>> {
        if prefix == "packs" {
            let Some(d) = subdir(&self.root, PACKS_DIR, false).await? else {
                return Ok(Vec::new());
            };
            let mut out: Vec<String> = entry_names(&d)
                .await?
                .into_iter()
                .filter(|n| Self::pack_name(&format!("packs/{n}")).is_ok())
                .map(|n| format!("packs/{n}"))
                .collect();
            out.sort();
            return Ok(out);
        }
        if prefix != "chunks" {
            return Ok(Vec::new());
        }
        let mut out = Vec::new();
        // (a shard is two hex digits: not the packs' directory)
        for shard in entry_names(&self.root)
            .await?
            .into_iter()
            .filter(|s| s.len() == 2)
        {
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
    // (the RAM packs with the chunks: one whose RAM no snapshot has goes)
    let mut keys = shared.list("packs").await?;
    keys.extend(shared.list("chunks").await?);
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

/// A blob store in memory, shared by its clones: an ephemeral pod's snapshot store.
#[derive(Clone, Default)]
pub struct SharedMemoryStore(Rc<RefCell<MemoryBlobStore>>);

impl BlobStore for SharedMemoryStore {
    async fn get(&mut self, key: &str) -> Result<Option<Vec<u8>>> {
        Ok(self.0.borrow().blobs.get(key).cloned())
    }
    async fn put(&mut self, key: &str, data: &[u8]) -> Result<()> {
        self.0
            .borrow_mut()
            .blobs
            .insert(key.to_string(), data.to_vec());
        Ok(())
    }
    async fn contains(&mut self, key: &str) -> Result<bool> {
        Ok(self.0.borrow().blobs.contains_key(key))
    }
    async fn delete(&mut self, key: &str) -> Result<()> {
        self.0.borrow_mut().blobs.remove(key);
        Ok(())
    }
    async fn list(&mut self, prefix: &str) -> Result<Vec<String>> {
        let p = format!("{prefix}/");
        Ok(self
            .0
            .borrow()
            .blobs
            .keys()
            .filter(|k| k.starts_with(&p) && !k[p.len()..].contains('/'))
            .cloned()
            .collect())
    }
}

thread_local! {
    /// The ephemeral pods' snapshot stores, by pod id (`AnyBlobStore::open_ephemeral`).
    static EPHEMERAL: RefCell<HashMap<String, AnyBlobStore>> = RefCell::new(HashMap::new());
}

/// The pod snapshot store: OPFS, or IndexedDB where OPFS sync handles do not work; an ephemeral
/// pod's in memory. A clone is another handle on the same storage.
#[derive(Clone)]
pub enum AnyBlobStore {
    Opfs(OpfsPodSnapshots),
    Idb(super::IdbBlobStore),
    /// An ephemeral pod's: the index and manifests in memory, the chunks in the origin's shared
    /// store (content addressed: another pod of the image downloads less).
    Ephemeral(WithSharedChunks<SharedMemoryStore, OpfsSharedChunks>),
    /// An ephemeral pod's that writes nothing to the origin's storage (or without OPFS): all of it
    /// in memory.
    Memory(SharedMemoryStore),
}

impl AnyBlobStore {
    /// Makes `pod`'s snapshot store an ephemeral one, which every later open of it gets: in memory,
    /// with the chunks in the origin's shared store when `shared` (and OPFS works).
    pub async fn open_ephemeral(pod: &str, shared: bool) -> Result<Self> {
        let store = if shared && super::probe_opfs_sync().await {
            Self::Ephemeral(WithSharedChunks {
                pod: SharedMemoryStore::default(),
                shared: OpfsSharedChunks::open().await?,
            })
        } else {
            Self::Memory(SharedMemoryStore::default())
        };
        EPHEMERAL.with(|e| e.borrow_mut().insert(pod.to_string(), store.clone()));
        Ok(store)
    }

    /// `webpod-snapshots/<pod>` in OPFS, with the chunks in `webpod-snapshot-chunks`, else
    /// IndexedDB database `webpod-snapshots-<pod>` (chunks and all); an ephemeral pod's
    /// (`open_ephemeral`) in memory. Where the pod's snapshots are, they are opened: OPFS refused
    /// while it holds them is probed again, then an error, not an empty store in IndexedDB; and
    /// with OPFS working, those IndexedDB holds (a boot where OPFS failed) and OPFS not.
    pub async fn open_snapshots(pod: &str) -> Result<Self> {
        if let Some(store) = EPHEMERAL.with(|e| e.borrow().get(pod).cloned()) {
            return Ok(store);
        }
        let idb_name = format!("webpod-snapshots-{pod}");
        let mut sync = super::probe_opfs_sync().await;
        // (storage that stalled is asked nothing more: the store in IndexedDB, as before)
        let in_opfs = storage_stalled().is_none() && opfs_snapshots(pod).await;
        if !sync && in_opfs && storage_stalled().is_none() {
            sync = probe_opfs_again().await != OpfsProbe::No;
            if !sync && storage_stalled().is_none() {
                return Err(Error::Io(format!(
                    "pod {pod:?}: its snapshots are in OPFS, which refused its sync access handles for {} s: not opened, and nothing in them changed",
                    REFUSED_TRIES * REFUSED_RETRY_MS / 1000
                )));
            }
        }
        if sync && !in_opfs && idb_exists(&idb_name).await.unwrap_or(false) {
            let mut s = super::IdbBlobStore::open(&idb_name).await?;
            if s.contains(INDEX_KEY).await? {
                return Ok(Self::Idb(s));
            }
        }
        if sync {
            Ok(Self::Opfs(WithSharedChunks {
                pod: OpfsBlobStore::open(&format!("{SNAPSHOTS_DIR}/{pod}")).await?,
                shared: OpfsSharedChunks::open().await?,
            }))
        } else {
            Ok(Self::Idb(super::IdbBlobStore::open(&idb_name).await?))
        }
    }
}

macro_rules! any {
    ($s:expr, $x:ident => $e:expr) => {
        match $s {
            AnyBlobStore::Opfs($x) => $e,
            AnyBlobStore::Idb($x) => $e,
            AnyBlobStore::Ephemeral($x) => $e,
            AnyBlobStore::Memory($x) => $e,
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
    async fn contains_many(&mut self, keys: &[String]) -> Result<Vec<bool>> {
        any!(self, s => s.contains_many(keys).await)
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
    async fn with_blob(
        &mut self,
        key: &str,
        f: &mut dyn FnMut(u64, ReadRange<'_>) -> Result<()>,
    ) -> Result<bool> {
        any!(self, s => s.with_blob(key, f).await)
    }
    /// OPFS's; IndexedDB (where OPFS's sync access handles do not work) and an ephemeral pod keep
    /// none.
    async fn put_ram_pack(&mut self, m: &Manifest) -> Result<bool> {
        match self {
            AnyBlobStore::Opfs(s) => s.put_ram_pack(m).await,
            AnyBlobStore::Idb(_) | AnyBlobStore::Ephemeral(_) | AnyBlobStore::Memory(_) => {
                Ok(false)
            }
        }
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
