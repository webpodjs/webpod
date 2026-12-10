//! A pack's last appends held in memory ([`crate::web`]'s `OpfsContent`), written as one once
//! they make [`TAIL_MAX`] bytes, before an append elsewhere, or at the pack's flush. Each closed
//! small file is an append to the pack appended to: where each OPFS call is an IPC to the
//! browser process (an incognito context, 0.1 to 0.3 ms a call) that was one call a file, 17.6 s
//! of a depth-1 clone of the TypeScript repository (69,831 files). Nothing about a crash changes:
//! the record that points into a pack is written after its flush (`Workspace::commit`, the syncs),
//! which writes the tail first; a file whose extent is in a tail lost with the page was not
//! logged yet (pending, or its old extent still the logged one).

/// The most bytes a tail holds before it is written (mesa's bound for coalesced writes).
pub const TAIL_MAX: usize = 64 << 10;

/// The bytes of `pack` from `start` on, not written yet: the pack's end.
pub struct PackTail {
    pub pack: u32,
    pub start: u64,
    pub bytes: Vec<u8>,
}

/// Where a read of a pack with a tail finds its bytes.
#[derive(Debug, PartialEq, Eq)]
pub enum Split {
    /// All before the tail: the file's.
    File,
    /// All from the tail's start on: the tail's (what is past its end is past the pack's).
    Tail,
    /// The file's first, so many bytes, then the tail's.
    Both(usize),
}

impl PackTail {
    pub fn end(&self) -> u64 {
        self.start + self.bytes.len() as u64
    }

    /// An append to `pack` at `offset` goes on from it.
    pub fn continues(&self, pack: u32, offset: u64) -> bool {
        self.pack == pack && offset == self.end()
    }

    /// Where a read of `len` bytes at `offset` of the pack finds them.
    pub fn split(&self, offset: u64, len: usize) -> Split {
        if offset >= self.start {
            Split::Tail
        } else if offset + len as u64 <= self.start {
            Split::File
        } else {
            Split::Both((self.start - offset) as usize)
        }
    }

    /// Its bytes from `offset` (its start or after) into `buf`: how many there were.
    pub fn copy(&self, offset: u64, buf: &mut [u8]) -> usize {
        let at = offset.saturating_sub(self.start) as usize;
        if at >= self.bytes.len() {
            return 0;
        }
        let k = (self.bytes.len() - at).min(buf.len());
        buf[..k].copy_from_slice(&self.bytes[at..at + k]);
        k
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_find_the_tail_and_appends_go_on_from_it() {
        let t = PackTail {
            pack: 3,
            start: 100,
            bytes: (0..10).collect(),
        };
        assert_eq!(t.end(), 110);
        assert!(t.continues(3, 110));
        assert!(!t.continues(3, 108) && !t.continues(4, 110));
        assert_eq!(t.split(90, 10), Split::File);
        assert_eq!(t.split(95, 10), Split::Both(5));
        assert_eq!(t.split(100, 4), Split::Tail);
        let mut buf = [9u8; 4];
        assert_eq!(t.copy(108, &mut buf), 2);
        assert_eq!(buf, [8, 9, 9, 9]);
        assert_eq!(t.copy(100, &mut buf), 4);
        assert_eq!(buf, [0, 1, 2, 3]);
        // past the end: nothing (the pack's end)
        assert_eq!(t.copy(120, &mut buf), 0);
    }
}
