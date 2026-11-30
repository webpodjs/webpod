use std::cell::Cell;

use super::fs::INLINE_MAX;
use super::*;
use crate::testutil::block_on;

type Ws = Workspace<MemoryContent, MemoryLogFile>;

thread_local! {
    static CLOCK: Cell<i64> = const { Cell::new(1_000) };
}

fn tick() -> Timespec {
    CLOCK.with(|c| {
        c.set(c.get() + 1);
        Timespec {
            sec: c.get(),
            nsec: 0,
        }
    })
}

fn opts() -> WorkspaceOptions {
    WorkspaceOptions {
        clock: Box::new(tick),
        ..Default::default()
    }
}

fn fresh() -> Ws {
    block_on(Workspace::open(
        MemoryContent::default(),
        Default::default(),
        opts(),
    ))
    .unwrap()
}

/// Reopens from what was flushed (a crash) or from everything written (a clean restart).
fn reopen(ws: Ws, crash: bool) -> Ws {
    let mut ws = ws;
    let logs = std::mem::take(ws.log_files_mut()).map(|f| {
        let data = if crash {
            f.durable.clone()
        } else {
            f.data.clone()
        };
        MemoryLogFile {
            data: data.clone(),
            durable: data,
        }
    });
    let content = std::mem::take(ws.content_mut());
    block_on(Workspace::open(content, logs, opts())).unwrap()
}

fn mkfile(ws: &mut Ws, dir: Ino, name: &str, data: &[u8]) -> Ino {
    let a = block_on(ws.create(dir, name.as_bytes(), Kind::File, 0o644, 1000, 1000, 0)).unwrap();
    block_on(ws.write(a.ino, 0, data)).unwrap();
    a.ino
}

fn read_all(ws: &mut Ws, ino: Ino) -> Vec<u8> {
    let size = ws.getattr(ino).unwrap().size as usize;
    let mut buf = vec![0; size];
    let n = block_on(ws.read(ino, 0, &mut buf)).unwrap();
    buf.truncate(n);
    buf
}

fn names(ws: &Ws, dir: Ino) -> Vec<String> {
    ws.readdir(dir)
        .unwrap()
        .into_iter()
        .map(|e| String::from_utf8(e.name).unwrap())
        .collect()
}

#[test]
fn files_persist_across_restart() {
    let mut ws = fresh();
    let d = block_on(ws.mkdir(ROOT_INO, b"src", 0o755, 1000, 1000))
        .unwrap()
        .ino;
    let f = mkfile(&mut ws, d, "main.rs", b"fn main() {}");
    block_on(ws.sync()).unwrap();
    let mut ws = reopen(ws, true);
    assert_eq!(ws.resolve(b"/workspace/src/main.rs", true), Ok(f));
    assert_eq!(read_all(&mut ws, f), b"fn main() {}");
    let a = ws.getattr(f).unwrap();
    assert_eq!(
        (a.perm, a.uid, a.gid, a.nlink, a.size),
        (0o644, 1000, 1000, 1, 12)
    );
    assert_eq!(ws.getattr(d).unwrap().nlink, 2);
    assert_eq!(ws.getattr(ROOT_INO).unwrap().nlink, 3);
}

#[test]
fn crash_keeps_metadata_no_longer_than_content() {
    let mut ws = fresh();
    let f = mkfile(&mut ws, ROOT_INO, "log", b"one");
    block_on(ws.fsync(f)).unwrap();
    block_on(ws.write(f, 3, b"two")).unwrap(); // not synced
    let mut ws = reopen(ws, true);
    assert_eq!(read_all(&mut ws, f), b"one");
    // Growing again after the crash must not expose the stale tail.
    block_on(ws.setattr(
        f,
        SetAttr {
            size: Some(6),
            ..Default::default()
        },
    ))
    .unwrap();
    assert_eq!(read_all(&mut ws, f), b"one\0\0\0");
}

