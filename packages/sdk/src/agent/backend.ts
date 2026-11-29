import { WebPodError, type WebPodErrorCode } from "../errors.js";
import { SIGNAL_NUMBERS } from "../types.js";
import type { BackendProcess, BackendSpawnRequest, ExitStatus, PodBackend, PodFs, PtySize, Signal } from "../types.js";
import {
  DEFAULT_WINDOW,
  FrameDecoder,
  type GuestMsg,
  type HostMsg,
  MAX_CHUNK,
  type OutputStreamId,
  PROTOCOL_VERSION,
  decodeGuestMsg,
  encodeHostMsg,
} from "./protocol.js";

/** A reliable byte stream to the guest agent (e.g. the org.webpod.agent channel from webpod-host). */
export interface AgentTransport {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
}

export interface AgentBackendOptions {
  transport: AgentTransport;
  /** File system for `pod.fs`; the agent protocol has no file operations. */
  fs?: PodFs;
  /** Milliseconds to wait for the agent's hello. Default 30000. */
  helloTimeoutMs?: number;
}

export interface AgentBackend extends PodBackend {
  /** Agent identification from its hello, e.g. `webpod-agent 0.0.0`. */
  readonly agent: string;
}

const SIGNAL_NAMES = new Map<number, Signal>(Object.entries(SIGNAL_NUMBERS).map(([k, v]) => [v, k as Signal]));
const ERRNO_CODES: Record<number, WebPodErrorCode> = { 2: "ENOENT", 13: "EACCES", 20: "ENOTDIR", 21: "EISDIR" };

function unsupportedFs(): PodFs {
  const fail = async (): Promise<never> => {
    throw new WebPodError("UNSUPPORTED", "no file system attached to this agent backend");
  };
  return { readFile: fail, writeFile: fail, readdir: fail, mkdir: fail, rm: fail, stat: fail };
}

class Deferred<T> {
  readonly promise: Promise<T>;
  resolve!: (v: T) => void;
  reject!: (e: unknown) => void;
  constructor() {
    this.promise = new Promise<T>((res, rej) => {
      this.resolve = res;
      this.reject = rej;
    });
    this.promise.catch(() => {});
  }
}

/** Output of one stream: chunks are acked to the agent only when the consumer reads them. */
class OutputQueue {
  readonly stream: ReadableStream<Uint8Array>;
  #chunks: Uint8Array[] = [];
  #ended = false;
  #error: unknown;
  #wake: (() => void) | undefined;

