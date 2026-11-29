//! Persistent metadata log.
//!
//! Metadata is stored in two [`LogFile`]s, A and B. Each file is
//!
//! | Offset | Field |
//! |---|---|
//! | 0 | magic `"WPWS"` |
//! | 4 | u32 version = 1 |
//! | 8 | u64 generation |
//! | 16 | 16 reserved bytes |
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

use std::collections::BTreeMap;

use super::attr::{Attr, Kind, Timespec};
use super::node::{Ino, Node};
use crate::error::{Error, Result};

const MAGIC: &[u8; 4] = b"WPWS";
const VERSION: u32 = 1;
const HEADER: usize = 32;

/// A file holding one half of the metadata log (an OPFS file in the browser).
#[allow(async_fn_in_trait)]
pub trait LogFile {
    async fn read_all(&mut self) -> Result<Vec<u8>>;
    async fn write_at(&mut self, offset: u64, data: &[u8]) -> Result<()>;
    async fn truncate(&mut self, len: u64) -> Result<()>;
    async fn flush(&mut self) -> Result<()>;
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
    /// Length of the active file right after its snapshot.
    snapshot_len: u64,
}

impl<L: LogFile> LogPair<L> {
    /// Opens the pair, returning it and the transactions to replay (snapshot first). An empty
    /// list means a fresh store: the caller must [`LogPair::compact`] before appending.
    pub async fn open(mut files: [L; 2]) -> Result<(Self, Vec<Vec<Op>>)> {
        let mut best: Option<(usize, Parsed)> = None;
        for (i, f) in files.iter_mut().enumerate() {
            let data = f.read_all().await?;
            if let Some(p) = parse(&data) {
                if best
                    .as_ref()
                    .is_none_or(|(_, b)| p.generation > b.generation)
                {
                    best = Some((i, p));
                }
            }
        }
        match best {
            Some((active, p)) => {
                // Cut a torn tail so later appends do not follow garbage.
                files[active].truncate(p.len).await?;
                let log = Self {
                    files,
                    active,
                    generation: p.generation,
                    len: p.len,
                    snapshot_len: p.snapshot_len,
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
                },
                Vec::new(),
            )),
        }
    }

    pub async fn append(&mut self, ops: &[Op]) -> Result<()> {
        if self.len == 0 {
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

    /// Whether the log has grown enough to be worth compacting.
    pub fn wants_compaction(&self) -> bool {
        let growth = self.len.saturating_sub(self.snapshot_len);
        growth > (4 << 20) && growth > self.snapshot_len
    }

    /// Replaces the log by `snapshot` (ops recreating the whole store) as a new generation.
    pub async fn compact(&mut self, snapshot: &[Op]) -> Result<()> {
        let next = 1 - self.active;
        let generation = self.generation + 1;
        let mut data = Vec::with_capacity(HEADER);
        data.extend_from_slice(MAGIC);
        data.extend_from_slice(&VERSION.to_le_bytes());
        data.extend_from_slice(&generation.to_le_bytes());
        data.extend_from_slice(&[0; 16]);
        data.extend_from_slice(&record(snapshot));
        let f = &mut self.files[next];
        f.truncate(0).await?;
        f.write_at(0, &data).await?;
        f.flush().await?;
        let old = self.active;
        (self.active, self.generation, self.len, self.snapshot_len) =
            (next, generation, data.len() as u64, data.len() as u64);
        self.files[old].truncate(0).await?;
        self.files[old].flush().await
    }

    pub fn into_files(self) -> [L; 2] {
        self.files
    }

    pub fn files_mut(&mut self) -> &mut [L; 2] {
        &mut self.files
    }
}

struct Parsed {
    generation: u64,
    txns: Vec<Vec<Op>>,
    /// Length up to the end of the last intact record.
    len: u64,
    snapshot_len: u64,
}

/// Parses a log file; `None` if the header or the snapshot record is missing or corrupt.
fn parse(data: &[u8]) -> Option<Parsed> {
    if data.len() < HEADER || &data[0..4] != MAGIC || u32_at(data, 4)? != VERSION {
        return None;
    }
    let generation = u64::from_le_bytes(data[8..16].try_into().ok()?);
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
    (!txns.is_empty()).then_some(Parsed {
        generation,
        txns,
        len: pos as u64,
        snapshot_len,
    })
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
            w.push(if n.inline.is_some() { 5 } else { 1 });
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
            tag @ (1 | 5) => {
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
                Op::Put(Box::new(Node {
                    attr,
                    xattrs,
                    target,
                    entries: BTreeMap::new(),
                    parent,
                    name,
                    inline,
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
