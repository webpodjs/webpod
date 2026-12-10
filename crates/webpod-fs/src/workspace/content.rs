use std::collections::HashMap;

use super::node::Ino;
use crate::error::{Error, Result};

/// Storage for regular-file contents, one object per inode (an OPFS file in the browser).
///
/// Objects are created on first write. A read returns how many bytes the object holds at
/// `offset` (fewer than requested past its end; the caller zero-fills up to the file size).
#[allow(async_fn_in_trait)]
pub trait ContentStore {
    /// `ino` has no object yet and is about to get one (its first write follows): a store may
    /// create it ahead of that write, or in the background.
    async fn create(&mut self, _ino: Ino) -> Result<()> {
        Ok(())
    }
    async fn read(&mut self, ino: Ino, offset: u64, buf: &mut [u8]) -> Result<usize>;
    async fn write(&mut self, ino: Ino, offset: u64, data: &[u8]) -> Result<()>;
    async fn truncate(&mut self, ino: Ino, size: u64) -> Result<()>;
    async fn remove(&mut self, ino: Ino) -> Result<()>;
    /// `ino`'s file was closed (its last open handle released) and is still linked: a store
    /// holding its bytes back may write them out now.
    async fn released(&mut self, _ino: Ino) -> Result<()> {
        Ok(())
    }
    /// Makes completed writes to `ino` durable.
    async fn flush(&mut self, ino: Ino) -> Result<()>;
    /// Every inode with an object, for garbage collection of orphans after a crash.
    async fn list(&mut self) -> Result<Vec<Ino>>;
    /// Makes what the store needs before anything is made, written or removed in it (an OPFS
    /// store's `blobs/`). Called once its open is not refused: until then only [`ContentStore::list`]
    /// and the packs' calls are made, so that a refused open leaves the store as it was.
    async fn prepare(&mut self) -> Result<()> {
        Ok(())
    }

    /// Whether the store keeps packs: files of many small files' contents, appended to
    /// (docs/design/workspace-packs.md; [`Workspace`](super::Workspace) decides what goes where).
    fn has_packs(&self) -> bool {
        false
    }
    /// New objects of at most `up_to` bytes are made only once their file is closed
    /// ([`ContentStore::released`]), flushed or removed: one that goes into a pack at its close
    /// is then never made (`None`: as the store does by itself).
    fn defer_creates(&mut self, _up_to: Option<usize>) {}
    /// Drops `ino`'s object if none of it reached storage yet (a creation not begun): true then;
    /// false when there is a file to remove later ([`ContentStore::remove`]).
    async fn drop_unwritten(&mut self, _ino: Ino) -> Result<bool> {
        Ok(false)
    }
    /// Makes pack `n`, empty; it holds at most `size` bytes.
    async fn pack_create(&mut self, _n: u32, _size: u64) -> Result<()> {
        Err(no_packs())
    }
    async fn pack_write(&mut self, _n: u32, _offset: u64, _data: &[u8]) -> Result<()> {
        Err(no_packs())
    }
    /// As [`ContentStore::read`], from pack `n`.
    async fn pack_read(&mut self, _n: u32, _offset: u64, _buf: &mut [u8]) -> Result<usize> {
        Err(no_packs())
    }
    /// Makes completed writes to pack `n` durable.
    async fn pack_flush(&mut self, _n: u32) -> Result<()> {
        Ok(())
    }
    async fn pack_remove(&mut self, _n: u32) -> Result<()> {
        Ok(())
    }
    /// Every pack there is.
    async fn pack_list(&mut self) -> Result<Vec<u32>> {
        Ok(Vec::new())
    }
    /// Pack `n`'s length in storage (its last byte, garbage included).
    async fn pack_len(&mut self, _n: u32) -> Result<u64> {
        Err(no_packs())
    }
    /// Whether the origin is known to be full, or nearly (a write or a creation failed for want of
    /// space lately): the workspace then logs a new file at once rather than with its bytes, so
    /// that the create that finds no room gets ENOSPC.
    fn known_full(&self) -> bool {
        false
    }
    /// Whether the origin has room for `bytes` more (a compaction's new pack, before its old one
    /// goes); true when the store cannot tell.
    async fn room_for(&mut self, _bytes: u64) -> bool {
        true
    }
}

fn no_packs() -> Error {
    Error::Io("this content store keeps no packs".into())
}

/// In-memory content store, optionally with a byte limit ([`MemoryContent::with_limit`]).
#[derive(Debug, Default, Clone)]
pub struct MemoryContent {
    pub objects: HashMap<Ino, Vec<u8>>,
    /// The most bytes its objects may hold together: a write or truncate that would grow them
    /// past it fails with [`Error::NoSpace`] (ENOSPC) and changes nothing.
    limit: Option<usize>,
    /// Bytes its objects hold.
    used: usize,
    /// Packs ([`MemoryContent::with_packs`]), by number.
    pub packs: HashMap<u32, Vec<u8>>,
    keeps_packs: bool,
    /// The bytes [`ContentStore::room_for`] says there is room for (`None`: any; tests of a full
    /// origin).
    pub room: Option<u64>,
}

