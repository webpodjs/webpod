//! Crash points (docs/design/workspace-fs.md): a new file whole or absent, its creation logged
//! with its bytes once they are durable; a removed file's object removed only once the record of
//! its removal is flushed.

use std::cell::Cell;
use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;

use super::fs::{INLINE_MAX, PENDING_OPEN_SECS};
use super::pack::PACK_MAX;
use super::*;
use crate::testutil::block_on;

thread_local! {
    /// The workspaces' clock (s), moved on by hand ([`later`]).
    static CLOCK: Cell<i64> = const { Cell::new(1_000) };
}

fn now() -> Timespec {
    Timespec {
        sec: CLOCK.with(Cell::get),
        nsec: 0,
    }
}

fn later(secs: i64) {
    CLOCK.with(|c| c.set(c.get() + secs));
}

fn opts(packs: PackMode) -> WorkspaceOptions {
    WorkspaceOptions {
        clock: Box::new(now),
        packs,
        pack_size: 1 << 20,
        ..Default::default()
    }
}

/// A content store whose writes reach storage at a flush (an OPFS object made in the background,
/// a pack's writes), and its removals at once: `stored` is what a state rebuilt from storage has.
/// The flush of `refused`'s object fails as on a full origin; `full` is what
/// [`ContentStore::known_full`] says.
#[derive(Clone)]
struct Staged {
    inner: MemoryContent,
    stored: MemoryContent,
    refused: Rc<Cell<Ino>>,
    full: Rc<Cell<bool>>,
}

impl Default for Staged {
    fn default() -> Self {
        Self {
            inner: MemoryContent::with_packs(),
            stored: MemoryContent::with_packs(),
            refused: Rc::default(),
            full: Rc::default(),
        }
    }
}

impl ContentStore for Staged {
    async fn read(&mut self, ino: Ino, offset: u64, buf: &mut [u8]) -> crate::Result<usize> {
        self.inner.read(ino, offset, buf).await
    }
    async fn write(&mut self, ino: Ino, offset: u64, data: &[u8]) -> crate::Result<()> {
        self.inner.write(ino, offset, data).await
    }
    async fn truncate(&mut self, ino: Ino, size: u64) -> crate::Result<()> {
        self.stored.truncate(ino, size).await?;
        self.inner.truncate(ino, size).await
    }
    async fn remove(&mut self, ino: Ino) -> crate::Result<()> {
        self.stored.remove(ino).await?;
        self.inner.remove(ino).await
    }
    async fn flush(&mut self, ino: Ino) -> crate::Result<()> {
        if ino == self.refused.get() {
            return Err(crate::Error::NoSpace(
                "injected: no room for its object".into(),
            ));
        }
        match self.inner.objects.get(&ino) {
            Some(o) => self.stored.objects.insert(ino, o.clone()),
            None => self.stored.objects.remove(&ino),
        };
        Ok(())
    }
    async fn list(&mut self) -> crate::Result<Vec<Ino>> {
        self.inner.list().await
    }
    fn has_packs(&self) -> bool {
        true
    }
    async fn pack_create(&mut self, n: u32, size: u64) -> crate::Result<()> {
        self.stored.pack_create(n, size).await?;
        self.inner.pack_create(n, size).await
    }
    async fn pack_write(&mut self, n: u32, offset: u64, data: &[u8]) -> crate::Result<()> {
        self.inner.pack_write(n, offset, data).await
    }
    async fn pack_read(&mut self, n: u32, offset: u64, buf: &mut [u8]) -> crate::Result<usize> {
        self.inner.pack_read(n, offset, buf).await
    }
    async fn pack_flush(&mut self, n: u32) -> crate::Result<()> {
        if let Some(p) = self.inner.packs.get(&n) {
            self.stored.packs.insert(n, p.clone());
        }
        Ok(())
    }
    async fn pack_remove(&mut self, n: u32) -> crate::Result<()> {
        self.stored.pack_remove(n).await?;
        self.inner.pack_remove(n).await
    }
    async fn pack_list(&mut self) -> crate::Result<Vec<u32>> {
        self.inner.pack_list().await
    }
    async fn pack_len(&mut self, n: u32) -> crate::Result<u64> {
        self.inner.pack_len(n).await
    }
    fn known_full(&self) -> bool {
        self.full.get()
    }
}

/// A log file whose writes fail for want of space while `full`.
#[derive(Clone, Default)]
struct FullLog {
    inner: MemoryLogFile,
    full: Rc<Cell<bool>>,
}

