// webpod engine Worker for QEMU-Wasm. Implements the host <-> engine protocol (docs/design/host-engine.md):
//
//   host -> engine  { type: "boot", memory, cpus, kernelCmdline?, devices: [...], assets: {...},
//                     incoming?: true,    (start paused, waiting for migrate-incoming over QMP)
//                     jitThreshold?: n,   (TCI executions before a TB is compiled to wasm; default
//                                          4000, 2147483647 = TCI only)
//                     jitMaxModules?: n,  (TB modules kept alive at most, 64..15000; default 15000,
//                                          Firefox 5000: its ~16k modules per process are shared
//                                          by every Worker of the page; WebKit 3000, 1000 on
//                                          iPhone and iPad)
//                     constrained?: true, (a phone or tablet, as the page tells: an iPad asking
//                                          for desktop pages has a Mac's user agent here)
//                     tbRegions?: n,      (TBs compiled together into one region module at most,
//                                          tb-regions.js; default 16, 0 = one module per TB)
//                     statsIntervalMs?: n, (post { type: "stats-sample" } and a log line every n ms)
//                     wasmModule?: WebAssembly.Module,  (compiled engine, e.g. cached by the host)
//                     tbSize?: n }        (TCG buffer, MiB, default 256; memory = RAM + tbSize + 256 MiB)
//                   { type: "prepare", assets, memory?, tbSize?, guest? }   (initialise the runtime ahead of
//                     boot: compile, instantiate, load the guest package, start the pthread pool;
//                     -> "prepared"; memory/tbSize size the wasm memory, boot grows it if needed;
//                     guest: "later": the boot may be incoming, which the boot message says: compile and fetch
//                     the ROM package only, and instantiate at boot with it or with the whole package)
//                   { type: "stop" }
//                   { type: "fs", id, op: "read" | "write" | "unlink", path, data? }
//                     (emscripten FS of the engine, e.g. migration state files)
//   engine -> host  { type: "channels", memory: SharedArrayBuffer, devices: [{ slot, class, id,
//                     toEngine, fromEngine, capacity }], skipped: [slot...],
//                     ram: [{ id, offset, size }] }   (guest RAM, in place in `memory`; may be
//                     empty). Sent as soon as the device rings exist, before machine init
//                     completes: block servers must attach now.
//                   { type: "ram", memory, ram: [{ id, offset, size, lazy? }] }   (RAM announced after
//                     channels; after machine init, before the guest runs; `memory` is the
//                     current buffer, should the wasm memory have grown since `channels`; `lazy`:
//                     the offset of the block's lazy restore state, src/include/qemu/webpod-lazy-ram.h)
//                   { type: "fs-result", id, data?, error? }
//                   { type: "stats", offset }   (engine statistics in `memory`, layout in
//                     src/include/qemu/webpod-stats.h; also sent as { type: "jit" } for older hosts)
//                   { type: "stats-sample", stats: {...} }   (with boot.statsIntervalMs)
//                   { type: "prepared" }   (after prepare: runtime initialised, QEMU's main not run; with
//                     guest: "later", the wasm compiled and the ROM package in)
//                   { type: "phase", name: "main" }   (QEMU's main called: the runtime is up, its threads
// loaded; a boot that stops before channels says how far it got)
//                   { type: "progress", loaded, total, done }   (the wasm's and the guest package's download,
//                     fetched here: bytes so far and in all, total 0 while a size is unknown; at most every
// 250 ms, and done once all are in, again after a package that boot asked for after prepare. The host
// times the boot by it)
//                   { type: "started" } | { type: "exit", code } | { type: "error", message }   (error: also a
//                     guest RAM chunk a lazy restore did not bring in, the engine stopped meanwhile)
//                   { type: "log", level: "info" | "warn", text }   (QEMU stdout/stderr; worker
//                   consoles are not visible to the page in every browser)
//
// Rings live in QEMU's own wasm memory: each "webpod" chardev (chardev/char-webpod.c) and block
// device (block/webpod.c) allocates its pair on open and announces it through
// Module.onWebpodChannel. Classes: console (virtconsole), agent (virtserialport), blk
// (virtio-blk-pci, serial from the device, request format in docs/design/abi.md "Block requests"), net
// (virtio-net-pci on a webpod netdev, net/webpod.c; one Ethernet frame per message), qmp (QEMU
// Machine Protocol, JSON lines, on a webpod chardev), 9p (virtio-9p with raw 9P2000.L messages on
// the rings, hw/9pfs/webpod-9p.c; mounted by the guest at mountPoint, default /workspace). The host attaches to them
// at the given byte offsets. Run this file as a module Worker:
//   new Worker(new URL("engine-worker.js", import.meta.url), { type: "module" })

