// webpod-host control plane against a mock engine Worker; the agent channel reaches a real
// webpod-agent, so this is Pod.boot({ engine }) end to end minus the emulator.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { MessageChannel } from "node:worker_threads";
import { Pod, PodHost, RingConsumer, RingProducer, WebPodError, fsWorker, initRing, lanIndex, netWorker, waitReadable } from "../dist/index.js";

const agentBin = process.env.WEBPOD_AGENT_BIN ?? fileURLToPath(new URL("../../../target/debug/webpod-agent", import.meta.url));
const skip = existsSync(agentBin) ? false : `agent binary not built: ${agentBin}`;
const mockUrl = new URL("./fixtures/mock-engine.mjs", import.meta.url);
const manifest = {
  abi: 1,
  engine: "mock",
  arch: "x86_64",
  worker: "mock-engine.mjs",
  threads: true,
  maxCpus: 4,
  defaultCmdline: "console=hvc0",
  assets: { qemuArgs: "mock-qemu-args.mjs" },
  build: { commit: "mock", wasm: "0".repeat(64) },
  kernel: { vmlinux: "1".repeat(64), initramfs: "2".repeat(64) },
};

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
    assert.match(logs.find((l) => l.startsWith("mock engine:")), /console:console0,agent:agent0,qmp:qmp0 memory=256M cpus=1 tbSize=256 cmdline=console=hvc0 quiet/);
    const events = pod.backend.timeline.map((e) => e.event);
    // Console lines are recorded only while waiting for the agent: under load they may race it.
    for (const e of ["manifest", "worker", "channels", "attached", "agent hello"]) {
      assert.ok(events.includes(e), `${e} missing from ${JSON.stringify(events)}`);
    }
    assert.ok(pod.backend.timeline.every((e, i, a) => i === 0 || e.at >= a[i - 1].at || e.event.startsWith("console")));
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

test("Pod.boot prepares the engine while the FS Worker opens, then boots it", { skip }, async () => {
  const logs = [];
  let fsOpened = false;
  const pod = await Pod.boot({
    memory: "256MiB",
    engine: engine({
      onLog: (l, t) => logs.push(t),
      fs: async () => {
        await new Promise((r) => setTimeout(r, 50));
        fsOpened = true;
        return undefined;
      },
    }),
  });
  try {
    assert.ok(fsOpened);
    assert.ok(logs.includes("mock engine prepared: memory=256M tbSize=256 assets=1"), JSON.stringify(logs));
    const events = pod.backend.timeline.map((e) => e.event);
    assert.ok(events.indexOf("prepared") > events.indexOf("worker") && events.indexOf("prepared") < events.indexOf("channels"), JSON.stringify(events));
    assert.equal((await pod.exec("echo", ["ok"])).stdout, "ok\n");
  } finally {
    await pod.dispose();
  }
});

test("Pod.boot on an iPad asking for desktop pages: a smaller TCG buffer, constrained in the boot message", { skip }, async () => {
  const nav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15", maxTouchPoints: 5 },
  });
  const logs = [];
  let pod;
  try {
    pod = await Pod.boot({ memory: "256MiB", engine: engine({ onLog: (l, t) => logs.push(t) }) });
  } finally {
    if (nav) Object.defineProperty(globalThis, "navigator", nav);
    else delete globalThis.navigator;
  }
  try {
    assert.match(logs.find((l) => l.startsWith("mock engine:")), / tbSize=128 constrained cmdline=/);
  } finally {
    await pod.dispose();
  }
});

test("engine.prepare false; an engine prepared ahead of Pod.boot is used once", { skip }, async () => {
  const logs = [];
  let pod = await Pod.boot({ memory: "256MiB", engine: engine({ prepare: false, onLog: (l, t) => logs.push(t) }) });
  assert.ok(!pod.backend.timeline.some((e) => e.event === "prepared"));
  assert.ok(!logs.some((l) => l.startsWith("mock engine prepared:")));
  await pod.dispose();

  const prepared = await PodHost.prepare({ manifestUrl: "http://x/manifest.json", loadManifest: async () => manifest, createWorker: nodeWorker(), memoryBytes: 1 << 28 });
  await prepared.ready;
  pod = await Pod.boot({ memory: "256MiB", engine: engine({ prepared, onLog: (l, t) => logs.push(t) }) });
  try {
    assert.ok(logs.includes("mock engine prepared: memory=256M tbSize=undefined assets=1"), JSON.stringify(logs));
    assert.equal((await pod.exec("echo", ["ahead"])).stdout, "ahead\n");
    await assert.rejects(PodHost.start({ manifestUrl: "http://x/manifest.json", memoryBytes: 1 << 28, cpus: 1, prepared }), (e) => e.code === "EINVAL");
  } finally {
    await pod.dispose();
  }
});

test("an engine stuck at every start is started again three times, then the boot fails at its timeout", { skip }, async () => {
  const logs = [];
  let made = 0;
  const stuck = (url, type) => (made++, nodeWorker({ stallBoot: true })(url, type));
  await assert.rejects(
    Pod.boot({ memory: "256MiB", engine: engine({ onLog: (l, t) => logs.push(t), createWorker: stuck, engineStartStallMs: 200, engineTimeoutMs: 2500 }) }),
    (e) => e.code === "ENGINE_UNAVAILABLE",
  );
  assert.equal(made, 4);
  assert.equal(logs.filter((l) => /starting a fresh one$/.test(l)).length, 3, JSON.stringify(logs));
});

test("an engine without prepare boots as before", { skip }, async () => {
  const pod = await Pod.boot({ memory: "256MiB", engine: engine({ createWorker: nodeWorker({ noPrepare: true }) }) });
  try {
    assert.ok(!pod.backend.timeline.some((e) => e.event === "prepared"));
    assert.equal((await pod.exec("echo", ["plain"])).stdout, "plain\n");
  } finally {
    await pod.dispose();
  }
});

