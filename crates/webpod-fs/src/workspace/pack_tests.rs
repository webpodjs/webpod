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
fn a_store_whose_guard_reads_empty_opens_from_version_2_and_gets_its_guard_again() {
    let mut ws = open(new_store(), PackMode::On);
    let (small, medium, big) = three(&mut ws);
    block_on(ws.sync()).unwrap();
    let good = close(ws, false);
    assert!(guarded(&good.v1));
    // Version 1's files read empty, or torn at their first record (a short read, a crash
    // between a truncate and its write): not a fresh store, whose open would wipe it.
    let torn = |f: &MemoryLogFile| {
        let mut data = f.data.clone();
        data.truncate(40);
        MemoryLogFile {
            durable: data.clone(),
            data,
        }
    };
    for v1 in [Default::default(), good.v1.clone().map(|f| torn(&f))] {
        let mut ws = open(Store { v1, ..good.clone() }, PackMode::On);
        assert!(ws.recovered());
        assert_eq!(read(&mut ws, "small"), small);
        assert_eq!(read(&mut ws, "medium"), medium);
        assert_eq!(read(&mut ws, "big"), big);
        let s = close(ws, true);
        assert!(guarded(&s.v1));
        assert!(!open(s, PackMode::On).recovered());
    }
}

#[test]
fn a_store_with_files_but_no_log_that_reads_is_refused_and_left_as_it_is() {
    let mut ws = open(new_store(), PackMode::On);
    three(&mut ws);
    block_on(ws.sync()).unwrap();
    let good = close(ws, false);
    let gone = Store {
        v1: Default::default(),
        v2: Default::default(),
        ..good.clone()
    };
    let before = (gone.content.objects.len(), gone.content.packs.len());
    let mut opened = block_on(Workspace::open_v2(
        gone.content.clone(),
        gone.v1.clone(),
        gone.v2.clone(),
        opts(PackMode::On),
    ));
    assert!(
        matches!(opened, Err(Errno::EUCLEAN)),
        "{:?}",
        opened.as_ref().err()
    );
    // Version 2's log gone, the guard there: refused as well.
    opened = block_on(Workspace::open_v2(
        good.content.clone(),
        good.v1.clone(),
        Default::default(),
        opts(PackMode::On),
    ));
    assert!(matches!(opened, Err(Errno::EUCLEAN)));
    assert_eq!(
        (gone.content.objects.len(), gone.content.packs.len()),
        before
    );
    // A store at version 1 (no packs): the same.
    let mut ws: Ws = block_on(Workspace::open(
        MemoryContent::with_packs(),
        Default::default(),
        opts(PackMode::Off),
    ))
    .unwrap();
    put(&mut ws, "big", &bytes(PACK_MAX as usize + 1, 9));
    block_on(ws.sync()).unwrap();
    let (content, _, _, _) = ws.into_parts_v2();
    assert_eq!(content.objects.len(), 1);
    let refused: Result<Ws, _> = block_on(Workspace::open(
        content.clone(),
        Default::default(),
        opts(PackMode::Off),
    ));
    assert!(matches!(refused, Err(Errno::EUCLEAN)));
    // A fresh store (nothing in it) still opens.
    let fresh: Result<Ws, _> = block_on(Workspace::open(
        MemoryContent::with_packs(),
        Default::default(),
        opts(PackMode::Off),
    ));
    assert!(fresh.is_ok());
}

