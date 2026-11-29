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

use super::VolumeLock;
use super::workspace::{Ephemeral, WebWorkspace, now, open_workspace};
use crate::p9::P9Server;
use crate::workspace::{Attr, Errno, EventKind, Kind, WorkspaceOptions, WriteOptions};

type Ws = WebWorkspace;
type R<T> = Result<T, Errno>;

struct Inner {
    ws: RefCell<Option<Ws>>,
    p9: RefCell<P9Server>,
    lock: RefCell<Option<VolumeLock>>,
    /// Promise settled when the previous call finishes (FIFO ticket lock).
    tail: RefCell<Option<Promise>>,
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
    async fn ticket(&self) -> Ticket {
        let mut release = None;
        let mine = Promise::new(&mut |res, _| release = Some(res));
        let prev = self.tail.replace(Some(mine));
        if let Some(prev) = prev {
            let _ = JsFuture::from(prev).await;
        }
        Ticket(release.expect("executor runs synchronously"))
    }

    /// Runs `f` with exclusive access to the workspace, recording its events as `origin`.
    async fn run<T, F, Fut>(&self, origin: &'static str, f: F) -> Result<T, JsValue>
    where
        F: FnOnce(Ws, P9Server) -> Fut,
        Fut: Future<Output = (Ws, P9Server, Result<T, JsValue>)>,
    {
        let _t = self.ticket().await;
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
            tail: RefCell::new(None),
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
            let _t = inner.ticket().await;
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
