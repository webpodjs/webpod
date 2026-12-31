use wasm_bindgen::JsCast;
use web_sys::{
    FileSystemDirectoryHandle, FileSystemFileHandle, FileSystemGetDirectoryOptions,
    FileSystemGetFileOptions, FileSystemReadWriteOptions, FileSystemSyncAccessHandle,
};

use super::js::{
    await_promise, js_err, no_space, note_stalled, origin_full, seconds, sleep_ms, storage,
    storage_stalled, storage_timeout_ms, sync_access_handle, within,
};
use crate::device::{BlockDevice, Geometry, fill_zeroes};
use crate::error::{Error, Result};

/// A block device stored in one OPFS file, accessed through a `FileSystemSyncAccessHandle`.
///
/// Must live in a dedicated worker (the FS Worker), which then owns the handle exclusively.
/// The file grows lazily: reads past its end return zeros, writes extend it.
pub struct OpfsBlockDevice {
    handle: FileSystemSyncAccessHandle,
    geometry: Geometry,
}

impl OpfsBlockDevice {
    /// Opens (creating if needed) the OPFS file at `path` (`/`-separated, relative to the
    /// origin's OPFS root) as a device of `num_blocks` blocks of `block_size` bytes.
    pub async fn open(
        path: &str,
        block_size: u32,
        num_blocks: u64,
        read_only: bool,
    ) -> Result<Self> {
        assert!(
            block_size >= 512 && block_size.is_power_of_two(),
            "bad block size {block_size}"
        );
        let file = file_handle(path, !read_only).await?;
        let handle = sync_access_handle(&file).await?;
        Ok(Self {
            handle,
            geometry: Geometry {
                block_size,
                num_blocks,
                read_only,
            },
        })
    }

    /// Current size of the backing file, in bytes (may be less than the device size).
    pub fn file_size(&self) -> Result<u64> {
        Ok(self.handle.get_size().map_err(js_err)? as u64)
    }

    fn offset(&self, lba: u64) -> f64 {
        (lba * u64::from(self.geometry.block_size)) as f64
    }

    fn read_at(&self, mut at: f64, mut buf: &mut [u8]) -> Result<()> {
        let opts = FileSystemReadWriteOptions::new();
        while !buf.is_empty() {
            opts.set_at(at);
            let n = self
                .handle
                .read_with_u8_array_and_options(buf, &opts)
                .map_err(js_err)? as usize;
            if n == 0 {
                buf.fill(0); // past end of file
                break;
            }
            buf = &mut buf[n..];
            at += n as f64;
        }
        Ok(())
    }

    fn write_at(&self, mut at: f64, mut buf: &[u8]) -> Result<()> {
        let opts = FileSystemReadWriteOptions::new();
        while !buf.is_empty() {
            opts.set_at(at);
            let n = self
                .handle
                .write_with_u8_array_and_options(buf, &opts)
                .map_err(js_err)? as usize;
            if n == 0 {
                return Err(no_space("OPFS write made no progress".into()));
            }
            buf = &buf[n..];
            at += n as f64;
        }
        Ok(())
    }
}

impl Drop for OpfsBlockDevice {
    fn drop(&mut self) {
        let _ = self.handle.flush();
        self.handle.close();
    }
}

/// Checks that OPFS sync access handles actually work by writing and reading back a probe file.
/// Feature detection alone is not enough: WebKit with a temporary profile (and some private
/// modes) exposes `createSyncAccessHandle` but fails every call with `UnknownError`. A probe
/// that does not answer in `storage_timeout_ms` (the site's storage left inconsistent) is
/// false too, and so is every later one at once (`storage_stalled`). A full origin works
/// ([`probe_opfs`]).
pub async fn probe_opfs_sync() -> bool {
    probe_opfs().await != OpfsProbe::No
}

/// What [`probe_opfs`] found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpfsProbe {
    Works,
    /// The origin is full: WebKit refuses a new file's sync access handle there
    /// (`InvalidStateError`), a browser a write past its quota (`QuotaExceededError`). What
    /// the origin has opens and reads (WebKit grants a file that is there its handle): a pod's
    /// stores open from it, not in memory, where a reload on a full origin left `$HOME` empty to
    /// its processes.
    Full,
    No,
}

/// [`probe_opfs_sync`], telling a full origin from storage that does not work.
pub async fn probe_opfs() -> OpfsProbe {
    if !super::js::opfs_sync_supported() || storage_stalled().is_some() {
        return OpfsProbe::No;
    }
    let ms = storage_timeout_ms();
    match within(ms, probe_once()).await {
        Some(p) => p,
        None => {
            note_stalled(&format!(
                "OPFS (a write of {PROBE_PATH}) did not answer in {}",
                seconds(ms)
            ));
            OpfsProbe::No
        }
    }
}

/// [`probe_opfs`] again while it says `No`, every [`REFUSED_RETRY_MS`] ms, [`REFUSED_TRIES`] times at
/// most (until the storage stalls): for a pod whose files are in OPFS, before they are taken for
/// unusable. Safari refuses sync access handles now and then under load, and while the page that
/// held them goes, then grants them (what [`sync_access_handle`] retries for).
pub async fn probe_opfs_again() -> OpfsProbe {
    let mut p = OpfsProbe::No;
    for _ in 0..REFUSED_TRIES {
        if storage_stalled().is_some() {
            break;
        }
        sleep_ms(REFUSED_RETRY_MS).await;
        p = probe_opfs().await;
        if p != OpfsProbe::No {
            break;
        }
    }
    p
}

