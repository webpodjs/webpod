//! Block requests and completions in channel mode (see `docs/abi.md`, "Block requests").
//!
//! The engine sends [`REQ_HEADER_SIZE`]-byte request headers (followed by the data for writes)
//! and the host answers with [`COMPLETION_HEADER_SIZE`]-byte completion headers (followed by the
//! data for successful reads and `GET_ID`). Everything coming from the engine is untrusted:
//! [`decode_request`] validates every field and reports a [`Reject`] carrying the status to
//! complete the request with, instead of panicking.

/// Size of a request header.
pub const REQ_HEADER_SIZE: usize = 24;
/// Size of a completion header.
pub const COMPLETION_HEADER_SIZE: usize = 12;
/// virtio-blk sector size; `sector` fields are always in these units.
pub const SECTOR_SIZE: u32 = 512;
/// Length of the `GET_ID` answer (virtio-blk serial number).
pub const ID_LEN: usize = 20;

/// Request type, using virtio-blk numbers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Op {
    /// Read (`VIRTIO_BLK_T_IN`).
    In = 0,
    /// Write (`VIRTIO_BLK_T_OUT`).
    Out = 1,
    /// Flush (`VIRTIO_BLK_T_FLUSH`).
    Flush = 4,
    /// Device id string (`VIRTIO_BLK_T_GET_ID`).
    GetId = 8,
    /// Discard (`VIRTIO_BLK_T_DISCARD`).
    Discard = 11,
    /// Write zeroes (`VIRTIO_BLK_T_WRITE_ZEROES`).
    WriteZeroes = 13,
}

impl Op {
    fn from_u8(v: u8) -> Option<Self> {
        Some(match v {
            0 => Self::In,
            1 => Self::Out,
            4 => Self::Flush,
            8 => Self::GetId,
            11 => Self::Discard,
            13 => Self::WriteZeroes,
            _ => return None,
        })
    }
}

/// Completion status, using virtio-blk numbers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Status {
    /// `VIRTIO_BLK_S_OK`.
    Ok = 0,
    /// `VIRTIO_BLK_S_IOERR`.
    IoErr = 1,
    /// `VIRTIO_BLK_S_UNSUPP`.
    Unsupp = 2,
}

impl Status {
    fn from_u8(v: u8) -> Option<Self> {
        Some(match v {
            0 => Self::Ok,
            1 => Self::IoErr,
            2 => Self::Unsupp,
            _ => return None,
        })
    }
}

/// A raw request header.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RequestHeader {
    /// Request id, echoed in the completion.
    pub id: u32,
    /// Raw op byte (see [`Op`]).
    pub op: u8,
    /// Flags, currently always 0.
    pub flags: u8,
    /// First 512-byte sector.
    pub sector: u64,
    /// Data bytes for IN/OUT, sectors for DISCARD/WRITE_ZEROES, 0 otherwise.
    pub len: u32,
}

impl RequestHeader {
    /// Encodes the header (engine side, tests).
    pub fn encode(&self) -> [u8; REQ_HEADER_SIZE] {
        let mut b = [0; REQ_HEADER_SIZE];
        b[0..4].copy_from_slice(&self.id.to_le_bytes());
        b[4] = self.op;
        b[5] = self.flags;
        b[8..16].copy_from_slice(&self.sector.to_le_bytes());
        b[16..20].copy_from_slice(&self.len.to_le_bytes());
        b
    }
}

/// A validated request. `Write::data` borrows from the ring message.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Request<'a> {
    /// Read `len` bytes (a multiple of 512) at `sector`.
    Read {
        /// First sector.
        sector: u64,
        /// Bytes to read.
        len: u32,
    },
    /// Write `data` (a multiple of 512 bytes) at `sector`.
    Write {
        /// First sector.
        sector: u64,
        /// Payload.
        data: &'a [u8],
    },
    /// Make completed writes durable.
    Flush,
    /// Return the device id string.
    GetId,
    /// Discard `sectors` sectors at `sector`.
    Discard {
        /// First sector.
        sector: u64,
        /// Sector count.
        sectors: u32,
    },
    /// Zero `sectors` sectors at `sector`.
    WriteZeroes {
        /// First sector.
        sector: u64,
        /// Sector count.
        sectors: u32,
    },
}

