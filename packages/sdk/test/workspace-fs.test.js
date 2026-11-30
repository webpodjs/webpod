// createWorkspaceFs against the real RPC server (packages/fs-worker/src/rpc.js) over a
// MessageChannel, with a small in-memory stand-in for the wasm WorkspaceFs.
import assert from "node:assert/strict";
import test from "node:test";

import { createWorkspaceFs } from "../dist/index.js";
import { serveWorkspace } from "../../fs-worker/src/rpc.js";

function fakeWorkspace() {
  const files = new Map([["/workspace", { type: "dir" }]]);
  const err = (code, errno, path) => Object.assign(new Error(`${code}: ${path}`), { code, errno });
  const need = (p) => {
    const f = files.get(p);
    if (!f) throw err("ENOENT", 2, p);
    return f;
  };
  const events = [];
  return {
    events,
    async readFile(p) { return need(p).data.slice(); },
    async readAt(p, off, len) { return need(p).data.slice(off, off + len); },
    async write(p, off, data, create, truncate) {
      let f = files.get(p);
      if (!f) { if (!create) throw err("ENOENT", 2, p); f = { type: "file", data: new Uint8Array(0) }; files.set(p, f); events.push({ origin: "page", type: "create", path: p }); }
      if (truncate) f.data = new Uint8Array(0);
      const end = off + data.length;
      if (f.data.length < end) { const n = new Uint8Array(end); n.set(f.data); f.data = n; }
      f.data.set(data, off);
      events.push({ origin: "page", type: "modify", path: p });
    },
    async readdir(p) {
      need(p);
      return [...files.keys()].filter((k) => k.startsWith(p + "/") && !k.slice(p.length + 1).includes("/")).map((k) => ({ name: k.slice(p.length + 1), type: files.get(k).type }));
    },
    async mkdir(p) { if (files.has(p)) throw err("EEXIST", 17, p); files.set(p, { type: "dir" }); },
    async rm(p) { need(p); files.delete(p); },
    async stat(p) { const f = need(p); return { type: f.type, size: f.data?.length ?? 0, mode: 0o100644, mtime: 1 }; },
    async rename(a, b) { files.set(b, need(a)); files.delete(a); },
    async chmod(p) { need(p); },
    async symlink() {},
    async readlink() { return "t"; },
    syncs: 0,
    async sync() { this.syncs++; },
  };
}

function setup(opts, settle, clear, hooks) {
  const ws = fakeWorkspace();
  const { port1, port2 } = new MessageChannel();
  const broadcast = serveWorkspace(ws, port2, { settle, clear, ...hooks });
  const fs = createWorkspaceFs(port1, opts);
  return { ws, fs, broadcast, close: () => { fs.close(); port2.close(); } };
}

test("read, write (chunked and streamed), readdir, stat, errors", async () => {
  const { fs, close } = setup();
  try {
    await fs.writeFile("/workspace/a.txt", "hello");
    assert.equal(await fs.readFile("/workspace/a.txt", "utf8"), "hello");
    const big = new Uint8Array(2.5 * 1024 * 1024).map((_, i) => i % 251);
    await fs.writeFile("/workspace/big", big);
    const back = await fs.readFile("/workspace/big");
    assert.ok(back.length === big.length && back.every((b, i) => b === big[i]), `big file differs (${back.length} bytes)`);
    const chunks = [];
    for await (const c of fs.createReadStream("/workspace/big")) chunks.push(c);
    assert.equal(chunks.reduce((n, c) => n + c.length, 0), big.length);
    const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("ab")); c.enqueue(new TextEncoder().encode("cd")); c.close(); } });
    await fs.writeFile("/workspace/s", stream);
    assert.equal(await fs.readFile("/workspace/s", "utf8"), "abcd");
    await fs.writeFile("/workspace/empty", new Uint8Array(0));
    assert.equal((await fs.stat("/workspace/empty")).size, 0);
    assert.deepEqual((await fs.readdir("/workspace")).map((e) => e.name).sort(), ["a.txt", "big", "empty", "s"]);
    await assert.rejects(fs.readFile("/workspace/nope"), (e) => e.code === "ENOENT");
    await assert.rejects(fs.mkdir("/workspace/a.txt"), (e) => e.code === "EEXIST");
  } finally {
    close();
  }
});

