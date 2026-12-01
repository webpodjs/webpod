//! Importing published snapshot volumes (e.g. `webpod-build snapshot` boot snapshots on a CDN)
//! into a local store, chunk by chunk over range requests.

use std::future::Future;
use std::pin::Pin;
use std::task::Poll;

use super::store::{BlobStore, chunk_key, put_chunk};
use crate::error::{Error, Result};
use crate::image::{Manifest, PackedFetcher, RangeFetcher, ZERO_HASH, hash_chunk};

/// The distinct non-zero chunks of `manifest` that `store` lacks, by first index.
async fn missing_chunks<S: BlobStore>(manifest: &Manifest, store: &mut S) -> Result<Vec<usize>> {
    let mut missing = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for i in 0..manifest.chunk_count() {
        let h = manifest.hash(i);
        if *h != ZERO_HASH && seen.insert(*h) && !store.contains(&chunk_key(h)).await? {
            missing.push(i);
        }
    }
    Ok(missing)
}

/// Runs `futs` concurrently (single-threaded: concurrent fetches in the browser).
pub(crate) async fn join_all<F: Future>(futs: Vec<F>) -> Vec<F::Output> {
    let mut futs: Vec<Pin<Box<F>>> = futs.into_iter().map(Box::pin).collect();
    let mut out: Vec<Option<F::Output>> = futs.iter().map(|_| None).collect();
    std::future::poll_fn(|cx| {
        let mut pending = false;
        for (f, o) in futs.iter_mut().zip(out.iter_mut()) {
            if o.is_none() {
                match f.as_mut().poll(cx) {
                    Poll::Ready(v) => *o = Some(v),
                    Poll::Pending => pending = true,
                }
            }
        }
        if pending {
            Poll::Pending
        } else {
            Poll::Ready(())
        }
    })
    .await;
    out.into_iter().map(|o| o.expect("ready")).collect()
}