impl LogFile for FullLog {
    async fn read_all(&mut self) -> crate::Result<Vec<u8>> {
        self.inner.read_all().await
    }
    async fn write_at(&mut self, offset: u64, data: &[u8]) -> crate::Result<()> {
        if self.full.get() {
            return Err(crate::Error::NoSpace("injected: no room".into()));
        }
        self.inner.write_at(offset, data).await
    }
    async fn truncate(&mut self, len: u64) -> crate::Result<()> {
        self.inner.truncate(len).await
    }
    async fn flush(&mut self) -> crate::Result<()> {
        self.inner.flush().await
    }
}

type Ws = Workspace<Staged, MemoryLogFile>;
type Crashed = Workspace<MemoryContent, MemoryLogFile>;

fn open(mode: PackMode) -> Ws {
    block_on(Workspace::open_v2(
        Staged::default(),
        Default::default(),
        Default::default(),
        opts(mode),
    ))
    .unwrap()
}

/// What another FS Worker opens once the page is gone at once: the log's records, every one
/// written (a tab's crash: the OS keeps what was written) or only those flushed (a power loss),
/// and the contents that reached storage.
fn reopen(
    content: Staged,
    v1: [MemoryLogFile; 2],
    v2: Option<[MemoryLogFile; 2]>,
    flushed: bool,
    mode: PackMode,
) -> Crashed {
    let keep = |f: MemoryLogFile| {
        let data = if flushed { f.durable } else { f.data };
        MemoryLogFile {
            data: data.clone(),
            durable: data,
        }
    };
    let v2 = v2.unwrap_or_default().map(keep);
    block_on(Workspace::open_v2(
        content.stored,
        v1.map(keep),
        v2,
        opts(mode),
    ))
    .unwrap()
}

fn crashed(ws: &Ws, flushed: bool, mode: PackMode) -> Crashed {
    let (content, v1, v2) = ws.parts_clone();
    reopen(content, v1, v2, flushed, mode)
}

/// Every regular file by path, with its contents. Every node is reachable, and its link count
/// is that of the entries that lead to it.
fn files(ws: &mut Crashed) -> BTreeMap<String, Vec<u8>> {
    let mut out = BTreeMap::new();
    let mut links: BTreeMap<Ino, u32> = BTreeMap::new();
    let mut seen = BTreeSet::from([ROOT_INO]);
    let mut dirs = vec![(ROOT_INO, String::new())];
    while let Some((dir, path)) = dirs.pop() {
        let mut subdirs = 0;
        for e in ws.readdir(dir).unwrap() {
            let p = format!("{path}/{}", String::from_utf8_lossy(&e.name));
            seen.insert(e.ino);
            match e.kind {
                Kind::Dir => {
                    subdirs += 1;
                    dirs.push((e.ino, p));
                }
                Kind::File => {
                    *links.entry(e.ino).or_default() += 1;
                    let mut buf = vec![0; ws.getattr(e.ino).unwrap().size as usize];
                    let n = block_on(ws.read(e.ino, 0, &mut buf)).unwrap();
                    buf.truncate(n);
                    out.insert(p, buf);
                }
                _ => {}
            }
        }
        assert_eq!(ws.getattr(dir).unwrap().nlink, 2 + subdirs, "{path}/");
    }
    for (ino, n) in links {
        assert_eq!(ws.getattr(ino).unwrap().nlink, n, "inode {ino}'s links");
    }
    assert_eq!(
        ws.statfs().files,
        seen.len() as u64,
        "a node no entry leads to"
    );
    out
}

fn bytes(n: usize, seed: u8) -> Vec<u8> {
    (0..n)
        .map(|i| (i as u8).wrapping_mul(31).wrapping_add(seed))
        .collect()
}

fn mkdir<C: ContentStore, L: LogFile>(ws: &mut Workspace<C, L>, dir: Ino, name: &str) -> Ino {
    block_on(ws.mkdir(dir, name.as_bytes(), 0o755, 0, 0))
        .unwrap()
        .ino
}

/// A new file, open (its fid pins it), with `data`.
fn open_file<C: ContentStore, L: LogFile>(
    ws: &mut Workspace<C, L>,
    dir: Ino,
    name: &str,
    data: &[u8],
) -> Ino {
    let ino = block_on(ws.create(dir, name.as_bytes(), Kind::File, 0o644, 0, 0, 0))
        .unwrap()
        .ino;
    ws.pin(ino).unwrap();
    block_on(ws.write(ino, 0, data)).unwrap();
    ino
}

/// A new file written and closed, as a 9P client does.
fn put<C: ContentStore, L: LogFile>(
    ws: &mut Workspace<C, L>,
    dir: Ino,
    name: &str,
    data: &[u8],
) -> Ino {
    let ino = open_file(ws, dir, name, data);
    block_on(ws.unpin(ino)).unwrap();
    ino
}

