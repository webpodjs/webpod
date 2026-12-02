use std::collections::{HashMap, VecDeque};
use std::rc::Rc;

use super::manifest::{Hash, Manifest, ZERO_HASH, hash_chunk};
use crate::chunk::split;
use crate::device::{BlockDevice, Geometry};
use crate::error::{Error, Result};

/// Fetches byte ranges of an image blob (HTTP Range requests in the browser).
#[allow(async_fn_in_trait)]
pub trait RangeFetcher {
    /// Returns exactly `len` bytes starting at `offset`.
    async fn fetch(&mut self, offset: u64, len: usize) -> Result<Vec<u8>>;
}

/// Persistent content-addressed chunk store, shared by all images (OPFS in the browser).
#[allow(async_fn_in_trait)]
pub trait ChunkCache {
    async fn get(&mut self, hash: &Hash) -> Result<Option<Vec<u8>>>;
    async fn put(&mut self, hash: &Hash, data: &[u8]) -> Result<()>;
}

/// A cache that stores nothing.
pub struct NoCache;

impl ChunkCache for NoCache {
    async fn get(&mut self, _: &Hash) -> Result<Option<Vec<u8>>> {
        Ok(None)
    }
    async fn put(&mut self, _: &Hash, _: &[u8]) -> Result<()> {
        Ok(())
    }
}

/// An in-memory chunk cache, for tests and short-lived pods.
#[derive(Default)]
pub struct MemoryChunkCache {
    pub chunks: HashMap<Hash, Vec<u8>>,
}

impl ChunkCache for MemoryChunkCache {
    async fn get(&mut self, hash: &Hash) -> Result<Option<Vec<u8>>> {
        Ok(self.chunks.get(hash).cloned())
    }
    async fn put(&mut self, hash: &Hash, data: &[u8]) -> Result<()> {
        self.chunks.insert(*hash, data.to_vec());
        Ok(())
    }
}

/// Counters for FS-010 / FS-011 style measurements.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct LazyStats {
    /// Bytes downloaded through the fetcher.
    pub fetched_bytes: u64,
    /// Range requests issued.
    pub fetch_requests: u64,
    /// Chunks served from the persistent cache.
    pub cache_hits: u64,
    /// Chunks served from the in-memory LRU.
    pub memory_hits: u64,
    /// Persistent cache reads and writes that failed (a full origin): the chunk was fetched, and served, anyway.
    pub cache_failures: u64,
}

/// A read-only block device backed by a chunked image fetched on demand.
///
/// Reads are resolved chunk by chunk: in-memory LRU, then the persistent [`ChunkCache`], then
/// the network. Consecutive missing chunks are fetched with one range request (up to
/// `max_fetch` bytes). Every fetched chunk is verified against the manifest before use.
pub struct LazyImage<F, C> {
    manifest: Manifest,
    fetcher: F,
    cache: C,
    lru: Lru,
    max_fetch: usize,
    stats: LazyStats,
    /// Chunks in the order reads first touched them (not prefetches): a boot profile.
    trace: Vec<u32>,
    touched: Vec<u64>,
}

impl<F: RangeFetcher, C: ChunkCache> LazyImage<F, C> {
    /// `memory_chunks`: size of the in-memory LRU, in chunks.
    pub fn new(manifest: Manifest, fetcher: F, cache: C, memory_chunks: usize) -> Self {
        let max_fetch = (4 << 20).max(manifest.chunk_size() as usize);
        Self {
            manifest,
            fetcher,
            cache,
            lru: Lru::new(memory_chunks),
            max_fetch,
            stats: LazyStats::default(),
            trace: Vec::new(),
            touched: Vec::new(),
        }
    }

    /// Chunk indices in the order guest reads first needed them (prefetches excluded). Saved
    /// after a boot, it becomes the image's prefetch list (`webpod-build prefetch`).
    pub fn trace(&self) -> &[u32] {
        &self.trace
    }

    fn record(&mut self, i: usize) {
        if self.touched.is_empty() {
            self.touched = vec![0; self.manifest.chunk_count().div_ceil(64)];
        }
        let (w, b) = (i / 64, 1u64 << (i % 64));
        if self.touched[w] & b == 0 {
            self.touched[w] |= b;
            self.trace.push(i as u32);
        }
    }

    /// Largest single range request, in bytes (rounded down to whole chunks, at least one).
    pub fn set_max_fetch(&mut self, bytes: usize) {
        self.max_fetch = bytes.max(self.manifest.chunk_size() as usize);
    }

    pub fn manifest(&self) -> &Manifest {
        &self.manifest
    }

    pub fn stats(&self) -> LazyStats {
        self.stats
    }

