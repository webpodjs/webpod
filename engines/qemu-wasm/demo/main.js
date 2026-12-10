// Boots the QEMU-Wasm engine Worker with the webpod guest and attaches its devices through webpod
// rings (docs/design/abi.md, channel mode; docs/design/host-engine.md).
//
// Query parameters: mem=512M, smp=1 (>1 enables MTTCG), agent=1 (add the org.webpod.agent port and
// count the bytes the guest agent sends; see docs/design/agent-protocol.md), disk=64M (attach an in-memory
// virtio-blk disk with serial webpod-data, served by blk-mem.js), root=URL (an EROFS image used as
// the read-only root disk webpod-root; the guest then boots into the pod root, docs/design/storage.md),
// net=1 (a virtio-net device answered by net-echo.js: ARP and ping for 10.0.2.2), qmp=1 (QMP
// monitor; window.__qmp({ execute, arguments }) returns the response; window.__snapshot() and
// window.__restore(snapshot) exercise the snapshot route of docs/design/snapshot.md), fs=1 (with
// root=URL: serve the root disk, a data disk and the shared /workspace (9p) from the real FS Worker,
// packages/fs-worker, mounted at ./fs-worker/), jit=N (JIT threshold, 2147483647 = TCI only;
// window.__stats() reads the engine counters), jitmax=N (TB modules kept alive at most,
// boot.jitMaxModules), statsms=N (engine posts a stats sample every N ms), tb=N (TCG buffer in
// MiB, boot.tbSize), cmdline=S (appended to the kernel command line, boot.kernelCmdline),
// regions=N (TBs per region at most, boot.tbRegions; 0 = one module per TB).
import "https://unpkg.com/xterm@5.3.0/lib/xterm.js";
import { RingConsumer, RingProducer, waitForMessage } from "./abi/index.js";
import { MemoryDisk, serveBlock } from "./blk-mem.js";
import { serveEcho } from "./net-echo.js";

const params = new URLSearchParams(location.search);
const status = document.getElementById("status");
const t0 = performance.now();
const state = (window.__webpod = {
  t0, channelsMs: null, readyMs: null, shellMs: null, error: null, agentBytes: 0, agentFirstMs: null,
});
const fail = (msg) => {
  state.error = msg;
  status.textContent = "failed: " + msg;
};

const withAgent = params.get("agent") === "1";
const withNet = params.get("net") === "1";
const withQmp = params.get("qmp") === "1";
const netStats = (window.__net = { rx: 0, tx: 0 });
const diskSize = parseSize(params.get("disk"));
const disk = diskSize ? (window.__disk = new MemoryDisk(diskSize)) : null;
const rootUrl = params.get("root");
const useFsWorker = params.get("fs") === "1";
const root = rootUrl && !useFsWorker
  ? (window.__root = MemoryDisk.fromBytes(new Uint8Array(await (await fetch(rootUrl)).arrayBuffer()),
      { readOnly: true }))
  : null;

function parseSize(v) {
  if (!v) return 0;
  const m = /^(\d+)([KMG]?)$/i.exec(v);
  if (!m) throw new Error("bad size " + v);
  return Number(m[1]) * { "": 1, K: 1 << 10, M: 1 << 20, G: 1 << 30 }[m[2].toUpperCase()];
}

const xterm = new Terminal({ scrollback: 5000 });
xterm.open(document.getElementById("terminal"));
window.__term = xterm;