#[test]
fn a_store_whose_files_are_all_in_its_log_is_refused_when_its_log_does_not_read() {
    // Small files only: inline in the log, no object, no pack (hazel's iOS store).
    let mut ws: Ws = block_on(Workspace::open(
        MemoryContent::with_packs(),
        Default::default(),
        opts(PackMode::Off),
    ))
    .unwrap();
    put(&mut ws, "a.txt", b"inline a");
    put(&mut ws, "b.txt", b"inline b");
    block_on(ws.sync()).unwrap();
    let (content, v1, _, _) = ws.into_parts_v2();
    assert!(content.objects.is_empty() && content.packs.is_empty());
    let len = v1.iter().map(|f| f.data.len()).max().unwrap();
    assert!(len > 0);
    let file = |data: Vec<u8>| MemoryLogFile {
        durable: data.clone(),
        data,
    };
    // Its bytes gone but its size kept (zeros), or garbage: not a fresh store.
    let zeros = [file(vec![0; len]), file(Vec::new())];
    let junk = [
        file((0..len).map(|i| (i * 7 + 3) as u8).collect()),
        file(Vec::new()),
    ];
    for logs in [zeros, junk] {
        let refused: Result<Ws, _> =
            block_on(Workspace::open(content.clone(), logs, opts(PackMode::Off)));
        assert!(
            matches!(refused, Err(Errno::EUCLEAN)),
            "{:?}",
            refused.as_ref().err()
        );
    }
    // The same through version 2's open (version 2's files not made).
    let refused = block_on(Workspace::open_v2(
        content.clone(),
        [file(vec![0; len]), file(Vec::new())],
        Default::default(),
        opts(PackMode::On),
    ));
    assert!(matches!(refused, Err(Errno::EUCLEAN)));
    // Both files empty and nothing else: nothing tells it from a fresh store.
    let fresh: Result<Ws, _> = block_on(Workspace::open(
        content.clone(),
        Default::default(),
        opts(PackMode::Off),
    ));
    assert!(fresh.is_ok_and(|ws| ws.lookup(ROOT_INO, b"a.txt").is_err()));
}

/// A log file counting the changes made to it (in a count shared by several).
struct Watched(MemoryLogFile, std::rc::Rc<std::cell::Cell<u32>>);

impl LogFile for Watched {
    async fn read_all(&mut self) -> crate::error::Result<Vec<u8>> {
        self.0.read_all().await
    }
    async fn write_at(&mut self, offset: u64, data: &[u8]) -> crate::error::Result<()> {
        self.1.set(self.1.get() + 1);
        self.0.write_at(offset, data).await
    }
    async fn truncate(&mut self, len: u64) -> crate::error::Result<()> {
        self.1.set(self.1.get() + 1);
        self.0.truncate(len).await
    }
    async fn flush(&mut self) -> crate::error::Result<()> {
        self.0.flush().await
    }
}

