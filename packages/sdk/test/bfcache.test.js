// The page going into the back/forward cache (pagehide with persisted, bfcache.ts): the pod lets go of its storage and
// host processes there; once the page is back (pageshow) it is disposed, emits "released", and the page reloads unless
// a listener calls preventDefault(). Synthetic events on a global EventTarget, as a page has; the mock Workers.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Worker } from "node:worker_threads";

// (before the SDK's first pod: bfcache.ts listens on the global object once it has one)
const page = new EventTarget();
globalThis.addEventListener = page.addEventListener.bind(page);
globalThis.removeEventListener = page.removeEventListener.bind(page);
let reloads = 0;
globalThis.location = { href: "http://localhost/app/", reload: () => void reloads++ };
const transition = (type, persisted) => page.dispatchEvent(Object.assign(new Event(type), { persisted }));

const { DeviceWorker, Pod, WebPodError, fsWorker, netWorker } = await import("../dist/index.js");

const made = [];
const adapt = (w, name) => {
  const adapter = { name, sent: [], terminated: false, onmessage: null, onerror: null, postMessage: (m, t) => (adapter.sent.push(m), w.postMessage(m, t)), terminate: () => ((adapter.terminated = true), void w.terminate()) };
  w.on("message", (data) => adapter.onmessage?.({ data }));
  w.on("error", (e) => adapter.onerror?.({ message: e.message }));
  made.push(adapter);
  return adapter;
};
const deviceWorker = (file, workerData) => () => adapt(new Worker(new URL(`./fixtures/${file}`, import.meta.url), { workerData }), file);
const hostNode = () => adapt(new Worker(new URL("./fixtures/mock-host-node.mjs", import.meta.url)), "host");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const js = (...actions) => ["-e", JSON.stringify(actions)];

async function bootHostOnly(fsData) {
  const logs = [];
  const onLog = (_l, text) => logs.push(text);
  const pod = await Pod.boot({
    guest: false,
    executionOrigin: false,
    engine: {
      fs: () => fsWorker("mock-fs-worker.mjs", { podId: "bf", imageUrl: null, workspace: { localPaths: [] } }, { createWorker: deviceWorker("mock-fs-worker.mjs", fsData), onLog }),
      net: netWorker("mock-net-worker.mjs", { createWorker: deviceWorker("mock-net-worker.mjs"), onLog }),
      onLog,
    },
    hostExec: { node: true, workerUrl: "mock", createWorker: hostNode, preflight: async () => null, pool: 1 },
  });
  return { pod, logs };
}

