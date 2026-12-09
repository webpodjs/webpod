//! Persistent metadata log.
//!
//! Metadata is stored in two [`LogFile`]s, A and B. Each file is
//!
//! | Offset | Field |
//! |---|---|
//! | 0 | magic `"WPWS"` |
//! | 4 | u32 version: 1, or 2 (a workspace with packs, docs/design/workspace-packs.md) |
//! | 8 | u64 generation |
//! | 16 | version 2: u64 features (bit 0: packs); version 1: reserved |
//! | 24 | 8 reserved bytes |
//! | 32 | records |
//!
//! and each record is `u32 len | u32 crc32(payload) | payload`, the payload being one
//! transaction: `u32 op count` then the ops. The first record of a file is a full snapshot.
//!
//! **Recovery**: on open both files are scanned; the one with the highest generation whose
//! snapshot record is intact wins, and its records are replayed up to the first torn or corrupt
//! one, which is cut off. A transaction is applied entirely or not at all.
//!
//! **Compaction** writes a snapshot as generation `g + 1` into the inactive file, flushes it, and
//! only then switches appends to it and truncates the old one. A crash at any point leaves
//! either the old or the new generation intact.
//!
//! **Versions**: a version 2 log (`meta2.a` / `meta2.b` in OPFS) may have packed files (`Put`
//! tag 6); its version 1 files then hold the **guard** ([`guard`]), which releases that read only
//! version 1 (0.3.0 and before) refuse with EIO without changing anything. A log of a version or
//! with a feature this code does not know is refused, not taken for an empty store.

use std::collections::BTreeMap;

use super::attr::{Attr, Kind, Timespec};
use super::node::{Extent, Ino, Node};
use crate::error::{Error, Result};

const MAGIC: &[u8; 4] = b"WPWS";
pub(crate) const V1: u32 = 1;
pub(crate) const V2: u32 = 2;
/// Version 2 feature: packed files.
pub(crate) const FEATURE_PACKS: u64 = 1;
const KNOWN_FEATURES: u64 = FEATURE_PACKS;
/// The guard's generation: higher than any a log reaches, so a version 1 reader takes it.
const GUARD_GENERATION: u64 = u64::MAX;
const HEADER: usize = 32;

/// A file holding one half of the metadata log (an OPFS file in the browser).
#[allow(async_fn_in_trait)]
pub trait LogFile {
    async fn read_all(&mut self) -> Result<Vec<u8>>;
    async fn write_at(&mut self, offset: u64, data: &[u8]) -> Result<()>;
    async fn truncate(&mut self, len: u64) -> Result<()>;
    async fn flush(&mut self) -> Result<()>;
    /// Cuts what follows the records at `len` (a torn tail, its last byte that is not zero at
    /// `upto`): truncated, or zeroed where the file keeps room after its records (zeros end a
    /// log for every release: a record of length 0 is torn), as an OPFS one does in WebKit.
    async fn cut(&mut self, len: u64, _upto: u64) -> Result<()> {
        self.truncate(len).await
    }
    /// Its size: its records and what follows them (room kept, zeros included).
    async fn size(&mut self) -> Result<u64> {
        Ok(self.read_all().await?.len() as u64)
    }
}

/// In-memory log file. `durable` is what survives a simulated crash: data is copied there on
/// `flush`, so tests can drop unflushed writes or tear them.
#[derive(Debug, Default, Clone)]
pub struct MemoryLogFile {
    pub data: Vec<u8>,
    pub durable: Vec<u8>,
}

impl LogFile for MemoryLogFile {
    async fn read_all(&mut self) -> Result<Vec<u8>> {
        Ok(self.data.clone())
    }
    async fn write_at(&mut self, offset: u64, data: &[u8]) -> Result<()> {
        let end = offset as usize + data.len();
        if self.data.len() < end {
            self.data.resize(end, 0);
        }
        self.data[offset as usize..end].copy_from_slice(data);
        Ok(())
    }
    async fn truncate(&mut self, len: u64) -> Result<()> {
        self.data.truncate(len as usize);
        Ok(())
    }
    async fn flush(&mut self) -> Result<()> {
        self.durable = self.data.clone();
        Ok(())
    }
}