fn log_lens<C: ContentStore>(ws: &mut Workspace<C, MemoryLogFile>) -> [usize; 2] {
    ws.log_files_mut().each_ref().map(|f| f.data.len())
}

/// What a crash may leave: every file whole (each contents a file had written in full), and at
/// least the files logged so far (from every record written, and from those flushed).
#[derive(Default)]
struct Model {
    whole: BTreeSet<Vec<u8>>,
    written: BTreeMap<String, Vec<u8>>,
    flushed: BTreeMap<String, Vec<u8>>,
}

impl Model {
    fn check(&self, ws: &Ws, mode: PackMode, step: &str) {
        for flushed in [false, true] {
            let got = files(&mut crashed(ws, flushed, mode));
            let at = format!(
                "{step} ({mode:?}, from the records {})",
                if flushed { "flushed" } else { "written" }
            );
            for (p, data) in &got {
                assert!(
                    self.whole.contains(data),
                    "{at}: {p} has {} bytes, not whole",
                    data.len()
                );
            }
            let must = if flushed {
                &self.flushed
            } else {
                &self.written
            };
            for (p, data) in must {
                let there = got.get(p);
                assert!(
                    there == Some(data),
                    "{at}: {p} is {:?} bytes",
                    there.map(Vec::len)
                );
            }
        }
    }
}

#[test]
fn a_new_file_is_whole_or_absent_after_a_crash_at_any_step() {
    let (small, medium, big) = (100, 3 * INLINE_MAX as usize, PACK_MAX as usize + 1);
    for mode in [PackMode::Off, PackMode::On] {
        let mut ws = open(mode);
        let mut m = Model::default();
        let mut seed = 0u8;
        let mut data = |m: &mut Model, n: usize| {
            seed += 1;
            let d = bytes(n, seed);
            m.whole.insert(d.clone());
            d
        };
        let ws = &mut ws;
        // A store at version 2 where packs are on (its first packed file takes it there).
        let pkg = mkdir(ws, ROOT_INO, "pkg");
        let seed_file = data(&mut m, medium);
        put(ws, pkg, "seed", &seed_file);
        block_on(ws.sync()).unwrap();
        m.written.insert("/pkg/seed".into(), seed_file);
        m.flushed = m.written.clone();
        m.check(ws, mode, "a sync");

        let a = data(&mut m, small);
        put(ws, pkg, "a", &a);
        m.check(ws, mode, "a small file written and closed");
        let b = data(&mut m, medium);
        let half = b.len() / 2;
        let b_ino = open_file(ws, pkg, "b", &b[..half]);
        m.check(ws, mode, "a file half written");
        block_on(ws.write(b_ino, half as u64, &b[half..])).unwrap();
        block_on(ws.unpin(b_ino)).unwrap();
        m.check(ws, mode, "the rest written, closed");
        let c = data(&mut m, big);
        let c_ino = open_file(ws, pkg, "c", &c);
        m.check(ws, mode, "a big file written, open");
        block_on(ws.sync_closed()).unwrap();
        m.written.insert("/pkg/a".into(), a.clone());
        m.written.insert("/pkg/b".into(), b);
        m.check(ws, mode, "the sync after a burst");
        block_on(ws.unpin(c_ino)).unwrap();
        m.check(ws, mode, "the big file closed");

        block_on(ws.rename(pkg, b"a", pkg, b"a2")).unwrap();
        m.written.remove("/pkg/a");
        m.written.insert("/pkg/a2".into(), a);
        m.check(ws, mode, "a file renamed");
        // write-file-atomic
        let b2 = data(&mut m, medium);
        put(ws, pkg, "b.tmp", &b2);
        m.check(ws, mode, "a temporary file closed");
        block_on(ws.rename(pkg, b"b.tmp", pkg, b"b")).unwrap();
        m.written.insert("/pkg/b".into(), b2);
        m.check(ws, mode, "the temporary file renamed over the file");
        let n = data(&mut m, small);
        let n_ino = put(ws, pkg, "n", &n);
        block_on(ws.rename(pkg, b"n", pkg, b"n2")).unwrap();
        m.check(ws, mode, "a new file renamed to a free name");
        block_on(ws.link(n_ino, pkg, b"hard")).unwrap();
        m.check(ws, mode, "a new file linked");
        block_on(ws.unlink(pkg, b"hard", false)).unwrap();
        m.written.remove("/pkg/hard");
        m.check(ws, mode, "a link removed");
        let o = data(&mut m, big);
        put(ws, pkg, "o", &o);
        block_on(ws.unlink(pkg, b"o", false)).unwrap();
        m.check(ws, mode, "a new file removed");

        // wpm's packages: a tree written in a temporary directory, renamed into place, one of its
        // files still open.
        let tmp = mkdir(ws, ROOT_INO, ".tmp");
        let bin = mkdir(ws, tmp, "bin");
        let (x, y, z) = (data(&mut m, small), data(&mut m, medium), data(&mut m, big));
        put(ws, tmp, "x", &x);
        put(ws, bin, "y", &y);
        let z_ino = open_file(ws, tmp, "z", &z);
        m.check(ws, mode, "a tree written");
        block_on(ws.rename(ROOT_INO, b".tmp", ROOT_INO, b"pkg2")).unwrap();
        m.written.insert("/pkg2/x".into(), x);
        m.written.insert("/pkg2/bin/y".into(), y);
        m.check(ws, mode, "the tree renamed into place");

        block_on(ws.fsync(c_ino)).unwrap();
        m.written.insert("/pkg/c".into(), c);
        m.flushed = m.written.clone();
        m.check(ws, mode, "an fsync of a new file");
        let pkg2 = ws.lookup(ROOT_INO, b"pkg2").unwrap().ino;
        block_on(ws.fsync(pkg2)).unwrap();
        m.written.insert("/pkg2/z".into(), z);
        m.flushed = m.written.clone();
        m.check(ws, mode, "an fsync of its directory, the file open");
        block_on(ws.unpin(z_ino)).unwrap();

        // A file open for a while: the periodic sync logs it with what it has then.
        let p = data(&mut m, big);
        let p_ino = open_file(ws, pkg, "p", &p);
        block_on(ws.periodic_sync()).unwrap();
        m.written.insert("/pkg/n2".into(), n);
        m.flushed = m.written.clone();
        m.check(ws, mode, "a periodic sync, a new file open");
        later(PENDING_OPEN_SECS);
        block_on(ws.periodic_sync()).unwrap();
        m.written.insert("/pkg/p".into(), p);
        m.flushed = m.written.clone();
        m.check(ws, mode, "a periodic sync, the file open for a while");
        block_on(ws.unpin(p_ino)).unwrap();
        block_on(ws.sync()).unwrap();
        m.check(ws, mode, "a sync");
    }
}

