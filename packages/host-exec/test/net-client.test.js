// src/net-client.js: a host process's sockets over its net Worker port (servers: the connections the net Worker hands
// over as accept messages).
import assert from "node:assert/strict";
import test from "node:test";

import { netClient } from "../src/net-client.js";

test("accepted connections come from loopback, each on a port of its own in the ephemeral range", async (t) => {
  const { port1, port2 } = new MessageChannel();
  t.after(() => (port1.close(), port2.close()));
  const client = netClient(port1, { listen: (address, port) => ({ port: port || 41000, req: 1 }) });
  const peers = [];
  const server = client.listen("0.0.0.0", 3000, (peer, attach) => {
    peers.push(peer);
    attach({ ondata() {}, onend() {}, onerror() {} });
  });
  assert.equal(server.port, 3000);
  for (const id of [-1, -2, -3]) port2.postMessage({ type: "accept", id, port: 3000 });
  for (let i = 0; i < 50 && peers.length < 3; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(peers.length, 3);
  for (const p of peers) {
    assert.equal(p.address, "127.0.0.1");
    assert.equal(p.family, "IPv4");
    assert.ok(p.port >= 32768 && p.port <= 60999, String(p.port));
  }
  assert.equal(new Set(peers.map((p) => p.port)).size, 3);
});

test("a connection passed to another process: what came until passed goes with it, the adopter acknowledges it", async (t) => {
  const a = new MessageChannel(), b = new MessageChannel();
  t.after(() => { a.port1.close(); a.port2.close(); b.port1.close(); b.port2.close(); });
  const fromA = [], fromB = [];
  a.port2.onmessage = ({ data }) => fromA.push(data);
  b.port2.onmessage = ({ data }) => fromB.push(data);
  const tick = () => new Promise((r) => setTimeout(r, 10));
  const ca = netClient(a.port1), cb = netClient(b.port1);
  const got = [];
  const s = ca.connect("10.0.0.1", 80, { onconnect() {}, ondata: (d) => got.push("a:" + Buffer.from(d)), onend() {}, onerror() {} });
  await tick();
  const id = fromA.find((m) => m.type === "connect").id;
  a.port2.postMessage({ type: "connected", id });
  a.port2.postMessage({ type: "data", id, data: new TextEncoder().encode("one") });
  await tick();
  s.pause();
  let passed = null;
  s.pass((x) => (passed = x));
  // In flight when the net Worker took the pass: held for the other process, not delivered here.
  a.port2.postMessage({ type: "data", id, data: new TextEncoder().encode("two") });
  await tick();
  assert.deepEqual(fromA.filter((m) => m.type === "pass"), [{ type: "pass", id }]);
  assert.equal(passed, null);
  a.port2.postMessage({ type: "passed", id, token: 7 });
  await tick();
  assert.equal(passed.token, 7);
  assert.deepEqual(passed.items.map((m) => Buffer.from(m.data).toString()), ["two"]);
  // After passed: nothing of it here, its close sends nothing.
  s.close();
  await tick();
  assert.equal(fromA.filter((m) => m.type === "close" || m.type === "end").length, 0);
  const s2 = cb.adopt(passed.token, passed.items, { address: "127.0.0.1", port: 3000 }, { ondata: (d) => got.push("b:" + Buffer.from(d)), onend: () => got.push("b:end"), onerror() {} });
  await tick();
  const adopt = fromB.find((m) => m.type === "adopt");
  assert.equal(adopt.token, 7);
  s2.resume();
  b.port2.postMessage({ type: "data", id: adopt.id, data: new TextEncoder().encode("three") });
  b.port2.postMessage({ type: "end", id: adopt.id });
  await tick();
  assert.deepEqual(got, ["a:one", "b:two", "b:three", "b:end"]);
  assert.deepEqual(fromB.filter((m) => m.type === "ack").map((m) => [m.id, m.bytes]), [[adopt.id, 3], [adopt.id, 5]]);
});

