use super::store::{BlobStore, chunk_key};
use crate::error::{Error, Result};
use crate::image::{Hash, Manifest, ZERO_HASH, hash_chunk};

/// Cuts a byte stream into fixed-size chunks stored by hash; [`ChunkSink::finish`] returns
/// its manifest (the stream padded with zeros to a multiple of 512 bytes).
pub struct ChunkSink<'a, S> {
    store: &'a mut S,
    chunk_size: usize,
    buf: Vec<u8>,
    hashes: Vec<Hash>,
    total: u64,
}

impl<'a, S: BlobStore> ChunkSink<'a, S> {
    pub fn new(store: &'a mut S, chunk_size: u32) -> Self {
        Self {
            store,
            chunk_size: chunk_size as usize,
            buf: Vec::with_capacity(chunk_size as usize),
            hashes: Vec::new(),
            total: 0,
        }
    }

    async fn emit(&mut self) -> Result<()> {
        let h = hash_chunk(&self.buf);
        if h != ZERO_HASH && !self.store.contains(&chunk_key(&h)).await? {
            self.store.put(&chunk_key(&h), &self.buf).await?;
        }
        self.hashes.push(h);
        self.buf.clear();
        Ok(())
    }

    pub async fn write(&mut self, mut data: &[u8]) -> Result<()> {
        self.total += data.len() as u64;
        while !data.is_empty() {
            let n = (self.chunk_size - self.buf.len()).min(data.len());
            self.buf.extend_from_slice(&data[..n]);
            data = &data[n..];
            if self.buf.len() == self.chunk_size {
                self.emit().await?;
            }
        }
        Ok(())
    }

    pub async fn finish(mut self) -> Result<Manifest> {
        let pad = (512 - (self.total % 512) as usize) % 512;
        if pad > 0 {
            self.buf.resize(self.buf.len() + pad, 0);
        }
        if !self.buf.is_empty() {
            self.emit().await?;
        }
        let size = self.total + pad as u64;
        let mut m = Manifest::new(self.chunk_size as u32, size)?;
        for (i, h) in self.hashes.into_iter().enumerate() {
            m.set(i, h);
        }
        Ok(m)
    }
}

/// Reads back a stream stored by [`ChunkSink`], verifying each chunk.
pub struct ChunkSource<'a, S> {
    store: &'a mut S,
    manifest: Manifest,
    chunk: Option<(usize, Vec<u8>)>,
    pos: u64,
}

impl<'a, S: BlobStore> ChunkSource<'a, S> {
    pub fn new(store: &'a mut S, manifest: Manifest) -> Self {
        Self {
            store,
            manifest,
            chunk: None,
            pos: 0,
        }
    }

    async fn load(&mut self, i: usize) -> Result<()> {
        if self.chunk.as_ref().is_some_and(|(c, _)| *c == i) {
            return Ok(());
        }
        let h = *self.manifest.hash(i);
        let len = self.manifest.chunk_len(i);
        let data = if h == ZERO_HASH {
            vec![0; len]
        } else {
            let d = self
                .store
                .get(&chunk_key(&h))
                .await?
                .ok_or_else(|| Error::Io(format!("stream chunk {i} missing")))?;
            if d.len() != len || hash_chunk(&d) != h {
                return Err(Error::Io(format!("stream chunk {i} is corrupt")));
            }
            d
        };
        self.chunk = Some((i, data));
        Ok(())
    }

    /// Fills `buf` from the current position; fails past the end.
    pub async fn read_exact(&mut self, buf: &mut [u8]) -> Result<()> {
        if self.pos + buf.len() as u64 > self.manifest.image_size() {
            return Err(Error::Io("snapshot stream truncated".into()));
        }
        let cs = u64::from(self.manifest.chunk_size());
        let mut done = 0;
        while done < buf.len() {
            let i = (self.pos / cs) as usize;
            self.load(i).await?;
            let (_, data) = self.chunk.as_ref().expect("loaded");
            let off = (self.pos % cs) as usize;
            let n = (data.len() - off).min(buf.len() - done);
            buf[done..done + n].copy_from_slice(&data[off..off + n]);
            done += n;
            self.pos += n as u64;
        }
        Ok(())
    }

    pub async fn read_u64(&mut self) -> Result<u64> {
        let mut b = [0u8; 8];
        self.read_exact(&mut b).await?;
        Ok(u64::from_le_bytes(b))
    }
}

#[cfg(test)]
mod tests {
    use super::super::store::MemoryBlobStore;
    use super::*;
    use crate::testutil::block_on;

    #[test]
    fn stream_roundtrip_and_padding() {
        let mut store = MemoryBlobStore::default();
        let data: Vec<u8> = (0..200_000u32).map(|i| (i % 251) as u8).collect();
        let mut sink = ChunkSink::new(&mut store, 65536);
        for part in data.chunks(7777) {
            block_on(sink.write(part)).unwrap();
        }
        let m = block_on(sink.finish()).unwrap();
        assert_eq!(m.image_size(), 200_192); // padded to 512
        let mut src = ChunkSource::new(&mut store, m);
        let mut back = vec![0u8; data.len()];
        block_on(src.read_exact(&mut back[..1000])).unwrap();
        block_on(src.read_exact(&mut back[1000..])).unwrap();
        assert_eq!(back, data);
        let mut more = [0u8; 1024];
        assert!(block_on(src.read_exact(&mut more)).is_err());
    }
}
