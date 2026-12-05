// The pod's other tabs sharing the workspace (packages/fs-worker/src/tabs.js): calls served by the
// holder in a 9P session of their own, events with their origins, sessions pushed for a takeover,
// and what a holder change does to calls in flight.
import assert from "node:assert/strict";
import test from "node:test";

import { FidTracker, SESSION_PUSH_MS, WorkspaceClient, WorkspaceHost, parseSession, tabLock } from "../../fs-worker/src/tabs.js";

const wait = (ms = 10) => new Promise((r) => setTimeout(r, ms));
let n = 0;
const channelName = () => `webpod:ws:test-${process.pid}-${n++}`;

/** A WorkspaceFs stand-in: views by client record their calls; events as forClient tags them. */
function fakeWorkspace() {
  const calls = [];
  const events = [];
  const view = (client) => ({
    client,
    async readFile(path) {
      calls.push([client, "readFile", path]);
      if (path === "/workspace/missing") throw Object.assign(new Error("ENOENT: " + path), { code: "ENOENT", errno: 2 });
      return new TextEncoder().encode(`${path} for ${client}`);
    },
    async write(path) {
      calls.push([client, "write", path]);
      events.push({ origin: client ? `page:${client}` : "page", type: "create", path });
    },
    async p9(msg) {
      calls.push([client, "p9", msg.length]);
      return msg;
    },
    async p9Reset() {
      calls.push([client, "p9Reset"]);
    },
    async sync() {
      calls.push([client, "sync"]);
    },
    async p9Session() {
      return new Uint8Array([7, client.length]);
    },
    async p9Adopt(session) {
      calls.push([client, "p9Adopt", [...session]]);
      return 0;
    },
  });
  const ws = { ...view(""), forClient: view, takeEvents: () => events.splice(0) };
  return { ws, calls, events };
}

/** navigator.locks stand-in: tab locks are granted when `release(name)` is called. */
function fakeLocks() {
  const waiting = new Map();
  return {
    request(name, cb) {
      return new Promise((resolve) => waiting.set(name, () => resolve(cb())));
    },
    release: (name) => waiting.get(name)?.(),
    waiting,
  };
}

function holder(name, { id = "h", ws = fakeWorkspace(), locks = fakeLocks() } = {}) {
  const channel = new BroadcastChannel(name);
  let host;
  const flush = () => host.broadcast(ws.ws.takeEvents());
  host = new WorkspaceHost(ws.ws, channel, { id, pod: "p", flush, locks });
  return { host, channel, ...ws, locks, close: () => (host.close(), channel.close()) };
}

function client(name, id) {
  const channel = new BroadcastChannel(name);
  const c = new WorkspaceClient(channel, { id });
  return { c, close: () => (c.detach(), channel.close()) };
}

test("a tab's calls are served by the holder in its own view, errors keep their code", async () => {
  const name = channelName();
  const h = holder(name);
  const { c, close } = client(name, "b");
  assert.equal(await c.found, "h");
  assert.equal(new TextDecoder().decode(await c.readFile("/workspace/a")), "/workspace/a for b");
  await assert.rejects(c.readFile("/workspace/missing"), (e) => e.code === "ENOENT" && e.errno === 2);
  assert.deepEqual(await c.p9(new Uint8Array([1, 2, 3])), new Uint8Array([1, 2, 3]));
  await c.sync(); // a durable write or a flush: the holder syncs
  assert.deepEqual(h.calls.map((x) => x.slice(0, 2)), [["b", "readFile"], ["b", "readFile"], ["b", "p9"], ["b", "sync"]]);
  assert.equal(c.ephemeral, "shared");
  await assert.rejects(c.snapshot(), (e) => e.code === "EBUSY");
  // The holder waits on the tab's lock to know when it is gone.
  assert.ok(h.locks.waiting.has(tabLock("p", "b")));
  close();
  h.close();
});

