// Staged boot (docs/design/staged-boot.md): Pod.boot({ waitFor: "host" }) against the mock engine, whose agent channel
// reaches a real webpod-agent; the engine's channels are held back so that the guest is still booting.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { Pod, WebPodError, fsWorker, netWorker } from "../dist/index.js";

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
  return () => {
    const w = new Worker(mockUrl, { workerData: { agentBin, ...data } });
    const adapter = { onmessage: null, onerror: null, postMessage: (m) => w.postMessage(m), terminate: () => void w.terminate() };
    w.on("message", (data) => adapter.onmessage?.({ data }));
    w.on("error", (e) => adapter.onerror?.({ message: e.message }));
    return adapter;
  };
}

function deviceWorker(file, workerData) {
  return () => {
    const w = new Worker(new URL(`./fixtures/${file}`, import.meta.url), { workerData });
    const adapter = { onmessage: null, onerror: null, postMessage: (m, t) => w.postMessage(m, t), terminate: () => void w.terminate() };
    w.on("message", (data) => adapter.onmessage?.({ data }));
    w.on("error", (e) => adapter.onerror?.({ message: e.message }));
    return adapter;
  };
}

const engine = (extra = {}) => ({
  manifestUrl: mockUrl.href.replace("mock-engine.mjs", "manifest.json"),
  loadManifest: async () => manifest,
  ...extra,
});

/** The page side of the mock FS Worker's workspace port: stat answered there, its events to onPageChanges. */
function stubWorkspaceFs(port, { onPageChanges }) {
  let next = 1;
  const pending = new Map();
  port.on("message", (m) => {
    if (m.type === "events") onPageChanges(m.events.map(({ type, path }) => ({ type, path })));
    else pending.get(m.id)?.(m.result);
  });
  const rpc = (op, args) => new Promise((r) => (pending.set(next, r), port.postMessage({ id: next++, op, args })));
  return { stat: (p) => rpc("stat", [p]), close: () => port.close() };
}

const settledIn = async (p, ms) => Promise.race([p.then(() => "resolved", () => "rejected"), new Promise((r) => setTimeout(() => r("pending"), ms))]);

test("waitFor: host: the workspace serves at once, what needs the guest waits for it, then runs", { skip }, async () => {
  const mountPoint = `/tmp/webpod-staged-ws-${process.pid}`;
  mkdirSync(mountPoint, { recursive: true });
  const logs = [];
  const onLog = (_l, text) => logs.push(text);
  const fs = () => fsWorker("mock-fs-worker.mjs", { podId: "s1", workspace: { mountPoint } }, { createWorker: deviceWorker("mock-fs-worker.mjs"), onLog });
  const net = netWorker("mock-net-worker.mjs", { createWorker: deviceWorker("mock-net-worker.mjs"), onLog });
  const pod = await Pod.boot({ waitFor: "host", engine: engine({ fs, net, onLog, createWorkspaceFs: stubWorkspaceFs, createWorker: nodeWorker({ channelsMs: 700 }) }) });
  try {
    assert.equal(pod.guestState, "booting");
    assert.ok(logs.includes("net start guest=true"), JSON.stringify(logs));
    assert.ok(pod.backend.timeline.some((e) => e.event === "host ready"));
    assert.ok(!pod.backend.timeline.some((e) => e.event === "guest ready"));
    // The workspace: the FS Worker's, now.
    assert.deepEqual(await pod.fs.stat(`${mountPoint}/x`), { type: "file", size: 42, mode: 0o644, mtime: 0, path: `${mountPoint}/x` });
    // The rest of the tree and a guest process: once the guest is up.
    const stat = pod.fs.stat("/tmp");
    const echo = pod.exec("echo", ["queued"]);
    stat.catch(() => {});
    echo.catch(() => {});
    assert.equal(await settledIn(stat, 100), "pending");
    assert.throws(() => pod.backend.host, (e) => e instanceof WebPodError && e.code === "UNSUPPORTED");
    await pod.ready.guest;
    assert.equal(pod.guestState, "ready");
    assert.equal((await stat).type, "dir");
    assert.equal((await echo).stdout, "queued\n");
    const events = pod.backend.timeline.map((e) => e.event);
    assert.ok(events.indexOf("host ready") < events.indexOf("channels") && events.indexOf("agent hello") < events.indexOf("guest ready"), JSON.stringify(events));
    assert.equal(pod.backend.bootedFrom, "cold");
    assert.ok(pod.backend.host.devices.some((d) => d.class === "net"));
  } finally {
    await pod.dispose();
    rmSync(mountPoint, { recursive: true, force: true });
  }
});

