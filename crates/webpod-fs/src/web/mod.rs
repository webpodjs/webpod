//! Browser backends. Compiled only for `wasm32`; they need a dedicated worker
//! (OPFS `createSyncAccessHandle` is worker-only) or any context with IndexedDB.

mod chunk_cache;
mod fetch;
mod idb;
mod js;
mod lock;
mod opfs;
mod storage;
mod volume;

pub use chunk_cache::OpfsChunkCache;
pub use fetch::{HttpRangeFetcher, fetch_bytes};
pub use idb::IdbBlockDevice;
pub use lock::VolumeLock;
pub use opfs::OpfsBlockDevice;
pub use storage::{persist, persisted, storage_estimate};
pub use volume::{
    AnyChunkCache, CHUNK_CACHE_DIR, DataBackend, DataDevice, OnConflict, PodVolumes, VolumeSpec,
};

/// Whether OPFS synchronous access handles are available in this context.
pub fn opfs_sync_supported() -> bool {
    js::opfs_sync_supported()
}
