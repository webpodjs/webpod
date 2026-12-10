//! JavaScript API of the FS Worker for the shared workspace (feature `bindings`).
//!
//! `WorkspaceFs` serves both sides: `p9()` answers the guest's 9P messages and the path
//! methods implement the SDK's `PodFs`. Calls are serialized in arrival order. Every change is
//! recorded with its origin (`"page"` or `"guest"`) and drained with `takeEvents()`: page
//! changes must be forwarded to the agent (`FsNotify`), all of them to `pod.fs.watch()`.
//! Other tabs of the pod are served through `forClient(id)`: a view with its own 9P session,
//! whose changes are recorded as `"page:<id>"` and `"guest:<id>"` (docs/design/workspace-fs.md
//! §4). Host processes get `forHost(id, uid, gid, groups)`: a 9P session checked against that
//! identity, whose changes are recorded as `"host:<id>"` (
//! §2.3).

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::rc::Rc;
use std::task::{Context, Poll, Waker};

use sha2::Digest;

use js_sys::{Array, Function, Object, Promise, Reflect, Uint8Array};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::{JsFuture, future_to_promise};

use super::volume::{AnyChunkCache, DataBackend, DataDevice, OnConflict, PodVolumes, VolumeSpec};
use super::workspace::{
    Ephemeral, WORKSPACE_STORE, WebWorkspace, lock_name, now, open_memory, open_store,
    open_taken_over, open_workspace,
};
use super::{HttpRangeFetcher, ImageFetcher, VolumeLock};
use crate::blk_server::BlkServer;
use crate::device::BlockDevice;
use crate::image::{LazyImage, PackedFetcher};
use crate::p9::{Creds, P9Server};
use crate::snapshot::{
    ChunkSink, ChunkSource, LoadedRam, Manifest, RamSink, RamSource, SnapshotInfo, Snapshots,
    Tracked, check_binding, discard_corrupt, export_snapshot, import_packed, import_snapshot,
    import_volume, put_chunk, restore_ram, restore_volume, snapshot_ram, snapshot_volume,
};
use crate::workspace::Workspace;

use super::{AnyBlobStore, BlobReader, OpfsWriter};

/// Opening the workspace after taking its lock over: attempts after the first, and the wait
/// between them.
const TAKEOVER_TRIES: u32 = 20;
const TAKEOVER_RETRY_MS: u32 = 250;

/// Chunk size of snapshot manifests (data disk and workspace dumps).
const SNAPSHOT_CHUNK: u32 = 256 * 1024;

/// A store's sync of its closed files (`Workspace::sync_closed`) this long after its last change
/// (ms), once for a burst of changes, besides the FS Worker's sync of every second: a page gone
/// at once (a crash, a killed browser) left the files written in the second before it as their
/// creation had logged them, empty (a pkill -9 of the browser: files written up to 0.8 s before).
const QUIET_SYNC_MS: f64 = 100.0;

fn err_js(e: impl std::fmt::Display) -> JsValue {
    JsValue::from_str(&e.to_string())
}
use crate::workspace::{Attr, Errno, EventKind, Kind, PackMode, WorkspaceOptions, WriteOptions};

type Ws = WebWorkspace;
type R<T> = Result<T, Errno>;

struct Inner {
    pod: String,
    ws: RefCell<Option<Ws>>,
    /// The 9P sessions by client: `""` this tab's guest, `"host:<id>"` a host process's
    /// (`forHost`), else another tab's (`forClient`).
    p9: RefCell<HashMap<String, P9Server>>,
    /// The identity a host process's session is checked against, by client (sessions are made
    /// with it whenever they are made: after `p9Reset` too).
    creds: RefCell<HashMap<String, Creds>>,
    /// The largest 9P message (what new sessions are made with).
    msize: u32,
    lock: RefCell<Option<VolumeLock>>,
    fifo: Fifo,
    events: RefCell<Vec<(String, crate::workspace::Event)>>,
    /// The last synchronous reply of `p9FastView`, which its view shows (until the next call).
    reply: RefCell<Vec<u8>>,
    /// When the store last changed (`Date.now()`), and whether a sync of its closed files waits
    /// for the changes to stop ([`QUIET_SYNC_MS`]).
    changed_at: Cell<f64>,
    quiet_sync: Cell<bool>,
}

/// Releases the ticket when dropped, also on error paths.
struct Ticket(Function, Rc<Cell<usize>>);

impl Drop for Ticket {
    fn drop(&mut self) {
        self.1.set(self.1.get() - 1);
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

/// A workspace's `packs` option from JS: `"on"`, `"off"` (or none) or `"unpack"`.
fn pack_mode(s: Option<&str>) -> Result<PackMode, JsValue> {
    match s {
        None | Some("off") => Ok(PackMode::Off),
        Some("on") => Ok(PackMode::On),
        Some("unpack") => Ok(PackMode::Unpack),
        Some(other) => Err(JsValue::from_str(&format!("workspace packs: {other:?}"))),
    }
}

fn js_error(e: Errno, path: &str) -> JsValue {
    let err = js_sys::Error::new(&if e == Errno::EUCLEAN {
        // (a store's open: path is the pod's id)
        format!(
            "EUCLEAN: {path}: its metadata log cannot be read, but there is data in it: not opened, and nothing in it changed or deleted (docs/design/workspace-fs.md)"
        )
    } else {
        format!("{}: {path}", e.name())
    });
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
    fn new(pod: String, ws: Ws, p9: P9Server, msize: u32, lock: Option<VolumeLock>) -> Self {
        Inner {
            pod,
            ws: RefCell::new(Some(ws)),
            p9: RefCell::new(HashMap::from([(String::new(), p9)])),
            msize,
            lock: RefCell::new(lock),
            fifo: Fifo::default(),
            events: RefCell::new(Vec::new()),
            creds: RefCell::new(HashMap::new()),
            reply: RefCell::new(Vec::new()),
            changed_at: Cell::new(0.0),
            quiet_sync: Cell::new(false),
        }
    }

    fn new_session(&self, client: &str) -> P9Server {
        match self.creds.borrow().get(client) {
            Some(c) => P9Server::with_creds(self.msize, c.clone()),
            None => P9Server::new(self.msize),
        }
    }

    /// Runs `f` with exclusive access to the workspace and the 9P session of `client`,
    /// recording its events as `origin`.
    async fn run<T, F, Fut>(
        self: &Rc<Self>,
        origin: String,
        client: &str,
        f: F,
    ) -> Result<T, JsValue>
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
        let p9 = self
            .p9
            .borrow_mut()
            .remove(client)
            .unwrap_or_else(|| self.new_session(client));
        let (mut ws, p9, res) = f(ws, p9).await;
        let events = ws.take_events();
        let changed = !events.is_empty();
        self.events
            .borrow_mut()
            .extend(events.into_iter().map(|e| (origin.clone(), e)));
        self.p9.borrow_mut().insert(client.to_string(), p9);
        *self.ws.borrow_mut() = Some(ws);
        if changed {
            self.changed();
        }
        res
    }

    /// The store changed: its closed files are synced once [`QUIET_SYNC_MS`] went by without a
    /// change (`Workspace::sync_closed`, in turn with the requests; a failure is the periodic
    /// sync's to tell).
    fn changed(self: &Rc<Self>) {
        self.changed_at.set(js_sys::Date::now());
        if self.quiet_sync.replace(true) {
            return;
        }
        let inner = self.clone();
        wasm_bindgen_futures::spawn_local(async move {
            loop {
                let left = inner.changed_at.get() + QUIET_SYNC_MS - js_sys::Date::now();
                if left <= 0.0 {
                    break;
                }
                sleep_ms(left.ceil() as u32).await;
            }
            inner.quiet_sync.set(false);
            let _t = inner.fifo.ticket().await;
            let Some(mut ws) = inner.ws.borrow_mut().take() else {
                return;
            };
            let _ = ws.sync_closed().await;
            *inner.ws.borrow_mut() = Some(ws);
        });
    }
}

/// The shared workspace, opened in the FS Worker.
#[wasm_bindgen]
pub struct WorkspaceFs {
    inner: Rc<Inner>,
    ephemeral: Ephemeral,
    /// Another tab served through this view (`forClient`), or None for this one.
    client: Option<String>,
    /// A host process's view (`forHost`): `client` is `"host:<id>"`, its origin too.
    host: bool,
}

impl WorkspaceFs {
    /// The origin of page changes made through this view.
    fn page(&self) -> String {
        match &self.client {
            Some(c) if self.host => c.clone(),
            Some(c) => format!("page:{c}"),
            None => "page".into(),
        }
    }

    /// The origin of guest changes made through this view's 9P session.
    fn guest(&self) -> String {
        match &self.client {
            Some(c) if self.host => c.clone(),
            Some(c) => format!("guest:{c}"),
            None => "guest".into(),
        }
    }

    /// The key of this view's 9P session.
    fn session(&self) -> String {
        self.client.clone().unwrap_or_default()
    }

