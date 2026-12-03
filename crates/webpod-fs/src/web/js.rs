use std::cell::{Cell, RefCell};
use std::future::Future;
use std::pin::pin;
use std::task::Poll;

use js_sys::{Function, Promise, Reflect};
use wasm_bindgen::{JsCast, JsValue};
use wasm_bindgen_futures::JsFuture;
use web_sys::{
    FileSystemFileHandle, FileSystemSyncAccessHandle, IdbFactory, IdbRequest, IdbTransaction,
    StorageManager,
};

use crate::error::Error;

/// A JS exception as an [`Error`]: `"<name>: <message>"`, `QuotaExceededError` as
/// [`Error::NoSpace`].
pub(crate) fn js_err(v: JsValue) -> Error {
    let named = |name: String, message: String| {
        let m = format!("{name}: {message}");
        if name == "QuotaExceededError" {
            Error::NoSpace(m)
        } else {
            Error::Io(m)
        }
    };
    if let Some(e) = v.dyn_ref::<js_sys::Error>() {
        return named(String::from(e.name()), String::from(e.message()));
    }
    if let Some(e) = v.dyn_ref::<web_sys::DomException>() {
        return named(e.name(), e.message());
    }
    Error::Io(v.as_string().unwrap_or_else(|| format!("{v:?}")))
}

/// `f`'s output, or `None` when `ms` pass first (`f` is dropped then: what it awaited may still settle later).
pub(crate) async fn within<F: Future>(ms: u32, f: F) -> Option<F::Output> {
    let (mut f, mut timer) = (pin!(f), pin!(sleep_ms(ms)));
    std::future::poll_fn(|cx| {
        if let Poll::Ready(v) = f.as_mut().poll(cx) {
            return Poll::Ready(Some(v));
        }
        match timer.as_mut().poll(cx) {
            Poll::Ready(()) => Poll::Ready(None),
            Poll::Pending => Poll::Pending,
        }
    })
    .await
}

thread_local! {
    /// How long the origin's storage may take to answer a first call (an OPFS probe, a Web Lock
    /// request that does not wait) before it counts as not responding, in ms: WebKit's storage of
    /// a site left inconsistent (its website data deleted in part) never answers. iOS's
    /// probe takes up to about 0.5 s.
    static TIMEOUT_MS: Cell<u32> = const { Cell::new(10_000) };
    /// What of the origin's storage did not answer in time, the first one.
    static STALLED: RefCell<Option<String>> = const { RefCell::new(None) };
}

/// See [`TIMEOUT_MS`].
pub(crate) fn storage_timeout_ms() -> u32 {
    TIMEOUT_MS.with(Cell::get)
}

/// `ms` as seconds, for messages: "10 s", "0.5 s".
pub(crate) fn seconds(ms: u32) -> String {
    match ms % 1000 {
        0 => format!("{} s", ms / 1000),
        _ => format!("{:.1} s", f64::from(ms) / 1000.0),
    }
}

/// Sets [`storage_timeout_ms`] (at least 1 ms).
pub fn set_storage_timeout_ms(ms: u32) {
    TIMEOUT_MS.with(|t| t.set(ms.max(1)));
}

/// Records that `what` of the origin's storage did not answer (the first such record stays): the
/// later probes fail at once, and what opens next is in memory.
pub fn note_stalled(what: &str) {
    STALLED.with(|s| {
        s.borrow_mut().get_or_insert_with(|| what.to_string());
    });
}

/// What of the origin's storage did not answer in time, if anything did not: the pod's volumes
/// and workspace are then in memory (`Ephemeral::Stalled`).
pub fn storage_stalled() -> Option<String> {
    STALLED.with(|s| s.borrow().clone())
}

/// Resolves after `ms` (a macrotask even for 0, so that queued requests go first).
pub(crate) async fn sleep_ms(ms: u32) {
    let p = Promise::new(&mut |res, _| {
        if let Some(f) = Reflect::get(&js_sys::global(), &"setTimeout".into())
            .ok()
            .and_then(|f| f.dyn_into::<Function>().ok())
        {
            let _ = f.call2(&JsValue::NULL, &res, &JsValue::from(ms));
        } else {
            let _ = res.call0(&JsValue::NULL);
        }
    });
    let _ = JsFuture::from(p).await;
}

