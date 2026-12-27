import { type AgentBackend, createAgentBackend } from "../agent/backend.js";
import type { AgentRestart, BackendProcess, PodBackend, PodConfig, PodFs, PodListens } from "../types.js";
import { createFsRouter } from "../fs-router.js";
import type { HostGuestTrees, HostSessions } from "../host-exec/controller.js";
import type { ByteChannel } from "./channel.js";
import { type BlockAttachment, type BootEvent, type EngineWorker, type EngineExit, type EngineManifest, type NetAttachment, PodHost, type PreparedEngine, type ShareAttachment, lastStep } from "./controller.js";
import type { FsEphemeral, FsWorkerAttachment, NetPortSink, SnapshotInfo } from "./devices.js";
import type { FsEvent } from "../types.js";
import { WebPodError } from "../errors.js";
import { holdUntilPageCached } from "../bfcache.js";
import { ramBytes, snapshotBinding } from "./binding.js";
import { constrainedDevice } from "../features.js";
import { hiddenNote, visibleDeadline, visibleTimeout } from "../timers.js";
import type { HostIdentity } from "../host-exec/protocol.js";
import { type WorkspaceFs, createWorkspaceFs } from "../fs/workspace.js";
import type { NetworkOptions } from "../net/options.js";

export interface EngineOptions {
  /** URL of the engine build's manifest (docs/design/host-engine.md §2). Required unless `guest` is false. */
  manifestUrl?: string;
  /**
   * false: a host-only pod (docs/design/host-only.md): the devices stage only, no engine and no guest; what needs the
   * guest fails at once with UNSUPPORTED. The FS Worker then serves no disks (its init without an image).
   * "on-demand" (docs/design/attach-guest.md): the same until the backend's attachGuest(), which runs the engine stage;
   * the FS Worker's init with volumes "later" then (its openVolumes).
   */
  guest?: false | "on-demand";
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
    version?(): string | null | undefined;
    /** Starts its stack before the engine (netWorker's): the pod's devices stage. */
    start?(options?: { guest?: false }): Promise<void>;
    /** Stops a Worker the pod started. */
    release?(): Promise<void>;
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
   * factory; anything that fails boots cold. Several (an image's variants, e.g. `boot/` and `boot-384m/`, of other
   * guest RAMs): with `memory` the one of that memory; without, the one of the least memory on a constrained
   * device (a phone, a tablet, at most 4 GB), the first elsewhere.
   */
  bootSnapshot?: string | string[];
  /**
   * When the pod resumes from `bootSnapshot` with the snapshot's data disk: `"first"` (default) on its first boot only
   * (a later boot resumes a snapshot taken before the data disk, boot.json `point` "pre-root", on the pod's own disk,
   * and boots cold with an older one); `"always"` on every boot: the data disk is the snapshot's again each time,
   * which discards what the guest changed in its root file system outside the shares (`apk add`, `npm i -g`, files
   * outside `/workspace`, `$HOME` and `/tmp`). Needs a workspace without `localPaths` (they live on the data disk);
   * with some, a pre-root snapshot resumes on the pod's own disk, an older one boots cold.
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
  createWorkspaceFs?: (port: MessagePort, options: { onPageChanges: (events: FsEvent[]) => void; unwatched?: () => boolean }) => PodFs;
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
  /** @internal PodHostOptions.startStallMs (tests). */
  engineStartStallMs?: number;
  /** Guest console output from the first byte, e.g. to show boot messages (pod.console still gets everything). */
  onConsole?: (bytes: Uint8Array) => void;
  /**
   * Milliseconds until the engine reports its channels. Default 60000. This and the other boot and
   * command timeouts count only visible time with the page's main thread free: a hidden page pauses
   * them (browsers throttle hidden pages, Safari freezes them), and so does a long task on its main
   * thread (it holds back the answers they wait for); their errors say when the page was hidden or
   * busy meanwhile. They count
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
  /** The FS Worker's pod id (its storage's), null without one. */
  readonly podId: string | null;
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
    // The trees' share is mounted with its first tree (guestTrees).
    if (s.trees && resumedHost) await detachTrees(agent, s.id);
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

/** Where the guest mounts the read-only trees' share (docs/design/agent-protocol.md "Read-only trees in the guest"). */
const TREES_MOUNT = "/run/webpod/trees";

/**
 * The read-only trees in the guest: a tree goes to the FS Worker's share (over the ones before), the share is mounted on
 * TREES_MOUNT at the first, and each root of the tree that the guest does not have or has empty is bound from it (a
 * root inside one bound already is there with it: the share is all the trees at once). A root the guest has with files
 * in it is left to them.
 */
function guestTrees(share: NonNullable<FsWorkerAttachment["treesShare"]>, agent: AgentBackend): HostGuestTrees {
  let mounted: Promise<void> | null = null;
  const bound: string[] = [];
  const inside = (p: string, dir: string) => p === dir || p.startsWith(dir === "/" ? "/" : `${dir}/`);
  return {
    async add(tree, roots) {
      await share.add(tree);
      mounted ??= agent.mount(share.id, TREES_MOUNT, "9p", `ro,trans=virtio,version=9p2000.L,msize=${share.msize},cache=none,access=client`).catch((e) => {
        mounted = null;
        throw e;
      });
      await mounted;
      const kept: string[] = [];
      for (const root of [...new Set(roots)].sort()) {
        if (bound.some((b) => inside(root, b))) continue;
        let empty: boolean;
        try {
          const st = await agent.fs.stat(root);
          empty = st.type === "dir" && (await agent.fs.readdir(root)).length === 0;
        } catch (e) {
          if ((e as WebPodError).code !== "ENOENT") throw e;
          empty = true;
        }
        if (!empty) {
          kept.push(root);
          continue;
        }
        // (the agent makes the directory in the guest's root file system)
        await agent.mount(`${TREES_MOUNT}${root === "/" ? "" : root}`, root, "bind");
        bound.push(root);
      }
      return { kept };
    },
  };
}

/**
 * A guest resumed from a memory snapshot may have the trees' share mounted (and bound) on the snapshot's 9P session,
 * whose fids this FS Worker does not know: every mount of it goes (lazily, the innermost first), and is made again
 * when the trees are added.
 */
async function detachTrees(agent: AgentBackend, id: string): Promise<void> {
  const bb = "/.webpod/bin/busybox";
  const script = `b=${bb}; $b awk -v id="$1" '$1 == id { print $2 }' /proc/mounts | $b sort -r | while read -r m; do $b umount -l "$m"; done`;
  const p = agent.spawn({ command: bb, args: ["sh", "-c", script, "sh", id], cwd: "/", user: "0:0" });
  void p.stdout.cancel().catch(() => {});
  void p.stderr.cancel().catch(() => {});
  await p.exit.catch(() => {});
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
      const r = await host.qmp!.execute<{ status?: string }>(command, undefined, timeoutMs);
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

/**
 * A boot's error once its engine has ended (what waited on it saw only its channels close): why it ended, a resumed
 * guest's RAM that did not all come in (`ramFailed`, the FS Worker's why) or the engine's own error; else `e`.
 */
async function bootError(e: unknown, host: PodHost, ramFailed: string | undefined): Promise<unknown> {
  const exit = ramFailed === undefined ? await Promise.race([host.exited, undefined]) : undefined;
  const why = ramFailed ?? (exit?.reason === "error" ? exit.message : undefined);
  return why ? new WebPodError("ENGINE_UNAVAILABLE", why) : e;
}

/** Options of one boot: EngineOptions plus what a boot snapshot fixes. */
type BootEngineOptions = EngineOptions & { kernelCmdline?: string };

interface PublishedBoot {
  /** Its boot.json as published: what a complete import of it in the pod's store is kept under (boot-snapshot-ready). */
  key: string;
  memoryBytes?: number;
  cpus?: number;
  kernelCmdline?: string;
  /** The host shares in its device table (9p devices besides webpod-ws). */
  hostShares?: string[];
  /**
   * Taken at the initramfs' hold, before the data disk (boot.json `point` "pre-root"): a pod with a data disk of its
   * own resumes it too, and keeps its disk. Else taken with the guest up, its data disk mounted: only a pod's first boot
   * resumes it, with the snapshot's disk.
   */
  preRoot: boolean;
  /** Its data disk's size (boot.json `data.size`): a pre-root snapshot resumes only with a data disk of this size. */
  dataBytes?: number;
}

/** The machine a published boot snapshot was taken on (its boot.json `boot` message). */
async function loadPublishedBoot(url: string, onLog?: (level: string, text: string) => void): Promise<PublishedBoot | undefined> {
  try {
    const res = await fetch(`${url}boot.json`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const key = await res.text();
    const json = JSON.parse(key) as { point?: string; data?: { size?: number }; boot?: { memory?: string | number; cpus?: number; kernelCmdline?: string; devices?: { class?: string; id?: string }[] } };
    const boot = json.boot ?? {};
    const hostShares = Array.isArray(boot.devices) ? boot.devices.filter((d) => d?.class === "9p" && d.id !== "webpod-ws").map((d) => String(d.id)) : undefined;
    const dataBytes = typeof json.data?.size === "number" ? json.data.size : undefined;
    return { key: `${url}\n${key}`, memoryBytes: boot.memory === undefined ? undefined : ramBytes(boot.memory), cpus: boot.cpus, kernelCmdline: boot.kernelCmdline, ...(hostShares ? { hostShares } : {}), preRoot: json.point === "pre-root", ...(dataBytes !== undefined ? { dataBytes } : {}) };
  } catch (e) {
    onLog?.("warn", `boot snapshot ${url}: ${(e as Error).message}; booting without it`);
    return undefined;
  }
}

/**
 * The boot snapshot a pod takes of an image's variants (`bootSnapshot` as an array, docs/design/snapshot.md §5): with a
 * memory of the app's, the one whose boot.json has it (else the first, whose binding then says why it does not
 * resume); else on a constrained device (a phone, a tablet, at most 4 GB) the one of the least memory, elsewhere the
 * first. One whose boot.json does not load is not taken.
 */
async function chooseBootSnapshot(urls: string[], config: PodConfig, onLog?: (level: string, text: string) => void): Promise<{ url: string; boot: PublishedBoot } | undefined> {
  if (urls.length === 1) {
    const boot = await loadPublishedBoot(urls[0], onLog);
    return boot ? { url: urls[0], boot } : undefined;
  }
  const loaded = (await Promise.all(urls.map(async (url) => ({ url, boot: await loadPublishedBoot(url, onLog) })))).filter((v): v is { url: string; boot: PublishedBoot } => v.boot !== undefined);
  if (!loaded.length) return undefined;
  if (!config.defaults?.memory) return loaded.find((v) => v.boot.memoryBytes === config.memoryBytes) ?? loaded[0];
  if (!constrainedDevice()) return loaded[0];
  const pick = loaded.reduce((a, b) => ((b.boot.memoryBytes ?? Infinity) < (a.boot.memoryBytes ?? Infinity) ? b : a));
  if (pick !== loaded[0]) onLog?.("info", `boot snapshot: ${pick.url}, the image's of the least memory (a constrained device)`);
  return pick;
}

/** Where a staged backend's guest is (docs/design/staged-boot.md). */
/** "none": a host-only pod's (EngineOptions.guest false). */
export type GuestState = "booting" | "ready" | "failed" | "none";

/** What a host-only pod's calls that need the guest fail with. */
export const NO_GUEST = "this pod has no guest (guest: false)";
/** The same in an on-demand pod before its attach. */
export const NO_GUEST_YET = 'this pod has no guest yet (guest "on-demand": pod.attachGuest() boots one)';

/**
 * An engine backend handed out after its devices stage (docs/design/staged-boot.md): the FS Worker, the net Worker,
 * the workspace and the host sessions serve at once; what needs the guest waits for it (`guest`).
 */
export interface StagedEngineBackend extends Omit<EngineBackend, "bootedFrom" | "console"> {
  /** The guest console; none in a host-only pod. */
  readonly console?: ByteChannel;
  /** Resolves once the guest is up (its listeners, onGuest, done first); rejects with why it is not. */
  readonly guest: Promise<void>;
  readonly guestState: GuestState;
  /** Called once the guest is up, before `guest` resolves (which waits for what it returns). Returns the unsubscribe. */
  onGuest(listener: () => unknown): () => void;
  /** Called at each change of guestState (an on-demand pod's attach: "booting"). Returns the unsubscribe. */
  onGuestState(listener: (state: GuestState) => void): () => void;
  /** An on-demand pod's (docs/design/attach-guest.md): boots its guest; resolves once it is up. */
  attachGuest?(): Promise<void>;
  /** The pod CA certificate of the net Worker, before the guest has it installed ("" without one). */
  readonly podCa: Promise<string>;
  /** The host stage: the net Worker started (resolved already unless the boot asked for the workspace first). */
  readonly hostStage: Promise<void>;
  /** How the guest booted; null until it is up. */
  readonly bootedFrom: "cold" | "snapshot" | null;
}

/** Boots the engine and connects to the guest agent: the backend `Pod.boot({ engine })` uses. Resolves once the guest is up. */
export async function createEngineBackend(config: PodConfig, engineOptions: EngineOptions): Promise<EngineBackend> {
  const backend = await startEngineBackend(config, engineOptions);
  try {
    await backend.guest;
  } catch (e) {
    await backend.dispose().catch(() => {});
    throw e;
  }
  return backend as unknown as EngineBackend;
}

/** What the page changes waiting for the agent may add up to: past it they are dropped (a guest watcher rescans). */
const EARLY_CHANGES = 10000;

/**
 * The workspace and host stages, then the engine stage in the background (docs/design/staged-boot.md): resolves once
 * the FS Worker, the net Worker and the workspace serve (`workspaceFirst`: once the FS Worker and the workspace do,
 * the net Worker's start at `hostStage`), with a backend whose guest parts arrive at `guest`.
 */
export async function startEngineBackend(config: PodConfig, engineOptions: EngineOptions, stages: { workspaceFirst?: boolean } = {}): Promise<StagedEngineBackend> {
  let options: BootEngineOptions = engineOptions;
  if (options.bootSnapshotResume !== undefined && options.bootSnapshotResume !== "first" && options.bootSnapshotResume !== "always") {
    throw new WebPodError("EINVAL", `engine.bootSnapshotResume: "first" or "always", not ${String(options.bootSnapshotResume)}`);
  }
  // "on-demand" (docs/design/attach-guest.md): a host-only pod until attachGuest(), which runs the engine stage then.
  const onDemand = options.guest === "on-demand";
  let noGuest = options.guest === false || onDemand;
  const noGuestWhy = onDemand ? NO_GUEST_YET : NO_GUEST;
  if (options.guest !== false && !options.manifestUrl) throw new WebPodError("ENGINE_UNAVAILABLE", "no engine configured: pass options.engine.manifestUrl");
  const timeline = { t0: performance.now(), events: [] as BootEvent[] };
  const mark = (event: string) => {
    timeline.events.push({ at: Math.round(performance.now() - timeline.t0), event });
    options.onLog?.("debug", `boot: ${event}`);
  };
  // The persistent volume name keys the pod CA too, so its fingerprint survives reboots.
  if (options.network || config.persist) options.net?.configure?.(options.network ?? {}, config.persist);
  // Several boot snapshots of the image (its variants: another guest RAM): one is chosen by its boot.json.
  const bootUrls = options.guest === false || options.snapshot ? [] : (Array.isArray(options.bootSnapshot) ? options.bootSnapshot : options.bootSnapshot ? [options.bootSnapshot] : []).map((u) => (u.endsWith("/") ? u : `${u}/`));
  // The FS Worker opens its volumes while boot.json loads; the engine waits for it (its machine).
  const opening = typeof options.fs === "function" ? options.fs() : undefined;
  opening?.catch(() => {}); // reported below
  // The net Worker's stack starts meanwhile too (host sockets, the CA): the pod's from now on. With the workspace first,
  // once the FS Worker is open: their downloads would share the network, and the workspace come no earlier.
  let startNet: (() => void) | undefined;
  const net = options.net;
  const netStarted = net?.start ? new Promise<void>((resolve, reject) => (startNet = () => net.start!(noGuest ? { guest: false } : undefined).then(resolve, reject))) : undefined;
  netStarted?.catch(() => {}); // reported below
  if (!stages.workspaceFirst) startNet?.();
  let bootUrl: string | undefined;
  let published: PublishedBoot | undefined;
  /** The boot snapshot (and the machine it says), then the engine prepared: at boot, or at an on-demand attach. */
  const planEngine = async () => {
    const chosen = bootUrls.length ? await chooseBootSnapshot(bootUrls, config, options.onLog) : undefined;
    bootUrl = chosen?.url;
    published = chosen?.boot;
    if (published) {
      // Every boot of the pod: the machine stays the snapshot's, which its binding requires.
      if (config.defaults?.memory && published.memoryBytes) config = { ...config, memoryBytes: published.memoryBytes };
      if (config.defaults?.cpus && published.cpus) config = { ...config, cpus: published.cpus };
      if (options.cmdline === undefined && published.kernelCmdline !== undefined) options = { ...options, kernelCmdline: published.kernelCmdline };
    }
    // The engine starts while the FS Worker opens (or restores) its volumes.
    prepared = options.prepared ? Promise.resolve(options.prepared) : prepare(!!published || !!options.snapshot);
  };
  const tbSize = options.tbSize ?? (constrainedDevice() ? 128 : 256);
  // `later`: the boot may resume (a boot snapshot was chosen, or a memory snapshot given), so the engine may leave the
  // guest package to its boot message (an incoming boot needs only its ROMs); a cold boot's engine fetches it at once.
  const prepare = (later = false): Promise<PreparedEngine> | undefined => {
    if (options.prepare === false || noGuest) return undefined;
    const p = PodHost.prepare({ manifestUrl: options.manifestUrl!, memoryBytes: config.memoryBytes, tbSize, createWorker: options.createWorker, loadManifest: options.loadManifest, ...(later ? { guest: "later" as const } : {}) });
    p.catch(() => {}); // reported by the boot that awaits it
    return p;
  };
  let prepared: Promise<PreparedEngine> | undefined;
  if (!onDemand) await planEngine();
  let fs: FsWorkerAttachment | undefined;
  try {
    fs = typeof options.fs === "function" ? await opening : options.fs;
    if (!stages.workspaceFirst) await netStarted;
  } catch (e) {
    void prepared?.then((p) => p.terminate(), () => {});
    void opening?.then((a) => a.release?.() ?? a.worker.stop(), () => {});
    void options.net?.release?.().catch(() => {});
    throw e;
  }
  // The pod's from now on: an engine's end takes only its rings, the pod's dispose the Workers.
  fs?.hold?.();
  let again = false, ownDisk = false, resume = false;
  /** Whether the guest may resume the boot snapshot, with the data disk the FS Worker has (at boot, or at the attach). */
  const planResume = () => {
    // A pod that resumes on every boot takes the snapshot's data disk again: what is on it now goes.
    const always = options.bootSnapshotResume === "always" && !!published && !!fs && !fs.dataFresh;
    const local = always ? fs!.shares.filter((s) => !s.host).flatMap((s) => (s.localPaths ?? []).map((p) => `${s.mountPoint}/${p}`)) : [];
    again = always && local.length === 0;
    // A snapshot taken before the data disk (pre-root) resumes with the pod's own disk too, which it keeps.
    ownDisk = !!published?.preRoot && !!fs && !fs.dataFresh && !again;
    if (local.length) options.onLog?.("warn", `bootSnapshotResume "always" needs a workspace without localPaths (${local.join(", ")} live on the data disk): ${ownDisk ? "resuming the boot snapshot with the data disk as it is" : "booting cold"}`);
    resume = !!fs?.dataFresh || again || ownDisk;
    if (again) options.onLog?.("info", "boot snapshot: resuming it again (bootSnapshotResume \"always\"): the data disk becomes the snapshot's");
    // A pre-root snapshot's guest knows its data disk's size (not what is on it): a disk of another size boots cold.
    const dataDisk = fs?.blocks.find((b) => b.serial === "webpod-data");
    if (resume && published?.preRoot && published.dataBytes !== undefined && dataDisk && dataDisk.sizeBytes !== published.dataBytes) {
      options.onLog?.("warn", `boot snapshot: the pod's data disk has ${dataDisk.sizeBytes} bytes, the snapshot's ${published.dataBytes} (webpod-build snapshot --data): booting cold`);
      mark("boot snapshot: another data disk size, cold boot");
      resume = false;
    }
    if (published?.hostShares && resume) {
      // The snapshot's device layout has to be the pod's (snapshot.md §2): say why it will not resume.
      const served = fs!.shares.filter((s) => s.host || s.trees).map((s) => s.id);
      const missing = published.hostShares.filter((id) => !served.includes(id));
      const extra = served.filter((id) => !published!.hostShares!.includes(id));
      if (missing.length) options.onLog?.("warn", `this image's boot snapshot has host shares ${missing.join(", ")}: pass them in the FS Worker's init.shares (as its build.json "shares"), or the pod boots cold`);
      if (extra.length) options.onLog?.("warn", `the FS Worker serves host shares ${extra.join(", ")} that this image's boot snapshot does not have (webpod-build build --share): the pod boots cold`);
    }
  };
  if (!onDemand) planResume();

  // The image's boot snapshot is fetched for the pod's next boot once this one is up, cold (below).
  let fetchLater = false;
  // The guest's parts, once it is up.
  let agent: AgentBackend | null = null;
  /** The read-only trees in the guest (hostTrees), for this agent's guest. */
  let trees: { agent: AgentBackend; trees: HostGuestTrees } | null = null;
  let guestState: GuestState = noGuest ? "none" : "booting";
  let disposed = false;
  let engine: PodHost | null = null;
  let bootedFrom: "cold" | "snapshot" | null = null;
  let caSettled: Promise<string[]> | null = null;
  let caInstalled: Promise<void> | null = null;
  const guestListeners = new Set<() => unknown>();
  const restartListeners = new Set<(event: AgentRestart) => void>();
  let resolveGuest!: (a: AgentBackend) => void;
  let rejectGuest!: (e: unknown) => void;
  const nextAgent = () => {
    const p = new Promise<AgentBackend>((res, rej) => ((resolveGuest = res), (rejectGuest = rej)));
    p.catch(() => {});
    return p;
  };
  // (a new one for each engine stage of an on-demand pod's: an attach after one failed)
  let agentReady = nextAgent();
  const stateListeners = new Set<(state: GuestState) => void>();
  const setState = (s: GuestState) => {
    if (guestState === s) return;
    guestState = s;
    for (const l of [...stateListeners]) l(s);
  };
  /** The agent, once the guest is up; rejects with why it is not (and at once once the pod is disposed). */
  const withGuest = async (): Promise<AgentBackend> => {
    if (agent) return agent;
    if (disposed) throw new WebPodError("DISPOSED", "pod has been disposed");
    if (noGuest) throw new WebPodError("UNSUPPORTED", noGuestWhy);
    return agentReady;
  };
  // The guest's listening ports (pod.net.on("listen")): its agent's (with listen-watch), once it is up; none before.
  const guestListens: PodListens = {
    watch(listener) {
      let stop: (() => void) | undefined;
      let stopped = false;
      const start = (a: AgentBackend) => {
        if (!stopped) stop = a.listens?.watch(listener);
      };
      if (agent) start(agent);
      else agentReady.then(start, () => {});
      return () => {
        stopped = true;
        stop?.();
      };
    },
    snapshot: async () => (agent?.listens ? agent.listens.snapshot() : []),
  };

  // The page's workspace, from the FS Worker: served before the guest. Its changes are replayed in the guest for its
  // watchers; before the agent none can watch, but in a guest resumed with its 9P session those of the snapshot can.
  const mounts: Record<string, PodFs | null> = { ...options.mounts };
  const workspace = fs?.workspaceMount;
  let workspaceFs: Partial<WorkspaceFs> | undefined;
  /** The page's ends of the FS Worker's ports (the workspace, the host shares), closed at dispose. */
  const pagePorts: Partial<WorkspaceFs>[] = [];
  let earlyChanges: FsEvent[] | null = [];
  if (workspace) {
    const { port1, port2 } = new MessageChannel();
    fs!.openPort(port2);
    workspaceFs = (options.createWorkspaceFs ?? createWorkspaceFs)(port1, {
      onPageChanges: (events) => {
        if (agent) return agent.notifyChanges(events).catch(() => false);
        if (earlyChanges && earlyChanges.length + events.length <= EARLY_CHANGES) earlyChanges.push(...events);
        else earlyChanges = null;
      },
      unwatched: () => agent?.unwatched?.() ?? false,
    });
    mounts[workspace] = workspaceFs as PodFs;
    pagePorts.push(workspaceFs);
  }
  // The host shares the guest mounts (hostExec: host processes' $HOME and /tmp) in the page's view too, when the FS
  // Worker serves them there; without hostExec the guest's /root and /tmp are its own, which the agent serves.
  const hostShares = options.hostShares === true ? (fs?.hostShares ?? []) : [];
  for (const h of fs?.openSharePort ? hostShares.filter((s) => s.page !== false) : []) {
    const { port1, port2 } = new MessageChannel();
    fs!.openSharePort!(h.id, port2);
    const share = (options.createWorkspaceFs ?? createWorkspaceFs)(port1, { onPageChanges: noPageChanges });
    mounts[h.mountPoint] = share;
    pagePorts.push(share as Partial<WorkspaceFs>);
  }
  // Local paths live on the guest's data disk (bind mounts over the share): the agent serves them.
  for (const s of fs?.shares ?? []) {
    for (const p of s.mountPoint ? (s.localPaths ?? []) : []) mounts[`${s.mountPoint}/${p}`] = null;
  }
  const hostRoot = noGuest ? noGuestRoot(Object.keys(mounts), noGuestWhy) : null;
  const guestRoot = options.guest === false ? null : deferredFs(() => withGuest().then((a) => a.fs));
  // (an on-demand pod's root: the host-only one's until the attach, the agent's from then on)
  const podFs = createFsRouter(onDemand ? switchedFs(() => (noGuest ? hostRoot! : guestRoot!)) : (hostRoot ?? guestRoot!), mounts);
  mark("workspace ready");
  // The host stage: the net Worker's (at once, unless the workspace came first).
  if (stages.workspaceFirst) startNet?.();
  const hostStage = (async () => {
    await netStarted;
    mark("host ready");
  })();
  hostStage.catch(() => {});
  if (!stages.workspaceFirst) await hostStage;
  const podCa = (async () => ((await options.net?.caCertificate?.()) || ""))();
  podCa.catch(() => {});

  // The guest's console: its bytes from each engine that starts.
  const consoleOut = new TransformStream<Uint8Array, Uint8Array>();
  const consoleIn = new TransformStream<Uint8Array, Uint8Array>();
  const consoleTo: { writable: WritableStream<Uint8Array> | null } = { writable: null };
  // (cancelled at dispose: a read that waits would keep this pod, with its engine, as long as the page lives)
  const consoleReader = consoleIn.readable.getReader();
  void (async () => {
    const reader = consoleReader;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      if (!consoleTo.writable) continue;
      const w = consoleTo.writable.getWriter();
      await w.write(value).catch(() => {});
      w.releaseLock();
    }
  })().catch(() => {});
  let resolveExit!: (e: EngineExit) => void;
  const exited = new Promise<EngineExit>((res) => (resolveExit = res));

  const onEngine = (host: PodHost, channel: ByteChannel) => {
    engine = host;
    consoleTo.writable = channel.writable;
    void channel.readable.pipeTo(consoleOut.writable, { preventClose: true, preventAbort: true, preventCancel: true }).catch(() => {});
  };

  // The engine stage, in the background (none in a host-only pod; an on-demand pod's at its attach).
  const engineStage = async (): Promise<GuestUp> => {
    if (noGuest) throw new WebPodError("UNSUPPORTED", noGuestWhy);
    // The engine's download, which a boot snapshot's import (at a lower priority) may wait behind.
    const engineDownloads = new Set<() => void>();
    const devices: StageDevices = { fs, mounts: {}, workspaceFs, onEngine, onEngineDownload: () => engineDownloads.forEach((l) => l()), timeline, isDisposed: () => disposed };
    // The site's storage did not answer the FS Worker, which went on in memory: no snapshots there.
    const stalled = fs?.ephemeral?.data === "stalled" || fs?.ephemeral?.workspace === "stalled";
    if (published && bootUrl && resume && stalled) options.onLog?.("warn", "boot snapshot: the site's storage did not answer; booting cold");
    else if (published && bootUrl && resume && fs) {
      const bootFs = fs;
      // Complete in the pod's store already (a later boot): no import, which would read its whole RAM back before the
      // devices attach; prefetch-memory reads it while they do.
      const stored = fs.dataFresh ? null : await bootSnapshotReady(bootFs, published.key);
      const inStore = stored === "complete";
      // Its hot set in the store but not all of its RAM (a first boot's page gone as the RAM came in): a later boot
      // resumes it all the same, the rest of the RAM coming in as the guest runs, as a first boot's does (from the
      // network, which the guest then depends on until all of it is in). An import that fails (boot.json's manifests
      // or the device state not fetched) boots cold, as without it.
      const hot = ownDisk && stored === "hot";
      if (ownDisk && !inStore && !hot) {
        // A later boot resumes the snapshot only from the pod's store: its import would download it all (28 MB for
        // node-fast, about 25 s at 10 Mbit/s) where a cold boot reads the image the pod has cached (about 6 s). It
        // boots cold, and fetches the snapshot for the next boot.
        options.onLog?.("info", `boot snapshot ${bootUrl}: not in this pod's store yet; cold boot, and the snapshot fetched for the next one`);
        mark("boot snapshot not in the store, cold boot");
        fetchLater = true;
      } else {
        // Imported while the engine starts (it takes longer); the devices attach once it is done.
        const imported = (async () => {
          if (inStore) mark("boot snapshot in the store");
          else {
            if (hot) mark("boot snapshot's hot set in the store");
            // An engine that runs a resumed guest as its RAM comes in: the RAM left for then (an image whose pack has
            // what a resume touches first; restore-memory's lazyOffset).
            const lazy = (await prepared?.catch(() => undefined))?.manifest.features?.includes("lazy-ram") === true;
            // A download: it fails when it makes no progress (on a slow network it takes longer than a request's 30 s),
            // nor does the engine's, which its ranges (low priority) wait behind: at 2 Mbit/s, the data disk's and the
            // device state's got nothing for more than 30 s of the engine's 8 MB when the RAM was left for later.
            const downloads = { onDownload: (l: () => void) => (engineDownloads.add(l), () => engineDownloads.delete(l)) };
            const r = await bootFs.worker.request({ type: "fetch-boot-snapshot", url: bootUrl, name: BOOT_SNAPSHOT, key: published.key, ...(lazy ? { lazy: true } : {}) }, (m) => m.type === "boot-snapshot", [], { downloadStallMs: options.downloadStallMs ?? 30000, downloads });
            options.onLog?.("info", `boot snapshot ${bootUrl}: ${Math.round(Number(r.fetchedBytes ?? 0) / 1e5) / 10} MB fetched`);
            mark("boot snapshot imported");
          }
          // The data disk becomes the snapshot's (formatted during the snapshot boot), before any attach; a pod's own
          // stays (a pre-root snapshot's guest mounts it after the resume).
          if (ownDisk) return;
          await bootFs.worker.request({ type: "restore", name: BOOT_SNAPSHOT }, (m) => m.type === "restored");
          mark("data disk restored");
        })();
        imported.catch(() => {}); // fails the boot that waits for it
        try {
          // One taken with the guest up was taken while its DHCP client was still asking (no DHCP server natively): it
          // retries by itself within a second or so.
          return await bootEngine(config, options, devices, BOOT_SNAPSHOT, prepared, tbSize, imported, published.preRoot);
        } catch (e) {
          if (disposed) throw e;
          const why = (e as Error).message;
          options.onLog?.("warn", `boot snapshot not resumed (${why}); cold boot`);
          mark(`boot snapshot not resumed (${why}), cold boot`);
          // Fetched again for the next boot (a pre-root snapshot resumes then), unless it does not match this machine.
          fetchLater = published.preRoot && !/does not match this machine/.test(why);
          void prepared?.then((p) => p.terminate(), () => {});
          // Not stopped halfway through restoring the data disk: the cold boot gets it whole. The FS Worker is the
          // pod's (its page and host processes use it): the cold boot attaches its volumes again.
          await imported.catch(() => {});
          return bootEngine(config, options, devices, undefined, prepare(), tbSize);
        }
      }
    }
    if (options.snapshot) {
      try {
        return await bootEngine(config, options, devices, options.snapshot, prepared, tbSize);
      } catch (e) {
        if (disposed || options.snapshotFallback === false || typeof options.fs !== "function") throw e;
        options.onLog?.("warn", `snapshot ${options.snapshot} not resumed (${(e as Error).message}); cold boot`);
        mark(`snapshot ${options.snapshot} not resumed (${(e as Error).message}), cold boot`);
        return bootEngine(config, options, devices, undefined, prepare(), tbSize);
      }
    }
    return bootEngine(config, options, devices, undefined, prepared, tbSize);
  };

  const guestUp = (stage: Promise<GuestUp>) => stage.then(
    async (g) => {
      if (disposed) {
        await g.agent.dispose().catch(() => {});
        await g.host.stop().catch(() => {});
        throw new WebPodError("DISPOSED", "pod has been disposed");
      }
      agent = g.agent;
      bootedFrom = g.bootedFrom;
      caSettled = g.caSettled;
      caInstalled = g.caInstalled;
      // Host processes connecting to the guest's localhost go through the agent (HostConnect).
      const connect = g.agent.hostListen?.connect;
      if (connect)
        options.net?.setHostConnector?.(async (port) => {
          const r = await connect(port);
          if ("errno" in r) throw new Error(r.errno === 111 ? "connection refused" : `errno ${r.errno}`);
          return r.port;
        });
      for (const l of restartListeners) g.agent.onAgentRestart(l);
      // Page changes made before the agent: only a guest resumed with its 9P session has watchers that saw none.
      const early = earlyChanges;
      earlyChanges = null;
      if (g.workspaceSession && early?.length) void g.agent.notifyChanges(early).catch(() => false);
      else if (g.workspaceSession && early === null) options.onLog?.("warn", `page changes made before the guest agent were too many to replay (${EARLY_CHANGES}): watchers in the resumed guest missed some`);
      setState("ready");
      void g.host.exited.then((exit) => {
        if (!disposed) setState("failed");
        resolveExit(exit);
      });
      resolveGuest(g.agent);
      mark("guest ready");
      // A cold boot whose next boot can resume the image's boot snapshot: fetched for it, in the background (the FS
      // Worker starts once its devices are quiet; its downloads go at low priority). Not for a pod kept in memory.
      if (fetchLater && g.bootedFrom === "cold" && fs && bootUrl && published && (fs.ephemeral?.data ?? "") === "") fetchForNextBoot(fs, bootUrl, published.key, options, () => disposed);
      await Promise.all([...guestListeners].map(async (l) => l()));
    },
    (e) => {
      const error = disposed ? new WebPodError("DISPOSED", "pod has been disposed") : e;
      rejectGuest(error);
      // A host-only pod: no engine ever ran, none exits.
      if (noGuest) throw error;
      setState("failed");
      resolveExit({ reason: "error", message: (e as Error)?.message ?? String(e) });
      throw error;
    },
  );
  // An on-demand pod's: pending until its attach, then that engine stage's (the next one's after a failed one).
  let resolveAttached: (() => void) | null = null;
  let rejectAttached: ((e: unknown) => void) | null = null;
  let guest: Promise<void> = onDemand ? new Promise<void>((res, rej) => ((resolveAttached = res), (rejectAttached = rej))) : guestUp(engineStage());
  guest.catch(() => {});
  let attaching: Promise<void> | null = null;
  /** An on-demand pod's attach (docs/design/attach-guest.md): the image's volumes, then the engine stage. */
  const attachGuest = (): Promise<void> => {
    if (disposed) return Promise.reject(new WebPodError("DISPOSED", "pod has been disposed"));
    if (guestState === "ready") return Promise.resolve();
    if (attaching) return attaching;
    if (!fs?.openVolumes) return Promise.reject(new WebPodError("EINVAL", 'guest "on-demand": the FS Worker\'s init needs volumes: "later" and an imageUrl (engine.fs as data does it)'));
    const again = guestState === "failed";
    if (again) agentReady = nextAgent();
    noGuest = false;
    setState("booting");
    mark("guest attached");
    const run = (async () => {
      await fs!.openVolumes!();
      mark("volumes opened");
      await planEngine();
      planResume();
      return engineStage();
    })();
    const up = guestUp(run);
    if (again || !resolveAttached) guest = up;
    else void up.then(resolveAttached, rejectAttached);
    attaching = up.finally(() => (attaching = null));
    attaching.catch(() => {});
    return attaching;
  };

  // The page going away (pagehide, or hidden: mobile browsers may end it without pagehide): the
  // guest's dirty pages to its disks, then the FS Worker's to storage. pagehide cannot wait, so the
  // FS Worker is asked at once too.
  const flush = () => {
    if (!fs) return;
    fs.flush();
    if (agent) void agent.sync().then(() => fs!.flush(), () => {});
  };
  const onVisibility = () => {
    if (globalThis.document?.visibilityState === "hidden") flush();
  };
  globalThis.addEventListener?.("pagehide", flush);
  globalThis.document?.addEventListener?.("visibilitychange", onVisibility);
  // Into the back/forward cache (bfcache.ts): the FS Worker closes the pod's stores now, their locks and handles,
  // after the host processes ended (late). The engine and the net Worker hold nothing of the pod's another page needs:
  // they go at the dispose once the page is back.
  const unhold = holdUntilPageCached({
    late: true,
    release: () => {
      if (fs && !fs.worker.stopNow()) options.onLog?.("warn", "the page went into the back/forward cache: the FS Worker did not close the pod's storage in time, another page of the pod may not boot until this one is gone");
    },
  });
  const unlisten = () => {
    globalThis.removeEventListener?.("pagehide", flush);
    globalThis.document?.removeEventListener?.("visibilitychange", onVisibility);
    unhold();
  };
  const freezePaths = options.freezePaths ?? ["/data"];
  const snapshotFs = fs;
  const snapshots: PodSnapshots | null = snapshotFs
    ? {
        async take(name, meta) {
          // A host-only pod: no data disk to freeze, the FS Worker's volumes (the workspace, the home share) only.
          if (noGuest) return snapshotFs.snapshots.take(name, meta);
          const ready = await withGuest();
          // The agent restarting meanwhile: its next process thaws the data disk, the snapshot may be torn.
          let restarted = false;
          const off = ready.onAgentRestart(() => (restarted = true));
          try {
            if (freezePaths.length > 0) await ready.freeze(freezePaths, 10000);
            try {
              const info = await snapshotFs.snapshots.take(name, meta);
              if (freezePaths.length > 0 && restarted) {
                await snapshotFs.snapshots.delete(name).catch(() => {});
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
        list: () => snapshotFs.snapshots.list(),
        delete: (name) => snapshotFs.snapshots.delete(name),
        export: (name) => snapshotFs.snapshots.export(name),
        import: (file, name) => snapshotFs.snapshots.import(file, name),
      }
    : null;
  const engineNow = (): PodHost => {
    if (!engine) throw new WebPodError("UNSUPPORTED", "the engine has not started yet: await pod.ready.guest");
    return engine;
  };
  return {
    get guest() {
      return guest;
    },
    get guestState() {
      return guestState;
    },
    onGuestState(listener) {
      stateListeners.add(listener);
      return () => stateListeners.delete(listener);
    },
    ...(onDemand ? { attachGuest } : {}),
    onGuest(listener) {
      guestListeners.add(listener);
      return () => guestListeners.delete(listener);
    },
    podCa,
    get agent() {
      return agent?.agent ?? "";
    },
    get session() {
      return agent?.session ?? 0;
    },
    onAgentRestart(listener) {
      if (agent) return agent.onAgentRestart(listener);
      // Subscribed to the agent once it is up (the guest's listeners run then).
      restartListeners.add(listener);
      return () => {
        restartListeners.delete(listener);
      };
    },
    listens: options.guest === false ? null : guestListens,
    get caSettled() {
      return caSettled;
    },
    get caInstalled() {
      return caInstalled;
    },
    fs: podFs,
    spawn: (req) =>
      agent
        ? agent.spawn(req)
        : deferredProcess(noGuest ? Promise.reject(new WebPodError("UNSUPPORTED", `${req.command}${req.pty ? " with a pty" : ""} needs the guest; ${noGuestWhy}`)) : withGuest().then((a) => a.spawn(req))),
    hostSessions: fs?.workspaceMount
      ? hostSessionsOf(fs, hostShares)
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
            ...(options.net.version ? { version: () => options.net!.version!() } : {}),
          }
        : null,
    get hostListen() {
      return agent?.hostListen ?? null;
    },
    get hostUnix() {
      return agent?.hostUnix ?? null;
    },
    get landlock() {
      return agent?.landlock ?? false;
    },
    get hostTrees() {
      if (!agent || !fs?.treesShare || !/(^|\s)mount-bind(\s|$)/.test(agent.agent)) return null;
      if (trees?.agent !== agent) trees = { agent, trees: guestTrees(fs.treesShare, agent) };
      return trees.trees;
    },
    get hostMode() {
      return agent?.hostMode ?? null;
    },
    get killPid() {
      return agent?.killPid ?? null;
    },
    installCa: async (pem) => (await withGuest()).installCa(pem),
    notifyChanges: async (changes) => (agent ? agent.notifyChanges(changes) : false),
    unwatched: () => agent?.unwatched?.() ?? false,
    // Before the guest there is nothing of it to sync.
    sync: async () => {
      if (agent) await agent.sync();
    },
    freeze: async (paths, timeoutMs) => (await withGuest()).freeze(paths, timeoutMs),
    thaw: async () => (await withGuest()).thaw(),
    reseed: async (unixMs, entropy) => (await withGuest()).reseed(unixMs, entropy),
    mount: async (source, target, fstype, mountOptions) => (await withGuest()).mount(source, target, fstype, mountOptions),
    snapshots,
    get bootedFrom() {
      return bootedFrom;
    },
    async snapshotMemory(name, meta = {}) {
      const ready = await withGuest();
      const host = engineNow();
      if (!host.qmp || host.ram.length !== 1 || !snapshotFs) throw new WebPodError("UNSUPPORTED", "engine or FS Worker cannot take memory snapshots");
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
        const reply = await snapshotFs.worker.request(
          { type: "snapshot-memory", name, ...snapshotFs.worker.engineMemory(host.memory), ramOffset: ram.offset, ramSize: ram.size, deviceState, meta: bound },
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
    podId: fs?.podId ?? null,
    get host() {
      return engineNow();
    },
    ...(options.guest === false ? {} : { console: { readable: consoleOut.readable, writable: consoleIn.writable } }),
    exited,
    get timeline() {
      return timeline.events;
    },
    // (before the host stage is done, a connection waits for the net Worker, and fails with what failed it)
    net: options.net?.openPort
      ? {
          openPort: (port) =>
            void hostStage.then(
              () => options.net!.openPort!(port),
              (e) => {
                port.postMessage({ t: "error", message: String((e as Error)?.message ?? e) });
                port.close();
              },
            ),
        }
      : null,
    hostStage,
    async dispose({ deleteStorage = false } = {}) {
      if (disposed) return;
      disposed = true;
      unlisten();
      // The page going into the back/forward cache meanwhile (the FS Worker may store for seconds at stop): it is
      // terminated there, what it stores cut, not frozen with the pod's storage (bfcache.ts).
      const cached = (e: Event) => void ((e as PageTransitionEvent).persisted && fs?.worker.stopNow());
      globalThis.addEventListener?.("pagehide", cached);
      try {
        rejectGuest(new WebPodError("DISPOSED", "pod has been disposed"));
        if (agent) await agent.dispose().catch(() => {});
        // The engine stage, if it is still going, ends at its next step (an engine starting is stopped once it has).
        await engine?.stop().catch(() => {});
        // (deleteStorage: the pod's storage is deleted next, nothing to store for its next boot)
        const store = !deleteStorage;
        await Promise.all([fs ? (fs.release?.({ store }) ?? fs.worker.stop(undefined, { quick: !store })) : null, options.net?.release?.()].map((p) => p?.catch(() => {})));
      } finally {
        globalThis.removeEventListener?.("pagehide", cached);
      }
      // An open port's handler would keep this pod, with its engine's memory, for as long as the page lives.
      for (const p of pagePorts) p.close?.();
      void consoleReader.cancel().catch(() => {});
    },
  } satisfies StagedEngineBackend & PodBackend;
}

/** Host processes' 9P sessions of the FS Worker's workspace and host shares. */
function hostSessionsOf(fs: FsWorkerAttachment, hostShares: { id: string; mountPoint: string }[]): HostSessions {
  return {
    workspace: fs.workspaceMount!,
    localPaths: fs.shares.find((s) => !s.host)?.localPaths ?? [],
    open: (client, identity) => fs.openHostSession(client, identity),
    shares: hostShares.map((h) => ({ prefix: h.mountPoint, open: (client: string, identity: HostIdentity) => fs.openHostSession(`${client}@${h.id}`, identity, h.id) })),
    // Another tab of the pod holds the workspace (shareTabs) until this one takes it over.
    held: () => fs.ephemeral?.workspace !== "shared",
    onHeld: (listener: () => void) => fs.onWorkspaceHeld?.(listener) ?? (() => {}),
  };
}

/** A host share's page view replays nothing in the guest (a function of its own: a closure would keep the boot's scope). */
const noPageChanges = () => {};

/** How long a boot waits for the FS Worker's boot-snapshot-ready (an older one does not answer it): then it imports. */
const BOOT_READY_MS = 2000;

/**
 * How much of the boot snapshot of `key` the FS Worker's store has: all of it (`complete`: it said so after an import of
 * it), its hot set (`hot`: a page gone as its RAM came in), or neither (null).
 */
async function bootSnapshotReady(fs: FsWorkerAttachment, key: string): Promise<"complete" | "hot" | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), BOOT_READY_MS)));
  try {
    const asked = fs.worker.request({ type: "boot-snapshot-ready", name: BOOT_SNAPSHOT, key }, (m) => m.type === "boot-snapshot-ready").then((m) => (m.ready === true ? "complete" : m.hot === true ? "hot" : null), () => null);
    return await Promise.race([asked, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetches the image's boot snapshot into the pod's store for its next boot (after a cold boot, in the background): the
 * FS Worker starts once its devices are quiet, downloads what its store lacks at low priority, stores it as it comes and
 * keeps it complete (boot-snapshot-ready). One that makes no progress for downloadStallMs, or the pod's end, leaves what
 * it stored to the next.
 */
function fetchForNextBoot(fs: FsWorkerAttachment, url: string, key: string, options: BootEngineOptions, disposed: () => boolean): void {
  fs.worker.request({ type: "fetch-boot-snapshot", url, name: BOOT_SNAPSHOT, key, background: true }, (m) => m.type === "boot-snapshot", [], { downloadStallMs: options.downloadStallMs ?? 30000 }).then(
    (r) => options.onLog?.("info", `boot snapshot ${url}: fetched for the next boot (${Math.round(Number(r.fetchedBytes ?? 0) / 1e5) / 10} MB)`),
    (e) => void (disposed() || options.onLog?.("info", `boot snapshot ${url}: not fetched for the next boot (${(e as Error).message})`)),
  );
}

/** What the engine stage takes from the devices stage. */
interface StageDevices {
  fs: FsWorkerAttachment | undefined;
  /** Mounts the agent itself routes (none: the backend's router has them). */
  mounts: Record<string, PodFs | null>;
  workspaceFs: Partial<WorkspaceFs> | undefined;
  /** An engine started: its console. */
  onEngine(host: PodHost, console: ByteChannel): void;
  /** The engine's download made progress. */
  onEngineDownload?(): void;
  timeline: { t0: number; events: BootEvent[] };
  isDisposed(): boolean;
}

/** The engine stage's result: the guest is up. */
interface GuestUp {
  host: PodHost;
  agent: AgentBackend;
  bootedFrom: "cold" | "snapshot";
  caSettled: Promise<string[]> | null;
  caInstalled: Promise<void> | null;
  /** The FS Worker restored the guest's 9P session with a memory snapshot: its mounts (and watchers) stayed. */
  workspaceSession: boolean;
}

/**
 * A host-only pod's file system outside its mounts: nothing there (ENOENT), nothing can be made (EROFS); `/` lists
 * the mount points' first components.
 */
function noGuestRoot(mountPoints: string[], why: string): PodFs {
  const tops = [...new Set(mountPoints.map((m) => m.split("/")[1]).filter((n): n is string => !!n))].sort();
  const absent = (path: string) => new WebPodError("ENOENT", `${path}: no such file or directory (${why}: only ${mountPoints.join(", ")})`);
  const readOnly = (path: string) => new WebPodError("EROFS", `${path}: read-only file system (${why}: only ${mountPoints.join(", ")})`);
  const isRoot = (path: string) => path.replace(/\/+$/, "") === "";
  const rootStat = { type: "dir" as const, size: 0, mode: 0o40755, mtime: 0 };
  return {
    readFile: (async (path: string) => {
      throw isRoot(path) ? new WebPodError("EISDIR", `${path}: is a directory`) : absent(path);
    }) as PodFs["readFile"],
    createReadStream: (path) =>
      new ReadableStream({
        start(c) {
          c.error(absent(path));
        },
      }),
    writeFile: async (path) => {
      throw readOnly(path);
    },
    readdir: async (path) => {
      if (isRoot(path)) return tops.map((name) => ({ name, type: "dir" as const }));
      throw absent(path);
    },
    mkdir: async (path, o) => {
      if (isRoot(path) && o?.recursive) return;
      throw readOnly(path);
    },
    rm: async (path, o) => {
      if (o?.force && !isRoot(path)) return;
      throw isRoot(path) ? readOnly(path) : absent(path);
    },
    stat: async (path) => {
      if (isRoot(path)) return rootStat;
      throw absent(path);
    },
    lstat: async (path) => {
      if (isRoot(path)) return rootStat;
      throw absent(path);
    },
    rename: async (from) => {
      throw absent(from);
    },
    chmod: async (path) => {
      throw isRoot(path) ? readOnly(path) : absent(path);
    },
    symlink: async (_target, path) => {
      throw readOnly(path);
    },
    readlink: async (path) => {
      throw absent(path);
    },
    watch: async (path) => {
      throw absent(path);
    },
    sync: async () => {},
  };
}

/** A PodFs whose calls wait for `get` (the agent's, once the guest is up), and reject with what it rejects with. */
/** A PodFs whose calls go to what `current()` is at each (an on-demand pod's root: before its attach, and after). */
function switchedFs(current: () => PodFs): PodFs {
  return new Proxy({} as PodFs, {
    get: (_, k) => {
      const fs = current() as unknown as Record<PropertyKey, unknown>;
      const v = fs[k];
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(fs) : v;
    },
    has: (_, k) => k in current(),
  });
}

function deferredFs(get: () => Promise<PodFs>): PodFs {
  const call =
    <K extends keyof PodFs>(name: K) =>
    async (...args: unknown[]) =>
      ((await get())[name] as (...a: unknown[]) => Promise<unknown>)(...args);
  return {
    readFile: call("readFile") as PodFs["readFile"],
    createReadStream(path) {
      let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
      return new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            reader ??= (await get()).createReadStream(path).getReader();
            const { done, value } = await reader.read();
            if (done) controller.close();
            else controller.enqueue(value);
          },
          cancel: (reason) => reader?.cancel(reason),
        },
        { highWaterMark: 0 },
      );
    },
    writeFile: call("writeFile") as PodFs["writeFile"],
    readdir: call("readdir") as PodFs["readdir"],
    mkdir: call("mkdir") as PodFs["mkdir"],
    rm: call("rm") as PodFs["rm"],
    stat: call("stat") as PodFs["stat"],
    lstat: call("lstat") as PodFs["lstat"],
    rename: call("rename") as PodFs["rename"],
    chmod: call("chmod") as PodFs["chmod"],
    symlink: call("symlink") as PodFs["symlink"],
    readlink: call("readlink") as PodFs["readlink"],
    watch: call("watch") as PodFs["watch"],
    // Nothing of the guest to sync before it is up.
    sync: async () => {
      await (await get().catch(() => null))?.sync?.();
    },
  };
}

/**
 * A process that starts once `started` resolves (a guest one, before the guest is up): its pid, output and exit
 * come from it then; what is written to its stdin meanwhile waits; a kill before it started is sent once it has.
 */
export function deferredProcess(started: Promise<BackendProcess>): BackendProcess {
  const stdin = new TransformStream<Uint8Array, Uint8Array>();
  const stdout = new TransformStream<Uint8Array, Uint8Array>();
  const stderr = new TransformStream<Uint8Array, Uint8Array>();
  started.then(
    (p) => {
      void stdin.readable.pipeTo(p.stdin).catch(() => {});
      void p.stdout.pipeTo(stdout.writable).catch(() => {});
      void p.stderr.pipeTo(stderr.writable).catch(() => {});
    },
    (e) => {
      void stdin.readable.cancel(e).catch(() => {});
      void stdout.writable.abort(e).catch(() => {});
      void stderr.writable.abort(e).catch(() => {});
    },
  );
  const exit = started.then((p) => p.exit);
  exit.catch(() => {});
  const pid = started.then((p) => p.pid);
  pid.catch(() => {});
  return {
    pid,
    stdin: stdin.writable,
    stdout: stdout.readable,
    stderr: stderr.readable,
    exit,
    kill: async (signal) => (await started).kill(signal),
    resize: async (size) => (await started).resize(size),
  };
}

/** The go of the initramfs' hold (engines/qemu-wasm/guest/init): the wall clock, and 32 bytes for the guest's RNG. */
function goLine(): Uint8Array {
  const entropy = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
  return new TextEncoder().encode(`go ${Date.now()} ${entropy}\n`);
}

async function bootEngine(
  config: PodConfig,
  options: BootEngineOptions,
  devices: StageDevices,
  snapshot: string | undefined,
  preparing: Promise<PreparedEngine> | undefined,
  tbSize: number,
  /** A boot snapshot being imported (and restored): the devices attach once it is. */
  imported?: Promise<void>,
  /** The snapshot was taken at the initramfs' hold (boot.json `point` "pre-root"): its go once it resumes. */
  preRoot = false,
): Promise<GuestUp> {
  const fsAttachment = devices.fs;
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
  const blocks = [...(fsAttachment?.blocks ?? []), ...extraBlocks];
  const prepared = preparing ? await preparing : undefined;
  if (devices.isDisposed()) {
    prepared?.terminate();
    stall.off();
    throw new WebPodError("DISPOSED", "pod has been disposed");
  }
  const host = await PodHost.start({
    prepared,
    incoming: snapshot !== undefined,
    manifestUrl: options.manifestUrl!,
    memoryBytes: config.memoryBytes,
    cpus: config.cpus,
    cmdline: options.cmdline,
    kernelCmdline: options.kernelCmdline,
    net: options.net,
    blocks,
    shares: fsAttachment?.shares,
    createWorker: options.createWorker,
    loadManifest: options.loadManifest,
    onLog: options.onLog,
    bootTimeoutMs: options.engineTimeoutMs,
    downloadStallMs: options.downloadStallMs,
    downloads: fsAttachment?.worker,
    onDownload: devices.onEngineDownload,
    tbSize,
    constrained: constrainedDevice(),
    pumps: options.pumps,
    createPumpWorker: options.createPumpWorker,
    ...(options.engineStartStallMs !== undefined ? { startStallMs: options.engineStartStallMs } : {}),
    beforeAttach: imported && stall.race(imported),
    timeline: devices.timeline,
  }).catch((e: unknown) => {
    stall.off();
    throw e;
  });
  // The pod was disposed while the engine started: it goes too.
  if (devices.isDisposed()) {
    stall.off();
    await host.stop();
    throw new WebPodError("DISPOSED", "pod has been disposed");
  }
  // The initramfs' hold before the data disk waits for the host's go (engines whose manifest's features have hold):
  // the wall clock, and entropy for the kernel's RNG (a boot snapshot's RAM is every pod's). A snapshot taken there
  // holds once it resumes; a cold boot once pre-root is on the console (its agent port open: the engine passes nothing
  // before).
  let onHold: (() => void) | undefined;
  const holds = snapshot === undefined ? host.manifest.features?.includes("hold") === true && blocks.some((b) => b.serial === "webpod-root") : preRoot;
  const held = !holds ? undefined : snapshot !== undefined ? Promise.resolve() : new Promise<void>((resolve) => (onHold = resolve));
  // Watch the console from the first byte: boot milestones (first output, "webpod: ..." lines from
  // the initramfs) until the agent says hello, and onConsole for as long as it is set.
  const [mine, theirs] = host.console.readable.tee();
  devices.onEngine(host, { readable: theirs, writable: host.console.writable });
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
        if (onHold && /^webpod: t=\S+ pre-root$/.test(text)) {
          onHold();
          onHold = undefined;
        }
      }
      if (line.length > 4096) line = line.slice(-4096);
    }
  })().catch(() => {});
  // The FS Worker restored the guest's 9P session with the snapshot: its mounts stay valid.
  let workspaceSession = false;
  // A resumed guest's RAM that cannot all come in (lazy-ram) ends its engine: until this boot is done that is the
  // boot's error (the engine stage then boots cold: nothing of the pod's ran in the guest yet), after it the pod's.
  let ramFailed: string | undefined;
  let offLazyRam: (() => void) | undefined;
  let booted = false;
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
        { type: "restore-memory", name: snapshot, ...fsAttachment.worker.engineMemory(host.memory), ramOffset: ram.offset, ramSize: ram.size, meta, fresh: true, ...(ram.lazy ? { lazyOffset: ram.lazy } : {}) },
        (m) => m.type === "memory-restored" && m.name === snapshot,
      );
      const lazy = restored.lazy as { missing: number; bytes?: number } | undefined;
      if (lazy && lazy.missing > 0) {
        // The guest runs as the rest of its RAM comes in; if it cannot all come in, its engine ends saying why.
        host.mark(`ram restored (lazily: ${lazy.missing} chunks, ${Math.round(Number(lazy.bytes ?? 0) / 1e5) / 10} MB to load)`);
        offLazyRam = fsAttachment.onLazyRam?.((m) => {
          if (m.name !== snapshot) return;
          // The network gone while the RAM comes in: the guest waits for it (where its RAM is not in), not ended.
          if (m.type === "ram-offline") {
            host.mark("ram waits for the network");
            options.onLog?.("warn", "guest RAM: the network is gone; the guest waits for the rest of its RAM until it is back");
            return;
          }
          if (m.type === "ram-online") {
            host.mark(`ram network back (${Math.round(Number(m.ms ?? 0))} ms)`);
            return;
          }
          offLazyRam?.();
          if (m.type === "ram-loaded") host.mark(`ram loaded (${Math.round(Number(m.ms ?? 0))} ms, ${Number(m.waits ?? 0)} waits, ${Math.round(Number(m.waitMs ?? 0) / 100) / 10} s waited)`);
          else {
            // (during the boot, the boot's error says it)
            if (booted) options.onLog?.("warn", String(m.message));
            else ramFailed = String(m.message);
            host.fail(String(m.message));
          }
        });
      } else host.mark("ram restored");
      workspaceSession = restored.workspaceSession === true;
      await host.engineFs("write", STATE_FILE, new Uint8Array(restored.deviceState as Uint8Array));
      host.mark("device state written");
      await host.qmp.execute("migrate-set-capabilities", { capabilities: [{ capability: "x-ignore-shared", state: true }] });
      await host.qmp.execute("migrate-incoming", { uri: `file:${STATE_FILE}` });
      host.mark("migrate-incoming");
      // A lazy restore's device state loads as the RAM it touches comes in: until that RAM's own wait gives up (30 s
      // without progress), which ends the engine saying so.
      await qmpUntil(host, "query-status", (r) => {
        if (r.status === "paused" || r.status === "postmigrate") void host.qmp!.execute("cont").catch(() => {});
        return r.status === "running";
      }, lazy && lazy.missing > 0 ? 60000 : undefined);
      host.mark("resumed");
    } catch (e) {
      stall.off();
      offLazyRam?.();
      const failed = await bootError(e, host, ramFailed);
      await host.stop();
      throw failed;
    }
  }
  let agent: AgentBackend | undefined;
  const workspaceFs = devices.workspaceFs;
  let caSettled: Promise<string[]> | null = null;
  let caInstalled: Promise<void> | null = null;
  try {
    // TLS interception: the net Worker's CA unless the caller brings one.
    const caCertificate = options.caCertificate ?? ((await options.net?.caCertificate?.()) || undefined);
    const a = await stall.race(createAgentBackend({
      transport: host.agent,
      mounts: devices.mounts,
      helloTimeoutMs: options.bootTimeoutMs ?? 120000,
      // A cold boot reads the image as it goes: on a slow network its downloads take longer.
      helloDownloads: fsAttachment ? { stallMs: options.downloadStallMs ?? 30000, worker: fsAttachment.worker } : undefined,
      resume: snapshot !== undefined && !preRoot,
      preface: held?.then(goLine),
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
    offLazyRam?.();
    const failed = withLastStep(await bootError(e, host, ramFailed), host);
    await host.stop();
    throw failed;
  } finally {
    watchingBoot = false;
    stall.off();
  }
  host.mark("agent hello");
  booted = true;
  return { host, agent: agent!, bootedFrom: snapshot !== undefined ? "snapshot" : "cold", caSettled, caInstalled, workspaceSession };
}
