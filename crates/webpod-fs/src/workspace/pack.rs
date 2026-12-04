//! Packs (docs/design/workspace-packs.md): files holding many small files' contents, appended
//! to, so that WebKit, which charges every file a sync access handle wrote at least 1 MiB of the
//! origin's quota, charges a pack once.
//!
//! A pack is a 32-byte header (`"WPPK"`, u32 version 1, u32 its number, 20 reserved bytes), then
//! extents: `u64 inode | u32 length | u32 crc32(data) | data`, padded to 8 bytes. A file node's
//! [`Extent`](super::node::Extent) points at the data; the headers make a pack checkable on its
//! own.

/// A pack's size at most (an extent that would pass it starts the next pack).
pub(crate) const PACK_SIZE: u64 = 64 << 20;
/// Files up to this size go into packs (larger ones keep an object of their own).
pub(crate) const PACK_MAX: u64 = 256 << 10;
pub(crate) const PACK_HEADER: u64 = 32;
pub(crate) const EXTENT_HEADER: u64 = 16;
const MAGIC: &[u8; 4] = b"WPPK";

/// Pack `n`'s header.
pub(crate) fn header(n: u32) -> Vec<u8> {
    let mut h = Vec::with_capacity(PACK_HEADER as usize);
    h.extend_from_slice(MAGIC);
    h.extend_from_slice(&1u32.to_le_bytes());
    h.extend_from_slice(&n.to_le_bytes());
    h.resize(PACK_HEADER as usize, 0);
    h
}

/// An extent of `ino`'s `data`, header and padding included.
pub(crate) fn extent(ino: u64, data: &[u8]) -> Vec<u8> {
    let mut e = Vec::with_capacity(EXTENT_HEADER as usize + data.len() + 7);
    e.extend_from_slice(&ino.to_le_bytes());
    e.extend_from_slice(&(data.len() as u32).to_le_bytes());
    e.extend_from_slice(&crc32fast::hash(data).to_le_bytes());
    e.extend_from_slice(data);
    e.resize(e.len().next_multiple_of(8), 0);
    e
}
