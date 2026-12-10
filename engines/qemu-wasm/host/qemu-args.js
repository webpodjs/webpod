// QEMU command line for a webpod pod, shared by the engine Worker (browser, webpod backends on
// rings) and by tools that must reproduce the same machine natively, e.g. build-time snapshots
// (webpod-build snapshot): device state only restores into a machine whose frontends (types,
// order, ids, PCI addresses) and RAM block id are identical. Backends may differ.
//
//   import { buildArgs } from "./qemu-args.js";
//   buildArgs(boot)                                    // browser: webpod chardev/netdev/block/9p
//   buildArgs(boot, { native: { dir, disks, kernel, initrd, bios } })
//                                                      // native QEMU: sockets, files, user net
//   node qemu-args.js boot.json [--native DIR]         // prints { args } as JSON
//
// `boot` is the boot message of docs/design/host-engine.md ({ memory, cpus, kernelCmdline, devices,
// incoming }), with `resumeOnly` where the engine Worker has no kernel or initramfs to give (an incoming boot that
// loaded the ROM package): the machine then has the same RAM blocks without them (the PVH option ROM given as such),
// which a resume needs, since its RAM and device state come from the snapshot. Frontends get ids dev-wp<slot> and fixed PCI addresses on pci.0 in this order:
// virtio-rng 03, virtio-serial 04 (when a console or agent exists), then the remaining PCI devices
// in device-table order with blk last, from 05. In native mode chardevs become UNIX sockets
// DIR/<device id>.sock (server, nowait), disks are files (disks[serial] or DIR/<serial>.img), net
// is a user-mode netdev, RAM is memory-backend-file DIR/ram.img (same block id webpod.ram), and
// 9p is refused: its device type exists only in the wasm build.

// noreplace-smp: with one vCPU Linux rewrites every lock prefix of its text at boot, which costs
// about 1.5 s under TCG (each write invalidates translated code). lpj: skips the delay-loop
// calibration (udelay accuracy does not matter for emulated devices). rodata=off: no rewriting of
// the kernel page tables to write-protect rodata (~0.2 s; the guest kernel is not a security
// boundary for the pod, the browser sandbox is). tsc_early_khz, tsc=reliable: the TSC is the
// clocksource. Linux cannot calibrate it under TCG (the PIT loops are too slow, no HPET or PM timer
// without ACPI), which left it on jiffies: a guest clock that lags under load and a periodic tick
// (no NO_HZ_IDLE without a high-resolution clocksource). The engine's TSC counts nanoseconds
// (QEMU's cpu_get_host_ticks() is get_clock() on wasm32); a native QEMU's TCG TSC runs at the host
// rate instead, so guest time runs fast while webpod-build boots a snapshot natively, and is right
// again once it resumes here.
const DEFAULT_CMDLINE = "console=hvc0 rdinit=/init loglevel=4 mitigations=off noreplace-smp lpj=1000000 rodata=off " +
  "tsc_early_khz=1000000 tsc=reliable";
/** QEMU CPU model (see buildArgs). */
export const CPU_MODEL = "qemu64,+ssse3,+sse4.1,+sse4.2,+popcnt";
const CHARDEV_CLASSES = new Set(["console", "agent", "qmp"]);
const BLK_RING = 1 << 20;
const NET_RING = 1 << 20;
export const RAM_BLOCK_ID = "webpod.ram";
const MiB = 1 << 20;
// Default TCG translation buffer (-accel tb-size, MiB; boot.tbSize overrides it). QEMU allocates
// and zero-fills it whole from the wasm memory, so it counts fully towards the pod's footprint;
// a boot uses about 80 MB of it.
export const TB_SIZE = 256;
// Wasm memory besides guest RAM and the TCG buffer: QEMU's heap and thread stacks, rings, and the
// kernel and initramfs QEMU reads before copying them into guest RAM.
const ENGINE_OVERHEAD = 256 * MiB;
const WASM_PAGE = 64 << 10;

/** TCG buffer size in MiB of a boot message (tbSize, default TB_SIZE). */
export function tbSize(m) {
  const n = m.tbSize ?? TB_SIZE;
  if (!Number.isInteger(n) || n < 32 || n > 2048) throw new Error(`bad tbSize ${m.tbSize}`);
  return n;
}

/** Guest RAM in bytes from a QEMU size: "512M", "1G", or a number of MiB. */
export function ramBytes(memory = "512M") {
  const m = /^(\d+)([MG]?)$/i.exec(String(memory));
  if (!m) throw new Error(`bad memory size ${memory}`);
  return Number(m[1]) * (m[2].toUpperCase() === "G" ? 1024 : 1) * MiB;
}

/**
 * Initial wasm memory of the engine for a boot message: guest RAM + TCG buffer + overhead, so that
 * booting does not grow the memory (the build starts at 128 MiB and may grow to 4032 MiB). A pod
 * reserves what it needs instead of a fixed 2.3 GB (iOS refuses a second such engine).
 */
