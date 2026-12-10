//! Packed images (`.wpz`): an image's distinct non-zero chunks, each deflate-compressed on its own,
//! behind an index, for transport. The manifest (and so the image id, chunk hashes and caches)
//! stays that of the uncompressed image: [`PackedFetcher`] turns range reads of the image into
//! range reads of the pack and inflates the chunks, and `LazyImage` verifies them as usual.
//!
//! Layout (little-endian):
//!
//! | Offset | Field |
//! |---|---|
//! | 0 | magic `"WPZ1"` |
//! | 4 | u32 chunk count (as in the manifest) |
//! | 8 | u32 chunk size (as in the manifest) |
//! | 12 | u32 reserved, 0 |
//! | 16 | 32-byte SHA-256 of the manifest (its id) |
//! | 48 | per chunk, 16 bytes: u64 offset in the pack, u32 stored length, u8 codec, 3 reserved |
//! | 48 + 16 n | the stored chunks |
//!
//! Codecs: 0 zero chunk (nothing stored), 1 stored as is, 2 raw deflate. Repeated chunks point at
//! the same stored bytes.

use super::lazy::RangeFetcher;
use super::manifest::{Hash, Manifest, ZERO_HASH};
use crate::error::{Error, Result};

const MAGIC: &[u8; 4] = b"WPZ1";
const HEADER: usize = 48;
const ENTRY: usize = 16;

const ZERO: u8 = 0;
const STORED: u8 = 1;
const DEFLATE: u8 = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Entry {
    offset: u64,
    len: u32,
    codec: u8,
}

/// Bytes at the start of a pack holding its header and index, for a manifest of `chunks` chunks.
pub fn pack_index_len(chunks: usize) -> usize {
    HEADER + ENTRY * chunks
}

fn manifest_hash(m: &Manifest) -> Hash {
    use sha2::{Digest, Sha256};
    Sha256::digest(m.encode()).into()
}

/// Packs `image` (read sequentially, chunk by chunk) with the chunk layout of `manifest`,
/// checking every chunk against it. `level` is the deflate level (0..=10).
#[cfg(not(target_arch = "wasm32"))]
pub fn pack<R: std::io::Read>(image: &mut R, manifest: &Manifest, level: u8) -> Result<Vec<u8>> {
    pack_chunks(manifest, level, 0..manifest.chunk_count(), |i, buf| {
        image
            .read_exact(buf)
            .map_err(|e| Error::Io(format!("image chunk {i}: {e}")))
    })
}

/// [`pack`] with the stored bytes of the chunks in `first` first, in that order (a boot
/// snapshot's RAM in the order a resume touched it: an import reads the pack in its order), then
/// the others'. The format is the same: only where each chunk's bytes are differs.
#[cfg(not(target_arch = "wasm32"))]
pub fn pack_in_order<R: std::io::Read + std::io::Seek>(
    image: &mut R,
    manifest: &Manifest,
    level: u8,
    first: &[usize],
) -> Result<Vec<u8>> {
    let n = manifest.chunk_count();
    let mut seen = vec![false; n];
    let mut order: Vec<usize> = first
        .iter()
        .copied()
        .filter(|&i| i < n && !std::mem::replace(&mut seen[i], true))
        .collect();
    order.extend((0..n).filter(|&i| !seen[i]));
    let cs = u64::from(manifest.chunk_size());
    pack_chunks(manifest, level, order.into_iter(), |i, buf| {
        image
            .seek(std::io::SeekFrom::Start(i as u64 * cs))
            .and_then(|_| image.read_exact(buf))
            .map_err(|e| Error::Io(format!("image chunk {i}: {e}")))
    })
}

