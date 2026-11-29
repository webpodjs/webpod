use crate::device::BlockDevice;
use crate::error::{Error, Result};

/// Result of [`copy_device`].
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct CopyStats {
    /// Bytes read from the source.
    pub read_bytes: u64,
    /// Bytes written to the destination (all-zero chunks are skipped).
    pub written_bytes: u64,
}

/// Copies `src` onto `dst` (export / import of a volume). The destination must be at least as
/// large and is assumed to read as zeros where the source is zero (a fresh or discarded
/// device), so all-zero chunks are skipped and the copy stays sparse. `chunk` is the I/O size
/// in bytes, a multiple of both block sizes.
pub async fn copy_device<S: BlockDevice, D: BlockDevice>(
    src: &mut S,
    dst: &mut D,
    chunk: usize,
) -> Result<CopyStats> {
    let (sg, dg) = (src.geometry(), dst.geometry());
    let (sbs, dbs) = (sg.block_size as usize, dg.block_size as usize);
    if chunk == 0 || chunk % sbs != 0 || chunk % dbs != 0 {
        return Err(Error::Misaligned {
            len: chunk,
            block_size: sg.block_size.max(dg.block_size),
        });
    }
    let total = sg.size_bytes();
    if dg.size_bytes() < total {
        return Err(Error::OutOfRange {
            lba: 0,
            blocks: sg.num_blocks,
            num_blocks: dg.num_blocks,
        });
    }
    if total % dbs as u64 != 0 {
        return Err(Error::Misaligned {
            len: total as usize,
            block_size: dg.block_size,
        });
    }
    let mut stats = CopyStats::default();
    let mut buf = vec![0u8; chunk];
    let mut off = 0u64;
    while off < total {
        let n = (total - off).min(chunk as u64) as usize;
        let b = &mut buf[..n];
        src.read(off / sbs as u64, b).await?;
        stats.read_bytes += n as u64;
        if b.iter().any(|&x| x != 0) {
            dst.write(off / dbs as u64, b).await?;
            stats.written_bytes += n as u64;
        }
        off += n as u64;
    }
    dst.flush().await?;
    Ok(stats)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::memory::MemoryBlockDevice;
    use crate::testutil::block_on;

    #[test]
    fn sparse_copy_across_block_sizes() {
        let mut data = vec![0u8; 64 * 1024];
        data[100] = 1;
        data[40000] = 2;
        let mut src = MemoryBlockDevice::from_bytes(512, data.clone()).unwrap();
        let mut dst = MemoryBlockDevice::new(4096, 32);
        let s = block_on(copy_device(&mut src, &mut dst, 8192)).unwrap();
        assert_eq!(
            s,
            CopyStats {
                read_bytes: 65536,
                written_bytes: 16384
            }
        );
        assert_eq!(&dst.as_bytes()[..65536], &data[..]);
    }

    #[test]
    fn rejects_small_destination_and_bad_chunk() {
        let mut src = MemoryBlockDevice::new(512, 16);
        let mut dst = MemoryBlockDevice::new(512, 8);
        assert!(block_on(copy_device(&mut src, &mut dst, 4096)).is_err());
        let mut dst = MemoryBlockDevice::new(4096, 8);
        assert!(block_on(copy_device(&mut src, &mut dst, 1024)).is_err());
    }
}