test("waitFor: guest (the default): both stages are done when Pod.boot resolves", { skip }, async () => {
  const pod = await Pod.boot({ engine: engine({ createWorker: nodeWorker() }) });
  try {
    assert.equal(pod.guestState, "ready");
    assert.equal(await settledIn(pod.ready.host, 0), "resolved");
    assert.equal(await settledIn(pod.ready.guest, 0), "resolved");
    assert.equal((await pod.exec("echo", ["up"])).stdout, "up\n");
  } finally {
    await pod.dispose();
  }
});

test("waitFor: host, the engine stage fails: ready.guest rejects, so do the calls that need the guest; the pod goes on", { skip }, async () => {
  const mountPoint = `/tmp/webpod-staged-ws2-${process.pid}`;
  const fs = () => fsWorker("mock-fs-worker.mjs", { podId: "s2", workspace: { mountPoint } }, { createWorker: deviceWorker("mock-fs-worker.mjs") });
  const pod = await Pod.boot({ waitFor: "host", engine: engine({ fs, createWorkspaceFs: stubWorkspaceFs, createWorker: nodeWorker({ failBoot: true }) }) });
  try {
    const echo = pod.exec("echo", ["never"]);
    echo.catch(() => {});
    await assert.rejects(pod.ready.guest, (e) => e instanceof WebPodError && /mock boot refused/.test(e.message));
    assert.equal(pod.guestState, "failed");
    await assert.rejects(echo, (e) => /mock boot refused/.test(e.message));
    await assert.rejects(pod.fs.readdir("/"), (e) => /mock boot refused/.test(e.message));
    assert.equal((await pod.fs.stat(`${mountPoint}/y`)).size, 42);
  } finally {
    await pod.dispose();
  }
  // waitFor: guest: the boot itself rejects.
  await assert.rejects(Pod.boot({ engine: engine({ createWorker: nodeWorker({ failBoot: true }) }) }), (e) => /mock boot refused/.test(e.message));
});

test("waitFor: host, disposed while the guest boots: what waits rejects with DISPOSED", { skip }, async () => {
  const pod = await Pod.boot({ waitFor: "host", engine: engine({ createWorker: nodeWorker({ channelsMs: 500 }) }) });
  const echo = pod.exec("echo", ["never"]);
  echo.catch(() => {});
  await pod.dispose();
  await assert.rejects(pod.ready.guest, (e) => e.code === "DISPOSED");
  await assert.rejects(echo, (e) => e.code === "DISPOSED");
});

/** The page side of the mock FS Worker's workspace port, with a watch that records what it was asked. */
function watchingWorkspaceFs(watches) {
  return (port, opts) => ({
    ...stubWorkspaceFs(port, opts),
    watch: async (path, listener, options) => {
      watches.push({ path, recursive: options?.recursive === true });
      queueMicrotask(() => listener([{ type: "create", path: `${path}/new` }]));
      return { close: async () => {} };
    },
  });
}

