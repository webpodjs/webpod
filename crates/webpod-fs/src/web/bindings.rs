//! JavaScript API of the FS Worker for the shared workspace (feature `bindings`).
//!
//! `WorkspaceFs` serves both sides: `p9()` answers the guest's 9P messages and the path
//! methods implement the SDK's `PodFs`. Calls are serialized in arrival order. Every change is
//! recorded with its origin (`"page"` or `"guest"`) and drained with `takeEvents()`: page
//! changes must be forwarded to the agent (`FsNotify`), all of them to `pod.fs.watch()`.

use std::cell::RefCell;
use std::future::Future;
use std::rc::Rc;

use js_sys::{Array, Function, Object, Promise, Reflect, Uint8Array};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::{JsFuture, future_to_promise};

use super::volume::{AnyChunkCache, DataBackend, DataDevice, OnConflict, PodVolumes, VolumeSpec};
use super::workspace::{Ephemeral, WebWorkspace, now, open_workspace};
use super::{HttpRangeFetcher, VolumeLock};
use crate::blk_server::BlkServer;
use crate::device::BlockDevice;
use crate::image::LazyImage;
use crate::p9::P9Server;
use crate::workspace::{Attr, Errno, EventKind, Kind, WorkspaceOptions, WriteOptions};

type Ws = WebWorkspace;
type R<T> = Result<T, Errno>;

struct Inner {
    ws: RefCell<Option<Ws>>,
    p9: RefCell<P9Server>,
    lock: RefCell<Option<VolumeLock>>,
    fifo: Fifo,
    events: RefCell<Vec<(&'static str, EventKind, Vec<u8>)>>,
}

/// Releases the ticket when dropped, also on error paths.
struct Ticket(Function);

impl Drop for Ticket {
    fn drop(&mut self) {
        let _ = self.0.call0(&JsValue::NULL);
    }
}

fn kind_name(k: Kind) -> &'static str {
    match k {
        Kind::File => "file",
        Kind::Dir => "dir",
        Kind::Symlink => "symlink",
        _ => "other",
    }
}

fn js_error(e: Errno, path: &str) -> JsValue {
    let err = js_sys::Error::new(&format!("{}: {path}", e.name()));
    let _ = Reflect::set(&err, &"code".into(), &e.name().into());
    let _ = Reflect::set(&err, &"errno".into(), &JsValue::from(e.code()));
    err.into()
}

fn stat_js(a: &Attr) -> JsValue {
    let o = Object::new();
    let set = |k: &str, v: JsValue| {
        let _ = Reflect::set(&o, &k.into(), &v);
    };
    set("type", kind_name(a.kind).into());
    set("size", JsValue::from(a.size as f64));
    set("mode", JsValue::from(a.mode()));
    set("uid", JsValue::from(a.uid));
    set("gid", JsValue::from(a.gid));
    set(
        "mtime",
        JsValue::from(a.mtime.sec as f64 * 1000.0 + f64::from(a.mtime.nsec) / 1e6),
    );
    set("ino", JsValue::from(a.ino as f64));
    o.into()
}

