import { type AgentBackend, createAgentBackend } from "../agent/backend.js";
import type { PodBackend, PodConfig, PodFs } from "../types.js";
import type { ByteChannel } from "./channel.js";
import { type BlockAttachment, type BootEvent, type EngineWorker, type EngineExit, type EngineManifest, type NetAttachment, PodHost, type PreparedEngine, type ShareAttachment, lastStep } from "./controller.js";
import type { FsEphemeral, FsWorkerAttachment, NetPortSink, SnapshotInfo } from "./devices.js";
import type { FsEvent } from "../types.js";
import { WebPodError } from "../errors.js";
import { ramBytes, snapshotBinding } from "./binding.js";
import { constrainedDevice } from "../features.js";
import { hiddenNote, visibleDeadline, visibleTimeout } from "../timers.js";
import type { HostIdentity } from "../host-exec/protocol.js";
import { type WorkspaceFs, createWorkspaceFs } from "../fs/workspace.js";
import type { NetworkOptions } from "../net/options.js";

export interface EngineOptions {
  /** URL of the engine build's manifest (docs/design/host-engine.md §2). */
  manifestUrl: string;
  cmdline?: string;
  /** E.g. `netWorker(url)`; when it can take page connections (`openPort`), `backend.net` exposes it. */
  net?: NetAttachment & Partial<NetPortSink> & {
    configure?(network: NetworkOptions, caKey?: string | null): void;
    caCertificate?(): Promise<string>;
    openHostSocket?(id: string, port: MessagePort): void;
    closeHostSocket?(id: string): void;
    hostListen?(id: string, port: number): Promise<number>;
    hostUnlisten?(id: string, port: number): void;
    setHostConnector?(connect: ((port: number) => Promise<number>) | null): void;
    guestInterface?(): import("./devices.js").GuestInterface;
  };
  /** Guest networking options, applied to `net` before it attaches (`Pod.boot({ network })`). */
  network?: NetworkOptions;
  /**
   * The FS Worker: `await fsWorker(url, spec)` (disks and shared workspace), or a function making
   * one — needed for `snapshot` so a failed restore can fall back to a cold boot with a fresh Worker.
   * Given a function, the engine starts while the FS Worker opens its volumes (in Safari about a
   * second on a page's first boot, docs/deploy.md "Storage").
   */
  fs?: FsWorkerAttachment | (() => Promise<FsWorkerAttachment>);
  /**
   * A published boot snapshot (`<image>/boot/`, made by `webpod-build snapshot`): the pod's first
   * boot (the FS Worker reports a data disk never written) imports it while the engine starts and
   * resumes from it instead of booting cold. Memory, vCPUs and the kernel command line left to their defaults come from its
   * boot.json on every boot of the pod, so the machine matches it; the data disk must be at least
   * as large as the snapshot's and the devices (workspace share, NIC) the same. Needs `fs` as a
   * factory; anything that fails boots cold.
   */
  bootSnapshot?: string;
  /**
   * When the pod resumes from `bootSnapshot`: `"first"` (default) on its first boot only, later boots are cold;
   * `"always"` on every boot: the data disk is the snapshot's again each time, which discards what the guest changed
   * in its root file system outside the shares (`apk add`, `npm i -g`, files outside `/workspace`, `$HOME` and
   * `/tmp`). Needs a workspace without `localPaths` (they live on the data disk); with some it boots cold.
   */
  bootSnapshotResume?: "first" | "always";
  /**
   * Resume from this memory snapshot (taken with `pod.backend.snapshotMemory(name)`); the FS
   * Worker must be created with `restore: name` for the matching disks. Falls back to a cold boot
   * unless `snapshotFallback` is false.
   */
  snapshot?: string;
  snapshotFallback?: boolean;
  /**
   * Page-side access to the shared workspace over the FS Worker's port. Defaults to the SDK's
   * `createWorkspaceFs`; mounted at `fs.workspaceMount`, `onPageChanges` is wired to the guest's
   * inotify replay.
   */
  createWorkspaceFs?: (port: MessagePort, options: { onPageChanges: (events: FsEvent[]) => void }) => PodFs;
  /** File systems frozen around a disk snapshot (the ext4 data disk under the overlay). Default ["/data"]. */
  freezePaths?: string[];
  /** Extra block devices (or a function producing them before the engine boots). */
  blocks?: BlockAttachment[] | (() => Promise<BlockAttachment[]>);
  /** Pod CA certificate for TLS interception, installed once the agent is up. */
  caCertificate?: string;
  /** Subtrees served outside the agent, e.g. the OPFS workspace (`null`: by the agent after all). */
  mounts?: Record<string, PodFs | null>;
  createWorker?: (url: string, type: "classic" | "module") => EngineWorker;
  loadManifest?: (url: string) => Promise<EngineManifest>;
  onLog?: (level: string, text: string) => void;
  /** See PodHostOptions.pumps / createPumpWorker. */
  pumps?: "worker" | "main";
  createPumpWorker?: () => import("./channel.js").PumpWorker;
  /** Guest console output from the first byte, e.g. to show boot messages (pod.console still gets everything). */
  onConsole?: (bytes: Uint8Array) => void;
  /**
   * Milliseconds until the engine reports its channels. Default 60000. This and the other boot and
   * command timeouts count visible time only: a hidden page pauses them (browsers throttle hidden
   * pages, Safari freezes them), and their errors say when the page was hidden meanwhile. They count
   * from the end of the engine's download (its wasm and guest package), which has a watch of its own:
   * downloadStallMs.
   */
  engineTimeoutMs?: number;
  /**
   * Milliseconds a download the boot waits for may go without progress before it fails (saying how
   * far it got): the engine's (its wasm and guest package), a boot snapshot's import, the image's
   * chunks a cold boot reads until the agent says hello. On a slow network a download takes as long
   * as it takes. Default 30000.
   */
  downloadStallMs?: number;
  /**
   * TCG translation buffer in MiB. QEMU-Wasm commits it whole (engine memory = RAM + tbSize +
   * 256 MiB); a boot uses about 80 MB of it. Default 256, 128 on phones, tablets and devices with
   * at most 4 GB (`navigator.deviceMemory`).
   */
  tbSize?: number;
  /**
   * Start the engine while the FS Worker opens its volumes: engines with `prepare` compile,
   * instantiate and start their threads meanwhile. Default true.
   */
  prepare?: boolean;
  /** An engine started ahead with `PodHost.prepare` (e.g. on page load), for this boot. */
  prepared?: PreparedEngine | Promise<PreparedEngine>;
  /**
   * Milliseconds from channels to the agent's hello (guest boot). Default 120000. While the FS Worker's downloads
   * make progress (a cold boot reads the image as it goes) it waits on, until they make none for downloadStallMs.
   */
  bootTimeoutMs?: number;
  /**
   * Restarts of the guest agent within a minute that the pod goes on after (`pod.on("agent-restart")`); at one more
   * every call fails with `AGENT_RESTARTED`. Default 3; 0: the first restart ends the pod.
   */
  agentRestarts?: number;
  /**
   * Mount the FS Worker's host shares (`fsAttachment.hostShares`: `$HOME`, `/tmp`) in the guest, for host processes
   * (`Pod.boot` sets it with `hostExec.node`). Default false: their devices are attached, nothing is mounted.
   */
  hostShares?: boolean;
}