test("waitFor: workspace: pod.fs on the workspace (watch too) at once; the net Worker started once the FS Worker opened; processes, pod.net and hostExec wait for the host stage", { skip }, async () => {
  const mountPoint = `/tmp/webpod-staged-ws3-${process.pid}`;
  mkdirSync(mountPoint, { recursive: true });
  const logs = [];
  const onLog = (_l, text) => logs.push(text);
  // (the order of the FS Worker's open and the net Worker's start: the start once the FS Worker is open, whose
  // downloads the net Worker's would share)
  const order = [];
  const fs = () => fsWorker("mock-fs-worker.mjs", { podId: "s3", workspace: { mountPoint } }, { createWorker: deviceWorker("mock-fs-worker.mjs"), onLog }).then((a) => (order.push("fs opened"), a));
  const net = netWorker("mock-net-worker.mjs", { createWorker: deviceWorker("mock-net-worker.mjs", { startMs: 400 }), onLog });
  const start = net.start;
  net.start = (...a) => (order.push("net start"), start(...a));
  const watches = [];
  const pod = await Pod.boot({ waitFor: "workspace", executionOrigin: false, hostExec: { node: true, workerUrl: "host-exec.js" }, engine: engine({ fs, net, onLog, createWorkspaceFs: watchingWorkspaceFs(watches), createWorker: nodeWorker({ channelsMs: 300 }) }) });
  try {
    assert.deepEqual(order, ["fs opened", "net start"]);
    assert.equal(await settledIn(pod.ready.workspace, 0), "resolved");
    assert.equal(await settledIn(pod.ready.host, 0), "pending");
    assert.equal(pod.hostExec.status.node, "starting");
    assert.equal(pod.guestState, "booting");
    // The workspace: the FS Worker's, now; a recursive watch there too.
    assert.equal((await pod.fs.stat(`${mountPoint}/x`)).size, 42);
    const seen = [];
    await pod.fs.watch(mountPoint, (events) => seen.push(...events), { recursive: true });
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(watches, [{ path: mountPoint, recursive: true }]);
    assert.deepEqual(seen.map((e) => e.path), [`${mountPoint}/new`]);
    // A process and a connection: once the host stage is done (the process then routed: the guest here).
    const echo = pod.exec("echo", ["early"]);
    const p = pod.spawn("true");
    assert.equal(p.runner, undefined);
    const conn = pod.net.connect(8080);
    echo.catch(() => {});
    conn.catch(() => {});
    assert.equal(await settledIn(conn, 100), "pending");
    await pod.ready.host;
    // (the controller's status: no cross-origin isolation in node)
    assert.equal(pod.hostExec.status.node, "unavailable");
    assert.ok((await conn).readable);
    assert.equal((await echo).stdout, "early\n");
    assert.equal(p.runner, "guest");
    await p.exit;
    const events = pod.backend.timeline.map((e) => e.event);
    assert.ok(events.indexOf("workspace ready") < events.indexOf("host ready") && events.indexOf("host ready") < events.indexOf("guest ready"), JSON.stringify(events));
  } finally {
    await pod.dispose();
    rmSync(mountPoint, { recursive: true, force: true });
  }
});

test("waitFor: workspace, the net Worker does not start: ready.host rejects, so do waiting processes and connections (and the guest); the workspace goes on", { skip }, async () => {
  const mountPoint = `/tmp/webpod-staged-ws4-${process.pid}`;
  mkdirSync(mountPoint, { recursive: true });
  const fs = () => fsWorker("mock-fs-worker.mjs", { podId: "s4", workspace: { mountPoint } }, { createWorker: deviceWorker("mock-fs-worker.mjs") });
  const net = () => netWorker("mock-net-worker.mjs", { createWorker: deviceWorker("mock-net-worker.mjs", { failStart: true }) });
  const pod = await Pod.boot({ waitFor: "workspace", executionOrigin: false, hostExec: { node: true, workerUrl: "host-exec.js" }, engine: engine({ fs, net: net(), createWorkspaceFs: stubWorkspaceFs, createWorker: nodeWorker() }) });
  try {
    const echo = pod.exec("echo", ["never"]);
    const conn = pod.net.connect(8080);
    echo.catch(() => {});
    conn.catch(() => {});
    const refused = (e) => e instanceof WebPodError && /mock net Worker refused to start/.test(e.message);
    await assert.rejects(pod.ready.host, refused);
    await assert.rejects(echo, refused);
    await assert.rejects(conn, (e) => /mock net Worker refused to start/.test(e.message));
    assert.equal(pod.hostExec.status.node, "unavailable");
    assert.match(pod.hostExec.status.reason, /mock net Worker refused to start/);
    await assert.rejects(pod.ready.guest);
    assert.equal((await pod.fs.stat(`${mountPoint}/y`)).size, 42);
  } finally {
    await pod.dispose();
  }
  // waitFor: host: the boot itself rejects.
  await assert.rejects(Pod.boot({ waitFor: "host", engine: engine({ fs, net: net(), createWorkspaceFs: stubWorkspaceFs, createWorker: nodeWorker() }) }), (e) => /mock net Worker refused to start/.test(e.message));
  rmSync(mountPoint, { recursive: true, force: true });
});