#[test]
fn name_and_type_errors() {
    let mut ws = fresh();
    let f = mkfile(&mut ws, ROOT_INO, "f", b"");
    let d = block_on(ws.mkdir(ROOT_INO, b"d", 0o755, 0, 0)).unwrap().ino;
    mkfile(&mut ws, d, "inner", b"");
    let e = |r: Result<Attr, Errno>| r.unwrap_err();
    assert_eq!(
        e(block_on(ws.create(
            ROOT_INO,
            b"f",
            Kind::File,
            0o644,
            0,
            0,
            0
        ))),
        Errno::EEXIST
    );
    assert_eq!(
        e(block_on(ws.create(
            ROOT_INO,
            b"a/b",
            Kind::File,
            0o644,
            0,
            0,
            0
        ))),
        Errno::EINVAL
    );
    assert_eq!(
        e(block_on(ws.create(
            ROOT_INO,
            b"..",
            Kind::File,
            0o644,
            0,
            0,
            0
        ))),
        Errno::EINVAL
    );
    assert_eq!(
        e(block_on(ws.create(
            ROOT_INO,
            &[b'x'; 256],
            Kind::File,
            0o644,
            0,
            0,
            0
        ))),
        Errno::ENAMETOOLONG
    );
    assert_eq!(
        e(block_on(ws.create(f, b"x", Kind::File, 0o644, 0, 0, 0))),
        Errno::ENOTDIR
    );
    assert_eq!(
        block_on(ws.unlink(ROOT_INO, b"d", false)),
        Err(Errno::EISDIR)
    );
    assert_eq!(
        block_on(ws.unlink(ROOT_INO, b"f", true)),
        Err(Errno::ENOTDIR)
    );
    assert_eq!(
        block_on(ws.unlink(ROOT_INO, b"d", true)),
        Err(Errno::ENOTEMPTY)
    );
    assert_eq!(
        block_on(ws.unlink(ROOT_INO, b"nope", false)),
        Err(Errno::ENOENT)
    );
    assert_eq!(e(block_on(ws.link(d, ROOT_INO, b"dl"))), Errno::EPERM);
    let mut buf = [0u8; 4];
    assert_eq!(block_on(ws.read(d, 0, &mut buf)), Err(Errno::EISDIR));
    assert_eq!(ws.lookup(d, b"..").unwrap().ino, ROOT_INO);
    assert_eq!(ws.lookup(ROOT_INO, b"..").unwrap().ino, ROOT_INO);
}

