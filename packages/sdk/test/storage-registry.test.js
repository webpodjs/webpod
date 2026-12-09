// Where pods had storage (storage-registry.ts; docs/design/storage.md, "Storage the browser cleared"): the app's page
// notes each pod's storage in an origin, and a boot whose FS Worker found every store new while a boot before found
// them reports it lost. Over a fake localStorage; the pods host-only on the mock FS Worker (its init's `fresh` as the
// test says). The browsers' own: e2e pod-storage-lost.spec.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { Pod, fsWorker, netWorker } from "../dist/index.js";
import { forgetStorage, noteStorage, registryOff } from "../dist/storage-registry.js";

class FakeStorage {
  map = new Map();
  getItem(k) {
    return this.map.has(k) ? this.map.get(k) : null;
  }
  setItem(k, v) {
    this.map.set(k, String(v));
  }
  removeItem(k) {
    this.map.delete(k);
  }
}
const local = new FakeStorage();
Object.defineProperty(globalThis, "localStorage", { value: local, configurable: true, writable: true });
Object.defineProperty(globalThis, "location", { value: { origin: "https://app.example", href: "https://app.example/" }, configurable: true });

const ORIGIN = "https://exec.example";
const entry = (origin, name) => JSON.parse(local.getItem(`webpod-storage:${origin}/${name}`) ?? "null");
const note = (name, storage, now, origin = ORIGIN) => {
  const warned = [];
  noteStorage(origin, name, storage, (t) => warned.push(t), now);
  return warned;
};