#[test]
fn a_new_file_renamed_over_a_file_is_logged_first_or_the_rename_fails() {
    let mut ws = open(PackMode::Off);
    let old = bytes(3 * INLINE_MAX as usize, 1);
    put(&mut ws, ROOT_INO, "f", &old);
    block_on(ws.sync()).unwrap();
    let new = bytes(3 * INLINE_MAX as usize, 2);
    let tmp = put(&mut ws, ROOT_INO, "f.tmp", &new);
    // Its bytes cannot be made durable (a full origin): the rename fails, nothing changed.
    ws.content().refused.set(tmp);
    let renamed = block_on(ws.rename(ROOT_INO, b"f.tmp", ROOT_INO, b"f"));
    assert_eq!(renamed, Err(Errno::ENOSPC));
    let f = ws.lookup(ROOT_INO, b"f").unwrap().ino;
    assert_ne!(f, tmp);
    assert_eq!(ws.lookup(ROOT_INO, b"f.tmp").unwrap().ino, tmp);
    let got = files(&mut crashed(&ws, false, PackMode::Off));
    assert_eq!(got.keys().collect::<Vec<_>>(), ["/f"]);
    assert!(got["/f"] == old);
    // With room: the new file whole under the name, after a crash too.
    ws.content().refused.set(0);
    block_on(ws.rename(ROOT_INO, b"f.tmp", ROOT_INO, b"f")).unwrap();
    let got = files(&mut crashed(&ws, false, PackMode::Off));
    assert_eq!(got.keys().collect::<Vec<_>>(), ["/f"]);
    assert!(got["/f"] == new);
}

