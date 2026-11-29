// webpod-host control plane against a mock engine Worker; the agent channel reaches a real
// webpod-agent, so this is Pod.boot({ engine }) end to end minus the emulator.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { MessageChannel } from "node:worker_threads";
import { Pod, PodHost, RingConsumer, RingProducer, WebPodError, fsWorker, netWorker, waitReadable } from "../dist/index.js";

const agentBin = process.env.WEBPOD_AGENT_BIN ?? fileURLToPath(new URL("../../../target/debug/webpod-agent", import.meta.url));
const skip = existsSync(agentBin) ? false : `agent binary not built: ${agentBin}`;
const mockUrl = new URL("./fixtures/mock-engine.mjs", import.meta.url);
const manifest = { abi: 1, engine: "mock", arch: "x86_64", worker: "mock-engine.mjs", threads: true, maxCpus: 4, defaultCmdline: "console=hvc0" };

function nodeWorker(data = {}) {
  return (url, type) => {
    assert.equal(url.split("/").pop(), "mock-engine.mjs");
    assert.equal(type, "classic");
    const w = new Worker(mockUrl, { workerData: { agentBin, ...data } });
    const adapter = {
      onmessage: null,
      onerror: null,
      postMessage: (m) => w.postMessage(m),
      terminate: () => void w.terminate(),
    };
    w.on("message", (data) => adapter.onmessage?.({ data }));
    w.on("error", (e) => adapter.onerror?.({ message: e.message }));
    return adapter;
  };
}

const engine = (extra = {}) => ({
  manifestUrl: mockUrl.href.replace("mock-engine.mjs", "manifest.json"),
  loadManifest: async () => manifest,
  createWorker: nodeWorker(),
  ...extra,
});

async function readUntil(reader, needle) {
  let out = "";
  const dec = new TextDecoder();
  while (!out.includes(needle)) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`EOF before ${needle}: ${out}`);
    out += dec.decode(value);
  }
  return out;
}

test("Pod.boot({ engine }) boots the mock engine and talks to the agent", { skip }, async () => {
  const logs = [];
  const pod = await Pod.boot({ memory: "256MiB", engine: engine({ cmdline: "quiet", onLog: (l, t) => logs.push(t) }) });
  try {
    assert.match(logs[0], /console:console0,agent:agent0 memory=256M cpus=1 cmdline=console=hvc0 quiet/);
    const r = await pod.exec("sh", ["-c", "echo hi; echo err >&2; exit 4"]);
    assert.deepEqual(r, { code: 4, signal: null, stdout: "hi\n", stderr: "err\n" });
    // Large output through two rings and the agent's flow control.
    const p = pod.spawn("head", ["-c", "3000000", "/dev/zero"]);
    let n = 0;
    for await (const c of p.stdout) n += c.length;
    assert.equal(n, 3_000_000);
    assert.equal((await pod.exec("wc", ["-c"], { stdin: new Uint8Array(2_000_000) })).stdout.trim(), "2000000");
    await pod.fs.writeFile("/tmp/webpod-host-test.txt", "via rings");
    assert.equal(await pod.fs.readFile("/tmp/webpod-host-test.txt", "utf8"), "via rings");
    await pod.fs.rm("/tmp/webpod-host-test.txt");

    const reader = pod.console.readable.getReader();
    await readUntil(reader, "mock engine booted");
    const w = pod.console.writable.getWriter();
    await w.write(new TextEncoder().encode("echo me"));
    await readUntil(reader, "echo me");
    reader.releaseLock();
    w.releaseLock();
  } finally {
    await pod.dispose();
  }
});

