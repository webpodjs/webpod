//! Serves channel-mode block requests (`webpod_abi::blk`) from a [`BlockDevice`].

use webpod_abi::blk::{
    COMPLETION_HEADER_SIZE, ID_LEN, Request as BlkRequest, SECTOR_SIZE, Segment, Status,
    decode_request_indirect, write_completion_header,
};

use crate::batch::Request;
use crate::device::BlockDevice;
use crate::error::Error;

/// WRITE_ZEROES is expanded into zero writes of at most this many bytes each.
const ZERO_CHUNK: usize = 1 << 20;

/// One completion to send back to the engine.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Completion {
    pub id: u32,
    pub status: Status,
    /// Read data (successful IN) or device id (GET_ID); empty otherwise.
    pub data: Vec<u8>,
}

impl Completion {
    /// Encoded message length.
    pub fn encoded_len(&self) -> usize {
        COMPLETION_HEADER_SIZE + self.data.len()
    }

    /// Encodes into `out`, which must be [`Completion::encoded_len`] bytes (e.g. a ring grant).
    pub fn encode_into(&self, out: &mut [u8]) {
        assert_eq!(out.len(), self.encoded_len());
        write_completion_header(out, self.id, self.status, self.data.len() as u32);
        out[COMPLETION_HEADER_SIZE..].copy_from_slice(&self.data);
    }
}

/// The engine memory indirect requests point into (guest RAM in the engine's
/// `SharedArrayBuffer`, `docs/design/blk-indirect.md`). Segments are validated against
/// [`EngineMemory::size`] before any access.
pub trait EngineMemory {
    /// Bytes addressable by segments.
    fn size(&self) -> u64;
    /// Copies `buf.len()` bytes at `addr` into `buf`.
    fn read(&self, addr: u64, buf: &mut [u8]);
    /// Copies `data` to `addr`.
    fn write(&mut self, addr: u64, data: &[u8]);
}

impl EngineMemory for Vec<u8> {
    fn size(&self) -> u64 {
        self.len() as u64
    }
    fn read(&self, addr: u64, buf: &mut [u8]) {
        buf.copy_from_slice(&self[addr as usize..addr as usize + buf.len()]);
    }
    fn write(&mut self, addr: u64, data: &[u8]) {
        self[addr as usize..addr as usize + data.len()].copy_from_slice(data);
    }
}

/// Translates batches of block request messages into [`BlockDevice::submit`] calls.
///
/// Requests of one batch are submitted together, so contiguous reads and writes are merged and
/// flushes stay barriers. Completions come back in request order.
pub struct BlkServer<D> {
    dev: D,
    serial: [u8; ID_LEN],
    max_read_len: u32,
    corrupt: u64,
}

/// Where the device requests generated for one message live in the submitted batch.
enum Plan {
    Done(Status, Vec<u8>),
    Submitted {
        range: core::ops::Range<usize>,
        kind: Kind,
    },
}

enum Kind {
    Read,
    /// An indirect read: the data goes to these segments of the engine memory.
    ReadInto(Vec<Segment>),
    Other,
}

impl<D: BlockDevice> BlkServer<D> {
    /// `serial` is returned by GET_ID (truncated or zero-padded to 20 bytes). `max_read_len`
    /// bounds reads by what one completion message can carry.
    pub fn new(dev: D, serial: &str, max_read_len: u32) -> Self {
        let mut s = [0u8; ID_LEN];
        let n = serial.len().min(ID_LEN);
        s[..n].copy_from_slice(&serial.as_bytes()[..n]);
        Self {
            dev,
            serial: s,
            max_read_len,
            corrupt: 0,
        }
    }

    /// Bounds reads by what one completion message can carry (ring payload limit minus the
    /// completion header); known once the engine's rings are attached.
    pub fn set_max_read_len(&mut self, max_read_len: u32) {
        self.max_read_len = max_read_len;
    }

    pub fn device(&mut self) -> &mut D {
        &mut self.dev
    }

    pub fn into_device(self) -> D {
        self.dev
    }

    /// Messages dropped because they were too short to carry an id. Nonzero means the engine
    /// side is broken; nothing could be completed for them.
    pub fn corrupt_messages(&self) -> u64 {
        self.corrupt
    }

