//! A few ranges of a content store's files kept in memory, for small reads near each other: rg's
//! reads of a directory's files, which sit together in a pack, and git index-pack's preads of the
//! pack it writes. Where each OPFS call is an IPC to the browser process (an incognito context:
//! 0.1 to 0.3 ms each), they were one such call per read. The store keeps it right: its writes,
//! truncates and removals go through it ([`ReadCache::wrote`], [`ReadCache::truncated`],
//! [`ReadCache::forget`]); nothing else writes the store's files while it holds them.

use std::collections::VecDeque;

/// A file of the store: an object (by inode) or a pack (by number).
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Cached {
    Object(u64),
    Pack(u32),
}

pub struct ReadCache {
    /// The bytes a miss reads, from the read's offset on (a short read at the end of the file).
    block: usize,
    /// The most ranges kept, the least recently used going first.
    max: usize,
    /// (file, start, bytes), the most recently used last.
    ranges: VecDeque<(Cached, u64, Vec<u8>)>,
    pub hits: u64,
    pub misses: u64,
}

impl ReadCache {
    pub fn new(block: usize, max: usize) -> Self {
        Self {
            block,
            max,
            ranges: VecDeque::new(),
            hits: 0,
            misses: 0,
        }
    }

    /// The bytes a miss of a read of `len` should read: `None` for one too large to cache (it
    /// reads what it asked for).
    pub fn fill_len(&self, len: usize) -> Option<usize> {
        (len < self.block).then_some(self.block)
    }

    /// `buf` from a range that holds all of it.
    pub fn read(&mut self, file: Cached, offset: u64, buf: &mut [u8]) -> bool {
        let end = offset + buf.len() as u64;
        let Some(i) = self
            .ranges
            .iter()
            .rposition(|(f, s, b)| *f == file && *s <= offset && end <= s + b.len() as u64)
        else {
            self.misses += 1;
            return false;
        };
        let r = self.ranges.remove(i).expect("found");
        let at = (offset - r.1) as usize;
        buf.copy_from_slice(&r.2[at..at + buf.len()]);
        self.ranges.push_back(r);
        self.hits += 1;
        true
    }

    /// What a miss read from `offset` on (all the file had there, up to [`ReadCache::fill_len`]).
    pub fn keep(&mut self, file: Cached, offset: u64, bytes: Vec<u8>) {
        if bytes.is_empty() {
            return;
        }
        if self.ranges.len() >= self.max {
            self.ranges.pop_front();
        }
        self.ranges.push_back((file, offset, bytes));
    }

    /// `data` written at `offset`: the bytes kept there change with it (a range does not grow:
    /// what is past its end is read again).
    pub fn wrote(&mut self, file: Cached, offset: u64, data: &[u8]) {
        let end = offset + data.len() as u64;
        for (f, s, b) in self.ranges.iter_mut() {
            let (s, e) = (*s, *s + b.len() as u64);
            if *f != file || end <= s || e <= offset {
                continue;
            }
            let (from, to) = (offset.max(s), end.min(e));
            b[(from - s) as usize..(to - s) as usize]
                .copy_from_slice(&data[(from - offset) as usize..(to - offset) as usize]);
        }
    }

    /// The file cut to `size` bytes.
    pub fn truncated(&mut self, file: Cached, size: u64) {
        self.ranges.retain_mut(|(f, s, b)| {
            if *f != file || *s + b.len() as u64 <= size {
                return true;
            }
            if *s >= size {
                return false;
            }
            b.truncate((size - *s) as usize);
            true
        });
    }

    /// The file removed, or made again empty.
    pub fn forget(&mut self, file: Cached) {
        self.ranges.retain(|(f, _, _)| *f != file);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: Cached = Cached::Pack(1);
    const B: Cached = Cached::Object(1);

    fn read(c: &mut ReadCache, f: Cached, at: u64, n: usize) -> Option<Vec<u8>> {
        let mut buf = vec![0; n];
        c.read(f, at, &mut buf).then_some(buf)
    }

    #[test]
    fn reads_within_a_kept_range_hit_others_miss() {
        let mut c = ReadCache::new(8, 2);
        assert_eq!(c.fill_len(3), Some(8));
        assert_eq!(c.fill_len(8), None);
        assert!(read(&mut c, A, 10, 3).is_none());
        c.keep(A, 10, (10..18).collect());
        assert_eq!(read(&mut c, A, 12, 3), Some(vec![12, 13, 14]));
        assert_eq!(read(&mut c, A, 15, 3), Some(vec![15, 16, 17]));
        // past its end, before its start, another file
        assert!(read(&mut c, A, 16, 3).is_none());
        assert!(read(&mut c, A, 9, 2).is_none());
        assert!(read(&mut c, B, 12, 1).is_none());
        // a short range (the file's end): what is past it is read again
        c.keep(B, 0, vec![7, 7]);
        assert_eq!(read(&mut c, B, 1, 1), Some(vec![7]));
        assert!(read(&mut c, B, 1, 2).is_none());
        // the least recently used goes: A's was read after B's was kept
        assert!(read(&mut c, A, 10, 1).is_some());
        c.keep(B, 100, vec![1; 8]);
        assert!(read(&mut c, B, 0, 1).is_none());
        assert!(read(&mut c, A, 10, 1).is_some());
        assert_eq!((c.hits, c.misses), (5, 6));
    }

    #[test]
    fn writes_truncates_and_removals_change_what_is_kept() {
        let mut c = ReadCache::new(8, 4);
        c.keep(A, 10, (10..18).collect());
        c.keep(A, 14, (14..22).collect());
        c.keep(B, 10, vec![0; 8]);
        // over the end of one and the start of the other; past both (an append): nothing kept grows
        c.wrote(A, 16, &[96, 97, 98]);
        assert_eq!(read(&mut c, A, 14, 4), Some(vec![14, 15, 96, 97]));
        assert_eq!(read(&mut c, A, 17, 2), Some(vec![97, 98]));
        c.wrote(A, 22, &[1, 2]);
        assert!(read(&mut c, A, 21, 2).is_none());
        assert_eq!(read(&mut c, B, 16, 2), Some(vec![0, 0]));
        // cut inside one range, before another's start
        c.truncated(A, 13);
        assert_eq!(read(&mut c, A, 10, 3), Some(vec![10, 11, 12]));
        assert!(read(&mut c, A, 12, 2).is_none());
        assert!(read(&mut c, A, 14, 1).is_none());
        c.forget(A);
        assert!(read(&mut c, A, 10, 1).is_none());
        assert_eq!(read(&mut c, B, 10, 1), Some(vec![0]));
    }
}
