use std::collections::{BTreeMap, BTreeSet};

use crate::error::Result;
use crate::image::ZERO_HASH;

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
    /// [`BlobStore::get`] of several keys, in order; a store that can read them at once does.
    async fn get_many(&mut self, keys: &[String]) -> Result<Vec<Option<Vec<u8>>>> {
        let mut out = Vec::with_capacity(keys.len());
        for k in keys {
            out.push(self.get(k).await?);
        }
        Ok(out)
    }
    /// [`BlobStore::get_many`] as the blobs come: `f(i, blob)` once for each key `keys[i]`, in any
    /// order. A store that reads ahead (OPFS: the browser's I/O) keeps reading while `f` works on
    /// the ones before; by default, [`BlobStore::get_many`] of a few at a time.
    async fn get_each(
        &mut self,
        keys: &[String],
        f: &mut dyn FnMut(usize, Option<Vec<u8>>) -> Result<()>,
    ) -> Result<()> {
        for (b, batch) in keys.chunks(GET_EACH_BATCH).enumerate() {
            for (j, v) in self.get_many(batch).await?.into_iter().enumerate() {
                f(b * GET_EACH_BATCH + j, v)?;
            }
        }
        Ok(())
    }
    /// Removes a blob found corrupt, wherever this store keeps it ([`WithSharedChunks`]: the
    /// shared copy too), so that an import fetches it again.
    async fn discard(&mut self, key: &str) -> Result<()> {
        self.delete(key).await
    }
}

/// Keys [`BlobStore::get_each`]'s default reads at once.
const GET_EACH_BATCH: usize = 16;

/// A pod's snapshot store over an origin-wide chunk store: `chunks/<hash>` is written to
/// `shared` and read from it, or from `pod` where pods kept their chunks before; every other key
/// (the index, the manifests, exports) is the pod's. So the pods of an origin store each chunk
/// once and a second pod's import of a boot snapshot downloads none. `delete` and `list` of
/// chunks see only the pod's own old ones (its [`super::Snapshots::gc`]); the shared ones are
/// collected by [`sweep_shared`] over every pod's snapshots.
#[derive(Clone)]
pub struct WithSharedChunks<P, S> {
    pub pod: P,
    pub shared: S,
}

fn is_chunk(key: &str) -> bool {
    key.starts_with("chunks/")
}

impl<P: BlobStore, S: BlobStore> BlobStore for WithSharedChunks<P, S> {
    async fn get(&mut self, key: &str) -> Result<Option<Vec<u8>>> {
        if is_chunk(key)
            && let Some(v) = self.shared.get(key).await?
        {
            return Ok(Some(v));
        }
        self.pod.get(key).await
    }
    async fn get_many(&mut self, keys: &[String]) -> Result<Vec<Option<Vec<u8>>>> {
        let chunks: Vec<String> = keys.iter().filter(|k| is_chunk(k)).cloned().collect();
        let mut shared = self.shared.get_many(&chunks).await?.into_iter();
        let mut out = Vec::with_capacity(keys.len());
        for k in keys {
            let v = if is_chunk(k) {
                shared.next().flatten()
            } else {
                None
            };
            out.push(match v {
                Some(v) => Some(v),
                None => self.pod.get(k).await?,
            });
        }
        Ok(out)
    }
    async fn get_each(
        &mut self,
        keys: &[String],
        f: &mut dyn FnMut(usize, Option<Vec<u8>>) -> Result<()>,
    ) -> Result<()> {
        let at: Vec<usize> = (0..keys.len()).filter(|&i| is_chunk(&keys[i])).collect();
        let chunks: Vec<String> = at.iter().map(|&i| keys[i].clone()).collect();
        // (the chunks the shared store has not got: the pod's own, of pods before it)
        let mut rest: Vec<usize> = (0..keys.len()).filter(|&i| !is_chunk(&keys[i])).collect();
        self.shared
            .get_each(&chunks, &mut |j, v| match v {
                Some(v) => f(at[j], Some(v)),
                None => {
                    rest.push(at[j]);
                    Ok(())
                }
            })
            .await?;
        for i in rest {
            f(i, self.pod.get(&keys[i]).await?)?;
        }
        Ok(())
    }
    async fn put(&mut self, key: &str, data: &[u8]) -> Result<()> {
        if is_chunk(key) {
            self.shared.put(key, data).await
        } else {
            self.pod.put(key, data).await
        }
    }
    async fn contains(&mut self, key: &str) -> Result<bool> {
        Ok(is_chunk(key) && self.shared.contains(key).await? || self.pod.contains(key).await?)
    }
    async fn delete(&mut self, key: &str) -> Result<()> {
        self.pod.delete(key).await
    }
    async fn list(&mut self, prefix: &str) -> Result<Vec<String>> {
        self.pod.list(prefix).await
    }
    async fn discard(&mut self, key: &str) -> Result<()> {
        if is_chunk(key) {
            self.shared.delete(key).await?;
        }
        self.pod.delete(key).await
    }
}

