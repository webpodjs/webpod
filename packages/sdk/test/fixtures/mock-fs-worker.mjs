// Mock FS Worker (docs/host-engine.md §4): serves GET_ID on each attached disk.
import { parentPort } from "node:worker_threads";
import { RingConsumer, RingProducer, waitReadable } from "../../dist/host/ring.js";

const post = (m) => parentPort.postMessage(m);
let stopped = false;

parentPort.on("message", async (msg) => {
  if (msg.type === "init") {
    post({ type: "volumes", devices: [
      { serial: "webpod-root", sizeBytes: 1 << 30, readOnly: true },
      { serial: "webpod-data", sizeBytes: 2 ** 31, readOnly: false },
    ] });
    post({ type: "log", level: "info", text: `fs init pod=${msg.podId}` });
  } else if (msg.type === "attach") {
    const requests = new RingConsumer(msg.memory, msg.fromEngine);
    const completions = new RingProducer(msg.memory, msg.toEngine);
    post({ type: "ready", serial: msg.serial });
    while (!stopped) {
      const req = requests.tryPop();
      if (!req) {
        await waitReadable(requests, { watchdogMs: 20 });
        continue;
      }
      const dv = new DataView(req.buffer);
      const out = new Uint8Array(12 + 20);
      const o = new DataView(out.buffer);
      o.setUint32(0, dv.getUint32(0, true), true);
      o.setUint8(4, dv.getUint8(4) === 8 ? 0 : 2);
      o.setUint32(8, 20, true);
      out.set(new TextEncoder().encode(msg.serial), 12);
      await completions.pushAsync(out);
    }
  } else if (msg.type === "stop") {
    stopped = true;
    post({ type: "stopped" });
  }
});