test("events: page changes go to onPageChanges, watchers filter by path", async () => {
  const page = [];
  const { fs, broadcast, close } = setup({ onPageChanges: (e) => page.push(...e) });
  try {
    const seen = [];
    const flat = [];
    await fs.watch("/workspace/src", (e) => seen.push(...e), { recursive: true });
    await fs.watch("/workspace", (e) => flat.push(...e));
    broadcast([
      { origin: "guest", type: "create", path: "/workspace/src/a/b.js" },
      { origin: "page", type: "modify", path: "/workspace/x" },
      { origin: "guest", type: "delete", path: "/workspace/srcfoo" },
    ]);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(page, [{ type: "modify", path: "/workspace/x" }]);
    assert.deepEqual(seen, [{ type: "create", path: "/workspace/src/a/b.js" }]);
    assert.deepEqual(flat.map((e) => e.path), ["/workspace/x", "/workspace/srcfoo"]);
  } finally {
    close();
  }
});

test("a replay the consumer confirms is reported back with the batch's seq", async () => {
  const told = [];
  let confirm = true;
  const { broadcast, close } = setup({ onPageChanges: () => Promise.resolve(confirm) }, undefined, undefined, { replayed: (seq) => told.push(seq) });
  try {
    broadcast([{ origin: "page", type: "create", path: "/workspace/a" }], 7);
    broadcast([{ origin: "guest", type: "create", path: "/workspace/g" }], 8); // nothing to replay
    await new Promise((r) => setTimeout(r, 20));
    confirm = false; // an older agent: sent, not confirmed
    broadcast([{ origin: "page", type: "create", path: "/workspace/b" }], 9);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(told, [7]);
  } finally {
    close();
  }
});

test("with a replay consumer, changes resolve at once and settle() waits for their replay", async () => {
  let release;
  let settles = 0;
  const settle = () => (settles++, new Promise((r) => (release = r)));
  const { fs, close } = setup({ onPageChanges: () => {} }, settle);
  try {
    await fs.writeFile("/workspace/new.txt", "x");
    assert.equal(settles, 0, "a write does not wait");
    let done = 0;
    const s = fs.settle().then(() => done++);
    // Nothing changed since (a second spawn right after the first): waits for the same one.
    const s2 = fs.settle().then(() => done++);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(done, 0, "waits for the replay");
    assert.equal(settles, 1);
    release();
    await Promise.all([s, s2]);
    assert.equal(done, 2);
    assert.equal(await fs.readFile("/workspace/new.txt", "utf8"), "x");
    await fs.settle(); // nothing changed since: no round trip
    assert.equal(settles, 1);
  } finally {
    close();
  }
  // Without one (no guest to replay to), nothing waits.
  const plain = setup({}, () => new Promise(() => {}));
  try {
    await plain.fs.writeFile("/workspace/a", "y");
    await plain.fs.settle();
  } finally {
    plain.close();
  }
});

test("settle waits for the ops sent before it (one held by a replay) before settling", async () => {
  let release;
  const order = [];
  const clear = (paths) => (release === undefined && paths.includes("/workspace/held") ? new Promise((r) => (release = r)) : undefined);
  const settle = async () => order.push("settled");
  const { fs, close } = setup({ onPageChanges: () => {} }, settle, clear);
  try {
    const w = fs.writeFile("/workspace/held", "x").then(() => order.push("written"));
    const s = fs.settle().then(() => order.push("settle resolved"));
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(order, []);
    release();
    await Promise.all([w, s]);
    assert.deepEqual(order, ["written", "settled", "settle resolved"]);
  } finally {
    close();
  }
});

