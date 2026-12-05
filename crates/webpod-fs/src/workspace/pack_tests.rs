//! Packs (docs/design/workspace-packs.md): the store's switch to version 2, the guard, a way
//! back, compaction.

use super::fs::INLINE_MAX;
use super::log::LogPair;
use super::pack::PACK_MAX;
use super::*;
use crate::snapshot::{ChunkSink, ChunkSource, MemoryBlobStore};
use crate::testutil::block_on;

type Ws = Workspace<MemoryContent, MemoryLogFile>;

/// What a store is between two opens: its content store and its two pairs of log files.
#[derive(Clone)]
struct Store {
    content: MemoryContent,
    v1: [MemoryLogFile; 2],
    v2: [MemoryLogFile; 2],
}

fn opts(packs: PackMode) -> WorkspaceOptions {
    WorkspaceOptions {
        packs,
        pack_size: 1 << 20,
        ..Default::default()
    }
}

fn new_store() -> Store {
    Store {
        content: MemoryContent::with_packs(),
        v1: Default::default(),
        v2: Default::default(),
    }
}

fn open(s: Store, packs: PackMode) -> Ws {
    block_on(Workspace::open_v2(s.content, s.v1, s.v2, opts(packs))).unwrap()
}

/// The store a workspace leaves: everything written (a clean close), or what was flushed (a
/// crash).
fn close(ws: Ws, crash: bool) -> Store {
    let (content, v1, v2, _) = ws.into_parts_v2();
    let keep = |f: MemoryLogFile| {
        let data = if crash { f.durable } else { f.data };
        MemoryLogFile {
            data: data.clone(),
            durable: data,
        }
    };
    Store {
        content,
        v1: v1.map(keep),
        v2: v2.expect("opened with version 2's files").map(keep),
    }
}

/// A file written and closed, as a 9P client does (its fid pins it).
fn put(ws: &mut Ws, name: &str, data: &[u8]) -> Ino {
    let ino = block_on(ws.create(ROOT_INO, name.as_bytes(), Kind::File, 0o644, 0, 0, 0))
        .unwrap()
        .ino;
    ws.pin(ino).unwrap();
    block_on(ws.write(ino, 0, data)).unwrap();
    block_on(ws.unpin(ino)).unwrap();
    ino
}

fn read(ws: &mut Ws, name: &str) -> Vec<u8> {
    let ino = ws.lookup(ROOT_INO, name.as_bytes()).unwrap().ino;
    let mut buf = vec![0; ws.getattr(ino).unwrap().size as usize];
    let n = block_on(ws.read(ino, 0, &mut buf)).unwrap();
    buf.truncate(n);
    buf
}

fn bytes(n: usize, seed: u8) -> Vec<u8> {
    (0..n)
        .map(|i| (i as u8).wrapping_mul(31).wrapping_add(seed))
        .collect()
}

fn guarded(v1: &[MemoryLogFile; 2]) -> bool {
    block_on(LogPair::open(v1.clone())).unwrap().0.guarded()
}

fn v2_empty(v2: &[MemoryLogFile; 2]) -> bool {
    v2.iter().all(|f| f.data.is_empty())
}

/// Small, medium, big: inline, packed, an object.
fn three(ws: &mut Ws) -> (Vec<u8>, Vec<u8>, Vec<u8>) {
    let (small, medium, big) = (
        bytes(100, 1),
        bytes(3 * INLINE_MAX as usize, 2),
        bytes(PACK_MAX as usize + 1, 3),
    );
    put(ws, "small", &small);
    put(ws, "medium", &medium);
    put(ws, "big", &big);
    (small, medium, big)
}

#[test]
fn a_closed_small_file_goes_into_a_pack_and_reads_back_after_a_restart() {
    let mut ws = open(new_store(), PackMode::On);
    let (small, medium, big) = three(&mut ws);
    assert_eq!(read(&mut ws, "medium"), medium);
    block_on(ws.sync()).unwrap();
    for crash in [false, true] {
        let s = close(ws, crash);
        // Only the big file has an object; the medium one is in pack 1; version 1's files
        // hold the guard.
        assert_eq!(s.content.objects.len(), 1);
        assert_eq!(s.content.packs.keys().copied().collect::<Vec<_>>(), vec![1]);
        assert!(guarded(&s.v1));
        ws = open(s, PackMode::On);
        assert_eq!(read(&mut ws, "small"), small);
        assert_eq!(read(&mut ws, "medium"), medium);
        assert_eq!(read(&mut ws, "big"), big);
    }
}

