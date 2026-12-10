use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};

use super::attr::{Attr, Kind, SetAttr, TimeSet, Timespec};
use super::content::ContentStore;
use super::errno::Errno;
use super::log::{FEATURE_PACKS, LogFile, LogPair, Op, V2, guard};
use super::node::{Extent, Ino, Node, ROOT_INO};
use super::pack::{self, EXTENT_HEADER, PACK_HEADER, PACK_MAX, PACK_SIZE};

type R<T> = Result<T, Errno>;

const NAME_MAX: usize = 255;
const PATH_MAX: usize = 4095;
const XATTR_VALUE_MAX: usize = 64 * 1024;
const SYMLOOP_MAX: usize = 40;
/// Files up to this size keep their contents inline in the metadata log, saving an OPFS file
/// per small file (creating, opening and closing one costs about 1 ms in Chromium, 3-11 ms in
/// other browsers). 16 KiB keeps two thirds of npm's extracted files (vite + react: 3.8k files,
/// 1k of them past 4 KiB, 129 past 64 KiB) inline; a dirty inline file is logged whole at each
/// sync, so the limit also bounds what an fsync of a small file writes.
pub(crate) const INLINE_MAX: u64 = 16 << 10;
/// Total inline bytes kept in memory by default ([`Workspace::set_inline_budget`]); beyond it,
/// files go to the content store.
pub const INLINE_BUDGET: u64 = 64 << 20;
/// A new file still open this long (s) is logged by the next periodic sync with what it has then
/// ([`Workspace::materialize`]): a long download or an appended log is partial after a crash, as
/// before, rather than lost whole.
pub(crate) const PENDING_OPEN_SECS: i64 = 5;

/// Options for [`Workspace::open`].
pub struct WorkspaceOptions {
    /// Absolute guest path the volume is mounted at; event paths and [`Workspace::resolve`]
    /// use it, and absolute symlinks are followed only inside it.
    pub mount_point: Vec<u8>,
    /// Owner and permissions of a freshly created root directory.
    pub root_uid: u32,
    pub root_gid: u32,
    pub root_perm: u32,
    /// Reported by `statfs`.
    pub capacity_bytes: u64,
    /// Owner of files created through path operations (the page).
    pub default_uid: u32,
    pub default_gid: u32,
    pub clock: Box<dyn Fn() -> Timespec>,
    /// Small files' contents in packs (docs/design/workspace-packs.md); only where the content
    /// store keeps packs and the store was opened with version 2's files ([`Workspace::open_v2`]).
    pub packs: PackMode,
    /// A pack's size ([`PACK_SIZE`]; smaller in tests).
    pub pack_size: u64,
}

/// What [`Workspace`] does with packs.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum PackMode {
    /// No new packs; packed files are read as they are (the store stays at version 2).
    #[default]
    Off,
    /// A closed file past the inline limit and up to [`PACK_MAX`] goes into a pack.
    On,
    /// At open, every packed file gets an object of its own again and the store goes back to
    /// version 1, which releases before packs open (the way back, §4).
    Unpack,
}

impl Default for WorkspaceOptions {
    fn default() -> Self {
        Self {
            mount_point: b"/workspace".to_vec(),
            root_uid: 0,
            root_gid: 0,
            root_perm: 0o755,
            capacity_bytes: 16 << 30,
            default_uid: 0,
            default_gid: 0,
            clock: Box::new(Timespec::default),
            packs: PackMode::Off,
            pack_size: PACK_SIZE,
        }
    }
}

/// A directory entry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DirEntry {
    pub name: Vec<u8>,
    pub ino: Ino,
    pub kind: Kind,
}

/// Change kinds reported to watchers (`pod.fs.watch`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EventKind {
    Create,
    Modify,
    Delete,
}

/// A change, with the full guest path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Event {
    pub kind: EventKind,
    pub path: Vec<u8>,
    /// The entry is a directory (the guest replays a page-created directory differently).
    pub dir: bool,
}

/// `statfs` numbers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StatFs {
    pub block_size: u32,
    pub blocks: u64,
    pub blocks_free: u64,
    pub files: u64,
    pub files_free: u64,
    pub name_max: u32,
}

/// `setxattr` flags.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct XattrFlags {
    /// `XATTR_CREATE`: fail if it exists.
    pub create: bool,
    /// `XATTR_REPLACE`: fail if it does not exist.
    pub replace: bool,
}

/// The shared workspace volume. Single writer: one instance per pod, in the FS Worker.
///
/// Permission checks are left to the client (the guest kernel mounts with `access=client`;
/// the SDK acts as the owner), so operations here only enforce file system invariants.
///
/// Durability: structural changes (create, link, rename, unlink, setattr) are appended to the
/// metadata log as one transaction each. File writes only update the in-memory size and mtime;
/// [`Workspace::fsync`] and [`Workspace::sync`] flush the contents first and then log the
/// new attributes, so after a crash a file is never longer in metadata than its contents.
pub struct Workspace<C, L> {
    nodes: HashMap<Ino, Node>,
    next_ino: Ino,
    content: C,
    log: LogPair<L>,
    /// The other pair of log files ([`Workspace::open_v2`]): version 2's while the store is at
    /// version 1, the guard's while it is at version 2. `None`: a store of version 1 only.
    alt: Option<[L; 2]>,
    /// The pack appended to and where its next extent goes, the number a new pack gets, and the
    /// packs written since their last flush.
    pack: Option<(u32, u64)>,
    pack_next: u32,
    pack_dirty: BTreeSet<u32>,
    /// [`PACK_SIZE`] (smaller in tests).
    pack_size: u64,
    /// Objects of files gone into a pack, removed once a sync has logged that (until then the
    /// log may have the file as its object).
    stale: BTreeSet<Ino>,
    /// A packed file went (unlinked, or out of its pack to be written again) since the last
    /// sync: the next one removes the packs no file points into ([`Workspace::remove_dead_packs`]).
    pack_gone: bool,
    /// The pack whose files a sync moves out a step at a time ([`Workspace::compact_step`]).
    compacting: Option<u32>,
    /// The next periodic sync looks for a pack mostly garbage (after an open, or a pack's
    /// removal), and whether the last sync saw a packed file go (none starts then).
    pack_check: bool,
    pack_churn: bool,
    /// A compaction failed (a full origin): none more until the next open.
    compact_off: bool,
    dirty: BTreeSet<Ino>,
    /// Files truncated to 0 while open (O_TRUNC, ftruncate), logged at their last close
    /// ([`Workspace::replaced`]).
    truncated: BTreeSet<Ino>,
    /// The small files with objects of their own still to move into packs ([`Workspace::migrate_step`]),
    /// the next last; `None` until the first step lists them.
    migrating: Option<Vec<Ino>>,
    events: Vec<Event>,
    opts: WorkspaceOptions,
    pub(crate) inline_bytes: u64,
    inline_budget: u64,
    /// Opened from version 2's log with version 1's guard lost (unreadable): written again.
    recovered: bool,
    /// Opened without a log: a new store, its root made by this open.
    fresh: bool,
    /// What the log's writes failed with (not ENOSPC) for changes refused since
    /// [`Workspace::take_log_failures`], each text once.
    log_failures: Vec<String>,
    /// New regular files whose creation is not logged yet ([`Pending`]): it is logged with their
    /// bytes once those are durable ([`Workspace::materialize`]), so that after a crash a new file
    /// is whole or absent (docs/design/workspace-fs.md). Their links by directory and name.
    pending: BTreeMap<Ino, Pending>,
    pending_at: HashMap<(Ino, Vec<u8>), Ino>,
    /// A log write failed for want of space since the last one that did not: new files are logged
    /// at once meanwhile, so that the create that finds no room gets ENOSPC.
    log_full: bool,
    /// Objects of files whose removal is logged but maybe not durable yet: removed once the log is
    /// flushed ([`Workspace::flush_log`]), so that a power loss that drops the removal's record
    /// leaves the file as it was, with its bytes, not reading zeros.
    doomed: Vec<Ino>,
}

fn valid_name(name: &[u8]) -> R<()> {
    if name.is_empty() || name == b"." || name == b".." || name.contains(&b'/') || name.contains(&0)
    {
        return Err(Errno::EINVAL);
    }
    if name.len() > NAME_MAX {
        return Err(Errno::ENAMETOOLONG);
    }
    Ok(())
}

/// A node's state apart from its directory entries, xattrs and inline contents.
struct Meta {
    attr: Attr,
    parent: Ino,
    name: Vec<u8>,
}

/// A new regular file whose creation is not logged yet ([`Workspace::materialize`]): its links
/// (none once all were removed while it is open) and when it was made.
struct Pending {
    links: Vec<(Ino, Vec<u8>)>,
    since: Timespec,
}

/// What a sync logs of the new files whose creation is not logged: the closed ones (the sync
/// after a burst), those and the ones open for [`PENDING_OPEN_SECS`] (the periodic sync), or all
/// (a sync).
#[derive(Clone, Copy, PartialEq, Eq)]
enum Scope {
    Closed,
    Periodic,
    All,
}

/// What a structural operation changed in memory, put back when its log record cannot be
/// written (ENOSPC, EIO): the failed operation then has no effect at all.
#[derive(Default)]
struct Undo {
    /// Nodes as they were before the operation (the first capture of each wins).
    meta: Vec<(Ino, Meta)>,
    /// Inodes the operation made (dropped again).
    added: Vec<Ino>,
    /// Nodes the operation deleted (put back).
    removed: Vec<Node>,
    /// Directory entries the operation inserted (dropped) and erased (put back).
    inserted: Vec<(Ino, Vec<u8>)>,
    erased: Vec<(Ino, Vec<u8>, Ino)>,
    inline_bytes: Option<u64>,
    /// Whether these inodes were dirty.
    dirty: Vec<(Ino, bool)>,
    /// An xattr's previous value (`None`: it did not exist).
    xattr: Option<(Ino, Vec<u8>, Option<Vec<u8>>)>,
    /// A file's previous inline contents.
    inline: Option<(Ino, Vec<u8>)>,
}

impl<C: ContentStore, L: LogFile> Workspace<C, L> {
    /// Records `ino`'s state in `u` before the operation changes it.
    fn save(&self, u: &mut Undo, ino: Ino) {
        if u.meta.iter().any(|(i, _)| *i == ino) {
            return;
        }
        if let Some(n) = self.nodes.get(&ino) {
            let meta = Meta {
                attr: n.attr,
                parent: n.parent,
                name: n.name.clone(),
            };
            u.meta.push((ino, meta));
        }
    }

    /// Puts back what an operation changed (see [`Undo`]).
    fn undo(&mut self, u: Undo) {
        for ino in u.added {
            self.nodes.remove(&ino);
            self.dirty.remove(&ino);
        }
        for (dir, name) in u.inserted {
            if let Some(d) = self.nodes.get_mut(&dir) {
                d.entries.remove(&name);
            }
        }
        for n in u.removed {
            self.nodes.insert(n.attr.ino, n);
        }
        for (dir, name, ino) in u.erased {
            if let Some(d) = self.nodes.get_mut(&dir) {
                d.entries.insert(name, ino);
            }
        }
        for (ino, m) in u.meta {
            if let Some(n) = self.nodes.get_mut(&ino) {
                (n.attr, n.parent, n.name) = (m.attr, m.parent, m.name);
            }
        }
        if let Some(b) = u.inline_bytes {
            self.inline_bytes = b;
        }
        for (ino, dirty) in u.dirty {
            if dirty {
                self.dirty.insert(ino);
            } else {
                self.dirty.remove(&ino);
            }
        }
        if let Some((ino, name, value)) = u.xattr {
            if let Some(n) = self.nodes.get_mut(&ino) {
                match value {
                    Some(v) => n.xattrs.insert(name, v),
                    None => n.xattrs.remove(&name),
                };
            }
        }
        if let Some((ino, data)) = u.inline {
            if let Some(n) = self.nodes.get_mut(&ino) {
                n.inline = Some(data);
            }
        }
    }