/// One logged change.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Op {
    /// Create or replace an inode's attributes, xattrs, symlink target, and (directories) its
    /// parent and name. Directory entries are logged separately.
    Put(Box<Node>),
    Del(Ino),
    Link {
        dir: Ino,
        name: Vec<u8>,
        ino: Ino,
    },
    Unlink {
        dir: Ino,
        name: Vec<u8>,
    },
}

/// The pair of log files and the append position.
pub(crate) struct LogPair<L> {
    files: [L; 2],
    active: usize,
    generation: u64,
    len: u64,
    /// Length of the active file right after its snapshot, and the nodes in that snapshot.
    snapshot_len: u64,
    snapshot_nodes: usize,
    /// Written in the header by compaction: [`V1`] or [`V2`], and version 2's features.
    version: u32,
    features: u64,
    /// The pair holds the guard (a version 2 log is elsewhere): not to be appended to.
    guarded: bool,
    /// After a compaction failed, the length the log is to reach before one is tried again.
    compact_after: u64,
    /// No log was read, but a file of the pair has bytes (any, zeros too): not a fresh pair.
    unreadable: bool,
}

impl<L: LogFile> LogPair<L> {
    /// Opens the pair, returning it and the transactions to replay (snapshot first). An empty
    /// list means a fresh store: the caller must [`LogPair::compact`] before appending.
    ///
    /// A pair holding the guard opens with [`LogPair::guarded`] set (and the guard's snapshot,
    /// which is no store). A file of a version or with features this code does not know is an
    /// error.
    pub async fn open(mut files: [L; 2]) -> Result<(Self, Vec<Vec<Op>>)> {
        let mut best: Option<(usize, Parsed)> = None;
        let mut sized = false;
        for (i, f) in files.iter_mut().enumerate() {
            let data = f.read_all().await?;
            sized |= !data.is_empty() || f.size().await? > 0;
            match parse(&data) {
                Parse::Missing => {}
                Parse::Unsupported(why) => return Err(Error::Io(why)),
                Parse::Log(p) => {
                    if best
                        .as_ref()
                        .is_none_or(|(_, b)| p.generation > b.generation)
                    {
                        best = Some((i, p));
                    }
                }
            }
        }
        match best {
            Some((active, p)) => {
                let guarded = p.generation == GUARD_GENERATION;
                // Cut a torn tail so later appends do not follow garbage.
                if !guarded {
                    files[active].cut(p.len, p.end.max(p.len)).await?;
                }
                let log = Self {
                    files,
                    active,
                    generation: p.generation,
                    len: p.len,
                    snapshot_len: p.snapshot_len,
                    snapshot_nodes: p.txns.first().map_or(0, |s| nodes_in(s)),
                    version: p.version,
                    features: p.features,
                    guarded,
                    compact_after: 0,
                    unreadable: false,
                };
                Ok((log, p.txns))
            }
            None => Ok((
                Self {
                    files,
                    active: 1,
                    generation: 0,
                    len: 0,
                    snapshot_len: 0,
                    snapshot_nodes: 0,
                    version: V1,
                    features: 0,
                    guarded: false,
                    compact_after: 0,
                    unreadable: sized,
                },
                Vec::new(),
            )),
        }
    }

    /// Writes a new log of `version` (and `features`) into `files`, whatever they held:
    /// `snapshot` as generation 1 in the first, flushed, and only then the second emptied (it may
    /// hold the guard until then: the switch back to version 1). Returns the first's length, for
    /// [`LogPair::created`].
    pub async fn init(
        files: &mut [L; 2],
        version: u32,
        features: u64,
        snapshot: &[Op],
    ) -> Result<u64> {
        let data = file_bytes(version, 1, features, snapshot);
        files[0].truncate(0).await?;
        files[0].write_at(0, &data).await?;
        files[0].flush().await?;
        files[1].truncate(0).await?;
        files[1].flush().await?;
        Ok(data.len() as u64)
    }