#[test]
fn rename_semantics() {
    let mut ws = fresh();
    let a = block_on(ws.mkdir(ROOT_INO, b"a", 0o755, 0, 0)).unwrap().ino;
    let b = block_on(ws.mkdir(ROOT_INO, b"b", 0o755, 0, 0)).unwrap().ino;
    let sub = block_on(ws.mkdir(a, b"sub", 0o755, 0, 0)).unwrap().ino;
    let x = mkfile(&mut ws, a, "x", b"xx");
    let y = mkfile(&mut ws, b, "y", b"yy");
    let full = block_on(ws.mkdir(b, b"full", 0o755, 0, 0)).unwrap().ino;
    mkfile(&mut ws, full, "z", b"");
    block_on(ws.mkdir(b, b"empty", 0o755, 0, 0)).unwrap();

    assert_eq!(
        block_on(ws.rename(ROOT_INO, b"a", sub, b"loop")),
        Err(Errno::EINVAL)
    );
    assert_eq!(block_on(ws.rename(a, b"x", b, b"full")), Err(Errno::EISDIR));
    assert_eq!(block_on(ws.rename(a, b"sub", b, b"y")), Err(Errno::ENOTDIR));
    assert_eq!(
        block_on(ws.rename(a, b"sub", b, b"full")),
        Err(Errno::ENOTEMPTY)
    );
    assert_eq!(
        block_on(ws.rename(a, b"missing", b, b"q")),
        Err(Errno::ENOENT)
    );

    // File over file: the victim's content goes away.
    ws.take_events();
    block_on(ws.rename(a, b"x", b, b"y")).unwrap();
    assert_eq!(ws.resolve(b"/workspace/b/y", true), Ok(x));
    assert!(!ws.content_mut().objects.contains_key(&y));
    let ev = ws.take_events();
    assert_eq!(
        ev[0],
        Event {
            kind: EventKind::Delete,
            path: b"/workspace/a/x".to_vec(),
            dir: false
        }
    );
    assert_eq!(
        ev[1],
        Event {
            kind: EventKind::Create,
            path: b"/workspace/b/y".to_vec(),
            dir: false
        }
    );

    // Directory over an empty directory, across parents: link counts follow.
    block_on(ws.rename(a, b"sub", b, b"empty")).unwrap();
    assert_eq!(ws.getattr(a).unwrap().nlink, 2);
    assert_eq!(ws.getattr(b).unwrap().nlink, 4); // full + empty(sub)
    assert_eq!(ws.resolve(b"/workspace/b/empty", true), Ok(sub));
    // Writes in the moved directory report the new path.
    let w = mkfile(&mut ws, sub, "w", b"");
    ws.take_events();
    block_on(ws.write(w, 0, b"1")).unwrap();
    assert_eq!(ws.take_events()[0].path, b"/workspace/b/empty/w");

    let mut ws = reopen(ws, false);
    assert_eq!(names(&ws, b), ["empty", "full", "y"]);
    assert!(names(&ws, a).is_empty());
    assert_eq!(read_all(&mut ws, x), b"xx");
}

#[test]
fn hard_links_and_open_unlinked_files() {
    let mut ws = fresh();
    let f = mkfile(&mut ws, ROOT_INO, "f", b"data");
    block_on(ws.link(f, ROOT_INO, b"g")).unwrap();
    assert_eq!(ws.getattr(f).unwrap().nlink, 2);
    block_on(ws.unlink(ROOT_INO, b"f", false)).unwrap();
    assert_eq!(read_all(&mut ws, f), b"data");
    // Events now use the surviving link.
    ws.take_events();
    block_on(ws.write(f, 0, b"D")).unwrap();
    assert_eq!(ws.take_events()[0].path, b"/workspace/g");

    // Unlink while open: readable until unpinned, then content is removed.
    ws.pin(f).unwrap();
    block_on(ws.unlink(ROOT_INO, b"g", false)).unwrap();
    assert_eq!(read_all(&mut ws, f), b"Data");
    block_on(ws.unpin(f)).unwrap();
    assert_eq!(ws.getattr(f), Err(Errno::ENOENT));
    assert!(ws.content_mut().objects.is_empty());
}

#[test]
fn orphans_are_collected_after_a_crash() {
    let mut ws = fresh();
    let f = mkfile(&mut ws, ROOT_INO, "f", b"data");
    ws.pin(f).unwrap();
    block_on(ws.unlink(ROOT_INO, b"f", false)).unwrap();
    block_on(ws.sync()).unwrap();
    // A stray object with no inode at all.
    ws.content_mut().objects.insert(999, b"junk".to_vec());
    let mut ws = reopen(ws, true);
    assert_eq!(ws.getattr(f), Err(Errno::ENOENT));
    assert!(ws.content_mut().objects.is_empty());
}

