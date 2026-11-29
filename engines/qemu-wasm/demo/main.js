// Boots the QEMU-Wasm engine Worker with the webpod guest and attaches its devices through webpod
// rings (docs/abi.md, channel mode; docs/host-engine.md).
//
// Query parameters: mem=512M, smp=1 (>1 enables MTTCG), agent=1 (add the org.webpod.agent port and
// count the bytes the guest agent sends; see docs/agent-protocol.md), disk=64M (attach an in-memory
// virtio-blk disk with serial webpod-data, served by blk-mem.js), root=URL (an EROFS image used as
// the read-only root disk webpod-root; the guest then boots into the pod root, docs/storage.md),
// net=1 (a virtio-net device answered by net-echo.js: ARP and ping for 10.0.2.2), qmp=1 (QMP
// monitor; window.__qmp({ execute, arguments }) returns the response; window.__snapshot() and
// window.__restore(snapshot) exercise the snapshot route of docs/design/snapshot.md).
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
const root = rootUrl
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
  if (state.readyMs === null && /webpod: (t=\S+ )?init ready/.test(tail)) state.readyMs = now;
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
  Object.entries(manifest).map(([k, v]) => [k, new URL(v, location.href).href]),
);
const devices = [
  { slot: 0, class: "console", id: "console", capacity: 64 * 1024 },
  ...(withAgent ? [{ slot: 1, class: "agent", id: "agent", name: "org.webpod.agent", capacity: 64 * 1024 }] : []),
  ...(withQmp ? [{ slot: 5, class: "qmp", id: "qmp", capacity: 64 * 1024 }] : []),
  ...(withNet ? [{ slot: 4, class: "net", id: "net0", vnet_hdr: false }] : []),
  ...(root ? [{ slot: 3, class: "blk", id: "root", serial: "webpod-root", sizeBytes: root.size, readOnly: true }] : []),
  ...(disk ? [{ slot: 2, class: "blk", id: "data", serial: "webpod-data", sizeBytes: diskSize, readOnly: false }] : []),
];

/** Starts an engine Worker; resolves with its channels once the rings are announced. */
function startEngine({ incoming = false } = {}) {
  const worker = new Worker(new URL("./engine-worker.js", location.href), { type: "module" });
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
  engine.ram = new Promise((resolve) => (ramReady = resolve));
  engine.channels = new Promise((resolve) => {
    worker.onerror = (e) => fail(e.message ?? "engine worker error");
    worker.onmessage = ({ data: m }) => {
      if (m.type === "channels") {
        if (m.ram.length > 0) ramReady(m.ram);
        resolve(m);
      } else if (m.type === "ram") {
        // RAM is announced at machine init, which can come after the channels (block devices
        // need the host before machine init completes).
        ramReady(m.ram);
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
        if (window.__engine === engine) fail("engine exited with " + m.code);
      } else if (m.type === "error") {
        fail(m.message);
      }
    };
  });
  worker.postMessage({
    type: "boot",
    memory: params.get("mem") ?? "512M",
    cpus: Number(params.get("smp") ?? "1"),
    kernelCmdline: params.get("append") ?? undefined,
    devices,
    assets,
    incoming,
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
  await qmp({ execute: "migrate", arguments: { uri: "file:" + STATE_FILE } });
  await waitMigration(qmp);
  const deviceState = await engine.fs("read", STATE_FILE);
  const tState = performance.now() - t;
  const m = window.__channels;
  m.ram = await engine.ram;
  const pages = [];
  for (const block of m.ram) {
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
      totalRamBytes: m.ram.reduce((a, b) => a + b.size, 0), stateMs: Math.round(tState), totalMs: Math.round(performance.now() - t) },
  };
};

/** Replaces the current engine by one restored from `snap`. Resolves with timings. */
window.__restore = async (snap) => {
  const t = performance.now();
  window.__engine.worker.terminate();
  const engine = startEngine({ incoming: true });
  const m = await engine.channels;
  // Attach first: block devices must be served before machine init announces RAM.
  attach(engine, m);
  m.ram = await engine.ram;
  const tBoot = performance.now() - t;
  const blocks = new Map(m.ram.map((b) => [b.id, new Uint8Array(m.memory, b.offset, b.size)]));
  for (const p of snap.pages) blocks.get(p.block).set(p.bytes, p.index * PAGE);
  const tFill = performance.now() - t - tBoot;
  await engine.fs("write", STATE_FILE, snap.deviceState);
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
