use crate::device::{BlockDevice, Geometry};
use crate::error::{Error, Result};

/// A RAM-backed block device. Used for tests, scratch disks and as a reference backend.
#[derive(Debug, Clone)]
pub struct MemoryBlockDevice {
    block_size: u32,
    data: Vec<u8>,
    read_only: bool,
}

impl MemoryBlockDevice {
    /// A zero-filled device of `num_blocks` blocks of `block_size` bytes.
    ///
    /// Panics if `block_size` is not a power of two of at least 512.
    pub fn new(block_size: u32, num_blocks: u64) -> Self {
        assert!(
            block_size >= 512 && block_size.is_power_of_two(),
            "bad block size {block_size}"
        );
        let len = usize::try_from(num_blocks * u64::from(block_size)).expect("device too large");
        Self {
            block_size,
            data: vec![0; len],
            read_only: false,
        }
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
        Ok(Self {
            block_size,
            data,
            read_only: false,
        })
    }

    pub fn set_read_only(&mut self, read_only: bool) {
        self.read_only = read_only;
    }

    pub fn as_bytes(&self) -> &[u8] {
        &self.data
    }

    pub fn into_bytes(self) -> Vec<u8> {
        self.data
    }

    fn byte_range(&self, lba: u64, len: usize) -> Result<core::ops::Range<usize>> {
        self.geometry().check(lba, len)?;
        let start = (lba * u64::from(self.block_size)) as usize;
        Ok(start..start + len)
    }
}

impl BlockDevice for MemoryBlockDevice {
    fn geometry(&self) -> Geometry {
        Geometry {
            block_size: self.block_size,
            num_blocks: (self.data.len() / self.block_size as usize) as u64,
            read_only: self.read_only,
        }
    }

    async fn read(&mut self, lba: u64, buf: &mut [u8]) -> Result<()> {
        let r = self.byte_range(lba, buf.len())?;
        buf.copy_from_slice(&self.data[r]);
        Ok(())
    }

    async fn write(&mut self, lba: u64, buf: &[u8]) -> Result<()> {
        if self.read_only {
            return Err(Error::ReadOnly);
        }
        let r = self.byte_range(lba, buf.len())?;
        self.data[r].copy_from_slice(buf);
        Ok(())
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
                num_blocks: self.geometry().num_blocks,
            });
        };
        let r = self.byte_range(lba, len)?;
        self.data[r].fill(0);
        Ok(())
    }

    /// Discarded blocks read as zeros here.
    async fn write_zeroes(&mut self, lba: u64, blocks: u64) -> Result<()> {
        self.discard(lba, blocks).await
    }
}

/// Chunk of a [`SparseMemoryDevice`].
const SPARSE_CHUNK: usize = 64 * 1024;

/// A RAM-backed block device that holds only the chunks written to (64 KiB each) and reads zeros
/// elsewhere: a large scratch disk (a pod's data disk kept in memory, which mkfs and the guest
/// write here and there) costs what it holds, where [`MemoryBlockDevice`] allocates all of it (a
/// 2 GiB data disk does not fit a wasm32 heap next to the rest).
#[derive(Debug)]
pub struct SparseMemoryDevice {
    block_size: u32,
    num_blocks: u64,
    chunks: Vec<Option<Box<[u8]>>>,
}

impl SparseMemoryDevice {
    /// A zero-filled device of `num_blocks` blocks of `block_size` bytes.
    ///
    /// Panics if `block_size` is not a power of two from 512 to 64 KiB.
    pub fn new(block_size: u32, num_blocks: u64) -> Self {
        assert!(
            block_size >= 512
                && block_size.is_power_of_two()
                && block_size as usize <= SPARSE_CHUNK,
            "bad block size {block_size}"
        );
        let bytes = num_blocks * u64::from(block_size);
        let n = usize::try_from(bytes.div_ceil(SPARSE_CHUNK as u64)).expect("device too large");
        Self {
            block_size,
            num_blocks,
            chunks: (0..n).map(|_| None).collect(),
        }
    }

    /// Bytes held: the chunks written to.
    pub fn held(&self) -> usize {
        self.chunks.iter().filter(|c| c.is_some()).count() * SPARSE_CHUNK
    }

    /// The pieces of `len` bytes from block `lba`, after checking the range: (chunk, offset in
    /// it, range in the caller's buffer).
    fn pieces(
        &self,
        lba: u64,
        len: usize,
    ) -> Result<impl Iterator<Item = (usize, usize, core::ops::Range<usize>)>> {
        self.geometry().check(lba, len)?;
        let start = lba * u64::from(self.block_size);
        let mut done = 0;
        Ok(std::iter::from_fn(move || {
            if done == len {
                return None;
            }
            let at = start + done as u64;
            let (chunk, off) = (
                (at / SPARSE_CHUNK as u64) as usize,
                (at % SPARSE_CHUNK as u64) as usize,
            );
            let n = (SPARSE_CHUNK - off).min(len - done);
            done += n;
            Some((chunk, off, done - n..done))
        }))
    }
}

