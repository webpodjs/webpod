import { WebPodError } from "../errors.js";
import { createFsRouter } from "../fs-router.js";
import { SIGNAL_NUMBERS } from "../types.js";
import type { AgentRestart, BackendProcess, BackendSpawnRequest, ExitStatus, FsEvent, PodBackend, PodFs, PodListen, PodListenChange, PodListens, PtySize, Signal } from "../types.js";
import { hiddenNote, progressTimeout, visibleDeadline, visibleTimeout } from "../timers.js";
import { ProcessOutput } from "../output.js";
import { AgentFs, errnoError } from "./fs.js";
import type { HostGuestUnix, HostUnixConn, HostUnixEvent } from "../host-exec/controller.js";
import {
  DEFAULT_WINDOW,
  FrameDecoder,
  type FsEventMsg,
  type FsOp,
  type FsReply,
  type GuestHostModeMsg,
  type GuestMsg,
  type GuestUnixMsg,
  type ListenEntryMsg,
  type HostModeMsg,
  type HostMsg,
  MAX_CHUNK,
  MAX_FRAME,
  type OutputStreamId,
  PROTOCOL_VERSION,
  ProtocolError,
  ZeroLengthFrame,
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
  /**
   * Bytes for the guest's initramfs on the agent's port, before the agent runs (the go of its hold,
   * engines/qemu-wasm/guest/init): written once it resolves, unless the agent said hello first (it went on without them).
   */
  preface?: Promise<Uint8Array>;
  /** Milliseconds to wait for the agent's hello (visible time: a hidden page pauses it). Default 30000. */
  helloTimeoutMs?: number;
  /**
   * Downloads the hello waits for (a cold boot's image reads, the FS Worker's): past helloTimeoutMs it waits on
   * until they make no progress for stallMs.
   */
  helloDownloads?: { stallMs: number; worker: { readonly downloaded: number; onDownload(listener: () => void): () => void } };
  /**
   * Called before each spawn; when it returns a promise, the spawn (and what the process is sent
   * meanwhile, such as stdin) waits for it, failed or not. The engine backend passes the shared
   * workspace's `settle`: page changes are replayed in the guest first.
   */
  beforeSpawn?: () => Promise<unknown> | undefined;
  /** Diagnostics (warnings of the agent, a session's restart, a resynced stream). Default: the console. */
  onLog?: (level: string, text: string) => void;
  /**
   * Restarts of the agent within a minute that the connection goes on after (agents with `rejoin`); at one more it
   * ends (`final`). Default 3; 0: it ends at the first.
   */
  maxRestarts?: number;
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

/** Host mode messages with the agent (agents with `host-exec`, docs/design/agent-protocol.md "Host mode"). */
export interface HostModeChannel {
  send(msg: HostModeMsg): Promise<void>;
  /** Where the agent's host mode messages go (one listener; null drops them). */
  listen(listener: ((msg: GuestHostModeMsg) => void) | null): void;
  /**
   * Called when the agent starts a new session that the connection goes on with: the host-mode processes of the last
   * are gone (their shims with it). Its HostExecInfo, the last one sent, is sent again. Unsubscribes when called.
   */
  onSession?(listener: () => void): () => void;
  /** Resolves once the connection to the agent is over. */
  readonly closed: Promise<void>;
}

export interface AgentBackend extends PodBackend {
  /** Agent identification from its hello, e.g. `webpod-agent 0.0.0`. */
  readonly agent: string;
  /** The agent's session: 1, then one more at each restart the connection went on after (agents with `rejoin`). */
  readonly session: number;
  onAgentRestart(listener: (event: AgentRestart) => void): () => void;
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
  /**
   * The agent's last answer to a replay, less than a second ago, said that nothing in the guest watches the workspace's
   * file system with inotify (agents with `fs-watched`): a recursive mkdir then makes its levels at once. Unknown (an
   * older agent, no answer yet) is false.
   */
  unwatched?(): boolean;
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
  /** Host processes' unix sockets in the guest (agents with `host-unix`), else null. */
  readonly hostUnix: HostGuestUnix | null;
  /** Whether spawn confines a process to its `landlock` layers (agents with `landlock`). */
  readonly landlock: boolean;
  /** Host mode, when the agent has it (`host-exec`), else null. */
  readonly hostMode: HostModeChannel | null;
  /** kill(2) in the guest with user `uid`'s permission (agents with `kill`): 0 or the errno; else null. */
  readonly killPid: ((pid: number, signal: number, uid: number) => Promise<number>) | null;
}

/**
 * How long the agent's answer that nothing in the guest watches the workspace's file system holds (fs-watched), for
 * the page's recursive mkdirs; the next replay's answer replaces it.
 */
const UNWATCHED_MS = 1000;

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

class AgentProcess implements BackendProcess {
  readonly pid: Promise<number>;
  readonly stdin: WritableStream<Uint8Array>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exit: Promise<ExitStatus>;
  /** Its output: each chunk acknowledged to the agent once it is read. */
  readonly out: [ProcessOutput, ProcessOutput] = [new ProcessOutput(), new ProcessOutput()];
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

  #ack(stream: OutputStreamId, bytes: number): void {
    if (!this.#done) void this.send({ type: "outputAck", id: this.id, stream, bytes }).catch(() => {});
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
      case "output": {
        const { stream, data } = msg;
        this.out[stream - 1].push(data, () => this.#ack(stream, data.length));
        break;
      }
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

const isUnix = (m: GuestMsg): m is GuestUnixMsg => m.type.startsWith("unix");

/** A unix connection of the agent's (`host-unix`): its frames, and what came before its onmessage was set. */
class AgentUnixConn implements HostUnixConn {
  #onmessage: ((m: HostUnixEvent) => void) | null = null;
  readonly #queue: HostUnixEvent[] = [];
  #closed = false;

  constructor(
    readonly conn: number,
    readonly send: (msg: HostMsg) => Promise<void>,
    readonly forget: (conn: number) => void,
  ) {}

  get onmessage(): ((m: HostUnixEvent) => void) | null {
    return this.#onmessage;
  }

  set onmessage(f: ((m: HostUnixEvent) => void) | null) {
    this.#onmessage = f;
    if (f) for (const m of this.#queue.splice(0)) f(m);
  }

  /** From the agent (a "close" also when its session ended). */
  deliver(m: HostUnixEvent): void {
    if (m.type === "close") {
      if (this.#closed) return;
      this.#closed = true;
      this.forget(this.conn);
    }
    if (this.#onmessage) this.#onmessage(m);
    else this.#queue.push(m);
  }

  #send(msg: HostMsg): void {
    if (!this.#closed) void this.send(msg).catch(() => {});
  }

  write(data: Uint8Array): void {
    for (let off = 0; off < data.length; off += MAX_CHUNK) this.#send({ type: "unixData", conn: this.conn, data: data.subarray(off, off + MAX_CHUNK) });
  }

  ack(bytes: number): void {
    this.#send({ type: "unixAck", conn: this.conn, bytes });
  }

  end(): void {
    this.#send({ type: "unixEnd", conn: this.conn });
  }

  close(): void {
    this.#send({ type: "unixClose", conn: this.conn });
    this.#closed = true;
    this.forget(this.conn);
  }
}

/** Connects to a guest agent over `transport` and waits for its hello. */
/**
 * The hello's deadline: helloTimeoutMs of visible time; with downloads it waits for, on past it until they make no
 * progress for their stallMs (a cold boot on a slow network reads the image as it goes).
 */
function helloWait(ms: number, downloads: AgentBackendOptions["helloDownloads"]): { promise: Promise<never>; cancel: () => void } {
  if (!downloads) return visibleDeadline(ms, (note) => new WebPodError("ENGINE_UNAVAILABLE", `guest agent did not say hello${note}`));
  const { worker, stallMs } = downloads;
  const from = worker.downloaded;
  let reject!: (e: Error) => void;
  const promise = new Promise<never>((_, r) => (reject = r));
  const watch = progressTimeout(ms, stallMs, (hidden, busy) => {
    unsubscribe();
    const got = worker.downloaded - from;
    const note = got > 0 ? ` (the FS Worker downloaded ${(got / 1e6).toFixed(1)} MB meanwhile, nothing for the last ${Math.round(stallMs / 1000)} s)` : "";
    reject(new WebPodError("ENGINE_UNAVAILABLE", `guest agent did not say hello${note}${hiddenNote(hidden, busy)}`));
  });
  const unsubscribe = worker.onDownload(watch.progress);
  return {
    promise,
    cancel: () => {
      watch.cancel();
      unsubscribe();
    },
  };
}

export async function createAgentBackend(options: AgentBackendOptions): Promise<AgentBackend> {
  const writer = options.transport.writable.getWriter();
  const reader = options.transport.readable.getReader();
  const log = options.onLog ?? ((level: string, text: string) => (level === "warn" ? console.warn : console.info)(`webpod-agent: ${text}`));
  const procs = new Map<number, AgentProcess>();
  const fsRequests = new Map<number, Deferred<FsReply>>();
  const caRequests = new Map<number, { installed: Deferred<CaInstallResult>; settled: Deferred<string[]> }>();
  const opRequests = new Map<number, Deferred<string>>();
  const listenRequests = new Map<number, Deferred<{ req: number; port: number } | { errno: number }>>();
  const connectRequests = new Map<number, Deferred<{ port: number } | { errno: number }>>();
  const killRequests = new Map<number, Deferred<number>>();
  // Host unix sockets: the listeners bound in the guest (`ok` once the agent said so; bound again in its next session,
  // by their requests), the requests waiting for an answer, the connections.
  const unixListens = new Map<number, { path: string; uid: number; gid: number; umask: number; onConnection: (conn: HostUnixConn) => void; ok: boolean }>();
  const unixListenRequests = new Map<number, Deferred<number>>();
  const unixConnectRequests = new Map<number, Deferred<{ conn: HostUnixConn } | { errno: number }>>();
  const unixConns = new Map<number, AgentUnixConn>();
  const watches = new Map<number, { listener: (events: FsEventMsg[]) => void; path: string; recursive: boolean }>();
  let nextReq = 1;
  let nextWatch = 1;
  let decoder = new FrameDecoder();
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
  /** Fails what waits for an answer of the agent's session (it ended): processes, requests. */
  const failPending = (error: unknown) => {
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
    for (const r of unixListenRequests.values()) r.reject(error);
    unixListenRequests.clear();
    for (const r of unixConnectRequests.values()) r.reject(error);
    unixConnectRequests.clear();
    for (const c of [...unixConns.values()]) c.deliver({ type: "close" });
    unixConns.clear();
    for (const r of listenSnapshots.values()) r.reject(error);
    listenSnapshots.clear();
    for (const r of caRequests.values()) {
      r.installed.reject(error);
      r.settled.reject(error);
    }
    caRequests.clear();
  };
  const shutdown = (error: unknown) => {
    if (closed !== undefined) return;
    closed = error;
    ended.resolve();
    hello.reject(error);
    failPending(error);
    watches.clear();
  };

  // What the agent's next session gets again: the pod CA, host mode's HostExecInfo, the ports host processes
  // hold in the guest (by their requests), the guest watches.
  let caPem: string | undefined;
  let hostExecInfo: HostMsg | undefined;
  const held = new Map<number, { addr: string; port: number; uid: number }>();
  // The guest's listening sockets (listens, below): the watch (its WatchListen and its first full answer), the table,
  // the one-time snapshots asked.
  const LISTEN_POLL_MS = 1000;
  let listenWatch: { req: number; full: Deferred<void> } | null = null;
  const listenWatchers = new Set<(c: PodListenChange) => void>();
  const guestListens = new Map<string, { entry: PodListen; n: number }>();
  const listenSnapshots = new Map<number, Deferred<PodListen[]>>();
  const guestListen = (e: ListenEntryMsg): PodListen => ({ port: e.port, address: e.addr, runner: "guest", pid: e.pid || null, ...(e.command ? { command: e.command } : {}) });
  const listenChange = (type: "listen" | "close", entry: PodListen) => {
    for (const f of [...listenWatchers]) {
      try {
        f({ type, ...entry });
      } catch (err) {
        log("warn", `a listen watcher threw: ${(err as Error).message}`);
      }
    }
  };
  const watchListens = () => {
    const req = nextReq++;
    listenWatch = { req, full: new Deferred<void>() };
    void send({ type: "watchListen", req, intervalMs: LISTEN_POLL_MS }).catch(() => {});
  };
  const onListening = (msg: Extract<GuestMsg, { type: "listening" }>) => {
    const one = listenSnapshots.get(msg.req);
    if (msg.full && one) {
      listenSnapshots.delete(msg.req);
      return one.resolve(msg.sockets.filter((s) => s.open).map(guestListen));
    }
    if (!listenWatch || (msg.full ? msg.req !== listenWatch.req : msg.req !== 0)) return;
    const key = (s: ListenEntryMsg) => s.addr + "|" + s.port;
    if (msg.full) {
      const next = new Map<string, { entry: PodListen; n: number }>();
      for (const s of msg.sockets) {
        const had = next.get(key(s));
        if (had) had.n++;
        else next.set(key(s), { entry: guestListens.get(key(s))?.entry ?? guestListen(s), n: 1 });
      }
      for (const [k, x] of guestListens) if (!next.has(k)) listenChange("close", x.entry);
      const opened = [...next].filter(([k]) => !guestListens.has(k));
      guestListens.clear();
      for (const [k, x] of next) guestListens.set(k, x);
      for (const [, x] of opened) listenChange("listen", x.entry);
      listenWatch.full.resolve();
      return;
    }
    for (const s of msg.sockets) {
      const had = guestListens.get(key(s));
      if (s.open) {
        if (had) had.n++;
        else {
          const entry = guestListen(s);
          guestListens.set(key(s), { entry, n: 1 });
          listenChange("listen", entry);
        }
      } else if (had && --had.n === 0) {
        guestListens.delete(key(s));
        listenChange("close", had.entry);
      }
    }
  };
  const unixConn = (conn: number) => {
    const c = new AgentUnixConn(conn, send, (n) => unixConns.get(n) === c && unixConns.delete(n));
    unixConns.set(conn, c);
    return c;
  };
  const onUnix = (msg: GuestUnixMsg) => {
    switch (msg.type) {
      case "unixListening": {
        const pending = unixListenRequests.get(msg.req);
        unixListenRequests.delete(msg.req);
        const l = unixListens.get(msg.req);
        if (msg.errno !== 0) unixListens.delete(msg.req);
        else if (l) l.ok = true;
        return pending?.resolve(msg.errno);
      }
      case "unixAccepted": {
        const c = unixConn(msg.conn);
        const l = unixListens.get(msg.req);
        if (!l) return c.close();
        try {
          l.onConnection(c);
        } catch (err) {
          log("warn", `a unix connection listener threw: ${(err as Error).message}`);
          c.close();
        }
        return;
      }
      case "unixConnected": {
        const pending = unixConnectRequests.get(msg.req);
        unixConnectRequests.delete(msg.req);
        if (msg.errno !== 0) return pending?.resolve({ errno: msg.errno });
        const c = unixConn(msg.conn);
        if (!pending) return c.close();
        return pending.resolve({ conn: c });
      }
      case "unixData":
        return unixConns.get(msg.conn)?.deliver({ type: "data", data: msg.data });
      case "unixAck":
        return unixConns.get(msg.conn)?.deliver({ type: "ack", bytes: msg.bytes });
      case "unixEnd":
        return unixConns.get(msg.conn)?.deliver({ type: "end" });
      case "unixClose":
        return unixConns.get(msg.conn)?.deliver({ type: "close" });
    }
  };
  const restartListeners = new Set<(e: AgentRestart) => void>();
  const emitRestart = (e: AgentRestart) => {
    for (const l of [...restartListeners]) {
      try {
        l(e);
      } catch (err) {
        log("warn", `agent-restart listener: ${(err as Error).message}`);
      }
    }
  };
  let agentName = "";
  let session = 1;
  const restarts: number[] = [];
  const words = (agent: string) => agent.split(" ");
  const has = (word: string) => words(agentName).includes(word);
  const sessionOf = (agent: string) => words(agent).find((w) => w.startsWith("session="))?.slice(8) ?? "";
  // The same agent but for its session and whether it answers a Resume.
  const sameAgent = (a: string, b: string) => {
    const strip = (s: string) => words(s).filter((w) => w !== "resumed" && !w.startsWith("session=")).join(" ");
    return strip(a) === strip(b);
  };
  const answer = (agent: string) =>
    has("rejoin") ? send({ type: "rejoin", version: PROTOCOL_VERSION, session: sessionOf(agent) }) : send({ type: "hello", version: PROTOCOL_VERSION });

  /**
   * A Hello after the first (but one answering a Resume) is a new session of the agent: its last one ended (killed, out
   * of memory, a broken stream) and took the processes it ran with it, and its host-mode state. What waits for
   * the last session fails with AGENT_RESTARTED; with an agent that takes a Rejoin the pod goes on with the new one,
   * which gets what the last one had, else the connection is over.
   */
  const restart = (agent: string) => {
    const now = performance.now();
    restarts.push(now);
    while (now - restarts[0] > 60000) restarts.shift();
    const ended = procs.size;
    const reason = !has("rejoin")
      ? "the guest agent restarted: the processes it ran have ended"
      : !sameAgent(agent, agentName)
        ? `the guest agent restarted as another agent (${agent}): the processes it ran have ended`
        : restarts.length > (options.maxRestarts ?? 3)
          ? `the guest agent keeps restarting (${restarts.length} times within a minute): the processes it ran have ended`
          : undefined;
    if (reason !== undefined) {
      log("warn", reason);
      shutdown(new WebPodError("AGENT_RESTARTED", reason));
      emitRestart({ session: session + 1, ended, final: true, reason });
      return;
    }
    session++;
    agentName = agent;
    const message = "the guest agent restarted: the processes it ran have ended";
    failPending(new WebPodError("AGENT_RESTARTED", message));
    // The new session drops what comes before its Rejoin: what was sent the last one, failed above.
    void answer(agent).catch(() => {});
    if (caPem !== undefined) {
      installCa(caPem).then(
        (r) => r.warnings.forEach((w) => log("warn", `CA: ${w}`)),
        (e) => log("warn", `CA: ${(e as Error).message}`),
      );
    }
    if (hostExecInfo) void send(hostExecInfo).catch(() => {});
    // The guest's listeners again (its full answer replaces the table: what is gone closes)
    if (listenWatch) watchListens();
    for (const [req, l] of held) {
      const pending = new Deferred<{ req: number; port: number } | { errno: number }>();
      listenRequests.set(req, pending);
      void send({ type: "hostListen", req, ...l }).catch(() => {});
      pending.promise.then(
        (r) => {
          if (!("errno" in r)) return;
          held.delete(req);
          log("warn", `port ${l.port} of a host process is not held in the guest any more (errno ${r.errno})`);
        },
        () => {},
      );
    }
    for (const [req, l] of unixListens) {
      if (!l.ok) {
        unixListens.delete(req);
        continue;
      }
      const pending = new Deferred<number>();
      unixListenRequests.set(req, pending);
      void send({ type: "unixListen", req, path: l.path, uid: l.uid, gid: l.gid, umask: l.umask }).catch(() => {});
      pending.promise.then(
        (errno) => errno && log("warn", `unix socket ${l.path.replace(/^\0/, "@")} of a host process is not bound in the guest any more (errno ${errno})`),
        () => {},
      );
    }
    for (const [watch, w] of watches) {
      const req = nextReq++;
      const pending = new Deferred<FsReply>();
      fsRequests.set(req, pending);
      void send({ type: "fs", req, op: { op: "watch", watch, path: w.path, recursive: w.recursive } }).catch(() => {});
      pending.promise.catch((e) => log("warn", `watch of ${w.path}: ${(e as Error).message}`));
      // What changed meanwhile was not seen: rescan.
      w.listener([{ kind: 4, path: w.path }]);
    }
    log("warn", `the guest agent started a new session (${session}): ${ended} process(es) of the last ended`);
    emitRestart({ session, ended, final: false, reason: message });
  };

  // After a Resume one more Hello may be its answer: it says so (`resumed`, agents with resume-hello), else it is the
  // first after the Resume, before anything else (the agent's own new session said the first).
  let greeted = false;
  let resumeHello = options.resume === true;
  const dispatch = (msg: GuestMsg) => {
    if (msg.type === "hello") {
      if (msg.version !== PROTOCOL_VERSION) {
        shutdown(new WebPodError("UNSUPPORTED", `agent speaks protocol ${msg.version}, SDK ${PROTOCOL_VERSION}`));
        return;
      }
      const resumed = words(msg.agent).includes("resumed");
      if (!greeted) {
        greeted = true;
        agentName = msg.agent;
        if (resumed) resumeHello = false;
        hello.resolve(msg.agent);
      } else if (resumeHello && (resumed || !has("resume-hello"))) resumeHello = false;
      else restart(msg.agent);
      return;
    }
    if (!has("resume-hello")) resumeHello = false;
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
      if (msg.errno === 0) pending?.resolve(msg.message);
      else pending?.reject(errnoError(msg.errno, msg.message || `errno ${msg.errno}`));
      return;
    }
    if (msg.type === "killed") {
      killRequests.get(msg.req)?.resolve(msg.errno);
      killRequests.delete(msg.req);
      return;
    }
    if (msg.type === "listening") return onListening(msg);
    if (isUnix(msg)) return onUnix(msg);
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
      watches.get(msg.watch)?.listener(msg.events);
      return;
    }
    if (msg.type === "error") {
      log("warn", msg.message);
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
  const concat = (a: Uint8Array, b: Uint8Array) => {
    const out = new Uint8Array(a.length + b.length);
    out.set(a);
    out.set(b, a.length);
    return out;
  };

  // The preamble of an agent process after one that died (`resync`, docs/design/agent-protocol.md "Framing"): zero bytes
  // that complete a frame it cut short, up to its Hello. Only that: zeros from a zero-length frame to the Hello, at most
  // MAX_FRAME + 16; a frame that does not decode counts as cut short only when they follow it. Anything else is a
  // broken stream, as before.
  type Resync = { cut: number; buf: Uint8Array; error: unknown; confirmed: boolean };
  let resync = null as Resync | null;
  const PREAMBLE = MAX_FRAME + 8;
  const PREAMBLE_MAX = MAX_FRAME + 16;
  const takeResync = (): boolean => {
    const r = resync!;
    if (!r.confirmed) {
      // After a frame that did not decode: the preamble's zero-length frame must follow.
      if (r.buf.length < 4) return false;
      if (r.buf[0] || r.buf[1] || r.buf[2] || r.buf[3]) throw r.error;
      r.confirmed = true;
    }
    const start = findHello(r.buf);
    let zeros = 0;
    while (zeros < r.buf.length && r.buf[zeros] === 0) zeros++;
    if (start < 0) {
      // The Hello's frame starts right after the zeros, or up to 3 bytes before their end (its length's low bytes may
      // be zeros too): its tag there, or not here yet.
      const tagged = [0, 1, 2, 3].some((k) => zeros - k >= 0 && (zeros - k + 4 >= r.buf.length || r.buf[zeros - k + 4] === 0x81));
      if ((zeros < r.buf.length && !tagged) || r.buf.length > PREAMBLE_MAX + 64) throw new ProtocolError("a zero-length frame that is not the agent's preamble");
      return false;
    }
    if (zeros < start || start > PREAMBLE_MAX) throw new ProtocolError("a zero-length frame that is not the agent's preamble");
    // The preamble is PREAMBLE zero bytes: those it lacks here completed a frame the dead agent process cut short.
    const completed = PREAMBLE - start;
    const cut = completed <= 0 ? "" : `a frame the last agent process cut short (${completed} zero bytes completed it; ${r.cut > 0 ? "it did not decode" : "what it carried went to the last session"}), then `;
    log("warn", `the agent's stream resynced: ${cut}the preamble of the next agent process (${start} zero bytes) skipped`);
    decoder = new FrameDecoder();
    decoder.push(r.buf.subarray(start));
    resync = null;
    return true;
  };
  const resyncs = () => !greeted || has("resync");
  const drain = () => {
    for (;;) {
      if (resync && !takeResync()) return;
      let body: Uint8Array | null;
      try {
        body = decoder.next();
      } catch (e) {
        if (!(e instanceof ZeroLengthFrame) || !resyncs()) throw e;
        resync = { cut: 0, buf: decoder.rest(), error: e, confirmed: true };
        continue;
      }
      if (!body) return;
      let msg: GuestMsg;
      try {
        msg = decodeGuestMsg(body);
      } catch (e) {
        if (!resyncs()) throw e;
        resync = { cut: body.length + 4, buf: decoder.rest(), error: e, confirmed: false };
        continue;
      }
      dispatch(msg);
    }
  };
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (syncing) {
          const merged = concat(pendingBytes, value);
          const start = findHello(merged);
          if (start < 0) {
            pendingBytes = merged.slice(-64 * 1024);
            continue;
          }
          syncing = false;
          decoder.push(merged.subarray(start));
        } else if (resync) resync.buf = concat(resync.buf, value);
        else decoder.push(value);
        drain();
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
  void options.preface
    ?.then((bytes) => {
      if (greeted || closed !== undefined) return;
      writes = writes.then(() => writer.write(bytes));
      return writes;
    })
    .catch(() => {});
  const helloDeadline = helloWait(options.helloTimeoutMs ?? 30000, options.helloDownloads);
  const agent = await Promise.race([hello.promise, helloDeadline.promise]).finally(helloDeadline.cancel);
  await answer(agent);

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
    addWatch(listener, path, recursive) {
      const watch = nextWatch++;
      watches.set(watch, { listener, path, recursive });
      return watch;
    },
    removeWatch(watch) {
      watches.delete(watch);
    },
  });

  function installCa(pem: string): Promise<CaInstallResult> {
    caPem = pem;
    const req = nextReq++;
    const pending = { installed: new Deferred<CaInstallResult>(), settled: new Deferred<string[]>() };
    caRequests.set(req, pending);
    send({ type: "installCa", req, pem }).catch((e) => {
      caRequests.delete(req);
      pending.installed.reject(e);
      pending.settled.reject(e);
    });
    return pending.installed.promise;
  }
  let caSettled: Promise<string[]> | null = null;
  if (options.caCertificate !== undefined) {
    const result = await installCa(options.caCertificate);
    if (result.bundle === null) throw new WebPodError("EINVAL", `CA not installed: ${result.warnings.join("; ")}`);
    for (const w of result.warnings) log("warn", `CA: ${w}`);
    caSettled = result.settled;
    caSettled.then((ws) => ws.forEach((w) => log("warn", `CA: ${w}`))).catch(() => {});
  }

  const EVENT_KINDS = { create: 1, modify: 2, delete: 3, overflow: 4 } as const;
  const replayAcks = /(^|\s)fs-replay(\s|$)/.test(agent);
  const watchedAnswers = /(^|\s)fs-watched(\s|$)/.test(agent);
  // Until when nothing in the guest watches the workspace's file system, by the agent's last answer (fs-watched).
  let unwatchedUntil = 0;
  // Freeze/Thaw/Reseed/Mount answer quickly; an agent that does not know the message never does. Resolves to the
  // answer's message.
  const request = (build: (req: number) => HostMsg, timeoutMs = 30000): Promise<string> => {
    const req = nextReq++;
    const pending = new Deferred<string>();
    opRequests.set(req, pending);
    const cancel = visibleTimeout(timeoutMs, (hidden, busy) => {
      if (opRequests.delete(req)) pending.reject(new WebPodError("EIO", `agent did not answer ${build(req).type} (outdated agent?)${hiddenNote(hidden, busy)}`));
    });
    void pending.promise.finally(cancel).catch(() => {});
    send(build(req)).catch((e) => {
      opRequests.delete(req);
      pending.reject(e);
    });
    return pending.promise;
  };
  const op = (build: (req: number) => HostMsg, timeoutMs = 30000): Promise<void> => request(build, timeoutMs).then(() => {});
  // A part of the page's changes whose replay the agent's restart cut off goes to its next session: a replay can be
  // done again, and settle() waits for it. Resolves to the agent's answer ("unwatched": nothing watches).
  const replay = async (changes: FsEventMsg[]): Promise<string> => {
    for (;;) {
      try {
        return await request((req) => ({ type: "fsReplay", req, changes }), 600000);
      } catch (e) {
        if (!(e instanceof WebPodError && e.code === "AGENT_RESTARTED" && closed === undefined)) throw e;
      }
    }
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
          // Held again in the agent's next session, under the same request.
          void pending.promise.then(
            (r) => {
              if (!("errno" in r)) held.set(req, { addr, port: r.port, uid });
            },
            () => {},
          );
          return pending.promise;
        },
        unlisten(req: number) {
          held.delete(req);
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

  // Host processes' unix sockets (agents with host-unix): a listener is known before its answer (a guest connection may
  // come right after it), and its socket bound again in the agent's next session.
  const hostUnix: HostGuestUnix | null = /(^|\s)host-unix(\s|$)/.test(agent)
    ? {
        listen(path, uid, gid, umask, onConnection) {
          const req = nextReq++;
          const pending = new Deferred<number>();
          unixListenRequests.set(req, pending);
          unixListens.set(req, { path, uid, gid, umask, onConnection, ok: false });
          send({ type: "unixListen", req, path, uid, gid, umask }).catch((e) => {
            unixListenRequests.delete(req);
            pending.reject(e);
          });
          return pending.promise.then(
            (errno) => (errno === 0 ? { req } : { errno }),
            (e) => {
              unixListens.delete(req);
              throw e;
            },
          );
        },
        unlisten(req) {
          unixListens.delete(req);
          void send({ type: "unixUnlisten", req }).catch(() => {});
        },
        connect(path, uid, gid) {
          const req = nextReq++;
          const pending = new Deferred<{ conn: HostUnixConn } | { errno: number }>();
          unixConnectRequests.set(req, pending);
          send({ type: "unixConnect", req, path, uid, gid }).catch((e) => {
            unixConnectRequests.delete(req);
            pending.reject(e);
          });
          return pending.promise;
        },
      }
    : null;

  // The guest's listening sockets (agents with listen-watch, docs/design/listen-events.md): watched while someone
  // watches them (pod.net.on), the table by address and port (a count: two sockets may share one, SO_REUSEPORT)
  // replaced by each full answer, changed by the agent's reports between.
  const listens: PodListens | null = /(^|\s)listen-watch(\s|$)/.test(agent)
    ? {
        watch(listener) {
          listenWatchers.add(listener);
          if (listenWatchers.size === 1) watchListens();
          else {
            const open = [...guestListens.values()].map((x) => x.entry);
            queueMicrotask(() => open.forEach((e) => listenWatchers.has(listener) && listener({ type: "listen", ...e })));
          }
          return () => {
            if (!listenWatchers.delete(listener) || listenWatchers.size > 0) return;
            // Interval 0 ends the watch; its full answer is nobody's.
            listenWatch = null;
            guestListens.clear();
            void send({ type: "watchListen", req: nextReq++, intervalMs: 0 }).catch(() => {});
          };
        },
        async snapshot() {
          if (listenWatch) {
            await listenWatch.full.promise;
            return [...guestListens.values()].map((x) => ({ ...x.entry }));
          }
          const req = nextReq++;
          const pending = new Deferred<PodListen[]>();
          listenSnapshots.set(req, pending);
          send({ type: "watchListen", req, intervalMs: 0 }).catch((e) => {
            listenSnapshots.delete(req);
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

  const onAgentRestart = (listener: (e: AgentRestart) => void) => {
    restartListeners.add(listener);
    return () => void restartListeners.delete(listener);
  };
  const hostMode: HostModeChannel | null = /(^|\s)host-exec(\s|$)/.test(agent)
    ? {
        send: (msg) => {
          if (msg.type === "hostExecInfo") hostExecInfo = msg;
          return send(msg);
        },
        listen: (listener) => void (hostListener = listener),
        onSession: (listener) => onAgentRestart((e) => e.final || listener()),
        closed: ended.promise,
      }
    : null;

  return {
    get agent() {
      return agentName;
    },
    get session() {
      return session;
    },
    get landlock() {
      return /(^|\s)landlock(\s|$)/.test(agentName);
    },
    onAgentRestart,
    hostListen,
    hostUnix,
    hostMode,
    listens,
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
      return parts
        .reduce((p, part) => p.then(async (none) => (await replay(part)) === "unwatched" && none), Promise.resolve(true))
        .then((none) => {
          unwatchedUntil = watchedAnswers && none ? performance.now() + UNWATCHED_MS : 0;
          return true;
        });
    },
    unwatched: () => unwatchedUntil > performance.now(),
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
        ...(req.landlock?.length ? { landlock: req.landlock } : {}),
      }).catch((e) => {
        procs.delete(id);
        proc.fail(e);
      });
      return proc;
    },
    async dispose() {
      shutdown(new WebPodError("DISPOSED", "pod has been disposed"));
      restartListeners.clear();
      await writer.close().catch(() => {});
      await reader.cancel().catch(() => {});
    },
  };
}