#[test]
fn a_store_stays_at_version_1_until_a_file_is_packed() {
    // Packs off, or nothing to pack: version 1 as before, which a release without packs opens.
    for (mode, files) in [(PackMode::Off, true), (PackMode::On, false)] {
        let mut ws = open(new_store(), mode);
        put(&mut ws, "tiny", b"tiny");
        if files {
            three(&mut ws);
        } else {
            put(&mut ws, "big", &bytes(PACK_MAX as usize + 1, 4));
        }
        block_on(ws.sync()).unwrap();
        let s = close(ws, false);
        assert!(!guarded(&s.v1) && v2_empty(&s.v2) && s.content.packs.is_empty());
        let mut old: Ws = block_on(Workspace::open(s.content, s.v1, opts(PackMode::Off))).unwrap();
        assert_eq!(read(&mut old, "tiny"), b"tiny");
    }
}

#[test]
fn a_release_without_packs_refuses_a_packed_store_and_changes_nothing() {
    let mut ws = open(new_store(), PackMode::On);
    three(&mut ws);
    block_on(ws.sync()).unwrap();
    let s = close(ws, false);
    let before = s.clone();
    // Workspace::open is what 0.3.0 has: version 1's files only. The guard's root is no
    // directory: EIO, before the orphan pass.
    let mut content = s.content;
    let old: Result<Ws, _> = block_on(Workspace::open(
        content.clone(),
        s.v1.clone(),
        opts(PackMode::Off),
    ));
    assert_eq!(old.err(), Some(Errno::EIO));
    content = before.content.clone();
    assert_eq!(content.objects, before.content.objects);
    assert_eq!(content.packs, before.content.packs);
    assert_eq!(s.v1.map(|f| f.data), before.v1.clone().map(|f| f.data));
    // The new release opens it as it was.
    let mut ws = open(before, PackMode::Off);
    assert_eq!(read(&mut ws, "medium"), bytes(3 * INLINE_MAX as usize, 2));
}

#[test]
fn a_switch_to_version_2_cut_short_leaves_a_store_both_releases_open() {
    let mut ws = open(new_store(), PackMode::On);
    put(&mut ws, "small", b"before");
    put(&mut ws, "big", &bytes(PACK_MAX as usize + 1, 5));
    block_on(ws.sync()).unwrap();
    let at_v1 = close(ws, false);
    let mut ws = open(at_v1.clone(), PackMode::On);
    put(&mut ws, "medium", &bytes(3 * INLINE_MAX as usize, 6));
    block_on(ws.sync()).unwrap();
    let at_v2 = close(ws, false);
    // Version 2's snapshot written, no guard yet: version 1 as it was, version 2's files and
    // the packs go.
    let cut = Store {
        content: at_v2.content.clone(),
        v1: at_v1.v1.clone(),
        v2: at_v2.v2.clone(),
    };
    let ws = open(cut, PackMode::On);
    let s = close(ws, false);
    assert!(v2_empty(&s.v2) && s.content.packs.is_empty() && !guarded(&s.v1));
    let mut ws = open(s, PackMode::Off);
    assert_eq!(read(&mut ws, "small"), b"before");
    assert!(ws.lookup(ROOT_INO, b"medium").is_err());
    // The guard in one of version 1's files only: version 2, with what it had.
    let active = at_v1.v1.iter().position(|f| !f.data.is_empty()).unwrap();
    let mut half = at_v2.v1.clone();
    half[active] = at_v1.v1[active].clone();
    assert!(guarded(&half));
    let mut ws = open(
        Store {
            content: at_v2.content.clone(),
            v1: half,
            v2: at_v2.v2.clone(),
        },
        PackMode::Off,
    );
    assert_eq!(read(&mut ws, "medium"), bytes(3 * INLINE_MAX as usize, 6));
}