impl Inner {
    /// Runs `f` with exclusive access to the workspace, recording its events as `origin`.
    async fn run<T, F, Fut>(&self, origin: &'static str, f: F) -> Result<T, JsValue>
    where
        F: FnOnce(Ws, P9Server) -> Fut,
        Fut: Future<Output = (Ws, P9Server, Result<T, JsValue>)>,
    {
        let _t = self.fifo.ticket().await;
        let ws = self
            .ws
            .borrow_mut()
            .take()
            .ok_or_else(|| JsValue::from_str("workspace closed"))?;
        let p9 = std::mem::replace(&mut *self.p9.borrow_mut(), P9Server::new(0));
        let (mut ws, p9, res) = f(ws, p9).await;
        let mut ev = self.events.borrow_mut();
        ev.extend(
            ws.take_events()
                .into_iter()
                .map(|e| (origin, e.kind, e.path)),
        );
        *self.p9.borrow_mut() = p9;
        *self.ws.borrow_mut() = Some(ws);
        res
    }
}

/// The shared workspace, opened in the FS Worker.
#[wasm_bindgen]
pub struct WorkspaceFs {
    inner: Rc<Inner>,
    ephemeral: Ephemeral,
}

macro_rules! op {
    ($self:ident, $origin:expr, |$ws:ident| $body:expr) => {{
        let inner = $self.inner.clone();
        future_to_promise(async move {
            inner
                .run($origin, |$ws, p9| async move {
                    #[allow(unused_mut)]
                    let mut $ws = $ws;
                    let r = $body.await;
                    ($ws, p9, r)
                })
                .await
        })
    }};
}

fn bytes(v: Vec<u8>) -> JsValue {
    Uint8Array::from(v.as_slice()).into()
}

fn text(v: Vec<u8>) -> JsValue {
    String::from_utf8_lossy(&v).into_owned().into()
}

#[wasm_bindgen]
impl WorkspaceFs {
    /// Opens the workspace of `podId` (OPFS, else in memory; see `ephemeral`). Files the page
    /// creates are owned by `uid`/`gid`; `msize` bounds 9P messages (ring payload limit).
    pub async fn open(
        pod_id: String,
        mount_point: String,
        uid: u32,
        gid: u32,
        msize: u32,
    ) -> Result<WorkspaceFs, JsValue> {
        let opts = WorkspaceOptions {
            mount_point: mount_point.into_bytes(),
            default_uid: uid,
            default_gid: gid,
            clock: Box::new(now),
            ..Default::default()
        };
        let (ws, lock, ephemeral) = open_workspace(&pod_id, opts)
            .await
            .map_err(|e| js_error(e, &pod_id))?;
        let inner = Inner {
            ws: RefCell::new(Some(ws)),
            p9: RefCell::new(P9Server::new(msize)),
            lock: RefCell::new(lock),
            fifo: Fifo::default(),
            events: RefCell::new(Vec::new()),
        };
        Ok(WorkspaceFs {
            inner: Rc::new(inner),
            ephemeral,
        })
    }

    /// `""` when persistent, else why not: `"no-opfs"` or `"locked"`.
    #[wasm_bindgen(getter)]
    pub fn ephemeral(&self) -> String {
        match self.ephemeral {
            Ephemeral::No => "",
            Ephemeral::NoOpfs => "no-opfs",
            Ephemeral::Locked => "locked",
        }
        .into()
    }

    /// Answers one 9P request message; resolves to the reply, or `undefined` for a message
    /// too short to answer.
    pub fn p9(&self, msg: Vec<u8>) -> Promise {
        let inner = self.inner.clone();
        future_to_promise(async move {
            inner
                .run("guest", |mut ws, mut p9| async move {
                    let r = p9.handle(&mut ws, &msg).await;
                    (ws, p9, Ok(r.map_or(JsValue::UNDEFINED, bytes)))
                })
                .await
        })
    }

    /// Ends the 9P session (guest reboot or disconnect): drops all fids.
    #[wasm_bindgen(js_name = p9Reset)]
    pub fn p9_reset(&self) -> Promise {
        let inner = self.inner.clone();
        future_to_promise(async move {
            inner
                .run("guest", |mut ws, mut p9| async move {
                    p9.reset(&mut ws).await;
                    (ws, p9, Ok(JsValue::UNDEFINED))
                })
                .await
        })
    }

    /// Changes since the last call: `[{origin, type, path}]`, origin `"page"` or `"guest"`.
    #[wasm_bindgen(js_name = takeEvents)]
    pub fn take_events(&self) -> Array {
        let out = Array::new();
        for (origin, kind, path) in self.inner.events.borrow_mut().drain(..) {
            let o = Object::new();
            let _ = Reflect::set(&o, &"origin".into(), &origin.into());
            let t = match kind {
                EventKind::Create => "create",
                EventKind::Modify => "modify",
                EventKind::Delete => "delete",
            };
            let _ = Reflect::set(&o, &"type".into(), &t.into());
            let _ = Reflect::set(&o, &"path".into(), &text(path));
            out.push(&o);
        }
        out
    }

    #[wasm_bindgen(js_name = readFile)]
    pub fn read_file(&self, path: String) -> Promise {
        op!(self, "page", |ws| async {
            ws.read_path(path.as_bytes())
                .await
                .map(bytes)
                .map_err(|e| js_error(e, &path))
        })
    }

    #[wasm_bindgen(js_name = readAt)]
    pub fn read_at(&self, path: String, offset: f64, len: u32) -> Promise {
        op!(self, "page", |ws| async {
            ws.read_path_at(path.as_bytes(), offset as u64, len as usize)
                .await
                .map(bytes)
                .map_err(|e| js_error(e, &path))
        })
    }

