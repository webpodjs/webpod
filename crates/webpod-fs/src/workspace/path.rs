//! Path-based operations with the semantics of the SDK's `PodFs` (Node-like), used for page
//! access to the workspace. Paths are absolute guest paths under the mount point.

use super::attr::{Attr, Kind, SetAttr};
use super::content::ContentStore;
use super::errno::Errno;
use super::fs::Workspace;
use super::log::LogFile;
use super::node::Ino;

type R<T> = Result<T, Errno>;

/// How [`Workspace::write_path`] treats an existing file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WriteOptions {
    /// Create the file if missing (with `mode`).
    pub create: bool,
    /// Truncate before writing.
    pub truncate: bool,
    /// Permission bits for a new file.
    pub mode: u32,
    /// The file's last write: it is closed after, as at its last 9P fid's clunk (into a
    /// pack, or its new object written whole), unless something has it open.
    pub close: bool,
}

impl Default for WriteOptions {
    fn default() -> Self {
        Self {
            create: true,
            truncate: true,
            mode: 0o644,
            close: true,
        }
    }
}

impl<C: ContentStore, L: LogFile> Workspace<C, L> {
    /// `stat` (`follow`) or `lstat`.
    pub fn stat_path(&self, path: &[u8], follow: bool) -> R<Attr> {
        self.getattr(self.resolve(path, follow)?)
    }

    fn file_at(&self, path: &[u8]) -> R<Ino> {
        let ino = self.resolve(path, true)?;
        match self.getattr(ino)?.kind {
            Kind::File => Ok(ino),
            Kind::Dir => Err(Errno::EISDIR),
            _ => Err(Errno::EINVAL),
        }
    }

    /// Reads a whole file.
    pub async fn read_path(&mut self, path: &[u8]) -> R<Vec<u8>> {
        let ino = self.file_at(path)?;
        let mut buf = vec![0; self.getattr(ino)?.size as usize];
        let n = self.read(ino, 0, &mut buf).await?;
        buf.truncate(n);
        Ok(buf)
    }

    /// Reads up to `len` bytes at `offset` (streaming reads).
    pub async fn read_path_at(&mut self, path: &[u8], offset: u64, len: usize) -> R<Vec<u8>> {
        let ino = self.file_at(path)?;
        let mut buf = vec![0; len];
        let n = self.read(ino, offset, &mut buf).await?;
        buf.truncate(n);
        Ok(buf)
    }

    /// Writes `data` at `offset`, following symlinks; see [`WriteOptions`].
    pub async fn write_path(
        &mut self,
        path: &[u8],
        offset: u64,
        data: &[u8],
        opts: WriteOptions,
    ) -> R<()> {
        let ino = match self.resolve(path, true) {
            Ok(_) => self.file_at(path)?,
            Err(Errno::ENOENT) if opts.create => {
                let target = self.symlink_target_path(path)?;
                let (dir, name) = self.resolve_parent(&target)?;
                let (uid, gid) = self.default_owner();
                self.create(dir, name, Kind::File, opts.mode, uid, gid, 0)
                    .await?
                    .ino
            }
            Err(e) => return Err(e),
        };
        if opts.truncate {
            self.setattr(
                ino,
                SetAttr {
                    size: Some(0),
                    ..Default::default()
                },
            )
            .await?;
        }
        if !data.is_empty() {
            self.write(ino, offset, data).await?;
        }
        if opts.close {
            self.written(ino).await?;
        }
        Ok(())
    }

    /// For a path whose last component is a dangling symlink, the path it points to (so
    /// writing creates the target, like Node); otherwise the path itself.
    fn symlink_target_path(&self, path: &[u8]) -> R<Vec<u8>> {
        let mut path = path.to_vec();
        for _ in 0..40 {
            let Ok(ino) = self.resolve(&path, false) else {
                return Ok(path);
            };
            let target = self.readlink(ino)?;
            if target.starts_with(b"/") {
                path = target;
            } else {
                let cut = path.iter().rposition(|&b| b == b'/').unwrap_or(0);
                path.truncate(cut + 1);
                path.extend_from_slice(&target);
            }
        }
        Err(Errno::ELOOP)
    }