    /// Handles one batch of request messages (indirect requests are UNSUPP).
    pub async fn handle_batch(&mut self, msgs: &[&[u8]]) -> Vec<Completion> {
        self.handle_batch_in(msgs, None).await
    }

    /// Handles one batch of request messages; indirect requests read and write `mem`.
    pub async fn handle_batch_in(
        &mut self,
        msgs: &[&[u8]],
        mut mem: Option<&mut dyn EngineMemory>,
    ) -> Vec<Completion> {
        let mem_size = mem.as_ref().map_or(0, |m| m.size());
        let geometry = self.dev.geometry();
        let bs = u64::from(geometry.block_size);
        let per_block = bs / u64::from(SECTOR_SIZE);
        let mut reqs: Vec<Request> = Vec::new();
        let mut plans: Vec<(u32, Plan)> = Vec::with_capacity(msgs.len());

        for msg in msgs {
            let (id, req) = match decode_request_indirect(msg, self.max_read_len, mem_size) {
                Ok(r) => r,
                Err(rej) => {
                    match rej.id {
                        Some(id) => plans.push((id, Plan::Done(rej.status, Vec::new()))),
                        None => self.corrupt += 1,
                    }
                    continue;
                }
            };
            // Convert the 512-byte sector range to device blocks; it must be block aligned.
            let lba = match req.sectors() {
                Some((first, count)) if first % per_block != 0 || count % per_block != 0 => {
                    plans.push((id, Plan::Done(Status::IoErr, Vec::new())));
                    continue;
                }
                Some((first, _)) => first / per_block,
                None => 0,
            };
            let start = reqs.len();
            let kind = match req {
                BlkRequest::GetId => {
                    plans.push((id, Plan::Done(Status::Ok, self.serial.to_vec())));
                    continue;
                }
                BlkRequest::Read { len, .. } => {
                    reqs.push(Request::Read {
                        lba,
                        buf: vec![0; len as usize],
                    });
                    Kind::Read
                }
                BlkRequest::Write { data, .. } => {
                    reqs.push(Request::Write {
                        lba,
                        data: data.to_vec(),
                    });
                    Kind::Other
                }
                BlkRequest::ReadIndirect { len, segments, .. } => {
                    reqs.push(Request::Read {
                        lba,
                        buf: vec![0; len as usize],
                    });
                    Kind::ReadInto(segments.iter().collect())
                }
                BlkRequest::WriteIndirect { len, segments, .. } => {
                    // Decoded only with memory, against its size.
                    let Some(m) = mem.as_deref_mut() else {
                        plans.push((id, Plan::Done(Status::IoErr, Vec::new())));
                        continue;
                    };
                    let mut data = vec![0; len as usize];
                    let mut pos = 0;
                    for s in segments.iter() {
                        m.read(s.addr, &mut data[pos..pos + s.len as usize]);
                        pos += s.len as usize;
                    }
                    reqs.push(Request::Write { lba, data });
                    Kind::Other
                }
                BlkRequest::Flush => {
                    reqs.push(Request::Flush);
                    Kind::Other
                }
                BlkRequest::Discard { sectors, .. } => {
                    reqs.push(Request::Discard {
                        lba,
                        blocks: u64::from(sectors) / per_block,
                    });
                    Kind::Other
                }
                BlkRequest::WriteZeroes { sectors, .. } => {
                    let total = u64::from(sectors) * u64::from(SECTOR_SIZE);
                    if lba
                        .checked_add(total / bs)
                        .is_none_or(|e| e > geometry.num_blocks)
                    {
                        plans.push((id, Plan::Done(Status::IoErr, Vec::new())));
                        continue;
                    }
                    let mut done = 0u64;
                    while done < total {
                        let n = (total - done).min(ZERO_CHUNK as u64);
                        reqs.push(Request::Write {
                            lba: lba + done / bs,
                            data: vec![0; n as usize],
                        });
                        done += n;
                    }
                    Kind::Other
                }
            };
            plans.push((
                id,
                Plan::Submitted {
                    range: start..reqs.len(),
                    kind,
                },
            ));
        }

        let results = self.dev.submit(&mut reqs).await;
        let mut reqs: Vec<Option<Request>> = reqs.into_iter().map(Some).collect();
        plans
            .into_iter()
            .map(|(id, plan)| match plan {
                Plan::Done(status, data) => Completion { id, status, data },
                Plan::Submitted { range, kind } => {
                    let failed = results[range.clone()].iter().find_map(|r| r.as_ref().err());
                    match failed {
                        Some(e) => Completion {
                            id,
                            status: status_of(e),
                            data: Vec::new(),
                        },
                        None => {
                            let data = match (kind, reqs[range.start].take()) {
                                (Kind::Read, Some(Request::Read { buf, .. })) => buf,
                                (Kind::ReadInto(segs), Some(Request::Read { buf, .. })) => {
                                    if let Some(m) = mem.as_deref_mut() {
                                        let mut pos = 0;
                                        for s in segs {
                                            m.write(s.addr, &buf[pos..pos + s.len as usize]);
                                            pos += s.len as usize;
                                        }
                                    }
                                    Vec::new()
                                }
                                _ => Vec::new(),
                            };
                            Completion {
                                id,
                                status: Status::Ok,
                                data,
                            }
                        }
                    }
                }
            })
            .collect()
    }
}

