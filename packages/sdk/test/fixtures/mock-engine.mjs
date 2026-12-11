// Mock engine Worker (node worker_threads) speaking docs/design/host-engine.md: allocates the rings in its
// own "wasm memory", echoes the console, bridges the agent port to a real webpod-agent --stdio and
// loops net frames back. Stands in for QEMU-Wasm in tests.
import { spawn } from "node:child_process";
import { parentPort, workerData } from "node:worker_threads";
import { RingConsumer, RingProducer, initRing, waitReadable, waitWritable } from "../../dist/host/ring.js";

const post = (m) => parentPort.postMessage(m);
let agentProc;
let stopped = false;
let memory;
let ram;
let status = "running";
const engineFs = new Map();
let preparedWith = null;
// Engine statistics (webpod-stats.h v4): only the 9p requests in flight matter here.
let stats = null;
const p9Inflight = (n) => stats.setUint32(136, n, true);
let preSaveFails = workerData?.preSaveFail ?? 0;
let migration = "completed";
const RAM_SIZE = 1 << 20;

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
  if (msg.type === "prepare") {
    // Like the QEMU-Wasm engine: "prepared" once the runtime is up, before any boot output.
    if (workerData?.noPrepare) return;
    preparedWith = msg;
    return post({ type: "prepared" });
  }
  if (msg.type === "boot") {
    if (workerData?.failBoot) return post({ type: "error", message: "mock boot refused" });
    // workerData.stallBoot: the boot goes nowhere (no channels), as an engine start stuck in Firefox under WebDriver BiDi.
    if (workerData?.stallBoot) return;
    // workerData.downloadMs: its guest package comes in that long after the boot message (an engine prepared with the
    // ROMs only), as `progress`.
    if (workerData?.downloadMs) {
      post({ type: "progress", loaded: 0, total: 0, done: false });
      await new Promise((r) => setTimeout(r, workerData.downloadMs));
      post({ type: "progress", loaded: 1, total: 1, done: true });
    }
    const { devices } = msg;
    if (preparedWith) post({ type: "log", level: "info", text: `mock engine prepared: memory=${preparedWith.memory} tbSize=${preparedWith.tbSize} assets=${Object.keys(preparedWith.assets ?? {}).length}${preparedWith.guest ? ` guest=${preparedWith.guest}` : ""}` });
    post({ type: "log", level: "info", text: `mock engine: ${devices.map((d) => `${d.class}:${d.id}`).join(",")} memory=${msg.memory} cpus=${msg.cpus} tbSize=${msg.tbSize}${msg.constrained ? " constrained" : ""} cmdline=${msg.kernelCmdline}` });
    // Rings live in the engine's own memory, 64-byte aligned, behind some "guest RAM".
    let off = 4096;
    const layout = devices.map((d) => {
      const toEngine = off;
      off += 256 + d.capacity;
      const fromEngine = off;
      off += 256 + d.capacity;
      return { ...d, toEngine, fromEngine };
    });
    // "Guest RAM" after the rings; a fresh boot writes a recognisable pattern into it.
    // workerData.lazyRam: the RAM's lazy restore state (its offset: the mock keeps none)
    ram = { id: "pc.ram", offset: off, size: RAM_SIZE, ...(workerData?.lazyRam ? { lazy: 64 } : {}) };
    off += RAM_SIZE;
    const statsOffset = off;
    off += 144;
    memory = new SharedArrayBuffer(off);
    stats = new DataView(memory, statsOffset, 144);
    stats.setUint32(12, 4, true);
    post({ type: "stats", offset: statsOffset });
    if (!msg.incoming) new Uint8Array(memory, ram.offset, 4096).fill(0x5a);
    status = msg.incoming ? "inmigrate" : "running";
    for (const d of layout) {
      initRing(memory, d.toEngine, d.capacity);
      initRing(memory, d.fromEngine, d.capacity);
    }
    const skip = new Set(workerData?.skipClasses ?? []);
    const skipped = layout.filter((d) => skip.has(d.class)).map((d) => d.slot);
    if (workerData?.lateRam) setTimeout(() => post({ type: "ram", ram: [ram] }), 30);
    if (workerData?.channelsMs) await new Promise((r) => setTimeout(r, workerData.channelsMs));
    post({ type: "channels", memory, skipped, ram: workerData?.lateRam ? [] : [ram], devices: layout.filter((d) => !skip.has(d.class)).map(({ slot, class: cls, id, toEngine, fromEngine, capacity }) => ({ slot, class: cls, id, toEngine, fromEngine, capacity })) });
    let consoleTx;
    for (const d of layout) {
      if (skip.has(d.class)) continue;
      const rx = new RingConsumer(memory, d.toEngine);
      const tx = new RingProducer(memory, d.fromEngine);
      if (d.class === "console") {
        consoleTx = tx;
        await push(tx, new TextEncoder().encode("mock engine booted\r\nwebpod: init ready after 0.01s\r\n"));
        pump(rx, (m) => push(tx, m));
      } else if (d.class === "qmp") {
        serveQmp(rx, tx);
      } else if (d.class === "agent") {
        if (d.name !== "org.webpod.agent") return post({ type: "error", message: "bad agent port name" });
        const startAgent = () => {
          agentProc = spawn(workerData.agentBin, ["--stdio"], { stdio: ["pipe", "pipe", "inherit"] });
          agentProc.stdout.on("data", (b) => {
            agentProc.stdout.pause();
            push(tx, new Uint8Array(b.buffer, b.byteOffset, b.length)).then(() => agentProc.stdout.resume());
          });
        };
        const toAgent = (m) => new Promise((r) => (agentProc.stdin.write(m) ? r() : agentProc.stdin.once("drain", r)));
        if (workerData?.hold) holdForGo(msg.incoming === true, rx, consoleTx, startAgent, toAgent);
        else if (msg.incoming && workerData?.agentMs) {
          // workerData.agentMs: a resumed guest's agent starts that late (its RAM not in yet).
          setTimeout(() => {
            if (stopped) return;
            startAgent();
            pump(rx, toAgent);
          }, workerData.agentMs);
        } else {
          startAgent();
          pump(rx, toAgent);
        }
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
          post({ type: "log", level: "info", text: `blk ${d.serial} size=${d.sizeBytes} ro=${d.readOnly} indirect=${d.indirect ?? false} completion id=${c.getUint32(0, true)} status=${c.getUint8(4)} serial=${id}` });
        })();
      }
    }
    post({ type: "started" });
    // workerData.ramFatalMs: a resumed guest's RAM chunk that did not come in ends the engine that long after the boot
    // message, as QEMU-Wasm's (src/system/webpod-ram.c).
    if (msg.incoming && workerData?.ramFatalMs) setTimeout(() => post({ type: "error", message: "qemu: guest RAM chunk 3 was not loaded within 30 s" }), workerData.ramFatalMs);
  } else if (msg.type === "fs") {
    try {
      if (msg.op === "read") {
        const data = engineFs.get(msg.path);
        if (!data) throw new Error(`ENOENT ${msg.path}`);
        post({ type: "fs-result", id: msg.id, data: data.slice() });
      } else if (msg.op === "write") {
        engineFs.set(msg.path, new Uint8Array(msg.data));
        post({ type: "fs-result", id: msg.id });
      } else {
        engineFs.delete(msg.path);
        post({ type: "fs-result", id: msg.id });
      }
    } catch (e) {
      post({ type: "fs-result", id: msg.id, error: e.message });
    }
  } else if (msg.type === "stop") {
    stopped = true;
    agentProc?.kill();
    post({ type: "exit", code: 0 });
  }
});

