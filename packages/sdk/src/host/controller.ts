import { WebPodError } from "../errors.js";
import { notIsolated } from "../isolation.js";
import { hiddenNote, progressTimeout, visibleTimeout } from "../timers.js";
import { type ByteChannel, PumpChannels, type PumpWorker, type RingByteChannel, ringByteChannel } from "./channel.js";
import { QmpClient } from "./qmp.js";

/** Published next to an engine build (docs/design/host-engine.md). */
export interface EngineManifest {
  abi: number;
  engine: string;
  arch: string;
  /** Worker entry, relative to the manifest. */
  worker: string;
  workerType?: "classic" | "module";
  threads?: boolean;
  maxCpus?: number;
  maxMemoryBytes?: number;
  defaultCmdline?: string;
  /** Engine files (wasm, data, kernel, initrd, ...), relative to the manifest; passed to the engine as absolute URLs. */
  assets?: Record<string, string>;
  /** Build identity (QEMU-Wasm: { commit, wasm sha256 }, or an id string); part of memory snapshot bindings. */
  build?: Record<string, unknown> | string;
  /** Guest kernel identity (QEMU-Wasm: { vmlinux, initramfs } sha256, or a string); part of snapshot bindings. */
  kernel?: Record<string, unknown> | string;
  /**
   * What the engine does beyond the protocol. `lazy-ram`: a guest resumed from a memory snapshot may run before all
   * of its RAM is in (its RAM announced with `lazy`, docs/design/snapshot.md "Lazy RAM restore"). `hold`: its
   * initramfs holds before the data disk for a go line on the agent's port (docs/design/agent-protocol.md).
   */
  features?: string[];
}

/** The boot message PodHost sent the engine (docs/design/host-engine.md), without its assets. */
export interface BootMessage {
  memory: string;
  cpus: number;
  kernelCmdline: string;
  devices: DeviceSpec[];
  incoming?: true;
  tbSize?: number;
  constrained?: true;
}

export type DeviceClass = "console" | "agent" | "net" | "blk" | "9p" | "qmp";

/** A device as requested in `boot`. */
export interface DeviceSpec {
  slot: number;
  class: DeviceClass;
  id: string;
  /** Ring data capacity, each direction. */
  capacity: number;
  name?: string;
  serial?: string;
  sizeBytes?: number;
  readOnly?: boolean;
  /** blk: logical (and physical) block size the guest must use; I/O is aligned to it. */
  blockSize?: number;
  /** blk: large requests may carry guest-RAM segment lists instead of inline data (both sides opt in). */
  indirect?: boolean;
  indirectMin?: number;
  vnet_hdr?: false;
  mac?: string;
  /** 9p: largest 9P message; the mount tag is `id`. */
  msize?: number;
}

/** A device's rings as reported by the engine in `channels`: byte offsets into its memory. */
export interface ChannelInfo {
  slot: number;
  class: DeviceClass;
  id: string;
  toEngine: number;
  fromEngine: number;
  capacity: number;
}

export interface EngineExit {
  reason: "exit" | "error" | "terminated";
  code?: number;
  message?: string;
}

/** The subset of `Worker` the host uses (lets tests run the engine in node worker_threads). */
export interface EngineWorker {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  terminate(): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: { message?: string }) => void) | null;
}

/**
 * Host side of one device: `memory` is the engine's shared wasm memory; the host produces into the
 * ring at `toEngine` and consumes the one at `fromEngine`. Can be posted to another Worker.
 */
export interface DeviceRings {
  memory: SharedArrayBuffer;
  toEngine: number;
  fromEngine: number;
}

export interface NetAttachment {
  mac?: string;
  attach(rings: DeviceRings): void | Promise<void>;
  /** Called once the engine is gone. */
  detach?(): void | Promise<void>;
}

export interface BlockAttachment {
  serial: string;
  sizeBytes: number;
  readOnly?: boolean;
  /** Default 4096: the FS Worker's BlkServer only accepts block-aligned requests. */
  blockSize?: number;
  /** The server accepts indirect requests (docs/design/blk-indirect.md). */
  indirect?: boolean;
  indirectMin?: number;
  attach(rings: DeviceRings): void | Promise<void>;
  detach?(): void | Promise<void>;
}

/** A 9P share (virtio-9p, PDUs passed through the ring); mount tag = `id`. */
export interface ShareAttachment {
  id: string;
  msize: number;
  /** Where the guest mounts it (the host asks the agent once it answers). */
  mountPoint?: string;
  /**
   * Subdirectories (relative to `mountPoint`) the guest keeps on its data disk instead, bind
   * mounted over the share (e.g. node_modules: many small files the page does not need).
   */
  localPaths?: string[];
  /** A host share (`$HOME`, `/tmp` of host processes): mounted only for `hostExec` (`EngineOptions.hostShares`). */
  host?: boolean;
  /** The read-only trees' share (`webpod-trees`): no mountPoint, the host-exec controller mounts it once it has a tree. */
  trees?: boolean;
  attach(rings: DeviceRings): void | Promise<void>;
  detach?(): void | Promise<void>;
}

