// Pod.listStorage / Pod.deleteStorage over fakes of OPFS, Web Locks and IndexedDB (the browsers' own: e2e
// pod-storage.spec.ts).
import assert from "node:assert/strict";
import test from "node:test";

import { Pod } from "../dist/index.js";

class FakeFile {
  constructor(name, size) {
    Object.assign(this, { kind: "file", name, size });
  }
  async getFile() {
    return { size: this.size };
  }
}

class FakeDir {
  kind = "directory";
  entries = new Map();
  constructor(name) {
    this.name = name;
  }
  async getDirectoryHandle(name, { create = false } = {}) {
    let e = this.entries.get(name);
    if (!e && create) this.entries.set(name, (e = new FakeDir(name)));
    if (!e) throw Object.assign(new Error(`${name} not found`), { name: "NotFoundError" });
    if (e.kind !== "directory") throw Object.assign(new Error(`${name} is a file`), { name: "TypeMismatchError" });
    return e;
  }
  async removeEntry(name) {
    if (!this.entries.delete(name)) throw Object.assign(new Error(`${name} not found`), { name: "NotFoundError" });
  }
  async *values() {
    yield* this.entries.values();
  }
  file(path, size) {
    const parts = path.split("/");
    let d = this;
    for (const p of parts.slice(0, -1)) {
      if (!d.entries.has(p)) d.entries.set(p, new FakeDir(p));
      d = d.entries.get(p);
    }
    d.entries.set(parts.at(-1), new FakeFile(parts.at(-1), size));
  }
  has(path) {
    let d = this;
    for (const p of path.split("/")) {
      d = d?.entries?.get(p);
      if (!d) return false;
    }
    return true;
  }
}