    /// Logs `ops`; when that fails, puts back what `u` recorded and returns the error. A packed
    /// file's pack is flushed before a record that points into it.
    async fn commit(&mut self, ops: &[Op], u: Undo) -> R<()> {
        // What refers to new files whose creation is not logged goes with them later; a record left
        // with only directories' times is not written (their next one has them).
        let kept: Vec<Op>;
        let ops = if self.pending.is_empty() {
            ops
        } else {
            kept = ops
                .iter()
                .filter(|op| !self.logs_pending(op))
                .cloned()
                .collect();
            if kept.len() < ops.len()
                && kept
                    .iter()
                    .all(|op| matches!(op, Op::Put(n) if n.attr.kind == Kind::Dir))
            {
                return Ok(());
            }
            &kept[..]
        };
        let packs: Vec<u32> = ops
            .iter()
            .filter_map(|op| match op {
                Op::Put(n) => n.packed.map(|e| e.pack),
                _ => None,
            })
            .filter(|p| self.pack_dirty.contains(p))
            .collect();
        for p in packs {
            if let Err(e) = self.flush_pack(p).await {
                self.undo(u);
                return Err(e);
            }
        }
        let mut appended = self.log.append(ops).await;
        if matches!(appended, Err(crate::Error::NoSpace(_))) && self.made_room().await {
            appended = self.log.append(ops).await;
        }
        match appended {
            Ok(()) => {
                self.log_full = false;
                Ok(())
            }
            Err(e) => {
                self.undo(u);
                self.log_full |= matches!(e, crate::Error::NoSpace(_));
                if let crate::Error::Io(m) = &e {
                    if !self.log_failures.contains(m) {
                        self.log_failures.push(m.clone());
                    }
                }
                Err(e.into())
            }
        }
    }

    /// Whether `op` refers to a new file whose creation is not logged ([`Workspace::pending`]).
    fn logs_pending(&self, op: &Op) -> bool {
        match op {
            Op::Put(n) => self.pending.contains_key(&n.attr.ino),
            Op::Del(ino) | Op::Link { ino, .. } => self.pending.contains_key(ino),
            Op::Unlink { dir, name } => self.pending_at.contains_key(&(*dir, name.clone())),
        }
    }

    /// If `ino` is a new file whose creation is not logged: linked as `dir/name` too.
    fn pending_linked(&mut self, ino: Ino, dir: Ino, name: &[u8]) {
        if let Some(p) = self.pending.get_mut(&ino) {
            p.links.push((dir, name.to_vec()));
            self.pending_at.insert((dir, name.to_vec()), ino);
        }
    }

    /// If `ino` is a new file whose creation is not logged: no longer linked as `dir/name`, and gone
    /// with its node.
    fn pending_unlinked(&mut self, ino: Ino, dir: Ino, name: &[u8]) {
        let Some(p) = self.pending.get_mut(&ino) else {
            return;
        };
        p.links.retain(|(d, n)| !(*d == dir && n == name));
        self.pending_at.remove(&(dir, name.to_vec()));
        if !self.nodes.contains_key(&ino) {
            self.pending.remove(&ino);
        }
    }

    /// Logs the creation of those of `inos` that are new files not logged yet and linked, each one's
    /// bytes made durable first (its object, or its pack; an inline file's are in its node), all in
    /// one record: after a crash each is whole or absent. One whose bytes cannot be made durable (on
    /// a full origin, an object that could not be made), and after it those whose bytes need a flush
    /// (not tried), or all of them when the record cannot be written, stay as they are for a later
    /// sync, with the error.
    async fn materialize(&mut self, inos: &[Ino]) -> R<()> {
        let mut failed = None;
        let (mut ops, mut dirs, mut done) = (Vec::new(), BTreeSet::new(), Vec::new());
        for &ino in inos {
            let links = match self.pending.get(&ino) {
                Some(p) if !p.links.is_empty() => p.links.clone(),
                _ => continue,
            };
            let n = &self.nodes[&ino];
            let flush =
                n.inline.is_none() && n.packed.is_none_or(|e| self.pack_dirty.contains(&e.pack));
            if flush && failed.is_some() {
                continue;
            }
            if let Err(e) = self.flush_bytes(ino).await {
                failed = Some(e);
                continue;
            }
            ops.push(self.put(ino));
            for (dir, name) in links {
                dirs.insert(dir);
                ops.push(Op::Link { dir, name, ino });
            }
            done.push(ino);
        }
        if !done.is_empty() {
            ops.extend(dirs.into_iter().map(|d| self.put(d)));
            if let Err(e) = self.log.append(&ops).await {
                self.log_full |= matches!(e, crate::Error::NoSpace(_));
                return Err(e.into());
            }
            self.log_full = false;
            for ino in done {
                for link in self.pending.remove(&ino).map_or(Vec::new(), |p| p.links) {
                    self.pending_at.remove(&link);
                }
                self.dirty.remove(&ino);
            }
        }
        failed.map_or(Ok(()), Err)
    }

    /// The store as a compaction writes it: without the new files whose creation is not logged,
    /// nor their links.
    fn log_snapshot(&self) -> Vec<Op> {
        let mut ops = snapshot(&self.nodes);
        if !self.pending.is_empty() {
            ops.retain(|op| !self.logs_pending(op));
        }
        ops
    }

    /// Opens a workspace from its log files and content store, replaying the log, dropping a
    /// torn tail, and garbage-collecting orphans (inodes unlinked while open, content objects
    /// without an inode) left by a crash.
    pub async fn open(content: C, logs: [L; 2], opts: WorkspaceOptions) -> R<Self> {
        Self::open_pinned(content, logs, opts, &[]).await
    }

    /// [`Workspace::open`] with version 2's log files too (docs/design/workspace-packs.md):
    /// `logs` are version 1's (`meta.a`, `meta.b`), `v2` version 2's (`meta2.a`, `meta2.b`).
    /// When `logs` hold the guard, the store is `v2`'s; else it is `logs`', and what a switch to
    /// version 2 that did not finish left in `v2` and the packs goes. Packs need this.
    pub async fn open_v2(content: C, logs: [L; 2], v2: [L; 2], opts: WorkspaceOptions) -> R<Self> {
        Self::open_pins(content, logs, Some(v2), opts, &[], true).await
    }

    /// [`Workspace::open_v2`] as [`Workspace::open_pinned`].
    pub(crate) async fn open_v2_pinned(
        content: C,
        logs: [L; 2],
        v2: Option<[L; 2]>,
        opts: WorkspaceOptions,
        pins: &[Ino],
    ) -> R<Self> {
        Self::open_pins(content, logs, v2, opts, pins, true).await
    }

    /// [`Workspace::open_v2`] as [`Workspace::open_taking_over`].
    pub async fn open_v2_taking_over(
        content: C,
        logs: [L; 2],
        v2: [L; 2],
        opts: WorkspaceOptions,
        pins: &[Ino],
    ) -> R<Self> {
        Self::open_pins(content, logs, Some(v2), opts, pins, false).await
    }

    /// [`Workspace::open`] with `pins` pinned (once per entry) before the orphans are collected:
    /// the inodes a resumed 9P session holds open, unlinked ones included.
    pub(crate) async fn open_pinned(
        content: C,
        logs: [L; 2],
        opts: WorkspaceOptions,
        pins: &[Ino],
    ) -> R<Self> {
        Self::open_pins(content, logs, None, opts, pins, true).await
    }

    /// [`Workspace::open`] for a tab taking it over from another (docs/design/workspace-fs.md
    /// §4): `pins` (its 9P session's) as in [`Workspace::open_pinned`], but those of inodes the
    /// log does not have are skipped: the other tab had not synced them, and the session drops
    /// their fids ([`crate::p9::P9Server::retain_existing`]).
    pub async fn open_taking_over(
        content: C,
        logs: [L; 2],
        opts: WorkspaceOptions,
        pins: &[Ino],
    ) -> R<Self> {
        Self::open_pins(content, logs, None, opts, pins, false).await
    }

    async fn open_pins(
        mut content: C,
        logs: [L; 2],
        mut alt: Option<[L; 2]>,
        opts: WorkspaceOptions,
        pins: &[Ino],
        strict: bool,
    ) -> R<Self> {
        let (mut log, mut txns) = LogPair::open(logs).await?;
        let mut recovered = false;
        if !log.guarded() && txns.is_empty() {
            // Version 1's pair has no log (both files missing, empty, or torn at their first
            // record): a fresh store only if nothing else is in it. Version 2's pair holding a log
            // means version 1's guard was lost (a short read, a crash between a truncate and its
            // write): the store opens from version 2, the guard written again. Contents with no
            // log at all are not taken for garbage, nor is a log file with bytes but no log that
            // reads (all of a store's files may be inline in its log): the store is refused as it
            // is.
            let mut unreadable = log.unreadable();
            if let Some(v2) = alt.take() {
                let (log2, txns2) = LogPair::open(v2).await?;
                if !txns2.is_empty() && log2.version() == V2 {
                    let mut v1 = log.into_files();
                    let g = guard();
                    for f in v1.iter_mut() {
                        let _ = async {
                            f.truncate(0).await?;
                            f.write_at(0, &g).await?;
                            f.flush().await
                        }
                        .await;
                    }
                    alt = Some(v1);
                    (log, txns) = (log2, txns2);
                    recovered = true;
                } else {
                    unreadable |= log2.unreadable();
                    alt = Some(log2.into_files());
                }
            }
            if txns.is_empty()
                && (unreadable
                    || !content.list().await?.is_empty()
                    || !content.pack_list().await?.is_empty())
            {
                return Err(Errno::EUCLEAN);
            }
        }
        if recovered {
            // (opened from version 2's log above)
        } else if log.guarded() {
            // Version 2: its log is the other pair (a version 1 caller gets the EIO a release
            // without packs gets).
            let v2 = alt.take().ok_or(Errno::EIO)?;
            let (log2, txns2) = LogPair::open(v2).await?;
            if txns2.is_empty() || log2.version() != V2 {
                return Err(Errno::EUCLEAN); // the guard without its log: nothing to open
            }
            // Both of version 1's files the guard (a switch whose second guard failed left one
            // the old log): best effort.
            let mut v1 = log.into_files();
            for f in v1.iter_mut() {
                if !f.read_all().await.is_ok_and(|d| super::log::is_guard(&d)) {
                    let g = guard();
                    let _ = async {
                        f.truncate(0).await?;
                        f.write_at(0, &g).await?;
                        f.flush().await
                    }
                    .await;
                }
            }
            alt = Some(v1);
            (log, txns) = (log2, txns2);
        } else if let Some(v2) = alt.as_mut().filter(|_| !txns.is_empty()) {
            // A switch to version 2 that did not finish (the guard is written before anything
            // else goes to version 2): what it left goes, version 1's log being there.
            for f in v2.iter_mut() {
                f.truncate(0).await?;
                f.flush().await?;
            }
            for n in content.pack_list().await? {
                content.pack_remove(n).await?;
            }
        }
        let mut nodes = HashMap::new();
        let fresh = txns.is_empty();
        if fresh {
            let now = (opts.clock)();
            let mut root = new_node(
                ROOT_INO,
                Kind::Dir,
                opts.root_perm,
                opts.root_uid,
                opts.root_gid,
                now,
            );
            root.parent = ROOT_INO;
            nodes.insert(ROOT_INO, root);
            log.compact(&snapshot(&nodes)).await?;
        } else {
            for txn in txns {
                for op in txn {
                    apply(&mut nodes, op);
                }
            }
            if !nodes
                .get(&ROOT_INO)
                .is_some_and(|n| n.attr.kind == Kind::Dir)
            {
                return Err(Errno::EIO);
            }
        }
        for ino in pins {
            match nodes.get_mut(ino) {
                Some(n) => n.pins += 1,
                None if strict => return Err(Errno::EIO),
                None => {}
            }
        }
        // The store opens (a refusal above left it as it was): what its contents need is made.
        content.prepare().await?;
        // Orphans: inodes unlinked while open when the crash happened (or the dump was taken).
        let orphans: Vec<Ino> = nodes
            .values()
            .filter(|n| n.attr.nlink == 0 && n.pins == 0)
            .map(|n| n.attr.ino)
            .collect();
        if !orphans.is_empty() {
            for i in &orphans {
                nodes.remove(i);
            }
            log.append(&orphans.iter().map(|&i| Op::Del(i)).collect::<Vec<_>>())
                .await?;
        }
        // Content objects without a file inode (deleted before the crash, Del logged first) or
        // belonging to an inline file (spilled but not yet logged when the crash happened).
        for ino in content.list().await? {
            if !nodes.get(&ino).is_some_and(|n| {
                n.attr.kind == Kind::File && n.inline.is_none() && n.packed.is_none()
            }) {
                content.remove(ino).await?;
            }
        }
        let inline_bytes = nodes
            .values()
            .filter_map(|n| n.inline.as_ref())
            .map(|d| d.len() as u64)
            .sum();
        log.flush().await?;
        let next_ino = nodes.keys().max().copied().unwrap_or(ROOT_INO) + 1;
        let pack_next = content.pack_list().await?.last().map_or(1, |n| n + 1);
        let mut ws = Self {
            nodes,
            next_ino,
            content,
            log,
            alt,
            pack: None,
            pack_next,
            pack_dirty: BTreeSet::new(),
            pack_size: opts.pack_size,
            stale: BTreeSet::new(),
            pack_gone: false,
            compacting: None,
            pack_check: false,
            pack_churn: false,
            compact_off: false,
            dirty: BTreeSet::new(),
            truncated: BTreeSet::new(),
            migrating: None,
            events: Vec::new(),
            opts,
            inline_bytes,
            inline_budget: INLINE_BUDGET,
            recovered,
            fresh,
            log_failures: Vec::new(),
            pending: BTreeMap::new(),
            pending_at: HashMap::new(),
            log_full: false,
            doomed: Vec::new(),
        };
        // Best effort: what fails (a full origin) leaves the store as it is, at version 2, its
        // packs read; changed nodes stay dirty for the next sync.
        if ws.log.version() == V2 {
            let _ = if ws.opts.packs == PackMode::Unpack {
                ws.unpack_all().await
            } else {
                ws.collect_packs().await
            };
            // (the last pack too: the first periodic syncs compact it a step at a time)
            ws.pack_check = true;
        }
        // A file that may go into a pack at its close gets no object before it.
        if ws.packing() {
            ws.content.defer_creates(Some(PACK_MAX as usize));
        }
        Ok(ws)
    }