    /// The pair [`LogPair::init`] wrote, `len` its first file's length, `snapshot` what it wrote.
    pub fn created(files: [L; 2], version: u32, features: u64, len: u64, snapshot: &[Op]) -> Self {
        Self {
            files,
            active: 0,
            generation: 1,
            len,
            snapshot_len: len,
            snapshot_nodes: nodes_in(snapshot),
            version,
            features,
            guarded: false,
            compact_after: 0,
            unreadable: false,
        }
    }

    /// The file appended to.
    pub fn active(&self) -> usize {
        self.active
    }

    /// Whether the pair holds the guard ([`guard`]).
    pub fn guarded(&self) -> bool {
        self.guarded
    }

    /// Whether no log was read but a file of the pair has bytes: something was there, not a fresh pair.
    pub fn unreadable(&self) -> bool {
        self.unreadable
    }

    pub fn version(&self) -> u32 {
        self.version
    }

    pub async fn append(&mut self, ops: &[Op]) -> Result<()> {
        if self.len == 0 || self.guarded {
            return Err(Error::Io("metadata log not initialised".into()));
        }
        let rec = record(ops);
        self.files[self.active].write_at(self.len, &rec).await?;
        self.len += rec.len() as u64;
        Ok(())
    }

    pub async fn flush(&mut self) -> Result<()> {
        self.files[self.active].flush().await
    }

    /// Whether the log has grown enough to be worth compacting (after a compaction failed, an
    /// eighth more since: [`LogPair::defer_compaction`]).
    pub fn wants_compaction(&self) -> bool {
        let growth = self.len.saturating_sub(self.snapshot_len);
        growth > (4 << 20) && growth > self.snapshot_len && self.len >= self.compact_after
    }

    /// Whether the store has fewer than half the nodes of the log's snapshot (`nodes` now), the
    /// log past 4 MiB: a compaction gives back most of it. The growth [`LogPair::wants_compaction`]
    /// waits for need not come: after a guest's `rm -rf` of nuxt's `node_modules` the log kept the
    /// 31 MiB snapshot of its 13,600 files (64 MiB of quota on WebKit, with the room kept after the
    /// records), the unlinks' records 1 to 2 MiB.
    pub fn shrunk(&self, nodes: usize) -> bool {
        self.len > (4 << 20) && nodes * 2 < self.snapshot_nodes && self.len >= self.compact_after
    }

    /// A compaction failed (a full origin, where the other file has no room): not tried
    /// again before the log has grown an eighth more.
    pub fn defer_compaction(&mut self) {
        self.compact_after = self.len + self.len / 8;
    }

    /// Replaces the log by `snapshot` (ops recreating the whole store) as a new generation.
    pub async fn compact(&mut self, snapshot: &[Op]) -> Result<()> {
        let next = 1 - self.active;
        let generation = self
            .generation
            .checked_add(1)
            .filter(|&g| g < GUARD_GENERATION && !self.guarded)
            .ok_or_else(|| Error::Io("metadata log: the guard is not a log to compact".into()))?;
        let data = file_bytes(self.version, generation, self.features, snapshot);
        let f = &mut self.files[next];
        f.truncate(0).await?;
        f.write_at(0, &data).await?;
        f.flush().await?;
        let old = self.active;
        (self.active, self.generation, self.len, self.snapshot_len) =
            (next, generation, data.len() as u64, data.len() as u64);
        self.snapshot_nodes = nodes_in(snapshot);
        self.compact_after = 0;
        self.files[old].truncate(0).await?;
        self.files[old].flush().await
    }

    pub fn into_files(self) -> [L; 2] {
        self.files
    }

    pub fn files_mut(&mut self) -> &mut [L; 2] {
        &mut self.files
    }

    #[cfg(test)]
    pub(crate) fn files(&self) -> &[L; 2] {
        &self.files
    }
}

/// The nodes a snapshot has (one `Put` each).
fn nodes_in(snapshot: &[Op]) -> usize {
    snapshot
        .iter()
        .filter(|op| matches!(op, Op::Put(_)))
        .count()
}

