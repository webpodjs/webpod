//! Guest RAM snapshots (route (c) of docs/design/snapshot.md): the host reads guest RAM from
//! the engine's memory in fixed-size chunks and writes it back before `migrate-incoming`.

use std::collections::BTreeMap;
use std::rc::Rc;

use super::store::{BlobStore, get_chunk, get_chunks, get_chunks_packed};
use super::{DirtyMap, snapshot_volume};
use crate::device::{BlockDevice, Geometry};
use crate::error::{Error, Result};
use crate::image::{Manifest, ZERO_HASH};

/// Read access to guest RAM (a view of the engine's SharedArrayBuffer in the browser).
pub trait RamSource {
    fn read(&mut self, offset: u64, buf: &mut [u8]) -> Result<()>;
}

/// Write access to guest RAM.
pub trait RamSink {
    fn write(&mut self, offset: u64, data: &[u8]) -> Result<()>;
    fn zero(&mut self, offset: u64, len: u64) -> Result<()>;
}

impl RamSource for Vec<u8> {
    fn read(&mut self, offset: u64, buf: &mut [u8]) -> Result<()> {
        let o = offset as usize;
        buf.copy_from_slice(
            self.get(o..o + buf.len())
                .ok_or_else(|| Error::Io("RAM read out of range".into()))?,
        );
        Ok(())
    }
}

impl RamSink for Vec<u8> {
    fn write(&mut self, offset: u64, data: &[u8]) -> Result<()> {
        let o = offset as usize;
        self.get_mut(o..o + data.len())
            .ok_or_else(|| Error::Io("RAM write out of range".into()))?
            .copy_from_slice(data);
        Ok(())
    }
    fn zero(&mut self, offset: u64, len: u64) -> Result<()> {
        let o = offset as usize;
        self.get_mut(o..o + len as usize)
            .ok_or_else(|| Error::Io("RAM write out of range".into()))?
            .fill(0);
        Ok(())
    }
}

/// Read-only block device over a RAM source (4 KiB blocks), so RAM reuses volume snapshots.
struct RamDevice<'a, R> {
    ram: &'a mut R,
    size: u64,
}

impl<R: RamSource> BlockDevice for RamDevice<'_, R> {
    fn geometry(&self) -> Geometry {
        Geometry {
            block_size: 4096,
            num_blocks: self.size / 4096,
            read_only: true,
        }
    }
    async fn read(&mut self, lba: u64, buf: &mut [u8]) -> Result<()> {
        self.geometry().check(lba, buf.len())?;
        self.ram.read(lba * 4096, buf)
    }
    async fn write(&mut self, _: u64, _: &[u8]) -> Result<()> {
        Err(Error::ReadOnly)
    }
    async fn flush(&mut self) -> Result<()> {
        Ok(())
    }
}

/// Snapshots `size` bytes of guest RAM (a multiple of 4 KiB) into `store`. Zero chunks cost
/// nothing; with `base` (a previous RAM snapshot and the chunks changed since) clean chunks are
/// not reread.
pub async fn snapshot_ram<R: RamSource, S: BlobStore>(
    ram: &mut R,
    size: u64,
    store: &mut S,
    chunk_size: u32,
    base: Option<(&Manifest, &DirtyMap)>,
) -> Result<Manifest> {
    if size % 4096 != 0 {
        return Err(Error::Misaligned {
            len: size as usize,
            block_size: 4096,
        });
    }
    snapshot_volume(&mut RamDevice { ram, size }, store, chunk_size, base).await
}

/// Writes a RAM snapshot back. `fresh`: the RAM is known to be all zeros (a just-started
/// engine), so zero chunks are skipped. Returns the bytes written.
pub async fn restore_ram<W: RamSink, S: BlobStore>(
    m: &Manifest,
    store: &mut S,
    ram: &mut W,
    fresh: bool,
) -> Result<u64> {
    let cs = u64::from(m.chunk_size());
    let mut written = 0;
    for i in 0..m.chunk_count() {
        let h = *m.hash(i);
        let len = m.chunk_len(i);
        let off = i as u64 * cs;
        if h == ZERO_HASH {
            if !fresh {
                ram.zero(off, len as u64)?;
            }
            continue;
        }
        let data = get_chunk(store, &h, len)
            .await?
            .ok_or_else(|| Error::Io(format!("RAM chunk {i} missing")))?;
        ram.write(off, &data)?;
        written += len as u64;
    }
    Ok(written)
}