export interface EngineBackend extends AgentBackend {
  readonly host: PodHost;
  /**
   * The pod CA's install in the guest (caCertificate, or the net Worker's): its files are there once this resolves (the
   * hash directory once caSettled does); null without one. Host processes' read-only tree takes them.
   */
  readonly caInstalled: Promise<void> | null;
  readonly console: ByteChannel;
  readonly exited: Promise<EngineExit>;
  /** Boot milestones, ms since boot started (also on `host.timeline`). */
  readonly timeline: BootEvent[];
  /** Page -> guest connections (preview, pod.fetch), when the net device supports them. */
  readonly net: NetPortSink | null;
  /** Why storage is not persistent, as reported by the FS Worker (null without one). */
  readonly storage: FsEphemeral | null;
  /** Disk snapshots (null without an FS Worker). */
  readonly snapshots: PodSnapshots | null;
  /**
   * Memory snapshot (guest RAM in place + device state + disks): pauses the guest briefly. Boot
   * with `engine.snapshot = name` to resume from it (sub-second when the chunks are cached).
   */
  snapshotMemory(name: string, meta?: Record<string, unknown>): Promise<SnapshotInfo>;
  /** How this backend booted. */
  readonly bootedFrom: "cold" | "snapshot";
}

/** Disk snapshots of a running Pod: `take` freezes the guest's data file system around it. */
export interface PodSnapshots {
  take(name: string, meta?: Record<string, unknown>): Promise<SnapshotInfo>;
  list(): Promise<SnapshotInfo[]>;
  delete(name: string): Promise<boolean>;
  export(name: string): Promise<File>;
  import(file: Blob, name?: string): Promise<SnapshotInfo>;
}

const STATE_FILE = "/tmp/webpod-snapshot.state";

/**
 * Shared folders are mounted once the agent answers, after a cold boot and after a resume, not by
 * the guest's init: build-time boot snapshots are taken before any 9p attach (upstream virtio-9p
 * blocks migration once attached). A share mounted already (a resumed guest, or an older init
 * that still mounts it) is skipped by the agent or reported busy. Pod.boot resolves after this,
 * so nothing sees the mount point before. A failed mount leaves the guest without it (warned).
 */
async function mountShares(agent: AgentBackend, shares: ShareAttachment[], host: PodHost, onLog: ((level: string, text: string) => void) | undefined, resumed: boolean, resumedHost: boolean): Promise<void> {
  for (const s of shares) {
    if (!s.mountPoint) continue;
    // A guest resumed from a memory snapshot without its 9P session (taken before the FS Worker
    // saved sessions) may still have the share mounted on the snapshot's session, whose fids this
    // FS Worker does not know: detach that mount and mount it again; handles opened in it are lost.
    // Host shares never come back with their sessions (webpod-tmp is in memory).
    if ((s.host ? resumedHost : resumed) && (await detachMount(agent, s.mountPoint))) {
      host.mark(`${s.mountPoint} remounted`);
      onLog?.("warn", `workspace remounted, open handles invalidated (${s.mountPoint})`);
    }
    try {
      await agent.mount(s.id, s.mountPoint, "9p", `trans=virtio,version=9p2000.L,msize=${s.msize},cache=none,access=client,posixacl`);
      host.mark(`mounted ${s.mountPoint}`);
    } catch (e) {
      // The virtio channel of a mounted tag is busy: an older agent that did not check.
      if ((e as WebPodError).code === "EBUSY") host.mark(`mounted ${s.mountPoint} (already)`);
      else {
        onLog?.("warn", `mount ${s.id} on ${s.mountPoint}: ${(e as Error).message}`);
        continue;
      }
    }
    if (s.localPaths?.length) {
      const r = await bindLocalPaths(agent, s.mountPoint, s.localPaths);
      if (r) onLog?.("warn", `local paths of ${s.mountPoint}: ${r}`);
      else host.mark(`local paths of ${s.mountPoint}`);
    }
  }
}