/// A whole log file: the header and `snapshot` as its first record.
fn file_bytes(version: u32, generation: u64, features: u64, snapshot: &[Op]) -> Vec<u8> {
    let mut data = Vec::with_capacity(HEADER);
    data.extend_from_slice(MAGIC);
    data.extend_from_slice(&version.to_le_bytes());
    data.extend_from_slice(&generation.to_le_bytes());
    data.extend_from_slice(&if version == V1 { 0 } else { features }.to_le_bytes());
    data.extend_from_slice(&[0; 8]);
    data.extend_from_slice(&record(snapshot));
    data
}

/// The guard (docs/design/workspace-packs.md §2.3): a version 1 log file whose root (inode 1)
/// is a regular file. Releases that read version 1 only take it (its generation is the highest
/// there is) and refuse the store with EIO before changing anything in it.
pub(crate) fn guard() -> Vec<u8> {
    let t = Timespec::default();
    let root = Node {
        attr: Attr {
            ino: 1,
            kind: Kind::File,
            perm: 0,
            uid: 0,
            gid: 0,
            nlink: 1,
            size: 0,
            rdev: 0,
            atime: t,
            mtime: t,
            ctime: t,
        },
        xattrs: [(
            b"user.webpod.format".to_vec(),
            b"workspace v2 (packs): open it with a WebPod release that knows it, or its workspace option packs: false".to_vec(),
        )]
        .into(),
        target: vec![],
        entries: BTreeMap::new(),
        parent: 1,
        name: vec![],
        inline: None,
        packed: None,
        pins: 0,
    };
    file_bytes(V1, GUARD_GENERATION, 0, &[Op::Put(Box::new(root))])
}

/// Whether `data` (a log file) is the guard.
pub(crate) fn is_guard(data: &[u8]) -> bool {
    matches!(parse(data), Parse::Log(p) if p.generation == GUARD_GENERATION)
}

struct Parsed {
    generation: u64,
    version: u32,
    features: u64,
    txns: Vec<Vec<Op>>,
    /// Length up to the end of the last intact record, and past the file's last byte that is not
    /// zero (a torn tail ends there, room kept after the records is zeros).
    len: u64,
    end: u64,
    snapshot_len: u64,
}

enum Parse {
    /// No header or no intact snapshot record: an empty file, or a torn first write.
    Missing,
    /// A log this code cannot read (a later release's): refused, not taken for an empty one.
    Unsupported(String),
    Log(Parsed),
}

/// Parses a log file.
fn parse(data: &[u8]) -> Parse {
    if data.len() < HEADER || &data[0..4] != MAGIC {
        return Parse::Missing;
    }
    let version = u32_at(data, 4).unwrap_or(0);
    let features = if version == V2 {
        u64::from_le_bytes(data[16..24].try_into().expect("8 bytes"))
    } else {
        0
    };
    // (0: a header written in part)
    if version == 0 {
        return Parse::Missing;
    }
    if version != V1 && version != V2 {
        return Parse::Unsupported(format!(
            "metadata log version {version}: a later WebPod release's"
        ));
    }
    if features & !KNOWN_FEATURES != 0 {
        return Parse::Unsupported(format!(
            "metadata log features {features:#x}: a later WebPod release's"
        ));
    }
    let generation = u64::from_le_bytes(data[8..16].try_into().expect("8 bytes"));
    let mut pos = HEADER;
    let mut txns = Vec::new();
    let mut snapshot_len = 0;
    while let Some((ops, next)) = read_record(data, pos) {
        txns.push(ops);
        pos = next;
        if snapshot_len == 0 {
            snapshot_len = pos as u64;
        }
    }
    if txns.is_empty() {
        return Parse::Missing;
    }
    Parse::Log(Parsed {
        generation,
        version,
        features,
        txns,
        len: pos as u64,
        end: data
            .iter()
            .rposition(|&b| b != 0)
            .map_or(0, |i| i as u64 + 1),
        snapshot_len,
    })
}

/// Room kept after a log file's records where its storage charges what it may hold, not its bytes
/// (WebKit's sync access handles): an eighth of the file, 256 KiB at least (some 4,000
/// unlinks' records).
pub fn reserve_room(size: u64) -> u64 {
    (size / 8).max(256 << 10)
}