impl<P: BlobStore, S: BlobStore> WithSharedChunks<P, S> {
    /// Moves the chunks the pod keeps in its own store (pods before the shared store did) to the
    /// shared one; returns how many. Run it after a snapshot is saved (its gc freed the unreferenced
    /// ones), not on every open: pods with many old chunks would make the boot wait.
    pub async fn migrate(&mut self) -> Result<usize> {
        let mut n = 0;
        for k in self.pod.list("chunks").await? {
            if !self.shared.contains(&k).await?
                && let Some(v) = self.pod.get(&k).await?
            {
                self.shared.put(&k, &v).await?;
            }
            self.pod.delete(&k).await?;
            n += 1;
        }
        Ok(n)
    }
}

/// Adds the chunk keys the snapshots in `snaps` reference to `live`.
pub async fn referenced_chunks<P: BlobStore>(
    snaps: &mut super::Snapshots<P>,
    live: &mut BTreeSet<String>,
) -> Result<()> {
    for s in snaps.list().await? {
        for id in s.volumes.values() {
            let m = snaps.manifest(id).await?;
            for i in 0..m.chunk_count() {
                if *m.hash(i) != ZERO_HASH {
                    live.insert(chunk_key(m.hash(i)));
                }
            }
        }
    }
    Ok(())
}

