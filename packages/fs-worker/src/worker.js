// webpod FS Worker (docs/host-engine.md §4): serves the pod's block disks and the shared
// /workspace. Created by the host (fsWorker() in @webpodjs/sdk); must be a dedicated module Worker
// (OPFS sync access handles).
//
// host -> worker: init, attach (blk by serial, 9p by id), fs-port, stop
// worker -> host: volumes, ready, stopped, log, error
import init, { BlockVolumes, SnapshotStore, WorkspaceFs, syncHandleRetries } from "./pkg/webpod_fs_wasm.js";
import { RingConsumer, RingProducer, settleWaits, waitReadable } from "./abi/index.js";
import { Replays } from "./replays.js";
import { serveWorkspace } from "./rpc.js";
import { HELLO_TIMEOUT_MS, WorkspaceClient, WorkspaceHost, tabLock } from "./tabs.js";

const COMPLETION_HEADER = 12;
/** When this Worker started and its wasm was ready (init's timing log line). */
const started = performance.now();
let wasmReady = 0;
const ready = init().then((v) => ((wasmReady = performance.now()), v));
let volumes = null;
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
let attached = 0;
let stopping = false;
const pumps = [];
const broadcasts = [];
const post = (m, transfer = []) => self.postMessage(m, transfer);
const log = (level, text) => post({ type: "log", level, text });

/** The page's constrainedDevice() (init.constrained): a Worker cannot tell an iPad (no maxTouchPoints). */
let constrainedHint;

/**
 * The workspace's periodic sync. One at a time: a sync that takes longer than the period (a full
 * origin, a slow disk) must not queue more of them ahead of the guest's requests. A failure
 * is logged when it changes, else once a minute.
 */
let syncing = false;
let syncFailure = { text: "", at: 0 };
function syncWorkspace() {
  if (!workspace || syncing) return;
  syncing = true;
  workspace.sync().then(
    () => {
      if (syncFailure.text) log("info", "workspace sync: ok again");
      syncFailure = { text: "", at: 0 };
    },
    (e) => {
      const text = `workspace sync: ${e?.message ?? e}`;
      const now = performance.now();
      if (text !== syncFailure.text || now - syncFailure.at > 60000) {
        const s = workspace?.contentStats?.();
        const f = s?.failures;
        log("warn", s ? `${text} (creating ${s.creating}, buffered ${s.buffered}${s.full ? ", out of space" : ""}; failed opens ${f.open} ${f.openLast}, writes ${f.write} ${f.writeLast})` : text);
        syncFailure = { text, at: now };
      }
    },
  ).finally(() => (syncing = false));
}

/**
 * New files' bytes held in memory while their OPFS objects are created (64 MiB by default): less
 * on phones, tablets and devices with at most 4 GB (the SDK's constrainedDevice), where it adds to
 * the inline budget in a tight WebContent memory. In WebKit, fewer objects are created in parallel:
 * Safari refuses createSyncAccessHandle ("I/O error") under npm's load with 16.
 */