import { buildArgs, initialMemory } from "./qemu-args.js";

/** TCI executions before a TB is compiled to wasm, unless the boot message says otherwise. */
const DEFAULT_JIT_THRESHOLD = 4000;

const post = (m) => self.postMessage(m);
let module = null;
let state = "idle";

// Errors thrown on this thread outside a call that reports them (an emscripten mailbox message,
// a proxied call): logged, so that a hang that follows has its cause in the engine log.
self.addEventListener("error", (e) => {
  post({ type: "log", level: "error", text: `engine Worker: ${e.error?.stack ?? e.message}` });
});
self.addEventListener("unhandledrejection", (e) => {
  post({ type: "log", level: "error", text: `engine Worker: unhandled rejection ${e.reason?.stack ?? e.reason}` });
});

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
  } else if (m?.type === "prepare" && state === "idle") {
    prepare(m.assets, m).then(
      () => post({ type: "prepared" }),
      (err) => post({ type: "error", message: `prepare: ${err?.message ?? err}` }),
    );
  }
};

let prepared = null;
let hooks = null; // set by boot: the prepared runtime calls back through these

function moduleFor(assets) {
  return {
    mainScriptUrlOrBlob: assets.js,
    locateFile: (path) => {
      if (path.endsWith(".wasm")) return assets.wasm;
      if (path.endsWith(".worker.js")) return assets.worker;
      if (path.endsWith(".data")) return assets.data;
      return new URL(path, assets.js).href;
    },
    print: (s) => hooks?.print(s),
    printErr: (s) => hooks?.printErr(s),
    onExit: (code) => hooks?.onExit(code),
    onAbort: (what) => hooks?.onAbort(what),
    onWebpodChannel: (info) => hooks?.onWebpodChannel(info),
  };
}

const REQUIRED_ASSETS = ["js", "wasm", "worker", "data", "dataLoaderModule"];

function checkAssets(assets) {
  for (const k of REQUIRED_ASSETS) {
    if (assets?.[k]) continue;
    if (k === "dataLoaderModule") {
      throw new Error("missing asset dataLoaderModule: engine dist built from an older build, run engines/qemu-wasm/guest-load-module.sh on it");
    }
    throw new Error(`missing asset ${k}`);
  }
}

/** An engine dist with the ROM package (romsData): what an incoming boot loads, without the kernel and initramfs. */
const hasRoms = (assets) => !!(assets.romsData && assets.romsDataLoaderModule);

/** Progress messages at most this often while the assets download. */
const PROGRESS_MS = 250;

/**
 * A gzip copy's body decoded (DecompressionStream) into an ArrayBuffer. A body that is not gzip (a host that sent the
 * copy with Content-Encoding, which the browser decoded; an app's fallback page) fails: the file itself is fetched.
 */
