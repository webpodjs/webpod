// Mock engine Worker (node worker_threads) speaking docs/host-engine.md: allocates the rings in its
// own "wasm memory", echoes the console, bridges the agent port to a real webpod-agent --stdio and
// loops net frames back. Stands in for QEMU-Wasm in tests.
import { spawn } from "node:child_process";
import { parentPort, workerData } from "node:worker_threads";
import { RingConsumer, RingProducer, initRing, waitReadable, waitWritable } from "../../dist/host/ring.js";

const post = (m) => parentPort.postMessage(m);
let agentProc;
let stopped = false;

async function pump(consumer, onMessage) {
  while (!stopped) {
    const batch = consumer.drain();
    if (batch.length === 0) {
      await waitReadable(consumer, { watchdogMs: 20 });
      continue;
    }
    for (const m of batch) await onMessage(m);
  }
}

async function push(producer, bytes) {
  for (let off = 0; off < bytes.length; off += producer.maxMessageLen) {
    const part = bytes.subarray(off, off + producer.maxMessageLen);
    while (!producer.tryPush(part)) await waitWritable(producer, part.length, { watchdogMs: 20 });
  }
}

parentPort.on("message", async (msg) => {
  if (msg.type === "boot") {
    if (workerData?.failBoot) return post({ type: "error", message: "mock boot refused" });
    const { devices } = msg;
    post({ type: "log", level: "info", text: `mock engine: ${devices.map((d) => `${d.class}:${d.id}`).join(",")} memory=${msg.memory} cpus=${msg.cpus} cmdline=${msg.kernelCmdline}` });
    // Rings live in the engine's own memory, 64-byte aligned, behind some "guest RAM".
    let off = 4096;
    const layout = devices.map((d) => {
      const toEngine = off;
      off += 256 + d.capacity;
      const fromEngine = off;
      off += 256 + d.capacity;
      return { ...d, toEngine, fromEngine };
    });
    const memory = new SharedArrayBuffer(off);
    for (const d of layout) {
      initRing(memory, d.toEngine, d.capacity);
      initRing(memory, d.fromEngine, d.capacity);
    }
    const skip = new Set(workerData?.skipClasses ?? []);
    const skipped = layout.filter((d) => skip.has(d.class)).map((d) => d.slot);
    post({ type: "channels", memory, skipped, devices: layout.filter((d) => !skip.has(d.class)).map(({ slot, class: cls, id, toEngine, fromEngine, capacity }) => ({ slot, class: cls, id, toEngine, fromEngine, capacity })) });
    for (const d of layout) {
      if (skip.has(d.class)) continue;
      const rx = new RingConsumer(memory, d.toEngine);
      const tx = new RingProducer(memory, d.fromEngine);
      if (d.class === "console") {
        await push(tx, new TextEncoder().encode("mock engine booted\r\nwebpod: init ready after 0.01s\r\n"));
        pump(rx, (m) => push(tx, m));
      } else if (d.class === "agent") {
        if (d.name !== "org.webpod.agent") return post({ type: "error", message: "bad agent port name" });
        agentProc = spawn(workerData.agentBin, ["--stdio"], { stdio: ["pipe", "pipe", "inherit"] });
        agentProc.stdout.on("data", (b) => {
          agentProc.stdout.pause();
          push(tx, new Uint8Array(b.buffer, b.byteOffset, b.length)).then(() => agentProc.stdout.resume());
        });
        pump(rx, (m) => new Promise((r) => (agentProc.stdin.write(m) ? r() : agentProc.stdin.once("drain", r))));
      } else if (d.class === "net") {
        pump(rx, (frame) => push(tx, frame));
      } else if (d.class === "9p") {
        (async () => {
          const version = new TextEncoder().encode("9P2000.L");
          const pdu = new Uint8Array(4 + 1 + 2 + 4 + 2 + version.length);
          const dv = new DataView(pdu.buffer);
          dv.setUint32(0, pdu.length, true);
          dv.setUint8(4, 100);
          dv.setUint16(5, 0xffff, true);
          dv.setUint32(7, d.msize, true);
          dv.setUint16(11, version.length, true);
          pdu.set(version, 13);
          await push(tx, pdu);
          let r;
          while (!(r = rx.tryPop())) await waitReadable(rx, { watchdogMs: 20 });
          post({ type: "log", level: "info", text: `9p ${d.id} msize=${d.msize} capacity=${d.capacity} reply type=${r[4]} ${new TextDecoder().decode(r.subarray(13))}` });
        })();
      } else if (d.class === "blk") {
        // Probe the disk like the guest's virtio-blk driver would: GET_ID (abi.md block requests).
        (async () => {
          const req = new Uint8Array(24);
          const dv = new DataView(req.buffer);
          dv.setUint32(0, 7, true);
          dv.setUint8(4, 8);
          await push(tx, req);
          let done;
          while (!(done = rx.tryPop())) await waitReadable(rx, { watchdogMs: 20 });
          const c = new DataView(done.buffer, done.byteOffset);
          const id = new TextDecoder().decode(done.subarray(12, 12 + c.getUint32(8, true))).replace(/\0+$/, "");
          post({ type: "log", level: "info", text: `blk ${d.serial} size=${d.sizeBytes} ro=${d.readOnly} completion id=${c.getUint32(0, true)} status=${c.getUint8(4)} serial=${id}` });
        })();
      }
    }
    post({ type: "started" });
  } else if (msg.type === "stop") {
    stopped = true;
    agentProc?.kill();
    post({ type: "exit", code: 0 });
  }
});