#[test]
fn a_directory_renamed_has_its_closed_new_files_whole_or_the_rename_fails() {
    let mut ws = open(PackMode::Off);
    let tmp = mkdir(&mut ws, ROOT_INO, ".tmp");
    let (x, y, z) = (
        bytes(3 * INLINE_MAX as usize, 1),
        bytes(100, 2),
        bytes(3 * INLINE_MAX as usize, 3),
    );
    let x_ino = put(&mut ws, tmp, "x", &x);
    let y_ino = put(&mut ws, tmp, "y", &y);
    // (another link of it outside the directory)
    block_on(ws.link(y_ino, ROOT_INO, b"y2")).unwrap();
    let z_ino = open_file(&mut ws, tmp, "z", &z);
    ws.content().refused.set(x_ino);
    let renamed = block_on(ws.rename(ROOT_INO, b".tmp", ROOT_INO, b"pkg"));
    assert_eq!(renamed, Err(Errno::ENOSPC));
    assert_eq!(names(&ws, ROOT_INO), [".tmp", "y2"]);
    let got = files(&mut crashed(&ws, false, PackMode::Off));
    assert!(!got.keys().any(|p| p.starts_with("/pkg")), "{got:?}");
    ws.content().refused.set(0);
    block_on(ws.rename(ROOT_INO, b".tmp", ROOT_INO, b"pkg")).unwrap();
    // The open one stays as it is: absent after a crash.
    let got = files(&mut crashed(&ws, false, PackMode::Off));
    assert_eq!(got.keys().collect::<Vec<_>>(), ["/pkg/x", "/pkg/y", "/y2"]);
    assert!(got["/pkg/x"] == x && got["/pkg/y"] == y && got["/y2"] == y);
    block_on(ws.unpin(z_ino)).unwrap();
    block_on(ws.sync_closed()).unwrap();
    let got = files(&mut crashed(&ws, false, PackMode::Off));
    assert!(got["/pkg/z"] == z);
}

fn names<C: ContentStore, L: LogFile>(ws: &Workspace<C, L>, dir: Ino) -> Vec<String> {
    ws.readdir(dir)
        .unwrap()
        .into_iter()
        .map(|e| String::from_utf8(e.name).unwrap())
        .collect()
}

#[test]
fn a_new_file_linked_is_logged_with_its_links() {
    let mut ws = open(PackMode::Off);
    block_on(ws.sync()).unwrap();
    let before = log_lens(&mut ws);
    let data = bytes(3 * INLINE_MAX as usize, 1);
    let f = put(&mut ws, ROOT_INO, "f", &data);
    block_on(ws.link(f, ROOT_INO, b"g")).unwrap();
    assert_eq!(log_lens(&mut ws), before);
    assert!(files(&mut crashed(&ws, false, PackMode::Off)).is_empty());
    block_on(ws.sync_closed()).unwrap();
    let got = files(&mut crashed(&ws, true, PackMode::Off));
    assert_eq!(got.keys().collect::<Vec<_>>(), ["/f", "/g"]);
    assert!(got["/f"] == data && got["/g"] == data);
}

#[test]
fn a_new_file_linked_under_its_name_and_its_temporary_one_removed_is_logged_once() {
    // How git writes an object: a temporary file written and closed, linked to the object's name,
    // the temporary name removed. Nothing is logged until the sync after the burst, which logs the
    // file under its name.
    let mut ws = open(PackMode::Off);
    let objects = mkdir(&mut ws, ROOT_INO, "objects");
    block_on(ws.sync()).unwrap();
    let before = log_lens(&mut ws);
    let mut want = BTreeMap::new();
    for i in 0..3u8 {
        let data = bytes(if i == 0 { 100 } else { 3 * INLINE_MAX as usize }, i);
        let tmp = put(&mut ws, objects, "tmp_obj", &data);
        let name = format!("{i:02x}");
        block_on(ws.link(tmp, objects, name.as_bytes())).unwrap();
        block_on(ws.unlink(objects, b"tmp_obj", false)).unwrap();
        want.insert(format!("/objects/{name}"), data);
    }
    assert_eq!(log_lens(&mut ws), before);
    assert!(files(&mut crashed(&ws, false, PackMode::Off)).is_empty());
    block_on(ws.sync_closed()).unwrap();
    assert_eq!(files(&mut crashed(&ws, true, PackMode::Off)), want);
}

#[test]
fn a_new_file_removed_before_its_creation_is_logged_leaves_nothing_in_the_log() {
    let mut ws = open(PackMode::Off);
    block_on(ws.sync()).unwrap();
    let before = log_lens(&mut ws);
    let big = bytes(3 * INLINE_MAX as usize, 1);
    // Closed, then removed.
    let f = put(&mut ws, ROOT_INO, "f", &big);
    block_on(ws.unlink(ROOT_INO, b"f", false)).unwrap();
    // Removed while open, then closed.
    let g = open_file(&mut ws, ROOT_INO, "g", &big);
    block_on(ws.unlink(ROOT_INO, b"g", false)).unwrap();
    block_on(ws.unpin(g)).unwrap();
    // Renamed to a free name, renamed over another new file, removed.
    put(&mut ws, ROOT_INO, "h", b"h");
    put(&mut ws, ROOT_INO, "i", b"i");
    block_on(ws.rename(ROOT_INO, b"h", ROOT_INO, b"h2")).unwrap();
    block_on(ws.rename(ROOT_INO, b"h2", ROOT_INO, b"i")).unwrap();
    block_on(ws.unlink(ROOT_INO, b"i", false)).unwrap();
    block_on(ws.sync()).unwrap();
    assert_eq!(log_lens(&mut ws), before);
    for ino in [f, g] {
        assert!(!ws.content().inner.objects.contains_key(&ino));
        assert!(!ws.content().stored.objects.contains_key(&ino));
    }
    assert!(files(&mut crashed(&ws, true, PackMode::Off)).is_empty());
}