#[test]
fn symlinks_and_resolution() {
    let mut ws = fresh();
    let d = block_on(ws.mkdir(ROOT_INO, b"d", 0o755, 0, 0)).unwrap().ino;
    let f = mkfile(&mut ws, d, "f", b"");
    block_on(ws.symlink(ROOT_INO, b"rel", b"d/f", 0, 0)).unwrap();
    block_on(ws.symlink(ROOT_INO, b"abs", b"/workspace/d", 0, 0)).unwrap();
    block_on(ws.symlink(ROOT_INO, b"out", b"/etc/passwd", 0, 0)).unwrap();
    block_on(ws.symlink(ROOT_INO, b"l1", b"l2", 0, 0)).unwrap();
    let l = block_on(ws.symlink(ROOT_INO, b"l2", b"l1", 0, 0)).unwrap();
    assert_eq!(ws.resolve(b"/workspace/rel", true), Ok(f));
    assert_eq!(ws.resolve(b"/workspace/abs/f", true), Ok(f));
    assert_eq!(ws.resolve(b"/workspace/abs/../d/./f", true), Ok(f));
    assert_eq!(ws.resolve(b"/workspace/l2", false), Ok(l.ino));
    assert_eq!(ws.resolve(b"/workspace/l1", true), Err(Errno::ELOOP));
    assert_eq!(ws.resolve(b"/workspace/out", true), Err(Errno::ENOENT));
    assert_eq!(ws.resolve(b"/workspacex", true), Err(Errno::ENOENT));
    assert_eq!(ws.resolve(b"/workspace", true), Ok(ROOT_INO));
    assert_eq!(ws.readlink(l.ino).unwrap(), b"l1");
    assert_eq!(ws.getattr(l.ino).unwrap().mode(), 0o120777);
    assert_eq!(ws.resolve_parent(b"/workspace/d/new"), Ok((d, &b"new"[..])));
    assert_eq!(
        ws.resolve_parent(b"/workspace/top"),
        Ok((ROOT_INO, &b"top"[..]))
    );
}

#[test]
fn setattr_truncate_and_sparse_writes() {
    let mut ws = fresh();
    let f = mkfile(&mut ws, ROOT_INO, "f", b"hello world");
    let a = block_on(ws.setattr(
        f,
        SetAttr {
            perm: Some(0o4755),
            uid: Some(7),
            gid: Some(8),
            ..Default::default()
        },
    ))
    .unwrap();
    assert_eq!((a.mode(), a.uid, a.gid), (0o104755, 7, 8));
    block_on(ws.setattr(
        f,
        SetAttr {
            size: Some(5),
            ..Default::default()
        },
    ))
    .unwrap();
    block_on(ws.write(f, 8, b"!")).unwrap();
    assert_eq!(read_all(&mut ws, f), b"hello\0\0\0!");
    let t = Timespec { sec: 42, nsec: 7 };
    let a = block_on(ws.setattr(
        f,
        SetAttr {
            mtime: Some(TimeSet::At(t)),
            atime: Some(TimeSet::At(t)),
            ..Default::default()
        },
    ))
    .unwrap();
    assert_eq!((a.mtime, a.atime), (t, t));
    let mut ws = reopen(ws, false);
    assert_eq!(ws.getattr(f).unwrap().mtime, t);
    assert_eq!(read_all(&mut ws, f), b"hello\0\0\0!");
}

#[test]
fn xattrs() {
    let mut ws = fresh();
    let f = mkfile(&mut ws, ROOT_INO, "f", b"");
    let c = XattrFlags {
        create: true,
        replace: false,
    };
    let r = XattrFlags {
        create: false,
        replace: true,
    };
    assert_eq!(
        block_on(ws.setxattr(f, b"user.a", b"1", r)),
        Err(Errno::ENODATA)
    );
    block_on(ws.setxattr(f, b"user.a", b"1", c)).unwrap();
    assert_eq!(
        block_on(ws.setxattr(f, b"user.a", b"2", c)),
        Err(Errno::EEXIST)
    );
    block_on(ws.setxattr(f, b"user.a", b"2", r)).unwrap();
    block_on(ws.setxattr(f, b"security.capability", b"cap", XattrFlags::default())).unwrap();
    let mut ws = reopen(ws, false);
    assert_eq!(ws.getxattr(f, b"user.a").unwrap(), b"2");
    assert_eq!(ws.listxattr(f).unwrap().len(), 2);
    block_on(ws.removexattr(f, b"user.a")).unwrap();
    assert_eq!(ws.getxattr(f, b"user.a"), Err(Errno::ENODATA));
    assert_eq!(block_on(ws.removexattr(f, b"user.a")), Err(Errno::ENODATA));
}

