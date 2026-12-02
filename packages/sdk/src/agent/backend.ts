import { WebPodError } from "../errors.js";
import { createFsRouter } from "../fs-router.js";
import { SIGNAL_NUMBERS } from "../types.js";
import type { BackendProcess, BackendSpawnRequest, ExitStatus, FsEvent, PodBackend, PodFs, PtySize, Signal } from "../types.js";
import { hiddenNote, visibleDeadline, visibleTimeout } from "../timers.js";
import { AgentFs, errnoError } from "./fs.js";
import {
  DEFAULT_WINDOW,
  FrameDecoder,
  type FsEventMsg,
  type FsOp,
  type FsReply,
  type GuestHostModeMsg,
  type GuestMsg,
  type HostModeMsg,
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
  /**
   * File systems that serve guest subtrees directly (e.g. `{ "/workspace": opfsFs }`); every other
   * path goes through the agent, as do subtrees mounted as `null` inside them.
   */
  mounts?: Record<string, PodFs | null>;
  /**
   * Pod root CA certificate (PEM, never the key) to install before the backend is returned, so
   * TLS interception is trusted by curl, node, pip, git, java, ... in the guest.
   */
  caCertificate?: string;
  /**
   * Take over a running agent (after a memory snapshot restore): the stream may start mid-frame, so
   * it is scanned for the agent's hello, requested with one Resume.
   */
  resume?: boolean;
  /** Milliseconds to wait for the agent's hello (visible time: a hidden page pauses it). Default 30000. */
  helloTimeoutMs?: number;
  /**
   * Called before each spawn; when it returns a promise, the spawn (and what the process is sent
   * meanwhile, such as stdin) waits for it, failed or not. The engine backend passes the shared
   * workspace's `settle`: page changes are replayed in the guest first.
   */
  beforeSpawn?: () => Promise<unknown> | undefined;
}

export interface CaInstallResult {
  /** System bundle that now includes the CA; the CA env vars point at it. */
  bundle: string | null;
  /** Trust stores that could not be updated. */
  warnings: string[];
  /**
   * Resolves with warnings once the background work (update-ca-certificates, update-ca-trust,
   * JDK keytool) is done. Until then Java may not trust the CA; curl, node, Python, git already do.
   */
  settled: Promise<string[]>;
}

/** Host mode messages with the agent (agents with `host-exec`, docs/agent-protocol.md "Host mode"). */
export interface HostModeChannel {
  send(msg: HostModeMsg): Promise<void>;
  /** Where the agent's host mode messages go (one listener; null drops them). */
  listen(listener: ((msg: GuestHostModeMsg) => void) | null): void;
  /** Resolves once the connection to the agent is over. */
  readonly closed: Promise<void>;
}

export interface AgentBackend extends PodBackend {
  /** Agent identification from its hello, e.g. `webpod-agent 0.0.0`. */
  readonly agent: string;
  /** Appends a CA certificate to the guest's trust stores (idempotent). */
  installCa(pem: string): Promise<CaInstallResult>;
  /** `settled` of the `caCertificate` install, or null when none was given. */
  readonly caSettled: Promise<string[]> | null;
  /**
   * Tells the guest about changes made outside it (e.g. the page writing the shared workspace) so
   * inotify watchers in the guest fire. Resolves to true once the agent has replayed them (agents
   * with `fs-replay`; nothing to replay while nothing in the guest watches), to false once sent
   * to an older agent.
   */
  notifyChanges(changes: FsEvent[]): Promise<boolean>;
  /** Every guest file system to disk (`sync`; agents with `fs-sync`, else nothing). */
  sync(): Promise<void>;
  /** sync + FIFREEZE of each mount point; the agent thaws by itself after `timeoutMs`. */
  freeze(paths: string[], timeoutMs?: number): Promise<void>;
  thaw(): Promise<void>;
  /** After restoring a memory snapshot: wall clock and RNG reseed (defaults: now, 64 random bytes). */
  reseed(unixMs?: number, entropy?: Uint8Array): Promise<void>;
  mount(source: string, target: string, fstype: string, options?: string): Promise<void>;
  /** Host processes' ports held in the guest (agents with `host-listen`), else null. */
  readonly hostListen: import("../host-exec/controller.js").HostGuestPorts | null;
  /** Host mode, when the agent has it (`host-exec`), else null. */
  readonly hostMode: HostModeChannel | null;
  /** kill(2) in the guest with user `uid`'s permission (agents with `kill`): 0 or the errno; else null. */
  readonly killPid: ((pid: number, signal: number, uid: number) => Promise<number>) | null;
}

