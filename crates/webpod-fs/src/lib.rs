//! Storage: OPFS / IndexedDB block and file stores, lazy-loaded read-only base images, snapshots.
//!
//! The central abstraction is [`BlockDevice`]: an async, block-addressed device that knows
//! nothing about virtio. Backends (memory, OPFS, IndexedDB, lazy HTTP images, overlays)
//! implement it; the virtio-blk glue in `webpod-virtio` drives it through [`BlockDevice::submit`],
//! which coalesces adjacent requests into larger backend operations.

mod batch;
mod blk_server;
mod chunk;
mod copy;
mod device;
mod error;
pub mod image;
mod memory;
pub mod p9;
pub mod snapshot;
pub mod workspace;

pub use batch::{Request, Segment, plan, plan_with_block_size};
pub use blk_server::{BlkServer, Completion, EngineMemory};
pub use chunk::{ChunkSpan, split as split_chunks};
pub use copy::{CopyStats, copy_device};
pub use device::{BlockDevice, Geometry};
pub use error::{Error, Result};
pub use memory::{MemoryBlockDevice, SparseMemoryDevice};

#[cfg(target_arch = "wasm32")]
pub mod web;

#[cfg(test)]
pub(crate) mod testutil;