    fn now(&self) -> Timespec {
        (self.opts.clock)()
    }

    fn node(&self, ino: Ino) -> R<&Node> {
        self.nodes
            .get(&ino)
            .filter(|n| n.attr.nlink > 0 || n.pins > 0)
            .ok_or(Errno::ENOENT)
    }

    fn node_mut(&mut self, ino: Ino) -> R<&mut Node> {
        self.nodes.get_mut(&ino).ok_or(Errno::ENOENT)
    }

    fn dir(&self, ino: Ino) -> R<&Node> {
        let n = self.node(ino)?;
        if n.attr.kind != Kind::Dir {
            return Err(Errno::ENOTDIR);
        }
        Ok(n)
    }

    fn put(&self, ino: Ino) -> Op {
        Op::Put(Box::new(logged(&self.nodes[&ino])))
    }

    /// Guest path of a directory (of any inode: its primary link's).
    pub fn dir_path(&self, mut ino: Ino) -> Vec<u8> {
        let mut parts = Vec::new();
        while ino != ROOT_INO {
            let Some(n) = self.nodes.get(&ino) else { break };
            parts.push(n.name.clone());
            ino = n.parent;
        }
        let mut p = self.opts.mount_point.clone();
        for part in parts.iter().rev() {
            p.push(b'/');
            p.extend_from_slice(part);
        }
        p
    }

    /// Guest path of `name` in `dir`.
    pub fn entry_path(&self, dir: Ino, name: &[u8]) -> Vec<u8> {
        let mut p = self.dir_path(dir);
        p.push(b'/');
        p.extend_from_slice(name);
        p
    }

    fn event(&mut self, kind: EventKind, path: Vec<u8>, dir: bool) {
        if self
            .events
            .last()
            .is_some_and(|e| e.kind == kind && e.path == path)
        {
            return;
        }
        self.events.push(Event { kind, path, dir });
    }

    /// Takes the changes recorded since the last call.
    pub fn take_events(&mut self) -> Vec<Event> {
        std::mem::take(&mut self.events)
    }

    pub fn default_owner(&self) -> (u32, u32) {
        (self.opts.default_uid, self.opts.default_gid)
    }

    pub fn mount_point(&self) -> &[u8] {
        &self.opts.mount_point
    }

    pub fn getattr(&self, ino: Ino) -> R<Attr> {
        Ok(self.node(ino)?.attr)
    }

    pub fn lookup(&self, dir: Ino, name: &[u8]) -> R<Attr> {
        let d = self.dir(dir)?;
        let ino = match name {
            b"." => dir,
            b".." => d.parent,
            _ => *d.entries.get(name).ok_or(Errno::ENOENT)?,
        };
        self.getattr(ino)
    }

    /// Entries of a directory in name order, without `.` and `..`.
    pub fn readdir(&self, dir: Ino) -> R<Vec<DirEntry>> {
        let d = self.dir(dir)?;
        Ok(d.entries
            .iter()
            .map(|(name, &ino)| DirEntry {
                name: name.clone(),
                ino,
                kind: self.nodes[&ino].attr.kind,
            })
            .collect())
    }

    pub fn readlink(&self, ino: Ino) -> R<Vec<u8>> {
        let n = self.node(ino)?;
        if n.attr.kind != Kind::Symlink {
            return Err(Errno::EINVAL);
        }
        Ok(n.target.clone())
    }

    /// Keeps an inode alive while it is open, even if unlinked.
    pub fn pin(&mut self, ino: Ino) -> R<()> {
        self.node(ino)?;
        self.node_mut(ino)?.pins += 1;
        Ok(())
    }

    /// Releases a [`Workspace::pin`]; an unlinked inode is deleted with its last pin.
    pub async fn unpin(&mut self, ino: Ino) -> R<()> {
        let n = self.node_mut(ino)?;
        n.pins = n.pins.saturating_sub(1);
        if n.pins == 0 && n.attr.nlink > 0 {
            self.closed(ino).await?;
            self.replaced(ino).await;
            return Ok(());
        }
        if n.pins == 0 && n.attr.nlink == 0 {
            let inline = n.inline.as_ref().map(|d| d.len() as u64);
            let object = n.packed.is_none();
            self.truncated.remove(&ino);
            let mut u = Undo::default();
            u.dirty.push((ino, self.dirty.remove(&ino)));
            u.removed.push(self.nodes.remove(&ino).expect("exists"));
            let logged = !self.pending.contains_key(&ino);
            self.commit(&[Op::Del(ino)], u).await?;
            self.pending.remove(&ino);
            match inline {
                Some(len) => self.inline_bytes -= len,
                None if object => self.remove_object(ino, logged).await?,
                None => self.pack_gone = true,
            }
        }
        Ok(())
    }

    /// A file the page has written to its end (PodFs's write with `close`): closed, as at
    /// its last 9P fid's clunk, unless something has it open.
    pub async fn written(&mut self, ino: Ino) -> R<()> {
        if self.node(ino)?.pins == 0 {
            self.closed(ino).await?;
            self.replaced(ino).await;
        }
        Ok(())
    }

    /// A file truncated to 0 and written since, at its close: how npm, editors and most programs
    /// replace a file's contents (open with O_TRUNC, write, close). Its bytes are made durable and
    /// its node logged now rather than at the next sync, as ext4's auto_da_alloc does: the
    /// truncate was logged at once, so a state rebuilt from the log before that sync (a crash,
    /// another tab taking the workspace over) would have the file empty. Best effort: what fails
    /// stays dirty for the next sync. New files wait for a sync (npm install's thousands): the FS
    /// Worker's of the closed files shortly after a burst of changes ([`Workspace::sync_closed`]).
    async fn replaced(&mut self, ino: Ino) {
        if self.truncated.remove(&ino) && self.dirty.contains(&ino) {
            let _ = self.make_durable(ino).await;
        }
    }

    /// `ino`, linked and not open: a file small enough goes into a pack (its object goes), else a
    /// store holding a new file's bytes back writes them now (its failure is that of a later
    /// fsync / sync, which wait for the object).
    async fn closed(&mut self, ino: Ino) -> R<()> {
        let n = &self.nodes[&ino];
        if n.attr.kind != Kind::File || n.inline.is_some() || n.packed.is_some() {
            return Ok(());
        }
        if self.packing()
            && (1..=PACK_MAX).contains(&n.attr.size)
            && self.pack_file(ino).await.is_ok()
        {
            return Ok(());
        }
        let _ = self.content.released(ino).await;
        Ok(())
    }

    /// Creates a non-directory, non-symlink inode (regular file, fifo, socket, device).
    #[allow(clippy::too_many_arguments)]
    pub async fn create(
        &mut self,
        dir: Ino,
        name: &[u8],
        kind: Kind,
        perm: u32,
        uid: u32,
        gid: u32,
        rdev: u64,
    ) -> R<Attr> {
        if matches!(kind, Kind::Dir | Kind::Symlink) {
            return Err(Errno::EINVAL);
        }
        let ino = match self
            .add_entry_with(dir, name, kind, perm, uid, gid, &[], rdev)
            .await
        {
            Err(Errno::ENOSPC) if self.made_room().await => {
                self.add_entry_with(dir, name, kind, perm, uid, gid, &[], rdev)
                    .await?
            }
            r => r?,
        };
        self.getattr(ino)
    }

    pub async fn mkdir(&mut self, dir: Ino, name: &[u8], perm: u32, uid: u32, gid: u32) -> R<Attr> {
        let ino = self.add_entry(dir, name, Kind::Dir, perm, uid, gid).await?;
        self.getattr(ino)
    }

    pub async fn symlink(
        &mut self,
        dir: Ino,
        name: &[u8],
        target: &[u8],
        uid: u32,
        gid: u32,
    ) -> R<Attr> {
        if target.is_empty() || target.contains(&0) {
            return Err(Errno::EINVAL);
        }
        if target.len() > PATH_MAX {
            return Err(Errno::ENAMETOOLONG);
        }
        let ino = self
            .add_entry_with(dir, name, Kind::Symlink, 0o777, uid, gid, target, 0)
            .await?;
        self.getattr(ino)
    }