#[test]
fn compaction_preserves_state() {
    let mut ws = fresh();
    let d = block_on(ws.mkdir(ROOT_INO, b"d", 0o700, 5, 6)).unwrap().ino;
    for i in 0..200 {
        let f = mkfile(&mut ws, d, &format!("f{i}"), format!("{i}").as_bytes());
        if i % 3 == 0 {
            block_on(ws.unlink(d, format!("f{i}").as_bytes(), false)).unwrap();
        } else if i % 3 == 1 {
            block_on(ws.link(f, ROOT_INO, format!("l{i}").as_bytes())).unwrap();
        }
    }
    block_on(ws.symlink(d, b"s", b"f1", 0, 0)).unwrap();
    block_on(ws.compact()).unwrap();
    let before: Vec<_> = names(&ws, d);
    let mut ws = reopen(ws, true);
    assert_eq!(names(&ws, d), before);
    assert_eq!(names(&ws, d).len(), 134);
    let f1 = ws.resolve(b"/workspace/d/s", true).unwrap();
    assert_eq!(read_all(&mut ws, f1), b"1");
    assert_eq!(ws.getattr(f1).unwrap().nlink, 2);
    let a = ws.getattr(d).unwrap();
    assert_eq!((a.perm, a.uid, a.gid), (0o700, 5, 6));
    // Inode numbers keep increasing after reopen.
    let n = mkfile(&mut ws, ROOT_INO, "new", b"");
    assert!(n > f1);
}

#[test]
fn events_cover_each_change() {
    let mut ws = fresh();
    ws.take_events();
    let f = mkfile(&mut ws, ROOT_INO, "f", b"a");
    block_on(ws.write(f, 1, b"b")).unwrap(); // coalesced with the previous modify
    block_on(ws.mkdir(ROOT_INO, b"d", 0o755, 0, 0)).unwrap();
    block_on(ws.rename(ROOT_INO, b"f", ROOT_INO, b"d2")).unwrap();
    let e = block_on(ws.mkdir(ROOT_INO, b"e", 0o755, 0, 0)).unwrap().ino;
    let touch = SetAttr {
        mtime: Some(TimeSet::Now),
        ..SetAttr::default()
    };
    block_on(ws.setattr(e, touch)).unwrap();
    block_on(ws.rename(ROOT_INO, b"e", ROOT_INO, b"e2")).unwrap();
    block_on(ws.unlink(ROOT_INO, b"d", true)).unwrap();
    let got: Vec<(EventKind, String, bool)> = ws
        .take_events()
        .into_iter()
        .map(|e| (e.kind, String::from_utf8(e.path).unwrap(), e.dir))
        .collect();
    use EventKind::*;
    // `dir`: the entry is a directory (the agent replays a page-created one by touching it).
    let want = [
        (Create, "/workspace/f", false),
        (Modify, "/workspace/f", false),
        (Create, "/workspace/d", true),
        (Delete, "/workspace/f", false),
        (Create, "/workspace/d2", false),
        (Create, "/workspace/e", true),
        (Modify, "/workspace/e", true),
        (Delete, "/workspace/e", true),
        (Create, "/workspace/e2", true),
        (Delete, "/workspace/d", true),
    ];
    assert_eq!(got, want.map(|(k, p, d)| (k, p.to_string(), d)));
}