    /// Writes `data` at `offset`; `create` makes a missing file with `mode`, `truncate` empties
    /// it first. A whole-file write is `write(path, 0, data, true, true, mode)`.
    pub fn write(
        &self,
        path: String,
        offset: f64,
        data: Vec<u8>,
        create: bool,
        truncate: bool,
        mode: u32,
    ) -> Promise {
        op!(self, "page", |ws| async {
            let o = WriteOptions {
                create,
                truncate,
                mode,
            };
            ws.write_path(path.as_bytes(), offset as u64, &data, o)
                .await
                .map(|_| JsValue::UNDEFINED)
                .map_err(|e| js_error(e, &path))
        })
    }

    /// `[{name, type}]`.
    pub fn readdir(&self, path: String) -> Promise {
        op!(self, "page", |ws| async {
            let r: R<JsValue> = ws.readdir_path(path.as_bytes()).map(|entries| {
                let out = Array::new();
                for (name, kind) in entries {
                    let o = Object::new();
                    let _ = Reflect::set(&o, &"name".into(), &text(name));
                    let _ = Reflect::set(&o, &"type".into(), &kind_name(kind).into());
                    out.push(&o);
                }
                out.into()
            });
            r.map_err(|e| js_error(e, &path))
        })
    }

    pub fn mkdir(&self, path: String, recursive: bool, mode: u32) -> Promise {
        op!(self, "page", |ws| async {
            ws.mkdir_path(path.as_bytes(), recursive, mode)
                .await
                .map(|_| JsValue::UNDEFINED)
                .map_err(|e| js_error(e, &path))
        })
    }

    pub fn rm(&self, path: String, recursive: bool, force: bool) -> Promise {
        op!(self, "page", |ws| async {
            ws.rm_path(path.as_bytes(), recursive, force)
                .await
                .map(|_| JsValue::UNDEFINED)
                .map_err(|e| js_error(e, &path))
        })
    }

    /// `{type, size, mode, uid, gid, mtime (ms), ino}`; `follow` = stat, else lstat.
    pub fn stat(&self, path: String, follow: bool) -> Promise {
        op!(self, "page", |ws| async {
            ws.stat_path(path.as_bytes(), follow)
                .map(|a| stat_js(&a))
                .map_err(|e| js_error(e, &path))
        })
    }

    pub fn rename(&self, from: String, to: String) -> Promise {
        op!(self, "page", |ws| async {
            ws.rename_path(from.as_bytes(), to.as_bytes())
                .await
                .map(|_| JsValue::UNDEFINED)
                .map_err(|e| js_error(e, &from))
        })
    }

    pub fn chmod(&self, path: String, mode: u32) -> Promise {
        op!(self, "page", |ws| async {
            ws.chmod_path(path.as_bytes(), mode)
                .await
                .map(|_| JsValue::UNDEFINED)
                .map_err(|e| js_error(e, &path))
        })
    }

    pub fn symlink(&self, target: String, path: String) -> Promise {
        op!(self, "page", |ws| async {
            ws.symlink_path(target.as_bytes(), path.as_bytes())
                .await
                .map(|_| JsValue::UNDEFINED)
                .map_err(|e| js_error(e, &path))
        })
    }

    pub fn readlink(&self, path: String) -> Promise {
        op!(self, "page", |ws| async {
            ws.readlink_path(path.as_bytes())
                .map(text)
                .map_err(|e| js_error(e, &path))
        })
    }

    /// Flushes contents and metadata (call periodically and before closing).
    pub fn sync(&self) -> Promise {
        op!(self, "page", |ws| async {
            ws.sync()
                .await
                .map(|_| JsValue::UNDEFINED)
                .map_err(|e| js_error(e, "sync"))
        })
    }

