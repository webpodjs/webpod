// The pod's host UDP ports (src/udp-socket.js udpPorts): what a Worker's messages may do.
import assert from "node:assert/strict";
import { test } from "node:test";
import { udpPorts } from "../src/udp-socket.js";

test("a socket's sid is its owner's: another Worker's send or close of it does nothing", () => {
  const p = udpPorts();
  const a = p.bind("A", { family: 4, address: "127.0.0.1", port: 0 });
  const b = p.bind("B", { family: 4, address: "127.0.0.1", port: 0 });
  // B sends with A's sid (A's source port): dropped; with its own: delivered to A, from B's port.
  assert.equal(p.route("B", { sid: a.sid, address: "127.0.0.1", port: a.port, data: 1 }), null);
  assert.deepEqual(p.route("B", { sid: b.sid, address: "127.0.0.1", port: a.port, data: 1 }), ["A", { type: "udp-message", sid: a.sid, data: 1, from: { address: "127.0.0.1", family: 4, port: b.port } }]);
  // B closes A's socket: still there; A's own close: gone.
  p.close("B", a.sid);
  assert.notEqual(p.route("B", { sid: b.sid, address: "127.0.0.1", port: a.port, data: 2 }), null);
  p.close("A", a.sid);
  assert.equal(p.route("B", { sid: b.sid, address: "127.0.0.1", port: a.port, data: 3 }), null);
});

test("only the loopback is delivered to: a datagram for another address never reaches a socket bound to the wildcard", () => {
  const p = udpPorts();
  const any = p.bind("A", { family: 4, address: "0.0.0.0", port: 5353 });
  const any6 = p.bind("A", { family: 6, address: "::", port: 5354 });
  const b = p.bind("B", { family: 4, address: "0.0.0.0", port: 0 });
  for (const address of ["10.0.0.1", "8.8.8.8", "192.168.127.2", "0.0.0.0"]) assert.equal(p.route("B", { sid: b.sid, address, port: 5353, data: 1 }), null, address);
  assert.equal(p.route("B", { sid: b.sid, address: "fe80::1", port: 5354, data: 1 }), null);
  assert.equal(p.route("B", { sid: b.sid, address: "127.0.0.2", port: 5353, data: 1 })[1].sid, any.sid);
  assert.equal(p.route("B", { sid: b.sid, address: "::1", port: 5354, data: 1 })[1].sid, any6.sid);
});
