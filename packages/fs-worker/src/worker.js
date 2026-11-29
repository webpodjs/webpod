// webpod FS Worker (docs/host-engine.md §4): serves the pod's block disks and the shared
// /workspace. Created by the host (fsWorker() in @webpod/sdk); must be a dedicated module Worker
// (OPFS sync access handles).
//
// host -> worker: init, attach (blk by serial, 9p by id), fs-port, stop
// worker -> host: volumes, ready, stopped, log, error
import init, { BlockVolumes, WorkspaceFs } from "./pkg/webpod_fs_wasm.js";
import { RingConsumer, RingProducer, waitReadable } from "./abi/index.js";
import { serveWorkspace } from "./rpc.js";

const COMPLETION_HEADER = 12;
const ready = init();
let volumes = null;
let workspace = null;
let stopping = false;
const pumps = [];
const broadcasts = [];
const post = (m, transfer = []) => self.postMessage(m, transfer);
const log = (level, text) => post({ type: "log", level, text });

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

function flushEvents() {
  if (!workspace) return;
  const events = workspace.takeEvents();
  if (events.length) for (const b of broadcasts) b(events);
}

async function onInit(m) {
  volumes = await BlockVolumes.open(m.podId, m.imageUrl, m.manifestUrl ?? "", m.dataSize, m.dataBackend ?? "auto", m.onConflict ?? "fail");
  const devices = [
    { serial: "webpod-root", sizeBytes: volumes.rootSize, readOnly: true },
    { serial: "webpod-data", sizeBytes: volumes.dataSize, readOnly: false },
  ];
  let wsEphemeral = "";
  if (m.workspace !== false) {
    const w = m.workspace ?? {};
    const msize = w.msize ?? 512 * 1024;
    workspace = await WorkspaceFs.open(m.podId, w.mountPoint ?? "/workspace", w.uid ?? 0, w.gid ?? 0, msize);
    wsEphemeral = workspace.ephemeral;
    devices.push({ class: "9p", id: "webpod-ws", msize });
    setInterval(flushEvents, 30);
    setInterval(() => workspace?.sync().catch((e) => log("warn", `workspace sync: ${e?.message ?? e}`)), 1000);
  }
  const dataEphemeral = !volumes.ephemeral ? "" : m.dataBackend === "memory" ? "memory" : "locked";
  post({ type: "volumes", devices, ephemeral: { data: dataEphemeral, workspace: wsEphemeral } });
  if (m.prefetch !== false) prefetch(typeof m.prefetch === "string" ? m.prefetch : `${m.imageUrl}.prefetch.json`);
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
    pumps.push(pump(id, m.memory, m.fromEngine, m.toEngine, (batch) => Promise.all(batch.map((msg) => workspace.p9(msg)))));
  } else if (id === "webpod-root" || id === "webpod-data") {
    const tx = new RingProducer(m.memory, m.toEngine);
    volumes.setMaxRead(id, tx.maxMessageLen - COMPLETION_HEADER);
    pumps.push(pump(id, m.memory, m.fromEngine, m.toEngine, async (batch) => volumes.handle(id, batch)));
  } else {
    throw new Error(`attach: unknown device ${id}`);
  }
  post({ type: "ready", ...(m.serial ? { serial: m.serial } : { id }) });
}

async function onStop() {
  stopping = true;
  await Promise.allSettled(pumps);
  flushEvents();
  await workspace?.close();
  await volumes?.close();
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
        broadcasts.push(serveWorkspace(workspace, m.port));
        return;
      case "stats":
        return post({ type: "stats", root: await volumes?.rootStats() });
      case "trace":
        return post({ type: "trace", ...(await volumes?.rootTrace()) });
      case "stop":
        return await onStop();
      default:
        log("warn", `unknown message ${m?.type}`);
    }
  } catch (e) {
    post({ type: "error", message: `${m?.type}: ${e?.message ?? e}` });
  }
};