    /// Syncs, closes OPFS handles and releases the workspace lock.
    pub fn close(&self) -> Promise {
        let inner = self.inner.clone();
        future_to_promise(async move {
            let _t = inner.fifo.ticket().await;
            let ws = inner.ws.borrow_mut().take();
            if let Some(mut ws) = ws {
                ws.sync().await.map_err(|e| js_error(e, "close"))?;
            }
            let lock = inner.lock.borrow_mut().take();
            if let Some(l) = lock {
                l.release()
                    .await
                    .map_err(|e| JsValue::from_str(&e.to_string()))?;
            }
            Ok(JsValue::UNDEFINED)
        })
    }
}

/// Serializes async calls in arrival order.
#[derive(Default)]
struct Fifo {
    tail: RefCell<Option<Promise>>,
}

impl Fifo {
    async fn ticket(&self) -> Ticket {
        let mut release = None;
        let mine = Promise::new(&mut |res, _| release = Some(res));
        let prev = self.tail.replace(Some(mine));
        if let Some(prev) = prev {
            let _ = JsFuture::from(prev).await;
        }
        Ticket(release.expect("executor runs synchronously"))
    }
}

type RootServer = BlkServer<LazyImage<HttpRangeFetcher, AnyChunkCache>>;
type DataServer = BlkServer<DataDevice>;

struct BlkInner {
    root: RefCell<Option<RootServer>>,
    data: RefCell<Option<DataServer>>,
    lock: RefCell<Option<VolumeLock>>,
    fifo: Fifo,
}

/// The pod's two block devices for the FS Worker: `webpod-root` (lazy read-only base image)
/// and `webpod-data` (persistent writable disk), served from channel-mode block messages.
#[wasm_bindgen]
pub struct BlockVolumes {
    inner: Rc<BlkInner>,
    root_size: f64,
    data_size: f64,
    ephemeral: bool,
}

#[wasm_bindgen]
impl BlockVolumes {
    /// `dataBackend`: `"auto" | "opfs" | "idb" | "memory"`; `onConflict`: `"fail" | "ephemeral"`.
    /// `manifestUrl` defaults to `imageUrl + ".wpim"` when empty.
    pub async fn open(
        pod_id: String,
        image_url: String,
        manifest_url: String,
        data_size: f64,
        data_backend: String,
        on_conflict: String,
    ) -> Result<BlockVolumes, JsValue> {
        let mut spec = VolumeSpec::new(pod_id, image_url, data_size as u64);
        if !manifest_url.is_empty() {
            spec.manifest_url = manifest_url;
        }
        spec.data_backend = match data_backend.as_str() {
            "opfs" => DataBackend::Opfs,
            "idb" => DataBackend::Idb,
            "memory" => DataBackend::Memory,
            _ => DataBackend::Auto,
        };
        spec.on_conflict = if on_conflict == "ephemeral" {
            OnConflict::Ephemeral
        } else {
            OnConflict::Fail
        };
        let v = PodVolumes::open(&spec)
            .await
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        let ephemeral = v.ephemeral;
        let (root, data, lock) = v.into_parts();
        let root_size = root.geometry().size_bytes() as f64;
        let data_size = data.geometry().size_bytes() as f64;
        let inner = BlkInner {
            root: RefCell::new(Some(BlkServer::new(root, "webpod-root", 0))),
            data: RefCell::new(Some(BlkServer::new(data, "webpod-data", 0))),
            lock: RefCell::new(lock),
            fifo: Fifo::default(),
        };
        Ok(BlockVolumes {
            inner: Rc::new(inner),
            root_size,
            data_size,
            ephemeral,
        })
    }

    #[wasm_bindgen(getter, js_name = rootSize)]
    pub fn root_size(&self) -> f64 {
        self.root_size
    }

    #[wasm_bindgen(getter, js_name = dataSize)]
    pub fn data_size(&self) -> f64 {
        self.data_size
    }

    /// True when the data disk is in memory (another tab holds the pod, or memory backend).
    #[wasm_bindgen(getter)]
    pub fn ephemeral(&self) -> bool {
        self.ephemeral
    }

    /// Sets the largest read one completion can carry for `serial` (ring payload limit - 12).
    #[wasm_bindgen(js_name = setMaxRead)]
    pub fn set_max_read(&self, serial: String, max_read_len: u32) {
        match serial.as_str() {
            "webpod-root" => self
                .inner
                .root
                .borrow_mut()
                .as_mut()
                .map(|s| s.set_max_read_len(max_read_len)),
            _ => self
                .inner
                .data
                .borrow_mut()
                .as_mut()
                .map(|s| s.set_max_read_len(max_read_len)),
        };
    }

    /// Handles a batch of block request messages for disk `serial`; resolves to the encoded
    /// completion messages, in request order.
    pub fn handle(&self, serial: String, msgs: Array) -> Promise {
        let inner = self.inner.clone();
        future_to_promise(async move {
            let _t = inner.fifo.ticket().await;
            let msgs: Vec<Vec<u8>> = msgs.iter().map(|m| Uint8Array::new(&m).to_vec()).collect();
            let refs: Vec<&[u8]> = msgs.iter().map(Vec::as_slice).collect();
            let completions = if serial == "webpod-root" {
                let mut srv = inner
                    .root
                    .borrow_mut()
                    .take()
                    .ok_or_else(|| JsValue::from_str("closed"))?;
                let c = srv.handle_batch(&refs).await;
                *inner.root.borrow_mut() = Some(srv);
                c
            } else {
                let mut srv = inner
                    .data
                    .borrow_mut()
                    .take()
                    .ok_or_else(|| JsValue::from_str("closed"))?;
                let c = srv.handle_batch(&refs).await;
                *inner.data.borrow_mut() = Some(srv);
                c
            };
            let out = Array::new();
            for c in completions {
                let mut buf = vec![0u8; c.encoded_len()];
                c.encode_into(&mut buf);
                out.push(&Uint8Array::from(buf.as_slice()));
            }
            Ok(out.into())
        })
    }

