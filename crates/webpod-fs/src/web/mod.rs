//! Browser backends. Compiled only for `wasm32`; they need a dedicated worker
//! (OPFS `createSyncAccessHandle` is worker-only) or any context with IndexedDB.

#[cfg(feature = "bindings")]
pub mod bindings;
mod blob_store;
mod chunk_cache;
mod fetch;
mod idb;
mod idb_blob_store;
mod js;
mod lock;
mod opfs;
mod opfs_chunked;
mod room;
mod storage;
mod volume;
mod workspace;

pub use blob_store::{
    AnyBlobStore, BlobReader, OpfsBlobStore, OpfsPodSnapshots, OpfsSharedChunks, OpfsWriter,
    SHARED_CHUNKS_DIR, SNAPSHOTS_DIR, SharedGc, gc_shared_chunks,
};
pub use chunk_cache::OpfsChunkCache;
pub use fetch::{HttpRangeFetcher, ImageFetcher, fetch_bytes};
pub use idb::IdbBlockDevice;
pub use idb_blob_store::IdbBlobStore;
pub use lock::VolumeLock;
pub use opfs::{OpfsBlockDevice, probe_opfs_sync};
pub use opfs_chunked::{DATA_CHUNK, OpfsChunkedDevice};
pub use storage::{persist, persisted, storage_estimate};
pub use volume::{
    AnyChunkCache, CHUNK_CACHE_DIR, DataBackend, DataDevice, OnConflict, PodVolumes, VolumeSpec,
};
pub use workspace::{
    AnyContent, AnyLogFile, Ephemeral, OpfsContent, OpfsLogFile, WebWorkspace, now, open_workspace,
};

pub(crate) use js::{sha256, sha256_result};

/// Whether OPFS synchronous access handles are exposed in this context. This is feature
/// detection only; use [`probe_opfs_sync`] to know whether they work.
pub fn opfs_sync_supported() -> bool {
    js::opfs_sync_supported()
}
