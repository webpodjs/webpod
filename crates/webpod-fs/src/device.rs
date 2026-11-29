use crate::batch::{Request, Segment, plan_with_block_size};
use crate::error::{Error, Result};

/// Static shape of a block device.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Geometry {
    /// Bytes per block. A power of two, at least 512.
    pub block_size: u32,
    /// Number of blocks.
    pub num_blocks: u64,
    pub read_only: bool,
}

impl Geometry {
    pub fn size_bytes(&self) -> u64 {
        self.num_blocks * u64::from(self.block_size)
    }

    /// Checks that `len` bytes starting at block `lba` are aligned and in range,
    /// and returns the number of blocks they cover.
    pub fn check(&self, lba: u64, len: usize) -> Result<u64> {
        let bs = self.block_size as usize;
        if len % bs != 0 {
            return Err(Error::Misaligned {
                len,
                block_size: self.block_size,
            });
        }
        let blocks = (len / bs) as u64;
        match lba.checked_add(blocks) {
            Some(end) if end <= self.num_blocks => Ok(blocks),
            _ => Err(Error::OutOfRange {
                lba,
                blocks,
                num_blocks: self.num_blocks,
            }),
        }
    }
}

/// An async, block-addressed storage device, independent of virtio.
///
/// Methods take `&mut self`: a device is driven by one request processor at a time; batching
/// through [`BlockDevice::submit`] is how callers get throughput. Futures need not be `Send`,
/// since browser backends live on a single worker thread.
#[allow(async_fn_in_trait)]
pub trait BlockDevice {
    fn geometry(&self) -> Geometry;

    /// Reads `buf.len()` bytes (a multiple of the block size) starting at block `lba`.
    async fn read(&mut self, lba: u64, buf: &mut [u8]) -> Result<()>;

    /// Writes `buf` (a multiple of the block size) starting at block `lba`.
    async fn write(&mut self, lba: u64, buf: &[u8]) -> Result<()>;

    /// Reads consecutive blocks starting at `lba` into several buffers (scatter). The default
    /// reads into one temporary buffer and copies; backends that can read at an offset into each
    /// buffer directly should override it.
    async fn read_vectored(&mut self, lba: u64, bufs: &mut [&mut [u8]]) -> Result<()> {
        if let [buf] = bufs {
            return self.read(lba, buf).await;
        }
        let mut merged = vec![0u8; bufs.iter().map(|b| b.len()).sum()];
        self.read(lba, &mut merged).await?;
        let mut off = 0;
        for buf in bufs {
            let n = buf.len();
            buf.copy_from_slice(&merged[off..off + n]);
            off += n;
        }
        Ok(())
    }

    /// Writes several buffers to consecutive blocks starting at `lba` (gather). The default
    /// concatenates them and issues one write.
    async fn write_vectored(&mut self, lba: u64, bufs: &[&[u8]]) -> Result<()> {
        if let [buf] = bufs {
            return self.write(lba, buf).await;
        }
        self.write(lba, &bufs.concat()).await
    }

    /// Makes all completed writes durable.
    async fn flush(&mut self) -> Result<()>;

    /// Hints that `blocks` blocks starting at `lba` are unused. Contents become unspecified.
    async fn discard(&mut self, lba: u64, blocks: u64) -> Result<()> {
        let g = self.geometry();
        if g.read_only {
            return Err(Error::ReadOnly);
        }
        match lba.checked_add(blocks) {
            Some(end) if end <= g.num_blocks => Ok(()),
            _ => Err(Error::OutOfRange {
                lba,
                blocks,
                num_blocks: g.num_blocks,
            }),
        }
    }

    /// Makes `blocks` blocks starting at `lba` read as zeros. The default writes zeros
    /// ([`fill_zeroes`]); backends override it when they can drop the data instead.
    async fn write_zeroes(&mut self, lba: u64, blocks: u64) -> Result<()> {
        fill_zeroes(self, lba, blocks).await
    }

    /// Executes a batch of requests in order, coalescing adjacent reads and adjacent writes
    /// into single backend calls. Returns one result per request; read buffers are filled in
    /// place. Flushes act as barriers and are never reordered. If a merged operation fails, its
    /// members are retried individually so only the offending requests report an error.
    async fn submit(&mut self, requests: &mut [Request]) -> Vec<Result<()>> {
        let mut results = vec![Ok(()); requests.len()];
        for seg in plan_with_block_size(requests, self.geometry().block_size) {
            let range = seg.range();
            let res = run_segment(self, requests, &seg).await;
            if res.is_err() && range.len() > 1 {
                // Retry members one by one so only the offending requests fail.
                for i in range {
                    results[i] = run_one(self, &mut requests[i]).await;
                }
            } else {
                results[range].fill(res);
            }
        }
        results
    }
}

/// Writes zeros over `blocks` blocks starting at `lba`, at most 1 MiB per call.
pub(crate) async fn fill_zeroes<D: BlockDevice + ?Sized>(
    dev: &mut D,
    lba: u64,
    blocks: u64,
) -> Result<()> {
    let g = dev.geometry();
    if g.read_only {
        return Err(Error::ReadOnly);
    }
    let end = lba
        .checked_add(blocks)
        .filter(|&e| e <= g.num_blocks)
        .ok_or(Error::OutOfRange {
            lba,
            blocks,
            num_blocks: g.num_blocks,
        })?;
    let bs = u64::from(g.block_size);
    let per = ((1 << 20) / bs).clamp(1, blocks.max(1));
    let zeros = vec![0u8; (per * bs) as usize];
    let mut at = lba;
    while at < end {
        let n = per.min(end - at);
        dev.write(at, &zeros[..(n * bs) as usize]).await?;
        at += n;
    }
    Ok(())
}

async fn run_one<D: BlockDevice + ?Sized>(dev: &mut D, req: &mut Request) -> Result<()> {
    match req {
        Request::Read { lba, buf } => dev.read(*lba, buf).await,
        Request::Write { lba, data } => dev.write(*lba, data).await,
        Request::Flush => dev.flush().await,
        Request::Discard { lba, blocks } => dev.discard(*lba, *blocks).await,
    }
}

async fn run_segment<D: BlockDevice + ?Sized>(
    dev: &mut D,
    requests: &mut [Request],
    seg: &Segment,
) -> Result<()> {
    let reqs = &mut requests[seg.range()];
    match seg {
        Segment::Read { lba, .. } => {
            let mut bufs: Vec<&mut [u8]> = reqs
                .iter_mut()
                .filter_map(|r| match r {
                    Request::Read { buf, .. } => Some(buf.as_mut_slice()),
                    _ => None,
                })
                .collect();
            dev.read_vectored(*lba, &mut bufs).await
        }
        Segment::Write { lba, .. } => {
            let bufs: Vec<&[u8]> = reqs
                .iter()
                .filter_map(|r| match r {
                    Request::Write { data, .. } => Some(data.as_slice()),
                    _ => None,
                })
                .collect();
            dev.write_vectored(*lba, &bufs).await
        }
        Segment::Flush { .. } => dev.flush().await,
        Segment::Discard { lba, blocks, .. } => dev.discard(*lba, *blocks).await,
    }
}