/**
 * workerData.hold: the agent's port as the initramfs' hold has it (engines/qemu-wasm/guest/init): a cold boot says
 * pre-root on the console, then a line from the host lets it go on (a resumed one holds already); the agent starts
 * after it. workerData.holdMs: a cold boot's hold gives up after it (the agent then gets what comes later).
 */
function holdForGo(resumed, rx, consoleTx, startAgent, toAgent) {
  let holding = resumed;
  let started = false;
  let buf = new Uint8Array(0);
  const go = () => {
    started = true;
    startAgent();
  };
  if (!resumed) {
    setTimeout(async () => {
      holding = true;
      await push(consoleTx, new TextEncoder().encode("webpod: t=0.10 pre-root\r\n"));
      if (workerData.holdMs === undefined) return;
      const giveUp = () => {
        if (started) return;
        post({ type: "log", level: "info", text: "mock engine: hold gave up" });
        go();
        if (buf.length) toAgent(buf);
      };
      if (workerData.holdMs === 0) giveUp();
      else setTimeout(giveUp, workerData.holdMs);
    }, 20);
  }
  pump(rx, async (m) => {
    if (started) return toAgent(m);
    if (!holding) post({ type: "log", level: "info", text: "mock engine: agent port written before the hold" });
    const joined = new Uint8Array(buf.length + m.length);
    joined.set(buf);
    joined.set(m, buf.length);
    buf = joined;
    const nl = buf.indexOf(10);
    if (nl < 0) return;
    const line = new TextDecoder().decode(buf.subarray(0, nl));
    const [word, ms, entropy] = line.split(" ");
    const what = word === "go" ? `go clock=${Math.abs(Number(ms) - Date.now()) < 60000 ? "now" : ms} entropy=${/^[0-9a-f]+$/.test(entropy ?? "") ? entropy.length : "none"}` : `got ${JSON.stringify(line)}`;
    post({ type: "log", level: "info", text: `mock engine: hold ${what}` });
    go();
    if (nl + 1 < buf.length) await toAgent(buf.subarray(nl + 1));
  });
}

