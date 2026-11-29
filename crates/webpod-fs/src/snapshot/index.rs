use std::collections::{BTreeMap, BTreeSet};

use super::store::{BlobStore, chunk_key, hex, manifest_key};
use crate::error::{Error, Result};
use crate::image::{Manifest, ZERO_HASH};

const INDEX_KEY: &str = "index";
const INDEX_NEXT: &str = "index.next";

fn parse_index(text: &str) -> Option<Vec<SnapshotInfo>> {
    let body = text.strip_suffix('\n')?;
    let (records, last) = body.rsplit_once('\n').unwrap_or(("", body));
    let n: usize = last.strip_prefix("end ")?.parse().ok()?;
    let all = SnapshotInfo::decode_all(records).ok()?;
    (all.len() == n).then_some(all)
}

/// Snapshot, volume and metadata key names: 1-64 of `[A-Za-z0-9._-]`, not starting with `.`.
pub fn valid_name(s: &str) -> bool {
    (1..=64).contains(&s.len())
        && !s.starts_with('.')
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn valid_value(s: &str) -> bool {
    s.len() <= 256 && s.bytes().all(|b| b.is_ascii_graphic())
}

/// A named snapshot: when, which volume manifests, and binding metadata (engine, image, ...).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SnapshotInfo {
    pub name: String,
    /// Milliseconds since the epoch.
    pub created_ms: u64,
    /// Volume name (`data`, `workspace`, ...) -> manifest id.
    pub volumes: BTreeMap<String, String>,
    pub meta: BTreeMap<String, String>,
}

impl SnapshotInfo {
    /// Text form used in the index and in exports (one record per line):
    /// `snapshot <name> <created_ms>`, then `volume <name> <manifest id>` and `meta <key> <value>`.
    pub fn encode(&self) -> String {
        let mut s = format!("snapshot {} {}\n", self.name, self.created_ms);
        for (k, v) in &self.volumes {
            s.push_str(&format!("volume {k} {v}\n"));
        }
        for (k, v) in &self.meta {
            s.push_str(&format!("meta {k} {v}\n"));
        }
        s
    }

    /// Parses records produced by [`SnapshotInfo::encode`] (possibly several, concatenated).
    pub fn decode_all(text: &str) -> Result<Vec<SnapshotInfo>> {
        let bad = |l: &str| Error::Io(format!("bad snapshot record {l:?}"));
        let mut out: Vec<SnapshotInfo> = Vec::new();
        for line in text.lines().filter(|l| !l.is_empty()) {
            let f: Vec<&str> = line.split(' ').collect();
            match f.as_slice() {
                ["snapshot", name, created] if valid_name(name) => out.push(SnapshotInfo {
                    name: name.to_string(),
                    created_ms: created.parse().map_err(|_| bad(line))?,
                    volumes: BTreeMap::new(),
                    meta: BTreeMap::new(),
                }),
                ["volume", name, id]
                    if valid_name(name)
                        && id.len() == 64
                        && id.bytes().all(|b| b.is_ascii_hexdigit()) =>
                {
                    out.last_mut()
                        .ok_or_else(|| bad(line))?
                        .volumes
                        .insert(name.to_string(), id.to_string());
                }
                ["meta", k, v] if valid_name(k) && valid_value(v) => {
                    out.last_mut()
                        .ok_or_else(|| bad(line))?
                        .meta
                        .insert(k.to_string(), v.to_string());
                }
                _ => return Err(bad(line)),
            }
        }
        Ok(out)
    }
}

/// The snapshots kept in a [`BlobStore`]: `index`, `manifests/<id>`, `chunks/<hash>`.
pub struct Snapshots<S> {
    store: S,
}

impl<S: BlobStore> Snapshots<S> {
    pub fn new(store: S) -> Self {
        Self { store }
    }

    pub fn store(&mut self) -> &mut S {
        &mut self.store
    }

    /// The index is written twice (`index.next`, then `index`), so a torn write leaves one
    /// intact copy; a copy ends with an `end <count>` line.
    pub async fn list(&mut self) -> Result<Vec<SnapshotInfo>> {
        for key in [INDEX_KEY, INDEX_NEXT] {
            if let Some(b) = self.store.get(key).await? {
                if let Some(all) = parse_index(&String::from_utf8_lossy(&b)) {
                    return Ok(all);
                }
            }
        }
        Ok(Vec::new())
    }

