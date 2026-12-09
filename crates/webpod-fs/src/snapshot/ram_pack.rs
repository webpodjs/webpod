//! RAM packs (docs/design/snapshot.md, "RAM packs"): a RAM manifest's distinct non-zero chunks,
//! their stored bytes back to back in one blob, `packs/<manifest id>`, so that a warm boot reads
//! its RAM back in one read instead of one per chunk. A pack is a cache: the chunk blobs stay the
//! store's own, a pack is written from them (after the resume), and one that is missing, cut
//! short or wrong is read past.
//!
//! Layout (little-endian):
//!
//! | Offset | Field |
//! |---|---|
//! | 0 | magic `"WPRP"` |
//! | 4 | u32 version = 1 |
//! | 8 | u32 chunk count `n` |
//! | 12 | u32 reserved, 0 |
//! | 16 | 32-byte manifest id (the SHA-256 of the manifest's encoding) |
//! | 48 | per chunk, 48 bytes: its 32-byte hash, u64 offset in the pack, u32 stored length, u32 reserved |
//! | 48 + 48 n | the chunks' stored bytes, as their blobs (`encode_chunk`'s) |
//!
//! The chunks are the manifest's distinct non-zero ones, in the order of their first index.

use std::collections::{HashMap, HashSet};

use super::store::{BlobStore, ReadRange, chunk_key};
use crate::error::Result;
use crate::image::{Hash, Manifest, ZERO_HASH};

const MAGIC: &[u8; 4] = b"WPRP";
const VERSION: u32 = 1;
const HEADER: usize = 48;
const ENTRY: usize = 48;

/// The key of `m`'s pack.
pub(crate) fn pack_key(m: &Manifest) -> String {
    format!("packs/{}", m.id())
}

/// The distinct non-zero chunks of `m` (hash, length), in the order of their first index.
pub(crate) fn chunks_of(m: &Manifest) -> Vec<(Hash, usize)> {
    let mut seen = HashSet::new();
    (0..m.chunk_count())
        .filter(|&i| *m.hash(i) != ZERO_HASH && seen.insert(*m.hash(i)))
        .map(|i| (*m.hash(i), m.chunk_len(i)))
        .collect()
}

/// The length of `m`'s pack's header and index.
#[cfg(target_arch = "wasm32")]
pub(crate) fn head_len(m: &Manifest) -> usize {
    HEADER + ENTRY * chunks_of(m).len()
}

/// The header and index of `m`'s pack whose chunks are stored in `sizes` bytes each (in
/// [`chunks_of`]'s order); the stored chunks follow it.
pub(crate) fn header(m: &Manifest, sizes: &[(Hash, u32)]) -> Vec<u8> {
    let mut out = Vec::with_capacity(HEADER + ENTRY * sizes.len());
    out.extend_from_slice(MAGIC);
    out.extend_from_slice(&VERSION.to_le_bytes());
    out.extend_from_slice(&(sizes.len() as u32).to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&id_bytes(m));
    let mut off = (HEADER + ENTRY * sizes.len()) as u64;
    for (h, n) in sizes {
        out.extend_from_slice(h);
        out.extend_from_slice(&off.to_le_bytes());
        out.extend_from_slice(&n.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        off += u64::from(*n);
    }
    out
}

fn id_bytes(m: &Manifest) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    Sha256::digest(m.encode()).into()
}

/// Where each chunk of `m` is in a pack of `size` bytes that `read(offset, len)` reads: hash ->
/// (offset, stored length), if it is `m`'s, whole and of every chunk.
pub(crate) fn index(
    read: ReadRange<'_>,
    size: u64,
    m: &Manifest,
) -> Option<HashMap<Hash, (u64, u32)>> {
    let h = read(0, HEADER)?;
    let u32_at = |b: &[u8], o: usize| u32::from_le_bytes(b[o..o + 4].try_into().unwrap());
    if &h[..4] != MAGIC || u32_at(&h, 4) != VERSION || h[16..48] != id_bytes(m) {
        return None;
    }
    let n = u32_at(&h, 8) as usize;
    let want = chunks_of(m);
    if n != want.len() {
        return None;
    }
    let entries = read(HEADER as u64, ENTRY * n)?;
    let mut at = HashMap::with_capacity(n);
    for e in entries.chunks(ENTRY) {
        let hash: Hash = e[..32].try_into().unwrap();
        let off = u64::from_le_bytes(e[32..40].try_into().unwrap());
        let len = u32_at(e, 40);
        if off.checked_add(u64::from(len)).is_none_or(|end| end > size) {
            return None;
        }
        at.insert(hash, (off, len));
    }
    want.iter().all(|(h, _)| at.contains_key(h)).then_some(at)
}