/** The bytes of FsReplay / FsNotify parts: well within a frame (MAX_FRAME), a few round trips for a big batch. */
const REPLAY_PART_BYTES = 256 * 1024;
const pathBytes = new TextEncoder();
/**
 * A batch of page changes in parts of REPLAY_PART_BYTES at most, in order: one batch of a host process's writes can be
 * thousands of paths (npm ci replacing node_modules: 16k, 1.6 MB), above MAX_FRAME, at which the agent ends the
 * session and kills the guest processes it started.
 */
export function replayParts(msgs: FsEventMsg[]): FsEventMsg[][] {
  const parts: FsEventMsg[][] = [];
  let part: FsEventMsg[] = [];
  let bytes = 0;
  for (const m of msgs) {
    // kind u8, then the path (u32 length and its UTF-8).
    const n = 5 + pathBytes.encode(m.path).length;
    if (part.length && bytes + n > REPLAY_PART_BYTES) {
      parts.push(part);
      part = [];
      bytes = 0;
    }
    part.push(m);
    bytes += n;
  }
  if (part.length) parts.push(part);
  return parts;
}

const SIGNAL_NAMES = new Map<number, Signal>(Object.entries(SIGNAL_NUMBERS).map(([k, v]) => [v, k as Signal]));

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
        const err = errnoError(msg.errno, msg.message, "SPAWN_FAILED");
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
  const fsRequests = new Map<number, Deferred<FsReply>>();
  const caRequests = new Map<number, { installed: Deferred<CaInstallResult>; settled: Deferred<string[]> }>();
  const opRequests = new Map<number, Deferred<void>>();
  const listenRequests = new Map<number, Deferred<{ req: number; port: number } | { errno: number }>>();
  const connectRequests = new Map<number, Deferred<{ port: number } | { errno: number }>>();
  const killRequests = new Map<number, Deferred<number>>();
  const watches = new Map<number, (events: FsEventMsg[]) => void>();
  let nextReq = 1;
  let nextWatch = 1;
  const decoder = new FrameDecoder();
  let nextId = 1;
  let closed: unknown;
  let writes = Promise.resolve();

  const send = (msg: HostMsg): Promise<void> => {
    if (closed !== undefined) return Promise.reject(closed);
    let frame: Uint8Array;
    try {
      frame = encodeHostMsg(msg);
    } catch (e) {
      return Promise.reject(e);
    }
    writes = writes.then(() => writer.write(frame));
    return writes;
  };

  const hello = new Deferred<string>();
  const ended = new Deferred<void>();
  let hostListener: ((msg: GuestHostModeMsg) => void) | null = null;
  const shutdown = (error: unknown) => {
    if (closed !== undefined) return;
    closed = error;
    ended.resolve();
    hello.reject(error);
    for (const p of procs.values()) p.fail(error);
    procs.clear();
    for (const r of fsRequests.values()) r.reject(error);
    fsRequests.clear();
    for (const r of opRequests.values()) r.reject(error);
    opRequests.clear();
    for (const r of listenRequests.values()) r.reject(error);
    listenRequests.clear();
    for (const r of connectRequests.values()) r.reject(error);
    connectRequests.clear();
    for (const r of killRequests.values()) r.reject(error);
    killRequests.clear();
    for (const r of caRequests.values()) {
      r.installed.reject(error);
      r.settled.reject(error);
    }
    caRequests.clear();
    watches.clear();
  };

  // A hello after the first is a new session of the agent: its last one ended (a frame it could not read from an older
  // agent, a crash) and took the processes it ran with it, and its host-mode state. That connection is over: what is
  // pending, and what comes after, fails with AGENT_RESTARTED instead of waiting for answers that never come.
  // But after a Resume one more may be its answer to it, before anything else (the agent's own new session said the
  // first).
  let greeted = false;
  let resumeHello = options.resume === true;
  const dispatch = (msg: GuestMsg) => {
    if (msg.type === "hello") {
      if (msg.version !== PROTOCOL_VERSION) {
        shutdown(new WebPodError("UNSUPPORTED", `agent speaks protocol ${msg.version}, SDK ${PROTOCOL_VERSION}`));
        return;
      }
      if (!greeted) {
        greeted = true;
        hello.resolve(msg.agent);
      } else if (resumeHello) resumeHello = false;
      else {
        console.warn("webpod-agent: the guest agent started a new session: its processes ended");
        shutdown(new WebPodError("AGENT_RESTARTED", "the guest agent restarted: the processes it ran have ended"));
      }
      return;
    }
    resumeHello = false;
    if (msg.type === "fsResult") {
      const pending = fsRequests.get(msg.req);
      fsRequests.delete(msg.req);
      if ("ok" in msg) pending?.resolve(msg.ok);
      else pending?.reject(errnoError(msg.errno, msg.message));
      return;
    }
    if (msg.type === "caInstalled") {
      const pending = caRequests.get(msg.req);
      pending?.installed.resolve({ bundle: msg.bundle, warnings: msg.warnings, settled: pending.settled.promise });
      if (msg.bundle === null) {
        pending?.settled.resolve([]);
        caRequests.delete(msg.req);
      }
      return;
    }
    if (msg.type === "result") {
      const pending = opRequests.get(msg.req);
      opRequests.delete(msg.req);
      if (msg.errno === 0) pending?.resolve();
      else pending?.reject(errnoError(msg.errno, msg.message || `errno ${msg.errno}`));
      return;
    }
    if (msg.type === "killed") {
      killRequests.get(msg.req)?.resolve(msg.errno);
      killRequests.delete(msg.req);
      return;
    }
    if (msg.type === "hostConnected") {
      const pending = connectRequests.get(msg.req);
      connectRequests.delete(msg.req);
      pending?.resolve(msg.errno === 0 ? { port: msg.port } : { errno: msg.errno });
      return;
    }
    if (msg.type === "hostListening") {
      const pending = listenRequests.get(msg.req);
      listenRequests.delete(msg.req);
      pending?.resolve(msg.errno === 0 ? { req: msg.req, port: msg.port } : { errno: msg.errno });
      return;
    }
    if (msg.type === "caSettled") {
      caRequests.get(msg.req)?.settled.resolve(msg.warnings);
      caRequests.delete(msg.req);
      return;
    }
    if (msg.type === "fsEvents") {
      watches.get(msg.watch)?.(msg.events);
      return;
    }
    if (msg.type === "error") {
      console.warn(`webpod-agent: ${msg.message}`);
      return;
    }
    if (msg.type.startsWith("host")) {
      hostListener?.(msg as GuestHostModeMsg);
      return;
    }
    const proc = procs.get(msg.id);
    if (!proc) return;
    proc.handle(msg);
    if (msg.type === "exited" || msg.type === "spawnFailed") procs.delete(msg.id);
  };

  // Resume: skip whatever precedes the agent's hello frame ([len][0x81][version u16][len]"webpod-agent").
  let syncing = options.resume === true;
  let pendingBytes = new Uint8Array(0);
  const HELLO_NAME = new TextEncoder().encode("webpod-agent");
  const findHello = (buf: Uint8Array): number => {
    outer: for (let p = 11; p + HELLO_NAME.length <= buf.length; p++) {
      for (let i = 0; i < HELLO_NAME.length; i++) if (buf[p + i] !== HELLO_NAME[i]) continue outer;
      if (buf[p - 7] === 0x81) return p - 11;
    }
    return -1;
  };
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (syncing) {
          const merged = new Uint8Array(pendingBytes.length + value.length);
          merged.set(pendingBytes);
          merged.set(value, pendingBytes.length);
          const start = findHello(merged);
          if (start < 0) {
            pendingBytes = merged.slice(-64 * 1024);
            continue;
          }
          syncing = false;
          decoder.push(merged.subarray(start));
        } else decoder.push(value);
        for (let body = decoder.next(); body; body = decoder.next()) dispatch(decodeGuestMsg(body));
      }
      shutdown(new WebPodError("DISPOSED", "agent connection closed"));
    } catch (e) {
      shutdown(e instanceof WebPodError ? e : new WebPodError("PROTOCOL", String(e)));
    }
  })();

  // Exactly one Resume: the ring is reliable, and a repeated Resume arriving after the hello would
  // make the agent drop processes the new session already started. (An agent that restarts its
  // session on its own says hello anyway.)
  if (options.resume) void send({ type: "resume" }).catch(() => {});
  const helloDeadline = visibleDeadline(options.helloTimeoutMs ?? 30000, (note) => new WebPodError("ENGINE_UNAVAILABLE", `guest agent did not say hello${note}`));
  const agent = await Promise.race([hello.promise, helloDeadline.promise]).finally(helloDeadline.cancel);
  await send({ type: "hello", version: PROTOCOL_VERSION });

  const agentFs = new AgentFs({
    canSync: /(^|\s)fs-sync(\s|$)/.test(agent),
    request(op: FsOp): Promise<FsReply> {
      const req = nextReq++;
      const pending = new Deferred<FsReply>();
      fsRequests.set(req, pending);
      send({ type: "fs", req, op }).catch((e) => {
        fsRequests.delete(req);
        pending.reject(e);
      });
      return pending.promise;
    },
    addWatch(listener) {
      const watch = nextWatch++;
      watches.set(watch, listener);
      return watch;
    },
    removeWatch(watch) {
      watches.delete(watch);
    },
  });

  const installCa = (pem: string): Promise<CaInstallResult> => {
    const req = nextReq++;
    const pending = { installed: new Deferred<CaInstallResult>(), settled: new Deferred<string[]>() };
    caRequests.set(req, pending);
    send({ type: "installCa", req, pem }).catch((e) => {
      caRequests.delete(req);
      pending.installed.reject(e);
      pending.settled.reject(e);
    });
    return pending.installed.promise;
  };
  let caSettled: Promise<string[]> | null = null;
  if (options.caCertificate !== undefined) {
    const result = await installCa(options.caCertificate);
    if (result.bundle === null) throw new WebPodError("EINVAL", `CA not installed: ${result.warnings.join("; ")}`);
    for (const w of result.warnings) console.warn(`webpod-agent: CA: ${w}`);
    caSettled = result.settled;
    caSettled.then((ws) => ws.forEach((w) => console.warn(`webpod-agent: CA: ${w}`))).catch(() => {});
  }

  const EVENT_KINDS = { create: 1, modify: 2, delete: 3, overflow: 4 } as const;
  const replayAcks = /(^|\s)fs-replay(\s|$)/.test(agent);
  // Freeze/Thaw/Reseed/Mount answer quickly; an agent that does not know the message never does.
  const op = (build: (req: number) => HostMsg, timeoutMs = 30000): Promise<void> => {
    const req = nextReq++;
    const pending = new Deferred<void>();
    opRequests.set(req, pending);
    const cancel = visibleTimeout(timeoutMs, (hidden) => {
      if (opRequests.delete(req)) pending.reject(new WebPodError("EIO", `agent did not answer ${build(req).type} (outdated agent?)${hiddenNote(hidden)}`));
    });
    void pending.promise.finally(cancel).catch(() => {});
    send(build(req)).catch((e) => {
      opRequests.delete(req);
      pending.reject(e);
    });
    return pending.promise;
  };

  const hostListen = /(^|\s)host-listen(\s|$)/.test(agent)
    ? {
        listen(addr: string, port: number, uid: number) {
          const req = nextReq++;
          const pending = new Deferred<{ req: number; port: number } | { errno: number }>();
          listenRequests.set(req, pending);
          send({ type: "hostListen", req, addr, port, uid }).catch((e) => {
            listenRequests.delete(req);
            pending.reject(e);
          });
          return pending.promise;
        },
        unlisten(req: number) {
          void send({ type: "hostUnlisten", req }).catch(() => {});
        },
        connect(port: number) {
          const req = nextReq++;
          const pending = new Deferred<{ port: number } | { errno: number }>();
          connectRequests.set(req, pending);
          send({ type: "hostConnect", req, port }).catch((e) => {
            connectRequests.delete(req);
            pending.reject(e);
          });
          return pending.promise;
        },
      }
    : null;

  const killPid = /(^|\s)kill(\s|$)/.test(agent)
    ? (pid: number, signal: number, uid: number) => {
        const req = nextReq++;
        const pending = new Deferred<number>();
        killRequests.set(req, pending);
        send({ type: "kill", req, pid, signal, uid }).catch((e) => {
          killRequests.delete(req);
          pending.reject(e);
        });
        return pending.promise;
      }
    : null;

  const hostMode: HostModeChannel | null = /(^|\s)host-exec(\s|$)/.test(agent)
    ? {
        send: (msg) => send(msg),
        listen: (listener) => void (hostListener = listener),
        closed: ended.promise,
      }
    : null;

  return {
    agent,
    hostListen,
    hostMode,
    killPid,
    installCa,
    caSettled,
    freeze: (paths, timeoutMs = 10000) => op((req) => ({ type: "freeze", req, paths, timeoutMs })),
    thaw: () => op((req) => ({ type: "thaw", req })),
    reseed: (unixMs = Date.now(), entropy = crypto.getRandomValues(new Uint8Array(64))) =>
      op((req) => ({ type: "reseed", req, unixMs, entropy })),
    mount: (source, target, fstype, options = "") => op((req) => ({ type: "mount", req, source, target, fstype, options })),
    sync: () => agentFs.sync(),
    notifyChanges: (changes) => {
      const parts = replayParts(changes.map((c) => ({ kind: EVENT_KINDS[c.type], path: c.path })));
      if (!replayAcks) return parts.reduce((p, part) => p.then(() => send({ type: "fsNotify", changes: part })), Promise.resolve()).then(() => false);
      // Each answered once its part is replayed: behind a backlog of earlier ones, so no 30 s limit.
      return parts.reduce((p, part) => p.then(() => op((req) => ({ type: "fsReplay", req, changes: part }), 600000)), Promise.resolve()).then(() => true);
    },
    fs: createFsRouter(agentFs, options.mounts),
    spawn(req: BackendSpawnRequest): BackendProcess {
      const id = nextId++;
      const gate = options.beforeSpawn?.()?.then(
        () => {},
        () => {},
      );
      // Behind the gate, the spawn goes first: its callback is the first one queued on it.
      const later = (msg: HostMsg) => (gate ? gate.then(() => send(msg)) : send(msg));
      const proc = new AgentProcess(id, later, req.pty !== undefined);
      procs.set(id, proc);
      later({
        type: "spawn",
        id,
        command: req.command,
        args: req.args,
        env: Object.entries(req.env ?? {}),
        cwd: req.cwd ?? null,
        pty: req.pty ?? null,
        user: req.user ?? null,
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