export interface PodHostOptions {
  manifestUrl: string;
  /** The boot's timeline so far (its start and marks): this engine's marks go on it (a pod's devices stage, an earlier engine's). */
  timeline?: { t0: number; events: BootEvent[] };
  memoryBytes: number;
  cpus: number;
  /** Appended to the manifest's default command line. */
  cmdline?: string;
  /** The whole kernel command line instead (a boot snapshot's), replacing default + cmdline. */
  kernelCmdline?: string;
  net?: NetAttachment;
  blocks?: BlockAttachment[];
  shares?: ShareAttachment[];
  /** Defaults to `new Worker(url, { type })`. */
  createWorker?: (url: string, type: "classic" | "module") => EngineWorker;
  /** Defaults to `fetch`. */
  loadManifest?: (url: string) => Promise<EngineManifest>;
  /** Engine log lines (QEMU stderr, ...). */
  onLog?: (level: string, text: string) => void;
  /**
   * Milliseconds to wait for the engine's `channels` (visible time: a hidden page pauses it). Default 60000. For an
   * engine that reports the download of its assets (`progress`) they count from its end.
   */
  bootTimeoutMs?: number;
  /**
   * Milliseconds the engine's download (its wasm and guest package, which it reports as `progress`) may go without
   * progress (visible time): then the boot fails, saying how far it got. Default 30000.
   */
  downloadStallMs?: number;
  /**
   * Other downloads of the boot on the same network (the FS Worker's: a boot snapshot's import): the deadline for the
   * engine's channels waits on past its end while they make progress (downloadStallMs).
   */
  downloads?: { onDownload(listener: () => void): () => void };
  /** The engine's download made progress (`progress`): other downloads of the boot that wait behind it go on waiting. */
  onDownload?: () => void;
  /** Start paused, waiting for an incoming migration (memory snapshot restore). */
  incoming?: boolean;
  /** @internal START_STALL_MS (tests). */
  startStallMs?: number;
  /** TCG translation buffer in MiB (QEMU-Wasm: committed whole, part of the engine's memory). Engine default when unset. */
  tbSize?: number;
  /**
   * A phone or tablet (the SDK's constrainedDevice()): the engine keeps a smaller JIT cache. An
   * engine Worker cannot tell an iPad asking for desktop pages from a Mac (no maxTouchPoints).
   */
  constrained?: boolean;
  /** An engine Worker started ahead with `PodHost.prepare` (its manifest replaces manifestUrl's). */
  prepared?: PreparedEngine;
  /**
   * Where the console/agent/qmp rings are pumped: "worker" (default where Workers exist) keeps the
   * guest's I/O at full speed while the page is hidden (main-thread timers drop to ~1 Hz); "main"
   * pumps on the calling thread.
   */
  pumps?: "worker" | "main";
  /** Defaults to `new Worker(new URL("./pump-worker.js", import.meta.url), { type: "module" })`. */
  createPumpWorker?: () => PumpWorker;
  /**
   * @internal Work on the device Workers that has to finish before their devices attach or detach
   * (a boot snapshot's data disk restore, which the FS Worker refuses once attached): the engine
   * starts meanwhile. Its failure ends the start, at once if the engine has not reported its
   * channels yet.
   */
  beforeAttach?: Promise<void>;
}

/** Guest RAM inside the engine's memory (in place; x-ignore-shared snapshots). */
export interface RamBlock {
  id: string;
  offset: number;
  size: number;
  /** Where its lazy restore state is in the engine's memory (engines with `lazy-ram`). */
  lazy?: number;
}

const CAPACITY: Record<DeviceClass, number> = {
  net: 1 << 20,
  blk: 1 << 20,
  console: 64 << 10,
  agent: 64 << 10,
  qmp: 64 << 10,
  // A 1 MiB msize needs messages up to 1 MiB: capacity / 2 - 4 must hold them.
  "9p": 4 << 20,
};

type EngineMsg =
  | { type: "channels"; memory: SharedArrayBuffer; devices: ChannelInfo[]; skipped?: number[]; ram?: RamBlock[] }
  | { type: "fs-result"; id: number; data?: Uint8Array; error?: string }
  | { type: "ram"; ram: RamBlock[] }
  | { type: "started" }
  | { type: "prepared" }
  | { type: "progress"; loaded: number; total: number; done: boolean }
  | { type: "phase"; name: string }
  | { type: "stats"; offset: number }
  | { type: "exit"; code?: number }
  | { type: "error"; message?: string }
  | { type: "log"; level?: string; text?: string };

/** A boot milestone: milliseconds since `PodHost.start` was called. */
export interface BootEvent {
  at: number;
  event: string;
}

const now = () => (typeof performance === "object" ? performance.now() : Date.now());

/** Where a boot got to, for its errors: " (its last step: downloaded, at 3.2 s)", "" before any. */
export function lastStep(timeline: readonly BootEvent[]): string {
  const e = timeline[timeline.length - 1];
  return e ? ` (its last step: ${e.event}, at ${(e.at / 1000).toFixed(1)} s)` : "";
}

/**
 * The boot's deadline: bootMs of visible time until the engine's channels, from the boot message, or for an
 * engine that reports the download of its assets from its end. A first boot on a slow network spent more than the
 * deadline downloading them (29 MB at 0.45 MB/s) and failed as if the engine were broken; and the next one too, the
 * download cut short having left nothing in the HTTP cache. While it downloads, the boot fails only when the download
 * makes no progress for stallMs, saying so. `step`: where the boot got to, for the deadline's error.
 */