  constructor(ack: (bytes: number) => void) {
    this.stream = new ReadableStream<Uint8Array>(
      {
        pull: async (controller) => {
          while (this.#chunks.length === 0 && !this.#ended) await new Promise<void>((r) => (this.#wake = r));
          const chunk = this.#chunks.shift();
          if (chunk) {
            controller.enqueue(chunk);
            ack(chunk.length);
          } else if (this.#error !== undefined) controller.error(this.#error);
          else controller.close();
        },
        cancel: () => {
          // Keep the guest flowing when nobody reads: ack everything from now on.
          for (const c of this.#chunks) ack(c.length);
          this.#chunks = [];
          this.#ended = true;
          this.push = (c) => ack(c.length);
        },
      },
      { highWaterMark: 0 },
    );
  }

  push(chunk: Uint8Array): void {
    this.#chunks.push(chunk);
    this.#wake?.();
  }

  end(error?: unknown): void {
    this.#ended = true;
    this.#error = error;
    this.#wake?.();
  }
}

class AgentProcess implements BackendProcess {
  readonly pid: Promise<number>;
  readonly stdin: WritableStream<Uint8Array>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exit: Promise<ExitStatus>;
  readonly out: [OutputQueue, OutputQueue];
  readonly #pid = new Deferred<number>();
  readonly #exit = new Deferred<ExitStatus>();
  #unacked = 0;
  #creditWaiters: (() => void)[] = [];
  #done = false;

  constructor(
    readonly id: number,
    readonly send: (msg: HostMsg) => Promise<void>,
    pty: boolean,
  ) {
    this.pid = this.#pid.promise;
    this.exit = this.#exit.promise;
    const ack = (stream: OutputStreamId) => (bytes: number) => {
      if (!this.#done) void this.send({ type: "outputAck", id, stream, bytes }).catch(() => {});
    };
    this.out = [new OutputQueue(ack(1)), new OutputQueue(ack(2))];
    this.stdout = this.out[0].stream;
    this.stderr = this.out[1].stream;
    if (pty) this.out[1].end();
    this.stdin = new WritableStream<Uint8Array>({
      write: async (chunk) => {
        for (let off = 0; off < chunk.length; off += MAX_CHUNK) {
          const data = chunk.subarray(off, off + MAX_CHUNK);
          while (this.#unacked + data.length > DEFAULT_WINDOW && !this.#done) {
            await new Promise<void>((r) => this.#creditWaiters.push(r));
          }
          if (this.#done) return;
          this.#unacked += data.length;
          await this.send({ type: "stdin", id, data: data.slice() });
        }
      },
      close: async () => {
        if (!this.#done) await this.send({ type: "closeStdin", id });
      },
      abort: async () => {
        if (!this.#done) await this.send({ type: "closeStdin", id });
      },
    });
  }

  #wakeWriters(): void {
    for (const w of this.#creditWaiters.splice(0)) w();
  }

  handle(msg: GuestMsg): void {
    switch (msg.type) {
      case "spawned":
        this.#pid.resolve(msg.pid);
        break;
      case "spawnFailed": {
        const err = new WebPodError(ERRNO_CODES[msg.errno] ?? "SPAWN_FAILED", msg.message);
        this.fail(err);
        break;
      }
      case "output":
        this.out[msg.stream - 1].push(msg.data);
        break;
      case "stdinAck":
        this.#unacked -= msg.bytes;
        this.#wakeWriters();
        break;
      case "exited": {
        this.#done = true;
        this.out.forEach((q) => q.end());
        this.#wakeWriters();
        const signal = msg.signal === null ? null : (SIGNAL_NAMES.get(msg.signal) ?? null);
        this.#exit.resolve({ code: msg.code ?? (signal === null ? 128 + (msg.signal ?? 0) : null), signal });
        break;
      }
    }
  }

  fail(error: unknown): void {
    this.#done = true;
    this.#pid.reject(error);
    this.#exit.reject(error);
    this.out.forEach((q) => q.end(error));
    this.#wakeWriters();
  }

  async kill(signal: Signal = "SIGTERM"): Promise<void> {
    if (!this.#done) await this.send({ type: "signal", id: this.id, signal: SIGNAL_NUMBERS[signal] });
  }

  async resize(size: PtySize): Promise<void> {
    if (!this.#done) await this.send({ type: "resize", id: this.id, size });
  }
}

/** Connects to a guest agent over `transport` and waits for its hello. */
export async function createAgentBackend(options: AgentBackendOptions): Promise<AgentBackend> {
  const writer = options.transport.writable.getWriter();
  const reader = options.transport.readable.getReader();
  const procs = new Map<number, AgentProcess>();
  const decoder = new FrameDecoder();
  let nextId = 1;
  let closed: unknown;
  let writes = Promise.resolve();

  const send = (msg: HostMsg): Promise<void> => {
    if (closed !== undefined) return Promise.reject(closed);
    const frame = encodeHostMsg(msg);
    writes = writes.then(() => writer.write(frame));
    return writes;
  };

  const hello = new Deferred<string>();
  const shutdown = (error: unknown) => {
    if (closed !== undefined) return;
    closed = error;
    hello.reject(error);
    for (const p of procs.values()) p.fail(error);
    procs.clear();
  };

  const dispatch = (msg: GuestMsg) => {
    if (msg.type === "hello") {
      if (msg.version !== PROTOCOL_VERSION) {
        shutdown(new WebPodError("UNSUPPORTED", `agent speaks protocol ${msg.version}, SDK ${PROTOCOL_VERSION}`));
        return;
      }
      hello.resolve(msg.agent);
      return;
    }
    if (msg.type === "error") {
      console.warn(`webpod-agent: ${msg.message}`);
      return;
    }
    const proc = procs.get(msg.id);
    if (!proc) return;
    proc.handle(msg);
    if (msg.type === "exited" || msg.type === "spawnFailed") procs.delete(msg.id);
  };

  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        decoder.push(value);
        for (let body = decoder.next(); body; body = decoder.next()) dispatch(decodeGuestMsg(body));
      }
      shutdown(new WebPodError("DISPOSED", "agent connection closed"));
    } catch (e) {
      shutdown(e instanceof WebPodError ? e : new WebPodError("PROTOCOL", String(e)));
    }
  })();

  const timeoutMs = options.helloTimeoutMs ?? 30000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const agent = await Promise.race([
    hello.promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new WebPodError("ENGINE_UNAVAILABLE", "guest agent did not say hello")), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
  await send({ type: "hello", version: PROTOCOL_VERSION });

  return {
    agent,
    fs: options.fs ?? unsupportedFs(),
    spawn(req: BackendSpawnRequest): BackendProcess {
      const id = nextId++;
      const proc = new AgentProcess(id, send, req.pty !== undefined);
      procs.set(id, proc);
      send({
        type: "spawn",
        id,
        command: req.command,
        args: req.args,
        env: Object.entries(req.env ?? {}),
        cwd: req.cwd ?? null,
        pty: req.pty ?? null,
      }).catch((e) => {
        procs.delete(id);
        proc.fail(e);
      });
      return proc;
    },
    async dispose() {
      shutdown(new WebPodError("DISPOSED", "pod has been disposed"));
      await writer.close().catch(() => {});
      await reader.cancel().catch(() => {});
    },
  };
}
