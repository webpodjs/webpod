//! Whole-workspace dump / restore, the workspace half of a pod snapshot.
//!
//! Stream format (little-endian): `"WPWD"`, u32 version 1, u64 metadata length, the metadata
//! as one log record (every inode, entry and inline file), then for each regular file stored
//! outside the metadata, in inode order: u64 inode, u64 size, the bytes; a 0 inode ends it.

use super::content::ContentStore;
use super::errno::Errno;
use super::fs::{Workspace, WorkspaceOptions};
use super::log::{LogFile, LogPair, V1, read_record, record};
use super::node::Ino;
use crate::snapshot::{BlobStore, ChunkSink, ChunkSource};

type R<T> = Result<T, Errno>;

const MAGIC: &[u8; 4] = b"WPWD";
const PIECE: usize = 1 << 20;

impl<C: ContentStore, L: LogFile> Workspace<C, L> {
    /// Writes the whole workspace into `sink` (after a sync, so the dump is what a restart
    /// would see).
    pub async fn dump<S: BlobStore>(&mut self, sink: &mut ChunkSink<'_, S>) -> R<()> {
        self.sync().await?;
        // (version 1's ops: a packed file's bytes are in the stream as any other's)
        let meta = record(&self.snapshot_ops_v1());
        sink.write(MAGIC).await?;
        sink.write(&1u32.to_le_bytes()).await?;
        sink.write(&(meta.len() as u64).to_le_bytes()).await?;
        sink.write(&meta).await?;
        let mut buf = vec![0u8; PIECE];
        for (ino, size) in self.external_files() {
            sink.write(&ino.to_le_bytes()).await?;
            sink.write(&size.to_le_bytes()).await?;
            let mut off = 0u64;
            while off < size {
                let n = ((size - off) as usize).min(PIECE);
                let got = self.read(ino, off, &mut buf[..n]).await?;
                buf[got..n].fill(0);
                sink.write(&buf[..n]).await?;
                off += n as u64;
            }
        }
        sink.write(&0u64.to_le_bytes()).await?;
        Ok(())
    }

    /// Rebuilds a workspace from a dump, replacing whatever `content` and `logs` held. `pins`:
    /// the inodes a resumed 9P session holds open (`P9Server::pinned`), kept even if unlinked.
    pub async fn restore<S: BlobStore>(
        content: C,
        logs: [L; 2],
        opts: WorkspaceOptions,
        src: &mut ChunkSource<'_, S>,
        pins: &[Ino],
    ) -> R<Self> {
        Self::restore_v2(content, logs, None, opts, src, pins).await
    }

    /// [`Workspace::restore`] of a store with version 2's files too (`v2`, [`Workspace::open_v2`]):
    /// the store is version 1 afterwards (the guard and version 2's files, its packs, gone).
    pub async fn restore_v2<S: BlobStore>(
        mut content: C,
        mut logs: [L; 2],
        mut v2: Option<[L; 2]>,
        opts: WorkspaceOptions,
        src: &mut ChunkSource<'_, S>,
        pins: &[Ino],
    ) -> R<Self> {
        let mut head = [0u8; 8];
        src.read_exact(&mut head).await?;
        if &head[..4] != MAGIC || head[4..] != 1u32.to_le_bytes() {
            return Err(Errno::EINVAL);
        }
        let len = src.read_u64().await? as usize;
        let mut meta = vec![0u8; len];
        src.read_exact(&mut meta).await?;
        let (ops, end) = read_record(&meta, 0).ok_or(Errno::EIO)?;
        if end != meta.len() {
            return Err(Errno::EIO);
        }
        content.prepare().await?;
        for ino in content.list().await? {
            content.remove(ino).await?;
        }
        for n in content.pack_list().await? {
            content.pack_remove(n).await?;
        }
        let mut buf = vec![0u8; PIECE];
        loop {
            let ino: Ino = src.read_u64().await?;
            if ino == 0 {
                break;
            }
            let size = src.read_u64().await?;
            let mut off = 0u64;
            while off < size {
                let n = ((size - off) as usize).min(PIECE);
                src.read_exact(&mut buf[..n]).await?;
                content.write(ino, off, &buf[..n]).await?;
                off += n as u64;
            }
            // Whole: written as a closed file's, not kept for a close that never comes.
            content.released(ino).await?;
            content.flush(ino).await?;
        }
        // A new version 1 log, whatever the files held (the guard too); version 2's emptied after.
        LogPair::init(&mut logs, V1, 0, &ops).await?;
        if let Some(v2) = v2.as_mut() {
            for f in v2.iter_mut() {
                f.truncate(0).await?;
                f.flush().await?;
            }
        }
        Workspace::open_v2_pinned(content, logs, v2, opts, pins).await
    }
}