impl Request<'_> {
    /// Sector range touched, as `(first, count)`; `None` for FLUSH and GET_ID.
    pub fn sectors(&self) -> Option<(u64, u64)> {
        let s = u64::from(SECTOR_SIZE);
        match *self {
            Request::Read { sector, len } => Some((sector, u64::from(len) / s)),
            Request::Write { sector, data } => Some((sector, data.len() as u64 / s)),
            Request::Discard { sector, sectors } | Request::WriteZeroes { sector, sectors } => {
                Some((sector, u64::from(sectors)))
            }
            Request::Flush | Request::GetId => None,
        }
    }

    /// Payload bytes the completion will carry on success.
    pub fn completion_len(&self) -> usize {
        match *self {
            Request::Read { len, .. } => len as usize,
            Request::GetId => ID_LEN,
            _ => 0,
        }
    }
}

/// A request that must be completed with `status` without touching the device.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Reject {
    /// The request id, or `None` if the message is too short to contain one (nothing can be
    /// completed; the host should treat the channel as corrupt).
    pub id: Option<u32>,
    /// Status to complete with: `Unsupp` for unknown ops or flags, `IoErr` otherwise.
    pub status: Status,
}

/// Decodes and validates a request message.
///
/// `max_read_len` bounds IN requests by what the completion ring can carry
/// (`capacity / 2 - 4 - COMPLETION_HEADER_SIZE`). Device bounds (sector range against the disk
/// size) are checked by the backend, not here.
pub fn decode_request(msg: &[u8], max_read_len: u32) -> Result<(u32, Request<'_>), Reject> {
    let id = msg
        .get(0..4)
        .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]));
    let ioerr = Reject {
        id,
        status: Status::IoErr,
    };
    if msg.len() < REQ_HEADER_SIZE {
        return Err(ioerr);
    }
    let id = id.unwrap_or_default();
    let (op, flags) = (msg[4], msg[5]);
    let reserved = msg[6] | msg[7] | msg[20] | msg[21] | msg[22] | msg[23];
    let sector = u64::from_le_bytes(msg[8..16].try_into().unwrap_or_default());
    let len = u32::from_le_bytes(msg[16..20].try_into().unwrap_or_default());
    let data = &msg[REQ_HEADER_SIZE..];

    let Some(op) = Op::from_u8(op) else {
        return Err(Reject {
            id: Some(id),
            status: Status::Unsupp,
        });
    };
    if flags != 0 {
        return Err(Reject {
            id: Some(id),
            status: Status::Unsupp,
        });
    }
    if reserved != 0 || (op != Op::Out && !data.is_empty()) {
        return Err(ioerr);
    }
    // Byte or sector count must not run past the 64-bit sector space.
    let sectors = match op {
        Op::In | Op::Out => u64::from(len / SECTOR_SIZE),
        Op::Discard | Op::WriteZeroes => u64::from(len),
        Op::Flush | Op::GetId => 0,
    };
    if sector.checked_add(sectors).is_none() {
        return Err(ioerr);
    }
    let req = match op {
        Op::In | Op::Out if len == 0 || len % SECTOR_SIZE != 0 => return Err(ioerr),
        Op::In if len > max_read_len => return Err(ioerr),
        Op::In => Request::Read { sector, len },
        Op::Out if data.len() != len as usize => return Err(ioerr),
        Op::Out => Request::Write { sector, data },
        Op::Flush | Op::GetId if len != 0 => return Err(ioerr),
        Op::Flush => Request::Flush,
        Op::GetId => Request::GetId,
        Op::Discard => Request::Discard {
            sector,
            sectors: len,
        },
        Op::WriteZeroes => Request::WriteZeroes {
            sector,
            sectors: len,
        },
    };
    Ok((id, req))
}

