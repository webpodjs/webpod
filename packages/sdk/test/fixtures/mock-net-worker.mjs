// Mock Net Worker (docs/host-engine.md §4): sends a frame through the engine and expects it back;
// answers page connections on transferred MessagePorts.
import { parentPort } from "node:worker_threads";
import { RingConsumer, RingProducer, waitReadable } from "../../dist/host/ring.js";

const post = (m) => parentPort.postMessage(m);

parentPort.on("message", async (msg) => {
  if (msg.type === "attach") {
    const rx = new RingConsumer(msg.memory, msg.fromEngine);
    const tx = new RingProducer(msg.memory, msg.toEngine);
    post({ type: "ready" });
    const frame = new Uint8Array(60).fill(0x42);
    await tx.pushAsync(frame);
    let back;
    while (!(back = rx.tryPop())) await waitReadable(rx, { watchdogMs: 20 });
    post({ type: "log", level: "info", text: `net echo ${back.length} bytes mac=${msg.mac} extra=${msg.relay}` });
  } else if (msg.type === "inbound") {
    msg.port.on("message", (m) => {
      if (m.t === "connect") msg.port.postMessage({ t: "connected", port: m.port });
    });
  } else if (msg.type === "stop") {
    post({ type: "stopped" });
  }
});
