use sha2::{Digest, Sha256};

use crate::error::{Error, Result};

/// SHA-256 digest of a chunk.
pub type Hash = [u8; 32];

/// Hash entry marking an all-zero chunk, which is never fetched or cached.
pub const ZERO_HASH: Hash = [0; 32];

const MAGIC: &[u8; 4] = b"WPIM";
const VERSION: u32 = 1;
const HEADER: usize = 32;

/// Hashes a chunk, mapping all-zero chunks to [`ZERO_HASH`].
pub fn hash_chunk(data: &[u8]) -> Hash {
    if data.iter().all(|&b| b == 0) {
        return ZERO_HASH;
    }
    Sha256::digest(data).into()
}

/// Chunk table of an image.
///
/// Binary layout (little-endian):
///
/// | Offset | Field |
/// |---|---|
/// | 0 | magic `"WPIM"` |
/// | 4 | u32 version = 1 |
/// | 8 | u32 `chunk_size`: power of two, 4 KiB .. 64 MiB |
/// | 12 | u32 reserved, 0 |
/// | 16 | u64 `image_size`: bytes, a multiple of 512 |
/// | 24 | u64 chunk count = ceil(image_size / chunk_size) |
/// | 32 | 32-byte SHA-256 per chunk; all zeros = zero chunk |
///
/// Chunk `i` covers blob bytes `[i * chunk_size, min((i + 1) * chunk_size, image_size))`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Manifest {
    chunk_size: u32,
    image_size: u64,
    hashes: Vec<Hash>,
}

impl Manifest {
    /// Builds the manifest of an in-memory image.
    pub fn build(image: &[u8], chunk_size: u32) -> Result<Self> {
        let mut m = Self::new(chunk_size, image.len() as u64)?;
        for (i, chunk) in image.chunks(chunk_size as usize).enumerate() {
            m.hashes[i] = hash_chunk(chunk);
        }
        Ok(m)
    }

    /// An all-zero manifest for an image of `image_size` bytes; fill it with [`Manifest::set`].
    pub fn new(chunk_size: u32, image_size: u64) -> Result<Self> {
        if !chunk_size.is_power_of_two() || !(4096..=64 << 20).contains(&chunk_size) {
            return Err(Error::Io(format!("bad chunk size {chunk_size}")));
        }
        if image_size % 512 != 0 {
            return Err(Error::Misaligned {
                len: image_size as usize,
                block_size: 512,
            });
        }
        let count = usize::try_from(image_size.div_ceil(u64::from(chunk_size)))
            .map_err(|_| Error::Io("image too large".into()))?;
        Ok(Self {
            chunk_size,
            image_size,
            hashes: vec![ZERO_HASH; count],
        })
    }

    pub fn set(&mut self, index: usize, hash: Hash) {
        self.hashes[index] = hash;
    }

    pub fn chunk_size(&self) -> u32 {
        self.chunk_size
    }

    pub fn image_size(&self) -> u64 {
        self.image_size
    }

    pub fn chunk_count(&self) -> usize {
        self.hashes.len()
    }

    pub fn hash(&self, index: usize) -> &Hash {
        &self.hashes[index]
    }

    /// Byte length of chunk `index` (the last one may be short).
    pub fn chunk_len(&self, index: usize) -> usize {
        let start = index as u64 * u64::from(self.chunk_size);
        (self.image_size - start).min(u64::from(self.chunk_size)) as usize
    }

    /// Bytes that would have to be downloaded to read the whole image once (non-zero chunks,
    /// each distinct hash counted once).
    pub fn unique_bytes(&self) -> u64 {
        let mut seen = std::collections::HashSet::new();
        (0..self.chunk_count())
            .filter(|&i| self.hashes[i] != ZERO_HASH && seen.insert(self.hashes[i]))
            .map(|i| self.chunk_len(i) as u64)
            .sum()
    }

    /// Identifies this exact chunk table (and so the image): hex SHA-256 of [`Manifest::encode`].
    /// Prefetch lists name the manifest they were recorded against.
    pub fn id(&self) -> String {
        Sha256::digest(self.encode())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    }

    pub fn encode(&self) -> Vec<u8> {
        let mut b = Vec::with_capacity(HEADER + 32 * self.hashes.len());
        b.extend_from_slice(MAGIC);
        b.extend_from_slice(&VERSION.to_le_bytes());
        b.extend_from_slice(&self.chunk_size.to_le_bytes());
        b.extend_from_slice(&0u32.to_le_bytes());
        b.extend_from_slice(&self.image_size.to_le_bytes());
        b.extend_from_slice(&(self.hashes.len() as u64).to_le_bytes());
        for h in &self.hashes {
            b.extend_from_slice(h);
        }
        b
    }

    /// Decodes and validates a manifest (it comes from the network: never trusted).
    pub fn decode(b: &[u8]) -> Result<Self> {
        let bad = |why: &str| Error::Io(format!("bad image manifest: {why}"));
        if b.len() < HEADER || &b[0..4] != MAGIC {
            return Err(bad("magic"));
        }
        let u32_at = |i: usize| u32::from_le_bytes(b[i..i + 4].try_into().unwrap());
        let u64_at = |i: usize| u64::from_le_bytes(b[i..i + 8].try_into().unwrap());
        if u32_at(4) != VERSION {
            return Err(bad("version"));
        }
        let mut m = Self::new(u32_at(8), u64_at(16)).map_err(|e| bad(&e.to_string()))?;
        if u64_at(24) != m.hashes.len() as u64 || b.len() != HEADER + 32 * m.hashes.len() {
            return Err(bad("chunk count"));
        }
        for (i, h) in b[HEADER..].chunks_exact(32).enumerate() {
            m.hashes[i] = h.try_into().unwrap();
        }
        Ok(m)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_encode_decode() {
        let mut img = vec![0u8; 4096 * 3 + 512];
        img[5000] = 1; // chunk 1
        img[4096 * 3 + 10] = 2; // short last chunk
        let m = Manifest::build(&img, 4096).unwrap();
        assert_eq!(m.chunk_count(), 4);
        assert_eq!(*m.hash(0), ZERO_HASH);
        assert_ne!(*m.hash(1), ZERO_HASH);
        assert_eq!(*m.hash(2), ZERO_HASH);
        assert_eq!(m.chunk_len(3), 512);
        assert_eq!(m.unique_bytes(), 4096 + 512);
        assert_eq!(Manifest::decode(&m.encode()).unwrap(), m);
    }

    #[test]
    fn dedup_counts_once() {
        let img: Vec<u8> = (0..4096 * 4).map(|i| (i % 4096) as u8 | 1).collect();
        let m = Manifest::build(&img, 4096).unwrap();
        assert_eq!(m.unique_bytes(), 4096);
    }

    #[test]
    fn rejects_garbage() {
        let m = Manifest::build(&[1u8; 8192], 4096).unwrap().encode();
        assert!(Manifest::decode(&m[..m.len() - 1]).is_err());
        assert!(Manifest::decode(b"nope").is_err());
        let mut bad = m.clone();
        bad[8..12].copy_from_slice(&1000u32.to_le_bytes());
        assert!(Manifest::decode(&bad).is_err());
        let mut bad = m.clone();
        bad[24] = 9;
        assert!(Manifest::decode(&bad).is_err());
        let mut bad = m;
        bad[16] = 1; // image size not a multiple of 512
        assert!(Manifest::decode(&bad).is_err());
        assert!(Manifest::new(3000, 0).is_err());
    }
}
