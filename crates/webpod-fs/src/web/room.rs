//! Room for the pods' files: the image chunk cache (`webpod-chunks`, shared by every image and
//! pod of the origin, [`super::chunk_cache`]) gives way to them. It only saves downloads, but it
//! kept every chunk it took, also when the origin was full: room an `rm` freed went to the next
//! chunks a guest read, and the pod's writes failed with ENOSPC all the same.
//!
//! - An ENOSPC anywhere in the FS Worker ([`full`]) stops new chunks for [`PAUSE_MS`] and removes
//!   some of those cached ([`make_room`]): least recently cached first, other images' before the
//!   current one's, never those this FS Worker read last ([`RECENT`], about what its memory holds)
//!   nor its image's boot profile (an offline boot needs them). A write that can be repeated is
//!   repeated once after it (the data disk's, a workspace object's).
//! - Where `estimate()` tells what the disk holds ([`set_reserve`]: not where WebKit counts a sync
//!   access handle's grants, which it measures again only when a request does not fit), no chunk is
//!   cached while less than [`reserve`] is free.
//! - Meanwhile, and after an ENOSPC ([`known_full`]), the workspace logs a new file's creation at
//!   once, not with its bytes: the create that finds no room gets the ENOSPC.
//! - The cache is the origin's: one tab removes at a time (Web Lock [`EVICT_LOCK`]), another's write
//!   waits for it ([`OTHER_TAB_MS`] at most) and is tried again; a chunk another tab reads meanwhile
//!   is a miss there (fetched again), one it writes is left.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};

use js_sys::Function;
use wasm_bindgen::JsValue;
use wasm_bindgen_futures::{JsFuture, spawn_local};
use web_sys::FileSystemDirectoryHandle;

use super::blob_store::entry_names;
use super::chunk_cache::{file, subdir};
use super::js::{await_promise, get, within};
use super::lock::VolumeLock;
use super::storage::storage_estimate;
use crate::error::Result;
use crate::image::Hash;

/// No chunk is cached for this long after an ENOSPC (ms); another one starts it again.
pub(crate) const PAUSE_MS: f64 = 5.0 * 60_000.0;
/// What a removal frees at least (bytes): twice the write that needed it, if more.
const EVICT_MIN: u64 = 32 << 20;
/// The chunks this FS Worker read or cached last that are kept (its image's memory LRU holds 64).
pub(crate) const RECENT: u64 = 128;
/// One tab of the origin removes chunks at a time.
pub(crate) const EVICT_LOCK: &str = "webpod:chunks:evict";
/// How long a write that found the origin full waits for another tab's removal (ms).
const OTHER_TAB_MS: u32 = 10_000;
/// How long a reading of `estimate()` is used for the reserve (ms).
const ESTIMATE_MS: f64 = 5_000.0;
/// A removal that found nothing more to remove is not run again for this long (ms) unless a chunk
/// was cached since (each looks at every chunk file: about a second for a few thousand).
const EXHAUSTED_MS: f64 = 5_000.0;

/// What the cache gave up so far, for the FS Worker's stats.
#[derive(Debug, Default, Clone, Copy)]
pub struct RoomStats {
    /// ENOSPCs seen, removals run, chunks and bytes removed, chunks not cached (paused or reserve).
    pub full: u32,
    pub evictions: u32,
    pub evicted: u32,
    pub evicted_bytes: u64,
    pub skipped: u32,
}

#[derive(Default)]
struct Room {
    cache: Option<FileSystemDirectoryHandle>,
    /// Every chunk this FS Worker read or cached, with when (`seq`).
    touched: HashMap<Hash, u64>,
    seq: u64,
    /// The root image's chunks, and its boot profile's (kept).
    image: HashSet<Hash>,
    boot: HashSet<Hash>,
    /// `Date.now()` until which no chunk is cached.
    paused_until: f64,
    /// Whether the reserve is kept, and the last reading: when, and whether it was free; one going on
    /// for [`known_full`].
    reserve: bool,
    estimate_at: f64,
    room_left: bool,
    reading: bool,
    /// A removal running, those waiting for it, and what the last one freed.
    evicting: bool,
    waiters: Vec<Function>,
    last_freed: u64,
    /// A removal [`full`] asked for that no [`make_room`] has started since.
    wanted: bool,
    /// Chunks cached so far, as many when the last removal ended (and when), and whether it found
    /// nothing more to remove ([`EXHAUSTED_MS`]).
    puts: u64,
    puts_at_evict: u64,
    evicted_at: f64,
    exhausted: bool,
    stats: RoomStats,
}

thread_local! {
    static ROOM: RefCell<Room> = RefCell::new(Room { room_left: true, ..Room::default() });
}