function limitBuffered(ws) {
  const nav = self.navigator ?? {};
  const ua = nav.userAgent ?? "";
  const constrained = constrainedHint ?? ((typeof nav.deviceMemory === "number" && nav.deviceMemory <= 4) || nav.userAgentData?.mobile === true ||
    /iPhone|iPad|iPod|Android|Mobile/.test(ua));
  if (constrained) ws?.setBufferedMax?.(32 << 20);
  if (/AppleWebKit/.test(ua) && !/Chrome\/|Chromium\//.test(ua)) ws?.setCreatingMax?.(4);
}

/** Moves batches from the engine's request ring through `handle` into its reply ring. */
async function pump(name, memory, fromEngine, toEngine, handle) {
  const rx = new RingConsumer(memory, fromEngine);
  const tx = new RingProducer(memory, toEngine);
  try {
    while (!stopping) {
      const batch = rx.drain(256);
      if (batch.length === 0) {
        await waitReadable(rx);
        continue;
      }
      for (const reply of await handle(batch, tx)) if (reply) await tx.pushAsync(reply);
    }
  } catch (e) {
    if (!stopping) post({ type: "error", message: `${name}: ${e?.message ?? e}` });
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

function flushEvents() {
  if (!workspace) return;
  const raw = workspace.takeEvents().filter((e) => !isHidden(e.path));
  host?.broadcast(raw);
  // Other tabs' changes (page:<tab>, guest:<tab>) are, to this guest, made behind it like the page's.
  const local = raw.map((e) => (e.origin === "page" || e.origin === "guest" ? e : { ...e, origin: "page" }));
  const events = replays.record(local, guestMounted);
  if (events.length) for (const b of broadcasts) b(events, replays.seq);
}

/** Serves this tab's workspace to the pod's other tabs on `channel`. */
function startHost(podId, channel) {
  host = new WorkspaceHost(workspace, channel, { id: tabId, pod: podId, flush: flushEvents, log });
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
  const takeover = WorkspaceFs.takeOver(...args, () => client.session);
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
      flushEvents();
      client.detach("the workspace's holder changed");
      workspace = ws;
      startHost(podId, channel);
      log("info", "workspace: taken over from the tab that held it");
    },
    (e) => log("warn", `workspace takeover: ${e?.message ?? e}`),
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

async function onInit(m) {
  if (typeof m.constrained === "boolean") constrainedHint = m.constrained;
  const t0 = performance.now();
  // The packed image (webpod-build writes <image>.wpz) is read instead of the blob when present.
  const packedUrl = m.packedUrl === false ? null : (m.packedUrl ?? `${m.imageUrl}.wpz`);
  volumes = await BlockVolumes.open(m.podId, m.imageUrl, m.manifestUrl ?? "", m.dataSize, m.dataBackend ?? "auto", m.onConflict ?? "fail", packedUrl);
  const tVolumes = performance.now();
  // indirect: large reads and writes may pass their data by descriptor into the engine memory
  // (docs/design/blk-indirect.md); the host enables it in the engine's device spec.
  const devices = [
    { serial: "webpod-root", sizeBytes: volumes.rootSize, readOnly: true, indirect: true },
    { serial: "webpod-data", sizeBytes: volumes.dataSize, readOnly: false, indirect: true },
  ];
  let wsEphemeral = "";
  let tWorkspace = tVolumes;
  if (m.workspace !== false) {
    const w = m.workspace ?? {};
    const msize = w.msize ?? 512 * 1024;
    const mountPoint = (w.mountPoint ?? "/workspace").replace(/\/+$/, "") || "/";
    const args = [m.podId, mountPoint, w.uid ?? 0, w.gid ?? 0, msize];
    workspace = await WorkspaceFs.open(...args);
    limitBuffered(workspace);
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
    // Kept on the guest's data disk (bind mounts the host makes): hidden from the page here.
    const localPaths = (w.localPaths ?? ["node_modules"]).map(relativePath).filter((p) => p !== null);
    hidden = new Set(localPaths.map((p) => `${mountPoint === "/" ? "" : mountPoint}/${p}`));
    devices.push({ class: "9p", id: "webpod-ws", msize, localPaths });
    // Also gives up replays without progress, waking what waits for them.
    setInterval(flushEvents, 30);
    setInterval(syncWorkspace, 1000);
    tWorkspace = performance.now();
  }
  // Snapshots live in OPFS; without it (e.g. WebKit temporary profiles) they are unavailable.
  snapshots = await SnapshotStore.open(m.podId).catch((e) => {
    log("warn", `snapshots unavailable: ${e?.message ?? e}`);
    return null;
  });
  if (m.restore) await restoreSnapshot(m.restore, m.force === true);
  const dataEphemeral = !volumes.ephemeral ? "" : m.dataBackend === "memory" ? "memory" : "locked";
  // dataFresh: nothing was ever written to the data disk (a new pod, not restored), so a boot
  // snapshot's data disk can replace it.
  const dataFresh = volumes.dataFresh && !m.restore;
  // Where an init's time goes (iOS took 200-400 ms more in 0.1.3 than in 0.1.2), with
  // the sync access handles Safari refused and the retries' waits.
  const ms = (a, b) => Math.round(b - a);
  const [retries, waited] = syncHandleRetries();
  const openRetried = workspace?.contentStats?.()?.failures?.openRetried ?? 0;
  log("info", `init ${ms(t0, performance.now())} ms (wasm ready ${ms(started, wasmReady)} ms after start): volumes ${ms(t0, tVolumes)} (${volumes.openTimings ?? ""}), workspace ${ms(tVolumes, tWorkspace)}, snapshots ${ms(tWorkspace, performance.now())}; sync handles retried ${retries} (${waited} ms), workspace opens retried ${openRetried}`);
  post({ type: "volumes", devices, ephemeral: { data: dataEphemeral, workspace: wsEphemeral }, dataFresh });
  if (m.prefetch !== false) prefetch(typeof m.prefetch === "string" ? m.prefetch : `${m.imageUrl}.prefetch.json`);
}

/**
 * Snapshot of the data disk and the workspace (crash-consistent per volume: each pauses its
 * request queue while it is copied). Records the root image so a restore can refuse a snapshot
 * taken on another image (the data disk holds the overlay's upper layer).
 */
function needSnapshots() {
  if (!snapshots) throw new Error("snapshots need OPFS, which does not work in this browser context");
}

async function takeSnapshot(name, meta = {}) {
  needSnapshots();
  const vols = { data: await volumes.snapshotData() };
  if (workspace) vols.workspace = await workspace.snapshot();
  return snapshots.save(name, Date.now(), { ...meta, image: volumes.rootManifestId }, vols);
}

async function restoreSnapshot(name, force) {
  needSnapshots();
  if (attached > 0) throw new Error("restore needs the pod stopped (before the engine attaches)");
  const info = (await snapshots.list()).find((s) => s.name === name);
  if (!info) throw new Error(`no snapshot ${name}`);
  if (!force && info.meta.image && info.meta.image !== volumes.rootManifestId) {
    throw new Error(`snapshot ${name} was taken on another image`);
  }
  const data = await snapshots.manifest(name, "data");
  if (data) await volumes.restoreData(data);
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
async function takeMemorySnapshot(m) {
  needSnapshots();
  const ram = new Uint8Array(m.memory, m.ramOffset, m.ramSize);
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
  return snapshots.checkBinding(name, { ...meta, image: volumes.rootManifestId });
}

/** Fills the (fresh) guest RAM from a memory snapshot and returns the device state. */
async function restoreMemory(m) {
  const mismatches = await memoryMismatches(m.name, m.meta ?? {});
  if (mismatches.length && !m.force) throw new Error(`snapshot ${m.name} does not match this machine: ${mismatches.join("; ")}`);
  const ram = new Uint8Array(m.memory, m.ramOffset, m.ramSize);
  // A prefetch-memory of the same snapshot made this a copy (restoreRam uses what it loaded).
  const bytes = await snapshots.restoreRam(await snapshots.manifest(m.name, "ram"), ram, m.fresh !== false);
  const ahead = prefetchedState?.name === m.name ? prefetchedState.deviceState : null;
  prefetchedState = null;
  const deviceState = ahead ?? (await snapshots.readBytes(await snapshots.manifest(m.name, "devstate")));
  // workspaceSession: the guest's 9P session was restored with the disks (init restore), so its
  // /workspace mount goes on as it was; else the host mounts it again.
  return { name: m.name, bytes, deviceState, workspaceSession: restoredSession === m.name };
}

/** Reads a memory snapshot's RAM and device state ahead of restore-memory (while the engine starts). */
let prefetchedState = null;
async function prefetchMemory(name) {
  needSnapshots();
  const ram = await snapshots.manifest(name, "ram");
  if (!ram) throw new Error(`no memory snapshot ${name}`);
  const bytes = await snapshots.prefetchRam(ram);
  prefetchedState = { name, deviceState: await snapshots.readBytes(await snapshots.manifest(name, "devstate")) };
  return { name, bytes };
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

function onAttach(m) {
  const id = m.serial ?? m.id;
  if (id === "webpod-ws") {
    if (!workspace) throw new Error("attach webpod-ws: workspace disabled in init");
    pumps.push(pump(id, m.memory, m.fromEngine, m.toEngine, async (batch) => {
      guestMounted = true;
      // p9Fast answers most requests synchronously; the others (OPFS calls that wait) as promises.
      const replies = await Promise.all(batch.map((msg) => workspace.p9Fast(msg)));
      if (replays.busy) flushEvents(); // a replay may just have finished
      return replies;
    }));
  } else if (id === "webpod-root" || id === "webpod-data") {
    const tx = new RingProducer(m.memory, m.toEngine);
    volumes.setMaxRead(id, tx.maxMessageLen - COMPLETION_HEADER);
    volumes.setEngineMemory(m.memory);
    pumps.push(pump(id, m.memory, m.fromEngine, m.toEngine, async (batch) => volumes.handle(id, batch)));
  } else {
    throw new Error(`attach: unknown device ${id}`);
  }
  attached++;
  post({ type: "ready", ...(m.serial ? { serial: m.serial } : { id }) });
}

async function onStop() {
  stopping = true;
  // The ring waits have no timeout: wake the pumps now, and settle every wait before the host
  // terminates this Worker.
  await settleWaits();
  await Promise.allSettled(pumps);
  // An imported boot snapshot's RAM: stored if the pod resumed from it, else dropped (a cold boot
  // follows; the next import downloads what the store lacks).
  if (ramResumed) await snapshots?.persistRam().catch(() => {});
  else snapshots?.discardUnpersisted();
  flushEvents();
  host?.close();
  await workspace?.close();
  await volumes?.close();
  await settleWaits();
  post({ type: "stopped" });
}

self.onmessage = async ({ data: m }) => {
  try {
    await ready;
    switch (m?.type) {
      case "init":
        return await onInit(m);
      case "attach":
        return onAttach(m);
      case "fs-port":
        if (!workspace) throw new Error("fs-port: workspace disabled in init");
        broadcasts.push(serveWorkspace(current, m.port, { settle, clear: clearOf, pending: (p) => replays.pendingType(p), hidden: isHidden, replayed: (seq) => replays.replayed(seq) }));
        return;
      case "stats":
        return post({ type: "stats", root: await volumes?.rootStats(), workspace: workspace?.contentStats?.() });
      case "snapshot":
        return post({ type: "snapshot", info: await takeSnapshot(m.name, m.meta) });
      case "restore":
        return post({ type: "restored", info: await restoreSnapshot(m.name, m.force === true) });
      case "snapshot-memory":
        return post({ type: "snapshot-memory", info: await takeMemorySnapshot(m) });
      case "memory-snapshot-check": {
        const mismatches = await memoryMismatches(m.name, m.meta ?? {});
        return post({ type: "memory-snapshot-check", name: m.name, ok: mismatches.length === 0, mismatches });
      }
      case "prefetch-memory":
        return post({ type: "memory-prefetched", ...(await prefetchMemory(m.name)) });
      case "restore-memory": {
        const r = await restoreMemory(m);
        post({ type: "memory-restored", ...r }, [r.deviceState.buffer]);
        // A boot snapshot's RAM is stored once the pod is up (import kept it in memory).
        ramResumed = true;
        setTimeout(() => snapshots?.persistRam().catch((e) => log("warn", `persist RAM: ${e?.message ?? e}`)), 3000);
        return;
      }
      case "fetch-boot-snapshot": {
        needSnapshots();
        const r = await snapshots.importBoot(m.url.endsWith("/") ? m.url : `${m.url}/`, m.name);
        return post({ type: "boot-snapshot", ...r });
      }
      case "snapshots":
        return post({ type: "snapshots", list: snapshots ? await snapshots.list() : [] });
      case "delete-snapshot":
        needSnapshots();
        return post({ type: "snapshot-deleted", name: m.name, deleted: await snapshots.delete(m.name) });
      case "export-snapshot":
        needSnapshots();
        return post({ type: "exported", name: m.name, file: await snapshots.exportFile(m.name) });
      case "import-snapshot":
        needSnapshots();
        return post({ type: "imported", info: await snapshots.importBlob(m.file, m.name ?? undefined) });
      case "trace":
        return post({ type: "trace", ...(await volumes?.rootTrace()) });
      case "flush":
        // The page is going away (pagehide, hidden): the workspace and the data disk to storage.
        await Promise.all([workspace?.sync(), volumes?.flush()]);
        return post({ type: "flushed" });
      case "stop":
        return await onStop();
      default:
        log("warn", `unknown message ${m?.type}`);
    }
  } catch (e) {
    post({ type: "error", message: `${m?.type}: ${e?.message ?? e}` });
  }
};