/** Web Locks: exclusive, ifAvailable, signal; held by "other" (another tab) until released. */
class FakeLocks {
  held = new Map();
  waiters = [];
  hold(name) {
    this.held.set(name, "other");
  }
  release(name) {
    this.held.delete(name);
    const w = this.waiters.filter((x) => x.name === name);
    this.waiters = this.waiters.filter((x) => x.name !== name);
    for (const x of w) x.grant();
  }
  async query() {
    return { held: [...this.held.keys()].map((name) => ({ name, mode: "exclusive" })), pending: this.waiters.map((w) => ({ name: w.name })) };
  }
  async request(name, options, cb) {
    if (this.held.has(name)) {
      if (options.ifAvailable) return cb(null);
      await new Promise((resolve, reject) => {
        const w = { name, grant: resolve };
        this.waiters.push(w);
        options.signal?.addEventListener("abort", () => {
          this.waiters = this.waiters.filter((x) => x !== w);
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
      });
    }
    this.held.set(name, "me");
    try {
      return await cb({ name });
    } finally {
      this.release(name);
    }
  }
}

function env() {
  const root = new FakeDir("");
  const locks = new FakeLocks();
  const dbs = new Set();
  Object.defineProperty(globalThis.navigator, "storage", { value: { getDirectory: async () => root }, configurable: true });
  Object.defineProperty(globalThis.navigator, "locks", { value: locks, configurable: true });
  globalThis.indexedDB = {
    async databases() {
      return [...dbs].map((name) => ({ name, version: 1 }));
    },
    deleteDatabase(name) {
      const req = {};
      setTimeout(() => {
        dbs.delete(name);
        req.onsuccess?.();
      }, 0);
      return req;
    },
  };
  return { root, locks, dbs };
}

function layout(root, id) {
  root.file(`webpod-pods/${id}/data/0`, 4 << 20);
  root.file(`webpod-pods/${id}/boot-snapshot.key`, 64);
  root.file(`webpod-snapshots/${id}/index`, 100);
  root.file(`webpod-snapshots/${id}/manifests/a`, 1000);
  root.file(`webpod-ws/${id}/meta.a`, 3000);
  root.file(`webpod-ws/${id}/blobs/7`, 20000);
  root.file(`webpod-home/${id}/meta.a`, 500);
  root.file(`webpod-net/${id}.ca.pem`, 2000);
}

test("listStorage: the pods with storage, in use or not, their sizes", async () => {
  const { root, locks, dbs } = env();
  layout(root, "a");
  root.file("webpod-ws/b/meta.a", 10);
  dbs.add("webpod-pod-c");
  dbs.add("other-db");
  root.file("webpod-snapshot-chunks/ab/abcd", 1 << 20);
  root.file("webpod-chunks/ab/abcd", 1 << 20);
  locks.hold("webpod:ws:b");
  assert.deepEqual(await Pod.listStorage(), [
    { id: "a", inUse: false },
    { id: "b", inUse: true },
    { id: "c", inUse: false },
  ]);
  const sized = await Pod.listStorage({ sizes: true });
  assert.deepEqual(sized.map((p) => [p.id, p.bytes]), [["a", (4 << 20) + 64 + 100 + 1000 + 3000 + 20000 + 500], ["b", 10], ["c", 0]]);
});

test("deleteStorage: removes the pod's stores, keeps the shared ones and other pods'", async () => {
  const { root, dbs } = env();
  layout(root, "a");
  layout(root, "b");
  root.file("webpod-snapshot-chunks/ab/abcd", 1 << 20);
  dbs.add("webpod-pod-a");
  dbs.add("webpod-snapshots-b");
  const { removed } = await Pod.deleteStorage("a");
  assert.deepEqual(removed, ["webpod-pods/a", "webpod-snapshots/a", "webpod-ws/a", "webpod-home/a", "webpod-net/a.ca.pem", "indexedDB webpod-pod-a"]);
  for (const p of ["webpod-pods/a", "webpod-snapshots/a", "webpod-ws/a", "webpod-home/a", "webpod-net/a.ca.pem"]) assert.equal(root.has(p), false, p);
  for (const p of ["webpod-pods/b", "webpod-ws/b", "webpod-net/b.ca.pem", "webpod-snapshot-chunks/ab/abcd"]) assert.equal(root.has(p), true, p);
  assert.deepEqual([...dbs], ["webpod-snapshots-b"]);
  assert.deepEqual((await Pod.listStorage()).map((p) => p.id), ["b"]);
  // Again: nothing left to remove.
  assert.deepEqual((await Pod.deleteStorage("a")).removed, []);
  // caKey: another name, or kept.
  root.file("webpod-net/mine.ca.pem", 1);
  assert.deepEqual((await Pod.deleteStorage("b", { caKey: "mine" })).removed, ["webpod-pods/b", "webpod-snapshots/b", "webpod-ws/b", "webpod-home/b", "webpod-net/mine.ca.pem", "indexedDB webpod-snapshots-b"]);
  assert.equal(root.has("webpod-net/b.ca.pem"), true);
  layout(root, "c");
  assert.equal((await Pod.deleteStorage("c", { caKey: null })).removed.includes("webpod-net/c.ca.pem"), false);
  assert.equal(root.has("webpod-net/c.ca.pem"), true);
});

test("deleteStorage: EBUSY while the pod is in use, or waits for it; abort; bad ids", async () => {
  const { root, locks } = env();
  layout(root, "a");
  locks.hold("webpod:ws:a");
  await assert.rejects(Pod.deleteStorage("a"), (e) => e.code === "EBUSY" && /workspace \(lock webpod:ws:a\)/.test(e.message));
  assert.equal(root.has("webpod-ws/a"), true);
  // Nothing of it was removed, and the locks it took are free again.
  assert.equal(root.has("webpod-pods/a"), true);
  assert.equal(locks.held.has("webpod:pod:a"), false);
  const waiting = Pod.deleteStorage("a", { wait: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(root.has("webpod-ws/a"), true);
  locks.release("webpod:ws:a");
  assert.equal((await waiting).removed.length, 5);
  layout(root, "a");
  locks.hold("webpod:home:a");
  const ac = new AbortController();
  const aborted = Pod.deleteStorage("a", { wait: true, signal: ac.signal });
  setTimeout(() => ac.abort(), 10);
  await assert.rejects(aborted, (e) => e.code === "ABORTED");
  assert.equal(root.has("webpod-ws/a"), true);
  for (const bad of ["", ".", "..", "a/b", 7]) await assert.rejects(Pod.deleteStorage(bad), (e) => e.code === "EINVAL");
  await assert.rejects(Pod.deleteStorage("a", { caKey: "x/y" }), (e) => e.code === "EINVAL");
});
