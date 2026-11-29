// webpod engine Worker for QEMU-Wasm. Implements the host <-> engine protocol (docs/host-engine.md):
//
//   host -> engine  { type: "boot", memory, cpus, kernelCmdline?, devices: [...], assets: {...},
//                     incoming?: true }   (start paused, waiting for migrate-incoming over QMP)
//                   { type: "stop" }
//                   { type: "fs", id, op: "read" | "write" | "unlink", path, data? }
//                     (emscripten FS of the engine, e.g. migration state files)
//   engine -> host  { type: "channels", memory: SharedArrayBuffer, devices: [{ slot, class, id,
//                     toEngine, fromEngine, capacity }], skipped: [slot...],
//                     ram: [{ id, offset, size }] }   (guest RAM, in place in `memory`; may be
//                     empty: devices can need service before machine init announces RAM)
//                   { type: "ram", memory, ram: [{ id, offset, size }] }   (RAM announced after
//                     channels; `memory` is the current buffer, in case the wasm memory grew)
//                   { type: "fs-result", id, data?, error? }
//                   { type: "started" } | { type: "exit", code } | { type: "error", message }
//                   { type: "log", level: "info" | "warn", text }   (QEMU stdout/stderr; worker
//                   consoles are not visible to the page in every browser)
//
// Rings live in QEMU's own wasm memory: each "webpod" chardev (chardev/char-webpod.c) and block
// device (block/webpod.c) allocates its pair on open and announces it through
// Module.onWebpodChannel. Classes: console (virtconsole), agent (virtserialport), blk
// (virtio-blk-pci, serial from the device, request format in docs/abi.md "Block requests"), net
// (virtio-net-pci on a webpod netdev, net/webpod.c; one Ethernet frame per message), qmp (QEMU
// Machine Protocol, JSON lines, on a webpod chardev). The host attaches to them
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
  } else if (m?.type === "fs") {
    fsOp(m);
  }
};

// noreplace-smp: with one vCPU Linux rewrites every lock prefix in its text at boot, which costs
// about 1.5 s under TCG (each write invalidates translated code). lpj: skips the delay-loop
// calibration (udelay accuracy does not matter for emulated devices).
const DEFAULT_CMDLINE = "console=hvc0 rdinit=/init loglevel=4 mitigations=off noreplace-smp lpj=1000000";
const CHARDEV_CLASSES = new Set(["console", "agent", "qmp"]);
const BLK_RING = 1 << 20;
const NET_RING = 1 << 20;
const MiB = 1 << 20;
// TCG translation buffer (-accel tb-size, MiB); QEMU allocates it whole from the wasm memory.
const TB_SIZE = 500;
// Wasm memory besides guest RAM and the TCG buffer: QEMU's heap and stacks, rings, the kernel and
// initramfs QEMU reads before copying them into guest RAM.
const ENGINE_OVERHEAD = 256 * MiB;
const WASM_PAGE = 64 << 10;

/** Guest RAM size in bytes from a QEMU size ("512M", "1G", or a number of MiB). */
export function ramBytes(memory = "512M") {
  const m = /^(\d+)([MG]?)$/i.exec(String(memory));
  if (!m) throw new Error(`bad memory size ${memory}`);
  return Number(m[1]) * (m[2].toUpperCase() === "G" ? 1024 : 1) * MiB;
}

/**
 * Initial wasm memory for a boot message: guest RAM + TCG buffer + overhead, so that booting does
 * not grow the memory (the build allows growth up to 4032 MiB). The build's own initial size is
 * small, so a pod only reserves what its RAM needs (iOS refuses a second 2.3 GB engine).
 */
export function initialMemory(m) {
  const bytes = ramBytes(m.memory) + TB_SIZE * MiB + ENGINE_OVERHEAD;
  return Math.ceil(bytes / WASM_PAGE) * WASM_PAGE;
}