impl MemoryContent {
    /// A store whose objects hold at most `bytes` together (e.g. a share's `/tmp`, as tmpfs'
    /// `size=`).
    pub fn with_limit(bytes: usize) -> Self {
        Self {
            limit: Some(bytes),
            ..Default::default()
        }
    }

    /// A store that keeps packs too (tests of [`Workspace`](super::Workspace)'s packs).
    pub fn with_packs() -> Self {
        Self {
            keeps_packs: true,
            ..Default::default()
        }
    }

    /// Bytes its objects hold.
    pub fn used(&self) -> usize {
        self.used
    }

    /// Room for `ino`'s object to become `len` bytes long.
    fn reserve(&self, ino: Ino, len: usize) -> Result<()> {
        let have = self.objects.get(&ino).map_or(0, Vec::len);
        match self.limit {
            Some(limit) if len > have && self.used + (len - have) > limit => Err(Error::NoSpace(
                format!("in-memory store full ({limit} bytes)"),
            )),
            _ => Ok(()),
        }
    }

    fn resize(&mut self, ino: Ino, len: usize) {
        let o = self.objects.entry(ino).or_default();
        self.used = self.used - o.len().min(self.used) + len;
        o.resize(len, 0);
    }
}

impl ContentStore for MemoryContent {
    async fn read(&mut self, ino: Ino, offset: u64, buf: &mut [u8]) -> Result<usize> {
        let Some(o) = self.objects.get(&ino) else {
            return Ok(0);
        };
        let start = (offset as usize).min(o.len());
        let n = (o.len() - start).min(buf.len());
        buf[..n].copy_from_slice(&o[start..start + n]);
        Ok(n)
    }

    async fn write(&mut self, ino: Ino, offset: u64, data: &[u8]) -> Result<()> {
        let end = offset as usize + data.len();
        let len = self.objects.get(&ino).map_or(0, Vec::len);
        if len < end {
            self.reserve(ino, end)?;
            self.resize(ino, end);
        }
        let o = self.objects.entry(ino).or_default();
        o[offset as usize..end].copy_from_slice(data);
        Ok(())
    }

    async fn truncate(&mut self, ino: Ino, size: u64) -> Result<()> {
        if self.objects.contains_key(&ino) {
            self.reserve(ino, size as usize)?;
            self.resize(ino, size as usize);
        }
        Ok(())
    }

    async fn remove(&mut self, ino: Ino) -> Result<()> {
        if let Some(o) = self.objects.remove(&ino) {
            self.used -= o.len().min(self.used);
        }
        Ok(())
    }

    async fn flush(&mut self, _: Ino) -> Result<()> {
        Ok(())
    }

    async fn list(&mut self) -> Result<Vec<Ino>> {
        Ok(self.objects.keys().copied().collect())
    }

    fn has_packs(&self) -> bool {
        self.keeps_packs
    }

    async fn pack_create(&mut self, n: u32, _size: u64) -> Result<()> {
        self.packs.insert(n, Vec::new());
        Ok(())
    }

    async fn pack_write(&mut self, n: u32, offset: u64, data: &[u8]) -> Result<()> {
        let p = self.packs.entry(n).or_default();
        let end = offset as usize + data.len();
        if p.len() < end {
            p.resize(end, 0);
        }
        p[offset as usize..end].copy_from_slice(data);
        Ok(())
    }

    async fn pack_read(&mut self, n: u32, offset: u64, buf: &mut [u8]) -> Result<usize> {
        let Some(p) = self.packs.get(&n) else {
            return Ok(0);
        };
        let start = (offset as usize).min(p.len());
        let k = (p.len() - start).min(buf.len());
        buf[..k].copy_from_slice(&p[start..start + k]);
        Ok(k)
    }

    async fn pack_remove(&mut self, n: u32) -> Result<()> {
        self.packs.remove(&n);
        Ok(())
    }

    async fn pack_list(&mut self) -> Result<Vec<u32>> {
        let mut v: Vec<u32> = self.packs.keys().copied().collect();
        v.sort_unstable();
        Ok(v)
    }

    async fn pack_len(&mut self, n: u32) -> Result<u64> {
        Ok(self.packs.get(&n).map_or(0, |p| p.len() as u64))
    }

    async fn room_for(&mut self, bytes: u64) -> bool {
        self.room.is_none_or(|r| bytes <= r)
    }
}