test("waitFor: workspace, disposed during the host stage: what waits rejects with DISPOSED", { skip }, async () => {
  const net = netWorker("mock-net-worker.mjs", { createWorker: deviceWorker("mock-net-worker.mjs", { startMs: 500 }) });
  const pod = await Pod.boot({ waitFor: "workspace", engine: engine({ net, createWorker: nodeWorker() }) });
  const echo = pod.exec("echo", ["never"]);
  echo.catch(() => {});
  await pod.dispose();
  await assert.rejects(pod.ready.host, (e) => e.code === "DISPOSED");
  await assert.rejects(echo, (e) => e.code === "DISPOSED");
});

test("waitFor: anything else is EINVAL", async () => {
  await assert.rejects(Pod.boot({ waitFor: "soon", engine: engine() }), (e) => e.code === "EINVAL" && /waitFor/.test(e.message));
});

// An on-demand pod (docs/design/attach-guest.md): a host-only pod until attachGuest(), which boots its guest into it.
test('guest "on-demand": a host-only pod until attachGuest(), then its guest boots into it', { skip }, async () => {
  const mountPoint = `/tmp/webpod-ondemand-ws-${process.pid}`;
  mkdirSync(mountPoint, { recursive: true });
  const logs = [];
  const onLog = (_l, text) => logs.push(text);
  const fs = () => fsWorker("mock-fs-worker.mjs", { podId: "od", imageUrl: "img", volumes: "later", workspace: { mountPoint, localPaths: [] } }, { createWorker: deviceWorker("mock-fs-worker.mjs"), onLog });
  const net = netWorker("mock-net-worker.mjs", { createWorker: deviceWorker("mock-net-worker.mjs"), onLog });
  const hostNode = () => {
    const w = new Worker(new URL("./fixtures/mock-host-node.mjs", import.meta.url));
    const adapter = { onmessage: null, onerror: null, postMessage: (m, t) => w.postMessage(m, t), terminate: () => void w.terminate() };
    w.on("message", (data) => adapter.onmessage?.({ data }));
    w.on("error", (e) => adapter.onerror?.({ message: e.message }));
    return adapter;
  };
  await assert.rejects(Pod.boot({ guest: "on-demand", executionOrigin: false, engine: engine({ fs, net, onLog }) }), (e) => e.code === "EINVAL" && /hostExec/.test(e.message));
  const pod = await Pod.boot({
    guest: "on-demand",
    executionOrigin: false,
    engine: engine({ fs, net, onLog, createWorkspaceFs: stubWorkspaceFs, createWorker: nodeWorker() }),
    hostExec: { node: true, workerUrl: "mock", createWorker: hostNode, preflight: async () => null, pool: 0, defaultTools: false },
  });
  try {
    assert.equal(pod.guestState, "none");
    assert.equal(pod.config.guest, "on-demand");
    assert.ok(logs.includes("net start guest=false"), JSON.stringify(logs));
    assert.ok(!logs.includes("fs open-volumes"));
    // Until the attach: a host-only pod's.
    // (a program of the guest's: echo and uname, builtins of the host shell's, run there now)
    await assert.rejects(pod.exec("gcc", ["--version"]), (e) => e.code === "UNSUPPORTED" && /attachGuest/.test(e.message));
    assert.equal(await settledIn(pod.ready.guest, 50), "pending");
    const host = await pod.exec("node", ["-e", JSON.stringify([["exit", 0]])]);
    assert.equal(host.code, 0);
    const states = [];
    pod.on("guest-state", (s) => states.push(s));
    const attached = pod.attachGuest();
    assert.equal(pod.attachGuest(), attached);
    assert.equal(pod.guestState, "booting");
    await attached;
    assert.equal(pod.guestState, "ready");
    assert.deepEqual(states, ["booting", "ready"]);
    assert.ok(logs.includes("fs open-volumes"), JSON.stringify(logs));
    assert.equal(await settledIn(pod.ready.guest, 0), "resolved");
    assert.equal((await pod.exec("echo", ["up"])).stdout, "up\n");
    const events = pod.backend.timeline.map((e) => e.event);
    assert.ok(events.indexOf("guest attached") < events.indexOf("volumes opened") && events.indexOf("volumes opened") < events.indexOf("guest ready"), JSON.stringify(events));
    await pod.attachGuest();
  } finally {
    await pod.dispose();
    rmSync(mountPoint, { recursive: true, force: true });
  }
});