test("device table, net attachment and lifecycle", { skip }, async () => {
  let netRings;
  const host = await PodHost.start({
    manifestUrl: "http://x/manifest.json",
    loadManifest: async () => manifest,
    createWorker: nodeWorker(),
    memoryBytes: 1 << 28,
    cpus: 2,
    net: { attach: (rings) => void (netRings = rings) },
    blocks: [{ serial: "webpod-root", sizeBytes: 1 << 30, readOnly: true, attach: () => {} }],
  });
  try {
    await host.started;
    assert.deepEqual(
      host.devices.map((d) => [d.slot, d.class, d.id, d.name ?? d.serial ?? d.mac]),
      [[0, "console", "console0", undefined], [1, "agent", "agent0", "org.webpod.agent"], [2, "blk", "blk0", "webpod-root"], [3, "net", "net0", "52:54:00:12:34:56"]],
    );
    assert.equal(host.devices[2].readOnly, true);
    assert.equal(host.devices[3].vnet_hdr, false);
    assert.equal(netRings.memory, host.memory);
    assert.ok(netRings.toEngine % 64 === 0 && netRings.fromEngine % 64 === 0);
    // Net loopback: the host end produces into toEngine and consumes fromEngine.
    const tx = new RingProducer(netRings.memory, netRings.toEngine);
    const rx = new RingConsumer(netRings.memory, netRings.fromEngine);
    const frame = new Uint8Array(1514).fill(0xab);
    assert.ok(tx.tryPush(frame));
    let back = null;
    while (!back) {
      back = rx.tryPop();
      if (!back) await waitReadable(rx, { watchdogMs: 20 });
    }
    assert.deepEqual(back, frame);
    assert.deepEqual(await host.stop(), { reason: "exit", code: 0 });
  } finally {
    host.terminate();
  }
});

test("engine refusing init, unsupported config", async () => {
  await assert.rejects(
    Pod.boot({ engine: engine({ createWorker: nodeWorker({ failBoot: true }) }) }),
    (e) => e instanceof WebPodError && e.code === "ENGINE_UNAVAILABLE" && /mock boot refused/.test(e.message),
  );
  await assert.rejects(
    PodHost.start({ manifestUrl: "http://x/m.json", loadManifest: async () => ({ ...manifest, maxCpus: 2 }), memoryBytes: 1 << 28, cpus: 3 }),
    (e) => e.code === "UNSUPPORTED",
  );
  await assert.rejects(
    PodHost.start({ manifestUrl: "http://x/m.json", loadManifest: async () => ({ ...manifest, abi: 2 }), memoryBytes: 1 << 28, cpus: 1 }),
    (e) => e.code === "UNSUPPORTED",
  );
});

function deviceWorker(file) {
  return () => {
    const w = new Worker(new URL(`./fixtures/${file}`, import.meta.url));
    const adapter = { onmessage: null, onerror: null, postMessage: (m, t) => w.postMessage(m, t), terminate: () => void w.terminate() };
    w.on("message", (data) => adapter.onmessage?.({ data }));
    w.on("error", (e) => adapter.onerror?.({ message: e.message }));
    return adapter;
  };
}

test("FS and Net device Workers attach to the engine's rings", { skip }, async () => {
  const logs = [];
  const onLog = (_l, text) => logs.push(text);
  const waitLog = async (re) => {
    for (let i = 0; i < 200 && !logs.some((l) => re.test(l)); i++) await new Promise((r) => setTimeout(r, 10));
    return logs.find((l) => re.test(l));
  };
  const net = netWorker("mock-net-worker.mjs", { createWorker: deviceWorker("mock-net-worker.mjs"), onLog, init: { relay: "wss://r" } });
  const pod = await Pod.boot({
    engine: engine({
      onLog,
      net,
      blocks: () => fsWorker("mock-fs-worker.mjs", { podId: "p1" }, { createWorker: deviceWorker("mock-fs-worker.mjs"), onLog }),
    }),
  });
  try {
    assert.ok(await waitLog(/fs init pod=p1/));
    assert.match(await waitLog(/blk webpod-root/), /size=1073741824 ro=true completion id=7 status=0 serial=webpod-root/);
    assert.match(await waitLog(/blk webpod-data/), /size=2147483648 ro=false completion id=7 status=0 serial=webpod-data/);
    assert.match(await waitLog(/net echo/), /net echo 60 bytes mac=52:54:00:12:34:56 extra=wss:\/\/r/);
    // Page -> guest connection port reaches the net Worker.
    const { port1, port2 } = new MessageChannel();
    const reply = new Promise((r) => port1.once("message", r));
    pod.backend.net.openPort(port2);
    port1.postMessage({ t: "connect", port: 8080 });
    assert.deepEqual(await reply, { t: "connected", port: 8080 });
    port1.close();
    assert.equal((await pod.exec("true")).code, 0);
  } finally {
    await pod.dispose();
  }
});
