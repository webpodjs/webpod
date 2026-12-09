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

/// Reopens from what was flushed (a crash) or from everything written (a clean restart: a sync
/// first, as an FS Worker's stop makes it).
fn reopen(ws: Ws, crash: bool) -> Ws {
    let mut ws = ws;
    if !crash {
        block_on(ws.sync()).unwrap();
    }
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

#[test]
fn a_lower_inline_budget_sends_new_small_files_to_the_store() {
    let mut ws = fresh();
    for i in 0..4 {
        mkfile(&mut ws, ROOT_INO, &format!("a{i}"), &[1u8; 4096]);
    }
    assert_eq!(ws.inline_bytes, 4 * 4096);
    // (a constrained device's FS Worker) below what is inline already: those stay inline,
    // new ones go to the store
    ws.set_inline_budget(2 * 4096);
    let b = mkfile(&mut ws, ROOT_INO, "b", &[2u8; 4096]);
    assert_eq!(ws.inline_bytes, 4 * 4096);
    assert_eq!(read_all(&mut ws, b), [2u8; 4096]);
    let a3 = ws.resolve(b"/workspace/a3", true).unwrap();
    assert_eq!(read_all(&mut ws, a3), [1u8; 4096]);
    block_on(ws.sync()).unwrap();
    let mut ws = reopen(ws, true);
    assert_eq!(ws.inline_bytes, 4 * 4096);
    let b = ws.resolve(b"/workspace/b", true).unwrap();
    assert_eq!(read_all(&mut ws, b), [2u8; 4096]);
}

/// A log file whose writes fail while `fail` is set (a full origin, an I/O error).
#[derive(Default)]
struct FlakyLog {
    inner: MemoryLogFile,
    fail: std::rc::Rc<Cell<bool>>,
}

impl LogFile for FlakyLog {
    async fn read_all(&mut self) -> crate::Result<Vec<u8>> {
        self.inner.read_all().await
    }
    async fn write_at(&mut self, offset: u64, data: &[u8]) -> crate::Result<()> {
        if self.fail.get() {
            return Err(crate::Error::Io("injected log failure".into()));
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

/// A log file whose writes at its start fail while `full` is set: a compaction's, which writes the
/// other file from its start (appends never do), as on a full origin where that file has no room
/// (WebKit).
#[derive(Default)]
struct NoRoomLog {
    inner: MemoryLogFile,
    full: std::rc::Rc<Cell<bool>>,
    refused: std::rc::Rc<Cell<u32>>,
}

impl LogFile for NoRoomLog {
    async fn read_all(&mut self) -> crate::Result<Vec<u8>> {
        self.inner.read_all().await
    }
    async fn write_at(&mut self, offset: u64, data: &[u8]) -> crate::Result<()> {
        if offset == 0 && self.full.get() {
            self.refused.set(self.refused.get() + 1);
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

#[test]
fn a_compaction_with_no_room_leaves_the_sync_durable_and_is_tried_again_later() {
    let full = std::rc::Rc::new(Cell::new(false));
    let refused = std::rc::Rc::new(Cell::new(0));
    let logs = [0, 1].map(|_| NoRoomLog {
        full: full.clone(),
        refused: refused.clone(),
        ..Default::default()
    });
    let mut ws = block_on(Workspace::open(MemoryContent::default(), logs, opts())).unwrap();
    let file = |ws: &mut Workspace<MemoryContent, NoRoomLog>, name: &str, data: &[u8]| {
        let a = block_on(ws.create(ROOT_INO, name.as_bytes(), Kind::File, 0o644, 0, 0, 0)).unwrap();
        block_on(ws.write(a.ino, 0, data)).unwrap();
    };
    // Files kept in the log, past 4 MiB of it: the sync that logs them wants a compaction, which
    // finds no room.
    for i in 0..300 {
        file(&mut ws, &format!("f{i}"), &[7u8; 16 << 10]);
    }
    full.set(true);
    block_on(ws.sync()).unwrap();
    assert_eq!(refused.get(), 1);
    // Durable: after a crash every file is there.
    let durable = ws.log_files_mut().each_ref().map(|f| MemoryLogFile {
        data: f.inner.durable.clone(),
        durable: f.inner.durable.clone(),
    });
    let mut crashed = block_on(Workspace::open(ws.content_mut().clone(), durable, opts())).unwrap();
    let f299 = crashed.resolve(b"/workspace/f299", true).unwrap();
    assert_eq!(read_all(&mut crashed, f299), vec![7u8; 16 << 10]);
    // Not tried again at the next syncs, until the log has grown an eighth more.
    for i in 0..10 {
        file(&mut ws, &format!("g{i}"), b"small");
        block_on(ws.sync()).unwrap();
    }
    assert_eq!(refused.get(), 1);
    // Room again, the log grown an eighth: compacted into the other file.
    full.set(false);
    for i in 0..40 {
        file(&mut ws, &format!("h{i}"), &[8u8; 16 << 10]);
    }
    block_on(ws.sync()).unwrap();
    let lens = ws.log_files_mut().each_ref().map(|f| f.inner.data.len());
    assert!(lens[0] == 0 && lens[1] > 0, "{lens:?}");
}

type Flaky = Workspace<MemoryContent, FlakyLog>;

fn flaky() -> (Flaky, std::rc::Rc<Cell<bool>>) {
    let fail = std::rc::Rc::new(Cell::new(false));
    let logs = [
        FlakyLog {
            fail: fail.clone(),
            ..Default::default()
        },
        FlakyLog {
            fail: fail.clone(),
            ..Default::default()
        },
    ];
    let ws = block_on(Workspace::open(MemoryContent::default(), logs, opts())).unwrap();
    (ws, fail)
}

/// Everything a client can observe below `dir`: entries, attributes, xattrs, contents, targets.
fn dump(ws: &mut Flaky, dir: Ino, out: &mut Vec<String>) {
    let a = ws.getattr(dir).unwrap();
    out.push(format!("{dir} {a:?} {:?}", ws.listxattr(dir).unwrap()));
    for e in ws.readdir(dir).unwrap() {
        let a = ws.getattr(e.ino).unwrap();
        let xattrs: Vec<_> = ws
            .listxattr(e.ino)
            .unwrap()
            .into_iter()
            .map(|n| (n.clone(), ws.getxattr(e.ino, &n).unwrap()))
            .collect();
        let body = match a.kind {
            Kind::File => {
                let mut buf = vec![0; a.size as usize];
                block_on(ws.read(e.ino, 0, &mut buf)).unwrap();
                format!("{buf:?}")
            }
            Kind::Symlink => format!("{:?}", ws.readlink(e.ino).unwrap()),
            _ => String::new(),
        };
        out.push(format!("{}/{:?} {a:?} {xattrs:?} {body}", dir, e.name));
        if a.kind == Kind::Dir {
            dump(ws, e.ino, out);
        }
    }
}

fn state(ws: &mut Flaky) -> Vec<String> {
    let mut out = Vec::new();
    dump(ws, ROOT_INO, &mut out);
    out
}

#[test]
fn a_change_refused_for_its_log_write_says_what_that_failed_with_once() {
    let (mut ws, fail) = flaky();
    fail.set(true);
    for name in [&b"a"[..], b"b"] {
        let r = block_on(ws.mkdir(ROOT_INO, name, 0o755, 0, 0));
        assert!(matches!(r, Err(Errno::EIO)));
    }
    assert_eq!(ws.take_log_failures(), ["injected log failure"]);
    assert!(ws.take_log_failures().is_empty());
    fail.set(false);
    block_on(ws.mkdir(ROOT_INO, b"a", 0o755, 0, 0)).unwrap();
    assert!(ws.take_log_failures().is_empty());
}

#[test]
fn an_operation_whose_log_record_fails_has_no_effect() {
    let (mut ws, fail) = flaky();
    let d = block_on(ws.mkdir(ROOT_INO, b"d", 0o755, 1000, 1000))
        .unwrap()
        .ino;
    let small = block_on(ws.create(d, b"small", Kind::File, 0o644, 1000, 1000, 0))
        .unwrap()
        .ino;
    block_on(ws.write(small, 0, b"inline contents")).unwrap();
    let big = block_on(ws.create(d, b"big", Kind::File, 0o644, 1000, 1000, 0))
        .unwrap()
        .ino;
    let bytes: Vec<u8> = (0..3 * INLINE_MAX as usize).map(|i| i as u8).collect();
    block_on(ws.write(big, 0, &bytes)).unwrap();
    block_on(ws.setxattr(big, b"user.a", b"1", XattrFlags::default())).unwrap();
    block_on(ws.symlink(d, b"ln", b"small", 1000, 1000)).unwrap();
    let e = block_on(ws.mkdir(ROOT_INO, b"e", 0o755, 1000, 1000))
        .unwrap()
        .ino;
    block_on(ws.create(e, b"there", Kind::File, 0o644, 1000, 1000, 0)).unwrap();
    block_on(ws.mkdir(ROOT_INO, b"empty", 0o755, 1000, 1000)).unwrap();
    block_on(ws.sync()).unwrap();
    let before = state(&mut ws);

    // (a regular file's create logs nothing: its creation goes with its bytes, at a sync,
    // dirty_files_stay_dirty_when_their_sync_fails)
    type Step = fn(&mut Flaky, Ino, Ino, Ino, Ino) -> Result<(), Errno>;
    let steps: Vec<(&str, Step)> = vec![
        ("mknod", |ws, d, _, _, _| {
            block_on(ws.create(d, b"dev", Kind::CharDev, 0o644, 0, 0, 0x0501)).map(|_| ())
        }),
        ("mkdir", |ws, d, _, _, _| {
            block_on(ws.mkdir(d, b"sub", 0o755, 0, 0)).map(|_| ())
        }),
        ("symlink", |ws, d, _, _, _| {
            block_on(ws.symlink(d, b"ln2", b"x", 0, 0)).map(|_| ())
        }),
        ("link", |ws, d, _, big, _| {
            block_on(ws.link(big, d, b"hard")).map(|_| ())
        }),
        ("unlink", |ws, d, _, _, _| {
            block_on(ws.unlink(d, b"big", false))
        }),
        ("rmdir", |ws, _, _, _, _| {
            block_on(ws.unlink(ROOT_INO, b"empty", true))
        }),
        ("rename", |ws, d, _, _, e| {
            block_on(ws.rename(d, b"small", e, b"moved"))
        }),
        ("rename over", |ws, d, _, _, e| {
            block_on(ws.rename(d, b"big", e, b"there"))
        }),
        ("truncate inline", |ws, _, small, _, _| {
            block_on(ws.setattr(
                small,
                SetAttr {
                    size: Some(3),
                    ..Default::default()
                },
            ))
            .map(|_| ())
        }),
        ("truncate object", |ws, _, _, big, _| {
            block_on(ws.setattr(
                big,
                SetAttr {
                    size: Some(10),
                    ..Default::default()
                },
            ))
            .map(|_| ())
        }),
        ("grow past inline", |ws, _, small, _, _| {
            block_on(ws.setattr(
                small,
                SetAttr {
                    size: Some(2 * INLINE_MAX),
                    ..Default::default()
                },
            ))
            .map(|_| ())
        }),
        ("chmod", |ws, _, small, _, _| {
            block_on(ws.setattr(
                small,
                SetAttr {
                    perm: Some(0o600),
                    ..Default::default()
                },
            ))
            .map(|_| ())
        }),
        ("setxattr", |ws, _, _, big, _| {
            block_on(ws.setxattr(big, b"user.a", b"2", XattrFlags::default()))
        }),
        ("new xattr", |ws, _, _, big, _| {
            block_on(ws.setxattr(big, b"user.b", b"3", XattrFlags::default()))
        }),
        ("removexattr", |ws, _, _, big, _| {
            block_on(ws.removexattr(big, b"user.a"))
        }),
    ];
    for (what, step) in steps {
        fail.set(true);
        assert_eq!(step(&mut ws, d, small, big, e), Err(Errno::EIO), "{what}");
        fail.set(false);
        assert_eq!(state(&mut ws), before, "{what}: no effect");
    }
    // Nothing left behind: the same operations succeed now, and what is logged is what is seen.
    block_on(ws.create(d, b"new", Kind::File, 0o644, 0, 0, 0)).unwrap();
    block_on(ws.rename(d, b"small", e, b"moved")).unwrap();
    block_on(ws.unlink(d, b"big", false)).unwrap();
    block_on(ws.sync()).unwrap();
    let after = state(&mut ws);
    let (content, logs, opts) = ws.into_parts();
    let logs = logs.map(|f| FlakyLog {
        inner: MemoryLogFile {
            data: f.inner.data.clone(),
            durable: f.inner.data,
        },
        fail: fail.clone(),
    });
    let mut ws: Flaky = block_on(Workspace::open(content, logs, opts)).unwrap();
    assert_eq!(state(&mut ws), after);
}

#[test]
fn dirty_files_stay_dirty_when_their_sync_fails() {
    let (mut ws, fail) = flaky();
    let f = block_on(ws.create(ROOT_INO, b"f", Kind::File, 0o644, 0, 0, 0))
        .unwrap()
        .ino;
    let bytes = vec![7u8; 3 * INLINE_MAX as usize];
    block_on(ws.write(f, 0, &bytes)).unwrap();
    fail.set(true);
    assert_eq!(block_on(ws.sync()), Err(Errno::EIO));
    assert_eq!(block_on(ws.fsync(f)), Err(Errno::EIO));
    fail.set(false);
    block_on(ws.sync()).unwrap();
    let (content, logs, opts) = ws.into_parts();
    let logs = logs.map(|f| FlakyLog {
        inner: MemoryLogFile {
            data: f.inner.durable.clone(),
            durable: f.inner.durable,
        },
        fail: fail.clone(),
    });
    let mut ws: Flaky = block_on(Workspace::open(content, logs, opts)).unwrap();
    assert_eq!(
        ws.getattr(f).unwrap().size,
        bytes.len() as u64,
        "the size was logged at last"
    );
    let mut buf = vec![0; bytes.len()];
    block_on(ws.read(f, 0, &mut buf)).unwrap();
    assert_eq!(buf, bytes);
}

/// A content store with a quota: a write past `left` bytes fails the way a full OPFS origin does
/// (`QuotaExceededError`, which `js_err` turns into `Error::NoSpace`).
#[derive(Default)]
struct Quota {
    inner: MemoryContent,
    left: usize,
    /// Creates fail too (OpfsContent on a full origin).
    refuse_create: bool,
}

impl ContentStore for Quota {
    async fn create(&mut self, _ino: Ino) -> crate::Result<()> {
        if self.refuse_create {
            return Err(crate::Error::NoSpace(
                "QuotaExceededError: test quota".into(),
            ));
        }
        Ok(())
    }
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

/// A content store whose flush fails for one inode (on a full origin, an object that could not be
/// made: OpfsContent).
#[derive(Default)]
struct NoFlush {
    inner: MemoryContent,
    refused: std::rc::Rc<Cell<Ino>>,
}

impl ContentStore for NoFlush {
    async fn read(&mut self, ino: Ino, offset: u64, buf: &mut [u8]) -> crate::Result<usize> {
        self.inner.read(ino, offset, buf).await
    }
    async fn write(&mut self, ino: Ino, offset: u64, data: &[u8]) -> crate::Result<()> {
        self.inner.write(ino, offset, data).await
    }
    async fn truncate(&mut self, ino: Ino, size: u64) -> crate::Result<()> {
        self.inner.truncate(ino, size).await
    }
    async fn remove(&mut self, ino: Ino) -> crate::Result<()> {
        self.inner.remove(ino).await
    }
    async fn flush(&mut self, ino: Ino) -> crate::Result<()> {
        if ino == self.refused.get() {
            return Err(crate::Error::NoSpace(
                "injected: no room for its object".into(),
            ));
        }
        self.inner.flush(ino).await
    }
    async fn list(&mut self) -> crate::Result<Vec<Ino>> {
        self.inner.list().await
    }
}

#[test]
fn a_sync_with_a_file_that_cannot_be_made_logs_the_others_and_flushes_the_log() {
    let refused = std::rc::Rc::new(Cell::new(0));
    let store = NoFlush {
        refused: refused.clone(),
        ..Default::default()
    };
    let mut ws: Workspace<NoFlush, MemoryLogFile> =
        block_on(Workspace::open(store, Default::default(), opts())).unwrap();
    // A file past the inline limit whose object cannot be made, then a directory with a small file.
    let big = block_on(ws.create(ROOT_INO, b"big", Kind::File, 0o644, 0, 0, 0)).unwrap();
    block_on(ws.write(big.ino, 0, &vec![1; 3 * INLINE_MAX as usize])).unwrap();
    refused.set(big.ino);
    let d = block_on(ws.mkdir(ROOT_INO, b"d", 0o755, 0, 0)).unwrap();
    let small = block_on(ws.create(d.ino, b"small", Kind::File, 0o644, 0, 0, 0)).unwrap();
    block_on(ws.write(small.ino, 0, b"kept")).unwrap();
    assert_eq!(block_on(ws.sync()), Err(Errno::ENOSPC));
    // Not logged yet: its fsync, and its directory's, tell.
    assert_eq!(block_on(ws.fsync(big.ino)), Err(Errno::ENOSPC));
    assert_eq!(block_on(ws.fsync(ROOT_INO)), Err(Errno::ENOSPC));
    // A crash now: the directory and the small file's contents are there, not the big file (its
    // creation is logged with its contents, which are not durable).
    let durable = ws.log_files_mut().each_ref().map(|f| MemoryLogFile {
        data: f.durable.clone(),
        durable: f.durable.clone(),
    });
    let mut crashed = block_on(Workspace::open(
        ws.content_mut().inner.clone(),
        durable,
        opts(),
    ))
    .unwrap();
    let s = crashed.resolve(b"/workspace/d/small", true).unwrap();
    assert_eq!(read_all(&mut crashed, s), b"kept");
    assert_eq!(crashed.resolve(b"/workspace/big", true), Err(Errno::ENOENT));
    // With room again, the next sync logs it.
    refused.set(0);
    block_on(ws.sync()).unwrap();
    let durable = ws.log_files_mut().each_ref().map(|f| MemoryLogFile {
        data: f.durable.clone(),
        durable: f.durable.clone(),
    });
    let mut crashed = block_on(Workspace::open(
        ws.content_mut().inner.clone(),
        durable,
        opts(),
    ))
    .unwrap();
    let b = crashed.resolve(b"/workspace/big", true).unwrap();
    assert_eq!(read_all(&mut crashed, b), vec![1; 3 * INLINE_MAX as usize]);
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

#[test]
fn a_memory_store_with_a_limit_is_enospc_past_it_and_frees_on_unlink() {
    let limit = 3 * INLINE_MAX as usize;
    let store = MemoryContent::with_limit(limit);
    let mut ws: Ws = block_on(Workspace::open(store, Default::default(), opts())).unwrap();
    let new = |ws: &mut Ws, name: &[u8]| {
        block_on(ws.create(ROOT_INO, name, Kind::File, 0o644, 0, 0, 0))
            .unwrap()
            .ino
    };
    let a = new(&mut ws, b"a");
    let full = vec![3; limit];
    assert_eq!(block_on(ws.write(a, 0, &full)), Ok(limit));
    // A write past the limit: ENOSPC, nothing changed.
    assert_eq!(
        block_on(ws.write(a, limit as u64, b"x")),
        Err(Errno::ENOSPC)
    );
    assert_eq!(ws.getattr(a).unwrap().size, limit as u64);
    let mut back = vec![0; limit];
    assert_eq!(block_on(ws.read(a, 0, &mut back)), Ok(limit));
    assert_eq!(back, full);
    // A truncate up is sparse (as on tmpfs): no bytes held, until written.
    let sparse = new(&mut ws, b"sparse");
    let huge = SetAttr {
        size: Some(1 << 40),
        ..Default::default()
    };
    assert!(block_on(ws.setattr(sparse, huge)).is_ok());
    assert_eq!(
        block_on(ws.write(sparse, (1 << 40) - 1, b"x")),
        Err(Errno::ENOSPC)
    );
    // A small file growing past INLINE_MAX moves to the store: no room there, so it stays
    // inline, intact.
    let b = new(&mut ws, b"b");
    assert_eq!(block_on(ws.write(b, 0, b"small")), Ok(5));
    let more = vec![4; INLINE_MAX as usize];
    assert_eq!(block_on(ws.write(b, 5, &more)), Err(Errno::ENOSPC));
    let mut small = [0; 8];
    assert_eq!(block_on(ws.read(b, 0, &mut small)), Ok(5));
    assert_eq!(&small[..5], b"small");
    assert_eq!(ws.getattr(b).unwrap().size, 5);
    // Unlinking frees the room.
    block_on(ws.unlink(ROOT_INO, b"a", false)).unwrap();
    assert_eq!(ws.content_mut().used(), 0);
    assert_eq!(block_on(ws.write(b, 5, &more)), Ok(more.len()));
    assert_eq!(ws.content_mut().used(), 5 + more.len());
}

/// An inline file that grows past INLINE_MAX in a full store: the write gets ENOSPC and the file
/// keeps its contents, inline (its object could not be created, or not written).
#[test]
fn a_file_that_cannot_leave_inline_keeps_its_contents() {
    for refuse_create in [true, false] {
        let quota = Quota {
            left: 0,
            refuse_create,
            ..Default::default()
        };
        let mut ws: Workspace<Quota, MemoryLogFile> =
            block_on(Workspace::open(quota, Default::default(), opts())).unwrap();
        let a = block_on(ws.create(ROOT_INO, b"grows", Kind::File, 0o644, 1000, 1000, 0)).unwrap();
        let small = vec![1; 100];
        assert_eq!(block_on(ws.write(a.ino, 0, &small)), Ok(small.len()));
        let big = vec![2; INLINE_MAX as usize];
        assert_eq!(
            block_on(ws.write(a.ino, small.len() as u64, &big)),
            Err(Errno::ENOSPC),
            "refuse_create {refuse_create}"
        );
        let mut back = vec![0; 200];
        assert_eq!(block_on(ws.read(a.ino, 0, &mut back)), Ok(small.len()));
        assert_eq!(&back[..small.len()], &small[..]);
        assert_eq!(ws.getattr(a.ino).unwrap().size, small.len() as u64);
        // Small writes go on inline.
        assert_eq!(block_on(ws.write(a.ino, 100, &[3; 10])), Ok(10));
        assert_eq!(block_on(ws.fsync(a.ino)), Ok(()));
    }
}

/// A content store that records the inodes [`ContentStore::released`] reports.
#[derive(Default)]
struct Releases {
    inner: MemoryContent,
    released: Vec<Ino>,
}

impl ContentStore for Releases {
    async fn read(&mut self, ino: Ino, offset: u64, buf: &mut [u8]) -> crate::Result<usize> {
        self.inner.read(ino, offset, buf).await
    }
    async fn write(&mut self, ino: Ino, offset: u64, data: &[u8]) -> crate::Result<()> {
        self.inner.write(ino, offset, data).await
    }
    async fn truncate(&mut self, ino: Ino, size: u64) -> crate::Result<()> {
        self.inner.truncate(ino, size).await
    }
    async fn remove(&mut self, ino: Ino) -> crate::Result<()> {
        self.inner.remove(ino).await
    }
    async fn released(&mut self, ino: Ino) -> crate::Result<()> {
        self.released.push(ino);
        Ok(())
    }
    async fn flush(&mut self, ino: Ino) -> crate::Result<()> {
        self.inner.flush(ino).await
    }
    async fn list(&mut self) -> crate::Result<Vec<Ino>> {
        self.inner.list().await
    }
}

#[test]
fn the_last_unpin_of_a_linked_object_file_releases_it() {
    let mut ws: Workspace<Releases, MemoryLogFile> = block_on(Workspace::open(
        Releases::default(),
        Default::default(),
        opts(),
    ))
    .unwrap();
    let big = block_on(ws.create(ROOT_INO, b"big", Kind::File, 0o644, 1000, 1000, 0))
        .unwrap()
        .ino;
    let small = block_on(ws.create(ROOT_INO, b"small", Kind::File, 0o644, 1000, 1000, 0))
        .unwrap()
        .ino;
    let gone = block_on(ws.create(ROOT_INO, b"gone", Kind::File, 0o644, 1000, 1000, 0))
        .unwrap()
        .ino;
    for ino in [big, small, gone] {
        ws.pin(ino).unwrap();
        ws.pin(ino).unwrap();
    }
    block_on(ws.write(big, 0, &vec![1; 2 * INLINE_MAX as usize])).unwrap(); // an object
    block_on(ws.write(small, 0, b"inline")).unwrap();
    block_on(ws.write(gone, 0, &vec![2; 2 * INLINE_MAX as usize])).unwrap();
    for ino in [big, small, gone] {
        block_on(ws.unpin(ino)).unwrap(); // still open once
    }
    assert!(ws.content().released.is_empty());
    block_on(ws.unlink(ROOT_INO, b"gone", false)).unwrap();
    for ino in [big, small, gone] {
        block_on(ws.unpin(ino)).unwrap();
    }
    // Only the linked file with an object: an inline file has none, an unlinked one is deleted.
    assert_eq!(ws.content().released, vec![big]);
    assert_eq!(read_all_of(&mut ws, big), vec![1; 2 * INLINE_MAX as usize]);
}

fn read_all_of<C: ContentStore>(ws: &mut Workspace<C, MemoryLogFile>, ino: Ino) -> Vec<u8> {
    let mut buf = vec![0; 4 * INLINE_MAX as usize];
    let n = block_on(ws.read(ino, 0, &mut buf)).unwrap();
    buf.truncate(n);
    buf
}

/// A setattr that changes the mode or the owner alone is a change too (host processes drop their cache of the file by
/// it: a guest's chmod +x, then a host process's spawn of the script); atime alone is not.
#[test]
fn setattr_of_mode_or_owner_alone_is_an_event() {
    let mut ws = fresh();
    let f = mkfile(&mut ws, ROOT_INO, "f.sh", b"#!/bin/sh\n");
    let d = block_on(ws.mkdir(ROOT_INO, b"d", 0o755, 0, 0)).unwrap().ino;
    for (ino, set, dir) in [
        (
            f,
            SetAttr {
                perm: Some(0o755),
                ..Default::default()
            },
            false,
        ),
        (
            f,
            SetAttr {
                uid: Some(7),
                ..Default::default()
            },
            false,
        ),
        (
            f,
            SetAttr {
                gid: Some(8),
                ..Default::default()
            },
            false,
        ),
        (
            d,
            SetAttr {
                perm: Some(0o700),
                ..Default::default()
            },
            true,
        ),
    ] {
        ws.take_events();
        block_on(ws.setattr(ino, set)).unwrap();
        let path = if dir {
            b"/workspace/d".to_vec()
        } else {
            b"/workspace/f.sh".to_vec()
        };
        assert_eq!(
            ws.take_events(),
            [Event {
                kind: EventKind::Modify,
                path,
                dir
            }]
        );
    }
    ws.take_events();
    block_on(ws.setattr(
        f,
        SetAttr {
            atime: Some(TimeSet::Now),
            ..Default::default()
        },
    ))
    .unwrap();
    assert!(ws.take_events().is_empty());
}

// ---- a log whose snapshot lost most of its nodes ----

/// 400 files of 12 KiB (inline, in the log) in /d, the log compacted (its snapshot holds them all),
/// then 300 of them unlinked and the log flushed: `(ws, the files kept)`.
fn most_of_a_snapshot_unlinked() -> (Ws, Vec<(String, Vec<u8>)>) {
    let mut ws = fresh();
    let d = block_on(ws.mkdir(ROOT_INO, b"d", 0o755, 1000, 1000))
        .unwrap()
        .ino;
    let mut kept = Vec::new();
    for i in 0..400 {
        let data = vec![(i % 251) as u8; 12 << 10];
        mkfile(&mut ws, d, &format!("f{i}"), &data);
        if i % 4 == 0 {
            kept.push((format!("f{i}"), data));
        }
    }
    block_on(ws.compact()).unwrap();
    for i in (0..400).filter(|i| i % 4 != 0) {
        block_on(ws.unlink(d, format!("f{i}").as_bytes(), false)).unwrap();
    }
    let f0 = ws.lookup(d, b"f0").unwrap().ino;
    block_on(ws.fsync(f0)).unwrap();
    (ws, kept)
}

fn log_lens(ws: &mut Ws) -> [usize; 2] {
    ws.log_files_mut().each_ref().map(|f| f.data.len())
}

fn kept_there(ws: &mut Ws, kept: &[(String, Vec<u8>)]) {
    let d = ws.lookup(ROOT_INO, b"d").unwrap().ino;
    assert_eq!(names(ws, d).len(), kept.len());
    for (name, data) in kept {
        let ino = ws.lookup(d, name.as_bytes()).unwrap().ino;
        assert_eq!(&read_all(ws, ino), data, "{name}");
    }
}

#[test]
fn a_log_whose_snapshot_lost_most_of_its_nodes_is_compacted() {
    let (mut ws, kept) = most_of_a_snapshot_unlinked();
    let before = log_lens(&mut ws).into_iter().max().unwrap();
    assert!(before > 4 << 20, "{before}");
    // The unlinks' records are far less than the snapshot: before no compaction.
    block_on(ws.sync()).unwrap();
    let after = log_lens(&mut ws);
    assert!(
        after.iter().all(|&n| n < before / 3),
        "{after:?} of {before}"
    );
    for crash in [false, true] {
        ws = reopen(ws, crash);
        kept_there(&mut ws, &kept);
    }
}

#[test]
fn a_crash_in_that_compaction_opens_either_log() {
    let (mut ws, kept) = most_of_a_snapshot_unlinked();
    // What is durable before the sync, and after its compaction.
    let durable = |ws: &mut Ws| {
        ws.log_files_mut().each_ref().map(|f| MemoryLogFile {
            data: f.durable.clone(),
            durable: f.durable.clone(),
        })
    };
    let before = durable(&mut ws);
    block_on(ws.sync()).unwrap();
    let after = durable(&mut ws);
    // The compaction wrote the other file and emptied the one it had.
    let new = (0..2)
        .find(|&i| !after[i].data.is_empty() && after[i].data != before[i].data)
        .expect("a compacted file");
    assert!(after[1 - new].data.is_empty());
    let content = ws.content_mut().clone();
    // Torn in its snapshot (before its flush): the old log, its unlinks with it. Whole, the old one
    // not emptied yet: the new one, a later generation.
    let half = after[new].data.len() / 2;
    for torn in [true, false] {
        let mut logs = before.clone();
        let data = if torn {
            after[new].data[..half].to_vec()
        } else {
            after[new].data.clone()
        };
        logs[new] = MemoryLogFile {
            data: data.clone(),
            durable: data,
        };
        let mut ws = block_on(Workspace::open(content.clone(), logs, opts())).unwrap();
        kept_there(&mut ws, &kept);
    }
}

#[test]
fn that_compaction_without_room_leaves_the_log_as_it_was() {
    let full = std::rc::Rc::new(Cell::new(false));
    let refused = std::rc::Rc::new(Cell::new(0));
    let logs = [0, 1].map(|_| NoRoomLog {
        full: full.clone(),
        refused: refused.clone(),
        ..Default::default()
    });
    let mut ws = block_on(Workspace::open(MemoryContent::default(), logs, opts())).unwrap();
    for i in 0..400 {
        let a = block_on(ws.create(
            ROOT_INO,
            format!("f{i}").as_bytes(),
            Kind::File,
            0o644,
            0,
            0,
            0,
        ))
        .unwrap();
        block_on(ws.write(a.ino, 0, &[i as u8; 12 << 10])).unwrap();
    }
    block_on(ws.compact()).unwrap();
    for i in 1..400 {
        block_on(ws.unlink(ROOT_INO, format!("f{i}").as_bytes(), false)).unwrap();
    }
    full.set(true);
    block_on(ws.sync()).unwrap();
    assert_eq!(refused.get(), 1);
    // The old log, durable, with the unlinks.
    let durable = ws.log_files_mut().each_ref().map(|f| MemoryLogFile {
        data: f.inner.durable.clone(),
        durable: f.inner.durable.clone(),
    });
    let mut crashed = block_on(Workspace::open(ws.content_mut().clone(), durable, opts())).unwrap();
    assert_eq!(names(&crashed, ROOT_INO), ["f0"]);
    let f0 = crashed.lookup(ROOT_INO, b"f0").unwrap().ino;
    assert_eq!(read_all(&mut crashed, f0), vec![0u8; 12 << 10]);
}

/// A content store whose writes reach storage at a flush (OpfsContent's objects made in the
/// background, their bytes held until then): `stored` is what a state rebuilt from storage has.
#[derive(Default)]
struct Unflushed {
    inner: MemoryContent,
    stored: MemoryContent,
}

impl ContentStore for Unflushed {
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
        match self.inner.objects.get(&ino) {
            Some(o) => self.stored.objects.insert(ino, o.clone()),
            None => self.stored.objects.remove(&ino),
        };
        Ok(())
    }
    async fn list(&mut self) -> crate::Result<Vec<Ino>> {
        self.inner.list().await
    }
}

/// The state another FS Worker opens from the log's records (all of them written: a tab taking
/// the workspace over, a page that crashed) and what reached storage: what no sync logged is not
/// there.
fn rebuilt(ws: &mut Workspace<Unflushed, MemoryLogFile>) -> Ws {
    let logs = ws.log_files_mut().each_ref().map(|f| MemoryLogFile {
        data: f.data.clone(),
        durable: f.data.clone(),
    });
    block_on(Workspace::open(ws.content().stored.clone(), logs, opts())).unwrap()
}

fn unflushed() -> Workspace<Unflushed, MemoryLogFile> {
    block_on(Workspace::open(
        Unflushed::default(),
        Default::default(),
        opts(),
    ))
    .unwrap()
}

#[test]
fn a_file_truncated_and_written_is_logged_at_its_last_close() {
    // How npm writes package.json (open with O_TRUNC, write, close): inline, and with an object.
    let mut ws = unflushed();
    let mut files = Vec::new();
    for (name, old, new) in [
        (
            "package.json",
            b"{}".to_vec(),
            b"{\"name\":\"new\"}".to_vec(),
        ),
        (
            "package-lock.json",
            vec![1; 2 * INLINE_MAX as usize],
            vec![7; 3 * INLINE_MAX as usize],
        ),
    ] {
        let a = block_on(ws.create(ROOT_INO, name.as_bytes(), Kind::File, 0o644, 0, 0, 0)).unwrap();
        block_on(ws.write(a.ino, 0, &old)).unwrap();
        files.push((a.ino, name, new));
    }
    block_on(ws.sync()).unwrap();
    for (ino, _, new) in &files {
        ws.pin(*ino).unwrap();
        let size_0 = SetAttr {
            size: Some(0),
            ..Default::default()
        };
        block_on(ws.setattr(*ino, size_0)).unwrap();
        block_on(ws.write(*ino, 0, new)).unwrap();
        // (another fid: logged at the last close)
        ws.pin(*ino).unwrap();
        block_on(ws.unpin(*ino)).unwrap();
        assert!(ws.is_dirty(*ino));
        block_on(ws.unpin(*ino)).unwrap();
        assert!(!ws.is_dirty(*ino));
    }
    let mut other = rebuilt(&mut ws);
    for (_, name, new) in &files {
        let f = other
            .resolve(format!("/workspace/{name}").as_bytes(), true)
            .unwrap();
        assert_eq!(read_all(&mut other, f), *new, "{name}");
    }
}

#[test]
fn a_new_file_is_absent_until_a_sync_logs_it_whole() {
    // npm install's thousands of new files: no commit at their creation nor at each close; before
    // the sync, a state rebuilt from the log has no such file rather than an empty one.
    let mut ws = unflushed();
    let a = block_on(ws.create(ROOT_INO, b"new.js", Kind::File, 0o644, 0, 0, 0)).unwrap();
    ws.pin(a.ino).unwrap();
    block_on(ws.write(a.ino, 0, b"module.exports = 1\n")).unwrap();
    block_on(ws.unpin(a.ino)).unwrap();
    assert!(ws.is_dirty(a.ino));
    let other = rebuilt(&mut ws);
    assert_eq!(
        other.resolve(b"/workspace/new.js", true),
        Err(Errno::ENOENT)
    );
    block_on(ws.sync()).unwrap();
    let mut other = rebuilt(&mut ws);
    let f = other.resolve(b"/workspace/new.js", true).unwrap();
    assert_eq!(read_all(&mut other, f), b"module.exports = 1\n");
}

#[test]
fn a_sync_of_the_closed_files_logs_them_and_leaves_the_open_ones_dirty() {
    // The FS Worker's sync shortly after a burst of writes: npm's files written and closed.
    let mut ws = unflushed();
    let mut files = Vec::new();
    for (name, data) in [
        ("a.js", b"module.exports = 1\n".to_vec()),
        ("b.js", vec![3; 2 * INLINE_MAX as usize]),
        ("open.log", vec![5; 2 * INLINE_MAX as usize]),
    ] {
        let f = block_on(ws.create(ROOT_INO, name.as_bytes(), Kind::File, 0o644, 0, 0, 0)).unwrap();
        ws.pin(f.ino).unwrap();
        block_on(ws.write(f.ino, 0, &data)).unwrap();
        if name != "open.log" {
            block_on(ws.unpin(f.ino)).unwrap();
        }
        files.push((f.ino, name, data));
    }
    block_on(ws.sync_closed()).unwrap();
    let open = files[2].0;
    assert!(files[..2].iter().all(|(ino, _, _)| !ws.is_dirty(*ino)));
    assert!(ws.is_dirty(open));
    let mut other = rebuilt(&mut ws);
    for (_, name, data) in &files[..2] {
        let f = other
            .resolve(format!("/workspace/{name}").as_bytes(), true)
            .unwrap();
        assert_eq!(read_all(&mut other, f), *data, "{name}");
    }
    // (still open: absent, its creation logged with its bytes later)
    assert_eq!(
        other.resolve(b"/workspace/open.log", true),
        Err(Errno::ENOENT)
    );
    // Closed, it goes at the next one.
    block_on(ws.unpin(open)).unwrap();
    block_on(ws.sync_closed()).unwrap();
    assert!(!ws.is_dirty(open));
    let mut other = rebuilt(&mut ws);
    let f = other.resolve(b"/workspace/open.log", true).unwrap();
    assert_eq!(read_all(&mut other, f), files[2].2);
}

#[test]
fn a_rename_over_a_file_logs_its_source_first() {
    // write-file-atomic (package-lock.json): a temp file written and closed, renamed over the file.
    let mut ws = unflushed();
    let old =
        block_on(ws.create(ROOT_INO, b"package-lock.json", Kind::File, 0o644, 0, 0, 0)).unwrap();
    block_on(ws.write(old.ino, 0, &vec![1; 2 * INLINE_MAX as usize])).unwrap();
    block_on(ws.sync()).unwrap();
    let new = vec![9; 3 * INLINE_MAX as usize];
    let tmp = block_on(ws.create(
        ROOT_INO,
        b"package-lock.json.1a2b",
        Kind::File,
        0o644,
        0,
        0,
        0,
    ))
    .unwrap();
    ws.pin(tmp.ino).unwrap();
    block_on(ws.write(tmp.ino, 0, &new)).unwrap();
    block_on(ws.unpin(tmp.ino)).unwrap();
    block_on(ws.rename(
        ROOT_INO,
        b"package-lock.json.1a2b",
        ROOT_INO,
        b"package-lock.json",
    ))
    .unwrap();
    assert!(!ws.is_dirty(tmp.ino));
    let mut other = rebuilt(&mut ws);
    let f = other
        .resolve(b"/workspace/package-lock.json", true)
        .unwrap();
    assert_eq!(read_all(&mut other, f), new);
    assert_eq!(names(&other, ROOT_INO), ["package-lock.json"]);
}

#[test]
fn a_create_in_a_big_directory_costs_what_it_costs_in_a_small_one() {
    // A change in a directory logs its node: a copy of its every entry made it O(entries), and
    // git's checkout of a repository with 25,000 files in one directory O(n²).
    let n = 6_000;
    let timed = |dirs: usize| {
        let mut ws = fresh();
        let inos: Vec<Ino> = (0..dirs)
            .map(|d| {
                block_on(ws.mkdir(ROOT_INO, format!("d{d}").as_bytes(), 0o755, 0, 0))
                    .unwrap()
                    .ino
            })
            .collect();
        let t = std::time::Instant::now();
        for i in 0..n {
            let name = format!("file-{i}");
            block_on(ws.create(inos[i % dirs], name.as_bytes(), Kind::File, 0o644, 0, 0, 0))
                .unwrap();
        }
        let took = t.elapsed();
        let ws = reopen(ws, false);
        assert_eq!(names(&ws, inos[0]).len(), n / dirs);
        let f = ws.resolve(b"/workspace/d0/file-0", true).unwrap();
        assert_eq!(ws.getattr(f).unwrap().kind, Kind::File);
        took
    };
    let (one, many) = (timed(1), timed(100));
    assert!(
        one < many * 4,
        "{n} creates: {one:?} in one directory, {many:?} over 100"
    );
}
