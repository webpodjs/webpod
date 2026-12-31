import { withAsyncIterator } from "./streams.js";
import { WebPodError } from "./errors.js";
import { notIsolated } from "./isolation.js";
import { excluder } from "./fs/glob.js";
import { ProcessOutput } from "./output.js";
import type {
  AgentRestart,
  BackendProcess,
  BootOptions,
  DroppedOutput,
  ExecOptions,
  ExecResult,
  IsolationMode,
  PodBackend,
  PodConfig,
  PodFs,
  PodListen,
  PodListenChange,
  PodListens,
  PodProcess,
  ProcessIpc,
  SpawnOptions,
} from "./types.js";
import { parseSize } from "./units.js";
import { connectOverPort, fetchOverPort } from "./net/client.js";
import type { PodSocket } from "./net/client.js";
import { DEFAULT_PREVIEW_RELAY, exposePort, unexposePod, unexposePort } from "./net/preview.js";
import { holdUntilPageCached, type PodReleased } from "./bfcache.js";
import type { ExposeOptions } from "./net/preview.js";
import type { NetPortSink } from "./net/protocol.js";
import { CookieJar } from "./net/cookies.js";
import { PodWebSocket, type PodWebSocketOptions } from "./net/websocket.js";

/** Inbound networking: reach services running in the guest. */
export interface PodNet {
  /**
   * Serve guest port `port` to the page: returns a URL for iframes or links, served by the preview
   * service worker: the root of the preview's own origin (`https://<id>.webpodsandbox.top/`, a relay
   * with `{id}` in its host name), else `.../__webpod/<podId>/<port>/` (a preview origin that
   * previews share, or this page's origin).
   */
  expose(port: number, options?: ExposeOptions): Promise<string>;
  /**
   * Withdraw the preview of guest port `port` that `expose` gave: its URL, in previews already open too, is answered as
   * that of a pod that is not exposed (503, `x-webpod-error: pod-not-running`), a WebSocket to the port from a preview
   * fails; the pod's other ports keep their previews. `expose` serves it again, at the same URL. Again: nothing more.
   */
  unexpose(port: number): void;
  /** Raw TCP connection to a guest port. Rejects with ECONNREFUSED if nothing listens. */
  connect(port: number): Promise<PodSocket>;
  /**
   * A WebSocket to a server of the pod (`ws://localhost:PORT/path`), with the browser's WebSocket API, on a TCP
   * connection through the net Worker; its handshake carries the pod's cookies (`cookies`) and the jar keeps those it
   * sets. `options.headers`: more handshake headers (an Origin, ...). Throws EINVAL for another URL.
   */
  webSocket(url: string | URL, protocols?: string | string[], options?: PodWebSocketOptions): WebSocket;
  /**
   * The pod's cookie jar: the cookies the pod's servers set in answers to `pod.fetch` and `pod.net.webSocket`, sent
   * back to them as a browser would (by host and port, path, expiry). A browser's fetch() cannot carry them: Cookie and
   * Set-Cookie are not the page's to read or set. Kept as long as the Pod object.
   */
  readonly cookies: CookieJar;
  /**
   * `listen`: a process of the pod (a host process, or the guest's with an agent that watches its listeners) listens
   * on a TCP port; `close`: that listener is gone. A new `listen` listener first gets one for each port open then (the
   * guest's once its first answer came). Returns the unsubscribe.
   */
  on(event: "listen" | "close", listener: (e: PodListen) => void): () => void;
  /** The pod's listening TCP ports now. */
  listening(): Promise<PodListen[]>;
}

const listenKey = (e: PodListen) => `${e.runner}|${e.address}|${e.port}`;

/**
 * pod.net's listening ports: one table of what its sources report (the host processes', the backend's), watched only
 * while someone listens; each change once.
 */
class ListenTable {
  readonly #sources: () => PodListens[];
  readonly #listeners = { listen: new Set<(e: PodListen) => void>(), close: new Set<(e: PodListen) => void>() };
  readonly #table = new Map<string, PodListen>();
  #stop: (() => void)[] | null = null;

  constructor(sources: () => PodListens[]) {
    this.#sources = sources;
  }