/// A snapshot's RAM read ahead of the restore (decompressed, non-zero chunks only), so that
/// filling the guest RAM is only copies (`prefetch-memory`: the host loads it while the engine
/// starts, before it announces its RAM).
pub struct LoadedRam {
    manifest: Manifest,
    /// (offset, data); a chunk repeated in the RAM shares its data.
    chunks: Vec<(u64, Rc<[u8]>)>,
    /// What it read from the store came from the RAM's pack ([`super::ram_pack`]), in one read.
    packed: bool,
}

impl LoadedRam {
    /// Reads every non-zero chunk of `m` from `store`: from its RAM pack where the store has one
    /// ([`super::ram_pack`], one read), else as [`LoadedRam::assemble`] does.
    pub async fn load<S: BlobStore>(m: &Manifest, store: &mut S) -> Result<Self> {
        let want = super::ram_pack::chunks_of(m);
        if !want.is_empty()
            && let Some(got) = get_chunks_packed(store, m, &want).await?
        {
            let stored = want
                .iter()
                .zip(got)
                .map(|((h, _), d)| (*h, Rc::<[u8]>::from(d)))
                .collect();
            return Ok(Self::of(m, &stored, true));
        }
        Self::assemble(m, &std::collections::HashMap::new(), store).await
    }

    /// Reads every non-zero chunk of `m` but those in `known` (by hash, e.g. just downloaded and
    /// verified, taken from there) from `store` one by one, ahead of their decoding and
    /// verification where the store can (OPFS reads are the browser's I/O, its hashes WebCrypto's:
    /// `get_chunks`); not from a pack: an import reads back what the store has so, every chunk of it
    /// (one cut short is discarded, then downloaded again).
    pub async fn assemble<S: BlobStore>(
        m: &Manifest,
        known: &std::collections::HashMap<crate::image::Hash, Rc<[u8]>>,
        store: &mut S,
    ) -> Result<Self> {
        // The first index of each distinct chunk to read back.
        let mut seen = std::collections::HashSet::new();
        let wanted: Vec<usize> = (0..m.chunk_count())
            .filter(|&i| {
                let h = m.hash(i);
                *h != ZERO_HASH && !known.contains_key(h) && seen.insert(*h)
            })
            .collect();
        let want: Vec<_> = wanted
            .iter()
            .map(|&i| (*m.hash(i), m.chunk_len(i)))
            .collect();
        // (every corrupt chunk discarded before the error, so that one import fetches them all again)
        let got = get_chunks(store, &want).await?;
        let mut stored = known.clone();
        for (&i, data) in wanted.iter().zip(got) {
            let data = data.ok_or_else(|| Error::Io(format!("RAM chunk {i} missing")))?;
            stored.insert(*m.hash(i), Rc::<[u8]>::from(data));
        }
        Ok(Self::of(m, &stored, false))
    }

    /// `m`'s RAM of its chunks in `all` (by hash: each there).
    fn of(
        m: &Manifest,
        all: &std::collections::HashMap<crate::image::Hash, Rc<[u8]>>,
        packed: bool,
    ) -> Self {
        let cs = u64::from(m.chunk_size());
        let chunks = (0..m.chunk_count())
            .filter(|&i| *m.hash(i) != ZERO_HASH)
            .map(|i| (i as u64 * cs, Rc::clone(&all[m.hash(i)])))
            .collect();
        Self {
            manifest: m.clone(),
            chunks,
            packed,
        }
    }

    pub fn manifest(&self) -> &Manifest {
        &self.manifest
    }

    /// Whether what it read from the store came from the RAM's pack: if not, one is worth writing
    /// ([`BlobStore::put_ram_pack`]) for the next read.
    pub fn packed(&self) -> bool {
        self.packed
    }

    /// Non-zero bytes held.
    pub fn bytes(&self) -> u64 {
        self.chunks.iter().map(|(_, d)| d.len() as u64).sum()
    }

    /// Fills `ram` as [`restore_ram`] would; returns the non-zero bytes written.
    pub fn fill<W: RamSink>(&self, ram: &mut W, fresh: bool) -> Result<u64> {
        if !fresh {
            let m = &self.manifest;
            let cs = u64::from(m.chunk_size());
            for i in (0..m.chunk_count()).filter(|&i| *m.hash(i) == ZERO_HASH) {
                ram.zero(i as u64 * cs, m.chunk_len(i) as u64)?;
            }
        }
        for (off, data) in &self.chunks {
            ram.write(*off, data)?;
        }
        Ok(self.bytes())
    }
}