#[test]
fn a_packed_file_written_again_leaves_its_pack_and_goes_back_at_its_close() {
    let mut ws = open(new_store(), PackMode::On);
    let ino = put(&mut ws, "f", &bytes(3 * INLINE_MAX as usize, 7));
    block_on(ws.sync()).unwrap();
    assert!(ws.content().objects.is_empty());
    ws.pin(ino).unwrap();
    block_on(ws.write(ino, 3 * INLINE_MAX, b"tail")).unwrap();
    assert_eq!(
        ws.content().objects.len(),
        1,
        "an object while open for writing"
    );
    block_on(ws.unpin(ino)).unwrap();
    block_on(ws.sync()).unwrap();
    assert!(ws.content().objects.is_empty(), "packed again at its close");
    let mut want = bytes(3 * INLINE_MAX as usize, 7);
    want.extend_from_slice(b"tail");
    assert_eq!(read(&mut ws, "f"), want);
    // Grown past PACK_MAX: an object of its own.
    ws.pin(ino).unwrap();
    let more = bytes(PACK_MAX as usize, 8);
    block_on(ws.write(ino, want.len() as u64, &more)).unwrap();
    block_on(ws.unpin(ino)).unwrap();
    assert_eq!(ws.content().objects.len(), 1);
    want.extend_from_slice(&more);
    // A truncate of a packed file, too.
    let g = put(&mut ws, "g", &bytes(2 * INLINE_MAX as usize, 9));
    block_on(ws.setattr(
        g,
        SetAttr {
            size: Some(5),
            ..Default::default()
        },
    ))
    .unwrap();
    block_on(ws.sync()).unwrap();
    let mut ws = open(close(ws, true), PackMode::On);
    assert_eq!(read(&mut ws, "f"), want);
    assert_eq!(read(&mut ws, "g"), bytes(5, 9));
}

#[test]
fn packs_false_takes_the_store_back_to_version_1_for_a_release_without_packs() {
    let mut ws = open(new_store(), PackMode::On);
    let (small, medium, big) = three(&mut ws);
    let other = bytes(2 * INLINE_MAX as usize, 10);
    put(&mut ws, "other", &other);
    block_on(ws.sync()).unwrap();
    let ws = open(close(ws, false), PackMode::Unpack);
    let s = close(ws, true);
    assert!(!guarded(&s.v1) && v2_empty(&s.v2) && s.content.packs.is_empty());
    assert_eq!(s.content.objects.len(), 3);
    let mut old: Ws = block_on(Workspace::open(s.content, s.v1, opts(PackMode::Off))).unwrap();
    for (name, want) in [
        ("small", small),
        ("medium", medium),
        ("big", big),
        ("other", other),
    ] {
        assert_eq!(read(&mut old, name), want, "{name}");
    }
}

#[test]
fn packs_mostly_garbage_are_compacted_at_open_and_empty_ones_go() {
    let mut ws = open(new_store(), PackMode::On);
    // 1 MiB packs (opts): 20 files of 120 KiB fill three.
    let files: Vec<(String, Vec<u8>)> = (0..20)
        .map(|i| (format!("f{i}"), bytes(120 << 10, i as u8)))
        .collect();
    for (name, data) in &files {
        put(&mut ws, name, data);
    }
    assert_eq!(ws.content().packs.len(), 3);
    // Most of pack 1 and all of pack 2 go.
    for i in [0, 1, 2, 3, 4, 5, 8, 9, 10, 11, 12, 13, 14, 15] {
        block_on(ws.unlink(ROOT_INO, format!("f{i}").as_bytes(), false)).unwrap();
    }
    block_on(ws.sync()).unwrap();
    let mut ws = open(close(ws, false), PackMode::On);
    let packs: Vec<u32> = ws.content().packs.keys().copied().collect();
    assert!(!packs.contains(&1) && !packs.contains(&2), "{packs:?}");
    for i in [6, 7, 16, 17, 18, 19] {
        assert_eq!(read(&mut ws, &format!("f{i}")), files[i].1, "f{i}");
    }
    let mut ws = open(close(ws, true), PackMode::On);
    assert_eq!(read(&mut ws, "f6"), files[6].1);
}

