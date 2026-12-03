use std::collections::BTreeMap;

use crate::device::{BlockDevice, Geometry};
use crate::error::{Error, Result};

/// What a [`MemoryBlockDevice`] allocates its memory in, bytes.
const CHUNK: usize = 64 * 1024;

/// A RAM-backed block device. Used for tests, scratch disks and as a reference backend, and for a data disk kept in
/// memory (the FS Worker's `dataBackend: "memory"`, a second tab's `onConflict: "ephemeral"`). Sparse: its memory is in
/// chunks of 64 KiB, each allocated by the first write of something else than zeros to it; the rest reads as zeros
/// (a 2 GiB disk was one allocation, past wasm32's `isize::MAX`, which panicked the FS Worker, and a smaller one
/// was zeroed whole up front). A chunk that cannot be allocated fails the write with [`Error::NoSpace`].
#[derive(Clone)]
pub struct MemoryBlockDevice {
    block_size: u32,
    num_blocks: u64,
    chunks: BTreeMap<u64, Box<[u8]>>,
    read_only: bool,
}

impl core::fmt::Debug for MemoryBlockDevice {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.debug_struct("MemoryBlockDevice")
            .field("block_size", &self.block_size)
            .field("num_blocks", &self.num_blocks)
            .field("allocated", &self.allocated())
            .field("read_only", &self.read_only)
            .finish()
    }
}

impl MemoryBlockDevice {
    /// A zero-filled device of `num_blocks` blocks of `block_size` bytes.
    ///
    /// Panics if `block_size` is not a power of two of at least 512, or if the device's size in bytes does not fit
    /// a u64 ([`Self::try_new`] says so instead).
    pub fn new(block_size: u32, num_blocks: u64) -> Self {
        Self::try_new(block_size, num_blocks).expect("memory device")
    }

    /// [`Self::new`], an error for a device whose size in bytes does not fit a u64.
    pub fn try_new(block_size: u32, num_blocks: u64) -> Result<Self> {
        assert!(
            block_size >= 512 && block_size.is_power_of_two(),
            "bad block size {block_size}"
        );
        if num_blocks.checked_mul(u64::from(block_size)).is_none() {
            return Err(Error::Io(format!(
                "a memory device of {num_blocks} blocks of {block_size} bytes is too large"
            )));
        }
        Ok(Self {
            block_size,
            num_blocks,
            chunks: BTreeMap::new(),
            read_only: false,
        })
    }

    /// A device holding `data`, which must be a whole number of blocks.
    pub fn from_bytes(block_size: u32, data: Vec<u8>) -> Result<Self> {
        assert!(
            block_size >= 512 && block_size.is_power_of_two(),
            "bad block size {block_size}"
        );
        if data.len() % block_size as usize != 0 {
            return Err(Error::Misaligned {
                len: data.len(),
                block_size,
            });
        }
        let mut dev = Self::try_new(block_size, (data.len() / block_size as usize) as u64)?;
        dev.write_at(0, &data)?;
        Ok(dev)
    }

    pub fn set_read_only(&mut self, read_only: bool) {
        self.read_only = read_only;
    }

    /// Its bytes, the zeros of the chunks never written included.
    pub fn to_bytes(&self) -> Vec<u8> {
        let mut out = vec![0; self.len() as usize];
        self.read_at(0, &mut out);
        out
    }

    /// Bytes of memory its chunks hold.
    pub fn allocated(&self) -> u64 {
        (self.chunks.len() * CHUNK) as u64
    }

    /// Its size in bytes (fits a u64: `try_new`).
    fn len(&self) -> u64 {
        self.num_blocks * u64::from(self.block_size)
    }

    fn byte_offset(&self, lba: u64, len: usize) -> Result<u64> {
        self.geometry().check(lba, len)?;
        Ok(lba * u64::from(self.block_size))
    }

    /// The chunks of bytes `offset..offset + len`: (chunk, offset in it, offset in the range, length).
    fn pieces(offset: u64, len: usize) -> impl Iterator<Item = (u64, usize, usize, usize)> {
        let mut done = 0;
        core::iter::from_fn(move || {
            if done == len {
                return None;
            }
            let at = offset + done as u64;
            let (chunk, inner) = (at / CHUNK as u64, (at % CHUNK as u64) as usize);
            let n = (CHUNK - inner).min(len - done);
            let piece = (chunk, inner, done, n);
            done += n;
            Some(piece)
        })
    }