test("events: the holder's own origins qualified; a tab sees its guest's as guest, the rest as page", async () => {
  const name = channelName();
  const h = holder(name);
  const b = client(name, "b");
  await b.c.found;
  // Answered after the events of the call: they are there once it resolves.
  await b.c.write("/workspace/from-b");
  assert.deepEqual(b.c.takeEvents(), [{ origin: "page", type: "create", path: "/workspace/from-b" }]);
  h.host.broadcast([
    { origin: "page", type: "create", path: "/workspace/h-page" },
    { origin: "guest", type: "modify", path: "/workspace/h-guest" },
    { origin: "guest:b", type: "delete", path: "/workspace/b-guest" },
    { origin: "guest:c", type: "create", path: "/workspace/c-guest", dir: true },
  ]);
  await wait();
  assert.deepEqual(b.c.takeEvents(), [
    { origin: "page", type: "create", path: "/workspace/h-page" },
    { origin: "page", type: "modify", path: "/workspace/h-guest" },
    { origin: "guest", type: "delete", path: "/workspace/b-guest" },
    { origin: "page", type: "create", path: "/workspace/c-guest", dir: true },
  ]);
  b.close();
  h.close();
});

test("a tab's 9P session is pushed to it after its 9P calls, at most every SESSION_PUSH_MS", async () => {
  const name = channelName();
  const h = holder(name);
  const b = client(name, "b");
  await b.c.found;
  assert.equal(b.c.session, undefined);
  await b.c.p9(new Uint8Array(11));
  await b.c.p9(new Uint8Array(11));
  await wait(SESSION_PUSH_MS + 50);
  assert.deepEqual(b.c.session, new Uint8Array([7, 1]));
  b.close();
  h.close();
});

test("a holder change fails the calls in flight with EIO; the new one adopts the tab's session", async () => {
  const name = channelName();
  const old = holder(name, { id: "h1" });
  const b = client(name, "b");
  await b.c.found;
  b.c.session = new Uint8Array([9, 9]);
  old.host.close(); // gone: its calls are not answered
  const inFlight = b.c.readFile("/workspace/a");
  await wait();
  const next = holder(name, { id: "h2" }); // announces itself
  await assert.rejects(inFlight, (e) => e.code === "EIO");
  await wait();
  assert.equal(b.c.holder, "h2");
  assert.deepEqual(next.calls, [["b", "p9Adopt", [9, 9]]]);
  assert.equal(new TextDecoder().decode(await b.c.readFile("/workspace/a")), "/workspace/a for b");
  b.close();
  old.channel.close();
  next.close();
});

test("a tab that says bye, or whose lock is released (it crashed), loses its 9P session", async () => {
  const name = channelName();
  const h = holder(name);
  const b = client(name, "b");
  const c = client(name, "c");
  await Promise.all([b.c.found, c.c.found]);
  assert.deepEqual(h.host.clients.sort(), ["b", "c"]);
  await b.c.close();
  await wait();
  h.locks.release(tabLock("p", "c"));
  await wait();
  assert.deepEqual(h.host.clients, []);
  assert.deepEqual(h.calls.filter((x) => x[1] === "p9Reset").map((x) => x[0]).sort(), ["b", "c"]);
  b.close();
  c.close();
  h.close();
});

// 9P messages for FidTracker: size[4] type[1] tag[2] and the fields (u32s, u16s, strings, raw bytes).
function msg(type, ...fields) {
  const parts = fields.map((f) => {
    if (typeof f === "string") { const s = new TextEncoder().encode(f); return Uint8Array.from([s.length & 255, s.length >> 8, ...s]); }
    if (f instanceof Uint8Array) return f;
    if (typeof f === "object") return Uint8Array.from([f.u16 & 255, f.u16 >> 8]);
    return Uint8Array.from([f & 255, (f >>> 8) & 255, (f >>> 16) & 255, (f >>> 24) & 255]);
  });
  const len = 7 + parts.reduce((s, p) => s + p.length, 0), m = new Uint8Array(len);
  m.set([len & 255, len >> 8, 0, 0, type, 1, 0]);
  let o = 7;
  for (const p of parts) m.set(p, o), (o += p.length);
  return m;
}
const qid = (ino, type = 0) => Uint8Array.from([type, 0, 0, 0, 0, ino, 0, 0, 0, 0, 0, 0, 0]);
const lerror = msg(7, 2);
/** A parsed session as [fid, kind, ino, uid, open, listing bytes] (nodes) or [fid, kind] for the others. */
const summary = (s) => [...parseSession(s).fids].map(([fid, f]) => (f.kind === 0 ? [fid, 0, f.ino[0], new DataView(f.raw.buffer, f.raw.byteOffset).getUint32(13, true), f.raw[17], [...f.listing]] : [fid, f.kind]));

