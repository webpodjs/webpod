// Mock Net Worker (docs/host-engine.md §4): sends a frame through the engine and expects it back;
// answers page connections on transferred MessagePorts.
import { parentPort, workerData } from "node:worker_threads";
import { RingConsumer, RingProducer, waitReadable } from "../../dist/host/ring.js";

const post = (m) => parentPort.postMessage(m);

parentPort.on("message", async (msg) => {
  if (msg.type === "attach") {
    if (msg.network) post({ type: "log", level: "info", text: `net config ${JSON.stringify(msg.network)} caKey=${msg.caKey}` });
    if (msg.network?.relay && !msg.network.relay.token) post({ type: "relay-token-request", id: 7 });
    const rx = new RingConsumer(msg.memory, msg.fromEngine);
    const tx = new RingProducer(msg.memory, msg.toEngine);
    post({ type: "ready" });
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
  } else if (msg.type === "stop") {
    post({ type: "stopped" });
  }
});