    async fn add_entry(
        &mut self,
        dir: Ino,
        name: &[u8],
        kind: Kind,
        perm: u32,
        uid: u32,
        gid: u32,
    ) -> R<Ino> {
        self.add_entry_with(dir, name, kind, perm, uid, gid, &[], 0)
            .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn add_entry_with(
        &mut self,
        dir: Ino,
        name: &[u8],
        kind: Kind,
        perm: u32,
        uid: u32,
        gid: u32,
        target: &[u8],
        rdev: u64,
    ) -> R<Ino> {
        valid_name(name)?;
        let d = self.dir(dir)?;
        if d.attr.nlink == 0 {
            return Err(Errno::ENOENT); // removed directory still open
        }
        if d.entries.contains_key(name) {
            return Err(Errno::EEXIST);
        }
        let now = self.now();
        let ino = self.next_ino;
        self.next_ino += 1;
        let mut n = new_node(ino, kind, perm, uid, gid, now);
        n.parent = dir;
        n.name = name.to_vec();
        n.target = target.to_vec();
        n.attr.size = target.len() as u64;
        n.attr.rdev = rdev;
        let inline = kind == Kind::File && self.inline_bytes < self.inline_budget;
        if inline {
            n.inline = Some(Vec::new());
        }
        let mut u = Undo::default();
        self.save(&mut u, dir);
        self.nodes.insert(ino, n);
        u.added.push(ino);
        let object = kind == Kind::File && !inline;
        if object {
            if let Err(e) = self.content.create(ino).await {
                self.undo(u);
                return Err(e.into());
            }
        }
        let d = self.node_mut(dir)?;
        d.entries.insert(name.to_vec(), ino);
        u.inserted.push((dir, name.to_vec()));
        d.attr.mtime = now;
        d.attr.ctime = now;
        if kind == Kind::Dir {
            d.attr.nlink += 1;
        }
        let ops = [
            self.put(ino),
            Op::Link {
                dir,
                name: name.to_vec(),
                ino,
            },
            self.put(dir),
        ];
        // A regular file is logged once its bytes are durable ([`Workspace::materialize`]), unless the
        // origin is known to be full: then at once, as before, for the create that finds no room to
        // get ENOSPC.
        if kind == Kind::File && !self.log_full && !self.content.known_full() {
            let links = Vec::new();
            self.pending.insert(ino, Pending { links, since: now });
            self.pending_linked(ino, dir, name);
        } else if let Err(e) = self.commit(&ops, u).await {
            if object {
                let _ = self.content.remove(ino).await;
            }
            return Err(e);
        }
        let path = self.entry_path(dir, name);
        self.event(EventKind::Create, path, kind == Kind::Dir);
        Ok(ino)
    }

    /// Adds a hard link `dir/name` to `ino` (not a directory).
    pub async fn link(&mut self, ino: Ino, dir: Ino, name: &[u8]) -> R<Attr> {
        valid_name(name)?;
        if self.node(ino)?.attr.kind == Kind::Dir {
            return Err(Errno::EPERM);
        }
        let d = self.dir(dir)?;
        if d.entries.contains_key(name) {
            return Err(Errno::EEXIST);
        }
        if self.node(ino)?.attr.nlink == u32::MAX {
            return Err(Errno::EMLINK);
        }
        let now = self.now();
        let mut u = Undo::default();
        self.save(&mut u, dir);
        self.save(&mut u, ino);
        let d = self.node_mut(dir)?;
        d.entries.insert(name.to_vec(), ino);
        u.inserted.push((dir, name.to_vec()));
        d.attr.mtime = now;
        d.attr.ctime = now;
        let n = self.node_mut(ino)?;
        n.attr.nlink += 1;
        n.attr.ctime = now;
        if n.attr.nlink == 1 {
            // Relinking an open, unlinked file.
            n.parent = dir;
            n.name = name.to_vec();
        }
        let ops = [
            Op::Link {
                dir,
                name: name.to_vec(),
                ino,
            },
            self.put(dir),
            self.put(ino),
        ];
        self.commit(&ops, u).await?;
        // (a new file whose creation is not logged: logged with its links)
        self.pending_linked(ino, dir, name);
        let path = self.entry_path(dir, name);
        self.event(EventKind::Create, path, false);
        self.getattr(ino)
    }

    /// Drops one link to `ino`, which was just removed from `dir/name`. Returns the log ops and
    /// whether its content must be removed after logging.
    fn drop_link(
        &mut self,
        ino: Ino,
        dir: Ino,
        name: &[u8],
        now: Timespec,
        u: &mut Undo,
    ) -> (Vec<Op>, bool) {
        self.save(u, ino);
        let n = self.nodes.get_mut(&ino).expect("linked inode exists");
        n.attr.ctime = now;
        if n.attr.kind == Kind::Dir {
            n.attr.nlink = 0;
        } else {
            n.attr.nlink -= 1;
        }
        if n.attr.nlink == 0 {
            if n.pins == 0 || n.attr.kind == Kind::Dir {
                let file = n.attr.kind == Kind::File && n.inline.is_none() && n.packed.is_none();
                let packed = n.packed.is_some();
                let freed = n.inline.as_ref().map_or(0, |d| d.len() as u64);
                u.inline_bytes.get_or_insert(self.inline_bytes);
                self.inline_bytes -= freed;
                u.dirty.push((ino, self.dirty.remove(&ino)));
                u.removed.push(self.nodes.remove(&ino).expect("exists"));
                self.pack_gone |= packed;
                return (vec![Op::Del(ino)], file);
            }
            return (vec![self.put(ino)], false);
        }
        if n.parent == dir && n.name == name {
            // The primary link went away: find another one for event paths.
            let other = self.nodes.values().find_map(|d| {
                d.entries
                    .iter()
                    .find(|&(_, &i)| i == ino)
                    .map(|(nm, _)| (d.attr.ino, nm.clone()))
            });
            if let Some((p, nm)) = other {
                let n = self.nodes.get_mut(&ino).expect("exists");
                (n.parent, n.name) = (p, nm);
            }
        }
        (vec![self.put(ino)], false)
    }

    /// `unlinkat`: removes `dir/name`; with `rmdir` it must be an empty directory, without it
    /// it must not be a directory.
    pub async fn unlink(&mut self, dir: Ino, name: &[u8], rmdir: bool) -> R<()> {
        valid_name(name)?;
        let ino = *self.dir(dir)?.entries.get(name).ok_or(Errno::ENOENT)?;
        let target = self.node(ino)?;
        match (target.attr.kind == Kind::Dir, rmdir) {
            (true, false) => return Err(Errno::EISDIR),
            (false, true) => return Err(Errno::ENOTDIR),
            (true, true) if !target.entries.is_empty() => return Err(Errno::ENOTEMPTY),
            _ => {}
        }
        let path = self.entry_path(dir, name);
        let now = self.now();
        let mut u = Undo::default();
        self.save(&mut u, dir);
        let d = self.node_mut(dir)?;
        d.entries.remove(name);
        u.erased.push((dir, name.to_vec(), ino));
        d.attr.mtime = now;
        d.attr.ctime = now;
        if rmdir {
            d.attr.nlink -= 1;
        }
        let mut ops = vec![
            Op::Unlink {
                dir,
                name: name.to_vec(),
            },
            self.put(dir),
        ];
        let (more, remove) = self.drop_link(ino, dir, name, now, &mut u);
        ops.extend(more);
        let logged = !self.pending.contains_key(&ino);
        self.commit(&ops, u).await?;
        self.pending_unlinked(ino, dir, name);
        if remove {
            self.remove_object(ino, logged).await?;
        }
        self.event(EventKind::Delete, path, rmdir);
        Ok(())
    }

    fn is_ancestor(&self, ancestor: Ino, mut ino: Ino) -> bool {
        loop {
            if ino == ancestor {
                return true;
            }
            if ino == ROOT_INO {
                return false;
            }
            match self.nodes.get(&ino) {
                Some(n) => ino = n.parent,
                None => return false,
            }
        }
    }

    /// `renameat` with POSIX semantics (atomic replace of an existing target).
    pub async fn rename(&mut self, odir: Ino, oname: &[u8], ndir: Ino, nname: &[u8]) -> R<()> {
        valid_name(oname)?;
        valid_name(nname)?;
        let src = *self.dir(odir)?.entries.get(oname).ok_or(Errno::ENOENT)?;
        let nd = self.dir(ndir)?;
        if nd.attr.nlink == 0 {
            return Err(Errno::ENOENT);
        }
        let dst = nd.entries.get(nname).copied();
        if odir == ndir && oname == nname || dst == Some(src) {
            return Ok(());
        }
        let src_dir = self.nodes[&src].attr.kind == Kind::Dir;
        if src_dir && self.is_ancestor(src, ndir) {
            return Err(Errno::EINVAL);
        }
        if let Some(dst) = dst {
            let d = &self.nodes[&dst];
            match (src_dir, d.attr.kind == Kind::Dir) {
                (true, false) => return Err(Errno::ENOTDIR),
                (false, true) => return Err(Errno::EISDIR),
                (true, true) if !d.entries.is_empty() => return Err(Errno::ENOTEMPTY),
                _ => {}
            }
        }
        // A new file whose creation is not logged, over one that is: logged first, with its bytes, or
        // a crash after the rename's record would leave neither (write-file-atomic). A directory's
        // closed new files too: a tree written in a temporary directory and renamed into place (wpm's
        // packages) is then whole under its new name, none of its files absent. The rename fails if
        // they cannot be. An open one stays as it is (whole or absent after a crash), and so does a
        // new file renamed to a free name or over another new one.
        let new: Vec<Ino> = if src_dir {
            self.pending
                .iter()
                .filter(|&(&i, p)| {
                    self.nodes[&i].pins == 0
                        && p.links.iter().any(|&(d, _)| self.is_ancestor(src, d))
                })
                .map(|(&i, _)| i)
                .collect()
        } else if self.pending.contains_key(&src)
            && dst.is_some_and(|d| !self.pending.contains_key(&d))
        {
            vec![src]
        } else {
            Vec::new()
        };
        self.materialize(&new).await?;
        // The source's bytes made durable first, a directory's files' too (their nodes logged in one
        // record before the rename's, a file's in it): a state rebuilt from the log (a page gone at
        // once, before the next sync) has the contents under the new name, not the partial ones an
        // earlier sync logged. A file renamed over another, as ext4's auto_da_alloc does; a tree
        // renamed into place, as data=ordered gives it. Best effort: the rename goes on.
        let mut src_durable = false;
        if src_dir {
            let moved: Vec<Ino> = self
                .dirty
                .iter()
                .copied()
                .filter(|&i| i != src && !self.pending.contains_key(&i) && self.is_ancestor(src, i))
                .collect();
            let _ = self.make_durable_all(&moved).await;
        } else if self.dirty.contains(&src) && !self.pending.contains_key(&src) {
            src_durable = self.flush_bytes(src).await.is_ok();
        }
        let (opath, npath) = (self.entry_path(odir, oname), self.entry_path(ndir, nname));
        let now = self.now();
        let mut ops = Vec::new();
        let mut remove_content = None;
        let mut u = Undo::default();
        self.save(&mut u, odir);
        self.save(&mut u, ndir);
        self.save(&mut u, src);
        if let Some(dst) = dst {
            let d = self.node_mut(ndir)?;
            d.entries.remove(nname);
            u.erased.push((ndir, nname.to_vec(), dst));
            if src_dir {
                d.attr.nlink -= 1;
            }
            ops.push(Op::Unlink {
                dir: ndir,
                name: nname.to_vec(),
            });
            let (more, remove) = self.drop_link(dst, ndir, nname, now, &mut u);
            ops.extend(more);
            if remove {
                remove_content = Some(dst);
            }
        }
        let o = self.node_mut(odir)?;
        o.entries.remove(oname);
        u.erased.push((odir, oname.to_vec(), src));
        o.attr.mtime = now;
        o.attr.ctime = now;
        if src_dir {
            o.attr.nlink -= 1;
        }
        let n = self.node_mut(ndir)?;
        n.entries.insert(nname.to_vec(), src);
        u.inserted.push((ndir, nname.to_vec()));
        n.attr.mtime = now;
        n.attr.ctime = now;
        if src_dir {
            n.attr.nlink += 1;
        }
        let s = self.node_mut(src)?;
        s.attr.ctime = now;
        if s.parent == odir && s.name == oname || src_dir {
            (s.parent, s.name) = (ndir, nname.to_vec());
        }
        ops.push(Op::Unlink {
            dir: odir,
            name: oname.to_vec(),
        });
        ops.push(Op::Link {
            dir: ndir,
            name: nname.to_vec(),
            ino: src,
        });
        ops.push(self.put(odir));
        if ndir != odir {
            ops.push(self.put(ndir));
        }
        ops.push(self.put(src));
        let dst_logged = dst.is_some_and(|d| !self.pending.contains_key(&d));
        self.commit(&ops, u).await?;
        if let Some(d) = dst {
            self.pending_unlinked(d, ndir, nname);
        }
        self.pending_unlinked(src, odir, oname);
        self.pending_linked(src, ndir, nname);
        if src_durable {
            self.dirty.remove(&src);
        }
        if let Some(ino) = remove_content {
            self.remove_object(ino, dst_logged).await?;
        }
        self.event(EventKind::Delete, opath, src_dir);
        self.event(EventKind::Create, npath, src_dir);
        Ok(())
    }

    pub async fn setattr(&mut self, ino: Ino, set: SetAttr) -> R<Attr> {
        match self.set_attr(ino, set).await {
            Err(Errno::ENOSPC) if self.made_room().await => self.set_attr(ino, set).await,
            r => r,
        }
    }

    async fn set_attr(&mut self, ino: Ino, set: SetAttr) -> R<Attr> {
        let n = self.node(ino)?;
        let (kind, old_size) = (n.attr.kind, n.attr.size);
        if let Some(size) = set.size {
            match kind {
                Kind::File => {}
                Kind::Dir => return Err(Errno::EISDIR),
                _ => return Err(Errno::EINVAL),
            }
            if self.nodes[&ino].packed.is_some() {
                self.unpack(ino).await?;
            }
            let inline = self.nodes[&ino].inline.is_some();
            if inline
                && (size > INLINE_MAX
                    || self.inline_bytes + size.saturating_sub(old_size) > self.inline_budget)
            {
                self.spill(ino).await?;
            }
            if self.nodes[&ino].inline.is_none() && size >= old_size {
                // Clear any stale tail before growing (zeros must read back). A shrink cuts the
                // object only once logged: a failed setattr keeps every byte.
                self.content.truncate(ino, old_size).await?;
            }
        }
        // After a spill: the node stays spilled (and dirty) if the log append fails.
        let mut u = Undo::default();
        self.save(&mut u, ino);
        u.dirty.push((ino, self.dirty.contains(&ino)));
        if set.size.is_some() {
            if let Some(d) = &self.nodes[&ino].inline {
                u.inline = Some((ino, d.clone()));
                u.inline_bytes = Some(self.inline_bytes);
            }
        }
        let now = self.now();
        let n = self.nodes.get_mut(&ino).ok_or(Errno::ENOENT)?;
        let a = &mut n.attr;
        if let Some(p) = set.perm {
            a.perm = p & 0o7777;
        }
        if let Some(u) = set.uid {
            a.uid = u;
        }
        if let Some(g) = set.gid {
            a.gid = g;
        }
        if let Some(size) = set.size {
            if size != a.size {
                a.mtime = now;
            }
            a.size = size;
            if let Some(d) = n.inline.as_mut() {
                let old = d.len() as u64;
                d.resize(size as usize, 0);
                self.inline_bytes = self.inline_bytes + size - old;
            }
        }
        let a = &mut n.attr;
        let pick = |t: TimeSet| match t {
            TimeSet::Now => now,
            TimeSet::At(t) => t,
        };
        if let Some(t) = set.atime {
            a.atime = pick(t);
        }
        if let Some(t) = set.mtime {
            a.mtime = pick(t);
        }
        a.ctime = now;
        let attr = *a;
        let shrink_object = n.inline.is_none() && set.size.is_some_and(|s| s < old_size);
        self.dirty.remove(&ino);
        let op = self.put(ino);
        self.commit(&[op], u).await?;
        if set.size == Some(0) && attr.kind == Kind::File {
            self.truncated.insert(ino);
        }
        if shrink_object {
            self.content.truncate(ino, attr.size).await?;
        }
        // A mode or an owner too (inotify's IN_ATTRIB; node's fs.watch reports it as a change): host processes
        // drop what they cached of the file by its event (a chmod +x in the guest, then the host's spawn of it).
        // Not atime alone.
        if set.size.is_some()
            || set.mtime.is_some()
            || set.perm.is_some()
            || set.uid.is_some()
            || set.gid.is_some()
        {
            let path = self.primary_path(ino);
            self.event(EventKind::Modify, path, attr.kind == Kind::Dir);
        }
        Ok(attr)
    }

    /// One `(directory, name)` link of `ino` (the most recent), for path-less operations
    /// such as 9P `Tremove`. `None` for the root and unlinked inodes.
    pub fn primary_link(&self, ino: Ino) -> Option<(Ino, Vec<u8>)> {
        let n = self.nodes.get(&ino)?;
        (ino != ROOT_INO && n.attr.nlink > 0).then(|| (n.parent, n.name.clone()))
    }

    fn primary_path(&self, ino: Ino) -> Vec<u8> {
        if ino == ROOT_INO {
            return self.opts.mount_point.clone();
        }
        let n = &self.nodes[&ino];
        self.entry_path(n.parent, &n.name)
    }

    /// Reads up to `buf.len()` bytes at `offset`; returns the count (0 at end of file).
    pub async fn read(&mut self, ino: Ino, offset: u64, buf: &mut [u8]) -> R<usize> {
        let a = self.node(ino)?.attr;
        match a.kind {
            Kind::File => {}
            Kind::Dir => return Err(Errno::EISDIR),
            _ => return Err(Errno::EINVAL),
        }
        if offset >= a.size {
            return Ok(0);
        }
        let n = ((a.size - offset) as usize).min(buf.len());
        if let Some(d) = &self.nodes[&ino].inline {
            buf[..n].copy_from_slice(&d[offset as usize..offset as usize + n]);
            return Ok(n);
        }
        let got = match self.nodes[&ino].packed {
            Some(e) => {
                self.content
                    .pack_read(e.pack, e.off + offset, &mut buf[..n])
                    .await?
            }
            None => self.content.read(ino, offset, &mut buf[..n]).await?,
        }
        .min(n);
        buf[got..n].fill(0);
        Ok(n)
    }

    /// Writes `data` at `offset`, extending the file as needed.
    pub async fn write(&mut self, ino: Ino, offset: u64, data: &[u8]) -> R<usize> {
        match self.write_bytes(ino, offset, data).await {
            Err(Errno::ENOSPC) if self.made_room().await => {
                self.write_bytes(ino, offset, data).await
            }
            r => r,
        }
    }

    async fn write_bytes(&mut self, ino: Ino, offset: u64, data: &[u8]) -> R<usize> {
        let a = self.node(ino)?.attr;
        match a.kind {
            Kind::File => {}
            Kind::Dir => return Err(Errno::EISDIR),
            _ => return Err(Errno::EINVAL),
        }
        let end = offset.checked_add(data.len() as u64).ok_or(Errno::EFBIG)?;
        if self.nodes[&ino].inline.is_some() {
            let growth = end.saturating_sub(a.size);
            if end <= INLINE_MAX && self.inline_bytes + growth <= self.inline_budget {
                let now = self.now();
                let n = self.node_mut(ino)?;
                let d = n.inline.as_mut().expect("inline");
                if (d.len() as u64) < end {
                    d.resize(end as usize, 0);
                }
                d[offset as usize..end as usize].copy_from_slice(data);
                n.attr.size = d.len() as u64;
                n.attr.mtime = now;
                n.attr.ctime = now;
                self.inline_bytes += growth;
                self.dirty.insert(ino);
                let path = self.primary_path(ino);
                self.event(EventKind::Modify, path, false);
                return Ok(data.len());
            }
            self.spill(ino).await?;
        }
        if self.nodes[&ino].packed.is_some() {
            self.unpack(ino).await?;
        }
        if offset > a.size {
            // The gap must read as zeros even if the object holds stale bytes there.
            self.content.truncate(ino, a.size).await?;
        }
        self.content.write(ino, offset, data).await?;
        let now = self.now();
        let n = self.node_mut(ino)?;
        n.attr.size = n.attr.size.max(end);
        n.attr.mtime = now;
        n.attr.ctime = now;
        self.dirty.insert(ino);
        let path = self.primary_path(ino);
        self.event(EventKind::Modify, path, false);
        Ok(data.len())
    }

    /// Moves an inline file's contents to the content store. The node is logged as
    /// non-inline at the next sync; a crash before that keeps the inline version and the
    /// object is collected on open.
    /// One that cannot be moved (a full store) stays inline, its contents as they were.
    async fn spill(&mut self, ino: Ino) -> R<()> {
        let data = self.node_mut(ino)?.inline.take().unwrap_or_default();
        let moved = match self.content.create(ino).await {
            Ok(()) if data.is_empty() => Ok(()),
            Ok(()) => match self.content.write(ino, 0, &data).await {
                Ok(()) => Ok(()),
                Err(e) => {
                    let _ = self.content.remove(ino).await;
                    Err(e)
                }
            },
            Err(e) => Err(e),
        };
        if let Err(e) = moved {
            self.node_mut(ino)?.inline = Some(data);
            return Err(e.into());
        }
        self.inline_bytes -= data.len() as u64;
        self.dirty.insert(ino);
        Ok(())
    }

    /// Makes `ino`'s data and attributes durable.
    pub async fn fsync(&mut self, ino: Ino) -> R<()> {
        // A new file not logged yet, or a directory's (their links; their bytes too, as they are):
        // logged now.
        let new: Vec<Ino> = if self.node(ino)?.attr.kind == Kind::Dir {
            self.pending
                .iter()
                .filter(|(_, p)| p.links.iter().any(|&(d, _)| d == ino))
                .map(|(&i, _)| i)
                .collect()
        } else {
            self.pending
                .contains_key(&ino)
                .then_some(ino)
                .into_iter()
                .collect()
        };
        self.materialize(&new).await?;
        if self.dirty.contains(&ino) {
            self.make_durable(ino).await?;
        }
        self.flush_log().await
    }

    /// The object of `ino`, a file whose removal was just logged (`logged`; else a new file whose
    /// creation never was): removed once that record is flushed ([`Workspace::doomed`]), or now.
    async fn remove_object(&mut self, ino: Ino, logged: bool) -> R<()> {
        if logged {
            self.doomed.push(ino);
            return Ok(());
        }
        Ok(self.content.remove(ino).await?)
    }

    /// After an ENOSPC: whether room was made, by removing the objects of the files whose removal
    /// waits for the log's flush (the log flushed first), for what found none to be tried again.
    async fn made_room(&mut self) -> bool {
        !self.doomed.is_empty() && self.flush_log().await.is_ok()
    }

    /// Flushes the log, then removes the objects of the files whose removal it now holds durably
    /// ([`Workspace::doomed`]). One that cannot be removed is an orphan, which the next open collects.
    async fn flush_log(&mut self) -> R<()> {
        self.log.flush().await?;
        for ino in std::mem::take(&mut self.doomed) {
            let _ = self.content.remove(ino).await;
        }
        Ok(())
    }

    /// A dirty `ino`'s bytes made durable (its object, or its pack), then its node logged (the log
    /// not flushed); still dirty if this fails, for a later fsync or sync.
    async fn make_durable(&mut self, ino: Ino) -> R<()> {
        if self.pending.contains_key(&ino) {
            return self.materialize(&[ino]).await;
        }
        self.flush_bytes(ino).await?;
        self.log.append(&[self.put(ino)]).await?;
        self.dirty.remove(&ino);
        Ok(())
    }

    /// [`Workspace::make_durable`] of `inos`, their nodes logged in one record; those whose bytes
    /// could not be made durable stay dirty.
    async fn make_durable_all(&mut self, inos: &[Ino]) -> R<()> {
        let mut done = Vec::new();
        for &ino in inos {
            if self.flush_bytes(ino).await.is_ok() {
                done.push(ino);
            }
        }
        if done.is_empty() {
            return Ok(());
        }
        let puts: Vec<Op> = done.iter().map(|&i| self.put(i)).collect();
        self.log.append(&puts).await?;
        for ino in done {
            self.dirty.remove(&ino);
        }
        Ok(())
    }

    /// A file's bytes made durable: its object, or its pack (an inline file's are in its node).
    async fn flush_bytes(&mut self, ino: Ino) -> R<()> {
        let n = &self.nodes[&ino];
        let flushed = match (&n.inline, n.packed) {
            (None, None) if n.attr.kind == Kind::File => self.content.flush(ino).await,
            (None, Some(e)) if self.pack_dirty.contains(&e.pack) => {
                self.content.pack_flush(e.pack).await.inspect(|_| {
                    self.pack_dirty.remove(&e.pack);
                })
            }
            _ => Ok(()),
        };
        Ok(flushed?)
    }

    /// Makes everything durable, compacting the log when it has grown.
    pub async fn sync(&mut self) -> R<()> {
        self.sync_files(Scope::All).await
    }

    /// [`Workspace::sync`] but for the files open now, which stay dirty for a later sync (at its
    /// close a file goes into a pack, or a store holding a new file's bytes back makes its object:
    /// flushing it now would make that object first): the FS Worker's sync shortly after a burst
    /// of changes, so that a page gone at once (a crash, a killed browser) leaves the files
    /// written and closed just before it as they were. Of the new files not logged yet, the closed
    /// ones are logged ([`Workspace::materialize`]).
    pub async fn sync_closed(&mut self) -> R<()> {
        self.sync_files(Scope::Closed).await
    }

    async fn sync_files(&mut self, scope: Scope) -> R<()> {
        let closed = scope == Scope::Closed;
        // New files whose creation is not logged: the closed ones, at the periodic sync the ones
        // open for a while too, at a sync all; each with its bytes ([`Workspace::materialize`]).
        let now = (scope == Scope::Periodic && !self.pending.is_empty()).then(|| self.now());
        let new: Vec<Ino> = self
            .pending
            .iter()
            .filter(|&(i, p)| {
                !p.links.is_empty()
                    && (scope == Scope::All
                        || self.nodes.get(i).is_some_and(|n| n.pins == 0)
                        || now.is_some_and(|t| t.sec - p.since.sec >= PENDING_OPEN_SECS))
            })
            .map(|(&i, _)| i)
            .collect();
        let new_failed = self.materialize(&new).await.err();
        // (truncated without an open: no close follows; the sync logs it)
        let nodes = &self.nodes;
        self.truncated
            .retain(|i| nodes.get(i).is_some_and(|n| n.pins > 0));
        let dirty: Vec<Ino> = if closed {
            let (open, shut): (BTreeSet<Ino>, BTreeSet<Ino>) = std::mem::take(&mut self.dirty)
                .into_iter()
                .partition(|i| nodes.get(i).is_some_and(|n| n.pins > 0));
            self.dirty = open;
            shut.into_iter().collect()
        } else {
            std::mem::take(&mut self.dirty).into_iter().collect()
        };
        // Packs first: the records point into them. A file whose contents cannot be made durable
        // (on a full origin, an object that could not be made) stays dirty, and so do those with
        // objects after it, not tried: the next sync logs them. The others' records are logged all
        // the same, and the log is flushed (with what was logged since the last sync: on a full
        // origin a sync failed there, and none of it was durable).
        let mut failed = None;
        for p in self.pack_dirty.clone() {
            if let Err(e) = self.content.pack_flush(p).await {
                failed = Some(e);
                break;
            }
            self.pack_dirty.remove(&p);
        }
        let packs = failed.is_none();
        let (mut ops, mut kept) = (Vec::new(), Vec::new());
        for &ino in &dirty {
            let Some(n) = self.nodes.get(&ino) else {
                continue;
            };
            // (a new file not logged yet: by materialize, above, when it is due)
            if self.pending.contains_key(&ino) {
                kept.push(ino);
                continue;
            }
            let durable = if n.inline.is_some() || n.attr.kind != Kind::File {
                true
            } else if n.packed.is_some() {
                packs
            } else if failed.is_none() {
                match self.content.flush(ino).await {
                    Ok(()) => true,
                    Err(e) => {
                        failed = Some(e);
                        false
                    }
                }
            } else {
                false
            };
            if durable {
                ops.push(self.put(ino));
            } else {
                kept.push(ino);
            }
        }
        let logged = if ops.is_empty() {
            Ok(())
        } else {
            self.log.append(&ops).await
        };
        if let Err(e) = logged {
            self.log_full |= matches!(e, crate::Error::NoSpace(_));
            self.dirty
                .extend(dirty.into_iter().filter(|i| self.nodes.contains_key(i)));
            let _ = self.flush_log().await;
            return Err(e.into());
        }
        if !ops.is_empty() {
            self.log_full = false;
        }
        self.dirty.extend(kept);
        if let Some(e) = failed {
            let _ = self.flush_log().await;
            return Err(e.into());
        }
        if let Some(e) = new_failed {
            let _ = self.flush_log().await;
            return Err(e);
        }
        // Durable first: a compaction (into the other file) that fails, as on a full origin where
        // that file has no room (WebKit), leaves them logged, and is tried again later.
        self.flush_log().await?;
        if self.log.wants_compaction() || self.log.shrunk(self.nodes.len()) {
            let snap = self.log_snapshot();
            if self.log.compact(&snap).await.is_err() {
                self.log.defer_compaction();
            }
        }
        // Logged: the objects of files packed since go (a failure: the next open's orphan pass).
        for ino in std::mem::take(&mut self.stale) {
            if self.nodes.get(&ino).is_none_or(|n| n.packed.is_some()) {
                let _ = self.content.remove(ino).await;
            }
        }
        if std::mem::take(&mut self.pack_gone) {
            self.remove_dead_packs().await;
            self.pack_check = true;
            self.pack_churn = true;
        }
        Ok(())
    }

    /// [`Workspace::sync`] as the FS Worker makes it every second, then a step of a pack's
    /// compaction ([`Workspace::compact_step`]) when one is going on or may be due, unless that
    /// sync saw a packed file go: a guest's `rm -rf` may be removing the files a step would move.
    /// Not at a close or a page's hide, whose sync no later one follows to log the step.
    pub async fn periodic_sync(&mut self) -> R<()> {
        self.sync_files(Scope::Periodic).await?;
        if !std::mem::take(&mut self.pack_churn) && (self.pack_check || self.compacting.is_some()) {
            self.pack_check = false;
            self.compact_step().await;
        }
        Ok(())
    }

    /// A step of a pack's compaction, after a periodic sync ([`Workspace::periodic_sync`];
    /// docs/design/workspace-packs.md §2.1).
    /// A pack whose garbage (its length in storage past its header and its files' extents) is more
    /// than its files take, and at least a sixteenth of [`PACK_SIZE`], has its files moved into
    /// the pack appended to, a sixteenth of [`PACK_SIZE`] at most at each sync, one file at least
    /// (a 9P request waited 50 ms at most for a step of 4 MiB in Linux WebKit and Firefox, 81 in
    /// Chromium; 74, 215 and 757 ms for 32 MiB at once). The pack appended to itself is sealed
    /// first, its files going into a new one. A moved file is dirty: the next sync logs it, its new
    /// pack flushed first. The pack goes once none is left in it, at the sync after the one that
    /// logged the last of them ([`Workspace::remove_dead_packs`]); until then the log has them
    /// where they were. Skipped while the origin has no room for the step's extents (twice their
    /// size, or more where their pack passes a power of two: WebKit charges a sync access handle's
    /// file the next one above its last byte), and for the rest of the session after a move that
    /// failed. Until the pack appended to kept its garbage while a file was left in it, at
    /// an open too: after a guest's `rm -rf` of nuxt's `node_modules`, 62.5 MiB of packs, the
    /// last files another project's (11.7 now).
    async fn compact_step(&mut self) {
        if self.compact_off || self.log.version() != V2 || !self.content.has_packs() {
            self.compacting = None;
            return;
        }
        let mut live: BTreeMap<u32, Vec<(Ino, Extent)>> = BTreeMap::new();
        for n in self.nodes.values() {
            if let Some(e) = n.packed {
                live.entry(e.pack).or_default().push((n.attr.ino, e));
            }
        }
        let taken = |v: &[(Ino, Extent)]| {
            v.iter()
                .map(|(_, e)| (EXTENT_HEADER + e.len as u64).next_multiple_of(8))
                .sum::<u64>()
        };
        let n = match self.compacting.filter(|n| live.contains_key(n)) {
            Some(n) => n,
            None => {
                let mut best: Option<(u32, u64)> = None;
                for (&n, v) in &live {
                    let Ok(len) = self.content.pack_len(n).await else {
                        continue;
                    };
                    let len = match self.pack {
                        Some((p, at)) if p == n => len.max(at),
                        _ => len,
                    };
                    let used = taken(v);
                    let garbage = len.saturating_sub(PACK_HEADER + used);
                    if garbage > used
                        && garbage >= self.pack_size / 16
                        && best.is_none_or(|(_, g)| garbage > g)
                    {
                        best = Some((n, garbage));
                    }
                }
                let Some((n, _)) = best else {
                    self.compacting = None;
                    return;
                };
                n
            }
        };
        let mut files = live.remove(&n).expect("a pack with files");
        files.sort_unstable_by_key(|(_, e)| e.off);
        let (mut step, mut bytes) = (Vec::new(), 0u64);
        for &(ino, e) in &files {
            if !step.is_empty() && bytes + e.len as u64 > self.pack_size / 16 {
                break;
            }
            bytes += e.len as u64;
            step.push((ino, e));
        }
        // Room: twice the step, or what the pack it goes into costs more when it passes a power of
        // two (WebKit charges a sync access handle's file the next one above its last byte).
        let at = match self.pack {
            Some((p, at)) if p != n => at,
            _ => 0,
        };
        let end = (at + bytes).min(self.pack_size);
        let need = (2 * bytes).max(end.next_power_of_two() - at.max(1).next_power_of_two());
        if !self.content.room_for(need).await {
            self.compacting = None;
            return;
        }
        if self.pack.is_some_and(|(p, _)| p == n) {
            self.pack = None;
        }
        self.compacting = Some(n);
        let last = step.len() == files.len();
        for (ino, e) in step {
            match self.move_extent(ino, e).await {
                Ok(to) => {
                    self.node_mut(ino).expect("a node with files").packed = Some(to);
                    self.dirty.insert(ino);
                }
                Err(_) => {
                    self.compact_off = true;
                    self.compacting = None;
                    return;
                }
            }
        }
        if last {
            self.compacting = None;
            self.pack_gone = true;
        }
    }

    /// A step of moving the small files that have objects of their own into packs, where packs are
    /// on: a store written while they were off (Chromium's before 0.5) reads every such file through
    /// an OPFS handle of its own, about 1 ms each in Chromium against a pack's few µs. Up to
    /// `max_files` of them, and `max_bytes` of their contents (one file at least), siblings
    /// together (a directory read in order reads its pack in order). Only closed files without
    /// changes to log (an open one goes at its close, a dirty one at a later step). Each is a
    /// [`Workspace::pack_file`]: logged at the next sync, its object removed after that. How many
    /// went; 0 once none is left (or the origin has no room, or a move failed: not again in this
    /// session).
    pub async fn migrate_step(&mut self, max_files: usize, max_bytes: u64) -> R<usize> {
        if !self.packing() {
            return Ok(0);
        }
        let movable = |n: &Node| {
            n.attr.kind == Kind::File
                && n.inline.is_none()
                && n.packed.is_none()
                && n.pins == 0
                && n.attr.nlink > 0
                && (1..=PACK_MAX).contains(&n.attr.size)
        };
        if self.migrating.is_none() {
            let mut todo: Vec<(Ino, &[u8], Ino)> = self
                .nodes
                .values()
                .filter(|n| movable(n))
                .map(|n| (n.parent, n.name.as_slice(), n.attr.ino))
                .collect();
            todo.sort_unstable();
            self.migrating = Some(todo.into_iter().rev().map(|(_, _, ino)| ino).collect());
        }
        // Room for the step's extents, their objects going only after the next sync.
        if !self
            .content
            .room_for(max_bytes.max(PACK_MAX).saturating_mul(2))
            .await
        {
            return Ok(0);
        }
        let (mut moved, mut bytes) = (0, 0u64);
        while moved < max_files {
            let Some(&ino) = self.migrating.as_ref().and_then(|v| v.last()) else {
                break;
            };
            let size = match self.nodes.get(&ino) {
                Some(n)
                    if movable(n) && !self.dirty.contains(&ino) && !self.stale.contains(&ino) =>
                {
                    n.attr.size
                }
                _ => {
                    self.migrating.as_mut().expect("listed").pop();
                    continue;
                }
            };
            if moved > 0 && bytes + size > max_bytes {
                break;
            }
            self.migrating.as_mut().expect("listed").pop();
            if let Err(e) = self.pack_file(ino).await {
                self.migrating = Some(Vec::new());
                return Err(e);
            }
            moved += 1;
            bytes += size;
        }
        Ok(moved)
    }

    /// `ino`'s extent `e` appended to the pack appended to (or a new one): where it is now.
    async fn move_extent(&mut self, ino: Ino, e: Extent) -> R<Extent> {
        let mut data = vec![0u8; e.len as usize];
        let got = self.content.pack_read(e.pack, e.off, &mut data).await?;
        let k = got.min(data.len());
        data[k..].fill(0);
        self.append_extent(ino, &data).await
    }

    /// Once a sync has logged that packed files went: the packs no file points into go, the one
    /// appended to too (the next file packed starts a new one). Until then a pack kept the bytes
    /// of every file deleted from it until the next open (148 MiB after a guest's `rm -rf`
    /// of nuxt's `node_modules`, against 31 MiB of log without packs). One that cannot be
    /// removed now is tried again at the next sync.
    async fn remove_dead_packs(&mut self) {
        let live: BTreeSet<u32> = self
            .nodes
            .values()
            .filter_map(|n| n.packed.map(|e| e.pack))
            .collect();
        let Ok(packs) = self.content.pack_list().await else {
            self.pack_gone = true;
            return;
        };
        for n in packs.into_iter().filter(|n| !live.contains(n)) {
            if self.pack.is_some_and(|(p, _)| p == n) {
                self.pack = None;
            }
            self.pack_dirty.remove(&n);
            if self.content.pack_remove(n).await.is_err() {
                self.pack_gone = true;
            }
        }
    }

    /// [`Workspace::snapshot_ops`] as version 1 has them: a packed file as one with an object
    /// (a workspace dump carries every such file's bytes, packed or not).
    pub(crate) fn snapshot_ops_v1(&self) -> Vec<Op> {
        snapshot(&self.nodes)
            .into_iter()
            .map(|op| match op {
                Op::Put(mut n) => {
                    n.packed = None;
                    Op::Put(n)
                }
                op => op,
            })
            .collect()
    }

    /// Whether closed small files go into packs: asked for, the store keeps packs, and the
    /// workspace has version 2's files.
    fn packing(&self) -> bool {
        self.opts.packs == PackMode::On
            && self.content.has_packs()
            && (self.alt.is_some() || self.log.version() == V2)
    }

    /// Puts `ino`'s contents (closed, up to [`PACK_MAX`]) into the pack appended to, the store
    /// going to version 2 first if it is not there yet; its object goes. Logged at the next
    /// sync, as any write.
    async fn pack_file(&mut self, ino: Ino) -> R<()> {
        let size = self.nodes[&ino].attr.size as usize;
        let mut data = vec![0u8; size];
        let got = self.content.read(ino, 0, &mut data).await?.min(size);
        data[got..].fill(0);
        self.switch_to_v2().await?;
        let e = self.append_extent(ino, &data).await?;
        self.node_mut(ino)?.packed = Some(e);
        self.dirty.insert(ino);
        // Its object goes once the record that packs it is durable (the next sync): the log may
        // have the file as that object until then. One not made yet goes now.
        if !self.content.drop_unwritten(ino).await.unwrap_or(false) {
            self.stale.insert(ino);
        }
        Ok(())
    }

    /// Appends `ino`'s `data` to the pack appended to, or to a new one when it is full.
    async fn append_extent(&mut self, ino: Ino, data: &[u8]) -> R<Extent> {
        let rec = pack::extent(ino, data);
        let (n, at) = match self.pack {
            Some((n, at)) if at + rec.len() as u64 <= self.pack_size => (n, at),
            _ => {
                let n = self.pack_next;
                self.content.pack_create(n, self.pack_size).await?;
                self.content.pack_write(n, 0, &pack::header(n)).await?;
                self.pack_next = n + 1;
                (n, PACK_HEADER)
            }
        };
        self.content.pack_write(n, at, &rec).await?;
        self.pack = Some((n, at + rec.len() as u64));
        self.pack_dirty.insert(n);
        Ok(Extent {
            pack: n,
            off: at + EXTENT_HEADER,
            len: data.len() as u32,
        })
    }

    async fn flush_pack(&mut self, n: u32) -> R<()> {
        self.content.pack_flush(n).await?;
        self.pack_dirty.remove(&n);
        Ok(())
    }

    /// A packed file about to change gets an object of its own again, with its contents; its
    /// extent is left behind (garbage: its pack goes at the next sync once no file is left in it,
    /// [`Workspace::remove_dead_packs`], else it is compacted at an open).
    async fn unpack(&mut self, ino: Ino) -> R<()> {
        let Some(e) = self.nodes[&ino].packed else {
            return Ok(());
        };
        // Its object not removed yet: the same bytes.
        if self.stale.remove(&ino) {
            self.node_mut(ino)?.packed = None;
            self.dirty.insert(ino);
            self.pack_gone = true;
            return Ok(());
        }
        let mut data = vec![0u8; e.len as usize];
        let got = self
            .content
            .pack_read(e.pack, e.off, &mut data)
            .await?
            .min(data.len());
        data[got..].fill(0);
        self.content.create(ino).await?;
        if !data.is_empty() {
            if let Err(err) = self.content.write(ino, 0, &data).await {
                let _ = self.content.remove(ino).await;
                return Err(err.into());
            }
        }
        self.node_mut(ino)?.packed = None;
        self.dirty.insert(ino);
        self.pack_gone = true;
        Ok(())
    }

    /// Takes the store to version 2 (docs/design/workspace-packs.md §3): everything synced, its
    /// snapshot as version 2's log, flushed; then the guard into version 1's files, the inactive
    /// one first (a crash after it leaves the store at version 2, with that snapshot); only then
    /// does anything go to version 2. A failure before the first guard is whole leaves the store
    /// at version 1, as it was.
    async fn switch_to_v2(&mut self) -> R<()> {
        if self.log.version() == V2 {
            return Ok(());
        }
        self.sync().await?;
        let Some(mut v2) = self.alt.take() else {
            return Err(Errno::EIO);
        };
        let snap = self.log_snapshot();
        let created = match LogPair::init(&mut v2, V2, FEATURE_PACKS, &snap).await {
            Ok(len) => len,
            Err(e) => {
                self.alt = Some(v2);
                return Err(e.into());
            }
        };
        let active = self.log.active();
        let g = guard();
        for i in [1 - active, active] {
            let f = &mut self.log.files_mut()[i];
            let written = async {
                f.truncate(0).await?;
                f.write_at(0, &g).await?;
                f.flush().await
            }
            .await;
            if let Err(e) = written {
                if i != active {
                    // No guard yet: version 1 as it was; version 2's files go at the next open.
                    self.alt = Some(v2);
                    return Err(e.into());
                }
                // The inactive file holds the guard: the store is at version 2 from here on.
                break;
            }
        }
        let v1 = std::mem::replace(
            &mut self.log,
            LogPair::created(v2, V2, FEATURE_PACKS, created, &snap),
        );
        self.alt = Some(v1.into_files());
        Ok(())
    }

    /// [`PackMode::Unpack`] at open: every packed file gets an object of its own again, all
    /// synced; then the store goes back to version 1: version 1's files get its snapshot, the
    /// first one first (the second still holds the guard until then, which keeps it at version
    /// 2 if a crash comes in between), and version 2's files and the packs go.
    async fn unpack_all(&mut self) -> R<()> {
        let packed: Vec<Ino> = self
            .nodes
            .values()
            .filter(|n| n.packed.is_some())
            .map(|n| n.attr.ino)
            .collect();
        for ino in packed {
            self.unpack(ino).await?;
            self.content.flush(ino).await?;
        }
        self.sync().await?;
        let mut v1 = self.alt.take().ok_or(Errno::EIO)?;
        let snap = self.log_snapshot();
        let created = match LogPair::init(&mut v1, super::log::V1, 0, &snap).await {
            Ok(len) => len,
            Err(e) => {
                self.alt = Some(v1);
                return Err(e.into());
            }
        };
        let v2 = std::mem::replace(
            &mut self.log,
            LogPair::created(v1, super::log::V1, 0, created, &snap),
        );
        let mut v2 = v2.into_files();
        for f in v2.iter_mut() {
            f.truncate(0).await?;
            f.flush().await?;
        }
        self.alt = Some(v2);
        for n in self.content.pack_list().await? {
            self.content.pack_remove(n).await?;
        }
        self.pack = None;
        self.pack_next = 1;
        self.pack_dirty.clear();
        Ok(())
    }

    /// At open, at version 2: packs no file points into go; one less than half used by files
    /// has their contents appended to the pack appended to (or a new one), logged, and then
    /// goes. Appends continue in the last pack that has files, past its last one; that one, if
    /// mostly garbage, is compacted by the first syncs ([`Workspace::compact_step`]).
    async fn collect_packs(&mut self) -> R<()> {
        let mut live: BTreeMap<u32, Vec<(Ino, Extent)>> = BTreeMap::new();
        for n in self.nodes.values() {
            if let Some(e) = n.packed {
                live.entry(e.pack).or_default().push((n.attr.ino, e));
            }
        }
        let used = |v: &[(Ino, Extent)]| v.iter().map(|(_, e)| e.len as u64).sum::<u64>();
        let end = |v: &[(Ino, Extent)]| {
            v.iter()
                .map(|(_, e)| (e.off + e.len as u64).next_multiple_of(8))
                .max()
                .unwrap_or(PACK_HEADER)
        };
        let last = live.keys().last().copied();
        if let Some(n) = last {
            self.pack = Some((n, end(&live[&n])));
        }
        let mut gone = Vec::new();
        for n in self.content.pack_list().await? {
            match live.get(&n) {
                None => gone.push(n),
                // (a pack costs its whole size of the quota on WebKit, used or not)
                Some(v) if Some(n) != last && used(v) < self.pack_size / 2 => {
                    let mut moved = Vec::new();
                    for &(ino, e) in v {
                        let mut data = vec![0u8; e.len as usize];
                        let got = self.content.pack_read(n, e.off, &mut data).await?;
                        let k = got.min(data.len());
                        data[k..].fill(0);
                        moved.push((ino, self.append_extent(ino, &data).await?));
                    }
                    for (ino, e) in moved {
                        self.node_mut(ino)?.packed = Some(e);
                        self.dirty.insert(ino);
                    }
                    gone.push(n);
                }
                Some(_) => {}
            }
        }
        if !gone.is_empty() {
            self.sync().await?;
            for n in gone {
                self.content.pack_remove(n).await?;
            }
        }
        Ok(())
    }

    /// The store's format: 1, or 2 with packs (docs/design/workspace-packs.md).
    pub fn store_version(&self) -> u32 {
        self.log.version()
    }

    /// Whether it opened from version 2's log with version 1's guard unreadable (written again).
    pub fn recovered(&self) -> bool {
        self.recovered
    }

    /// Whether it opened without a log: a new store (an empty root), nothing written to it before.
    pub fn fresh(&self) -> bool {
        self.fresh
    }

    /// What the log's writes failed with (an OPFS error's `"<name>: <message>"`, not ENOSPC) for
    /// the changes refused with EIO since the last call, each text once.
    pub fn take_log_failures(&mut self) -> Vec<String> {
        std::mem::take(&mut self.log_failures)
    }

    /// The content store, version 1's log files, version 2's (when opened with
    /// [`Workspace::open_v2`]) and the options.
    #[allow(clippy::type_complexity)]
    pub fn into_parts_v2(self) -> (C, [L; 2], Option<[L; 2]>, WorkspaceOptions) {
        let v2 = self.log.version() == V2;
        let active = self.log.into_files();
        match (v2, self.alt) {
            (true, Some(v1)) => (self.content, v1, Some(active), self.opts),
            (_, alt) => (self.content, active, alt, self.opts),
        }
    }

    /// Whether `ino` has changes the next sync logs.
    #[cfg(test)]
    pub(crate) fn is_dirty(&self, ino: Ino) -> bool {
        self.dirty.contains(&ino)
    }

    /// What [`Workspace::into_parts_v2`] would give, the workspace going on.
    #[cfg(test)]
    pub(crate) fn parts_clone(&self) -> (C, [L; 2], Option<[L; 2]>)
    where
        C: Clone,
        L: Clone,
    {
        let active = self.log.files().clone();
        match (self.log.version() == V2, &self.alt) {
            (true, Some(v1)) => (self.content.clone(), v1.clone(), Some(active)),
            (_, alt) => (self.content.clone(), active, alt.clone()),
        }
    }

    /// What [`Workspace::into_parts_v2`] would give for a store at version 2, the workspace going
    /// on: its content store, version 1's log files and version 2's.
    #[cfg(test)]
    pub(crate) fn store_clone(&self) -> (C, [L; 2], [L; 2])
    where
        C: Clone,
        L: Clone,
    {
        assert_eq!(self.log.version(), V2);
        let v1 = self.alt.clone().expect("version 1's files");
        (self.content.clone(), v1, self.log.files().clone())
    }

    /// Regular files whose contents live in the content store: `(inode, size)`, by inode. With
    /// the ones unlinked but still open, which a restored 9P session may go on reading.
    pub(crate) fn external_files(&self) -> Vec<(Ino, u64)> {
        let mut v: Vec<(Ino, u64)> = self
            .nodes
            .values()
            .filter(|n| {
                n.attr.kind == Kind::File && n.inline.is_none() && (n.attr.nlink > 0 || n.pins > 0)
            })
            .map(|n| (n.attr.ino, n.attr.size))
            .collect();
        v.sort_unstable();
        v
    }

    /// Rewrites the metadata log as a single snapshot (also done by [`Workspace::sync`] once
    /// the log has grown past 4 MiB and its snapshot size).
    pub async fn compact(&mut self) -> R<()> {
        self.sync().await?;
        let snap = self.log_snapshot();
        self.log.compact(&snap).await?;
        Ok(())
    }

    pub fn getxattr(&self, ino: Ino, name: &[u8]) -> R<Vec<u8>> {
        self.node(ino)?
            .xattrs
            .get(name)
            .cloned()
            .ok_or(Errno::ENODATA)
    }

    pub fn listxattr(&self, ino: Ino) -> R<Vec<Vec<u8>>> {
        Ok(self.node(ino)?.xattrs.keys().cloned().collect())
    }

    pub async fn setxattr(
        &mut self,
        ino: Ino,
        name: &[u8],
        value: &[u8],
        flags: XattrFlags,
    ) -> R<()> {
        if name.is_empty() || name.len() > NAME_MAX {
            return Err(Errno::ERANGE);
        }
        if value.len() > XATTR_VALUE_MAX {
            return Err(Errno::ENOSPC);
        }
        let exists = self.node(ino)?.xattrs.contains_key(name);
        if flags.create && exists {
            return Err(Errno::EEXIST);
        }
        if flags.replace && !exists {
            return Err(Errno::ENODATA);
        }
        let now = self.now();
        let mut u = Undo::default();
        self.save(&mut u, ino);
        let n = self.node_mut(ino)?;
        let old = n.xattrs.insert(name.to_vec(), value.to_vec());
        u.xattr = Some((ino, name.to_vec(), old));
        n.attr.ctime = now;
        let op = self.put(ino);
        self.commit(&[op], u).await
    }

    pub async fn removexattr(&mut self, ino: Ino, name: &[u8]) -> R<()> {
        let now = self.now();
        let mut u = Undo::default();
        self.save(&mut u, ino);
        let n = self.nodes.get_mut(&ino).ok_or(Errno::ENOENT)?;
        let old = n.xattrs.remove(name).ok_or(Errno::ENODATA)?;
        u.xattr = Some((ino, name.to_vec(), Some(old)));
        n.attr.ctime = now;
        let op = self.put(ino);
        self.commit(&[op], u).await
    }

    pub fn statfs(&self) -> StatFs {
        let used: u64 = self
            .nodes
            .values()
            .map(|n| n.attr.size.div_ceil(4096))
            .sum();
        let blocks = self.opts.capacity_bytes / 4096;
        StatFs {
            block_size: 4096,
            blocks,
            blocks_free: blocks.saturating_sub(used),
            files: self.nodes.len() as u64,
            files_free: u64::from(u32::MAX).saturating_sub(self.nodes.len() as u64),
            name_max: NAME_MAX as u32,
        }
    }

    /// Resolves an absolute guest path (under the mount point) to an inode. Symlinks are
    /// followed (the last component only if `follow`); absolute targets must stay inside the
    /// mount point.
    pub fn resolve(&self, path: &[u8], follow: bool) -> R<Ino> {
        let rel = self.strip_mount(path)?;
        let mut queue: VecDeque<Vec<u8>> = split(rel);
        let mut cur = ROOT_INO;
        let mut links = 0;
        while let Some(c) = queue.pop_front() {
            let d = self.dir(cur)?;
            let next = match c.as_slice() {
                b"." => continue,
                b".." => d.parent,
                name => *d.entries.get(name).ok_or(Errno::ENOENT)?,
            };
            let n = &self.nodes[&next];
            if n.attr.kind == Kind::Symlink && (follow || !queue.is_empty()) {
                links += 1;
                if links > SYMLOOP_MAX {
                    return Err(Errno::ELOOP);
                }
                let mut parts = if n.target.starts_with(b"/") {
                    cur = ROOT_INO;
                    split(self.strip_mount(&n.target)?)
                } else {
                    split(&n.target)
                };
                parts.extend(queue);
                queue = parts;
                continue;
            }
            cur = next;
        }
        self.node(cur)?;
        Ok(cur)
    }

    /// Splits an absolute guest path into its parent directory inode and last component.
    pub fn resolve_parent<'p>(&self, path: &'p [u8]) -> R<(Ino, &'p [u8])> {
        let trimmed = path.strip_suffix(b"/").unwrap_or(path);
        let cut = trimmed
            .iter()
            .rposition(|&b| b == b'/')
            .ok_or(Errno::ENOENT)?;
        let (parent, name) = (&trimmed[..cut.max(1)], &trimmed[cut + 1..]);
        valid_name(name)?;
        Ok((self.resolve(parent, true)?, name))
    }