    /// Entries of a directory (following symlinks), without `.` and `..`.
    pub fn readdir_path(&self, path: &[u8]) -> R<Vec<(Vec<u8>, Kind)>> {
        let ino = self.resolve(path, true)?;
        Ok(self
            .readdir(ino)?
            .into_iter()
            .map(|e| (e.name, e.kind))
            .collect())
    }

    /// `mkdir`, optionally creating missing parents (existing directories are then fine).
    pub async fn mkdir_path(&mut self, path: &[u8], recursive: bool, mode: u32) -> R<()> {
        let (uid, gid) = self.default_owner();
        if !recursive {
            let (dir, name) = self.resolve_parent(path)?;
            self.mkdir(dir, name, mode, uid, gid).await?;
            return Ok(());
        }
        let mount = self.mount_point().to_vec();
        let rest = path.strip_prefix(mount.as_slice()).ok_or(Errno::ENOENT)?;
        let mut cur = mount;
        for part in rest.split(|&b| b == b'/').filter(|p| !p.is_empty()) {
            cur.push(b'/');
            cur.extend_from_slice(part);
            match self.resolve(&cur, true) {
                Ok(ino) if self.getattr(ino)?.kind == Kind::Dir => continue,
                Ok(_) => return Err(Errno::ENOTDIR),
                Err(Errno::ENOENT) => {
                    let (dir, name) = self.resolve_parent(&cur)?;
                    self.mkdir(dir, name, mode, uid, gid).await?;
                }
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }

    /// `rm`: files and symlinks; directories need `recursive`; `force` ignores a missing path.
    pub async fn rm_path(&mut self, path: &[u8], recursive: bool, force: bool) -> R<()> {
        let ino = match self.resolve(path, false) {
            Ok(i) => i,
            Err(Errno::ENOENT) if force => return Ok(()),
            Err(e) => return Err(e),
        };
        let (dir, name) = self.resolve_parent(path)?;
        if self.getattr(ino)?.kind != Kind::Dir {
            return self.unlink(dir, name, false).await;
        }
        if !recursive {
            return Err(Errno::EISDIR);
        }
        // Depth-first, without recursion: (dir, entries still to remove).
        let mut stack = vec![ino];
        while let Some(&d) = stack.last() {
            match self.readdir(d)?.into_iter().next() {
                Some(e) if e.kind == Kind::Dir => stack.push(e.ino),
                Some(e) => self.unlink(d, &e.name, false).await?,
                None => {
                    stack.pop();
                    if let Some(&parent) = stack.last() {
                        let (_, nm) = self.primary_link(d).ok_or(Errno::ENOENT)?;
                        self.unlink(parent, &nm, true).await?;
                    }
                }
            }
        }
        self.unlink(dir, name, true).await
    }

    pub async fn rename_path(&mut self, from: &[u8], to: &[u8]) -> R<()> {
        let (od, on) = self.resolve_parent(from)?;
        let (nd, nn) = self.resolve_parent(to)?;
        self.rename(od, on, nd, nn).await
    }

    pub async fn chmod_path(&mut self, path: &[u8], mode: u32) -> R<()> {
        let ino = self.resolve(path, true)?;
        self.setattr(
            ino,
            SetAttr {
                perm: Some(mode),
                ..Default::default()
            },
        )
        .await?;
        Ok(())
    }

    pub async fn symlink_path(&mut self, target: &[u8], path: &[u8]) -> R<()> {
        let (dir, name) = self.resolve_parent(path)?;
        let (uid, gid) = self.default_owner();
        self.symlink(dir, name, target, uid, gid).await?;
        Ok(())
    }

    pub fn readlink_path(&self, path: &[u8]) -> R<Vec<u8>> {
        self.readlink(self.resolve(path, false)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::block_on;
    use crate::workspace::{MemoryContent, MemoryLogFile, WorkspaceOptions};

    fn ws() -> Workspace<MemoryContent, MemoryLogFile> {
        let opts = WorkspaceOptions {
            default_uid: 1000,
            default_gid: 1000,
            ..Default::default()
        };
        block_on(Workspace::open(
            MemoryContent::default(),
            Default::default(),
            opts,
        ))
        .unwrap()
    }

    #[test]
    fn write_read_stat() {
        let mut w = ws();
        block_on(w.write_path(b"/workspace/a.txt", 0, b"hello", WriteOptions::default())).unwrap();
        assert_eq!(
            block_on(w.read_path(b"/workspace/a.txt")).unwrap(),
            b"hello"
        );
        let a = w.stat_path(b"/workspace/a.txt", true).unwrap();
        assert_eq!(
            (a.kind, a.size, a.uid, a.perm),
            (Kind::File, 5, 1000, 0o644)
        );
        // Chunked write: append without truncating.
        let more = WriteOptions {
            create: false,
            truncate: false,
            mode: 0,
            close: false,
        };
        block_on(w.write_path(b"/workspace/a.txt", 5, b" world", more)).unwrap();
        assert_eq!(
            block_on(w.read_path_at(b"/workspace/a.txt", 6, 100)).unwrap(),
            b"world"
        );
        assert_eq!(
            block_on(w.write_path(b"/workspace/missing", 0, b"x", more)),
            Err(Errno::ENOENT)
        );
        assert_eq!(block_on(w.read_path(b"/workspace")), Err(Errno::EISDIR));
    }

    #[test]
    fn mkdir_recursive_rm_recursive() {
        let mut w = ws();
        block_on(w.mkdir_path(b"/workspace/a/b/c", true, 0o755)).unwrap();
        block_on(w.mkdir_path(b"/workspace/a/b", true, 0o755)).unwrap(); // exists: fine
        assert_eq!(
            block_on(w.mkdir_path(b"/workspace/a/b", false, 0o755)),
            Err(Errno::EEXIST)
        );
        block_on(w.write_path(b"/workspace/a/b/c/f", 0, b"1", WriteOptions::default())).unwrap();
        block_on(w.write_path(b"/workspace/a/g", 0, b"2", WriteOptions::default())).unwrap();
        assert_eq!(
            block_on(w.mkdir_path(b"/workspace/a/g/h", true, 0o755)),
            Err(Errno::ENOTDIR)
        );
        assert_eq!(
            block_on(w.rm_path(b"/workspace/a", false, false)),
            Err(Errno::EISDIR)
        );
        block_on(w.rm_path(b"/workspace/a", true, false)).unwrap();
        assert!(w.readdir_path(b"/workspace").unwrap().is_empty());
        assert_eq!(
            block_on(w.rm_path(b"/workspace/a", true, false)),
            Err(Errno::ENOENT)
        );
        block_on(w.rm_path(b"/workspace/a", true, true)).unwrap();
        assert!(w.content_mut().objects.is_empty());
    }

    #[test]
    fn symlinks_rename_chmod() {
        let mut w = ws();
        block_on(w.mkdir_path(b"/workspace/d", false, 0o755)).unwrap();
        block_on(w.symlink_path(b"d/target", b"/workspace/link")).unwrap();
        // Writing through a dangling symlink creates its target.
        block_on(w.write_path(b"/workspace/link", 0, b"via link", WriteOptions::default()))
            .unwrap();
        assert_eq!(
            block_on(w.read_path(b"/workspace/d/target")).unwrap(),
            b"via link"
        );
        assert_eq!(w.readlink_path(b"/workspace/link").unwrap(), b"d/target");
        assert_eq!(
            w.stat_path(b"/workspace/link", false).unwrap().kind,
            Kind::Symlink
        );
        assert_eq!(
            w.stat_path(b"/workspace/link", true).unwrap().kind,
            Kind::File
        );
        block_on(w.chmod_path(b"/workspace/link", 0o755)).unwrap();
        assert_eq!(
            w.stat_path(b"/workspace/d/target", true).unwrap().perm,
            0o755
        );
        block_on(w.rename_path(b"/workspace/d", b"/workspace/e")).unwrap();
        let names: Vec<_> = w.readdir_path(b"/workspace/e").unwrap();
        assert_eq!(names, vec![(b"target".to_vec(), Kind::File)]);
        // rm on a symlink removes the link, not the target.
        block_on(w.rm_path(b"/workspace/link", false, false)).unwrap();
        assert!(w.stat_path(b"/workspace/e/target", true).is_ok());
    }
}
