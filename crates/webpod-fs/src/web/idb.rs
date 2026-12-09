use js_sys::{Array, Function, Reflect, Uint8Array};
use wasm_bindgen::closure::Closure;
use wasm_bindgen::{JsCast, JsValue};
use web_sys::{IdbDatabase, IdbKeyRange, IdbObjectStore, IdbRequest, IdbTransactionMode};

use super::js::{await_promise, indexed_db, js_err, request_done, transaction_done};
use crate::chunk::{ChunkSpan, split};
use crate::device::{BlockDevice, Geometry};
use crate::error::{Error, Result};

const STORE: &str = "chunks";

/// Whether the IndexedDB database `name` exists, by `indexedDB.databases()`, which makes none (an
/// open would). False where the browser has no such call (Firefox before 126): nothing to tell.
pub(crate) async fn idb_exists(name: &str) -> Result<bool> {
    let factory = indexed_db()?;
    let Ok(databases) = Reflect::get(&factory, &"databases".into())
        .map_err(js_err)?
        .dyn_into::<Function>()
    else {
        return Ok(false);
    };
    let list: Array = await_promise(databases.call0(&factory).map_err(js_err)?.unchecked_into())
        .await?
        .unchecked_into();
    Ok(list.iter().any(|d| {
        Reflect::get(&d, &"name".into())
            .ok()
            .and_then(|n| n.as_string())
            .is_some_and(|n| n == name)
    }))
}

/// A sparse block device stored in IndexedDB as fixed-size chunks keyed by chunk index.
/// Fallback for contexts without OPFS synchronous access handles. Missing chunks read as zeros;
/// all-zero chunks are deleted rather than stored. Every write commits its own transaction, so
/// `flush` has nothing left to do.
pub struct IdbBlockDevice {
    db: IdbDatabase,
    geometry: Geometry,
    chunk_size: usize,
}

impl IdbBlockDevice {
    /// Opens (creating if needed) IndexedDB database `name` as a device. `chunk_size` must be a
    /// multiple of `block_size`; 64 KiB is a good default.
    pub async fn open(
        name: &str,
        block_size: u32,
        num_blocks: u64,
        chunk_size: u32,
        read_only: bool,
    ) -> Result<Self> {
        assert!(
            block_size >= 512 && block_size.is_power_of_two(),
            "bad block size {block_size}"
        );
        assert!(
            chunk_size % block_size == 0,
            "chunk size must be a multiple of block size"
        );
        let req = indexed_db()?.open_with_u32(name, 1).map_err(js_err)?;
        let upgrade_req = req.clone();
        let on_upgrade = Closure::<dyn FnMut()>::new(move || {
            if let Ok(db) = upgrade_req
                .result()
                .and_then(|r| r.dyn_into::<IdbDatabase>())
            {
                if !db.object_store_names().contains(STORE) {
                    let _ = db.create_object_store(STORE);
                }
            }
        });
        req.set_onupgradeneeded(Some(on_upgrade.as_ref().unchecked_ref()));
        let db = request_done(&req).await;
        req.set_onupgradeneeded(None);
        drop(on_upgrade);
        let db: IdbDatabase = db?.unchecked_into();
        Ok(Self {
            db,
            geometry: Geometry {
                block_size,
                num_blocks,
                read_only,
            },
            chunk_size: chunk_size as usize,
        })
    }

    fn store(&self, mode: IdbTransactionMode) -> Result<(web_sys::IdbTransaction, IdbObjectStore)> {
        let tx = self
            .db
            .transaction_with_str_and_mode(STORE, mode)
            .map_err(js_err)?;
        let store = tx.object_store(STORE).map_err(js_err)?;
        Ok((tx, store))
    }

    /// Whether no chunk was ever stored (the device reads as zeros).
    pub async fn is_blank(&self) -> Result<bool> {
        let (tx, store) = self.store(IdbTransactionMode::Readonly)?;
        let req = store.count().map_err(js_err)?;
        transaction_done(&tx).await?;
        Ok(req.result().map_err(js_err)?.as_f64() == Some(0.0))
    }

    /// Fetches chunks by index in one read-only transaction. `None` means absent (zeros).
    async fn get_chunks(&self, indices: &[u64]) -> Result<Vec<Option<Uint8Array>>> {
        if indices.is_empty() {
            return Ok(Vec::new());
        }
        let (tx, store) = self.store(IdbTransactionMode::Readonly)?;
        let reqs: Vec<IdbRequest> = indices
            .iter()
            .map(|&i| store.get(&JsValue::from_f64(i as f64)).map_err(js_err))
            .collect::<Result<_>>()?;
        transaction_done(&tx).await?;
        reqs.iter()
            .map(|r| {
                let v = r.result().map_err(js_err)?;
                Ok(if v.is_undefined() {
                    None
                } else {
                    Some(v.unchecked_into())
                })
            })
            .collect()
    }

    fn offset(&self, lba: u64) -> u64 {
        lba * u64::from(self.geometry.block_size)
    }

