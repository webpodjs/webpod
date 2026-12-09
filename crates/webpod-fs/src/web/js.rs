use std::cell::{Cell, RefCell};
use std::future::Future;
use std::pin::pin;
use std::task::Poll;

use js_sys::{Function, Promise, Reflect, Uint8Array};
use wasm_bindgen::{JsCast, JsValue};
use wasm_bindgen_futures::JsFuture;
use web_sys::{
    FileSystemFileHandle, FileSystemSyncAccessHandle, IdbFactory, IdbRequest, IdbTransaction,
    StorageManager,
};

use crate::error::Error;

/// ENOSPC: the image chunk cache gives way ([`super::room::full`]).
pub(crate) fn no_space(m: String) -> Error {
    super::room::full();
    Error::NoSpace(m)
}

/// A JS exception as an [`Error`]: `"<name>: <message>"`, `QuotaExceededError` as
/// [`Error::NoSpace`], which the image chunk cache gives way for ([`no_space`]).
pub(crate) fn js_err(v: JsValue) -> Error {
    let named = |name: String, message: String| {
        let m = format!("{name}: {message}");
        if name == "QuotaExceededError" {
            no_space(m)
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

thread_local! {
    /// WebKit with a large quota ([`large_quota`]).
    static LARGE_QUOTA: Cell<bool> = const { Cell::new(false) };
}

/// Whether this is WebKit with a large quota (Safari, iOS: tens of GB), where every OPFS file
/// is written through a sync access handle (`writable_create` is off): each `createWritable`
/// stream leaves a copy of the whole file in the browser's temporary directory, and WebKit measures
/// the origin's files again before it refuses a request, so what it grants such handles (at least
/// 1 MiB a file) is no limit there. Its estimate counts those grants since it last measured,
/// up to its real quota, not the one it reports: [`origin_full`] does not read it (a write WebKit
/// refuses is a `QuotaExceededError`, ENOSPC).
pub(crate) fn large_quota() -> bool {
    LARGE_QUOTA.with(Cell::get)
}

pub(crate) fn set_large_quota(on: bool) {
    LARGE_QUOTA.with(|t| t.set(on));
}

/// Whether the origin's storage is (nearly) full, by `navigator.storage.estimate()`; false when
/// it cannot tell, or the estimate is not what the files hold ([`large_quota`]).
pub(crate) async fn origin_full() -> bool {
    if large_quota() {
        return false;
    }
    match super::storage::storage_estimate().await {
        Ok((usage, quota)) => quota > 0 && usage.saturating_add(FULL_MARGIN) >= quota,
        Err(_) => false,
    }
}

/// Whether the origin has room for `bytes` more by `navigator.storage.estimate()`, [`FULL_MARGIN`]
/// to spare; true when it cannot tell, or the estimate is not what the files hold ([`large_quota`]:
/// tens of GB there).
pub(crate) async fn room_for(bytes: u64) -> bool {
    if large_quota() {
        return true;
    }
    match super::storage::storage_estimate().await {
        Ok((usage, quota)) => {
            quota == 0 || usage.saturating_add(bytes).saturating_add(FULL_MARGIN) <= quota
        }
        Err(_) => true,
    }
}

/// `e`, as ENOSPC when the origin is full: WebKit's full origin fails OPFS calls with other names
/// than `QuotaExceededError`.
pub(crate) async fn no_space_if_full(e: Error) -> Error {
    match e {
        Error::Io(m) if origin_full().await => {
            no_space(format!("{m} (the origin's storage is full)"))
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

/// Whether new files are written with `createWritable` (WebKit with a small quota: Playwright's on
/// Linux). WebKit counts every file written through a sync access handle as at least 1 MiB against
/// the origin's quota for as long as the page lives (1 MiB blocks, data included, given back
/// only when the page goes), and a file written with `createWritable` at its size; a sync access
/// handle opened on it later only to read costs nothing. But every `createWritable` stream leaves
/// a copy of the whole file in the browser's temporary directory. The FS Worker turns it on
/// in WebKit when `createWritable` exists (iOS 18 has none) and the quota is small (not
/// [`large_quota`]); other browsers count bytes either way.
pub(crate) fn writable_create() -> bool {
    WRITABLE_CREATE.with(|w| w.get())
}

pub(crate) fn set_writable_create(on: bool) {
    WRITABLE_CREATE.with(|w| w.set(on));
}

thread_local! {
    /// The metadata logs keep room after their records ([`set_log_reserve`]).
    static LOG_RESERVE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Whether the metadata logs' OPFS files keep room after their records (WebKit): WebKit
/// charges a sync access handle's file the power of two above its last byte, so on a full origin
/// the record that needed the next one failed with ENOSPC, an unlink's too, and nothing could be
/// removed (also after a reload). A file made `2^k - 1` bytes long while there is room is charged
/// `2^k` and takes the records written into it later (`workspace::log::reserve_to`).
pub(crate) fn log_reserve() -> bool {
    LOG_RESERVE.with(|w| w.get())
}

pub(crate) fn set_log_reserve(on: bool) {
    LOG_RESERVE.with(|w| w.set(on));
}

/// The largest piece [`write_whole_from`] copies at a time, and the smallest one it pools.
const WRITE_CHUNK: usize = 1 << 20;
const POOLED_MIN: usize = 4 << 10;
/// Buffers of each size kept for later writes at most (as many as writes go on at once in
/// WebKit: its `CREATING_MAX`).
const WRITE_BUFS_KEPT: usize = 4;
/// Past this many bytes [`write_whole_from`] gives the stream more than one `write()`
/// ([`spans`]), of this many at least and [`SPAN_MAX`] at most: WebKit's network process holds
/// a write's Blob whole a while (a new file of 180 MiB in one write took 283 MB more of it
/// on Safari 27.2 and 548 on iOS 26, in writes of 16 MiB 13 and 21; through the FS Worker on
/// Linux one of 64 MiB 233, in writes of 16 MiB 138).
const SPAN_MIN: usize = 16 << 20;
const SPAN_MAX: usize = 64 << 20;

thread_local! {
    /// Buffers outside wasm memory for [`write_whole_from`], by size (`POOLED_MIN << i`), kept
    /// for the next writes: a copy of a file's whole contents for each write is garbage, which
    /// JavaScriptCore collects late.
    static WRITE_BUFS: RefCell<Vec<Vec<Uint8Array>>> = const { RefCell::new(Vec::new()) };
}

/// The pieces `(offset, size)` [`write_whole_from`] copies `len` bytes in: [`WRITE_CHUNK`]s, then
/// each power of two of the rest down to [`POOLED_MIN`] it has, then the rest below that.
fn pieces(len: usize) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut off = 0;
    while len - off >= WRITE_CHUNK {
        out.push((off, WRITE_CHUNK));
        off += WRITE_CHUNK;
    }
    let mut size = WRITE_CHUNK / 2;
    while size >= POOLED_MIN {
        if len - off >= size {
            out.push((off, size));
            off += size;
        }
        size /= 2;
    }
    if off < len {
        out.push((off, len - off));
    }
    out
}

/// The writes `(offset, size)` of a file of `len` bytes past [`SPAN_MIN`]: a quarter of it each
/// (whole [`WRITE_CHUNK`]s, [`SPAN_MIN`] to [`SPAN_MAX`]), the rest first. WebKit counts each
/// write the file's size after it, `k * first + span * k * (k - 1) / 2` for `k` writes:
/// at most 2.5 times the file's size up to 256 MiB (64 MiB in 4 writes: 160 MiB), `(k + 1) / 2`
/// times past it; with the rest last, a file a byte past a span would count twice its size.
fn spans(len: usize) -> Vec<(usize, usize)> {
    let span = len
        .div_ceil(4)
        .next_multiple_of(WRITE_CHUNK)
        .clamp(SPAN_MIN, SPAN_MAX);
    let n = len.div_ceil(span);
    let first = len - (n - 1) * span;
    std::iter::once((0, first))
        .chain((1..n).map(|i| (first + (i - 1) * span, span)))
        .collect()
}

/// Where a buffer of `size` bytes is pooled: a power of two from [`POOLED_MIN`] to [`WRITE_CHUNK`].
fn pool_index(size: usize) -> Option<usize> {
    ((POOLED_MIN..=WRITE_CHUNK).contains(&size) && size.is_power_of_two())
        .then(|| (size / POOLED_MIN).trailing_zeros() as usize)
}

/// A buffer of `size` bytes outside wasm memory: a pooled one for a [`pool_index`] size (give it
/// back with [`give_write_buf`]), else a new one.
fn take_write_buf(size: usize) -> Uint8Array {
    pool_index(size)
        .and_then(|i| WRITE_BUFS.with(|b| b.borrow_mut().get_mut(i).and_then(Vec::pop)))
        .unwrap_or_else(|| Uint8Array::new_with_length(size as u32))
}

fn give_write_buf(buf: Uint8Array) {
    let Some(i) = pool_index(buf.length() as usize) else {
        return;
    };
    WRITE_BUFS.with(|b| {
        let mut b = b.borrow_mut();
        if b.len() <= i {
            b.resize_with(i + 1, Vec::new);
        }
        if b[i].len() < WRITE_BUFS_KEPT {
            b[i].push(buf);
        }
    });
}

/// Replaces `fh`'s contents with `data` through a `FileSystemWritableFileStream` (written to a
/// swap file, in place at `close`): aborted, the file is left as it was ([`write_whole_from`]).
pub(crate) async fn write_whole(fh: &FileSystemFileHandle, data: &[u8]) -> Result<(), Error> {
    write_whole_from(fh, data.len(), |off, buf| {
        buf.copy_from(&data[off..off + buf.length() as usize]);
        true
    })
    .await
    .map(|_| ())
}

/// Replaces `fh`'s contents through a `FileSystemWritableFileStream` (written to a swap file, in
/// place at `close`) with `len` bytes that `copy(offset, buf)` puts into buffers outside wasm
/// memory, a piece at a time ([`pieces`]): that memory may be a SharedArrayBuffer, which write()
/// refuses, and may grow while a write waits. Each piece is a whole buffer: WebKit writes a
/// view's whole ArrayBuffer, whatever its offset and length, so the buffers are pooled by
/// size, a power of two (the rest below [`POOLED_MIN`] gets one of its own). They go to the stream
/// in one write, more than one as a `Blob` of them ([`blob_from`]): WebKit counts a stream the
/// file's size after each `write()` against the origin's quota, not its size at `close` (
/// 100 KiB in three pieces counted 260 KiB, 1 MiB + 300 KiB in five 6.1 MiB; one write, its size).
/// A file past [`SPAN_MIN`] goes in a few writes ([`spans`]), which its network process does not
/// hold all at once. What they count is the estimate's: WebKit measures the disk before it
/// refuses a request, and so lets in as many files as in one write each (Linux: 15 of 64 MiB in a
/// quota of 1000 MiB, in writes of 4 MiB too; Safari and iOS raise their quota of tens of GB
/// themselves), but `navigator.storage.estimate()` shows the count until then (Linux) or while
/// the page lives (Safari, iOS: their quota's countdown does not run out).
/// `copy` returning false gives up: the file is left as it was, and the result is `None`; else
/// the number of writes. A failure is ENOSPC when the origin is full ([`no_space_if_full`]).
pub(crate) async fn write_whole_from(
    fh: &FileSystemFileHandle,
    len: usize,
    mut copy: impl FnMut(usize, &Uint8Array) -> bool,
) -> Result<Option<u32>, Error> {
    match write_from_inner(fh, len, &mut copy).await {
        Ok(done) => Ok(done),
        Err(e) => Err(no_space_if_full(e).await),
    }
}

async fn write_from_inner(
    fh: &FileSystemFileHandle,
    len: usize,
    copy: &mut impl FnMut(usize, &Uint8Array) -> bool,
) -> Result<Option<u32>, Error> {
    if len > SPAN_MIN {
        return write_spans(fh, len, copy).await;
    }
    // What goes to the stream, in one write: one piece's buffer as it is, more pieces as one
    // Blob of them.
    let pieces = pieces(len);
    let (data, held) = match pieces[..] {
        [] => (None, None),
        [(off, size)] => {
            let buf = take_write_buf(size);
            if !copy(off, &buf) {
                give_write_buf(buf);
                return Ok(None);
            }
            (Some(JsValue::from(buf.clone())), Some(buf))
        }
        _ => match blob_from(&pieces, copy)? {
            Some(blob) => (Some(blob.into()), None),
            None => return Ok(None),
        },
    };
    let written = write_once(fh, data.as_ref()).await;
    // Consumed by the time the write's promise settles: the buffer goes back to the pool then.
    if let Some(buf) = held {
        give_write_buf(buf);
    }
    written.map(|_| Some(u32::from(data.is_some())))
}

/// A new `FileSystemWritableFileStream` of `fh`, its contents empty until it is closed.
async fn open_stream(fh: &FileSystemFileHandle) -> Result<JsValue, Error> {
    let create: Function = get(fh, "createWritable")?
        .dyn_into()
        .map_err(|_| Error::Io("createWritable unavailable".into()))?;
    let opts = js_sys::Object::new();
    Reflect::set(&opts, &"keepExistingData".into(), &JsValue::FALSE).map_err(js_err)?;
    let p: Promise = create.call1(fh, &opts).map_err(js_err)?.unchecked_into();
    await_promise(p).await
}

/// `stream.name(arg)`, awaited.
async fn stream_call(
    stream: &JsValue,
    name: &str,
    arg: Option<&JsValue>,
) -> Result<JsValue, Error> {
    let f: Function = get(stream, name)?.unchecked_into();
    let r = match arg {
        Some(a) => f.call1(stream, a),
        None => f.call0(stream),
    };
    await_promise(r.map_err(js_err)?.unchecked_into()).await
}

/// Aborts `stream`: the file is left as it was.
async fn abort(stream: &JsValue) {
    let _ = stream_call(stream, "abort", None).await;
}

/// A `FileSystemWritableFileStream` of `fh` that writes `data` (if any) and closes; aborted if the
/// write fails.
async fn write_once(fh: &FileSystemFileHandle, data: Option<&JsValue>) -> Result<(), Error> {
    let stream = open_stream(fh).await?;
    if let Some(d) = data {
        if let Err(e) = stream_call(&stream, "write", Some(d)).await {
            abort(&stream).await;
            return Err(e);
        }
    }
    stream_call(&stream, "close", None).await.map(|_| ())
}

/// Replaces `fh`'s contents with `blob` through a `FileSystemWritableFileStream` (a swap file, in
/// place at `close`; aborted, the file is left as it was): the browser copies it, nothing of it
/// in wasm memory. Past [`SPAN_MIN`] in a few writes ([`spans`]: what WebKit counts and holds, as
/// [`write_whole_from`]'s). A failure is ENOSPC when the origin is full.
pub(crate) async fn write_blob(
    fh: &FileSystemFileHandle,
    blob: &web_sys::Blob,
) -> Result<(), Error> {
    let len = blob.size() as usize;
    let r = async {
        if len <= SPAN_MIN {
            return write_once(fh, Some(&blob.clone().into())).await;
        }
        let stream = open_stream(fh).await?;
        for (start, size) in spans(len) {
            let part = blob
                .slice_with_f64_and_f64(start as f64, (start + size) as f64)
                .map_err(js_err)?;
            if let Err(e) = stream_call(&stream, "write", Some(&part.into())).await {
                abort(&stream).await;
                return Err(e);
            }
        }
        stream_call(&stream, "close", None).await.map(|_| ())
    };
    match r.await {
        Ok(()) => Ok(()),
        Err(e) => Err(no_space_if_full(e).await),
    }
}

/// `fh`'s contents made `blob` through one sync access handle, read a piece at a time
/// (`FileReaderSync`: workers only) and written as it is (nothing of it in wasm memory), its first
/// `head` bytes last: written in place, a file cut short has no head. Emptied if it fails.
pub(crate) async fn write_blob_header_last(
    fh: &FileSystemFileHandle,
    blob: &web_sys::Blob,
    head: usize,
) -> Result<(), Error> {
    let h = sync_access_handle(fh).await?;
    let len = blob.size() as usize;
    let r = (|| -> Result<(), JsValue> {
        let reader = web_sys::FileReaderSync::new()?;
        h.truncate_with_f64(0.0)?;
        let o = web_sys::FileSystemReadWriteOptions::new();
        let put = |start: usize, end: usize| -> Result<(), JsValue> {
            let part = blob.slice_with_f64_and_f64(start as f64, end as f64)?;
            let bytes = Uint8Array::new(&reader.read_as_array_buffer(&part)?.into());
            o.set_at(start as f64);
            if (h.write_with_buffer_source_and_options(&bytes, &o)? as usize) < end - start {
                let e = js_sys::Error::new("OPFS write made no progress");
                e.set_name("QuotaExceededError");
                return Err(e.into());
            }
            Ok(())
        };
        let mut at = head;
        while at < len {
            let end = (at + WRITE_CHUNK).min(len);
            put(at, end)?;
            at = end;
        }
        put(0, head.min(len))?;
        h.flush()
    })()
    .map_err(js_err);
    if r.is_err() {
        let _ = h.truncate_with_f64(0.0);
    }
    h.close();
    match r {
        Ok(()) => Ok(()),
        Err(e) => Err(no_space_if_full(e).await),
    }
}

/// [`write_whole_from`]'s `len` bytes past [`SPAN_MIN`], in one stream's writes of [`spans`]
/// (one swap file, as for one write), each a Blob of its [`pieces`] copied when it goes: a change
/// meanwhile is the caller's to see, as during one write. `None` when `copy` gives up (the
/// stream aborted, the file as it was), else the number of writes.
async fn write_spans(
    fh: &FileSystemFileHandle,
    len: usize,
    copy: &mut impl FnMut(usize, &Uint8Array) -> bool,
) -> Result<Option<u32>, Error> {
    let stream = open_stream(fh).await?;
    let spans = spans(len);
    for &(start, size) in &spans {
        let pieces: Vec<_> = pieces(size)
            .into_iter()
            .map(|(off, n)| (start + off, n))
            .collect();
        let blob = match blob_from(&pieces, copy) {
            Ok(Some(b)) => b,
            Ok(None) => {
                abort(&stream).await;
                return Ok(None);
            }
            Err(e) => {
                abort(&stream).await;
                return Err(e);
            }
        };
        if let Err(e) = stream_call(&stream, "write", Some(&blob.into())).await {
            abort(&stream).await;
            return Err(e);
        }
    }
    stream_call(&stream, "close", None).await?;
    Ok(Some(spans.len() as u32))
}

/// The `pieces` of [`write_whole_from`]'s bytes from `copy` as one `Blob`, each copied into a
/// pooled buffer, all at once (nothing waits in between: the bytes as they are now), or `None`
/// when `copy` gives up. A Blob copies what it is made of: at each [`WRITE_CHUNK`] the pieces so
/// far become one Blob, with the one before them, and their buffers go back to the pool, so that
/// a size is taken once at a time.
fn blob_from(
    pieces: &[(usize, usize)],
    copy: &mut impl FnMut(usize, &Uint8Array) -> bool,
) -> Result<Option<web_sys::Blob>, Error> {
    let parts = js_sys::Array::new();
    let mut held = Vec::new();
    for &(off, size) in pieces {
        let buf = take_write_buf(size);
        if !copy(off, &buf) {
            give_write_buf(buf);
            held.into_iter().for_each(give_write_buf);
            return Ok(None);
        }
        parts.push(&buf);
        held.push(buf);
        if size == WRITE_CHUNK {
            fold(&parts, &mut held)?;
        }
    }
    if !held.is_empty() {
        fold(&parts, &mut held)?;
    }
    Ok(Some(parts.get(0).unchecked_into()))
}

/// [`blob_from`]'s `parts` made one Blob, their buffers (`held`) given back to the pool.
fn fold(parts: &js_sys::Array, held: &mut Vec<Uint8Array>) -> Result<(), Error> {
    let blob = web_sys::Blob::new_with_buffer_source_sequence(parts).map_err(js_err)?;
    parts.set_length(0);
    parts.push(&blob);
    held.drain(..).for_each(give_write_buf);
    Ok(())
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

/// SHA-256 of `data` by the browser (WebCrypto's `crypto.subtle.digest`, off the wasm thread):
/// the promise of its result for [`sha256_result`], `None` where there is none (no secure
/// context). `data` is copied as it is called.
pub(crate) fn sha256(data: &[u8]) -> Option<Promise> {
    let subtle = get(&get(&js_sys::global(), "crypto").ok()?, "subtle").ok()?;
    let digest: Function = get(&subtle, "digest").ok()?.dyn_into().ok()?;
    let alg = JsValue::from_str("SHA-256");
    // SAFETY: the view is only read by this call (digest copies its input before it returns), and
    // nothing allocates in wasm memory while it exists.
    let view = unsafe { Uint8Array::view(data) };
    digest.call2(&subtle, &alg, &view).ok()?.dyn_into().ok()
}

/// The hash a [`sha256`] promise resolves to.
pub(crate) async fn sha256_result(p: Promise) -> Result<[u8; 32], Error> {
    let v = Uint8Array::new(&await_promise(p).await?);
    let mut h = [0u8; 32];
    if v.length() != 32 {
        return Err(Error::Io("SHA-256: not 32 bytes".into()));
    }
    v.copy_to(&mut h);
    Ok(h)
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