// Minimal QMP: greeting, capabilities, stop/cont, x-ignore-shared migrate to/from the engine FS.
function serveQmp(rx, tx) {
  const enc = new TextEncoder();
  const reply = (o) => push(tx, enc.encode(JSON.stringify(o) + "\r\n"));
  reply({ QMP: { version: { qemu: { major: 8, minor: 2 } }, capabilities: [] } });
  let buf = "";
  pump(rx, async (m) => {
    buf += new TextDecoder().decode(m);
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const cmd = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      const ok = (ret = {}) => reply({ return: ret, id: cmd.id });
      const path = String(cmd.arguments?.uri ?? "").replace(/^file:/, "");
      switch (cmd.execute) {
        case "qmp_capabilities":
        case "migrate-set-capabilities":
          await ok();
          break;
        case "stop":
          status = "paused";
          // workerData.p9InflightAtStop: 9P requests still out when the guest stops, done 60 ms later.
          if (workerData?.p9InflightAtStop) {
            p9Inflight(workerData.p9InflightAtStop);
            setTimeout(() => p9Inflight(0), 60);
          }
          await ok();
          break;
        case "cont":
          status = "running";
          await ok();
          break;
        case "query-status":
          await ok({ status, running: status === "running" });
          break;
        case "migrate":
          if (status !== "paused") await reply({ error: { class: "GenericError", desc: "not stopped" }, id: cmd.id });
          else if (stats.getUint32(136, true) > 0 || preSaveFails > 0) {
            // Like the 9p device's pre_save: refused, the guest stays paused.
            post({ type: "log", level: "info", text: `mock engine: pre-save failed (9p in flight ${stats.getUint32(136, true)})` });
            preSaveFails--;
            migration = "failed";
            await ok();
          } else {
            engineFs.set(path, enc.encode("DEVSTATE:" + workerData?.devtag));
            status = "postmigrate";
            migration = "completed";
            await ok();
          }
          break;
        case "query-migrate":
          await ok(migration === "failed" ? { status: "failed", "error-desc": "pre-save failed: virtio-9p" } : { status: "completed" });
          break;
        case "migrate-incoming": {
          const state = new TextDecoder().decode(engineFs.get(path) ?? new Uint8Array());
          const filled = new Uint8Array(memory, ram.offset, 4096).every((b) => b === 0x5a);
          if (!state.startsWith("DEVSTATE:") || !filled) {
            await reply({ error: { class: "GenericError", desc: `bad incoming state=${state} ramFilled=${filled}` }, id: cmd.id });
          } else {
            status = "paused";
            post({ type: "log", level: "info", text: `mock engine: restored ${state}` });
            await ok();
          }
          break;
        }
        default:
          await reply({ error: { class: "CommandNotFound", desc: cmd.execute }, id: cmd.id });
      }
    }
  });
}
