use super::store::{BlobStore, chunk_key, get_chunk, manifest_key, put_chunk};
use crate::device::{BlockDevice, Geometry};
use crate::error::{Error, Result};
use crate::image::{Manifest, ZERO_HASH, hash_chunk};

/// Which fixed-size chunks of a device were written since the last snapshot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DirtyMap {
    chunk_size: u32,
    bits: Vec<u64>,
}

impl DirtyMap {
    pub fn new(chunk_size: u32, size_bytes: u64) -> Self {
        let chunks = size_bytes.div_ceil(u64::from(chunk_size)) as usize;
        Self {
            chunk_size,
            bits: vec![0; chunks.div_ceil(64)],
        }
    }

    pub fn chunk_size(&self) -> u32 {
        self.chunk_size
    }

    /// Marks the chunks overlapping bytes `[offset, offset + len)`.
    pub fn mark(&mut self, offset: u64, len: u64) {
        if len == 0 {
            return;
        }
        let cs = u64::from(self.chunk_size);
        for c in offset / cs..=(offset + len - 1) / cs {
            if let Some(w) = self.bits.get_mut((c / 64) as usize) {
                *w |= 1 << (c % 64);
            }
        }
    }

    pub fn is_dirty(&self, chunk: usize) -> bool {
        self.bits
            .get(chunk / 64)
            .is_some_and(|w| w & (1 << (chunk % 64)) != 0)
    }

    pub fn count(&self) -> usize {
        self.bits.iter().map(|w| w.count_ones() as usize).sum()
    }
}

/// A device wrapper recording which chunks are written, so the next snapshot only rereads
/// those (see [`snapshot_volume`]).
pub struct Tracked<D> {
    dev: D,
    dirty: DirtyMap,
}

impl<D: BlockDevice> Tracked<D> {
    pub fn new(dev: D, chunk_size: u32) -> Self {
        let size = dev.geometry().size_bytes();
        Self {
            dev,
            dirty: DirtyMap::new(chunk_size, size),
        }
    }

    /// Returns the chunks written since the last call and starts a new period.
    pub fn take_dirty(&mut self) -> DirtyMap {
        let fresh = DirtyMap::new(self.dirty.chunk_size, self.dev.geometry().size_bytes());
        std::mem::replace(&mut self.dirty, fresh)
    }

    pub fn inner(&mut self) -> &mut D {
        &mut self.dev
    }

    pub fn into_inner(self) -> D {
        self.dev
    }

    fn mark(&mut self, lba: u64, bytes: u64) {
        let bs = u64::from(self.dev.geometry().block_size);
        self.dirty.mark(lba * bs, bytes);
    }
}

impl<D: BlockDevice> BlockDevice for Tracked<D> {
    fn geometry(&self) -> Geometry {
        self.dev.geometry()
    }
    async fn read(&mut self, lba: u64, buf: &mut [u8]) -> Result<()> {
        self.dev.read(lba, buf).await
    }
    async fn write(&mut self, lba: u64, buf: &[u8]) -> Result<()> {
        self.dev.write(lba, buf).await?;
        self.mark(lba, buf.len() as u64);
        Ok(())
    }
    async fn read_vectored(&mut self, lba: u64, bufs: &mut [&mut [u8]]) -> Result<()> {
        self.dev.read_vectored(lba, bufs).await
    }
    async fn write_vectored(&mut self, lba: u64, bufs: &[&[u8]]) -> Result<()> {
        self.dev.write_vectored(lba, bufs).await?;
        self.mark(lba, bufs.iter().map(|b| b.len() as u64).sum());
        Ok(())
    }
    async fn flush(&mut self) -> Result<()> {
        self.dev.flush().await
    }
    async fn discard(&mut self, lba: u64, blocks: u64) -> Result<()> {
        self.dev.discard(lba, blocks).await?;
        let bs = u64::from(self.dev.geometry().block_size);
        self.mark(lba, blocks * bs);
        Ok(())
    }
    async fn write_zeroes(&mut self, lba: u64, blocks: u64) -> Result<()> {
        self.dev.write_zeroes(lba, blocks).await?;
        let bs = u64::from(self.dev.geometry().block_size);
        self.mark(lba, blocks * bs);
        Ok(())
    }
}

/// Snapshots `dev` into `store`: returns the volume's manifest after storing every chunk it
/// does not already have. With `base` (the previous snapshot of this device and the chunks
/// written since), clean chunks reuse their old hash without being read, unless the store lost
/// them (the base's snapshot deleted, its chunks freed).
pub async fn snapshot_volume<D: BlockDevice, S: BlobStore>(
    dev: &mut D,
    store: &mut S,
    chunk_size: u32,
    base: Option<(&Manifest, &DirtyMap)>,
) -> Result<Manifest> {
    let g = dev.geometry();
    if chunk_size % g.block_size != 0 {
        return Err(Error::Misaligned {
            len: chunk_size as usize,
            block_size: g.block_size,
        });
    }
    let mut m = Manifest::new(chunk_size, g.size_bytes())?;
    let base = base.filter(|(b, d)| {
        b.chunk_size() == chunk_size
            && b.image_size() == g.size_bytes()
            && d.chunk_size() == chunk_size
    });
    // The base's manifest still stored: a snapshot uses it, so its chunks are kept too.
    let base_kept = match base {
        Some((b, _)) => store.contains(&manifest_key(&b.id())).await?,
        None => false,
    };
    let bs = u64::from(g.block_size);
    let mut buf = vec![0u8; chunk_size as usize];
    for i in 0..m.chunk_count() {
        if let Some((b, dirty)) = base
            && !dirty.is_dirty(i)
        {
            let h = *b.hash(i);
            if h == ZERO_HASH || base_kept || store.contains(&chunk_key(&h)).await? {
                m.set(i, h);
                continue;
            }
        }
        let len = m.chunk_len(i);
        let lba = i as u64 * u64::from(chunk_size) / bs;
        dev.read(lba, &mut buf[..len]).await?;
        let h = hash_chunk(&buf[..len]);
        if h != ZERO_HASH {
            put_chunk(store, &h, &buf[..len]).await?;
        }
        m.set(i, h);
    }
    Ok(m)
}

/// Restores a volume snapshot onto `dev` (at least as large): discards the device, then
/// writes every non-zero chunk, verifying each against the manifest.
pub async fn restore_volume<D: BlockDevice, S: BlobStore>(
    m: &Manifest,
    store: &mut S,
    dev: &mut D,
) -> Result<()> {
    let g = dev.geometry();
    if g.size_bytes() < m.image_size() || u64::from(m.chunk_size()) % u64::from(g.block_size) != 0 {
        return Err(Error::Io(format!(
            "snapshot of {} bytes in {}-byte chunks does not fit a {}-byte device with {}-byte blocks",
            m.image_size(),
            m.chunk_size(),
            g.size_bytes(),
            g.block_size
        )));
    }
    // Cheap on our backends (truncate, delete, fill); the zero chunks then need no writes.
    dev.write_zeroes(0, g.num_blocks).await?;
    let bs = u64::from(g.block_size);
    for i in 0..m.chunk_count() {
        let h = *m.hash(i);
        let len = m.chunk_len(i);
        let lba = i as u64 * u64::from(m.chunk_size()) / bs;
        if h == ZERO_HASH {
            continue;
        }
        let data = get_chunk(store, &h, len)
            .await?
            .ok_or_else(|| Error::Io(format!("snapshot chunk {i} missing")))?;
        dev.write(lba, &data).await?;
    }
    dev.flush().await
}
