use std::collections::HashMap;

use super::node::Ino;
use crate::error::Result;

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
    /// Makes completed writes to `ino` durable.
    async fn flush(&mut self, ino: Ino) -> Result<()>;
    /// Every inode with an object, for garbage collection of orphans after a crash.
    async fn list(&mut self) -> Result<Vec<Ino>>;
}

/// In-memory content store.
#[derive(Debug, Default, Clone)]
pub struct MemoryContent {
    pub objects: HashMap<Ino, Vec<u8>>,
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
        let o = self.objects.entry(ino).or_default();
        let end = offset as usize + data.len();
        if o.len() < end {
            o.resize(end, 0);
        }
        o[offset as usize..end].copy_from_slice(data);
        Ok(())
    }

    async fn truncate(&mut self, ino: Ino, size: u64) -> Result<()> {
        if let Some(o) = self.objects.get_mut(&ino) {
            o.resize(size as usize, 0);
        }
        Ok(())
    }

    async fn remove(&mut self, ino: Ino) -> Result<()> {
        self.objects.remove(&ino);
        Ok(())
    }

    async fn flush(&mut self, _: Ino) -> Result<()> {
        Ok(())
    }

    async fn list(&mut self) -> Result<Vec<Ino>> {
        Ok(self.objects.keys().copied().collect())
    }
}
