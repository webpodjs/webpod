use std::future::Future;
use std::pin::pin;
use std::task::Poll;

use crate::device::{BlockDevice, Geometry};
use crate::error::{Error, Result};
use crate::image::{ChunkCache, Hash, LazyImage, Manifest, NoCache};
use crate::memory::MemoryBlockDevice;

use js_sys::{AsyncIterator, Promise, Reflect};
use wasm_bindgen::JsCast;

use super::chunk_cache::{file, subdir};
use super::idb::idb_exists;
use super::js::{await_promise, js_err, sleep_ms, storage, storage_stalled};
use super::opfs::{OpfsProbe, REFUSED_RETRY_MS, REFUSED_TRIES, probe_opfs_again};
use super::{
    DATA_CHUNK, IdbBlockDevice, ImageFetcher, OpfsBlockDevice, OpfsChunkCache, OpfsChunkedDevice,
    VolumeLock, fetch_bytes, probe_opfs_sync,
};

/// Whether the pod has a data disk in the single-file layout (kept as it is).
async fn legacy_data_file(spec: &VolumeSpec) -> bool {
    let probe = async {
        let root: web_sys::FileSystemDirectoryHandle =
            wasm_bindgen::JsCast::unchecked_into(await_promise(storage()?.get_directory()).await?);
        let Some(pods) = subdir(&root, "webpod-pods", false).await? else {
            return Ok(false);
        };
        let Some(pod) = subdir(&pods, &spec.pod_id, false).await? else {
            return Ok(false);
        };
        Ok::<bool, Error>(file(&pod, "data.img", false).await?.is_some())
    };
    probe.await.unwrap_or(false)
}

/// Whether OPFS holds the pod's data disk: a chunk in its directory, or the single file of pods
/// made before chunked disks. A listing, which needs no sync access handle; false when OPFS cannot
/// be read at all.
async fn opfs_data_disk(spec: &VolumeSpec) -> bool {
    let found = async {
        let root: web_sys::FileSystemDirectoryHandle = await_promise(storage()?.get_directory())
            .await?
            .unchecked_into();
        let Some(pods) = subdir(&root, "webpod-pods", false).await? else {
            return Ok(false);
        };
        let Some(pod) = subdir(&pods, &spec.pod_id, false).await? else {
            return Ok(false);
        };
        if file(&pod, "data.img", false).await?.is_some() {
            return Ok(true);
        }
        let Some(data) = subdir(&pod, "data", false).await? else {
            return Ok(false);
        };
        let keys: AsyncIterator = data.keys().unchecked_into();
        let next: Promise = keys.next().map_err(js_err)?.unchecked_into();
        let r = await_promise(next).await?;
        Ok::<bool, Error>(
            !Reflect::get(&r, &"done".into())
                .map_err(js_err)?
                .is_truthy(),
        )
    };
    found.await.unwrap_or(false)
}

/// Block size of the writable data volume.
const DATA_BLOCK: u32 = 4096;
/// Chunk size of the IndexedDB fallback.
const IDB_CHUNK: u32 = 64 * 1024;
/// OPFS directory shared by all images for cached chunks.
pub const CHUNK_CACHE_DIR: &str = "webpod-chunks";

/// How long an open waits for the pod's lock that another page holds before the conflict
/// (`OnConflict`): that page may be letting go of it.
const HELD_WAIT_MS: u32 = 3000;

/// What to do when another tab or worker already has the pod's volumes open (FS-050).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OnConflict {
    /// Fail with an error the SDK reports to the user.
    Fail,
    /// Open with an in-memory data volume: the pod runs, but its writes are discarded.
    Ephemeral,
}

/// Where the writable data volume lives.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DataBackend {
    /// OPFS if synchronous access handles are available, else IndexedDB.
    Auto,
    Opfs,
    Idb,
    /// RAM only; nothing persists.
    Memory,
}