/// [`probe_opfs_again`]'s tries and their wait (ms), as a tab taking a workspace over waits for the
/// previous holder's handles: 5 s.
pub const REFUSED_TRIES: u32 = 20;
pub const REFUSED_RETRY_MS: u32 = 250;

async fn probe_once() -> OpfsProbe {
    // A file of this probe's own: two contexts probing at once (two tabs of a pod opening at
    // once) would each refuse the other's sync access handle (NoModificationAllowedError), and
    // the one refused took OPFS for unusable.
    let path = format!(
        "{PROBE_PATH}-{:08x}",
        (js_sys::Math::random() * 4_294_967_296.0) as u32
    );
    let attempt = async {
        let file = file_handle(&path, true).await?;
        let h: FileSystemSyncAccessHandle = await_promise(file.create_sync_access_handle())
            .await?
            .unchecked_into();
        let res = (|| {
            let o = FileSystemReadWriteOptions::new();
            o.set_at(0.0);
            h.write_with_u8_array_and_options(&[0x5a], &o)?;
            let mut b = [0u8; 1];
            h.read_with_u8_array_and_options(&mut b, &o)?;
            h.truncate_with_f64(0.0)?;
            Ok(b[0] == 0x5a)
        })()
        .map_err(js_err);
        h.close();
        res
    };
    let found = match attempt.await {
        Ok(true) => OpfsProbe::Works,
        Ok(false) => OpfsProbe::No,
        Err(Error::NoSpace(_)) => OpfsProbe::Full,
        Err(Error::Io(m)) if m.starts_with("InvalidStateError") && origin_full().await => {
            OpfsProbe::Full
        }
        Err(_) => OpfsProbe::No,
    };
    if let Ok(root) = storage() {
        if let Ok(root) = await_promise(root.get_directory()).await {
            let root: FileSystemDirectoryHandle = root.unchecked_into();
            let _ = await_promise(root.remove_entry(&path)).await;
        }
    }
    found
}

const PROBE_PATH: &str = "webpod-opfs-probe";

async fn file_handle(path: &str, create: bool) -> Result<FileSystemFileHandle> {
    let mut dir: FileSystemDirectoryHandle = await_promise(storage()?.get_directory())
        .await?
        .unchecked_into();
    let mut parts: Vec<&str> = path.split('/').filter(|p| !p.is_empty()).collect();
    let name = parts
        .pop()
        .ok_or_else(|| Error::Io(format!("bad OPFS path {path:?}")))?;
    for part in parts {
        let o = FileSystemGetDirectoryOptions::new();
        o.set_create(create);
        dir = await_promise(dir.get_directory_handle_with_options(part, &o))
            .await?
            .unchecked_into();
    }
    let o = FileSystemGetFileOptions::new();
    o.set_create(create);
    Ok(await_promise(dir.get_file_handle_with_options(name, &o))
        .await?
        .unchecked_into())
}

impl BlockDevice for OpfsBlockDevice {
    fn geometry(&self) -> Geometry {
        self.geometry
    }

    async fn read(&mut self, lba: u64, buf: &mut [u8]) -> Result<()> {
        self.geometry.check(lba, buf.len())?;
        self.read_at(self.offset(lba), buf)
    }

    async fn write(&mut self, lba: u64, buf: &[u8]) -> Result<()> {
        if self.geometry.read_only {
            return Err(Error::ReadOnly);
        }
        self.geometry.check(lba, buf.len())?;
        self.write_at(self.offset(lba), buf)
    }

    // read_vectored / write_vectored deliberately use the default copy-and-merge: each
    // SyncAccessHandle call costs ~0.5 ms in Chromium, so one large call plus a memcpy beats one
    // call per buffer by >10x (bench/opfs: 1024 x 4 KiB, 510 ms per-buffer vs 44 ms merged).

    async fn flush(&mut self) -> Result<()> {
        self.handle.flush().map_err(js_err)
    }

    /// OPFS cannot punch holes: a discard reaching the end of the file truncates it, any
    /// other discard is a no-op (contents become unspecified, which the contract allows).
    async fn discard(&mut self, lba: u64, blocks: u64) -> Result<()> {
        if self.geometry.read_only {
            return Err(Error::ReadOnly);
        }
        let bs = u64::from(self.geometry.block_size);
        self.geometry.check(lba, 0)?;
        let end = lba
            .checked_add(blocks)
            .filter(|&e| e <= self.geometry.num_blocks);
        let Some(end) = end else {
            return Err(Error::OutOfRange {
                lba,
                blocks,
                num_blocks: self.geometry.num_blocks,
            });
        };
        let size = self.file_size()?;
        if end * bs >= size && lba * bs < size {
            self.handle
                .truncate_with_f64((lba * bs) as f64)
                .map_err(js_err)?;
        }
        Ok(())
    }

    /// The file reads as zeros past its end: a range reaching the end truncates the file, any
    /// other range is overwritten with zeros.
    async fn write_zeroes(&mut self, lba: u64, blocks: u64) -> Result<()> {
        if self.geometry.read_only {
            return Err(Error::ReadOnly);
        }
        let bs = u64::from(self.geometry.block_size);
        let end = lba
            .checked_add(blocks)
            .filter(|&e| e <= self.geometry.num_blocks)
            .ok_or(Error::OutOfRange {
                lba,
                blocks,
                num_blocks: self.geometry.num_blocks,
            })?;
        let size = self.file_size()?;
        if lba * bs >= size {
            return Ok(());
        }
        if end * bs >= size {
            return self
                .handle
                .truncate_with_f64((lba * bs) as f64)
                .map_err(js_err);
        }
        fill_zeroes(self, lba, blocks).await
    }
}