#[test]
fn a_new_file_renamed_over_another_new_one_is_logged_under_that_name() {
    let mut ws = open(PackMode::Off);
    put(&mut ws, ROOT_INO, "a", b"new contents");
    put(&mut ws, ROOT_INO, "b", b"old contents");
    block_on(ws.rename(ROOT_INO, b"a", ROOT_INO, b"b")).unwrap();
    block_on(ws.sync()).unwrap();
    let got = files(&mut crashed(&ws, true, PackMode::Off));
    assert_eq!(got.keys().collect::<Vec<_>>(), ["/b"]);
    assert_eq!(got["/b"], b"new contents");
}

#[test]
fn a_new_file_open_is_logged_by_the_periodic_sync_once_open_for_a_while() {
    let mut ws = open(PackMode::Off);
    let data = bytes(3 * INLINE_MAX as usize, 1);
    let f = open_file(&mut ws, ROOT_INO, "download", &data);
    // Not by the sync after a burst, however long it has been open.
    later(PENDING_OPEN_SECS);
    block_on(ws.sync_closed()).unwrap();
    assert!(files(&mut crashed(&ws, false, PackMode::Off)).is_empty());
    block_on(ws.periodic_sync()).unwrap();
    let got = files(&mut crashed(&ws, true, PackMode::Off));
    assert!(got["/download"] == data);
    // From there on, as any file: its next bytes logged at a sync.
    block_on(ws.write(f, data.len() as u64, b"more")).unwrap();
    block_on(ws.periodic_sync()).unwrap();
    let got = files(&mut crashed(&ws, true, PackMode::Off));
    assert_eq!(got["/download"].len(), data.len() + 4);
    // A young one waits.
    later(PENDING_OPEN_SECS - 1);
    open_file(&mut ws, ROOT_INO, "young", b"y");
    block_on(ws.periodic_sync()).unwrap();
    let got = files(&mut crashed(&ws, false, PackMode::Off));
    assert!(!got.contains_key("/young"));
}

#[test]
fn a_compaction_leaves_out_the_new_files_whose_creation_is_not_logged() {
    let mut ws = open(PackMode::Off);
    // Files past 4 MiB of log, logged by the sync after the burst, which compacts the log; one
    // new file still open.
    for i in 0..300 {
        put(&mut ws, ROOT_INO, &format!("f{i}"), &[7u8; 16 << 10]);
    }
    let open = open_file(&mut ws, ROOT_INO, "open", b"still being written");
    block_on(ws.sync_closed()).unwrap();
    let lens = log_lens(&mut ws);
    assert!(lens[0] == 0 && lens[1] > 0, "compacted: {lens:?}");
    let got = files(&mut crashed(&ws, true, PackMode::Off));
    assert_eq!(got.len(), 300);
    assert!(!got.contains_key("/open"));
    block_on(ws.unpin(open)).unwrap();
    block_on(ws.sync_closed()).unwrap();
    let got = files(&mut crashed(&ws, true, PackMode::Off));
    assert_eq!(got["/open"], b"still being written");
}

#[test]
fn fsync_of_a_directory_logs_its_new_files_open_or_not() {
    let mut ws = open(PackMode::Off);
    let (d, e) = (mkdir(&mut ws, ROOT_INO, "d"), mkdir(&mut ws, ROOT_INO, "e"));
    put(&mut ws, d, "closed", b"closed");
    open_file(&mut ws, d, "open", b"open");
    put(&mut ws, e, "elsewhere", b"elsewhere");
    block_on(ws.fsync(d)).unwrap();
    let got = files(&mut crashed(&ws, true, PackMode::Off));
    assert_eq!(got.keys().collect::<Vec<_>>(), ["/d/closed", "/d/open"]);
}

