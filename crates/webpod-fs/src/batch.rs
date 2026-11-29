use core::ops::Range;

/// One block request, as produced by a virtio-blk queue.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Request {
    Read { lba: u64, buf: Vec<u8> },
    Write { lba: u64, data: Vec<u8> },
    Flush,
    Discard { lba: u64, blocks: u64 },
}

impl Request {
    /// Payload length in bytes (0 for flush and discard).
    pub fn len(&self) -> usize {
        match self {
            Request::Read { buf, .. } => buf.len(),
            Request::Write { data, .. } => data.len(),
            Request::Flush | Request::Discard { .. } => 0,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

/// A run of consecutive requests executed as one backend operation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Segment {
    Read {
        start: usize,
        end: usize,
        lba: u64,
    },
    Write {
        start: usize,
        end: usize,
        lba: u64,
    },
    Flush {
        index: usize,
    },
    Discard {
        start: usize,
        end: usize,
        lba: u64,
        blocks: u64,
    },
}

impl Segment {
    /// Indices of the requests covered by this segment.
    pub fn range(&self) -> Range<usize> {
        match *self {
            Segment::Read { start, end, .. }
            | Segment::Write { start, end, .. }
            | Segment::Discard { start, end, .. } => start..end,
            Segment::Flush { index } => index..index + 1,
        }
    }
}

/// Splits `requests` into segments, merging runs of consecutive same-kind requests whose block
/// ranges are contiguous. Order is preserved, so no request moves across another one.
///
/// `block_size` is needed to turn byte lengths into block counts; requests whose length is not
/// a multiple of it are never merged, so the device reports the alignment error for them alone.
pub fn plan_with_block_size(requests: &[Request], block_size: u32) -> Vec<Segment> {
    let bs = block_size as usize;
    let blocks_of = |len: usize| (len % bs == 0).then(|| (len / bs) as u64);
    let mut out: Vec<Segment> = Vec::new();
    // Next lba that would extend the last segment, if it can be extended.
    let mut next: Option<u64> = None;
    for (i, req) in requests.iter().enumerate() {
        let extend = match (req, out.last_mut()) {
            (Request::Read { lba, buf }, Some(Segment::Read { end, .. }))
            | (Request::Write { lba, data: buf }, Some(Segment::Write { end, .. }))
                if next == Some(*lba) && *end == i =>
            {
                match blocks_of(buf.len()) {
                    Some(n) => {
                        *end = i + 1;
                        next = lba.checked_add(n);
                        true
                    }
                    None => false,
                }
            }
            (
                Request::Discard { lba, blocks },
                Some(Segment::Discard {
                    end, blocks: total, ..
                }),
            ) if next == Some(*lba) && *end == i => {
                *end = i + 1;
                *total += blocks;
                next = lba.checked_add(*blocks);
                true
            }
            _ => false,
        };
        if extend {
            continue;
        }
        let (seg, n) = match req {
            Request::Read { lba, buf } => (
                Segment::Read {
                    start: i,
                    end: i + 1,
                    lba: *lba,
                },
                blocks_of(buf.len()),
            ),
            Request::Write { lba, data } => (
                Segment::Write {
                    start: i,
                    end: i + 1,
                    lba: *lba,
                },
                blocks_of(data.len()),
            ),
            Request::Flush => (Segment::Flush { index: i }, None),
            Request::Discard { lba, blocks } => (
                Segment::Discard {
                    start: i,
                    end: i + 1,
                    lba: *lba,
                    blocks: *blocks,
                },
                Some(*blocks),
            ),
        };
        next = match (&seg, n) {
            (Segment::Read { lba, .. }, Some(n))
            | (Segment::Write { lba, .. }, Some(n))
            | (Segment::Discard { lba, .. }, Some(n)) => lba.checked_add(n),
            _ => None,
        };
        out.push(seg);
    }
    out
}

/// [`plan_with_block_size`] for 512-byte blocks, the virtio-blk sector size.
pub fn plan(requests: &[Request]) -> Vec<Segment> {
    plan_with_block_size(requests, 512)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rd(lba: u64, blocks: usize) -> Request {
        Request::Read {
            lba,
            buf: vec![0; blocks * 512],
        }
    }
    fn wr(lba: u64, blocks: usize) -> Request {
        Request::Write {
            lba,
            data: vec![0; blocks * 512],
        }
    }

    #[test]
    fn merges_contiguous_runs() {
        let reqs = [rd(0, 2), rd(2, 1), rd(3, 4), wr(7, 1), wr(8, 1)];
        assert_eq!(
            plan(&reqs),
            vec![
                Segment::Read {
                    start: 0,
                    end: 3,
                    lba: 0
                },
                Segment::Write {
                    start: 3,
                    end: 5,
                    lba: 7
                },
            ]
        );
    }

    #[test]
    fn gaps_and_kinds_split() {
        let reqs = [rd(0, 1), rd(5, 1), wr(6, 1), rd(7, 1)];
        let segs = plan(&reqs);
        assert_eq!(segs.len(), 4);
    }

    #[test]
    fn flush_is_a_barrier() {
        let reqs = [wr(0, 1), Request::Flush, wr(1, 1)];
        assert_eq!(
            plan(&reqs),
            vec![
                Segment::Write {
                    start: 0,
                    end: 1,
                    lba: 0
                },
                Segment::Flush { index: 1 },
                Segment::Write {
                    start: 2,
                    end: 3,
                    lba: 1
                },
            ]
        );
    }

    #[test]
    fn discards_merge() {
        let reqs = [
            Request::Discard { lba: 10, blocks: 2 },
            Request::Discard { lba: 12, blocks: 3 },
            Request::Discard { lba: 20, blocks: 1 },
        ];
        assert_eq!(
            plan(&reqs),
            vec![
                Segment::Discard {
                    start: 0,
                    end: 2,
                    lba: 10,
                    blocks: 5
                },
                Segment::Discard {
                    start: 2,
                    end: 3,
                    lba: 20,
                    blocks: 1
                },
            ]
        );
    }

    #[test]
    fn misaligned_requests_stay_alone() {
        let reqs = [
            rd(0, 1),
            Request::Read {
                lba: 1,
                buf: vec![0; 100],
            },
            rd(2, 1),
        ];
        assert_eq!(plan(&reqs).len(), 3);
    }

    #[test]
    fn larger_block_size() {
        let reqs = [
            Request::Read {
                lba: 0,
                buf: vec![0; 4096],
            },
            Request::Read {
                lba: 1,
                buf: vec![0; 4096],
            },
        ];
        assert_eq!(plan_with_block_size(&reqs, 4096).len(), 1);
        assert_eq!(plan(&reqs).len(), 2);
    }
}
