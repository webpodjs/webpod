// The pod's other tabs sharing the workspace (packages/fs-worker/src/tabs.js): calls served by the
// holder in a 9P session of their own, events with their origins, sessions pushed for a takeover,
// and what a holder change does to calls in flight.
import assert from "node:assert/strict";
import test from "node:test";

import { SESSION_PUSH_MS, WorkspaceClient, WorkspaceHost, tabLock } from "../../fs-worker/src/tabs.js";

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
