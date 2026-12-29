// webpod FS Worker (docs/design/host-engine.md §4): serves the pod's block disks and the shared
// /workspace. Created by the host (fsWorker() in @webpodjs/sdk); must be a dedicated module Worker
// (OPFS sync access handles).
//
// host -> worker: init, open-volumes (init's volumes "later": the image's, then a volumes message again),
//                attach (blk by serial, 9p by id; webpod-ws with a client: a host
//                session), detach (a host session), detach-engine (the engine's pumps end; the
//                next engine attaches again), fs-port, stop
// The engine's memory (attach's of a disk or a share, snapshot-memory's, restore-memory's) comes with the first of
// them: the next ones leave it out and use the last one this Worker got. Each would be another
// SharedArrayBuffer object here, which JavaScriptCore counts at its whole size in this Worker's heap (1.7 GB with a
// 512 MB pod) and lets it make that much more garbage before it collects: about 5 GB, with one per attach.
// worker -> host: volumes, ready, detached, engine-detached, stopped, log, error, download
// download { bytes }: all this Worker downloaded so far (the image's chunks, a boot snapshot's import, their
// manifests), at most every 250 ms while it grows: the host times what waits on a download by its progress.
//
// Host sessions: a host process (@webpodjs/sdk's
// hostExec) speaks 9P to the workspace in its own session, on its own rings.
//   attach { id: "webpod-ws", client, memory, fromEngine, toEngine, gen?, spinUs?, uid?, gid?,
//            groups?, events?, eventSeq?, quiet?, prof? }  ->  ready { id: "webpod-ws", client }  |  error { client, message }
//   detach { client }  ->  detached { client }  |  error { client, message }
// - client: the session's name, unique in this tab; its changes have origin "host:<client>". To
//   the guest they are the page's (flushEvents replays them); the page's watchers see them too.
// - uid, gid, groups: what every request of the session is checked against (permissions,
//   ownership, sticky directories), whatever its Tattach claims; uid 0 is root. Default: the
//   workspace's uid/gid (init).
// - gen: byte offset in `memory` of an Int32 the worker increments (Atomics.add) for every change
//   from another origin (the guest, the page, other host sessions, other tabs), before it answers
//   the request that made it: the session's client drops its metadata cache when it changed.
// - events: a MessagePort; gets { type: "events", events: [{ origin, type, path, dir? }] } for
//   every change, the session's own included (origins: "guest", "page", "host:<client>",
//   "page:<tab>", "guest:<tab>"), local paths too (fs.watch, with inotify's semantics).
// - eventSeq: byte offset in `memory` of an Int32 the worker increments before it posts each events
//   message, which then carries the new value as `seq`: a watch started after reading it skips the
//   messages up to it (changes made before the watch, as inotify does).
// - quiet: byte offset in `memory` of an Int32 the client sets while it watches nothing: no events
// messages are posted (nor counted in eventSeq) then.
// - prof: byte offset in `memory` of an Int32 the client sets while it profiles (WEBPOD_HOST_STATS), and 8 bytes on
//   of 256 [count, ms] Float64 pairs, one for each 9P message type: each request of the session adds to its type's
//   then (serveOf).
// - spinUs: after answering, the session's pump polls its ring this long before it sleeps
//   (default HOST_SPIN_US; 0: no polling). A blocked client's next request usually follows at once.
// Only the tab that holds the workspace serves host sessions. Without any, nothing changes.
//
// Host shares (init.shares, e4-integration.md §2.3): more 9P devices, for host processes' $HOME and /tmp, which
// the host mounts in the guest only with hostExec on. An image declares the ones its boot snapshot was taken
// with (webpod-build build --share, build.json "shares"): their devices are always there, so the snapshot's
// device layout matches with hostExec on and off.
//   webpod-home: /root, kept in OPFS (webpod-home/<podId>, Web Lock webpod:home:<podId>), opened at its first
//                9P request or host session (a pod that never mounts it never creates it); in memory when
//                another tab holds it.
//   webpod-tmp:  /tmp, in memory (gone with this Worker), root directory 1777, at most maxBytes of file contents
//                (default 512 MiB, as tmpfs' size=; ENOSPC past it).
// init.shares: their ids, or { id, maxBytes? } (webpod-tmp's limit).
// The guest and host sessions only (no page port, no inotify replay of host changes, not in snapshots; a memory
// snapshot's guest mounts them again). Host sessions attach with the share's id, as webpod-ws's, with their own
// gen and events; detach { id, client }.
//   webpod-trees: the read-only trees of host processes (hostExec.tree, addTree), for the guest only (src/trees.js;
//                 docs/design/agent-protocol.md "Read-only trees in the guest"): served from the SharedArrayBuffers
//                 tree-add hands over, each over the ones before; no host sessions, no page port, nothing in storage.
//                 Its volume has no mountPoint (trees: true): the SDK mounts it once there is a tree for the guest.
//   webpod-tools: wpm's tool packages, kept once in the origin for every pod (src/tools.js; docs/design/tool-store.md),
//                 at /run/webpod/tools for host processes and the guest: read-only, but for the tarballs a process
//                 publishes through its .incoming/. No page port (tools: true). An ephemeral pod without the origin's
//                 caches (cache: false), or an origin without OPFS, has none: the share answers, and says so.
// The image's declared shares (its build.json's "shares", next to init.imageUrl) come first, in their order, the app's
// others after them: an app that passes 0.4's two for node-fast, or none, gets 0.5's three, its boot snapshot's devices.
// A build.json that is missing or not there within IMAGE_SHARES_MS leaves init.shares as they are.
import init, { BlockVolumes, SnapshotStore, WorkspaceFs, markStorageStalled, setChunkCacheReserve, setLargeQuota, setLogReserve, setStorageTimeoutMs, setWritableCreate, storageStalled, syncHandleRetries } from "./pkg/webpod_fs_wasm.js";
import { RingConsumer, RingProducer, releaseWaits, settleWaits, waitReadable, waitWritable } from "./abi/index.js";
import { Replays } from "./replays.js";
import { serveWorkspace } from "./rpc.js";
import { STORAGE_ADVICE, stalledStorageCalls, watchStorage } from "./storage-watch.js";
import { HELLO_TIMEOUT_MS, WorkspaceClient, WorkspaceHost, tabLock } from "./tabs.js";
import { TreeShare } from "./trees.js";
import { CHANNEL as TOOLS_CHANNEL, ToolStore, opfsBackend } from "./tools.js";

// This Worker's calls to the origin's storage, from the start: which one does not answer.
watchStorage();

const COMPLETION_HEADER = 12;
/** When this Worker started and its wasm was ready (init's timing log line). */
const started = performance.now();
let wasmReady = 0;
/** The wasm module's memory: its size is in stats (it only grows). */
let wasmMemory = null;
/**
 * WebKit counts each OPFS file a sync access handle wrote as at least 1 MiB of the origin's quota while the page
 * lives, one written with createWritable at its size; but each createWritable stream leaves a copy of the whole
 * file in the browser's temporary directory. Where the quota is small, new files (workspace objects, the
 * image's chunk cache, snapshot blobs) are written with createWritable: Playwright's WebKit on Linux gives 1000 MiB
 * (100 MiB to a frame of another site). Safari and iOS report tens of GB (the team's Mac 82 GB, its iOS Simulators
 * 41 GB, a tenth of it to a frame of another site) and grow it as the usage does, and they measure the origin's files
 * before they refuse a request (in such a frame 100,000 new files through sync access handles, 100 GB of grants: no
 * error): from 2 GiB every file goes through a sync access handle, snapshot chunks too, and the estimate, which counts
 * the grants since WebKit last measured, is not taken for what the files hold (setLargeQuota). iOS 18 has no
 * createWritable. The quota is asked for as the Worker starts.
 */
const BIG_QUOTA = 2 ** 31;
const quotaAsked = isWebKit()
  ? Promise.race([self.navigator?.storage?.estimate?.(), new Promise((r) => setTimeout(r, 2000))])
    .then((e) => ({ quota: e?.quota, ms: performance.now() - started }), () => ({}))
  : undefined;
/**
 * WebKit: its quota as the Worker started (bytes, undefined if it did not say in 2 s) and when it said (ms after the
 * start), how new files are written.
 */
let webkit = null;
// (a request that gets no reply before init's first step names where the Worker was: none, its module did not load)
self.postMessage({ type: "step", text: "loading its wasm" });
const ready = init().then(async (v) => {
  wasmReady = performance.now();
  wasmMemory = v.memory;
  self.postMessage({ type: "step", text: "wasm ready" });
  let writable = false;
  if (isWebKit()) {
    const { quota, ms } = await quotaAsked;
    const big = quota >= BIG_QUOTA;
    writable = !big && typeof self.FileSystemFileHandle?.prototype?.createWritable === "function";
    setWritableCreate(writable);
    setLargeQuota(big);
    // The metadata logs keep room after their records: WebKit charges a sync access handle's file the power of two
    // above its last byte, and on a full origin the record that needed the next one failed, an unlink's too.
    setLogReserve(true);
    webkit = { quota, ms, writable };
  }
  // The image chunk cache keeps a reserve free by the estimate where it tells the disk: not in WebKit through
  // sync access handles (a large quota, iOS 18), whose grants it counts until it measures the disk again.
  setChunkCacheReserve(!isWebKit() || writable);
  return v;
});
let volumes = null;
/** An ephemeral pod (init.ephemeral): { maxBytes, cache }, else null. */
let ephemeral = null;
/** WorkspaceFs, or a WorkspaceClient while another tab of the pod holds the workspace. */
let workspace = null;
/** Serves this tab's workspace to the pod's other tabs (tabs.js), while it holds it. */
let host = null;
/** This FS Worker among the pod's tabs. */
const tabId = crypto.randomUUID();
/** The current workspace, whichever serves it (the PodFs port keeps this one). */
const current = new Proxy({}, {
  get: (_, k) => {
    const v = workspace?.[k];
    return typeof v === "function" ? v.bind(workspace) : v;
  },
});
let snapshots = null;
/** The snapshot whose 9P session the workspace continues (restored at init), if any. */
let restoredSession = null;
/** restore-memory succeeded in this Worker. */
let ramResumed = false;
/** A lazy restore's RAM is not all in (it is loading, or its load failed): the boot snapshot is not complete in the store. */
let lazyRamMissing = false;
let attached = 0;
/** Ends the pumps of the engine's devices (detach-engine: the pod goes on, a cold boot may attach another engine). */
let engineAbort = new AbortController();
let stopping = false;
/** onStop's, once a stop came (the page's quick one, then dispose's). */
let stopped = null;
const pumps = [];
/** The page ports of the workspace (serveWorkspace's event broadcast of each). */
const broadcasts = [];
/**
 * Events for the pages: posted at once after PAGE_MS without any, else PAGE_MS after the last post (by the next
 * flush, the interval's at the latest) or PAGE_BATCH at a time. A host process that writes files one by one made one
 * message per change, and one call of each page watcher (20,000 files: 40,000 of each). Taken (replays.record), not
 * posted yet: pageEvents, and a share's `later`. Host sessions get every batch's at once (their fs.watch, their
 * generation words), and what waits for the page's replays posts them first (settle, clearOf).
 */
const PAGE_MS = 30;
const PAGE_BATCH = 4096;
let pageEvents = [];
let pagePostedAt = -Infinity;
/** Host sessions by client: { origin, view, gen, events, seq, abort }. */
const hosts = new Map();
/** 9P requests that reach paths by name (P9Server::paths): walk, lcreate, symlink, mknod, rename, link, mkdir, renameat, unlinkat, remove. */
const BY_NAME = new Set([110, 14, 16, 18, 20, 70, 72, 74, 76, 122]);
/** A host session pump's polling before it sleeps, in µs (attach spinUs). */
const HOST_SPIN_US = 100;
/**
 * Without Atomics.waitAsync (Firefox before 145) a pump's sleep ends only at its watchdog (ring.js's, 50 ms), and a
 * host process's synchronous fs call is one or more requests, each of which waited for it: a file written was 100 ms,
 * the Host of WebDSH took 41 s to start instead of 5 (its ES module rewrites cached at its exit). There a pump polls
 * at least NO_WAIT_ASYNC_SPIN_US before it sleeps, and its sleeps grow from 1 ms, doubling, back to the watchdog's
 * while nothing comes.
 */
const hasWaitAsync = typeof Atomics.waitAsync === "function";
const NO_WAIT_ASYNC_SPIN_US = 1000;
/** When a pump last handled a batch (performance.now()): background work waits for the devices to be quiet. */
let lastActive = 0;
/** Quiet: no batch for this long (ms); background work waits at most QUIET_MAX_MS for it each time. An npm install
 * leaves gaps of a few hundred ms (waiting for the registry): a store in one of them holds its next requests up. */
const QUIET_MS = 1000;
const QUIET_MAX_MS = 10000;
/**
 * WebKit: a collection of this Worker's heap that a burst of requests started ends only where the thread reports extra
 * memory (an ArrayBuffer's, as host-exec's pipe.js letGCRun): idle after the burst (these timers make no ArrayBuffer),
 * its garbage stays until the next request, about 1 GB after an npm install of an Angular app. So once a second
 * while a pump was active in the last IDLE_GC_MS, one small ArrayBuffer.
 */
const IDLE_GC_MS = 30000;
let gcLitter = null;
/** Resolves once no device had a request for `ms` (QUIET_MS), or after `max` (QUIET_MAX_MS). */
function quiet(ms = QUIET_MS, max = QUIET_MAX_MS) {
  const t0 = performance.now();
  return new Promise((resolve) => {
    const check = () => {
      const now = performance.now();
      if (now - lastActive >= ms || now - t0 >= max) resolve();
      else setTimeout(check, ms - (now - lastActive));
    };
    check();
  });
}
/** The workspace's uid/gid (init): a host session's identity when attach gives none. */
let wsOwner = { uid: 0, gid: 0 };
/** Host shares this Worker can serve (see the top of this file). */
const SHARES = {
  "webpod-home": { mountPoint: "/root", store: "webpod-home", mode: 0o700 },
  "webpod-tmp": { mountPoint: "/tmp", store: "", mode: 0o1777, maxBytes: 512 << 20 },
  "webpod-trees": { trees: true },
  "webpod-tools": { mountPoint: "/run/webpod/tools", tools: true },
};
/** init.shares by id: { id, mountPoint, store, mode, maxBytes, msize, fs, opening, hosts }. */
const shares = new Map();
/** How much longer than the image's volumes init waits for the image's build.json (its declared shares). */
const IMAGE_SHARES_MS = 1500;
let podId = "";
const post = (m, transfer = []) => self.postMessage(m, transfer);