    pub fn cache(&mut self) -> &mut C {
        &mut self.cache
    }

    pub fn fetcher(&self) -> &F {
        &self.fetcher
    }

    /// Loads chunks `indices` (sorted, deduplicated) into memory and the cache, so later reads
    /// do not wait on the network. Useful with a boot profile.
    pub async fn prefetch(&mut self, indices: &[usize]) -> Result<()> {
        let mut v: Vec<usize> = indices
            .iter()
            .copied()
            .filter(|&i| i < self.manifest.chunk_count())
            .collect();
        v.sort_unstable();
        v.dedup();
        self.load(&v).await.map(|_| ())
    }

    /// The persistent cache's copy of a chunk; a failed read is a miss (the chunk is fetched).
    async fn cached(&mut self, hash: &Hash) -> Option<Vec<u8>> {
        match self.cache.get(hash).await {
            Ok(d) => d,
            Err(_) => {
                self.stats.cache_failures += 1;
                None
            }
        }
    }

    /// Returns the data of every chunk in `indices` (sorted ascending).
    async fn load(&mut self, indices: &[usize]) -> Result<HashMap<usize, Rc<[u8]>>> {
        let mut got: HashMap<usize, Rc<[u8]>> = HashMap::with_capacity(indices.len());
        let mut missing = Vec::new();
        for &i in indices {
            let hash = *self.manifest.hash(i);
            if hash == ZERO_HASH {
                got.insert(i, Rc::from(vec![0u8; self.manifest.chunk_len(i)]));
            } else if let Some(d) = self.lru.get(&hash) {
                self.stats.memory_hits += 1;
                got.insert(i, d);
            } else if let Some(d) = self.cached(&hash).await {
                if d.len() == self.manifest.chunk_len(i) && hash_chunk(&d) == hash {
                    self.stats.cache_hits += 1;
                    let d: Rc<[u8]> = Rc::from(d);
                    self.lru.put(hash, d.clone());
                    got.insert(i, d);
                } else {
                    missing.push(i); // corrupt cache entry: refetch and overwrite
                }
            } else {
                missing.push(i);
            }
        }

        let cs = self.manifest.chunk_size() as usize;
        let per_fetch = (self.max_fetch / cs).max(1);
        let mut k = 0;
        while k < missing.len() {
            // A run of consecutive chunk indices, capped at per_fetch chunks.
            let first = missing[k];
            let mut n = 1;
            while k + n < missing.len() && missing[k + n] == first + n && n < per_fetch {
                n += 1;
            }
            let offset = first as u64 * cs as u64;
            let len: usize = (first..first + n).map(|i| self.manifest.chunk_len(i)).sum();
            let data = self.fetcher.fetch(offset, len).await?;
            if data.len() != len {
                return Err(Error::Io(format!(
                    "fetch at {offset}: got {} of {len} bytes",
                    data.len()
                )));
            }
            self.stats.fetch_requests += 1;
            self.stats.fetched_bytes += len as u64;
            let mut pos = 0;
            for i in first..first + n {
                let chunk = &data[pos..pos + self.manifest.chunk_len(i)];
                pos += chunk.len();
                let hash = *self.manifest.hash(i);
                if hash_chunk(chunk) != hash {
                    return Err(Error::Io(format!("image chunk {i}: hash mismatch")));
                }
                // The cache only saves a download: a chunk it cannot keep (the origin is full) is
                // served all the same, else every read of it would be EIO in the guest.
                if self.cache.put(&hash, chunk).await.is_err() {
                    self.stats.cache_failures += 1;
                }
                let d: Rc<[u8]> = Rc::from(chunk);
                self.lru.put(hash, d.clone());
                got.insert(i, d);
            }
            k += n;
        }
        Ok(got)
    }
}

impl<F: RangeFetcher, C: ChunkCache> BlockDevice for LazyImage<F, C> {
    fn geometry(&self) -> Geometry {
        Geometry {
            block_size: 512,
            num_blocks: self.manifest.image_size() / 512,
            read_only: true,
        }
    }

    async fn read(&mut self, lba: u64, buf: &mut [u8]) -> Result<()> {
        self.geometry().check(lba, buf.len())?;
        let cs = self.manifest.chunk_size() as usize;
        let spans: Vec<_> = split(lba * 512, buf.len(), cs).collect();
        let indices: Vec<usize> = spans.iter().map(|s| s.index as usize).collect();
        for &i in &indices {
            self.record(i);
        }
        let chunks = self.load(&indices).await?;
        for s in spans {
            let c = &chunks[&(s.index as usize)];
            buf[s.buf_offset..s.buf_offset + s.len].copy_from_slice(&c[s.offset..s.offset + s.len]);
        }
        Ok(())
    }