/// The chunk cache's directory: what [`make_room`] removes from.
pub(crate) fn register_cache(dir: &FileSystemDirectoryHandle) {
    ROOM.with(|r| r.borrow_mut().cache = Some(dir.clone()));
}

/// The root image's chunks (removed after the others').
pub(crate) fn set_image(hashes: impl Iterator<Item = Hash>) {
    ROOM.with(|r| r.borrow_mut().image = hashes.collect());
}

/// Its boot profile's (never removed).
pub(crate) fn protect(hashes: impl Iterator<Item = Hash>) {
    ROOM.with(|r| r.borrow_mut().boot.extend(hashes));
}

/// A chunk read from the cache or put in it.
pub(crate) fn touched(h: &Hash) {
    ROOM.with(|r| {
        let mut r = r.borrow_mut();
        r.seq += 1;
        let s = r.seq;
        r.touched.insert(*h, s);
    });
}

/// Keep [`reserve`] free (where `estimate()` tells the disk).
pub(crate) fn set_reserve(on: bool) {
    ROOM.with(|r| r.borrow_mut().reserve = on);
}

/// What is kept free of a quota of `quota` bytes: a tenth, 32 to 256 MiB.
pub(crate) fn reserve(quota: f64) -> f64 {
    (quota / 10.0).clamp(f64::from(32u32 << 20), f64::from(256u32 << 20))
}

pub(crate) fn stats() -> RoomStats {
    ROOM.with(|r| r.borrow().stats)
}

/// Whether a new chunk may be cached now (it is then, [`touched`] too).
pub(crate) async fn caching() -> bool {
    let now = js_sys::Date::now();
    let (paused, check) = ROOM.with(|r| {
        let r = r.borrow();
        (
            now < r.paused_until,
            r.reserve && now - r.estimate_at > ESTIMATE_MS,
        )
    });
    if !paused && check {
        read_estimate(now).await;
    }
    ROOM.with(|r| {
        let mut r = r.borrow_mut();
        let ok = !paused && (!r.reserve || r.room_left);
        if ok {
            r.puts += 1;
        } else {
            r.stats.skipped += 1;
        }
        ok
    })
}

/// Reads `estimate()` for the reserve, at `now`: whether it is free (storage that does not answer
/// is not a full one).
async fn read_estimate(now: f64) {
    let left = match within(1000, storage_estimate()).await {
        Some(Ok((usage, quota))) if quota > 0 => {
            quota as f64 - usage as f64 >= reserve(quota as f64)
        }
        _ => true,
    };
    ROOM.with(|r| {
        let mut r = r.borrow_mut();
        r.estimate_at = now;
        r.room_left = left;
    });
}

/// Whether the origin is known to be full, or nearly: an ENOSPC came lately ([`full`]), or, where
/// the reserve is kept, less than it was free at the last reading of `estimate()` (read again in
/// the background once older than [`ESTIMATE_MS`]).
pub(crate) fn known_full() -> bool {
    let now = js_sys::Date::now();
    let (full, read) = ROOM.with(|r| {
        let mut r = r.borrow_mut();
        let read = r.reserve && !r.reading && now - r.estimate_at > ESTIMATE_MS;
        r.reading |= read;
        (now < r.paused_until || r.reserve && !r.room_left, read)
    });
    if read {
        spawn_local(async move {
            read_estimate(now).await;
            ROOM.with(|r| r.borrow_mut().reading = false);
        });
    }
    full
}

/// An ENOSPC: no new chunks for a while, and some of those cached removed in the background
/// (unless the write that failed starts it first, [`make_room`]).
pub(crate) fn full() {
    let start = ROOM.with(|r| {
        let mut r = r.borrow_mut();
        r.paused_until = js_sys::Date::now() + PAUSE_MS;
        r.stats.full += 1;
        let start = r.cache.is_some() && !r.evicting && !r.wanted;
        r.wanted |= start;
        start
    });
    if start {
        spawn_local(async {
            if ROOM.with(|r| r.borrow().wanted) {
                make_room(0).await;
            }
        });
    }
}

