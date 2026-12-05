use js_sys::{Function, Promise, Uint8Array};
use wasm_bindgen::JsCast;
use web_sys::{
    FileSystemDirectoryHandle, FileSystemFileHandle, FileSystemGetDirectoryOptions,
    FileSystemGetFileOptions, FileSystemReadWriteOptions, FileSystemSyncAccessHandle,
};

use super::js::{
    await_promise, get, js_err, no_space_if_full, storage, writable_create, write_whole,
};
use super::room;
use crate::error::{Error, Result};
use crate::image::{ChunkCache, Hash};

/// Content-addressed chunk store in OPFS: one file per chunk at `<root>/<hh>/<hash hex>`.
/// Shared by every image of the origin, so identical chunks are stored once. Writes need a
/// dedicated worker (sync access handles); entries are verified by the reader
/// ([`crate::image::LazyImage`] rehashes), so a torn write is just a cache miss. It gives way to
/// the pods' files when the origin is full ([`room`]).
pub struct OpfsChunkCache {
    root: FileSystemDirectoryHandle,
}

impl OpfsChunkCache {
    /// Opens (creating) the cache directory `dir` at the OPFS root.
    pub async fn open(dir: &str) -> Result<Self> {
        let top: FileSystemDirectoryHandle = await_promise(storage()?.get_directory())
            .await?
            .unchecked_into();
        let root = make_subdir(&top, dir).await?;
        room::register_cache(&root);
        Ok(Self { root })
    }

    fn names(hash: &Hash) -> (String, String) {
        let hex: String = hash.iter().map(|b| format!("{b:02x}")).collect();
        (hex[..2].to_string(), hex)
    }
}

/// The directory `name` in `dir`, `None` when it does not exist and `create` is false. With `create` it is made
/// if missing, and failing to is an error, not its absence: a full disk refuses a new entry with NotFoundError
/// (Chromium); ENOSPC when the origin is full.
pub(crate) async fn subdir(
    dir: &FileSystemDirectoryHandle,
    name: &str,
    create: bool,
) -> Result<Option<FileSystemDirectoryHandle>> {
    let o = FileSystemGetDirectoryOptions::new();
    o.set_create(create);
    match await_promise(dir.get_directory_handle_with_options(name, &o)).await {
        Ok(h) => Ok(Some(h.unchecked_into())),
        Err(e) if create => Err(not_made(name, e).await),
        Err(Error::Io(m)) if m.starts_with("NotFoundError") => Ok(None),
        Err(e) => Err(e),
    }
}

/// The file `name` in `dir`, as [`subdir`].
pub(crate) async fn file(
    dir: &FileSystemDirectoryHandle,
    name: &str,
    create: bool,
) -> Result<Option<FileSystemFileHandle>> {
    let o = FileSystemGetFileOptions::new();
    o.set_create(create);
    match await_promise(dir.get_file_handle_with_options(name, &o)).await {
        Ok(h) => Ok(Some(h.unchecked_into())),
        Err(e) if create => Err(not_made(name, e).await),
        Err(Error::Io(m)) if m.starts_with("NotFoundError") => Ok(None),
        Err(e) => Err(e),
    }
}

/// The directory `name` in `dir`, made if missing ([`subdir`] with `create`).
pub(crate) async fn make_subdir(
    dir: &FileSystemDirectoryHandle,
    name: &str,
) -> Result<FileSystemDirectoryHandle> {
    made(subdir(dir, name, true).await?, name)
}

/// The file `name` in `dir`, made if missing ([`file`] with `create`).
pub(crate) async fn make_file(
    dir: &FileSystemDirectoryHandle,
    name: &str,
) -> Result<FileSystemFileHandle> {
    made(file(dir, name, true).await?, name)
}

/// What a call that makes `name` if missing returned: always there (it fails otherwise), but an error, not a
/// panic, should it not be.
pub(crate) fn made<T>(v: Option<T>, name: &str) -> Result<T> {
    v.ok_or_else(|| Error::Io(format!("{name}: not made")))
}

/// Why `name` could not be made: ENOSPC when the origin is full.
async fn not_made(name: &str, e: Error) -> Error {
    match no_space_if_full(e).await {
        Error::Io(m) => Error::Io(format!("making {name}: {m}")),
        Error::NoSpace(m) => Error::NoSpace(format!("making {name}: {m}")),
        e => e,
    }
}

impl ChunkCache for OpfsChunkCache {
    async fn get(&mut self, hash: &Hash) -> Result<Option<Vec<u8>>> {
        let (shard, name) = Self::names(hash);
        let Some(dir) = subdir(&self.root, &shard, false).await? else {
            return Ok(None);
        };
        let Some(fh) = file(&dir, &name, false).await? else {
            return Ok(None);
        };
        // File.arrayBuffer(): no exclusive handle needed, works in any context.
        let f = await_promise(fh.get_file()).await?;
        let ab: Function = get(&f, "arrayBuffer")?.unchecked_into();
        let p: Promise = ab.call0(&f).map_err(js_err)?.unchecked_into();
        let data = Uint8Array::new(&await_promise(p).await?).to_vec();
        room::touched(hash);
        Ok(Some(data))
    }

    /// A chunk it cannot keep (a full disk or origin) is an error, which the image ignores: the cache only saves a
    /// download.
    async fn put(&mut self, hash: &Hash, data: &[u8]) -> Result<()> {
        // Not while the pods' files need the room (served all the same, from memory or the network).
        if !room::caching().await {
            return Ok(());
        }
        room::touched(hash);
        let (shard, name) = Self::names(hash);
        let dir = make_subdir(&self.root, &shard).await?;
        let fh = make_file(&dir, &name).await?;
        // WebKit counts a chunk written through a sync access handle as 1 MiB (writable_create).
        if writable_create() {
            return write_whole(&fh, data).await;
        }
        let h: FileSystemSyncAccessHandle = await_promise(fh.create_sync_access_handle())
            .await?
            .unchecked_into();
        let res = (|| {
            h.truncate_with_f64(0.0)?;
            let o = FileSystemReadWriteOptions::new();
            o.set_at(0.0);
            let n = h.write_with_u8_array_and_options(data, &o)? as usize;
            h.flush()?;
            Ok(n)
        })()
        .map_err(js_err);
        h.close();
        match res? {
            n if n == data.len() => Ok(()),
            n => Err(Error::Io(format!(
                "chunk cache: short write {n}/{}",
                data.len()
            ))),
        }
    }
}