/** Bytes this Worker's fetches downloaded: counted as their bodies arrive, posted as download messages. */
let downloaded = 0;
const DOWNLOAD_MS = 250;
let downloadPosted = 0;
let downloadTimer = null;
const postDownload = () => {
  downloadTimer = null;
  downloadPosted = performance.now();
  post({ type: "download", bytes: downloaded });
};
// Every fetch here, the wasm's (webpod-fs's HttpRangeFetcher, fetch_bytes) too: a boot snapshot's import or a cold
// boot's image reads on a slow network take long, and the host waits on as long as they make progress.
const fetchUncounted = self.fetch.bind(self);
self.fetch = async (input, init) => {
  const res = await fetchUncounted(input, init);
  if (!res.body) return res;
  const body = res.body.pipeThrough(new TransformStream({
    transform(chunk, c) {
      downloaded += chunk.byteLength;
      downloadTimer ??= setTimeout(postDownload, Math.max(0, DOWNLOAD_MS - (performance.now() - downloadPosted)));
      c.enqueue(chunk);
    },
  }));
  return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
};
const log = (level, text) => post({ type: "log", level, text });

/** The page's constrainedDevice() (init.constrained): a Worker cannot tell an iPad (no maxTouchPoints). */
let constrainedHint;

/**
 * The small files a store has as objects of their own (written while packs were off: Chromium's stores before 0.5,
 * Firefox's before 0.3.2) go into packs in the background where packs are on (WorkspaceFs.migrateStep): only while the
 * devices are quiet (QUIET_MS without a request) and no object is being removed (in Firefox an object's open waits for
 * the removals: 16 files took 600 ms instead of 60), in steps of about MIGRATE_STEP_MS (MIGRATE_FILES at most: each
 * file's object is opened to be read) with a turn of the event loop between them (a request that comes waits for one
 * step at most), MIGRATE_SLICE_MS of steps a second at most, until none is left. A moved file is logged at the next
 * sync, its object removed after that. WebKit gives the quota of what is removed back only once the page is gone
 * (docs/design/workspace-packs.md §3): there a page moves MIGRATE_WEBKIT_STEPS steps at most (their objects stay
 * charged until it goes, the pack they go into is charged too), and where its estimate tells the disk (a small quota,
 * createWritable's) only while the origin has room for twice as much; the next page goes on.
 */
const MIGRATE_FILES = 16;
const MIGRATE_BYTES = 1 << 20;
const MIGRATE_STEP_MS = 15;
const MIGRATE_SLICE_MS = 250;
/** WebKit: the steps a page takes at most (MIGRATE_BYTES each at most: 64 MiB, a pack). */
const MIGRATE_WEBKIT_STEPS = 64;
/** Files moved into packs so far, by store (the stats' `migrated`). */
const migrated = {};
function migrator(name, store) {
  let busy = false, done = false, files = MIGRATE_FILES, steps = 0, roomed = false;
  // (contentStats: undefined while a request holds the store)
  const ready = (s) => performance.now() - lastActive >= QUIET_MS && s.contentStats()?.removing === 0 && (!isWebKit() || steps < MIGRATE_WEBKIT_STEPS);
  return () => {
    const s = store();
    if (!s?.migrateStep || busy || done || packsMode !== "on" || !ready(s)) return;
    busy = true;
    (async () => {
      // WebKit with a small quota: room for twice what this page may move, once
      if (isWebKit() && webkit?.writable && !roomed) {
        const e = await self.navigator?.storage?.estimate?.().catch(() => null);
        if (!(e?.quota - e?.usage >= 2 * MIGRATE_WEBKIT_STEPS * MIGRATE_BYTES)) {
          done = true;
          log("info", `${name}: no room to move small files into packs in this page (${Math.round((e?.quota - e?.usage) / 2 ** 20)} MiB free)`);
          return;
        }
        roomed = true;
      }
      const until = performance.now() + MIGRATE_SLICE_MS;
      while (performance.now() < until && ready(s)) {
        const t = performance.now();
        const n = await s.migrateStep(files, MIGRATE_BYTES);
        if (!n) {
          done = true;
          if (migrated[name]) log("info", `${name}: ${migrated[name]} small files moved into packs`);
          break;
        }
        migrated[name] = (migrated[name] ?? 0) + n;
        if (++steps >= MIGRATE_WEBKIT_STEPS && isWebKit()) log("info", `${name}: ${migrated[name]} small files moved into packs in this page; the next one goes on`);
        files = Math.max(1, Math.min(MIGRATE_FILES, Math.floor((MIGRATE_STEP_MS * n) / Math.max(performance.now() - t, 0.1))));
        await new Promise((r) => setTimeout(r, 0));
      }
    })().catch((e) => {
      done = true;
      log("warn", `${name}: moving small files into packs: ${e?.message ?? e}`);
    }).finally(() => (busy = false));
  };
}

/** The longest wait before a store's periodic sync is tried again after it failed (ms). */
const SYNC_RETRY_MAX_MS = 10000;

/**
 * A store's periodic sync, every second (the workspace's, each share's): `periodicSync()` of what `store()` returns,
 * a sync and a step of a pack's compaction when one is due (a close's and a page hide's are `sync()`). One at a
 * time: a sync that takes longer than the period (a full origin, a slow disk) must not queue more of them ahead of the
 * guest's requests. After a failure the next ones wait longer, 2 s, 4 s, 8 s, then 10 s, until one succeeds: on
 * a full origin each makes the object it could not make again, a whole file's createWritable in WebKit (webpod-home's,
 * a 64 MiB one, every second), ahead of the requests. A failure is logged when it changes, else once a minute,
 * and so is the first success after it. So is, once a text, what a metadata log write a change was refused for
 * (EIO) failed with: the request's errno alone does not say.
 */
function periodicSync(name, store) {
  let busy = false, failure = { text: "", at: 0 }, wait = 0, next = 0;
  const logFailures = new Set();
  return () => {
    const s = store();
    if (!s) return;
    for (const t of s.takeLogFailures()) {
      if (logFailures.has(t)) continue;
      logFailures.add(t);
      log("warn", `${name}: a metadata log write failed (${t}): the change was refused (EIO)`);
    }
    if (busy || performance.now() < next) return;
    busy = true;
    Promise.resolve().then(() => s.periodicSync()).then(
      () => {
        if (failure.text) log("info", `${name} sync: ok again`);
        failure = { text: "", at: 0 };
        wait = next = 0;
      },
      (e) => {
        const text = `${name} sync: ${e?.message ?? e}`;
        const now = performance.now();
        wait = Math.min(wait ? wait * 2 : 2000, SYNC_RETRY_MAX_MS);
        next = now + wait;
        if (text !== failure.text || now - failure.at > 60000) {
          const c = s.contentStats?.();
          const f = c?.failures;
          log("warn", c ? `${text} (creating ${c.creating}, buffered ${c.buffered}${c.full ? ", out of space" : ""}; failed opens ${f.open} ${f.openLast}, writes ${f.write} ${f.writeLast}; retried until it succeeds)` : text);
          failure = { text, at: now };
        }
      },
    ).finally(() => (busy = false));
  };
}

function isWebKit() {
  const ua = self.navigator?.userAgent ?? "";
  return /AppleWebKit/.test(ua) && !/Chrome\/|Chromium\//.test(ua);
}

/**
 * New files' bytes held in memory while their OPFS objects are created (64 MiB by default), and
 * small files' kept inline in memory and the metadata log (64 MiB by default): half as much on
 * phones, tablets and devices with at most 4 GB (the SDK's constrainedDevice), in a tight WebContent
 * memory (the FS Worker's wasm memory only grows). There more small files get an OPFS object
 * of their own. In WebKit, fewer objects are created in parallel: Safari refuses
 * createSyncAccessHandle ("I/O error") under npm's load with 16.
 */
function limitBuffered(ws) {
  const nav = self.navigator ?? {};
  const ua = nav.userAgent ?? "";
  const constrained = constrainedHint ?? ((typeof nav.deviceMemory === "number" && nav.deviceMemory <= 4) || nav.userAgentData?.mobile === true ||
    /iPhone|iPad|iPod|Android|Mobile/.test(ua));
  if (constrained) {
    ws?.setBufferedMax?.(32 << 20);
    ws?.setInlineBudget?.(32 << 20);
  }
  if (isWebKit()) ws?.setCreatingMax?.(4);
}

/** A pump's batch memory when it first needs some, and the most it grows to (a batch that would not fit ends early). */
const BATCH_BYTES = 64 << 10;
const BATCH_BYTES_MAX = 4 << 20;

/**
 * A pump's memory for its batches, reused batch after batch: its requests copied out of the ring
 * (RingConsumer.tryPop makes an ArrayBuffer of each) and its replies out of wasm memory (p9FastView;
 * p9Fast makes an ArrayBuffer of each). A burst of requests then leaves no garbage ArrayBuffers,
 * which JavaScriptCore collects late: an npm install of an Angular app is 182k requests, 490 MB
 *. Grows by doubling to fit, up to BATCH_BYTES_MAX; past it a batch ends early and a
 * reply is a copy of its own.
 */
class BatchMemory {
  #req = new Uint8Array(0);
  #rep = new Uint8Array(0);
  #repAt = 0;