/// Removes cached chunks for a write of `need` bytes that failed with ENOSPC (see the top), or
/// waits for the removal running: whether it freed anything (the write is worth trying again).
pub(crate) async fn make_room(need: usize) -> bool {
    let wait = ROOM.with(|r| {
        let mut r = r.borrow_mut();
        if r.cache.is_none() {
            return Err(false);
        }
        if r.evicting {
            let mut resolve = None;
            let p = js_sys::Promise::new(&mut |res, _| resolve = Some(res));
            r.waiters
                .push(resolve.expect("executor runs synchronously"));
            return Ok(Some(p));
        }
        r.wanted = false;
        // Nothing left to remove the last time, just now, and nothing cached since.
        if r.exhausted
            && r.puts == r.puts_at_evict
            && js_sys::Date::now() - r.evicted_at < EXHAUSTED_MS
        {
            return Err(false);
        }
        r.evicting = true;
        Ok(None)
    });
    match wait {
        Err(v) => return v,
        Ok(Some(p)) => {
            let _ = JsFuture::from(p).await;
            return ROOM.with(|r| r.borrow().last_freed > 0);
        }
        Ok(None) => {}
    }
    let target = (need as u64 * 2).max(EVICT_MIN);
    let outcome = evict(target).await;
    let (freed, waiters) = ROOM.with(|r| {
        let mut r = r.borrow_mut();
        r.evicting = false;
        // Another tab removed meanwhile: as if this one had (the write is tried again).
        let freed = match outcome {
            Ok(Evicted::Freed(n)) => n,
            Ok(Evicted::OtherTab) => 1,
            Err(_) => 0,
        };
        r.last_freed = freed;
        // Short of the target: every chunk it could remove is gone.
        r.exhausted = matches!(outcome, Ok(Evicted::Freed(n)) if n < target);
        r.puts_at_evict = r.puts;
        r.evicted_at = js_sys::Date::now();
        (freed, std::mem::take(&mut r.waiters))
    });
    for w in waiters {
        let _ = w.call0(&JsValue::NULL);
    }
    freed > 0
}

/// What [`evict`] did.
enum Evicted {
    /// It removed this many bytes.
    Freed(u64),
    /// Another tab was removing: it waited for that.
    OtherTab,
}

/// A chunk file's name: its hash.
fn parse_hash(name: &str) -> Option<Hash> {
    if name.len() != 64 {
        return None;
    }
    let mut h = [0u8; 32];
    for (i, b) in h.iter_mut().enumerate() {
        *b = u8::from_str_radix(name.get(2 * i..2 * i + 2)?, 16).ok()?;
    }
    Some(h)
}

/// Removes cached chunks of at least `target` bytes (see the top), or waits for another tab doing so.
async fn evict(target: u64) -> Result<Evicted> {
    let Some(root) = ROOM.with(|r| r.borrow().cache.clone()) else {
        return Ok(Evicted::Freed(0));
    };
    let _lock = match VolumeLock::try_acquire_within(EVICT_LOCK).await? {
        Ok(Some(lock)) => lock,
        Ok(None) => {
            // Taken once the other tab is done, and let go.
            drop(VolumeLock::acquire_within(EVICT_LOCK, OTHER_TAB_MS).await?);
            return Ok(Evicted::OtherTab);
        }
        Err(()) => return Ok(Evicted::Freed(0)), // Web Locks did not answer
    };
    let (kept, image) = ROOM.with(|r| {
        let mut r = r.borrow_mut();
        r.stats.evictions += 1;
        let from = r.seq.saturating_sub(RECENT);
        let kept: HashSet<Hash> = r
            .touched
            .iter()
            .filter(|(_, s)| **s > from)
            .map(|(h, _)| *h)
            .chain(r.boot.iter().copied())
            .collect();
        (kept, r.image.clone())
    });
    // (another image's, cached when, bytes, its shard, its name)
    let mut found = Vec::new();
    for shard in entry_names(&root).await? {
        let Ok(Some(d)) = subdir(&root, &shard, false).await else {
            continue;
        };
        for name in entry_names(&d).await.unwrap_or_default() {
            let Some(h) = parse_hash(&name).filter(|h| !kept.contains(h)) else {
                continue;
            };
            let Ok(Some(fh)) = file(&d, &name, false).await else {
                continue;
            };
            let Ok(f) = await_promise(fh.get_file()).await else {
                continue;
            };
            let size = get(&f, "size").ok().and_then(|v| v.as_f64()).unwrap_or(0.0);
            let at = get(&f, "lastModified")
                .ok()
                .and_then(|v| v.as_f64())
                .unwrap_or(0.0);
            found.push((image.contains(&h), at, size as u64, d.clone(), name));
        }
    }
    found.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.total_cmp(&b.1)));
    let mut freed = 0;
    for (_, _, size, d, name) in found {
        if freed >= target {
            break;
        }
        if await_promise(d.remove_entry(&name)).await.is_ok() {
            freed += size.max(1);
            ROOM.with(|r| {
                let mut r = r.borrow_mut();
                r.stats.evicted += 1;
                r.stats.evicted_bytes += size;
            });
        }
    }
    Ok(Evicted::Freed(freed))
}