xterm.onWriteParsed(() => {
  if (state.shellMs !== null) return;
  const buf = xterm.buffer.active;
  let tail = "";
  for (let i = Math.max(0, buf.length - 40); i < buf.length; i++) {
    tail += buf.getLine(i)?.translateToString(true) + "\n";
  }
  const now = performance.now() - t0;
  if (state.readyMs === null && tail.includes("webpod: init ready")) state.readyMs = now;
  if (state.readyMs !== null && /[#$] $/m.test(tail)) {
    state.shellMs = now;
    status.textContent = `shell after ${(now / 1000).toFixed(1)} s (init ready ${(state.readyMs / 1000).toFixed(1)} s)`;
  }
});

// Console input always goes to the current engine.
let consoleIn = null;
const encoder = new TextEncoder();
let pendingInput = Promise.resolve();
xterm.onData((s) => {
  const bytes = encoder.encode(s);
  pendingInput = pendingInput.then(async () => {
    const p = consoleIn;
    if (!p) return;
    for (let i = 0; i < bytes.length; i += p.maxMessageLen) {
      await p.pushAsync(bytes.subarray(i, i + p.maxMessageLen));
    }
  });
});

const manifest = await (await fetch("./engine-manifest.json")).json();
const assets = Object.fromEntries(
  Object.entries(manifest)
    .filter(([, v]) => typeof v === "string")
    .map(([k, v]) => [k, new URL(v, location.href).href]),
);
let fsWorker = null;
let fsDevices = [];
if (useFsWorker) {
  fsWorker = window.__fsWorker = new Worker(new URL("./fs-worker/worker.js", location.href), { type: "module" });
  const volumes = await new Promise((resolve, reject) => {
    fsWorker.onmessage = ({ data: m }) => {
      if (m.type === "volumes") resolve(m);
      else if (m.type === "error") reject(new Error(m.message));
      else if (m.type === "log") console.log("[fs]", m.text);
    };
    fsWorker.postMessage({
      type: "init", podId: "demo-" + Math.random().toString(36).slice(2), dataBackend: "memory",
      imageUrl: new URL(rootUrl, location.href).href, dataSize: diskSize || 64 << 20, workspace: {}, prefetch: false,
    });
  });
  window.__volumes = volumes;
  fsDevices = volumes.devices.map((d, i) =>
    d.class === "9p"
      ? { slot: 10 + i, class: "9p", id: d.id, msize: d.msize }
      : { slot: 10 + i, class: "blk", id: d.serial, serial: d.serial, sizeBytes: d.sizeBytes, readOnly: d.readOnly,
          // segment lists into guest RAM when the FS Worker supports them (?indirect=0 disables)
          indirect: !!d.indirect && params.get("indirect") !== "0" });
}

const devices = [
  ...fsDevices,
  { slot: 0, class: "console", id: "console", capacity: 64 * 1024 },
  ...(withAgent ? [{ slot: 1, class: "agent", id: "agent", name: "org.webpod.agent", capacity: 64 * 1024 }] : []),
  ...(withQmp ? [{ slot: 5, class: "qmp", id: "qmp", capacity: 64 * 1024 }] : []),
  ...(withNet ? [{ slot: 4, class: "net", id: "net0", vnet_hdr: false }] : []),
  ...(root ? [{ slot: 3, class: "blk", id: "root", serial: "webpod-root", sizeBytes: root.size, readOnly: true }] : []),
  ...(disk ? [{ slot: 2, class: "blk", id: "data", serial: "webpod-data", sizeBytes: diskSize, readOnly: params.get("diskro") === "1" }] : []),
];

/** A new engine Worker that fetched and compiled the engine ahead of boot. */
window.__prepare = async () => {
  const worker = new Worker(new URL("./engine-worker.js", location.href), { type: "module" });
  await new Promise((resolve, reject) => {
    worker.onmessage = ({ data: m }) => (m.type === "prepared" ? resolve() : m.type === "error" && reject(new Error(m.message)));
    worker.postMessage({ type: "prepare", assets, memory: params.get("mem") ?? "512M",
      ...(params.has("tb") ? { tbSize: Number(params.get("tb")) } : {}) });
  });
  return worker;
};

/** Starts an engine Worker; resolves with its channels once the rings are announced. */
function startEngine({ incoming = false, worker = null } = {}) {
  worker ??= new Worker(new URL("./engine-worker.js", location.href), { type: "module" });
  const fsWaiting = new Map();
  let fsId = 0;
  const engine = {
    worker,
    fs: (op, path, data) =>
      new Promise((resolve, reject) => {
        const id = ++fsId;
        fsWaiting.set(id, { resolve, reject });
        worker.postMessage({ type: "fs", id, op, path, data });
      }),
  };
  let ramReady;
  engine.ram = new Promise((r) => (ramReady = r));
  engine.channels = new Promise((resolve) => {
    worker.onerror = (e) => fail(e.message ?? "engine worker error");
    worker.onmessage = ({ data: m }) => {
      if (m.type === "channels") {
        if (m.ram?.length) {
          engine.ramBlocks = m.ram;
          ramReady(m.ram);
        }
        resolve(m);
      } else if (m.type === "ram") {
        engine.ramBlocks = m.ram;
        ramReady(m.ram);
      } else if (m.type === "stats" || m.type === "jit") {
        engine.stats = m;
      } else if (m.type === "fs-result") {
        const w = fsWaiting.get(m.id);
        fsWaiting.delete(m.id);
        if (m.error) w?.reject(new Error(m.error));
        else w?.resolve(m.data);
      } else if (m.type === "log") {
        (state.log ??= []).push(m.text);
        console[m.level === "warn" ? "warn" : "log"]("[engine]", m.text);
      } else if (m.type === "started") {
        status.textContent = "booting…";
      } else if (m.type === "exit") {
        if (!window.__engine || window.__engine === engine) fail("engine exited with " + m.code);
      } else if (m.type === "error") {
        fail(m.message);
      }
    };
  });
  worker.postMessage({
    type: "boot",
    memory: params.get("mem") ?? "512M",
    cpus: Number(params.get("smp") ?? "1"),
    devices,
    assets,
    incoming,
    ...(params.has("jit") ? { jitThreshold: Number(params.get("jit")) } : {}),
    ...(params.has("regions") ? { tbRegions: Number(params.get("regions")) } : {}),
    ...(params.has("jitmax") ? { jitMaxModules: Number(params.get("jitmax")) } : {}),
    ...(params.has("cmdline") ? { kernelCmdline: params.get("cmdline") } : {}),
    ...(params.has("statsms") ? { statsIntervalMs: Number(params.get("statsms")) } : {}),
    ...(params.has("tb") ? { tbSize: Number(params.get("tb")) } : {}),
  });
  return engine;
}

/** Connects the devices of `engine` (rings in its wasm memory) to the page. */
function attach(engine, m) {
  window.__engine = engine;
  window.__channels = m;
  const con = m.devices.find((d) => d.class === "console");
  consoleIn = new RingProducer(m.memory, con.toEngine);
  readConsole(new RingConsumer(m.memory, con.fromEngine));
  const agent = m.devices.find((d) => d.class === "agent");
  if (agent) countAgentBytes(new RingConsumer(m.memory, agent.fromEngine));
  const qmp = m.devices.find((d) => d.class === "qmp");
  if (qmp) engine.qmp = window.__qmp = attachQmp(new RingConsumer(m.memory, qmp.fromEngine), new RingProducer(m.memory, qmp.toEngine));
  const net = m.devices.find((d) => d.class === "net");
  if (net) {
    serveEcho(new RingConsumer(m.memory, net.fromEngine), new RingProducer(m.memory, net.toEngine), netStats,
      (e) => fail("net: " + e));
  }
  if (fsWorker) {
    for (const d of m.devices.filter((d) => d.class === "blk" || d.class === "9p")) {
      fsWorker.postMessage({
        type: "attach", ...(d.class === "9p" ? { id: d.id } : { serial: d.id }),
        memory: m.memory, toEngine: d.toEngine, fromEngine: d.fromEngine,
      });
    }
    return;
  }
  for (const blk of m.devices.filter((d) => d.class === "blk")) {
    const backing = blk.id === "root" ? root : disk;
    serveBlock(backing, new RingConsumer(m.memory, blk.fromEngine), new RingProducer(m.memory, blk.toEngine),
      (e) => fail(`disk ${blk.id}: ${e}`));
  }
}

status.textContent = "loading engine…";
{
  const engine = startEngine();
  const m = await engine.channels;
  state.channelsMs = performance.now() - t0;
  attach(engine, m);
}

function readConsole(fromEngine) {
  const decoder = new TextDecoder();
  (async () => {
    for (;;) {
      const m = fromEngine.peek();
      if (!m) {
        await waitForMessage(fromEngine);
        continue;
      }
      // TextDecoder rejects views of shared memory: copy out first.
      xterm.write(decoder.decode(m.bytes.slice(), { stream: true }));
      m.release();
    }
  })().catch((e) => fail("console: " + e));
}

function countAgentBytes(fromEngine) {
  (async () => {
    for (;;) {
      const m = fromEngine.peek();
      if (!m) {
        await waitForMessage(fromEngine);
        continue;
      }
      if (state.agentFirstMs === null) state.agentFirstMs = performance.now() - t0;
      state.agentBytes += m.bytes.length;
      m.release();
    }
  })().catch((e) => fail("agent: " + e));
}

// Minimal QMP client: negotiates capabilities, then answers requests in order.
function attachQmp(fromEngine, toEngine) {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const waiting = [];
  const events = (window.__qmpEvents = []);
  let buf = "";
  let ready;
  const greeted = new Promise((r) => (ready = r));
  (async () => {
    for (;;) {
      const msg = fromEngine.peek();
      if (!msg) {
        await waitForMessage(fromEngine);
        continue;
      }
      buf += dec.decode(msg.bytes.slice(), { stream: true });
      msg.release();
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const obj = JSON.parse(line);
        if (obj.QMP) ready();
        else if (obj.event) events.push(obj);
        else waiting.shift()?.(obj);
      }
    }
  })().catch((e) => fail("qmp: " + e));
  const send = async (cmd) => {
    await greeted;
    const reply = new Promise((r) => waiting.push(r));
    await toEngine.pushAsync(enc.encode(JSON.stringify(cmd) + "\n"));
    return reply;
  };
  const negotiated = send({ execute: "qmp_capabilities" });
  return async (cmd) => {
    await negotiated;
    const r = await send(cmd);
    if (r.error) throw new Error(`${cmd.execute}: ${r.error.desc}`);
    return r.return;
  };
}