test("FidTracker: the fids a session's requests and replies made and clunked", () => {
  const t = new FidTracker();
  const pushed = new Uint8Array([1, 2, 3]);
  // Before its Tversion it knows too little: the pushed session as it is.
  assert.equal(t.session(pushed), pushed);
  const steps = [
    [msg(100, 8192, "9P2000.L"), msg(101, 4096, "9P2000.L")],
    [msg(104, 0, 0xffffffff, "root", "/workspace", 0), msg(105, qid(1, 0x80))],
    [msg(110, 0, 1, { u16: 1 }, "a"), msg(111, { u16: 1 }, qid(5))], // a: ino 5
    [msg(12, 1, 0), msg(13, qid(5), 0)], // open
    [msg(110, 0, 2, { u16: 2 }, "d", "b"), msg(111, { u16: 2 }, qid(3, 0x80), qid(6))], // d/b: ino 6
    [msg(110, 0, 3, { u16: 2 }, "d", "missing"), msg(111, { u16: 1 }, qid(3, 0x80))], // partial: no fid 3
    [msg(110, 0, 4, { u16: 1 }, "nope"), lerror], // failed: no fid 4
    [msg(110, 0, 7, { u16: 0 }), msg(111, { u16: 0 })], // a clone of the root
    [msg(14, 7, "new", 0o102, 0o644, 0), msg(15, qid(9), 0)], // created: fid 7 is ino 9, open
    [msg(110, 2, 2, { u16: 0 }), msg(111, { u16: 0 })], // a walk to itself: 2 is not open
    [msg(30, 0, 8, "user.x"), msg(31, 0, 0)], // an xattr read
  ];
  for (const [m, r] of steps) { t.sent(m); t.note(m, r); }
  // A clunk and a remove: gone at once, whatever their answers.
  t.sent(msg(120, 1));
  t.sent(msg(122, 6));
  const s = t.session(undefined);
  assert.equal(parseSession(s).msize, 4096);
  assert.deepEqual(summary(s), [[0, 0, 1, 0, 0, [0]], [2, 0, 6, 0, 0, [0]], [7, 0, 9, 0, 1, [0]]]);
  // A new Tversion: a new session.
  t.note(msg(100, 8192, "9P2000.L"), msg(101, 8192, "9P2000.L"));
  assert.deepEqual(summary(t.session(undefined)), []);
});

test("FidTracker: a listing and an xattr transfer of the last push go on, for the same fid on the same inode", () => {
  const t = new FidTracker();
  for (const [m, r] of [
    [msg(100, 8192, "9P2000.L"), msg(101, 8192, "9P2000.L")],
    [msg(104, 0, 0xffffffff, "", "", 1000), msg(105, qid(1, 0x80))],
    [msg(110, 0, 1, { u16: 0 }), msg(111, { u16: 0 })], // a clone of the root, listed in the push
    [msg(110, 0, 2, { u16: 1 }, "d"), msg(111, { u16: 1 }, qid(3, 0x80))], // fid 2 is d now (the push: another inode)
    [msg(30, 1, 5, "user.x"), msg(31, 3, 0, 0, 0)],
  ]) { t.sent(m); t.note(m, r); }
  // The push: fid 1 on the root listed (one entry "a"), fid 2 on inode 7 listed, fid 5 an xattr read of 3 bytes, fid 6
  // (clunked since) a node.
  const entry = (fid, ino, listed) => [...msg(0, fid).subarray(7), 0, ino, 0, 0, 0, 0, 0, 0, 0, 0xe8, 3, 0, 0, 0, ...(listed ? [1, 1, 0, 0, 0, 1, 0, 97, ...qid(5), 8] : [0])];
  const pushed = Uint8Array.from([87, 80, 57, 83, 1, 0, 0, 0, 0, 32, 0, 0, 4, 0, 0, 0, ...entry(1, 1, true), ...entry(2, 7, true), 5, 0, 0, 0, 1, 3, 0, 0, 0, 1, 2, 3, ...entry(6, 9, false)]);
  assert.equal(parseSession(pushed).fids.size, 4);
  const s = t.session(pushed);
  assert.equal(parseSession(s).msize, 8192);
  assert.deepEqual(summary(s), [[0, 0, 1, 1000, 0, [0]], [1, 0, 1, 1000, 0, [1, 1, 0, 0, 0, 1, 0, 97, ...qid(5), 8]], [2, 0, 3, 1000, 0, [0]], [5, 1]]);
});