/// Storage of one pod: a read-only base image plus a persistent writable volume.
///
/// The guest sees two virtio-blk disks (see `docs/design/storage.md`): `root` (serial
/// `webpod-root`, EROFS, read-only) and `data` (serial `webpod-data`, ext4, formatted by the
/// guest on first boot), combined by overlayfs as the root filesystem.
#[derive(Debug, Clone)]
pub struct VolumeSpec {
    /// Pod id: names the data volume and its lock. Pods with the same id share state.
    pub pod_id: String,
    /// URL of the base image blob; its manifest is at `manifest_url`.
    pub image_url: String,
    pub manifest_url: String,
    /// The image's packed form (`.wpz`), read instead of the blob when it is there.
    pub packed_url: Option<String>,
    /// Size of the data volume in bytes (rounded down to 4 KiB). Space is used lazily.
    pub data_size: u64,
    pub data_backend: DataBackend,
    pub on_conflict: OnConflict,
    /// In-memory LRU of base image chunks.
    pub memory_chunks: usize,
    /// The image's chunks kept in the origin's chunk cache (OPFS); false: in memory only (an
    /// ephemeral pod that writes nothing to the origin's storage).
    pub chunk_cache: bool,
}

impl VolumeSpec {
    pub fn new(pod_id: impl Into<String>, image_url: impl Into<String>, data_size: u64) -> Self {
        let image_url = image_url.into();
        Self {
            pod_id: pod_id.into(),
            manifest_url: format!("{image_url}.wpim"),
            packed_url: Some(format!("{image_url}.wpz")),
            image_url,
            data_size,
            data_backend: DataBackend::Auto,
            on_conflict: OnConflict::Fail,
            memory_chunks: 64,
            chunk_cache: true,
        }
    }

    fn lock_name(&self) -> String {
        format!("webpod:pod:{}", self.pod_id)
    }

    /// The chunked data disk's directory.
    fn data_dir(&self) -> String {
        format!("webpod-pods/{}/data", self.pod_id)
    }

    /// The single-file data disk of pods created before chunked disks.
    fn data_path(&self) -> String {
        format!("webpod-pods/{}/data.img", self.pod_id)
    }
}

/// The persistent chunk cache, or none where OPFS sync handles are missing.
pub enum AnyChunkCache {
    Opfs(OpfsChunkCache),
    None(NoCache),
}

impl ChunkCache for AnyChunkCache {
    async fn get(&mut self, hash: &Hash) -> Result<Option<Vec<u8>>> {
        match self {
            Self::Opfs(c) => c.get(hash).await,
            Self::None(c) => c.get(hash).await,
        }
    }
    async fn put(&mut self, hash: &Hash, data: &[u8]) -> Result<()> {
        match self {
            Self::Opfs(c) => c.put(hash, data).await,
            Self::None(c) => c.put(hash, data).await,
        }
    }
}

/// A writable volume on whichever backend was chosen.
pub enum DataDevice {
    /// OPFS, one file per 4 MiB chunk written (quota follows the data written).
    OpfsChunked(OpfsChunkedDevice),
    /// OPFS, one sparse file: pods created before chunked disks.
    Opfs(OpfsBlockDevice),
    Idb(IdbBlockDevice),
    Memory(MemoryBlockDevice),
}

macro_rules! delegate {
    ($s:expr, $d:ident => $e:expr) => {
        match $s {
            DataDevice::OpfsChunked($d) => $e,
            DataDevice::Opfs($d) => $e,
            DataDevice::Idb($d) => $e,
            DataDevice::Memory($d) => $e,
        }
    };
}

impl DataDevice {
    /// Whether nothing was ever written: a new pod, whose disk the guest has not formatted yet.
    pub async fn is_blank(&self) -> Result<bool> {
        Ok(match self {
            DataDevice::OpfsChunked(d) => d.chunks_present() == 0,
            DataDevice::Opfs(d) => d.file_size()? == 0,
            DataDevice::Idb(d) => d.is_blank().await?,
            DataDevice::Memory(_) => true,
        })
    }
}