  on(event: "listen" | "close", listener: (e: PodListen) => void): () => void {
    if (event !== "listen" && event !== "close") throw new WebPodError("EINVAL", `unknown pod.net event: ${String(event)}`);
    const set = this.#listeners[event];
    set.add(listener);
    if (!this.#stop) this.#stop = this.#sources().map((s) => s.watch((c) => this.#change(c)));
    else if (event === "listen") {
      const open = [...this.#table.values()];
      queueMicrotask(() => {
        for (const e of open) if (set.has(listener) && this.#table.get(listenKey(e)) === e) this.#call(listener, e);
      });
    }
    return () => {
      if (!set.delete(listener) || this.#listeners.listen.size + this.#listeners.close.size > 0) return;
      for (const stop of this.#stop ?? []) stop();
      this.#stop = null;
      this.#table.clear();
    };
  }

  async listening(): Promise<PodListen[]> {
    const all = new Map<string, PodListen>();
    for (const list of await Promise.all(this.#sources().map((s) => s.snapshot()))) for (const e of list) all.set(listenKey(e), e);
    return [...all.values()];
  }

  /** The pod goes: no more events. */
  dispose(): void {
    for (const stop of this.#stop ?? []) stop();
    this.#stop = null;
    this.#table.clear();
    this.#listeners.listen.clear();
    this.#listeners.close.clear();
  }

  #change(c: PodListenChange): void {
    const { type, ...e } = c;
    const key = listenKey(e);
    const had = this.#table.get(key);
    if (type === "listen") {
      if (had) return;
      this.#table.set(key, e);
      for (const f of [...this.#listeners.listen]) this.#call(f, e);
    } else if (had) {
      this.#table.delete(key);
      for (const f of [...this.#listeners.close]) this.#call(f, had);
    }
  }

  #call(f: (e: PodListen) => void, e: PodListen): void {
    try {
      f({ ...e });
    } catch (err) {
      queueMicrotask(() => {
        throw err;
      });
    }
  }
}

function randomId(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (c?.randomUUID) return c.randomUUID().replace(/-/g, "").slice(0, 16);
  return Math.random().toString(16).slice(2, 18);
}
import { type StagedEngineBackend, startEngineBackend } from "./host/backend.js";
import { HostExecController, type HostExecSide, type PodHostExec, refusedProcess } from "./host-exec/controller.js";
import { noIpcHere, processIpc } from "./host-exec/ipc.js";
import { PendingHostExec } from "./host-exec/pending.js";
import { engineFromSpecs } from "./exec/options.js";
import { type PodShare, type ShareOptions, podShare, servePodShare, shareOptions } from "./exec/share.js";
import { type RemoteBackend, attachRemote, bootRemote, deleteRemoteSharedStorage, deleteRemoteStorage, listRemoteSharedStorage, listRemoteStorage, sameSiteExecution } from "./exec/client.js";
import { type DeleteSharedStorageOptions, type DeleteStorageOptions, type ListSharedStorageOptions, type ListStorageOptions, type PodStorageInfo, type SharedStorageInfo, deleteLocalSharedStorage, deleteLocalStorage, listLocalSharedStorage, listLocalStorage } from "./storage.js";
import { forgetStorage, noteStorage, originOf } from "./storage-registry.js";
import type { FsEphemeral } from "./host/devices.js";
import { VERSION } from "./version.js";
import { DEFAULT_TOOLS, podTools, type PodTools } from "./tools.js";
import { imageToResolve, resolvedPodId } from "./images.js";
import { resolveExecutionOrigin } from "./exec/namespace.js";

/**
 * The SDK's own execution origin for this version (docs/deploy.md, "Execution origin"): where pods
 * with host processes run by default (Pod.defaultExecutionOrigin). Its assets are under the same
 * version: relative to this page, ../engine/, ../fs-worker/, ../net-worker/, ../host-exec/.
 */
export const DEFAULT_EXECUTION_ORIGIN = `https://webpodexec.top/webpod/v${VERSION}/sdk/exec-frame.html`;

/**
 * The SDK's execution origin namespaced by its embedder (docs/deploy.md, "An execution origin per embedder"):
 * `https://<key>.webpodexec.top/...`, the key of the page that boots the pod in place of {key}. Its storage is that
 * page's origin's, apart from other pages of the same top-level site. For `executionOrigin` or
 * `Pod.defaultExecutionOrigin`; pods of the default one do not move there.
 */
export const NAMESPACED_EXECUTION_ORIGIN = `https://{key}.webpodexec.top/webpod/v${VERSION}/sdk/exec-frame.html`;

/** Where each LAN of this page lives: pods on one LAN must run in the same place. */
const lanPlaces = new Map<string, { place: string; pods: number }>();

function claimLan(options: BootOptions, place: string): (() => void) | null {
  const lan = options.network?.lan;
  const name = typeof lan === "string" ? lan : lan?.name;
  if (!name || options.backend !== undefined) return null;
  const held = lanPlaces.get(name);
  const where = (p: string) => (p === "page" ? "this page" : `execution origin ${p}`);
  if (held && held.place !== place) throw new WebPodError("EINVAL", `LAN ${name} has pods in ${where(held.place)}; a pod in ${where(place)} cannot join it (pods on one LAN share an executionOrigin)`);
  if (held) held.pods++;
  else lanPlaces.set(name, { place, pods: 1 });
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const h = lanPlaces.get(name);
    if (h && --h.pods === 0) lanPlaces.delete(name);
  };
}

const DEFAULT_IMAGE = "webpod/base";
const DEFAULT_MEMORY = 512 * 1024 ** 2;

/** The engine's own options, which a host-only pod (guest: false) has no use for: refused rather than ignored. */
const ENGINE_ONLY = ["manifestUrl", "cmdline", "kernelCmdline", "bootSnapshot", "snapshot", "snapshotFallback", "tbSize", "prepare", "prepared", "blocks", "engineTimeoutMs", "bootTimeoutMs", "onConsole", "pumps", "createPumpWorker", "createWorker", "loadManifest", "freezePaths", "agentRestarts", "caCertificate"] as const;

/** A host-only pod's options (docs/design/host-only.md), checked before it boots anywhere. */
function checkHostOnly(options: BootOptions): void {
  if (options.guest === undefined || options.guest === true) return;
  if (options.guest === "on-demand") {
    // A full pod's options (its guest comes at pod.attachGuest()), and a host-only pod's needs until then.
    const why = (what: string) => new WebPodError("EINVAL", `guest: "on-demand": ${what}`);
    if (options.backend !== undefined) throw why("a custom backend says itself what it runs (no backend option)");
    if (options.hostExec?.node !== true) throw why("host processes are what such a pod runs until its guest: needs hostExec: { node: true }");
    if (!options.engine?.fs && !imageToResolve(options)) throw why("needs engine.fs (its FS Worker), or a built-in image");
    return;
  }
  if (options.guest !== false) throw new WebPodError("EINVAL", `guest: true, false or "on-demand", not ${String(options.guest)}`);
  const why = (what: string) => new WebPodError("EINVAL", `guest: false: ${what}`);
  if (options.backend !== undefined) throw why("a custom backend says itself what it runs (no backend option)");
  if (options.hostExec?.node !== true) throw why("host processes are all such a pod runs: needs hostExec: { node: true }");
  if (!options.engine?.fs) throw why("needs engine.fs (its FS Worker, whose init has no image)");
  const engineOnly = ENGINE_ONLY.filter((k) => (options.engine as Record<string, unknown>)[k] !== undefined);
  if (engineOnly.length) throw why(`no engine runs: engine.${engineOnly.join(", engine.")} not allowed`);
  const machine = (["image", "memory", "cpus"] as const).filter((k) => options[k] !== undefined);
  if (machine.length) throw why(`no guest machine: ${machine.join(", ")} not allowed`);
  if (options.network?.lan) throw why("a page LAN links guests: no network.lan");
}

function resolveConfig(options: BootOptions): PodConfig {
  const isolated = globalThis.crossOriginIsolated === true;
  if (options.isolation === "require" && !isolated) {
    throw notIsolated();
  }
  const mode: IsolationMode = isolated ? "iso" : "noiso";
  const cpus = options.cpus ?? 1;
  if (!Number.isInteger(cpus) || cpus < 1) throw new WebPodError("EINVAL", `invalid cpus: ${cpus}`);
  if (cpus > 1 && mode === "noiso") throw new WebPodError("UNSUPPORTED", "cpus > 1 requires cross-origin isolation");
  const ephemeral = ephemeralOf(options) ? { ephemeral: true as const } : {};
  if (options.guest === false) return { image: "", memoryBytes: 0, cpus: 0, persist: options.persist ?? null, mode, guest: false, ...ephemeral };
  const onDemand = options.guest === "on-demand" ? { guest: "on-demand" as const } : {};
  return {
    image: options.image ?? DEFAULT_IMAGE,
    memoryBytes: options.memory === undefined ? DEFAULT_MEMORY : parseSize(options.memory),
    cpus,
    persist: options.persist ?? null,
    mode,
    defaults: { memory: options.memory === undefined, cpus: options.cpus === undefined },
    ...ephemeral,
    ...onDemand,
  };
}

/** BootOptions.ephemeral as the FS Worker's init takes it (null: not ephemeral). */
function ephemeralOf(options: BootOptions): { maxBytes?: number; cache?: boolean } | null {
  const e = options.ephemeral;
  if (e === undefined || e === false) return null;
  if (options.persist !== undefined) throw new WebPodError("EINVAL", "ephemeral: a pod that keeps nothing has no persist name");
  if (e === true) return {};
  if (typeof e !== "object" || e === null) throw new WebPodError("EINVAL", `ephemeral: true or { maxBytes?, cache? }, not ${String(e)}`);
  const out: { maxBytes?: number; cache?: boolean } = {};
  if (e.maxBytes !== undefined) {
    if (!Number.isFinite(e.maxBytes) || e.maxBytes <= 0) throw new WebPodError("EINVAL", `ephemeral.maxBytes: a number of bytes, not ${String(e.maxBytes)}`);
    out.maxBytes = Math.floor(e.maxBytes);
  }
  if (e.cache !== undefined) out.cache = e.cache !== false;
  return out;
}

/**
 * After a boot, in the app's page: the pod noted where its storage is (`at`: an execution origin's page, or this page),
 * `storage.lost` set when a boot there found it before and this one none (storage-registry.ts). Where it was noted.
 */
function noteBoot(options: BootOptions, at: string | undefined, podId: unknown, storage: FsEphemeral | null | undefined): { origin: string; name: string } | null {
  const origin = originOf(at);
  const name = options.persist ?? (typeof podId === "string" && podId !== "" ? podId : undefined);
  if (!origin || !name || !storage) return null;
  const onLog = options.engine?.onLog;
  noteStorage(origin, name, storage, (text) => {
    try {
      if (onLog) onLog("warn", text);
      else console.warn(`webpod: ${text}`);
    } catch {
      // (the app's onLog threw: the boot goes on)
    }
  });
  return { origin, name };
}

/**
 * `backend` with `release` run once it is disposed (same object, its dispose wrapped, its options passed on: an
 * execution origin's pod deletes its storage there with `deleteStorage`). Exported for the SDK's tests.
 */
export function withRelease<B extends PodBackend>(backend: B, release: (() => void) | null): B {
  if (!release) return backend;
  const dispose = backend.dispose.bind(backend);
  backend.dispose = async (options) => {
    try {
      await dispose(options);
    } finally {
      release();
    }
  };
  return backend;
}

function toStream(data: ReadableStream<Uint8Array> | Uint8Array | string): ReadableStream<Uint8Array> {
  if (data instanceof ReadableStream) return data;
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return new ReadableStream({
    start(controller) {
      if (bytes.length > 0) controller.enqueue(bytes);
      controller.close();
    },
  });
}

function rejectingWritable(message: string): WritableStream<Uint8Array> {
  return new WritableStream({
    start(controller) {
      controller.error(new WebPodError("EINVAL", message));
    },
  });
}

/** SpawnOptions.outputBuffer by default: each output stream's bytes held for the app. */
const DEFAULT_OUTPUT_BUFFER = 1 << 20;
/** pod.exec's maxBuffer by default, per stream. */
const DEFAULT_MAX_BUFFER = 16 << 20;

function bytesOption(name: string, value: unknown): number {
  if (typeof value !== "number" || !(value >= 0)) throw new WebPodError("EINVAL", `${name}: bytes, 0 or more (Infinity: no limit), not ${String(value)}`);
  return value;
}

/**
 * What pod.spawn returns for a backend's process: its output is taken from the backend's streams at once while
 * nothing reads them, the last `limit` bytes of each kept, and at the reader's pace once something does.
 */
function podProcess(proc: BackendProcess, runner: () => "guest" | "host" | undefined, stdin: WritableStream<Uint8Array>, limit: number, command: string, ipc?: ProcessIpc): PodProcess {
  let warned = false;
  const onDrop = () => {
    if (warned) return;
    warned = true;
    console.warn(`webpod: ${command}: output nothing read was dropped past outputBuffer (the last ${limit} bytes of each stream are kept); read stdout and stderr as they come, or use pod.exec, or a larger outputBuffer`);
  };
  const outs = [new ProcessOutput({ limit, unread: "drop", onDrop }), new ProcessOutput({ limit, unread: "drop", onDrop })] as const;
  const pump = async (from: ReadableStream<Uint8Array>, to: ProcessOutput) => {
    try {
      for (const reader = from.getReader(); ;) {
        const { done, value } = await reader.read();
        if (done) return to.end();
        await new Promise<void>((took) => to.push(value, took));
      }
    } catch (e) {
      to.end(e);
    }
  };
  const pumps = [pump(proc.stdout, outs[0]), pump(proc.stderr, outs[1])];
  const dropped = (): DroppedOutput => ({ stdout: outs[0].dropped, stderr: outs[1].dropped });
  // With what a stream nothing reads took meanwhile (its drops all counted); one that is read drops nothing.
  const exit = proc.exit.then(async (status) => {
    await Promise.all(pumps.map((pumped, i) => (outs[i].stream.locked ? undefined : pumped)));
    const d = dropped();
    return d.stdout || d.stderr ? { ...status, dropped: d } : status;
  });
  exit.catch(() => {});
  return {
    pid: proc.pid,
    stdin,
    // `for await (const c of p.stdout)` must work on iOS too.
    stdout: withAsyncIterator(outs[0].stream),
    stderr: withAsyncIterator(outs[1].stream),
    exit,
    get dropped() {
      return dropped();
    },
    kill: (signal) => proc.kill(signal),
    resize: (size) => proc.resize(size),
    get runner() {
      return proc.runner ?? runner();
    },
    ...(ipc ? { ipc } : {}),
  };
}

/** A stream's bytes as text, `max` at most: past it ENOBUFS (the stream cancelled), or with `tail` its last `max`. */
async function collect(stream: ReadableStream<Uint8Array>, name: string, max: number, tail: boolean): Promise<{ text: string; dropped: number }> {
  const reader = stream.getReader();
  let chunks: Uint8Array[] = [];
  let head = 0;
  let bytes = 0;
  let dropped = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    bytes += value.length;
    if (bytes <= max) continue;
    if (!tail) {
      await reader.cancel().catch(() => {});
      throw new WebPodError("ENOBUFS", `${name} past maxBuffer (${max} bytes): the process is killed`);
    }
    while (head < chunks.length && bytes - chunks[head].length >= max) {
      bytes -= chunks[head].length;
      dropped += chunks[head++].length;
    }
    if (bytes > max) {
      dropped += bytes - max;
      chunks[head] = chunks[head].subarray(bytes - max);
      bytes = max;
    }
    if (head >= 1024 && head * 2 >= chunks.length) {
      chunks = chunks.slice(head);
      head = 0;
    }
  }
  // A cut in the middle of a character: from the next one.
  if (dropped > 0 && head < chunks.length) {
    let k = 0;
    while (k < 3 && k < chunks[head].length && (chunks[head][k] & 0xc0) === 0x80) k++;
    chunks[head] = chunks[head].subarray(k);
    dropped += k;
  }
  const decoder = new TextDecoder();
  let text = "";
  for (let i = head; i < chunks.length; i++) text += decoder.decode(chunks[i], { stream: true });
  return { text: text + decoder.decode(), dropped };
}

export class Pod {
  readonly config: PodConfig;
  readonly fs: PodFs;
  readonly net: PodNet;
  /** Identifies this pod in preview URLs. */
  readonly id = randomId();
  /**
   * The boot's stages (docs/design/staged-boot.md): `workspace` (the workspace and the host shares in `pod.fs`), `host`
   * (host processes, their ports, `pod.net`), `guest` (the guest is up: everything). All resolved after a boot with
   * `waitFor: "guest"` (the default); after `"host"`, `guest` resolves later, after `"workspace"` `host` too, or they
   * reject with why that stage did not come up (the pod has handlers of its own for them).
   */
  readonly ready: { readonly workspace: Promise<void>; readonly host: Promise<void>; readonly guest: Promise<void> };
  #backend: PodBackend;
  #hostExec: HostExecSide;
  #tools: PodTools | null = null;
  readonly #listens: ListenTable;
  readonly #cookies = new CookieJar();
  readonly #outputBuffer: number;
  #disposed = false;
  /** The page went into the back/forward cache (bfcache.ts): its pod let go there, disposed once it is back. */
  #released = false;
  readonly #onReleased = new Set<(event: PodReleased) => void>();
  readonly #unhold: () => void;
  /** Another page's pod, which this page drives (Pod.attach). */
  #attached = false;
  /** Its shares that are not over (pod.share()): revoked as it is disposed or released. */
  readonly #shares = new Set<PodShare>();

  /**
   * Where pods with host processes run unless they say otherwise (`hostExec.node` without
   * `executionOrigin`): an execution origin of the SDK's own, so that code npm installs runs apart
   * from the app. Set it to your own deployment, or to false to run them in the page by default.
   */
  static defaultExecutionOrigin: string | false = DEFAULT_EXECUTION_ORIGIN;

  /**
   * Whether an execution origin on the app's own site (a subdomain of its domain, another port of its host) is
   * accepted. Default false: refused with EINVAL, since the pod's code there gets the app's SameSite cookies with its
   * requests and can set cookies for the app's domain. An app that offers one knowingly (to have its pods use the
   * app's storage where a browser limits a third-party frame's, such as Safari) sets it to true; the SDK then warns
   * of it once per frame (docs/deploy.md, "Execution origin").
   */
  static get allowSameSiteExecutionOrigin(): boolean {
    return sameSiteExecution.allowed;
  }

  static set allowSameSiteExecutionOrigin(allow: boolean) {
    sameSiteExecution.allowed = allow === true;
  }

  /**
   * Where `pod.net.expose` shows previews when its options name no `relay`: the SDK's own preview
   * origins, one per preview (`DEFAULT_PREVIEW_RELAY`), so that the guest's pages reach neither the
   * app nor other previews. Set it to your own preview origin's relay, or to false to serve previews
   * from the app's origin by default (only preview code you trust).
   */
  static defaultPreviewRelay: string | false = DEFAULT_PREVIEW_RELAY;

  private constructor(config: PodConfig, backend: PodBackend, hostExec: HostExecSide, outputBuffer: number) {
    this.config = config;
    this.#backend = backend;
    this.#hostExec = hostExec;
    this.#outputBuffer = outputBuffer;
    this.fs = this.#guardFs(backend.fs);
    const guest = backend.guest ?? Promise.resolve();
    guest.catch(() => {});
    const host = Promise.all([backend.hostStage, hostExec instanceof PendingHostExec ? hostExec.up : null]).then(() => {});
    host.catch(() => {});
    // (an on-demand pod's: its attach's engine stage, the latest one's after a failed one)
    const b = backend;
    this.ready = b.attachGuest ? { workspace: Promise.resolve(), host, get guest() { return b.guest ?? guest; } } : { workspace: Promise.resolve(), host, guest };
    this.#listens = new ListenTable(() => [this.#hostExec.listens, this.#backend.listens].filter((s): s is PodListens => !!s));
    // (its host processes and its FS Worker let go themselves: their controller's and backend's holds)
    this.#unhold = holdUntilPageCached({
      release: () => {
        this.#released = true;
        this.#revokeShares();
        unexposePod(this.id);
        this.#listens.dispose();
      },
      restored: (event) => {
        for (const l of [...this.#onReleased]) {
          try {
            l(event);
          } catch {
            // (the others still run)
          }
        }
        void this.dispose().catch(() => {});
      },
    });
    this.net = {
      on: (event, listener) => (this.#disposed ? () => {} : this.#listens.on(event, listener)),
      listening: async () => {
        this.#check();
        return this.#listens.listening();
      },
      // (a persistent pod's preview ids are kept by its persist name: the same preview origins after a reload)
      expose: async (port, options) => {
        // A host process's inspector port (node --inspect) is code execution in that process: not for a preview.
        if ((await this.#listens.listening()).some((l) => l.port === port && l.inspector)) throw new WebPodError("EACCES", `port ${port} is a host process's inspector (node --inspect): it is not exposed`);
        return exposePort(this.id, this.#netSink(), port, { ...options, relay: options?.relay ?? Pod.defaultPreviewRelay }, this.config.persist ? `persist:${this.config.persist}` : this.id, !this.config.ephemeral);
      },
      unexpose: (port) => unexposePort(this.id, port),
      connect: async (port) => {
        const socket = await connectOverPort(this.#netSink(), port);
        withAsyncIterator(socket.readable);
        return socket;
      },
      webSocket: (url, protocols, options) => {
        this.#check();
        return new PodWebSocket(this.#netSink(), url, protocols, this.#cookies, options) as unknown as WebSocket;
      },
      cookies: this.#cookies,
    };
  }

  /**
   * `fetch()` against a guest service: `pod.fetch("http://localhost:8000/api")` (`https://localhost`: a host TLS
   * server's), with the pod's cookies (`pod.net.cookies`). Redirects are not followed: a 3xx is the answer.
   */
  async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    return fetchOverPort(this.#netSink(), input, init, this.#cookies);
  }

  /**
   * The pods that have storage in this origin (or, with `executionOrigin`, in that one's frame): their ids (the FS
   * Worker's `init.podId`), whether a tab or worker has them now, and with `sizes` what their files hold.
   */
  static async listStorage(options: ListStorageOptions = {}): Promise<PodStorageInfo[]> {
    const { executionOrigin, ...rest } = options;
    return typeof executionOrigin === "string" ? listRemoteStorage(await resolveExecutionOrigin(executionOrigin), rest) : listLocalStorage(rest);
  }

  /**
   * Deletes what pod `podId` keeps in this origin (or in `executionOrigin`'s): its data disk, snapshot store (its
   * imported boot snapshot too), workspace, home share and pod CA; the next boot of the id is a first boot. Fails
   * with `EBUSY` while the pod is in use (booted in this page or another tab, or still closing) unless `wait`.
   * Chunks shared by the origin's pods (snapshot chunks, RAM packs, the image cache) stay; the FS Worker's sweep
   * removes those no pod refers to. Resolves to the stores it removed.
   */
  static async deleteStorage(podId: string, options: DeleteStorageOptions = {}): Promise<{ removed: string[] }> {
    const { executionOrigin: given, ...rest } = options;
    const executionOrigin = typeof given === "string" ? await resolveExecutionOrigin(given) : given;
    const remote = typeof executionOrigin === "string";
    const done = remote ? await deleteRemoteStorage(executionOrigin, podId, rest) : await deleteLocalStorage(podId, rest);
    // (this page's note of it: under its persist name, which caKey is, or its id)
    const origin = originOf(remote ? executionOrigin : undefined);
    if (origin) forgetStorage(origin, typeof rest.caKey === "string" ? [podId, rest.caKey] : [podId]);
    return done;
  }

  /**
   * What the pods of this origin (or, with `executionOrigin`, of that one's frame) share in its storage, which
   * `listStorage` does not count: wpm's tool packages, kept once for every pod (docs/design/tool-store.md), and with
   * `sizes` the bytes of the image and snapshot caches.
   */
  static async listSharedStorage(options: ListSharedStorageOptions = {}): Promise<SharedStorageInfo> {
    const { executionOrigin, ...rest } = options;
    return typeof executionOrigin === "string" ? listRemoteSharedStorage(await resolveExecutionOrigin(executionOrigin), rest) : listLocalSharedStorage(rest);
  }

  /**
   * Deletes tool packages from the origin's store (`tools: true`, or their integrities), but those an FS Worker uses
   * now: `{ removed, inUse }`, by integrity. A pod whose package went downloads it again at its command's next run.
   * `deleteStorage` leaves the store, as it leaves the image cache.
   */
  static async deleteSharedStorage(options: DeleteSharedStorageOptions): Promise<{ removed: string[]; inUse: string[] }> {
    const { executionOrigin, ...rest } = options ?? ({} as DeleteSharedStorageOptions);
    return typeof executionOrigin === "string" ? deleteRemoteSharedStorage(await resolveExecutionOrigin(executionOrigin), rest) : deleteLocalSharedStorage(rest);
  }

  static async boot(options: BootOptions = {}): Promise<Pod> {
    const pod = await Pod.#boot(options);
    // Launchers for the tools the app (or its image's build.json) names, downloaded on first use.
    if (options.tools?.length) {
      try {
        await pod.tools.register(options.tools);
      } catch (e) {
        await pod.dispose().catch(() => {});
        throw e;
      }
    }
    // A host-only pod's default tools (hostExec.defaultTools): what the app did not name itself, registered while the
    // pod is in use (not waited for: its boot stays quick; a spawn once it is done finds them); without a home to
    // install them in, a warning.
    const defaults = (options.guest === false || options.guest === "on-demand") && options.hostExec?.defaultTools !== false ? DEFAULT_TOOLS.filter((t) => !options.tools?.some((o) => o.name === t.name)) : [];
    if (defaults.length) void pod.tools.register(defaults).catch((e) => (e as { code?: string }).code !== "DISPOSED" && (options.hostExec?.onLog ?? options.engine?.onLog)?.("warn", `tools: the default tools (${defaults.map((t) => t.name).join(", ")}): ${(e as Error).message}`));
    return pod;
  }

  static async #boot(options: BootOptions): Promise<Pod> {
    if (options.waitFor !== undefined && options.waitFor !== "workspace" && options.waitFor !== "host" && options.waitFor !== "guest") throw new WebPodError("EINVAL", `waitFor: "workspace", "host" or "guest", not ${String(options.waitFor)}`);
    const outputBuffer = options.outputBuffer === undefined ? DEFAULT_OUTPUT_BUFFER : bytesOption("outputBuffer", options.outputBuffer);
    checkHostOnly(options);
    // Host processes run in an execution origin unless the app says where (false: this page); so does a pod of a
    // built-in image without an engine or FS Worker of the app's: the image's files are the execution origin's.
    const image = imageToResolve(options);
    const ownEngine = !!options.engine?.manifestUrl || options.engine?.fs !== undefined;
    const defaulted = options.executionOrigin === undefined && (options.hostExec?.node === true || (image !== null && !ownEngine)) && options.backend === undefined && Pod.defaultExecutionOrigin !== false;
    const given = defaulted ? Pod.defaultExecutionOrigin : options.executionOrigin;
    // (an execution origin namespaced by its embedder: this page's)
    const execution = typeof given === "string" ? await resolveExecutionOrigin(given) : given;
    if (typeof execution === "string") {
      const release = claimLan(options, new URL(execution, globalThis.location?.href).href);
      try {
        if (!options.engine && !image) throw new WebPodError("ENGINE_UNAVAILABLE", options.guest === false ? "guest: false: needs engine.fs" : "no engine configured: pass options.engine (manifestUrl), or a built-in image");
        // hostExec.workerUrl defaults to the execution origin's own (frameHostExec).
        const backend = await bootRemote({ ...options, executionOrigin: execution });
        const pod = new Pod(backend.config, withRelease(backend, release), backend.hostExec, outputBuffer);
        pod.#stored = noteBoot(options, execution, image ? resolvedPodId(options) : (options.engine as { fs?: { init?: { podId?: unknown } } } | undefined)?.fs?.init?.podId, backend.storage);
        return pod;
      } catch (e) {
        release?.();
        if (defaulted && e instanceof WebPodError && e.code !== "DISPOSED") {
          const why = e.message.slice(e.code.length + 2);
          const what = options.hostExec?.node === true ? "with hostExec.node the pod" : `a pod of the built-in image ${options.image} without an engine of the app's`;
          throw new WebPodError(e.code, `${why} (${what} runs in an execution origin unless executionOrigin says otherwise: Pod.defaultExecutionOrigin, ${execution}; executionOrigin: false runs it in this page, for code you trust)`);
        }
        throw e;
      }
    }
    const config = resolveConfig(options);
    const ephemeral = ephemeralOf(options);
    if (ephemeral && options.backend !== undefined) throw new WebPodError("EINVAL", "ephemeral: a pod on the engine's FS Worker (engine.fs), not a custom backend");
    if (options.hostExec?.node === true && !options.hostExec.workerUrl) {
      throw new WebPodError("EINVAL", "hostExec.node needs hostExec.workerUrl (@webpodjs/host-exec's dist/worker.js)");
    }
    const source = options.backend;
    let backend: PodBackend;
    const release = claimLan(options, "page");
    try {
      if (source !== undefined) backend = typeof source === "function" ? await source(config) : source;
      else if (image && !ownEngine) throw new WebPodError("ENGINE_UNAVAILABLE", `image ${options.image}: a built-in image's files are an execution origin's: boot it there (executionOrigin, Pod.defaultExecutionOrigin), or give options.engine with engine.fs of the image's URLs (the Vite plugin's bootPod)`);
      else if (options.engine) {
        // Before any download: the engine, the FS Worker's rings and host processes need SharedArrayBuffer.
        if (typeof SharedArrayBuffer !== "function") throw notIsolated();
        // Host processes' $HOME and /tmp (the image's host shares) are mounted in the guest with hostExec only.
        // (an on-demand pod's FS Worker opens the image's volumes at its attach)
        const fsInit = { ...(ephemeral ? { ephemeral } : {}), ...(options.guest === "on-demand" ? { volumes: "later" } : {}) };
        backend = await startEngineBackend(config, { network: options.network, ...engineFromSpecs(options.engine, Object.keys(fsInit).length ? fsInit : undefined), ...(options.hostExec?.node === true ? { hostShares: true } : {}), ...(options.guest === false ? { guest: false as const } : options.guest === "on-demand" ? { guest: "on-demand" as const } : {}) }, { workspaceFirst: options.waitFor === "workspace" });
        // A factory or an attachment of the app's: its init has to say so.
        if (ephemeral && (backend as StagedEngineBackend).storage?.pod !== true) {
          await backend.dispose().catch(() => {});
          throw new WebPodError("EINVAL", "ephemeral: the FS Worker keeps this pod's storage: give engine.fs as data ({ url, init }), or ephemeral: true in its init");
        }
      }
      else throw new WebPodError("ENGINE_UNAVAILABLE", "no engine configured: pass options.engine (manifestUrl) or options.backend");
    } catch (e) {
      release?.();
      throw e;
    }
    const stored = noteBoot(options, undefined, (backend as Partial<StagedEngineBackend>).podId, (backend as Partial<StagedEngineBackend>).storage);
    backend = withRelease(backend, release);
    // The host stage: the net Worker (the backend's), then the controller of host processes.
    const staged = backend;
    const hostUp = (async () => {
      await staged.hostStage;
      return HostExecController.create(staged, options.hostExec);
    })();
    let hostExec: HostExecSide;
    if (options.waitFor === "workspace") hostExec = new PendingHostExec(hostUp, { node: options.hostExec?.node === true, backend });
    else {
      try {
        hostExec = await hostUp;
      } catch (e) {
        await backend.dispose().catch(() => {});
        throw e;
      }
    }
    // The host stage is done (or, with waitFor "workspace", goes on): the pod is handed out now with "host", the guest
    // comes later.
    if (options.waitFor !== "host" && options.waitFor !== "workspace" && backend.guest && backend.guestState !== "none") {
      try {
        await backend.guest;
      } catch (e) {
        await hostExec.dispose().catch(() => {});
        await backend.dispose().catch(() => {});
        throw e;
      }
    }
    const pod = new Pod(config, backend, hostExec, outputBuffer);
    pod.#stored = stored;
    return pod;
  }

  /**
   * The pod another page shares on `port` (its `pod.share()`'s, handed over with `window.postMessage`), driven from this
   * page: the same processes, guest, workspace and ports, with what the share's `allow` gives (the rest fails with
   * `EACCES`). This page boots nothing, holds none of the pod's storage and needs no cross-origin isolation.
   * `dispose()` detaches; the pod ends (calls fail with `DISPOSED`, `ENGINE_UNAVAILABLE` when the sharing page went)
   * when the sharing page revokes the share, disposes its pod or goes away. docs/design/pod-share.md; the guide's
   * "Sharing a pod" has the opener example.
   */
  static async attach(port: MessagePort, options: { timeoutMs?: number; outputBuffer?: number } = {}): Promise<Pod> {
    const outputBuffer = options.outputBuffer === undefined ? DEFAULT_OUTPUT_BUFFER : bytesOption("outputBuffer", options.outputBuffer);
    const backend = await attachRemote(port, { timeoutMs: options.timeoutMs });
    const pod = new Pod(backend.config, backend, backend.hostExec, outputBuffer);
    pod.#attached = true;
    return pod;
  }

  /** Whether this is another page's pod (Pod.attach). */
  get attached(): boolean {
    return this.#attached;
  }

  /**
   * Shares this pod with another page (docs/design/pod-share.md): the share's `port`, handed to that page with
   * `window.postMessage` (an iframe of this page, or the window it opened or that opened it), is what its
   * `Pod.attach(port)` drives the pod with. `allow` lists what it may do (nothing else: `EACCES`), checked where the
   * pod runs; the port is that capability, so post it to the target origin you mean. One page per share; its
   * processes end as `onDetach` says once it goes. Shares end with `revoke()`, and as the pod is disposed or this page
   * goes into the back/forward cache. A pod in an execution origin is shared by its frame, which the attached page then
   * talks to directly.
   */
  share(options: ShareOptions): PodShare {
    this.#check();
    if (this.#attached) throw new WebPodError("UNSUPPORTED", "share: an attached pod is another page's (share it from that page)");
    const remote = this.#backend as Partial<RemoteBackend>;
    let share: PodShare;
    if (typeof remote.executionOrigin === "string") {
      if (!remote.share) throw new WebPodError("UNSUPPORTED", `share: the execution origin ${remote.executionOrigin} is of an SDK before 0.8.0, which shares no pods`);
      share = remote.share(options);
    } else {
      const checked = shareOptions(options);
      const { port1, port2 } = new MessageChannel();
      const local = podShare(port2, () => server.revoke());
      const server = servePodShare(this, port1, checked, { caCertificate: async () => (await this.#backend.podCa) || null, onState: (state) => local.set(state) });
      share = local;
    }
    this.#shares.add(share);
    share.on("detach", () => this.#shares.delete(share));
    return share;
  }

  #revokeShares(): void {
    for (const s of [...this.#shares]) s.revoke();
    this.#shares.clear();
  }

  /** Tool packages (wpm): command-line tools built for WebAssembly, run on the host with hostExec. */
  get tools(): PodTools {
    this.#check();
    return (this.#tools ??= podTools((command, args, options) => this.exec(command, args, options)));
  }

  /**
   * `agent-restart`: the guest agent started a new session (killed, out of memory, its stream broken). The processes it
   * ran have ended (their `exit` rejected with `AGENT_RESTARTED`, as what else waited for it); the pod goes on with
   * the new session unless `event.final`. Returns a function that unsubscribes.
   */
  on(event: "agent-restart", listener: (event: AgentRestart) => void): () => void;
  /**
   * `released`: the page went into the back/forward cache (pagehide with `persisted`), where the pod let go of its
   * storage, its host processes and its Workers' locks, so that another page of the pod can boot (iOS Safari keeps such
   * a page frozen with them); the page is back now (pageshow), the pod disposed. The page reloads once the listeners
   * ran, unless one calls `event.preventDefault()` (then boot the pod again).
   */
  on(event: "released", listener: (event: PodReleased) => void): () => void;
  /** `guest-state`: `guestState` changed (an on-demand pod's attach: "booting", then "ready" or "failed"). */
  on(event: "guest-state", listener: (state: "booting" | "ready" | "failed" | "none") => void): () => void;
  on(event: "agent-restart" | "released" | "guest-state", listener: ((event: AgentRestart) => void) | ((event: PodReleased) => void) | ((state: "booting" | "ready" | "failed" | "none") => void)): () => void {
    if (event === "guest-state") return this.#backend.onGuestState?.(listener as (state: "booting" | "ready" | "failed" | "none") => void) ?? (() => {});
    if (event === "released") {
      const l = listener as (event: PodReleased) => void;
      this.#onReleased.add(l);
      return () => void this.#onReleased.delete(l);
    }
    if (event !== "agent-restart") throw new WebPodError("EINVAL", `unknown pod event: ${String(event)}`);
    return this.#backend.onAgentRestart?.(listener as (event: AgentRestart) => void) ?? (() => {});
  }

  /**
   * Boots the guest of a pod booted with `guest: "on-demand"` (docs/design/attach-guest.md) into it, its host processes
   * running on: resolves once it is up (`guestState` "booting", then "ready"), rejects with why it did not ("failed": a
   * later call boots it again). Resolves at once when it is up; a pod booted with its guest: `pod.ready.guest`.
   */
  attachGuest(): Promise<void> {
    this.#check();
    const attach = this.#backend.attachGuest;
    if (attach) return attach.call(this.#backend);
    if (this.config.guest === false) return Promise.reject(new WebPodError("UNSUPPORTED", 'guest: false: boot with guest: "on-demand" to attach one later'));
    return this.ready.guest;
  }

  /** Host node processes (experimental; `Pod.boot({ hostExec: { node: true } })`). */
  get hostExec(): PodHostExec {
    return this.#hostExec;
  }

  /**
   * Where the guest is: `"booting"` (after a boot with `waitFor: "host"`: what needs it waits for it), `"ready"`, or
   * `"failed"` (it did not come up, or its engine ended: what needs it rejects; the host side goes on).
   */
  get guestState(): "booting" | "ready" | "failed" | "none" {
    return this.#backend.guestState ?? "ready";
  }

  /** `iso` when running cross-origin isolated (SAB, multiple vCPUs), `noiso` otherwise. */
  get mode(): IsolationMode {
    return this.config.mode;
  }

  /** The backend this Pod runs on (e.g. an EngineBackend with `net`, `host`, `console`). */
  get backend(): PodBackend {
    return this.#backend;
  }

  /** Guest console (hvc0) as byte streams; UNSUPPORTED for backends without one. */
  get console(): { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> } {
    const c = this.#backend.console;
    if (!c) throw new WebPodError("UNSUPPORTED", "this backend has no console");
    withAsyncIterator(c.readable);
    return c;
  }

  /** Disk snapshots (data disk + /workspace) for Pods on the engine with an FS Worker. */
  get snapshots(): import("./host/backend.js").PodSnapshots {
    const s = (this.#backend as { snapshots?: import("./host/backend.js").PodSnapshots | null }).snapshots;
    if (!s) throw new WebPodError("UNSUPPORTED", "this backend has no snapshots (needs an engine with an FS Worker)");
    return s;
  }

  /** Takes a disk snapshot; restore it by booting with `fsWorker(url, { ...spec, restore: name })`. */
  snapshot(name: string, meta?: Record<string, unknown>): Promise<import("./host/devices.js").SnapshotInfo> {
    this.#check();
    return this.snapshots.take(name, meta);
  }

  get disposed(): boolean {
    return this.#disposed || this.#released;
  }

  spawn(command: string, args: string[] = [], options: SpawnOptions = {}): PodProcess {
    this.#check();
    const limit = options.outputBuffer === undefined ? this.#outputBuffer : bytesOption("outputBuffer", options.outputBuffer);
    const pty = options.pty === true ? { cols: 80, rows: 24 } : options.pty || undefined;
    // A terminal's TERM, as a terminal emulator gives it (xterm.js's): unless the caller's env has one.
    const env = pty && !(options.env && "TERM" in options.env) ? { TERM: "xterm-256color", ...options.env } : options.env;
    const ipc = options.ipc ? new MessageChannel() : null;
    const req = { command, args, cwd: options.cwd, env, pty, user: options.user, ...(ipc ? { ipc: ipc.port2 } : {}) };
    const host = this.#hostExec.spawn(req);
    const proc: BackendProcess = host ?? (ipc && !this.#backend.spawnsIpc ? refusedProcess(noIpcHere(command)) : this.#backend.spawn(req));
    // (one spawned before the host stage is done has its runner once it is routed)
    const side = this.#hostExec;
    const routed = host ? () => host.runner : side.runnerOf ? () => side.runnerOf!(req) : () => "guest" as const;
    const first = routed();
    const runner = first === undefined ? routed : () => first;
    const channel = ipc ? processIpc(ipc.port1, proc.exit) : undefined;
    if (options.stdin === undefined) return podProcess(proc, runner, proc.stdin, limit, command, channel);
    toStream(options.stdin)
      .pipeTo(proc.stdin)
      .catch(() => {});
    return podProcess(proc, runner, rejectingWritable("stdin was supplied by options.stdin"), limit, command, channel);
  }

  /**
   * Runs a command to completion and collects its output as text: `maxBuffer` bytes of each stream at most (default
   * 16 MiB), past which the process is killed and this rejects with ENOBUFS, or with `truncate: "tail"` the last ones.
   */
  async exec(command: string, args: string[] = [], options: ExecOptions = {}): Promise<ExecResult> {
    const { maxBuffer = DEFAULT_MAX_BUFFER, truncate, ...spawnOptions } = options;
    bytesOption("maxBuffer", maxBuffer);
    if (truncate !== undefined && truncate !== "tail") throw new WebPodError("EINVAL", `truncate: "tail", not ${String(truncate)}`);
    const proc = this.spawn(command, args, { stdin: "", ...spawnOptions });
    const tail = truncate === "tail";
    try {
      const [out, err, status] = await Promise.all([collect(proc.stdout, "stdout", maxBuffer, tail), collect(proc.stderr, "stderr", maxBuffer, tail), proc.exit]);
      const { dropped, ...exit } = status;
      const lost = { stdout: out.dropped + (dropped?.stdout ?? 0), stderr: err.dropped + (dropped?.stderr ?? 0) };
      return { ...exit, stdout: out.text, stderr: err.text, ...(lost.stdout || lost.stderr ? { dropped: lost } : {}) };
    } catch (e) {
      if (e instanceof WebPodError && e.code === "ENOBUFS") {
        await proc.kill("SIGKILL").catch(() => {});
        await proc.exit.catch(() => {});
      }
      throw e;
    }
  }

  /**
   * Stops the pod. `deleteStorage`: then deletes what it keeps in the origin's storage (`Pod.deleteStorage` of its FS
   * Worker's pod id, where it ran: in its execution origin's frame there), so that the next boot of the id is a first
   * one; `EBUSY` if another tab has the pod (its storage stays). An ephemeral pod keeps nothing. Soon after a first boot
   * from the image's boot snapshot it waits for the FS Worker to store the snapshot's RAM (up to 20 s), for the next boot
   * to resume; not with `deleteStorage`, and 1 s more at most once another boot of the pod waits for its storage.
   */
  async dispose(options: { deleteStorage?: boolean } = {}): Promise<void> {
    if (this.#attached && options.deleteStorage === true) throw new WebPodError("EINVAL", "deleteStorage: an attached pod is the sharing page's (pod.dispose() detaches)");
    const del = options.deleteStorage === true && !this.config.ephemeral;
    if (this.#disposed) {
      if (del && !this.#storageDeleted) await this.#deleteStorage(false);
      return;
    }
    this.#disposed = true;
    this.#unhold();
    this.#revokeShares();
    unexposePod(this.id);
    this.#listens.dispose();
    await this.#hostExec.dispose();
    const remote = typeof (this.#backend as Partial<RemoteBackend>).executionOrigin === "string";
    await this.#backend.dispose(del ? { deleteStorage: true } : undefined);
    if (remote && del) {
      this.#storageDeleted = true;
      if (this.#stored) forgetStorage(this.#stored.origin, [this.#stored.name]);
    }
    if (del && !remote) await this.#deleteStorage(true);
  }

  #storageDeleted = false;
  /** Where Pod.boot noted the pod's storage (storage-registry.ts). */
  #stored: { origin: string; name: string } | null = null;

  /** dispose's deleteStorage in this origin (an execution origin's backend does it there). */
  async #deleteStorage(disposed: boolean): Promise<void> {
    const remote = typeof (this.#backend as Partial<RemoteBackend>).executionOrigin === "string";
    if (remote && !disposed) throw new WebPodError("EINVAL", "deleteStorage: an execution origin's pod deletes its storage as it is disposed (pod.dispose({ deleteStorage: true }))");
    const podId = (this.#backend as Partial<StagedEngineBackend>).podId;
    if (!podId) throw new WebPodError("EINVAL", "deleteStorage: this pod has no FS Worker storage (a custom backend)");
    await deleteLocalStorage(podId, { caKey: this.config.persist ?? null });
    this.#storageDeleted = true;
    if (this.#stored) forgetStorage(this.#stored.origin, [this.#stored.name]);
  }

  #netSink(): NetPortSink {
    this.#check();
    const net = this.#backend.net;
    if (!net) throw new WebPodError("UNSUPPORTED", "this backend has no inbound networking");
    return net;
  }

  #check(): void {
    if (this.#released) throw new WebPodError("DISPOSED", "pod has been released: the page went into the back/forward cache (pod.on(\"released\"))");
    if (this.#disposed) throw new WebPodError("DISPOSED", "pod has been disposed");
  }

  #guardFs(fs: PodFs): PodFs {
    const check = () => this.#check();
    const guard =
      <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
      async (...args: A): Promise<R> => {
        check();
        return fn.apply(fs, args);
      };
    return {
      readFile: guard(fs.readFile) as PodFs["readFile"],
      createReadStream: (path) => {
        check();
        return withAsyncIterator(fs.createReadStream(path));
      },
      writeFile: guard(fs.writeFile),
      readdir: guard(fs.readdir),
      mkdir: guard(fs.mkdir),
      rm: guard(fs.rm),
      stat: guard(fs.stat),
      lstat: guard(fs.lstat),
      rename: guard(fs.rename),
      chmod: guard(fs.chmod),
      symlink: guard(fs.symlink),
      readlink: guard(fs.readlink),
      watch: async (path, listener, options) => {
        check();
        const exclude = options?.exclude;
        if (exclude !== undefined && !(Array.isArray(exclude) && exclude.every((g) => typeof g === "string"))) {
          throw new WebPodError("EINVAL", "watch: exclude must be an array of glob strings");
        }
        const excluded = excluder(path, exclude);
        if (!excluded) return fs.watch(path, listener, options);
        return fs.watch(
          path,
          (events) => {
            const kept = events.filter((e) => !excluded(e.path));
            if (kept.length) listener(kept);
          },
          options,
        );
      },
      ...(fs.sync ? { sync: guard(fs.sync) } : {}),
    };
  }
}