    async fn write_index(&mut self, all: &[SnapshotInfo]) -> Result<()> {
        let mut text: String = all.iter().map(SnapshotInfo::encode).collect();
        text.push_str(&format!("end {}\n", all.len()));
        self.store.put(INDEX_NEXT, text.as_bytes()).await?;
        self.store.put(INDEX_KEY, text.as_bytes()).await
    }

    pub async fn get(&mut self, name: &str) -> Result<Option<SnapshotInfo>> {
        Ok(self.list().await?.into_iter().find(|s| s.name == name))
    }

    pub async fn manifest(&mut self, id: &str) -> Result<Manifest> {
        let b = self
            .store
            .get(&manifest_key(id))
            .await?
            .ok_or_else(|| Error::Io(format!("manifest {id} missing")))?;
        let m = Manifest::decode(&b)?;
        if m.id() != id {
            return Err(Error::Io(format!("manifest {id} is corrupt")));
        }
        Ok(m)
    }

    /// Records a snapshot whose volume chunks are already in the store (see
    /// [`super::snapshot_volume`]); replaces a snapshot with the same name.
    pub async fn save(
        &mut self,
        mut info: SnapshotInfo,
        volumes: &[(&str, &Manifest)],
    ) -> Result<SnapshotInfo> {
        if !valid_name(&info.name)
            || info
                .meta
                .iter()
                .any(|(k, v)| !valid_name(k) || !valid_value(v))
        {
            return Err(Error::Io(format!(
                "invalid snapshot name or metadata for {:?}",
                info.name
            )));
        }
        info.volumes.clear();
        for (name, m) in volumes {
            if !valid_name(name) {
                return Err(Error::Io(format!("invalid volume name {name:?}")));
            }
            let id = m.id();
            self.store.put(&manifest_key(&id), &m.encode()).await?;
            info.volumes.insert(name.to_string(), id);
        }
        let mut all = self.list().await?;
        all.retain(|s| s.name != info.name);
        all.push(info.clone());
        self.write_index(&all).await?;
        self.gc().await?;
        Ok(info)
    }

    /// Deletes a snapshot and the manifests and chunks no other snapshot uses.
    pub async fn delete(&mut self, name: &str) -> Result<bool> {
        let mut all = self.list().await?;
        let before = all.len();
        all.retain(|s| s.name != name);
        if all.len() == before {
            return Ok(false);
        }
        self.write_index(&all).await?;
        self.gc().await?;
        Ok(true)
    }

    /// Removes manifests and chunks not referenced by any snapshot in the index.
    pub async fn gc(&mut self) -> Result<()> {
        let all = self.list().await?;
        let live_manifests: BTreeSet<String> = all
            .iter()
            .flat_map(|s| s.volumes.values().cloned())
            .collect();
        let mut live_chunks = BTreeSet::new();
        for id in &live_manifests {
            let m = self.manifest(id).await?;
            for i in 0..m.chunk_count() {
                if *m.hash(i) != ZERO_HASH {
                    live_chunks.insert(chunk_key(m.hash(i)));
                }
            }
        }
        for k in self.store.list("manifests").await? {
            if !live_manifests.contains(&k["manifests/".len()..]) {
                self.store.delete(&k).await?;
            }
        }
        for k in self.store.list("chunks").await? {
            if !live_chunks.contains(&k) {
                self.store.delete(&k).await?;
            }
        }
        Ok(())
    }

    /// Bytes of distinct chunks a snapshot references (its export size, roughly).
    pub async fn unique_bytes(&mut self, info: &SnapshotInfo) -> Result<u64> {
        let mut seen = BTreeSet::new();
        let mut total = 0;
        for id in info.volumes.values() {
            let m = self.manifest(id).await?;
            for i in 0..m.chunk_count() {
                if *m.hash(i) != ZERO_HASH && seen.insert(hex(m.hash(i))) {
                    total += m.chunk_len(i) as u64;
                }
            }
        }
        Ok(total)
    }
}