test("pagehide with persisted: the host processes end, the FS Worker stops at once and is terminated, the pod refuses calls; pageshow: released, disposed, the page reloads", async () => {
  made.length = 0;
  reloads = 0;
  const { pod } = await bootHostOnly();
  const p = pod.spawn("node", js(["wait", 60_000]));
  await new Promise((r) => setTimeout(r, 100));
  // A pagehide that is not into the back/forward cache: nothing lets go.
  transition("pagehide", false);
  assert.equal(pod.disposed, false);
  assert.equal((await pod.exec("node", js(["exit", 0]))).code, 0);
  const events = [];
  pod.on("released", (e) => events.push([e.reason, e.defaultPrevented]));
  transition("pagehide", true);
  const fs = made.find((w) => w.name === "mock-fs-worker.mjs");
  const hosts = made.filter((w) => w.name === "host");
  assert.deepEqual(fs.sent.filter((m) => m.type === "stop").map((m) => m.quick === true && m.done instanceof SharedArrayBuffer), [true]);
  assert.equal(fs.terminated, true);
  assert.ok(hosts.length >= 2 && hosts.every((w) => w.terminated), JSON.stringify(hosts.map((w) => w.terminated)));
  assert.equal(pod.disposed, true);
  assert.throws(() => pod.spawn("node", []), (e) => e instanceof WebPodError && e.code === "DISPOSED" && /back\/forward cache/.test(e.message));
  await assert.rejects(pod.fs.readdir("/workspace"), (e) => e.code === "DISPOSED");
  assert.equal((await p.exit.catch((e) => e)).signal ?? "rejected", "SIGKILL");
  assert.deepEqual(events, []);
  assert.equal(reloads, 0);
  // Back: the listeners, then the reload; the dispose finishes (the net Worker stopped too).
  transition("pageshow", true);
  assert.deepEqual(events, [["back-forward-cache", false]]);
  assert.equal(reloads, 1);
  const net = made.find((w) => w.name === "mock-net-worker.mjs");
  for (let i = 0; i < 100 && !net.terminated; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(net.terminated, true);
  // Once: another pageshow does nothing.
  transition("pageshow", true);
  assert.equal(reloads, 1);
});

test("released: a listener's preventDefault() keeps the page; a pod disposed before does not take part", async () => {
  made.length = 0;
  reloads = 0;
  const kept = await bootHostOnly();
  const gone = await bootHostOnly();
  const seen = [];
  gone.pod.on("released", () => seen.push("gone"));
  await gone.pod.dispose();
  kept.pod.on("released", (e) => {
    seen.push("kept " + e.defaultPrevented);
    e.preventDefault();
  });
  transition("pagehide", true);
  transition("pageshow", true);
  assert.deepEqual(seen, ["kept false"]);
  assert.equal(reloads, 0);
  assert.equal(kept.pod.disposed, true);
});

test("DeviceWorker.stopNow: terminated once its ring waits are settled; not when they are not (iOS 26 hung terminate() so)", async () => {
  const stuck = new DeviceWorker("mock-fs-worker.mjs", { createWorker: deviceWorker("mock-fs-worker.mjs", { stuck: true }) });
  const t0 = performance.now();
  assert.equal(stuck.stopNow(200), false);
  assert.ok(performance.now() - t0 >= 190);
  assert.equal(made.at(-1).terminated, false);
  await stuck.stop(100);
  const quick = new DeviceWorker("mock-fs-worker.mjs", { createWorker: deviceWorker("mock-fs-worker.mjs") });
  // (the mock sets its words as it takes the message: the spin waits for its thread)
  assert.equal(quick.stopNow(2000), true);
  assert.equal(made.at(-1).terminated, true);
  await assert.rejects(quick.request({ type: "snapshots" }, () => true), (e) => e.code === "DISPOSED");
  await quick.stop();
});

test("a dispose that waits for the FS Worker's store: the page going into the back/forward cache terminates it at once, and the dispose ends; no released, no reload", async () => {
  made.length = 0;
  reloads = 0;
  const { pod } = await bootHostOnly({ storeMs: 60_000 });
  const seen = [];
  pod.on("released", () => seen.push("released"));
  let ended = false;
  const disposing = pod.dispose().then(() => (ended = true));
  const fs = made.find((w) => w.name === "mock-fs-worker.mjs");
  for (let i = 0; i < 100 && !fs.sent.some((m) => m.type === "stop"); i++) await sleep(20);
  // (its storing in: the dispose waits for it, past the 2 s grace)
  await sleep(2500);
  assert.equal(fs.terminated, false);
  assert.equal(ended, false);
  transition("pagehide", true);
  assert.equal(fs.terminated, true);
  assert.deepEqual(fs.sent.filter((m) => m.type === "stop").map((m) => m.quick === true), [false]);
  await disposing;
  transition("pageshow", true);
  assert.deepEqual(seen, []);
  assert.equal(reloads, 0);
});

test("dispose({ deleteStorage: true }) does not store what the FS Worker keeps for the pod's next boot: a quick stop", async () => {
  made.length = 0;
  const { pod } = await bootHostOnly({ storeMs: 60_000 });
  const t0 = performance.now();
  // (the delete that follows needs Web Locks: node 22 lacks them, and it fails; node 24 has navigator.locks, and it
  // deletes what there is, nothing here)
  const disposed = pod.dispose({ deleteStorage: true });
  if (globalThis.navigator?.locks) await disposed;
  else await assert.rejects(disposed, (e) => e.code === "UNSUPPORTED" && /Web Locks/.test(e.message));
  assert.ok(performance.now() - t0 < 1500, `${Math.round(performance.now() - t0)} ms`);
  const fs = made.find((w) => w.name === "mock-fs-worker.mjs");
  assert.deepEqual(fs.sent.filter((m) => m.type === "stop").map((m) => m.quick === true), [true]);
});