function bootClock(bootMs: number, stallMs: number, step: () => string, downloads?: PodHostOptions["downloads"]) {
  let reject!: (e: Error) => void;
  const promise = new Promise<never>((_, r) => (reject = r));
  promise.catch(() => {});
  let stop: (() => void) | null = null;
  let armed = false;
  let downloading = false;
  let last = { loaded: 0, total: 0, done: false };
  const mb = (n: number) => (n / 1e6).toFixed(1);
  const deadline = () => {
    stop?.();
    const fail = (hidden: number, busy: number) => reject(new WebPodError("ENGINE_UNAVAILABLE", `engine did not report its channels${step()}${hiddenNote(hidden, busy)}`));
    if (!downloads) {
      stop = visibleTimeout(bootMs, fail);
      return;
    }
    // Sharing the network with them, the engine's scripts can wait behind them (a 2 Mbit/s link took the boot past
    // its deadline, and the pod booted cold after the whole boot snapshot was downloaded).
    const watch = progressTimeout(bootMs, stallMs, fail);
    const unsubscribe = downloads.onDownload(watch.progress);
    stop = () => {
      watch.cancel();
      unsubscribe();
    };
  };
  const stall = () => {
    stop?.();
    const got = last.total ? `${mb(last.loaded)} / ${mb(last.total)} MB` : `${mb(last.loaded)} MB`;
    stop = visibleTimeout(stallMs, (hidden, busy) => reject(new WebPodError("ENGINE_UNAVAILABLE", `downloading the engine (${got}) made no progress for ${Math.round(stallMs / 1000)} s${hiddenNote(hidden, busy)}`)));
  };
  return {
    promise,
    /** The boot message is out: the deadline runs, or the download's watch while it is under way. */
    arm() {
      armed = true;
      if (downloading && !last.done) stall();
      else deadline();
    },
    progress(p: { loaded: number; total: number; done: boolean }) {
      downloading = true;
      last = p;
      if (armed) (p.done ? deadline : stall)();
    },
    cancel() {
      stop?.();
      stop = null;
    },
  };
}

/** PodHost.stop() waits at most this long for the devices to detach after the engine stopped. */
const DETACH_TIMEOUT_MS = 5000;

/**
 * An incoming boot whose engine is ready (`prepared`) and reports no channels for this long (visible time) is started
 * again in a fresh Worker (START_RESTARTS times at most, each fresh one watched from its start): in Firefox driven over
 * WebDriver BiDi (its Remote Agent attached: Puppeteer, Playwright's moz-firefox) up to one such start in two stops in
 * the engine's runtime start or QEMU's machine init, a Worker's new Worker() blocking there, and a fresh engine started
 * then comes up.
 */
const START_STALL_MS = 8000;
/**
 * How many times one boot starts its engine again (START_STALL_MS, COLD_START_STALL_MS). With one, two stuck starts in a
 * row (about one boot in 16 at one stuck start in four) waited out the boot's timeout and cold booted (a minute more).
 */
const START_RESTARTS = 3;
/**
 * A cold boot's, from the end of its engine's downloads (its runtime starts after them: an engine prepared at once
 * stops before `prepared`, its last step `downloaded`). Longer: the wasm may still be compiling then, and the runtime
 * makes its thread pool after it.
 */
const COLD_START_STALL_MS = 15000;

/** Starts an engine Worker and attaches the host ends of its device rings (docs/design/host-engine.md). */
export class PodHost {
  /** Boot milestones (manifest, worker, channels, started, attached; the backend adds console and agent events). */
  readonly timeline: BootEvent[];
  readonly #t0: number;
  #onLog: ((level: string, text: string) => void) | undefined;
  readonly manifest: EngineManifest;
  #boot!: BootMessage;
  #assets: Record<string, string> = {};
  /** Where the engine's statistics are in `memory` (QEMU-Wasm: src/include/qemu/webpod-stats.h). */
  #statsOffset: number | undefined;
  /** The devices detached once the engine exited (the FS Worker stopped: flushed). */
  #detached: Promise<void> = Promise.resolve();
  readonly devices: (DeviceSpec & ChannelInfo)[];
  #memory: SharedArrayBuffer;
  /** Guest agent byte stream (org.webpod.agent). */
  readonly agent: ByteChannel;
  /** Guest console byte stream. */
  readonly console: ByteChannel;
  /** QMP monitor, when the engine provides one. */
  readonly qmp: QmpClient | null;
  /** Guest RAM blocks in `memory` (empty until the engine announces them, possibly after channels). */
  readonly ram: RamBlock[];
  /** Resolves once guest RAM has been announced. */
  readonly ramReady: Promise<RamBlock[]>;
  #ramAnnounced!: (ram: RamBlock[]) => void;
  /** Resolves when the engine reports the guest running. */
  readonly started: Promise<void>;
  /** Resolves when the engine stops, for whatever reason. */
  readonly exited: Promise<EngineExit>;
  readonly #worker: EngineWorker;
  readonly #finish: (e: EngineExit) => void;
  readonly #fsWaiters = new Map<number, { resolve: (d: Uint8Array | undefined) => void; reject: (e: unknown) => void }>();
  #nextFsId = 1;
  #stopped = false;

