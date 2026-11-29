// Mock FS Worker (docs/host-engine.md §4): serves GET_ID on each attached disk.
import { parentPort, workerData } from "node:worker_threads";
import { RingConsumer, RingProducer, waitReadable } from "../../dist/host/ring.js";

const post = (m) => parentPort.postMessage(m);
let stopped = false;
const snaps = new Map();

parentPort.on("message", async (msg) => {
  if (msg.type === "init") {
    const devices = [
      { serial: "webpod-root", sizeBytes: 1 << 30, readOnly: true },
      { serial: "webpod-data", sizeBytes: 2 ** 31, readOnly: false },
    ];
    if (msg.workspace) devices.push({ class: "9p", id: "webpod-ws", msize: 1 << 20 });
    post({ type: "volumes", devices, ephemeral: { data: "", workspace: "no-opfs" } });
    post({ type: "log", level: "info", text: `fs init pod=${msg.podId}` });
  } else if (msg.type === "attach" && msg.id === "webpod-ws") {
    // 9P: answer Tversion (type 100) with Rversion (type 101), same tag and msize.
    const rx = new RingConsumer(msg.memory, msg.fromEngine);
    const tx = new RingProducer(msg.memory, msg.toEngine);
    post({ type: "ready", id: msg.id });
    while (!stopped) {
      const pdu = rx.tryPop();
      if (!pdu) {
        await waitReadable(rx, { watchdogMs: 20 });
        continue;
      }
      const out = pdu.slice();
      out[4] = pdu[4] + 1;
      await tx.pushAsync(out);
    }
  } else if (msg.type === "fs-port") {
    // Stand-in for ada's workspace RPC: {id, op, args} -> {id, result}; pushes page-change events.
    msg.port.on("message", (m) => {
      if (m.op === "stat") msg.port.postMessage({ id: m.id, result: { type: "file", size: 42, mode: 0o644, mtime: 0, path: m.args[0] } });
    });
    setTimeout(() => msg.port.postMessage({ type: "events", events: [{ origin: "page", type: "modify", path: workerData?.changedPath ?? "/x" }] }), 50);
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
  } else if (msg.type === "snapshot") {
    if (msg.name === "bad") return post({ type: "error", message: "snapshot: snapshots need OPFS, which does not work in this browser context" });
    snaps.set(msg.name, { name: msg.name, created: Date.now(), volumes: { data: "m1" }, meta: { ...msg.meta, image: "img" } });
    post({ type: "snapshot", info: snaps.get(msg.name) });
  } else if (msg.type === "snapshots") {
    post({ type: "snapshots", list: [...snaps.values()] });
  } else if (msg.type === "delete-snapshot") {
    post({ type: "snapshot-deleted", name: msg.name, deleted: snaps.delete(msg.name) });
  } else if (msg.type === "export-snapshot") {
    if (!snaps.has(msg.name)) return post({ type: "error", message: `export-snapshot: no snapshot ${msg.name}` });
    post({ type: "exported", name: msg.name, file: new File([JSON.stringify(snaps.get(msg.name))], `${msg.name}.tar`) });
  } else if (msg.type === "import-snapshot") {
    const info = JSON.parse(await msg.file.text());
    info.name = msg.name ?? info.name;
    snaps.set(info.name, info);
    post({ type: "imported", info });
  } else if (msg.type === "stop") {
    stopped = true;
    post({ type: "stopped" });
  }
});