/// The size to make a log file of `size` bytes whose records end at `end`, zeros after them, when
/// it is short of [`reserve_room`]: `2^k - 1` bytes (1 MiB at least), the least such that keeps it.
/// WebKit charges a sync access handle's file the power of two above its last byte, a file of
/// `2^k - 1` bytes `2^k` (docs/design/opfs-quota.md §2): made while the origin has room, the
/// records written into it later need none, also on a full origin and after a reload, where an
/// unlink's record that needed the next power of two failed with ENOSPC (nothing could be removed).
pub fn reserve_to(size: u64, end: u64) -> Option<u64> {
    if size.saturating_sub(end) >= reserve_room(size) {
        return None;
    }
    let mut p = (end + 1).next_power_of_two().max(1 << 20);
    while p - 1 - end < reserve_room(p - 1) {
        p *= 2;
    }
    (p - 1 > size).then_some(p - 1)
}

fn u32_at(b: &[u8], i: usize) -> Option<u32> {
    Some(u32::from_le_bytes(b.get(i..i + 4)?.try_into().ok()?))
}

pub(crate) fn read_record(data: &[u8], pos: usize) -> Option<(Vec<Op>, usize)> {
    let len = u32_at(data, pos)? as usize;
    let crc = u32_at(data, pos + 4)?;
    let payload = data.get(pos + 8..(pos + 8).checked_add(len)?)?;
    if crc32fast::hash(payload) != crc {
        return None;
    }
    let mut r = Reader { b: payload, i: 0 };
    let n = r.u32()?;
    let mut ops = Vec::with_capacity(n.min(1 << 16) as usize);
    for _ in 0..n {
        ops.push(r.op()?);
    }
    (r.i == payload.len()).then_some((ops, pos + 8 + len))
}

pub(crate) fn record(ops: &[Op]) -> Vec<u8> {
    let mut w = Vec::new();
    w.extend_from_slice(&(ops.len() as u32).to_le_bytes());
    for op in ops {
        write_op(&mut w, op);
    }
    let mut rec = Vec::with_capacity(8 + w.len());
    rec.extend_from_slice(&(w.len() as u32).to_le_bytes());
    rec.extend_from_slice(&crc32fast::hash(&w).to_le_bytes());
    rec.extend_from_slice(&w);
    rec
}

fn put_bytes(w: &mut Vec<u8>, b: &[u8]) {
    w.extend_from_slice(&(b.len() as u32).to_le_bytes());
    w.extend_from_slice(b);
}

fn put_time(w: &mut Vec<u8>, t: Timespec) {
    w.extend_from_slice(&t.sec.to_le_bytes());
    w.extend_from_slice(&t.nsec.to_le_bytes());
}

fn write_op(w: &mut Vec<u8>, op: &Op) {
    match op {
        Op::Put(n) => {
            let a = &n.attr;
            w.push(match (&n.inline, &n.packed) {
                (Some(_), _) => 5,
                (None, Some(_)) => 6,
                (None, None) => 1,
            });
            w.extend_from_slice(&a.ino.to_le_bytes());
            w.push(a.kind as u8);
            for v in [a.perm, a.uid, a.gid, a.nlink] {
                w.extend_from_slice(&v.to_le_bytes());
            }
            w.extend_from_slice(&a.size.to_le_bytes());
            w.extend_from_slice(&a.rdev.to_le_bytes());
            for t in [a.atime, a.mtime, a.ctime] {
                put_time(w, t);
            }
            w.extend_from_slice(&n.parent.to_le_bytes());
            put_bytes(w, &n.name);
            put_bytes(w, &n.target);
            w.extend_from_slice(&(n.xattrs.len() as u32).to_le_bytes());
            for (k, v) in &n.xattrs {
                put_bytes(w, k);
                put_bytes(w, v);
            }
            if let Some(data) = &n.inline {
                put_bytes(w, data);
            } else if let Some(e) = &n.packed {
                w.extend_from_slice(&e.pack.to_le_bytes());
                w.extend_from_slice(&e.off.to_le_bytes());
                w.extend_from_slice(&e.len.to_le_bytes());
            }
        }
        Op::Del(ino) => {
            w.push(2);
            w.extend_from_slice(&ino.to_le_bytes());
        }
        Op::Link { dir, name, ino } => {
            w.push(3);
            w.extend_from_slice(&dir.to_le_bytes());
            put_bytes(w, name);
            w.extend_from_slice(&ino.to_le_bytes());
        }
        Op::Unlink { dir, name } => {
            w.push(4);
            w.extend_from_slice(&dir.to_le_bytes());
            put_bytes(w, name);
        }
    }
}

