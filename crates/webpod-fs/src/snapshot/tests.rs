use std::collections::BTreeMap;

use super::*;
use crate::device::BlockDevice;
use crate::memory::MemoryBlockDevice;
use crate::testutil::block_on;

const CS: u32 = 64 * 1024;

fn info(name: &str) -> SnapshotInfo {
    SnapshotInfo {
        name: name.into(),
        created_ms: 1_700_000_000_000,
        volumes: BTreeMap::new(),
        meta: [("image".to_string(), "abc123".to_string())].into(),
    }
}

fn disk() -> Tracked<MemoryBlockDevice> {
    let mut dev = MemoryBlockDevice::new(4096, 256); // 1 MiB = 16 chunks
    block_on(dev.write(0, &[1u8; 8192])).unwrap();
    block_on(dev.write(100, &[2u8; 4096])).unwrap(); // chunk 6
    Tracked::new(dev, CS)
}

#[test]
fn snapshot_restore_roundtrip_with_dedup_and_dirty_tracking() {
    let mut snaps = Snapshots::new(MemoryBlobStore::default());
    let mut dev = disk();
    let m1 = block_on(snapshot_volume(&mut dev, snaps.store(), CS, None)).unwrap();
    let base = dev.take_dirty();
    assert_eq!(
        base.count(),
        0,
        "writes made before wrapping are not tracked"
    );
    block_on(snaps.save(info("s1"), &[("data", &m1)])).unwrap();
    assert_eq!(snaps.store().list("chunks").await_sync().len(), 2);

    // Change one chunk: only it is reread and only one new chunk is stored.
    block_on(dev.write(17, &[3u8; 4096])).unwrap(); // chunk 1
    let dirty = dev.take_dirty();
    assert_eq!(dirty.count(), 1);
    let m2 = block_on(snapshot_volume(
        &mut dev,
        snaps.store(),
        CS,
        Some((&m1, &dirty)),
    ))
    .unwrap();
    block_on(snaps.save(info("s2"), &[("data", &m2)])).unwrap();
    assert_eq!(snaps.store().list("chunks").await_sync().len(), 3);
    assert_eq!(block_on(snaps.list()).unwrap().len(), 2);

    // Scribble, then restore s1 onto the same device and s2 onto a fresh one.
    let before_s2 = dev.inner().as_bytes().to_vec();
    block_on(dev.write(0, &[9u8; 1 << 20])).unwrap();
    let s1_id = block_on(snaps.get("s1")).unwrap().unwrap().volumes["data"].clone();
    let s1 = block_on(snaps.manifest(&s1_id)).unwrap();
    block_on(restore_volume(&s1, snaps.store(), dev.inner())).unwrap();
    assert_eq!(dev.inner().as_bytes(), disk().inner().as_bytes());
    let mut fresh = MemoryBlockDevice::new(4096, 256);
    block_on(restore_volume(&m2, snaps.store(), &mut fresh)).unwrap();
    assert_eq!(fresh.as_bytes(), &before_s2[..]);
}

#[test]
fn delete_collects_unreferenced_chunks() {
    let mut snaps = Snapshots::new(MemoryBlobStore::default());
    let mut dev = disk();
    let m1 = block_on(snapshot_volume(&mut dev, snaps.store(), CS, None)).unwrap();
    block_on(snaps.save(info("a"), &[("data", &m1)])).unwrap();
    block_on(dev.write(17, &[3u8; 4096])).unwrap();
    let m2 = block_on(snapshot_volume(&mut dev, snaps.store(), CS, None)).unwrap();
    block_on(snaps.save(info("b"), &[("data", &m2)])).unwrap();
    assert!(block_on(snaps.delete("a")).unwrap());
    assert!(!block_on(snaps.delete("a")).unwrap());
    // b still restores; a's only chunk... all of a's chunks are shared with b except none.
    let mut fresh = MemoryBlockDevice::new(4096, 256);
    block_on(restore_volume(&m2, snaps.store(), &mut fresh)).unwrap();
    assert!(block_on(snaps.delete("b")).unwrap());
    assert!(
        snaps.store().blobs.keys().all(|k| k.starts_with("index")),
        "{:?}",
        snaps.store().blobs.keys()
    );
}

