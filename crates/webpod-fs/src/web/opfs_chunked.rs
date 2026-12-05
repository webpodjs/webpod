use std::collections::HashMap;

use js_sys::{AsyncIterator, Promise, Reflect};
use wasm_bindgen::JsCast;
use web_sys::{FileSystemDirectoryHandle, FileSystemReadWriteOptions, FileSystemSyncAccessHandle};

use super::chunk_cache::{file, made, make_file, make_subdir};
use super::js::{await_promise, js_err, no_space, storage, sync_access_handle};
use super::room;
use crate::device::{BlockDevice, Geometry, fill_zeroes};
use crate::error::{Error, Result};

/// A block device stored as fixed-size OPFS files, one per chunk, created when first written.
///
/// Browsers count an OPFS file at its full length against the origin's quota, and mkfs.ext4
/// writes to the end of a disk, so a disk in one sparse file costs its whole size as soon as it
/// is formatted (and Chromium refuses writes past about 1 GiB in some profiles). Here the quota
/// used is about what the guest wrote: chunks never written do not exist and read as zeros.
/// Chunk `i` covers bytes `[i * chunk, (i + 1) * chunk)` and is the file `<dir>/<i>`; a
/// chunk file may be shorter than `chunk` (the rest reads as zeros). Up to `max_open` sync
/// access handles stay open (least recently used closed first). Needs a dedicated worker.
pub struct OpfsChunkedDevice {
    dir: FileSystemDirectoryHandle,
    geometry: Geometry,
    chunk: u64,
    /// Chunk files that exist.
    present: Vec<bool>,
    open: HashMap<u64, (FileSystemSyncAccessHandle, u64)>,
    max_open: usize,
    clock: u64,
}

/// Default chunk size: 4 MiB.
pub const DATA_CHUNK: u32 = 4 << 20;

impl OpfsChunkedDevice {
    /// Opens (creating if needed) the directory at `path` (`/`-separated, from the OPFS root)
    /// as a device of `num_blocks` blocks of `block_size` bytes in chunks of `chunk_size`.
    pub async fn open(
        path: &str,
        block_size: u32,
        num_blocks: u64,
        chunk_size: u32,
    ) -> Result<Self> {
        assert!(
            block_size >= 512 && block_size.is_power_of_two() && chunk_size % block_size == 0,
            "bad block size {block_size} / chunk size {chunk_size}"
        );
        let mut dir: FileSystemDirectoryHandle = await_promise(storage()?.get_directory())
            .await?
            .unchecked_into();
        for part in path.split('/').filter(|p| !p.is_empty()) {
            dir = make_subdir(&dir, part).await?;
        }
        let geometry = Geometry {
            block_size,
            num_blocks,
            read_only: false,
        };
        let chunk = u64::from(chunk_size);
        let mut present = vec![false; geometry.size_bytes().div_ceil(chunk) as usize];
        let keys: AsyncIterator = dir.keys().unchecked_into();
        loop {
            let next: Promise = keys.next().map_err(js_err)?.unchecked_into();
            let r = await_promise(next).await?;
            if Reflect::get(&r, &"done".into())
                .map_err(js_err)?
                .is_truthy()
            {
                break;
            }
            let name = Reflect::get(&r, &"value".into())
                .map_err(js_err)?
                .as_string();
            if let Some(i) = name.and_then(|n| n.parse::<usize>().ok()) {
                // Chunks past a shrunk disk stay on disk unused.
                if let Some(p) = present.get_mut(i) {
                    *p = true;
                }
            }
        }
        Ok(Self {
            dir,
            geometry,
            chunk,
            present,
            open: HashMap::new(),
            max_open: 64,
            clock: 0,
        })
    }

    /// Number of chunk files (about the quota used, in chunks).
    pub fn chunks_present(&self) -> usize {
        self.present.iter().filter(|&&p| p).count()
    }

