import { type AgentBackend, createAgentBackend } from "../agent/backend.js";
import type { PodBackend, PodConfig, PodFs } from "../types.js";
import type { ByteChannel } from "./channel.js";
import { type BlockAttachment, type EngineWorker, type EngineExit, type EngineManifest, type NetAttachment, PodHost } from "./controller.js";
import type { FsEphemeral, FsWorkerAttachment, NetPortSink } from "./devices.js";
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
  /** Page -> guest connections (preview, pod.fetch), when the net device supports them. */
  readonly net: NetPortSink | null;
  /** Why storage is not persistent, as reported by the FS Worker (null without one). */
  readonly storage: FsEphemeral | null;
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
  let consoleChannel = host.console;
  if (options.onConsole) {
    const [mine, theirs] = host.console.readable.tee();
    consoleChannel = { readable: theirs, writable: host.console.writable };
    const reader = mine.getReader();
    void (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        options.onConsole!(value);
      }
    })().catch(() => {});
  }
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
  }
  const ready = agent;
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
    storage: options.fs?.ephemeral ?? null,
    host,
    console: consoleChannel,
    exited: host.exited,
    net: options.net?.openPort ? { openPort: (port) => options.net!.openPort!(port) } : null,
    async dispose() {
      await ready.dispose();
      await host.stop();
    },
  } satisfies EngineBackend & PodBackend;
}