    /// Base image download counters (FS-010 / FS-011): resolves to `{fetchedBytes,
    /// fetchRequests, cacheHits, memoryHits}` (queued behind running requests and prefetches).
    #[wasm_bindgen(js_name = rootStats)]
    pub fn root_stats(&self) -> Promise {
        let inner = self.inner.clone();
        future_to_promise(async move {
            let _t = inner.fifo.ticket().await;
            let o = Object::new();
            if let Some(srv) = inner.root.borrow_mut().as_mut() {
                let s = srv.device().stats();
                let _ = Reflect::set(
                    &o,
                    &"fetchedBytes".into(),
                    &JsValue::from(s.fetched_bytes as f64),
                );
                let _ = Reflect::set(
                    &o,
                    &"fetchRequests".into(),
                    &JsValue::from(s.fetch_requests as f64),
                );
                let _ = Reflect::set(&o, &"cacheHits".into(), &JsValue::from(s.cache_hits as f64));
                let _ = Reflect::set(
                    &o,
                    &"memoryHits".into(),
                    &JsValue::from(s.memory_hits as f64),
                );
            }
            Ok(o.into())
        })
    }

    /// The boot profile so far: resolves to `{ manifest, chunks }`, the root image's manifest
    /// id and the chunk indices in first-touch order (see `webpod-build prefetch`).
    #[wasm_bindgen(js_name = rootTrace)]
    pub fn root_trace(&self) -> Promise {
        let inner = self.inner.clone();
        future_to_promise(async move {
            let _t = inner.fifo.ticket().await;
            let o = Object::new();
            if let Some(srv) = inner.root.borrow_mut().as_mut() {
                let dev = srv.device();
                let chunks = Array::new();
                for &c in dev.trace() {
                    chunks.push(&JsValue::from(c));
                }
                let _ = Reflect::set(&o, &"manifest".into(), &dev.manifest().id().into());
                let _ = Reflect::set(&o, &"chunks".into(), &chunks);
            }
            Ok(o.into())
        })
    }

    /// Manifest id of the root image (to match a prefetch list).
    #[wasm_bindgen(getter, js_name = rootManifestId)]
    pub fn root_manifest_id(&self) -> String {
        self.inner
            .root
            .borrow_mut()
            .as_mut()
            .map(|s| s.device().manifest().id())
            .unwrap_or_default()
    }

    /// Downloads root image chunks ahead of use (into memory and the chunk cache). Call with
    /// small batches so guest reads are not held up behind a long prefetch.
    pub fn prefetch(&self, chunks: Vec<u32>) -> Promise {
        let inner = self.inner.clone();
        future_to_promise(async move {
            let _t = inner.fifo.ticket().await;
            let mut srv = inner
                .root
                .borrow_mut()
                .take()
                .ok_or_else(|| JsValue::from_str("closed"))?;
            let idx: Vec<usize> = chunks.iter().map(|&c| c as usize).collect();
            let r = srv.device().prefetch(&idx).await;
            *inner.root.borrow_mut() = Some(srv);
            r.map(|_| JsValue::UNDEFINED)
                .map_err(|e| JsValue::from_str(&e.to_string()))
        })
    }

    /// Flushes the data disk, closes both and releases the pod lock.
    pub fn close(&self) -> Promise {
        let inner = self.inner.clone();
        future_to_promise(async move {
            let _t = inner.fifo.ticket().await;
            inner.root.borrow_mut().take();
            let data = inner.data.borrow_mut().take();
            if let Some(srv) = data {
                let mut dev = srv.into_device();
                dev.flush()
                    .await
                    .map_err(|e| JsValue::from_str(&e.to_string()))?;
            }
            let lock = inner.lock.borrow_mut().take();
            if let Some(l) = lock {
                l.release()
                    .await
                    .map_err(|e| JsValue::from_str(&e.to_string()))?;
            }
            Ok(JsValue::UNDEFINED)
        })
    }
}
