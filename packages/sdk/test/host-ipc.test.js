// SpawnOptions.ipc: the app's IPC channel to a host node process (the mock host node's "ipc" action), on a host-only
// pod's mock FS and net Workers; and the spawns that cannot have one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { Pod, fsWorker, netWorker } from "../dist/index.js";
import { createMemoryBackend } from "../dist/testing/index.js";

const adapt = (w) => {
  const adapter = { onmessage: null, onerror: null, postMessage: (m, t) => w.postMessage(m, t), terminate: () => void w.terminate() };
  w.on("message", (data) => adapter.onmessage?.({ data }));
  w.on("error", (e) => adapter.onerror?.({ message: e.message }));
  return adapter;
};
const deviceWorker = (file) => () => adapt(new Worker(new URL(`./fixtures/${file}`, import.meta.url)));
const hostNode = () => adapt(new Worker(new URL("./fixtures/mock-host-node.mjs", import.meta.url)));
const js = (...actions) => ["-e", JSON.stringify(actions)];
const hostExec = { node: true, workerUrl: "mock", createWorker: hostNode, preflight: async () => null, pool: 0 };

const bootHostOnly = () =>
  Pod.boot({
    guest: false,
    executionOrigin: false,
    engine: {
      fs: () => fsWorker("mock-fs-worker.mjs", { podId: "ipc", imageUrl: null, workspace: { localPaths: [] } }, { createWorker: deviceWorker("mock-fs-worker.mjs") }),
      net: netWorker("mock-net-worker.mjs", { createWorker: deviceWorker("mock-net-worker.mjs") }),
    },
    hostExec,
  });

const next = (ipc) => new Promise((resolve) => { const off = ipc.on("message", (m) => { off(); resolve(m); }); });

test("ipc: messages both ways, in order, as JSON; node's own left out; the channel ends with a side's end", async () => {
  const pod = await bootHostOnly();
  try {
    const p = pod.spawn("node", js(["ipc", { hello: "from the process" }], ["exit", 0]), { ipc: true, cwd: "/workspace" });
    assert.equal(p.runner, "host");
    assert.ok(p.ipc);
    const out = new Response(p.stdout).text();
    // (the first message was cut across two frames, behind a NODE_ one)
    assert.deepEqual(await next(p.ipc), { hello: "from the process" });
    const got = [];
    const all = new Promise((resolve) => p.ipc.on("message", (m) => { got.push(m); if (got.length === 2) resolve(); }));
    p.ipc.send({ n: 1, skipped: undefined });
    p.ipc.send([2, "two"]);
    await all;
    assert.deepEqual(got, [{ echo: { n: 1 }, fd: "3", mode: "json", ipc: 3 }, { echo: [2, "two"], fd: "3", mode: "json", ipc: 3 }]);
    const disconnected = new Promise((resolve) => p.ipc.on("disconnect", resolve));
    p.ipc.send({ bye: true });
    await disconnected;
    assert.equal(p.ipc.connected, false);
    p.ipc.send({ dropped: true });
    assert.throws(() => p.ipc.send(undefined), TypeError);
    assert.equal(await out, "ipc ended\n");
    assert.equal((await p.exit).code, 0);
  } finally {
    await pod.dispose();
  }
});

test("ipc: the app's disconnect ends the process's channel; its exit ends the app's", async () => {
  const pod = await bootHostOnly();
  try {
    const p = pod.spawn("node", js(["ipc", { ready: 1 }], ["exit", 0]), { ipc: true, cwd: "/workspace" });
    await next(p.ipc);
    p.ipc.disconnect();
    assert.equal(p.ipc.connected, false);
    assert.equal(await new Response(p.stdout).text(), "ipc ended\n");
    const q = pod.spawn("node", js(["exit", 4]), { ipc: true, cwd: "/workspace" });
    await new Promise((resolve) => q.ipc.on("disconnect", resolve));
    assert.equal((await q.exit).code, 4);
    // without ipc: none
    const r = pod.spawn("node", js(["exit", 0]), { cwd: "/workspace" });
    assert.equal(r.ipc, undefined);
    await r.exit;
  } finally {
    await pod.dispose();
  }
});

test("ipc: a spawn that would not be a host node process is refused (UNSUPPORTED)", async () => {
  const pod = await bootHostOnly();
  try {
    const sh = pod.spawn("sh", ["-c", "echo hi"], { ipc: true, cwd: "/workspace" });
    await assert.rejects(sh.exit, (e) => e.code === "UNSUPPORTED" && /IPC channel \(ipc: true\) needs a host node process/.test(e.message));
  } finally {
    await pod.dispose();
  }
  // A pod without host mode: its backend's spawn would run it, without a channel.
  const plain = await Pod.boot({ backend: createMemoryBackend() });
  try {
    const p = plain.spawn("node", ["x.js"], { ipc: true });
    await assert.rejects(p.exit, (e) => e.code === "UNSUPPORTED" && /hostExec off/.test(e.message));
  } finally {
    await plain.dispose();
  }
});
