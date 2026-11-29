//! Browser backends. Compiled only for `wasm32`; they need a dedicated worker
//! (OPFS `createSyncAccessHandle` is worker-only) or any context with IndexedDB.

mod idb;
mod js;
mod lock;
mod opfs;

pub use idb::IdbBlockDevice;
pub use lock::VolumeLock;
pub use opfs::OpfsBlockDevice;

/// Whether OPFS synchronous access handles are available in this context.
pub fn opfs_sync_supported() -> bool {
    js::opfs_sync_supported()
}