    async fn write(&mut self, _: u64, _: &[u8]) -> Result<()> {
        Err(Error::ReadOnly)
    }

    async fn flush(&mut self) -> Result<()> {
        Ok(())
    }

    async fn discard(&mut self, _: u64, _: u64) -> Result<()> {
        Err(Error::ReadOnly)
    }
}

/// A small LRU of chunk data keyed by hash.
struct Lru {
    cap: usize,
    map: HashMap<Hash, Rc<[u8]>>,
    order: VecDeque<Hash>,
}

impl Lru {
    fn new(cap: usize) -> Self {
        Self {
            cap,
            map: HashMap::new(),
            order: VecDeque::new(),
        }
    }

    fn get(&mut self, h: &Hash) -> Option<Rc<[u8]>> {
        let d = self.map.get(h)?.clone();
        if let Some(p) = self.order.iter().position(|x| x == h) {
            self.order.remove(p);
        }
        self.order.push_back(*h);
        Some(d)
    }

    fn put(&mut self, h: Hash, d: Rc<[u8]>) {
        if self.cap == 0 {
            return;
        }
        if self.map.insert(h, d).is_none() {
            self.order.push_back(h);
            while self.order.len() > self.cap {
                if let Some(old) = self.order.pop_front() {
                    self.map.remove(&old);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::block_on;

    struct VecFetcher {
        blob: Vec<u8>,
        calls: Vec<(u64, usize)>,
    }

    impl RangeFetcher for VecFetcher {
        async fn fetch(&mut self, offset: u64, len: usize) -> Result<Vec<u8>> {
            self.calls.push((offset, len));
            Ok(self.blob[offset as usize..offset as usize + len].to_vec())
        }
    }

    fn image(chunks: usize) -> Vec<u8> {
        let mut img: Vec<u8> = (0..chunks * 4096)
            .map(|i| (i * 7 % 251) as u8 | 1)
            .collect();
        if chunks > 2 {
            img[4096 * 2..4096 * 3].fill(0); // chunk 2 is zero
        }
        img
    }

    fn lazy(img: &[u8], mem: usize) -> LazyImage<VecFetcher, MemoryChunkCache> {
        let m = Manifest::build(img, 4096).unwrap();
        LazyImage::new(
            m,
            VecFetcher {
                blob: img.to_vec(),
                calls: vec![],
            },
            MemoryChunkCache::default(),
            mem,
        )
    }

    #[test]
    fn reads_match_and_fetch_lazily() {
        let img = image(16);
        let mut dev = lazy(&img, 4);
        let mut buf = vec![0; 1024];
        block_on(dev.read(9, &mut buf)).unwrap(); // bytes 4608..5632: chunk 1 only
        assert_eq!(buf, img[4608..5632]);
        assert_eq!(dev.fetcher.calls, vec![(4096, 4096)]);

        // Chunks 0..=5: 1 is in memory, 2 is zero, so 0 and 3..=5 are fetched in two runs.
        let mut buf = vec![0; 6 * 4096];
        block_on(dev.read(0, &mut buf)).unwrap();
        assert_eq!(buf, img[..6 * 4096]);
        assert_eq!(dev.fetcher.calls[1..], [(0, 4096), (3 * 4096, 3 * 4096)]);
        let s = dev.stats();
        assert_eq!(
            (s.fetch_requests, s.fetched_bytes, s.memory_hits),
            (3, 5 * 4096, 1)
        );
    }

    #[test]
    fn second_boot_hits_cache() {
        let img = image(8);
        let mut dev = lazy(&img, 0);
        let mut buf = vec![0; 8 * 4096];
        block_on(dev.read(0, &mut buf)).unwrap();
        let cache = std::mem::take(dev.cache());
        // A new device sharing the persistent cache downloads nothing.
        let m = Manifest::build(&img, 4096).unwrap();
        let mut dev2 = LazyImage::new(
            m,
            VecFetcher {
                blob: img.clone(),
                calls: vec![],
            },
            cache,
            0,
        );
        let mut buf2 = vec![0; 8 * 4096];
        block_on(dev2.read(0, &mut buf2)).unwrap();
        assert_eq!(buf2, img);
        assert_eq!(dev2.stats().fetched_bytes, 0);
        assert_eq!(dev2.stats().cache_hits, 7);
    }

    /// A cache whose reads and writes fail, as OPFS does in a full origin.
    struct FullCache;

    impl ChunkCache for FullCache {
        async fn get(&mut self, _: &Hash) -> Result<Option<Vec<u8>>> {
            Err(Error::NoSpace("QuotaExceededError".into()))
        }
        async fn put(&mut self, _: &Hash, _: &[u8]) -> Result<()> {
            Err(Error::NoSpace("QuotaExceededError".into()))
        }
    }

    #[test]
    fn a_failing_cache_does_not_fail_reads() {
        //: in a full origin the guest's every exec was EIO.
        let img = image(4);
        let m = Manifest::build(&img, 4096).unwrap();
        let fetcher = VecFetcher {
            blob: img.clone(),
            calls: vec![],
        };
        let mut dev = LazyImage::new(m, fetcher, FullCache, 0);
        let mut buf = vec![0; 4 * 4096];
        block_on(dev.read(0, &mut buf)).unwrap();
        assert_eq!(buf, img);
        // 3 chunks (one is zero): a failed read and a failed write each.
        assert_eq!(dev.stats().cache_failures, 6);
        assert_eq!(dev.stats().fetched_bytes, 3 * 4096);
    }

    #[test]
    fn max_fetch_splits_runs() {
        let img = image(12);
        let mut dev = lazy(&img, 0);
        dev.set_max_fetch(2 * 4096);
        let mut buf = vec![0; 12 * 4096];
        block_on(dev.read(0, &mut buf)).unwrap();
        assert_eq!(buf, img);
        assert!(dev.fetcher.calls.iter().all(|&(_, l)| l <= 2 * 4096));
    }

    #[test]
    fn corrupt_data_is_rejected() {
        let img = image(4);
        let m = Manifest::build(&img, 4096).unwrap();
        let mut bad = img.clone();
        bad[100] ^= 0xff;
        let mut dev = LazyImage::new(
            m,
            VecFetcher {
                blob: bad,
                calls: vec![],
            },
            MemoryChunkCache::default(),
            4,
        );
        let mut buf = vec![0; 512];
        assert!(block_on(dev.read(0, &mut buf)).is_err());
        assert!(dev.cache().chunks.is_empty());
        // A corrupt cache entry is ignored and refetched.
        let m = Manifest::build(&img, 4096).unwrap();
        let mut cache = MemoryChunkCache::default();
        cache.chunks.insert(*m.hash(0), vec![9; 4096]);
        let mut dev = LazyImage::new(
            m,
            VecFetcher {
                blob: img.clone(),
                calls: vec![],
            },
            cache,
            0,
        );
        block_on(dev.read(0, &mut buf)).unwrap();
        assert_eq!(buf, img[..512]);
        assert_eq!(dev.stats().fetch_requests, 1);
    }

    #[test]
    fn read_only_and_bounds() {
        let img = image(2);
        let mut dev = lazy(&img, 1);
        assert_eq!(block_on(dev.write(0, &[0; 512])), Err(Error::ReadOnly));
        assert!(block_on(dev.read(16, &mut [0; 512])).is_err());
        assert_eq!(dev.geometry().num_blocks, 16);
    }

    #[test]
    fn trace_records_first_touch_order_and_prefetch_fills_the_cache() {
        let img = image(8);
        let mut dev = lazy(&img, 0);
        let mut buf = vec![0; 512];
        for lba in [40u64, 0, 41, 8, 0] {
            block_on(dev.read(lba, &mut buf)).unwrap(); // chunks 5, 0, 5, 1, 0
        }
        assert_eq!(dev.trace(), [5, 0, 1]);
        // A fresh device prefetching that trace needs no fetch for those reads.
        let cache = std::mem::take(dev.cache());
        let m = Manifest::build(&img, 4096).unwrap();
        let mut dev2 = LazyImage::new(
            m.clone(),
            VecFetcher {
                blob: img.clone(),
                calls: vec![],
            },
            MemoryChunkCache::default(),
            0,
        );
        block_on(dev2.prefetch(&[5, 0, 1, 99])).unwrap(); // out of range ignored
        assert_eq!(dev2.stats().fetch_requests, 2); // runs [0, 1] and [5]
        assert!(dev2.trace().is_empty(), "prefetch is not traced");
        let fetched = dev2.stats().fetched_bytes;
        block_on(dev2.read(40, &mut buf)).unwrap();
        assert_eq!(dev2.stats().fetched_bytes, fetched);
        drop(cache);
    }

    #[test]
    fn lru_evicts_oldest() {
        let mut l = Lru::new(2);
        let (a, b, c) = ([1; 32], [2; 32], [3; 32]);
        l.put(a, Rc::from(vec![1u8]));
        l.put(b, Rc::from(vec![2u8]));
        assert!(l.get(&a).is_some()); // a is now newest
        l.put(c, Rc::from(vec![3u8]));
        assert!(l.get(&b).is_none());
        assert!(l.get(&a).is_some() && l.get(&c).is_some());
    }
}