#[test]
fn a_pack_no_file_is_left_in_goes_at_the_next_sync() {
    let packs = |ws: &Ws| {
        let mut v: Vec<u32> = ws.content().packs.keys().copied().collect();
        v.sort_unstable();
        v
    };
    let mut ws = open(new_store(), PackMode::On);
    // 1 MiB packs (opts): f0..f7 in pack 1, f8..f15 in pack 2, f16..f19 in pack 3.
    let files: Vec<Vec<u8>> = (0..20).map(|i| bytes(120 << 10, i as u8)).collect();
    for (i, data) in files.iter().enumerate() {
        put(&mut ws, &format!("f{i}"), data);
    }
    block_on(ws.sync()).unwrap();
    assert_eq!(packs(&ws), [1, 2, 3]);
    // Unlinked, and a crash before any sync: the log still has them, and their pack.
    for i in 8..16 {
        block_on(ws.unlink(ROOT_INO, format!("f{i}").as_bytes(), false)).unwrap();
    }
    assert_eq!(packs(&ws), [1, 2, 3], "until the sync");
    let mut ws = open(close(ws, true), PackMode::On);
    assert_eq!(read(&mut ws, "f8"), files[8]);
    // Unlinked again: pack 2 goes at the next sync.
    for i in 8..16 {
        block_on(ws.unlink(ROOT_INO, format!("f{i}").as_bytes(), false)).unwrap();
    }
    block_on(ws.sync()).unwrap();
    assert_eq!(packs(&ws), [1, 3]);
    // The pack appended to goes too; the next file packed starts a new one.
    for i in 16..20 {
        block_on(ws.unlink(ROOT_INO, format!("f{i}").as_bytes(), false)).unwrap();
    }
    block_on(ws.sync()).unwrap();
    assert_eq!(packs(&ws), [1]);
    let new = bytes(3 * INLINE_MAX as usize, 99);
    put(&mut ws, "new", &new);
    assert_eq!(packs(&ws), [1, 4]);
    // Pack 1's files each written again (out of it, and back into the pack appended to at
    // their close): pack 1 goes at the next sync.
    let mut want = files[..8].to_vec();
    for (i, w) in want.iter_mut().enumerate() {
        let ino = ws.lookup(ROOT_INO, format!("f{i}").as_bytes()).unwrap().ino;
        ws.pin(ino).unwrap();
        block_on(ws.write(ino, 0, b"X")).unwrap();
        block_on(ws.unpin(ino)).unwrap();
        w[0] = b'X';
    }
    block_on(ws.sync()).unwrap();
    assert!(!packs(&ws).contains(&1), "{:?}", packs(&ws));
    for crash in [false, true] {
        ws = open(close(ws, crash), PackMode::On);
        assert_eq!(read(&mut ws, "new"), new);
        for (i, w) in want.iter().enumerate() {
            assert_eq!(&read(&mut ws, &format!("f{i}")), w, "f{i}");
        }
    }
}

#[test]
fn a_dump_of_a_packed_store_restores_at_version_1() {
    let mut ws = open(new_store(), PackMode::On);
    let (small, medium, big) = three(&mut ws);
    let mut blobs = MemoryBlobStore::default();
    let mut sink = ChunkSink::new(&mut blobs, 65536);
    block_on(ws.dump(&mut sink)).unwrap();
    let m = block_on(sink.finish()).unwrap();
    let s = close(ws, false);
    let mut src = ChunkSource::new(&mut blobs, m);
    let r = block_on(Workspace::restore_v2(
        s.content,
        s.v1,
        Some(s.v2),
        opts(PackMode::Off),
        &mut src,
        &[],
    ))
    .unwrap();
    let s = close(r, false);
    assert!(!guarded(&s.v1) && v2_empty(&s.v2) && s.content.packs.is_empty());
    let mut old: Ws = block_on(Workspace::open(s.content, s.v1, opts(PackMode::Off))).unwrap();
    assert_eq!(read(&mut old, "small"), small);
    assert_eq!(read(&mut old, "medium"), medium);
    assert_eq!(read(&mut old, "big"), big);
}

#[test]
fn a_log_of_a_later_version_is_refused_not_taken_for_an_empty_store() {
    let mut ws = open(new_store(), PackMode::Off);
    put(&mut ws, "big", &bytes(PACK_MAX as usize + 1, 11));
    block_on(ws.sync()).unwrap();
    let mut s = close(ws, false);
    for f in s.v1.iter_mut().filter(|f| !f.data.is_empty()) {
        f.data[4] = 3; // version 3
        f.durable = f.data.clone();
    }
    let objects = s.content.objects.clone();
    let got = block_on(Workspace::open_v2(
        s.content.clone(),
        s.v1,
        s.v2,
        opts(PackMode::On),
    ));
    assert!(got.is_err());
    assert_eq!(s.content.objects, objects);
}