/// Writes a completion header into the first [`COMPLETION_HEADER_SIZE`] bytes of `out`
/// (typically a ring grant of `COMPLETION_HEADER_SIZE + data_len` bytes, whose tail the caller
/// fills with the data). Returns `false` if `out` is too short.
pub fn write_completion_header(out: &mut [u8], id: u32, status: Status, data_len: u32) -> bool {
    let Some(h) = out.get_mut(..COMPLETION_HEADER_SIZE) else {
        return false;
    };
    h[0..4].copy_from_slice(&id.to_le_bytes());
    h[4] = status as u8;
    h[5..8].fill(0);
    h[8..12].copy_from_slice(&data_len.to_le_bytes());
    true
}

/// A decoded completion (engine side, tests).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Completion<'a> {
    /// Request id.
    pub id: u32,
    /// Status.
    pub status: Status,
    /// Read data or device id.
    pub data: &'a [u8],
}

/// Decodes a completion message; `None` if malformed.
pub fn decode_completion(msg: &[u8]) -> Option<Completion<'_>> {
    if msg.len() < COMPLETION_HEADER_SIZE || msg[5..8] != [0, 0, 0] {
        return None;
    }
    let id = u32::from_le_bytes(msg[0..4].try_into().ok()?);
    let status = Status::from_u8(msg[4])?;
    let len = u32::from_le_bytes(msg[8..12].try_into().ok()?) as usize;
    let data = &msg[COMPLETION_HEADER_SIZE..];
    (data.len() == len).then_some(Completion { id, status, data })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::vec::Vec;

    const MAX: u32 = 256 * 1024;

    fn msg(h: RequestHeader, data: &[u8]) -> Vec<u8> {
        let mut m = h.encode().to_vec();
        m.extend_from_slice(data);
        m
    }

    fn hdr(id: u32, op: Op, sector: u64, len: u32) -> RequestHeader {
        RequestHeader {
            id,
            op: op as u8,
            flags: 0,
            sector,
            len,
        }
    }

    #[test]
    fn decodes_each_op() {
        let data = [7u8; 1024];
        assert_eq!(
            decode_request(&msg(hdr(1, Op::In, 8, 4096), &[]), MAX),
            Ok((
                1,
                Request::Read {
                    sector: 8,
                    len: 4096
                }
            ))
        );
        assert_eq!(
            decode_request(&msg(hdr(2, Op::Out, 3, 1024), &data), MAX),
            Ok((
                2,
                Request::Write {
                    sector: 3,
                    data: &data
                }
            ))
        );
        assert_eq!(
            decode_request(&msg(hdr(3, Op::Flush, 0, 0), &[]), MAX),
            Ok((3, Request::Flush))
        );
        assert_eq!(
            decode_request(&msg(hdr(4, Op::GetId, 0, 0), &[]), MAX),
            Ok((4, Request::GetId))
        );
        assert_eq!(
            decode_request(&msg(hdr(5, Op::Discard, 100, 16), &[]), MAX),
            Ok((
                5,
                Request::Discard {
                    sector: 100,
                    sectors: 16
                }
            ))
        );
        assert_eq!(
            decode_request(&msg(hdr(6, Op::WriteZeroes, 1, 2), &[]), MAX),
            Ok((
                6,
                Request::WriteZeroes {
                    sector: 1,
                    sectors: 2
                }
            ))
        );
    }

    #[test]
    fn helpers() {
        let r = Request::Read {
            sector: 8,
            len: 4096,
        };
        assert_eq!((r.sectors(), r.completion_len()), (Some((8, 8)), 4096));
        assert_eq!(
            (Request::GetId.sectors(), Request::GetId.completion_len()),
            (None, ID_LEN)
        );
    }

    #[test]
    fn rejects_with_right_status() {
        let ioerr = |id| {
            Err(Reject {
                id: Some(id),
                status: Status::IoErr,
            })
        };
        let unsupp = |id| {
            Err(Reject {
                id: Some(id),
                status: Status::Unsupp,
            })
        };
        // Unknown op and unknown flags are UNSUPP.
        let mut h = hdr(9, Op::In, 0, 512);
        h.op = 99;
        assert_eq!(decode_request(&msg(h, &[]), MAX), unsupp(9));
        let mut h = hdr(9, Op::In, 0, 512);
        h.flags = 1;
        assert_eq!(decode_request(&msg(h, &[]), MAX), unsupp(9));
        // Misaligned, empty, oversized, length mismatch, stray data, overflow are IOERR.
        assert_eq!(
            decode_request(&msg(hdr(1, Op::In, 0, 100), &[]), MAX),
            ioerr(1)
        );
        assert_eq!(
            decode_request(&msg(hdr(1, Op::In, 0, 0), &[]), MAX),
            ioerr(1)
        );
        assert_eq!(
            decode_request(&msg(hdr(1, Op::In, 0, MAX + 512), &[]), MAX),
            ioerr(1)
        );
        assert_eq!(
            decode_request(&msg(hdr(1, Op::Out, 0, 1024), &[0; 512]), MAX),
            ioerr(1)
        );
        assert_eq!(
            decode_request(&msg(hdr(1, Op::In, 0, 512), &[0; 4]), MAX),
            ioerr(1)
        );
        assert_eq!(
            decode_request(&msg(hdr(1, Op::Flush, 0, 1), &[]), MAX),
            ioerr(1)
        );
        assert_eq!(
            decode_request(&msg(hdr(1, Op::Discard, u64::MAX, 2), &[]), MAX),
            ioerr(1)
        );
        assert_eq!(
            decode_request(&msg(hdr(1, Op::In, u64::MAX, 1024), &[]), MAX),
            ioerr(1)
        );
        let mut m = msg(hdr(1, Op::Flush, 0, 0), &[]);
        m[21] = 1;
        assert_eq!(decode_request(&m, MAX), ioerr(1));
        // Truncated messages: id when available.
        assert_eq!(decode_request(&m[..10], MAX), ioerr(1));
        assert_eq!(
            decode_request(&m[..3], MAX),
            Err(Reject {
                id: None,
                status: Status::IoErr
            })
        );
    }

    #[test]
    fn completion_roundtrip() {
        let mut out = [0u8; COMPLETION_HEADER_SIZE + 4];
        assert!(write_completion_header(&mut out, 42, Status::Ok, 4));
        out[COMPLETION_HEADER_SIZE..].copy_from_slice(b"abcd");
        assert_eq!(
            decode_completion(&out),
            Some(Completion {
                id: 42,
                status: Status::Ok,
                data: b"abcd"
            })
        );
        assert!(!write_completion_header(&mut out[..8], 1, Status::Ok, 0));
        assert_eq!(decode_completion(&out[..COMPLETION_HEADER_SIZE + 2]), None);
        out[4] = 9;
        assert_eq!(decode_completion(&out), None);
    }

    #[test]
    fn fuzz_never_panics() {
        let mut x: u32 = 1;
        let mut buf = [0u8; 64];
        for _ in 0..100_000 {
            for b in buf.iter_mut() {
                x ^= x << 13;
                x ^= x >> 17;
                x ^= x << 5;
                *b = x as u8;
            }
            // Bias toward valid-looking ops and zero reserved fields.
            buf[4] %= 16;
            if x % 2 == 0 {
                buf[5..8].fill(0);
                buf[20..24].fill(0);
            }
            let n = (x as usize >> 8) % buf.len();
            let _ = decode_request(&buf[..n], MAX);
            let _ = decode_completion(&buf[..n]);
        }
    }
}