    fn strip_mount<'p>(&self, path: &'p [u8]) -> R<&'p [u8]> {
        let rest = path
            .strip_prefix(self.opts.mount_point.as_slice())
            .ok_or(Errno::ENOENT)?;
        if !rest.is_empty() && rest[0] != b'/' {
            return Err(Errno::ENOENT);
        }
        Ok(rest)
    }

    /// Takes the workspace apart (to restore a dump over its stores).
    pub fn into_parts(self) -> (C, [L; 2], WorkspaceOptions) {
        (self.content, self.log.into_files(), self.opts)
    }

    pub fn content(&self) -> &C {
        &self.content
    }

    pub fn content_mut(&mut self) -> &mut C {
        &mut self.content
    }

    /// The most bytes of small files kept inline (in memory and the metadata log;
    /// [`INLINE_BUDGET`] by default): new ones past it go to the content store. Files already
    /// inline stay so.
    pub fn set_inline_budget(&mut self, bytes: u64) {
        self.inline_budget = bytes;
    }

    /// Log files, e.g. to simulate a crash in tests.
    pub fn log_files_mut(&mut self) -> &mut [L; 2] {
        self.log.files_mut()
    }
}

fn split(path: &[u8]) -> VecDeque<Vec<u8>> {
    path.split(|&b| b == b'/')
        .filter(|c| !c.is_empty())
        .map(<[u8]>::to_vec)
        .collect()
}