test("noteStorage: a first boot noted, the next ones seen; every store new after that: lost, warned, noted again", () => {
  const first = { data: "", workspace: "", fresh: true };
  assert.deepEqual(note("p", first, 1000), []);
  assert.equal(first.lost, undefined);
  assert.deepEqual(entry(ORIGIN, "p"), { since: 1000, seen: 1000 });
  const next = { data: "", workspace: "", fresh: false };
  assert.deepEqual(note("p", next, 2000), []);
  assert.equal(next.lost, undefined);
  assert.deepEqual(entry(ORIGIN, "p"), { since: 1000, seen: 2000 });
  // The partition cleared: every store new again.
  const gone = { data: "", workspace: "", fresh: true };
  const warned = note("p", gone, 3000);
  assert.deepEqual(gone.lost, { since: 1000, seen: 2000 });
  assert.equal(warned.length, 1);
  assert.match(warned[0], /^storage: pod p had storage in https:\/\/exec\.example \(first seen 1970-01-01T00:00:01Z, last at a boot 1970-01-01T00:00:02Z\) and this boot found none: it starts empty\. The browser deleted it \(Safari's tracking prevention deletes a cross-site execution origin's storage/);
  // Its new storage from now on: the next boot is a normal one.
  assert.deepEqual(entry(ORIGIN, "p"), { since: 3000, seen: 3000 });
  const after = { data: "", workspace: "", fresh: false };
  assert.deepEqual(note("p", after, 4000), []);
  assert.equal(after.lost, undefined);
});

test("noteStorage: an origin of its own for each execution origin; nothing without the FS Worker's word", () => {
  note("q", { data: "", workspace: "", fresh: false }, 1000);
  // Another execution origin: its storage is another one, new there.
  const moved = { data: "", workspace: "", fresh: true };
  assert.deepEqual(note("q", moved, 2000, "https://exec2.example"), []);
  assert.equal(moved.lost, undefined);
  assert.deepEqual(entry("https://exec2.example", "q"), { since: 2000, seen: 2000 });
  assert.deepEqual(entry(ORIGIN, "q"), { since: 1000, seen: 1000 });
  // An ephemeral pod, a pod in memory or an FS Worker before 0.4.4 (no fresh), none: not noted, nothing reported.
  for (const s of [{ data: "memory", workspace: "memory", pod: true, fresh: true }, { data: "", workspace: "no-opfs" }, null]) {
    assert.deepEqual(note("r", s, 1000), []);
    assert.equal(entry(ORIGIN, "r"), null);
  }
  // A broken entry: taken for none.
  local.setItem(`webpod-storage:${ORIGIN}/s`, "{nope");
  const s = { data: "", workspace: "", fresh: true };
  assert.deepEqual(note("s", s, 5000), []);
  assert.equal(s.lost, undefined);
  assert.deepEqual(entry(ORIGIN, "s"), { since: 5000, seen: 5000 });
});

test("forgetStorage: the next boot with every store new is a first one", () => {
  note("t", { data: "", workspace: "", fresh: true }, 1000);
  forgetStorage(ORIGIN, ["t", "other"]);
  assert.equal(entry(ORIGIN, "t"), null);
  const again = { data: "", workspace: "", fresh: true };
  assert.deepEqual(note("t", again, 2000), []);
  assert.equal(again.lost, undefined);
});

test("noteStorage: a localStorage that throws changes nothing of the boot", () => {
  const throwing = { getItem() { throw new Error("SecurityError"); }, setItem() { throw new Error("QuotaExceededError"); }, removeItem() { throw new Error("no"); } };
  Object.defineProperty(globalThis, "localStorage", { value: throwing, configurable: true, writable: true });
  try {
    const s = { data: "", workspace: "", fresh: true };
    assert.deepEqual(note("u", s, 1000), []);
    assert.equal(s.lost, undefined);
    forgetStorage(ORIGIN, ["u"]);
  } finally {
    Object.defineProperty(globalThis, "localStorage", { value: local, configurable: true, writable: true });
  }
});

// Pod.boot in this page (the mock FS Worker's init says fresh), Pod.deleteStorage and dispose({ deleteStorage }).
const adapt = (w) => {
  const adapter = { onmessage: null, onerror: null, postMessage: (m, t) => w.postMessage(m, t), terminate: () => void w.terminate() };
  w.on("message", (data) => adapter.onmessage?.({ data }));
  w.on("error", (e) => adapter.onerror?.({ message: e.message }));
  return adapter;
};
const deviceWorker = (file, workerData) => () => adapt(new Worker(new URL(`./fixtures/${file}`, import.meta.url), { workerData }));
const hostNode = () => adapt(new Worker(new URL("./fixtures/mock-host-node.mjs", import.meta.url)));
const hostExec = { node: true, workerUrl: "mock", createWorker: hostNode, preflight: async () => null, pool: 0 };
async function boot(podId, fresh, extra = {}) {
  const logs = [];
  const onLog = (level, text) => logs.push(`${level} ${text}`);
  const pod = await Pod.boot({
    guest: false,
    executionOrigin: false,
    engine: {
      fs: () => fsWorker("mock-fs-worker.mjs", { podId, imageUrl: null, workspace: { localPaths: [] } }, { createWorker: deviceWorker("mock-fs-worker.mjs", { fresh }), onLog }),
      net: netWorker("mock-net-worker.mjs", { createWorker: deviceWorker("mock-net-worker.mjs"), onLog }),
      onLog,
    },
    hostExec,
    ...extra,
  });
  return { pod, logs };
}
/** Pod.deleteStorage's OPFS and Web Locks: nothing of the pod there. */
function emptyOrigin() {
  const root = { async getDirectoryHandle() { throw Object.assign(new Error("not found"), { name: "NotFoundError" }); }, async removeEntry() { throw Object.assign(new Error("not found"), { name: "NotFoundError" }); } };
  const locks = { async query() { return { held: [], pending: [] }; }, async request(name, options, cb) { return cb({ name }); } };
  Object.defineProperty(globalThis.navigator, "storage", { value: { getDirectory: async () => root }, configurable: true });
  Object.defineProperty(globalThis.navigator, "locks", { value: locks, configurable: true });
  globalThis.indexedDB = { async databases() { return []; } };
}

test("Pod.boot: a pod whose storage in this page's origin is gone: storage.lost and engine.onLog's warning", async () => {
  const id = "pod-lost";
  let { pod, logs } = await boot(id, true);
  assert.equal(pod.backend.storage.fresh, true);
  assert.equal(pod.backend.storage.lost, undefined);
  const since = entry("https://app.example", id).since;
  await pod.dispose();
  ({ pod, logs } = await boot(id, false));
  assert.equal(pod.backend.storage.lost, undefined);
  assert.ok(!logs.some((l) => /had storage in/.test(l)), logs.join("\n"));
  await pod.dispose();
  ({ pod, logs } = await boot(id, true));
  assert.equal(pod.backend.storage.lost.since, since);
  assert.ok(logs.some((l) => /^warn storage: pod pod-lost had storage in https:\/\/app\.example \(first seen .* and this boot found none: it starts empty/.test(l)), logs.join("\n"));
  await pod.dispose();
  // Keyed by the persist name where the pod has one.
  ({ pod } = await boot("id-1", true, { persist: "project" }));
  await pod.dispose();
  assert.notEqual(entry("https://app.example", "project"), null);
  assert.equal(entry("https://app.example", "id-1"), null);
  ({ pod, logs } = await boot("id-2", true, { persist: "project" }));
  assert.ok(pod.backend.storage.lost, "the persist name's storage: lost");
  await pod.dispose();
});

test("Pod.deleteStorage and dispose({ deleteStorage }) forget the pod: its next boot is a first one", async () => {
  emptyOrigin();
  let { pod } = await boot("pod-del", true);
  await pod.dispose({ deleteStorage: true });
  assert.equal(entry("https://app.example", "pod-del"), null);
  ({ pod } = await boot("pod-del", true));
  assert.equal(pod.backend.storage.lost, undefined);
  await pod.dispose();
  assert.notEqual(entry("https://app.example", "pod-del"), null);
  await Pod.deleteStorage("pod-del");
  assert.equal(entry("https://app.example", "pod-del"), null);
  // A persist name: the one caKey says.
  ({ pod } = await boot("pod-del", true, { persist: "named" }));
  await pod.dispose();
  await Pod.deleteStorage("pod-del", { caKey: "named" });
  assert.equal(entry("https://app.example", "named"), null);
});

test("registryOff (the execution origin's frame): nothing noted", () => {
  registryOff();
  const s = { data: "", workspace: "", fresh: true };
  note("v", { data: "", workspace: "", fresh: false }, 1000);
  assert.deepEqual(note("v", s, 2000), []);
  assert.equal(entry(ORIGIN, "v"), null);
});