/// Room left in the origin below which an OPFS failure counts as a full origin (ENOSPC). WebKit
/// reserves 1 MiB of quota for each file written through a sync access handle and, without room
/// for it, refuses `createSyncAccessHandle` with `InvalidStateError`, not `QuotaExceededError`.
const FULL_MARGIN: u64 = 2 << 20;

/// Whether the origin's storage is (nearly) full, by `navigator.storage.estimate()`; false when
/// it cannot tell.
pub(crate) async fn origin_full() -> bool {
    match super::storage::storage_estimate().await {
        Ok((usage, quota)) => quota > 0 && usage.saturating_add(FULL_MARGIN) >= quota,
        Err(_) => false,
    }
}

/// `e`, as ENOSPC when the origin is full: WebKit's full origin fails OPFS calls with other names
/// than `QuotaExceededError`.
pub(crate) async fn no_space_if_full(e: Error) -> Error {
    match e {
        Error::Io(m) if origin_full().await => {
            Error::NoSpace(format!("{m} (the origin's storage is full)"))
        }
        e => e,
    }
}

/// Waits before the retries of a refused `createSyncAccessHandle` (ms).
const SYNC_HANDLE_RETRIES: [u32; 4] = [20, 100, 500, 1000];

thread_local! {
    /// Retries of [`sync_access_handle`] so far, and the milliseconds they waited (the FS Worker
    /// logs them with its init timings).
    static RETRIED: std::cell::Cell<(u32, u32)> = const { std::cell::Cell::new((0, 0)) };
}

/// `(retries, ms waited)` of [`sync_access_handle`] since the Worker started.
pub(crate) fn sync_handle_retries() -> (u32, u32) {
    RETRIED.with(|r| r.get())
}

/// `fh.createSyncAccessHandle()`, retried after 20, 100, 500 and 1000 ms when it fails: Safari
/// refuses it now and then on a fresh origin or under load ("I/O error") and grants
/// it a moment later. A full origin (ENOSPC) is not retried.
pub(crate) async fn sync_access_handle(
    fh: &FileSystemFileHandle,
) -> Result<FileSystemSyncAccessHandle, Error> {
    let mut waits = SYNC_HANDLE_RETRIES.iter();
    loop {
        match await_promise(fh.create_sync_access_handle()).await {
            Ok(h) => return Ok(h.unchecked_into()),
            Err(e) => {
                // WebKit's full origin refuses it with InvalidStateError: the estimate tells.
                let e = no_space_if_full(e).await;
                match waits.next() {
                    Some(&ms) if !matches!(e, Error::NoSpace(_)) => {
                        RETRIED.with(|r| {
                            let (n, t) = r.get();
                            r.set((n + 1, t + ms));
                        });
                        sleep_ms(ms).await
                    }
                    _ => return Err(e),
                }
            }
        }
    }
}