#[test]
fn while_the_log_is_full_a_new_file_is_logged_at_once_and_its_create_gets_enospc() {
    let full = Rc::new(Cell::new(false));
    let logs = [0, 1].map(|_| FullLog {
        full: full.clone(),
        ..Default::default()
    });
    let mut ws: Workspace<Staged, FullLog> = block_on(Workspace::open_v2(
        Staged::default(),
        logs,
        Default::default(),
        opts(PackMode::Off),
    ))
    .unwrap();
    let f1 = put(&mut ws, ROOT_INO, "f1", b"one");
    full.set(true);
    assert_eq!(block_on(ws.sync()), Err(Errno::ENOSPC));
    assert_eq!(block_on(ws.fsync(f1)), Err(Errno::ENOSPC));
    assert_eq!(block_on(ws.fsync(ROOT_INO)), Err(Errno::ENOSPC));
    let f2 = block_on(ws.create(ROOT_INO, b"f2", Kind::File, 0o644, 0, 0, 0));
    assert_eq!(f2.map(|_| ()), Err(Errno::ENOSPC));
    assert_eq!(names(&ws, ROOT_INO), ["f1"]);
    // Room again: the next one logged at once still, then they wait for their bytes again.
    full.set(false);
    put(&mut ws, ROOT_INO, "f3", b"three");
    put(&mut ws, ROOT_INO, "f4", b"four");
    let rebuilt = |ws: &Workspace<Staged, FullLog>| {
        let (content, v1, v2) = ws.parts_clone();
        let inner = |l: [FullLog; 2]| l.map(|f| f.inner);
        files(&mut reopen(
            content,
            inner(v1),
            v2.map(inner),
            false,
            PackMode::Off,
        ))
    };
    let got = rebuilt(&ws);
    assert_eq!(got.keys().collect::<Vec<_>>(), ["/f3"]);
    block_on(ws.sync()).unwrap();
    let got = rebuilt(&ws);
    assert_eq!(got.keys().collect::<Vec<_>>(), ["/f1", "/f3", "/f4"]);
    assert_eq!(got["/f1"], b"one");
    assert_eq!(got["/f3"], b"three");
    assert_eq!(got["/f4"], b"four");
}

#[test]
fn while_the_origin_is_known_full_a_new_file_is_logged_at_once() {
    let mut ws = open(PackMode::Off);
    ws.content().full.set(true);
    open_file(&mut ws, ROOT_INO, "f", b"bytes");
    // As before: there, as its creation logged it.
    let got = files(&mut crashed(&ws, false, PackMode::Off));
    assert_eq!(got["/f"], b"");
    ws.content().full.set(false);
    open_file(&mut ws, ROOT_INO, "g", b"bytes");
    let got = files(&mut crashed(&ws, false, PackMode::Off));
    assert!(!got.contains_key("/g"));
}

/// \`ino\`'s object: in the store, and in what reached storage.
fn has_object(ws: &Ws, ino: Ino) -> [bool; 2] {
    let c = ws.content();
    [
        c.inner.objects.contains_key(&ino),
        c.stored.objects.contains_key(&ino),
    ]
}

#[test]
fn a_file_removed_keeps_its_bytes_until_the_record_of_its_removal_is_flushed() {
    // A power loss drops what the log had not flushed: a removal undone so keeps the file's bytes,
    // rather than leaving its name on an object that is gone (zeros).
    for quiet in [false, true] {
        let mut ws = open(PackMode::Off);
        let data = bytes(3 * INLINE_MAX as usize, 1);
        let f = put(&mut ws, ROOT_INO, "f", &data);
        block_on(ws.sync()).unwrap();
        block_on(ws.unlink(ROOT_INO, b"f", false)).unwrap();
        assert_eq!(has_object(&ws, f), [true, true]);
        let got = files(&mut crashed(&ws, true, PackMode::Off));
        assert!(got["/f"] == data);
        // (the record written: the file is gone, its object an orphan the open collects)
        assert!(files(&mut crashed(&ws, false, PackMode::Off)).is_empty());
        // Flushed, by the sync after the burst or another: the object goes.
        if quiet {
            block_on(ws.sync_closed()).unwrap();
        } else {
            block_on(ws.sync()).unwrap();
        }
        assert_eq!(has_object(&ws, f), [false, false]);
        assert!(files(&mut crashed(&ws, true, PackMode::Off)).is_empty());
    }
}

#[test]
fn a_file_renamed_over_keeps_its_bytes_until_the_rename_is_flushed() {
    let mut ws = open(PackMode::Off);
    let old = bytes(3 * INLINE_MAX as usize, 1);
    let f = put(&mut ws, ROOT_INO, "f", &old);
    block_on(ws.sync()).unwrap();
    let new = bytes(3 * INLINE_MAX as usize, 2);
    put(&mut ws, ROOT_INO, "f.tmp", &new);
    block_on(ws.rename(ROOT_INO, b"f.tmp", ROOT_INO, b"f")).unwrap();
    assert_eq!(has_object(&ws, f), [true, true]);
    let got = files(&mut crashed(&ws, true, PackMode::Off));
    assert_eq!(got.keys().collect::<Vec<_>>(), ["/f"]);
    assert!(got["/f"] == old);
    block_on(ws.fsync(ROOT_INO)).unwrap();
    assert_eq!(has_object(&ws, f), [false, false]);
    let got = files(&mut crashed(&ws, true, PackMode::Off));
    assert!(got["/f"] == new);
}

