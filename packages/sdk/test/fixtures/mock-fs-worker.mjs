// Mock FS Worker (docs/design/host-engine.md §4): serves GET_ID on each attached disk.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import { RingConsumer, RingProducer, waitReadable } from "../../dist/host/ring.js";

const post = (m) => parentPort.postMessage(m);
let stopped = false;
// detach-engine ends the engine's pumps (the next engine's attach starts new ones).
let engineGen = 0;
let prefetched = null;
const snaps = new Map();
// The engine's memory comes with the first message that needs it (docs/design/host-engine.md §4): kept, and said.
let engineMemory = null;
let memories = 0;
const memoryOf = (msg) => msg.memory ?? engineMemory;
// Memory snapshots outlive the Worker (like OPFS would): kept under a temp dir.
const SNAP_DIR = workerData?.snapDir ?? "/tmp/webpod-mock-snaps";
mkdirSync(SNAP_DIR, { recursive: true });

const disks = () => [
  { serial: "webpod-root", sizeBytes: 1 << 30, readOnly: true, indirect: true },
  { serial: "webpod-data", sizeBytes: workerData?.dataSize ?? 2 ** 31, readOnly: false },
];
let later = false;
let ninep = [];
parentPort.on("message", async (msg) => {
  if (msg.memory !== undefined && msg.client === undefined && ["attach", "snapshot-memory", "restore-memory"].includes(msg.type)) {
    engineMemory = msg.memory;
    post({ type: "log", level: "info", text: `fs engine memory ${++memories} with ${msg.type}` });
  }
  if (msg.type === "open-volumes") {
    // (init's volumes "later": the disks now, then the 9P devices as before)
    later = false;
    post({ type: "volumes", devices: [...disks(), ...ninep], ephemeral: { data: "", workspace: "no-opfs" }, dataFresh: workerData?.dataFresh === true });
    post({ type: "log", level: "info", text: "fs open-volumes" });
  } else if (msg.type === "init") {
    later = msg.volumes === "later";
    const devices = later ? [] : disks();
    if (msg.workspace) devices.push({ class: "9p", id: "webpod-ws", msize: 1 << 20, ...(msg.workspace.localPaths ? { localPaths: msg.workspace.localPaths } : {}) });
    const at = { "webpod-home": "/root", "webpod-tmp": "/tmp" };
    for (const id of msg.shares ?? []) devices.push({ class: "9p", id, msize: 1 << 20, mountPoint: at[id] });
    ninep = devices.filter((d) => d.class === "9p");
    // (fresh: whether every store it opened from storage was new, as workerData says)
    const fresh = workerData?.fresh === undefined ? {} : { fresh: workerData.fresh };
    post({ type: "volumes", devices, ephemeral: { data: "", workspace: "no-opfs", ...fresh }, dataFresh: workerData?.dataFresh === true && !msg.restore });
    post({ type: "log", level: "info", text: `fs init pod=${msg.podId}` });
    // A storage call that stopped answering after init.
    if (workerData?.stalled) post({ type: "storage-stalled", what: workerData.stalled, ms: 20000, advice: "clear the site's data" });
  } else if (msg.type === "attach" && msg.client !== undefined) {
    post({ type: "ready", id: msg.id, client: msg.client });
  } else if (msg.type === "detach" && msg.client !== undefined) {
    post({ type: "detached", client: msg.client, ...(msg.id ? { id: msg.id } : {}) });
  } else if (msg.type === "attach" && msg.id?.startsWith("webpod-")) {
    // 9P: answer Tversion (type 100) with Rversion (type 101), same tag and msize.
    const rx = new RingConsumer(memoryOf(msg), msg.fromEngine);
    const tx = new RingProducer(memoryOf(msg), msg.toEngine);
    post({ type: "log", level: "info", text: `fs attach ${msg.id}` });
    post({ type: "ready", id: msg.id });
    const gen = engineGen;
    while (!stopped && gen === engineGen) {
      const pdu = rx.tryPop();
      if (!pdu) {
        await waitReadable(rx, { watchdogMs: 20 });
        continue;
      }
      const out = pdu.slice();
      out[4] = pdu[4] + 1;
      await tx.pushAsync(out);
    }
  } else if (msg.type === "fs-port") {
    // Stand-in for workspace RPC: {id, op, args} -> {id, result}; pushes page-change events.
    const changed = () => msg.port.postMessage({ type: "events", events: [{ origin: "page", type: "modify", path: workerData?.changedPath ?? "/x" }] });
    msg.port.on("message", (m) => {
      if (m.op === "stat") msg.port.postMessage({ id: m.id, result: { type: "file", size: 42, mode: 0o644, mtime: 0, path: m.args[0] } });
      // A page change now (one before the guest is up has no watcher there to replay it to).
      if (m.op === "change") changed();
    });
    setTimeout(changed, 50);
  } else if (msg.type === "attach") {
    const requests = new RingConsumer(memoryOf(msg), msg.fromEngine);
    const completions = new RingProducer(memoryOf(msg), msg.toEngine);
    post({ type: "log", level: "info", text: `fs attach ${msg.serial}` });
    post({ type: "ready", serial: msg.serial });
    const gen = engineGen;
    while (!stopped && gen === engineGen) {
      const req = requests.tryPop();
      if (!req) {
        await waitReadable(requests, { watchdogMs: 20 });
        continue;
      }
      const dv = new DataView(req.buffer);
      const out = new Uint8Array(12 + 20);
      const o = new DataView(out.buffer);
      o.setUint32(0, dv.getUint32(0, true), true);
      o.setUint8(4, dv.getUint8(4) === 8 ? 0 : 2);
      o.setUint32(8, 20, true);
      out.set(new TextEncoder().encode(msg.serial), 12);
      await completions.pushAsync(out);
    }
  } else if (msg.type === "snapshot") {
    if (msg.name === "bad") return post({ type: "error", message: "snapshot: snapshots need OPFS, which does not work in this browser context" });
    snaps.set(msg.name, { name: msg.name, created: Date.now(), volumes: { data: "m1" }, meta: { ...msg.meta, image: "img" } });
    post({ type: "snapshot", info: snaps.get(msg.name) });
  } else if (msg.type === "snapshot-memory") {
    const ram = new Uint8Array(memoryOf(msg), msg.ramOffset, msg.ramSize).slice();
    snaps.set(msg.name, { name: msg.name, created: Date.now(), volumes: { ram: "r", devstate: "d" }, meta: { ...msg.meta, kind: "memory" }, ram, deviceState: new Uint8Array(msg.deviceState) });
    const saved = snaps.get(msg.name);
    writeFileSync(`${SNAP_DIR}/${msg.name}.json`, JSON.stringify({ meta: saved.meta, deviceState: [...saved.deviceState] }));
    writeFileSync(`${SNAP_DIR}/${msg.name}.ram`, ram);
    const { ram: _r, deviceState: _d, ...info } = snaps.get(msg.name);
    post({ type: "snapshot-memory", info });
  } else if (msg.type === "boot-snapshot-ready") {
    // workerData.bootReady: the key a complete import left (a later boot's).
    post({ type: "log", level: "info", text: `fs boot-snapshot-ready ${msg.name} key=${msg.key?.split("\n")[0]}` });
    // (or the key a background import left, a cold boot's for the next one)
    const kept = existsSync(`${SNAP_DIR}/${msg.name}.key`) && readFileSync(`${SNAP_DIR}/${msg.name}.key`, "utf8") === String(msg.key);
    // (workerData.bootHot: its hot set stored, not all of its RAM: a first boot's page gone as its RAM came in)
    const has = existsSync(`${SNAP_DIR}/${msg.name}.json`);
    post({ type: "boot-snapshot-ready", ready: (workerData?.bootReady === true || kept) && has, hot: workerData?.bootHot === true && has });
  } else if (msg.type === "fetch-boot-snapshot") {
    // A published boot snapshot: the memory snapshot workerData.bootFrom stands in for it.
    post({ type: "log", level: "info", text: `fs fetch-boot-snapshot ${msg.url} as ${msg.name}${msg.background ? " background" : ""}` });
    if (msg.lazy) post({ type: "log", level: "info", text: "fs fetch-boot-snapshot lazy" });
    const from = workerData?.bootFrom;
    if (!from || !existsSync(`${SNAP_DIR}/${from}.json`)) return post({ type: "error", message: `fetch-boot-snapshot: ${msg.url}boot.json: HTTP 404` });
    // A download that takes a while (the engine starts meanwhile).
    if (workerData?.importMs) await new Promise((r) => setTimeout(r, workerData.importMs));
    for (const ext of ["json", "ram"]) copyFileSync(`${SNAP_DIR}/${from}.${ext}`, `${SNAP_DIR}/${msg.name}.${ext}`);
    // A background import is complete once it is in: its key kept.
    if (msg.background) writeFileSync(`${SNAP_DIR}/${msg.name}.key`, String(msg.key));
    post({ type: "boot-snapshot", info: { name: msg.name }, fetchedBytes: 1234567 });
  } else if (msg.type === "restore") {
    post({ type: "log", level: "info", text: `fs restore ${msg.name}` });
    // workerData.restoreFail: milliseconds until the restore fails.
    if (workerData?.restoreFail !== undefined) {
      await new Promise((r) => setTimeout(r, workerData.restoreFail));
      return post({ type: "error", message: "restore: mock restore failed" });
    }
    if (!existsSync(`${SNAP_DIR}/${msg.name}.json`)) return post({ type: "error", message: `restore: no snapshot ${msg.name}` });
    post({ type: "restored", info: { name: msg.name } });
  } else if (msg.type === "prefetch-memory") {
    if (!existsSync(`${SNAP_DIR}/${msg.name}.json`)) return post({ type: "error", message: `prefetch-memory: no snapshot ${msg.name}` });
    prefetched = msg.name;
    post({ type: "memory-prefetched", name: msg.name, bytes: readFileSync(`${SNAP_DIR}/${msg.name}.ram`).length });
  } else if (msg.type === "restore-memory") {
    post({ type: "log", level: "info", text: `fs restore-memory ${msg.name} prefetched=${prefetched === msg.name}` });
    if (!existsSync(`${SNAP_DIR}/${msg.name}.json`)) return post({ type: "error", message: `restore-memory: no snapshot ${msg.name}` });
    const j = JSON.parse(readFileSync(`${SNAP_DIR}/${msg.name}.json`, "utf8"));
    const s = { meta: j.meta, deviceState: new Uint8Array(j.deviceState), ram: new Uint8Array(readFileSync(`${SNAP_DIR}/${msg.name}.ram`)) };
    const mismatches = Object.keys(msg.meta).filter((k) => JSON.stringify(s.meta[k]) !== JSON.stringify(msg.meta[k]));
    if (mismatches.length) return post({ type: "error", message: `restore-memory: snapshot ${msg.name} does not match this machine: ${mismatches.join("; ")}` });
    new Uint8Array(memoryOf(msg), msg.ramOffset, msg.ramSize).set(s.ram);
    // workerData.lazyRam { ms, fail?, offline? }: a lazy restore (the engine's lazyOffset), its end after ms; offline: the
    // network gone for its first half (ram-offline, then ram-online).
    const lazy = workerData?.lazyRam && msg.lazyOffset !== undefined ? workerData.lazyRam : null;
    if (msg.lazyOffset !== undefined) post({ type: "log", level: "info", text: `fs restore-memory lazyOffset=${msg.lazyOffset}` });
    post({ type: "memory-restored", name: msg.name, bytes: s.ram.length, deviceState: s.deviceState.slice(), ...(lazy ? { lazy: { missing: 5, bytes: 1.25e6 } } : {}) });
    if (lazy?.offline) {
      setTimeout(() => post({ type: "ram-offline", name: msg.name }), 1);
      setTimeout(() => post({ type: "ram-online", name: msg.name, ms: Math.round(lazy.ms / 2) }), lazy.ms / 2);
    }
    if (lazy) {
      setTimeout(() => post(lazy.fail ? { type: "ram-failed", name: msg.name, message: "guest RAM: mock: HTTP 500" } : { type: "ram-loaded", name: msg.name, ms: lazy.ms, waits: 2, waitMs: 340, chunks: 5 }), lazy.ms);
    }
  } else if (msg.type === "snapshots") {
    post({ type: "snapshots", list: [...snaps.values()] });
  } else if (msg.type === "delete-snapshot") {
    post({ type: "snapshot-deleted", name: msg.name, deleted: snaps.delete(msg.name) });
  } else if (msg.type === "export-snapshot") {
    if (!snaps.has(msg.name)) return post({ type: "error", message: `export-snapshot: no snapshot ${msg.name}` });
    post({ type: "exported", name: msg.name, file: new File([JSON.stringify(snaps.get(msg.name))], `${msg.name}.tar`) });
  } else if (msg.type === "import-snapshot") {
    const info = JSON.parse(await msg.file.text());
    info.name = msg.name ?? info.name;
    snaps.set(info.name, info);
    post({ type: "imported", info });
  } else if (msg.type === "detach-engine") {
    engineGen++;
    post({ type: "log", level: "info", text: "fs detach-engine" });
    post({ type: "engine-detached" });
  } else if (msg.type === "stop") {
    post({ type: "log", level: "info", text: "fs stop" + (msg.quick ? " quick" : "") });
    stopped = true;
    // (a quick one's words, as the FS Worker's: its waits settled, then stopped; workerData.stuck: neither, ever)
    if (msg.done && !workerData?.stuck) {
      const word = new Int32Array(msg.done);
      Atomics.store(word, 0, 1);
      Atomics.store(word, 1, 1);
    }
    // workerData.storeMs: a stop that stores a boot snapshot's RAM (not a quick one) for that long, saying so first.
    if (workerData?.storeMs && !msg.quick) {
      post({ type: "storing", what: "the boot snapshot's RAM" });
      await new Promise((r) => setTimeout(r, workerData.storeMs));
    }
    post({ type: "stopped" });
  }
});
