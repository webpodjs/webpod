import { withAsyncIterator } from "./streams.js";
import { WebPodError } from "./errors.js";
import type {
  AgentRestart,
  BackendProcess,
  BootOptions,
  ExecResult,
  IsolationMode,
  PodBackend,
  PodConfig,
  PodFs,
  PodProcess,
  SpawnOptions,
} from "./types.js";
import { parseSize } from "./units.js";
import { connectOverPort, fetchOverPort } from "./net/client.js";
import type { PodSocket } from "./net/client.js";
import { DEFAULT_PREVIEW_RELAY, exposePort, unexposePod } from "./net/preview.js";
import type { ExposeOptions } from "./net/preview.js";
import type { NetPortSink } from "./net/protocol.js";

/** Inbound networking: reach services running in the guest. */
export interface PodNet {
  /**
   * Serve guest port `port` to the page: returns a URL for iframes or links, served by the preview
   * service worker: the root of the preview's own origin (`https://<id>.webpodsandbox.top/`, a relay
   * with `{id}` in its host name), else `.../__webpod/<podId>/<port>/` (a preview origin that
   * previews share, or this page's origin).
   */
  expose(port: number, options?: ExposeOptions): Promise<string>;
  /** Raw TCP connection to a guest port. Rejects with ECONNREFUSED if nothing listens. */
  connect(port: number): Promise<PodSocket>;
}

function randomId(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (c?.randomUUID) return c.randomUUID().replace(/-/g, "").slice(0, 16);
  return Math.random().toString(16).slice(2, 18);
}
import { createEngineBackend } from "./host/backend.js";
import { HostExecController, type HostExecSide, type PodHostExec } from "./host-exec/controller.js";
import { engineFromSpecs } from "./exec/options.js";
import { bootRemote } from "./exec/client.js";
import { VERSION } from "./version.js";
import { podTools, type PodTools } from "./tools.js";

/**
 * The SDK's own execution origin for this version (docs/deploy.md, "Execution origin"): where pods
 * with host processes run by default (Pod.defaultExecutionOrigin). Its assets are under the same
 * version: relative to this page, ../engine/, ../fs-worker/, ../net-worker/, ../host-exec/.
 */
export const DEFAULT_EXECUTION_ORIGIN = `https://webpodexec.top/webpod/v${VERSION}/sdk/exec-frame.html`;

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

function resolveConfig(options: BootOptions): PodConfig {
  const isolated = globalThis.crossOriginIsolated === true;
  if (options.isolation === "require" && !isolated) {
    throw new WebPodError("UNSUPPORTED", "cross-origin isolation required (serve COOP/COEP or use ensureCrossOriginIsolation)");
  }
  const mode: IsolationMode = isolated ? "iso" : "noiso";
  const cpus = options.cpus ?? 1;
  if (!Number.isInteger(cpus) || cpus < 1) throw new WebPodError("EINVAL", `invalid cpus: ${cpus}`);
  if (cpus > 1 && mode === "noiso") throw new WebPodError("UNSUPPORTED", "cpus > 1 requires cross-origin isolation");
  return {
    image: options.image ?? DEFAULT_IMAGE,
    memoryBytes: options.memory === undefined ? DEFAULT_MEMORY : parseSize(options.memory),
    cpus,
    persist: options.persist ?? null,
    mode,
    defaults: { memory: options.memory === undefined, cpus: options.cpus === undefined },
  };
}