impl BlockDevice for DataDevice {
    fn geometry(&self) -> Geometry {
        delegate!(self, d => d.geometry())
    }
    async fn read(&mut self, lba: u64, buf: &mut [u8]) -> Result<()> {
        delegate!(self, d => d.read(lba, buf).await)
    }
    async fn write(&mut self, lba: u64, buf: &[u8]) -> Result<()> {
        delegate!(self, d => d.write(lba, buf).await)
    }
    async fn read_vectored(&mut self, lba: u64, bufs: &mut [&mut [u8]]) -> Result<()> {
        delegate!(self, d => d.read_vectored(lba, bufs).await)
    }
    async fn write_vectored(&mut self, lba: u64, bufs: &[&[u8]]) -> Result<()> {
        delegate!(self, d => d.write_vectored(lba, bufs).await)
    }
    async fn flush(&mut self) -> Result<()> {
        delegate!(self, d => d.flush().await)
    }
    async fn discard(&mut self, lba: u64, blocks: u64) -> Result<()> {
        delegate!(self, d => d.discard(lba, blocks).await)
    }
    async fn write_zeroes(&mut self, lba: u64, blocks: u64) -> Result<()> {
        delegate!(self, d => d.write_zeroes(lba, blocks).await)
    }
}

/// Opened storage of a pod. Holds the pod lock until dropped (or [`PodVolumes::close`]).
pub struct PodVolumes {
    pub root: LazyImage<ImageFetcher, AnyChunkCache>,
    pub data: DataDevice,
    /// True when `data` is in memory because of [`OnConflict::Ephemeral`] or
    /// [`DataBackend::Memory`]: writes will not survive.
    pub ephemeral: bool,
    lock: Option<VolumeLock>,
    /// Where `open` spent its time: `"manifest 12, probe 3, ..."` (ms per step; the FS Worker logs it).
    pub timings: String,
}

/// Milliseconds per step, as `"name ms, ..."`.
#[derive(Default)]
struct Steps {
    at: f64,
    out: Vec<String>,
}

impl Steps {
    fn start() -> Self {
        Steps {
            at: js_sys::Date::now(),
            out: Vec::new(),
        }
    }
    fn mark(&mut self, name: &str) {
        let now = js_sys::Date::now();
        self.out.push(format!("{name} {}", (now - self.at).round()));
        self.at = now;
    }
    /// Steps that ran at once: each one's own time, then their wall time as "first".
    fn mark_parallel(&mut self, each: &[(&str, f64)]) {
        for (name, ms) in each {
            self.out.push(format!("{name} {}", ms.round()));
        }
        self.mark("first");
    }
    fn done(self) -> String {
        self.out.join(", ")
    }
}

/// `f`'s output and how long it took, in ms.
async fn timed<F: Future>(f: F) -> (F::Output, f64) {
    let t = js_sys::Date::now();
    let v = f.await;
    (v, js_sys::Date::now() - t)
}

/// The three futures at once.
async fn join3<A: Future, B: Future, C: Future>(
    a: A,
    b: B,
    c: C,
) -> (A::Output, B::Output, C::Output) {
    let (mut a, mut b, mut c) = (pin!(a), pin!(b), pin!(c));
    let (mut ra, mut rb, mut rc) = (None, None, None);
    std::future::poll_fn(|cx| {
        if ra.is_none() {
            if let Poll::Ready(v) = a.as_mut().poll(cx) {
                ra = Some(v);
            }
        }
        if rb.is_none() {
            if let Poll::Ready(v) = b.as_mut().poll(cx) {
                rb = Some(v);
            }
        }
        if rc.is_none() {
            if let Poll::Ready(v) = c.as_mut().poll(cx) {
                rc = Some(v);
            }
        }
        match ra.is_some() && rb.is_some() && rc.is_some() {
            true => Poll::Ready(()),
            false => Poll::Pending,
        }
    })
    .await;
    (ra.unwrap(), rb.unwrap(), rc.unwrap())
}