/// Deletes the chunks among `keys` (some of `shared.list("chunks")`) that are not in `live` (every pod's
/// [`referenced_chunks`], taken while nothing adds snapshots); returns (kept, deleted).
pub async fn sweep_shared<S: BlobStore>(
    shared: &mut S,
    live: &BTreeSet<String>,
    keys: &[String],
) -> Result<(usize, usize)> {
    let (mut kept, mut deleted) = (0, 0);
    for k in keys {
        if live.contains(k) {
            kept += 1;
        } else {
            shared.delete(k).await?;
            deleted += 1;
        }
    }
    Ok((kept, deleted))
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

/// `stored` decoded, if it is the chunk of hash `h` and length `len`.
fn verified(stored: &[u8], h: &[u8; 32], len: usize) -> Option<Vec<u8>> {
    decode_chunk(stored)
        .ok()
        .filter(|d| d.len() == len && crate::image::hash_chunk(d) == *h)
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
    match verified(&stored, h, len) {
        Some(data) => Ok(Some(data)),
        None => {
            // Gone, so that an import fetches it again (a boot snapshot's) and no other pod reads it.
            store.discard(&chunk_key(h)).await?;
            Err(crate::Error::Io(format!("chunk {} is corrupt", hex(h))))
        }
    }
}

/// A chunk's SHA-256, started as it is read back and taken once all are: in a browser the browser's
/// (WebCrypto, off the wasm thread while the next chunks are read and decoded), else computed here.
enum Digest {
    Done([u8; 32]),
    #[cfg(target_arch = "wasm32")]
    Pending(js_sys::Promise),
}

impl Digest {
    fn start(data: &[u8]) -> Self {
        #[cfg(target_arch = "wasm32")]
        if let Some(p) = crate::web::sha256(data) {
            return Self::Pending(p);
        }
        use sha2::{Digest as _, Sha256};
        Self::Done(Sha256::digest(data).into())
    }

    async fn finish(self) -> Result<[u8; 32]> {
        match self {
            Self::Done(h) => Ok(h),
            #[cfg(target_arch = "wasm32")]
            Self::Pending(p) => crate::web::sha256_result(p).await,
        }
    }
}

/// A chunk as [`get_chunks`] read it back.
enum ReadBack {
    /// Not stored.
    Absent,
    /// Stored, but it does not decode to its length.
    Undecodable,
    /// Its bytes, and their digest started.
    Decoded(Vec<u8>, Digest),
}

/// [`get_chunk`] of several chunks (hash, length), every read ahead where the store can
/// ([`BlobStore::get_each`]), each decoded as it comes and its hash computed meanwhile ([`Digest`]).
/// Every corrupt one is discarded before the error.
pub(crate) async fn get_chunks<S: BlobStore>(
    store: &mut S,
    wanted: &[([u8; 32], usize)],
) -> Result<Vec<Option<Vec<u8>>>> {
    let keys: Vec<String> = wanted.iter().map(|(h, _)| chunk_key(h)).collect();
    let mut read: Vec<ReadBack> = wanted.iter().map(|_| ReadBack::Absent).collect();
    store
        .get_each(&keys, &mut |i, stored| {
            read[i] = match stored.map(|s| decode_chunk(&s)) {
                None => ReadBack::Absent,
                Some(Ok(d)) if d.len() == wanted[i].1 => {
                    let digest = Digest::start(&d);
                    ReadBack::Decoded(d, digest)
                }
                Some(_) => ReadBack::Undecodable,
            };
            Ok(())
        })
        .await?;
    let mut out = Vec::with_capacity(wanted.len());
    let mut corrupt = 0;
    for ((h, _), r) in wanted.iter().zip(read) {
        let data = match r {
            ReadBack::Absent => {
                out.push(None);
                continue;
            }
            ReadBack::Decoded(d, digest) => (digest.finish().await? == *h).then_some(d),
            ReadBack::Undecodable => None,
        };
        if data.is_none() {
            store.discard(&chunk_key(h)).await?;
            corrupt += 1;
        }
        out.push(data);
    }
    if corrupt > 0 {
        return Err(crate::Error::Io(format!(
            "{corrupt} chunks corrupt (discarded)"
        )));
    }
    Ok(out)
}

/// Reads back the distinct non-zero chunks of `m` that `store` has, but those in `fresh` (just
/// stored, verified): a corrupt one, e.g. a write cut short where writes are not atomic (no
/// `createWritable`: iOS 18), is discarded so that an import fetches it again. Returns how many
/// were.
pub async fn discard_corrupt<S: BlobStore>(
    m: &crate::image::Manifest,
    store: &mut S,
    fresh: &std::collections::HashSet<crate::image::Hash>,
) -> Result<usize> {
    let mut seen = std::collections::HashSet::new();
    let wanted: Vec<usize> = (0..m.chunk_count())
        .filter(|&i| {
            let h = m.hash(i);
            *h != ZERO_HASH && !fresh.contains(h) && seen.insert(*h)
        })
        .collect();
    let mut discarded = 0;
    for batch in wanted.chunks(16) {
        let keys: Vec<String> = batch.iter().map(|&i| chunk_key(m.hash(i))).collect();
        for (&i, stored) in batch.iter().zip(store.get_many(&keys).await?) {
            if let Some(s) = stored
                && verified(&s, m.hash(i), m.chunk_len(i)).is_none()
            {
                store.discard(&chunk_key(m.hash(i))).await?;
                discarded += 1;
            }
        }
    }
    Ok(discarded)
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
