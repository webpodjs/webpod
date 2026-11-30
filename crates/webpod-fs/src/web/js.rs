use js_sys::{Function, Promise, Reflect};
use wasm_bindgen::{JsCast, JsValue};
use wasm_bindgen_futures::JsFuture;
use web_sys::{IdbFactory, IdbRequest, IdbTransaction, StorageManager};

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
