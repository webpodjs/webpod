// Runs dist/host/pump-worker.js (written for a browser module Worker) inside node worker_threads.
import { parentPort } from "node:worker_threads";
globalThis.self = {
  postMessage: (m, t) => parentPort.postMessage(m, t),
  set onmessage(fn) {
    parentPort.on("message", (data) => fn({ data }));
  },
};
await import("../../dist/host/pump-worker.js");