/**
 * Keeps `paths` (relative to the share's mount point) on the guest's data disk: each is a
 * directory under /data/.webpod/local<mountPoint>/, owned like the mount point, bind mounted over
 * <mountPoint>/<path> (unless already: a resumed guest keeps its mounts). The FS Worker hides the
 * mount points from the page. Agents with `mount-bind` do it themselves, one Mount each; older
 * ones run a script as root with the initramfs' busybox (half a second in a cold guest). Returns
 * the error on failure.
 */
async function bindLocalPaths(agent: AgentBackend, mountPoint: string, paths: string[]): Promise<string> {
  if (/(^|\s)mount-bind(\s|$)/.test(agent.agent)) {
    for (const p of paths) {
      const target = `${mountPoint}/${p}`.replace(/\/+/g, "/");
      try {
        await agent.mount(`/data/.webpod/local${target}`, target, "bind");
      } catch (e) {
        return `${target}: ${(e as Error).message}`;
      }
    }
    return "";
  }
  const bb = "/.webpod/bin/busybox";
  const script =
    `b=${bb}; mp=$1; shift; owner=$($b stat -c %u:%g "$mp"); for p; do d="$mp/$p"; s="/data/.webpod/local$mp/$p"; ` +
    '$b mountpoint -q "$d" && continue; [ -d "$s" ] || { $b mkdir -p "$s" && $b chown "$owner" "$s"; } || exit 1; ' +
    '$b mkdir -p "$d" && $b mount --bind "$s" "$d" || exit 1; done';
  const p = agent.spawn({ command: bb, args: ["sh", "-c", script, "sh", mountPoint, ...paths], cwd: "/", user: "0:0" });
  void p.stdout.cancel().catch(() => {});
  const err = new Response(p.stderr).text();
  const { code } = await p.exit.catch(() => ({ code: 1 }));
  return code === 0 ? "" : (await err.catch(() => "")).trim() || `exit ${code}`;
}

/** Installs the pod CA in the guest's trust stores; `settled` is its background settle step. */
async function installPodCa(agent: AgentBackend, pem: string, host: PodHost): Promise<{ settled: Promise<string[]> }> {
  const result = await agent.installCa(pem);
  if (result.bundle === null) throw new WebPodError("EINVAL", `CA not installed: ${result.warnings.join("; ")}`);
  for (const w of result.warnings) console.warn(`webpod-agent: CA: ${w}`);
  host.mark("ca installed");
  result.settled.then((ws) => ws.forEach((w) => console.warn(`webpod-agent: CA: ${w}`))).catch(() => {});
  return { settled: result.settled };
}

/** Lazily unmounts `mountPoint` in the guest; false when nothing was mounted there. */
async function detachMount(agent: AgentBackend, mountPoint: string): Promise<boolean> {
  const p = agent.spawn({ command: "umount", args: ["-l", mountPoint], cwd: "/", user: "0:0" });
  void p.stdout.cancel().catch(() => {});
  void p.stderr.cancel().catch(() => {});
  return (await p.exit.catch(() => ({ code: 1 }))).code === 0;
}

/** Snapshot metadata is string-valued (FS Worker snapshot index). */
const stringMeta = (meta: Record<string, unknown>): Record<string, string> =>
  Object.fromEntries(Object.entries(meta).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]));

/** What a memory snapshot is bound to (docs/design/snapshot.md §2): resuming on anything else would corrupt the guest. */
const binding = async (host: PodHost): Promise<Record<string, string>> => snapshotBinding(host.manifest, host.boot, await host.engineArgs());

/** Polls `done` every 10 ms until it holds or `ms` passed. */
async function until(done: () => boolean, ms: number): Promise<void> {
  const end = performance.now() + ms;
  while (!done() && performance.now() < end) await new Promise((res) => setTimeout(res, 10));
}

async function qmpUntil(host: PodHost, command: string, done: (r: { status?: string }) => boolean, timeoutMs = 30000): Promise<{ status?: string }> {
  let expired: string | undefined;
  const cancel = visibleTimeout(timeoutMs, (hidden, busy) => (expired = hiddenNote(hidden, busy)));
  try {
    for (;;) {
      const r = await host.qmp!.execute<{ status?: string }>(command);
      if (done(r)) return r;
      if (r.status === "failed") throw new WebPodError("EIO", `${command}: ${JSON.stringify(r)}`);
      if (expired !== undefined) throw new WebPodError("EIO", `${command} timed out (${r.status})${expired}`);
      await new Promise((res) => setTimeout(res, 20));
    }
  } finally {
    cancel();
  }
}