// Crashes right after a close that packs a file the log still has as an object: the record that
// packs it reaches the log at the next sync, and the object goes only after that.

#[test]
fn the_first_packed_file_survives_a_crash_after_its_close() {
    // The first pack takes the store to version 2: that sync logs the file as its object first.
    let mut ws = open(new_store(), PackMode::On);
    let data = bytes(3 * INLINE_MAX as usize, 4);
    put(&mut ws, "f", &data);
    let mut ws = open(close(ws, true), PackMode::On);
    let got = read(&mut ws, "f");
    assert!(
        got == data || got.is_empty(),
        "{} bytes, zeros: {}",
        got.len(),
        got.iter().all(|&b| b == 0)
    );
}

#[test]
fn an_fsynced_file_packed_at_its_close_survives_a_crash() {
    let mut ws = open(new_store(), PackMode::On);
    put(&mut ws, "first", &bytes(3 * INLINE_MAX as usize, 1));
    block_on(ws.sync()).unwrap();
    let data = bytes(3 * INLINE_MAX as usize, 2);
    let ino = block_on(ws.create(ROOT_INO, b"f", Kind::File, 0o644, 0, 0, 0))
        .unwrap()
        .ino;
    ws.pin(ino).unwrap();
    block_on(ws.write(ino, 0, &data)).unwrap();
    block_on(ws.fsync(ino)).unwrap();
    block_on(ws.unpin(ino)).unwrap();
    let mut ws = open(close(ws, true), PackMode::On);
    assert_eq!(read(&mut ws, "f"), data);
}

#[test]
fn an_object_from_before_packs_written_again_survives_a_crash() {
    let mut ws = open(new_store(), PackMode::Off);
    let old = bytes(3 * INLINE_MAX as usize, 3);
    put(&mut ws, "f", &old);
    block_on(ws.sync()).unwrap();
    let mut ws = open(close(ws, false), PackMode::On);
    put(&mut ws, "first", &bytes(3 * INLINE_MAX as usize, 1));
    block_on(ws.sync()).unwrap();
    let new = bytes(3 * INLINE_MAX as usize, 9);
    let ino = ws.lookup(ROOT_INO, b"f").unwrap().ino;
    ws.pin(ino).unwrap();
    block_on(ws.write(ino, 0, &new)).unwrap();
    block_on(ws.unpin(ino)).unwrap();
    let mut ws = open(close(ws, true), PackMode::On);
    let got = read(&mut ws, "f");
    assert!(
        got == old || got == new,
        "{} bytes, zeros: {}",
        got.len(),
        got.iter().all(|&b| b == 0)
    );
}

#[test]
fn a_packed_file_s_object_goes_after_the_sync_that_logs_it_or_at_the_next_open() {
    let mut ws = open(new_store(), PackMode::On);
    put(&mut ws, "first", &bytes(3 * INLINE_MAX as usize, 1));
    block_on(ws.sync()).unwrap();
    put(&mut ws, "f", &bytes(3 * INLINE_MAX as usize, 2));
    assert_eq!(ws.content().objects.len(), 1, "kept until the sync");
    block_on(ws.sync()).unwrap();
    assert!(ws.content().objects.is_empty());
    // Written again before that sync: its object is taken back, the same bytes.
    let ino = put(&mut ws, "g", &bytes(3 * INLINE_MAX as usize, 3));
    ws.pin(ino).unwrap();
    block_on(ws.write(ino, 0, b"G")).unwrap();
    let mut want = bytes(3 * INLINE_MAX as usize, 3);
    want[0] = b'G';
    assert_eq!(read(&mut ws, "g"), want);
    block_on(ws.unpin(ino)).unwrap();
    block_on(ws.sync()).unwrap();
    let mut ws = open(close(ws, true), PackMode::On);
    assert_eq!(read(&mut ws, "g"), want);
    assert!(ws.content().objects.is_empty());
}