fn apply(nodes: &mut HashMap<Ino, Node>, op: Op) {
    match op {
        Op::Put(n) => {
            let n = *n;
            match nodes.get_mut(&n.attr.ino) {
                Some(old) => {
                    let entries = std::mem::take(&mut old.entries);
                    *old = Node { entries, ..n };
                }
                None => {
                    nodes.insert(n.attr.ino, n);
                }
            }
        }
        Op::Del(ino) => {
            nodes.remove(&ino);
        }
        Op::Link { dir, name, ino } => {
            if let Some(d) = nodes.get_mut(&dir) {
                d.entries.insert(name, ino);
            }
        }
        Op::Unlink { dir, name } => {
            if let Some(d) = nodes.get_mut(&dir) {
                d.entries.remove(&name);
            }
        }
    }
}

fn new_node(ino: Ino, kind: Kind, perm: u32, uid: u32, gid: u32, now: Timespec) -> Node {
    Node {
        attr: Attr {
            ino,
            kind,
            perm: perm & 0o7777,
            uid,
            gid,
            nlink: if kind == Kind::Dir { 2 } else { 1 },
            size: 0,
            rdev: 0,
            atime: now,
            mtime: now,
            ctime: now,
        },
        xattrs: BTreeMap::new(),
        target: Vec::new(),
        entries: BTreeMap::new(),
        parent: 0,
        name: Vec::new(),
        inline: None,
        packed: None,
        pins: 0,
    }
}

/// A node as its `Op::Put` has it: without its directory entries, which are logged as `Link`s
/// (`write_op` never wrote them). A clone of them copied a directory's every entry at each change
/// in it: a create in a directory of 25,000 files took 1.4 ms.
fn logged(n: &Node) -> Node {
    Node {
        attr: n.attr,
        xattrs: n.xattrs.clone(),
        target: n.target.clone(),
        entries: BTreeMap::new(),
        parent: n.parent,
        name: n.name.clone(),
        inline: n.inline.clone(),
        packed: n.packed,
        pins: n.pins,
    }
}

/// Ops recreating every node and entry.
fn snapshot(nodes: &HashMap<Ino, Node>) -> Vec<Op> {
    let mut ops: Vec<Op> = nodes
        .values()
        .map(|n| Op::Put(Box::new(logged(n))))
        .collect();
    for n in nodes.values() {
        for (name, &ino) in &n.entries {
            ops.push(Op::Link {
                dir: n.attr.ino,
                name: name.clone(),
                ino,
            });
        }
    }
    ops
}