impl BlockDevice for SparseMemoryDevice {
    fn geometry(&self) -> Geometry {
        Geometry {
            block_size: self.block_size,
            num_blocks: self.num_blocks,
            read_only: false,
        }
    }

    async fn read(&mut self, lba: u64, buf: &mut [u8]) -> Result<()> {
        for (chunk, off, r) in self.pieces(lba, buf.len())? {
            match &self.chunks[chunk] {
                Some(c) => buf[r.clone()].copy_from_slice(&c[off..off + r.len()]),
                None => buf[r].fill(0),
            }
        }
        Ok(())
    }

    async fn write(&mut self, lba: u64, buf: &[u8]) -> Result<()> {
        let pieces: Vec<_> = self.pieces(lba, buf.len())?.collect();
        for (chunk, off, r) in pieces {
            let c = self.chunks[chunk].get_or_insert_with(|| vec![0; SPARSE_CHUNK].into());
            c[off..off + r.len()].copy_from_slice(&buf[r]);
        }
        Ok(())
    }

    async fn flush(&mut self) -> Result<()> {
        Ok(())
    }

    /// Chunks discarded whole are freed.
    async fn discard(&mut self, lba: u64, blocks: u64) -> Result<()> {
        let len = usize::try_from(blocks)
            .ok()
            .and_then(|b| b.checked_mul(self.block_size as usize));
        let Some(len) = len else {
            return Err(Error::OutOfRange {
                lba,
                blocks,
                num_blocks: self.num_blocks,
            });
        };
        let pieces: Vec<_> = self.pieces(lba, len)?.collect();
        for (chunk, off, r) in pieces {
            if r.len() == SPARSE_CHUNK {
                self.chunks[chunk] = None;
            } else if let Some(c) = &mut self.chunks[chunk] {
                c[off..off + r.len()].fill(0);
            }
        }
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
    fn sparse_holds_what_is_written() {
        // 2 GiB: nothing allocated until written.
        let mut dev = SparseMemoryDevice::new(4096, (2u64 << 30) / 4096);
        assert_eq!(dev.held(), 0);
        let mut buf = vec![9; 8192];
        block_on(dev.read(100, &mut buf)).unwrap();
        assert!(buf.iter().all(|&b| b == 0));
        // Across a chunk boundary (blocks 15 and 16 of 4 KiB: chunks 0 and 1).
        let data: Vec<u8> = (0..8192).map(|i| (i % 251) as u8).collect();
        block_on(dev.write(15, &data)).unwrap();
        assert_eq!(dev.held(), 2 * SPARSE_CHUNK);
        block_on(dev.read(15, &mut buf)).unwrap();
        assert_eq!(buf, data);
        let mut one = vec![9; 4096];
        block_on(dev.read(14, &mut one)).unwrap();
        assert!(one.iter().all(|&b| b == 0));
        // The last block, and past it.
        block_on(dev.write(dev.num_blocks - 1, &[7; 4096])).unwrap();
        assert!(matches!(
            block_on(dev.write(dev.num_blocks, &[7; 4096])),
            Err(Error::OutOfRange { .. })
        ));
        // A discard of a whole chunk frees it (chunk 0), of part of one zeroes that part (chunk 1).
        block_on(dev.discard(0, 16)).unwrap();
        block_on(dev.discard(16, 1)).unwrap();
        assert_eq!(dev.held(), 2 * SPARSE_CHUNK);
        block_on(dev.read(15, &mut buf)).unwrap();
        assert!(buf.iter().all(|&b| b == 0));
        assert!(matches!(
            block_on(dev.discard(dev.num_blocks - 1, 2)),
            Err(Error::OutOfRange { .. })
        ));
    }

    #[test]
    fn read_write_roundtrip() {
        let mut dev = MemoryBlockDevice::new(512, 8);
        let data: Vec<u8> = (0..1024).map(|i| i as u8).collect();
        block_on(dev.write(3, &data)).unwrap();
        let mut buf = vec![0; 1024];
        block_on(dev.read(3, &mut buf)).unwrap();
        assert_eq!(buf, data);
        assert_eq!(&dev.as_bytes()[3 * 512..5 * 512], &data[..]);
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
        let b = dev.as_bytes();
        assert!(b[..3 * 4096].iter().all(|&x| x == 7));
        assert!(b[3 * 4096..593 * 4096].iter().all(|&x| x == 0));
        assert!(b[593 * 4096..].iter().all(|&x| x == 7));
        assert!(matches!(
            block_on(crate::device::fill_zeroes(&mut dev, 590, 11)),
            Err(Error::OutOfRange { .. })
        ));
        block_on(dev.write_zeroes(0, 600)).unwrap();
        assert!(dev.as_bytes().iter().all(|&x| x == 0));
    }

    #[test]
    fn discard_zeroes() {
        let mut dev = MemoryBlockDevice::from_bytes(512, vec![7; 2048]).unwrap();
        block_on(dev.discard(1, 2)).unwrap();
        assert!(dev.as_bytes()[512..1536].iter().all(|&b| b == 0));
        assert!(dev.as_bytes()[..512].iter().all(|&b| b == 7));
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
}
