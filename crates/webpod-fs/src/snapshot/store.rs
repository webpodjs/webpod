use std::collections::BTreeMap;

use crate::error::Result;

/// A key -> bytes store (an OPFS directory tree in the browser). Keys are `/`-separated paths
/// of `[A-Za-z0-9._-]` components.
#[allow(async_fn_in_trait)]
pub trait BlobStore {
    async fn get(&mut self, key: &str) -> Result<Option<Vec<u8>>>;
    async fn put(&mut self, key: &str, data: &[u8]) -> Result<()>;
    async fn contains(&mut self, key: &str) -> Result<bool>;
    async fn delete(&mut self, key: &str) -> Result<()>;
    /// Keys directly under `prefix` (`"chunks"` -> `["chunks/ab..", ...]`).
    async fn list(&mut self, prefix: &str) -> Result<Vec<String>>;
}

/// In-memory blob store.
#[derive(Debug, Default, Clone)]
pub struct MemoryBlobStore {
    pub blobs: BTreeMap<String, Vec<u8>>,
}

impl BlobStore for MemoryBlobStore {
    async fn get(&mut self, key: &str) -> Result<Option<Vec<u8>>> {
        Ok(self.blobs.get(key).cloned())
    }
    async fn put(&mut self, key: &str, data: &[u8]) -> Result<()> {
        self.blobs.insert(key.to_string(), data.to_vec());
        Ok(())
    }
    async fn contains(&mut self, key: &str) -> Result<bool> {
        Ok(self.blobs.contains_key(key))
    }
    async fn delete(&mut self, key: &str) -> Result<()> {
        self.blobs.remove(key);
        Ok(())
    }
    async fn list(&mut self, prefix: &str) -> Result<Vec<String>> {
        let p = format!("{prefix}/");
        Ok(self
            .blobs
            .keys()
            .filter(|k| k.starts_with(&p) && !k[p.len()..].contains('/'))
            .cloned()
            .collect())
    }
}

/// Chunk value encodings (first byte).
const RAW: u8 = 0;
const LZ4: u8 = 1;

/// Encodes a chunk for storage: lz4 (with the size prepended) when it saves at least 1/8,
/// else raw. RAM compresses ~2.6x this way; already-compressed data is stored as is.
pub fn encode_chunk(data: &[u8]) -> Vec<u8> {
    let z = lz4_flex::block::compress_prepend_size(data);
    if z.len() < data.len() - data.len() / 8 {
        let mut v = Vec::with_capacity(z.len() + 1);
        v.push(LZ4);
        v.extend_from_slice(&z);
        v
    } else {
        let mut v = Vec::with_capacity(data.len() + 1);
        v.push(RAW);
        v.extend_from_slice(data);
        v
    }
}

/// Decodes a stored chunk.
pub fn decode_chunk(stored: &[u8]) -> Result<Vec<u8>> {
    match stored.split_first() {
        Some((&RAW, rest)) => Ok(rest.to_vec()),
        Some((&LZ4, rest)) => lz4_flex::block::decompress_size_prepended(rest)
            .map_err(|e| crate::Error::Io(format!("bad chunk: {e}"))),
        _ => Err(crate::Error::Io("bad chunk encoding".into())),
    }
}

/// Stores a chunk (encoded) unless the store already has it.
pub(crate) async fn put_chunk<S: BlobStore>(
    store: &mut S,
    h: &[u8; 32],
    data: &[u8],
) -> Result<()> {
    let k = chunk_key(h);
    if !store.contains(&k).await? {
        store.put(&k, &encode_chunk(data)).await?;
    }
    Ok(())
}

/// Loads and verifies a chunk: `None` if absent, an error if corrupt.
pub(crate) async fn get_chunk<S: BlobStore>(
    store: &mut S,
    h: &[u8; 32],
    len: usize,
) -> Result<Option<Vec<u8>>> {
    let Some(stored) = store.get(&chunk_key(h)).await? else {
        return Ok(None);
    };
    let data = decode_chunk(&stored)?;
    if data.len() != len || crate::image::hash_chunk(&data) != *h {
        return Err(crate::Error::Io(format!("chunk {} is corrupt", hex(h))));
    }
    Ok(Some(data))
}

pub(crate) fn hex(h: &[u8]) -> String {
    h.iter().map(|b| format!("{b:02x}")).collect()
}

pub(crate) fn chunk_key(h: &[u8; 32]) -> String {
    format!("chunks/{}", hex(h))
}

pub(crate) fn manifest_key(id: &str) -> String {
    format!("manifests/{id}")
}