const PAGE = 4096;
const STATE_FILE = "/tmp/webpod-vm.state";

async function waitMigration(qmp) {
  for (;;) {
    const r = await qmp({ execute: "query-migrate" });
    if (r.status === "completed") return r;
    if (r.status === "failed" || r.status === "cancelled") throw new Error("migration " + r.status + ": " + (r["error-desc"] ?? ""));
    await new Promise((res) => setTimeout(res, 20));
  }
}

/** Pauses the current engine and captures device state plus the non-zero RAM pages. */
window.__snapshot = async () => {
  const engine = window.__engine;
  const qmp = engine.qmp;
  const t = performance.now();
  await qmp({ execute: "migrate-set-capabilities", arguments: { capabilities: [{ capability: "x-ignore-shared", state: true }] } });
  await qmp({ execute: "stop" });
  // 9p requests still in flight cannot be saved (hw/9pfs/webpod-9p.c): let them complete.
  for (let i = 0; i < 200 && (window.__stats()?.p9Inflight ?? 0) > 0; i++) {
    await new Promise((res) => setTimeout(res, 5));
  }
  await qmp({ execute: "migrate", arguments: { uri: "file:" + STATE_FILE } });
  await waitMigration(qmp);
  const deviceState = await engine.fs("read", STATE_FILE);
  const tState = performance.now() - t;
  const m = window.__channels;
  const ramBlocks = await engine.ram;
  const pages = [];
  for (const block of ramBlocks) {
    const ram = new Uint8Array(m.memory, block.offset, block.size);
    const words = new Uint32Array(m.memory, block.offset, block.size / 4);
    for (let p = 0; p < block.size / PAGE; p++) {
      const w0 = (p * PAGE) / 4;
      let zero = true;
      for (let i = w0; i < w0 + PAGE / 4; i++) {
        if (words[i] !== 0) { zero = false; break; }
      }
      if (!zero) pages.push({ block: block.id, index: p, bytes: ram.slice(p * PAGE, (p + 1) * PAGE) });
    }
  }
  return {
    deviceState, pages,
    stats: { deviceStateBytes: deviceState.length, ramPages: pages.length, ramBytes: pages.length * PAGE,
      totalRamBytes: ramBlocks.reduce((a, b) => a + b.size, 0), stateMs: Math.round(tState), totalMs: Math.round(performance.now() - t) },
  };
};