    /// `p9Fast` (`view`: `p9FastView`): the reply itself if the request completed synchronously,
    /// a copy or (`view`) a view of `Inner::reply`; else a promise of a copy.
    fn p9_now(&self, msg: Vec<u8>, view: bool) -> JsValue {
        let inner = self.inner.clone();
        let (origin, session) = (self.guest(), self.session());
        let mut fut = Box::pin(async move {
            inner
                .run(origin, &session, |mut ws, mut p9| async move {
                    let r = p9.handle(&mut ws, &msg).await;
                    (ws, p9, Ok(r))
                })
                .await
        });
        let mut cx = Context::from_waker(Waker::noop());
        match fut.as_mut().poll(&mut cx) {
            Poll::Ready(Ok(None)) => JsValue::UNDEFINED,
            Poll::Ready(Ok(Some(r))) if view => {
                let mut kept = self.inner.reply.borrow_mut();
                *kept = r;
                // SAFETY: the caller copies the view before it calls into this module again,
                // which could grow the memory (detaching the view's buffer) or replace `kept`.
                unsafe { Uint8Array::view(&kept) }.into()
            }
            Poll::Ready(Ok(Some(r))) => bytes(r),
            Poll::Ready(Err(e)) => Promise::reject(&e).into(),
            // Polled again by the promise's executor, whose waker replaces the no-op one.
            Poll::Pending => {
                future_to_promise(
                    async move { fut.await.map(|r| r.map_or(JsValue::UNDEFINED, bytes)) },
                )
                .into()
            }
        }
    }
}

macro_rules! op {
    ($self:ident, $origin:expr, |$ws:ident| $body:expr) => {{
        let inner = $self.inner.clone();
        let origin = $origin;
        let session = $self.session();
        future_to_promise(async move {
            inner
                .run(origin, &session, |$ws, p9| async move {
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
    /// `packs`: `"on"`, `"off"` (the default) or `"unpack"` ([`PackMode`]).
    pub async fn open(
        pod_id: String,
        mount_point: String,
        uid: u32,
        gid: u32,
        msize: u32,
        packs: Option<String>,
    ) -> Result<WorkspaceFs, JsValue> {
        let opts = WorkspaceOptions {
            mount_point: mount_point.into_bytes(),
            default_uid: uid,
            default_gid: gid,
            clock: Box::new(now),
            packs: pack_mode(packs.as_deref())?,
            ..Default::default()
        };
        let (ws, lock, ephemeral) = open_workspace(&pod_id, opts)
            .await
            .map_err(|e| js_error(e, &pod_id))?;
        let inner = Inner::new(pod_id, ws, P9Server::new(msize), msize, lock);
        Ok(WorkspaceFs {
            inner: Rc::new(inner),
            ephemeral,
            client: None,
            host: false,
        })
    }

    /// The workspace of an ephemeral pod: as [`WorkspaceFs::open`]'s, in memory (`ephemeral`
    /// `"memory"`), without a Web Lock or other tabs, holding at most `maxBytes` of file contents
    /// (0: no limit; ENOSPC past it).
    #[wasm_bindgen(js_name = openMemory)]
    pub async fn open_memory_workspace(
        pod_id: String,
        mount_point: String,
        uid: u32,
        gid: u32,
        msize: u32,
        max_bytes: f64,
        packs: Option<String>,
    ) -> Result<WorkspaceFs, JsValue> {
        let limit = (max_bytes >= 1.0).then_some(max_bytes as usize);
        let mut opts = WorkspaceOptions {
            mount_point: mount_point.into_bytes(),
            default_uid: uid,
            default_gid: gid,
            clock: Box::new(now),
            packs: pack_mode(packs.as_deref())?,
            ..Default::default()
        };
        if let Some(l) = limit {
            opts.capacity_bytes = l as u64;
        }
        let ws = open_memory(opts, limit)
            .await
            .map_err(|e| js_error(e, &pod_id))?;
        let inner = Inner::new(pod_id, ws, P9Server::new(msize), msize, None);
        Ok(WorkspaceFs {
            inner: Rc::new(inner),
            ephemeral: Ephemeral::Memory,
            client: None,
            host: false,
        })
    }

    /// Another share of the pod ( §2.3: host processes'
    /// `$HOME` and `/tmp`), served like the workspace but to the guest and host processes only:
    /// kept in OPFS under `<store>/<podId>/` (a name `webpod-<a-z0-9->`, not the workspace's) with
    /// the Web Lock `webpod:<name>:<podId>`, or in memory with `store` `""` (`ephemeral`
    /// `"memory"`), holding at most `maxBytes` of file contents (0: no limit; ENOSPC past it, and
    /// `statfs`'s size). A fresh root directory gets `rootUid`, `rootGid` and `rootPerm` (e.g.
    /// `0o1777` for `/tmp`); files created through path operations are owned by them too.
    /// `packs`: as [`WorkspaceFs::open`]'s.
    #[wasm_bindgen(js_name = openShare)]
    #[allow(clippy::too_many_arguments)]
    pub async fn open_share(
        pod_id: String,
        store: String,
        mount_point: String,
        root_uid: u32,
        root_gid: u32,
        root_perm: u32,
        msize: u32,
        max_bytes: f64,
        packs: Option<String>,
    ) -> Result<WorkspaceFs, JsValue> {
        let named = store.strip_prefix("webpod-").is_some_and(|n| {
            !n.is_empty()
                && n.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        });
        if !store.is_empty() && (!named || store == WORKSPACE_STORE) {
            return Err(JsValue::from_str(&format!(
                "openShare: bad store name {store:?}"
            )));
        }
        let limit = (store.is_empty() && max_bytes >= 1.0).then_some(max_bytes as usize);
        let mut opts = WorkspaceOptions {
            mount_point: mount_point.into_bytes(),
            root_uid,
            root_gid,
            root_perm: root_perm & 0o7777,
            default_uid: root_uid,
            default_gid: root_gid,
            clock: Box::new(now),
            packs: pack_mode(packs.as_deref())?,
            ..Default::default()
        };
        if let Some(l) = limit {
            opts.capacity_bytes = l as u64;
        }
        let (ws, lock, ephemeral) = if store.is_empty() {
            let ws = open_memory(opts, limit)
                .await
                .map_err(|e| js_error(e, &pod_id))?;
            (ws, None, Ephemeral::Memory)
        } else {
            open_store(&store, &pod_id, opts)
                .await
                .map_err(|e| js_error(e, &pod_id))?
        };
        let inner = Inner::new(pod_id, ws, P9Server::new(msize), msize, lock);
        Ok(WorkspaceFs {
            inner: Rc::new(inner),
            ephemeral,
            client: None,
            host: false,
        })
    }

    /// For a tab that another serves the workspace to: waits until that one releases the
    /// workspace lock (closes or ends), then opens it from OPFS and goes on with the 9P session
    /// `session()` returns then (a `Uint8Array`, the last one of this tab's guest the other sent,
    /// `p9Session`; or nothing), dropping the fids of what the other had not synced. Resolves to
    /// the opened workspace.
    /// `packs`: as [`WorkspaceFs::open`]'s.
    #[wasm_bindgen(js_name = takeOver)]
    pub async fn take_over(
        pod_id: String,
        mount_point: String,
        uid: u32,
        gid: u32,
        msize: u32,
        session: Function,
        packs: Option<String>,
    ) -> Result<WorkspaceFs, JsValue> {
        let mode = pack_mode(packs.as_deref())?;
        let lock = VolumeLock::acquire(&lock_name(&pod_id))
            .await
            .map_err(err_js)?;
        let session = session
            .call0(&JsValue::NULL)
            .ok()
            .filter(|v| v.is_instance_of::<Uint8Array>())
            .map(|v| Uint8Array::from(v).to_vec());
        let opts = || WorkspaceOptions {
            mount_point: mount_point.clone().into_bytes(),
            default_uid: uid,
            default_gid: gid,
            clock: Box::new(now),
            packs: mode,
            ..Default::default()
        };
        let mut p9 = match session.as_deref().map(|b| P9Server::load_session(b, msize)) {
            Some(Ok(s)) => s,
            _ => P9Server::new(msize),
        };
        // The previous holder's OPFS handles may outlive its lock for a moment (WebKit closes
        // those of a terminated Worker a little later): try again for a while.
        let pins = p9.pinned();
        let mut tries = 0;
        let ws = loop {
            match open_taken_over(&pod_id, opts(), &pins).await {
                Ok(ws) => break ws,
                Err(_) if tries < TAKEOVER_TRIES => {
                    tries += 1;
                    sleep_ms(TAKEOVER_RETRY_MS).await;
                }
                Err(e) => return Err(js_error(e, &pod_id)),
            }
        };
        p9.retain_existing(&ws);
        let inner = Inner::new(pod_id, ws, p9, msize, Some(lock));
        Ok(WorkspaceFs {
            inner: Rc::new(inner),
            ephemeral: Ephemeral::No,
            client: None,
            host: false,
        })
    }

    /// The view serving another tab `client` (its page and its guest's 9P session); its changes
    /// are recorded as `"page:<client>"` and `"guest:<client>"`.
    #[wasm_bindgen(js_name = forClient)]
    pub fn for_client(&self, client: String) -> WorkspaceFs {
        WorkspaceFs {
            inner: self.inner.clone(),
            ephemeral: self.ephemeral,
            client: Some(client),
            host: false,
        }
    }

    /// The view serving host process `id` (its 9P session): every request is checked against
    /// `uid`, `gid` and `groups` (supplementary), whatever its `Tattach` claims, as the
    /// guest's kernel checks a guest process's; uid 0 is root. Its changes are recorded as
    /// `"host:<id>"`. `p9Reset` ends the session.
    #[wasm_bindgen(js_name = forHost)]
    pub fn for_host(&self, id: String, uid: u32, gid: u32, groups: Vec<u32>) -> WorkspaceFs {
        let client = format!("host:{id}");
        self.inner
            .creds
            .borrow_mut()
            .insert(client.clone(), Creds { uid, gid, groups });
        WorkspaceFs {
            inner: self.inner.clone(),
            ephemeral: self.ephemeral,
            client: Some(client),
            host: true,
        }
    }

    /// The 9P session of this view (`P9Server::save_session`), for the tab it serves to go on
    /// with if it takes the workspace over; `undefined` before its guest speaks 9P.
    #[wasm_bindgen(js_name = p9Session)]
    pub fn p9_session(&self) -> Promise {
        let inner = self.inner.clone();
        let session = self.session();
        future_to_promise(async move {
            let _t = inner.fifo.ticket().await;
            Ok(inner
                .p9
                .borrow()
                .get(&session)
                .map_or(JsValue::UNDEFINED, |p| bytes(p.save_session())))
        })
    }

    /// The paths a 9P request of this view's session reaches by name, after the requests before
    /// it: `{paths, read}` (`P9Server::paths`), or `undefined`.
    #[wasm_bindgen(js_name = p9Paths)]
    pub fn p9_paths(&self, msg: Vec<u8>) -> Promise {
        let inner = self.inner.clone();
        let session = self.session();
        future_to_promise(async move {
            let _t = inner.fifo.ticket().await;
            let ws = inner.ws.borrow();
            let ws = ws
                .as_ref()
                .ok_or_else(|| JsValue::from_str("workspace closed"))?;
            let Some((paths, read)) = inner
                .p9
                .borrow()
                .get(&session)
                .and_then(|p| p.paths(ws, &msg))
            else {
                return Ok(JsValue::UNDEFINED);
            };
            let o = Object::new();
            let list: Array = paths.into_iter().map(text).collect();
            let _ = Reflect::set(&o, &"paths".into(), &list);
            let _ = Reflect::set(&o, &"read".into(), &JsValue::from(read));
            Ok(o.into())
        })
    }

    /// Goes on with `session` (another tab's, from `p9Session` of the workspace's previous
    /// holder) as this view's 9P session: the fids of what this workspace has go on working,
    /// open ones pinned again. Resolves to the number of fids dropped.
    #[wasm_bindgen(js_name = p9Adopt)]
    pub fn p9_adopt(&self, session: Vec<u8>) -> Promise {
        let inner = self.inner.clone();
        let client = self.session();
        future_to_promise(async move {
            let mut p9 = P9Server::load_session(&session, inner.msize)
                .map_err(|e| js_error(e, "p9Adopt: session"))?;
            inner
                .run(String::new(), &client, |mut ws, mut old| async move {
                    old.reset(&mut ws).await;
                    let dropped = p9.adopt(&mut ws);
                    (ws, p9, Ok(JsValue::from(dropped as u32)))
                })
                .await
        })
    }

    /// `""` when persistent, else why not: `"no-opfs"`, `"locked"`, `"memory"` (`openShare`) or
    /// `"stalled"` (the origin's storage did not answer: `storageStalled`).
    #[wasm_bindgen(getter)]
    pub fn ephemeral(&self) -> String {
        match self.ephemeral {
            Ephemeral::No => "",
            Ephemeral::NoOpfs => "no-opfs",
            Ephemeral::Locked => "locked",
            Ephemeral::Memory => "memory",
            Ephemeral::Stalled => "stalled",
        }
        .into()
    }

    /// Answers one 9P request message; resolves to the reply, or `undefined` for a message
    /// too short to answer.
    pub fn p9(&self, msg: Vec<u8>) -> Promise {
        let inner = self.inner.clone();
        let (origin, session) = (self.guest(), self.session());
        future_to_promise(async move {
            inner
                .run(origin, &session, |mut ws, mut p9| async move {
                    let r = p9.handle(&mut ws, &msg).await;
                    (ws, p9, Ok(r.map_or(JsValue::UNDEFINED, bytes)))
                })
                .await
        })
    }

    /// Bytes of new files held in memory while their OPFS objects are created, before writes wait
    /// (default 64 MiB; the FS Worker uses less on constrained devices).
    #[wasm_bindgen(js_name = setBufferedMax)]
    pub fn set_buffered_max(&self, bytes: f64) {
        if let Some(ws) = self.inner.ws.borrow_mut().as_mut() {
            ws.content_mut().set_buffered_max(bytes as usize);
        }
    }

    /// OPFS objects created in the background in parallel (default 16; the FS Worker uses fewer
    /// in WebKit).
    #[wasm_bindgen(js_name = setCreatingMax)]
    pub fn set_creating_max(&self, n: f64) {
        if let Some(ws) = self.inner.ws.borrow_mut().as_mut() {
            ws.content_mut().set_creating_max(n as usize);
        }
    }

    /// Whether it opened from version 2's log, version 1's files (the guard) unreadable: written
    /// again (the FS Worker warns).
    #[wasm_bindgen(getter)]
    pub fn recovered(&self) -> bool {
        self.inner
            .ws
            .try_borrow()
            .ok()
            .and_then(|w| w.as_ref().map(|ws| ws.recovered()))
            .unwrap_or(false)
    }

    /// Whether its store had no log: a new one, made by this open (also an in-memory workspace's;
    /// see `ephemeral`). Read right after the open: false while a request holds the workspace.
    #[wasm_bindgen(getter)]
    pub fn fresh(&self) -> bool {
        self.inner
            .ws
            .try_borrow()
            .ok()
            .and_then(|w| w.as_ref().map(|ws| ws.fresh()))
            .unwrap_or(false)
    }

    /// What the metadata log's writes failed with (`"<name>: <message>"`, not ENOSPC) for the
    /// changes refused with EIO since the last call, each text once (the FS Worker logs them);
    /// none while a request holds the workspace (they wait for the next call).
    #[wasm_bindgen(js_name = takeLogFailures)]
    pub fn take_log_failures(&self) -> Array {
        self.inner
            .ws
            .try_borrow_mut()
            .ok()
            .and_then(|mut w| w.as_mut().map(|ws| ws.take_log_failures()))
            .unwrap_or_default()
            .into_iter()
            .map(JsValue::from)
            .collect()
    }

    /// The store's format: 1, or 2 with packs (docs/design/workspace-packs.md); 0 while a request
    /// holds the workspace, or for another tab's.
    #[wasm_bindgen(getter, js_name = storeVersion)]
    pub fn store_version(&self) -> u32 {
        self.inner
            .ws
            .try_borrow()
            .ok()
            .and_then(|w| w.as_ref().map(|ws| ws.store_version()))
            .unwrap_or(0)
    }

    /// The content store's background work: `{buffered, bufferedPeak, bufferedMax, creating, kept,
    /// created, closing, removing, writable, writableAgain, writableGaveUp, writableWrites, writableKept,
    /// syncCreated, full, failures: {remove, removeLast, removeLastHandles, removeRetried, open, openLast,
    /// openRetried, openLastHandles, openLastAtMs, write, writeLast}}` (`kept`: objects made whose bytes
    /// are held for their file's close; `removing`: objects of unlinked files still to be removed;
    /// `writable` ... `syncCreated`: objects created with createWritable, written again, given a sync
    /// access handle after all, those streams' write() calls, objects kept after a flush while open,
    /// objects created through a sync access handle; `full`: out of space since a creation failed;
    /// failed OPFS calls: the last one's DOMException name; for a removal, the handles this store had on the
    /// file before closing them), or `undefined` while a request holds the workspace.
    #[wasm_bindgen(js_name = contentStats)]
    pub fn content_stats(&self) -> JsValue {
        let Some(s) = self
            .inner
            .ws
            .borrow()
            .as_ref()
            .map(|ws| ws.content().stats())
        else {
            return JsValue::UNDEFINED;
        };
        let o = Object::new();
        for (k, v) in [
            ("buffered", s.buffered),
            ("bufferedPeak", s.buffered_peak),
            ("bufferedMax", s.buffered_max),
            ("creating", s.creating),
            ("kept", s.kept),
            ("created", s.created),
            ("closing", s.closing),
            ("removing", s.removing),
            ("writable", s.writable as usize),
            ("writableAgain", s.writable_again as usize),
            ("writableGaveUp", s.writable_gave_up as usize),
            ("writableWrites", s.writable_writes as usize),
            ("writableKept", s.writable_kept as usize),
            ("syncCreated", s.sync_created as usize),
        ] {
            let _ = Reflect::set(&o, &k.into(), &JsValue::from(v as f64));
        }
        let _ = Reflect::set(&o, &"full".into(), &JsValue::from(s.full));
        let f = Object::new();
        let fl = &s.failures;
        for (k, v) in [
            ("remove", JsValue::from(fl.remove)),
            ("removeLast", JsValue::from_str(&fl.remove_last)),
            ("removeLastHandles", JsValue::from(fl.remove_last_handles)),
            ("removeRetried", JsValue::from(fl.remove_retried)),
            ("open", JsValue::from(fl.open)),
            ("openLast", JsValue::from_str(&fl.open_last)),
            ("openRetried", JsValue::from(fl.open_retried)),
            ("openLastHandles", JsValue::from(fl.open_last_handles)),
            ("openLastAtMs", JsValue::from(fl.open_last_at_ms.round())),
            ("write", JsValue::from(fl.write)),
            ("writeLast", JsValue::from_str(&fl.write_last)),
        ] {
            let _ = Reflect::set(&f, &k.into(), &v);
        }
        let _ = Reflect::set(&o, &"failures".into(), &f);
        o.into()
    }

    /// [`WorkspaceFs::p9`] without a promise when it can: the reply itself if the request
    /// completed synchronously (the workspace was idle and the request needed no OPFS call that
    /// waits, which is most of them), else a promise of it. Requests stay in arrival order with
    /// those of `p9` and the path methods.
    #[wasm_bindgen(js_name = p9Fast)]
    pub fn p9_fast(&self, msg: Vec<u8>) -> JsValue {
        self.p9_now(msg, false)
    }

    /// [`WorkspaceFs::p9_fast`] for a caller that copies the reply before it calls into this
    /// module again: a reply that completed synchronously is a view of this module's memory (no
    /// `ArrayBuffer` of its own), valid until then. A promise's reply is a copy, as `p9Fast`'s.
    /// The FS Worker's pumps copy replies into memory they reuse batch after batch: a fresh
    /// `ArrayBuffer` per reply is garbage that JavaScriptCore collects late.
    #[wasm_bindgen(js_name = p9FastView)]
    pub fn p9_fast_view(&self, msg: Vec<u8>) -> JsValue {
        self.p9_now(msg, true)
    }

    /// Sets how many bytes of small files are kept inline in memory at most (default 64 MiB; the
    /// FS Worker uses less on constrained devices); new ones past it go to the content store.
    #[wasm_bindgen(js_name = setInlineBudget)]
    pub fn set_inline_budget(&self, bytes: f64) {
        if let Some(ws) = self.inner.ws.borrow_mut().as_mut() {
            ws.set_inline_budget(bytes as u64);
        }
    }

    /// Ends the 9P session (guest reboot or disconnect): drops all fids. For another tab's view,
    /// also forgets the session (the tab is gone).
    #[wasm_bindgen(js_name = p9Reset)]
    pub fn p9_reset(&self) -> Promise {
        let inner = self.inner.clone();
        let (origin, session) = (self.guest(), self.session());
        let forget = self.client.is_some();
        future_to_promise(async move {
            inner
                .run(origin, &session, |mut ws, mut p9| async move {
                    p9.reset(&mut ws).await;
                    (ws, p9, Ok(JsValue::UNDEFINED))
                })
                .await?;
            if forget {
                inner.p9.borrow_mut().remove(&session);
            }
            Ok(JsValue::UNDEFINED)
        })
    }

    /// Changes since the last call (through every view): `[{origin, type, path, dir?}]`, origin
    /// `"page"` or `"guest"` (this tab), `"page:<id>"` or `"guest:<id>"` (another, `forClient`);
    /// `dir: true` when the entry is a directory.
    #[wasm_bindgen(js_name = takeEvents)]
    pub fn take_events(&self) -> Array {
        let out = Array::new();
        for (origin, e) in self.inner.events.borrow_mut().drain(..) {
            let o = Object::new();
            let _ = Reflect::set(&o, &"origin".into(), &origin.into());
            let t = match e.kind {
                EventKind::Create => "create",
                EventKind::Modify => "modify",
                EventKind::Delete => "delete",
            };
            let _ = Reflect::set(&o, &"type".into(), &t.into());
            let _ = Reflect::set(&o, &"path".into(), &text(e.path));
            if e.dir {
                let _ = Reflect::set(&o, &"dir".into(), &JsValue::TRUE);
            }
            out.push(&o);
        }
        out
    }

    #[wasm_bindgen(js_name = readFile)]
    pub fn read_file(&self, path: String) -> Promise {
        op!(self, self.page(), |ws| async {
            ws.read_path(path.as_bytes())
                .await
                .map(bytes)
                .map_err(|e| js_error(e, &path))
        })
    }

    #[wasm_bindgen(js_name = readAt)]
    pub fn read_at(&self, path: String, offset: f64, len: u32) -> Promise {
        op!(self, self.page(), |ws| async {
            ws.read_path_at(path.as_bytes(), offset as u64, len as usize)
                .await
                .map(bytes)
                .map_err(|e| js_error(e, &path))
        })
    }

    /// Writes `data` at `offset`; `create` makes a missing file with `mode`, `truncate` empties
    /// it first, `last`: the file is written, as closed (an SDK before does not say). A
    /// whole-file write is `write(path, 0, data, true, true, mode, true)`.
    #[allow(clippy::too_many_arguments)]
    pub fn write(
        &self,
        path: String,
        offset: f64,
        data: Vec<u8>,
        create: bool,
        truncate: bool,
        mode: u32,
        last: Option<bool>,
    ) -> Promise {
        op!(self, self.page(), |ws| async {
            let o = WriteOptions {
                create,
                truncate,
                mode,
                close: last.unwrap_or(false),
            };
            ws.write_path(path.as_bytes(), offset as u64, &data, o)
                .await
                .map(|_| JsValue::UNDEFINED)
                .map_err(|e| js_error(e, &path))
        })
    }

    /// `[{name, type}]`.
    pub fn readdir(&self, path: String) -> Promise {
        op!(self, self.page(), |ws| async {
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
        op!(self, self.page(), |ws| async {
            ws.mkdir_path(path.as_bytes(), recursive, mode)
                .await
                .map(|_| JsValue::UNDEFINED)
                .map_err(|e| js_error(e, &path))
        })
    }

    pub fn rm(&self, path: String, recursive: bool, force: bool) -> Promise {
        op!(self, self.page(), |ws| async {
            ws.rm_path(path.as_bytes(), recursive, force)
                .await
                .map(|_| JsValue::UNDEFINED)
                .map_err(|e| js_error(e, &path))
        })
    }

    /// `{type, size, mode, uid, gid, mtime (ms), ino}`; `follow` = stat, else lstat.
    pub fn stat(&self, path: String, follow: bool) -> Promise {
        op!(self, self.page(), |ws| async {
            ws.stat_path(path.as_bytes(), follow)
                .map(|a| stat_js(&a))
                .map_err(|e| js_error(e, &path))
        })
    }

    pub fn rename(&self, from: String, to: String) -> Promise {
        op!(self, self.page(), |ws| async {
            ws.rename_path(from.as_bytes(), to.as_bytes())
                .await
                .map(|_| JsValue::UNDEFINED)
                .map_err(|e| js_error(e, &from))
        })
    }

    pub fn chmod(&self, path: String, mode: u32) -> Promise {
        op!(self, self.page(), |ws| async {
            ws.chmod_path(path.as_bytes(), mode)
                .await
                .map(|_| JsValue::UNDEFINED)
                .map_err(|e| js_error(e, &path))
        })
    }

    pub fn symlink(&self, target: String, path: String) -> Promise {
        op!(self, self.page(), |ws| async {
            ws.symlink_path(target.as_bytes(), path.as_bytes())
                .await
                .map(|_| JsValue::UNDEFINED)
                .map_err(|e| js_error(e, &path))
        })
    }

    pub fn readlink(&self, path: String) -> Promise {
        op!(self, self.page(), |ws| async {
            ws.readlink_path(path.as_bytes())
                .map(text)
                .map_err(|e| js_error(e, &path))
        })
    }

    /// Flushes contents and metadata (before closing, at a page's hide).
    pub fn sync(&self) -> Promise {
        op!(self, self.page(), |ws| async {
            ws.sync()
                .await
                .map(|_| JsValue::UNDEFINED)
                .map_err(|e| js_error(e, "sync"))
        })
    }

    /// [`WorkspaceFs::sync`] every second, with a step of a pack's compaction when one is due
    /// (`Workspace::periodic_sync`).
    #[wasm_bindgen(js_name = periodicSync)]
    pub fn periodic_sync(&self) -> Promise {
        op!(self, self.page(), |ws| async {
            ws.periodic_sync()
                .await
                .map(|_| JsValue::UNDEFINED)
                .map_err(|e| js_error(e, "sync"))
        })
    }

    /// A step of moving small files with objects of their own into packs, where packs are on
    /// (`Workspace::migrate_step`): resolves to how many went (0: none left, or no room).
    #[wasm_bindgen(js_name = migrateStep)]
    pub fn migrate_step(&self, max_files: u32, max_bytes: f64) -> Promise {
        op!(self, self.page(), |ws| async {
            ws.migrate_step(max_files as usize, max_bytes as u64)
                .await
                .map(|n| JsValue::from(n as u32))
                .map_err(|e| js_error(e, "migrate"))
        })
    }

    /// Dumps the whole workspace into the pod's snapshot store; resolves to the manifest bytes
    /// of the dump. Page and guest requests wait meanwhile.
    pub fn snapshot(&self) -> Promise {
        self.dump(false)
    }

    /// [`WorkspaceFs::snapshot`] and the 9P session at the same moment, for a memory snapshot
    /// (guest stopped): resolves to `{ workspace, p9 }`, the dump's manifest bytes and the
    /// session (`P9Server::save_session`), which `restore` takes back.
    #[wasm_bindgen(js_name = snapshotWithSession)]
    pub fn snapshot_with_session(&self) -> Promise {
        self.dump(true)
    }

    fn dump(&self, with_session: bool) -> Promise {
        let inner = self.inner.clone();
        let pod = inner.pod.clone();
        future_to_promise(async move {
            inner
                .run("page".into(), "", |mut ws, p9| async move {
                    let r = async {
                        let mut store = AnyBlobStore::open_snapshots(&pod).await.map_err(err_js)?;
                        let mut sink = ChunkSink::new(&mut store, SNAPSHOT_CHUNK);
                        ws.dump(&mut sink)
                            .await
                            .map_err(|e| js_error(e, "snapshot"))?;
                        let m = sink.finish().await.map_err(err_js)?;
                        let manifest: JsValue = Uint8Array::from(m.encode().as_slice()).into();
                        if !with_session {
                            return Ok::<_, JsValue>(manifest);
                        }
                        let o = Object::new();
                        let _ = Reflect::set(&o, &"workspace".into(), &manifest);
                        let _ = Reflect::set(&o, &"p9".into(), &bytes(p9.save_session()));
                        Ok(o.into())
                    }
                    .await;
                    (ws, p9, r)
                })
                .await
        })
    }

    /// Replaces the workspace by a dump (manifest bytes from `SnapshotStore`). Only before the
    /// engine attaches. Without `session` the 9P session is dropped (the guest mounts again);
    /// with the one saved by `snapshotWithSession` the resumed guest's fids go on working, open
    /// files unlinked before the snapshot included.
    pub fn restore(&self, manifest: Vec<u8>, session: Option<Vec<u8>>) -> Promise {
        let inner = self.inner.clone();
        let pod = inner.pod.clone();
        future_to_promise(async move {
            let _t = inner.fifo.ticket().await;
            let max_msize = inner.msize;
            let resumed = session
                .as_deref()
                .map(|b| P9Server::load_session(b, max_msize))
                .transpose()
                .map_err(|e| js_error(e, "restore: 9P session"))?;
            let mut ws = inner
                .ws
                .borrow_mut()
                .take()
                .ok_or_else(|| JsValue::from_str("workspace closed"))?;
            let sessions: Vec<P9Server> = inner.p9.borrow_mut().drain().map(|(_, p)| p).collect();
            for mut p9 in sessions {
                p9.reset(&mut ws).await;
            }
            let pins = resumed.as_ref().map(P9Server::pinned).unwrap_or_default();
            let (content, logs, v2, opts) = ws.into_parts_v2();
            let r = async {
                let m = Manifest::decode(&manifest).map_err(err_js)?;
                let mut store = AnyBlobStore::open_snapshots(&pod).await.map_err(err_js)?;
                let mut src = ChunkSource::new(&mut store, m);
                Workspace::restore_v2(content, logs, v2, opts, &mut src, &pins)
                    .await
                    .map_err(|e| js_error(e, "restore"))
            }
            .await;
            let p9 = match (&r, resumed) {
                (Ok(_), Some(s)) => s,
                _ => P9Server::new(max_msize),
            };
            inner.p9.borrow_mut().insert(String::new(), p9);
            match r {
                Ok(mut ws) => {
                    ws.take_events();
                    *inner.ws.borrow_mut() = Some(ws);
                    Ok(JsValue::UNDEFINED)
                }
                // The stores were consumed: the workspace stays closed; reopen it.
                Err(e) => Err(e),
            }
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
    /// Tickets taken and not released: with none, the previous one is released already and a
    /// new ticket is granted at once (no microtask), which lets [`WorkspaceFs::p9_fast`] answer
    /// synchronously.
    held: Rc<Cell<usize>>,
}

impl Fifo {
    async fn ticket(&self) -> Ticket {
        let mut release = None;
        let mine = Promise::new(&mut |res, _| release = Some(res));
        let prev = self.tail.replace(Some(mine));
        let held = self.held.get();
        self.held.set(held + 1);
        let t = Ticket(
            release.expect("executor runs synchronously"),
            self.held.clone(),
        );
        if held > 0 {
            if let Some(prev) = prev {
                let _ = JsFuture::from(prev).await;
            }
        }
        t
    }
}

type RootServer = BlkServer<LazyImage<ImageFetcher, AnyChunkCache>>;
type DataServer = BlkServer<Tracked<DataDevice>>;

struct BlkInner {
    pod: String,
    root: RefCell<Option<RootServer>>,
    data: RefCell<Option<DataServer>>,
    /// The snapshot the data disk last matched, for incremental snapshots.
    data_base: RefCell<Option<Manifest>>,
    lock: RefCell<Option<VolumeLock>>,
    fifo: Fifo,
    /// The engine's memory, for indirect requests (data by descriptor into guest RAM).
    engine_memory: RefCell<Option<Uint8Array>>,
}

/// The engine memory as seen from the FS Worker: a view of its `SharedArrayBuffer`.
struct JsEngineMemory(Uint8Array);

impl crate::EngineMemory for JsEngineMemory {
    fn size(&self) -> u64 {
        u64::from(self.0.length())
    }
    fn read(&self, addr: u64, buf: &mut [u8]) {
        let a = addr as u32;
        self.0.subarray(a, a + buf.len() as u32).copy_to(buf);
    }
    fn write(&mut self, addr: u64, data: &[u8]) {
        let a = addr as u32;
        self.0.subarray(a, a + data.len() as u32).copy_from(data);
    }
}

/// Whether the image chunk cache keeps a reserve free by `navigator.storage.estimate()`: only
/// where it tells what the disk holds (not WebKit's sync access handles' grants).
#[wasm_bindgen(js_name = setChunkCacheReserve)]
pub fn set_chunk_cache_reserve(on: bool) {
    super::room::set_reserve(on);
}

/// New OPFS files (workspace objects, image chunk cache, snapshot blobs) get their contents through
/// `createWritable` instead of a sync access handle: WebKit counts every file a sync access handle
/// wrote as at least 1 MiB of the origin's quota while the page lives. The FS Worker turns
/// it on in WebKit where `createWritable` exists and the quota is small, before opening anything
///.
#[wasm_bindgen(js_name = setWritableCreate)]
pub fn set_writable_create(on: bool) {
    super::js::set_writable_create(on);
}

/// The metadata logs keep room after their records (WebKit: see `log_reserve`): the FS
/// Worker sets it in WebKit before opening anything.
#[wasm_bindgen(js_name = setLogReserve)]
pub fn set_log_reserve(on: bool) {
    super::js::set_log_reserve(on);
}

/// WebKit with a large quota (Safari, iOS): every OPFS file through a sync access handle,
/// snapshot chunks too (`createWritable` leaves a copy of each in the browser's temporary
/// directory), and a full `navigator.storage.estimate()` (which counts what WebKit granted such
/// handles) is no full origin. The FS Worker sets it in WebKit before opening anything, with
/// `setWritableCreate(false)`.
#[wasm_bindgen(js_name = setLargeQuota)]
pub fn set_large_quota(on: bool) {
    super::js::set_large_quota(on);
}

/// `[retries, ms waited]` of refused `createSyncAccessHandle` calls (data disk, snapshots) since
/// this Worker started: the FS Worker logs them with its init timings.
#[wasm_bindgen(js_name = syncHandleRetries)]
pub fn sync_handle_retries() -> Array {
    let (n, ms) = super::js::sync_handle_retries();
    Array::of2(&n.into(), &ms.into())
}

/// What of the origin's storage did not answer in time (WebKit's storage of a site left
/// inconsistent), `""` when everything did: the pod's volumes and workspace opened in memory then
/// (`ephemeral` `"stalled"`), and the FS Worker says so.
#[wasm_bindgen(js_name = storageStalled)]
pub fn storage_stalled() -> String {
    super::js::storage_stalled().unwrap_or_default()
}

/// Records that `what` of the origin's storage did not answer (the FS Worker saw a call pending
/// too long): what opens next (volumes, the workspace, a share) is in memory, at once.
#[wasm_bindgen(js_name = markStorageStalled)]
pub fn mark_storage_stalled(what: &str) {
    super::js::note_stalled(what);
}

/// How long a first call to the origin's storage (the OPFS probe, a volume's Web Lock) may take
/// before it counts as not responding, in ms (default 10000; init `storageTimeoutMs`).
#[wasm_bindgen(js_name = setStorageTimeoutMs)]
pub fn set_storage_timeout_ms(ms: u32) {
    super::js::set_storage_timeout_ms(ms);
}

/// The pod's two block devices for the FS Worker: `webpod-root` (lazy read-only base image)
/// and `webpod-data` (persistent writable disk), served from channel-mode block messages.
#[wasm_bindgen]
pub struct BlockVolumes {
    inner: Rc<BlkInner>,
    root_size: f64,
    data_size: f64,
    ephemeral: bool,
    data_fresh: bool,
    root_id: String,
    open_timings: String,
}

#[wasm_bindgen]
impl BlockVolumes {
    /// `dataBackend`: `"auto" | "opfs" | "idb" | "memory"`; `onConflict`: `"fail" | "ephemeral"`.
    /// `manifestUrl` defaults to `imageUrl + ".wpim"` when empty. `packedUrl`: the image's
    /// packed form, read instead of the blob when it is there (null: never). `chunkCache` false: the
    /// image's chunks in memory only (default true: in the origin's chunk cache).
    #[allow(clippy::too_many_arguments)]
    pub async fn open(
        pod_id: String,
        image_url: String,
        manifest_url: String,
        data_size: f64,
        data_backend: String,
        on_conflict: String,
        packed_url: Option<String>,
        chunk_cache: Option<bool>,
    ) -> Result<BlockVolumes, JsValue> {
        let pod = pod_id.clone();
        let mut spec = VolumeSpec::new(pod_id, image_url, data_size as u64);
        // (false: the image's chunks in memory only, not in the origin's cache)
        spec.chunk_cache = chunk_cache.unwrap_or(true);
        if !manifest_url.is_empty() {
            spec.manifest_url = manifest_url;
        }
        spec.packed_url = packed_url;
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
        let t = js_sys::Date::now();
        let data_fresh = v.data.is_blank().await.unwrap_or(false);
        let open_timings = format!("{}, blank {}", v.timings, (js_sys::Date::now() - t).round());
        let (root, data, lock) = v.into_parts();
        let root_id = root.manifest().id();
        let root_size = root.geometry().size_bytes() as f64;
        let data_size = data.geometry().size_bytes() as f64;
        let inner = BlkInner {
            pod,
            root: RefCell::new(Some(BlkServer::new(root, "webpod-root", 0))),
            data: RefCell::new(Some(BlkServer::new(
                Tracked::new(data, SNAPSHOT_CHUNK),
                "webpod-data",
                0,
            ))),
            data_base: RefCell::new(None),
            lock: RefCell::new(lock),
            fifo: Fifo::default(),
            engine_memory: RefCell::new(None),
        };
        Ok(BlockVolumes {
            inner: Rc::new(inner),
            root_size,
            data_size,
            ephemeral,
            data_fresh,
            root_id,
            open_timings,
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

    /// True when nothing was ever written to the data disk when it was opened: a new pod (a
    /// boot snapshot's data disk can be restored onto it without losing anything).
    #[wasm_bindgen(getter, js_name = dataFresh)]
    pub fn data_fresh(&self) -> bool {
        self.data_fresh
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

    /// The engine's memory (the `SharedArrayBuffer` its rings and guest RAM live in): enables
    /// indirect requests, whose data the FS Worker reads from and writes to it in place
    /// (`docs/design/blk-indirect.md`).
    #[wasm_bindgen(js_name = setEngineMemory)]
    pub fn set_engine_memory(&self, memory: JsValue) {
        *self.inner.engine_memory.borrow_mut() = Some(Uint8Array::new(&memory));
    }

    /// Handles a batch of block request messages for disk `serial`; resolves to the encoded
    /// completion messages, in request order.
    pub fn handle(&self, serial: String, msgs: Array) -> Promise {
        let inner = self.inner.clone();
        future_to_promise(async move {
            let _t = inner.fifo.ticket().await;
            let msgs: Vec<Vec<u8>> = msgs.iter().map(|m| Uint8Array::new(&m).to_vec()).collect();
            let refs: Vec<&[u8]> = msgs.iter().map(Vec::as_slice).collect();
            let mut mem = inner.engine_memory.borrow().clone().map(JsEngineMemory);
            let mem = mem.as_mut().map(|m| m as &mut dyn crate::EngineMemory);
            let completions = if serial == "webpod-root" {
                let mut srv = inner
                    .root
                    .borrow_mut()
                    .take()
                    .ok_or_else(|| JsValue::from_str("closed"))?;
                let c = srv.handle_batch_in(&refs, mem).await;
                *inner.root.borrow_mut() = Some(srv);
                c
            } else {
                let mut srv = inner
                    .data
                    .borrow_mut()
                    .take()
                    .ok_or_else(|| JsValue::from_str("closed"))?;
                let c = srv.handle_batch_in(&refs, mem).await;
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
    /// transferredBytes, packed, packFallback?, fetchRequests, cacheHits, memoryHits, cacheFailures,
    /// cacheFull, cacheEvictions, cacheEvicted, cacheEvictedBytes, cacheSkipped}` (queued behind
    /// running requests and prefetches). `fetchedBytes` counts image bytes, `transferredBytes` what
    /// came over the network (less when reading the packed image); `cacheFull` ... `cacheSkipped`:
    /// the ENOSPCs the chunk cache gave way for, its removals, the chunks and bytes they removed,
    /// and the chunks it did not keep meanwhile.
    #[wasm_bindgen(js_name = rootStats)]
    pub fn root_stats(&self) -> Promise {
        let inner = self.inner.clone();
        future_to_promise(async move {
            let _t = inner.fifo.ticket().await;
            let o = Object::new();
            if let Some(srv) = inner.root.borrow_mut().as_mut() {
                let s = srv.device().stats();
                let f = srv.device().fetcher();
                let _ = Reflect::set(
                    &o,
                    &"fetchedBytes".into(),
                    &JsValue::from(s.fetched_bytes as f64),
                );
                let _ = Reflect::set(
                    &o,
                    &"transferredBytes".into(),
                    &JsValue::from(f.transferred().unwrap_or(s.fetched_bytes) as f64),
                );
                let _ = Reflect::set(
                    &o,
                    &"packed".into(),
                    &JsValue::from(f.transferred().is_some()),
                );
                if let Some(why) = f.fallback() {
                    let _ = Reflect::set(&o, &"packFallback".into(), &JsValue::from_str(why));
                }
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
                let _ = Reflect::set(
                    &o,
                    &"cacheFailures".into(),
                    &JsValue::from(s.cache_failures as f64),
                );
            }
            // What the chunk cache gave up for the pods' files.
            let room = super::room::stats();
            for (k, v) in [
                ("cacheFull", f64::from(room.full)),
                ("cacheEvictions", f64::from(room.evictions)),
                ("cacheEvicted", f64::from(room.evicted)),
                ("cacheEvictedBytes", room.evicted_bytes as f64),
                ("cacheSkipped", f64::from(room.skipped)),
            ] {
                let _ = Reflect::set(&o, &k.into(), &JsValue::from(v));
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

    /// Manifest id of the root image (to match a prefetch list, and in snapshot bindings). Kept
    /// from `open`: the root's server is lent out while it serves a request (a prefetch too).
    /// Where `open` spent its time, ms per step (`"manifest 12, probe 3, lock 2, first 12, cache 1,
    /// data 30, blank 1"`; manifest, probe and lock run at once, first is their wall time): the FS
    /// Worker logs it with its init timings.
    #[wasm_bindgen(getter, js_name = openTimings)]
    pub fn open_timings(&self) -> String {
        self.open_timings.clone()
    }

    #[wasm_bindgen(getter, js_name = rootManifestId)]
    pub fn root_manifest_id(&self) -> String {
        self.root_id.clone()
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
            // The boot profile: the chunk cache keeps these when it gives way (an offline boot needs them).
            let m = srv.device().manifest();
            super::room::protect(
                idx.iter()
                    .filter(|&&i| i < m.chunk_count())
                    .map(|&i| *m.hash(i)),
            );
            let r = srv.device().prefetch(&idx).await;
            *inner.root.borrow_mut() = Some(srv);
            r.map(|_| JsValue::UNDEFINED)
                .map_err(|e| JsValue::from_str(&e.to_string()))
        })
    }

    /// Snapshots the data disk into the pod's snapshot store (`webpod-snapshots/<pod>`); resolves
    /// to the volume manifest bytes. Block requests wait meanwhile (crash-consistent). Only the
    /// chunks written since the previous snapshot or restore are reread.
    #[wasm_bindgen(js_name = snapshotData)]
    pub fn snapshot_data(&self) -> Promise {
        let inner = self.inner.clone();
        future_to_promise(async move {
            let _t = inner.fifo.ticket().await;
            let mut store = AnyBlobStore::open_snapshots(&inner.pod)
                .await
                .map_err(err_js)?;
            let mut srv = inner
                .data
                .borrow_mut()
                .take()
                .ok_or_else(|| JsValue::from_str("closed"))?;
            let dirty = srv.device().take_dirty();
            let base = inner.data_base.borrow_mut().take();
            let r = snapshot_volume(
                srv.device(),
                &mut store,
                SNAPSHOT_CHUNK,
                base.as_ref().map(|b| (b, &dirty)),
            )
            .await;
            *inner.data.borrow_mut() = Some(srv);
            let m = r.map_err(err_js)?;
            let bytes = m.encode();
            *inner.data_base.borrow_mut() = Some(m);
            Ok(Uint8Array::from(bytes.as_slice()).into())
        })
    }

    /// Flushes the data disk's writes to storage (the page is going away: `pagehide`), as a
    /// guest flush request does.
    pub fn flush(&self) -> Promise {
        let inner = self.inner.clone();
        future_to_promise(async move {
            let _t = inner.fifo.ticket().await;
            let srv = inner.data.borrow_mut().take();
            let Some(mut srv) = srv else {
                return Ok(JsValue::UNDEFINED);
            };
            let r = srv.device().flush().await;
            *inner.data.borrow_mut() = Some(srv);
            r.map(|_| JsValue::UNDEFINED).map_err(err_js)
        })
    }

    /// Replaces the data disk's contents by a snapshot (manifest bytes from `SnapshotStore`).
    /// Only before the engine attaches: the guest must not see the disk change under it.
    #[wasm_bindgen(js_name = restoreData)]
    pub fn restore_data(&self, manifest: Vec<u8>) -> Promise {
        let inner = self.inner.clone();
        future_to_promise(async move {
            let _t = inner.fifo.ticket().await;
            let m = Manifest::decode(&manifest).map_err(err_js)?;
            let mut store = AnyBlobStore::open_snapshots(&inner.pod)
                .await
                .map_err(err_js)?;
            let mut srv = inner
                .data
                .borrow_mut()
                .take()
                .ok_or_else(|| JsValue::from_str("closed"))?;
            let r = restore_volume(&m, &mut store, srv.device()).await;
            srv.device().take_dirty();
            *inner.data.borrow_mut() = Some(srv);
            r.map_err(err_js)?;
            *inner.data_base.borrow_mut() = Some(m);
            Ok(JsValue::UNDEFINED)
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
                let mut dev = srv.into_device().into_inner();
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

fn info_js(i: &SnapshotInfo) -> JsValue {
    let o = Object::new();
    let _ = Reflect::set(&o, &"name".into(), &i.name.as_str().into());
    let _ = Reflect::set(&o, &"created".into(), &JsValue::from(i.created_ms as f64));
    let vols = Object::new();
    for (k, v) in &i.volumes {
        let _ = Reflect::set(&vols, &k.as_str().into(), &v.as_str().into());
    }
    let _ = Reflect::set(&o, &"volumes".into(), &vols);
    let meta = Object::new();
    for (k, v) in &i.meta {
        let _ = Reflect::set(&meta, &k.as_str().into(), &v.as_str().into());
    }
    let _ = Reflect::set(&o, &"meta".into(), &meta);
    o.into()
}

/// A metadata value as the snapshot index stores it: printable ASCII, no spaces (each other
/// character becomes `+`), at most 256 bytes. Applied to what is saved and to what it is
/// compared with, so callers may pass e.g. a kernel command line as it is.
fn meta_value(v: &str) -> String {
    v.chars()
        .map(|c| if c.is_ascii_graphic() { c } else { '+' })
        .take(256)
        .collect()
}

fn string_map(o: &JsValue) -> Result<std::collections::BTreeMap<String, String>, JsValue> {
    let mut m = std::collections::BTreeMap::new();
    if o.is_object() {
        for k in js_sys::Object::keys(o.unchecked_ref::<js_sys::Object>()).iter() {
            let key = k.as_string().unwrap_or_default();
            let v = Reflect::get(o, &k)?
                .as_string()
                .ok_or_else(|| JsValue::from_str("metadata values must be strings"))?;
            m.insert(key, meta_value(&v));
        }
    }
    Ok(m)
}

/// The pod's snapshots (`webpod-snapshots/<pod>` in OPFS): named sets of volume manifests.
#[wasm_bindgen]
pub struct SnapshotStore {
    snaps: Rc<RefCell<Option<Snapshots<AnyBlobStore>>>>,
    fifo: Rc<Fifo>,
    /// RAM read ahead by `prefetchRam`, used by the next `restoreRam` of the same manifest.
    prefetched: Rc<RefCell<Option<LoadedRam>>>,
    /// RAM chunks `importBoot` downloaded but did not store yet (`persistRam`): writing them is
    /// most of an import's time, which the pod's resume waits for.
    unpersisted: Unpersisted,
    /// A RAM whose pack (`webpod_fs::snapshot`'s RAM packs) is worth writing, `packRam`'s: one
    /// `prefetchRam` read without one, or `importBoot` stored.
    pack_wanted: Rc<RefCell<Option<Manifest>>>,
    /// A boot snapshot whose RAM `importBoot` left for later (`lazy`): loaded into the running guest
    /// (`lazyRamPlan`, `lazyRamRead`, `lazyRamDecode`), or all at once before a full restore
    /// (`lazyRamImport`).
    lazy: Rc<RefCell<Option<LazyRam>>>,
}

/// Where a boot snapshot's RAM comes from when the resumed guest loads it as it runs (docs/design/snapshot.md,
/// "Lazy RAM restore"): its manifest, its blob and pack, and the pack's index once `lazyRamPlan` read it.
struct LazyRam {
    name: String,
    manifest: Manifest,
    url: String,
    pack_url: Option<String>,
    pack: Option<PackedFetcher<HttpRangeFetcher>>,
    /// The stored bytes of the pack's hot set (`boot.json`'s `ram.hot.packedBytes`): what a resume touches first,
    /// at the head of the pack's data.
    hot_bytes: u64,
}

type Unpersisted = Rc<RefCell<Vec<(crate::image::Hash, Rc<[u8]>)>>>;

/// Stores the chunks `importBoot` left in memory, before anything reads RAM chunks from `store`.
async fn drain<S: crate::snapshot::BlobStore>(
    pending: &Unpersisted,
    store: &mut S,
) -> crate::Result<()> {
    let chunks = std::mem::take(&mut *pending.borrow_mut());
    for (h, d) in &chunks {
        put_chunk(store, h, d).await?;
    }
    Ok(())
}

/// Lets the Worker's other tasks (guest I/O, messages) run.
async fn next_task() {
    sleep_ms(0).await;
}

/// Resolves after `ms` milliseconds (`setTimeout`; at once without it).
async fn sleep_ms(ms: u32) {
    let p = Promise::new(&mut |resolve, _| {
        let g = js_sys::global();
        match Reflect::get(&g, &"setTimeout".into()).map(JsCast::unchecked_into::<Function>) {
            Ok(f) => {
                let _ = f.call2(&g, &resolve, &JsValue::from(ms));
            }
            Err(_) => {
                let _ = resolve.call0(&JsValue::NULL);
            }
        }
    });
    let _ = JsFuture::from(p).await;
}

#[wasm_bindgen]
impl SnapshotStore {
    pub async fn open(pod_id: String) -> Result<SnapshotStore, JsValue> {
        let store = AnyBlobStore::open_snapshots(&pod_id)
            .await
            .map_err(err_js)?;
        Ok(Self::with_store(store))
    }

    /// An ephemeral pod's store: in memory (the volumes' snapshots and restores of `pod_id` use it
    /// too), its chunks in the origin's shared store when `shared`; nothing under
    /// `webpod-snapshots/<pod>`.
    #[wasm_bindgen(js_name = openEphemeral)]
    pub async fn open_ephemeral(pod_id: String, shared: bool) -> Result<SnapshotStore, JsValue> {
        let store = AnyBlobStore::open_ephemeral(&pod_id, shared)
            .await
            .map_err(err_js)?;
        Ok(Self::with_store(store))
    }
}

impl SnapshotStore {
    fn with_store(store: AnyBlobStore) -> SnapshotStore {
        SnapshotStore {
            snaps: Rc::new(RefCell::new(Some(Snapshots::new(store)))),
            fifo: Rc::new(Fifo::default()),
            prefetched: Rc::new(RefCell::new(None)),
            unpersisted: Rc::default(),
            pack_wanted: Rc::default(),
            lazy: Rc::default(),
        }
    }
}

/// `getValue`'s store key of `name` (one component of `[A-Za-z0-9._-]`), beside the store's manifests and chunks.
fn value_key(name: &str) -> Result<String, JsValue> {
    if name.is_empty()
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    {
        return Err(JsValue::from_str(&format!("bad value name {name:?}")));
    }
    Ok(format!("values/{name}"))
}

macro_rules! with_snaps {
    ($self:ident, |$s:ident| $body:expr) => {{
        let snaps = $self.snaps.clone();
        let fifo = $self.fifo.clone();
        future_to_promise(async move {
            let _t = fifo.ticket().await;
            let mut $s = snaps
                .borrow_mut()
                .take()
                .ok_or_else(|| JsValue::from_str("closed"))?;
            let r: Result<JsValue, JsValue> = $body.await;
            *snaps.borrow_mut() = Some($s);
            r
        })
    }};
}

#[wasm_bindgen]
impl SnapshotStore {
    /// `[{name, created, volumes: {name: manifestId}, meta}]`.
    pub fn list(&self) -> Promise {
        with_snaps!(self, |s| async {
            let all = s.list().await.map_err(err_js)?;
            let out = Array::new();
            for i in &all {
                out.push(&info_js(i));
            }
            Ok(out.into())
        })
    }

    /// Records snapshot `name` from volume manifests (`{data: Uint8Array, workspace: ...}`,
    /// as returned by `snapshotData()` / `WorkspaceFs.snapshot()`) and string metadata.
    pub fn save(&self, name: String, created_ms: f64, meta: JsValue, volumes: JsValue) -> Promise {
        with_snaps!(self, |s| async {
            let mut named = Vec::new();
            for k in js_sys::Object::keys(volumes.unchecked_ref::<js_sys::Object>()).iter() {
                let key = k.as_string().unwrap_or_default();
                let bytes = Uint8Array::new(&Reflect::get(&volumes, &k)?).to_vec();
                named.push((key, Manifest::decode(&bytes).map_err(err_js)?));
            }
            let info = SnapshotInfo {
                name,
                created_ms: created_ms as u64,
                volumes: Default::default(),
                meta: string_map(&meta)?,
            };
            let refs: Vec<(&str, &Manifest)> = named.iter().map(|(k, m)| (k.as_str(), m)).collect();
            let info = s.save(info, &refs).await.map_err(err_js)?;
            // The pod's chunks from before the origin's shared store go there now, with its next snapshot
            //.
            if let AnyBlobStore::Opfs(o) = s.store() {
                o.migrate().await.map_err(err_js)?;
            }
            Ok(info_js(&info))
        })
    }

    /// The manifest bytes of volume `volume` of snapshot `name`, for `restoreData` / `restore`.
    pub fn manifest(&self, name: String, volume: String) -> Promise {
        with_snaps!(self, |s| async {
            let info = s
                .get(&name)
                .await
                .map_err(err_js)?
                .ok_or_else(|| JsValue::from_str(&format!("no snapshot {name:?}")))?;
            match info.volumes.get(&volume) {
                Some(id) => Ok(Uint8Array::from(
                    s.manifest(id).await.map_err(err_js)?.encode().as_slice(),
                )
                .into()),
                None => Ok(JsValue::NULL),
            }
        })
    }

    /// Resolves to whether a snapshot was deleted (unreferenced chunks are freed).
    pub fn delete(&self, name: String) -> Promise {
        let unpersisted = self.unpersisted.clone();
        with_snaps!(self, |s| async {
            // Stored first, so the delete frees them too (else they would stay unreferenced).
            drain(&unpersisted, s.store()).await.map_err(err_js)?;
            Ok(JsValue::from_bool(s.delete(&name).await.map_err(err_js)?))
        })
    }

    /// Deletes the snapshot chunks shared by the origin's pods (OPFS `webpod-snapshot-chunks`) that
    /// no pod's snapshot references any more; resolves to `{ pods, kept, deleted, stopped }`, or
    /// `null` without OPFS (each pod's store keeps its chunks then). Call it holding the Web Lock
    /// `webpod:snapshot-chunks` exclusively: whatever stores chunks and then the snapshot that
    /// refers to them holds it shared. `gate`: called before each pod and each few chunks, its
    /// promise awaited (the FS Worker waits for its devices to be quiet); resolving to false stops
    /// the sweep (`stopped`).
    #[wasm_bindgen(js_name = gcShared)]
    pub fn gc_shared(gate: Option<Function>) -> Promise {
        future_to_promise(async move {
            if !super::probe_opfs_sync().await {
                return Ok(JsValue::NULL);
            }
            let g = super::gc_shared_chunks(async || {
                let Some(f) = &gate else { return true };
                match f.call0(&JsValue::NULL) {
                    Ok(v) => match v.dyn_into::<Promise>() {
                        Ok(p) => JsFuture::from(p)
                            .await
                            .map(|r| r.as_bool() != Some(false))
                            .unwrap_or(false),
                        Err(v) => v.as_bool() != Some(false),
                    },
                    Err(_) => false,
                }
            })
            .await
            .map_err(err_js)?;
            let o = Object::new();
            let _ = Reflect::set(&o, &"pods".into(), &JsValue::from(g.pods as f64));
            let _ = Reflect::set(&o, &"kept".into(), &JsValue::from(g.kept as f64));
            let _ = Reflect::set(&o, &"deleted".into(), &JsValue::from(g.deleted as f64));
            let _ = Reflect::set(&o, &"stopped".into(), &JsValue::from_bool(g.stopped));
            Ok(o.into())
        })
    }

    /// Forgets the RAM chunks `importBoot` kept unstored (its pod did not resume from them: a
    /// later import downloads what the store lacks).
    #[wasm_bindgen(js_name = discardUnpersisted)]
    pub fn discard_unpersisted(&self) {
        self.unpersisted.borrow_mut().clear();
    }

    /// Writes snapshot `name` as one tar file and resolves to it: a `File` in OPFS
    /// (`exports/<name>.tar` in the store), or an in-memory `Blob` with the IndexedDB store. Either
    /// can be posted to the page and downloaded.
    #[wasm_bindgen(js_name = exportFile)]
    pub fn export_file(&self, name: String) -> Promise {
        let unpersisted = self.unpersisted.clone();
        with_snaps!(self, |s| async {
            drain(&unpersisted, s.store()).await.map_err(err_js)?;
            match s.store() {
                AnyBlobStore::Opfs(o) => {
                    let exports = super::chunk_cache::make_subdir(o.pod.root(), "exports")
                        .await
                        .map_err(err_js)?;
                    let file_name = format!("{name}.tar");
                    let w = OpfsWriter::create(&exports, &file_name)
                        .await
                        .map_err(err_js)?;
                    let w = export_snapshot(&mut s, &name, w).await.map_err(err_js)?;
                    w.finish().map_err(err_js)?;
                    // Written above: gone only if something removed it meanwhile.
                    let fh = super::chunk_cache::file(&exports, &file_name, false)
                        .await
                        .and_then(|fh| super::chunk_cache::made(fh, &file_name))
                        .map_err(err_js)?;
                    super::js::await_promise(fh.get_file())
                        .await
                        .map_err(err_js)
                }
                // Without OPFS (and an ephemeral pod's) the export is built in memory.
                AnyBlobStore::Idb(_) | AnyBlobStore::Ephemeral(_) | AnyBlobStore::Memory(_) => {
                    let bytes = export_snapshot(&mut s, &name, Vec::new())
                        .await
                        .map_err(err_js)?;
                    let parts = Array::new();
                    parts.push(&Uint8Array::from(bytes.as_slice()));
                    Ok(web_sys::Blob::new_with_u8_array_sequence(&parts)?.into())
                }
            }
        })
    }

    /// Imports an exported snapshot from a `File`/`Blob` (worker only), optionally renamed.
    #[wasm_bindgen(js_name = importBlob)]
    pub fn import_blob(&self, blob: web_sys::Blob, rename: Option<String>) -> Promise {
        with_snaps!(self, |s| async {
            let r = BlobReader::new(blob).map_err(err_js)?;
            let info = import_snapshot(&mut s, r, rename.as_deref())
                .await
                .map_err(err_js)?;
            Ok(info_js(&info))
        })
    }
}

/// Guest RAM as a JS view (`new Uint8Array(engineMemory, ramOffset, ramSize)`, shared memory).
struct JsRam(Uint8Array);

impl RamSource for JsRam {
    fn read(&mut self, offset: u64, buf: &mut [u8]) -> crate::Result<()> {
        let end = offset + buf.len() as u64;
        if end > u64::from(self.0.length()) {
            return Err(crate::Error::Io("RAM read out of range".into()));
        }
        self.0.subarray(offset as u32, end as u32).copy_to(buf);
        Ok(())
    }
}

impl RamSink for JsRam {
    fn write(&mut self, offset: u64, data: &[u8]) -> crate::Result<()> {
        let end = offset + data.len() as u64;
        if end > u64::from(self.0.length()) {
            return Err(crate::Error::Io("RAM write out of range".into()));
        }
        self.0.subarray(offset as u32, end as u32).copy_from(data);
        Ok(())
    }
    fn zero(&mut self, offset: u64, len: u64) -> crate::Result<()> {
        self.0.fill(0, offset as u32, (offset + len) as u32);
        Ok(())
    }
}

#[wasm_bindgen]
impl SnapshotStore {
    /// Stores guest RAM (`ram`: a view of the engine's memory) and resolves to its manifest.
    /// Call with the guest stopped.
    #[wasm_bindgen(js_name = snapshotRam)]
    pub fn snapshot_ram_js(&self, ram: Uint8Array) -> Promise {
        with_snaps!(self, |s| async {
            let size = u64::from(ram.length()) / 4096 * 4096;
            let m = snapshot_ram(&mut JsRam(ram), size, s.store(), SNAPSHOT_CHUNK, None)
                .await
                .map_err(err_js)?;
            Ok(Uint8Array::from(m.encode().as_slice()).into())
        })
    }

    /// Writes a RAM snapshot (manifest bytes) into `ram`; `fresh`: the RAM is all zeros (a
    /// just-started engine), zero chunks are skipped. Resolves to the bytes written.
    /// Reads a RAM volume's chunks ahead (decompressed, in this Worker's memory) so that the
    /// next `restoreRam` of the same manifest only copies; resolves to the non-zero bytes held.
    #[wasm_bindgen(js_name = prefetchRam)]
    pub fn prefetch_ram(&self, manifest: Vec<u8>) -> Promise {
        let prefetched = self.prefetched.clone();
        let unpersisted = self.unpersisted.clone();
        let pack_wanted = self.pack_wanted.clone();
        with_snaps!(self, |s| async {
            let m = Manifest::decode(&manifest).map_err(err_js)?;
            // Already in memory (importBoot keeps the RAM it downloaded).
            if let Some(p) = prefetched.borrow().as_ref()
                && p.manifest().id() == m.id()
            {
                return Ok(JsValue::from(p.bytes() as f64));
            }
            drain(&unpersisted, s.store()).await.map_err(err_js)?;
            let loaded = LoadedRam::load(&m, s.store()).await.map_err(err_js)?;
            if !loaded.packed() {
                *pack_wanted.borrow_mut() = Some(m.clone());
            }
            let n = loaded.bytes();
            *prefetched.borrow_mut() = Some(loaded);
            Ok(JsValue::from(n as f64))
        })
    }

    /// Stores the RAM chunks `importBoot` kept in memory, a few at a time with the Worker's other
    /// tasks in between (call it once the pod has resumed). Anything that reads RAM chunks from
    /// the store stores them first anyway. `gate`: called before each few, the promise it returns
    /// awaited (the FS Worker waits for its devices to be quiet: an npm install's 9P requests
    /// first). `limit`: at most that many, the first ones kept (a lazy load's hot set first).
    /// Resolves to how many it stored.
    #[wasm_bindgen(js_name = persistRam)]
    pub fn persist_ram(&self, gate: Option<Function>, limit: Option<u32>) -> Promise {
        let (snaps, fifo, pending) = (
            self.snaps.clone(),
            self.fifo.clone(),
            self.unpersisted.clone(),
        );
        future_to_promise(async move {
            let mut stored = 0u32;
            loop {
                if limit.is_some_and(|l| stored >= l) {
                    return Ok(JsValue::from(stored));
                }
                if let Some(g) = &gate
                    && !pending.borrow().is_empty()
                    && let Ok(p) = g.call0(&JsValue::NULL)
                    && let Ok(p) = p.dyn_into::<Promise>()
                {
                    let _ = JsFuture::from(p).await;
                }
                {
                    // Taken and written under one ticket: another persistRam (or a drain) that
                    // finds nothing pending then knows it is all stored.
                    let _t = fifo.ticket().await;
                    let batch: Vec<_> = {
                        let mut p = pending.borrow_mut();
                        let left = limit.map_or(4, |l| (l - stored) as usize);
                        let n = p.len().min(4).min(left);
                        p.drain(..n).collect()
                    };
                    if batch.is_empty() {
                        return Ok(JsValue::from(stored));
                    }
                    stored += batch.len() as u32;
                    let mut s = snaps
                        .borrow_mut()
                        .take()
                        .ok_or_else(|| JsValue::from_str("closed"))?;
                    let mut r = Ok(());
                    for (h, d) in &batch {
                        r = put_chunk(s.store(), h, d).await;
                        if r.is_err() {
                            break;
                        }
                    }
                    *snaps.borrow_mut() = Some(s);
                    r.map_err(err_js)?;
                }
                next_task().await;
            }
        })
    }

    /// Whether the RAM `prefetchRam` holds (until `restoreRam` takes it) was read from its pack.
    #[wasm_bindgen(getter, js_name = prefetchedFromPack)]
    pub fn prefetched_from_pack(&self) -> bool {
        self.prefetched
            .borrow()
            .as_ref()
            .is_some_and(LoadedRam::packed)
    }

    /// Writes the pack of the RAM `prefetchRam` read chunk by chunk, or `importBoot` imported (after
    /// `persistRam`, which stores its chunks): one file of its chunks, which the next prefetch reads
    /// in one ([`AnyBlobStore`]'s `put_ram_pack`). `gate`: called first, the promise it returns
    /// awaited (as `persistRam`'s). Resolves to whether one was written (or was there); none when
    /// the store keeps none, a chunk is not stored or the origin has no room.
    #[wasm_bindgen(js_name = packRam)]
    pub fn pack_ram(&self, gate: Option<Function>) -> Promise {
        let (snaps, fifo, wanted) = (
            self.snaps.clone(),
            self.fifo.clone(),
            self.pack_wanted.clone(),
        );
        future_to_promise(async move {
            if wanted.borrow().is_none() {
                return Ok(JsValue::FALSE);
            }
            if let Some(g) = &gate
                && let Ok(p) = g.call0(&JsValue::NULL)
                && let Ok(p) = p.dyn_into::<Promise>()
            {
                let _ = JsFuture::from(p).await;
            }
            let _t = fifo.ticket().await;
            let Some(m) = wanted.borrow_mut().take() else {
                return Ok(JsValue::FALSE);
            };
            let mut s = snaps
                .borrow_mut()
                .take()
                .ok_or_else(|| JsValue::from_str("closed"))?;
            let r = crate::snapshot::BlobStore::put_ram_pack(s.store(), &m).await;
            *snaps.borrow_mut() = Some(s);
            Ok(JsValue::from(r.map_err(err_js)?))
        })
    }

    #[wasm_bindgen(js_name = restoreRam)]
    pub fn restore_ram_js(&self, manifest: Vec<u8>, ram: Uint8Array, fresh: bool) -> Promise {
        let prefetched = self.prefetched.clone();
        let unpersisted = self.unpersisted.clone();
        with_snaps!(self, |s| async {
            let m = Manifest::decode(&manifest).map_err(err_js)?;
            if m.image_size() > u64::from(ram.length()) {
                return Err(JsValue::from_str(
                    "snapshot RAM is larger than the guest RAM",
                ));
            }
            let ahead = prefetched.borrow_mut().take();
            let n = match ahead {
                Some(loaded) if *loaded.manifest() == m => {
                    loaded.fill(&mut JsRam(ram), fresh).map_err(err_js)?
                }
                _ => {
                    drain(&unpersisted, s.store()).await.map_err(err_js)?;
                    restore_ram(&m, s.store(), &mut JsRam(ram), fresh)
                        .await
                        .map_err(err_js)?
                }
            };
            Ok(JsValue::from(n as f64))
        })
    }

    /// Stores an opaque byte string (the engine's device state) as a volume; resolves to its
    /// manifest.
    #[wasm_bindgen(js_name = snapshotBytes)]
    pub fn snapshot_bytes(&self, data: Vec<u8>) -> Promise {
        with_snaps!(self, |s| async {
            let mut sink = ChunkSink::new(s.store(), SNAPSHOT_CHUNK);
            sink.write(&(data.len() as u64).to_le_bytes())
                .await
                .map_err(err_js)?;
            sink.write(&data).await.map_err(err_js)?;
            let m = sink.finish().await.map_err(err_js)?;
            Ok(Uint8Array::from(m.encode().as_slice()).into())
        })
    }

    /// The small value kept under `name` in this pod's store (`putValue`), `null` when there is none: the FS Worker's
    /// boot snapshot keys where the origin's OPFS cannot hold them (an IndexedDB store's pod: Safari's private
    /// browsing, WebKit's temporary profiles).
    #[wasm_bindgen(js_name = getValue)]
    pub fn get_value(&self, name: String) -> Promise {
        with_snaps!(self, |s| async {
            let key = value_key(&name)?;
            let v = crate::snapshot::BlobStore::get(s.store(), &key)
                .await
                .map_err(err_js)?;
            Ok(v.map_or(JsValue::NULL, |v| {
                JsValue::from_str(&String::from_utf8_lossy(&v))
            }))
        })
    }

    #[wasm_bindgen(js_name = putValue)]
    pub fn put_value(&self, name: String, value: String) -> Promise {
        with_snaps!(self, |s| async {
            let key = value_key(&name)?;
            crate::snapshot::BlobStore::put(s.store(), &key, value.as_bytes())
                .await
                .map_err(err_js)?;
            Ok(JsValue::UNDEFINED)
        })
    }

    #[wasm_bindgen(js_name = deleteValue)]
    pub fn delete_value(&self, name: String) -> Promise {
        with_snaps!(self, |s| async {
            let key = value_key(&name)?;
            crate::snapshot::BlobStore::delete(s.store(), &key)
                .await
                .map_err(err_js)?;
            Ok(JsValue::UNDEFINED)
        })
    }

    /// Reads back bytes stored with `snapshotBytes`.
    #[wasm_bindgen(js_name = readBytes)]
    pub fn read_bytes(&self, manifest: Vec<u8>) -> Promise {
        with_snaps!(self, |s| async {
            let m = Manifest::decode(&manifest).map_err(err_js)?;
            let mut src = ChunkSource::new(s.store(), m);
            let len = src.read_u64().await.map_err(err_js)? as usize;
            let mut data = vec![0u8; len];
            src.read_exact(&mut data).await.map_err(err_js)?;
            Ok(Uint8Array::from(data.as_slice()).into())
        })
    }

    /// Mismatching binding keys between snapshot `name` and the machine described by
    /// `current` (`{engine, machine, cpus, ram, devices, kernel, cmdline, image}`); empty means
    /// the snapshot can resume on it.
    #[wasm_bindgen(js_name = checkBinding)]
    pub fn check_binding_js(&self, name: String, current: JsValue) -> Promise {
        with_snaps!(self, |s| async {
            let info = s
                .get(&name)
                .await
                .map_err(err_js)?
                .ok_or_else(|| JsValue::from_str(&format!("no snapshot {name:?}")))?;
            let out = Array::new();
            for m in check_binding(&info.meta, &string_map(&current)?) {
                out.push(&m.into());
            }
            Ok(out.into())
        })
    }
}

fn json_str(v: &JsValue, path: &[&str]) -> Option<String> {
    let mut cur = v.clone();
    for k in path {
        cur = Reflect::get(&cur, &(*k).into()).ok()?;
    }
    cur.as_string()
        .or_else(|| cur.as_f64().map(|n| n.to_string()))
}

/// A published volume's pack ranges: at most this many bytes, 4 at a time. On a slow network a
/// range takes a while (1 MiB at 0.45 MB/s, shared by 4: 9 s), and what an import cut short stored
/// is the ranges it had.
const IMPORT_RANGE: usize = 1 << 20;

/// A boot snapshot's import that has taken this long (ms) stores its RAM as it arrives.
const SLOW_IMPORT_MS: f64 = 5000.0;

/// Imports one published volume (`url`, a `webpod-build` output) into `store`: through its pack
/// when there is a usable one (the missing chunks in a few coalesced ranges, 4 at a time), else
/// from the raw blob. `on_chunk` sees the chunks a pack delivered (and whether they were stored),
/// which are stored too when `persist()`, asked for each range, says so. Returns the bytes
/// downloaded.
async fn import_published<S: crate::snapshot::BlobStore>(
    url: &str,
    packed: Option<&str>,
    m: &Manifest,
    store: &mut S,
    persist: impl FnMut() -> bool,
    mut on_chunk: impl FnMut(usize, Vec<u8>, bool),
) -> crate::Result<u64> {
    if let Some(pu) = packed {
        let mut pf = PackedFetcher::new(HttpRangeFetcher::new(pu), m);
        let fetcher = || HttpRangeFetcher::new(pu);
        match import_packed(
            &mut pf,
            fetcher,
            m,
            store,
            IMPORT_RANGE,
            4,
            persist,
            &mut on_chunk,
        )
        .await
        {
            Ok(n) => return Ok(pf.transferred() + n),
            Err(e) if pf.loaded() => return Err(e),
            Err(_) => {} // no usable pack: the raw blob
        }
    }
    import_volume(&mut HttpRangeFetcher::new(url), m, store, 4 << 20).await
}

/// A published boot snapshot's volume `vol` (`boot.json` `hdr`): its URL, its pack's, and its
/// manifest, checked against `boot.json`.
async fn published_volume(
    base_url: &str,
    hdr: &JsValue,
    vol: &str,
) -> Result<(String, Option<String>, Manifest), JsValue> {
    let file = json_str(hdr, &[vol, "file"])
        .ok_or_else(|| JsValue::from_str(&format!("boot.json: no {vol}")))?;
    let url = format!("{base_url}{file}");
    let m = Manifest::decode(
        &super::fetch_bytes(&format!("{url}.wpim"))
            .await
            .map_err(err_js)?,
    )
    .map_err(err_js)?;
    if json_str(hdr, &[vol, "manifest"]).as_deref() != Some(m.id().as_str()) {
        return Err(JsValue::from_str(&format!(
            "{url}.wpim does not match boot.json"
        )));
    }
    let packed = json_str(hdr, &[vol, "packed"]).map(|f| format!("{base_url}{f}"));
    Ok((url, packed, m))
}

/// Both futures at once.
async fn join2<A: Future, B: Future>(a: A, b: B) -> (A::Output, B::Output) {
    let (mut a, mut b) = (std::pin::pin!(a), std::pin::pin!(b));
    let (mut ra, mut rb) = (None, None);
    std::future::poll_fn(|cx| {
        if ra.is_none()
            && let Poll::Ready(v) = a.as_mut().poll(cx)
        {
            ra = Some(v);
        }
        if rb.is_none()
            && let Poll::Ready(v) = b.as_mut().poll(cx)
        {
            rb = Some(v);
        }
        if ra.is_some() && rb.is_some() {
            Poll::Ready(())
        } else {
            Poll::Pending
        }
    })
    .await;
    (ra.expect("ready"), rb.expect("ready"))
}

#[wasm_bindgen]
impl SnapshotStore {
    /// Imports a published boot snapshot (`webpod-build snapshot` output under `base_url`,
    /// ending in `/`) as snapshot `name`: downloads the RAM and data disk chunks this store lacks
    /// over range requests and the device state, verifies everything, and records the binding
    /// metadata. Resolves to `{ info, fetchedBytes, lazy }`; a second import of the same snapshot
    /// downloads nothing but `boot.json` and the manifests. With `lazy`, for a snapshot whose pack
    /// is in the order a resume touches its RAM (`boot.json` `ram.hot`), its RAM's chunks are left
    /// for the guest to load as it runs (`lazy: true` then; `lazyRamPlan` on). `background`: an
    /// import for a later boot, no restore after it: every range is stored as it arrives, nothing of
    /// the RAM is kept in memory for prefetch-memory, and the RAM chunks the store had are read back
    /// (a corrupt one is downloaded again).
    #[wasm_bindgen(js_name = importBoot)]
    pub fn import_boot(
        &self,
        base_url: String,
        name: String,
        lazy: bool,
        background: Option<bool>,
    ) -> Promise {
        let background = background.unwrap_or(false);
        let prefetched = self.prefetched.clone();
        let unpersisted = self.unpersisted.clone();
        let pack_wanted = self.pack_wanted.clone();
        let lazy_ram = self.lazy.clone();
        with_snaps!(self, |s| async {
            drain(&unpersisted, s.store()).await.map_err(err_js)?;
            let hdr = super::fetch_bytes(&format!("{base_url}boot.json"))
                .await
                .map_err(err_js)?;
            let hdr = js_sys::JSON::parse(&String::from_utf8_lossy(&hdr))?;
            let mut meta = std::collections::BTreeMap::new();
            for k in crate::snapshot::BINDING_KEYS {
                if let Some(v) = json_str(&hdr, &["binding", k]) {
                    meta.insert(k.to_string(), meta_value(&v));
                }
            }
            meta.insert("kind".into(), "boot".into());
            // The RAM is restored next: what was downloaded (verified) stays in memory for
            // prefetch-memory, and is stored after the resume (persistRam). But once the import has
            // taken SLOW_IMPORT_MS (a slow network: the writes wait for nothing then), each range is
            // stored as it arrives, so that an import cut short (the page closed, a stalled
            // download) leaves it to the next one.
            let (url, packed, ram_m) = published_volume(&base_url, &hdr, "ram").await?;
            // Lazily: none of the RAM now, the guest loads it as it runs (lazyRamPlan); only from a pack
            // in the order a resume touches it (webpod-build's `ram.hot`), whose head is what it needs first.
            let hot = json_str(&hdr, &["ram", "hot", "chunks"])
                .and_then(|v| v.parse::<f64>().ok())
                .unwrap_or(0.0);
            let hot_bytes = json_str(&hdr, &["ram", "hot", "packedBytes"])
                .and_then(|v| v.parse::<f64>().ok())
                .unwrap_or(0.0) as u64;
            let defer = lazy && !background && hot > 0.0 && packed.is_some();
            *lazy_ram.borrow_mut() = None;
            let mut known = HashMap::new();
            let mut kept = HashSet::new();
            let t0 = js_sys::Date::now();
            let mut fetched = if defer {
                0
            } else {
                import_published(
                    &url,
                    packed.as_deref(),
                    &ram_m,
                    s.store(),
                    || background || js_sys::Date::now() - t0 >= SLOW_IMPORT_MS,
                    |i, d, stored| {
                        let h = *ram_m.hash(i);
                        if stored {
                            kept.insert(h);
                        }
                        if !(background && stored) {
                            known.insert(h, Rc::<[u8]>::from(d));
                        }
                    },
                )
                .await
                .map_err(err_js)?
            };
            // What the store had (another pod of the origin imported it) is read back while
            // the data disk and the device state are imported (in the background: after them).
            let mut reader = s.store().clone();
            let ram = async {
                if defer || background {
                    return Ok(None);
                }
                LoadedRam::assemble(&ram_m, &known, &mut reader)
                    .await
                    .map(Some)
            };
            let rest = async {
                let (url, packed, m) = published_volume(&base_url, &hdr, "data").await?;
                let mut fresh = HashSet::new();
                let mut n = import_published(
                    &url,
                    packed.as_deref(),
                    &m,
                    s.store(),
                    || true,
                    |i, _, _| {
                        fresh.insert(*m.hash(i));
                    },
                )
                .await
                .map_err(err_js)?;
                // What the store had is read back: a chunk cut short (writes are not atomic without
                // createWritable, iOS 18) is downloaded again.
                if discard_corrupt(&m, s.store(), &fresh)
                    .await
                    .map_err(err_js)?
                    > 0
                {
                    n += import_published(
                        &url,
                        packed.as_deref(),
                        &m,
                        s.store(),
                        || true,
                        |_, _, _| {},
                    )
                    .await
                    .map_err(err_js)?;
                }
                let dev_file = json_str(&hdr, &["devstate", "file"])
                    .ok_or_else(|| JsValue::from_str("boot.json: no devstate"))?;
                let dev = super::fetch_bytes(&format!("{base_url}{dev_file}"))
                    .await
                    .map_err(err_js)?;
                let want = json_str(&hdr, &["devstate", "sha256"]).unwrap_or_default();
                let got: String = sha2::Sha256::digest(&dev)
                    .iter()
                    .map(|b| format!("{b:02x}"))
                    .collect();
                if got != want {
                    return Err(JsValue::from_str("devstate.bin does not match boot.json"));
                }
                let mut sink = ChunkSink::new(s.store(), SNAPSHOT_CHUNK);
                sink.write(&(dev.len() as u64).to_le_bytes())
                    .await
                    .map_err(err_js)?;
                sink.write(&dev).await.map_err(err_js)?;
                let dev_m = sink.finish().await.map_err(err_js)?;
                Ok((n + dev.len() as u64, m, dev_m))
            };
            let (loaded, rest) = join2(ram, rest).await;
            let (n, data_m, dev_m) = rest?;
            fetched += n;
            let loaded = match loaded {
                Ok(Some(l)) => Some(l),
                // In the background: what the store had is read back now (a corrupt chunk downloaded again).
                Ok(None) if background => {
                    if discard_corrupt(&ram_m, s.store(), &kept)
                        .await
                        .map_err(err_js)?
                        > 0
                    {
                        fetched += import_published(
                            &url,
                            packed.as_deref(),
                            &ram_m,
                            s.store(),
                            || true,
                            |_, _, _| {},
                        )
                        .await
                        .map_err(err_js)?;
                    }
                    None
                }
                Ok(None) => None,
                // Chunks the store had were corrupt (discarded as they were read): downloaded now,
                // the ones just downloaded stored first.
                Err(_) => {
                    for (h, d) in &known {
                        put_chunk(s.store(), h, d).await.map_err(err_js)?;
                        kept.insert(*h);
                    }
                    fetched += import_published(
                        &url,
                        packed.as_deref(),
                        &ram_m,
                        s.store(),
                        || false,
                        |i, d, _| {
                            known.insert(*ram_m.hash(i), Rc::<[u8]>::from(d));
                        },
                    )
                    .await
                    .map_err(err_js)?;
                    Some(
                        LoadedRam::assemble(&ram_m, &known, s.store())
                            .await
                            .map_err(err_js)?,
                    )
                }
            };
            match loaded {
                Some(loaded) => {
                    *prefetched.borrow_mut() = Some(loaded);
                    unpersisted
                        .borrow_mut()
                        .extend(known.into_iter().filter(|(h, _)| !kept.contains(h)));
                    // (once persistRam stored its chunks: the next warm boot reads it in one)
                    *pack_wanted.borrow_mut() = Some(ram_m.clone());
                }
                // Stored whole, no restore after it: its pack once the FS Worker asks (packRam).
                None if background => {
                    *prefetched.borrow_mut() = None;
                    *pack_wanted.borrow_mut() = Some(ram_m.clone());
                }
                None => {
                    *lazy_ram.borrow_mut() = Some(LazyRam {
                        name: name.clone(),
                        manifest: ram_m.clone(),
                        url: url.clone(),
                        pack_url: packed.clone(),
                        pack: None,
                        hot_bytes,
                    });
                }
            }
            let vols = [("ram", ram_m), ("data", data_m), ("devstate", dev_m)];
            let info = SnapshotInfo {
                name,
                created_ms: js_sys::Date::now() as u64,
                volumes: Default::default(),
                meta,
            };
            let refs: Vec<(&str, &Manifest)> = vols.iter().map(|(k, m)| (*k, m)).collect();
            let info = s.save(info, &refs).await.map_err(err_js)?;
            let o = Object::new();
            let _ = Reflect::set(&o, &"info".into(), &info_js(&info));
            let _ = Reflect::set(&o, &"fetchedBytes".into(), &JsValue::from(fetched as f64));
            let _ = Reflect::set(&o, &"lazy".into(), &JsValue::from(defer));
            Ok(o.into())
        })
    }
}

/// Lazy RAM restore (docs/design/snapshot.md): the FS Worker loads a boot snapshot's RAM into the running guest,
/// chunk by chunk, with these (worker.js `restoreMemoryLazy`).
#[wasm_bindgen]
impl SnapshotStore {
    /// Whether `importBoot` left snapshot `name`'s RAM for later (`lazy`).
    #[wasm_bindgen(js_name = lazyRamPending)]
    pub fn lazy_ram_pending(&self, name: String) -> bool {
        self.lazy.borrow().as_ref().is_some_and(|l| l.name == name)
    }

    /// What loading `name`'s RAM takes: `{ chunkSize, chunks, url, zero, local, order, offsets, lens, copies }`.
    /// `zero`: the zero chunks (the guest's memory is zero there already); `local`: the first index of each distinct
    /// chunk the store has (`lazyRamRead`); `order`: the first index of each of the others, in the pack's order (what a
    /// resume touches first), stored at `offsets` in the pack (`url`), `lens` bytes (`lazyRamDecode` takes any run of
    /// them back to back); `copies`: `[first, Uint32Array]` pairs, the other indices of a chunk that repeats; `hotEnd`:
    /// where the pack's hot set ends (the chunks at offsets below it are what a resume touches first). Loads the
    /// pack's index.
    #[wasm_bindgen(js_name = lazyRamPlan)]
    pub fn lazy_ram_plan(&self, name: String) -> Promise {
        let lazy = self.lazy.clone();
        with_snaps!(self, |s| async {
            let (m, pack_url, hot_bytes) = {
                let l = lazy.borrow();
                let l = l
                    .as_ref()
                    .filter(|l| l.name == name)
                    .ok_or_else(|| JsValue::from_str(&format!("no lazy RAM for {name}")))?;
                (l.manifest.clone(), l.pack_url.clone(), l.hot_bytes)
            };
            let pack_url = pack_url.ok_or_else(|| JsValue::from_str("lazy RAM without a pack"))?;
            let missing = crate::snapshot::missing_chunks(&m, s.store())
                .await
                .map_err(err_js)?;
            let mut zero = Vec::new();
            let mut firsts: HashMap<crate::image::Hash, u32> = HashMap::new();
            let mut copies: std::collections::BTreeMap<u32, Vec<u32>> = Default::default();
            for i in 0..m.chunk_count() {
                let h = *m.hash(i);
                if h == crate::image::ZERO_HASH {
                    zero.push(i as u32);
                } else if let Some(&f) = firsts.get(&h) {
                    copies.entry(f).or_default().push(i as u32);
                } else {
                    firsts.insert(h, i as u32);
                }
            }
            let absent: HashSet<u32> = missing.iter().map(|&i| i as u32).collect();
            let mut local: Vec<u32> = firsts
                .values()
                .copied()
                .filter(|f| !absent.contains(f))
                .collect();
            local.sort_unstable();
            let mut pf = PackedFetcher::new(HttpRangeFetcher::new(&pack_url), &m);
            let (mut order, mut offsets, mut lens) = (Vec::new(), Vec::new(), Vec::new());
            if !missing.is_empty() {
                pf.load().await.map_err(err_js)?;
                // (a span per chunk: max 0; in the pack's order, a chunk that repeats once)
                for sp in pf.spans(&missing, 0).map_err(err_js)? {
                    order.push(sp.chunks[0] as u32);
                    offsets.push(sp.offset as f64);
                    lens.push(sp.len as u32);
                }
            }
            if let Some(l) = lazy.borrow_mut().as_mut().filter(|l| l.name == name) {
                l.pack = Some(pf);
            }
            let o = Object::new();
            let _ = Reflect::set(&o, &"chunkSize".into(), &JsValue::from(m.chunk_size()));
            let _ = Reflect::set(&o, &"chunks".into(), &JsValue::from(m.chunk_count() as u32));
            let _ = Reflect::set(&o, &"url".into(), &JsValue::from_str(&pack_url));
            let _ = Reflect::set(&o, &"zero".into(), &js_sys::Uint32Array::from(&zero[..]));
            let _ = Reflect::set(&o, &"local".into(), &js_sys::Uint32Array::from(&local[..]));
            let _ = Reflect::set(&o, &"order".into(), &js_sys::Uint32Array::from(&order[..]));
            let _ = Reflect::set(
                &o,
                &"offsets".into(),
                &js_sys::Float64Array::from(&offsets[..]),
            );
            let _ = Reflect::set(&o, &"lens".into(), &js_sys::Uint32Array::from(&lens[..]));
            // (the hot set's end in the pack: its data starts after the index)
            let hot_end = crate::image::pack_index_len(m.chunk_count()) as u64 + hot_bytes;
            let _ = Reflect::set(&o, &"hotEnd".into(), &JsValue::from(hot_end as f64));
            let c = Array::new();
            for (f, others) in &copies {
                let pair = Array::new();
                pair.push(&JsValue::from(*f));
                pair.push(&js_sys::Uint32Array::from(&others[..]));
                c.push(&pair);
            }
            let _ = Reflect::set(&o, &"copies".into(), &c);
            Ok(o.into())
        })
    }

    /// The chunks `firsts` (first indices) of `name`'s RAM that the store has, each verified.
    #[wasm_bindgen(js_name = lazyRamRead)]
    pub fn lazy_ram_read(&self, name: String, firsts: Vec<u32>) -> Promise {
        let lazy = self.lazy.clone();
        with_snaps!(self, |s| async {
            let m = lazy
                .borrow()
                .as_ref()
                .filter(|l| l.name == name)
                .map(|l| l.manifest.clone())
                .ok_or_else(|| JsValue::from_str(&format!("no lazy RAM for {name}")))?;
            let want: Vec<_> = firsts
                .iter()
                .map(|&i| (*m.hash(i as usize), m.chunk_len(i as usize)))
                .collect();
            let got = crate::snapshot::get_chunks(s.store(), &want)
                .await
                .map_err(err_js)?;
            let out = Array::new();
            for (k, d) in got.into_iter().enumerate() {
                let d = d.ok_or_else(|| {
                    JsValue::from_str(&format!("RAM chunk {} is not in the store", firsts[k]))
                })?;
                out.push(&Uint8Array::from(&d[..]));
            }
            Ok(out.into())
        })
    }

    /// The chunks `firsts` (`lazyRamPlan`'s `order`) in `bytes`, the pack's from `span_offset` on, each verified
    /// against the manifest, kept for `persistRam`.
    #[wasm_bindgen(js_name = lazyRamDecode)]
    pub fn lazy_ram_decode(
        &self,
        name: String,
        span_offset: f64,
        bytes: Uint8Array,
        firsts: Vec<u32>,
    ) -> Result<Array, JsValue> {
        let l = self.lazy.borrow();
        let l = l
            .as_ref()
            .filter(|l| l.name == name)
            .ok_or_else(|| JsValue::from_str(&format!("no lazy RAM for {name}")))?;
        let pack = l
            .pack
            .as_ref()
            .ok_or_else(|| JsValue::from_str("lazyRamDecode before lazyRamPlan"))?;
        let data = bytes.to_vec();
        let out = Array::new();
        for &i in &firsts {
            let i = i as usize;
            let chunk = pack.decode(i, span_offset as u64, &data).map_err(err_js)?;
            let h = *l.manifest.hash(i);
            if crate::image::hash_chunk(&chunk) != h {
                return Err(JsValue::from_str(&format!("RAM chunk {i}: hash mismatch")));
            }
            out.push(&Uint8Array::from(&chunk[..]));
            self.unpersisted.borrow_mut().push((h, Rc::from(chunk)));
        }
        Ok(out)
    }

    /// `name`'s RAM is all in the guest: its chunks are `persistRam`'s to store, its pack `packRam`'s to write.
    #[wasm_bindgen(js_name = lazyRamDone)]
    pub fn lazy_ram_done(&self, name: String) {
        let mut l = self.lazy.borrow_mut();
        if let Some(done) = l.take_if(|l| l.name == name) {
            *self.pack_wanted.borrow_mut() = Some(done.manifest);
        }
    }

    /// `name`'s RAM imported now, all of it, for a full restore (an engine or a host that does not load it lazily):
    /// as `importBoot` imports it otherwise. Resolves to the bytes downloaded.
    #[wasm_bindgen(js_name = lazyRamImport)]
    pub fn lazy_ram_import(&self, name: String) -> Promise {
        let lazy = self.lazy.clone();
        let prefetched = self.prefetched.clone();
        let unpersisted = self.unpersisted.clone();
        let pack_wanted = self.pack_wanted.clone();
        with_snaps!(self, |s| async {
            let Some(l) = lazy.borrow_mut().take_if(|l| l.name == name) else {
                return Ok(JsValue::from(0));
            };
            // (what came in for a lazy restore meanwhile is not downloaded again)
            drain(&unpersisted, s.store()).await.map_err(err_js)?;
            let mut known = HashMap::new();
            let mut kept = HashSet::new();
            let t0 = js_sys::Date::now();
            let fetched = import_published(
                &l.url,
                l.pack_url.as_deref(),
                &l.manifest,
                s.store(),
                || js_sys::Date::now() - t0 >= SLOW_IMPORT_MS,
                |i, d, stored| {
                    let h = *l.manifest.hash(i);
                    if stored {
                        kept.insert(h);
                    }
                    known.insert(h, Rc::<[u8]>::from(d));
                },
            )
            .await
            .map_err(err_js)?;
            let loaded = LoadedRam::assemble(&l.manifest, &known, s.store())
                .await
                .map_err(err_js)?;
            *prefetched.borrow_mut() = Some(loaded);
            unpersisted
                .borrow_mut()
                .extend(known.into_iter().filter(|(h, _)| !kept.contains(h)));
            *pack_wanted.borrow_mut() = Some(l.manifest.clone());
            Ok(JsValue::from(fetched as f64))
        })
    }
}
