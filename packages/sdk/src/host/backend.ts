import { type AgentBackend, createAgentBackend } from "../agent/backend.js";
import type { PodBackend, PodConfig, PodFs } from "../types.js";
import type { ByteChannel } from "./channel.js";
import { type BlockAttachment, type BootEvent, type EngineWorker, type EngineExit, type EngineManifest, type NetAttachment, PodHost } from "./controller.js";
import type { FsEphemeral, FsWorkerAttachment, NetPortSink, SnapshotInfo } from "./devices.js";
import type { FsEvent } from "../types.js";
import { createWorkspaceFs } from "../fs/workspace.js";
import type { NetworkOptions } from "../net/options.js";

export interface EngineOptions {
  /** URL of the engine build's manifest (docs/host-engine.md §2). */
  manifestUrl: string;
  cmdline?: string;
  /** E.g. `netWorker(url)`; when it can take page connections (`openPort`), `backend.net` exposes it. */
  net?: NetAttachment & Partial<NetPortSink> & {
    configure?(network: NetworkOptions, caKey?: string | null): void;
    caCertificate?(): Promise<string>;
  };
  /** Guest networking options, applied to `net` before it attaches (`Pod.boot({ network })`). */
  network?: NetworkOptions;
  /** The FS Worker: `await fsWorker(url, spec)` (disks and shared workspace). */
  fs?: FsWorkerAttachment;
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
  /** Subtrees served outside the agent, e.g. the OPFS workspace. */
  mounts?: Record<string, PodFs>;
  createWorker?: (url: string, type: "classic" | "module") => EngineWorker;
  loadManifest?: (url: string) => Promise<EngineManifest>;
  onLog?: (level: string, text: string) => void;
  /** Guest console output from the first byte, e.g. to show boot messages (pod.console still gets everything). */
  onConsole?: (bytes: Uint8Array) => void;
  /** Milliseconds until the engine reports its channels. Default 60000. */
  engineTimeoutMs?: number;
  /** Milliseconds from channels to the agent's hello (guest boot). Default 120000. */
  bootTimeoutMs?: number;
}

export interface EngineBackend extends AgentBackend {
  readonly host: PodHost;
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
}

/** Disk snapshots of a running Pod: `take` freezes the guest's data file system around it. */
export interface PodSnapshots {
  take(name: string, meta?: Record<string, unknown>): Promise<SnapshotInfo>;
  list(): Promise<SnapshotInfo[]>;
  delete(name: string): Promise<boolean>;
  export(name: string): Promise<File>;
  import(file: Blob, name?: string): Promise<SnapshotInfo>;
}

/** Boots the engine and connects to the guest agent: the backend `Pod.boot({ engine })` uses. */
export async function createEngineBackend(config: PodConfig, options: EngineOptions): Promise<EngineBackend> {
  // The persistent volume name keys the pod CA too, so its fingerprint survives reboots.
  if (options.network || config.persist) options.net?.configure?.(options.network ?? {}, config.persist);
  const host = await PodHost.start({
    manifestUrl: options.manifestUrl,
    memoryBytes: config.memoryBytes,
    cpus: config.cpus,
    cmdline: options.cmdline,
    net: options.net,
    blocks: [...(options.fs?.blocks ?? []), ...((typeof options.blocks === "function" ? await options.blocks() : options.blocks) ?? [])],
    shares: options.fs?.shares,
    createWorker: options.createWorker,
    loadManifest: options.loadManifest,
    onLog: options.onLog,
    bootTimeoutMs: options.engineTimeoutMs,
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
  let agent: AgentBackend | undefined;
  const mounts = { ...options.mounts };
  const workspace = options.fs?.workspaceMount;
  if (workspace) {
    const { port1, port2 } = new MessageChannel();
    options.fs!.openPort(port2);
    mounts[workspace] = (options.createWorkspaceFs ?? createWorkspaceFs)(port1, {
      onPageChanges: (events) => void agent?.notifyChanges(events).catch(() => {}),
    });
  }
  try {
    // TLS interception: the net Worker's CA unless the caller brings one.
    const caCertificate = options.caCertificate ?? ((await options.net?.caCertificate?.()) || undefined);
    agent = await createAgentBackend({
      transport: host.agent,
      caCertificate,
      mounts,
      helloTimeoutMs: options.bootTimeoutMs ?? 120000,
    });
  } catch (e) {
    await host.stop();
    throw e;
  } finally {
    watchingBoot = false;
  }
  host.mark("agent hello");
  const ready = agent;
  const fs = options.fs;
  const freezePaths = options.freezePaths ?? ["/data"];
  const snapshots: PodSnapshots | null = fs
    ? {
        async take(name, meta) {
          if (freezePaths.length > 0) await ready.freeze(freezePaths, 10000);
          try {
            return await fs.snapshots.take(name, meta);
          } finally {
            if (freezePaths.length > 0) await ready.thaw().catch(() => {});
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
    get caSettled() {
      return ready.caSettled;
    },
    fs: ready.fs,
    spawn: (req) => ready.spawn(req),
    installCa: (pem) => ready.installCa(pem),
    notifyChanges: (changes) => ready.notifyChanges(changes),
    freeze: (paths, timeoutMs) => ready.freeze(paths, timeoutMs),
    thaw: () => ready.thaw(),
    reseed: (unixMs, entropy) => ready.reseed(unixMs, entropy),
    mount: (source, target, fstype, options) => ready.mount(source, target, fstype, options),
    snapshots,
    storage: options.fs?.ephemeral ?? null,
    host,
    console: consoleChannel,
    exited: host.exited,
    timeline: host.timeline,
    net: options.net?.openPort ? { openPort: (port) => options.net!.openPort!(port) } : null,
    async dispose() {
      await ready.dispose();
      await host.stop();
    },
  } satisfies EngineBackend & PodBackend;
}