/**
 * A lazy restore of `pages` into the engine's RAM (an engine with lazy-ram, docs/design/snapshot.md "Lazy RAM
 * restore"), as the FS Worker restores a boot snapshot's: the guest runs while its RAM's chunks come in, one every
 * `everyMs` ms in their order, a chunk the engine waits for first. The chunks not in yet hold a poison pattern, each
 * checked as it comes in: one that does not hold it any more was written by an access the engine let through.
 * `window.__lazy`: { chunks, loaded, asked, violations, waits, waitMs, done, promise }.
 */
const LAZY_POISON = 0x9b5a3c71;
function restoreLazily(m, ramBlocks, pages, everyMs) {
  const b = ramBlocks.find((x) => x.lazy);
  if (!b) throw new Error("this engine restores no RAM lazily (its manifest's features: lazy-ram)");
  const lz = new Int32Array(m.memory, b.lazy, 8);
  const cs = 2 ** lz[1], chunks = lz[2], words = Math.ceil(chunks / 32);
  const bits = new Int32Array(m.memory, b.lazy + 32, 2 * words);
  const ram = new Uint8Array(m.memory, b.offset, b.size);
  const len = (c) => Math.min(cs, b.size - c * cs);
  const byChunk = new Map();
  for (const p of pages.filter((x) => x.block === b.id)) {
    const c = Math.floor((p.index * PAGE) / cs);
    if (!byChunk.has(c)) byChunk.set(c, []);
    byChunk.get(c).push(p);
  }
  const isIn = (c) => (Atomics.load(bits, c >> 5) & (1 << (c & 31))) !== 0;
  // The chunks without data are in already (a new engine's RAM is zero); the others are poisoned until they come in.
  for (let c = 0; c < chunks; c++) if (!byChunk.has(c)) Atomics.or(bits, c >> 5, 1 << (c & 31));
  for (const c of byChunk.keys()) new Uint32Array(m.memory, b.offset + c * cs, len(c) / 4).fill(LAZY_POISON);
  const st = (window.__lazy = { chunks: byChunk.size, loaded: 0, asked: 0, violations: 0, done: false });
  const put = (c) => {
    if (isIn(c)) return;
    if (new Uint32Array(m.memory, b.offset + c * cs, len(c) / 4).some((x) => x !== LAZY_POISON)) st.violations++;
    ram.fill(0, c * cs, c * cs + len(c));
    for (const p of byChunk.get(c)) ram.set(p.bytes, p.index * PAGE);
    Atomics.or(bits, c >> 5, 1 << (c & 31));
    Atomics.notify(bits, c >> 5);
    st.loaded++;
  };
  const order = [...byChunk.keys()].sort((x, y) => x - y);
  Atomics.store(lz, 3, 1); // armed
  const t = performance.now();
  st.promise = (async () => {
    for (let next = 0; st.loaded < st.chunks; ) {
      for (let w = 0; w < words; w++) {
        let v = Atomics.load(bits, words + w) & ~Atomics.load(bits, w);
        for (; v; v &= v - 1) {
          const c = w * 32 + 31 - Math.clz32(v & -v);
          if (byChunk.has(c)) st.asked++, put(c);
        }
      }
      while (next < order.length && isIn(order[next])) next++;
      if (next < order.length) put(order[next++]);
      await new Promise((r) => setTimeout(r, everyMs));
    }
    Atomics.store(lz, 3, 0);
    Object.assign(st, { done: true, ms: Math.round(performance.now() - t), waits: Atomics.load(lz, 6), waitMs: Atomics.load(lz, 7) });
    return st;
  })();
}