#[test]
fn statfs_and_special_files() {
    let mut ws = fresh();
    let p = block_on(ws.create(ROOT_INO, b"pipe", Kind::Fifo, 0o600, 0, 0, 0)).unwrap();
    let c =
        block_on(ws.create(ROOT_INO, b"null", Kind::CharDev, 0o666, 0, 0, (1 << 8) | 3)).unwrap();
    assert_eq!(p.mode(), 0o010600);
    let ws2 = reopen(ws, false);
    assert_eq!(ws2.getattr(c.ino).unwrap().rdev, (1 << 8) | 3);
    let s = ws2.statfs();
    assert_eq!(s.files, 3);
    assert!(s.blocks_free <= s.blocks);
}

#[test]
fn small_files_stay_inline_and_persist() {
    let mut ws = fresh();
    let f = mkfile(&mut ws, ROOT_INO, "small", b"tiny contents");
    let g = mkfile(&mut ws, ROOT_INO, "empty", b"");
    block_on(ws.sync()).unwrap();
    assert!(
        ws.content_mut().objects.is_empty(),
        "no content objects for small files"
    );
    let mut ws = reopen(ws, true);
    assert_eq!(read_all(&mut ws, f), b"tiny contents");
    assert_eq!(read_all(&mut ws, g), b"");
    // Partial reads and sparse writes inside the inline limit.
    block_on(ws.write(g, 10, b"x")).unwrap();
    assert_eq!(read_all(&mut ws, g), b"\0\0\0\0\0\0\0\0\0\0x");
    let mut buf = [0u8; 4];
    assert_eq!(block_on(ws.read(f, 5, &mut buf)), Ok(4));
    assert_eq!(&buf, b"cont");
    assert!(ws.content_mut().objects.is_empty());
}

#[test]
fn growing_past_the_limit_spills_to_the_content_store() {
    let mut ws = fresh();
    let n = INLINE_MAX as usize - 100;
    let f = mkfile(&mut ws, ROOT_INO, "grow", &vec![1u8; n]);
    block_on(ws.write(f, n as u64, &[2u8; 200])).unwrap(); // past the limit: spills
    assert_eq!(
        ws.content_mut().objects.get(&f).map(Vec::len),
        Some(n + 200)
    );
    let data = read_all(&mut ws, f);
    assert!(data[..n].iter().all(|&b| b == 1) && data[n..].iter().all(|&b| b == 2));
    block_on(ws.sync()).unwrap();
    let mut ws = reopen(ws, true);
    assert_eq!(read_all(&mut ws, f), data);
    // Truncating a spilled file does not bring it back inline (it stays in the store).
    block_on(ws.setattr(
        f,
        SetAttr {
            size: Some(10),
            ..Default::default()
        },
    ))
    .unwrap();
    assert_eq!(read_all(&mut ws, f), [1u8; 10]);
}

#[test]
fn crash_between_spill_and_sync_keeps_the_inline_version() {
    let mut ws = fresh();
    let f = mkfile(&mut ws, ROOT_INO, "f", b"small");
    block_on(ws.fsync(f)).unwrap();
    block_on(ws.write(f, 0, &vec![7u8; 2 * INLINE_MAX as usize])).unwrap(); // spilled, not synced
    assert!(ws.content_mut().objects.contains_key(&f));
    let mut ws = reopen(ws, true);
    assert_eq!(read_all(&mut ws, f), b"small");
    assert!(
        ws.content_mut().objects.is_empty(),
        "the stray object was collected"
    );
}

#[test]
fn setattr_resizes_inline_files_and_spills_when_too_large() {
    let mut ws = fresh();
    let f = mkfile(&mut ws, ROOT_INO, "f", b"hello world");
    block_on(ws.setattr(
        f,
        SetAttr {
            size: Some(5),
            ..Default::default()
        },
    ))
    .unwrap();
    assert_eq!(read_all(&mut ws, f), b"hello");
    block_on(ws.setattr(
        f,
        SetAttr {
            size: Some(8),
            ..Default::default()
        },
    ))
    .unwrap();
    assert_eq!(read_all(&mut ws, f), b"hello\0\0\0");
    assert!(ws.content_mut().objects.is_empty());
    block_on(ws.setattr(
        f,
        SetAttr {
            size: Some(1 << 20),
            ..Default::default()
        },
    ))
    .unwrap();
    let data = read_all(&mut ws, f);
    assert_eq!((data.len(), &data[..8]), (1 << 20, &b"hello\0\0\0"[..]));
    assert!(data[8..].iter().all(|&b| b == 0));
    let mut ws = reopen(ws, false);
    assert_eq!(read_all(&mut ws, f).len(), 1 << 20);
}

