use js_sys::{Function, Object, Promise, Reflect, Uint8Array};
use wasm_bindgen::{JsCast, JsValue};

use super::js::{await_promise, get, js_err};
use crate::error::{Error, Result};
use crate::image::{Manifest, PackedFetcher, RangeFetcher};

/// Fetches image ranges with HTTP `Range` requests through the global `fetch`.
///
/// A single `bytes=a-b` range is a CORS-safelisted header, so any CDN that serves the blob with
/// `Access-Control-Allow-Origin` works without preflight. Servers that ignore `Range` (200
/// instead of 206) still work, but download the whole blob each time; this is reported in
/// [`HttpRangeFetcher::full_responses`].
///
/// The ranges are the guest's (its image, a boot snapshot's volumes): they go at low priority, so
/// that what the pod's host processes wait for (node's lib, npm's tree) comes first where both
/// share the network (HTTP/2 and HTTP/3 send a higher priority's bytes first; the link stays busy).
pub struct HttpRangeFetcher {
    url: String,
    full_responses: u64,
}

impl HttpRangeFetcher {
    pub fn new(url: impl Into<String>) -> Self {
        Self {
            url: url.into(),
            full_responses: 0,
        }
    }

    /// Responses where the server ignored `Range` and sent the whole blob.
    pub fn full_responses(&self) -> u64 {
        self.full_responses
    }
}

/// `fetch(url, init)`, returning the `Response`.
pub(crate) async fn fetch(url: &str, init: &Object) -> Result<JsValue> {
    let global = js_sys::global();
    let f: Function = get(&global, "fetch")?
        .dyn_into()
        .map_err(|_| Error::Io("fetch unavailable".into()))?;
    let p: Promise = f
        .call2(&global, &JsValue::from_str(url), init)
        .map_err(js_err)?
        .unchecked_into();
    await_promise(p).await
}

pub(crate) async fn body_bytes(resp: &JsValue) -> Result<Vec<u8>> {
    let f: Function = get(resp, "arrayBuffer")?.unchecked_into();
    let p: Promise = f.call0(resp).map_err(js_err)?.unchecked_into();
    Ok(Uint8Array::new(&await_promise(p).await?).to_vec())
}

impl RangeFetcher for HttpRangeFetcher {
    async fn fetch(&mut self, offset: u64, len: usize) -> Result<Vec<u8>> {
        let end = offset + len as u64 - 1;
        let headers = Object::new();
        Reflect::set(
            &headers,
            &"Range".into(),
            &format!("bytes={offset}-{end}").into(),
        )
        .map_err(js_err)?;
        let init = Object::new();
        Reflect::set(&init, &"headers".into(), &headers).map_err(js_err)?;
        // (a browser without fetch priorities ignores it)
        Reflect::set(&init, &"priority".into(), &"low".into()).map_err(js_err)?;
        let resp = fetch(&self.url, &init).await?;
        let status = get(&resp, "status")?.as_f64().unwrap_or(0.0) as u16;
        let body = body_bytes(&resp).await?;
        match status {
            206 if body.len() == len => Ok(body),
            206 => Err(Error::Io(format!(
                "{}: range {offset}-{end} returned {} bytes",
                self.url,
                body.len()
            ))),
            200 => {
                self.full_responses += 1;
                let start =
                    usize::try_from(offset).map_err(|_| Error::Io("offset too large".into()))?;
                body.get(start..start + len)
                    .map(<[u8]>::to_vec)
                    .ok_or_else(|| {
                        Error::Io(format!("{}: blob shorter than {}", self.url, end + 1))
                    })
            }
            s => Err(Error::Io(format!("{}: HTTP {s}", self.url))),
        }
    }
}

/// Fetches an image's chunks from its packed form (`.wpz`) when one is published, else from the
/// raw blob. A missing or unusable pack (found on the first read) falls back to the blob.
pub struct ImageFetcher {
    packed: Option<PackedFetcher<HttpRangeFetcher>>,
    raw: HttpRangeFetcher,
    fallback: Option<String>,
}

impl ImageFetcher {
    pub fn new(image_url: &str, packed_url: Option<&str>, manifest: &Manifest) -> Self {
        Self {
            packed: packed_url.map(|u| PackedFetcher::new(HttpRangeFetcher::new(u), manifest)),
            raw: HttpRangeFetcher::new(image_url),
            fallback: None,
        }
    }

    /// Bytes downloaded from the pack (index included), when reading through one.
    pub fn transferred(&self) -> Option<u64> {
        self.packed.as_ref().map(PackedFetcher::transferred)
    }

    /// Why the pack is not used (it was missing or did not match the manifest).
    pub fn fallback(&self) -> Option<&str> {
        self.fallback.as_deref()
    }
}

impl RangeFetcher for ImageFetcher {
    async fn fetch(&mut self, offset: u64, len: usize) -> Result<Vec<u8>> {
        if let Some(p) = &mut self.packed {
            if let Err(e) = p.load().await {
                self.fallback = Some(e.to_string());
                self.packed = None;
            }
        }
        match &mut self.packed {
            Some(p) => p.fetch(offset, len).await,
            None => self.raw.fetch(offset, len).await,
        }
    }
}

/// Downloads a whole resource (e.g. an image manifest).
pub async fn fetch_bytes(url: &str) -> Result<Vec<u8>> {
    let resp = fetch(url, &Object::new()).await?;
    let status = get(&resp, "status")?.as_f64().unwrap_or(0.0) as u16;
    if status != 200 {
        return Err(Error::Io(format!("{url}: HTTP {status}")));
    }
    body_bytes(&resp).await
}