    /// The open handle of chunk `i`, creating the file if `create`; `None` if it does not
    /// exist and `create` is false.
    async fn handle(&mut self, i: u64, create: bool) -> Result<Option<FileSystemSyncAccessHandle>> {
        self.clock += 1;
        if let Some((h, used)) = self.open.get_mut(&i) {
            *used = self.clock;
            return Ok(Some(h.clone()));
        }
        if !self.present[i as usize] && !create {
            return Ok(None);
        }
        if self.open.len() >= self.max_open {
            if let Some((&old, _)) = self.open.iter().min_by_key(|(_, (_, used))| *used) {
                let (h, _) = self.open.remove(&old).expect("present");
                let _ = h.flush();
                h.close();
            }
        }
        let fh = make_file(&self.dir, &i.to_string()).await?;
        let h = sync_access_handle(&fh).await?;
        if !self.present[i as usize] {
            // A new chunk starts empty, even over a file whose removal failed (see remove).
            h.truncate_with_f64(0.0).map_err(js_err)?;
        }
        self.present[i as usize] = true;
        self.open.insert(i, (h.clone(), self.clock));
        Ok(Some(h))
    }

    /// Removes chunk `i`'s file (it then reads as zeros).
    async fn remove(&mut self, i: u64) -> Result<()> {
        if let Some((h, _)) = self.open.remove(&i) {
            h.close();
        }
        if !std::mem::take(&mut self.present[i as usize]) {
            return Ok(());
        }
        match await_promise(self.dir.remove_entry(&i.to_string())).await {
            Ok(_) => Ok(()),
            Err(Error::Io(m)) if m.starts_with("NotFoundError") => Ok(()),
            Err(_) => {
                // WebKit refuses to remove a file right after its handle closed: empty it
                // instead, which reads as zeros now and after a reopen alike (its quota stays
                // until the chunk is written again).
                if let Some(fh) = file(&self.dir, &i.to_string(), false).await? {
                    let h = sync_access_handle(&fh).await?;
                    let res = h.truncate_with_f64(0.0).and_then(|_| h.flush());
                    h.close();
                    res.map_err(js_err)?;
                }
                Ok(())
            }
        }
    }

    /// Splits the byte range `[offset, offset + len)` at chunk boundaries:
    /// `(chunk, offset in chunk, offset in the range, len)`.
    fn spans(
        &self,
        offset: u64,
        len: usize,
    ) -> impl Iterator<Item = (u64, u64, usize, usize)> + '_ {
        let mut pos = 0usize;
        std::iter::from_fn(move || {
            if pos >= len {
                return None;
            }
            let at = offset + pos as u64;
            let (i, inner) = (at / self.chunk, at % self.chunk);
            let n = ((self.chunk - inner) as usize).min(len - pos);
            let span = (i, inner, pos, n);
            pos += n;
            Some(span)
        })
    }
}

fn read_at(h: &FileSystemSyncAccessHandle, at: u64, mut buf: &mut [u8]) -> Result<()> {
    let opts = FileSystemReadWriteOptions::new();
    let mut at = at as f64;
    while !buf.is_empty() {
        opts.set_at(at);
        let n = h
            .read_with_u8_array_and_options(buf, &opts)
            .map_err(js_err)? as usize;
        if n == 0 {
            buf.fill(0); // past the end of the chunk file
            break;
        }
        buf = &mut buf[n..];
        at += n as f64;
    }
    Ok(())
}

fn write_at(h: &FileSystemSyncAccessHandle, at: u64, mut buf: &[u8]) -> Result<()> {
    let opts = FileSystemReadWriteOptions::new();
    let mut at = at as f64;
    while !buf.is_empty() {
        opts.set_at(at);
        let n = h
            .write_with_u8_array_and_options(buf, &opts)
            .map_err(js_err)? as usize;
        if n == 0 {
            return Err(no_space("OPFS write made no progress".into()));
        }
        buf = &buf[n..];
        at += n as f64;
    }
    Ok(())
}

impl BlockDevice for OpfsChunkedDevice {
    fn geometry(&self) -> Geometry {
        self.geometry
    }

    async fn read(&mut self, lba: u64, buf: &mut [u8]) -> Result<()> {
        self.geometry.check(lba, buf.len())?;
        let offset = lba * u64::from(self.geometry.block_size);
        let spans: Vec<_> = self.spans(offset, buf.len()).collect();
        for (i, inner, pos, n) in spans {
            match self.handle(i, false).await? {
                Some(h) => read_at(&h, inner, &mut buf[pos..pos + n])?,
                None => buf[pos..pos + n].fill(0),
            }
        }
        Ok(())
    }