  // (The engine's memory is not an argument: the closures made here keep this scope, and JavaScriptCore keeps its
  // arguments with it, as long as the host lives. `start` sets #memory and opens the channels outside it.)
  private constructor(
    t0: number,
    timeline: BootEvent[],
    manifest: EngineManifest,
    worker: EngineWorker,
    devices: (DeviceSpec & ChannelInfo)[],
    started: Promise<void>,
    exited: Promise<EngineExit>,
    finish: (e: EngineExit) => void,
    ram: RamBlock[],
    pumps: PumpChannels | null,
    channels: { agent: RingByteChannel; console: RingByteChannel; qmp: RingByteChannel | null },
  ) {
    this.ram = [...ram];
    this.ramReady = new Promise((r) => (this.#ramAnnounced = r));
    if (ram.length > 0) this.#ramAnnounced(this.ram);
    this.#t0 = t0;
    this.timeline = timeline;
    this.manifest = manifest;
    this.#worker = worker;
    this.#memory = noMemory();
    this.devices = devices;
    this.started = started;
    this.exited = exited;
    this.agent = channels.agent;
    this.console = channels.console;
    this.qmp = channels.qmp ? new QmpClient(channels.qmp) : null;
    const all = [channels.agent, channels.console, ...(channels.qmp ? [channels.qmp] : [])];
    this.#finish = (e) => {
      if (this.#stopped) return;
      this.#stopped = true;
      finish(e);
    };
    void exited.then(() => {
      this.#stopped = true;
      for (const c of all) c.close();
      pumps?.terminate();
      this.#memory = noMemory();
    });
  }

  /**
   * The engine's memory: its rings, the guest's RAM. Empty once the engine has exited, so that a host something still
   * refers to no longer holds it (a page that boots pod after pod ran out of memory on iOS at its third).
   */
  get memory(): SharedArrayBuffer {
    return this.#memory;
  }

  /** Reads, writes or removes a file in the engine's own (emscripten) file system: snapshot device state. */
  engineFs(op: "read" | "write" | "unlink", path: string, data?: Uint8Array): Promise<Uint8Array | undefined> {
    if (this.#stopped) return Promise.reject(new WebPodError("DISPOSED", "engine stopped"));
    const id = this.#nextFsId++;
    return new Promise((resolve, reject) => {
      const cancel = visibleTimeout(30000, (hidden, busy) => {
        this.#fsWaiters.delete(id);
        reject(new WebPodError("EIO", `engine fs ${op} ${path}: no answer${hiddenNote(hidden, busy)}`));
      });
      this.#fsWaiters.set(id, {
        resolve: (d) => (cancel(), resolve(d)),
        reject: (e) => (cancel(), reject(e)),
      });
      const copy = data?.slice();
      this.#worker.postMessage({ type: "fs", id, op, path, data: copy }, copy ? [copy.buffer] : []);
    });
  }

  /** @internal */
  _fsResult(msg: { id: number; data?: Uint8Array; error?: string }): void {
    const w = this.#fsWaiters.get(msg.id);
    this.#fsWaiters.delete(msg.id);
    if (msg.error) w?.reject(new WebPodError("EIO", `engine fs: ${msg.error}`));
    else w?.resolve(msg.data ? new Uint8Array(msg.data) : undefined);
  }

  /** The boot message sent to the engine (without assets): memory snapshot bindings are computed from it. */
  get boot(): BootMessage {
    return this.#boot;
  }

  /** The engine's QEMU arguments for this boot, from its `qemuArgs` module (`buildArgs(boot).args`). */
  async engineArgs(): Promise<string[]> {
    const url = this.#assets.qemuArgs;
    if (!url) throw new WebPodError("UNSUPPORTED", "engine manifest has no qemuArgs: memory snapshots are bound to the engine's arguments");
    const mod = (await import(/* @vite-ignore */ url)) as { buildArgs?: (boot: BootMessage) => { args: string[] } };
    if (typeof mod.buildArgs !== "function") throw new WebPodError("UNSUPPORTED", `${url} does not export buildArgs`);
    return mod.buildArgs(this.#boot).args;
  }

  /**
   * 9P requests the engine's 9p device has taken from the guest and not answered yet (stats v4),
   * undefined when the engine does not say. A memory snapshot waits for none.
   */
  p9Inflight(): number | undefined {
    if (this.#statsOffset === undefined || this.#stopped) return undefined;
    const v = new DataView(this.memory, this.#statsOffset, 144);
    return v.getUint32(12, true) >= 4 ? v.getUint32(136, true) : undefined;
  }

  /** Records a boot milestone. */
  mark(event: string): void {
    this.timeline.push({ at: Math.round(now() - this.#t0), event });
    this.#onLog?.("debug", `boot: ${event}`);
  }

  rings(slot: number): DeviceRings {
    const d = this.devices.find((x) => x.slot === slot);
    if (!d) throw new WebPodError("EINVAL", `no device in slot ${slot}`);
    return { memory: this.memory, toEngine: d.toEngine, fromEngine: d.fromEngine };
  }

  /**
   * Starts an engine Worker ahead of boot: engines that support `{ type: "prepare" }` compile and
   * instantiate the engine, load the guest package and start their threads, so
   * `start({ prepared })` only runs QEMU's main. Others just boot once started. Size it like the
   * pod (`memoryBytes`, `tbSize`); a larger boot grows the engine's memory.
   */
  static async prepare(options: PrepareOptions): Promise<PreparedEngine> {
    if (typeof SharedArrayBuffer !== "function") throw notIsolated();
    const manifest = normalizeManifest(await (options.loadManifest ?? defaultLoadManifest)(options.manifestUrl));
    const base = new URL(options.manifestUrl, globalThis.location?.href);
    const assets = resolveAssets(manifest, base);
    const worker = (options.createWorker ?? defaultCreateWorker)(new URL(manifest.worker, base).href, manifest.workerType ?? "classic");
    const prepared = new PreparedEngine(manifest, assets, worker);
    worker.postMessage({ type: "prepare", assets, memory: memoryArg(options.memoryBytes), ...(options.tbSize ? { tbSize: options.tbSize } : {}), ...(options.guest ? { guest: options.guest } : {}) });
    return prepared;
  }

  static async start(options: PodHostOptions): Promise<PodHost> {
    if (typeof SharedArrayBuffer !== "function") throw notIsolated();
    const t0 = options.timeline?.t0 ?? now();
    const timeline: BootEvent[] = options.timeline?.events ?? [];
    const mark = (event: string) => {
      timeline.push({ at: Math.round(now() - t0), event });
      options.onLog?.("debug", `boot: ${event}`);
    };
    const prepared = options.prepared?.take();
    let manifest: EngineManifest;
    try {
      manifest = prepared?.manifest ?? normalizeManifest(await (options.loadManifest ?? defaultLoadManifest)(options.manifestUrl));
      mark("manifest");
      checkManifest(manifest, options);
    } catch (e) {
      if (prepared) endWorker(prepared.worker);
      throw e;
    }

    const specs: DeviceSpec[] = [];
    const add = (cls: DeviceClass, extra: Partial<DeviceSpec> = {}) => {
      const spec = { slot: specs.length, class: cls, id: `${cls}${specs.filter((s) => s.class === cls).length}`, capacity: CAPACITY[cls], ...extra };
      specs.push(spec);
      return spec;
    };
    add("console");
    add("agent", { name: "org.webpod.agent" });
    add("qmp");
    const attach: [DeviceSpec, NetAttachment | BlockAttachment | ShareAttachment][] = [];
    for (const b of options.blocks ?? []) {
      const indirect = b.indirect ? { indirect: true as const, ...(b.indirectMin !== undefined ? { indirectMin: b.indirectMin } : {}) } : {};
      attach.push([add("blk", { serial: b.serial, sizeBytes: b.sizeBytes, readOnly: b.readOnly ?? false, blockSize: b.blockSize ?? 4096, ...indirect }), b]);
    }
    for (const s of options.shares ?? []) {
      const capacity = Math.max(CAPACITY["9p"], 2 ** Math.ceil(Math.log2(2 * (s.msize + 4))));
      attach.push([add("9p", { id: s.id, msize: s.msize, capacity }), s]);
    }
    if (options.net) {
      attach.push([add("net", { vnet_hdr: false, mac: options.net.mac ?? "52:54:00:12:34:56" }), options.net]);
    }
    const detachAll = async () => {
      await options.beforeAttach?.catch(() => {});
      return Promise.allSettled(attach.map(([, a]) => a.detach?.()));
    };

    const base = new URL(options.manifestUrl, globalThis.location?.href);
    const assets = prepared?.assets ?? resolveAssets(manifest, base);
    const newWorker = () => (options.createWorker ?? defaultCreateWorker)(new URL(manifest.worker, base).href, manifest.workerType ?? "classic");
    let worker = prepared?.worker ?? newWorker();
    mark("worker");
    // The rings' pump Worker, made with the engine's: its script, loaded at a Worker's priority, waited behind a boot
    // snapshot's import on a slow network (2 Mbit/s: QMP's greeting came two minutes after the engine's channels).
    const usePumpWorker = (options.pumps ?? (typeof Worker === "function" || options.createPumpWorker ? "worker" : "main")) === "worker";
    const pumps = usePumpWorker ? new PumpChannels((options.createPumpWorker ?? defaultPumpWorker)()) : null;

    let statsOffset: number | undefined;
    let finish!: (e: EngineExit) => void;
    const exited = new Promise<EngineExit>((r) => (finish = r));
    let markStarted!: () => void;
    const started = new Promise<void>((r) => (markStarted = r));
    const clock = bootClock(options.bootTimeoutMs ?? 60000, options.downloadStallMs ?? 30000, () => lastStep(timeline), options.downloads);
    // (START_STALL_MS: from the boot message on, once the engine is ready; COLD_START_STALL_MS: once its downloads are
    // done, an engine that reports none counting as done)
    let ready = false;
    let downloaded = true;
    let booted = false;
    let gotChannels = false;
    let restarts = 0;
    let stopStallWatch: (() => void) | null = null;
    const unwatch = () => {
      stopStallWatch?.();
      stopStallWatch = null;
    };
    let onMessage!: (event: { data: unknown }) => void;
    let onError!: (event: { message?: string }) => void;
    const watchStart = () => {
      // A cold boot's engine prepared with the ROMs only fetches its guest package after the boot message: the watch
      // stops while it downloads, and starts over once it is in.
      if (!(options.incoming ? ready : downloaded) || !booted || gotChannels || restarts >= START_RESTARTS) return unwatch();
      if (stopStallWatch) return;
      const ms = options.startStallMs ?? (options.incoming ? START_STALL_MS : COLD_START_STALL_MS);
      stopStallWatch = visibleTimeout(ms, () => {
        restarts++;
        stopStallWatch = null;
        options.onLog?.("warn", `the engine reported no channels ${ms / 1000} s after it was ${options.incoming ? "ready" : "downloaded"}${lastStep(timeline)}: starting a fresh one`);
        mark("engine started again");
        endWorker(worker);
        worker = newWorker();
        worker.onmessage = onMessage;
        worker.onerror = onError;
        worker.postMessage({ type: "boot", ...boot, assets });
        // (the fresh one watched from now on: it may stop before it is prepared, too)
        watchStart();
      });
    };
    const channels = new Promise<Extract<EngineMsg, { type: "channels" }>>((resolve, reject) => {
      const fail = (exit: EngineExit) => {
        reject(new WebPodError("ENGINE_UNAVAILABLE", `engine stopped during boot: ${exit.message ?? `exit code ${exit.code}`}`));
        finish(exit);
      };
      onMessage = ({ data }) => {
        const msg = data as EngineMsg;
        switch (msg.type) {
          case "channels":
            gotChannels = true;
            unwatch();
            mark("channels");
            return resolve(msg);
          case "started":
            mark("started");
            return markStarted();
          case "prepared":
            ready = true;
            watchStart();
            return mark("prepared");
          case "phase":
            return mark(`engine ${msg.name}`);
          case "progress":
            if (msg.done) mark("downloaded");
            options.onDownload?.();
            downloaded = msg.done === true;
            watchStart();
            return clock.progress(msg);
          case "stats":
            statsOffset = msg.offset;
            return;
          case "log":
            return options.onLog?.(msg.level ?? "info", msg.text ?? "");
          case "exit":
            return fail({ reason: "exit", code: msg.code });
          case "error":
            return fail({ reason: "error", message: msg.message ?? "engine error" });
        }
      };
      onError = (e) => fail({ reason: "error", message: e.message ?? "engine worker error" });
      worker.onmessage = onMessage;
      worker.onerror = onError;
    });
    // What a prepared engine said before this host took it over (prepared, logs, a failure).
    for (const e of prepared?.events ?? []) {
      if ("message" in e) worker.onmessage?.(e.message);
      else worker.onerror?.(e.error);
    }

    const boot: BootMessage = {
      memory: memoryArg(options.memoryBytes),
      cpus: options.cpus,
      kernelCmdline: options.kernelCmdline ?? [manifest.defaultCmdline, options.cmdline].filter(Boolean).join(" "),
      devices: specs,
      ...(options.incoming ? { incoming: true as const } : {}),
      ...(options.tbSize ? { tbSize: options.tbSize } : {}),
      ...(options.constrained ? { constrained: true as const } : {}),
    };
    worker.postMessage({ type: "boot", ...boot, assets });
    booted = true;
    watchStart();
    clock.arm();
    let ch: Extract<EngineMsg, { type: "channels" }>;
    try {
      ch = await Promise.race([channels, clock.promise, ...(options.beforeAttach ? [options.beforeAttach.then(() => new Promise<never>(() => {}))] : [])]);
    } catch (e) {
      endWorker(worker);
      pumps?.terminate();
      finish({ reason: "terminated" });
      await detachAll();
      throw e;
    } finally {
      clock.cancel();
      unwatch();
    }

    // Devices the engine cannot provide yet are reported in `skipped`: their Workers are released.
    const skipped = new Set(ch.skipped ?? []);
    for (const spec of specs) {
      if (skipped.has(spec.slot)) options.onLog?.("warn", `engine skipped ${spec.class} device ${spec.id} (slot ${spec.slot})`);
    }
    const devices: (DeviceSpec & ChannelInfo)[] = [];
    try {
      for (const spec of specs) {
        if (skipped.has(spec.slot)) continue;
        const info = ch.devices.find((d) => d.slot === spec.slot && d.class === spec.class);
        if (!info) throw new WebPodError("ENGINE_UNAVAILABLE", `engine did not provide ${spec.class} slot ${spec.slot}`);
        devices.push({ ...spec, ...info });
      }
      if (!devices.some((d) => d.class === "agent") || !devices.some((d) => d.class === "console")) {
        throw new WebPodError("ENGINE_UNAVAILABLE", "engine provided no console or agent channel");
      }
    } catch (e) {
      endWorker(worker);
      pumps?.terminate();
      finish({ reason: "terminated" });
      await detachAll();
      throw e;
    }
    const attached = attach.filter(([spec]) => !skipped.has(spec.slot));
    const host = new PodHost(t0, timeline, manifest, worker, devices, started, exited, finish, ch.ram ?? [], pumps, openChannels(pumps, ch.memory, devices));
    host.#memory = ch.memory;
    host.#onLog = options.onLog;
    host.#statsOffset = statsOffset;
    host.#boot = boot;
    host.#assets = assets;
    host.#detached = exited.then(detachAll).then(() => {});
    // Later messages (exit after boot) only end the host.
    worker.onmessage = ({ data }) => {
      const msg = data as EngineMsg;
      if (msg.type === "started") {
        host.mark("started");
        markStarted();
      }
      else if (msg.type === "log") options.onLog?.(msg.level ?? "info", msg.text ?? "");
      else if (msg.type === "stats") host.#statsOffset = msg.offset;
      else if (msg.type === "fs-result") host._fsResult(msg);
      else if (msg.type === "ram") {
        host.ram.splice(0, host.ram.length, ...msg.ram);
        host.mark("ram");
        host.#ramAnnounced(host.ram);
      }
      else if (msg.type === "exit") host.#finish({ reason: "exit", code: msg.code });
      else if (msg.type === "error") host.#finish({ reason: "error", message: msg.message });
    };
    worker.onerror = (e) => host.#finish({ reason: "error", message: e.message ?? "engine worker error" });
    try {
      if (options.beforeAttach) {
        await options.beforeAttach;
        if (host.#stopped) {
          const exit = await exited;
          throw new WebPodError("ENGINE_UNAVAILABLE", `engine stopped during boot: ${exit.message ?? `exit code ${exit.code}`}`);
        }
      }
      await Promise.all(attached.map(([spec, a]) => a.attach(host.rings(spec.slot))));
      for (const [spec, a] of attach) if (skipped.has(spec.slot)) await a.detach?.();
      host.mark("attached");
    } catch (e) {
      host.terminate();
      throw e;
    }
    return host;
  }

  /**
   * Asks the engine to stop; terminates the Worker if it has not exited after `timeoutMs`. Resolves
   * once the devices are detached too: the FS Worker has flushed the disks and the workspace (or
   * its grace period ran out: DeviceWorker.stop, 2 s), so the page may close right after; at most
   * DETACH_TIMEOUT_MS for all of them.
   */
  async stop(timeoutMs = 2000): Promise<EngineExit> {
    if (!this.#stopped) {
      this.#worker.postMessage({ type: "stop" });
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([this.exited, new Promise<void>((r) => (timer = setTimeout(r, timeoutMs)))]);
      clearTimeout(timer);
    }
    this.terminate();
    // Bounded: device Workers stop within their own grace (2 s), custom devices may not.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.#detached, new Promise<void>((r) => (timer = setTimeout(r, DETACH_TIMEOUT_MS)))]);
    clearTimeout(timer);
    return this.exited;
  }

  /** Hard stop: the engine Worker (and its pthread Workers) is terminated. */
  terminate(): void {
    endWorker(this.#worker);
    this.#finish({ reason: "terminated" });
  }

  /** Ends the engine with an error: what the guest cannot go on without failed (`exited` says why). */
  fail(message: string): void {
    this.#finish({ reason: "error", message });
    this.terminate();
  }
}

type PreparedEvent = { message: { data: unknown } } | { error: { message?: string } };

export interface PrepareOptions {
  manifestUrl: string;
  memoryBytes: number;
  tbSize?: number;
  /**
   * "later": the boot may resume a snapshot (its message says whether: `incoming`), so an engine that can leave the
   * guest package to it does (QEMU-Wasm: an incoming boot needs only its ROMs; any other one fetches the package then).
   */
  guest?: "later";
  createWorker?: (url: string, type: "classic" | "module") => EngineWorker;
  loadManifest?: (url: string) => Promise<EngineManifest>;
}

/**
 * An engine Worker started by `PodHost.prepare`, waiting for `PodHost.start({ prepared })`. It is
 * used by one start; `terminate()` releases one that will not be.
 */
export class PreparedEngine {
  readonly manifest: EngineManifest;
  /** Resolves once the engine reports `prepared`; never for engines without prepare. */
  readonly ready: Promise<void>;
  readonly #assets: Record<string, string>;
  readonly #worker: EngineWorker;
  readonly #events: PreparedEvent[] = [];
  #taken = false;

  constructor(manifest: EngineManifest, assets: Record<string, string>, worker: EngineWorker) {
    this.manifest = manifest;
    this.#assets = assets;
    this.#worker = worker;
    let resolve!: () => void;
    let reject!: (e: Error) => void;
    this.ready = new Promise<void>((res, rej) => ((resolve = res), (reject = rej)));
    this.ready.catch(() => {});
    worker.onmessage = (e) => {
      this.#events.push({ message: e });
      const msg = e.data as EngineMsg;
      if (msg?.type === "prepared") resolve();
      else if (msg?.type === "error") reject(new WebPodError("ENGINE_UNAVAILABLE", msg.message ?? "engine error"));
    };
    worker.onerror = (e) => {
      this.#events.push({ error: e });
      reject(new WebPodError("ENGINE_UNAVAILABLE", e.message ?? "engine worker error"));
    };
  }

  /**
   * @internal The Worker for the one PodHost.start that boots it, and what it posted so far
   * (recorded until that host installs its own handlers, which then replays them).
   */
  take(): { manifest: EngineManifest; assets: Record<string, string>; worker: EngineWorker; events: readonly PreparedEvent[] } {
    if (this.#taken) throw new WebPodError("EINVAL", "this prepared engine was already used");
    this.#taken = true;
    return { manifest: this.manifest, assets: this.#assets, worker: this.#worker, events: this.#events };
  }

  /** Stops the Worker unless a PodHost took it over. */
  terminate(): void {
    if (this.#taken) return;
    this.#taken = true;
    endWorker(this.#worker);
  }
}

/**
 * Terminates an engine Worker and drops its handlers: WebKit kept a terminated Worker, with its handlers and what they
 * refer to (the host, the engine's memory), as long as the page lived (iOS 26).
 */
function endWorker(worker: EngineWorker): void {
  worker.terminate();
  worker.onmessage = null;
  worker.onerror = null;
}

/** A pod's channels (agent, console, QMP when there is one) over their rings in `memory`: through the pump Worker, or on this thread. */
function openChannels(pumps: PumpChannels | null, memory: SharedArrayBuffer, devices: (DeviceSpec & ChannelInfo)[]) {
  const open = (cls: DeviceClass): RingByteChannel | null => {
    const d = devices.find((x) => x.class === cls);
    if (!d) return null;
    return pumps
      ? pumps.open(`${d.slot}`, memory, d.toEngine, d.fromEngine)
      : ringByteChannel({ buffer: memory, byteOffset: d.toEngine }, { buffer: memory, byteOffset: d.fromEngine });
  };
  return { agent: open("agent")!, console: open("console")!, qmp: open("qmp") };
}

let emptyMemory: SharedArrayBuffer | undefined;
/** `PodHost.memory` once its engine has exited (made on first use: a page without cross-origin isolation has no SharedArrayBuffer). */
const noMemory = () => (emptyMemory ??= new SharedArrayBuffer(0));

function checkManifest(manifest: EngineManifest, options: { cpus: number; memoryBytes: number }): void {
  if (manifest.abi !== 1) throw new WebPodError("UNSUPPORTED", `engine ABI ${manifest.abi}, host speaks 1`);
  const maxCpus = manifest.threads ? (manifest.maxCpus ?? 8) : 1;
  if (options.cpus > maxCpus) throw new WebPodError("UNSUPPORTED", `engine ${manifest.engine} supports at most ${maxCpus} vCPUs`);
  if (manifest.maxMemoryBytes !== undefined && options.memoryBytes > manifest.maxMemoryBytes) {
    throw new WebPodError("UNSUPPORTED", `engine ${manifest.engine} supports at most ${manifest.maxMemoryBytes} bytes of RAM`);
  }
}

const resolveAssets = (manifest: EngineManifest, base: URL): Record<string, string> =>
  Object.fromEntries(Object.entries(manifest.assets ?? {}).map(([k, v]) => [k, new URL(v, base).href]));

/** QEMU's -m argument. */
const memoryArg = (bytes: number) => `${Math.floor(bytes / (1 << 20))}M`;

/**
 * Accepts the host-engine.md manifest, or the flat asset map the QEMU-Wasm build emits
 * (`{ js, wasm, worker, data, dataLoader, dataLoaderModule }`, engine Worker `engine-worker.js` next to it).
 */
function normalizeManifest(m: EngineManifest | Record<string, unknown>): EngineManifest {
  if (typeof (m as EngineManifest).abi === "number") return m as EngineManifest;
  const flat = m as Record<string, unknown>;
  if (typeof flat.js === "string" && typeof flat.wasm === "string") {
    // Only string values are files; objects (build, kernel) describe the build.
    const assets = Object.fromEntries(Object.entries(flat).filter((e): e is [string, string] => typeof e[1] === "string"));
    const object = (v: unknown) => (v && typeof v === "object" ? (v as Record<string, unknown>) : undefined);
    return {
      abi: 1,
      engine: "qemu-wasm",
      arch: "x86_64",
      worker: "engine-worker.js",
      workerType: "module",
      threads: true,
      assets,
      build: typeof flat.build === "string" ? flat.build : object(flat.build),
      kernel: typeof flat.kernel === "string" ? flat.kernel : object(flat.kernel),
      ...(Array.isArray(flat.features) ? { features: flat.features.filter((f): f is string => typeof f === "string") } : {}),
    };
  }
  throw new WebPodError("ENGINE_UNAVAILABLE", "unrecognised engine manifest");
}

async function defaultLoadManifest(url: string): Promise<EngineManifest> {
  const res = await fetch(url);
  if (!res.ok) throw new WebPodError("ENGINE_UNAVAILABLE", `engine manifest ${url}: HTTP ${res.status}`);
  return (await res.json()) as EngineManifest;
}

function defaultPumpWorker(): PumpWorker {
  return new Worker(new URL("./pump-worker.js", import.meta.url), { type: "module" }) as unknown as PumpWorker;
}

function defaultCreateWorker(url: string, type: "classic" | "module"): EngineWorker {
  return new Worker(url, { type }) as unknown as EngineWorker;
}
