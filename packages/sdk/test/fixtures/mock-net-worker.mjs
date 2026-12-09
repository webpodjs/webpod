// Mock Net Worker (docs/design/host-engine.md §4): sends a frame through the engine and expects it back;
// answers page connections on transferred MessagePorts.
import { parentPort, workerData } from "node:worker_threads";
import { RingConsumer, RingProducer, waitReadable } from "../../dist/host/ring.js";

const post = (m) => parentPort.postMessage(m);
const peers = new Map();
// start's fields (network, caKey, ...): an attach without a start has them itself.
let started = null;
const startStack = (msg) => {
  if (msg.network?.lan) post({ type: "log", level: "info", text: `lan ${msg.network.lan.index} ${msg.network.lan.hostname} allow=${JSON.stringify(msg.network.lan.allow ?? null)}` });
  if (msg.network) post({ type: "log", level: "info", text: `net config ${JSON.stringify(msg.network)} caKey=${msg.caKey}` });
  if (msg.network?.relay && !msg.network.relay.token) post({ type: "relay-token-request", id: 7 });
  started = msg;
};

parentPort.on("message", async (msg) => {
  if (msg.type === "start") {
    // (workerData.startMs: a slow start, as a download on a slow network; failStart: one that fails)
    if (workerData?.startMs) await new Promise((r) => setTimeout(r, workerData.startMs));
    if (workerData?.failStart) return post({ type: "error", message: "start: mock net Worker refused to start" });
    startStack(msg);
    post({ type: "log", level: "info", text: `net start guest=${msg.guest ?? true}` });
    post({ type: "started", version: "0.0.0" });
  } else if (msg.type === "detach") {
    post({ type: "log", level: "info", text: "net detach" });
    post({ type: "detached" });
  } else if (msg.type === "attach") {
    if (!started) startStack(msg);
    msg = { ...started, ...msg };
    const rx = new RingConsumer(msg.memory, msg.fromEngine);
    const tx = new RingProducer(msg.memory, msg.toEngine);
    post({ type: "ready", version: "0.0.0" });
    const frame = new Uint8Array(60).fill(0x42);
    await tx.pushAsync(frame);
    let back;
    while (!(back = rx.tryPop())) await waitReadable(rx, { watchdogMs: 20 });
    post({ type: "log", level: "info", text: `net echo ${back.length} bytes mac=${msg.mac} extra=${msg.relay}` });
  } else if (msg.type === "ca") {
    post({ type: "ca", pem: workerData?.pem ?? "" });
  } else if (msg.type === "relay-token") {
    post({ type: "log", level: "info", text: `relay token id=${msg.id} token=${msg.token} error=${msg.error}` });
  } else if (msg.type === "inbound") {
    msg.port.on("message", (m) => {
      if (m.t === "connect") msg.port.postMessage({ t: "connected", port: m.port });
    });
  } else if (msg.type === "peer") {
    peers.set(msg.id, msg.port);
    msg.port.on("message", (f) => post({ type: "log", level: "info", text: `frame from peer ${f.length}` }));
    post({ type: "log", level: "info", text: `peer ${msg.id} ${msg.hostname} ${msg.index}` });
    post({ type: "peer-added", id: msg.id });
  } else if (msg.type === "peer-gone") {
    peers.get(msg.id)?.close();
    post({ type: "log", level: "info", text: `peer-gone ${msg.id}` });
  } else if (msg.type === "send-peer") {
    peers.get(msg.id)?.postMessage(new Uint8Array(msg.len));
  } else if (msg.type === "stop") {
    post({ type: "stopped" });
  }
});
