/// The part of a byte range that falls into one fixed-size chunk.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ChunkSpan {
    /// Chunk index.
    pub index: u64,
    /// Offset of the span inside the chunk.
    pub offset: usize,
    /// Span length in bytes.
    pub len: usize,
    /// Offset of the span inside the caller's buffer.
    pub buf_offset: usize,
}

impl ChunkSpan {
    pub fn is_full(&self, chunk_size: usize) -> bool {
        self.offset == 0 && self.len == chunk_size
    }
}

/// Splits the byte range `[offset, offset + len)` along `chunk_size` boundaries.
pub fn split(offset: u64, len: usize, chunk_size: usize) -> impl Iterator<Item = ChunkSpan> {
    let cs = chunk_size as u64;
    let end = offset + len as u64;
    let mut pos = offset;
    core::iter::from_fn(move || {
        if pos >= end {
            return None;
        }
        let index = pos / cs;
        let in_chunk = (pos % cs) as usize;
        let n = (chunk_size - in_chunk).min((end - pos) as usize);
        let span = ChunkSpan {
            index,
            offset: in_chunk,
            len: n,
            buf_offset: (pos - offset) as usize,
        };
        pos += n as u64;
        Some(span)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aligned() {
        let v: Vec<_> = split(4096, 8192, 4096).collect();
        assert_eq!(v.len(), 2);
        assert!(v.iter().all(|s| s.is_full(4096)));
        assert_eq!((v[0].index, v[1].index, v[1].buf_offset), (1, 2, 4096));
    }

    #[test]
    fn unaligned_edges() {
        let v: Vec<_> = split(512, 9216, 4096).collect();
        assert_eq!(
            v,
            vec![
                ChunkSpan {
                    index: 0,
                    offset: 512,
                    len: 3584,
                    buf_offset: 0
                },
                ChunkSpan {
                    index: 1,
                    offset: 0,
                    len: 4096,
                    buf_offset: 3584
                },
                ChunkSpan {
                    index: 2,
                    offset: 0,
                    len: 1536,
                    buf_offset: 7680
                },
            ]
        );
    }

    #[test]
    fn inside_one_chunk_and_empty() {
        let v: Vec<_> = split(100, 10, 4096).collect();
        assert_eq!(
            v,
            vec![ChunkSpan {
                index: 0,
                offset: 100,
                len: 10,
                buf_offset: 0
            }]
        );
        assert_eq!(split(100, 0, 4096).count(), 0);
    }
}
