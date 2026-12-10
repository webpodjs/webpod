//! Shared `/workspace` volume: an inode store serving both the guest (through the 9P server)
//! and the page (`pod.fs`). See `docs/design/workspace-fs.md`.
//!
//! - Metadata (inodes, directory entries, xattrs, symlink targets) lives in memory and is
//!   persisted as an operation log on a [`LogFile`] pair ([`log`]).
//! - File contents live in a [`ContentStore`], one object per regular-file inode.
//! - [`Workspace`] implements the POSIX operations on top and records change events.

mod attr;
mod content;
mod dump;
mod errno;
mod fs;
pub mod log;
#[cfg(test)]
mod new_file_tests;
mod node;
mod pack;
pub mod pack_tail;
#[cfg(test)]
mod pack_tests;
mod path;
pub mod read_cache;
#[cfg(test)]
mod tests;

pub use attr::{Attr, Kind, SetAttr, TimeSet, Timespec};
pub use content::{ContentStore, MemoryContent};
pub use errno::Errno;
pub use fs::{
    DirEntry, Event, EventKind, PackMode, StatFs, Workspace, WorkspaceOptions, XattrFlags,
};
pub use log::{LogFile, MemoryLogFile};
pub use node::{Ino, ROOT_INO};
pub use path::WriteOptions;
