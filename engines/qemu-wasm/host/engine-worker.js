// webpod engine Worker for QEMU-Wasm. Implements the host <-> engine protocol (docs/host-engine.md):
//
//   host -> engine  { type: "boot", memory, cpus, kernelCmdline?, devices: [...], assets: {...} }
//                   { type: "stop" }
//   engine -> host  { type: "channels", memory: SharedArrayBuffer, devices: [{ slot, class, id,
//                     toEngine, fromEngine, capacity }], skipped: [slot...] }
//                   { type: "started" } | { type: "exit", code } | { type: "error", message }
//
// Rings live in QEMU's own wasm memory: each "webpod" chardev (chardev/char-webpod.c) and block
// device (block/webpod.c) allocates its pair on open and announces it through
// Module.onWebpodChannel. Classes: console (virtconsole), agent (virtserialport), blk
// (virtio-blk-pci, serial from the device, request format in docs/abi.md "Block requests"). The host attaches to them
// at the given byte offsets. Run this file as a module Worker:
//   new Worker(new URL("engine-worker.js", import.meta.url), { type: "module" })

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
  }
};

const DEFAULT_CMDLINE = "console=hvc0 rdinit=/init loglevel=4 mitigations=off";
const CHARDEV_CLASSES = new Set(["console", "agent"]);
const BLK_RING = 1 << 20;

/** Builds the QEMU command line and the chardev id -> device map. */
export function buildArgs(m) {
  const cpus = m.cpus ?? 1;
  const args = [
    "-display", "none", "-vga", "none", "-serial", "none", "-monitor", "none", "-parallel", "none",
    "-nodefaults", "-no-user-config",
    "-m", String(m.memory ?? "512M"),
    "-smp", String(cpus),
    "-accel", cpus > 1 ? "tcg,tb-size=500,thread=multi" : "tcg,tb-size=500",
    "-L", "/pack/", "-nic", "none",
    // Entropy for the guest (QEMU's builtin backend: crypto.getRandomValues under emscripten).
    "-device", "virtio-rng-pci",
    "-kernel", "/pack/bzImage", "-initrd", "/pack/initramfs.cpio.gz",
    "-append", [DEFAULT_CMDLINE, m.kernelCmdline].filter(Boolean).join(" "),
  ];
  const chardevs = new Map();
  const skipped = [];
  let serialBus = false;
  for (const d of m.devices ?? []) {
    if (d.class === "blk") {
      const id = `wp${d.slot}`;
      const size = Number(d.sizeBytes);
      if (!Number.isSafeInteger(size) || size <= 0 || size % 512 !== 0) {
        throw new Error(`blk device ${d.id}: sizeBytes must be a positive multiple of 512`);
      }
      const serial = String(d.serial ?? d.id);
      if (!/^[A-Za-z0-9._-]{1,20}$/.test(serial)) throw new Error(`bad blk serial ${serial}`);
      const cap = d.capacity ?? BLK_RING;
      chardevs.set(id, d);
      args.push(
        "-drive",
        `if=none,id=d${id},format=raw,file.driver=webpod,file.channel=${id},file.size=${size},` +
          `file.ring-size=${cap},readonly=${d.readOnly ? "on" : "off"}${d.readOnly ? "" : ",discard=unmap"}`,
        "-device", `virtio-blk-pci,drive=d${id},serial=${serial}`,
      );
      continue;
    }
    if (!CHARDEV_CLASSES.has(d.class)) {
      skipped.push(d.slot);
      continue;
    }
    if (!serialBus) {
      args.push("-device", "virtio-serial-pci");
      serialBus = true;
    }
    const id = `wp${d.slot}`;
    chardevs.set(id, d);
    args.push("-chardev", `webpod,id=${id},size=${d.capacity ?? 65536}`);
    if (d.class === "console") {
      args.push("-device", `virtconsole,chardev=${id}`);
    } else {
      const name = d.name ?? "org.webpod.agent";
      if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error(`bad port name ${name}`);
      args.push("-device", `virtserialport,chardev=${id},name=${name}`);
    }
  }
  return { args, chardevs, skipped };
}

async function boot(m) {
  const { args, chardevs, skipped } = buildArgs(m);
  const assets = m.assets ?? {};
  for (const k of ["js", "wasm", "worker", "data", "dataLoader"]) {
    if (!assets[k]) throw new Error(`missing asset ${k}`);
  }
  const announced = new Map();
  let channelsSent = false;
  const maybeSendChannels = () => {
    if (channelsSent || announced.size < chardevs.size || !module?.HEAPU8) return;
    channelsSent = true;
    const devices = [...chardevs].map(([id, d]) => {
      const info = announced.get(id);
      return { slot: d.slot, class: d.class, id: d.id, toEngine: info.rx, fromEngine: info.tx,
        capacity: info.capacity };
    });
    post({ type: "channels", memory: module.HEAPU8.buffer, devices, skipped });
  };

  module = {
    arguments: args,
    mainScriptUrlOrBlob: assets.js,
    locateFile: (path) => {
      if (path.endsWith(".wasm")) return assets.wasm;
      if (path.endsWith(".worker.js")) return assets.worker;
      if (path.endsWith(".data")) return assets.data;
      return new URL(path, assets.js).href;
    },
    print: (s) => console.log("[qemu]", s),
    printErr: (s) => console.warn("[qemu]", s),
    onExit: (code) => {
      state = "exited";
      post({ type: "exit", code });
    },
    onAbort: (what) => {
      state = "failed";
      post({ type: "error", message: `qemu aborted: ${what}` });
    },
    onWebpodChannel: (info) => {
      if (chardevs.has(info.id)) {
        announced.set(info.id, info);
        maybeSendChannels();
      }
    },
  };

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
