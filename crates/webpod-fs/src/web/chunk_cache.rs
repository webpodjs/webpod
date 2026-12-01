use js_sys::{Function, Promise, Uint8Array};
use wasm_bindgen::JsCast;
use web_sys::{
    FileSystemDirectoryHandle, FileSystemFileHandle, FileSystemGetDirectoryOptions,
    FileSystemGetFileOptions, FileSystemReadWriteOptions, FileSystemSyncAccessHandle,
};

use super::js::{await_promise, get, js_err, storage, writable_create, write_whole};
use crate::error::{Error, Result};
use crate::image::{ChunkCache, Hash};

/// Content-addressed chunk store in OPFS: one file per chunk at `<root>/<hh>/<hash hex>`.
/// Shared by every image of the origin, so identical chunks are stored once. Writes need a
/// dedicated worker (sync access handles); entries are verified by the reader
/// ([`crate::image::LazyImage`] rehashes), so a torn write is just a cache miss.
pub struct OpfsChunkCache {
    root: FileSystemDirectoryHandle,
}

impl OpfsChunkCache {
    /// Opens (creating) the cache directory `dir` at the OPFS root.
    pub async fn open(dir: &str) -> Result<Self> {
        let top: FileSystemDirectoryHandle = await_promise(storage()?.get_directory())
            .await?
            .unchecked_into();
        Ok(Self {
            root: subdir(&top, dir, true).await?.expect("created"),
        })
    }

    fn names(hash: &Hash) -> (String, String) {
        let hex: String = hash.iter().map(|b| format!("{b:02x}")).collect();
        (hex[..2].to_string(), hex)
    }
}

/// Returns `None` if the entry does not exist and `create` is false.
pub(crate) async fn subdir(
    dir: &FileSystemDirectoryHandle,
    name: &str,
    create: bool,
) -> Result<Option<FileSystemDirectoryHandle>> {
    let o = FileSystemGetDirectoryOptions::new();
    o.set_create(create);
    match await_promise(dir.get_directory_handle_with_options(name, &o)).await {
        Ok(h) => Ok(Some(h.unchecked_into())),
        Err(Error::Io(m)) if m.starts_with("NotFoundError") => Ok(None),
        Err(e) => Err(e),
    }
}

pub(crate) async fn file(
    dir: &FileSystemDirectoryHandle,
    name: &str,
    create: bool,
) -> Result<Option<FileSystemFileHandle>> {
    let o = FileSystemGetFileOptions::new();
    o.set_create(create);
    match await_promise(dir.get_file_handle_with_options(name, &o)).await {
        Ok(h) => Ok(Some(h.unchecked_into())),
        Err(Error::Io(m)) if m.starts_with("NotFoundError") => Ok(None),
        Err(e) => Err(e),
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
        Ok(Some(Uint8Array::new(&await_promise(p).await?).to_vec()))
    }

    async fn put(&mut self, hash: &Hash, data: &[u8]) -> Result<()> {
        let (shard, name) = Self::names(hash);
        let dir = subdir(&self.root, &shard, true).await?.expect("created");
        let fh = file(&dir, &name, true).await?.expect("created");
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