  /** Up to `max` requests from `rx` (released there at once), as views of this memory until the next drain. */
  drain(rx, max) {
    const out = [];
    let at = 0;
    this.#repAt = 0;
    for (let m; out.length < max && (m = rx.peek()); ) {
      const n = m.bytes.length;
      if (at + n > this.#req.length) {
        const size = grown(this.#req.length, at + n);
        if (size > BATCH_BYTES_MAX && out.length > 0) break;
        // (the requests so far keep their views of the old one)
        this.#req = new Uint8Array(Math.max(size, n));
        at = 0;
      }
      this.#req.set(m.bytes, at);
      out.push(this.#req.subarray(at, at + n));
      at += n;
      m.release();
    }
    return out;
  }

  /** A reply of this batch: one that views wasm memory (p9FastView's) copied here, a promise or nothing as it is. */
  keep(reply) {
    if (!(reply instanceof Uint8Array)) return reply;
    const n = reply.length;
    if (this.#repAt + n > this.#rep.length) {
      const size = grown(this.#rep.length, this.#repAt + n);
      if (size > BATCH_BYTES_MAX) return reply.slice();
      this.#rep = new Uint8Array(size);
      this.#repAt = 0;
    }
    this.#rep.set(reply, this.#repAt);
    const kept = this.#rep.subarray(this.#repAt, this.#repAt + n);
    this.#repAt += n;
    return kept;
  }
}

/** `size` (BATCH_BYTES at least) doubled until it holds `need` bytes. */
function grown(size, need) {
  let s = Math.max(size, BATCH_BYTES);
  while (s < need) s *= 2;
  return s;
}

/** `target`'s 9P reply to `msg` (p9FastView where it has it: a WorkspaceFs; a WorkspaceClient has p9Fast), kept in `mem`. */
const p9Of = (target, msg, mem) => (target.p9FastView ? mem.keep(target.p9FastView(msg)) : target.p9Fast(msg));

/**
 * Moves batches from the engine's request ring through `handle(batch, tx, mem)` into its reply
 * ring. The batch's requests are views of `mem` (BatchMemory), valid until the next batch, and so
 * are the replies `mem.keep` made. `signal` ends it (a host session's detach; `engine`: the engine's detach-engine,
 * whose errors are the Worker's); `spinUs`: polls the ring this long before sleeping.
 */
async function pump(name, memory, fromEngine, toEngine, handle, { signal, spinUs = 0, engine = false } = {}) {
  const rx = new RingConsumer(memory, fromEngine);
  const tx = new RingProducer(memory, toEngine);
  const mem = new BatchMemory();
  const ended = () => stopping || signal?.aborted;
  // (no waitAsync: the polling, and the sleeps since the last batch)
  const spin = hasWaitAsync || spinUs === 0 ? spinUs : Math.max(spinUs, NO_WAIT_ASYNC_SPIN_US);
  let sleeps = 0;
  try {
    while (!ended()) {
      const batch = mem.drain(rx, 256);
      if (batch.length === 0) {
        if (spin > 0) {
          const until = performance.now() + spin / 1000;
          while (!rx.hasMessages() && performance.now() < until);
          if (rx.hasMessages()) continue;
        }
        await waitReadable(rx, hasWaitAsync ? { signal } : { signal, watchdogMs: Math.min(50, 2 ** sleeps++) });
        continue;
      }
      sleeps = 0;
      lastActive = performance.now();
      const replies = await handle(batch, tx, mem);
      if (!signal || engine) {
        for (const reply of replies) if (reply) await tx.pushAsync(reply);
        continue;
      }
      // A detached session's client may be gone: do not wait for room that never comes.
      for (const reply of replies) while (reply && !tx.tryPush(reply) && !ended()) await waitWritable(tx, reply.length, { signal });
    }
  } catch (e) {
    if (!stopping && !(engine && signal?.aborted)) post({ type: "error", message: `${name}: ${e?.message ?? e}`, ...(signal && !engine ? { client: name } : {}) });
  } finally {
    // Nothing writes a detached session's rings again: a wait left on them would keep them.
    releaseWaits(rx);
    releaseWaits(tx);
  }
}

/**
 * Page creates and deletes the guest replays for its inotify watchers (the SDK sends them to the
 * agent), tracked by path until the guest's own event for the path shows the replay done
 * (replays.js). A page write that asks to settle is answered after that: the replay of a create
 * hides the file for a moment, so a guest process started right after the write could miss it.
 * Page ops on a path being replayed wait for it.
 */
const replays = new Replays();
/** The guest speaks 9P (it mounted /workspace): page changes will be replayed. */
let guestMounted = false;

/** Absolute paths of the workspace's local paths (not shown to the page). */
let hidden = new Set();
const isHidden = (path) => [...hidden].some((h) => path === h || path.startsWith(`${h}/`));

/** A path relative to the workspace without "." / ".." components, or null. */
function relativePath(p) {
  const parts = String(p).split("/").filter((x) => x && x !== ".");
  return parts.length && !parts.includes("..") ? parts.join("/") : null;
}

/** A share's changes to its host sessions and its page ports (else dropped: nobody else sees them); `pages`: false, to these as pageEvents go. */
function flushShare(sh, pages = true) {
  const events = sh.fs?.takeEvents() ?? [];
  if (events.length && sh.hosts.size) toHosts(events, sh.hosts);
  if (!sh.pages.length) return;
  for (const e of events) sh.later.push(e);
  if (!sh.later.length || (!pages && sh.later.length < PAGE_BATCH && performance.now() - sh.postedAt < PAGE_MS)) return;
  sh.postedAt = performance.now();
  const out = sh.later;
  sh.later = [];
  for (const b of sh.pages) b(out);
}

/**
 * The stores' packs (init's workspace.packs, docs/design/workspace-packs.md): closed small files go into packs ("on"),
 * by default where it pays (packsByDefault); elsewhere no pack is made for new files, packs already there are read and
 * compacted at open ("off", the design's §2.1). true: "on" in every browser; false takes a store with packs back to the
 * format releases before 0.3.1 read ("unpack").
 */
let packsMode = "off";

/**
 * Where packs are on unless init's workspace.packs says otherwise: in WebKit where new files go through sync
 * access handles (a large quota: Safari, iOS 26; iOS 18, without createWritable), each of which it charges at least
 * 1 MiB of the quota until it measures the origin's files again, and in Firefox, which makes an OPFS file slowly
 * (nuxt's npm install from npm's cache took 39 s instead of 54), and in Chromium, where reading a file that has an
 * object of its own opens an OPFS handle for it, about 1 ms (30,000 files of a repository's sizes read in 2.4 s instead
 * of 7.3, written in 7.3 s instead of 11.3; nuxt's npm install 47 s either way). Not in WebKit with a small quota
 * (Linux: Playwright, GNOME Web, 1000 MiB), which charges createWritable's files their bytes (packs would only save
 * time there, 23 s instead of 27, while the bytes of files written again or deleted stay in their pack until it has no
 * file left or the next open).
 */
function packsByDefault() {
  if (isWebKit()) return !webkit?.writable;
  return true;
}

/** packs: false that could not take a store back (a full origin): releases before packs still refuse it. */
function warnUnpacked(name, fs) {
  if (packsMode === "unpack" && fs?.storeVersion === 2) log("warn", `${name}: packs: false could not take it back to the format releases before packs read (EIO there); it opens here as it is (docs/design/workspace-packs.md)`);
}

/** A share's WorkspaceFs, opened at first use (webpod-trees': its TreeShare, webpod-tools': its ToolStore, there from init on). */
function shareFs(sh) {
  if (sh.trees || sh.tools) return Promise.resolve(sh.fs);
  // A pod's stores are one tab's: a kept share (webpod-home) only where this tab holds the workspace, whose lock is the
  // pod's; in a tab another serves the workspace to, in memory, without its lock (which that tab takes: two tabs opening
  // at once each won one store before, both in part in memory). (One opened in memory here stays so once this tab takes
  // the workspace over.)
  const elsewhere = !!sh.store && !!workspace && workspace.ephemeral !== "";
  sh.opening ??= WorkspaceFs.openShare(podId, elsewhere ? "" : sh.store, sh.mountPoint, 0, 0, sh.mode, sh.msize, sh.maxBytes ?? 0, packsMode).then((fs) => {
    if (sh.store && !elsewhere) limitBuffered(fs);
    warnUnpacked(sh.id, fs);
    if (elsewhere) log("warn", `${sh.id}: in memory (the workspace is ${workspace.ephemeral === "shared" ? "another tab's" : workspace.ephemeral}): ${sh.mountPoint} does not persist in this tab`);
    else if (sh.store && fs.ephemeral) log("warn", `${sh.id}: in memory (${fs.ephemeral}): ${sh.mountPoint} does not persist in this tab`);
    if (fs.recovered) log("warn", `${sh.id}: its version 1 files (the guard of its packed format) could not be read: opened from its version 2 log, the guard written again`);
    sh.fs = fs;
    return fs;
  });
  return sh.opening;
}

/**
 * The webpod-tools share's store (src/tools.js): in the origin's OPFS (webpod-tools/), unless this is an ephemeral pod
 * without the origin's caches or OPFS does not work here (then it has none, and says so to wpm).
 */
async function openToolStore(msize) {
  let backend = null;
  if (!ephemeral || ephemeral.cache) {
    try {
      const root = await navigator.storage.getDirectory();
      backend = opfsBackend(await root.getDirectoryHandle("webpod-tools", { create: true }));
    } catch (e) {
      log("info", `webpod-tools: no store here (${e?.message ?? e}): tools go into each pod's $HOME`);
    }
  }
  const channel = backend && typeof BroadcastChannel === "function" ? new BroadcastChannel(TOOLS_CHANNEL) : null;
  const estimate = navigator.storage?.estimate ? () => navigator.storage.estimate() : null;
  return new ToolStore({ backend, locks: navigator.locks ?? null, log, msize, channel, estimate });
}

/** The changes made so far to the host sessions, the other tabs and the pages; `pages`: false, to the pages at most every PAGE_MS (pageEvents). */
function flushEvents(pages = true) {
  for (const sh of shares.values()) flushShare(sh, pages);
  if (!workspace) return;
  const all = workspace.takeEvents();
  if (all.length && hosts.size) toHosts(all);
  const raw = all.filter((e) => !isHidden(e.path));
  host?.broadcast(raw);
  // Other tabs' changes (page:<tab>, guest:<tab>) are, to this guest, made behind it like the page's; so are host
  // processes' (host:<client>), whose replays only become pending once the guest starts them (replays.js).
  const local = raw.map((e) => (e.origin === "page" || e.origin === "guest" ? e : { ...e, origin: "page", ...(e.origin.startsWith("host:") ? { host: true } : {}) }));
  const events = replays.record(local, guestMounted);
  if (!broadcasts.length) return;
  for (const e of events) pageEvents.push(e);
  if (!pageEvents.length || (!pages && pageEvents.length < PAGE_BATCH && performance.now() - pagePostedAt < PAGE_MS)) return;
  pagePostedAt = performance.now();
  const out = pageEvents;
  pageEvents = [];
  for (const b of broadcasts) b(out, replays.seq);
}

/** Workspace (or a share's) events to its host sessions: their generation words, then their event ports (unless quiet). */
function toHosts(events, sessions = hosts) {
  for (const h of sessions.values()) {
    if (!h) continue; // still attaching
    if (h.gen && events.some((e) => e.origin !== h.origin)) Atomics.add(h.gen, 0, 1);
    if (h.events && !(h.quiet && Atomics.load(h.quiet, 0) !== 0)) h.events.postMessage({ type: "events", events, ...(h.seq ? { seq: Atomics.add(h.seq, 0, 1) + 1 } : {}) });
  }
}

/** With host sessions, every change reaches them before its request is answered. */
function flushForHosts() {
  if (hosts.size) flushEvents(false);
}

/** How long a store at stop goes on once another FS Worker waits for the pod (it waits 3 s for the pod's lock). */
const WANTED_STORE_MS = 1000;
/** Whether another FS Worker waits for this pod's lock (volume.rs `lock_name`): a boot of the pod, here or in another tab. */
async function podWanted() {
  if (!podId || ephemeral) return false;
  const q = await self.navigator?.locks?.query().catch(() => null);
  return !!q?.pending?.some((l) => l.name === `webpod:pod:${podId}`);
}

/** What holds a pod's storage and does not answer, as the errors say it. */
const FROZEN_HOLDER = "a page in the back/forward cache or a frozen tab may hold it (iOS Safari keeps a page it left so, with its pod, unless the page's SDK let go of it there); close that tab, or end the browser, then reload";

/** Whether the FS Worker of another tab that holds the pod's workspace answers on its channel (tabs.js), `ms` at most. */
function holderAnswers(podId, ms = 1500) {
  return new Promise((resolve) => {
    const channel = new BroadcastChannel(`webpod:ws:${podId}`);
    const done = (answered) => {
      clearTimeout(timer);
      channel.postMessage({ t: "bye", from: tabId });
      channel.close();
      resolve(answered);
    };
    const timer = setTimeout(() => done(false), ms);
    channel.onmessage = ({ data }) => data?.t === "holder" && done(true);
    channel.postMessage({ t: "hello", from: tabId });
  });
}

/** Serves this tab's workspace to the pod's other tabs on `channel`. */
function startHost(podId, channel) {
  host = new WorkspaceHost(workspace, channel, { id: tabId, pod: podId, flush: () => flushEvents(), log });
}

/**
 * Another tab holds the workspace (its lock): served by it (tabs.js), and queued for the lock to
 * take the workspace over when that tab goes. Resolves to the WorkspaceClient, or null when no
 * holder answers (one that does not share: the workspace stays this tab's own, in memory).
 */
async function joinTabs(podId, args) {
  const channel = new BroadcastChannel(`webpod:ws:${podId}`);
  // Held while this tab lives: the holder learns when it is gone.
  navigator.locks.request(tabLock(podId, tabId), () => new Promise(() => {})).catch(() => {});
  const client = new WorkspaceClient(channel, { id: tabId, log });
  const takeover = WorkspaceFs.takeOver(...args, () => client.takeOver(), packsMode);
  let timer;
  const first = await Promise.race([
    client.found.then(() => "client"),
    takeover.then(() => "holder", () => "failed"),
    new Promise((resolve) => (timer = setTimeout(() => resolve("none"), HELLO_TIMEOUT_MS))),
  ]);
  clearTimeout(timer);
  if (first === "holder") {
    // The holder went meanwhile: this tab holds it now.
    client.detach();
    workspace = await takeover;
    limitBuffered(workspace);
    startHost(podId, channel);
    return workspace;
  }
  if (first !== "client") {
    client.detach();
    channel.close();
    takeover.then((ws) => ws.close(), () => {});
    return null;
  }
  takeover.then(
    (ws) => {
      if (workspace !== client) return void ws.close();
      limitBuffered(ws);
      flushEvents();
      // The calls made since the lock's grant (WorkspaceClient.takeOver) go to ws.
      client.detach("the workspace's holder changed", ws);
      workspace = ws;
      startHost(podId, channel);
      log("info", "workspace: taken over from the tab that held it");
      // Host sessions open here now (the page's hostExec runs node on the host from now on).
      post({ type: "workspace-held" });
    },
    (e) => {
      client.resume();
      log("warn", `workspace takeover: ${e?.message ?? e}`);
    },
  );
  return client;
}

/** Resolves once the replays of the page changes made so far are done (or given up). */
function settle() {
  flushEvents();
  return replays.settle();
}

/** Resolves once nothing on `paths` is being replayed (`read`: replays.js); undefined when nothing is. */
function clearOf(paths, read) {
  flushEvents();
  return replays.clear(paths, read);
}

/**
 * The guest's 9P batches on the workspace with an exclusive create (Tlcreate with O_EXCL: how the agent makes a
 * deleted path again to replay its delete) being answered now (guestInFlight), and a promise that none is
 * (guestIdle). A host request that reaches a path by name is decided on (replays.js) with none on its way: such a
 * batch is answered and its changes taken first, so that the replay it begins is seen before the host's request
 * goes, and nothing the guest sends later goes before it (one queue for both: P9Server's fifo).
 */
let guestInFlight = 0, guestIdleWaiters = [];
const guestIdle = () => (guestInFlight ? new Promise((resolve) => guestIdleWaiters.push(resolve)) : undefined);
/** Tlcreate with O_EXCL. */
function createsExclusive(msg) {
  if (msg[4] !== 14 || msg.length < 13) return false;
  const dv = new DataView(msg.buffer, msg.byteOffset, msg.byteLength);
  const at = 13 + dv.getUint16(11, true);
  return msg.length >= at + 4 && (dv.getUint32(at, true) & 0o200) !== 0;
}

/** Resolves once no replay of an entry of the directories `dirs` is pending (replays.js clearChildren). */
function clearChildrenOf(dirs) {
  flushEvents();
  return replays.clearChildren(dirs);
}

/**
 * The origin's storage not answering: WebKit's storage of a site left inconsistent (its website data deleted
 * in part) may never settle some calls, and the pod waited without a word. The first call of each kind (the OPFS
 * probe, a volume's Web Lock) gives up after init.storageTimeoutMs (default 10 s, webpod-fs); any other call of an
 * init step pending half as long again fails the step (StorageStall), which then opens in memory. After init, a call
 * pending twice as long is reported: a warning, and "storage-stalled" (the SDK ends a boot in progress).
 */
let storageTimeoutMs = 10000;
/** The storage calls reported stalled already (stalledStorageCalls). */
const stalledSeen = new Set();
class StorageStall extends Error {}
const seconds = (ms) => `${Math.round(ms / 100) / 10} s`;

/**
 * Init step `name`: `fn()`, reported to the host as this Worker's step (its "no reply to init" names it). Fails with
 * StorageStall once a storage call not reported yet is pending 1.5 x storageTimeoutMs; what `fn` gives later is
 * passed to `late` (closed).
 */
async function initStep(name, fn, late) {
  post({ type: "step", text: `init: ${name}` });
  let timer, stalled = false;
  const result = fn();
  result.then((v) => stalled && late?.(v), () => {});
  const stall = new Promise((_, reject) => {
    const check = () => {
      const [c] = stalledStorageCalls(storageTimeoutMs * 1.5, stalledSeen);
      if (!c) return void (timer = setTimeout(check, 250));
      stalled = true;
      reject(new StorageStall(`${c.what} did not answer in ${seconds(c.ms)}`));
    };
    timer = setTimeout(check, 250);
  });
  try {
    return await Promise.race([result, stall]);
  } finally {
    clearTimeout(timer);
    // Storage that stalled (here or in webpod-fs, which gives up on its own): what it left pending is known.
    if (storageStalled()) stalledStorageCalls(0, stalledSeen);
  }
}

/** An init step that opens storage: once the storage stalls in it, marked so (what opens next is in memory), and again. */
async function openStep(name, fn, late) {
  try {
    return await initStep(name, fn, late);
  } catch (e) {
    if (!(e instanceof StorageStall)) throw e;
    markStorageStalled(e.message);
    return initStep(name, fn, late);
  }
}

/**
 * Reports the storage calls pending 2 x storageTimeoutMs, each once, every 5 s at most: the longest of them as
 * storage-stalled, and a warning (at most one a minute, counting the others).
 */
function watchStalls() {
  let warned = -Infinity, others = 0;
  setInterval(() => {
    const [c, ...rest] = stalledStorageCalls(2 * storageTimeoutMs, stalledSeen);
    if (!c) return;
    post({ type: "storage-stalled", what: c.what, ms: c.ms, advice: STORAGE_ADVICE });
    others += rest.length;
    if (performance.now() - warned < 60000) return void others++;
    warned = performance.now();
    log("warn", `storage: ${c.what} has not answered for ${seconds(c.ms)}${others ? ` (nor ${others} other calls)` : ""}: ${STORAGE_ADVICE}`);
    others = 0;
  }, Math.min(5000, storageTimeoutMs / 2));
}

/** init's 9P devices (the workspace's, the shares'), after the image's block devices in a volumes message. */
const ninep = [];
/** init's volumes "later": what open-volumes opens; null otherwise (or once open). */
let volumesLater = null;
let initDataBackend = "auto";
/** What init found of the workspace (its ephemeral reason) and whether it restored a snapshot, for volumesReply. */
let initWorkspace = { wsEphemeral: "", restore: false };

/**
 * The volumes message (init's reply, open-volumes'): the devices (the image's block devices, then the 9P ones), why
 * storage is not persistent, dataFresh; sharePorts: fs-port serves the shares' page sides too (share: id).
 */
function volumesReply() {
  const { wsEphemeral, restore } = initWorkspace;
  const stalled = storageStalled();
  const dataEphemeral = !volumes?.ephemeral ? "" : initDataBackend === "memory" ? "memory" : stalled ? "stalled" : "locked";
  // dataFresh: nothing was ever written to the data disk (a new pod, not restored), so a boot
  // snapshot's data disk can replace it.
  const dataFresh = volumes !== null && volumes.dataFresh && !restore;
  // fresh: every store of the pod opened from the origin's storage here was new (its data disk never written, its
  // workspace without a log); false when one held data or another tab held it; unset when none was (in memory). The
  // SDK tells the pod's first boot in the origin from its storage gone since (pod.backend.storage.lost).
  const stores = ephemeral
    ? []
    : [
        volumes && (dataEphemeral === "" ? dataFresh : dataEphemeral === "locked" ? false : null),
        workspace && (wsEphemeral === "" ? workspace.fresh : wsEphemeral === "shared" || wsEphemeral === "locked" ? false : null),
      ].filter((s) => s === true || s === false);
  // indirect: large reads and writes may pass their data by descriptor into the engine memory
  // (docs/design/blk-indirect.md); the host enables it in the engine's device spec.
  const blocks = volumes
    ? [
        { serial: "webpod-root", sizeBytes: volumes.rootSize, readOnly: true, indirect: true },
        { serial: "webpod-data", sizeBytes: volumes.dataSize, readOnly: false, indirect: true },
      ]
    : [];
  return { type: "volumes", devices: [...blocks, ...ninep], ephemeral: { data: dataEphemeral, workspace: wsEphemeral, ...(ephemeral ? { pod: true } : {}), ...(stores.length ? { fresh: stores.every(Boolean) } : {}) }, dataFresh, sharePorts: true };
}

/** open-volumes: init's volumes "later" opened (the pod's guest attached), then its volumes message again. */
async function onOpenVolumes() {
  if (!volumes) {
    if (!volumesLater) throw new Error('open-volumes: no image to open (init without imageUrl, or not with volumes: "later")');
    const later = volumesLater;
    volumes = await later.open();
    volumesLater = null;
    if (later.prefetch !== false) prefetch(typeof later.prefetch === "string" ? later.prefetch : `${later.imageUrl}.prefetch.json`);
  }
  post(volumesReply());
}

/** The shares the image declares (build.json next to its imageUrl), [] for none, null when it cannot be read. */
async function imageShares(imageUrl) {
  let url = "build.json";
  try {
    url = new URL("build.json", new URL(imageUrl, self.location.href)).href;
    const res = await self.fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const shares = (await res.json()).shares;
    return Array.isArray(shares) ? shares.filter((id) => typeof id === "string") : [];
  } catch (e) {
    log("info", `init: the image's build.json (${url}) could not be read (${e?.message ?? e}): init.shares as given`);
    return null;
  }
}

/** init.shares with the image's declared ones, which this Worker serves, first, in their order; then the app's others. */
function withImageShares(given, declared) {
  if (!declared?.length) return given;
  const idOf = (s) => (typeof s === "string" ? s : s?.id);
  const ids = declared.filter((id) => SHARES[id]);
  const byId = new Map(given.map((s) => [idOf(s), s]));
  const added = ids.filter((id) => !byId.has(id));
  if (added.length) log("info", `init.shares: ${added.join(", ")} added, as the image's build.json declares (its boot snapshot's devices)`);
  return [...ids.map((id) => byId.get(id) ?? id), ...given.filter((s) => !ids.includes(idOf(s)))];
}

async function onInit(m) {
  if (typeof m.constrained === "boolean") constrainedHint = m.constrained;
  if (Number.isFinite(m.storageTimeoutMs) && m.storageTimeoutMs > 0) {
    storageTimeoutMs = Math.ceil(m.storageTimeoutMs);
    setStorageTimeoutMs(storageTimeoutMs);
  }
  const t0 = performance.now();
  // The packed image (webpod-build writes <image>.wpz) is read instead of the blob when present.
  // imageUrl null (or none): no disks (a host-only pod, docs/design/host-only.md): the workspace and the shares only.
  if (m.imageUrl == null && m.workspace === false && !m.shares?.length) throw new Error("init: no image, no workspace and no shares: nothing to serve");
  // (asked for at once, while the volumes open)
  const declared = m.imageUrl == null ? null : imageShares(m.imageUrl);
  const packedUrl = m.packedUrl === false ? null : (m.packedUrl ?? `${m.imageUrl}.wpz`);
  // An ephemeral pod (init.ephemeral): its data disk, workspace and shares in memory, its snapshots' index too; no lock
  // of the pod's, no other tabs. Its image's and boot snapshot's chunks go to the origin's shared caches (content
  // addressed: a later pod of the image downloads less), unless cache is false: then nothing to the origin's storage.
  ephemeral = m.ephemeral === true || (typeof m.ephemeral === "object" && m.ephemeral !== null) ? { maxBytes: Number(m.ephemeral?.maxBytes) || 0, cache: m.ephemeral?.cache !== false } : null;
  lazyPoison = m.lazyRamPoison === true;
  lazyStoreMs = typeof m.lazyRamStoreMs === "number" ? m.lazyRamStoreMs : LAZY_STORE_MS;
  const dataBackend = ephemeral ? "memory" : (m.dataBackend ?? "auto");
  // volumes "later" (a pod whose guest is attached later: docs/design/attach-guest.md): the image's volumes open at
  // open-volumes, not now; its build.json's shares are the device layout's already.
  const later = m.volumes === "later" && m.imageUrl != null;
  if (later && m.restore) throw new Error('init: restore needs the image\'s volumes (not volumes: "later")');
  const openVolumes = () => openStep("volumes", () => BlockVolumes.open(m.podId, m.imageUrl, m.manifestUrl ?? "", m.dataSize, dataBackend, m.onConflict ?? "fail", packedUrl, ephemeral ? ephemeral.cache : undefined), (v) => v.close()).catch(async (e) => {
    // Held after the wait for a page that is going: one that answers is open, one that does not is frozen.
    if (!/is already open in another tab or worker/.test(String(e?.message ?? e)) || (await holderAnswers(m.podId))) throw e;
    throw new Error(`pod ${JSON.stringify(m.podId)} is already open in another tab or worker, which does not answer: ${FROZEN_HOLDER}`);
  });
  volumes = m.imageUrl == null || later ? null : await openVolumes();
  volumesLater = later ? { open: openVolumes, dataBackend, prefetch: m.prefetch, imageUrl: m.imageUrl } : null;
  initDataBackend = dataBackend;
  const tVolumes = performance.now();
  const devices = ninep;
  let wsEphemeral = "";
  let tWorkspace = tVolumes;
  podId = m.podId;
  const packs = (m.workspace || {}).packs;
  packsMode = packs === true ? "on" : packs === false ? "unpack" : packsByDefault() ? "on" : "off";
  let late;
  const image = declared ? await Promise.race([declared, new Promise((r) => (late = setTimeout(r, IMAGE_SHARES_MS, "late")))]) : null;
  clearTimeout(late);
  if (image === "late") log("info", `init: the image's build.json did not answer within ${IMAGE_SHARES_MS / 1000} s more than its volumes: init.shares as given`);
  for (const s of withImageShares(m.shares ?? [], image === "late" ? null : image)) {
    const { id, maxBytes } = typeof s === "string" ? { id: s } : (s ?? {});
    const def = SHARES[id];
    if (!def) throw new Error(`init: unknown share ${id} (known: ${Object.keys(SHARES).join(", ")})`);
    if (shares.has(id)) continue;
    const msize = m.workspace?.msize ?? 512 * 1024;
    // (an ephemeral pod's $HOME in memory too, with the pod's limit)
    const store = ephemeral ? "" : def.store;
    const max = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : ephemeral && def.store ? ephemeral.maxBytes : 0;
    const limit = store === "" && max > 0 ? { maxBytes: Math.floor(max) } : {};
    const fs = def.trees ? new TreeShare(msize) : def.tools ? await openToolStore(msize) : null;
    shares.set(id, { id, ...def, store, ...limit, msize, fs, opening: null, hosts: new Map(), pages: [], later: [], postedAt: -Infinity });
  }
  if (m.workspace !== false) {
    const w = m.workspace ?? {};
    const msize = w.msize ?? 512 * 1024;
    const mountPoint = (w.mountPoint ?? "/workspace").replace(/\/+$/, "") || "/";
    const args = [m.podId, mountPoint, w.uid ?? 0, w.gid ?? 0, msize];
    wsOwner = { uid: w.uid ?? 0, gid: w.gid ?? 0 };
    workspace = ephemeral
      ? await WorkspaceFs.openMemory(...args, ephemeral.maxBytes, packsMode)
      : await openStep("workspace", () => WorkspaceFs.open(...args, packsMode), (ws) => ws.close());
    limitBuffered(workspace);
    warnUnpacked("workspace", workspace);
    if (workspace.ephemeral === "") startHost(m.podId, new BroadcastChannel(`webpod:ws:${m.podId}`));
    else if (workspace.ephemeral === "locked" && w.shareTabs !== false) {
      // Another tab of the pod holds it: shared with that one rather than in memory here.
      const own = workspace;
      const shared = await joinTabs(m.podId, args);
      if (shared) {
        await own.close();
        workspace = shared;
      }
    }
    wsEphemeral = workspace.ephemeral;
    // In memory: an empty /workspace here, not kept (what is in storage stays as it is). Stalled storage is said below.
    if (wsEphemeral === "locked") log("warn", `workspace: another tab or worker holds it (Web Lock webpod:ws:${m.podId})${w.shareTabs === false ? " and shareTabs is false" : ` and did not answer as its holder (${FROZEN_HOLDER})`}: it is in memory in this tab, empty and not kept; close the pod's other tabs (or wait for a page that is going) and reload`);
    else if (wsEphemeral === "no-opfs") log("warn", "workspace: the origin's storage (OPFS sync access handles) does not work here: it is in memory in this tab, empty and not kept");
    if (workspace.recovered) log("warn", "workspace: its version 1 files (the guard of its packed format) could not be read: opened from its version 2 log, the guard written again");
    // Kept on the guest's data disk (bind mounts the host makes): hidden from the page here.
    const localPaths = (w.localPaths ?? ["node_modules"]).map(relativePath).filter((p) => p !== null);
    hidden = new Set(localPaths.map((p) => `${mountPoint === "/" ? "" : mountPoint}/${p}`));
    devices.push({ class: "9p", id: "webpod-ws", msize, localPaths });
    // Also gives up replays without progress, waking what waits for them.
    setInterval(() => flushEvents(), 30);
    setInterval(periodicSync("workspace", () => workspace), 1000);
    setInterval(migrator("workspace", () => workspace), 1000);
    tWorkspace = performance.now();
  }
  // After the workspace's, in init.shares' order: the device layout of the image's boot snapshot.
  for (const sh of shares.values()) devices.push({ class: "9p", id: sh.id, msize: sh.msize, ...(sh.trees ? { trees: true } : { mountPoint: sh.mountPoint }), ...(sh.tools ? { tools: true } : {}) });
  // Their events reach their host sessions after each request; what no session takes is dropped here.
  if (shares.size && !workspace) setInterval(() => flushEvents(), 30);
  // webpod-home's (a share kept in OPFS), as the workspace's.
  for (const sh of shares.values()) if (sh.store) setInterval(periodicSync(sh.id, () => sh.fs), 1000);
  for (const sh of shares.values()) if (sh.store) setInterval(migrator(sh.id, () => sh.fs), 1000);
  if (isWebKit()) setInterval(() => performance.now() - lastActive < IDLE_GC_MS && (gcLitter = new ArrayBuffer(4096)), 1000);
  // Snapshots live in OPFS; without it (e.g. WebKit temporary profiles) they are unavailable.
  // An ephemeral pod's chunks in the origin's shared store are held from the sweep (which does not see its index) while
  // it lives: it holds the store's lock shared, as what stores chunks does.
  if (ephemeral?.cache) navigator.locks?.request(CHUNK_LOCK, { mode: "shared" }, () => new Promise(() => {})).catch(() => {});
  const openSnapshots = () => (ephemeral ? SnapshotStore.openEphemeral(m.podId, ephemeral.cache) : SnapshotStore.open(m.podId));
  snapshots = storageStalled() && !ephemeral ? null : await initStep("snapshots", openSnapshots).catch((e) => {
    if (e instanceof StorageStall) markStorageStalled(e.message);
    log("warn", `snapshots unavailable: ${e?.message ?? e}`);
    return null;
  });
  if (m.restore) {
    await initStep("restore", () => restoreSnapshot(m.restore, m.force === true)).catch((e) => {
      throw e instanceof StorageStall ? new Error(`restore ${m.restore}: ${e.message}; ${STORAGE_ADVICE}`) : e;
    });
  }
  const stalled = storageStalled();
  initWorkspace = { wsEphemeral, restore: !!m.restore };
  const reply = volumesReply();
  const dataEphemeral = reply.ephemeral.data;
  if (stalled) {
    // In memory, then: what this tab writes is gone with it.
    const what = [dataEphemeral === "stalled" && "the data disk", wsEphemeral === "stalled" && "the workspace"].filter(Boolean);
    log("warn", `storage: ${stalled}: ${what.length ? `${what.join(" and ")} in memory in this tab (not kept), ` : ""}no snapshots; ${STORAGE_ADVICE}`);
  }
  watchStalls();
  // Where an init's time goes (iOS took 200-400 ms more in 0.1.3 than in 0.1.2), with
  // the sync access handles Safari refused and the retries' waits.
  const ms = (a, b) => Math.round(b - a);
  const [retries, waited] = syncHandleRetries();
  const openRetried = workspace?.contentStats?.()?.failures?.openRetried ?? 0;
  log("info", `init ${ms(t0, performance.now())} ms (wasm ready ${ms(started, wasmReady)} ms after start): volumes ${ms(t0, tVolumes)} (${volumes?.openTimings ?? "none"}), workspace ${ms(tVolumes, tWorkspace)}, snapshots ${ms(tWorkspace, performance.now())}; sync handles retried ${retries} (${waited} ms), workspace opens retried ${openRetried}${webkit ? `; WebKit's quota ${webkit.quota === undefined ? "unknown" : `${Math.round(webkit.quota / 2 ** 20)} MiB (${Math.round(webkit.ms)} ms after start)`}: new files ${webkit.writable ? "with createWritable" : "through sync access handles"}` : ""}`);
  post(reply);
  if (volumes && m.prefetch !== false) prefetch(typeof m.prefetch === "string" ? m.prefetch : `${m.imageUrl}.prefetch.json`);
  // Chunks left by snapshots deleted in another tab, or by a page that went away mid-import: after the boot
  // (init.sweepChunksMs, default 60 s, after init), when the devices are quiet.
  if (!ephemeral) sweepChunks(typeof m.sweepChunksMs === "number" ? m.sweepChunksMs : 60000);
}

/**
 * Snapshot chunks are the origin's, shared by its pods (OPFS webpod-snapshot-chunks): what stores chunks
 * and then the snapshot that refers to them holds the Web Lock webpod:snapshot-chunks shared; the sweep of the
 * chunks no pod's snapshot refers to takes it exclusively, when nothing else holds it (the next one sweeps
 * otherwise). Without Web Locks nothing is swept.
 */
const CHUNK_LOCK = "webpod:snapshot-chunks";
function addingChunks(fn) {
  const locks = self.navigator?.locks;
  return locks ? locks.request(CHUNK_LOCK, { mode: "shared" }, fn) : fn();
}
/**
 * The background sweep's gate: true once the devices are quiet (as quiet()), false as soon as the Worker stops or
 * anything waits for the chunk lock (this pod's snapshot, another tab's import: they go first, a later sweep
 * finishes the job).
 */
async function sweepGate() {
  const t0 = performance.now();
  for (;;) {
    if (stopping) return false;
    const q = await self.navigator.locks.query().catch(() => null);
    if (q?.pending?.some((l) => l.name === CHUNK_LOCK)) return false;
    const now = performance.now();
    if (now - lastActive >= QUIET_MS || now - t0 >= QUIET_MAX_MS) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
}
/**
 * Sweeps now: `{ pods, kept, deleted, stopped }`, or null (no Web Locks, no OPFS; in the background, another tab
 * adds chunks or sweeps). In the background it reads each pod's snapshots and deletes each few chunks once the
 * devices are quiet (the pod's own work first; iOS's first access of each OPFS file costs 0.3-0.4 ms), and stops
 * when the Worker does or something waits for the lock.
 */
function sweepNow(background = true) {
  const locks = self.navigator?.locks;
  if (!locks || !snapshots) return Promise.resolve(null);
  return locks.request(CHUNK_LOCK, { mode: "exclusive", ...(background ? { ifAvailable: true } : {}) }, async (lock) => {
    if (!lock || stopping) return null;
    const t = performance.now();
    const r = await SnapshotStore.gcShared(background ? sweepGate : () => !stopping);
    if (r?.deleted || r?.stopped) log("info", `snapshot chunks: ${r.deleted} no pod's snapshot refers to deleted, ${r.kept} kept (${r.pods} pods, ${Math.round(performance.now() - t)} ms)${r.stopped ? "; stopped" : ""}`);
    return r;
  });
}
let sweepTimer = null;
function sweepChunks(delayMs) {
  clearTimeout(sweepTimer);
  sweepTimer = setTimeout(() => {
    sweepTimer = null;
    sweepNow().catch((e) => log("warn", `snapshot chunks sweep: ${e?.message ?? e}`));
  }, delayMs);
}

/**
 * Snapshot of the data disk and the workspace (crash-consistent per volume: each pauses its
 * request queue while it is copied). Records the root image so a restore can refuse a snapshot
 * taken on another image (the data disk holds the overlay's upper layer).
 */
function needSnapshots() {
  const stalled = storageStalled();
  if (!snapshots && stalled) throw new Error(`snapshots need the site's storage: ${stalled}; ${STORAGE_ADVICE}`);
  if (!snapshots) throw new Error("snapshots need OPFS, which does not work in this browser context");
}

async function takeSnapshot(name, meta = {}) {
  needSnapshots();
  const vols = volumes ? { data: await volumes.snapshotData() } : {};
  if (workspace) vols.workspace = await workspace.snapshot();
  // Without disks (a host-only pod) the image is NO_IMAGE: a pod with disks refuses it unless forced.
  return snapshots.save(name, Date.now(), { ...meta, image: volumes?.rootManifestId ?? NO_IMAGE }, vols);
}

async function restoreSnapshot(name, force) {
  needSnapshots();
  if (attached > 0) throw new Error("restore needs the pod stopped (before the engine attaches)");
  const info = (await snapshots.list()).find((s) => s.name === name);
  if (!info) throw new Error(`no snapshot ${name}`);
  if (!force && volumes && info.meta.image && info.meta.image !== volumes.rootManifestId) {
    throw new Error(info.meta.image !== NO_IMAGE ? `snapshot ${name} was taken on another image` : `snapshot ${name} was taken without disks (a host-only pod): it has no data disk for this one (force restores its workspace and leaves the data disk)`);
  }
  const data = await snapshots.manifest(name, "data");
  if (data && volumes) await volumes.restoreData(data);
  const ws = await snapshots.manifest(name, "workspace");
  restoredSession = null;
  if (ws && workspace) {
    // A memory snapshot's 9P session: the resumed guest's fids go on working (else it mounts again).
    const p9 = await snapshots.manifest(name, "p9");
    await workspace.restore(ws, p9 ? await snapshots.readBytes(p9) : undefined);
    if (p9) restoredSession = name;
  }
  return info;
}

/**
 * Memory snapshot (docs/design/snapshot.md, route (c)), with the guest stopped: guest RAM read
 * straight from the engine's memory, the engine's device state, the data disk and the
 * workspace, plus the binding metadata the resume will be checked against.
 */
/** A snapshot's image (its meta) when the FS Worker has no disks: it has no data disk either. */
const NO_IMAGE = "none";

/** Memory snapshots, their checks and restores need the disks (a guest). */
function needVolumes(what) {
  if (!volumes) throw new Error(`${what}: this FS Worker has no disks (init without an image)`);
}

async function takeMemorySnapshot(m) {
  needSnapshots();
  needVolumes("snapshot-memory");
  const ram = new Uint8Array(engineMemoryOf(m), m.ramOffset, m.ramSize);
  const vols = {
    ram: await snapshots.snapshotRam(ram),
    devstate: await snapshots.snapshotBytes(m.deviceState),
    data: await volumes.snapshotData(),
  };
  if (workspace) {
    // With the 9P session (fids, open files, readdir positions), which the guest RAM refers to.
    const ws = await workspace.snapshotWithSession();
    vols.workspace = ws.workspace;
    vols.p9 = await snapshots.snapshotBytes(ws.p9);
  }
  return snapshots.save(m.name, Date.now(), { ...m.meta, image: volumes.rootManifestId, kind: "memory" }, vols);
}

async function memoryMismatches(name, meta) {
  needSnapshots();
  needVolumes("a memory snapshot");
  return snapshots.checkBinding(name, { ...meta, image: volumes.rootManifestId });
}

/** Fills the (fresh) guest RAM from a memory snapshot and returns the device state. */
/**
 * The boot snapshot complete in this pod's snapshot store (its RAM and data disk stored, verified by an import that
 * downloaded nothing or stored by persistRam): the key the host gave its import (the published boot.json), in
 * webpod-pods/<pod>/boot-snapshot.key. A later boot of the same key skips the import (boot-snapshot-ready). Cleared
 * when an import starts and when a restore of the snapshot fails. Where the origin's OPFS cannot hold it (Safari's
 * private browsing, WebKit's temporary profiles, whose snapshot store is IndexedDB's), in the pod's snapshot store
 * (`values/`), deleted with it.
 */
const BOOT_KEY_FILE = "boot-snapshot.key";
/**
 * The boot snapshot's hot set (what a resume touches first) stored in this pod's store while the rest of its RAM is not
 * yet (a first boot's page gone as its RAM came in): the import's key, in webpod-pods/<pod>/boot-snapshot.hot. A later
 * boot of the same key resumes the snapshot, the rest of the RAM coming in as a first boot's does (boot-snapshot-ready's
 * `hot`). Cleared with the key.
 */
const BOOT_HOT_FILE = "boot-snapshot.hot";
/** The key of the import in progress or done in this Worker, written once its snapshot is complete. */
let bootKey = null;
async function bootKeyDir() {
  const root = await navigator.storage.getDirectory();
  return (await root.getDirectoryHandle("webpod-pods", { create: true })).getDirectoryHandle(podId, { create: true });
}
async function readBootKey(file = BOOT_KEY_FILE) {
  // (an ephemeral pod's snapshots are in memory: none complete from before)
  if (ephemeral) return null;
  try {
    const key = await (await (await (await bootKeyDir()).getFileHandle(file)).getFile()).text();
    if (key) return key;
  } catch {
    // (none in OPFS, or empty: a write it refused. The snapshot store's then, where OPFS could not hold it)
  }
  try {
    return (await snapshots?.getValue(file)) ?? null;
  } catch {
    return null;
  }
}
async function writeBootKey(key, file = BOOT_KEY_FILE) {
  if (typeof key !== "string" || !podId || ephemeral) return;
  try {
    const h = await (await bootKeyDir()).getFileHandle(file, { create: true });
    if (typeof h.createWritable === "function") {
      const w = await h.createWritable();
      await w.write(key);
      await w.close();
    } else {
      const s = await h.createSyncAccessHandle();
      try {
        const bytes = new TextEncoder().encode(key);
        s.truncate(0);
        s.write(bytes, { at: 0 });
        s.flush();
      } finally {
        s.close();
      }
    }
  } catch (e) {
    try {
      await snapshots.putValue(file, key);
    } catch (e2) {
      log("warn", `boot snapshot: its key not kept (${e?.message ?? e}; in the snapshot store: ${e2?.message ?? e2}): the next boot imports it again`);
    }
  }
}
async function clearBootKey() {
  if (ephemeral) return;
  for (const file of [BOOT_KEY_FILE, BOOT_HOT_FILE]) {
    try {
      await (await bootKeyDir()).removeEntry(file);
    } catch {
      // none
    }
    await snapshots?.deleteValue(file).catch(() => {});
  }
}
/** Once the imported RAM is stored: the snapshot is complete. */
const bootKeyAfterPersist = () => (bootKey !== null ? writeBootKey(bootKey) : undefined);

async function restoreMemory(m) {
  const mismatches = await memoryMismatches(m.name, m.meta ?? {});
  if (mismatches.length && !m.force) throw new Error(`snapshot ${m.name} does not match this machine: ${mismatches.join("; ")}`);
  const ram = new Uint8Array(engineMemoryOf(m), m.ramOffset, m.ramSize);
  // A prefetch-memory of the same snapshot made this a copy (restoreRam uses what it loaded).
  const bytes = await snapshots.restoreRam(await snapshots.manifest(m.name, "ram"), ram, m.fresh !== false);
  const ahead = prefetchedState?.name === m.name ? prefetchedState.deviceState : null;
  prefetchedState = null;
  const deviceState = ahead ?? (await snapshots.readBytes(await snapshots.manifest(m.name, "devstate")));
  // workspaceSession: the guest's 9P session was restored with the disks (init restore), so its
  // /workspace mount goes on as it was; else the host mounts it again.
  return { name: m.name, bytes, deviceState, workspaceSession: restoredSession === m.name };
}

/**
 * Reads a memory snapshot's RAM and device state ahead of restore-memory (while the engine starts); packed: the RAM
 * came from its pack, in one read.
 */
let prefetchedState = null;
async function prefetchMemory(name) {
  needSnapshots();
  // (a RAM left for a lazy restore: nothing in the store to read ahead)
  if (snapshots.lazyRamPending?.(name)) return { name, bytes: 0, lazy: true };
  const ram = await snapshots.manifest(name, "ram");
  if (!ram) throw new Error(`no memory snapshot ${name}`);
  const bytes = await snapshots.prefetchRam(ram);
  const packed = snapshots.prefetchedFromPack;
  prefetchedState = { name, deviceState: await snapshots.readBytes(await snapshots.manifest(name, "devstate")) };
  return { name, bytes, packed };
}

// Lazy RAM restore (docs/design/snapshot.md, "Lazy RAM restore"): the guest of a boot snapshot whose RAM importBoot left
// for later (`lazy`) runs while it comes in. The engine announces its RAM's lazy state with the RAM
// (src/include/qemu/webpod-lazy-ram.h): one resident bit per chunk, which this Worker sets once the chunk is written
// in place, and the chunks the engine waits for, which go ahead of the rest. That state's u32 words:
const LZ = { magic: 0, shift: 1, chunks: 2, armed: 3, demand: 4, failed: 5, waits: 6, waitMs: 7, bits: 8 };
const LAZY_MAGIC = 0x524c5057;
/**
 * The pack's order comes in one request at a time, read as it comes (each chunk handed on once it is in), of about
 * LAZY_SPAN_S of the rate the last one came at (LAZY_SPAN_MIN..LAZY_SPAN_MAX bytes; LAZY_SPAN_FIRST at first): requests
 * side by side share the link, and the one holding what the guest touches next came in last.
 */
const LAZY_SPAN_S = 1;
const LAZY_SPAN_FIRST = 1 << 20;
const LAZY_SPAN_MIN = 256 * 1024;
const LAZY_SPAN_MAX = 8 << 20;
/**
 * A chunk the engine waits for that no request holds yet is asked for at high priority, with the chunks after it in the
 * pack up to LAZY_AHEAD bytes (the guest's next touches are often there): this many requests at once. One that the
 * order's request holds waits for it (asked for again too, it took 20% more bytes at 10 Mbit/s, the guest up no sooner).
 */
const LAZY_URGENT = 4;
const LAZY_AHEAD = 256 * 1024;
/** A lazy RAM that makes no progress this long fails (the engine then ends, saying so): as long as the engine waits. */
const LAZY_STALL_MS = 30000;
/**
 * A network that is gone (a request that fails as fetch does without one: a TypeError; or navigator.onLine false) is
 * waited for, not counted: the requests try again after LAZY_OFFLINE_FIRST_MS, twice that each time up to
 * LAZY_OFFLINE_MAX_MS, and at once at the Worker's online event. Meanwhile the engine's waits have no deadline (its
 * lazy state's armed is 2: src/system/webpod-ram.c), the host is told (ram-offline, then ram-online) and the stall's
 * time does not count. A server's error (an HTTP status) still fails as before.
 */
const LAZY_OFFLINE_FIRST_MS = 1000;
const LAZY_OFFLINE_MAX_MS = 10000;
/** The lazy state's armed: chunks are missing (1); and the network is gone, the engine waits with no deadline (2). */
const ARMED = 1, ARMED_OFFLINE = 2;
const netDown = (e) => e?.name === "TypeError" || self.navigator?.onLine === false;
/** Resolves after ms, or at once at the Worker's online event, or when signal aborts. */
const untilOnline = (ms, signal) => new Promise((r) => {
  const done = () => { clearTimeout(t); self.removeEventListener?.("online", done); signal?.removeEventListener("abort", done); r(); };
  const t = setTimeout(done, ms);
  self.addEventListener?.("online", done);
  signal?.addEventListener("abort", done);
});
/** A lazy load still going after this long (a slow network: its writes wait for nothing) stores its chunks as they come. */
const LAZY_STORE_MS = 5000;
/** Chunks a lazy load's write-through stores per persistRam (then the marker of its hot set, if they make it). */
const LAZY_STORE_BATCH = 32;
/**
 * The write-through's few chunks at a time go in the devices' gaps: once they had no request for LAZY_STORE_QUIET_MS, or
 * after LAZY_STORE_QUIET_MAX_MS. Each few blocks this Worker for some ms of OPFS writes: stored from the load's 5 s on,
 * not in the gaps nor after the hot set, a first boot's guest was up 1 s later at 10 Mbit/s.
 */
const LAZY_STORE_QUIET_MS = 200;
const LAZY_STORE_QUIET_MAX_MS = 1000;
const storeGate = () => quiet(LAZY_STORE_QUIET_MS, LAZY_STORE_QUIET_MAX_MS);
/** init.lazyRamPoison (tests): the chunks not in yet hold this pattern, checked as each comes in (docs/design/snapshot.md). */
const LAZY_POISON = 0x9b5a3c71;
let lazyPoison = false;
/** LAZY_STORE_MS, or init.lazyRamStoreMs (tests). */
let lazyStoreMs = LAZY_STORE_MS;
/** The boot snapshot's RAM coming in for a lazy restore (startLazyRam), until all of it is in. */
let lazyRam = null;

/**
 * Reads the pack's range holding chunks `ks` (positions in `plan.order`, back to back in the pack) as it comes,
 * handing each one to `got(k, bytes, offset)` once all of its bytes are in; `onBytes(n)` as they come. `priority`
 * high for a chunk the engine waits for. A failed read goes again from the first chunk not handed on, 3 times without
 * progress at most.
 */
async function readChunks(plan, ks, urgent, signal, got, onBytes, net = null) {
  let from = 0, tries = 0, wait = LAZY_OFFLINE_FIRST_MS;
  for (;;) {
    const start = from;
    const offset = plan.offsets[ks[from]], last = ks[ks.length - 1];
    const len = plan.offsets[last] + plan.lens[last] - offset;
    try {
      const res = await fetch(plan.url, { headers: { Range: `bytes=${offset}-${offset + len - 1}` }, priority: urgent ? "high" : "low", signal });
      if (res.status !== 206 && res.status !== 200) throw new Error(`HTTP ${res.status}`);
      const reader = res.body.getReader();
      // (a server without ranges: the whole pack)
      let at = res.status === 206 ? offset : 0, have = 0, pieces = [];
      while (from < ks.length) {
        const { done, value } = await reader.read();
        if (done) throw new Error(`${plan.offsets[ks[from]] - offset} of ${len} bytes`);
        pieces.push(value);
        have += value.length;
        onBytes(value.length);
        for (let k = ks[from]; from < ks.length && have >= plan.offsets[k] + plan.lens[k] - at; k = ks[from]) {
          const all = pieces.length === 1 ? pieces[0] : concatBytes(pieces, have);
          const end = plan.offsets[k] + plan.lens[k] - at;
          got(k, all.subarray(plan.offsets[k] - at, end), plan.offsets[k]);
          pieces = [all.subarray(end)];
          have -= end;
          at += end;
          from++;
        }
      }
      if (res.status === 200) reader.cancel().catch(() => {});
      return;
    } catch (e) {
      if (signal.aborted) throw e;
      // (no network: waited for, not counted; net (loadLazyRam's) says it)
      if (net && netDown(e)) {
        net.down();
        await untilOnline(wait, signal);
        wait = Math.min(LAZY_OFFLINE_MAX_MS, wait * 2);
        continue;
      }
      tries = from > start ? 1 : tries + 1;
      if (tries >= 3) throw new Error(`${plan.url} bytes ${offset}+${len}: ${e?.message ?? e}`);
      await new Promise((r) => setTimeout(r, 500 * tries));
    }
  }
}

const concatBytes = (pieces, n) => {
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of pieces) out.set(p, (o += p.length) - p.length);
  return out;
};

/**
 * Starts loading snapshot `name`'s RAM, which importBoot left for a lazy restore: its chunks come in in the pack's
 * order (what a resume touches first) from its data disk's restore on, while the engine starts, and are kept until
 * restore-memory gives their place in the guest's memory (restoreMemoryLazy); from then on each is written there as
 * it comes in, the chunks the engine waits for first. `done` resolves once all of them are in.
 */
function startLazyRam(name) {
  stopLazyRam();
  const lr = { name, t0: performance.now(), ctl: new AbortController(), kept: new Map(), target: null, kick: null, error: null, decoded: 0, persisted: 0, offline: false };
  lr.planned = snapshots.lazyRamPlan(name);
  lr.done = lr.planned.then((plan) => loadLazyRam(lr, plan));
  lr.done.catch((e) => {
    lr.error = e;
    lr.ctl.abort();
  });
  // A load still going after LAZY_STORE_MS (a slow network) stores its chunks as they come in from then on, once its hot
  // set is in (before, the guest's resume needs this Worker).
  if (!ephemeral) lr.storeTimer = setTimeout(() => ((lr.through = true), lr.hotAt !== undefined && storeLazyRam(lr)), lazyStoreMs);
  lazyRam = lr;
  return lr;
}

/** Stops a lazy RAM load that no restore takes (a full restore instead, another import). */
function stopLazyRam() {
  clearTimeout(lazyRam?.storeTimer);
  lazyRam?.ctl.abort();
  lazyRam = null;
}

/**
 * A lazy load's write-through: the chunks in so far stored, LAZY_STORE_BATCH at a time with the Worker's other tasks in
 * between, until none is left (one that comes in meanwhile asks again). A page gone before all of the RAM is in then
 * leaves what came in to the next boot, and its hot set (markHot).
 */
async function storeLazyRam(lr) {
  if (lr.storing) return void (lr.again = true);
  lr.storing = true;
  try {
    for (;;) {
      lr.again = false;
      const n = Number(await snapshots.persistRam(storeGate, LAZY_STORE_BATCH)) || 0;
      lr.persisted += n;
      await markHot(lr);
      if (n < LAZY_STORE_BATCH && !lr.again) return;
    }
  } catch (e) {
    log("warn", `persist RAM: ${e?.message ?? e}`);
  } finally {
    lr.storing = false;
  }
}

/**
 * Once a lazy load's hot set is stored (all of its chunks in, and as many stored as came in up to its last), the marker
 * of it with the import's key (BOOT_HOT_FILE): the next boot resumes the snapshot even if the rest is not stored.
 */
function markHot(lr) {
  if (lr.hotMarked || lr.hotAt === undefined || lr.persisted < lr.hotAt || bootKey === null) return;
  lr.hotMarked = true;
  return writeBootKey(bootKey, BOOT_HOT_FILE);
}

/**
 * Loads `plan`'s chunks (lazyRamPlan): in the pack's order, a request at a time at low priority (readChunks); once a
 * restore took the load (`lr.target`), each chunk the engine waits for (its `wanted` bits) that no request holds yet
 * ahead, at high priority. Each chunk is verified (lazyRamDecode) as it comes in, and written once. Fails once nothing
 * has come in for LAZY_STALL_MS, or a request failed 3 times.
 */
async function loadLazyRam(lr, plan) {
  const n = plan.order.length;
  // A chunk's place in the order, by any of its indices (a chunk that repeats is loaded once).
  const at = new Map();
  plan.order.forEach((f, k) => at.set(f, k));
  for (const [f, others] of plan.copies) {
    const k = at.get(f);
    if (k !== undefined) for (const o of others) at.set(o, k);
  }
  const state = new Uint8Array(n); // 0: not asked for, 1: asked for, 2: in
  let left = n, next = 0, background = 0, urgentNow = 0, urgent = 0, rate = 0, progress = performance.now();
  // No network (readChunks: a request that failed for want of one): the engine's waits without a deadline, the host
  // told, the stall not counted; the first bytes that come again end it.
  const net = {
    down() {
      if (lr.offline) return;
      lr.offline = true;
      lr.offlineAt = performance.now();
      if (lr.target) Atomics.store(lr.target.lz, LZ.armed, ARMED_OFFLINE);
      log("warn", "lazy RAM: the network is gone; its chunks are waited for");
      post({ type: "ram-offline", name: lr.name });
    },
    up() {
      if (!lr.offline) return;
      lr.offline = false;
      if (lr.target && left > 0) Atomics.store(lr.target.lz, LZ.armed, ARMED);
      const ms = Math.round(performance.now() - lr.offlineAt);
      log("info", `lazy RAM: the network is back after ${ms} ms`);
      post({ type: "ram-online", name: lr.name, ms });
    },
  };
  lr.net = net;
  const inflight = new Set();
  // The hot set's chunks still to come (the pack's head, below plan.hotEnd); none: it is all in the store already.
  const hotEnd = plan.hotEnd ?? 0;
  let hotLeft = 0;
  for (let k = 0; k < n; k++) if (plan.offsets[k] < hotEnd) hotLeft++;
  if (hotLeft === 0) {
    lr.hotAt = 0;
    await markHot(lr);
  }
  const got = (k, bytes, offset) => {
    if (state[k] === 2) return;
    const [data] = snapshots.lazyRamDecode(lr.name, offset, bytes, Uint32Array.of(plan.order[k]));
    state[k] = 2;
    left--;
    // (decoded chunks are stored in the order they came in: the hot set once that many are)
    lr.decoded++;
    if (plan.offsets[k] < hotEnd && --hotLeft === 0) lr.hotAt = lr.decoded;
    if (lr.target) lr.target.put(plan.order[k], data);
    else lr.kept.set(plan.order[k], data);
    if (lr.through && lr.hotAt !== undefined) void storeLazyRam(lr);
  };
  // The chunks not asked for yet from position `from` on, back to back in the pack, up to `max` bytes.
  const run = (from, max) => {
    const ks = [from];
    let len = plan.lens[from];
    for (let k = from + 1; k < n && state[k] === 0 && plan.offsets[k] === plan.offsets[k - 1] + plan.lens[k - 1] && len + plan.lens[k] <= max; k++) {
      ks.push(k);
      len += plan.lens[k];
    }
    return ks;
  };
  const ask = (ks, now) => {
    for (const k of ks) state[k] = 1;
    if (now) urgent++, urgentNow++;
    else background++;
    const t0 = performance.now();
    let bytes = 0;
    const entry = readChunks(plan, ks, now, lr.ctl.signal, got, (b) => ((bytes += b), (progress = performance.now()), net.up()), net)
      .finally(() => {
        inflight.delete(entry);
        if (now) urgentNow--;
        else {
          background--;
          const s = (performance.now() - t0) / 1000;
          if (s > 0.05) rate = bytes / s;
        }
      });
    entry.catch(() => {}); // (the loop sees it fail)
    inflight.add(entry);
  };
  // The chunks the engine waits for (wanted, not resident) that no request holds.
  const waitedFor = (t) => {
    const out = [];
    for (let w = 0; w < t.words; w++) {
      let v = Atomics.load(t.lz, LZ.bits + t.words + w) & ~Atomics.load(t.lz, LZ.bits + w);
      while (v) {
        const b = 31 - Math.clz32(v & -v);
        v &= v - 1;
        const k = at.get(w * 32 + b);
        if (k !== undefined && state[k] === 0) out.push(k);
      }
    }
    return out;
  };
  while (left > 0) {
    const t = lr.target;
    // (read before the wanted bits: a demand made after them wakes the wait below at once)
    const demand = t ? Atomics.load(t.lz, LZ.demand) : 0;
    if (t) {
      for (const k of waitedFor(t)) {
        if (urgentNow >= LAZY_URGENT) break;
        if (state[k] === 0) ask(run(k, plan.lens[k] + LAZY_AHEAD), true);
      }
    }
    while (next < n && state[next] !== 0) next++;
    if (background === 0 && next < n) ask(run(next, rate ? Math.min(LAZY_SPAN_MAX, Math.max(LAZY_SPAN_MIN, rate * LAZY_SPAN_S)) : LAZY_SPAN_FIRST), false);
    if (inflight.size === 0) throw new Error(`${left} chunks not asked for`);
    const w = t && typeof Atomics.waitAsync === "function" ? Atomics.waitAsync(t.lz, LZ.demand, demand, 1000) : null;
    const wake = w ? (w.async ? w.value : Promise.resolve()) : new Promise((r) => ((lr.kick = r), setTimeout(r, t ? 20 : 1000)));
    await Promise.race([...inflight, wake]);
    // (no network: no stall; its time counts from its end)
    if (lr.offline) progress = performance.now();
    else if (performance.now() - progress > LAZY_STALL_MS) throw new Error(`no progress for ${LAZY_STALL_MS / 1000} s`);
  }
  return { chunks: n, bytes: plan.lens.reduce((s, l) => s + l, 0), urgent };
}

/**
 * Restores memory snapshot `m.name` lazily into the engine's RAM (`m.lazyOffset`, its lazy state): the zero chunks,
 * those in the store and those in already at once, the rest as they come in, the guest running (startLazyRam).
 * Resolves to what restoreMemory resolves to, with `lazy: { missing, bytes }`, or to null where the engine's lazy
 * state does not fit the snapshot (a full restore then).
 */
async function restoreMemoryLazy(m) {
  const mismatches = await memoryMismatches(m.name, m.meta ?? {});
  if (mismatches.length && !m.force) throw new Error(`snapshot ${m.name} does not match this machine: ${mismatches.join("; ")}`);
  const memory = engineMemoryOf(m);
  const head = new Int32Array(memory, m.lazyOffset, LZ.bits);
  const lr = lazyRam?.name === m.name ? lazyRam : startLazyRam(m.name);
  const plan = await lr.planned;
  if ((Atomics.load(head, LZ.magic) >>> 0) !== LAZY_MAGIC || 2 ** Atomics.load(head, LZ.shift) !== plan.chunkSize || Atomics.load(head, LZ.chunks) !== plan.chunks) return null;
  const words = Math.ceil(plan.chunks / 32);
  const lz = new Int32Array(memory, m.lazyOffset, LZ.bits + 2 * words);
  const ram = new Uint8Array(memory, m.ramOffset, m.ramSize);
  const cs = plan.chunkSize;
  const copies = new Map(plan.copies.map(([first, others]) => [first, others]));
  const all = (first) => [first, ...(copies.get(first) ?? [])];
  const resident = (i) => (Atomics.load(lz, LZ.bits + (i >> 5)) & (1 << (i & 31))) !== 0;
  const poison = (i) => new Uint32Array(memory, m.ramOffset + i * cs, Math.min(cs, m.ramSize - i * cs) / 4);
  let violations = 0, poisoned = false;
  const put = (first, data) => {
    for (const i of all(first)) {
      // (once in, the guest's: never written again)
      if (resident(i)) continue;
      if (poisoned && poison(i).some((x) => x !== LAZY_POISON)) {
        violations++;
        log("warn", `lazy RAM: chunk ${i} was written before it was in`);
      }
      ram.set(data, i * cs);
      Atomics.or(lz, LZ.bits + (i >> 5), 1 << (i & 31));
      Atomics.notify(lz, LZ.bits + (i >> 5));
    }
  };
  for (const i of plan.zero) Atomics.or(lz, LZ.bits + (i >> 5), 1 << (i & 31));
  const local = Array.from(plan.local);
  for (let k = 0; k < local.length; k += 32) {
    const got = await snapshots.lazyRamRead(m.name, local.slice(k, k + 32));
    got.forEach((d, j) => put(local[k + j], d));
  }
  const deviceState = await snapshots.readBytes(await snapshots.manifest(m.name, "devstate"));
  if (lr.error) throw lr.error;
  if (lazyPoison) {
    for (const f of plan.order) for (const i of all(f)) poison(i).fill(LAZY_POISON);
    poisoned = true;
  }
  // From here on what comes in goes into place (no await until the engine's waits are armed).
  lr.target = { lz, words, put };
  for (const [f, d] of lr.kept) put(f, d);
  lr.kept.clear();
  const missing = plan.order.reduce((s, f) => s + all(f).filter((i) => !resident(i)).length, 0);
  const bytes = plan.order.reduce((s, f, k) => s + (resident(f) ? 0 : plan.lens[k]), 0);
  if (missing > 0) Atomics.store(lz, LZ.armed, lr.offline ? ARMED_OFFLINE : ARMED);
  lazyRamMissing = missing > 0;
  lr.kick?.();
  lr.done.then(
    (r) => {
      Atomics.store(lz, LZ.armed, 0);
      if (lazyRam === lr) lazyRam = null;
      lazyRamMissing = false;
      snapshots.lazyRamDone(m.name);
      if (missing > 0) post({ type: "ram-loaded", name: m.name, ms: Math.round(performance.now() - lr.t0), waits: Atomics.load(lz, LZ.waits), waitMs: Atomics.load(lz, LZ.waitMs), ...r, ...(lazyPoison ? { poisonViolations: violations } : {}) });
      clearTimeout(lr.storeTimer);
      // (as a full restore's: stored once the pod is quiet, then its pack; a load done before its write-through, a fast
      // network's: its hot set first in the devices' gaps, then its marker: at once, the guest was up 0.4 s later
      // unthrottled; once quiet, it was not stored within 5 s of the guest being up)
      if (ephemeral) snapshots.discardUnpersisted();
      else {
        const hot = lr.hotMarked || lr.hotAt === undefined ? 0 : Math.max(0, lr.hotAt - lr.persisted);
        (hot > 0 ? snapshots.persistRam(storeGate, hot).then((n) => ((lr.persisted += Number(n) || 0), markHot(lr))) : Promise.resolve())
          .then(() => snapshots.persistRam(quiet)).then(bootKeyAfterPersist).then(() => snapshots.packRam(quiet)).catch((e) => log("warn", `persist RAM: ${e?.message ?? e}`));
      }
    },
    (e) => {
      if (lazyRam === lr) lazyRam = null;
      // The engine's waits end with it (src/system/webpod-ram.c): the pod with an error, not stuck.
      Atomics.store(lz, LZ.failed, 5);
      for (let w = 0; w < words; w++) Atomics.notify(lz, LZ.bits + w);
      if (stopping) return;
      // (the host says it: the SDK's boot falls back to a cold one, or the pod's engine ends with it)
      post({ type: "ram-failed", name: m.name, message: `guest RAM: ${e?.message ?? e}` });
    },
  );
  return { name: m.name, bytes: 0, deviceState, workspaceSession: restoredSession === m.name, lazy: { missing, bytes } };
}

/** Warms the root image from its boot profile (webpod-build prefetch), in the background. */
async function prefetch(url) {
  let list;
  try {
    const r = await fetch(url);
    if (!r.ok) return;
    list = await r.json();
  } catch {
    return;
  }
  if (list?.manifest !== volumes.rootManifestId || !Array.isArray(list.chunks)) {
    log("warn", `prefetch list ${url} does not match the image; ignored`);
    return;
  }
  // Small batches: guest reads queue behind each one.
  for (let i = 0; i < list.chunks.length && !stopping; i += 8) {
    try {
      await volumes.prefetch(Uint32Array.from(list.chunks.slice(i, i + 8)));
    } catch (e) {
      log("warn", `prefetch: ${e?.message ?? e}`);
      return;
    }
  }
}

/** An Rlerror reply, and its errno (0: none). */
const isError = (reply) => reply instanceof Uint8Array && reply[4] === 7;
const errnoOf = (reply) => (isError(reply) && reply.length >= 11 ? new DataView(reply.buffer, reply.byteOffset).getUint32(7, true) : 0);
const ENOENT = 2, EIO = 5, EEXIST = 17, ENOTEMPTY = 39;
/** The Rlerror reply to request `msg` (its tag), errno `errno`. */
function rlerror(msg, errno) {
  const r = new Uint8Array(11), v = new DataView(r.buffer);
  v.setUint32(0, 11, true);
  r[4] = 7;
  r.set(msg.subarray(5, 7), 5);
  v.setUint32(7, errno, true);
  return r;
}
/** By-name requests that make a path: lcreate, symlink, mknod, link, mkdir. */
const MAKES = new Set([14, 16, 18, 70, 72]);
/**
 * What a replay in the guest fails a by-name request with for a moment (retryReplayed): ENOENT (its path renamed
 * away), EEXIST (a path made again by the replay of its delete, which a create meets), ENOTEMPTY (an entry of a
 * directory being removed, or renamed over, there for a moment: a deleted path made again, a file linked back while
 * its temporary name is there too). node's rimraf removes a directory first, so most ENOTEMPTYs are its own.
 */
const replayFailed = (msg, reply) => {
  if (!BY_NAME.has(msg[4])) return false;
  const e = errnoOf(reply);
  return e === ENOENT || e === ENOTEMPTY || (e === EEXIST && MAKES.has(msg[4]));
};
/** What a request that failed so waits for: the replays on its paths (ENOENT, EEXIST), or of their entries (ENOTEMPTY). */
const gateOf = (paths, errno) => (errno === ENOTEMPTY ? clearChildrenOf(paths) : clearOf(paths, true));
/** How often one request goes again, each time after a replay it waited for (the guest replays one path at a time). */
const REPLAY_RETRIES = 16;

/**
 * A host batch's by-name request answered ENOENT because the guest had just begun to replay its path (its rename to
 * <path>.~wp was queued ahead of the request, or answered and not yet seen), EEXIST because the replay of the path's
 * delete has made it again for a moment (a create of it: npm ci writing a file it removed), or ENOTEMPTY because such a
 * path is under the directory (rmdir, a rename over the directory: npm ci's removal of node_modules while a guest
 * process watches the project): once that replay is done, it goes again, and so do the batch's requests after it that
 * failed (on it, maybe); a failed request changed nothing, and a batch's requests are concurrent anyway. Only these
 * errors cost anything here, and an ENOTEMPTY only while one of the directory's entries is being replayed.
 */
async function retryReplayed(view, batch, replies) {
  const first = replies.findIndex((r, i) => replayFailed(batch[i], r));
  if (first < 0) return;
  // (the guest's changes taken: a replay it has begun is pending now; the pages get theirs as usual, or from the wait)
  flushEvents(false);
  if (!replays.busy) return;
  let retried = false;
  for (let i = first; i < batch.length; i++) {
    if (!isError(replies[i])) continue;
    let again = retried;
    for (let n = 0; n < REPLAY_RETRIES && replayFailed(batch[i], replies[i]); n++) {
      // No paths: its fid is gone (clunked later in the batch, or by a request that failed): nothing to wait for.
      const reach = await view.p9Paths(batch[i]);
      const gate = reach && gateOf(reach.paths, errnoOf(replies[i]));
      if (!gate) break;
      await gate;
      retried = true;
      again = false;
      replies[i] = await view.p9Fast(batch[i]);
    }
    if (again) replies[i] = await view.p9Fast(batch[i]);
  }
}

/** A host process's 9P session (see the top of this file): of the workspace, or of share `sh`. */
async function attachHost(m, sh) {
  const client = String(m.client);
  const sessions = sh ? sh.hosts : hosts;
  if (sessions.has(client)) throw new Error("session already open");
  if (sh?.trees) throw new Error(`${sh.id} serves the guest only`);
  if (!sh && typeof workspace?.forHost !== "function") throw new Error("host sessions need the tab that holds the workspace");
  // Taken before the share opens: a second attach of the client fails at once.
  sessions.set(client, null);
  let target;
  try {
    target = sh ? await shareFs(sh) : workspace;
  } catch (e) {
    sessions.delete(client);
    throw e;
  }
  const id = (v, d) => (Number.isInteger(v) && v >= 0 && v < 2 ** 32 ? v : d);
  const groups = Array.isArray(m.groups) ? m.groups.filter((g) => id(g, -1) >= 0) : [];
  const owner = sh ? { uid: 0, gid: 0 } : wsOwner;
  const view = target.forHost(client, id(m.uid, owner.uid), id(m.gid, owner.gid), Uint32Array.from(groups));
  const word = (offset) => (Number.isInteger(offset) ? new Int32Array(m.memory, offset, 1) : null);
  const gen = word(m.gen);
  const seq = m.events ? word(m.eventSeq) : null;
  const quietWord = m.events ? word(m.quiet) : null;
  const abort = new AbortController();
  // WEBPOD_HOST_STATS' account of the session's requests (serveOf): an Int32 its process sets, then [count, ms] by type.
  const prof = Number.isInteger(m.prof) ? { on: new Int32Array(m.memory, m.prof, 1), tab: new Float64Array(m.memory, m.prof + 8, 512), last: 0 } : null;
  const h = { origin: `host:${client}`, view, gen, events: m.events ?? null, seq, quiet: quietWord, abort, prof };
  sessions.set(client, h);
  const spinUs = typeof m.spinUs === "number" && m.spinUs >= 0 ? m.spinUs : HOST_SPIN_US;
  if (sh) {
    pumps.push(pump(client, m.memory, m.fromEngine, m.toEngine, async (batch, tx, mem) => {
      const replies = await Promise.all(batch.map(serveOf(h, mem)));
      flushShare(sh, false);
      return replies;
    }, { signal: abort.signal, spinUs }));
    post({ type: "ready", id: sh.id, client });
    return;
  }
  pumps.push(pump(client, m.memory, m.fromEngine, m.toEngine, async (batch, tx, mem) => {
    // The guest's changes first (guestIdle): a replay it has just begun (a deleted path made again, which a host
    // process must not open and write: the agent removes it after) makes this batch take the replays' way.
    await guestIdle();
    flushEvents(false);
    let replies;
    const serve = serveOf(h, mem);
    if (!replays.busy) replies = await Promise.all(batch.map(serve));
    else {
      // The guest replays page and host changes for its watchers (replays.js): a created file is
      // renamed away to <path>.~wp for a moment, where the host's lookups find it (P9Server), and a
      // deleted path is created again for a moment. One at a time, a request that changes a path
      // being replayed by name, or looks up one whose delete is, waits for that replay (clearOf).
      replies = [];
      for (const msg of batch) {
        // Decided with no guest batch on its way, and sent right after (guestIdle).
        for (let gate = true; gate || guestInFlight; ) {
          await guestIdle();
          const reach = replays.busy && BY_NAME.has(msg[4]) ? await view.p9Paths(msg) : undefined;
          if (guestInFlight) continue;
          const wait = reach && (!reach.read || reach.paths.some((p) => replays.pendingType(p) === "delete"));
          gate = wait && clearOf(reach.paths, true);
          if (gate) await gate;
        }
        replies.push(await serve(msg));
      }
    }
    await retryReplayed(view, batch, replies);
    flushEvents(false);
    return replies;
  }, { signal: abort.signal, spinUs }));
  post({ type: "ready", id: "webpod-ws", client });
}

/**
 * How a host session `h` serves a batch's requests: p9Of each, and while its process profiles (WEBPOD_HOST_STATS:
 * attach's prof, the byte offset of an Int32 the process sets then, and 8 bytes on of [count, ms] by 9P message type,
 * 256 Float64 pairs) each one's count and ms added to its type's, before its reply goes. A reply ready at once takes the
 * time of its call; one that waited (an OPFS call, or the requests before it, which the workspace serves in order) from
 * its call, or from the end of the one before when that came later, to its own.
 */
function serveOf(h, mem) {
  const view = h.view, p = h.prof;
  if (!p || !Atomics.load(p.on, 0)) return (msg) => p9Of(view, msg, mem);
  return (msg) => {
    const t = performance.now(), i = msg[4] * 2, r = p9Of(view, msg, mem);
    if (!(r instanceof Promise)) {
      p.tab[i]++;
      p.tab[i + 1] += performance.now() - t;
      return r;
    }
    return r.then((x) => {
      const now = performance.now();
      p.tab[i]++;
      p.tab[i + 1] += now - Math.max(t, p.last);
      p.last = now;
      return x;
    });
  };
}

/** Ends a host session (of the workspace, or of share `id`): its pump, its fids, its event port. */
async function detachHost(client, id) {
  const sh = id === undefined || id === "webpod-ws" ? null : shares.get(id);
  if (sh === undefined) throw new Error(`no share ${id}`);
  const sessions = sh ? sh.hosts : hosts;
  const h = sessions.get(client);
  if (!h) throw new Error("no such session");
  sessions.delete(client);
  h.abort.abort();
  // Queued after the requests of the batch in progress, if any: the pump takes no more.
  await h.view.p9Reset();
  flushEvents();
  h.events?.close();
  post({ type: "detached", ...(sh ? { id: sh.id } : {}), client });
}

/** The engine's memory: the last one this Worker got (see the top), kept as each message comes. */
let engineMemory = null;
const ENGINE_MEMORY = new Set(["attach", "snapshot-memory", "restore-memory"]);
/** m's memory, else the engine's (a host session's attach has its own). */
function engineMemoryOf(m) {
  const memory = m.memory ?? engineMemory;
  if (!memory) throw new Error("no engine memory");
  return memory;
}

function onAttach(m) {
  const id = m.serial ?? m.id;
  const sh = shares.get(id);
  if ((id === "webpod-ws" || sh) && m.client !== undefined) {
    attachHost(m, sh).catch((e) => post({ type: "error", client: m.client, message: `attach ${m.client}: ${e?.message ?? e}` }));
    return;
  }
  const memory = engineMemoryOf(m);
  if (sh) {
    // Opened at the guest's first request: nothing is created for a pod that never mounts it.
    pumps.push(pump(id, memory, m.fromEngine, m.toEngine, async (batch, tx, mem) => {
      const fs = sh.fs ?? (await shareFs(sh));
      const replies = await Promise.all(batch.map((msg) => p9Of(fs, msg, mem)));
      if (sh.hosts.size) flushShare(sh, false);
      return replies;
    }, { signal: engineAbort.signal, engine: true }));
    attached++;
    post({ type: "ready", id });
    return;
  }
  if (id === "webpod-ws") {
    if (!workspace) throw new Error("attach webpod-ws: workspace disabled in init");
    pumps.push(pump(id, memory, m.fromEngine, m.toEngine, async (batch, tx, mem) => {
      guestMounted = true;
      const making = hosts.size > 0 && batch.some(createsExclusive);
      if (making) guestInFlight++;
      try {
        // p9FastView answers most requests synchronously; the others (OPFS calls that wait) as promises. One that fails
        // (a WorkspaceClient's call in flight when the holder goes: EIO; a throw) is answered so: an unanswered request,
        // and the pump gone with it, left the guest's /workspace waiting for good.
        const failed = (msg, e) => rlerror(msg, Math.abs(e?.errno) || EIO);
        const replies = await Promise.all(batch.map((msg) => {
          let reply;
          try {
            reply = p9Of(workspace, msg, mem);
          } catch (e) {
            return failed(msg, e);
          }
          return reply instanceof Promise ? reply.catch((e) => failed(msg, e)) : reply;
        }));
        // A replay may just have finished; host sessions see the guest's changes at once.
        if (replays.busy || hosts.size) flushEvents(false);
        return replies;
      } finally {
        if (making && --guestInFlight === 0) {
          const waiting = guestIdleWaiters;
          guestIdleWaiters = [];
          for (const resolve of waiting) resolve();
        }
      }
    }, { signal: engineAbort.signal, engine: true }));
  } else if (id === "webpod-root" || id === "webpod-data") {
    needVolumes(`attach ${id}`);
    const tx = new RingProducer(memory, m.toEngine);
    volumes.setMaxRead(id, tx.maxMessageLen - COMPLETION_HEADER);
    volumes.setEngineMemory(memory);
    pumps.push(pump(id, memory, m.fromEngine, m.toEngine, async (batch) => volumes.handle(id, batch), { signal: engineAbort.signal, engine: true }));
  } else {
    throw new Error(`attach: unknown device ${id}`);
  }
  attached++;
  post({ type: "ready", ...(m.serial ? { serial: m.serial } : { id }) });
}

/**
 * The engine is gone, the pod is not (its page and host processes go on with the workspace and the shares): the
 * engine's pumps end, the next engine's attach starts new ones on its rings.
 */
function onDetachEngine() {
  engineAbort.abort();
  engineAbort = new AbortController();
  attached = 0;
  guestMounted = false;
  post({ type: "engine-detached" });
}

/**
 * The host stops this Worker. `quick`: the page is going into the back/forward cache, spinning on `done` before it is
 * frozen (two Int32s: [0] set to 1 once the ring waits are settled, so that it may terminate this Worker, [1] to 1 once
 * stopped, 2 if that failed). What can wait is left undone (the RAM of a boot snapshot it resumed from, downloaded again
 * at the next boot). WebKit does part of a Worker's storage and Web Locks on the page's thread, which spins: there the
 * stop gets as far as it can, and the page terminates this Worker once its waits are settled.
 */
async function onStop({ quick = false, done } = {}) {
  const word = done instanceof SharedArrayBuffer ? new Int32Array(done) : null;
  const settled = () => {
    if (!word) return;
    Atomics.store(word, 0, 1);
    Atomics.notify(word, 0);
  };
  try {
    await stop(quick === true, settled);
    if (word) Atomics.store(word, 1, 1);
  } finally {
    if (word && Atomics.load(word, 1) === 0) Atomics.store(word, 1, 2);
    if (word) Atomics.notify(word, 1);
  }
}

async function stop(quick, settled = () => {}) {
  stopping = true;
  clearTimeout(sweepTimer);
  // A RAM not all in (a lazy restore still loading, or one whose load failed): what came in is stored, but the boot
  // snapshot is not complete in the store.
  const ramIncomplete = lazyRamMissing;
  const lr = lazyRam;
  stopLazyRam();
  // The ring waits have no timeout: wake the pumps now, and settle every wait before the host
  // terminates this Worker.
  await settleWaits();
  await Promise.allSettled(pumps);
  settled();
  // An imported boot snapshot's RAM: stored if the pod resumed from it, else dropped (a cold boot
  // follows; the next import downloads what the store lacks). The host waits longer for a store that completes the
  // snapshot for the next boot (storing): not for a RAM not all in, whose next boot is cold anyway. Once another FS
  // Worker waits for the pod (a boot of it, which waits 3 s for its lock), WANTED_STORE_MS more at most: then the store
  // stops at its next few chunks and this one lets go, that boot cold as it would be without the store.
  if (ramResumed && !quick && snapshots) {
    if (!ramIncomplete) post({ type: "storing", what: "the boot snapshot's RAM" });
    let cut;
    const wanted = new Promise((r) => (cut = r));
    let checked = -Infinity;
    let since = null;
    // (before each few chunks; once cut, the store waits for ever and this Worker ends)
    const gate = async () => {
      if (since === null && performance.now() - checked >= 200) {
        checked = performance.now();
        if (await podWanted()) since = performance.now();
      }
      if (since === null || performance.now() - since < WANTED_STORE_MS) return;
      cut();
      return new Promise(() => {});
    };
    // (a RAM not all in: its hot set marked once stored, for the next boot to resume)
    const persisted = snapshots.persistRam(gate).then(ramIncomplete ? (n) => lr && ((lr.persisted += Number(n) || 0), markHot(lr)) : bootKeyAfterPersist, () => {});
    if (!(await Promise.race([persisted.then(() => true), wanted.then(() => false)]))) {
      snapshots.discardUnpersisted();
      log("info", "boot snapshot: its RAM not all stored at stop (another boot of the pod waits for its storage): that boot is cold");
    }
  } else snapshots?.discardUnpersisted();
  flushEvents();
  for (const h of hosts.values()) h?.events?.close();
  hosts.clear();
  for (const sh of shares.values()) {
    for (const h of sh.hosts.values()) h?.events?.close();
    sh.hosts.clear();
    // One that cannot sync (on a full origin, a file whose object could not be made) still lets the others close.
    await sh.opening?.then((fs) => fs.close(), () => {}).catch((e) => log("warn", `${sh.id}: close: ${e?.message ?? e}`));
  }
  host?.close();
  await workspace?.close()?.catch((e) => log("warn", `workspace: close: ${e?.message ?? e}`));
  await volumes?.close();
  await settleWaits();
  post({ type: "stopped" });
}

self.onmessage = async ({ data: m }) => {
  // (in the order they came, whatever waits after)
  if (m?.memory !== undefined && m.client === undefined && ENGINE_MEMORY.has(m.type)) engineMemory = m.memory;
  try {
    await ready;
    switch (m?.type) {
      case "init":
        return await onInit(m);
      case "open-volumes":
        return await onOpenVolumes();
      case "attach":
        return onAttach(m);
      case "detach-engine":
        return onDetachEngine();
      case "detach":
        return await detachHost(String(m.client), m.id).catch((e) => post({ type: "error", client: m.client, message: `detach ${m.client}: ${e?.message ?? e}` }));
      case "fs-port":
        if (m.share !== undefined) {
          // A share's page side (pod.fs on /root, /tmp): its changes reach the page's watchers; no replays (the
          // guest's v9fs sees the share's files as they are, cache=none).
          const sh = shares.get(String(m.share));
          if (!sh) throw new Error(`fs-port: no share ${m.share} (init.shares)`);
          if (sh.trees || sh.tools) throw new Error(`fs-port: ${sh.id} has no page side`);
          const fs = await shareFs(sh);
          sh.pages.push(serveWorkspace(fs, m.port, { changed: () => flushShare(sh, false) }));
          return;
        }
        if (!workspace) throw new Error("fs-port: workspace disabled in init");
        broadcasts.push(serveWorkspace(current, m.port, { settle, clear: clearOf, pending: (p) => replays.pendingType(p), hidden: isHidden, replayed: (seq) => replays.replayed(seq), changed: flushForHosts }));
        return;
      case "tree-add": {
        // A tree for the guest (webpod-trees): its SharedArrayBuffer itself, over the trees before.
        const sh = shares.get(String(m.share ?? "webpod-trees"));
        if (!sh?.trees) return post({ type: "tree-added", req: m.req, error: `no share ${m.share ?? "webpod-trees"} (init.shares)` });
        try {
          sh.fs.add(m.tree);
        } catch (e) {
          return post({ type: "tree-added", req: m.req, error: e?.message ?? String(e) });
        }
        return post({ type: "tree-added", req: m.req });
      }
      case "stats":
        return post({ type: "stats", root: await volumes?.rootStats(), workspace: workspace?.contentStats?.(), wasmBytes: wasmMemory?.buffer.byteLength ?? null, migrated: { ...migrated } });
      case "snapshot":
        return post({ type: "snapshot", info: await addingChunks(() => takeSnapshot(m.name, m.meta)) });
      case "restore": {
        const info = await restoreSnapshot(m.name, m.force === true).catch(async (e) => {
          if (m.name === "boot") await clearBootKey();
          throw e;
        });
        // A RAM left for a lazy restore comes in from now on, while the engine starts (after the data disk: the
        // chunks' checks would hold up its restore).
        if (snapshots?.lazyRamPending?.(m.name) && lazyRam?.name !== m.name) startLazyRam(m.name);
        return post({ type: "restored", info });
      }
      case "snapshot-memory":
        // (a guest still loading its RAM lazily: all of it first)
        if (lazyRam?.target) await lazyRam.done;
        return post({ type: "snapshot-memory", info: await addingChunks(() => takeMemorySnapshot(m)) });
      case "memory-snapshot-check": {
        const mismatches = await memoryMismatches(m.name, m.meta ?? {});
        return post({ type: "memory-snapshot-check", name: m.name, ok: mismatches.length === 0, mismatches });
      }
      case "prefetch-memory":
        return post({ type: "memory-prefetched", ...(await prefetchMemory(m.name)) });
      case "restore-memory": {
        const pending = !!snapshots?.lazyRamPending?.(m.name);
        const r = await (async () => {
          // A lazy RAM the engine can load as it runs (its lazy state); else all of it now, then a full restore.
          const lazy = pending && Number.isInteger(m.lazyOffset) && m.lazyOffset > 0 ? await restoreMemoryLazy(m) : null;
          if (lazy) return lazy;
          if (pending) {
            stopLazyRam();
            await addingChunks(() => snapshots.lazyRamImport(m.name));
          }
          return restoreMemory(m);
        })().catch(async (e) => {
          if (m.name === "boot") await clearBootKey();
          throw e;
        });
        post({ type: "memory-restored", ...r }, [r.deviceState.buffer]);
        // (a lazy restore's RAM is stored once all of it is in: restoreMemoryLazy)
        if (r.lazy) {
          ramResumed = !ephemeral;
          return;
        }
        // A boot snapshot's RAM is stored once the pod is up (import kept it in memory), a few chunks at a time when
        // the devices are quiet (an npm install right after the boot first); then its pack, one file of its chunks
        // that the next warm boot reads in one (a RAM read chunk by chunk gets one too).
        // (an ephemeral pod's: kept for this boot only)
        ramResumed = !ephemeral;
        if (ephemeral) {
          snapshots?.discardUnpersisted();
          return;
        }
        setTimeout(() => snapshots?.persistRam(quiet).then(bootKeyAfterPersist, (e) => log("warn", `persist RAM: ${e?.message ?? e}`))
          .then(() => snapshots?.packRam(quiet)).catch((e) => log("warn", `RAM pack: ${e?.message ?? e}`)), 3000);
        return;
      }
      case "fetch-boot-snapshot": {
        needSnapshots();
        // background: a cold boot's, for the pod's next boot (no restore follows): once the devices are quiet, every
        // range stored as it comes, so that it is complete (its key kept, its RAM pack written) when it is in.
        if (m.background === true) await quiet();
        // Until it is complete again, no later boot skips the import.
        await clearBootKey();
        bootKey = typeof m.key === "string" ? m.key : null;
        stopLazyRam();
        const background = m.background === true;
        const r = await addingChunks(() => snapshots.importBoot(m.url.endsWith("/") ? m.url : `${m.url}/`, m.name, m.lazy === true && !background, background));
        // Nothing downloaded: every chunk was in the store, and verified (a lazy RAM's are not yet); in the background
        // everything is stored as it comes, and the store's own read back.
        if ((Number(r.fetchedBytes ?? 0) === 0 && !r.lazy) || background) await writeBootKey(bootKey);
        if (background && !ephemeral) void snapshots.packRam(quiet).catch((e) => log("warn", `RAM pack: ${e?.message ?? e}`));
        return post({ type: "boot-snapshot", ...r });
      }
      case "boot-snapshot-ready": {
        // The boot snapshot of this key is complete in the store: the host may restore it without importing it. `hot`:
        // its hot set is (its RAM not all): the host may resume it, the rest of the RAM coming in as it runs.
        const has = !!snapshots && typeof m.key === "string" && (await snapshots.list()).some((s) => s.name === m.name);
        const ready = has && (await readBootKey()) === m.key;
        const hot = has && !ready && (await readBootKey(BOOT_HOT_FILE)) === m.key;
        if (ready) bootKey = m.key;
        return post({ type: "boot-snapshot-ready", ready, hot });
      }
      case "snapshots":
        return post({ type: "snapshots", list: snapshots ? await snapshots.list() : [] });
      case "delete-snapshot": {
        needSnapshots();
        if (m.name === "boot") await clearBootKey();
        const deleted = await snapshots.delete(m.name);
        if (deleted) sweepChunks(0);
        return post({ type: "snapshot-deleted", name: m.name, deleted });
      }
      case "sweep-snapshot-chunks":
        return post({ type: "snapshot-chunks-swept", result: await sweepNow(false) });
      case "export-snapshot":
        needSnapshots();
        return post({ type: "exported", name: m.name, file: await snapshots.exportFile(m.name) });
      case "import-snapshot":
        needSnapshots();
        return post({ type: "imported", info: await addingChunks(() => snapshots.importBlob(m.file, m.name ?? undefined)) });
      case "trace":
        return post({ type: "trace", ...(await volumes?.rootTrace()) });
      case "flush":
        // The page is going away (pagehide, hidden): the workspace and the data disk to storage.
        await Promise.all([workspace?.sync(), volumes?.flush(), ...[...shares.values()].map((sh) => (sh.store ? sh.fs?.sync() : null))]);
        return post({ type: "flushed" });
      case "stop": {
        // (a second stop, after the page's quick one: once that one is done)
        const again = stopped !== null;
        stopped ??= onStop(m);
        await stopped;
        if (again) post({ type: "stopped" });
        return;
      }
      default:
        log("warn", `unknown message ${m?.type}`);
    }
  } catch (e) {
    post({ type: "error", message: `${m?.type}: ${e?.message ?? e}` });
  }
};
