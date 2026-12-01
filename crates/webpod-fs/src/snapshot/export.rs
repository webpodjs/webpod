//! Snapshot export / import: one uncompressed tar file.
//!
//! | Entry | Content |
//! |---|---|
//! | `webpod-snapshot` | the [`SnapshotInfo`] record (text, first entry) |
//! | `manifests/<id>` | each volume manifest (`.wpim` format) |
//! | `chunks/<sha256>` | each distinct non-zero chunk, as stored (tag byte: 0 raw, 1 lz4) |
//!
//! Import verifies every manifest id and chunk hash before recording the snapshot.

use std::collections::BTreeSet;
use std::io::{Read, Write};

use super::index::{SnapshotInfo, Snapshots};
use super::store::{BlobStore, chunk_key, decode_chunk, hex, manifest_key};
use crate::error::{Error, Result};
use crate::image::{Manifest, ZERO_HASH, hash_chunk};

fn io(e: std::io::Error) -> Error {
    Error::Io(e.to_string())
}

fn entry<W: Write>(t: &mut tar::Builder<W>, path: &str, data: &[u8]) -> Result<()> {
    let mut h = tar::Header::new_ustar();
    h.set_entry_type(tar::EntryType::Regular);
    h.set_mode(0o644);
    h.set_size(data.len() as u64);
    h.set_mtime(0);
    t.append_data(&mut h, path, data).map_err(io)
}

/// Writes snapshot `name` to `out`.
pub async fn export_snapshot<S: BlobStore, W: Write>(
    snaps: &mut Snapshots<S>,
    name: &str,
    out: W,
) -> Result<W> {
    let info = snaps
        .get(name)
        .await?
        .ok_or_else(|| Error::Io(format!("no snapshot {name:?}")))?;
    let mut t = tar::Builder::new(out);
    entry(&mut t, "webpod-snapshot", info.encode().as_bytes())?;
    let mut seen = BTreeSet::new();
    for id in info.volumes.values() {
        let m = snaps.manifest(id).await?;
        entry(&mut t, &manifest_key(id), &m.encode())?;
        for i in 0..m.chunk_count() {
            let h = *m.hash(i);
            if h == ZERO_HASH || !seen.insert(h) {
                continue;
            }
            let data = snaps
                .store()
                .get(&chunk_key(&h))
                .await?
                .ok_or_else(|| Error::Io(format!("chunk {} missing", hex(&h))))?;
            entry(&mut t, &chunk_key(&h), &data)?;
        }
    }
    t.into_inner().map_err(io)
}

/// Reads an exported snapshot into `snaps`, optionally under another name. Fails (storing
/// nothing in the index) if any entry is corrupt or a referenced chunk is missing.
pub async fn import_snapshot<S: BlobStore, R: Read>(
    snaps: &mut Snapshots<S>,
    input: R,
    rename: Option<&str>,
) -> Result<SnapshotInfo> {
    let mut ar = tar::Archive::new(input);
    let mut info: Option<SnapshotInfo> = None;
    let mut manifests = Vec::new();
    for e in ar.entries().map_err(io)? {
        let mut e = e.map_err(io)?;
        let path = e.path().map_err(io)?.to_string_lossy().into_owned();
        let mut data = Vec::new();
        e.read_to_end(&mut data).map_err(io)?;
        if path == "webpod-snapshot" {
            let mut all = SnapshotInfo::decode_all(&String::from_utf8_lossy(&data))?;
            if all.len() != 1 {
                return Err(Error::Io("export must hold exactly one snapshot".into()));
            }
            info = all.pop();
        } else if let Some(id) = path.strip_prefix("manifests/") {
            let m = Manifest::decode(&data)?;
            if m.id() != id {
                return Err(Error::Io(format!("manifest {id} is corrupt")));
            }
            manifests.push(m);
        } else if let Some(h) = path.strip_prefix("chunks/") {
            // Stored encoded (as exported); verify what it decodes to.
            if hex(&hash_chunk(&decode_chunk(&data)?)) != h {
                return Err(Error::Io(format!("chunk {h} is corrupt")));
            }
            // Another snapshot (another pod's, the chunks being the origin's) may have it already;
            // written again if what is stored is not it (a write cut short).
            let stored = snaps.store().get(&path).await?;
            let whole = stored
                .and_then(|s| decode_chunk(&s).ok())
                .is_some_and(|d| hex(&hash_chunk(&d)) == h);
            if !whole {
                snaps.store().put(&path, &data).await?;
            }
        } else {
            return Err(Error::Io(format!("unexpected entry {path:?}")));
        }
    }
    let mut info = info.ok_or_else(|| Error::Io("not a webpod snapshot".into()))?;
    if let Some(n) = rename {
        info.name = n.to_string();
    }
    let mut named = Vec::new();
    for (vol, id) in &info.volumes {
        let m = manifests
            .iter()
            .find(|m| &m.id() == id)
            .ok_or_else(|| Error::Io(format!("manifest {id} missing")))?;
        for i in 0..m.chunk_count() {
            let h = m.hash(i);
            if *h != ZERO_HASH && !snaps.store().contains(&chunk_key(h)).await? {
                return Err(Error::Io(format!("chunk {} missing", hex(h))));
            }
        }
        named.push((vol.clone(), m.clone()));
    }
    let refs: Vec<(&str, &Manifest)> = named.iter().map(|(v, m)| (v.as_str(), m)).collect();
    snaps.save(info, &refs).await
}
