use std::collections::{BTreeMap, BTreeSet};

use super::ram_pack::{index, pack_key};
use crate::error::Result;
use crate::image::{Manifest, ZERO_HASH};

/// [`BlobStore::with_blob`]'s reader of the blob: a copy of `len` bytes at `offset`, `None` past its
/// end.
pub type ReadRange<'a> = &'a dyn Fn(u64, usize) -> Option<Vec<u8>>;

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
    /// [`BlobStore::contains`] of several keys, in order; a store that can look them up at once does.
    async fn contains_many(&mut self, keys: &[String]) -> Result<Vec<bool>> {
        let mut out = Vec::with_capacity(keys.len());
        for k in keys {
            out.push(self.contains(k).await?);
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
    /// A blob read whole and handed out in ranges: `f(size, read)`, `read(offset, len)` a copy of
    /// that range (`None` past its end), the blob held where the store keeps it (OPFS: the
    /// browser's memory, not wasm's) while `f` runs. False when there is none.
    async fn with_blob(
        &mut self,
        key: &str,
        f: &mut dyn FnMut(u64, ReadRange<'_>) -> Result<()>,
    ) -> Result<bool> {
        let Some(b) = self.get(key).await? else {
            return Ok(false);
        };
        f(b.len() as u64, &|o, n| {
            let o = usize::try_from(o).ok()?;
            b.get(o..o.checked_add(n)?).map(<[u8]>::to_vec)
        })?;
        Ok(true)
    }
    /// Stores the RAM pack of `m` ([`super::ram_pack`]) from its chunk blobs in this store; false
    /// when one is not there (or the store keeps no packs). By default read and written whole.
    async fn put_ram_pack(&mut self, m: &Manifest) -> Result<bool> {
        super::ram_pack::put_ram_pack_whole(self, m).await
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

/// A RAM pack's key ([`super::ram_pack`]): in the shared store alone, as its chunks are.
fn is_pack(key: &str) -> bool {
    key.starts_with("packs/")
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
        if is_chunk(key) || is_pack(key) {
            self.shared.put(key, data).await
        } else {
            self.pod.put(key, data).await
        }
    }
    async fn with_blob(
        &mut self,
        key: &str,
        f: &mut dyn FnMut(u64, ReadRange<'_>) -> Result<()>,
    ) -> Result<bool> {
        if is_pack(key) {
            return self.shared.with_blob(key, f).await;
        }
        if is_chunk(key) && self.shared.with_blob(key, f).await? {
            return Ok(true);
        }
        self.pod.with_blob(key, f).await
    }
    /// From the shared chunks (a pod's own old ones make none).
    async fn put_ram_pack(&mut self, m: &Manifest) -> Result<bool> {
        self.shared.put_ram_pack(m).await
    }
    async fn contains(&mut self, key: &str) -> Result<bool> {
        Ok(is_chunk(key) && self.shared.contains(key).await? || self.pod.contains(key).await?)
    }
    async fn contains_many(&mut self, keys: &[String]) -> Result<Vec<bool>> {
        let at: Vec<usize> = (0..keys.len()).filter(|&i| is_chunk(&keys[i])).collect();
        let chunks: Vec<String> = at.iter().map(|&i| keys[i].clone()).collect();
        let mut out = vec![false; keys.len()];
        for (&i, has) in at.iter().zip(self.shared.contains_many(&chunks).await?) {
            out[i] = has;
        }
        // (the others in the pod's own store: its own keys, and chunks of pods from before the shared store)
        let rest: Vec<usize> = (0..keys.len()).filter(|&i| !out[i]).collect();
        let rest_keys: Vec<String> = rest.iter().map(|&i| keys[i].clone()).collect();
        for (&i, has) in rest.iter().zip(self.pod.contains_many(&rest_keys).await?) {
            out[i] = has;
        }
        Ok(out)
    }
    async fn delete(&mut self, key: &str) -> Result<()> {
        self.pod.delete(key).await
    }
    async fn list(&mut self, prefix: &str) -> Result<Vec<String>> {
        self.pod.list(prefix).await
    }
    async fn discard(&mut self, key: &str) -> Result<()> {
        if is_chunk(key) || is_pack(key) {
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

/// Adds the chunk keys the snapshots in `snaps` reference to `live`, and the keys of their
/// volumes' RAM packs ([`super::ram_pack`]: a RAM's, where one was written).
pub async fn referenced_chunks<P: BlobStore>(
    snaps: &mut super::Snapshots<P>,
    live: &mut BTreeSet<String>,
) -> Result<()> {
    for s in snaps.list().await? {
        for id in s.volumes.values() {
            let m = snaps.manifest(id).await?;
            live.insert(pack_key(&m));
            for i in 0..m.chunk_count() {
                if *m.hash(i) != ZERO_HASH {
                    live.insert(chunk_key(m.hash(i)));
                }
            }
        }
    }
    Ok(())
}

/// Deletes the chunks among `keys` (some of `shared.list("chunks")`, or of its `"packs"`) that are not in `live` (every pod's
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

/// What [`get_chunks_packed`] found of a RAM pack.
enum Packed {
    /// None whole (none, or one cut short: its header is written last).
    Absent,
    /// One whole, but a chunk of it does not decode to its length.
    Wrong,
    /// Its chunks decoded, their digests started.
    Read(Vec<(Vec<u8>, Digest)>),
}

/// [`get_chunks`] of the chunks of `m` in `wanted` from `m`'s RAM pack ([`super::ram_pack`]), read in
/// one: each decoded and its digest checked as there. `None` when `store` has no pack that is
/// `m`'s, whole and right: the chunks are to be read one by one then (their blobs are the store's
/// own; a pack is only a cache of them).
pub(crate) async fn get_chunks_packed<S: BlobStore>(
    store: &mut S,
    m: &Manifest,
    wanted: &[([u8; 32], usize)],
) -> Result<Option<Vec<Vec<u8>>>> {
    let mut found = Packed::Absent;
    store
        .with_blob(&pack_key(m), &mut |size, read| {
            let Some(at) = index(read, size, m) else {
                return Ok(());
            };
            let mut got = Vec::with_capacity(wanted.len());
            for (h, len) in wanted {
                let Some(d) = at
                    .get(h)
                    .and_then(|&(o, n)| read(o, n as usize))
                    .and_then(|s| decode_chunk(&s).ok())
                    .filter(|d| d.len() == *len)
                else {
                    found = Packed::Wrong;
                    return Ok(());
                };
                let digest = Digest::start(&d);
                got.push((d, digest));
            }
            found = Packed::Read(got);
            Ok(())
        })
        .await?;
    let mut out = Vec::with_capacity(wanted.len());
    match found {
        Packed::Absent => return Ok(None),
        Packed::Wrong => {}
        Packed::Read(got) => {
            for ((h, _), (d, digest)) in wanted.iter().zip(got) {
                if digest.finish().await? != *h {
                    break;
                }
                out.push(d);
            }
        }
    }
    if out.len() < wanted.len() {
        // A pack whole (its header is written last) but wrong: gone, for one to be written again.
        store.discard(&pack_key(m)).await?;
        return Ok(None);
    }
    Ok(Some(out))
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