/** `backend` with `release` run once it is disposed (same object, its dispose wrapped). */
function withRelease<B extends PodBackend>(backend: B, release: (() => void) | null): B {
  if (!release) return backend;
  const dispose = backend.dispose.bind(backend);
  backend.dispose = async () => {
    try {
      await dispose();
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

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let out = "";
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return out + decoder.decode();
    out += decoder.decode(value, { stream: true });
  }
}

export class Pod {
  readonly config: PodConfig;
  readonly fs: PodFs;
  readonly net: PodNet;
  /** Identifies this pod in preview URLs. */
  readonly id = randomId();
  #backend: PodBackend;
  #hostExec: HostExecSide;
  #tools: PodTools | null = null;
  #disposed = false;

  /**
   * Where pods with host processes run unless they say otherwise (`hostExec.node` without
   * `executionOrigin`): an execution origin of the SDK's own, so that code npm installs runs apart
   * from the app. Set it to your own deployment, or to false to run them in the page by default.
   */
  static defaultExecutionOrigin: string | false = DEFAULT_EXECUTION_ORIGIN;

  /**
   * Where `pod.net.expose` shows previews when its options name no `relay`: the SDK's own preview
   * origins, one per preview (`DEFAULT_PREVIEW_RELAY`), so that the guest's pages reach neither the
   * app nor other previews. Set it to your own preview origin's relay, or to false to serve previews
   * from the app's origin by default (only preview code you trust).
   */
  static defaultPreviewRelay: string | false = DEFAULT_PREVIEW_RELAY;

  private constructor(config: PodConfig, backend: PodBackend, hostExec: HostExecSide) {
    this.config = config;
    this.#backend = backend;
    this.#hostExec = hostExec;
    this.fs = this.#guardFs(backend.fs);
    this.net = {
      expose: async (port, options) => exposePort(this.id, this.#netSink(), port, { ...options, relay: options?.relay ?? Pod.defaultPreviewRelay }),
      connect: async (port) => {
        const socket = await connectOverPort(this.#netSink(), port);
        withAsyncIterator(socket.readable);
        return socket;
      },
    };
  }

  /** `fetch()` against a guest service: `pod.fetch("http://localhost:8000/api")` (`https://localhost`: a host TLS server's). */
  async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    return fetchOverPort(this.#netSink(), input, init);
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
    return pod;
  }

  static async #boot(options: BootOptions): Promise<Pod> {
    // Host processes run in an execution origin unless the app says where (false: this page).
    const defaulted = options.executionOrigin === undefined && options.hostExec?.node === true && options.backend === undefined && Pod.defaultExecutionOrigin !== false;
    const execution = defaulted ? Pod.defaultExecutionOrigin : options.executionOrigin;
    if (typeof execution === "string") {
      const release = claimLan(options, new URL(execution, globalThis.location?.href).href);
      try {
        if (!options.engine) throw new WebPodError("ENGINE_UNAVAILABLE", "no engine configured: pass options.engine (manifestUrl)");
        // hostExec.workerUrl defaults to the execution origin's own (frameHostExec).
        const backend = await bootRemote({ ...options, executionOrigin: execution });
        return new Pod(backend.config, withRelease(backend, release), backend.hostExec);
      } catch (e) {
        release?.();
        if (defaulted && e instanceof WebPodError && e.code !== "DISPOSED") {
          const why = e.message.slice(e.code.length + 2);
          throw new WebPodError(e.code, `${why} (with hostExec.node the pod runs in an execution origin unless executionOrigin says otherwise: Pod.defaultExecutionOrigin, ${execution}; executionOrigin: false runs it in this page, for code you trust)`);
        }
        throw e;
      }
    }
    const config = resolveConfig(options);
    if (options.hostExec?.node === true && !options.hostExec.workerUrl) {
      throw new WebPodError("EINVAL", "hostExec.node needs hostExec.workerUrl (@webpodjs/host-exec's dist/worker.js)");
    }
    const source = options.backend;
    let backend: PodBackend;
    const release = claimLan(options, "page");
    try {
      if (source !== undefined) backend = typeof source === "function" ? await source(config) : source;
      else if (options.engine) {
        // Host processes' $HOME and /tmp (the image's host shares) are mounted in the guest with hostExec only.
        backend = await createEngineBackend(config, { network: options.network, ...engineFromSpecs(options.engine), ...(options.hostExec?.node === true ? { hostShares: true } : {}) });
      }
      else throw new WebPodError("ENGINE_UNAVAILABLE", "no engine configured: pass options.engine (manifestUrl) or options.backend");
    } catch (e) {
      release?.();
      throw e;
    }
    backend = withRelease(backend, release);
    let hostExec: HostExecController;
    try {
      hostExec = await HostExecController.create(backend, options.hostExec);
    } catch (e) {
      await backend.dispose().catch(() => {});
      throw e;
    }
    return new Pod(config, backend, hostExec);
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
  on(event: "agent-restart", listener: (event: AgentRestart) => void): () => void {
    if (event !== "agent-restart") throw new WebPodError("EINVAL", `unknown pod event: ${String(event)}`);
    return this.#backend.onAgentRestart?.(listener) ?? (() => {});
  }

  /** Host node processes (experimental; `Pod.boot({ hostExec: { node: true } })`). */
  get hostExec(): PodHostExec {
    return this.#hostExec;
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
    return this.#disposed;
  }

  spawn(command: string, args: string[] = [], options: SpawnOptions = {}): PodProcess {
    this.#check();
    const pty = options.pty === true ? { cols: 80, rows: 24 } : options.pty || undefined;
    const req = { command, args, cwd: options.cwd, env: options.env, pty, user: options.user };
    const host = this.#hostExec.spawn(req);
    const proc: BackendProcess = host ?? this.#backend.spawn(req);
    const runner = host ? "host" : (this.#hostExec.runnerOf?.(req) ?? "guest");
    if (proc.runner === undefined) Object.defineProperty(proc, "runner", { value: runner, enumerable: true });
    // `for await (const c of p.stdout)` must work on iOS too.
    withAsyncIterator(proc.stdout);
    withAsyncIterator(proc.stderr);
    if (options.stdin === undefined) return proc;
    toStream(options.stdin)
      .pipeTo(proc.stdin)
      .catch(() => {});
    return {
      pid: proc.pid,
      stdin: rejectingWritable("stdin was supplied by options.stdin"),
      stdout: proc.stdout,
      stderr: proc.stderr,
      exit: proc.exit,
      kill: (signal) => proc.kill(signal),
      resize: (size) => proc.resize(size),
      runner,
    };
  }

  /** Runs a command to completion and collects its output as text. */
  async exec(command: string, args: string[] = [], options: SpawnOptions = {}): Promise<ExecResult> {
    const proc = this.spawn(command, args, { stdin: "", ...options });
    const [stdout, stderr, status] = await Promise.all([readAll(proc.stdout), readAll(proc.stderr), proc.exit]);
    return { ...status, stdout, stderr };
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    unexposePod(this.id);
    await this.#hostExec.dispose();
    await this.#backend.dispose();
  }

  #netSink(): NetPortSink {
    this.#check();
    const net = this.#backend.net;
    if (!net) throw new WebPodError("UNSUPPORTED", "this backend has no inbound networking");
    return net;
  }

  #check(): void {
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
      watch: guard(fs.watch),
      ...(fs.sync ? { sync: guard(fs.sync) } : {}),
    };
  }
}