/// The pack of `manifest`'s chunks, each read with `read` in the order of `order` (every index
/// once), its stored bytes appended as it comes.
#[cfg(not(target_arch = "wasm32"))]
fn pack_chunks(
    manifest: &Manifest,
    level: u8,
    order: impl Iterator<Item = usize>,
    mut read: impl FnMut(usize, &mut [u8]) -> Result<()>,
) -> Result<Vec<u8>> {
    let n = manifest.chunk_count();
    let mut out = vec![0u8; pack_index_len(n)];
    out[..4].copy_from_slice(MAGIC);
    out[4..8].copy_from_slice(&(n as u32).to_le_bytes());
    out[8..12].copy_from_slice(&manifest.chunk_size().to_le_bytes());
    out[16..48].copy_from_slice(&manifest_hash(manifest));
    let mut first = std::collections::HashMap::new();
    let mut chunk = vec![0u8; manifest.chunk_size() as usize];
    for i in order {
        let buf = &mut chunk[..manifest.chunk_len(i)];
        read(i, buf)?;
        let h = *manifest.hash(i);
        if super::hash_chunk(buf) != h {
            return Err(Error::Io(format!(
                "image chunk {i} does not match the manifest"
            )));
        }
        let e = if h == ZERO_HASH {
            Entry {
                offset: 0,
                len: 0,
                codec: ZERO,
            }
        } else if let Some(&e) = first.get(&h) {
            e
        } else {
            let z = miniz_oxide::deflate::compress_to_vec(buf, level);
            let (codec, data) = if z.len() + z.len() / 8 < buf.len() {
                (DEFLATE, &z[..])
            } else {
                (STORED, &buf[..])
            };
            let e = Entry {
                offset: out.len() as u64,
                len: data.len() as u32,
                codec,
            };
            out.extend_from_slice(data);
            first.insert(h, e);
            e
        };
        let at = HEADER + ENTRY * i;
        out[at..at + 8].copy_from_slice(&e.offset.to_le_bytes());
        out[at + 8..at + 12].copy_from_slice(&e.len.to_le_bytes());
        out[at + 12] = e.codec;
    }
    Ok(out)
}

/// A [`RangeFetcher`] over an image, reading its pack through `inner` (a fetcher of the `.wpz`).
/// Reads must be chunk-aligned (as `LazyImage` issues them). The index is read (one range
/// request) and checked against the manifest on the first read, or by [`PackedFetcher::load`].
pub struct PackedFetcher<F> {
    inner: F,
    manifest: Hash,
    entries: Option<Vec<Entry>>,
    chunk_size: u64,
    image_size: u64,
    chunk_lens: Vec<u32>,
    zero: Vec<bool>,
    transferred: u64,
}

impl<F: RangeFetcher> PackedFetcher<F> {
    pub fn new(inner: F, manifest: &Manifest) -> Self {
        let n = manifest.chunk_count();
        Self {
            inner,
            manifest: manifest_hash(manifest),
            entries: None,
            chunk_size: u64::from(manifest.chunk_size()),
            image_size: manifest.image_size(),
            chunk_lens: (0..n).map(|i| manifest.chunk_len(i) as u32).collect(),
            zero: (0..n).map(|i| *manifest.hash(i) == ZERO_HASH).collect(),
            transferred: 0,
        }
    }

    /// [`PackedFetcher::new`] + [`PackedFetcher::load`].
    pub async fn open(inner: F, manifest: &Manifest) -> Result<Self> {
        let mut f = Self::new(inner, manifest);
        f.load().await?;
        Ok(f)
    }

    pub fn loaded(&self) -> bool {
        self.entries.is_some()
    }

    /// Reads and checks the pack's index, if not done yet.
    pub async fn load(&mut self) -> Result<()> {
        if self.entries.is_some() {
            return Ok(());
        }
        let n = self.chunk_lens.len();
        let head = self.inner.fetch(0, pack_index_len(n)).await?;
        self.transferred += head.len() as u64;
        let bad = |why: &str| Error::Io(format!("bad image pack: {why}"));
        if head.len() != pack_index_len(n) || &head[..4] != MAGIC {
            return Err(bad("magic"));
        }
        let u32_at = |i: usize| u32::from_le_bytes(head[i..i + 4].try_into().unwrap());
        if u32_at(4) as usize != n || u64::from(u32_at(8)) != self.chunk_size {
            return Err(bad("chunk layout differs from the manifest"));
        }
        if head[16..48] != self.manifest {
            return Err(bad("made for another manifest"));
        }
        let mut entries = Vec::with_capacity(n);
        for i in 0..n {
            let at = HEADER + ENTRY * i;
            let e = Entry {
                offset: u64::from_le_bytes(head[at..at + 8].try_into().unwrap()),
                len: u32_at(at + 8),
                codec: head[at + 12],
            };
            let ok = match e.codec {
                ZERO => self.zero[i],
                STORED => !self.zero[i] && e.len == self.chunk_lens[i],
                DEFLATE => !self.zero[i] && e.len > 0,
                _ => false,
            };
            if !ok || (e.codec != ZERO && e.offset < pack_index_len(n) as u64) {
                return Err(bad(&format!("chunk {i}")));
            }
            entries.push(e);
        }
        self.entries = Some(entries);
        Ok(())
    }