#[cfg(test)]
mod tests {
    use crate::snapshot::{ChunkSink, ChunkSource, MemoryBlobStore};
    use crate::testutil::block_on;
    use crate::workspace::*;

    type Ws = Workspace<MemoryContent, MemoryLogFile>;

    fn ws() -> Ws {
        block_on(Workspace::open(
            MemoryContent::default(),
            Default::default(),
            WorkspaceOptions::default(),
        ))
        .unwrap()
    }

    #[test]
    fn dump_restore_preserves_everything() {
        let mut w = ws();
        let o = WriteOptions::default();
        block_on(w.mkdir_path(b"/workspace/src/deep", true, 0o750)).unwrap();
        block_on(w.write_path(b"/workspace/small.txt", 0, b"inline", o)).unwrap();
        let big: Vec<u8> = (0..300_000u32).map(|i| (i % 253) as u8).collect();
        block_on(w.write_path(b"/workspace/src/big.bin", 0, &big, o)).unwrap();
        block_on(w.symlink_path(b"src/big.bin", b"/workspace/link")).unwrap();
        let f = w.resolve(b"/workspace/small.txt", true).unwrap();
        block_on(w.link(f, ROOT_INO, b"hard")).unwrap();
        block_on(w.setxattr(f, b"user.k", b"v", XattrFlags::default())).unwrap();
        block_on(w.chmod_path(b"/workspace/src/big.bin", 0o700)).unwrap();

        let mut store = MemoryBlobStore::default();
        let mut sink = ChunkSink::new(&mut store, 65536);
        block_on(w.dump(&mut sink)).unwrap();
        let m = block_on(sink.finish()).unwrap();

        // Restore over a workspace with unrelated data: it is replaced.
        let mut other = ws();
        block_on(other.write_path(b"/workspace/junk", 0, &[1u8; 10_000], o)).unwrap();
        block_on(other.sync()).unwrap();
        let logs = std::mem::take(other.log_files_mut());
        let content = std::mem::take(other.content_mut());
        let mut src = ChunkSource::new(&mut store, m);
        let mut r = block_on(Workspace::restore(
            content,
            logs,
            WorkspaceOptions::default(),
            &mut src,
            &[],
        ))
        .unwrap();
        assert!(r.stat_path(b"/workspace/junk", false).is_err());
        assert_eq!(
            block_on(r.read_path(b"/workspace/small.txt")).unwrap(),
            b"inline"
        );
        assert_eq!(block_on(r.read_path(b"/workspace/link")).unwrap(), big);
        assert_eq!(
            r.stat_path(b"/workspace/src/big.bin", true).unwrap().perm,
            0o700
        );
        assert_eq!(
            r.stat_path(b"/workspace/src/deep", true).unwrap().perm,
            0o750
        );
        assert_eq!(r.stat_path(b"/workspace/hard", true).unwrap().nlink, 2);
        assert_eq!(r.getxattr(f, b"user.k").unwrap(), b"v");
        assert_eq!(
            r.content_mut().objects.len(),
            1,
            "only the big file is outside the metadata"
        );
        // And it keeps working after the restore.
        block_on(r.write_path(b"/workspace/new", 0, b"n", o)).unwrap();
        assert!(r.stat_path(b"/workspace/new", true).is_ok());
    }

    #[test]
    fn corrupt_or_foreign_streams_are_rejected() {
        let mut store = MemoryBlobStore::default();
        let mut sink = ChunkSink::new(&mut store, 65536);
        block_on(sink.write(b"not a workspace dump")).unwrap();
        let m = block_on(sink.finish()).unwrap();
        let w = ws();
        let mut w = w;
        let logs = std::mem::take(w.log_files_mut());
        let mut src = ChunkSource::new(&mut store, m);
        assert!(
            block_on(Workspace::restore(
                MemoryContent::default(),
                logs,
                WorkspaceOptions::default(),
                &mut src,
                &[]
            ))
            .is_err()
        );
    }
}