    async fn write_bytes(&mut self, offset: u64, buf: &[u8]) -> Result<()> {
        let spans: Vec<ChunkSpan> = split(offset, buf.len(), self.chunk_size).collect();
        let partial: Vec<u64> = spans
            .iter()
            .filter(|s| !s.is_full(self.chunk_size))
            .map(|s| s.index)
            .collect();
        let existing = self.get_chunks(&partial).await?;
        let mut existing = partial.into_iter().zip(existing);

        let (tx, store) = self.store(IdbTransactionMode::Readwrite)?;
        let mut chunk = vec![0u8; self.chunk_size];
        for s in &spans {
            let src = &buf[s.buf_offset..s.buf_offset + s.len];
            let data: &[u8] = if s.is_full(self.chunk_size) {
                src
            } else {
                let (_, old) = existing.next().expect("partial chunk fetched");
                match old {
                    Some(old) => old.copy_to(&mut chunk),
                    None => chunk.fill(0),
                }
                chunk[s.offset..s.offset + s.len].copy_from_slice(src);
                &chunk
            };
            let key = JsValue::from_f64(s.index as f64);
            if data.iter().all(|&b| b == 0) {
                store.delete(&key).map_err(js_err)?;
            } else {
                store
                    .put_with_key(&Uint8Array::from(data), &key)
                    .map_err(js_err)?;
            }
        }
        transaction_done(&tx).await
    }
}

impl Drop for IdbBlockDevice {
    fn drop(&mut self) {
        self.db.close();
    }
}

impl BlockDevice for IdbBlockDevice {
    fn geometry(&self) -> Geometry {
        self.geometry
    }

    async fn read(&mut self, lba: u64, buf: &mut [u8]) -> Result<()> {
        self.geometry.check(lba, buf.len())?;
        let spans: Vec<ChunkSpan> = split(self.offset(lba), buf.len(), self.chunk_size).collect();
        let indices: Vec<u64> = spans.iter().map(|s| s.index).collect();
        for (s, chunk) in spans.iter().zip(self.get_chunks(&indices).await?) {
            let dst = &mut buf[s.buf_offset..s.buf_offset + s.len];
            match chunk {
                Some(c) => c
                    .subarray(s.offset as u32, (s.offset + s.len) as u32)
                    .copy_to(dst),
                None => dst.fill(0),
            }
        }
        Ok(())
    }

    async fn write(&mut self, lba: u64, buf: &[u8]) -> Result<()> {
        if self.geometry.read_only {
            return Err(Error::ReadOnly);
        }
        self.geometry.check(lba, buf.len())?;
        self.write_bytes(self.offset(lba), buf).await
    }

    async fn flush(&mut self) -> Result<()> {
        Ok(())
    }

    async fn discard(&mut self, lba: u64, blocks: u64) -> Result<()> {
        if self.geometry.read_only {
            return Err(Error::ReadOnly);
        }
        let end = lba
            .checked_add(blocks)
            .filter(|&e| e <= self.geometry.num_blocks);
        if end.is_none() {
            return Err(Error::OutOfRange {
                lba,
                blocks,
                num_blocks: self.geometry.num_blocks,
            });
        }
        // Delete fully covered chunks; partially covered ones keep their data (allowed).
        let bs = u64::from(self.geometry.block_size);
        let len =
            usize::try_from(blocks * bs).map_err(|_| Error::Io("discard too large".into()))?;
        let full: Vec<u64> = split(self.offset(lba), len, self.chunk_size)
            .filter(|s| s.is_full(self.chunk_size))
            .map(|s| s.index)
            .collect();
        if full.is_empty() {
            return Ok(());
        }
        let (tx, store) = self.store(IdbTransactionMode::Readwrite)?;
        for i in full {
            store.delete(&JsValue::from_f64(i as f64)).map_err(js_err)?;
        }
        transaction_done(&tx).await
    }

    /// Deletes the chunks the range covers (missing chunks read as zeros, in one key-range
    /// delete) and writes zeros over the partly covered ones at its edges.
    async fn write_zeroes(&mut self, lba: u64, blocks: u64) -> Result<()> {
        if self.geometry.read_only {
            return Err(Error::ReadOnly);
        }
        let end = lba
            .checked_add(blocks)
            .filter(|&e| e <= self.geometry.num_blocks)
            .ok_or(Error::OutOfRange {
                lba,
                blocks,
                num_blocks: self.geometry.num_blocks,
            })?;
        let (start, end) = (self.offset(lba), self.offset(end));
        let cs = self.chunk_size as u64;
        let (first, last) = (start.div_ceil(cs), end / cs); // fully covered: first..last
        if first < last {
            let keys = IdbKeyRange::bound(
                &JsValue::from_f64(first as f64),
                &JsValue::from_f64((last - 1) as f64),
            )
            .map_err(js_err)?;
            let (tx, store) = self.store(IdbTransactionMode::Readwrite)?;
            store.delete(&keys).map_err(js_err)?;
            transaction_done(&tx).await?;
        }
        let head = start..end.min(first * cs);
        let tail = (last * cs).max(head.end)..end;
        for r in [head, tail] {
            if !r.is_empty() {
                self.write_bytes(r.start, &vec![0u8; (r.end - r.start) as usize])
                    .await?;
            }
        }
        Ok(())
    }
}
