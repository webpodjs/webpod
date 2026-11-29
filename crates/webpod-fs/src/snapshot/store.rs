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

pub(crate) fn hex(h: &[u8]) -> String {
    h.iter().map(|b| format!("{b:02x}")).collect()
}

pub(crate) fn chunk_key(h: &[u8; 32]) -> String {
    format!("chunks/{}", hex(h))
}

pub(crate) fn manifest_key(id: &str) -> String {
    format!("manifests/{id}")
}