    /// Bytes downloaded from the pack so far, index included.
    pub fn transferred(&self) -> u64 {
        self.transferred
    }

    /// The pack ranges holding chunks `wanted` (non-zero, any order), coalesced where they are
    /// contiguous in the pack and cut at about `max` bytes, for fetching them with fetchers of
    /// their own (see `snapshot::import_packed`). The distinct non-zero chunks of a sparse image
    /// are stored back to back: all of them are a few spans. Needs the index loaded.
    pub fn spans(&self, wanted: &[usize], max: u64) -> Result<Vec<PackSpan>> {
        let entries = self.entries()?;
        let mut stored: Vec<(Entry, usize)> = Vec::with_capacity(wanted.len());
        for &i in wanted {
            let e = *entries
                .get(i)
                .ok_or_else(|| Error::Io(format!("packed image: no chunk {i}")))?;
            if e.codec != ZERO {
                stored.push((e, i));
            }
        }
        stored.sort_by_key(|(e, _)| e.offset);
        stored.dedup_by_key(|(e, _)| e.offset); // repeats read the same bytes
        let mut spans: Vec<PackSpan> = Vec::new();
        for (e, i) in stored {
            match spans.last_mut() {
                Some(s) if s.offset + s.len == e.offset && s.len + u64::from(e.len) <= max => {
                    s.len += u64::from(e.len);
                    s.chunks.push(i);
                }
                _ => spans.push(PackSpan {
                    offset: e.offset,
                    len: u64::from(e.len),
                    chunks: vec![i],
                }),
            }
        }
        Ok(spans)
    }

    /// Chunk `i` decoded from `data`, the bytes of the pack from `span_offset` (a [`PackSpan`]
    /// holding it). Not verified against the manifest: the caller hashes it.
    pub fn decode(&self, i: usize, span_offset: u64, data: &[u8]) -> Result<Vec<u8>> {
        let e = *self
            .entries()?
            .get(i)
            .ok_or_else(|| Error::Io(format!("packed image: no chunk {i}")))?;
        let mut out = vec![0u8; self.chunk_lens[i] as usize];
        if e.codec == ZERO {
            return Ok(out);
        }
        let src = e
            .offset
            .checked_sub(span_offset)
            .and_then(|at| data.get(at as usize..at as usize + e.len as usize))
            .ok_or_else(|| Error::Io(format!("packed chunk {i} is not in the span")))?;
        inflate_into(e, src, &mut out, i)?;
        Ok(out)
    }

    fn entries(&self) -> Result<&[Entry]> {
        self.entries
            .as_deref()
            .ok_or_else(|| Error::Io("packed image: index not loaded".into()))
    }
}

/// A contiguous range of a pack and the chunks stored in it (one index per stored chunk, in pack
/// order), from [`PackedFetcher::spans`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackSpan {
    pub offset: u64,
    pub len: u64,
    pub chunks: Vec<usize>,
}

/// Decodes a stored chunk (`src`, as entry `e` says) into `dst`, its uncompressed length.
fn inflate_into(e: Entry, src: &[u8], dst: &mut [u8], i: usize) -> Result<()> {
    if e.codec == STORED {
        dst.copy_from_slice(src);
        return Ok(());
    }
    let n = miniz_oxide::inflate::decompress_slice_iter_to_slice(
        dst,
        std::iter::once(src),
        false,
        false,
    )
    .map_err(|s| Error::Io(format!("packed chunk {i}: inflate {s:?}")))?;
    if n != dst.len() {
        return Err(Error::Io(format!("packed chunk {i}: {n} bytes")));
    }
    Ok(())
}

