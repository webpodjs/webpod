import { type AgentBackend, createAgentBackend } from "../agent/backend.js";
import type { PodBackend, PodConfig, PodFs } from "../types.js";
import type { ByteChannel } from "./channel.js";
import { type BlockAttachment, type EngineWorker, type EngineExit, type EngineManifest, type NetAttachment, PodHost } from "./controller.js";
import type { NetPortSink } from "./devices.js";

export interface EngineOptions {
  /** URL of the engine build's manifest (docs/host-engine.md §2). */
  manifestUrl: string;
  cmdline?: string;
  /** E.g. `netWorker(url)`; when it can take page connections (`openPort`), `backend.net` exposes it. */
  net?: NetAttachment & Partial<NetPortSink>;
  /** E.g. `await fsWorker(url, spec)`, or a function producing them (run before the engine boots). */
  blocks?: BlockAttachment[] | (() => Promise<BlockAttachment[]>);
  /** Pod CA certificate for TLS interception, installed once the agent is up. */
  caCertificate?: string;
  /** Subtrees served outside the agent, e.g. the OPFS workspace. */
  mounts?: Record<string, PodFs>;
  createWorker?: (url: string, type: "classic" | "module") => EngineWorker;
  loadManifest?: (url: string) => Promise<EngineManifest>;
  onLog?: (level: string, text: string) => void;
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
}

/** Boots the engine and connects to the guest agent: the backend `Pod.boot({ engine })` uses. */
export async function createEngineBackend(config: PodConfig, options: EngineOptions): Promise<EngineBackend> {
  const host = await PodHost.start({
    manifestUrl: options.manifestUrl,
    memoryBytes: config.memoryBytes,
    cpus: config.cpus,
    cmdline: options.cmdline,
    net: options.net,
    blocks: typeof options.blocks === "function" ? await options.blocks() : options.blocks,
    createWorker: options.createWorker,
    loadManifest: options.loadManifest,
    onLog: options.onLog,
    bootTimeoutMs: options.engineTimeoutMs,
  });
  let agent: AgentBackend;
  try {
    agent = await createAgentBackend({
      transport: host.agent,
      caCertificate: options.caCertificate,
      mounts: options.mounts,
      helloTimeoutMs: options.bootTimeoutMs ?? 120000,
    });
  } catch (e) {
    await host.stop();
    throw e;
  }
  return {
    get agent() {
      return agent.agent;
    },
    get caSettled() {
      return agent.caSettled;
    },
    fs: agent.fs,
    spawn: (req) => agent.spawn(req),
    installCa: (pem) => agent.installCa(pem),
    notifyChanges: (changes) => agent.notifyChanges(changes),
    host,
    console: host.console,
    exited: host.exited,
    net: options.net?.openPort ? { openPort: (port) => options.net!.openPort!(port) } : null,
    async dispose() {
      await agent.dispose();
      await host.stop();
    },
  } satisfies EngineBackend & PodBackend;
}