    fn read_at(&self, offset: u64, buf: &mut [u8]) {
        for (chunk, inner, at, n) in Self::pieces(offset, buf.len()) {
            match self.chunks.get(&chunk) {
                Some(c) => buf[at..at + n].copy_from_slice(&c[inner..inner + n]),
                None => buf[at..at + n].fill(0),
            }
        }
    }

    fn write_at(&mut self, offset: u64, data: &[u8]) -> Result<()> {
        for (chunk, inner, at, n) in Self::pieces(offset, data.len()) {
            let piece = &data[at..at + n];
            let c = match self.chunks.entry(chunk) {
                std::collections::btree_map::Entry::Occupied(e) => e.into_mut(),
                // Zeros where nothing was written: nothing to keep.
                std::collections::btree_map::Entry::Vacant(_) if piece.iter().all(|&b| b == 0) => {
                    continue;
                }
                std::collections::btree_map::Entry::Vacant(e) => e.insert(zeroed_chunk()?),
            };
            c[inner..inner + n].copy_from_slice(piece);
        }
        Ok(())
    }

    /// Zeros bytes `offset..offset + len`: the chunks they cover whole (the last one up to the device's end) are freed.
    fn zero_at(&mut self, offset: u64, len: usize) {
        let end = self.len();
        for (chunk, inner, _, n) in Self::pieces(offset, len) {
            if inner == 0 && (n == CHUNK || chunk * CHUNK as u64 + n as u64 == end) {
                self.chunks.remove(&chunk);
            } else if let Some(c) = self.chunks.get_mut(&chunk) {
                c[inner..inner + n].fill(0);
            }
        }
    }
}

/// A chunk of zeros, or [`Error::NoSpace`] when the memory cannot hold another one.
fn zeroed_chunk() -> Result<Box<[u8]>> {
    let mut v = Vec::new();
    v.try_reserve_exact(CHUNK)
        .map_err(|_| Error::NoSpace("out of memory for an in-memory disk's chunk".into()))?;
    v.resize(CHUNK, 0);
    Ok(v.into_boxed_slice())
}

impl BlockDevice for MemoryBlockDevice {
    fn geometry(&self) -> Geometry {
        Geometry {
            block_size: self.block_size,
            num_blocks: self.num_blocks,
            read_only: self.read_only,
        }
    }

    async fn read(&mut self, lba: u64, buf: &mut [u8]) -> Result<()> {
        let offset = self.byte_offset(lba, buf.len())?;
        self.read_at(offset, buf);
        Ok(())
    }

    async fn write(&mut self, lba: u64, buf: &[u8]) -> Result<()> {
        if self.read_only {
            return Err(Error::ReadOnly);
        }
        let offset = self.byte_offset(lba, buf.len())?;
        self.write_at(offset, buf)
    }

    async fn flush(&mut self) -> Result<()> {
        Ok(())
    }

    async fn discard(&mut self, lba: u64, blocks: u64) -> Result<()> {
        if self.read_only {
            return Err(Error::ReadOnly);
        }
        let bs = self.block_size as usize;
        let len = usize::try_from(blocks).ok().and_then(|b| b.checked_mul(bs));
        let Some(len) = len else {
            return Err(Error::OutOfRange {
                lba,
                blocks,
                num_blocks: self.num_blocks,
            });
        };
        let offset = self.byte_offset(lba, len)?;
        self.zero_at(offset, len);
        Ok(())
    }