test("with a replay consumer, mkdir -p makes one level at a time (each replayed while empty)", async () => {
  const { ws, fs, close } = setup({ onPageChanges: () => {} }, async () => {});
  const made = [];
  const mkdir = ws.mkdir;
  ws.mkdir = async (p, recursive) => {
    made.push([p, recursive]);
    return mkdir(p);
  };
  try {
    await fs.mkdir("/workspace/a/b/c", { recursive: true });
    assert.deepEqual(made.filter(([, r]) => r), [], "no recursive RPC");
    assert.deepEqual(made.map(([p]) => p), ["/workspace/a", "/workspace/a/b", "/workspace/a/b/c"]);
    await fs.mkdir("/workspace/a/b/c", { recursive: true }); // exists: nothing made
    assert.equal(made.length, 3);
    await fs.writeFile("/workspace/f", "x");
    await assert.rejects(fs.mkdir("/workspace/f", { recursive: true }), (e) => e.code === "EEXIST");
    await assert.rejects(fs.mkdir("/workspace/f/g", { recursive: true }), (e) => e.code === "ENOTDIR");
  } finally {
    close();
  }
});

test("an op on a path being replayed waits for the replay first", async () => {
  let release;
  let busy = true;
  const asked = [];
  const clear = (paths) => {
    asked.push(paths);
    return busy && paths.includes("/workspace/busy") ? new Promise((r) => (release = r)) : undefined;
  };
  const { fs, close } = setup({}, undefined, clear);
  try {
    let done = false;
    const w = fs.writeFile("/workspace/busy", "x").then(() => (done = true));
    await fs.writeFile("/workspace/free", "y"); // not held up
    assert.equal(done, false);
    busy = false;
    release();
    await w;
    assert.equal(await fs.readFile("/workspace/busy", "utf8"), "x");
    await fs.rename("/workspace/free", "/workspace/moved");
    await fs.symlink("target", "/workspace/link");
    assert.deepEqual(asked.slice(-2), [["/workspace/free", "/workspace/moved"], ["/workspace/link"]]);
  } finally {
    close();
  }
});

test("reads wait only on their own path; a listing shows the page's view of entries being replayed", async () => {
  const asked = [];
  const clear = (paths, read) => void asked.push([paths, read]);
  const pending = (path) => ({ "/workspace/new": "create", "/workspace/both": "create", "/workspace/gone": "delete" })[path];
  const { ws, fs, close } = setup({}, undefined, clear, { pending, hidden: (p) => p === "/workspace/node_modules" });
  try {
    for (const name of ["new.~wp", "both", "both.~wp", "gone", "other.~wp", "node_modules", "plain"]) await ws.write(`/workspace/${name}`, 0, new Uint8Array(1), true, false, 0o644);
    asked.length = 0;
    assert.deepEqual((await fs.readdir("/workspace")).map((e) => e.name).sort(), ["both", "new", "other.~wp", "plain"]);
    await fs.stat("/workspace/plain");
    await fs.chmod("/workspace/plain", 0o600);
    assert.deepEqual(asked, [[["/workspace"], true], [["/workspace/plain"], true], [["/workspace/plain"], false]]);
  } finally {
    close();
  }
});

test("close rejects pending and later calls", async () => {
  const { fs, close } = setup();
  close();
  await assert.rejects(fs.stat("/workspace"), (e) => e.code === "DISPOSED");
});

test("writeFile is durable by default (the workspace syncs), not with durable: false", async () => {
  const { ws, fs, close } = setup();
  await fs.writeFile("/workspace/d1", "x");
  assert.equal(ws.syncs, 1);
  await fs.writeFile("/workspace/d2", "x", { durable: false });
  assert.equal(ws.syncs, 1);
  close();
});