#[test]
fn deleting_inline_files_frees_the_budget() {
    let mut ws = fresh();
    for i in 0..100 {
        mkfile(&mut ws, ROOT_INO, &format!("f{i}"), &[1u8; 4096]);
    }
    assert_eq!(ws.inline_bytes, 100 * 4096);
    for i in 0..50 {
        block_on(ws.unlink(ROOT_INO, format!("f{i}").as_bytes(), false)).unwrap();
    }
    let f = ws.resolve(b"/workspace/f60", true).unwrap();
    ws.pin(f).unwrap();
    block_on(ws.unlink(ROOT_INO, b"f60", false)).unwrap();
    assert_eq!(read_all(&mut ws, f), [1u8; 4096]); // open, unlinked, still inline
    block_on(ws.unpin(f)).unwrap();
    assert_eq!(ws.inline_bytes, 49 * 4096);
    block_on(ws.sync()).unwrap(); // inline contents are logged on sync
    let ws = reopen(ws, true);
    assert_eq!(ws.inline_bytes, 49 * 4096);
}

/// A content store with a quota: a write past `left` bytes fails the way a full OPFS origin does
/// (`QuotaExceededError`, which `js_err` turns into `Error::NoSpace`).
#[derive(Default)]
struct Quota {
    inner: MemoryContent,
    left: usize,
}

impl ContentStore for Quota {
    async fn read(&mut self, ino: Ino, offset: u64, buf: &mut [u8]) -> crate::Result<usize> {
        self.inner.read(ino, offset, buf).await
    }
    async fn write(&mut self, ino: Ino, offset: u64, data: &[u8]) -> crate::Result<()> {
        if data.len() > self.left {
            return Err(crate::Error::NoSpace(
                "QuotaExceededError: test quota".into(),
            ));
        }
        self.left -= data.len();
        self.inner.write(ino, offset, data).await
    }
    async fn truncate(&mut self, ino: Ino, size: u64) -> crate::Result<()> {
        self.inner.truncate(ino, size).await
    }
    async fn remove(&mut self, ino: Ino) -> crate::Result<()> {
        self.inner.remove(ino).await
    }
    async fn flush(&mut self, ino: Ino) -> crate::Result<()> {
        self.inner.flush(ino).await
    }
    async fn list(&mut self) -> crate::Result<Vec<Ino>> {
        self.inner.list().await
    }
}

#[test]
fn out_of_quota_is_enospc() {
    let quota = Quota {
        left: 4 * INLINE_MAX as usize,
        ..Default::default()
    };
    let mut ws: Workspace<Quota, MemoryLogFile> =
        block_on(Workspace::open(quota, Default::default(), opts())).unwrap();
    let a = block_on(ws.create(ROOT_INO, b"big", Kind::File, 0o644, 1000, 1000, 0)).unwrap();
    let fits = vec![1; 2 * INLINE_MAX as usize];
    assert_eq!(block_on(ws.write(a.ino, 0, &fits)), Ok(fits.len()));
    let too_big = vec![2; 4 * INLINE_MAX as usize];
    assert_eq!(
        block_on(ws.write(a.ino, fits.len() as u64, &too_big)),
        Err(Errno::ENOSPC)
    );
    // What was written before stays readable.
    let mut back = vec![0; fits.len()];
    assert_eq!(block_on(ws.read(a.ino, 0, &mut back)), Ok(fits.len()));
    assert_eq!(back, fits);
}