/**
 * Replaces the current engine by one restored from `snap`. Resolves with timings. `lazy: { everyMs }`: its RAM
 * comes in as the guest runs (restoreLazily).
 */
window.__restore = async (snap, { worker = null, lazy = null } = {}) => {
  const t = performance.now();
  window.__engine.worker.terminate();
  const engine = startEngine({ incoming: true, worker });
  const m = await engine.channels;
  const ramBlocks = await engine.ram;
  const tBoot = performance.now() - t;
  const blocks = new Map(ramBlocks.map((b) => [b.id, new Uint8Array(m.memory, b.offset, b.size)]));
  const lazyBlock = lazy ? ramBlocks.find((b) => b.lazy)?.id : undefined;
  for (const p of snap.pages) if (p.block !== lazyBlock) blocks.get(p.block).set(p.bytes, p.index * PAGE);
  if (lazy) restoreLazily(m, ramBlocks, snap.pages, lazy.everyMs ?? 20);
  const tFill = performance.now() - t - tBoot;
  await engine.fs("write", STATE_FILE, snap.deviceState);
  attach(engine, m);
  const qmp = engine.qmp;
  await qmp({ execute: "migrate-set-capabilities", arguments: { capabilities: [{ capability: "x-ignore-shared", state: true }] } });
  await qmp({ execute: "migrate-incoming", arguments: { uri: "file:" + STATE_FILE } });
  for (;;) {
    const s = await qmp({ execute: "query-status" });
    if (s.status === "running") break;
    if (s.status === "postmigrate" || s.status === "paused") await qmp({ execute: "cont" });
    await new Promise((res) => setTimeout(res, 20));
  }
  return { engineMs: Math.round(tBoot), fillMs: Math.round(tFill), totalMs: Math.round(performance.now() - t) };
};

