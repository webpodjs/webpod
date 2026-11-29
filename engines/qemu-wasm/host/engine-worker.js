// webpod engine Worker for QEMU-Wasm. Implements the host <-> engine protocol (docs/host-engine.md):
//
//   host -> engine  { type: "boot", memory, cpus, kernelCmdline?, devices: [...], assets: {...},
//                     incoming?: true,    (start paused, waiting for migrate-incoming over QMP)
//                     jitThreshold?: n }  (TCI executions before a TB is compiled to wasm; default
//                                          1500, 2147483647 = TCI only)
//                   { type: "stop" }
//                   { type: "fs", id, op: "read" | "write" | "unlink", path, data? }
//                     (emscripten FS of the engine, e.g. migration state files)
//   engine -> host  { type: "channels", memory: SharedArrayBuffer, devices: [{ slot, class, id,
//                     toEngine, fromEngine, capacity }], skipped: [slot...],
//                     ram: [{ id, offset, size }] }   (guest RAM, in place in `memory`; may be
//                     empty). Sent as soon as the device rings exist, before machine init
//                     completes: block servers must attach now.
//                   { type: "ram", memory, ram: [{ id, offset, size }] }   (RAM announced after
//                     channels; after machine init, before the guest runs; `memory` is the
//                     current buffer, should the wasm memory have grown since `channels`)
//                   { type: "fs-result", id, data?, error? }
// { type: "jit", offset, threshold } (JIT statistics in `memory`: f64
//                     instantiate_ms, i32 threshold, u32 version, u64 tci_execs, u64 wasm_execs,
//                     u64 instantiations, u64 rejects)
//                   { type: "started" } | { type: "exit", code } | { type: "error", message }
//                   { type: "log", level: "info" | "warn", text }   (QEMU stdout/stderr; worker
//                   consoles are not visible to the page in every browser)
//
// Rings live in QEMU's own wasm memory: each "webpod" chardev (chardev/char-webpod.c) and block
// device (block/webpod.c) allocates its pair on open and announces it through
// Module.onWebpodChannel. Classes: console (virtconsole), agent (virtserialport), blk
// (virtio-blk-pci, serial from the device, request format in docs/abi.md "Block requests"), net
// (virtio-net-pci on a webpod netdev, net/webpod.c; one Ethernet frame per message), qmp (QEMU
// Machine Protocol, JSON lines, on a webpod chardev), 9p (virtio-9p with raw 9P2000.L messages on
// the rings, hw/9pfs/webpod-9p.c; mounted by the guest at mountPoint, default /workspace). The host attaches to them
// at the given byte offsets. Run this file as a module Worker:
//   new Worker(new URL("engine-worker.js", import.meta.url), { type: "module" })

import { buildArgs, initialMemory } from "./qemu-args.js";

const post = (m) => self.postMessage(m);
let module = null;
let state = "idle";

self.onmessage = (e) => {
  const m = e.data;
  if (m?.type === "boot" && state === "idle") {
    state = "booting";
    boot(m).catch((err) => {
      state = "failed";
      post({ type: "error", message: String(err?.message ?? err) });
    });
  } else if (m?.type === "stop") {
    stop();
  } else if (m?.type === "fs") {
    fsOp(m);
  }
};

async function boot(m) {
  const { args, chardevs, skipped } = buildArgs(m);
  const assets = m.assets ?? {};
  for (const k of ["js", "wasm", "worker", "data", "dataLoader"]) {
    if (!assets[k]) throw new Error(`missing asset ${k}`);
  }
  const announced = new Map();
  const ram = [];
  let channelsSent = false;
  const maybeSendChannels = () => {
    if (channelsSent || announced.size < chardevs.size || !module?.HEAPU8) return;
    channelsSent = true;
    const devices = [...chardevs].map(([id, d]) => {
      const info = announced.get(id);
      return { slot: d.slot, class: d.class, id: d.id, toEngine: info.rx, fromEngine: info.tx,
        capacity: info.capacity };
    });
    post({ type: "channels", memory: module.HEAPU8.buffer, devices, skipped, ram: [...ram] });
  };

  module = {
    arguments: args,
    // Sized by guest RAM (qemu-args.js); RAM offsets stay valid in the `channels` buffer.
    INITIAL_MEMORY: initialMemory(m),
    mainScriptUrlOrBlob: assets.js,
    locateFile: (path) => {
      if (path.endsWith(".wasm")) return assets.wasm;
      if (path.endsWith(".worker.js")) return assets.worker;
      if (path.endsWith(".data")) return assets.data;
      return new URL(path, assets.js).href;
    },
    print: (s) => {
      console.log("[qemu]", s);
      post({ type: "log", level: "info", text: String(s) });
    },
    printErr: (s) => {
      console.warn("[qemu]", s);
      post({ type: "log", level: "warn", text: String(s) });
    },
    onExit: (code) => {
      state = "exited";
      post({ type: "exit", code });
    },
    onAbort: (what) => {
      state = "failed";
      post({ type: "error", message: `qemu aborted: ${what}` });
    },
    onWebpodChannel: (info) => {
      if (info.kind === "jit") {
        post({ type: "jit", offset: info.offset, threshold: info.threshold });
        return;
      }
      if (info.kind === "ram") {
        ram.push({ id: info.id, offset: info.offset, size: info.size });
        if (channelsSent) post({ type: "ram", memory: module.HEAPU8.buffer, ram: [...ram] });
      } else if (chardevs.has(info.id)) {
        announced.set(info.id, info);
        maybeSendChannels();
      }
    },
  };

  if (m.jitThreshold !== undefined) {
    const n = Number(m.jitThreshold);
    if (!Number.isInteger(n) || n < 0 || n > 2147483647) throw new Error(`bad jitThreshold ${m.jitThreshold}`);
    module.preRun = [() => { module.ENV.WEBPOD_JIT_THRESHOLD = String(n); }];
  }
  // The emscripten file packager output expects a `Module` binding.
  const loader = await (await fetch(assets.dataLoader)).text();
  new Function("Module", loader)(module);
  const { default: factory } = await import(assets.js);
  await factory(module);
  maybeSendChannels();
  if (state === "booting") {
    state = "running";
    post({ type: "started" });
  }
}

function fsOp(m) {
  try {
    const fs = module?.FS;
    if (!fs) throw new Error("engine not started");
    if (!/^\/[A-Za-z0-9._/-]+$/.test(m.path) || m.path.includes("..")) throw new Error("bad path");
    if (m.op === "read") {
      const data = fs.readFile(m.path);
      post({ type: "fs-result", id: m.id, data }, [data.buffer]);
    } else if (m.op === "write") {
      fs.writeFile(m.path, new Uint8Array(m.data));
      post({ type: "fs-result", id: m.id });
    } else if (m.op === "unlink") {
      fs.unlink(m.path);
      post({ type: "fs-result", id: m.id });
    } else {
      throw new Error(`bad fs op ${m.op}`);
    }
  } catch (err) {
    post({ type: "fs-result", id: m.id, error: String(err?.message ?? err) });
  }
}

function stop() {
  if (state === "running" || state === "booting") {
    state = "exited";
    try {
      module?._emscripten_force_exit?.(0);
    } catch {
      // already gone
    }
    post({ type: "exit", code: 0 });
  }
  self.close();
}
