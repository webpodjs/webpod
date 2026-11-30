use core::fmt;

/// Errors returned by block devices.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    /// The request touches blocks past the end of the device.
    OutOfRange {
        lba: u64,
        blocks: u64,
        num_blocks: u64,
    },
    /// A buffer length is not a multiple of the block size.
    Misaligned { len: usize, block_size: u32 },
    /// A write or discard was issued to a read-only device.
    ReadOnly,
    /// The backend failed (OPFS, IndexedDB, network...).
    Io(String),
    /// The backend is out of storage: the origin's quota (`QuotaExceededError`) or a write that
    /// made no progress. The workspace reports it as ENOSPC.
    NoSpace(String),
}

pub type Result<T> = core::result::Result<T, Error>;

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::OutOfRange {
                lba,
                blocks,
                num_blocks,
            } => write!(
                f,
                "blocks {lba}..{} out of range (device has {num_blocks})",
                lba.saturating_add(*blocks)
            ),
            Error::Misaligned { len, block_size } => {
                write!(
                    f,
                    "length {len} is not a multiple of block size {block_size}"
                )
            }
            Error::ReadOnly => f.write_str("device is read-only"),
            Error::Io(msg) => write!(f, "I/O error: {msg}"),
            Error::NoSpace(msg) => write!(f, "no space left: {msg}"),
        }
    }
}

impl std::error::Error for Error {}