test("a tab's session for a takeover is its tracked one once its guest's Tversion went through the holder", async () => {
  const name = channelName();
  const ws = fakeWorkspace();
  // The holder's view answers Tversion and Tattach.
  const p9 = (m) => (m[4] === 100 ? msg(101, 4096, "9P2000.L") : m[4] === 104 ? msg(105, qid(1, 0x80)) : lerror);
  ws.ws.forClient = ((view) => (client) => ({ ...view(client), p9: async (m) => p9(m) }))(ws.ws.forClient);
  const h = holder(name, { ws });
  const b = client(name, "b");
  await b.c.found;
  b.c.session = new Uint8Array([9, 9]); // a push
  assert.deepEqual(b.c.session, new Uint8Array([9, 9]));
  await b.c.p9(msg(100, 8192, "9P2000.L"));
  await b.c.p9(msg(104, 3, 0xffffffff, "", "", 0));
  assert.deepEqual(summary(b.c.session), [[3, 0, 1, 0, 0, [0]]]);
  b.close();
  h.close();
});

test("a takeover: the tab's session as of the lock's grant, the calls made since for the new holder", async () => {
  const name = channelName();
  const ws = fakeWorkspace();
  // The holder's view answers Tversion, Tattach, Twalk (that to fid 2 once `gate` opens) and Tclunk.
  let open;
  const gate = new Promise((resolve) => (open = resolve));
  const p9 = async (m) => {
    ws.calls.push(["b", "p9", m[4]]);
    if (m[4] === 100) return msg(101, 4096, "9P2000.L");
    if (m[4] === 104) return msg(105, qid(1, 0x80));
    if (m[4] === 110 && m[11] === 2) await gate;
    if (m[4] === 110) return msg(111, { u16: 1 }, qid(5));
    return m[4] === 120 ? msg(121) : lerror;
  };
  ws.ws.forClient = ((view) => (client) => ({ ...view(client), p9 }))(ws.ws.forClient);
  const h = holder(name, { ws });
  const b = client(name, "b");
  await b.c.found;
  await b.c.p9(msg(100, 8192, "9P2000.L"));
  await b.c.p9(msg(104, 0, 0xffffffff, "", "", 0));
  await b.c.p9(msg(110, 0, 1, { u16: 1 }, "a"));
  const walk = b.c.p9(msg(110, 0, 2, { u16: 1 }, "a")); // in flight
  await wait();
  // The holder went: this tab's takeover begins (the lock's grant), with fids 0 and 1.
  assert.deepEqual(summary(b.c.takeOver()).map((x) => x[0]), [0, 1]);
  // The old holder's late answer is not taken; a clunk and a read made meanwhile wait for the new holder.
  open();
  await wait();
  h.close();
  const clunk = b.c.p9(msg(120, 1));
  const read = b.c.readFile("/workspace/a");
  await wait();
  assert.deepEqual(ws.calls.map((x) => x[2]), [100, 104, 110, 110]);
  const next = fakeWorkspace();
  b.c.detach("the workspace's holder changed", next.ws);
  await assert.rejects(walk, (e) => e.code === "EIO");
  assert.deepEqual(await clunk, msg(120, 1));
  assert.equal(new TextDecoder().decode(await read), "/workspace/a for ");
  assert.deepEqual(next.calls, [["", "p9", 11], ["", "readFile", "/workspace/a"]]);
  b.close();
});

test("a takeover that fails: the calls in flight fail with EIO, those made since it began go to the holder", async () => {
  const name = channelName();
  const ws = fakeWorkspace();
  // The holder's view answers 9P once `gate` opens.
  let open;
  const gate = new Promise((resolve) => (open = resolve));
  ws.ws.forClient = ((view) => (client) => ({ ...view(client), p9: async (m) => (await gate, m) }))(ws.ws.forClient);
  const h = holder(name, { ws });
  const b = client(name, "b");
  await b.c.found;
  const walk = b.c.p9(msg(110, 0, 1, { u16: 0 })); // in flight
  await wait();
  b.c.takeOver();
  const read = b.c.readFile("/workspace/a");
  open(); // its answer comes while the takeover holds the calls: not taken
  await wait();
  assert.deepEqual(h.calls, []);
  b.c.resume();
  await assert.rejects(walk, (e) => e.code === "EIO");
  assert.equal(new TextDecoder().decode(await read), "/workspace/a for b");
  b.close();
  h.close();
});