/// [`import_volume`] from the volume's pack (`.wpz`, read through `pack`): the missing chunks'
/// pack ranges, coalesced (a fresh sparse RAM image is a few ranges, its zero chunks taking no
/// room in the pack), up to `max_fetch` bytes each and `parallel` at a time, each through a
/// fetcher of its own from `fetcher`. The pack's index is loaded only if a chunk is missing.
/// `on_chunk` gets every chunk downloaded (first index, verified data), which is stored too
/// unless `persist` is false (the caller stores it later). Returns the bytes of the ranges
/// downloaded; the index's, when this loaded it, are counted in `pack.transferred()` instead.
#[allow(clippy::too_many_arguments)]
pub async fn import_packed<F: RangeFetcher, S: BlobStore>(
    pack: &mut PackedFetcher<F>,
    fetcher: impl Fn() -> F,
    manifest: &Manifest,
    store: &mut S,
    max_fetch: usize,
    parallel: usize,
    persist: bool,
    mut on_chunk: impl FnMut(usize, Vec<u8>),
) -> Result<u64> {
    let missing = missing_chunks(manifest, store).await?;
    if missing.is_empty() {
        return Ok(0);
    }
    pack.load().await?;
    let spans = pack.spans(&missing, max_fetch as u64)?;
    let mut fetched = 0;
    for group in spans.chunks(parallel.max(1)) {
        let reads = group
            .iter()
            .map(|s| {
                let mut f = fetcher();
                async move { f.fetch(s.offset, s.len as usize).await }
            })
            .collect();
        for (s, data) in group.iter().zip(join_all(reads).await) {
            let data = data?;
            if data.len() as u64 != s.len {
                return Err(Error::Io(format!(
                    "short read of pack bytes {}+{}",
                    s.offset, s.len
                )));
            }
            for &i in &s.chunks {
                let chunk = pack.decode(i, s.offset, &data)?;
                let h = *manifest.hash(i);
                if hash_chunk(&chunk) != h {
                    return Err(Error::Io(format!("chunk {i}: hash mismatch")));
                }
                if persist {
                    put_chunk(store, &h, &chunk).await?;
                }
                on_chunk(i, chunk);
            }
            fetched += s.len;
        }
    }
    Ok(fetched)
}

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
    let missing = missing_chunks(manifest, store).await?;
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
    fn a_chunk_cut_short_is_discarded_then_fetched_again() {
        let mut ram = vec![0u8; 1 << 20];
        ram[..100_000].fill(3);
        ram[600_000..610_000].fill(4);
        let m = Manifest::build(&ram, 65536).unwrap();
        let mut store = MemoryBlobStore::default();
        let mut blob = Blob(ram.clone(), vec![]);
        block_on(import_volume(&mut blob, &m, &mut store, 4 << 20)).unwrap();
        // Half of chunk 9's file, as a write cut short leaves it (no createWritable): there for
        // the import, not for the read back.
        let key = chunk_key(m.hash(9));
        let whole = store.blobs[&key].clone();
        store
            .blobs
            .insert(key.clone(), whole[..whole.len() / 2].to_vec());
        assert_eq!(
            block_on(import_volume(&mut blob, &m, &mut store, 4 << 20)).unwrap(),
            0
        );
        let fresh = std::collections::HashSet::new();
        assert_eq!(
            block_on(super::super::discard_corrupt(&m, &mut store, &fresh)).unwrap(),
            1
        );
        assert_eq!(
            block_on(import_volume(&mut blob, &m, &mut store, 4 << 20)).unwrap(),
            65536,
            "chunk 9 again"
        );
        assert_eq!(store.blobs[&key], whole);
        let mut back = vec![0u8; 1 << 20];
        block_on(restore_ram(&m, &mut store, &mut back, true)).unwrap();
        assert_eq!(back, ram);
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

    /// A fetcher of a shared blob that logs its reads.
    struct Shared(
        std::rc::Rc<Vec<u8>>,
        std::rc::Rc<std::cell::RefCell<Vec<(u64, usize)>>>,
    );

    impl RangeFetcher for Shared {
        async fn fetch(&mut self, offset: u64, len: usize) -> Result<Vec<u8>> {
            self.1.borrow_mut().push((offset, len));
            Ok(self.0[offset as usize..offset as usize + len].to_vec())
        }
    }

    #[test]
    fn packed_import_reads_the_pack_in_few_ranges() {
        // Sparse RAM: three non-zero runs far apart, one chunk repeated.
        let mut ram = vec![0u8; 1 << 20];
        for (i, b) in ram[..100_000].iter_mut().enumerate() {
            *b = (i % 251) as u8;
        }
        ram[600_000..610_000].fill(4);
        let (a, b) = ram.split_at_mut(15 * 65536);
        b[..65536].copy_from_slice(&a[..65536]); // chunk 15 repeats chunk 0
        let m = Manifest::build(&ram, 65536).unwrap();
        let pack = std::rc::Rc::new(crate::image::pack(&mut &ram[..], &m, 6).unwrap());
        let log = std::rc::Rc::default();
        let fetcher = || Shared(pack.clone(), std::rc::Rc::clone(&log));
        let mut pf = crate::image::PackedFetcher::new(fetcher(), &m);
        let mut store = MemoryBlobStore::default();
        let mut seen = Vec::new();
        let n = block_on(import_packed(
            &mut pf,
            fetcher,
            &m,
            &mut store,
            4 << 20,
            4,
            true,
            |i, d| {
                assert_eq!(d, &ram[i * 65536..(i + 1) * 65536]);
                seen.push(i);
            },
        ))
        .unwrap();
        assert_eq!(seen, [0, 1, 9], "each distinct chunk once");
        assert_eq!(
            log.borrow().len(),
            2,
            "the index, then back to back in the pack: one read"
        );
        assert_eq!(n, log.borrow()[1].1 as u64);
        let mut fresh = vec![0u8; ram.len()];
        block_on(restore_ram(&m, &mut store, &mut fresh, true)).unwrap();
        assert_eq!(fresh, ram);
        // Nothing missing: nothing read, not even the index.
        log.borrow_mut().clear();
        let mut pf2 = crate::image::PackedFetcher::new(fetcher(), &m);
        let again = block_on(import_packed(
            &mut pf2,
            fetcher,
            &m,
            &mut store,
            4 << 20,
            4,
            true,
            |_, _| {},
        ));
        assert_eq!(again.unwrap(), 0);
        assert!(log.borrow().is_empty());
        // Small ranges: one per chunk, fetched concurrently, same result (index already loaded).
        let mut store = MemoryBlobStore::default();
        block_on(import_packed(
            &mut pf,
            fetcher,
            &m,
            &mut store,
            1,
            2,
            true,
            |_, _| {},
        ))
        .unwrap();
        assert_eq!(log.borrow().len(), 3);
        block_on(restore_ram(&m, &mut store, &mut fresh, false)).unwrap();
        assert_eq!(fresh, ram);
        // Not persisted: handed over only.
        let mut empty = MemoryBlobStore::default();
        let mut got = 0;
        block_on(import_packed(
            &mut pf,
            fetcher,
            &m,
            &mut empty,
            4 << 20,
            4,
            false,
            |_, _| got += 1,
        ))
        .unwrap();
        assert_eq!((got, empty.blobs.len()), (3, 0));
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