impl<F: RangeFetcher> RangeFetcher for PackedFetcher<F> {
    async fn fetch(&mut self, offset: u64, len: usize) -> Result<Vec<u8>> {
        let end = offset + len as u64;
        if offset % self.chunk_size != 0
            || end > self.image_size
            || (end % self.chunk_size != 0 && end != self.image_size)
        {
            return Err(Error::Io(format!(
                "packed image: read {offset}+{len} is not chunk-aligned"
            )));
        }
        self.load().await?;
        let entries = self.entries.as_ref().expect("loaded");
        let first = (offset / self.chunk_size) as usize;
        let last = end.div_ceil(self.chunk_size) as usize;
        let mut out = vec![0u8; len];
        // Distinct stored chunks in pack order, each with the chunks it fills.
        let mut members: Vec<(Entry, Vec<usize>)> = Vec::new();
        for (i, &e) in entries.iter().enumerate().take(last).skip(first) {
            if e.codec == ZERO {
                continue;
            }
            match members.iter_mut().find(|(m, _)| m.offset == e.offset) {
                Some((_, users)) => users.push(i),
                None => members.push((e, vec![i])),
            }
        }
        members.sort_by_key(|(e, _)| e.offset);
        let mut k = 0;
        while k < members.len() {
            // A run of stored chunks that are contiguous in the pack: one request.
            let start = members[k].0.offset;
            let mut stop = start + u64::from(members[k].0.len);
            let mut n = 1;
            while k + n < members.len() && members[k + n].0.offset == stop {
                stop += u64::from(members[k + n].0.len);
                n += 1;
            }
            let data = self.inner.fetch(start, (stop - start) as usize).await?;
            self.transferred += stop - start;
            for (e, users) in &members[k..k + n] {
                let at = (e.offset - start) as usize;
                let src = &data[at..at + e.len as usize];
                let (&i0, rest) = users.split_first().expect("a member has a user");
                let pos = (i0 - first) * self.chunk_size as usize;
                let n0 = self.chunk_lens[i0] as usize;
                inflate_into(*e, src, &mut out[pos..pos + n0], i0)?;
                // Repeats of the chunk (same hash, so same length) come later in the read.
                for &i in rest {
                    let (a, b) = out.split_at_mut((i - first) * self.chunk_size as usize);
                    b[..n0].copy_from_slice(&a[pos..pos + n0]);
                }
            }
            k += n;
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::block_on;

    struct Blob(Vec<u8>, Vec<(u64, usize)>);

    impl RangeFetcher for Blob {
        async fn fetch(&mut self, offset: u64, len: usize) -> Result<Vec<u8>> {
            self.1.push((offset, len));
            self.0
                .get(offset as usize..offset as usize + len)
                .map(<[u8]>::to_vec)
                .ok_or_else(|| Error::Io("short".into()))
        }
    }

    /// 10 chunks of 4 KiB + a 512-byte tail: text, zeros, random, repeats.
    fn image() -> Vec<u8> {
        let mut img = vec![0u8; 10 * 4096 + 512];
        for (i, b) in img[..4096].iter_mut().enumerate() {
            *b = b"webpod packed image "[i % 20];
        }
        let mut x = 0x1234_5678u32;
        for b in &mut img[2 * 4096..3 * 4096] {
            x ^= x << 13;
            x ^= x >> 17;
            x ^= x << 5;
            *b = x as u8;
        }
        let (a, b) = img.split_at_mut(4096 * 5);
        b[..4096].copy_from_slice(&a[..4096]); // chunk 5 repeats chunk 0
        img[7 * 4096..8 * 4096].fill(9);
        img[10 * 4096..].fill(3);
        img
    }

    #[test]
    fn pack_and_read_back_any_aligned_range() {
        let img = image();
        let m = Manifest::build(&img, 4096).unwrap();
        let pack = pack(&mut &img[..], &m, 6).unwrap();
        // Text and the run of 9s deflate; random bytes are stored; zeros and the repeat take no
        // space.
        assert!(pack.len() < pack_index_len(11) + 4096 + 600);
        let mut f = block_on(PackedFetcher::open(Blob(pack, vec![]), &m)).unwrap();
        assert_eq!(block_on(f.fetch(0, img.len())).unwrap(), img);
        for (first, last) in [(0, 1), (1, 3), (4, 8), (5, 6), (9, 11), (10, 11)] {
            let off = first * 4096;
            let end = (last * 4096).min(img.len());
            assert_eq!(
                block_on(f.fetch(off as u64, end - off)).unwrap(),
                &img[off..end],
                "chunks {first}..{last}"
            );
        }
        assert!(block_on(f.fetch(100, 4096)).is_err(), "unaligned");
    }

    #[test]
    fn a_pack_in_order_has_those_chunks_first_and_reads_back_the_same() {
        let img = image();
        let m = Manifest::build(&img, 4096).unwrap();
        let pack =
            pack_in_order(&mut std::io::Cursor::new(&img), &m, 6, &[10, 7, 99, 7, 2]).unwrap();
        assert_eq!(pack.len(), super::pack(&mut &img[..], &m, 6).unwrap().len());
        let mut f = block_on(PackedFetcher::open(Blob(pack, vec![]), &m)).unwrap();
        assert_eq!(block_on(f.fetch(0, img.len())).unwrap(), img);
        // 10, 7, 2 back to back from the index on, then 0 (5 repeats it): an import's one span, in that order.
        let e = f.entries().unwrap();
        assert_eq!(e[10].offset, pack_index_len(11) as u64);
        assert!(
            e[10].offset < e[7].offset && e[7].offset < e[2].offset && e[2].offset < e[0].offset
        );
        assert_eq!(e[5].offset, e[0].offset);
        let spans = f.spans(&[0, 2, 7, 10], 1 << 20).unwrap();
        assert_eq!(spans.len(), 1);
        assert_eq!(spans[0].chunks, vec![10, 7, 2, 0]);
    }

    #[test]
    fn contiguous_chunks_are_one_request() {
        let img = image();
        let m = Manifest::build(&img, 4096).unwrap();
        let pack = pack(&mut &img[..], &m, 6).unwrap();
        let mut f = block_on(PackedFetcher::open(Blob(pack, vec![]), &m)).unwrap();
        block_on(f.fetch(0, img.len())).unwrap();
        // The index, then chunks 0, 2, 7, 10 (stored back to back; 5 repeats 0).
        assert_eq!(f.inner.1.len(), 2);
        assert_eq!(f.transferred(), f.inner.0.len() as u64);
        // Lazily: no request before the first read.
        let lazy = PackedFetcher::new(Blob(vec![], vec![]), &m);
        assert!(!lazy.loaded() && lazy.inner.1.is_empty());
    }

    #[test]
    fn mismatched_or_corrupt_packs_are_rejected() {
        let img = image();
        let m = Manifest::build(&img, 4096).unwrap();
        let pack = pack(&mut &img[..], &m, 6).unwrap();
        let mut other = img.clone();
        other[0] ^= 1;
        let m2 = Manifest::build(&other, 4096).unwrap();
        assert!(block_on(PackedFetcher::open(Blob(pack.clone(), vec![]), &m2)).is_err());
        assert!(
            super::pack(&mut &other[..], &m, 6).is_err(),
            "image differs from manifest"
        );
        // A flipped byte in a deflated chunk: the inflate fails or LazyImage's hash check will.
        let mut bad = pack.clone();
        let last = bad.len() - 1;
        bad[last] ^= 0xff;
        let mut f = block_on(PackedFetcher::open(Blob(bad, vec![]), &m)).unwrap();
        if let Ok(data) = block_on(f.fetch(0, img.len())) {
            assert_ne!(data, img);
        }
    }

    #[test]
    fn lazy_image_reads_through_a_pack() {
        use crate::device::BlockDevice;
        use crate::image::{LazyImage, NoCache};
        let img = image();
        let m = Manifest::build(&img, 4096).unwrap();
        let pack = pack(&mut &img[..], &m, 6).unwrap();
        let f = block_on(PackedFetcher::open(Blob(pack, vec![]), &m)).unwrap();
        let mut dev = LazyImage::new(m, f, NoCache, 4);
        let mut buf = vec![0u8; img.len()];
        block_on(dev.read(0, &mut buf)).unwrap();
        assert_eq!(buf, img);
    }
}