test("a cold boot's engine reporting no channels once its downloads are done is started again in a fresh Worker; not while it downloads", { skip }, async () => {
  const logs = [];
  const onLog = (l, t) => logs.push(t);
  const made = [];
  const stuckFirst = (url, type) => {
    made.push(made.length === 0 ? "stalled" : "fresh");
    return nodeWorker(made.length === 1 ? { stallBoot: true } : {})(url, type);
  };
  let pod = await Pod.boot({ memory: "256MiB", engine: engine({ onLog, createWorker: stuckFirst, engineStartStallMs: 300 }) });
  try {
    assert.equal(pod.backend.bootedFrom, "cold");
    assert.deepEqual(made, ["stalled", "fresh"]);
    assert.ok(logs.some((l) => /^the engine reported no channels 0\.3 s after it was downloaded \(its last step: .*\): starting a fresh one$/.test(l)), JSON.stringify(logs));
    const events = pod.backend.timeline.map((e) => e.event);
    assert.ok(events.indexOf("engine started again") >= 0 && events.indexOf("engine started again") < events.indexOf("channels"), JSON.stringify(events));
    assert.equal((await pod.exec("echo", ["again"])).stdout, "again\n");
  } finally {
    await pod.dispose();
  }
  // Its guest package still coming in after the boot message (an engine prepared with the ROMs only): no restart.
  made.length = 0;
  logs.length = 0;
  const slow = (url, type) => (made.push("slow"), nodeWorker({ downloadMs: 900 })(url, type));
  pod = await Pod.boot({ memory: "256MiB", engine: engine({ onLog, createWorker: slow, engineStartStallMs: 300 }) });
  try {
    assert.deepEqual(made, ["slow"]);
    assert.ok(!logs.some((l) => /starting a fresh one/.test(l)), JSON.stringify(logs));
    assert.ok(pod.backend.timeline.some((e) => e.event === "downloaded"), JSON.stringify(pod.backend.timeline));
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
      [[0, "console", "console0", undefined], [1, "agent", "agent0", "org.webpod.agent"], [2, "qmp", "qmp0", undefined], [3, "blk", "blk0", "webpod-root"], [4, "net", "net0", "52:54:00:12:34:56"]],
    );
    assert.equal(host.devices[3].readOnly, true);
    assert.equal(host.devices[4].vnet_hdr, false);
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

function deviceWorker(file, workerData) {
  return () => {
    const w = new Worker(new URL(`./fixtures/${file}`, import.meta.url), { workerData });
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
      fs: await fsWorker("mock-fs-worker.mjs", { podId: "p1" }, { createWorker: deviceWorker("mock-fs-worker.mjs"), onLog }),
    }),
  });
  try {
    assert.ok(await waitLog(/fs init pod=p1/));
    assert.match(await waitLog(/blk webpod-root/), /size=1073741824 ro=true indirect=true completion id=7 status=0 serial=webpod-root/);
    assert.match(await waitLog(/blk webpod-data/), /size=2147483648 ro=false indirect=false completion id=7 status=0 serial=webpod-data/);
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

test("the site's storage not answering the FS Worker: the boot fails at once, naming the call and the boot's last step", { skip }, async () => {
  const fs = await fsWorker("mock-fs-worker.mjs", { podId: "p-stall" }, { createWorker: deviceWorker("mock-fs-worker.mjs", { stalled: 'OPFS getFileHandle("7")' }) });
  const t0 = performance.now();
  await assert.rejects(Pod.boot({ engine: engine({ fs }) }), (e) =>
    e.code === "EIO" && /^EIO: the site's storage did not answer: OPFS getFileHandle\("7"\) pending for 20 s; clear the site's data \(its last step: \S.*, at \d+\.\d s\)$/.test(e.message));
  assert.ok(performance.now() - t0 < 10000);
});

test("fsWorker: a step said before no reply names it; a storage stall reaches later listeners too", async () => {
  let w;
  const createWorker = () => (w = { onmessage: null, onerror: null, terminate() {}, postMessage(m) {
    if (m.type === "init") setTimeout(() => w.onmessage({ data: { type: "step", text: "init: workspace" } }), 0);
  } });
  await assert.rejects(fsWorker("mock", { podId: "p" }, { createWorker, timeoutMs: 100 }), (e) =>
    e.code === "ENGINE_UNAVAILABLE" && e.message === "ENGINE_UNAVAILABLE: device worker mock: no reply to init (its last step: init: workspace)");
  const answering = () => (w = { onmessage: null, onerror: null, terminate() {}, postMessage(m) {
    if (m.type === "init") setTimeout(() => w.onmessage({ data: { type: "volumes", devices: [], ephemeral: { data: "stalled", workspace: "stalled" } } }), 0);
  } });
  const fs = await fsWorker("mock", { podId: "p" }, { createWorker: answering });
  assert.deepEqual(fs.ephemeral, { data: "stalled", workspace: "stalled" });
  const seen = [];
  w.onmessage({ data: { type: "storage-stalled", what: "OPFS getDirectory()", ms: 20000, advice: "a" } });
  const off = fs.onStorageStalled((...a) => seen.push(a));
  assert.deepEqual(seen, [["OPFS getDirectory()", 20000, "a"]]);
  w.onmessage({ data: { type: "storage-stalled", what: "OPFS getFile()", ms: 21000, advice: "a" } });
  off();
  w.onmessage({ data: { type: "storage-stalled", what: "OPFS getFile()", ms: 22000, advice: "a" } });
  assert.equal(seen.length, 2);
});

test("Pod.boot({ network }) configures the net Worker; relay tokens come from the page", { skip }, async () => {
  const logs = [];
  const onLog = (_l, text) => logs.push(text);
  const waitLog = async (re) => {
    for (let i = 0; i < 200 && !logs.some((l) => re.test(l)); i++) await new Promise((r) => setTimeout(r, 10));
    return logs.find((l) => re.test(l));
  };
  let asked = 0;
  const network = {
    corsProxy: "https://cors.test/",
    relay: { url: "wss://relay.test/v1/connect", getToken: async () => `tok-${++asked}` },
    routes: [
      { host: "*.pypi.org", ports: 443, via: "cors-proxy" },
      { host: "10.0.0.0/8", ports: [1, 1024], protocol: "tcp", via: "deny" },
      { host: "registry.npmjs.org", via: "fetch", stripHeaders: "non-safelisted" },
    ],
  };
  const net = netWorker("mock-net-worker.mjs", { createWorker: deviceWorker("mock-net-worker.mjs"), onLog });
  const pod = await Pod.boot({ persist: "net-test", network, engine: engine({ onLog, net }) });
  try {
    const config = await waitLog(/^net config /);
    assert.ok(config, logs.join("\n"));
    assert.deepEqual(JSON.parse(config.slice("net config ".length, config.lastIndexOf(" caKey="))), {
      corsProxy: { url: "https://cors.test/" },
      relay: { url: "wss://relay.test/v1/connect" },
      routes: [
        { host: "*.pypi.org", ports: [443, 443], via: "cors-proxy" },
        { host: "10.0.0.0/8", ports: [1, 1024], protocol: "tcp", via: "deny" },
        { host: "registry.npmjs.org", via: "fetch", stripHeaders: "non-safelisted" },
      ],
    });
    assert.match(config, / caKey=net-test$/);
    // The guest's NIC as its DHCP lease has it (host processes report it).
    assert.deepEqual(net.guestInterface(), { name: "eth0", address: "192.168.127.2", netmask: "255.255.255.0", mac: "52:54:00:12:34:56" });
    assert.match(await waitLog(/^relay token /), /relay token id=7 token=tok-1 error=undefined/);
    assert.equal(asked, 1);
  } finally {
    await pod.dispose();
  }
});

test("netWorker: pods on a page LAN get stable links and Worker-to-Worker channels", async () => {
  const logs = { a: [], b: [] };
  const rings = () => {
    const memory = new SharedArrayBuffer(2 * (256 + 4096));
    initRing(memory, 0, 4096);
    initRing(memory, 256 + 4096, 4096);
    return { memory, toEngine: 0, fromEngine: 256 + 4096 };
  };
  const wait = async (list, re) => {
    for (let i = 0; i < 200 && !list.some((l) => re.test(l)); i++) await new Promise((r) => setTimeout(r, 10));
    return list.find((l) => re.test(l));
  };
  const make = (k, network) => netWorker("mock-net-worker.mjs", { createWorker: deviceWorker("mock-net-worker.mjs"), network, onLog: (_l, t) => logs[k].push(t) });
  const a = make("a", { lan: "dev", hostname: "pod-a" });
  const b = make("b", { lan: { name: "dev", allow: ["pod-a:8000"] }, hostname: "Pod-B" });
  const dup = make("a", { lan: "dev", hostname: "pod-a" });
  try {
    await a.attach(rings());
    await b.attach(rings());
    assert.equal(lanIndex("pod-a"), lanIndex("POD-A"));
    assert.ok(await wait(logs.a, /^lan \d+ pod-a allow=null$/), logs.a.join("\n"));
    assert.ok(logs.a.includes("lan " + lanIndex("pod-a") + " pod-a allow=null"));
    assert.ok(await wait(logs.b, /^lan \d+ pod-b /));
    assert.ok(logs.b.includes("lan " + lanIndex("pod-b") + ' pod-b allow=["pod-a:8000"]'), logs.b.join("\n"));
    const pa = await wait(logs.a, /^peer \d+ pod-b /);
    const pb = await wait(logs.b, /^peer \d+ pod-a /);
    assert.ok(pa.endsWith(" " + lanIndex("pod-b")) && pb.endsWith(" " + lanIndex("pod-a")), pa + " / " + pb);
    // Each guest's NIC:.2 of its /26 (pod-a's link 310, pod-b's 931).
    assert.deepEqual([a.guestInterface(), b.guestInterface()].map((i) => i.address + "/" + i.netmask), ["198.19.77.130/255.255.255.192", "198.19.232.194/255.255.255.192"]);
    // Frames go from Worker to Worker.
    a.worker.post({ type: "send-peer", id: Number(pa.split(" ")[1]), len: 1514 });
    assert.ok(await wait(logs.b, /^frame from peer 1514$/));
    await assert.rejects(dup.attach(rings()), (e) => e.code === "EINVAL" && /already on LAN dev/.test(e.message));
    await b.detach();
    assert.ok(await wait(logs.a, /^peer-gone \d+$/));
    assert.ok(logs.a.includes("peer-gone " + pa.split(" ")[1]), logs.a.join("\n"));
  } finally {
    await a.detach();
    await b.detach();
    await dup.detach();
  }
});

test("netWorker: the CA certificate comes from the attached Worker", async () => {
  const pem = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";
  const net = netWorker("mock-net-worker.mjs", { createWorker: deviceWorker("mock-net-worker.mjs", { pem }) });
  try {
    assert.equal(await net.caCertificate(), "", "no CA before attach");
    const memory = new SharedArrayBuffer(2 * (256 + 4096));
    initRing(memory, 0, 4096);
    initRing(memory, 256 + 4096, 4096);
    await net.attach({ memory, toEngine: 0, fromEngine: 256 + 4096 });
    assert.equal(await net.caCertificate(), pem);
  } finally {
    await net.detach();
  }
});

test("fsWorker: a workspace another tab shared, then took over (workspace-held): ephemeral and onWorkspaceHeld", async () => {
  let w = null;
  const createWorker = () => {
    w = {
      onmessage: null,
      onerror: null,
      terminate() {},
      postMessage(m) {
        if (m.type === "init") queueMicrotask(() => w.onmessage({ data: { type: "volumes", devices: [{ class: "9p", id: "webpod-ws", msize: 65536, localPaths: [] }], ephemeral: { data: "locked", workspace: "shared" }, dataFresh: false } }));
      },
    };
    return w;
  };
  const seen = [];
  const fs = await fsWorker("mock", { podId: "p-tabs", workspace: { mountPoint: "/workspace" } }, { createWorker, onMessage: (m) => seen.push(m.type) });
  assert.deepEqual(fs.ephemeral, { data: "locked", workspace: "shared" });
  let held = 0;
  const off = fs.onWorkspaceHeld(() => held++);
  w.onmessage({ data: { type: "workspace-held" } });
  assert.equal(held, 1);
  assert.deepEqual(fs.ephemeral, { data: "locked", workspace: "" });
  assert.ok(seen.includes("workspace-held"));
  off();
  w.onmessage({ data: { type: "workspace-held" } });
  assert.equal(held, 1);
});

test("shared workspace: 9p device, page fs port, page changes reach the guest", { skip }, async () => {
  const { mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const other = `/tmp/webpod-host-ws-${process.pid}`;
  mkdirSync(other, { recursive: true });
  writeFileSync(`${other}/a`, "x");
  const logs = [];
  const onLog = (_l, text) => logs.push(text);
  // The host agent runs on this machine: the 9p mount it is asked for goes under /tmp and fails
  // (no virtio channel), which the SDK only warns about.
  const mountPoint = `/tmp/webpod-host-ws-mnt-${process.pid}`;
  mkdirSync(`${mountPoint}/node_modules`, { recursive: true });
  const fs = await fsWorker("mock-fs-worker.mjs", { podId: "p2", workspace: { mountPoint, localPaths: ["node_modules"] } }, {
    createWorker: deviceWorker("mock-fs-worker.mjs", { changedPath: `${other}/a` }),
    onLog,
  });
  assert.equal(fs.workspaceMount, mountPoint);
  assert.equal(fs.shares[0].mountPoint, mountPoint);
  assert.deepEqual(fs.shares[0].localPaths, ["node_modules"]);
  assert.deepEqual(fs.ephemeral, { data: "", workspace: "no-opfs" });
  // Minimal stand-in for createWorkspaceFs(port): RPC for stat, events to onPageChanges.
  let wsPort;
  const createWorkspaceFs = (port, { onPageChanges }) => {
    wsPort = port;
    let next = 1;
    const pending = new Map();
    port.on("message", (m) => {
      if (m.type === "events") onPageChanges(m.events.map(({ type, path }) => ({ type, path })));
      else pending.get(m.id)?.(m.result);
    });
    const rpc = (op, args) => new Promise((r) => (pending.set(next, r), port.postMessage({ id: next++, op, args })));
    return { stat: (p) => rpc("stat", [p]), close: () => port.close() };
  };
  const pod = await Pod.boot({ engine: engine({ onLog, fs, createWorkspaceFs }) });
  try {
    const seen = [];
    const watcher = await pod.fs.watch(other, (e) => seen.push(...e)); // through the agent
    wsPort.postMessage({ op: "change" });
    for (let i = 0; i < 200 && !logs.some((l) => l.startsWith("9p ")); i++) await new Promise((r) => setTimeout(r, 10));
    assert.match(logs.find((l) => l.startsWith("9p ")), /9p webpod-ws msize=1048576 capacity=4194304 reply type=101 9P2000.L/);
    assert.equal(pod.backend.host.devices.find((d) => d.class === "9p").id, "webpod-ws");
    // The agent was asked to mount the share once it answered.
    assert.ok(logs.some((l) => l.startsWith(`mount webpod-ws on ${mountPoint}: `)), JSON.stringify(logs));
    // The workspace mount point goes to the page-side workspace fs, the rest to the agent.
    assert.deepEqual(await pod.fs.stat(`${mountPoint}/x`), { type: "file", size: 42, mode: 0o644, mtime: 0, path: `${mountPoint}/x` });
    assert.equal((await pod.fs.stat(other)).type, "dir");
    // Local paths go to the agent (the guest keeps them on its data disk).
    assert.equal((await pod.fs.stat(`${mountPoint}/node_modules`)).type, "dir");
    // The FS Worker's page-change event was replayed in the guest (inotify sees IN_ATTRIB).
    for (let i = 0; i < 300 && !seen.some((e) => e.type === "modify"); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(seen.some((e) => e.type === "modify" && e.path === `${other}/a`), JSON.stringify(seen));
    await watcher.close();
    assert.equal(pod.backend.storage.workspace, "no-opfs");
  } finally {
    await pod.dispose();
    rmSync(other, { recursive: true, force: true });
    rmSync(mountPoint, { recursive: true, force: true });
  }
});

test("host shares: their devices are always attached, mounted only with hostShares", { skip }, async () => {
  const boot = async (hostShares) => {
    const logs = [];
    const onLog = (_l, text) => logs.push(text);
    const mountPoint = `/tmp/webpod-host-shares-${process.pid}`;
    const fs = await fsWorker("mock-fs-worker.mjs", { podId: "p-sh", workspace: { mountPoint }, shares: ["webpod-home", "webpod-tmp"] }, { createWorker: deviceWorker("mock-fs-worker.mjs"), onLog });
    assert.deepEqual(fs.hostShares, [{ id: "webpod-home", mountPoint: "/root" }, { id: "webpod-tmp", mountPoint: "/tmp" }]);
    assert.equal(fs.workspaceMount, mountPoint);
    assert.deepEqual(fs.shares.map((s) => [s.id, s.mountPoint, s.host === true]), [["webpod-ws", mountPoint, false], ["webpod-home", "/root", true], ["webpod-tmp", "/tmp", true]]);
    const pod = await Pod.boot({ engine: engine({ onLog, fs, ...(hostShares ? { hostShares: true } : {}) }) });
    // In the device table after the workspace's, in the FS Worker's order (the boot snapshot's layout).
    assert.deepEqual(pod.backend.host.devices.filter((d) => d.class === "9p").map((d) => d.id), ["webpod-ws", "webpod-home", "webpod-tmp"]);
    for (let i = 0; i < 300 && !logs.some((l) => l.startsWith("mount webpod-ws ")); i++) await new Promise((r) => setTimeout(r, 10));
    return { pod, logs, mounted: (id) => logs.some((l) => l.startsWith(`mount ${id} on `)) };
  };
  let { pod, logs, mounted } = await boot(false);
  try {
    assert.ok(mounted("webpod-ws"), JSON.stringify(logs));
    assert.ok(!mounted("webpod-home") && !mounted("webpod-tmp"), JSON.stringify(logs));
    assert.deepEqual(pod.backend.hostSessions.shares, []);
  } finally {
    await pod.dispose();
  }
  ({ pod, logs, mounted } = await boot(true));
  try {
    // The host's agent has no virtio channel: each mount it is asked for fails, which the SDK only warns about.
    assert.ok(logs.some((l) => l.startsWith("mount webpod-home on /root: ")) && logs.some((l) => l.startsWith("mount webpod-tmp on /tmp: ")), JSON.stringify(logs));
    assert.deepEqual(pod.backend.hostSessions.shares.map((s) => s.prefix), ["/root", "/tmp"]);
    const s = await pod.backend.hostSessions.shares[1].open("h7", { uid: 0, gid: 0 });
    assert.equal(s.client, "h7@webpod-tmp");
    s.close();
  } finally {
    await pod.dispose();
  }
});

test("engine skipping unsupported devices: their Workers are released, boot continues", { skip }, async () => {
  const logs = [];
  const onLog = (_l, text) => logs.push(text);
  const fs = await fsWorker("mock-fs-worker.mjs", { podId: "p3" }, { createWorker: deviceWorker("mock-fs-worker.mjs"), onLog });
  const net = netWorker("mock-net-worker.mjs", { createWorker: deviceWorker("mock-net-worker.mjs"), onLog });
  const pod = await Pod.boot({ engine: engine({ onLog, fs, net, createWorker: nodeWorker({ skipClasses: ["blk", "net"] }) }) });
  try {
    assert.equal(logs.filter((l) => /engine skipped/.test(l)).length, 3);
    assert.deepEqual(pod.backend.host.devices.map((d) => d.class), ["console", "agent", "qmp"]);
    assert.equal((await pod.exec("echo", ["ok"])).stdout, "ok\n");
  } finally {
    await pod.dispose();
  }
});

test("the pod's net Worker stays through a failed warm resume: detached, attached again for the cold boot", { skip }, async () => {
  const snapDir = (await import("node:fs")).mkdtempSync("/tmp/webpod-net-reattach-");
  let created = 0;
  const logs = [];
  const make = deviceWorker("mock-net-worker.mjs");
  const net = netWorker("mock-net-worker.mjs", { createWorker: (u) => (created++, make(u)), onLog: (_l, text) => logs.push(text) });
  const fs = () => fsWorker("mock-fs-worker.mjs", { podId: "p7" }, { createWorker: deviceWorker("mock-fs-worker.mjs", { snapDir }) });
  // No such snapshot: the resume fails after the NIC was attached, then the Pod cold boots.
  const pod = await Pod.boot({ engine: engine({ fs, net, snapshot: "missing" }) });
  try {
    assert.equal(pod.backend.bootedFrom, "cold");
    assert.equal(created, 1);
    assert.deepEqual(logs.filter((l) => /^net (start|detach)/.test(l)), ["net start guest=true", "net detach"]);
    assert.ok(pod.backend.host.devices.some((d) => d.class === "net"));
    assert.equal((await pod.exec("echo", ["net ok"])).stdout, "net ok\n");
  } finally {
    await pod.dispose();
    (await import("node:fs")).rmSync(snapDir, { recursive: true, force: true });
  }
});

test("flat QEMU-Wasm manifest is accepted", { skip }, async () => {
  let workerUrl;
  const host = await PodHost.start({
    manifestUrl: "http://e/dist/engine-manifest.json",
    loadManifest: async () => ({
      js: "qemu-system-x86_64.js",
      wasm: "q.wasm",
      worker: "q.worker.js",
      data: "g.data",
      dataLoader: "g.js",
      dataLoaderModule: "g.mjs",
      qemuArgs: "qemu-args.js",
      build: { commit: "47c4d94", wasm: "sha256:ab" },
      kernel: { bzImage: "sha256:cd", initramfs: "sha256:ef" },
    }),
    createWorker: (url, type) => ((workerUrl = [url, type]), nodeWorker()(mockUrl.href, "classic")),
    memoryBytes: 1 << 28,
    cpus: 1,
  });
  try {
    assert.deepEqual(workerUrl, ["http://e/dist/engine-worker.js", "module"]);
    assert.equal(host.manifest.assets.wasm, "q.wasm");
    // Object values describe the build; only strings are files.
    assert.deepEqual(Object.keys(host.manifest.assets).sort(), ["data", "dataLoader", "dataLoaderModule", "js", "qemuArgs", "wasm", "worker"]);
    assert.deepEqual(host.manifest.build, { commit: "47c4d94", wasm: "sha256:ab" });
    assert.equal(host.manifest.kernel.initramfs, "sha256:ef");
  } finally {
    await host.stop();
  }
});

test("disk snapshots through the FS Worker; per-request errors keep the Worker", { skip }, async () => {
  const fs = await fsWorker("mock-fs-worker.mjs", { podId: "p4" }, { createWorker: deviceWorker("mock-fs-worker.mjs") });
  const pod = await Pod.boot({ engine: engine({ fs, freezePaths: [] }) });
  try {
    const info = await pod.snapshot("s1", { note: "x" });
    assert.deepEqual([info.name, info.meta], ["s1", { note: "x", image: "img" }]);
    await assert.rejects(pod.snapshot("bad"), (e) => e instanceof WebPodError && e.code === "UNSUPPORTED");
    assert.deepEqual((await pod.snapshots.list()).map((s) => s.name), ["s1"]);
    const file = await pod.snapshots.export("s1");
    await assert.rejects(pod.snapshots.export("nope"), (e) => e.code === "ENOENT");
    assert.equal((await pod.snapshots.import(file, "s2")).name, "s2");
    assert.equal(await pod.snapshots.delete("s1"), true);
    assert.deepEqual((await pod.snapshots.list()).map((s) => s.name), ["s2"]);
  } finally {
    await pod.dispose();
  }
  const plain = await Pod.boot({ engine: engine() });
  try {
    assert.throws(() => plain.snapshots, (e) => e.code === "UNSUPPORTED");
    // Freeze errors surface as errno codes (no /data in this sandbox).
    await assert.rejects(plain.backend.freeze(["/nonexistent-webpod"]), (e) => e.code === "ENOENT");
    await plain.backend.thaw();
  } finally {
    await plain.dispose();
  }
});

test("memory snapshot: QMP stop/migrate/cont, resume into a fresh engine, cold-boot fallback", { skip }, async () => {
  const snapDir = `/tmp/webpod-mock-snaps-${process.pid}`;
  const fsFactory = () => fsWorker("mock-fs-worker.mjs", { podId: "p5" }, { createWorker: deviceWorker("mock-fs-worker.mjs", { snapDir }), onLog });
  const logs = [];
  const onLog = (_l, t) => logs.push(t);
  // 9P requests in flight at the stop, and one refused save: the snapshot waits and tries again.
  const pod = await Pod.boot({ engine: engine({ fs: fsFactory, onLog, createWorker: nodeWorker({ devtag: "first", p9InflightAtStop: 3, preSaveFail: 1 }) }) });
  let info;
  try {
    assert.equal(pod.backend.bootedFrom, "cold");
    assert.equal(pod.backend.host.ram.length, 1);
    assert.equal(pod.backend.host.p9Inflight(), 0);
    info = await pod.backend.snapshotMemory("warm", { note: "n" });
    // Waited for the in-flight requests (no refusal with any out), then one retry.
    assert.deepEqual(logs.filter((l) => l.startsWith("mock engine: pre-save failed")), ["mock engine: pre-save failed (9p in flight 0)"]);
    assert.equal(info.meta.kind, "memory");
    assert.equal(info.meta.note, "n");
    assert.equal(info.meta.cpus, "1");
    // The guest runs again after the snapshot.
    assert.equal((await pod.exec("echo", ["after"])).stdout, "after\n");
  } finally {
    await pod.dispose();
  }
  // Resume: incoming engine, RAM filled before migrate-incoming, agent taken over with Resume.
  // RAM announced after channels (engines announce it at machine init, after the devices).
  const resumed = await Pod.boot({ engine: engine({ fs: fsFactory, snapshot: "warm", onLog, createWorker: nodeWorker({ devtag: "second", lateRam: true }) }) });
  try {
    assert.equal(resumed.backend.bootedFrom, "snapshot");
    assert.ok(logs.some((l) => l === "mock engine: restored DEVSTATE:first"), JSON.stringify(logs));
    // The FS Worker was asked to read the snapshot's RAM before the engine announced it.
    assert.ok(logs.includes("fs restore-memory warm prefetched=true"), JSON.stringify(logs));
    const events = resumed.backend.timeline.map((e) => e.event);
    assert.ok(events.includes("ram restored") && events.includes("resumed"), JSON.stringify(events));
    assert.ok(events.some((e) => /^ram prefetched \(\d+ MB\)$/.test(e)), JSON.stringify(events));
    assert.equal((await resumed.exec("echo", ["resumed"])).stdout, "resumed\n");
  } finally {
    await resumed.dispose();
  }
  // Its engine ready but reporting no channels (Firefox under WebDriver BiDi, while the FS Worker restores): started
  // again in a fresh Worker, and again when that one is stuck too, the last one resuming the snapshot.
  const made = [];
  const stuckFirst = (url, type) => {
    made.push(made.length < 2 ? "stalled" : "fresh");
    return nodeWorker(made.length <= 2 ? { stallBoot: true } : { devtag: "third" })(url, type);
  };
  logs.length = 0;
  const again = await Pod.boot({ engine: engine({ fs: fsFactory, snapshot: "warm", onLog, createWorker: stuckFirst, engineStartStallMs: 300 }) });
  try {
    assert.equal(again.backend.bootedFrom, "snapshot");
    assert.deepEqual(made, ["stalled", "stalled", "fresh"]);
    assert.equal(logs.filter((l) => /^the engine reported no channels 0\.3 s after it was ready \(its last step: .*\): starting a fresh one$/.test(l)).length, 2, JSON.stringify(logs));
    const events = again.backend.timeline.map((e) => e.event);
    assert.ok(events.indexOf("engine started again") > events.indexOf("prepared") && events.indexOf("engine started again") < events.indexOf("channels"), JSON.stringify(events));
    assert.equal((await again.exec("echo", ["again"])).stdout, "again\n");
  } finally {
    await again.dispose();
  }
  // A snapshot taken on another machine (more vCPUs) is refused, and the Pod cold boots instead.
  const fallback = await Pod.boot({ cpus: 1, engine: engine({ fs: fsFactory, snapshot: "missing", onLog }) });
  try {
    assert.equal(fallback.backend.bootedFrom, "cold");
    assert.ok(logs.some((l) => /snapshot missing not resumed/.test(l)));
  } finally {
    await fallback.dispose();
  }
  await assert.rejects(
    Pod.boot({ engine: engine({ fs: fsFactory, snapshot: "missing", snapshotFallback: false }) }),
    (e) => e instanceof WebPodError && e.code === "ENOENT",
  );
  (await import("node:fs")).rmSync(snapDir, { recursive: true, force: true });
});

test("the engine's memory goes to each device Worker once: its attaches, snapshot-memory, restore-memory, the pumps' opens", { skip }, async () => {
  const snapDir = `/tmp/webpod-mock-snaps-once-${process.pid}`;
  // The messages to the FS and pump Workers with the engine's memory, [Worker, type, memory]; a host session's own.
  const got = [];
  const sessions = [];
  let made = 0;
  const recorded = (label, adapter) => {
    const post = adapter.postMessage;
    adapter.postMessage = (m, t) => {
      if (m?.memory instanceof SharedArrayBuffer) (m.client === undefined ? got : sessions).push([label, m.type, m.memory]);
      return post(m, t);
    };
    return adapter;
  };
  const createWorker = () => recorded(`fs${++made}`, deviceWorker("mock-fs-worker.mjs", { snapDir })());
  const createPumpWorker = () => {
    const w = new Worker(new URL("./fixtures/pump-worker-node.mjs", import.meta.url));
    const adapter = { onmessage: null, postMessage: (m, tr) => w.postMessage(m, tr), terminate: () => void w.terminate() };
    w.on("message", (data) => adapter.onmessage?.({ data }));
    return recorded(`pump${made}`, adapter);
  };
  const logs = [];
  const onLog = (_l, t) => logs.push(t);
  const fs = () => fsWorker("mock-fs-worker.mjs", { podId: "p-once", workspace: { mountPoint: "/workspace" }, shares: ["webpod-home", "webpod-tmp"] }, { createWorker, onLog });
  const pod = await Pod.boot({ engine: engine({ fs, onLog, createPumpWorker }) });
  const memory = pod.backend.host.memory;
  try {
    // root, data, the workspace and the two shares attached; the console, agent and QMP channels opened
    assert.deepEqual(logs.filter((l) => l.startsWith("fs attach ")).sort(), ["fs attach webpod-data", "fs attach webpod-home", "fs attach webpod-root", "fs attach webpod-tmp", "fs attach webpod-ws"]);
    assert.equal((await pod.backend.host.qmp.execute("query-status")).status, "running");
    await pod.backend.snapshotMemory("once");
    const session = await pod.backend.hostSessions.open("c1", { uid: 0, gid: 0 });
    session.close();
    assert.deepEqual(sessions.map(([w, type, m]) => [w, type, m === session.memory]), [["fs1", "attach", true]]);
    assert.equal((await pod.exec("echo", ["after"])).stdout, "after\n");
  } finally {
    await pod.dispose();
  }
  const seen = (m0) => got.map(([w, type, m]) => [w, type, m === m0]).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  assert.deepEqual(seen(memory), [["fs1", "attach", true], ["pump1", "open", true]]);
  assert.deepEqual(logs.filter((l) => l.startsWith("fs engine memory")), ["fs engine memory 1 with attach"]);
  // A new engine, resumed: its memory once to its new Workers, restore-memory without it (the RAM restored in it: the
  // mock engine checks).
  got.length = 0;
  const resumed = await Pod.boot({ engine: engine({ fs, snapshot: "once", onLog, createPumpWorker }) });
  try {
    assert.equal(resumed.backend.bootedFrom, "snapshot");
    assert.ok(logs.includes("fs restore-memory once prefetched=true"), JSON.stringify(logs));
    assert.equal((await resumed.exec("echo", ["resumed"])).stdout, "resumed\n");
    assert.deepEqual(seen(resumed.backend.host.memory), [["fs2", "attach", true], ["pump2", "open", true]]);
  } finally {
    await resumed.dispose();
  }
  (await import("node:fs")).rmSync(snapDir, { recursive: true, force: true });
});

test("a published boot snapshot: first boot resumes from it, later boots keep its machine", { skip }, async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { createServer } = await import("node:http");
  const snapDir = mkdtempSync("/tmp/webpod-boot-snap-");
  const logs = [];
  const onLog = (_l, text) => logs.push(text);
  const order = [];
  const fsFactory = (data) => () => (order.push("fs factory"), fsWorker("mock-fs-worker.mjs", { podId: "p8" }, { createWorker: deviceWorker("mock-fs-worker.mjs", { snapDir, ...data }), onLog }));
  // The "published" snapshot: a memory snapshot of a 256 MiB pod (a build tool would make it).
  const source = await Pod.boot({ memory: "256MiB", engine: engine({ fs: fsFactory({}) }) });
  await source.backend.snapshotMemory("published");
  const kernelCmdline = source.backend.host.boot.kernelCmdline;
  await source.dispose();
  const server = createServer((req, res) => {
    if (req.url !== "/img/boot/boot.json") return res.writeHead(404).end();
    // A slow one: the FS Worker opens meanwhile.
    setTimeout(() => {
      order.push("boot.json");
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ kind: "boot", boot: { memory: "256M", cpus: 1, kernelCmdline } }));
    }, 100);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const bootSnapshot = `http://127.0.0.1:${server.address().port}/img/boot`;
  try {
    // First boot (fresh data disk), memory left to its default: imported, data disk restored, resumed.
    // The FS Worker opens while boot.json loads, the engine starts while the snapshot is imported,
    // and its devices attach once the data disk is restored.
    order.length = 0;
    logs.length = 0;
    let pod = await Pod.boot({ engine: engine({ fs: fsFactory({ dataFresh: true, bootFrom: "published", importMs: 200 }), bootSnapshot, onLog }) });
    assert.equal(pod.backend.bootedFrom, "snapshot");
    assert.equal(pod.backend.host.boot.memory, "256M");
    assert.deepEqual(order, ["fs factory", "boot.json"]);
    assert.ok(logs.includes(`fs fetch-boot-snapshot ${bootSnapshot}/ as boot`) && logs.includes("fs restore boot"), JSON.stringify(logs));
    const at = (prefix) => logs.findIndex((l) => l.startsWith(prefix));
    assert.ok(at("mock engine: ") < at("fs restore boot") && at("fs restore boot") < at("fs attach "), JSON.stringify(logs));
    assert.equal((await pod.exec("echo", ["from boot snapshot"])).stdout, "from boot snapshot\n");
    await pod.dispose();
    // A later boot (data disk in use): cold, but on the snapshot's machine.
    logs.length = 0;
    pod = await Pod.boot({ engine: engine({ fs: fsFactory({ dataFresh: false }), bootSnapshot, onLog }) });
    assert.equal(pod.backend.bootedFrom, "cold");
    assert.equal(pod.backend.host.boot.memory, "256M");
    assert.ok(!logs.some((l) => l.startsWith("fs fetch-boot-snapshot")));
    await pod.dispose();
    // bootSnapshotResume "always": a later boot resumes too, the data disk the snapshot's again.
    logs.length = 0;
    pod = await Pod.boot({ engine: engine({ fs: fsFactory({ dataFresh: false, bootFrom: "published" }), bootSnapshot, bootSnapshotResume: "always", onLog }) });
    assert.equal(pod.backend.bootedFrom, "snapshot");
    assert.ok(logs.includes("fs restore boot") && logs.some((l) => /resuming it again \(bootSnapshotResume "always"\)/.test(l)), JSON.stringify(logs));
    assert.equal((await pod.exec("echo", ["again"])).stdout, "again\n");
    await pod.dispose();
    // ... and with the snapshot complete in the store (an import of it said so): restored without an import.
    logs.length = 0;
    pod = await Pod.boot({ engine: engine({ fs: fsFactory({ dataFresh: false, bootReady: true }), bootSnapshot, bootSnapshotResume: "always", onLog }) });
    assert.equal(pod.backend.bootedFrom, "snapshot");
    assert.ok(logs.includes(`fs boot-snapshot-ready boot key=${bootSnapshot}/`) && !logs.some((l) => l.startsWith("fs fetch-boot-snapshot")) && logs.includes("fs restore boot"), JSON.stringify(logs));
    assert.ok(pod.backend.timeline.some((e) => e.event === "boot snapshot in the store"));
    await pod.dispose();
    // ... but not with local paths on the data disk: warned, cold.
    logs.length = 0;
    const withLocal = () => fsWorker("mock-fs-worker.mjs", { podId: "p8", workspace: { localPaths: ["node_modules"] } }, { createWorker: deviceWorker("mock-fs-worker.mjs", { snapDir, dataFresh: false, bootFrom: "published" }), onLog });
    pod = await Pod.boot({ engine: engine({ fs: withLocal, bootSnapshot, bootSnapshotResume: "always", onLog }) });
    assert.equal(pod.backend.bootedFrom, "cold");
    assert.ok(logs.some((l) => /bootSnapshotResume "always" needs a workspace without localPaths \(\/workspace\/node_modules/.test(l)), JSON.stringify(logs));
    assert.ok(!logs.includes("fs restore boot"));
    await pod.dispose();
    await assert.rejects(Pod.boot({ engine: engine({ fs: fsFactory({}), bootSnapshot, bootSnapshotResume: "sometimes" }) }), (e) => e.code === "EINVAL" && /bootSnapshotResume/.test(e.message));
    // The import fails: cold boot.
    pod = await Pod.boot({ engine: engine({ fs: fsFactory({ dataFresh: true }), bootSnapshot, onLog }) });
    assert.equal(pod.backend.bootedFrom, "cold");
    assert.ok(logs.some((l) => /boot snapshot not resumed .*HTTP 404.*; cold boot/.test(l)), JSON.stringify(logs));
    await pod.dispose();
    // The restore fails, before the engine reports its channels (it is not waited for) or after:
    // that engine is stopped with its devices never attached, and the pod boots cold on the same
    // FS Worker (the pod's: its page and host processes may use it already).
    for (const [restoreFail, channelsMs] of [[0, 300], [300, 0]]) {
      logs.length = 0;
      const engines = [];
      const createWorker = (url, type) => {
        const w = nodeWorker({ channelsMs })(url, type);
        const seen = { types: [], terminated: false };
        engines.push(seen);
        let onmessage = null;
        Object.defineProperty(w, "onmessage", { get: () => onmessage && ((e) => (seen.types.push(e.data?.type), onmessage(e))), set: (h) => (onmessage = h) });
        const terminate = w.terminate;
        w.terminate = () => ((seen.terminated = true), terminate());
        return w;
      };
      pod = await Pod.boot({ engine: engine({ fs: fsFactory({ dataFresh: true, bootFrom: "published", restoreFail }), bootSnapshot, onLog, createWorker }) });
      const why = JSON.stringify({ restoreFail, logs, engines });
      assert.equal(pod.backend.bootedFrom, "cold");
      const warned = logs.indexOf("boot snapshot not resumed (EIO: restore: mock restore failed); cold boot");
      assert.ok(warned >= 0, why);
      assert.ok(!logs.slice(0, warned).some((l) => l.startsWith("fs attach ")), why);
      assert.equal(logs.filter((l) => l.startsWith("fs init ")).length, 1, why);
      assert.ok(!logs.includes("fs stop") && logs.findIndex((l) => l.startsWith("fs attach ")) > warned, why);
      assert.equal(engines.length, 2, why);
      assert.deepEqual([engines[0].terminated, engines[1].terminated], [true, false], why);
      assert.equal(engines[0].types.includes("channels"), channelsMs === 0, why);
      assert.equal((await pod.exec("echo", ["cold"])).stdout, "cold\n");
      await pod.dispose();
    }
    // An explicit memory size wins (and no longer matches: cold boot, warned).
    logs.length = 0;
    pod = await Pod.boot({ memory: "512MiB", engine: engine({ fs: fsFactory({ dataFresh: true, bootFrom: "published" }), bootSnapshot, onLog }) });
    assert.equal(pod.backend.host.boot.memory, "512M");
    assert.equal(pod.backend.bootedFrom, "cold");
    assert.ok(logs.some((l) => /boot snapshot not resumed .*does not match this machine: ram/.test(l)), JSON.stringify(logs));
    await pod.dispose();
  } finally {
    server.close();
    rmSync(snapDir, { recursive: true, force: true });
  }
});

test("a boot snapshot's RAM restored lazily by an engine with lazy-ram: its end in the timeline; one that cannot all come in boots cold before the guest is up, ends the engine after", { skip }, async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { createServer } = await import("node:http");
  const snapDir = mkdtempSync("/tmp/webpod-boot-lazy-");
  const logs = [];
  const onLog = (_l, text) => logs.push(text);
  const fsFactory = (data) => () => fsWorker("mock-fs-worker.mjs", { podId: "p9" }, { createWorker: deviceWorker("mock-fs-worker.mjs", { snapDir, ...data }), onLog });
  const source = await Pod.boot({ memory: "256MiB", engine: engine({ fs: fsFactory({}) }) });
  await source.backend.snapshotMemory("published");
  const kernelCmdline = source.backend.host.boot.kernelCmdline;
  await source.dispose();
  const server = createServer((req, res) => {
    if (req.url !== "/img/boot/boot.json") return res.writeHead(404).end();
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ kind: "boot", boot: { memory: "256M", cpus: 1, kernelCmdline } }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const bootSnapshot = `http://127.0.0.1:${server.address().port}/img/boot`;
  const lazyEngine = (fs, createWorker = nodeWorker({ lazyRam: true })) => engine({ fs, bootSnapshot, onLog, loadManifest: async () => ({ ...manifest, features: ["lazy-ram"] }), createWorker });
  try {
    // Asked for at the import, given the engine's lazy state at the restore; its end in the timeline. (A boot that may
    // resume: the engine prepared with the guest package left to its boot message.)
    let pod = await Pod.boot({ engine: lazyEngine(fsFactory({ dataFresh: true, bootFrom: "published", lazyRam: { ms: 150 } })) });
    assert.equal(pod.backend.bootedFrom, "snapshot");
    assert.ok(logs.includes("fs fetch-boot-snapshot lazy") && logs.includes("fs restore-memory lazyOffset=64"), JSON.stringify(logs));
    assert.ok(logs.some((l) => l.startsWith("mock engine prepared:") && l.endsWith(" guest=later")), JSON.stringify(logs));
    const events = () => pod.backend.timeline.map((e) => e.event);
    assert.ok(events().includes("ram restored (lazily: 5 chunks, 1.3 MB to load)"), JSON.stringify(events()));
    for (let i = 0; i < 100 && !events().some((e) => e.startsWith("ram loaded")); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(events().includes("ram loaded (150 ms, 2 waits, 0.3 s waited)"), JSON.stringify(events()));
    assert.equal((await pod.exec("echo", ["lazily"])).stdout, "lazily\n");
    await pod.dispose();
    // The network gone while it comes in: said (the timeline, a warning), the guest on, its RAM loaded once it is back.
    logs.length = 0;
    pod = await Pod.boot({ engine: lazyEngine(fsFactory({ dataFresh: true, bootFrom: "published", lazyRam: { ms: 400, offline: true } })) });
    for (let i = 0; i < 100 && !events().some((e) => e.startsWith("ram loaded")); i++) await new Promise((r) => setTimeout(r, 20));
    const ev = events();
    assert.ok(ev.indexOf("ram waits for the network") > 0 && ev.indexOf("ram waits for the network") < ev.indexOf("ram network back (200 ms)") && ev.indexOf("ram network back (200 ms)") < ev.findIndex((e) => e.startsWith("ram loaded")), JSON.stringify(ev));
    assert.ok(logs.some((l) => l.startsWith("guest RAM: the network is gone")), JSON.stringify(logs));
    assert.equal((await pod.exec("echo", ["on"])).stdout, "on\n");
    await pod.dispose();
    // Its RAM cannot all come in: the engine ends, saying why.
    logs.length = 0;
    pod = await Pod.boot({ engine: lazyEngine(fsFactory({ dataFresh: true, bootFrom: "published", lazyRam: { ms: 1500, fail: true } })) });
    assert.equal(pod.backend.bootedFrom, "snapshot");
    assert.deepEqual(await pod.backend.host.exited, { reason: "error", message: "guest RAM: mock: HTTP 500" });
    assert.ok(logs.includes("guest RAM: mock: HTTP 500"), JSON.stringify(logs));
    await pod.dispose();
    // Its RAM cannot all come in before the guest is up (the agent waits for it): that engine ends, and the pod boots
    // cold (as from a snapshot whose import failed), saying why once: the FS Worker's why, or the engine's.
    const lateAgent = (fs, data = {}) => lazyEngine(fs, nodeWorker({ lazyRam: true, agentMs: 5000, ...data }));
    for (const [data, ramLazy, why] of [
      [{}, { ms: 50, fail: true }, "guest RAM: mock: HTTP 500"],
      [{ ramFatalMs: 300 }, { ms: 20000 }, "qemu: guest RAM chunk 3 was not loaded within 30 s"],
    ]) {
      logs.length = 0;
      pod = await Pod.boot({ engine: lateAgent(fsFactory({ dataFresh: true, bootFrom: "published", lazyRam: ramLazy }), data) });
      assert.equal(pod.backend.bootedFrom, "cold", why);
      // (the timeline's events are logged too, as "boot: ...")
      const said = logs.filter((l) => l.includes("guest RAM") && !l.startsWith("boot: "));
      assert.equal(said.length, 1, JSON.stringify(logs));
      assert.ok(said[0].startsWith(`boot snapshot not resumed (ENGINE_UNAVAILABLE: ${why}`) && said[0].endsWith("); cold boot"), said[0]);
      const fell = events().indexOf(`${said[0].slice(0, -"; cold boot".length)}, cold boot`);
      assert.ok(fell > events().findIndex((e) => e.startsWith("ram restored (lazily: ")) && fell < events().indexOf("guest ready"), JSON.stringify(events()));
      assert.equal((await pod.exec("echo", ["cold"])).stdout, "cold\n");
      await pod.dispose();
    }
    // An engine without lazy-ram: the RAM imported and restored whole.
    logs.length = 0;
    pod = await Pod.boot({ engine: engine({ fs: fsFactory({ dataFresh: true, bootFrom: "published", lazyRam: { ms: 10 } }), bootSnapshot, onLog }) });
    assert.equal(pod.backend.bootedFrom, "snapshot");
    assert.ok(!logs.includes("fs fetch-boot-snapshot lazy") && !logs.some((l) => l.startsWith("fs restore-memory lazyOffset")), JSON.stringify(logs));
    assert.ok(pod.backend.timeline.some((e) => e.event === "ram restored"));
    await pod.dispose();
    // No boot snapshot: a cold boot, its engine prepared with the whole guest package at once.
    logs.length = 0;
    pod = await Pod.boot({ engine: engine({ fs: fsFactory({ dataFresh: true }), onLog }) });
    assert.equal(pod.backend.bootedFrom, "cold");
    assert.ok(logs.some((l) => l.startsWith("mock engine prepared:")) && !logs.some((l) => l.includes(" guest=")), JSON.stringify(logs));
    await pod.dispose();
  } finally {
    server.close();
    rmSync(snapDir, { recursive: true, force: true });
  }
});

test("a pre-root boot snapshot (taken at the initramfs' hold): later boots resume it with their own data disk, its go once it holds", { skip }, async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { createServer } = await import("node:http");
  const snapDir = mkdtempSync("/tmp/webpod-pre-root-");
  const logs = [];
  const onLog = (_l, text) => logs.push(text);
  // An engine whose initramfs holds for the host's go.
  const holdManifest = { ...manifest, features: ["hold"] };
  const held = (extra = {}, data = {}) => engine({ loadManifest: async () => holdManifest, createWorker: nodeWorker({ hold: true, ...data }), onLog, ...extra });
  const fsFactory = (data) => () => fsWorker("mock-fs-worker.mjs", { podId: "p9" }, { createWorker: deviceWorker("mock-fs-worker.mjs", { snapDir, ...data }), onLog });
  const gone = () => logs.filter((l) => l.startsWith("mock engine: hold "));
  // A cold boot: go once pre-root is on the console (none before: the engine would not pass it), with the clock and
  // entropy. Then the "published" snapshot: a memory snapshot of it, standing in for one taken at the hold.
  const source = await Pod.boot({ memory: "256MiB", engine: held({ fs: fsFactory({}) }) });
  assert.equal(source.backend.bootedFrom, "cold");
  assert.deepEqual(gone(), ["mock engine: hold go clock=now entropy=64"], JSON.stringify(logs));
  assert.ok(!logs.includes("mock engine: agent port written before the hold"), JSON.stringify(logs));
  await source.backend.snapshotMemory("published");
  const kernelCmdline = source.backend.host.boot.kernelCmdline;
  await source.dispose();
  const server = createServer((req, res) => {
    if (req.url !== "/img/boot/boot.json") return res.writeHead(404).end();
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ kind: "boot", point: "pre-root", data: { size: 2 ** 31 }, boot: { memory: "256M", cpus: 1, kernelCmdline } }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const bootSnapshot = `http://127.0.0.1:${server.address().port}/img/boot`;
  try {
    // First boot: resumed with the snapshot's data disk; the resumed initramfs gets its go (no Resume: its agent is
    // not running yet).
    logs.length = 0;
    let pod = await Pod.boot({ engine: held({ fs: fsFactory({ dataFresh: true, bootFrom: "published" }), bootSnapshot }) });
    assert.equal(pod.backend.bootedFrom, "snapshot");
    assert.ok(logs.includes("fs restore boot"), JSON.stringify(logs));
    assert.deepEqual(gone(), ["mock engine: hold go clock=now entropy=64"], JSON.stringify(logs));
    assert.equal((await pod.exec("echo", ["fresh"])).stdout, "fresh\n");
    await pod.dispose();
    // A later boot whose store lacks the snapshot (its import would download it all): cold, and the snapshot fetched
    // in the background for the next boot.
    logs.length = 0;
    pod = await Pod.boot({ engine: held({ fs: fsFactory({ dataFresh: false, bootFrom: "published" }), bootSnapshot }) });
    assert.equal(pod.backend.bootedFrom, "cold");
    assert.ok(logs.includes(`boot snapshot ${bootSnapshot}/: not in this pod's store yet; cold boot, and the snapshot fetched for the next one`), JSON.stringify(logs));
    assert.ok(pod.backend.timeline.some((e) => e.event === "boot snapshot not in the store, cold boot"));
    for (let i = 0; i < 100 && !logs.some((l) => l.includes("fetched for the next boot")); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(logs.includes(`fs fetch-boot-snapshot ${bootSnapshot}/ as boot background`) && logs.includes(`boot snapshot ${bootSnapshot}/: fetched for the next boot (1.2 MB)`), JSON.stringify(logs));
    assert.ok(!logs.includes("fs restore boot"), JSON.stringify(logs));
    await pod.dispose();
    // A later boot whose store has the snapshot's hot set, not all of its RAM (a first boot's page gone as the RAM came
    // in): resumed all the same, imported (the rest of its RAM comes in as the guest runs), its own data disk kept.
    // (its key, which the background fetch kept, gone meanwhile: back for the boot after these)
    const { readFileSync: readKey, writeFileSync: writeKey, rmSync: rmKey } = await import("node:fs");
    const keptKey = readKey(`${snapDir}/boot.key`, "utf8");
    rmKey(`${snapDir}/boot.key`);
    logs.length = 0;
    pod = await Pod.boot({ engine: held({ fs: fsFactory({ dataFresh: false, bootFrom: "published", bootHot: true }), bootSnapshot }) });
    assert.equal(pod.backend.bootedFrom, "snapshot");
    assert.ok(pod.backend.timeline.some((e) => e.event === "boot snapshot's hot set in the store"), JSON.stringify(pod.backend.timeline));
    assert.ok(logs.includes(`fs fetch-boot-snapshot ${bootSnapshot}/ as boot`) && !logs.includes("fs restore boot"), JSON.stringify(logs));
    assert.equal((await pod.exec("echo", ["hot"])).stdout, "hot\n");
    await pod.dispose();
    // Its import failing (boot.json's manifests or the device state not fetched): cold, as without the hot set.
    logs.length = 0;
    pod = await Pod.boot({ engine: held({ fs: fsFactory({ dataFresh: false, bootFrom: "gone", bootHot: true }), bootSnapshot }) });
    assert.equal(pod.backend.bootedFrom, "cold");
    assert.ok(logs.some((l) => /^boot snapshot not resumed \(.*HTTP 404.*\); cold boot$/.test(l)), JSON.stringify(logs));
    await pod.dispose();
    writeKey(`${snapDir}/boot.key`, keptKey);
    // The next one resumes it from the store, with its own data disk: no import, no restore.
    logs.length = 0;
    pod = await Pod.boot({ engine: held({ fs: fsFactory({ dataFresh: false }), bootSnapshot }) });
    assert.equal(pod.backend.bootedFrom, "snapshot");
    assert.ok(!logs.some((l) => l.startsWith("fs fetch-boot-snapshot")) && !logs.includes("fs restore boot"), JSON.stringify(logs));
    assert.ok(pod.backend.timeline.some((e) => e.event === "boot snapshot in the store"));
    assert.deepEqual(gone(), ["mock engine: hold go clock=now entropy=64"], JSON.stringify(logs));
    assert.equal((await pod.exec("echo", ["returning"])).stdout, "returning\n");
    await pod.dispose();
    // bootSnapshotResume "always": the data disk the snapshot's again.
    logs.length = 0;
    pod = await Pod.boot({ engine: held({ fs: fsFactory({ dataFresh: false, bootFrom: "published" }), bootSnapshot, bootSnapshotResume: "always" }) });
    assert.equal(pod.backend.bootedFrom, "snapshot");
    assert.ok(logs.includes("fs restore boot"), JSON.stringify(logs));
    await pod.dispose();
    // A data disk of another size: cold, said, and on the timeline; nothing fetched (it would not resume either).
    logs.length = 0;
    pod = await Pod.boot({ engine: held({ fs: fsFactory({ dataFresh: false, bootFrom: "published", dataSize: 2 ** 30 }), bootSnapshot }) });
    assert.equal(pod.backend.bootedFrom, "cold");
    assert.ok(logs.includes("boot snapshot: the pod's data disk has 1073741824 bytes, the snapshot's 2147483648 (webpod-build snapshot --data): booting cold"), JSON.stringify(logs));
    assert.ok(pod.backend.timeline.some((e) => e.event === "boot snapshot: another data disk size, cold boot"));
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(!logs.some((l) => l.startsWith("fs fetch-boot-snapshot")), JSON.stringify(logs));
    assert.deepEqual(gone(), ["mock engine: hold go clock=now entropy=64"], JSON.stringify(logs));
    await pod.dispose();
    // A go that comes after the hold gave up reaches the agent, which drops it (or none goes: the agent said hello).
    logs.length = 0;
    pod = await Pod.boot({ engine: held({ fs: fsFactory({}) }, { holdMs: 0 }) });
    assert.ok(logs.includes("mock engine: hold gave up"), JSON.stringify(logs));
    assert.equal((await pod.exec("echo", ["late"])).stdout, "late\n");
    await pod.dispose();
  } finally {
    server.close();
    rmSync(snapDir, { recursive: true, force: true });
  }
});

test("an image's boot snapshot variants: the first by default, the one of the app's memory, the least memory on a constrained device", { skip }, async () => {
  const { createServer } = await import("node:http");
  const server = createServer((req, res) => {
    const memory = { "/img/boot/boot.json": "256M", "/img/boot-small/boot.json": "128M" }[req.url];
    if (!memory) return res.writeHead(404).end();
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ kind: "boot", boot: { memory, cpus: 1 } }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const at = `http://127.0.0.1:${server.address().port}/img`;
  const bootSnapshot = [`${at}/boot`, `${at}/boot-small/`];
  const logs = [];
  const onLog = (_l, text) => logs.push(text);
  // (no snapshot behind them: the import fails, the pod boots cold on the chosen one's machine)
  const fs = () => fsWorker("mock-fs-worker.mjs", { podId: "p-var" }, { createWorker: deviceWorker("mock-fs-worker.mjs", { dataFresh: true }), onLog });
  const boot = async (extra = {}) => {
    const pod = await Pod.boot({ ...extra, engine: engine({ fs, bootSnapshot, onLog }) });
    const memory = pod.backend.host.boot.memory;
    await pod.dispose();
    return memory;
  };
  try {
    assert.equal(await boot(), "256M");
    assert.equal(await boot({ memory: "128MiB" }), "128M");
    const nav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1" } });
    let memory;
    try {
      logs.length = 0;
      memory = await boot();
    } finally {
      if (nav) Object.defineProperty(globalThis, "navigator", nav);
      else delete globalThis.navigator;
    }
    assert.equal(memory, "128M");
    assert.ok(logs.some((l) => l.includes("boot-small/, the image's of the least memory (a constrained device)")), JSON.stringify(logs));
  } finally {
    server.close();
  }
});

test("a boot snapshot with host shares the FS Worker does not serve (or the other way): said, before the cold boot", { skip }, async () => {
  const { createServer } = await import("node:http");
  const logs = [];
  const onLog = (_l, text) => logs.push(text);
  const devices = [{ class: "blk", id: "blk0" }, { class: "9p", id: "webpod-ws" }, { class: "9p", id: "webpod-home" }, { class: "9p", id: "webpod-tmp" }];
  const server = createServer((req, res) => {
    if (req.url !== "/img/boot/boot.json") return res.writeHead(404).end();
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ kind: "boot", boot: { memory: "256M", cpus: 1, devices } }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const bootSnapshot = `http://127.0.0.1:${server.address().port}/img/boot`;
  const fsFactory = (init) => () => fsWorker("mock-fs-worker.mjs", { podId: "p-hs", workspace: {}, ...init }, { createWorker: deviceWorker("mock-fs-worker.mjs", { dataFresh: true }), onLog });
  try {
    let pod = await Pod.boot({ engine: engine({ fs: fsFactory({}), bootSnapshot, onLog }) });
    assert.ok(logs.some((l) => l.startsWith("this image's boot snapshot has host shares webpod-home, webpod-tmp: pass them in the FS Worker's init.shares")), JSON.stringify(logs));
    await pod.dispose();
    logs.length = 0;
    pod = await Pod.boot({ engine: engine({ fs: fsFactory({ shares: ["webpod-home", "webpod-tmp"] }), bootSnapshot, onLog }) });
    assert.ok(!logs.some((l) => /host shares/.test(l)), JSON.stringify(logs));
    await pod.dispose();
  } finally {
    server.close();
  }
});

test("ring pumps in a Worker (hidden pages keep guest I/O speed)", { skip }, async () => {
  let created = 0;
  const createPumpWorker = () => {
    created++;
    const w = new Worker(new URL("./fixtures/pump-worker-node.mjs", import.meta.url));
    const adapter = { onmessage: null, postMessage: (m, tr) => w.postMessage(m, tr), terminate: () => void w.terminate() };
    w.on("message", (data) => adapter.onmessage?.({ data }));
    return adapter;
  };
  const pod = await Pod.boot({ engine: engine({ createPumpWorker }) });
  try {
    assert.equal(created, 1);
    assert.deepEqual(await pod.exec("sh", ["-c", "echo pumped; exit 2"]), { code: 2, signal: null, stdout: "pumped\n", stderr: "" });
    let n = 0;
    for await (const c of pod.spawn("head", ["-c", "3000000", "/dev/zero"]).stdout) n += c.length;
    assert.equal(n, 3_000_000);
    assert.equal((await pod.exec("wc", ["-c"], { stdin: new Uint8Array(1_500_000) })).stdout.trim(), "1500000");
    const reader = pod.console.readable.getReader();
    let text = "";
    while (!text.includes("mock engine booted")) text += new TextDecoder().decode((await reader.read()).value);
    reader.releaseLock();
    const w = pod.console.writable.getWriter();
    await w.write(new TextEncoder().encode("ping"));
    w.releaseLock();
    const r2 = pod.console.readable.getReader();
    let echo = "";
    while (!echo.includes("ping")) echo += new TextDecoder().decode((await r2.read()).value);
    r2.releaseLock();
    // QMP also goes through the pump Worker.
    assert.deepEqual(await pod.backend.host.qmp.execute("query-status"), { status: "running", running: true });
  } finally {
    await pod.dispose();
  }
});