impl PodVolumes {
    /// Opens a pod's volumes. Must run in the FS Worker (OPFS sync handles).
    pub async fn open(spec: &VolumeSpec) -> Result<Self> {
        let mut steps = Steps::start();
        // Three independent first steps, at once: the root image's manifest (the network), the OPFS
        // probe (WebKit's first sync access handle use after a page load costs about 0.3-0.4 ms per
        // OPFS file of the origin) and the pod's lock, which is held
        // before anything of the pod's in OPFS is touched (below). Each logs its own time, then
        // the three's ("first"). A failure of one drops the others' results: the lock is released.
        // Storage that did not answer before: the data disk is in memory, without a lock.
        let needs_lock = spec.data_backend != DataBackend::Memory && storage_stalled().is_none();
        let ((manifest, t_manifest), (sync, t_probe), (lock, t_lock)) = join3(
            timed(async { Manifest::decode(&fetch_bytes(&spec.manifest_url).await?) }),
            timed(probe_opfs_sync()),
            timed(async {
                match needs_lock {
                    true => VolumeLock::try_acquire_within(&spec.lock_name()).await,
                    false => Ok(Ok(None)),
                }
            }),
        )
        .await;
        // (Web Locks that did not answer: storage_stalled, below.)
        let lock = lock?.unwrap_or(None);
        // Held: by a page of the pod that is going, which lets go of it (one going into the
        // back/forward cache does at its pagehide, the SDK's bfcache.ts) as this one boots: waited
        // for a while before it is a conflict.
        let lock = match lock {
            None if needs_lock
                && spec.on_conflict == OnConflict::Fail
                && storage_stalled().is_none() =>
            {
                VolumeLock::acquire_within(&spec.lock_name(), HELD_WAIT_MS).await?
            }
            lock => lock,
        };
        let manifest = manifest?;
        // Sync access handles refused (the probe) while OPFS holds this pod's disk: tried again, and
        // an error if they stay refused, never a fresh disk in IndexedDB over it.
        let auto = spec.data_backend == DataBackend::Auto;
        let mut sync = sync;
        let mut in_opfs = None;
        if !sync && auto && lock.is_some() && storage_stalled().is_none() {
            let there = opfs_data_disk(spec).await;
            in_opfs = Some(there);
            if there {
                sync = probe_opfs_again().await != OpfsProbe::No;
                if !sync && storage_stalled().is_none() {
                    return Err(Error::Io(format!(
                        "pod {:?}: its data disk is in OPFS, which refused its sync access handles for {} s: not opened, and nothing in it changed",
                        spec.pod_id,
                        REFUSED_TRIES * REFUSED_RETRY_MS / 1000
                    )));
                }
            }
        }
        steps.mark_parallel(&[
            ("manifest", t_manifest),
            ("probe", t_probe),
            ("lock", t_lock),
        ]);
        let cache = match sync && spec.chunk_cache {
            true => match OpfsChunkCache::open(CHUNK_CACHE_DIR).await {
                Ok(c) => AnyChunkCache::Opfs(c),
                Err(_) => AnyChunkCache::None(NoCache),
            },
            false => AnyChunkCache::None(NoCache),
        };
        steps.mark("cache");
        // The chunk cache gives way to the pods' files, the other images' chunks first.
        super::room::set_image((0..manifest.chunk_count()).map(|i| *manifest.hash(i)));
        let fetcher = ImageFetcher::new(&spec.image_url, spec.packed_url.as_deref(), &manifest);
        let root = LazyImage::new(manifest, fetcher, cache, spec.memory_chunks);

        let blocks = spec.data_size / u64::from(DATA_BLOCK);
        // Sparse: memory for what the guest writes.
        let memory = || MemoryBlockDevice::try_new(DATA_BLOCK, blocks).map(DataDevice::Memory);
        // The origin's storage did not answer (the OPFS probe, the lock): the data disk in
        // memory too, as with DataBackend::Memory (IndexedDB, the other way, is that storage's).
        if spec.data_backend == DataBackend::Memory || storage_stalled().is_some() {
            return Ok(Self {
                root,
                data: memory()?,
                ephemeral: true,
                lock: None,
                timings: steps.done(),
            });
        }
        if lock.is_none() {
            return match spec.on_conflict {
                OnConflict::Fail => Err(Error::Io(format!(
                    "pod {:?} is already open in another tab or worker",
                    spec.pod_id
                ))),
                OnConflict::Ephemeral => Ok(Self {
                    root,
                    data: memory()?,
                    ephemeral: true,
                    lock: None,
                    timings: steps.done(),
                }),
            };
        }
        let use_opfs = match spec.data_backend {
            DataBackend::Opfs => true,
            DataBackend::Idb => false,
            _ => sync,
        };
        let idb_name = format!("webpod-pod-{}", spec.pod_id);
        let idb = || async {
            IdbBlockDevice::open(&idb_name, DATA_BLOCK, blocks, IDB_CHUNK, false)
                .await
                .map(DataDevice::Idb)
        };
        // OPFS works, without this pod's disk, which IndexedDB holds (made at a boot where OPFS
        // failed): that one, not a blank disk in OPFS that the boot snapshot is restored into.
        let mut in_idb = None;
        if use_opfs && auto {
            let there = match in_opfs {
                Some(t) => t,
                None => opfs_data_disk(spec).await,
            };
            in_opfs = Some(there);
            if !there && idb_exists(&idb_name).await.unwrap_or(false) {
                let d = idb().await?;
                if !d.is_blank().await? {
                    in_idb = Some(d);
                }
            }
        }
        let data = if let Some(d) = in_idb {
            d
        } else if use_opfs {
            let legacy = legacy_data_file(spec).await;
            let open = || async {
                if legacy {
                    OpfsBlockDevice::open(&spec.data_path(), DATA_BLOCK, blocks, false)
                        .await
                        .map(DataDevice::Opfs)
                } else {
                    OpfsChunkedDevice::open(&spec.data_dir(), DATA_BLOCK, blocks, DATA_CHUNK)
                        .await
                        .map(DataDevice::OpfsChunked)
                }
            };
            let mut opened = open().await;
            // A disk OPFS holds that fails to open: again, as above, then an error.
            if opened.is_err() && auto {
                let there = match in_opfs {
                    Some(t) => t,
                    None => opfs_data_disk(spec).await,
                };
                if there {
                    for _ in 0..REFUSED_TRIES {
                        if opened.is_ok() || storage_stalled().is_some() {
                            break;
                        }
                        sleep_ms(REFUSED_RETRY_MS).await;
                        opened = open().await;
                    }
                    if let Err(e) = opened {
                        return Err(Error::Io(format!(
                            "pod {:?}: its data disk is in OPFS but could not be opened ({e}): not opened, and nothing in it changed",
                            spec.pod_id
                        )));
                    }
                }
            }
            match opened {
                Ok(d) => d,
                // Auto, OPFS without this pod's disk: it passed the probe but still failed; the
                // disk in IndexedDB rather than failing.
                Err(_) if auto => idb().await?,
                Err(e) => return Err(e),
            }
        } else {
            idb().await?
        };
        steps.mark("data");
        Ok(Self {
            root,
            data,
            ephemeral: false,
            lock,
            timings: steps.done(),
        })
    }

    /// Splits into the two disks and the pod lock (released by dropping it or
    /// [`VolumeLock::release`]).
    pub fn into_parts(
        mut self,
    ) -> (
        LazyImage<ImageFetcher, AnyChunkCache>,
        DataDevice,
        Option<VolumeLock>,
    ) {
        let lock = self.lock.take();
        // Fields are moved out; PodVolumes has no Drop, so this is a plain destructure.
        let PodVolumes { root, data, .. } = self;
        (root, data, lock)
    }

    /// Flushes the data volume, closes it and releases the pod lock.
    pub async fn close(mut self) -> Result<()> {
        self.data.flush().await?;
        let lock = self.lock.take();
        drop(self);
        match lock {
            Some(l) => l.release().await,
            None => Ok(()),
        }
    }
}
