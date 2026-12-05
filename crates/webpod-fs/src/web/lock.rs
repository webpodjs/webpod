use std::cell::Cell;
use std::rc::Rc;

use js_sys::{Function, Object, Promise, Reflect};
use wasm_bindgen::closure::Closure;
use wasm_bindgen::{JsCast, JsValue};

use super::js::{
    await_promise, get, js_err, locks, note_stalled, seconds, storage_timeout_ms, within,
};
use crate::error::{Error, Result};

/// An exclusive Web Lock on a volume, held until dropped. Prevents two tabs (or workers) from
/// opening the same persistent volume read-write at once.
pub struct VolumeLock {
    release: Function,
    /// The `locks.request()` promise: settles once the lock has actually been released.
    released: Option<Promise>,
}

impl VolumeLock {
    /// Tries to take the exclusive lock `name` without waiting. Returns `None` if another
    /// context holds it; the caller should then open the volume read-only or report it.
    pub async fn try_acquire(name: &str) -> Result<Option<VolumeLock>> {
        Self::request(name, true, &Rc::default()).await
    }

    /// [`VolumeLock::try_acquire`], given up after `storage_timeout_ms`: `Ok(Err(()))` then (Web
    /// Locks did not answer: the site's storage is not responding; recorded as
    /// `storage_stalled`). A lock granted after that is released at once.
    pub async fn try_acquire_within(
        name: &str,
    ) -> Result<std::result::Result<Option<VolumeLock>, ()>> {
        let abandoned = Rc::new(Cell::new(false));
        let ms = storage_timeout_ms();
        match within(ms, Self::request(name, true, &abandoned)).await {
            Some(r) => r.map(Ok),
            None => {
                abandoned.set(true);
                note_stalled(&format!(
                    "Web Locks (the lock {name}) did not answer in {}",
                    seconds(ms)
                ));
                Ok(Err(()))
            }
        }
    }

    /// Takes the exclusive lock `name`, waiting for it `ms` at most: `None` then (a lock granted
    /// after that is released at once).
    pub async fn acquire_within(name: &str, ms: u32) -> Result<Option<VolumeLock>> {
        let abandoned = Rc::new(Cell::new(false));
        match within(ms, Self::request(name, false, &abandoned)).await {
            Some(r) => r,
            None => {
                abandoned.set(true);
                Ok(None)
            }
        }
    }

    /// Takes the exclusive lock `name`, waiting until the context holding it releases it (or
    /// ends): a tab taking over the workspace from another.
    pub async fn acquire(name: &str) -> Result<VolumeLock> {
        Self::request(name, false, &Rc::default())
            .await?
            .ok_or_else(|| Error::Io(format!("lock {name} not granted")))
    }

    /// `abandoned`: set by a caller that stopped waiting; a lock granted then is not kept.
    async fn request(
        name: &str,
        if_available: bool,
        abandoned: &Rc<Cell<bool>>,
    ) -> Result<Option<VolumeLock>> {
        let abandoned = abandoned.clone();
        let locks = locks()?;
        let mut release = None;
        let hold = Promise::new(&mut |resolve, _| release = Some(resolve));
        let mut granted_tx = None;
        let granted = Promise::new(&mut |resolve, _| granted_tx = Some(resolve));
        let (release, granted_tx) = (release.unwrap(), granted_tx.unwrap());

        let callback = Closure::once_into_js(move |lock: JsValue| -> JsValue {
            let ok = !lock.is_null() && !abandoned.get();
            let _ = granted_tx.call1(&JsValue::NULL, &JsValue::from_bool(ok));
            if ok { hold.into() } else { JsValue::UNDEFINED }
        });
        let opts = Object::new();
        Reflect::set(&opts, &"mode".into(), &"exclusive".into()).map_err(js_err)?;
        if if_available {
            Reflect::set(&opts, &"ifAvailable".into(), &JsValue::TRUE).map_err(js_err)?;
        }
        let request: Function = get(&locks, "request")?
            .dyn_into()
            .map_err(|_| Error::Io("navigator.locks.request is not a function".into()))?;
        let released: Promise = request
            .call3(&locks, &JsValue::from_str(name), &opts, &callback)
            .map_err(js_err)?
            .unchecked_into();

        let ok = await_promise(granted).await?.as_bool().unwrap_or(false);
        Ok(ok.then_some(VolumeLock {
            release,
            released: Some(released),
        }))
    }

    /// Releases the lock and waits until other contexts can take it. Dropping also releases,
    /// but asynchronously: an immediate `try_acquire` after a drop may still see it held.
    pub async fn release(mut self) -> Result<()> {
        let _ = self.release.call0(&JsValue::NULL);
        match self.released.take() {
            Some(p) => await_promise(p).await.map(|_| ()),
            None => Ok(()),
        }
    }
}

impl Drop for VolumeLock {
    fn drop(&mut self) {
        let _ = self.release.call0(&JsValue::NULL);
    }
}
