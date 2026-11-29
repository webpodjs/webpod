// Boots the QEMU-Wasm engine Worker with the webpod guest and attaches its virtio-console to
// xterm.js through a pair of webpod rings (docs/abi.md, channel mode; docs/host-engine.md).
// Query parameters: mem=512M, smp=1 (>1 enables MTTCG), agent=1 (add the org.webpod.agent port and
// count the bytes the guest agent sends; see docs/agent-protocol.md), disk=64M (attach an in-memory
// virtio-blk disk with serial webpod-data, served by blk-mem.js), root=URL (an EROFS image used as
// the read-only root disk webpod-root; the guest then boots into the pod root, docs/storage.md),
// net=1 (a virtio-net device answered by net-echo.js: ARP and ping for 10.0.2.2).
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
const withAgent = params.get("agent") === "1";
const withNet = params.get("net") === "1";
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
const fail = (msg) => {
  state.error = msg;
  status.textContent = "failed: " + msg;
};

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

const manifest = await (await fetch("./engine-manifest.json")).json();
const assets = Object.fromEntries(
  Object.entries(manifest).map(([k, v]) => [k, new URL(v, location.href).href]),
);
const engine = new Worker(new URL("./engine-worker.js", location.href), { type: "module" });
engine.onerror = (e) => fail(e.message ?? "engine worker error");
engine.onmessage = ({ data: m }) => {
  if (m.type === "channels") {
    state.channelsMs = performance.now() - t0;
    const con = m.devices.find((d) => d.class === "console");
    attachConsole(new RingConsumer(m.memory, con.fromEngine), new RingProducer(m.memory, con.toEngine));
    const agent = m.devices.find((d) => d.class === "agent");
    if (agent) countAgentBytes(new RingConsumer(m.memory, agent.fromEngine));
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
  } else if (m.type === "started") {
    status.textContent = "booting…";
  } else if (m.type === "exit") {
    fail("engine exited with " + m.code);
  } else if (m.type === "error") {
    fail(m.message);
  }
};
engine.postMessage({
  type: "boot",
  memory: params.get("mem") ?? "512M",
  cpus: Number(params.get("smp") ?? "1"),
  devices: [
    { slot: 0, class: "console", id: "console", capacity: 64 * 1024 },
    ...(withAgent
      ? [{ slot: 1, class: "agent", id: "agent", name: "org.webpod.agent", capacity: 64 * 1024 }]
      : []),
    ...(withNet ? [{ slot: 4, class: "net", id: "net0", vnet_hdr: false }] : []),
    ...(root
      ? [{ slot: 3, class: "blk", id: "root", serial: "webpod-root", sizeBytes: root.size, readOnly: true }]
      : []),
    ...(disk
      ? [{ slot: 2, class: "blk", id: "data", serial: "webpod-data", sizeBytes: diskSize, readOnly: false }]
      : []),
  ],
  assets,
});
status.textContent = "loading engine…";

function attachConsole(fromEngine, toEngine) {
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
  const encoder = new TextEncoder();
  let pending = Promise.resolve();
  xterm.onData((s) => {
    const bytes = encoder.encode(s);
    pending = pending.then(async () => {
      for (let i = 0; i < bytes.length; i += toEngine.maxMessageLen) {
        await toEngine.pushAsync(bytes.subarray(i, i + toEngine.maxMessageLen));
      }
    });
  });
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
