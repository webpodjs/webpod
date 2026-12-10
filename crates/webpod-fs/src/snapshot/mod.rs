//! Pod snapshots: point-in-time copies of block volumes (the data disk), stored as chunk
//! manifests over a content-addressed blob store, with export / import as a single tar file.
//!
//! A volume snapshot is a [`Manifest`] (the same format as base images): one SHA-256 per
//! fixed-size chunk, zero chunks omitted. Chunks live once in the store (`chunks/<hash>`), so
//! successive snapshots of a disk only add what changed, and with a [`DirtyMap`] from a
//! [`Tracked`] device unchanged chunks are not even reread. Snapshots are crash-consistent: the
//! caller stops serving the guest's block requests while one is taken.

mod device;
mod export;
mod fetch;
mod index;
mod memory;
mod ram_pack;
mod store;
mod stream;
#[cfg(test)]
mod tests;

pub use device::{DirtyMap, Tracked, restore_volume, snapshot_volume};
pub use export::{export_snapshot, import_snapshot};
#[cfg(target_arch = "wasm32")]
pub(crate) use fetch::join_all;
#[cfg(all(target_arch = "wasm32", feature = "bindings"))]
pub(crate) use fetch::missing_chunks;
pub use fetch::{import_packed, import_volume};
pub use index::{SnapshotInfo, Snapshots, valid_name};
pub use memory::{
    BINDING_KEYS, LoadedRam, RamSink, RamSource, check_binding, restore_ram, snapshot_ram,
};
pub use store::{
    BlobStore, MemoryBlobStore, ReadRange, WithSharedChunks, decode_chunk, discard_corrupt,
    encode_chunk, referenced_chunks, sweep_shared,
};
#[cfg(all(target_arch = "wasm32", feature = "bindings"))]
pub(crate) use store::{get_chunks, put_chunk};
pub use stream::{ChunkSink, ChunkSource};
#[cfg(target_arch = "wasm32")]
pub(crate) use {
    ram_pack::{
        chunks_of as ram_pack_chunks, head_len as ram_pack_head_len, header as ram_pack_header,
        index as ram_pack_index, pack_key as ram_pack_key,
    },
    store::chunk_key,
};

pub use crate::image::Manifest;
