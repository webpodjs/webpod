// The io thread of test/inspector-host.mjs: src/inspector/io.js on node's net.
import { createServer } from "node:net";
import { parentPort, workerData } from "node:worker_threads";
import { inspectorServer } from "../src/inspector/io.js";

const { mailbox, port, uuid, title, url, version } = workerData;
let address = "127.0.0.1:" + port;
const server = inspectorServer({ uuid, address: () => address, target: { title, url }, version, mailbox, poke: () => parentPort.postMessage({ t: "poke" }) });
parentPort.on("message", (m) => server.fromDebuggee(m));
const tcp = createServer((sock) => {
  const c = server.connection((b) => sock.write(b), () => sock.end());
  sock.on("data", (b) => c.data(new Uint8Array(b.buffer, b.byteOffset, b.length)));
  sock.on("end", () => c.end());
  sock.on("close", () => c.end());
  sock.on("error", () => c.end());
});
tcp.on("error", (e) => parentPort.postMessage({ t: "error", error: e.message }));
tcp.listen(port, "127.0.0.1", () => {
  address = "127.0.0.1:" + tcp.address().port;
  parentPort.postMessage({ t: "listening", port: tcp.address().port });
});
