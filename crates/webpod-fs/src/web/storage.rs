use js_sys::{Function, Promise};
use wasm_bindgen::JsCast;

use super::js::{await_promise, get, js_err, storage};
use crate::error::{Error, Result};

/// `navigator.storage.estimate()`: `(usage, quota)` in bytes.
pub async fn storage_estimate() -> Result<(u64, u64)> {
    let est = await_promise(storage()?.estimate().map_err(js_err)?).await?;
    let n = |k| get(&est, k).map(|v| v.as_f64().unwrap_or(0.0) as u64);
    Ok((n("usage")?, n("quota")?))
}

/// `navigator.storage.persisted()`.
pub async fn persisted() -> Result<bool> {
    Ok(await_promise(storage()?.persisted().map_err(js_err)?)
        .await?
        .is_truthy())
}

/// `navigator.storage.persist()`: asks the browser not to evict this origin's storage.
/// Only exposed in windows (not workers); the SDK calls it from the page.
pub async fn persist() -> Result<bool> {
    let sm = storage()?;
    let f: Function = get(&sm, "persist")?.dyn_into().map_err(|_| {
        Error::Io("navigator.storage.persist() is only available in a window".into())
    })?;
    let p: Promise = f.call0(&sm).map_err(js_err)?.unchecked_into();
    Ok(await_promise(p).await?.is_truthy())
}
