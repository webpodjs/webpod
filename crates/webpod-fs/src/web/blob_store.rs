use std::io;

use js_sys::{AsyncIterator, Promise, Reflect, Uint8Array};
use wasm_bindgen::JsCast;
use web_sys::{FileSystemDirectoryHandle, FileSystemReadWriteOptions, FileSystemSyncAccessHandle};

use super::chunk_cache::{file, subdir};
use super::js::{await_promise, get, js_err, storage, writable_create, write_whole};
use crate::error::{Error, Result};
use crate::snapshot::BlobStore;

/// A [`BlobStore`] in an OPFS directory: key `a/b/c` is file `c` in subdirectory `a/b`.
/// Writes use sync access handles (dedicated worker), or `createWritable` where WebKit would count
/// a sync-written file as 1 MiB (`writable_create`); reads use `File.arrayBuffer()`.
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
            dir = subdir(&dir, part, true).await?.expect("created");
        }
        Ok(Self { root: dir })
    }

    pub fn root(&self) -> &FileSystemDirectoryHandle {
        &self.root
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

/// Writes `data` as the whole content of `name` in `dir`.
pub(crate) async fn write_file(
    dir: &FileSystemDirectoryHandle,
    name: &str,
    data: &[u8],
) -> Result<()> {
    let fh = file(dir, name, true).await?.expect("created");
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
        let d = self.dir(&parts, true).await?.expect("created");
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

/// The pod snapshot store: OPFS, or IndexedDB where OPFS sync handles do not work.
pub enum AnyBlobStore {
    Opfs(OpfsBlobStore),
    Idb(super::IdbBlobStore),
}

impl AnyBlobStore {
    /// `webpod-snapshots/<pod>` in OPFS, else IndexedDB database `webpod-snapshots-<pod>`.
    pub async fn open_snapshots(pod: &str) -> Result<Self> {
        if super::probe_opfs_sync().await {
            Ok(Self::Opfs(
                OpfsBlobStore::open(&format!("webpod-snapshots/{pod}")).await?,
            ))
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
}

/// `std::io::Write` into an OPFS file through a sync access handle (exports).
pub struct OpfsWriter {
    h: FileSystemSyncAccessHandle,
    pos: u64,
}

impl OpfsWriter {
    pub async fn create(dir: &FileSystemDirectoryHandle, name: &str) -> Result<Self> {
        let fh = file(dir, name, true).await?.expect("created");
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