export function initialMemory(m) {
  const bytes = ramBytes(m.memory) + tbSize(m) * MiB + ENGINE_OVERHEAD;
  return Math.ceil(bytes / WASM_PAGE) * WASM_PAGE;
}

const hex = (n) => "0x" + n.toString(16).padStart(2, "0");

/** Builds the QEMU argv; `chardevs` maps ring channel ids (wp<slot>) to devices. */
export function buildArgs(m, { native = null } = {}) {
  const cpus = m.cpus ?? 1;
  const memory = String(m.memory ?? "512M");
  const dir = native?.dir ?? "";
  const ram = native
    ? `memory-backend-file,id=${RAM_BLOCK_ID},size=${memory},mem-path=${dir}/ram.img,share=on`
    : // Shared anonymous RAM in the wasm memory: the host reads and fills it in place, and with
      // x-ignore-shared snapshots carry device state only (system/webpod-ram.c).
      `memory-backend-ram,id=${RAM_BLOCK_ID},size=${memory},share=on`;
  const args = [
    "-display", "none", "-vga", "none", "-serial", "none", "-monitor", "none", "-parallel", "none",
    "-nodefaults", "-no-user-config",
    "-object", ram,
    "-machine", `pc,memory-backend=${RAM_BLOCK_ID}`,
    // x86-64-v2 (SSSE3, SSE4.1, SSE4.2, POPCNT on top of qemu64): V8 needs SSE4.1 for Wasm SIMD,
    // which guest tools (es-module-lexer in vite and vitest) require. No AVX: TCG emulates it in
    // helpers, and software that finds it takes the wider paths.
    "-cpu", CPU_MODEL,
    "-m", memory,
    "-smp", String(cpus),
    "-accel", cpus > 1 ? `tcg,tb-size=${tbSize(m)},thread=multi` : `tcg,tb-size=${tbSize(m)}`,
    // qboot: minimal firmware, about 0.5 s faster than SeaBIOS under TCG. The kernel is an
    // uncompressed ELF vmlinux entered through PVH (no decompression, no real-mode setup) and the
    // initramfs an uncompressed cpio (guest/Dockerfile).
    "-L", native?.bios ?? "/pack/", "-bios", "qboot.rom",
    // Entropy for the guest (QEMU's builtin backend: crypto.getRandomValues under emscripten).
    "-device", `virtio-rng-pci,id=dev-rng,bus=pci.0,addr=${hex(3)}`,
    ...(m.incoming && m.resumeOnly
      ? // (an incoming boot loads no ROM blob into RAM: only the RAM block set must match, and the PVH path's option
        // ROM is in it, found in -L as -bios is)
        ["-option-rom", "pvh.bin,bootindex=0"]
      : [
        "-kernel", native?.kernel ?? (native ? `${dir}/vmlinux` : "/pack/vmlinux"),
        "-initrd", native?.initrd ?? (native ? `${dir}/initramfs.cpio` : "/pack/initramfs.cpio"),
        "-append", [DEFAULT_CMDLINE, m.kernelCmdline].filter(Boolean).join(" "),
      ]),
  ];
  if (m.incoming) args.push("-incoming", "defer");
  const chardevs = new Map();
  const skipped = [];
  const chardev = (id, d, size) =>
    native
      ? `socket,id=${id},path=${dir}/${d.id}.sock,server=on,wait=off`
      : `webpod,id=${id},size=${size}`;
  let addr = 5;
  // Block devices last: every other ring is then announced before any disk is realized.
  const ordered = [...(m.devices ?? [])].sort((a, b) => (a.class === "blk") - (b.class === "blk"));
  if (ordered.some((d) => d.class === "console" || d.class === "agent")) {
    args.push("-device", `virtio-serial-pci,id=dev-serial,bus=pci.0,addr=${hex(4)}`);
  }
  for (const d of ordered) {
    const id = `wp${d.slot}`;
    const dev = `id=dev-${id}`;
    if (d.class === "blk") {
      const size = Number(d.sizeBytes);
      if (!Number.isSafeInteger(size) || size <= 0 || size % 512 !== 0) {
        throw new Error(`blk device ${d.id}: sizeBytes must be a positive multiple of 512`);
      }
      const serial = String(d.serial ?? d.id);
      if (!/^[A-Za-z0-9._-]{1,20}$/.test(serial)) throw new Error(`bad blk serial ${serial}`);
      // The guest must not issue I/O below the host's block size (BlkServer: 4 KiB).
      const bs = d.blockSize ?? 4096;
      if (![512, 1024, 2048, 4096].includes(bs) || size % bs !== 0) {
        throw new Error(`blk device ${d.id}: bad blockSize ${bs}`);
      }
      const file = native
        ? `file.driver=file,file.filename=${native.disks?.[serial] ?? `${dir}/${serial}.img`}`
        : `file.driver=webpod,file.channel=${id},file.size=${size},file.ring-size=${d.capacity ?? BLK_RING}` +
          // Segment lists into guest RAM instead of inline data (docs/design/blk-indirect.md).
          (d.indirect ? `,file.indirect=on${d.indirectMin ? `,file.indirect-min=${Number(d.indirectMin)}` : ""}` : "");
      chardevs.set(id, d);
      args.push(
        "-drive",
        `if=none,id=d${id},format=raw,${file},readonly=${d.readOnly ? "on" : "off"}${d.readOnly ? "" : ",discard=unmap"}`,
        // Explicit CHS: otherwise realize reads sector 0 to guess it, before the host can serve.
        "-device",
        `virtio-blk-pci,${dev},bus=pci.0,addr=${hex(addr++)},drive=d${id},serial=${serial},` +
          `logical_block_size=${bs},physical_block_size=${bs},` +
          `cyls=${Math.max(1, Math.min(65535, Math.floor(size / 512 / 1008)))},heads=16,secs=63`,
      );
    } else if (d.class === "9p") {
      // 9P2000.L forwarded unchanged to the host (hw/9pfs/webpod-9p.c). The guest does not mount
      // it at boot (boot snapshots must not hold 9P state): the host has the agent mount it after
      // Hello or Resume.
      if (native) throw new Error("9p devices exist only in the wasm engine");
      const tag = String(d.id);
      const msize = d.msize ?? 1 << 20;
      if (!/^[A-Za-z0-9._-]{1,64}$/.test(tag)) throw new Error(`bad 9p mount tag ${tag}`);
      if (!Number.isInteger(msize) || msize < 8192 || msize > 1 << 24) throw new Error(`bad msize ${msize}`);
      let cap = d.capacity ?? 2 << 20;
      while (cap / 2 - 4 < msize + 64) cap *= 2;
      chardevs.set(id, d);
      // (spinUs, spinMaxUs, spinStats: the device's spin-us, spin-max-us and spin-stats; its defaults without them)
      const spin = [["spin-us", d.spinUs], ["spin-max-us", d.spinMaxUs], ["spin-stats", d.spinStats === undefined ? undefined : d.spinStats ? 1 : 0]]
        .filter(([, v]) => v !== undefined).map(([k, v]) => {
          if (!Number.isInteger(v) || v < 0 || v > 1e6) throw new Error(`bad 9p ${k} ${v}`);
          return `,${k}=${v}`;
        }).join("");
      args.push("-device",
        `virtio-9p-webpod-pci,${dev},bus=pci.0,addr=${hex(addr++)},mount_tag=${tag},channel=${id},ring-size=${cap}${spin}`);
    } else if (d.class === "net") {
      if (d.vnet_hdr) throw new Error(`net device ${d.id}: vnet_hdr is not supported in ABI v1`);
      const mtu = d.mtu ?? 65520;
      if (!Number.isInteger(mtu) || mtu < 576 || mtu > 65520) throw new Error(`bad mtu ${mtu}`);
      const mac = d.mac ?? `52:54:00:12:34:${(0x56 + d.slot).toString(16).padStart(2, "0").slice(-2)}`;
      if (!/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(mac)) throw new Error(`bad mac ${mac}`);
      chardevs.set(id, d);
      args.push(
        "-netdev", native ? `user,id=n${id}` : `webpod,id=n${id},channel=${id},ring-size=${d.capacity ?? NET_RING}`,
        // romfile= : no PXE option ROM (not packaged, not needed).
        // host_mtu: the guest uses large frames (fewer frames per byte through TCG and the rings).
        "-device",
        `virtio-net-pci,${dev},bus=pci.0,addr=${hex(addr++)},netdev=n${id},mac=${mac},host_mtu=${mtu},romfile=`,
      );
    } else if (CHARDEV_CLASSES.has(d.class)) {
      chardevs.set(id, d);
      args.push("-chardev", chardev(id, d, d.capacity ?? 65536));
      if (d.class === "console") {
        args.push("-device", `virtconsole,${dev},bus=dev-serial.0,chardev=${id}`);
      } else if (d.class === "qmp") {
        // QEMU Machine Protocol on the ring pair: lifecycle (stop/cont/quit), status, snapshots.
        args.push("-mon", `chardev=${id},mode=control`);
      } else {
        const name = d.name ?? "org.webpod.agent";
        if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error(`bad port name ${name}`);
        args.push("-device", `virtserialport,${dev},bus=dev-serial.0,chardev=${id},name=${name}`);
      }
    } else {
      skipped.push(d.slot);
    }
  }
  if (addr > 31) throw new Error("too many PCI devices");
  return { args, chardevs, skipped };
}

// CLI: node qemu-args.js boot.json [--native DIR]
if (typeof process !== "undefined" && process.argv?.[1]?.endsWith("qemu-args.js")) {
  const { readFileSync } = await import("node:fs");
  const boot = JSON.parse(readFileSync(process.argv[2], "utf8"));
  const ni = process.argv.indexOf("--native");
  const native = ni >= 0 ? { dir: process.argv[ni + 1] } : null;
  const { args } = buildArgs(boot, { native });
  console.log(JSON.stringify({ args }, null, 2));
}