#[test]
fn a_refused_open_changes_none_of_its_log_files() {
    let mut ws: Ws = block_on(Workspace::open(
        MemoryContent::with_packs(),
        Default::default(),
        opts(PackMode::Off),
    ))
    .unwrap();
    put(&mut ws, "a.txt", b"inline a");
    block_on(ws.sync()).unwrap();
    let (inline, v1, _, _) = ws.into_parts_v2();
    let len = v1.iter().map(|f| f.data.len()).max().unwrap();
    let mut ws = open(new_store(), PackMode::On);
    three(&mut ws);
    block_on(ws.sync()).unwrap();
    let packed = close(ws, false);
    let changes = std::rc::Rc::new(std::cell::Cell::new(0));
    let file = |data: Vec<u8>| {
        Watched(
            MemoryLogFile {
                durable: data.clone(),
                data,
            },
            changes.clone(),
        )
    };
    let none = || [file(Vec::new()), file(Vec::new())];
    let cases = [
        // All its files inline, its log's bytes zeros.
        (inline, [file(vec![0; len]), file(Vec::new())], none()),
        // Objects and packs, no log at all.
        (packed.content.clone(), none(), none()),
        // The guard without its version 2 log.
        (packed.content, packed.v1.map(|f| file(f.data)), none()),
    ];
    for (content, v1, v2) in cases {
        let refused = block_on(Workspace::open_v2(content, v1, v2, opts(PackMode::On)));
        assert!(
            matches!(refused, Err(Errno::EUCLEAN)),
            "{:?}",
            refused.as_ref().err()
        );
    }
    assert_eq!(changes.get(), 0);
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

// ---- compaction of a pack mostly garbage, the one appended to too ----

fn pack_numbers(ws: &Ws) -> Vec<u32> {
    let mut v: Vec<u32> = ws.content().packs.keys().copied().collect();
    v.sort_unstable();
    v
}

fn unlink(ws: &mut Ws, name: &str) {
    block_on(ws.unlink(ROOT_INO, name.as_bytes(), false)).unwrap();
}

/// The FS Worker's sync of every second.
fn tick(ws: &mut Ws) {
    block_on(ws.periodic_sync()).unwrap();
}

/// 1 MiB packs (opts): `b` files of 120 KiB, then `a` more, all in pack 1 (up to 8 fit).
fn b_then_a(ws: &mut Ws, b: usize, a: usize) -> Vec<Vec<u8>> {
    let bs: Vec<Vec<u8>> = (0..b).map(|i| bytes(120 << 10, i as u8)).collect();
    for (i, d) in bs.iter().enumerate() {
        put(ws, &format!("b{i}"), d);
    }
    for i in 0..a {
        put(ws, &format!("a{i}"), &bytes(120 << 10, 100 + i as u8));
    }
    block_on(ws.sync()).unwrap();
    assert_eq!(pack_numbers(ws), [1]);
    bs
}

#[test]
fn the_pack_appended_to_mostly_garbage_is_compacted_a_step_at_each_sync() {
    let mut ws = open(new_store(), PackMode::On);
    let bs = b_then_a(&mut ws, 2, 6);
    for i in 0..6 {
        unlink(&mut ws, &format!("a{i}"));
    }
    // The sync that logs the unlinks starts nothing (packed files went: an rm -rf may go on).
    tick(&mut ws);
    assert_eq!(pack_numbers(&ws), [1]);
    // 720 KiB of garbage, 240 KiB of files: sealed, and its first file (a step is 64 KiB, one
    // file at least) moves into pack 2; the log still has it in pack 1, which stays.
    tick(&mut ws);
    assert_eq!(pack_numbers(&ws), [1, 2]);
    let crashed = close_clone(&ws);
    // The second moves at the next sync, which logs the first; the one after logs it, and pack 1
    // goes.
    tick(&mut ws);
    assert_eq!(pack_numbers(&ws), [1, 2]);
    tick(&mut ws);
    assert_eq!(pack_numbers(&ws), [2]);
    // New files go into pack 2.
    let new = bytes(3 * INLINE_MAX as usize, 99);
    put(&mut ws, "new", &new);
    tick(&mut ws);
    assert_eq!(pack_numbers(&ws), [2]);
    for crash in [false, true] {
        ws = open(close(ws, crash), PackMode::On);
        assert_eq!(read(&mut ws, "new"), new);
        for (i, d) in bs.iter().enumerate() {
            assert_eq!(&read(&mut ws, &format!("b{i}")), d, "b{i}");
        }
        assert_eq!(pack_numbers(&ws), [2]);
    }
    // A crash after the first step: pack 1 has both files, pack 2 (no file the log has in it)
    // goes at the open, and the compaction starts again.
    let mut ws = open(crashed, PackMode::On);
    assert_eq!(pack_numbers(&ws), [1]);
    for (i, d) in bs.iter().enumerate() {
        assert_eq!(&read(&mut ws, &format!("b{i}")), d, "b{i}");
    }
    for _ in 0..3 {
        tick(&mut ws);
    }
    assert_eq!(pack_numbers(&ws), [3]);
    let mut ws = open(close(ws, true), PackMode::On);
    for (i, d) in bs.iter().enumerate() {
        assert_eq!(&read(&mut ws, &format!("b{i}")), d, "b{i}");
    }
}

/// The store a crash would leave now, the workspace going on.
fn close_clone(ws: &Ws) -> Store {
    let (content, v1, v2) = ws.store_clone();
    let keep = |f: MemoryLogFile| MemoryLogFile {
        data: f.durable.clone(),
        durable: f.durable,
    };
    Store {
        content,
        v1: v1.map(keep),
        v2: v2.map(keep),
    }
}

#[test]
fn a_compaction_waits_for_a_periodic_sync_that_saw_no_packed_file_go() {
    let mut ws = open(new_store(), PackMode::On);
    b_then_a(&mut ws, 2, 6);
    // One of a's goes before each periodic sync (an rm -rf meanwhile): no step, also once most of
    // the pack is garbage.
    for i in 0..6 {
        unlink(&mut ws, &format!("a{i}"));
        tick(&mut ws);
        assert_eq!(pack_numbers(&ws), [1], "after a{i}");
    }
    // A close's or a page hide's sync makes none either: no later sync would log it.
    for _ in 0..3 {
        block_on(ws.sync()).unwrap();
    }
    assert_eq!(pack_numbers(&ws), [1]);
    // The next periodic one starts it.
    tick(&mut ws);
    assert_eq!(pack_numbers(&ws), [1, 2]);
}

#[test]
fn a_pack_with_little_garbage_is_left_as_it_is() {
    // More files than garbage: nothing moves.
    let mut ws = open(new_store(), PackMode::On);
    b_then_a(&mut ws, 5, 3);
    for i in 0..3 {
        unlink(&mut ws, &format!("a{i}"));
    }
    for _ in 0..3 {
        tick(&mut ws);
    }
    assert_eq!(pack_numbers(&ws), [1]);
    // Garbage more than the files but under a sixteenth of a pack (64 KiB): nothing moves.
    let mut ws = open(new_store(), PackMode::On);
    let small = bytes(20 << 10, 1);
    put(&mut ws, "keep", &small);
    put(&mut ws, "x", &bytes(20 << 10, 2));
    put(&mut ws, "y", &bytes(20 << 10, 3));
    block_on(ws.sync()).unwrap();
    unlink(&mut ws, "x");
    unlink(&mut ws, "y");
    for _ in 0..3 {
        tick(&mut ws);
    }
    assert_eq!(pack_numbers(&ws), [1]);
    put(&mut ws, "next", &small);
    assert_eq!(pack_numbers(&ws), [1], "appended to as before");
}

#[test]
fn the_last_pack_mostly_garbage_past_its_last_file_is_compacted_after_an_open() {
    // b first, then a: after a's unlink the pack's garbage is past its last file, where appends
    // went on after an open; its length counts. Not synced before the close: no compaction in
    // that session.
    let mut ws = open(new_store(), PackMode::On);
    let bs = b_then_a(&mut ws, 2, 6);
    for i in 0..6 {
        unlink(&mut ws, &format!("a{i}"));
    }
    let mut ws = open(close(ws, false), PackMode::On);
    assert_eq!(
        pack_numbers(&ws),
        [1],
        "the last pack, as before at an open"
    );
    for _ in 0..3 {
        tick(&mut ws);
    }
    assert_eq!(pack_numbers(&ws), [2]);
    for crash in [false, true] {
        ws = open(close(ws, crash), PackMode::On);
        for (i, d) in bs.iter().enumerate() {
            assert_eq!(&read(&mut ws, &format!("b{i}")), d, "b{i}");
        }
    }
}

#[test]
fn a_full_pack_mostly_garbage_is_compacted_in_the_session_too() {
    // 1 MiB packs: f0..f7 in pack 1, f8..f11 in pack 2 (appended to).
    let mut ws = open(new_store(), PackMode::On);
    let files: Vec<Vec<u8>> = (0..12).map(|i| bytes(120 << 10, i as u8)).collect();
    for (i, d) in files.iter().enumerate() {
        put(&mut ws, &format!("f{i}"), d);
    }
    block_on(ws.sync()).unwrap();
    assert_eq!(pack_numbers(&ws), [1, 2]);
    for i in 0..6 {
        unlink(&mut ws, &format!("f{i}"));
    }
    // The unlinks' sync, then f6 and f7 move into pack 2, one at each sync; pack 1 goes at the
    // sync after.
    for _ in 0..4 {
        tick(&mut ws);
    }
    assert_eq!(pack_numbers(&ws), [2]);
    for crash in [false, true] {
        ws = open(close(ws, crash), PackMode::On);
        for (i, d) in files.iter().enumerate().skip(6) {
            assert_eq!(&read(&mut ws, &format!("f{i}")), d, "f{i}");
        }
    }
}

#[test]
fn no_compaction_without_room_for_it() {
    let mut ws = open(new_store(), PackMode::On);
    let bs = b_then_a(&mut ws, 2, 6);
    ws.content_mut().room = Some(0);
    for i in 0..5 {
        unlink(&mut ws, &format!("a{i}"));
    }
    for _ in 0..3 {
        tick(&mut ws);
    }
    // Nothing moved, the pack not sealed: the next file is appended to it.
    assert_eq!(pack_numbers(&ws), [1]);
    put(&mut ws, "next", &bytes(20 << 10, 7));
    assert_eq!(pack_numbers(&ws), [1]);
    // With room, the next file that goes starts it: the unlink's sync, then a step for each of
    // the three files, then pack 1 goes.
    ws.content_mut().room = None;
    unlink(&mut ws, "a5");
    for _ in 0..5 {
        tick(&mut ws);
    }
    assert_eq!(pack_numbers(&ws), [2]);
    let mut ws = open(close(ws, true), PackMode::On);
    for (i, d) in bs.iter().enumerate() {
        assert_eq!(&read(&mut ws, &format!("b{i}")), d, "b{i}");
    }
}

#[test]
fn small_files_with_objects_of_their_own_move_into_packs_a_step_at_a_time() {
    // A store written with packs off: files past the inline limit have objects of their own.
    let mut ws = open(new_store(), PackMode::Off);
    let files: Vec<(String, Vec<u8>)> = (0..10)
        .map(|i| {
            (
                format!("f{i}"),
                bytes(INLINE_MAX as usize + 1 + 100 * i, i as u8),
            )
        })
        .collect();
    for (name, data) in &files {
        put(&mut ws, name, data);
    }
    let big = bytes(PACK_MAX as usize + 1, 9);
    put(&mut ws, "big", &big);
    let open_data = bytes(INLINE_MAX as usize + 7, 4);
    let held = put(&mut ws, "held", &open_data);
    ws.pin(held).unwrap();
    block_on(ws.sync()).unwrap();
    assert_eq!(
        block_on(ws.migrate_step(4, u64::MAX)),
        Ok(0),
        "packs off: none"
    );
    assert_eq!(ws.content().objects.len(), 12);
    let mut ws = open(close(ws, false), PackMode::On);
    ws.pin(held).unwrap();
    // 4 at a time, and no more bytes than asked (one file at least).
    assert_eq!(block_on(ws.migrate_step(100, INLINE_MAX)), Ok(1));
    let mut steps = Vec::new();
    loop {
        let n = block_on(ws.migrate_step(4, u64::MAX)).unwrap();
        block_on(ws.sync()).unwrap();
        if n == 0 {
            break;
        }
        steps.push(n);
    }
    assert_eq!(steps, [4, 4, 1]);
    // The big one and the open one keep their objects.
    let mut objects: Vec<Ino> = ws.content().objects.keys().copied().collect();
    objects.sort_unstable();
    let big_ino = ws.lookup(ROOT_INO, b"big").unwrap().ino;
    assert_eq!(objects, [big_ino, held]);
    for (name, data) in &files {
        assert_eq!(read(&mut ws, name), *data, "{name}");
    }
    // After a restart; with packs off too (where a release does not pack, it reads packs).
    for packs in [PackMode::On, PackMode::Off] {
        ws = open(close(ws, false), packs);
        for (name, data) in &files {
            assert_eq!(read(&mut ws, name), *data, "{name}");
        }
        assert_eq!(read(&mut ws, "big"), big);
        assert_eq!(read(&mut ws, "held"), open_data);
    }
}

#[test]
fn only_an_open_that_finds_no_log_is_fresh() {
    // A new store, then the same store opened again: empty (its root logged by the first open),
    // with files, after a crash; at version 1 (packs off) and at version 2.
    for mode in [PackMode::Off, PackMode::On] {
        let mut ws = open(new_store(), mode);
        assert!(ws.fresh());
        ws = open(close(ws, true), mode);
        assert!(!ws.fresh(), "an empty store opened again ({mode:?})");
        three(&mut ws);
        block_on(ws.sync()).unwrap();
        for crash in [false, true] {
            ws = open(close(ws, crash), mode);
            assert!(!ws.fresh(), "{mode:?}, crash {crash}");
        }
        assert_eq!(ws.store_version(), if mode == PackMode::On { 2 } else { 1 });
    }
}

#[test]
fn a_tree_written_in_a_temporary_directory_and_renamed_into_place_is_whole_after_a_page_gone_at_once()
 {
    // wpm's install: a package unpacked into pkgs/.tmp-<pid>, the directory renamed to its name;
    // the page gone at once (what was logged stays, the files' sizes a sync would have logged do
    // not) before a sync. A new file renamed to a free name is absent (its creation is logged with
    // its bytes, at the next sync), not empty.
    for mode in [PackMode::Off, PackMode::On] {
        let mut ws = open(new_store(), mode);
        let tmp = block_on(ws.mkdir(ROOT_INO, b".tmp-1", 0o755, 0, 0))
            .unwrap()
            .ino;
        let sub = block_on(ws.mkdir(tmp, b"bin", 0o755, 0, 0)).unwrap().ino;
        let files = [
            (tmp, "small", bytes(100, 1)),
            (tmp, "medium", bytes(3 * INLINE_MAX as usize, 2)),
            (sub, "big", bytes(PACK_MAX as usize + 1, 3)),
        ];
        for (dir, name, data) in &files {
            let ino = block_on(ws.create(*dir, name.as_bytes(), Kind::File, 0o644, 0, 0, 0))
                .unwrap()
                .ino;
            ws.pin(ino).unwrap();
            block_on(ws.write(ino, 0, data)).unwrap();
            block_on(ws.unpin(ino)).unwrap();
        }
        block_on(ws.rename(ROOT_INO, b".tmp-1", ROOT_INO, b"pkg")).unwrap();
        let file = bytes(2 * INLINE_MAX as usize, 4);
        put(&mut ws, "f.tmp", &file);
        block_on(ws.rename(ROOT_INO, b"f.tmp", ROOT_INO, b"f")).unwrap();
        let mut ws = open(close(ws, false), mode);
        let pkg = ws.lookup(ROOT_INO, b"pkg").unwrap().ino;
        let bin = ws.lookup(pkg, b"bin").unwrap().ino;
        for (dir, name, data) in &files {
            let at = if *dir == sub { bin } else { pkg };
            let ino = ws.lookup(at, name.as_bytes()).unwrap().ino;
            let mut buf = vec![0; ws.getattr(ino).unwrap().size as usize];
            let n = block_on(ws.read(ino, 0, &mut buf)).unwrap();
            assert_eq!(&buf[..n], &data[..], "{name} ({mode:?})");
        }
        assert_eq!(
            ws.lookup(ROOT_INO, b"f").err(),
            Some(Errno::ENOENT),
            "{mode:?}"
        );
    }
}