/** Name of a published boot snapshot once imported into the pod's snapshot store. */
const BOOT_SNAPSHOT = "boot";

/** After the agent's hello, the boot's last steps (the pod CA, the shares' mounts) may take this long (visible time). */
const AFTER_HELLO_MS = 60000;

/**
 * The site's storage not answering while the pod boots: the FS Worker reports a call pending for long, and
 * the boot fails then, naming it, rather than waiting on with what waits for it (the guest's disks, its mounts).
 * `race(p)`: `p`, or that failure first.
 */
function storageStall(fs: FsWorkerAttachment | undefined) {
  let fail!: (e: Error) => void;
  const stalled = new Promise<never>((_, reject) => (fail = reject));
  stalled.catch(() => {});
  const off = fs?.onStorageStalled?.((what, ms, advice) =>
    fail(new WebPodError("EIO", `the site's storage did not answer: ${what} pending for ${Math.round(ms / 1000)} s${advice ? `; ${advice}` : ""}`)),
  );
  return { race: <T>(p: Promise<T>) => Promise.race([p, stalled]), off: () => off?.() };
}

/** A boot's error, with where the boot got to. */
function withLastStep(e: unknown, host: PodHost): unknown {
  return e instanceof WebPodError ? new WebPodError(e.code, `${e.message.slice(e.code.length + 2)}${lastStep(host.timeline)}`) : e;
}

/** Options of one boot: EngineOptions plus what a boot snapshot fixes. */
type BootEngineOptions = EngineOptions & { kernelCmdline?: string };

interface PublishedBoot {
  memoryBytes?: number;
  cpus?: number;
  kernelCmdline?: string;
  /** The host shares in its device table (9p devices besides webpod-ws). */
  hostShares?: string[];
}

