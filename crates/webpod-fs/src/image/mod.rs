//! Read-only base images: chunked, content addressed, fetched lazily over HTTP Range requests.
//!
//! An image is a block device image (EROFS for built-in images) published as one blob plus a
//! [`Manifest`] listing the SHA-256 of every fixed-size chunk. [`LazyImage`] serves it as a
//! read-only [`crate::BlockDevice`], fetching only the chunks the guest touches, verifying them,
//! and caching them by hash in a [`ChunkCache`] (OPFS in the browser) so later boots and other
//! images sharing chunks do not download them again. For transport an image can also be published
//! packed (`.wpz`, [`PackedFetcher`]): its distinct chunks deflate-compressed behind an index.

mod lazy;
mod manifest;
mod packed;

pub use lazy::{ChunkCache, LazyImage, LazyStats, MemoryChunkCache, NoCache, RangeFetcher};
pub use manifest::{Hash, Manifest, ZERO_HASH, hash_chunk};
pub use packed::{PackSpan, PackedFetcher, pack_index_len};
#[cfg(not(target_arch = "wasm32"))]
pub use packed::{pack, pack_in_order};