/** Engine statistics of the current engine (src/include/qemu/webpod-stats.h, layout v7). */
window.__stats = () => {
  const e = window.__engine;
  const c = window.__channels;
  if (!e?.stats || !c) return null;
  const version = new DataView(c.memory, e.stats.offset, 16).getUint32(12, true);
  const v = new DataView(c.memory, e.stats.offset, version >= 7 ? 248 : version >= 6 ? 208 : 184);
  const u64 = (o) => Number(v.getBigUint64(o, true));
  return {
    threshold: v.getInt32(8, true), version: v.getUint32(12, true),
    instantiateMs: Math.round(v.getFloat64(0, true)), tciExecs: u64(16), wasmExecs: u64(24),
    instantiations: u64(32), rejects: u64(40), mainLoopIters: u64(48),
    bqlWaitMs: Math.round(v.getFloat64(56, true)), bqlContended: u64(64), chardevTxFull: u64(72),
    netTxFull: u64(80), blkRingFull: u64(88), p9RingFull: u64(96),
    mainLoopPhase: v.getUint32(104, true), pollTimeoutMs: v.getInt32(108, true),
    jitMaxModules: v.getInt32(112, true), jitLiveModules: v.getUint32(116, true),
    jitFailures: v.getUint32(120, true), watchdogTicks: v.getUint32(124, true), pollSleeps: u64(128),
    p9Inflight: v.getUint32(136, true), regionMax: v.getInt32(144, true),
    regionFails: v.getUint32(148, true), regions: u64(152), regionTbs: u64(160),
    regionGotoTb: u64(168), regionDirect: u64(176),
    ...(v.byteLength >= 208 ? { jitEvicted: u64(184), jitRewarms: u64(192), jitSecondChances: u64(200) } : {}),
    ...(v.byteLength >= 248 ? { p9SpinHits: u64(208), p9SpinMisses: u64(216), p9SpinSkips: u64(224),
      p9SpinMs: Math.round(v.getFloat64(232, true)), p9SpinMissedMs: Math.round(v.getFloat64(240, true)) } : {}),
  };
};
window.__jitStats = window.__stats;