/** The machine a published boot snapshot was taken on (its boot.json `boot` message). */
async function loadPublishedBoot(url: string, onLog?: (level: string, text: string) => void): Promise<PublishedBoot | undefined> {
  try {
    const res = await fetch(`${url}boot.json`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const boot = ((await res.json()) as { boot?: { memory?: string | number; cpus?: number; kernelCmdline?: string; devices?: { class?: string; id?: string }[] } }).boot ?? {};
    const hostShares = Array.isArray(boot.devices) ? boot.devices.filter((d) => d?.class === "9p" && d.id !== "webpod-ws").map((d) => String(d.id)) : undefined;
    return { memoryBytes: boot.memory === undefined ? undefined : ramBytes(boot.memory), cpus: boot.cpus, kernelCmdline: boot.kernelCmdline, ...(hostShares ? { hostShares } : {}) };
  } catch (e) {
    onLog?.("warn", `boot snapshot ${url}: ${(e as Error).message}; booting without it`);
    return undefined;
  }
}

/** Boots the engine and connects to the guest agent: the backend `Pod.boot({ engine })` uses. */
export async function createEngineBackend(config: PodConfig, engineOptions: EngineOptions): Promise<EngineBackend> {
  let options: BootEngineOptions = engineOptions;
  if (options.bootSnapshotResume !== undefined && options.bootSnapshotResume !== "first" && options.bootSnapshotResume !== "always") {
    throw new WebPodError("EINVAL", `engine.bootSnapshotResume: "first" or "always", not ${String(options.bootSnapshotResume)}`);
  }
  // The persistent volume name keys the pod CA too, so its fingerprint survives reboots.
  if (options.network || config.persist) options.net?.configure?.(options.network ?? {}, config.persist);
  const bootUrl = options.bootSnapshot && !options.snapshot ? (options.bootSnapshot.endsWith("/") ? options.bootSnapshot : `${options.bootSnapshot}/`) : undefined;
  // The FS Worker opens its volumes while boot.json loads; the engine waits for it (its machine).
  const opening = bootUrl && typeof options.fs === "function" ? options.fs() : undefined;
  opening?.catch(() => {}); // reported by openFs
  const published = bootUrl ? await loadPublishedBoot(bootUrl, options.onLog) : undefined;
  if (published) {
    // Every boot of the pod: the machine stays the snapshot's, which its binding requires.
    if (config.defaults?.memory && published.memoryBytes) config = { ...config, memoryBytes: published.memoryBytes };
    if (config.defaults?.cpus && published.cpus) config = { ...config, cpus: published.cpus };
    if (options.cmdline === undefined && published.kernelCmdline !== undefined) options = { ...options, kernelCmdline: published.kernelCmdline };
  }
  const tbSize = options.tbSize ?? (constrainedDevice() ? 128 : 256);
  const prepare = (): Promise<PreparedEngine> | undefined => {
    if (options.prepare === false) return undefined;
    const p = PodHost.prepare({ manifestUrl: options.manifestUrl, memoryBytes: config.memoryBytes, tbSize, createWorker: options.createWorker, loadManifest: options.loadManifest });
    p.catch(() => {}); // reported by the boot that awaits it
    return p;
  };
  // The engine starts while the FS Worker opens (or restores) its volumes.
  const openFs = async (prepared: Promise<PreparedEngine> | undefined, opened?: Promise<FsWorkerAttachment>) => {
    try {
      return typeof options.fs === "function" ? await (opened ?? options.fs()) : options.fs;
    } catch (e) {
      void prepared?.then((p) => p.terminate(), () => {});
      throw e;
    }
  };
  const prepared = options.prepared ? Promise.resolve(options.prepared) : prepare();
  const fs = await openFs(prepared, opening);
  // A pod that resumes on every boot takes the snapshot's data disk again: what is on it now goes.
  const always = options.bootSnapshotResume === "always" && !!published && !!fs && !fs.dataFresh;
  const local = always ? fs!.shares.filter((s) => !s.host).flatMap((s) => (s.localPaths ?? []).map((p) => `${s.mountPoint}/${p}`)) : [];
  if (local.length) options.onLog?.("warn", `bootSnapshotResume "always" needs a workspace without localPaths (${local.join(", ")} live on the data disk): booting cold`);
  const resume = !!fs?.dataFresh || (always && local.length === 0);
  if (always && resume) options.onLog?.("info", "boot snapshot: resuming it again (bootSnapshotResume \"always\"): the data disk becomes the snapshot's");
  if (published?.hostShares && resume) {
    // The snapshot's device layout has to be the pod's (snapshot.md §2): say why it will not resume.
    const served = fs.hostShares.map((h) => h.id);
    const missing = published.hostShares.filter((id) => !served.includes(id));
    const extra = served.filter((id) => !published.hostShares!.includes(id));
    if (missing.length) options.onLog?.("warn", `this image's boot snapshot has host shares ${missing.join(", ")}: pass them in the FS Worker's init.shares (as its build.json "shares"), or the pod boots cold`);
    if (extra.length) options.onLog?.("warn", `the FS Worker serves host shares ${extra.join(", ")} that this image's boot snapshot does not have (webpod-build build --share): the pod boots cold`);
  }
  // The site's storage did not answer the FS Worker, which went on in memory: no snapshots there.
  const stalled = fs?.ephemeral?.data === "stalled" || fs?.ephemeral?.workspace === "stalled";
  if (published && bootUrl && resume && stalled) options.onLog?.("warn", "boot snapshot: the site's storage did not answer; booting cold");
  else if (published && bootUrl && resume) {
    if (typeof options.fs !== "function") {
      options.onLog?.("warn", "boot snapshot needs engine.fs as a factory (to cold boot if it fails); booting cold");
    } else {
      // Imported while the engine starts (it takes longer); the devices attach once it is done.
      const imported = (async () => {
        // A download: it fails when it makes no progress (on a slow network it takes longer than a request's 30 s).
        const r = await fs.worker.request({ type: "fetch-boot-snapshot", url: bootUrl, name: BOOT_SNAPSHOT }, (m) => m.type === "boot-snapshot", [], { downloadStallMs: options.downloadStallMs ?? 30000 });
        options.onLog?.("info", `boot snapshot ${bootUrl}: ${Math.round(Number(r.fetchedBytes ?? 0) / 1e5) / 10} MB fetched`);
        // The data disk becomes the snapshot's (formatted during the snapshot boot), before any attach.
        await fs.worker.request({ type: "restore", name: BOOT_SNAPSHOT }, (m) => m.type === "restored");
      })();
      imported.catch(() => {}); // fails the boot that waits for it
      try {
        // Taken while the guest's DHCP client was still asking (no DHCP server natively): it retries
        // by itself within a second or so.
        return await bootEngine(config, options, fs, BOOT_SNAPSHOT, prepared, tbSize, imported);
      } catch (e) {
        options.onLog?.("warn", `boot snapshot not resumed (${(e as Error).message}); cold boot`);
        void prepared?.then((p) => p.terminate(), () => {});
        // Not stopped halfway through restoring the data disk: the cold boot gets it whole.
        await imported.catch(() => {});
        await fs.worker.stop().catch(() => {});
        const again = prepare();
        return bootEngine(config, options, await openFs(again), undefined, again, tbSize);
      }
    }
  }
  if (options.snapshot) {
    try {
      return await bootEngine(config, options, fs, options.snapshot, prepared, tbSize);
    } catch (e) {
      if (options.snapshotFallback === false || typeof options.fs !== "function") throw e;
      options.onLog?.("warn", `snapshot ${options.snapshot} not resumed (${(e as Error).message}); cold boot`);
      const again = prepare();
      return bootEngine(config, options, await openFs(again), undefined, again, tbSize);
    }
  }
  return bootEngine(config, options, fs, undefined, prepared, tbSize);
}

async function bootEngine(
  config: PodConfig,
  options: BootEngineOptions,
  fsAttachment: FsWorkerAttachment | undefined,
  snapshot: string | undefined,
  preparing: Promise<PreparedEngine> | undefined,
  tbSize: number,
  /** A boot snapshot being imported (and restored): the devices attach once it is. */
  imported?: Promise<void>,
): Promise<EngineBackend> {
  let extraBlocks: BlockAttachment[];
  try {
    extraBlocks = (typeof options.blocks === "function" ? await options.blocks() : options.blocks) ?? [];
  } catch (e) {
    void preparing?.then((p) => p.terminate(), () => {});
    throw e;
  }
  // The FS Worker reads (and decompresses) the snapshot's RAM while the engine boots, so
  // restore-memory only copies it. Its requests run in order: restore-memory needs no wait for this.
  const prefetchMemory = () => fsAttachment!.worker.request({ type: "prefetch-memory", name: snapshot }, (m) => m.type === "memory-prefetched" && m.name === snapshot);
  const prefetch = snapshot !== undefined && fsAttachment ? (imported ? imported.then(prefetchMemory) : prefetchMemory()) : undefined;
  prefetch?.catch(() => {}); // an FS Worker without it (or a missing snapshot) fails restore-memory instead
  const stall = storageStall(fsAttachment);
  const prepared = preparing ? await preparing : undefined;
  const host = await PodHost.start({
    prepared,
    incoming: snapshot !== undefined,
    manifestUrl: options.manifestUrl,
    memoryBytes: config.memoryBytes,
    cpus: config.cpus,
    cmdline: options.cmdline,
    kernelCmdline: options.kernelCmdline,
    net: options.net,
    blocks: [...(fsAttachment?.blocks ?? []), ...extraBlocks],
    shares: fsAttachment?.shares,
    createWorker: options.createWorker,
    loadManifest: options.loadManifest,
    onLog: options.onLog,
    bootTimeoutMs: options.engineTimeoutMs,
    downloadStallMs: options.downloadStallMs,
    tbSize,
    constrained: constrainedDevice(),
    pumps: options.pumps,
    createPumpWorker: options.createPumpWorker,
    beforeAttach: imported && stall.race(imported),
  });
  // Watch the console from the first byte: boot milestones (first output, "webpod: ..." lines from
  // the initramfs) until the agent says hello, and onConsole for as long as it is set.
  const [mine, theirs] = host.console.readable.tee();
  const consoleChannel = { readable: theirs, writable: host.console.writable };
  const consoleReader = mine.getReader();
  let watchingBoot = true;
  void (async () => {
    const decoder = new TextDecoder();
    let line = "";
    let first = true;
    for (;;) {
      const { done, value } = await consoleReader.read();
      if (done) return;
      options.onConsole?.(value);
      if (!watchingBoot) {
        if (!options.onConsole) return void consoleReader.cancel().catch(() => {});
        continue;
      }
      if (first) {
        host.mark("console: first output");
        first = false;
      }
      line += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = line.indexOf("\n")) >= 0) {
        const text = line.slice(0, nl).replace(/\r$/, "").trim();
        line = line.slice(nl + 1);
        if (/^(webpod:|\[\s*\d+\.\d+\])/.test(text)) host.mark(`console: ${text.slice(0, 120)}`);
      }
      if (line.length > 4096) line = line.slice(-4096);
    }
  })().catch(() => {});
  // The FS Worker restored the guest's 9P session with the snapshot: its mounts stay valid.
  let workspaceSession = false;
  if (snapshot !== undefined) {
    void prefetch?.then((m) => host.mark(`ram prefetched (${Math.round(Number(m.bytes ?? 0) / 1e6)} MB)`), () => {});
    try {
      if (!host.qmp || !fsAttachment) throw new WebPodError("UNSUPPORTED", "engine or FS Worker cannot restore memory snapshots");
      const ramDeadline = visibleDeadline(30000, (note) => new WebPodError("UNSUPPORTED", `engine did not announce guest RAM${note}`));
      const blocks = await Promise.race([host.ramReady, ramDeadline.promise]).finally(ramDeadline.cancel);
      if (blocks.length !== 1) throw new WebPodError("UNSUPPORTED", `cannot restore ${blocks.length} RAM blocks`);
      const [ram] = blocks;
      const meta = await binding(host);
      const restored = await fsAttachment.worker.request(
        { type: "restore-memory", name: snapshot, ...fsAttachment.worker.engineMemory(host.memory), ramOffset: ram.offset, ramSize: ram.size, meta, fresh: true },
        (m) => m.type === "memory-restored" && m.name === snapshot,
      );
      host.mark("ram restored");
      workspaceSession = restored.workspaceSession === true;
      await host.engineFs("write", STATE_FILE, new Uint8Array(restored.deviceState as Uint8Array));
      host.mark("device state written");
      await host.qmp.execute("migrate-set-capabilities", { capabilities: [{ capability: "x-ignore-shared", state: true }] });
      await host.qmp.execute("migrate-incoming", { uri: `file:${STATE_FILE}` });
      host.mark("migrate-incoming");
      await qmpUntil(host, "query-status", (r) => {
        if (r.status === "paused" || r.status === "postmigrate") void host.qmp!.execute("cont").catch(() => {});
        return r.status === "running";
      });
      host.mark("resumed");
    } catch (e) {
      await host.stop();
      throw e;
    }
  }
  let agent: AgentBackend | undefined;
  const mounts = { ...options.mounts };
  const workspace = fsAttachment?.workspaceMount;
  let workspaceFs: Partial<WorkspaceFs> | undefined;
  if (workspace) {
    const { port1, port2 } = new MessageChannel();
    fsAttachment!.openPort(port2);
    workspaceFs = (options.createWorkspaceFs ?? createWorkspaceFs)(port1, {
      onPageChanges: (events) => agent?.notifyChanges(events).catch(() => false),
    });
    mounts[workspace] = workspaceFs as PodFs;
  }
  // Local paths live on the guest's data disk (bind mounts over the share): the agent serves them.
  for (const s of fsAttachment?.shares ?? []) {
    for (const p of s.mountPoint ? (s.localPaths ?? []) : []) mounts[`${s.mountPoint}/${p}`] = null;
  }
  const hostShares = options.hostShares === true ? (fsAttachment?.hostShares ?? []) : [];
  let caSettled: Promise<string[]> | null = null;
  let caInstalled: Promise<void> | null = null;
  try {
    // TLS interception: the net Worker's CA unless the caller brings one.
    const caCertificate = options.caCertificate ?? ((await options.net?.caCertificate?.()) || undefined);
    const a = await stall.race(createAgentBackend({
      transport: host.agent,
      mounts,
      helloTimeoutMs: options.bootTimeoutMs ?? 120000,
      // A cold boot reads the image as it goes: on a slow network its downloads take longer.
      helloDownloads: fsAttachment ? { stallMs: options.downloadStallMs ?? 30000, worker: fsAttachment.worker } : undefined,
      resume: snapshot !== undefined,
      // A guest process starts once the page's changes to the workspace are replayed in the guest.
      beforeSpawn: () => workspaceFs?.settle?.(),
      onLog: options.onLog ? (level, text) => options.onLog!(level, `webpod-agent: ${text}`) : undefined,
      maxRestarts: options.agentRestarts,
    }));
    agent = a;
    host.mark("agent connected");
    // The agent runs each of these in a thread of its own, so they go out together: the pod CA, a
    // resumed guest's clock and RNG (every resumed Pod would otherwise share the snapshot's RNG),
    // and the shared folders. A boot snapshot is taken before the shares are mounted, so nothing is
    // detached after it; nor after a memory snapshot whose 9P session came back with it.
    const ca = caCertificate !== undefined ? installPodCa(a, caCertificate, host) : null;
    // An agent with ca-gate holds every spawn until its CA install is done, so the Pod can be
    // handed out before that: its first curl still trusts the CA. Older agents: wait for it here.
    const gated = /(^|\s)ca-gate(\s|$)/.test(a.agent);
    if (ca && gated) ca.catch((e) => options.onLog?.("warn", `pod CA: ${(e as Error).message}`));
    const deadline = visibleDeadline(AFTER_HELLO_MS, (note) => new WebPodError("ENGINE_UNAVAILABLE", `the boot did not finish ${AFTER_HELLO_MS / 1000} s after the agent's hello${note}`));
    const last = Promise.all([
      gated ? null : ca,
      snapshot !== undefined ? a.reseed() : null,
      mountShares(
        a,
        (fsAttachment?.shares ?? []).filter((s) => !s.host || options.hostShares === true),
        host,
        options.onLog,
        snapshot !== undefined && snapshot !== BOOT_SNAPSHOT && !workspaceSession,
        snapshot !== undefined && snapshot !== BOOT_SNAPSHOT,
      ),
    ]);
    await stall.race(Promise.race([last, deadline.promise])).finally(deadline.cancel);
    caSettled = ca ? ca.then((r) => r.settled) : null;
    caSettled?.catch(() => {});
    caInstalled = ca ? ca.then(() => {}) : null;
    caInstalled?.catch(() => {});
  } catch (e) {
    const failed = withLastStep(e, host);
    await host.stop();
    throw failed;
  } finally {
    watchingBoot = false;
    stall.off();
  }
  host.mark("agent hello");
  const ready = agent;
  const fs = fsAttachment;
  // Host processes connecting to the guest's localhost go through the agent (HostConnect).
  const connect = ready.hostListen?.connect;
  if (connect)
    options.net?.setHostConnector?.(async (port) => {
      const r = await connect(port);
      if ("errno" in r) throw new Error(r.errno === 111 ? "connection refused" : `errno ${r.errno}`);
      return r.port;
    });
  // The page going away (pagehide, or hidden: mobile browsers may end it without pagehide): the
  // guest's dirty pages to its disks, then the FS Worker's to storage. pagehide cannot wait, so the
  // FS Worker is asked at once too.
  const flush = () => {
    if (!fs) return;
    fs.flush();
    void ready.sync().then(() => fs.flush(), () => {});
  };
  const onVisibility = () => {
    if (globalThis.document?.visibilityState === "hidden") flush();
  };
  globalThis.addEventListener?.("pagehide", flush);
  globalThis.document?.addEventListener?.("visibilitychange", onVisibility);
  const unlisten = () => {
    globalThis.removeEventListener?.("pagehide", flush);
    globalThis.document?.removeEventListener?.("visibilitychange", onVisibility);
  };
  const freezePaths = options.freezePaths ?? ["/data"];
  const snapshots: PodSnapshots | null = fs
    ? {
        async take(name, meta) {
          // The agent restarting meanwhile: its next process thaws the data disk, the snapshot may be torn.
          let restarted = false;
          const off = ready.onAgentRestart(() => (restarted = true));
          try {
            if (freezePaths.length > 0) await ready.freeze(freezePaths, 10000);
            try {
              const info = await fs.snapshots.take(name, meta);
              if (freezePaths.length > 0 && restarted) {
                await fs.snapshots.delete(name).catch(() => {});
                throw new WebPodError("AGENT_RESTARTED", `the guest agent restarted while snapshot ${name} was taken: it is not kept`);
              }
              return info;
            } finally {
              if (freezePaths.length > 0) await ready.thaw().catch(() => {});
            }
          } finally {
            off();
          }
        },
        list: () => fs.snapshots.list(),
        delete: (name) => fs.snapshots.delete(name),
        export: (name) => fs.snapshots.export(name),
        import: (file, name) => fs.snapshots.import(file, name),
      }
    : null;
  return {
    get agent() {
      return ready.agent;
    },
    get session() {
      return ready.session;
    },
    onAgentRestart: (listener) => ready.onAgentRestart(listener),
    get caSettled() {
      return caSettled;
    },
    get caInstalled() {
      return caInstalled;
    },
    fs: ready.fs,
    spawn: (req) => ready.spawn(req),
    hostSessions: fs?.workspaceMount
      ? {
          workspace: fs.workspaceMount,
          localPaths: fs.shares.find((s) => !s.host)?.localPaths ?? [],
          open: (client, identity) => fs.openHostSession(client, identity),
          shares: hostShares.map((h) => ({ prefix: h.mountPoint, open: (client: string, identity: HostIdentity) => fs.openHostSession(`${client}@${h.id}`, identity, h.id) })),
          // Another tab of the pod holds the workspace (shareTabs) until this one takes it over.
          held: () => fs.ephemeral?.workspace !== "shared",
          onHeld: (listener: () => void) => fs.onWorkspaceHeld?.(listener) ?? (() => {}),
        }
      : null,
    hostNet:
      options.net?.openHostSocket && options.net.closeHostSocket
        ? {
            open: (id, port) => options.net!.openHostSocket!(id, port),
            close: (id) => options.net!.closeHostSocket!(id),
            ...(options.net.hostListen && options.net.hostUnlisten
              ? { listen: (id: string, port: number) => options.net!.hostListen!(id, port), unlisten: (id: string, port: number) => options.net!.hostUnlisten!(id, port) }
              : {}),
            ...(options.net.guestInterface ? { guestInterface: () => options.net!.guestInterface!() } : {}),
          }
        : null,
    get hostListen() {
      return ready.hostListen;
    },
    hostMode: ready.hostMode,
    get killPid() {
      return ready.killPid;
    },
    installCa: (pem) => ready.installCa(pem),
    notifyChanges: (changes) => ready.notifyChanges(changes),
    sync: () => ready.sync(),
    freeze: (paths, timeoutMs) => ready.freeze(paths, timeoutMs),
    thaw: () => ready.thaw(),
    reseed: (unixMs, entropy) => ready.reseed(unixMs, entropy),
    mount: (source, target, fstype, options) => ready.mount(source, target, fstype, options),
    snapshots,
    bootedFrom: snapshot !== undefined ? "snapshot" : "cold",
    async snapshotMemory(name, meta = {}) {
      if (!host.qmp || host.ram.length !== 1 || !fs) throw new WebPodError("UNSUPPORTED", "engine or FS Worker cannot take memory snapshots");
      const [ram] = host.ram;
      // Before the guest is paused: an engine that cannot bind snapshots fails here.
      const bound = { ...stringMeta(meta), ...(await binding(host)) };
      // Fewer non-zero pages: drop the guest's page cache first.
      await ready.spawn({ command: "sh", args: ["-c", "sync; echo 3 > /proc/sys/vm/drop_caches"] }).exit.catch(() => {});
      const qmp = host.qmp;
      await qmp.execute("migrate-set-capabilities", { capabilities: [{ capability: "x-ignore-shared", state: true }] });
      await qmp.execute("stop");
      try {
        // The engine's 9p device saves no request in flight: wait for the ones the guest had out
        // at the stop, and if the device still refuses (pre-save failed), wait and migrate again,
        // the guest still stopped.
        for (let attempt = 1; ; attempt++) {
          await until(() => (host.p9Inflight() ?? 0) === 0, 2000);
          await qmp.execute("migrate", { uri: `file:${STATE_FILE}` });
          try {
            await qmpUntil(host, "query-migrate", (r) => r.status === "completed");
            break;
          } catch (e) {
            if (attempt >= 5 || !/pre-save failed/.test((e as Error).message)) throw e;
            options.onLog?.("debug", `snapshot: 9p requests in flight, migrating again (${attempt})`);
            await new Promise((res) => setTimeout(res, 100));
          }
        }
        const deviceState = await host.engineFs("read", STATE_FILE);
        if (!deviceState) throw new WebPodError("EIO", "engine returned no device state");
        const reply = await fs.worker.request(
          { type: "snapshot-memory", name, ...fs.worker.engineMemory(host.memory), ramOffset: ram.offset, ramSize: ram.size, deviceState, meta: bound },
          (m) => m.type === "snapshot-memory",
          [deviceState.buffer],
        );
        return reply.info as SnapshotInfo;
      } finally {
        await host.engineFs("unlink", STATE_FILE).catch(() => {});
        await qmp.execute("cont").catch(() => {});
      }
    },
    storage: fs?.ephemeral ?? null,
    host,
    console: consoleChannel,
    exited: host.exited,
    timeline: host.timeline,
    net: options.net?.openPort ? { openPort: (port) => options.net!.openPort!(port) } : null,
    async dispose() {
      unlisten();
      await ready.dispose();
      await host.stop();
    },
  } satisfies EngineBackend & PodBackend;
}