    async fn write(&mut self, lba: u64, buf: &[u8]) -> Result<()> {
        self.geometry.check(lba, buf.len())?;
        // A full origin: again once the image chunk cache has given way: the guest's disk
        // fails no write it can make.
        match self.write_spans(lba, buf).await {
            Err(Error::NoSpace(_)) if room::make_room(buf.len()).await => {
                self.write_spans(lba, buf).await
            }
            r => r,
        }
    }

    // read_vectored / write_vectored: the default copy-and-merge (one call per chunk span).

    async fn flush(&mut self) -> Result<()> {
        for (h, _) in self.open.values() {
            h.flush().map_err(js_err)?;
        }
        Ok(())
    }

    /// Chunks the range covers fully are deleted; a range reaching the end of a chunk file
    /// truncates it; anything else is left as is (contents become unspecified).
    async fn discard(&mut self, lba: u64, blocks: u64) -> Result<()> {
        self.zero_range(lba, blocks, false).await
    }

    /// As discard, but partly covered chunk files are overwritten with zeros where they have data.
    async fn write_zeroes(&mut self, lba: u64, blocks: u64) -> Result<()> {
        self.zero_range(lba, blocks, true).await
    }
}

impl OpfsChunkedDevice {
    /// [`BlockDevice::write`]'s bytes, chunk by chunk.
    async fn write_spans(&mut self, lba: u64, buf: &[u8]) -> Result<()> {
        let offset = lba * u64::from(self.geometry.block_size);
        let spans: Vec<_> = self.spans(offset, buf.len()).collect();
        for (i, inner, pos, n) in spans {
            // A chunk that cannot be made (a full disk or origin) fails the write: an I/O error of the guest's disk.
            let h = made(self.handle(i, true).await?, &i.to_string())?;
            // WebKit charges a file a sync access handle writes by its capacity, which grows to the power of two
            // above what a write needs: a write that reaches the chunk's end (4 MiB) would make it 8 MiB. Grown to
            // one byte short of the end first, the file gets 4 MiB, and the write fits. Elsewhere the file
            // ends there all the same.
            let end = inner + n as u64;
            if end == self.chunk && (h.get_size().map_err(js_err)? as u64) < end - 1 {
                h.truncate_with_f64((end - 1) as f64).map_err(js_err)?;
            }
            write_at(&h, inner, &buf[pos..pos + n])?;
        }
        Ok(())
    }

    async fn zero_range(&mut self, lba: u64, blocks: u64, exact: bool) -> Result<()> {
        let bs = u64::from(self.geometry.block_size);
        let end = lba
            .checked_add(blocks)
            .filter(|&e| e <= self.geometry.num_blocks)
            .ok_or(Error::OutOfRange {
                lba,
                blocks,
                num_blocks: self.geometry.num_blocks,
            })?;
        let len =
            usize::try_from((end - lba) * bs).map_err(|_| Error::Io("range too large".into()))?;
        let spans: Vec<_> = self.spans(lba * bs, len).collect();
        for (i, inner, _, n) in spans {
            if !self.present[i as usize] {
                continue;
            }
            if inner == 0 && n as u64 == self.chunk {
                self.remove(i).await?;
                continue;
            }
            let h = made(self.handle(i, false).await?, &i.to_string())?;
            let size = h.get_size().map_err(js_err)? as u64;
            if inner >= size {
                continue; // already past the end of the file
            }
            if inner + n as u64 >= size {
                h.truncate_with_f64(inner as f64).map_err(js_err)?;
            } else if exact {
                // Middle of a chunk with data after it: zero in place (block aligned).
                let first = (i * self.chunk + inner) / bs;
                fill_zeroes(self, first, n as u64 / bs).await?;
            }
        }
        Ok(())
    }
}

impl Drop for OpfsChunkedDevice {
    fn drop(&mut self) {
        for (h, _) in self.open.values() {
            let _ = h.flush();
            h.close();
        }
    }
}
