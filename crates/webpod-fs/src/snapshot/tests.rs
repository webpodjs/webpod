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
    let before_s2 = dev.inner().to_bytes();
    block_on(dev.write(0, &[9u8; 1 << 20])).unwrap();
    let s1_id = block_on(snaps.get("s1")).unwrap().unwrap().volumes["data"].clone();
    let s1 = block_on(snaps.manifest(&s1_id)).unwrap();
    block_on(restore_volume(&s1, snaps.store(), dev.inner())).unwrap();
    assert_eq!(dev.inner().to_bytes(), disk().inner().to_bytes());
    let mut fresh = MemoryBlockDevice::new(4096, 256);
    block_on(restore_volume(&m2, snaps.store(), &mut fresh)).unwrap();
    assert_eq!(fresh.to_bytes(), before_s2);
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
    assert_eq!(fresh.to_bytes(), dev.inner().to_bytes());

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
fn an_import_writes_again_a_chunk_cut_short() {
    let mut snaps = Snapshots::new(MemoryBlobStore::default());
    let mut dev = disk();
    let m = block_on(snapshot_volume(&mut dev, snaps.store(), CS, None)).unwrap();
    block_on(snaps.save(info("orig"), &[("data", &m)])).unwrap();
    let tar = block_on(export_snapshot(&mut snaps, "orig", Vec::new())).unwrap();
    let key = snaps
        .store()
        .blobs
        .keys()
        .find(|k| k.starts_with("chunks/"))
        .unwrap()
        .clone();
    let whole = snaps.store().blobs[&key].clone();
    snaps
        .store()
        .blobs
        .insert(key.clone(), whole[..whole.len() / 2].to_vec());
    block_on(import_snapshot(&mut snaps, &tar[..], Some("again"))).unwrap();
    assert_eq!(snaps.store().blobs[&key], whole);
    let mut back = MemoryBlockDevice::new(4096, 256);
    block_on(restore_volume(&m, snaps.store(), &mut back)).unwrap();
    assert_eq!(back.to_bytes(), dev.inner().to_bytes());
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

/// The origin's shared chunk store, one per test, seen by several pods' stores.
#[derive(Clone, Default)]
struct SharedMem(std::rc::Rc<std::cell::RefCell<MemoryBlobStore>>);

impl BlobStore for SharedMem {
    async fn get(&mut self, key: &str) -> crate::Result<Option<Vec<u8>>> {
        let mut s = self.0.borrow().clone();
        s.get(key).await
    }
    async fn put(&mut self, key: &str, data: &[u8]) -> crate::Result<()> {
        self.0.borrow_mut().blobs.insert(key.into(), data.to_vec());
        Ok(())
    }
    async fn contains(&mut self, key: &str) -> crate::Result<bool> {
        Ok(self.0.borrow().blobs.contains_key(key))
    }
    async fn delete(&mut self, key: &str) -> crate::Result<()> {
        self.0.borrow_mut().blobs.remove(key);
        Ok(())
    }
    async fn list(&mut self, prefix: &str) -> crate::Result<Vec<String>> {
        let mut s = self.0.borrow().clone();
        s.list(prefix).await
    }
}

type Pod = Snapshots<WithSharedChunks<MemoryBlobStore, SharedMem>>;

fn pod(shared: &SharedMem) -> Pod {
    Snapshots::new(WithSharedChunks {
        pod: MemoryBlobStore::default(),
        shared: shared.clone(),
    })
}

fn live(pods: &mut [&mut Pod]) -> std::collections::BTreeSet<String> {
    let mut live = Default::default();
    for p in pods {
        block_on(referenced_chunks(p, &mut live)).unwrap();
    }
    live
}

fn sweep(shared: &SharedMem, live: &std::collections::BTreeSet<String>) -> (usize, usize) {
    let keys = block_on(shared.clone().list("chunks")).unwrap();
    block_on(sweep_shared(&mut shared.clone(), live, &keys)).unwrap()
}

#[test]
fn pods_share_chunks_and_the_sweep_keeps_what_any_pod_references() {
    let shared = SharedMem::default();
    let (mut a, mut b) = (pod(&shared), pod(&shared));
    let ma = block_on(snapshot_volume(&mut disk(), a.store(), CS, None)).unwrap();
    block_on(a.save(info("a1"), &[("data", &ma)])).unwrap();
    let n = shared.0.borrow().blobs.len();
    assert_eq!(n, 2, "the disk's two distinct chunks, in the shared store");
    assert!(
        a.store()
            .pod
            .blobs
            .keys()
            .all(|k| !k.starts_with("chunks/")),
        "none in the pod's own store"
    );
    // Another pod with the same contents stores nothing new.
    let mb = block_on(snapshot_volume(&mut disk(), b.store(), CS, None)).unwrap();
    block_on(b.save(info("b1"), &[("data", &mb)])).unwrap();
    assert_eq!(shared.0.borrow().blobs.len(), n);
    // a1 deleted: b1 still references every chunk.
    assert!(block_on(a.delete("a1")).unwrap());
    let l = live(&mut [&mut a, &mut b]);
    assert_eq!(sweep(&shared, &l), (n, 0));
    let id = block_on(b.get("b1")).unwrap().unwrap().volumes["data"].clone();
    let s = block_on(b.manifest(&id)).unwrap();
    let mut back = MemoryBlockDevice::new(4096, 256);
    block_on(restore_volume(&s, b.store(), &mut back)).unwrap();
    assert_eq!(back.to_bytes(), disk().inner().to_bytes());
    // b1 deleted too: nothing references them.
    assert!(block_on(b.delete("b1")).unwrap());
    let l = live(&mut [&mut a, &mut b]);
    assert_eq!(sweep(&shared, &l), (0, n));
    assert!(shared.0.borrow().blobs.is_empty());
}

#[test]
fn a_pod_reads_its_own_old_chunks_and_its_gc_leaves_the_shared_ones() {
    let shared = SharedMem::default();
    // A pod from before the shared store: its chunks in its own store.
    let mut old = Snapshots::new(MemoryBlobStore::default());
    let m = block_on(snapshot_volume(&mut disk(), old.store(), CS, None)).unwrap();
    block_on(old.save(info("s1"), &[("data", &m)])).unwrap();
    let mut p = Snapshots::new(WithSharedChunks {
        pod: old.store().clone(),
        shared: shared.clone(),
    });
    let mut back = MemoryBlockDevice::new(4096, 256);
    block_on(restore_volume(&m, p.store(), &mut back)).unwrap();
    assert_eq!(back.to_bytes(), disk().inner().to_bytes());
    // Its next snapshot moves them to the shared store.
    let m2 = block_on(snapshot_volume(&mut disk(), p.store(), CS, None)).unwrap();
    block_on(p.save(info("s2"), &[("data", &m2)])).unwrap();
    assert_eq!(block_on(p.store().migrate()).unwrap(), 2);
    assert!(
        p.store()
            .pod
            .blobs
            .keys()
            .all(|k| !k.starts_with("chunks/"))
    );
    assert_eq!(shared.0.borrow().blobs.len(), 2);
    let mut back = MemoryBlockDevice::new(4096, 256);
    block_on(restore_volume(&m, p.store(), &mut back)).unwrap();
    assert_eq!(back.to_bytes(), disk().inner().to_bytes());
    assert!(block_on(p.delete("s2")).unwrap());
    // A chunk another pod stored in the shared store is not the pod gc's to delete.
    block_on(shared.clone().put("chunks/00ff", b"x")).unwrap();
    assert!(block_on(p.delete("s1")).unwrap());
    assert!(
        p.store()
            .pod
            .blobs
            .keys()
            .all(|k| !k.starts_with("chunks/")),
        "its own old chunks freed"
    );
    assert!(shared.0.borrow().blobs.contains_key("chunks/00ff"));
}

#[test]
fn get_each_hands_on_every_key_once_the_pods_own_chunks_too() {
    let shared = SharedMem::default();
    let mut s = WithSharedChunks {
        pod: MemoryBlobStore::default(),
        shared: shared.clone(),
    };
    block_on(shared.clone().put("chunks/aa", b"shared")).unwrap();
    // (a chunk of a pod from before the shared store, and the pod's own key)
    block_on(s.pod.put("chunks/bb", b"old")).unwrap();
    block_on(s.pod.put("index", b"idx")).unwrap();
    let keys: Vec<String> = ["chunks/bb", "index", "chunks/aa", "chunks/cc"]
        .map(String::from)
        .into();
    let mut got = BTreeMap::new();
    block_on(s.get_each(&keys, &mut |i, v| {
        assert!(got.insert(i, v).is_none(), "key {i} twice");
        Ok(())
    }))
    .unwrap();
    assert_eq!(
        got,
        BTreeMap::from([
            (0, Some(b"old".to_vec())),
            (1, Some(b"idx".to_vec())),
            (2, Some(b"shared".to_vec())),
            (3, None),
        ])
    );
}

#[test]
fn a_ram_pack_is_shared_and_swept_with_its_snapshot() {
    let shared = SharedMem::default();
    let mut a = pod(&shared);
    let mut ram: Vec<u8> = (0..1usize << 20).map(|i| (i / 4096) as u8).collect();
    let m = block_on(snapshot_ram(&mut ram, 1 << 20, a.store(), CS, None)).unwrap();
    block_on(a.save(info("a1"), &[("ram", &m)])).unwrap();
    assert!(block_on(a.store().put_ram_pack(&m)).unwrap());
    let packs = block_on(shared.clone().list("packs")).unwrap();
    assert_eq!(packs.len(), 1, "in the shared store");
    assert!(block_on(LoadedRam::load(&m, a.store())).unwrap().packed());
    // Kept while a snapshot has the RAM, swept with the chunks once none has.
    assert_eq!(
        sweep(&shared, &live(&mut [&mut a])),
        (shared.0.borrow().blobs.len() - 1, 0)
    );
    let l = live(&mut [&mut a]);
    let mut s = shared.clone();
    assert_eq!(block_on(sweep_shared(&mut s, &l, &packs)).unwrap(), (1, 0));
    assert!(block_on(a.delete("a1")).unwrap());
    let l = live(&mut [&mut a]);
    assert_eq!(block_on(sweep_shared(&mut s, &l, &packs)).unwrap(), (0, 1));
    assert!(block_on(shared.clone().list("packs")).unwrap().is_empty());
}

#[test]
fn a_corrupt_shared_chunk_is_discarded() {
    let shared = SharedMem::default();
    let mut a = pod(&shared);
    let m = block_on(snapshot_volume(&mut disk(), a.store(), CS, None)).unwrap();
    block_on(a.save(info("a1"), &[("data", &m)])).unwrap();
    let key = shared.0.borrow().blobs.keys().next().unwrap().clone();
    shared
        .0
        .borrow_mut()
        .blobs
        .insert(key.clone(), encode_chunk(b"not it"));
    let mut back = MemoryBlockDevice::new(4096, 256);
    assert!(block_on(restore_volume(&m, a.store(), &mut back)).is_err());
    assert!(
        !shared.0.borrow().blobs.contains_key(&key),
        "gone: an import stores it again"
    );
}

#[test]
fn a_snapshot_on_a_deleted_base_rereads_the_chunks_it_lost() {
    let mut snaps = Snapshots::new(MemoryBlobStore::default());
    let mut dev = disk();
    let m1 = block_on(snapshot_volume(&mut dev, snaps.store(), CS, None)).unwrap();
    let _ = dev.take_dirty();
    block_on(snaps.save(info("s1"), &[("data", &m1)])).unwrap();
    // s1 deleted: its chunks are freed, but the device's base is still its manifest.
    assert!(block_on(snaps.delete("s1")).unwrap());
    assert!(
        snaps
            .store()
            .blobs
            .keys()
            .all(|k| !k.starts_with("chunks/"))
    );
    let dirty = dev.take_dirty();
    let m2 = block_on(snapshot_volume(
        &mut dev,
        snaps.store(),
        CS,
        Some((&m1, &dirty)),
    ))
    .unwrap();
    block_on(snaps.save(info("s2"), &[("data", &m2)])).unwrap();
    let mut back = MemoryBlockDevice::new(4096, 256);
    block_on(restore_volume(&m2, snaps.store(), &mut back)).unwrap();
    assert_eq!(back.to_bytes(), dev.inner().to_bytes());
}