async function gunzipped(body) {
  const reader = body.getReader();
  let head = new Uint8Array(0);
  for (;;) {
    if (head.length >= 2) break;
    const { done, value } = await reader.read();
    if (done) break;
    const c = new Uint8Array(head.length + value.length);
    c.set(head);
    c.set(value, head.length);
    head = c;
  }
  const rest = new ReadableStream({
    start(c) { if (head.length) c.enqueue(head); },
    async pull(c) {
      const { done, value } = await reader.read();
      if (done) c.close();
      else c.enqueue(value);
    },
    cancel(why) { return reader.cancel(why); },
  });
  if (head[0] !== 0x1f || head[1] !== 0x8b) {
    await reader.cancel().catch(() => {});
    throw new Error("not gzip");
  }
  return new Response(rest.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
}

/**
 * The engine's large assets, fetched here so that their download is seen (on a slow network the first boot took longer
 * than the host's deadline, which counted the download, and failed as ENGINE_UNAVAILABLE). Their bytes are posted as
 * "progress", all of this Worker's downloads together (a guest package the boot message asked for after prepare's
 * too); a response that is not ok fails with its status.
 */
const downloads = { parts: [], expected: 0, last: 0, timer: null };
function sendProgress() {
  clearTimeout(downloads.timer);
  downloads.timer = null;
  downloads.last = performance.now();
  let loaded = 0, total = 0, known = downloads.parts.length === downloads.expected, done = known;
  for (const p of downloads.parts) {
    loaded += p.loaded;
    total += p.total;
    if (!p.total) known = false;
    if (!p.done) done = false;
  }
  post({ type: "progress", loaded, total: known ? total : 0, done });
}
const progressChanged = () => { downloads.timer ??= setTimeout(sendProgress, Math.max(0, PROGRESS_MS - (performance.now() - downloads.last))); };
// Fails with what and where: a fetch that is refused, an HTTP error, a body cut short, a wasm that does not compile.
// At low priority: a pod's host processes (node-lib.json, npm's tree) and its workspace come first where they share
// the network (HTTP/2 and HTTP/3 send the higher priority's bytes first; the link stays busy either way).
const download = (what, url, consume) => (async () => {
  const res = await fetch(url, { credentials: "same-origin", priority: "low" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  // Content-Length is the coded size when the response is coded (and the coding may be hidden from a cross-origin
  // page): a size only when the body has as many bytes, else unknown.
  const length = Number(res.headers.get("content-length"));
  const p = { url, loaded: 0, total: !res.headers.get("content-encoding") && length > 0 ? length : 0, done: false };
  downloads.parts.push(p);
  sendProgress();
  return consume(res.body.pipeThrough(new TransformStream({
    transform(chunk, c) {
      p.loaded += chunk.byteLength;
      if (p.total && p.loaded > p.total) p.total = 0;
      progressChanged();
      c.enqueue(chunk);
    },
    flush() {
      p.total = p.loaded;
      p.done = true;
      sendProgress();
    },
  })));
})().catch((err) => { throw new Error(`${what} ${url}: ${err?.message ?? err}`); });

/**
 * The runtime's small scripts (the guest packages' loaders, emscripten's module, the pthreads' script), asked for with
 * the downloads rather than once they are in: a Worker's module imports go at a lower priority than a boot snapshot's
 * range requests, and on a slow network waited behind the whole RAM (2 Mbit/s: the loader 28 s, and the boot missed its
 * deadline). Their imports below find them loaded; the pthreads' script is in the HTTP cache.
 */
function loadScripts(assets) {
  const scripts = Promise.all([import(assets.dataLoaderModule), ...(hasRoms(assets) ? [import(assets.romsDataLoaderModule)] : []), import(assets.js), fetch(assets.worker, { credentials: "same-origin" }).then((r) => r.arrayBuffer())]);
  scripts.catch(() => {}); // the imports that need them fail with it
}

/** The wasm, compiled as it streams in (instantiateWasm); not fetched when the host gives a compiled Module (boot's wasmModule). */
function fetchWasm(assets, wasmModule) {
  if (wasmModule) return Promise.resolve(wasmModule);
  downloads.expected++;
  return download("engine wasm", assets.wasm, (body) => WebAssembly.compileStreaming(new Response(body, { headers: { "content-type": "application/wasm" } })));
}

/**
 * A guest package for the file packager (getPreloadedPackage): `roms`, the firmware and option ROMs alone
 * (romsData), else the whole one (BIOS, option ROMs, kernel, initramfs at /pack). Its gzip copy where the engine has one
 * (engine-manifest.json's dataGzip: 22 MB, 5.9 gzipped, which CDNs do not compress as application/octet-stream) and the
 * browser decodes gzip; the package itself otherwise, and when the copy fails (its progress then dropped).
 */
function fetchPackage(assets, roms) {
  downloads.expected++;
  const [what, data, gz] = roms ? ["guest ROM package", assets.romsData, assets.romsDataGzip] : ["guest package", assets.data, assets.dataGzip];
  const raw = () => download(what, data, (body) => new Response(body).arrayBuffer());
  if (!gz || typeof DecompressionStream !== "function") return raw();
  return download(what, gz, gunzipped).catch((err) => {
    const i = downloads.parts.findIndex((p) => p.url === gz);
    if (i >= 0) downloads.parts.splice(i, 1);
    post({ type: "log", level: "warn", text: `${err?.message ?? err}: the ${what} itself instead` });
    return raw();
  });
}

/**
 * fetchPackage's, as { buffer, roms }; where the ROM package fails (a deployment that lacks it), the whole package
 * instead, as an engine dist without it.
 */
async function guestPackage(assets, roms) {
  if (roms) {
    try {
      return { buffer: await fetchPackage(assets, true), roms: true };
    } catch (err) {
      downloads.parts = downloads.parts.filter((p) => p.url !== assets.romsData && p.url !== assets.romsDataGzip);
      downloads.expected--;
      post({ type: "log", level: "warn", text: `${err?.message ?? err}: the whole guest package instead` });
    }
  }
  return { buffer: await fetchPackage(assets, false), roms: false };
}

/**
 * Gives mod its compiled wasm and guest package, and runs the package's file packager output on it (the files are
 * mounted at /pack once the runtime starts). The loader is imported as an ES module (guest-load-module.sh) rather
 * than eval'd, so the CSP needs no 'unsafe-eval'.
 */
async function install(assets, mod, compiled, buffer, roms) {
  mod.instantiateWasm = (imports, receive) => {
    WebAssembly.instantiate(compiled, imports).then((instance) => receive(instance, compiled),
      (err) => post({ type: "error", message: `instantiate: ${err?.message ?? err}` }));
    return {};
  };
  mod.getPreloadedPackage = () => buffer;
  const { default: load } = await import(roms ? assets.romsDataLoaderModule : assets.dataLoaderModule);
  load(mod);
}

/** The current wasm memory buffer (a new SharedArrayBuffer object after growth). */
const memoryBuffer = () => module.wasmMemory?.buffer ?? module.HEAPU8.buffer;

/**
 * Initialises the engine runtime ahead of boot: compiles and instantiates the wasm, loads the guest package and starts
 * the pthread pool, without running QEMU's main; boot then only calls main with the QEMU arguments. With
 * `guest: "later"` (the host may resume a snapshot: its boot message decides) and an engine dist with the ROM
 * package, it compiles the wasm and fetches the ROMs only: an incoming boot then instantiates with them, any other
 * one with the whole package, which it fetches then. Resolves to { later, start(incoming) -> { mod, roms } }.
 */
function prepare(assets, sizing) {
  prepared ??= (async () => {
    checkAssets(assets);
    const mod = moduleFor(assets);
    mod.noInitialRun = true;
    // prepare may carry the pod's memory / tbSize; boot grows the memory if it needs more.
    mod.INITIAL_MEMORY = initialMemory(sizing ?? {});
    loadScripts(assets);
    const compiled = fetchWasm(assets, null);
    const ahead = guestPackage(assets, sizing?.guest === "later" && hasRoms(assets));
    const run = async (roms) => {
      const pkg = await ahead;
      const { buffer } = roms === pkg.roms ? pkg : await guestPackage(assets, false);
      await install(assets, mod, await compiled, buffer, roms);
      const { default: factory } = await import(assets.js);
      await factory(mod);
      if (typeof mod.callMain !== "function") throw new Error("engine build does not export callMain");
      return { mod, roms };
    };
    const [, pkg] = await Promise.all([compiled, ahead]);
    if (!pkg.roms) {
      const up = await run(false);
      return { later: false, start: () => up };
    }
    let up = null;
    return { later: true, start: (incoming) => (up ??= run(incoming)) };
  })();
  return prepared;
}

const STATS_FIELDS = [
  ["instantiateMs", "f64", 0], ["threshold", "i32", 8], ["version", "u32", 12],
  ["tciExecs", "u64", 16], ["wasmExecs", "u64", 24], ["instantiations", "u64", 32],
  ["rejects", "u64", 40], ["mainLoopIters", "u64", 48], ["bqlWaitMs", "f64", 56],
  ["bqlContended", "u64", 64], ["chardevTxFull", "u64", 72], ["netTxFull", "u64", 80],
  ["blkRingFull", "u64", 88], ["p9RingFull", "u64", 96], ["mainLoopPhase", "u32", 104],
  ["pollTimeoutMs", "i32", 108], ["jitMaxModules", "i32", 112], ["jitLiveModules", "u32", 116],
  ["jitFailures", "u32", 120], ["watchdogTicks", "u32", 124], ["pollSleeps", "u64", 128],
  ["p9Inflight", "u32", 136], ["regionMax", "i32", 144], ["regionFails", "u32", 148],
  ["regions", "u64", 152], ["regionTbs", "u64", 160], ["regionGotoTb", "u64", 168],
  ["regionDirect", "u64", 176], ["jitEvicted", "u64", 184], ["jitRewarms", "u64", 192],
  ["jitSecondChances", "u64", 200], ["p9SpinHits", "u64", 208], ["p9SpinMisses", "u64", 216],
  ["p9SpinSkips", "u64", 224], ["p9SpinMs", "f64", 232], ["p9SpinMissedMs", "f64", 240],
];
const STATS_SIZE = 248;
const STATS_WATCHDOG_TICKS = 124;
const STATS_MAIN_LOOP_ITERS = 48;
const STATS_MAIN_LOOP_PHASE = 104;
/** A main loop that has not iterated for this long is reported (it sleeps 50 ms at most). */
const MAIN_LOOP_STALL_MS = 3000;

/**
 * Firefox keeps about 16k wasm modules per content process (1 GiB of executable memory, at least
 * 64 KiB per module), shared by every Worker of the page; past it any compilation fails, a new
 * pthread Worker included. JavaScriptCore keeps about 0.5 MB per live TB module, and
 * WebKit ends a Web process at its memory limit (8 GiB on desktop, much less on iOS): 3000
 * modules, 1000 on iPhone and iPad (an iPad asking for desktop pages looks like a Mac here: the
 * page tells, boot.constrained). Chromium needs no limit below the engine's own 15000.
 */
const defaultJitMaxModules = (constrained) => {
  const ua = self.navigator?.userAgent ?? "";
  if (/\bFirefox\//.test(ua)) return 5000;
  if (/AppleWebKit\//.test(ua) && !/(Chrome|Chromium|Edg)\//.test(ua)) return constrained || /\b(iPhone|iPad|iPod)\b/.test(ua) ? 1000 : 3000;
  return undefined;
};

function readStats(memory, offset) {
  const v = new DataView(memory, offset, STATS_SIZE);
  const out = {};
  for (const [name, type, off] of STATS_FIELDS) {
    out[name] = type === "f64" ? Math.round(v.getFloat64(off, true) * 10) / 10
      : type === "i32" ? v.getInt32(off, true)
      : type === "u32" ? v.getUint32(off, true)
      : Number(v.getBigUint64(off, true));
  }
  return out;
}

async function boot(m) {
  const assets = m.assets ?? {};
  checkAssets(assets);
  // An incoming boot of an engine dist with the ROM package runs without the kernel and initramfs (a resume needs
  // none: its RAM and device state come from the snapshot), unless prepare loaded the whole package already.
  const early = prepared ? await prepared : null;
  // (without prepare: the downloads now, the ROMs for an incoming boot)
  let compiling = null, fetching = null;
  if (!early) {
    loadScripts(assets);
    compiling = fetchWasm(assets, m.wasmModule instanceof WebAssembly.Module ? m.wasmModule : null);
    compiling.catch(() => {}); // (awaited below)
    fetching = guestPackage(assets, m.incoming === true && hasRoms(assets));
  }
  const roms = early ? m.incoming === true && early.later : (await fetching).roms;
  if (roms) post({ type: "log", level: "info", text: "guest package: the ROMs only (an incoming boot runs no kernel)" });
  const { args, chardevs, skipped } = buildArgs({ ...m, resumeOnly: roms });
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
    post({ type: "channels", memory: memoryBuffer(), devices, skipped, ram: [...ram] });
  };

  hooks = {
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
      if (info.kind === "stats") {
        post({ type: "stats", offset: info.offset });
        post({ type: "jit", offset: info.offset });
        const every = Number(m.statsIntervalMs ?? 0);
        if (every > 0) {
          setInterval(() => {
            if (!module?.HEAPU8) return;
            const stats = readStats(module.HEAPU8.buffer, info.offset);
            post({ type: "stats-sample", stats });
            post({ type: "log", level: "info", text: "webpod-stats " + JSON.stringify(stats) });
          }, Math.max(100, every));
        }
        return;
      }
      if (info.kind === "fatal") {
        // (src/system/webpod-ram.c: a guest RAM chunk that did not come in): the boot or the guest ends with it
        state = "failed";
        post({ type: "error", message: `qemu: ${info.message}` });
        return;
      }
      if (info.kind === "ram") {
        ram.push({ id: info.id, offset: info.offset, size: info.size, ...(info.lazy ? { lazy: info.lazy } : {}) });
        if (channelsSent) post({ type: "ram", memory: memoryBuffer(), ram: [...ram] });
      } else if (chardevs.has(info.id)) {
        announced.set(info.id, info);
        maybeSendChannels();
      }
    },
  };

  // 4000 rather than the engine's built-in 1500: with 1500, long varied workloads fill the JIT
  // cache, which then evicts half of it at once and recompiles the same TBs over and over (up to
  // 7x slower, and Firefox runs out of executable memory); at 4000 they stay stable and faster, and
  // short benchmarks mostly get faster too (v0.1.0 gate).
  const jitThreshold = m.jitThreshold ?? DEFAULT_JIT_THRESHOLD;
  {
    const n = Number(jitThreshold);
    if (!Number.isInteger(n) || n < 0 || n > 2147483647) throw new Error(`bad jitThreshold ${m.jitThreshold}`);
  }
  const jitMaxModules = m.jitMaxModules ?? defaultJitMaxModules(m.constrained === true);
  if (jitMaxModules !== undefined) {
    const n = Number(jitMaxModules);
    if (!Number.isInteger(n) || n < 64 || n > 15000) throw new Error(`bad jitMaxModules ${m.jitMaxModules}`);
  }
  if (m.tbRegions !== undefined) {
    const n = Number(m.tbRegions);
    if (!Number.isInteger(n) || n < 0 || n > 64) throw new Error(`bad tbRegions ${m.tbRegions}`);
  }
  const setEnv = (env) => {
    env.WEBPOD_JIT_THRESHOLD = String(Number(jitThreshold));
    if (jitMaxModules !== undefined) env.WEBPOD_JIT_MAX_MODULES = String(Number(jitMaxModules));
    if (m.tbRegions !== undefined) env.WEBPOD_TB_REGIONS = String(Number(m.tbRegions));
  };
  if (early) {
    // Runtime up (prepare; or now, with the package this boot needs): set the environment and run main.
    module = (await early.start(roms)).mod;
    // Grow to this pod's size before main, so that RAM offsets fit the `channels` buffer.
    const need = initialMemory(m) - module.wasmMemory.buffer.byteLength;
    if (need > 0) module.wasmMemory.grow(need / 65536);
    setEnv(module.ENV);
    post({ type: "phase", name: "main" });
    module.callMain(args);
  } else {
    module = moduleFor(assets);
    module.arguments = args;
    // Sized by guest RAM and tbSize (qemu-args.js), so booting does not grow the memory.
    module.INITIAL_MEMORY = initialMemory(m);
    module.preRun = [() => setEnv(module.ENV)];
    // Right before main (emscripten's doRun).
    module.onRuntimeInitialized = () => post({ type: "phase", name: "main" });
    // A module compiled elsewhere (cloned by the host): not fetched, not compiled.
    const [compiled, { buffer }] = await Promise.all([compiling, fetching]);
    await install(assets, module, compiled, buffer, roms);
    const { default: factory } = await import(assets.js);
    await factory(module);
  }
  // Mailbox watchdog. Proxied calls from QEMU's threads to this (main runtime) thread, such as
  // poll() from the main loop, are announced with a postMessage notification (webpod-pre.js
  // removes the waitAsync path). A lost notification left the call waiting forever: the main loop
  // stuck in poll, timers stopped, the guest spinning. Processing the mailbox every 20 ms
  // bounds that to one tick; with nothing queued the call is cheap. Each run is counted in the
  // stats (watchdog_ticks): if the count stops while the main loop is stuck, this Worker itself is
  // blocked.
  // It also reports a main loop that stops iterating, once per stall, with the stats then (the
  // main loop wakes every 50 ms at most, so seconds without an iteration mean it is stuck).
  if (typeof module.checkMailbox === "function") {
    let lastIters = -1;
    let lastChange = 0;
    let reported = false;
    setInterval(() => {
      const offset = module.webpodStats?.offset;
      if (offset && module.HEAPU8) {
        Atomics.add(new Uint32Array(module.HEAPU8.buffer, offset + STATS_WATCHDOG_TICKS, 1), 0, 1);
        const v = new DataView(module.HEAPU8.buffer, offset, STATS_SIZE);
        const iters = Number(v.getBigUint64(STATS_MAIN_LOOP_ITERS, true));
        const now = performance.now();
        if (iters !== lastIters) {
          if (reported) {
            post({ type: "log", level: "warn", text: `main loop running again after ${Math.round(now - lastChange)} ms` });
          }
          lastIters = iters;
          lastChange = now;
          reported = false;
        } else if (!reported && state === "running" && now - lastChange > MAIN_LOOP_STALL_MS) {
          reported = true;
          const s = readStats(module.HEAPU8.buffer, offset);
          post({ type: "log", level: "warn", text: `main loop stalled for ${Math.round(now - lastChange)} ms in phase ` +
            `${v.getUint32(STATS_MAIN_LOOP_PHASE, true)} (0 dispatch, 1 glib, 2 poll, 3 BQL); proxied call errors ` +
            `${module.webpodProxyErrors ?? 0}; stats ${JSON.stringify(s)}` });
        }
      }
      try {
        module.checkMailbox();
      } catch (err) {
        post({ type: "log", level: "warn", text: `checkMailbox: ${err?.message ?? err}` });
      }
    }, 20);
  }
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
