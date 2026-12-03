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