#[test]
fn export_import_verifies_and_renames() {
    let mut snaps = Snapshots::new(MemoryBlobStore::default());
    let mut dev = disk();
    let m = block_on(snapshot_volume(&mut dev, snaps.store(), CS, None)).unwrap();
    block_on(snaps.save(info("orig"), &[("data", &m)])).unwrap();
    let tar = block_on(export_snapshot(&mut snaps, "orig", Vec::new())).unwrap();

    let mut other = Snapshots::new(MemoryBlobStore::default());
    let got = block_on(import_snapshot(&mut other, &tar[..], Some("copy"))).unwrap();
    assert_eq!(
        (got.name.as_str(), &got.meta["image"]),
        ("copy", &"abc123".to_string())
    );
    let mut fresh = MemoryBlockDevice::new(4096, 256);
    let mm = block_on(other.manifest(&got.volumes["data"])).unwrap();
    block_on(restore_volume(&mm, other.store(), &mut fresh)).unwrap();
    assert_eq!(fresh.as_bytes(), dev.inner().as_bytes());

    // A flipped byte in a chunk is caught and nothing is indexed.
    let mut bad = tar.clone();
    // Flip a byte inside the first chunk entry's data (the entry header is 512 bytes).
    let name = bad.windows(7).position(|w| w == b"chunks/").unwrap();
    bad[name + 512 + 12] ^= 0xff; // inside the lz4 payload, past the tag and size prefix
    let mut third = Snapshots::new(MemoryBlobStore::default());
    assert!(block_on(import_snapshot(&mut third, &bad[..], None)).is_err());
    assert!(block_on(third.list()).unwrap().is_empty());
}

#[test]
fn names_and_records() {
    assert!(valid_name("before-npm-install_2"));
    assert!(!valid_name("") && !valid_name(".hidden") && !valid_name("a b") && !valid_name("x/y"));
    let i = info("s");
    assert_eq!(SnapshotInfo::decode_all(&i.encode()).unwrap(), vec![i]);
    assert!(SnapshotInfo::decode_all("volume data x\n").is_err());
    let mut snaps = Snapshots::new(MemoryBlobStore::default());
    assert!(block_on(snaps.save(info("bad name"), &[])).is_err());
}

#[test]
fn torn_index_falls_back_to_the_other_copy() {
    let mut snaps = Snapshots::new(MemoryBlobStore::default());
    let mut dev = disk();
    let m = block_on(snapshot_volume(&mut dev, snaps.store(), CS, None)).unwrap();
    block_on(snaps.save(info("one"), &[("data", &m)])).unwrap();
    let full = snaps.store().blobs["index"].clone();
    snaps
        .store()
        .blobs
        .insert("index".into(), full[..full.len() / 2].to_vec());
    assert_eq!(block_on(snaps.list()).unwrap().len(), 1);
}

#[test]
fn restore_checks_geometry_and_integrity() {
    let mut store = MemoryBlobStore::default();
    let mut dev = disk();
    let m = block_on(snapshot_volume(&mut dev, &mut store, CS, None)).unwrap();
    let mut small = MemoryBlockDevice::new(4096, 8);
    assert!(block_on(restore_volume(&m, &mut store, &mut small)).is_err());
    let k = store
        .blobs
        .keys()
        .find(|k| k.starts_with("chunks/"))
        .unwrap()
        .clone();
    store.blobs.get_mut(&k).unwrap()[0] ^= 1;
    let mut fresh = MemoryBlockDevice::new(4096, 256);
    assert!(block_on(restore_volume(&m, &mut store, &mut fresh)).is_err());
}

trait AwaitSync<T> {
    fn await_sync(self) -> T;
}

impl<F: core::future::Future<Output = crate::Result<T>>, T> AwaitSync<T> for F {
    fn await_sync(self) -> T {
        block_on(self).unwrap()
    }
}
