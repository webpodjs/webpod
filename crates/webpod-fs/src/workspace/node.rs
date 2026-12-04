use std::collections::BTreeMap;

use super::attr::Attr;

/// Inode number.
pub type Ino = u64;
/// The workspace root directory.
pub const ROOT_INO: Ino = 1;

/// Where a packed file's contents are: `len` bytes at `off` in pack `pack` (past the extent's
/// header, `workspace/pack.rs`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Extent {
    pub pack: u32,
    pub off: u64,
    pub len: u32,
}

/// An inode in memory.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Node {
    pub attr: Attr,
    pub xattrs: BTreeMap<Vec<u8>, Vec<u8>>,
    /// Symlink target.
    pub target: Vec<u8>,
    /// Directory entries (directories only).
    pub entries: BTreeMap<Vec<u8>, Ino>,
    /// Directories: parent directory and own name (root: itself and empty).
    pub parent: Ino,
    pub name: Vec<u8>,
    /// Regular files: contents kept inline in the metadata (small files), `None` when they
    /// live in the content store. Invariant: `inline.len() == attr.size`.
    pub inline: Option<Vec<u8>>,
    /// Regular files: contents in a pack of the content store (docs/design/workspace-packs.md),
    /// `None` otherwise. Never with `inline`. Invariant: `packed.len == attr.size`.
    pub packed: Option<Extent>,
    /// Open references (fids, SDK streams). Not persisted.
    pub pins: u32,
}