    /// Discarded blocks read as zeros here.
    async fn write_zeroes(&mut self, lba: u64, blocks: u64) -> Result<()> {
        self.discard(lba, blocks).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Request;
    use crate::testutil::block_on;

    #[test]
    fn read_write_roundtrip() {
        let mut dev = MemoryBlockDevice::new(512, 8);
        let data: Vec<u8> = (0..1024).map(|i| i as u8).collect();
        block_on(dev.write(3, &data)).unwrap();
        let mut buf = vec![0; 1024];
        block_on(dev.read(3, &mut buf)).unwrap();
        assert_eq!(buf, data);
        assert_eq!(&dev.to_bytes()[3 * 512..5 * 512], &data[..]);
    }

    #[test]
    fn bounds_and_alignment() {
        let mut dev = MemoryBlockDevice::new(512, 4);
        let mut buf = vec![0; 512];
        assert!(matches!(
            block_on(dev.read(4, &mut buf)),
            Err(Error::OutOfRange { .. })
        ));
        assert!(matches!(
            block_on(dev.read(u64::MAX, &mut buf)),
            Err(Error::OutOfRange { .. })
        ));
        assert!(matches!(
            block_on(dev.write(0, &[0; 100])),
            Err(Error::Misaligned { .. })
        ));
        assert!(matches!(
            block_on(dev.discard(3, 2)),
            Err(Error::OutOfRange { .. })
        ));
    }

    #[test]
    fn read_only_rejects_writes() {
        let mut dev = MemoryBlockDevice::new(512, 4);
        dev.set_read_only(true);
        assert_eq!(block_on(dev.write(0, &[1; 512])), Err(Error::ReadOnly));
        assert_eq!(block_on(dev.discard(0, 1)), Err(Error::ReadOnly));
        assert!(block_on(dev.read(0, &mut [0; 512])).is_ok());
    }

    #[test]
    fn fill_zeroes_writes_in_pieces() {
        // 2.4 MiB: the default write_zeroes path writes 1 MiB at a time.
        let mut dev = MemoryBlockDevice::from_bytes(4096, vec![7; 600 * 4096]).unwrap();
        block_on(crate::device::fill_zeroes(&mut dev, 3, 590)).unwrap();
        let b = dev.to_bytes();
        assert!(b[..3 * 4096].iter().all(|&x| x == 7));
        assert!(b[3 * 4096..593 * 4096].iter().all(|&x| x == 0));
        assert!(b[593 * 4096..].iter().all(|&x| x == 7));
        assert!(matches!(
            block_on(crate::device::fill_zeroes(&mut dev, 590, 11)),
            Err(Error::OutOfRange { .. })
        ));
        block_on(dev.write_zeroes(0, 600)).unwrap();
        assert!(dev.to_bytes().iter().all(|&x| x == 0));
        assert_eq!(dev.allocated(), 0, "zeroed chunks are freed");
    }

    #[test]
    fn discard_zeroes() {
        let mut dev = MemoryBlockDevice::from_bytes(512, vec![7; 2048]).unwrap();
        block_on(dev.discard(1, 2)).unwrap();
        assert!(dev.to_bytes()[512..1536].iter().all(|&b| b == 0));
        assert!(dev.to_bytes()[..512].iter().all(|&b| b == 7));
    }

    #[test]
    fn submit_merges_and_splits_results() {
        let mut dev = MemoryBlockDevice::new(512, 16);
        let mut reqs = vec![
            Request::Write {
                lba: 0,
                data: vec![1; 512],
            },
            Request::Write {
                lba: 1,
                data: vec![2; 1024],
            },
            Request::Flush,
            Request::Read {
                lba: 0,
                buf: vec![0; 512],
            },
            Request::Read {
                lba: 1,
                buf: vec![0; 512],
            },
            Request::Read {
                lba: 2,
                buf: vec![0; 512],
            },
            Request::Read {
                lba: 15,
                buf: vec![0; 1024],
            },
            Request::Discard { lba: 2, blocks: 1 },
            Request::Read {
                lba: 2,
                buf: vec![9; 512],
            },
        ];
        let res = block_on(dev.submit(&mut reqs));
        assert!(res[..6].iter().all(Result::is_ok));
        assert!(matches!(res[6], Err(Error::OutOfRange { .. })));
        assert!(res[7..].iter().all(Result::is_ok));
        let bufs: Vec<_> = reqs
            .iter()
            .filter_map(|r| match r {
                Request::Read { buf, .. } => Some(buf.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(bufs[0], vec![1; 512]);
        assert_eq!(bufs[1], vec![2; 512]);
        assert_eq!(bufs[2], vec![2; 512]);
        assert_eq!(bufs[4], vec![0; 512]);
    }

    #[test]
    fn failed_merged_segment_isolates_bad_member() {
        let mut dev = MemoryBlockDevice::new(512, 2);
        let mut reqs = vec![
            Request::Write {
                lba: 1,
                data: vec![1; 512],
            },
            Request::Write {
                lba: 2,
                data: vec![1; 512],
            },
            Request::Read {
                lba: 0,
                buf: vec![9; 512],
            },
            Request::Read {
                lba: 1,
                buf: vec![9; 512],
            },
            Request::Read {
                lba: 2,
                buf: vec![9; 512],
            },
        ];
        let res = block_on(dev.submit(&mut reqs));
        assert!(res[0].is_ok());
        assert!(matches!(res[1], Err(Error::OutOfRange { .. })));
        assert!(res[2].is_ok() && res[3].is_ok());
        assert!(matches!(res[4], Err(Error::OutOfRange { .. })));
        assert_eq!(
            reqs[3],
            Request::Read {
                lba: 1,
                buf: vec![1; 512]
            }
        );
    }
    #[test]
    fn a_2_gib_device_and_larger_are_sparse() {
        // 2 GiB: one allocation of that size was past wasm32's isize::MAX.
        for blocks in [1u64 << 19, 1 << 22] {
            let mut dev = MemoryBlockDevice::try_new(4096, blocks).unwrap();
            assert_eq!(dev.geometry().num_blocks, blocks);
            assert_eq!(dev.allocated(), 0);
            let last = blocks - 1;
            block_on(dev.write(0, &[1; 4096])).unwrap();
            block_on(dev.write(last, &[2; 4096])).unwrap();
            // a write across two chunks (64 KiB each)
            block_on(dev.write(15, &[3; 2 * 4096])).unwrap();
            assert_eq!(dev.allocated(), 3 * CHUNK as u64);
            let mut buf = vec![9; 4096];
            block_on(dev.read(last, &mut buf)).unwrap();
            assert_eq!(buf, vec![2; 4096]);
            block_on(dev.read(blocks / 2, &mut buf)).unwrap();
            assert_eq!(buf, vec![0; 4096], "never written: zeros");
            let mut two = vec![9; 3 * 4096];
            block_on(dev.read(14, &mut two)).unwrap();
            assert!(two[..4096].iter().all(|&b| b == 0) && two[4096..].iter().all(|&b| b == 3));
            assert!(matches!(
                block_on(dev.read(blocks, &mut buf)),
                Err(Error::OutOfRange { .. })
            ));
            // zeros written where nothing is: nothing allocated
            block_on(dev.write(blocks / 2, &[0; 4096])).unwrap();
            assert_eq!(dev.allocated(), 3 * CHUNK as u64);
            // a discard frees the chunks it covers whole, zeroes the others' part
            block_on(dev.discard(0, 32)).unwrap();
            assert_eq!(dev.allocated(), CHUNK as u64);
            block_on(dev.read(15, &mut buf)).unwrap();
            assert_eq!(buf, vec![0; 4096]);
        }
    }

    #[test]
    fn a_device_too_large_to_address_is_an_error() {
        assert!(matches!(
            MemoryBlockDevice::try_new(4096, u64::MAX / 2),
            Err(Error::Io(_))
        ));
        let mut dev = MemoryBlockDevice::try_new(512, u64::MAX / 512).unwrap();
        let mut buf = vec![0; 512];
        block_on(dev.read(u64::MAX / 512 - 1, &mut buf)).unwrap();
        block_on(dev.write(u64::MAX / 512 - 1, &[5; 512])).unwrap();
        block_on(dev.read(u64::MAX / 512 - 1, &mut buf)).unwrap();
        assert_eq!(buf, vec![5; 512]);
    }

    #[test]
    fn from_bytes_keeps_no_zero_chunks() {
        let mut data = vec![0u8; 4 * CHUNK + 4096];
        data[CHUNK + 7] = 1;
        data[4 * CHUNK + 10] = 2;
        let dev = MemoryBlockDevice::from_bytes(4096, data.clone()).unwrap();
        assert_eq!(dev.allocated(), 2 * CHUNK as u64);
        assert_eq!(dev.to_bytes(), data);
    }
}