/// The metadata keys a memory snapshot is bound to (docs/design/snapshot.md, section 2).
pub const BINDING_KEYS: &[&str] = &[
    "engine", "machine", "cpus", "ram", "devices", "kernel", "cmdline", "image", "cpu",
];

/// Binding keys that older engines do not have (`cpu`: their QEMU arguments have no `-cpu`):
/// absent from both the snapshot and the machine, they match.
const OPTIONAL_BINDING_KEYS: &[&str] = &["cpu"];

/// Compares a snapshot's binding metadata with the machine about to resume it. Returns the
/// mismatching keys (`key: snapshot != current`); empty means compatible. A key the snapshot
/// lacks is a mismatch (an incomplete header never resumes), but for an optional key that the
/// machine lacks too.
pub fn check_binding(
    snapshot: &BTreeMap<String, String>,
    current: &BTreeMap<String, String>,
) -> Vec<String> {
    BINDING_KEYS
        .iter()
        .filter_map(|k| {
            let (a, b) = (snapshot.get(*k), current.get(*k));
            let both_absent = a.is_none() && b.is_none() && OPTIONAL_BINDING_KEYS.contains(k);
            ((a.is_none() && !both_absent) || a != b).then(|| {
                format!(
                    "{k}: {} != {}",
                    a.map_or("(missing)", String::as_str),
                    b.map_or("(missing)", String::as_str)
                )
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::super::store::MemoryBlobStore;
    use super::*;
    use crate::testutil::block_on;

    #[test]
    fn loaded_ram_fills_like_restore() {
        let mut ram = vec![0u8; 1 << 20];
        ram[1000..70_000].fill(7);
        ram[500_000] = 1;
        let mut store = MemoryBlobStore::default();
        let m = block_on(snapshot_ram(
            &mut ram.clone(),
            1 << 20,
            &mut store,
            65536,
            None,
        ))
        .unwrap();
        let loaded = block_on(LoadedRam::load(&m, &mut store)).unwrap();
        assert_eq!(loaded.bytes(), 3 * 65536);
        let mut fresh = vec![0u8; 1 << 20];
        assert_eq!(loaded.fill(&mut fresh, true).unwrap(), 3 * 65536);
        assert_eq!(fresh, ram);
        let mut dirty = vec![9u8; 1 << 20];
        loaded.fill(&mut dirty, false).unwrap();
        assert_eq!(dirty, ram);
    }

    #[test]
    fn loading_discards_every_corrupt_chunk() {
        // 32 distinct chunks of 64 KiB.
        let ram: Vec<u8> = (0..1usize << 21)
            .map(|i| (i * 7 / 65536) as u8 + 1)
            .collect();
        let mut store = MemoryBlobStore::default();
        let m = block_on(snapshot_ram(
            &mut ram.clone(),
            1 << 21,
            &mut store,
            65536,
            None,
        ))
        .unwrap();
        // Chunks 1 and 30 (two batches) cut short: both gone, for one import to fetch again.
        let keys = [1, 30].map(|i| super::super::store::chunk_key(m.hash(i)));
        for k in &keys {
            let v = store.blobs[k].clone();
            store.blobs.insert(k.clone(), v[..v.len() / 2].to_vec());
        }
        assert!(block_on(LoadedRam::load(&m, &mut store)).is_err());
        assert!(keys.iter().all(|k| !store.blobs.contains_key(k)));
    }

    #[test]
    fn loading_finds_a_changed_chunk_by_its_hash() {
        let ram: Vec<u8> = (0..1usize << 20)
            .map(|i| (i * 7 / 65536) as u8 + 1)
            .collect();
        let mut store = MemoryBlobStore::default();
        let m = block_on(snapshot_ram(
            &mut ram.clone(),
            1 << 20,
            &mut store,
            65536,
            None,
        ))
        .unwrap();
        // Chunk 5's stored bytes decode, to the bytes of another chunk of its length.
        let k = super::super::store::chunk_key(m.hash(5));
        store
            .blobs
            .insert(k.clone(), super::super::store::encode_chunk(&ram[..65536]));
        let e = block_on(LoadedRam::load(&m, &mut store)).err().unwrap();
        assert!(e.to_string().contains("1 chunks corrupt"), "{e}");
        assert!(!store.blobs.contains_key(&k));
    }

    #[test]
    fn assembled_ram_takes_known_chunks_from_memory() {
        let mut ram = vec![0u8; 1 << 20];
        ram[1000..70_000].fill(7);
        ram[500_000] = 1;
        let mut store = MemoryBlobStore::default();
        let m = block_on(snapshot_ram(
            &mut ram.clone(),
            1 << 20,
            &mut store,
            65536,
            None,
        ))
        .unwrap();
        // Chunk 0 known, as just downloaded; the others are read from the store.
        let known = std::collections::HashMap::from([(*m.hash(0), Rc::from(&ram[..65536]))]);
        let loaded = block_on(LoadedRam::assemble(&m, &known, &mut store)).unwrap();
        let mut fresh = vec![0u8; 1 << 20];
        loaded.fill(&mut fresh, true).unwrap();
        assert_eq!(fresh, ram);
        // Known chunks need no store: with an empty one, only they can be there.
        let all: std::collections::HashMap<_, _> = (0..m.chunk_count())
            .filter(|&i| *m.hash(i) != ZERO_HASH)
            .map(|i| (*m.hash(i), Rc::from(&ram[i * 65536..(i + 1) * 65536])))
            .collect();
        let empty = block_on(LoadedRam::assemble(
            &m,
            &all,
            &mut MemoryBlobStore::default(),
        ));
        assert_eq!(empty.unwrap().bytes(), 3 * 65536);
        assert!(
            block_on(LoadedRam::assemble(
                &m,
                &known,
                &mut MemoryBlobStore::default()
            ))
            .is_err()
        );
    }

    #[test]
    fn ram_roundtrip_skips_zero_and_compresses() {
        let size = 4 << 20;
        let mut ram = vec![0u8; size];
        // Some text-like (compressible) pages and some random ones.
        for (i, b) in ram[..256 * 1024].iter_mut().enumerate() {
            *b = b"kernel data structures "[i % 23];
        }
        let mut x: u32 = 7;
        for b in ram[1 << 20..(1 << 20) + 65536].iter_mut() {
            x ^= x << 13;
            x ^= x >> 17;
            x ^= x << 5;
            *b = x as u8;
        }
        let mut store = MemoryBlobStore::default();
        let m = block_on(snapshot_ram(&mut ram, size as u64, &mut store, 65536, None)).unwrap();
        let chunks: Vec<_> = store
            .blobs
            .iter()
            .filter(|(k, _)| k.starts_with("chunks/"))
            .collect();
        assert_eq!(
            chunks.len(),
            5,
            "4 distinct text chunks dedup to 1, plus 1 random... "
        );
        let stored: usize = chunks.iter().map(|(_, v)| v.len()).sum();
        assert!(stored < 65536 * 2, "text compressed, random kept: {stored}");
        let mut fresh = vec![0u8; size];
        let n = block_on(restore_ram(&m, &mut store, &mut fresh, true)).unwrap();
        assert_eq!(fresh, ram);
        assert_eq!(n, 5 * 65536);
        let mut dirty = vec![9u8; size];
        block_on(restore_ram(&m, &mut store, &mut dirty, false)).unwrap();
        assert_eq!(dirty, ram);
    }

    #[test]
    fn binding_mismatches_are_reported() {
        let mut a: BTreeMap<String, String> = BINDING_KEYS
            .iter()
            .map(|k| (k.to_string(), "x".to_string()))
            .collect();
        let b = a.clone();
        assert!(check_binding(&a, &b).is_empty());
        a.insert("ram".into(), "512M".into());
        a.remove("kernel");
        let m = check_binding(&a, &b);
        assert_eq!(m, ["ram: 512M != x", "kernel: (missing) != x"]);
    }

    #[test]
    fn cpu_binds_when_either_side_has_it() {
        let mut a: BTreeMap<String, String> = BINDING_KEYS
            .iter()
            .filter(|k| **k != "cpu")
            .map(|k| (k.to_string(), "x".to_string()))
            .collect();
        let mut b = a.clone();
        assert!(
            check_binding(&a, &b).is_empty(),
            "older engine on both sides"
        );
        b.insert("cpu".into(), "qemu64,+popcnt".into());
        assert_eq!(check_binding(&a, &b), ["cpu: (missing) != qemu64,+popcnt"]);
        a.insert("cpu".into(), "qemu64".into());
        assert_eq!(check_binding(&a, &b), ["cpu: qemu64 != qemu64,+popcnt"]);
        b.remove("cpu");
        assert_eq!(check_binding(&a, &b), ["cpu: qemu64 != (missing)"]);
    }
}