test('guest "on-demand": a failed attach leaves the host side, a later one boots the guest; dispose during an attach', { skip }, async () => {
  const mountPoint = `/tmp/webpod-ondemand-ws2-${process.pid}`;
  mkdirSync(mountPoint, { recursive: true });
  const fs = () => fsWorker("mock-fs-worker.mjs", { podId: "od2", imageUrl: "img", volumes: "later", workspace: { mountPoint, localPaths: [] } }, { createWorker: deviceWorker("mock-fs-worker.mjs") });
  const hostNode = () => {
    const w = new Worker(new URL("./fixtures/mock-host-node.mjs", import.meta.url));
    const adapter = { onmessage: null, onerror: null, postMessage: (m, t) => w.postMessage(m, t), terminate: () => void w.terminate() };
    w.on("message", (data) => adapter.onmessage?.({ data }));
    w.on("error", (e) => adapter.onerror?.({ message: e.message }));
    return adapter;
  };
  const hostExec = { node: true, workerUrl: "mock", createWorker: hostNode, preflight: async () => null, pool: 0, defaultTools: false };
  let engines = 0;
  const createWorker = () => (engines++ === 0 ? nodeWorker({ failBoot: true }) : nodeWorker())();
  const pod = await Pod.boot({ guest: "on-demand", executionOrigin: false, engine: engine({ fs, createWorkspaceFs: stubWorkspaceFs, createWorker }), hostExec });
  try {
    await assert.rejects(pod.attachGuest(), (e) => /mock boot refused/.test(e.message));
    assert.equal(pod.guestState, "failed");
    await assert.rejects(pod.ready.guest, (e) => /mock boot refused/.test(e.message));
    assert.equal((await pod.exec("node", ["-e", JSON.stringify([["exit", 0]])])).code, 0);
    await pod.attachGuest();
    assert.equal(pod.guestState, "ready");
    assert.equal(await settledIn(pod.ready.guest, 0), "resolved");
    assert.equal((await pod.exec("echo", ["again"])).stdout, "again\n");
  } finally {
    await pod.dispose();
  }
  const slow = await Pod.boot({ guest: "on-demand", executionOrigin: false, engine: engine({ fs, createWorkspaceFs: stubWorkspaceFs, createWorker: nodeWorker({ channelsMs: 500 }) }), hostExec });
  const attaching = slow.attachGuest();
  attaching.catch(() => {});
  const echo = slow.exec("echo", ["never"]);
  echo.catch(() => {});
  await slow.dispose();
  await assert.rejects(attaching, (e) => e.code === "DISPOSED");
  await assert.rejects(echo, (e) => e.code === "DISPOSED");
  rmSync(mountPoint, { recursive: true, force: true });
});

