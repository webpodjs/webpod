//! Importing published snapshot volumes (e.g. `webpod-build snapshot` boot snapshots on a CDN)
//! into a local store, chunk by chunk over range requests.

use super::store::{BlobStore, chunk_key, put_chunk};
use crate::error::{Error, Result};
use crate::image::{Manifest, RangeFetcher, ZERO_HASH, hash_chunk};

/// Downloads every distinct non-zero chunk of `manifest` that `store` lacks, through `fetcher`
/// (the volume's blob), coalescing consecutive chunks into requests of at most `max_fetch` bytes
/// and verifying each. Returns the bytes downloaded (0 when everything was already there).
pub async fn import_volume<F: RangeFetcher, S: BlobStore>(
    fetcher: &mut F,
    manifest: &Manifest,
    store: &mut S,
    max_fetch: usize,
) -> Result<u64> {
    let cs = manifest.chunk_size() as usize;
    let per = (max_fetch / cs).max(1);
    let mut missing = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for i in 0..manifest.chunk_count() {
        let h = manifest.hash(i);
        if *h != ZERO_HASH && seen.insert(*h) && !store.contains(&chunk_key(h)).await? {
            missing.push(i);
        }
    }
    let mut fetched = 0u64;
    let mut k = 0;
    while k < missing.len() {
        let first = missing[k];
        let mut n = 1;
        while k + n < missing.len() && missing[k + n] == first + n && n < per {
            n += 1;
        }
        let len: usize = (first..first + n).map(|i| manifest.chunk_len(i)).sum();
        let data = fetcher.fetch(first as u64 * cs as u64, len).await?;
        if data.len() != len {
            return Err(Error::Io(format!(
                "short read for chunks {first}..{}",
                first + n
            )));
        }
        let mut pos = 0;
        for i in first..first + n {
            let chunk = &data[pos..pos + manifest.chunk_len(i)];
            pos += chunk.len();
            let h = *manifest.hash(i);
            if hash_chunk(chunk) != h {
                return Err(Error::Io(format!("chunk {i}: hash mismatch")));
            }
            put_chunk(store, &h, chunk).await?;
        }
        fetched += len as u64;
        k += n;
    }
    Ok(fetched)
}

#[cfg(test)]
mod tests {
    use super::super::store::MemoryBlobStore;
    use super::super::{restore_ram, snapshot_ram};
    use super::*;
    use crate::testutil::block_on;

    struct Blob(Vec<u8>, Vec<(u64, usize)>);

    impl RangeFetcher for Blob {
        async fn fetch(&mut self, offset: u64, len: usize) -> Result<Vec<u8>> {
            self.1.push((offset, len));
            Ok(self.0[offset as usize..offset as usize + len].to_vec())
        }
    }

    #[test]
    fn imports_only_missing_nonzero_chunks_then_restores() {
        let mut ram = vec![0u8; 1 << 20];
        ram[..100_000].fill(3);
        ram[600_000..610_000].fill(4);
        let m = Manifest::build(&ram, 65536).unwrap();
        let mut store = MemoryBlobStore::default();
        let mut blob = Blob(ram.clone(), vec![]);
        let n = block_on(import_volume(&mut blob, &m, &mut store, 4 << 20)).unwrap();
        assert_eq!(n, 3 * 65536); // chunks 0, 1 (one request) and 9
        assert_eq!(blob.1.len(), 2);
        assert_eq!(
            block_on(import_volume(&mut blob, &m, &mut store, 4 << 20)).unwrap(),
            0,
            "second import is free"
        );
        let mut fresh = vec![0u8; 1 << 20];
        block_on(restore_ram(&m, &mut store, &mut fresh, true)).unwrap();
        assert_eq!(fresh, ram);
        // A snapshot taken locally of the same RAM shares the imported chunks.
        let before = store.blobs.len();
        block_on(snapshot_ram(&mut ram, 1 << 20, &mut store, 65536, None)).unwrap();
        assert_eq!(store.blobs.len(), before);
    }

    #[test]
    fn repeated_chunks_are_fetched_once() {
        let mut ram = vec![7u8; 4 * 65536];
        ram[65536..131072].fill(8);
        let m = Manifest::build(&ram, 65536).unwrap();
        let mut store = MemoryBlobStore::default();
        let mut blob = Blob(ram.clone(), vec![]);
        let n = block_on(import_volume(&mut blob, &m, &mut store, 1 << 20)).unwrap();
        assert_eq!(n, 2 * 65536);
        assert_eq!(blob.1, vec![(0, 2 * 65536)]);
        let mut fresh = vec![0u8; ram.len()];
        block_on(restore_ram(&m, &mut store, &mut fresh, true)).unwrap();
        assert_eq!(fresh, ram);
    }

    #[test]
    fn corrupt_downloads_are_rejected() {
        let mut ram = vec![5u8; 131072];
        ram[65536..].fill(9);
        let m = Manifest::build(&ram, 65536).unwrap();
        let mut bad = ram.clone();
        bad[70_000] = 6;
        let mut store = MemoryBlobStore::default();
        assert!(
            block_on(import_volume(
                &mut Blob(bad, vec![]),
                &m,
                &mut store,
                1 << 20
            ))
            .is_err()
        );
    }
}
