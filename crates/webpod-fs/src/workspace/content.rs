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
}