/** Builds the QEMU command line and the chardev id -> device map. */
export function buildArgs(m) {
  const cpus = m.cpus ?? 1;
  const args = [
    "-display", "none", "-vga", "none", "-serial", "none", "-monitor", "none", "-parallel", "none",
    "-nodefaults", "-no-user-config",
    // Guest RAM is a shared anonymous block the host can read and fill in place; with the
    // x-ignore-shared migration capability snapshots carry device state only (system/webpod-ram.c).
    "-object", `memory-backend-ram,id=webpod.ram,size=${m.memory ?? "512M"},share=on`,
    "-machine", "pc,memory-backend=webpod.ram",
    "-m", String(m.memory ?? "512M"),
    "-smp", String(cpus),
    "-accel", cpus > 1 ? `tcg,tb-size=${TB_SIZE},thread=multi` : `tcg,tb-size=${TB_SIZE}`,
    // qboot: minimal firmware, about 0.5 s faster than SeaBIOS under TCG. The kernel is an
    // uncompressed ELF vmlinux entered through PVH (no decompression, no real-mode setup) and the
    // initramfs is an uncompressed cpio (guest/Dockerfile).
    "-L", "/pack/", "-bios", "qboot.rom",
    // Entropy for the guest (QEMU's builtin backend: crypto.getRandomValues under emscripten).
    "-device", "virtio-rng-pci",
    "-kernel", "/pack/vmlinux", "-initrd", "/pack/initramfs.cpio",
    "-append", [DEFAULT_CMDLINE, m.kernelCmdline].filter(Boolean).join(" "),
  ];
  if (m.incoming) args.push("-incoming", "defer");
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
    if (d.class === "net") {
      if (d.vnet_hdr) throw new Error(`net device ${d.id}: vnet_hdr is not supported in ABI v1`);
      const id = `wp${d.slot}`;
      const mtu = d.mtu ?? 65520;
      if (!Number.isInteger(mtu) || mtu < 576 || mtu > 65520) throw new Error(`bad mtu ${mtu}`);
      const mac = d.mac ?? `52:54:00:12:34:${(0x56 + d.slot).toString(16).padStart(2, "0").slice(-2)}`;
      if (!/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(mac)) throw new Error(`bad mac ${mac}`);
      chardevs.set(id, d);
      args.push(
        "-netdev", `webpod,id=n${id},channel=${id},ring-size=${d.capacity ?? NET_RING}`,
        // romfile= : no PXE option ROM (not packaged, not needed).
        // host_mtu: the guest uses large frames (fewer frames per byte through TCG and the rings).
        "-device", `virtio-net-pci,netdev=n${id},mac=${mac},host_mtu=${mtu},romfile=`,
      );
      continue;
    }
    if (!CHARDEV_CLASSES.has(d.class)) {
      skipped.push(d.slot);
      continue;
    }
    if (!serialBus && d.class !== "qmp") {
      args.push("-device", "virtio-serial-pci");
      serialBus = true;
    }
    const id = `wp${d.slot}`;
    chardevs.set(id, d);
    args.push("-chardev", `webpod,id=${id},size=${d.capacity ?? 65536}`);
    if (d.class === "console") {
      args.push("-device", `virtconsole,chardev=${id}`);
    } else if (d.class === "qmp") {
      // QEMU Machine Protocol on the ring pair: lifecycle (stop/cont/quit), status, snapshots.
      args.push("-mon", `chardev=${id},mode=control`);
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
  const ram = [];
  let channelsSent = false;
  // Channels must not wait for RAM: block devices issue requests before machine init is done (when
  // RAM is announced), and the host only serves them once it has the channels.
  const maybeSendChannels = () => {
    if (channelsSent || announced.size < chardevs.size || !module?.HEAPU8) return;
    channelsSent = true;
    const devices = [...chardevs].map(([id, d]) => {
      const info = announced.get(id);
      return { slot: d.slot, class: d.class, id: d.id, toEngine: info.rx, fromEngine: info.tx,
        capacity: info.capacity };
    });
    post({ type: "channels", memory: module.HEAPU8.buffer, devices, skipped, ram });
  };

  module = {
    arguments: args,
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
      if (info.kind === "ram") {
        ram.push({ id: info.id, offset: info.offset, size: info.size });
        if (channelsSent) post({ type: "ram", memory: module.HEAPU8.buffer, ram });
        else maybeSendChannels();
      } else if (chardevs.has(info.id)) {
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