struct Reader<'a> {
    b: &'a [u8],
    i: usize,
}

impl Reader<'_> {
    fn take(&mut self, n: usize) -> Option<&[u8]> {
        let s = self.b.get(self.i..self.i.checked_add(n)?)?;
        self.i += n;
        Some(s)
    }
    fn u8(&mut self) -> Option<u8> {
        Some(self.take(1)?[0])
    }
    fn u32(&mut self) -> Option<u32> {
        Some(u32::from_le_bytes(self.take(4)?.try_into().ok()?))
    }
    fn u64(&mut self) -> Option<u64> {
        Some(u64::from_le_bytes(self.take(8)?.try_into().ok()?))
    }
    fn bytes(&mut self) -> Option<Vec<u8>> {
        let n = self.u32()? as usize;
        Some(self.take(n)?.to_vec())
    }
    fn time(&mut self) -> Option<Timespec> {
        let sec = i64::from_le_bytes(self.take(8)?.try_into().ok()?);
        Some(Timespec {
            sec,
            nsec: self.u32()?,
        })
    }
    fn op(&mut self) -> Option<Op> {
        Some(match self.u8()? {
            tag @ (1 | 5 | 6) => {
                let ino = self.u64()?;
                let kind = Kind::from_u8(self.u8()?)?;
                let (perm, uid, gid, nlink) = (self.u32()?, self.u32()?, self.u32()?, self.u32()?);
                let (size, rdev) = (self.u64()?, self.u64()?);
                let (atime, mtime, ctime) = (self.time()?, self.time()?, self.time()?);
                let attr = Attr {
                    ino,
                    kind,
                    perm,
                    uid,
                    gid,
                    nlink,
                    size,
                    rdev,
                    atime,
                    mtime,
                    ctime,
                };
                let parent = self.u64()?;
                let name = self.bytes()?;
                let target = self.bytes()?;
                let mut xattrs = BTreeMap::new();
                for _ in 0..self.u32()? {
                    let k = self.bytes()?;
                    xattrs.insert(k, self.bytes()?);
                }
                let inline = if tag == 5 { Some(self.bytes()?) } else { None };
                let packed = if tag == 6 {
                    Some(Extent {
                        pack: self.u32()?,
                        off: self.u64()?,
                        len: self.u32()?,
                    })
                } else {
                    None
                };
                Op::Put(Box::new(Node {
                    attr,
                    xattrs,
                    target,
                    entries: BTreeMap::new(),
                    parent,
                    name,
                    inline,
                    packed,
                    pins: 0,
                }))
            }
            2 => Op::Del(self.u64()?),
            3 => Op::Link {
                dir: self.u64()?,
                name: self.bytes()?,
                ino: self.u64()?,
            },
            4 => Op::Unlink {
                dir: self.u64()?,
                name: self.bytes()?,
            },
            _ => return None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::block_on;

    fn node(ino: Ino) -> Node {
        let t = Timespec {
            sec: 1_700_000_000,
            nsec: 5,
        };
        Node {
            attr: Attr {
                ino,
                kind: Kind::File,
                perm: 0o644,
                uid: 1,
                gid: 2,
                nlink: 1,
                size: 9,
                rdev: 0,
                atime: t,
                mtime: t,
                ctime: t,
            },
            xattrs: [(b"user.k".to_vec(), b"v".to_vec())].into(),
            target: vec![],
            entries: BTreeMap::new(),
            parent: 0,
            name: vec![],
            inline: None,
            packed: None,
            pins: 0,
        }
    }

    fn ops() -> Vec<Op> {
        let mut inline = node(6);
        inline.inline = Some(b"tiny".to_vec());
        vec![
            Op::Put(Box::new(node(5))),
            Op::Put(Box::new(inline)),
            Op::Link {
                dir: 1,
                name: b"a".to_vec(),
                ino: 5,
            },
            Op::Unlink {
                dir: 1,
                name: b"b".to_vec(),
            },
            Op::Del(7),
        ]
    }

    #[test]
    fn records_roundtrip() {
        let rec = record(&ops());
        assert_eq!(read_record(&rec, 0), Some((ops(), rec.len())));
        let mut bad = rec.clone();
        *bad.last_mut().unwrap() ^= 1;
        assert_eq!(read_record(&bad, 0), None);
        assert_eq!(read_record(&rec[..rec.len() - 1], 0), None);
    }

    #[test]
    fn open_append_reopen_and_torn_tail() {
        block_on(async {
            let (mut log, txns) =
                LogPair::open([MemoryLogFile::default(), MemoryLogFile::default()])
                    .await
                    .unwrap();
            assert!(txns.is_empty());
            assert!(log.append(&ops()).await.is_err()); // not initialised
            log.compact(&[Op::Del(1)]).await.unwrap();
            log.append(&ops()).await.unwrap();
            log.append(&[Op::Del(2)]).await.unwrap();
            let mut files = std::mem::take(log.files_mut());
            // Tear the last record of the active file.
            let f = files.iter_mut().find(|f| !f.data.is_empty()).unwrap();
            let n = f.data.len();
            f.data.truncate(n - 3);
            let (mut log, txns) = LogPair::open(files).await.unwrap();
            assert_eq!(txns, vec![vec![Op::Del(1)], ops()]);
            // Appends continue after the cut.
            log.append(&[Op::Del(3)]).await.unwrap();
            let files = std::mem::take(log.files_mut());
            let (_, txns) = LogPair::open(files).await.unwrap();
            assert_eq!(txns.last(), Some(&vec![Op::Del(3)]));
        });
    }

    /// A log file that keeps room after its records, as an OPFS one does in WebKit: a cut
    /// zeroes what follows the records instead of truncating.
    #[derive(Debug, Default, Clone)]
    struct Reserving(MemoryLogFile);

    impl LogFile for Reserving {
        async fn read_all(&mut self) -> Result<Vec<u8>> {
            self.0.read_all().await
        }
        async fn write_at(&mut self, offset: u64, data: &[u8]) -> Result<()> {
            self.0.write_at(offset, data).await
        }
        async fn truncate(&mut self, len: u64) -> Result<()> {
            self.0.truncate(len).await
        }
        async fn flush(&mut self) -> Result<()> {
            self.0.flush().await
        }
        async fn cut(&mut self, len: u64, upto: u64) -> Result<()> {
            self.0.write_at(len, &vec![0; (upto - len) as usize]).await
        }
    }

    #[test]
    fn zeros_after_the_records_end_the_log_and_appends_go_over_them() {
        block_on(async {
            let (mut log, _) = LogPair::open([Reserving::default(), Reserving::default()])
                .await
                .unwrap();
            log.compact(&[Op::Del(1)]).await.unwrap();
            log.append(&ops()).await.unwrap();
            let mut files = std::mem::take(log.files_mut());
            let f = files.iter_mut().find(|f| !f.0.data.is_empty()).unwrap();
            let len = f.0.data.len();
            f.0.data.resize((1 << 20) - 1, 0);
            // A release that truncates (MemoryLogFile's cut) opens it as it was, and cuts the room.
            let plain = files.clone().map(|f| f.0);
            let (mut log0, txns) = LogPair::open(plain).await.unwrap();
            assert_eq!(txns, vec![vec![Op::Del(1)], ops()]);
            assert!(log0.files_mut().iter().any(|f| f.data.len() == len));
            // One that keeps the room appends into it.
            let (mut log, txns) = LogPair::open(files).await.unwrap();
            assert_eq!(txns, vec![vec![Op::Del(1)], ops()]);
            log.append(&[Op::Del(2)]).await.unwrap();
            let files = std::mem::take(log.files_mut());
            assert!(files.iter().any(|f| f.0.data.len() == (1 << 20) - 1));
            let (_, txns) = LogPair::open(files).await.unwrap();
            assert_eq!(txns, vec![vec![Op::Del(1)], ops(), vec![Op::Del(2)]]);
        });
    }

    #[test]
    fn a_torn_tail_before_the_room_is_zeroed_and_what_followed_it_stays_gone() {
        block_on(async {
            let (mut log, _) = LogPair::open([Reserving::default(), Reserving::default()])
                .await
                .unwrap();
            log.compact(&[Op::Del(1)]).await.unwrap();
            log.append(&[Op::Del(2)]).await.unwrap();
            let mut files = std::mem::take(log.files_mut());
            let f = files.iter_mut().find(|f| !f.0.data.is_empty()).unwrap();
            // A record torn (its last 3 bytes not there) and, after it, a whole one (writes that
            // reached storage out of order), then room.
            let torn = record(&[Op::Del(u64::MAX - 3)]);
            let at = f.0.data.len();
            f.0.data.extend_from_slice(&torn[..torn.len() - 3]);
            f.0.data.extend_from_slice(&[0; 3]);
            f.0.data.extend_from_slice(&record(&[Op::Del(4)]));
            f.0.data.resize(1 << 16, 0);
            let (mut log, txns) = LogPair::open(files).await.unwrap();
            assert_eq!(txns, vec![vec![Op::Del(1)], vec![Op::Del(2)]]);
            let f = log
                .files_mut()
                .iter()
                .find(|f| !f.0.data.is_empty())
                .unwrap();
            assert_eq!(f.0.data.len(), 1 << 16);
            assert!(f.0.data[at..].iter().all(|&b| b == 0));
            // A record as long as the torn one: the whole one after it does not come back.
            log.append(&[Op::Del(5)]).await.unwrap();
            let files = std::mem::take(log.files_mut());
            let (_, txns) = LogPair::open(files).await.unwrap();
            assert_eq!(
                txns,
                vec![vec![Op::Del(1)], vec![Op::Del(2)], vec![Op::Del(5)]]
            );
        });
    }

    #[test]
    fn room_is_kept_after_the_records() {
        const MIB: u64 = 1 << 20;
        // A new log: 1 MiB - 1 (WebKit charges a sync access handle's file 1 MiB at least).
        assert_eq!(reserve_to(2048, 2048), Some(MIB - 1));
        assert_eq!(reserve_to(MIB - 1, 700 << 10), None);
        assert_eq!(reserve_to(MIB - 1, 800 << 10), Some(2 * MIB - 1));
        assert_eq!(reserve_to(2 * MIB - 1, MIB * 18 / 10), Some(4 * MIB - 1));
        // An eighth: 4 MiB of 32.
        assert_eq!(reserve_to(32 * MIB - 1, 27 * MIB), None);
        assert_eq!(reserve_to(32 * MIB - 1, 28 * MIB + 1), Some(64 * MIB - 1));
        // Records past the file's end (a write that grew it): the power of two above them.
        assert_eq!(reserve_to(5 * MIB, 5 * MIB), Some(8 * MIB - 1));
    }

    #[test]
    fn compaction_is_crash_safe() {
        block_on(async {
            let (mut log, _) = LogPair::open([MemoryLogFile::default(), MemoryLogFile::default()])
                .await
                .unwrap();
            log.compact(&[Op::Del(1)]).await.unwrap();
            log.append(&[Op::Del(2)]).await.unwrap();
            log.flush().await.unwrap();
            let before = log.files_mut().clone();
            log.compact(&[Op::Del(9)]).await.unwrap();
            // Crash in the middle of writing the new generation: old one is used.
            let mut crashed = before.clone();
            let new = 1 - before.iter().position(|f| !f.data.is_empty()).unwrap();
            crashed[new].data = log.files_mut()[new].data[..40].to_vec();
            let (_, txns) = LogPair::open(crashed).await.unwrap();
            assert_eq!(txns, vec![vec![Op::Del(1)], vec![Op::Del(2)]]);
            // New generation complete, old not yet truncated: new one wins.
            let mut both = before;
            both[new].data = log.files_mut()[new].data.clone();
            let (_, txns) = LogPair::open(both).await.unwrap();
            assert_eq!(txns, vec![vec![Op::Del(9)]]);
        });
    }
}
