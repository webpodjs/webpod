import { withAsyncIterator } from "./streams.js";
import { WebPodError } from "./errors.js";
import type {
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
import { exposePort, unexposePod } from "./net/preview.js";
import type { ExposeOptions } from "./net/preview.js";
import type { NetPortSink } from "./net/protocol.js";

/** Inbound networking: reach services running in the guest. */
export interface PodNet {
  /**
   * Serve guest port `port` to the page: returns a same-origin URL (`.../__webpod/<podId>/<port>/`)
   * for iframes or links, served by the preview service worker.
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
import { HostExecController, type PodHostExec } from "./host-exec/controller.js";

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
  #hostExec: HostExecController;
  #disposed = false;

  private constructor(config: PodConfig, backend: PodBackend, hostExec: HostExecController) {
    this.config = config;
    this.#backend = backend;
    this.#hostExec = hostExec;
    this.fs = this.#guardFs(backend.fs);
    this.net = {
      expose: async (port, options) => exposePort(this.id, this.#netSink(), port, options),
      connect: async (port) => {
        const socket = await connectOverPort(this.#netSink(), port);
        withAsyncIterator(socket.readable);
        return socket;
      },
    };
  }

  /** `fetch()` against a guest service: `pod.fetch("http://localhost:8000/api")`. */
  async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    return fetchOverPort(this.#netSink(), input, init);
  }

  static async boot(options: BootOptions = {}): Promise<Pod> {
    const config = resolveConfig(options);
    if (options.hostExec?.node === true && !options.hostExec.workerUrl) {
      throw new WebPodError("EINVAL", "hostExec.node needs hostExec.workerUrl (@webpodjs/host-exec's dist/worker.js)");
    }
    const source = options.backend;
    let backend: PodBackend;
    if (source !== undefined) backend = typeof source === "function" ? await source(config) : source;
    else if (options.engine) backend = await createEngineBackend(config, { network: options.network, ...options.engine });
    else throw new WebPodError("ENGINE_UNAVAILABLE", "no engine configured: pass options.engine (manifestUrl) or options.backend");
    let hostExec: HostExecController;
    try {
      hostExec = await HostExecController.create(backend, options.hostExec);
    } catch (e) {
      await backend.dispose().catch(() => {});
      throw e;
    }
    return new Pod(config, backend, hostExec);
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
    const runner = host ? "host" : "guest";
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
