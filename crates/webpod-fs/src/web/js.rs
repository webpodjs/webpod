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