fn status_of(_: &Error) -> Status {
    // virtio-blk has no finer status; out-of-range, read-only and backend failures are all IOERR.
    Status::IoErr
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::memory::MemoryBlockDevice;
    use crate::testutil::block_on;
    use webpod_abi::blk::{Op, RequestHeader, decode_completion};

    fn msg(id: u32, op: Op, sector: u64, len: u32, data: &[u8]) -> Vec<u8> {
        let mut m = RequestHeader {
            id,
            op: op as u8,
            flags: 0,
            sector,
            len,
        }
        .encode()
        .to_vec();
        m.extend_from_slice(data);
        m
    }

    fn run<D: BlockDevice>(srv: &mut BlkServer<D>, msgs: &[Vec<u8>]) -> Vec<Completion> {
        let refs: Vec<&[u8]> = msgs.iter().map(Vec::as_slice).collect();
        block_on(srv.handle_batch(&refs))
    }

    fn indirect(id: u32, op: Op, sector: u64, segs: &[Segment]) -> Vec<u8> {
        let len = segs.iter().map(|s| s.len).sum();
        let mut m = RequestHeader {
            id,
            op: op as u8,
            flags: webpod_abi::blk::FLAG_INDIRECT,
            sector,
            len,
        }
        .encode()
        .to_vec();
        m.extend_from_slice(&(segs.len() as u32).to_le_bytes());
        m.extend_from_slice(&[0; 4]);
        for s in segs {
            m.extend_from_slice(&s.encode());
        }
        m
    }

    #[test]
    fn indirect_requests_move_data_through_engine_memory() {
        let mut srv = BlkServer::new(MemoryBlockDevice::new(4096, 256), "d", 4096);
        let mut ram = vec![0u8; 1 << 20];
        for (i, b) in ram[..12288].iter_mut().enumerate() {
            *b = (i % 251) as u8;
        }
        let seg = |addr, len| Segment { addr, len };
        // Write 12 KiB from three uneven pieces, then read it back elsewhere, split differently.
        let w = indirect(
            1,
            Op::Out,
            8,
            &[seg(0, 1000), seg(1000, 7192), seg(8192, 4096)],
        );
        let r = indirect(2, Op::In, 8, &[seg(500_000, 5000), seg(600_000, 7288)]);
        let refs = [w.as_slice(), r.as_slice()];
        let c = block_on(srv.handle_batch_in(&refs, Some(&mut ram)));
        assert_eq!(
            c.iter()
                .map(|c| (c.id, c.status, c.data.len()))
                .collect::<Vec<_>>(),
            [(1, Status::Ok, 0), (2, Status::Ok, 0)],
            "indirect reads complete without inline data"
        );
        let mut back = ram[500_000..505_000].to_vec();
        back.extend_from_slice(&ram[600_000..607_288]);
        assert_eq!(back, &ram[..12288]);
        // Larger than the ring could carry inline (max_read_len 4096), still fine.
        assert_eq!(srv.device().to_bytes()[4096..16384], ram[..12288]);
        // Bad segments fail alone; without engine memory the flag is unsupported.
        let bad = indirect(3, Op::In, 8, &[seg((1 << 20) - 512, 1024)]);
        let refs = [bad.as_slice(), r.as_slice()];
        let c = block_on(srv.handle_batch_in(&refs, Some(&mut ram)));
        assert_eq!((c[0].status, c[1].status), (Status::IoErr, Status::Ok));
        assert_eq!(
            run(&mut srv, std::slice::from_ref(&r))[0].status,
            Status::Unsupp
        );
    }

    #[test]
    fn write_flush_read_getid() {
        let mut srv = BlkServer::new(MemoryBlockDevice::new(512, 64), "webpod-root", 65536);
        let c = run(
            &mut srv,
            &[
                msg(1, Op::Out, 2, 1024, &[5; 1024]),
                msg(2, Op::Flush, 0, 0, &[]),
                msg(3, Op::In, 2, 1536, &[]),
                msg(4, Op::GetId, 0, 0, &[]),
            ],
        );
        assert_eq!(
            c.iter().map(|c| (c.id, c.status)).collect::<Vec<_>>(),
            [
                (1, Status::Ok),
                (2, Status::Ok),
                (3, Status::Ok),
                (4, Status::Ok)
            ]
        );
        assert_eq!(&c[2].data[..1024], &[5; 1024]);
        assert_eq!(&c[2].data[1024..], &[0; 512]);
        assert_eq!(&c[3].data[..11], b"webpod-root");
        assert_eq!(c[3].data.len(), ID_LEN);

        let mut out = vec![0; c[2].encoded_len()];
        c[2].encode_into(&mut out);
        let d = decode_completion(&out).unwrap();
        assert_eq!((d.id, d.status, d.data.len()), (3, Status::Ok, 1536));
    }

    #[test]
    fn errors_are_per_request() {
        let mut srv = BlkServer::new(MemoryBlockDevice::new(512, 8), "x", 4096);
        let mut bad_op = msg(9, Op::In, 0, 512, &[]);
        bad_op[4] = 77;
        let c = run(
            &mut srv,
            &[
                msg(1, Op::Out, 6, 1024, &[1; 1024]),
                msg(2, Op::Out, 8, 512, &[1; 512]), // past the end, contiguous with #1
                bad_op,
                msg(4, Op::In, 0, 8192, &[]), // larger than max_read_len
                vec![1, 2],                   // too short for an id
                msg(6, Op::In, 6, 1024, &[]),
            ],
        );
        assert_eq!(
            c.iter().map(|c| (c.id, c.status)).collect::<Vec<_>>(),
            [
                (1, Status::Ok),
                (2, Status::IoErr),
                (9, Status::Unsupp),
                (4, Status::IoErr),
                (6, Status::Ok)
            ]
        );
        assert_eq!(c[4].data, vec![1; 1024]);
        assert_eq!(srv.corrupt_messages(), 1);
    }

    #[test]
    fn write_zeroes_and_discard() {
        let dev = MemoryBlockDevice::from_bytes(512, vec![9; 4 << 20]).unwrap();
        let mut srv = BlkServer::new(dev, "x", 1 << 20);
        // 3 MiB of zeroes starting at sector 1: expanded into several chunked writes.
        let c = run(
            &mut srv,
            &[
                msg(1, Op::WriteZeroes, 1, 6144, &[]),
                msg(2, Op::Discard, 0, 1, &[]),
                msg(3, Op::WriteZeroes, 8191, 2, &[]),
            ],
        );
        assert_eq!(
            c.iter().map(|c| c.status).collect::<Vec<_>>(),
            [Status::Ok, Status::Ok, Status::IoErr]
        );
        let bytes = srv.device().to_bytes();
        assert!(bytes[512..512 + (3 << 20)].iter().all(|&b| b == 0));
        assert_eq!(bytes[512 + (3 << 20)], 9);
    }

    #[test]
    fn larger_device_blocks_need_alignment() {
        let mut srv = BlkServer::new(MemoryBlockDevice::new(4096, 4), "x", 65536);
        let c = run(
            &mut srv,
            &[
                msg(1, Op::Out, 8, 4096, &[3; 4096]), // block 1
                msg(2, Op::Out, 1, 4096, &[3; 4096]), // sector 1: not block aligned
                msg(3, Op::In, 8, 512, &[]),          // short of a block
                msg(4, Op::In, 8, 4096, &[]),
            ],
        );
        assert_eq!(
            c.iter().map(|c| c.status).collect::<Vec<_>>(),
            [Status::Ok, Status::IoErr, Status::IoErr, Status::Ok]
        );
        assert_eq!(c[3].data, vec![3; 4096]);
    }
}