thread_local! {
    /// New OPFS files get their first contents through `createWritable` rather than a sync access
    /// handle ([`set_writable_create`]).
    static WRITABLE_CREATE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Whether new files are written with `createWritable` (WebKit: Safari 27, iOS 26). WebKit counts
/// every file written through a sync access handle as at least 1 MiB against the origin's quota
/// for as long as the page lives (1 MiB blocks, data included, given back only when the page
/// goes), and a file written with `createWritable` at its size; a sync access handle opened on it
/// later only to read costs nothing. The FS Worker turns it on in WebKit when `createWritable`
/// exists (iOS 18 has none); other browsers count bytes either way.
pub(crate) fn writable_create() -> bool {
    WRITABLE_CREATE.with(|w| w.get())
}

pub(crate) fn set_writable_create(on: bool) {
    WRITABLE_CREATE.with(|w| w.set(on));
}

/// Replaces `fh`'s contents with `data` through a `FileSystemWritableFileStream` (written to a
/// swap file, in place at `close`): aborted, the file is left as it was.
pub(crate) async fn write_whole(fh: &FileSystemFileHandle, data: &[u8]) -> Result<(), Error> {
    // A copy outside wasm memory: that memory may be a SharedArrayBuffer, which write() refuses.
    write_whole_js(fh, &js_sys::Uint8Array::from(data).into()).await
}

/// [`write_whole`] of bytes already copied out of wasm memory (a `Uint8Array`); a failure is
/// ENOSPC when the origin is full ([`no_space_if_full`]).
pub(crate) async fn write_whole_js(
    fh: &FileSystemFileHandle,
    bytes: &JsValue,
) -> Result<(), Error> {
    match write_whole_inner(fh, bytes).await {
        Ok(()) => Ok(()),
        Err(e) => Err(no_space_if_full(e).await),
    }
}

async fn write_whole_inner(fh: &FileSystemFileHandle, bytes: &JsValue) -> Result<(), Error> {
    let create: Function = get(fh, "createWritable")?
        .dyn_into()
        .map_err(|_| Error::Io("createWritable unavailable".into()))?;
    let opts = js_sys::Object::new();
    Reflect::set(&opts, &"keepExistingData".into(), &JsValue::FALSE).map_err(js_err)?;
    let p: Promise = create.call1(fh, &opts).map_err(js_err)?.unchecked_into();
    let stream = await_promise(p).await?;
    let call = |name: &str, arg: Option<&JsValue>| -> Result<Promise, Error> {
        let f: Function = get(&stream, name)?.unchecked_into();
        let r = match arg {
            Some(a) => f.call1(&stream, a),
            None => f.call0(&stream),
        };
        Ok(r.map_err(js_err)?.unchecked_into())
    };
    let written = match call("write", Some(bytes)) {
        Ok(p) => await_promise(p).await.map(|_| ()),
        Err(e) => Err(e),
    };
    if let Err(e) = written {
        if let Ok(p) = call("abort", None) {
            let _ = await_promise(p).await;
        }
        return Err(e);
    }
    await_promise(call("close", None)?).await.map(|_| ())
}

pub(crate) fn get(target: &JsValue, key: &str) -> Result<JsValue, Error> {
    Reflect::get(target, &JsValue::from_str(key)).map_err(js_err)
}

fn navigator() -> Result<JsValue, Error> {
    let nav = get(&js_sys::global(), "navigator")?;
    if nav.is_undefined() {
        return Err(Error::Io("navigator unavailable".into()));
    }
    Ok(nav)
}

/// `navigator.storage`, in a window or a worker.
pub(crate) fn storage() -> Result<StorageManager, Error> {
    get(&navigator()?, "storage")?
        .dyn_into()
        .map_err(|_| Error::Io("navigator.storage unavailable".into()))
}

/// `navigator.locks`, if Web Locks are supported.
pub(crate) fn locks() -> Result<JsValue, Error> {
    let l = get(&navigator()?, "locks")?;
    if l.is_undefined() {
        return Err(Error::Io("Web Locks unavailable".into()));
    }
    Ok(l)
}

pub(crate) fn indexed_db() -> Result<IdbFactory, Error> {
    get(&js_sys::global(), "indexedDB")?
        .dyn_into()
        .map_err(|_| Error::Io("indexedDB unavailable".into()))
}

pub(crate) fn opfs_sync_supported() -> bool {
    let Ok(ctor) = get(&js_sys::global(), "FileSystemFileHandle") else {
        return false;
    };
    let Ok(proto) = get(&ctor, "prototype") else {
        return false;
    };
    get(&proto, "createSyncAccessHandle").is_ok_and(|f| f.is_function())
}

pub(crate) async fn await_promise(p: Promise) -> Result<JsValue, Error> {
    JsFuture::from(p).await.map_err(js_err)
}

/// Resolves when an IndexedDB request succeeds, with the request's result.
pub(crate) async fn request_done(req: &IdbRequest) -> Result<JsValue, Error> {
    let p = Promise::new(&mut |resolve: Function, reject: Function| {
        req.set_onsuccess(Some(&resolve));
        req.set_onerror(Some(&reject));
    });
    let res = await_promise(p).await;
    req.set_onsuccess(None);
    req.set_onerror(None);
    match res {
        Ok(_) => req.result().map_err(js_err),
        Err(_) => Err(req.error().ok().flatten().map_or_else(
            || Error::Io("IndexedDB request failed".into()),
            |e| js_err(e.into()),
        )),
    }
}

/// Resolves when an IndexedDB transaction commits.
pub(crate) async fn transaction_done(tx: &IdbTransaction) -> Result<(), Error> {
    let p = Promise::new(&mut |resolve: Function, reject: Function| {
        tx.set_oncomplete(Some(&resolve));
        tx.set_onerror(Some(&reject));
        tx.set_onabort(Some(&reject));
    });
    let res = await_promise(p).await;
    tx.set_oncomplete(None);
    tx.set_onerror(None);
    tx.set_onabort(None);
    res.map(|_| ()).map_err(|_| {
        tx.error().map_or_else(
            || Error::Io("IndexedDB transaction aborted".into()),
            |e| js_err(e.into()),
        )
    })
}