/// Stores `m`'s pack in `store` from its chunk blobs there, read and written whole (a store that
/// can do better does: [`BlobStore::put_ram_pack`]). False when a chunk is not there.
pub(crate) async fn put_ram_pack_whole<S: BlobStore + ?Sized>(
    store: &mut S,
    m: &Manifest,
) -> Result<bool> {
    let chunks = chunks_of(m);
    let mut stored = Vec::with_capacity(chunks.len());
    for (h, _) in &chunks {
        match store.get(&chunk_key(h)).await? {
            Some(b) => stored.push(b),
            None => return Ok(false),
        }
    }
    let sizes: Vec<(Hash, u32)> = chunks
        .iter()
        .zip(&stored)
        .map(|((h, _), b)| (*h, b.len() as u32))
        .collect();
    let mut pack = header(m, &sizes);
    for b in stored {
        pack.extend_from_slice(&b);
    }
    store.put(&pack_key(m), &pack).await?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::super::store::{MemoryBlobStore, encode_chunk};
    use super::super::{LoadedRam, snapshot_ram};
    use super::*;
    use crate::testutil::block_on;

    /// 1 MiB of RAM in 64 KiB chunks: 10 distinct non-zero ones (one twice), the rest zeros.
    fn ram() -> (Vec<u8>, MemoryBlobStore, Manifest) {
        let mut ram = vec![0u8; 1 << 20];
        for c in 0..10usize {
            for (k, b) in ram[c * 65536..(c + 1) * 65536].iter_mut().enumerate() {
                *b = ((k * 31 + c * 7) % 251) as u8 + 1;
            }
        }
        let first = ram[..65536].to_vec();
        ram[12 * 65536..13 * 65536].copy_from_slice(&first);
        let mut store = MemoryBlobStore::default();
        let m = block_on(snapshot_ram(
            &mut ram.clone(),
            1 << 20,
            &mut store,
            65536,
            None,
        ))
        .unwrap();
        (ram, store, m)
    }

    fn filled(l: &LoadedRam) -> Vec<u8> {
        let mut back = vec![0u8; 1 << 20];
        l.fill(&mut back, true).unwrap();
        back
    }

    #[test]
    fn a_pack_is_read_in_one_and_restores_the_same() {
        let (ram, mut store, m) = ram();
        assert_eq!(chunks_of(&m).len(), 10);
        let loose = block_on(LoadedRam::load(&m, &mut store)).unwrap();
        assert!(!loose.packed(), "no pack yet: the chunks one by one");
        assert!(block_on(store.put_ram_pack(&m)).unwrap());
        let packed = block_on(LoadedRam::load(&m, &mut store)).unwrap();
        assert!(packed.packed());
        assert_eq!(filled(&packed), ram);
        assert_eq!(filled(&loose), ram);
    }

    #[test]
    fn a_wrong_or_partial_pack_is_read_past() {
        let (ram, mut store, m) = ram();
        assert!(block_on(store.put_ram_pack(&m)).unwrap());
        let key = pack_key(&m);
        let pack = store.blobs[&key].clone();
        let bad = |store: &mut MemoryBlobStore, b: Vec<u8>| {
            store.blobs.insert(key.clone(), b);
            let l = block_on(LoadedRam::load(&m, store)).unwrap();
            assert!(!l.packed());
            assert_eq!(filled(&l), ram);
        };
        // Cut short (a write that did not finish), its header not written yet, empty.
        bad(&mut store, pack[..pack.len() / 2].to_vec());
        bad(&mut store, [vec![0; 48], pack[48..].to_vec()].concat());
        bad(&mut store, Vec::new());
        // A chunk's bytes that decode to another chunk's: its hash finds it.
        let (o, n) = index(
            &|o, n| pack.get(o as usize..o as usize + n).map(<[u8]>::to_vec),
            pack.len() as u64,
            &m,
        )
        .unwrap()[&chunks_of(&m)[3].0];
        let other = encode_chunk(&ram[..65536]);
        if other.len() == n as usize {
            let mut b = pack.clone();
            b[o as usize..o as usize + n as usize].copy_from_slice(&other);
            bad(&mut store, b);
        }
        let mut b = pack.clone();
        let last = b.len() - 1;
        b[last] ^= 0x5a;
        bad(&mut store, b);
        // Another RAM's pack under this one's key.
        let mut ram2 = ram.clone();
        ram2[0] ^= 1;
        let m2 = block_on(snapshot_ram(&mut ram2, 1 << 20, &mut store, 65536, None)).unwrap();
        assert!(block_on(store.put_ram_pack(&m2)).unwrap());
        let other_pack = store.blobs[&pack_key(&m2)].clone();
        bad(&mut store, other_pack);
    }

    #[test]
    fn an_import_reads_back_the_chunks_not_the_pack() {
        let (_, mut store, m) = ram();
        assert!(block_on(store.put_ram_pack(&m)).unwrap());
        let k = chunk_key(&chunks_of(&m)[2].0);
        let v = store.blobs[&k].clone();
        store.blobs.insert(k.clone(), v[..v.len() / 2].to_vec());
        assert!(block_on(LoadedRam::load(&m, &mut store)).unwrap().packed());
        assert!(block_on(LoadedRam::assemble(&m, &HashMap::new(), &mut store)).is_err());
        assert!(
            !store.blobs.contains_key(&k),
            "the chunk cut short is gone, for the import to fetch again"
        );
    }

    #[test]
    fn no_pack_without_every_chunk() {
        let (_, mut store, m) = ram();
        store.blobs.remove(&chunk_key(&chunks_of(&m)[5].0));
        assert!(!block_on(store.put_ram_pack(&m)).unwrap());
        assert!(!store.blobs.contains_key(&pack_key(&m)));
    }
}