#[test]
fn a_file_removed_while_open_keeps_its_bytes_until_its_last_close_is_flushed() {
    let mut ws = open(PackMode::Off);
    let data = bytes(3 * INLINE_MAX as usize, 1);
    let f = put(&mut ws, ROOT_INO, "f", &data);
    block_on(ws.sync()).unwrap();
    ws.pin(f).unwrap();
    block_on(ws.unlink(ROOT_INO, b"f", false)).unwrap();
    block_on(ws.sync()).unwrap();
    // Open: its object stays (a reader goes on); at its last close it is removed, once the
    // record of that is flushed.
    block_on(ws.unpin(f)).unwrap();
    assert_eq!(has_object(&ws, f), [true, true]);
    block_on(ws.sync()).unwrap();
    assert_eq!(has_object(&ws, f), [false, false]);
    assert!(files(&mut crashed(&ws, true, PackMode::Off)).is_empty());
}

#[test]
fn a_new_file_removed_before_its_creation_is_logged_gives_its_room_back_at_once() {
    let mut ws = open(PackMode::Off);
    let f = put(&mut ws, ROOT_INO, "f", &bytes(3 * INLINE_MAX as usize, 1));
    block_on(ws.sync_closed()).unwrap();
    let g = put(&mut ws, ROOT_INO, "g", &bytes(3 * INLINE_MAX as usize, 2));
    block_on(ws.unlink(ROOT_INO, b"g", false)).unwrap();
    assert_eq!(has_object(&ws, g), [false, false]);
    // (a logged one waits for the flush)
    block_on(ws.unlink(ROOT_INO, b"f", false)).unwrap();
    assert_eq!(has_object(&ws, f), [true, true]);
}

#[test]
fn a_write_that_finds_no_room_gets_the_room_of_the_files_removed_before_it() {
    let limit = 3 * INLINE_MAX as usize;
    let mut ws: Workspace<MemoryContent, MemoryLogFile> = block_on(Workspace::open(
        MemoryContent::with_limit(limit),
        Default::default(),
        opts(PackMode::Off),
    ))
    .unwrap();
    put(&mut ws, ROOT_INO, "a", &vec![1; limit]);
    block_on(ws.sync()).unwrap();
    block_on(ws.unlink(ROOT_INO, b"a", false)).unwrap();
    assert_eq!(
        ws.content().used(),
        limit,
        "removed once its removal is flushed"
    );
    // The write that finds no room flushes the log, the removal goes, and it is tried again.
    let b = open_file(&mut ws, ROOT_INO, "b", &vec![2; limit]);
    assert_eq!(ws.getattr(b).unwrap().size, limit as u64);
    assert_eq!(ws.content().used(), limit);
    // As does a create that needs an object.
    block_on(ws.unpin(b)).unwrap();
    block_on(ws.sync()).unwrap();
    block_on(ws.unlink(ROOT_INO, b"b", false)).unwrap();
    ws.set_inline_budget(0);
    let c = open_file(&mut ws, ROOT_INO, "c", &[3; 100]);
    assert_eq!(ws.getattr(c).unwrap().size, 100);
    assert_eq!(ws.content().used(), 100);
}

#[test]
fn an_inode_number_given_again_after_a_crash_does_not_get_the_removed_files_bytes() {
    let mut ws = open(PackMode::Off);
    put(&mut ws, ROOT_INO, "keep", b"keep");
    let old = bytes(3 * INLINE_MAX as usize, 1);
    let f = put(&mut ws, ROOT_INO, "f", &old);
    block_on(ws.sync()).unwrap();
    block_on(ws.unlink(ROOT_INO, b"f", false)).unwrap();
    // The page gone before the flush, the record written: the object an orphan, collected at the
    // open, and the number given again.
    let mut c = crashed(&ws, false, PackMode::Off);
    assert!(!c.content().objects.contains_key(&f));
    let g = block_on(c.create(ROOT_INO, b"g", Kind::File, 0o644, 0, 0, 0)).unwrap();
    assert_eq!(g.ino, f);
    let mut buf = vec![0; 16];
    assert_eq!(block_on(c.read(g.ino, 0, &mut buf)), Ok(0));
    block_on(c.write(g.ino, 0, b"new")).unwrap();
    assert_eq!(files(&mut c)["/g"], b"new");
}
