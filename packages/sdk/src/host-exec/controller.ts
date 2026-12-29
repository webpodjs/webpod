import { LANDLOCK_RUNNER, type LandlockLayerMsg, STDIO_RUNNER } from "../agent/protocol.js";
import { WebPodError } from "../errors.js";
import { holdUntilPageCached } from "../bfcache.js";
import { constrainedDevice } from "../features.js";
import { ProcessOutput } from "../output.js";
import type { BackendProcess, BackendSpawnRequest, ExitStatus, PodBackend, PodListen, PodListenChange, PodListens, Signal } from "../types.js";
import { SIGNAL_NUMBERS } from "../types.js";
import { fetchGzipShared } from "./gzip.js";
import { PipeWriter, createPipe } from "./pipe.js";
import { EOF, LineDiscipline, SIGWINCH } from "./terminal.js";
import { type HostExecEvent, type HostExecEvents, HostExecListeners } from "./events.js";
import { hostPreflight } from "./preflight.js";
import { IPC_ENV, IPC_FD } from "./ipc.js";
import { type AssetResult, type ChildSpec, type LandlockLayer, type CryptoResult, HOST_ASSETS, HOST_CHUNKS, type HostIdentity, type HostMemWorkerReport, type HostSession, type KillResult, type ListenResult, markSignal, OUT_WINDOW, outCredit, outTaken, outUntaken, type ProcEntry, type ProcessReport, type ProcResult, PROTOCOL, type ReserveResult, type RootFile, FIFO_SLOT, FIFO_SLOTS, FIFO_WORDS, type FifoResult, SYNC_HEADER, type SyncResult, type UdpBindResult, type UdpToWorker, type UnixListenResult, type UnixToWorker, type WebCryptoCall, type WhichResult, type WireTree, type WorkerToPage } from "./protocol.js";
import { type RouteContext, type ToolIndex, hostShellRoute, routeTopLevel } from "./route.js";
import { readMarker, resolveTool } from "./tool-resolve.js";
import { NOT_LEARNED, ShimBridge, treeRoots } from "./shim.js";
import { VERSION } from "../version.js";
import { WPM } from "../tools.js";
import { NO_GUEST, NO_GUEST_YET } from "../host/backend.js";

// A relayed port message whose end is on its way to a thread waits this long for its claim there (#relay); a thread that
// ended this long for its drain (#endThread).
const RELAY_CLAIM_MS = 5000, RELAY_DRAIN_MS = 1000;
// (ES2024's: not in this build's lib)
const waitAsync = (Atomics as unknown as { waitAsync?: (a: Int32Array, i: number, v: number, t: number) => { async: boolean; value: Promise<unknown> | string } }).waitAsync;

/** `Worker` subset the controller uses (node worker_threads in tests). */
export interface HostWorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  terminate(): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: { message?: string }) => void) | null;
}

/** What a backend offers host processes: 9P sessions of its shared workspace (an FS Worker's). */
export interface HostSessions {
  /** Mount point of the shared workspace. */
  readonly workspace: string;
  /**
   * Subtrees of the workspace the guest keeps on its data disk (the FS Worker's localPaths, e.g.
   * node_modules): host processes would see a different tree there, so hostExec needs none.
   */
  readonly localPaths?: readonly string[];
  open(client: string, identity: HostIdentity): Promise<HostSession>;
  /**
   * More shares host processes mount (the image's host shares: `$HOME` at /root, /tmp; e4-integration.md §2.3),
   * a session of each per process. None: those paths are the read-only tree's.
   */
  readonly shares?: readonly { prefix: string; open(client: string, identity: HostIdentity): Promise<HostSession> }[];
  /**
   * false while another tab of the pod holds the workspace (shareTabs): sessions open only in the tab that holds it,
   * which this one becomes when that tab goes (onHeld). Absent: always held.
   */
  held?(): boolean;
  /** Called once this tab holds the workspace (it took it over); returns the unsubscribe. */
  onHeld?(listener: () => void): () => void;
}

/** Host processes' sockets, on the net Worker (same routes and deny rules as the guest's). */
export interface HostNet {
  /** `port` carries one process's sockets (lookup, connect, tls, data, ...) until `close(id)`. */
  open(id: string, port: MessagePort): void;
  close(id: string): void;
  /**
   * Connections to `port` (0: any free one) from the page and from the guest to the gateway go to
   * socket `id` (`accept` on its port): the port, or rejects (EADDRINUSE).
   */
  listen?(id: string, port: number): Promise<number>;
  unlisten?(id: string, port: number): void;
  /** The guest's NIC (eth0): host processes report it besides loopback, as the guest's processes do (os.networkInterfaces()). */
  guestInterface?(): { name: string; address: string; netmask: string; mac: string };
  /** The net Worker's version, as its start or ready said it (null: it said none, an older one; undefined: not known yet). */
  version?(): string | null | undefined;
}

/** The guest side of a host process's port (the agent's HostListen, docs/design/agent-protocol.md "Host listen"). */
export interface HostGuestPorts {
  /** Holds addr:port in the guest for a process of `uid` (port 0: the guest picks): the port, or a Linux errno. */
  listen(addr: string, port: number, uid: number): Promise<{ req: number; port: number } | { errno: number }>;
  unlisten(req: number): void;
  /** A host process connects to the guest's localhost:port: the port of the agent's one-time offer, or an errno. */
  connect?(port: number): Promise<{ port: number } | { errno: number }>;
}

/**
 * The guest side of host processes' unix sockets (the agent's UnixListen and UnixConnect, docs/design/agent-protocol.md
 * "Host unix sockets"): a listener's path bound in the guest, a connection to a guest program's socket.
 */
export interface HostGuestUnix {
  /**
   * Binds `path` (a leading "\0": abstract) in the guest for a process of uid/gid (its socket file 0777 & ~umask, as the
   * process's bind made it): the guest's connections to it go to onConnection. Or a Linux errno.
   */
  listen(path: string, uid: number, gid: number, umask: number, onConnection: (conn: HostUnixConn) => void): Promise<{ req: number } | { errno: number }>;
  unlisten(req: number): void;
  /** A host process of uid/gid connects to the guest's socket at `path`: the connection, or a Linux errno. */
  connect(path: string, uid: number, gid: number): Promise<{ conn: HostUnixConn } | { errno: number }>;
}

/** What comes from the guest on a HostUnixConn: its bytes, its acks of what was written, its end, its close. */
export type HostUnixEvent = { type: "data"; data: Uint8Array } | { type: "ack"; bytes: number } | { type: "end" } | { type: "close" };

/** One connection between a host process and a guest program (UnixData, UnixAck, UnixEnd, UnixClose). */
export interface HostUnixConn {
  /** Bytes for the guest program, each acknowledged (an "ack" event) once written there. */
  write(data: Uint8Array): void;
  /** The host side took `bytes` of the guest's: the agent reads that much more of its socket. */
  ack(bytes: number): void;
  /** The host side's shutdown: the other way stays open. */
  end(): void;
  /** Closed (or reset) on the host side: nothing more comes either way. */
  close(): void;
  /** Events that come before it is set wait for it. A "close" is the last. */
  onmessage: ((m: HostUnixEvent) => void) | null;
}

/**
 * The read-only trees in the guest (an image whose boot snapshot has the `webpod-trees` share;
 * docs/design/agent-protocol.md "Read-only trees in the guest"): a tree the FS Worker serves there, bound at its roots.
 */
export interface HostGuestTrees {
  /**
   * Adds `tree` over the ones before, and binds each of `roots` that the guest does not have, or has empty, from the
   * share: the roots left to the guest's own files.
   */
  add(tree: SharedArrayBuffer, roots: string[]): Promise<{ kept: string[] }>;
}

/** `Pod.boot({ hostExec })`: run node on the host instead of the guest (experimental, off by default). */
export interface HostExecOptions {
  /** Host node for `pod.spawn("node" | "npm" | "npx", ...)`. Default false. */
  node?: boolean;
  /**
   * The node Worker (@webpodjs/host-exec's dist/worker.js), a classic Worker. Required with `node`, except in an
   * execution origin: there its own, `../host-exec/worker.js` from its exec-frame.html.
   */
  workerUrl?: string;
  /**
   * A host-only pod's default tool packages (docs/design/host-terminal.md, 5.2): coreutils' commands registered at boot,
   * each package downloaded on the first use of one of its commands. Default true in a pod without a guest (its
   * registration needs the home share: without it, a warning), ignored otherwise; false: none.
   */
  defaultTools?: boolean;
  /**
   * Read-only tree mounted at "/" in host processes (npm and the like), or a URL to fetch it from; several, each one's
   * entries over the ones before (npm's, then an app's: no need to join them in the page). Default: tree.bin next to
   * `workerUrl`, when there is one (the vite plugin's host-exec/, webpodexec.top's). Without a tree node runs and npm
   * does not. An ArrayBuffer is copied once onto a SharedArrayBuffer, which every Worker shares.
   */
  tree?: HostTree | HostTree[];
  /**
   * Node's lib (the Worker's node-lib.json), fetched once and shared by every Worker instead of each
   * fetching and holding its own copy. Default: node-lib.json next to `workerUrl` (if the page cannot
   * fetch it, each Worker tries itself); a URL: that one, and failing to fetch it fails the Workers'
   * boot; false: each Worker fetches it. Its chunks (node-lib-<name>.json, what few processes compile:
   * TypeScript's type stripping, the REPL, the test runner) are next to it, fetched by the page when a
   * process first needs one, or once the page is idle.
   */
  sources?: string | false;
  /** Booted Workers kept ready for the next process. Default 1. */
  pool?: number;
  /**
   * Booted wasi Workers (host-exec's wasi-worker.js) kept ready for the next wasm programs, once one ran (a pod that
   * runs none boots none): this many for a program's process, and as many for a WASIX program's wasm thread. Each saves
   * its program a Worker's start and sessions (80 to 100 ms with a pod's guest running). Each idle one counts as 8 MB
   * of memoryBudgetMB (none is kept when that is taken). Default 2, 1 on constrained devices (with `pool: 0`, 0): with
   * one, commands one after another (a wasm git's, rg's) alternated between a pooled Worker and one still booting (a
   * Worker boots in about as long as such a command runs), with 2 the next is booted by then.
   */
  wasiPool?: number;
  /**
   * Booted Workers kept ready while processes start in a burst: when one started soon after another finds no
   * booted Worker (it waits for one's start, about 200 ms), up to this many are kept for the next few seconds, and the
   * pool goes back to `pool` (the others ended) once none was missed for that long. Each idle Worker counts as 32 MB of memoryBudgetMB. Default
   * 3, 2 on constrained devices (with `pool: 0`, 0); 0: `pool` only.
   */
  poolBurst?: number;
  /** @internal How long a burst lasts after its last miss (ms; POOL_BURST_MS). */
  poolBurstMs?: number;
  /** @internal How long after the first Worker's boot the chunks are fetched ahead (ms; CHUNKS_AHEAD_MS). */
  chunksAheadMs?: number;
  /**
   * Host processes alive at once; more wait for one to exit. Default 8, 6 on constrained devices (with 4, a vite dev
   * server and vitest started next to it left vitest's forks no slot: they timed out). Host processes
   * report the device's cores as their CPUs (os.cpus(), os.availableParallelism(), navigator.hardwareConcurrency),
   * at most maxProcesses - 2 and half of maxThreads: worker pools sized by the CPUs (jest-worker, piscina, tinypool)
   * then fit in the limits.
   */
  maxProcesses?: number;
  /**
   * worker_threads threads of host processes alive at once (each a Worker of its own); a thread past it fails to start
   * (its 'error' is ERR_WORKER_INIT_FAILED). Default twice maxProcesses.
   */
  maxThreads?: number;
  /**
   * Host memory, in MB, for the processes that declare theirs (a tool package's manifest `memoryMB`: Pyodide's 220;
   * docs/host-exec.md, "Tools (wpm)"): one that would take more waits until enough is free, and one alone gets what
   * it asks. A node process declares none: maxProcesses alone limits those. Default 2048, 768 on constrained devices.
   */
  memoryBudgetMB?: number;
  /** How long a process waits for its memory before it fails with an error that says so (ms). Default 120000. */
  memoryWaitMs?: number;
  /**
   * MB kept besides memoryBudgetMB for the processes that declare at most 64 (a database's client next to its server:
   * psql's 48 next to postgres' 800, which takes a phone's budget alone): one starts in it when the budget has no room
   * for it. Default 128; 0: none.
   */
  memoryReserveMB?: number;
  /** node's path in the image. Default /usr/local/bin/node. */
  execPath?: string;
  /** Commands the SDK runs as host node, with the script before the arguments. Default node, npm, npx. */
  commands?: Record<string, string[]>;
  /** Environment of host processes, under the spawn's own `env`. */
  env?: Record<string, string>;
  /**
   * What the image's PATH directories hold (its build.json `guestPath`, `webpod-build build`: directory -> names; the
   * Vite plugin's bootPod passes its image's): while the guest is not up, a command is routed with it (a wpm launcher
   * that no guest directory before it in PATH has a program of the name for runs on the host, as once the guest is up)
   * instead of waiting for the guest. Once it is up its directories are read as before.
   */
  guestPath?: Record<string, string[]>;
  /** Identity of host processes (the image's user). Default 0:0. */
  uid?: number;
  gid?: number;
  /** Bytes of a process's stdin pipe (a power of two). Default 64 KiB. */
  stdinBytes?: number;
  /**
   * Bytes of a synchronous answer at most (a spawnSync child's output, a WebCrypto result, an asset). Default 16 MiB. A
   * Worker's ctl starts at 1 MiB and grows to what an answer needs, up to this.
   */
  syncBufferBytes?: number;
  /** stdin kept to replay when a process falls back to the guest before reading it. Default 1 MiB. */
  replayBytes?: number;
  /** Passed to the Worker's boot (msize, pipeline, clientSpinUs, batchTurns, debug). */
  workerOptions?: Record<string, unknown>;
  /** Defaults to `new Worker(url)`. */
  createWorker?: (url: string) => HostWorkerLike;
  /** Replaces the browser preflight: resolves with why host processes cannot run, or null. */
  preflight?: () => Promise<string | null>;
  onLog?: (level: string, text: string) => void;
}

export type HostRunner = "guest" | "host";

export interface HostExecStatus {
  /** `"starting"`: the boot's host stage is not done (`waitFor: "workspace"`): processes wait for it. */
  node: "on" | "off" | "unavailable" | "starting";
  /** Why `node` is "unavailable". */
  reason?: string;
  runners: "node"[];
}

export type { HostExecEvent, HostExecEvents, HostExecFallback, HostExecNeedsGuest } from "./events.js";

/** `pod.hostExec`. */
/** A read-only tree for host processes (npm-tree.bin's format, packages/host-exec/src/ro-tree.js), or a URL to fetch it from. */
export type HostTree = SharedArrayBuffer | ArrayBuffer | string;

/**
 * A read-only tree whose entries are known at once and whose files' data comes later, in parts (addTree): processes see
 * every entry from the start (stat, readdir, links), and a read of a file whose part is not in yet waits for it.
 */
export interface DeferredHostTree {
  /** The tree's bytes (npm-tree.bin's format: each entry's header, then its data). */
  size: number;
  /**
   * Its entries, in the tree's order: path, mode, the offset of its data in the tree and its size; a link's target
   * (its data, which is there from the start). They follow each other with no gap from 0 to size.
   */
  entries: [path: string, mode: number, offset: number, size: number, target?: string][];
  /** Its parts: consecutive ranges of the tree from 0 to size, each cut at entries. */
  parts: { offset: number; size: number }[];
  /**
   * A part's bytes (the tree's, from its offset): asked for when a process waits for it or to fill the tree, again
   * after 1, 2 and 4 s when a load fails, and again when a process reads a file of a part whose loads failed (a second
   * after at the soonest). Its entries' headers and links' targets must be the ones entries says; a load that takes
   * longer than a minute fails.
   */
  load(part: number): Promise<ArrayBuffer | Uint8Array>;
}

/** addTree's options. */
export interface AddTreeOptions {
  roots?: string[];
  /**
   * A deferred tree's parts: "background" (default) loads them one after the other once it is added, those a process
   * waits for first; "demand" only those a process waits for.
   */
  fill?: "background" | "demand";
}

export interface PodHostExec {
  readonly status: HostExecStatus;
  /** false: processes started from now on run in the guest; running ones are not affected. */
  enabled: boolean;
  /**
   * Adds a read-only tree over the ones host processes have (hostExec.tree's, then the ones added before): processes
   * started once it resolves see its files, its entries over the earlier trees' at the same paths; running ones do
   * not. `roots`: the paths of it the guest's node shim hands to the host (default: its packages' directories and its
   * files' directories, as for npm's tree). A URL is fetched where the pod runs (an execution origin: there). Several
   * (a tree in parts, each a tree of its own): fetched at once, added in order once all are in, as one change. A
   * DeferredHostTree: added at once, its entries, and its data as its parts come (AddTreeOptions.fill); a process
   * that reads a file whose part is not in yet waits for it (EIO if its loads failed, and that read asks for it again).
   * The guest gets it once all its parts are in.
   */
  addTree(tree: HostTree | HostTree[] | DeferredHostTree, options?: AddTreeOptions): Promise<void>;
  /**
   * "fallback": a process meant for the host runs in the guest instead. "needsguest": a pod without a guest was asked
   * for a program only a guest would run (HostExecNeedsGuest).
   */
  on<E extends HostExecEvent>(event: E, listener: (event: HostExecEvents[E]) => void): () => void;
  /**
   * @internal A debugging aid: what each host Worker's memory is, asked of all of them (HostMemReport). Not a
   * stable API.
   */
  _memReport?(options?: { timeoutMs?: number }): Promise<HostMemReport>;
}

/** A sum of wasm Memories: how many, their bytes now, and what they may grow to (their maximum, else their bytes). */
export interface HostMemSum {
  count: number;
  bytes: number;
  maximum: number;
}

/** pod.hostExec._memReport()'s answer. */
export interface HostMemReport {
  /** Date.now() when it was asked. */
  at: number;
  /** The controller's page (in an execution origin, its frame): its JS heap where the engine tells it (Chromium). */
  page: { heap: { used: number; total: number; limit: number } | null };
  /**
   * Each host Worker's (pre-warmed ones, processes, their worker_threads threads). stuck: it did not answer in
   * timeoutMs (busy in a long task, or waiting): its last answer, from lastAt, or only its pid. buffers: the bytes of
   * the SharedArrayBuffers the page made for it (ctl: its spawnSync and listen answers; its 9P sessions' rings).
   */
  workers: (HostMemWorkerReport & { stuck?: boolean; lastAt?: number; buffers: { ctl: number; sessions: number } })[];
  totals: {
    workers: number;
    stuck: number;
    /** The Workers' JS heaps in use, where they tell it. */
    heapUsed: number | null;
    /** The page's SharedArrayBuffers for the Workers (their buffers). */
    buffers: number;
    /** The wasm Memories (an imported one is its maker's), the shared ones, and by label ("?": no label). */
    wasm: HostMemSum & { shared: HostMemSum; byLabel: Record<string, HostMemSum> };
  };
}

/** What a Pod drives: the controller itself, or its proxy for a pod in an execution origin. */
export interface HostExecSide extends PodHostExec {
  /**
   * Starts `req` as a host process here, or null (the backend runs it: the guest, or the execution origin). Before the
   * host stage is done (`waitFor: "workspace"`), one that waits for it, its `runner` once routed.
   */
  spawn(req: BackendSpawnRequest): BackendProcess | null;
  /** Where the backend will run `req` when `spawn` returned null (default "guest"; undefined: not known yet). */
  runnerOf?(req: BackendSpawnRequest): HostRunner | undefined;
  /** The listening ports of the host processes it runs (`pod.net.on("listen")`). */
  readonly listens?: PodListens;
  dispose(): Promise<void>;
}

const DEFAULT_EXEC_PATH = "/usr/local/bin/node";
/** How long the pool keeps its burst size after the last take that found no booted Worker. */
const POOL_BURST_MS = 5000;
/** What an idle booted Worker counts as of memoryBudgetMB while the pool bursts (WebKit: 17-27 MB, Chromium: 10). */
const IDLE_WORKER_MB = 32;
/** What an idle booted wasi Worker counts as of memoryBudgetMB (a few MB: no node lib). */
const IDLE_WASI_MB = 8;
/** How long after the first Worker's boot host-node.js's chunks are fetched ahead (once the page is idle too). */
const CHUNKS_AHEAD_MS = 2000;
const NPM = "/usr/local/lib/node_modules/npm/bin";
const DEFAULT_COMMANDS: Record<string, string[]> = { node: [], npm: [`${NPM}/npm-cli.js`], npx: [`${NPM}/npx-cli.js`] };
// PATH: the node images' (webpod-images/<name>/env), with wpm's launchers ($HOME/.webpod/bin and bin-low).
const DEFAULT_ENV = { PATH: "/usr/local/sbin:/root/.webpod/bin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/root/.webpod/bin-low", HOME: "/root" };
/** How long the controller's start waits for its first tool index at most (the pod is handed out with it). */
const FIRST_INDEX_MS = 2000;
/** After a process's Worker is gone, what it sent before may still be on its way on a connection's port. */
const UNIX_GONE_MS = 50;
/** A process's closed connection with a guest program waits this long at most for the port's last message. */
const UNIX_CLOSE_MS = 1000;
/** A unix socket's key as a message says it: an abstract name with "@" (as ss and lsof show it). */
const sockName = (key: string) => (key.startsWith("\0") ? "@" + key.slice(1) : key);
const ENOBUFS = -105;
const ETIMEDOUT = -110;
const ENOENT = -2;
const EADDRINUSE = 98;
const ENOTSUP = 95;
const EPERM = 1;
const ESRCH = 3;
const EINVAL = 22;
const EXIT_FALLBACK = 70;
const BOOT_TIMEOUT_MS = 30000;
/** How long a killed wasm child's end waits for its Workers to stop at most, and keeps their lock then (host-exec's src/proc-lock.js). */
const PROC_STOP_MS = 1000;
const PROC_HOLD_MS = 10_000;
/** The most a process may declare and still start in hostExec.memoryReserveMB. */
const SPARE_MB = 64;
/** HostExecStatus.reason in a tab of a pod whose workspace another tab holds. */
const HELD_BY_ANOTHER_TAB = "another tab of this pod holds its workspace (shareTabs), whose host sessions only that tab serves";

const te = new TextEncoder();

const signalName = (s: unknown): Signal => (typeof s === "string" && s in SIGNAL_NUMBERS ? (s as Signal) : "SIGTERM");
/** How long a process waits for a slot (maxProcesses) before the controller says so. */
const SLOT_WARN_MS = 2000;
const SIGPIPE = 13;
const SIGKILL = 9;
/** The host shell's builtins that are programs too (host-exec's wsh.js): /usr/bin's in a pod without a guest. */
const BUILTIN_PROGRAMS = ["[", "basename", "cat", "chmod", "clear", "column", "cp", "df", "dirname", "du", "echo", "env", "false", "file", "free", "head", "hostname", "id", "kill", "ln", "mkdir", "mkfifo", "mv", "nproc", "printenv", "printf", "ps", "pwd", "rev", "rm", "rmdir", "seq", "sleep", "stat", "stty", "sync", "tail", "test", "timeout", "touch", "tree", "true", "tty", "uname", "uptime", "wc", "which", "whoami", "xdg-user-dir", "yes"];
/** A read-only tree in host-exec's format (src/ro-tree.js): each entry its path's length and path, mode, data's length and data. */
// Landlock's rights (host-exec's src/landlock.js A): --ro's (execute, read, list), every one (--rw), a file's.
const LANDLOCK_RO = 13, LANDLOCK_ALL = 65535, LANDLOCK_FILE = 49159;

/** The layers an agent reports for a shim (HostSpawn's landlock), as a host process's: no launcher (the agent applies them). */
export function agentLandlock(layers: LandlockLayerMsg[] | undefined): LandlockLayer[] {
  return (layers ?? []).map((l) => ({ rules: l.rules.map((x) => ({ ...x, rights: (x.rw ? LANDLOCK_ALL : LANDLOCK_RO) & (x.dir ? LANDLOCK_ALL : LANDLOCK_FILE) })), launcher: "" }));
}

/** The controller's own process for an installTool (#installTool): no layers. A symbol, which no Worker's message has. */
const POD = Symbol("pod");
type PodSpec = { [POD]?: true };
/** Its program: host-exec's podInstall (worker.js), with its argv. */
const POD_INSTALL = 'process.exitCode = globalThis[Symbol.for("webpod.host")].podInstall(process.argv.slice(1))';
/** wpm's home in an environment (its WPM_HOME, else $HOME/.webpod), as pod.tools.register's wpm has it. */
const toolsHomeOf = (env: Record<string, string | undefined>) => (env.WPM_HOME || (env.HOME || "/root") + "/.webpod").replace(/(.)\/+$/, "$1");
/** Of the requester's environment, what an installTool's process has: the network's. */
const POD_ENV = /^(?:npm_config_registry|NPM_CONFIG_REGISTRY|https?_proxy|HTTPS?_PROXY|no_proxy|NO_PROXY)$/;

/** A thread's start of a confined process (its Entry's landlock): the same layers, no line of the launcher's. */
function landlockOf(e: { landlock?: LandlockLayer[] } | undefined): { landlock?: LandlockLayer[] } {
  return e?.landlock?.length ? { landlock: e.landlock } : {};
}

function treeOf(files: { path: string; mode: number; data: string }[]): SharedArrayBuffer {
  const enc = new TextEncoder();
  const parts = files.map((f) => [enc.encode(f.path), enc.encode(f.data), f.mode] as const);
  const sab = new SharedArrayBuffer(parts.reduce((n, [p, d]) => n + 12 + p.length + d.length, 0));
  const dv = new DataView(sab), u8 = new Uint8Array(sab);
  let o = 0;
  for (const [p, d, mode] of parts) {
    dv.setUint32(o, p.length, true);
    u8.set(p, o + 4);
    o += 4 + p.length;
    dv.setUint32(o, mode, true);
    dv.setUint32(o + 4, d.length, true);
    u8.set(d, o + 8);
    o += 8 + d.length;
  }
  return sab;
}
const SIGNAL_NAMES = new Map(Object.entries(SIGNAL_NUMBERS).map(([k, v]) => [v, k as Signal]));
/** Signals whose default action does not end a host process: SIGCHLD, SIGCONT, SIGURG, SIGWINCH; SIGSTOP's kin (a stop). */
const NO_DEFAULT_END = new Set([17, 18, 23, 28, 19, 20, 21, 22]);
/** SIGCONT; the signals whose default action stops a process: SIGSTOP, SIGTSTP, SIGTTIN, SIGTTOU. */
const SIGCONT = 18,
  SIGSTOP = 19;
const STOPPING = new Set([19, 20, 21, 22]);

/** A booted node Worker with its 9P sessions. */
export interface HostWorker {
  readonly w: HostWorkerLike;
  /** Its workspace session. */
  readonly session: HostSession;
  /** Its sessions of the other shares (HostSessions.shares). */
  readonly shares: readonly HostSession[];
  readonly ctl: SharedArrayBuffer;
  /** Its host socket on the net Worker, if any. */
  netId?: string;
  /**
   * Its listens: req -> port on the net Worker, the agent's req (null: none, or not yet: the guest is not up), the
   * address (/proc/net's) and the uid to hold it in the guest as.
   */
  listens?: Map<number, { port: number; guest: number | null; address: string; uid: number; inspector?: { io: HostWorkerLike; netId: string } }>;
  /** How many of the controller's trees it has (its boot's, its starts'): a start gives it the rest. */
  trees?: number;
  /** What its process's /proc/<pid> shows (its proc-info): a process's, not a thread's. */
  proc?: { argv?: string[]; env?: Record<string, string>; cwd?: string; start?: number };
  /** Where its process's output and exit go (top level: the PodProcess; children report on their port). */
  report?: (m: WorkerToPage) => void;
  /** The signals its program has handlers for (its "signals", a child's too: another process's kill reaches them). */
  handled?: Set<number>;
  /** Its signal word, once its program asked for one (its "signals"): written before such a signal is posted. */
  sigWord?: Int32Array;
  /**
   * Where the raw mode of its terminal goes: the guest shim's (its process's terminal), a child's its parent's. A
   * spawnSync child's goes there (its parent waits); an asynchronous one's through its parent's Worker.
   */
  tty?: (m: { type: "tty"; fd: number; raw: boolean }) => void;
  /** Fails its boot (while booting). */
  abort?: () => void;
  pid?: number;
  ppid?: number;
  /** Who its sessions are checked as. */
  identity?: HostIdentity;
  /** Its process's worker_threads threads it started, by threadId (Workers of their own). */
  threads?: Map<number, HostWorker>;
  /** A wasi Worker's stop (BootMessage.stop), set when it is retired. */
  stop?: Int32Array;
  /** The keys of the wasm Modules it has (its boot's, its starts', its own): _startFields. */
  modules?: Set<string>;
  /** The files of node-lib.json's chunks it was given (its boot's, its starts'): _startFields. */
  libChunks?: Set<string>;
  /**
   * Who hands its process's stdin over on demand: a child that
   * inherits that stdin asks there too, a spawnSync one through this.
   */
  stdinWant?: (bytes: number) => void;
  /** A thread's: its threadId and its process's main thread (the root of its threads). */
  tid?: number;
  root?: HostWorker;
  /** The root's: all its process's threads by threadId, for the messages one relays to another (relay). */
  tids?: Map<number, HostWorker>;
  /** Threads whose end came while their Worker still booted (#thread): retired once it booted, never started. */
  endedThreads?: Set<number>;
  /** Called once when it is retired (a thread: its slot of maxThreads). */
  onRetire?: () => void;
  /** MB it holds of hostExec.memoryBudgetMB (a reserve granted), or of memoryReserveMB. */
  memoryMB?: number;
  /** A thread that ended, until it is retired (drain): no relay goes to it any more; retires it. */
  ending?: () => void;
  /** A WASIX program's wasm thread (#wasixThread): it relays nothing, so it has nothing to drain. */
  wasix?: boolean;
  dead: boolean;
  /** Its answers to mem messages (_memReport): the last one, and the ones waited for by id. */
  mem?: { last: { at: number; report: HostMemWorkerReport } | null; waiting: Map<number, (r: HostMemWorkerReport) => void> };
}

/** A FIFO with an end open (host-exec's src/fifo.js): its pipe's slot in the pool, its ends. */
interface Fifo {
  key: string;
  slot: number;
  ends: Set<FifoEnd>;
}

/** An open end of a FIFO: its process (a thread's: the process's), reading, writing. */
interface FifoEnd {
  id: number;
  fifo: Fifo;
  rec: HostWorker;
  r: boolean;
  w: boolean;
}

/** A host process's unix listener: its process's identity and umask, and its bind in the guest (`host-unix`). */
interface UnixListener {
  readonly rec: HostWorker;
  readonly req: number;
  readonly uid: number;
  readonly gid: number;
  readonly umask: number;
  /** The agent's UnixListen request while the path is bound in the guest, else null. */
  guest: number | null;
  /** A UnixListen is on its way. */
  holding: boolean;
}

/** A connection between a host process and a guest program (`host-unix`). */
interface UnixBridge {
  readonly conn: HostUnixConn;
  /** The controller's end; the process has the other. */
  readonly port: MessagePort;
  /** The process's Worker: null while it passes its end to another (a handle sent over IPC), until that one adopts it. */
  host: HostWorker | null;
  /** An adoption that came before its pass. */
  early?: HostWorker;
  /** The process ended its side (its end came on the port). */
  ended: boolean;
  /** The process closed its end before its side ended: the fallback timer. */
  closing?: ReturnType<typeof setTimeout>;
  closed: boolean;
}

/**
 * A relayed port message's (impl-messaging.js post): the receiving end's inbox (box) and the sending end's (back), whose
 * headers say the thread each end is in (whose: the doorbell's tag * count + its thread + 1, 0 while it is on its way to
 * one), and the times it was sent on.
 */
interface RelayMessage {
  box?: SharedArrayBuffer;
  back?: SharedArrayBuffer;
  tag?: number;
  count?: number;
  hops?: number;
}

/** A process of the table: a node Worker or a guest child of a host process. */
interface Entry {
  pid: number;
  /** 1 once a detached child's parent is gone. */
  ppid: number;
  /** spawn's detached: it does not end with its parent. */
  detached?: boolean;
  /** A detached child whose end its Worker reported (detached-exit) before its parent reaped it. */
  exited?: boolean;
  /** A node child's parent: told of its end (child-exit) when another process's kill ends it. */
  owner?: HostWorker | null;
  /** A node child's StartMessage.outCredit: released when its owner is gone (an adopted detached child). */
  outCredit?: SharedArrayBuffer;
  /** A host child's: the signal to its handler, if it has one for it (true), as its owner's kill would. */
  signal?(signum: number): boolean;
  /** A guest child's: its output goes on without its owner's acks (its owner is gone). */
  untaken?: () => void;
  /**
   * Its process group on a host terminal (docs/design/host-terminal.md, 3.3): a terminal's process starts one, its
   * children are in their parent's, a detached one starts its own. None: not on a host terminal's session.
   */
  pgid?: number;
  /** Its terminal's session: the terminal's process's pid, which its children have too. */
  sid?: number;
  /** spawn's process group (ChildSpec.pgroup): 0 one of its own, else that group, of its session. */
  pgroup?: number;
  /** A confined process's layers of landlock-run's rules (its parent's and its spawn's), which its children inherit. */
  landlock?: LandlockLayer[];
  /**
   * The tool home of an app's spawn (toolsHomeOf its environment), which its children inherit: where an installTool of
   * theirs installs (#installTool). None (a guest's process, through the shim): the pod's.
   */
  toolsHome?: string;
  /**
   * Its stop and continuation (SIGSTOP's, SIGTSTP's, SIGCONT's: docs/design/host-terminal.md, 3.5): a node child's, which
   * waits on its stop word. None: it does not stop (a guest child, a wasm one, a terminal's own process).
   */
  stop?(): void;
  cont?(): void;
  stopped?: boolean;
  kill(signal: Signal): void;
}

/**
 * The first pid of the processes the guest's kernel does not number (host children, pod.spawn's host processes; a
 * top-level one of the node shim has the shim's): above every pid the guest can hand out, so that one never names
 * the other (nodemon's `kill -USR2 <pid>` runs in the guest; the table here holds both). The guest's kernel
 * (engines/qemu-wasm/guest, CONFIG_BASE_SMALL) has a pid_max of 4096 that sysctl can raise to 32768 at most
 * (PID_MAX_LIMIT), and wraps around to 300. The agent's Hello names its pid_max (`pid-max=N`).
 */
const HOST_PID_BASE = 32768;

// The pod's CA as the agent installs it (crates/webpod-agent/src/ca.rs): its file, the profile that names the files and
// variables (SSL_CERT_FILE, SSL_CERT_DIR, CURL_CA_BUNDLE, ...), and the hash directory it makes of the system bundle.
const CA_PROFILE = "/etc/profile.d/webpod-ca.sh";
const POD_CA_FILE = "/etc/webpod/pod-ca.pem";
const CA_HASH_DIR = "/etc/webpod/certs";
// OpenSSL's default CA file in webpod's WASIX builds (their openssldir /etc/ssl, as Alpine's: CPython's ssl without
// SSL_CERT_FILE), which the agent's install leaves as the guest had it: Alpine's a link to the bundle.
const OPENSSL_CA_FILE = "/etc/ssl/cert.pem";

/** Where host pids start: HOST_PID_BASE, or above the guest's pid_max when its agent names a larger one. */
function hostPidBase(backend: PodBackend, log: (level: string, text: string) => void): number {
  const agent = (backend as { agent?: unknown }).agent;
  const max = Number(/(?:^|\s)pid-max=(\d+)(?:\s|$)/.exec(typeof agent === "string" ? agent : "")?.[1] ?? 0);
  if (max <= HOST_PID_BASE) return HOST_PID_BASE;
  log("warn", `host-exec: the guest's pid_max is ${max}, above ${HOST_PID_BASE}: host pids start at ${max}`);
  return max;
}

export class HostExecController implements HostExecSide {
  readonly #backend: PodBackend;
  readonly #sessions: HostSessions | null;
  readonly #o: HostExecOptions;
  readonly #listeners = new HostExecListeners((event, e) => this.#log("warn", `hostExec ${event} listener: ${(e as Error)?.message ?? String(e)}`));
  /**
   * The pid counter host Workers share ([0]), and this controller's session ([1], a random number not 0: the owner
   * of a host process's file lock is in another session after a reload, its pids counted again); none where there is
   * no SharedArrayBuffer (host mode is unavailable there).
   */
  readonly #pids = typeof SharedArrayBuffer === "function" ? new SharedArrayBuffer(8) : null;
  /** The pod's FIFOs' pipes, every host Worker's (boot's fifos): a FIFO's slot while an end of it is open, by its key. */
  readonly #fifoPool = typeof SharedArrayBuffer === "function" ? new SharedArrayBuffer(FIFO_SLOTS * FIFO_SLOT) : null;
  readonly #fifos = new Map<string, Fifo>();
  readonly #fifoEnds = new Map<number, FifoEnd>();
  #fifoIds = 0;
  readonly #table = new Map<number, Entry>();
  /** A host terminal's foreground process group by its session (tcsetpgrp: tty-fg), where it is not the session's own. */
  readonly #foreground = new Map<number, number>();
  /** pids reaped or killed before their Worker was up. */
  readonly #gone = new Set<number>();
  /** The children being started (spawn received, not in the table yet): pid -> its parent's Worker. */
  readonly #starting = new Map<number, HostWorker>();
  /** A wait for a process slot was told of (SLOT_WARN_MS), until none waits. */
  #slotWarned = false;
  /**
   * spawnSync's host children, from the spawnSync on: pid -> the end of one another process's kill ends (its default
   * action), the spawnSync's result as its own kill's (a timeout) is; false for a guest one, whose end its port
   * reports.
   */
  readonly #syncKills = new Map<number, (signal: string) => boolean>();
  /** When this controller started (epoch ms): host processes' uptime and start times count from it (BootMessage.boot). */
  readonly #bootAt = Date.now();
  /** The first host pid (hostPidBase): any pid below is the guest's. */
  #pidBase = HOST_PID_BASE;
  readonly #queue: (() => void)[] = [];
  readonly #warm: Promise<HostWorker>[] = [];
  /**
   * The wasi pools (wasiPool): Workers for a wasm program's process (with its sockets), and for a WASIX program's wasm
   * thread (none); each fills once one of its kind was taken.
   */
  readonly #wasiWarm: Promise<HostWorker>[] = [];
  readonly #threadWarm: Promise<HostWorker>[] = [];
  #wasiUsed = false;
  #threadUsed = false;
  /** The pooled Workers that have booted (a take of one that has not is a miss). */
  readonly #ready = new WeakSet<Promise<HostWorker>>();
  /** The pool's size now: pool, or the burst's after a miss (until #burstTimer). */
  #poolTarget = 1;
  #burstTimer: ReturnType<typeof setTimeout> | null = null;
  #lastTake = -Infinity;
  #chunksAhead = false;
  #bootFilesFetched = false;
  #chunksTimer: ReturnType<typeof setTimeout> | null = null;
  readonly #workers = new Set<HostWorker>();
  readonly #max: number;
  readonly #maxThreads: number;
  readonly #memBudget: number;
  /** The processes holding memory of the budget (memoryMB, a reserve granted), and the MB they hold. */
  readonly #memHeld = new Set<HostWorker>();
  #memUsed = 0;
  /** memoryReserveMB, the small processes holding some of it, and the MB they hold. */
  readonly #memSpare: number;
  readonly #spareHeld = new Set<HostWorker>();
  #spareUsed = 0;
  /** Reserves waiting, first come first served. */
  readonly #memQueue: { rec: HostWorker; fits: () => boolean; fitsSpare: () => boolean; grant: (spare: boolean) => void; timer: ReturnType<typeof setTimeout> }[] = [];
  /** What host processes report as their CPUs (boot's cpus). */
  readonly #cpus: number;
  /** The pod's CA files and variables as the guest has them (#loadCa), for host processes' starts; null: none yet. */
  #ca: { files: RootFile[]; env: Record<string, string>; key: string } | null = null;
  #status: HostExecStatus;
  #enabled: boolean;
  #live = 0;
  #threads = 0;
  #clients = 0;
  #memIds = 0;
  /** The fallback tables' patterns host processes route their node children by (the image's, the learned one). */
  #guestTable: string[] = [];
  #listenReqs = 0;
  /** Unix sockets of host processes: listeners by key, connections by id with the two processes' Workers. */
  readonly #unixListeners = new Map<string, UnixListener>();
  /** Connections between a host process and a guest program (`host-unix`), by id. */
  readonly #unixGuest = new Map<number, UnixBridge>();
  /** (An end is null while a process passes it to another, a handle sent over IPC, until that one adopts it.) */
  readonly #unixConns = new Map<number, [HostWorker | null, HostWorker | null]>();
  /** Ends adopted before their pass came (the two come from different Workers): cid -> the adopting process. */
  readonly #unixEarly = new Map<number, HostWorker>();
  /** UDP between host processes: the pod's host UDP ports. */
  readonly #udp = new UdpPorts<HostWorker>();
  /** Who watches the host processes' listens (`listens`, pod.net.on("listen")). */
  readonly #listenWatchers = new Set<(c: PodListenChange) => void>();
  #unixIds = 0;
  /** hostExec.tree's trees (each on a SharedArrayBuffer), once asked for; then what they are, once loaded. */
  #baseTrees: Promise<SharedArrayBuffer[]> | undefined;
  #baseLoaded: SharedArrayBuffer[] | null = null;
  /** The trees addTree added, in order, with their roots for the shim (none: treeRoots). */
  readonly #added: { buf: SharedArrayBuffer; roots?: string[] }[] = [];
  /** The trees handed to the guest (the backend's hostTrees), and the last of those hand-overs (one at a time). */
  readonly #treesInGuest = new Set<SharedArrayBuffer>();
  /** The deferred trees (addTree's DeferredHostTree), by their buffer, and by the id their Workers ask with. */
  readonly #deferred = new Map<SharedArrayBuffer, Deferred>();
  readonly #deferredById = new Map<number, Deferred>();
  /** The last deferred tree's id (never one again: a Worker of a tree from before a reset may still ask with it). */
  #deferredIds = 0;
  #treesToGuestDone: Promise<void> = Promise.resolve();
  /** The guest's node shim (agents with host-exec), when host mode is on. */
  #shim: ShimBridge | null = null;
  /** Whether host processes can start (a Worker booted with its session): null until known. */
  #hostOk: boolean | null = null;
  /** Compiled wasm Modules the processes report (napi-wasm substitutes), handed to every Worker booted later. */
  readonly #wasmModules: Record<string, WebAssembly.Module> = {};
  /** Keys the processes' WebCrypto calls imported, by their bytes and parameters (the last 32, #webcrypto). */
  readonly #importedKeys = new Map<string, CryptoKey>();
  /** The asset files the processes asked for (HOST_ASSETS), fetched once for the page. */
  readonly #assets = new Map<string, Promise<Uint8Array>>();
  /** node-lib.json's chunk files (#loadSources'), and those it has (#libChunk), indexed: handed to every Worker booted or started later. */
  #libChunkFiles: string[] = [];
  readonly #libChunks: Record<string, SharedArrayBuffer> = {};
  #disposed = false;
  /** What `enabled` was set to (applied when host processes can start: this tab took the workspace over). */
  #wanted = true;
  /** Waiting for this tab to hold the workspace (its unsubscribe). */
  #offHeld: (() => void) | null = null;
  /** Waiting for the backend's guest (a staged boot; its unsubscribe). */
  #offGuest: (() => void) | null = null;
  #offAttach: (() => void) | null = null;
  /** Why the Workers are not this SDK's (#incompatible), once one said. */
  #incompatibleReason: string | null = null;
  /** Told when `status` changes (an execution origin's mirror of it), and the tool index. */
  readonly #statusListeners = new Set<(s: HostExecStatus) => void>();
  /** wpm's launchers on PATH (#indexTools), for pod.spawn of a tool; null until read. */
  #tools: ToolIndex | null = null;
  /** Launchers read (path -> whether it is one), and the index's reading: under way, and wanted again after it. */
  readonly #launcherCache = new Map<string, boolean>();
  /** The guest's directories of PATH: their names, read once. */
  readonly #guestDirs = new Map<string, Set<string>>();
  #indexing: Promise<void> | null = null;
  #indexAgain = false;

  private constructor(backend: PodBackend, options: HostExecOptions, status: HostExecStatus) {
    this.#backend = backend;
    this.#sessions = backend.hostSessions ?? null;
    this.#o = options;
    this.#status = status;
    this.#enabled = status.node === "on";
    this.#max = options.maxProcesses ?? (constrainedDevice() ? 6 : 8);
    this.#maxThreads = options.maxThreads ?? 2 * this.#max;
    this.#memSpare = Math.max(0, options.memoryReserveMB ?? 128);
    this.#memBudget = options.memoryBudgetMB ?? (constrainedDevice() ? 768 : 2048);
    this.#poolTarget = options.pool ?? 1;
    // The device's cores, but only as many as the worker pools sized by them can start within the limits: jest-worker's
    // cpus - 1 child processes next to jest and npm, piscina's 1.5 x cpus threads.
    this.#cpus = Math.max(1, Math.min(globalThis.navigator?.hardwareConcurrency || 1, this.#max - 2, Math.floor(this.#maxThreads / 2)));
    this.#pidBase = hostPidBase(backend, (level, text) => this.#log(level, text));
    if (this.#pids) {
      Atomics.store(new Int32Array(this.#pids), 0, this.#pidBase);
      Atomics.store(new Int32Array(this.#pids), 1, (crypto.getRandomValues(new Uint32Array(1))[0] | 1) >> 0);
    }
    // Into the back/forward cache (bfcache.ts): its processes end and its Workers go now, their locks with them (a
    // SQLite file's, host-lock.js), before the FS Worker closes the pod's storage.
    this.#unhold = holdUntilPageCached({
      release: () => {
        for (const p of this.#stopAll()) void p.then((w) => this.#retire(w), () => {});
        this.#shim?.close();
      },
    });
  }

  readonly #unhold: () => void;

  /** Checks what host processes need; `status.node` tells the outcome. Never throws for a missing capability. */
  static async create(backend: PodBackend, options: HostExecOptions = {}): Promise<HostExecController> {
    const off = (node: "off" | "unavailable", reason?: string) => new HostExecController(backend, options, { node, ...(reason ? { reason } : {}), runners: [] });
    if (options.node !== true) return off("off");
    if (!options.workerUrl) throw new WebPodError("EINVAL", "hostExec.node needs hostExec.workerUrl (@webpodjs/host-exec's dist/worker.js)");
    if (!backend.hostSessions) return off("unavailable", "no shared workspace (needs an engine with an FS Worker and a workspace)");
    const local = backend.hostSessions.localPaths ?? [];
    if (local.length > 0) return off("unavailable", `the workspace keeps ${local.join(", ")} on the guest's data disk (fsWorker workspace.localPaths: [] for hostExec)`);
    const reason = await (options.preflight ?? hostPreflight)();
    if (reason) return off("unavailable", reason);
    const sessions = backend.hostSessions;
    if (sessions.held?.() === false) {
      // Another tab of the pod holds the workspace (shareTabs), which serves host sessions to none other: node runs in
      // the guest here until this tab takes it over.
      const c = new HostExecController(backend, options, { node: "unavailable", reason: HELD_BY_ANOTHER_TAB, runners: [] });
      c.#watchGuest();
      c.#log("info", `host-exec: ${HELD_BY_ANOTHER_TAB}: node runs in the guest until this tab takes it over`);
      if (backend.hostMode) {
        c.#shim = new ShimBridge(c, backend.hostMode);
        void c.#announce();
      }
      c.#offHeld =
        sessions.onHeld?.(() => {
          c.#offHeld?.();
          c.#offHeld = null;
          void c.#start().catch((e) => c.#log("warn", `host-exec: ${(e as Error).message}`));
        }) ?? null;
      return c;
    }
    // A net Worker of another release: its host sockets' protocol may be another (handles passed between processes).
    const net = backend.hostNet?.version?.();
    const mismatch = net === undefined ? null : versionMismatch("the net Worker", net);
    if (mismatch) {
      const netWrong = `${mismatch}: serve the net Worker of the same release`;
      const c = off("unavailable", netWrong);
      c.#log("warn", `host-exec: ${netWrong}; node runs in the guest`);
      return c;
    }
    const c = new HostExecController(backend, options, { node: "on", runners: ["node"] });
    c.#watchGuest();
    c.#watchAttach();
    await c.#start();
    return c;
  }

  /**
   * A Worker of another release than the SDK's (booted's version, or its refusal of the boot's protocol): host
   * processes start nowhere from now on (status.node "unavailable", the reason saying both versions), as their
   * protocol may not be this one; what was to start on the host runs in the guest.
   */
  #incompatible(reason: string): void {
    if (this.#incompatibleReason) return;
    this.#incompatibleReason = reason;
    this.#log("warn", `host-exec: ${reason}; node runs in the guest`);
    this.#status = { node: "unavailable", reason, runners: [] };
    this.#enabled = false;
    this.#statusListeners.forEach((l) => l(this.status));
    void this.#announce();
    for (const p of [...this.#warm.splice(0), ...this.#wasiWarm.splice(0), ...this.#threadWarm.splice(0)])
      void p.then(
        (w) => this.#retire(w),
        () => {},
      );
  }

  /** The backend's guest is still booting (a staged boot, docs/design/staged-boot.md): what comes from it comes later. */
  /** A host-only pod (docs/design/host-only.md): no guest will ever run what host mode cannot. */
  _noGuest(): boolean {
    return this.#backend.guestState === "none";
  }

  /** A pod without a guest that can boot one (guest: "on-demand", before pod.attachGuest()). */
  _attachable(): boolean {
    return !!this.#backend.attachGuest;
  }

  #guestBooting(): boolean {
    return this.#backend.guestState === "booting";
  }

  /**
   * An on-demand pod's attach (docs/design/attach-guest.md): the idle Workers, booted for a pod without a guest, go and
   * the next ones boot with it; what comes from it is taken once it is up. Running processes keep the mode they began in.
   */
  #watchAttach(): void {
    if (!this.#backend.onGuestState || !this._noGuest()) return;
    this.#offAttach = this.#backend.onGuestState((state) => {
      if (state !== "booting" || this.#disposed) return;
      this.#offAttach?.();
      this.#offAttach = null;
      for (const p of [...this.#warm.splice(0), ...this.#wasiWarm.splice(0), ...this.#threadWarm.splice(0)])
        void p.then(
          (w) => this.#retire(w),
          () => {},
        );
      this.#fill();
      this.#fillWasi();
      this.#watchGuest();
    });
  }

  /** What host processes take from the guest, once it is up (at once when it is). */
  #watchGuest(): void {
    if (this.#backend.onGuest && this.#guestBooting()) this.#offGuest = this.#backend.onGuest(() => this.#onGuest());
  }

  /**
   * The guest is up (after a staged boot's devices stage): its pid_max, the fallback tables and the pod CA it has, the
   * holds in its port space of the listens made before it, and its node shim.
   */
  async #onGuest(): Promise<void> {
    this.#offGuest = null;
    if (this.#disposed) return;
    const base = hostPidBase(this.#backend, (level, text) => this.#log(level, text));
    if (base > this.#pidBase) {
      if (this.#table.size > 0) this.#log("warn", `host-exec: host processes started before the guest have pids below its pid_max (${base})`);
      this.#pidBase = base;
      if (this.#pids && Atomics.load(new Int32Array(this.#pids), 0) < base) Atomics.store(new Int32Array(this.#pids), 0, base);
    }
    this.#holdListens();
    for (const [key, l] of this.#unixListeners) if (!l.rec.dead) void this.#unixHold(key, l);
    void this.#treesToGuest();
    // (the guest's directories of PATH, before the launchers' there: known now)
    void this._indexTools();
    const hostMode = this.#backend.hostMode;
    if (hostMode && !this.#shim) this.#shim = new ShimBridge(this, hostMode);
    if (this.#status.node === "on") {
      await this._reloadTables();
      this.#watchCa();
      if (hostMode) this.#probeShim();
    } else if (hostMode) void this.#announce();
  }

  /** The guest's holds of the listens made before it was up (the agent's HostListen). */
  #holdListens(): void {
    const guest = this.#backend.hostListen;
    if (!guest) return;
    for (const w of this.#workers) {
      for (const [req, l] of w.listens ?? []) {
        if (l.guest !== null) continue;
        void guest.listen(l.address, l.port, l.uid).then(
          (g) => {
            if ("errno" in g) return this.#log("warn", `host-exec: port ${l.port} could not be held in the guest too (errno ${g.errno}): the guest's own connections to it do not reach the host process`);
            if (w.dead || w.listens?.get(req) !== l) return guest.unlisten(g.req);
            l.guest = g.req;
          },
          () => {},
        );
      }
    }
  }

  /** The pod's CA for host processes: read now, and again once the agent installed it and once it settled. */
  #watchCa(): void {
    const ca = this.#backend as { caInstalled?: Promise<unknown> | null; caSettled?: Promise<unknown> | null };
    void this.#loadCa();
    for (const p of [ca.caInstalled, ca.caSettled]) void p?.then(() => this.#loadCa(), () => {});
  }

  /** Until a Worker has booted with its session (the workspace may be another tab's), the shim runs guest node. */
  #probeShim(): void {
    const first = this.#warm[0] ?? this.#sessions!.open("probe", this._identity()).then((s) => s.close());
    void Promise.resolve(first).then(
      () => this.#setHostOk(true),
      (e) => {
        this.#log("warn", `host-exec: the guest's node shim runs regular node: ${(e as Error).message}`);
        this.#setHostOk(false);
      },
    );
  }

  /** Host processes start from now on (at create, or once this tab holds the workspace another tab held). */
  async #start(): Promise<void> {
    if (this.#disposed) return;
    if (this.#status.node !== "on") {
      this.#status = { node: "on", runners: ["node"] };
      this.#enabled = this.#wanted;
      this.#log("info", "host-exec: this tab holds the workspace now: node runs on the host");
      this.#statusListeners.forEach((l) => l(this.status));
    }
    if (!this.#sessions!.shares?.length) this.#log("info", "host-exec: the image declares no host shares (webpod-home, webpod-tmp): $HOME and /tmp are read-only to host processes");
    // The fallback tables and the pod CA are the guest's: before it is up (a staged boot), host processes start with
    // none and the net Worker's CA, and get them once it is (#onGuest). A host-only pod has the net Worker's CA alone.
    if (this.#guestBooting()) {
      this.#prefetchBootFiles();
      void this.#loadEarlyCa();
    } else if (this._noGuest()) {
      await Promise.all([this._reloadTables(), this.#loadEarlyCa()]);
    } else {
      await this._reloadTables();
      this.#watchCa();
    }
    this.#fill();
    // The pod is handed out with its tool index (its first spawn of a wpm tool is routed with it), unless reading it
    // takes long (a share served from the guest: pod.fs waits for it).
    let wait: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this._indexTools(), new Promise<void>((resolve) => (wait = setTimeout(resolve, FIRST_INDEX_MS)))]);
    clearTimeout(wait);
    if (!this.#guestBooting()) void this.#treesToGuest();
    const hostMode = this.#backend.hostMode;
    if (hostMode) {
      this.#shim ??= new ShimBridge(this, hostMode);
      this.#probeShim();
    }
  }

  /**
   * The read-only trees in the guest (the backend's hostTrees: an image whose snapshot has the webpod-trees share),
   * for processes that fall back to the guest and the guest's children of host processes: every tree but npm's (the
   * guest has its own npm there), at its roots, once the guest is up; one added later as it is added.
   */
  #treesToGuest(): Promise<void> {
    this.#treesToGuestDone = this.#treesToGuestDone.then(async () => {
      const guest = this.#backend.hostTrees;
      if (!guest || this.#disposed || this.#guestBooting()) return;
      const trees = await this.#loadTrees().catch(() => [] as SharedArrayBuffer[]);
      const npm = this.#baseLoaded?.[0];
      for (const t of trees) {
        if (t === npm || this.#treesInGuest.has(t)) continue;
        // (a deferred tree once all its parts are in: the guest's reads do not wait for them)
        const d = this.#deferred.get(t);
        if (d && !d.complete) {
          void d.done.then(() => this.#treesToGuest());
          continue;
        }
        this.#treesInGuest.add(t);
        const roots = this.#added.find((a) => a.buf === t)?.roots ?? treeRoots(t, this.#execPath);
        try {
          const { kept } = await guest.add(t, roots);
          if (kept.length) this.#log("info", `host-exec: the guest has files of its own at ${kept.join(", ")}: a tree's files there are the host processes' only`);
        } catch (e) {
          this.#log("warn", `host-exec: a tree is not in the guest (${(e as Error).message}): processes that fall back there do not find its files`);
        }
      }
    });
    return this.#treesToGuestDone;
  }

  /**
   * Before the guest has the pod CA installed, or in a host-only pod: the net Worker's certificate alone, at the file
   * the guest has it at, for host processes' own TLS (a WASIX program's: what they reach through the net Worker's
   * interception).
   */
  async #loadEarlyCa(): Promise<void> {
    const pem = await this.#backend.podCa?.catch(() => "");
    if (!pem || this.#ca || !(this.#guestBooting() || this._noGuest())) return;
    const data = new Uint8Array(new SharedArrayBuffer(te.encode(pem).length));
    data.set(te.encode(pem));
    this.#ca = { files: [{ path: POD_CA_FILE, mode: 0o100644, data }], env: { SSL_CERT_FILE: POD_CA_FILE, CURL_CA_BUNDLE: POD_CA_FILE }, key: "early" };
  }

  #setHostOk(ok: boolean): void {
    if (this.#hostOk === ok) return;
    this.#hostOk = ok;
    void this.#announce();
  }

  /**
   * HostExecInfo for the guest's node shim: node while host processes can start (and node:test's runner and watch
   * mode, which an older host ran as plain node: the agent sends those to the guest without them), the paths they see.
   */
  async #announce(): Promise<void> {
    const shim = this.#shim;
    if (!shim) return;
    const node = this.#enabled && !this.#disposed && this.#hostOk === true;
    const trees = node ? await this.#loadTrees().catch(() => []) : [];
    const s = this.#sessions!;
    const roots = trees.flatMap((t) => this.#added.find((a) => a.buf === t)?.roots ?? treeRoots(t, this.#execPath));
    const sorted = [...new Set(roots)].sort();
    shim.update({ runners: node && this.#enabled ? ["node", "node --test", "node --watch", "node --inspect", STDIO_RUNNER, LANDLOCK_RUNNER] : [], mounts: [s.workspace, ...this._sharePrefixes(), ...sorted.filter((r) => !sorted.some((o) => o !== r && (r === o || r.startsWith(o === "/" ? o : o + "/"))))], excludes: (s.localPaths ?? []).map((p) => `${s.workspace}/${p}`) });
  }

  async addTree(tree: HostTree | HostTree[] | DeferredHostTree, options: AddTreeOptions = {}): Promise<void> {
    if (this.#disposed) throw new WebPodError("DISPOSED", "pod has been disposed");
    const roots = options.roots;
    if (roots !== undefined && (!Array.isArray(roots) || roots.some((r) => typeof r !== "string" || !r.startsWith("/")))) throw new WebPodError("EINVAL", "addTree: roots are absolute paths");
    if (isDeferredTree(tree)) {
      if (options.fill !== undefined && options.fill !== "background" && options.fill !== "demand") throw new WebPodError("EINVAL", 'addTree: fill is "background" or "demand"');
      const d = deferredTree(tree, ++this.#deferredIds, options.fill ?? "background");
      await this.#loadTrees().catch(() => {});
      this.#deferred.set(d.buf, d);
      this.#deferredById.set(d.id, d);
      this.#added.push({ buf: d.buf, ...(roots ? { roots: roots.map((r) => r.replace(/(.)\/+$/, "$1")) } : {}) });
      await Promise.all([this.#announce(), this.#treesToGuest()]);
      this.#fillTree(d);
      return;
    }
    const parts = Array.isArray(tree) ? tree : [tree];
    if (!parts.length) throw new WebPodError("EINVAL", "addTree: no tree");
    // (in parallel: a tree in parts fetched at once, each one where the pod runs)
    const bufs = await Promise.all(parts.map((x) => sharedTree(x)));
    // (after hostExec.tree's: the Workers booted from now on get them in order)
    await this.#loadTrees().catch(() => {});
    const kept = roots ? { roots: roots.map((r) => r.replace(/(.)\/+$/, "$1")) } : {};
    for (const buf of bufs) this.#added.push({ buf, ...kept });
    await Promise.all([this.#announce(), this.#treesToGuest()]);
  }

  /** What routeTopLevel needs, to tell where a request runs without starting it (an execution origin's app side). */
  get routeContext(): RouteContext | null {
    return this.#sessions ? { ...this.#route(), ...(this._noGuest() ? { noGuest: true as const } : {}) } : null;
  }

  /** What routeTopLevel routes the app's spawns with. */
  #route(): RouteContext {
    return { execPath: this.#execPath, commands: this.#o.commands ?? DEFAULT_COMMANDS, workspace: this.#sessions!.workspace, shares: this._sharePrefixes(), ...(this.#tools ? { tools: this.#tools, path: this.#path() } : {}) };
  }

  /** PATH of a spawn without one of its own. */
  #path(): string {
    return { ...DEFAULT_ENV, ...this.#o.env }.PATH;
  }

  /**
   * @internal Reads the tool index again (at the start, once the guest is up, after a process ended: a wpm install
   * there; pod.tools' changes wait for it): wpm's launchers in the directories of PATH in the workspace and the shares,
   * and which of their commands the other directories of PATH (the guest's) have. Resolves once it is read.
   */
  _indexTools(): Promise<void> {
    if (this.#indexing) {
      this.#indexAgain = true;
      return this.#indexing;
    }
    const run = async (): Promise<void> => {
      do {
        this.#indexAgain = false;
        await this.#indexToolsOnce().catch((e) => this.#log("warn", `host-exec: the tool index: ${(e as Error).message}`));
      } while (this.#indexAgain && !this.#disposed);
      this.#indexing = null;
    };
    return (this.#indexing = run());
  }

  async #indexToolsOnce(): Promise<void> {
    if (this.#disposed || !this.#sessions) return;
    const fs = this.#backend.fs;
    const roots = [this.#sessions.workspace, ...this._sharePrefixes()];
    const dirs = [...new Set(this.#path().split(":"))].filter((d) => d.startsWith("/"));
    const mine = (d: string) => roots.some((r) => inside(d, r));
    const launchers: Record<string, string[]> = {};
    await Promise.all(
      dirs.filter(mine).map(async (dir) => {
        const entries = await fs.readdir(dir).catch(() => []);
        const names = await Promise.all(
          entries.map(async (e) => {
            if (e.type !== "file" && e.type !== "symlink") return null;
            const path = `${dir}/${e.name}`;
            let known = this.#launcherCache.get(path);
            if (known === undefined) {
              const text = await fs.readFile(path, "utf8").catch(() => "");
              this.#launcherCache.set(path, (known = readMarker(text.slice(0, 4096)) !== null));
            }
            return known ? e.name : null;
          }),
        );
        const found = names.filter((n): n is string => n !== null);
        if (found.length) launchers[dir] = found;
      }),
    );
    const commands = new Set(Object.values(launchers).flat());
    const guest: Record<string, string[]> = {};
    // A host-only pod's have nothing; a guest that is not up yet, what the image's listing says (none: not known). Read
    // once the guest is up (the image's: they seldom change).
    const listing = this.#o.guestPath;
    if (this._noGuest()) for (const d of dirs.filter((x) => !mine(x))) guest[d] = [];
    else if (this.#guestBooting()) {
      for (const d of dirs.filter((x) => !mine(x))) {
        const names = listing?.[d];
        if (Array.isArray(names)) guest[d] = [...commands].filter((c) => names.includes(c));
      }
    } else
      await Promise.all(
        dirs
          .filter((d) => !mine(d))
          .map(async (dir) => {
            let names = this.#guestDirs.get(dir);
            if (!names) {
              const entries = await fs.readdir(dir).then(
                (list) => list,
                (e: unknown) => (["ENOENT", "ENOTDIR"].includes((e as { code?: string })?.code ?? "") ? [] : null),
              );
              if (!entries) return;
              this.#guestDirs.set(dir, (names = new Set(entries.map((e) => e.name))));
            }
            guest[dir] = [...commands].filter((c) => names.has(c));
          }),
      );
    const index = { launchers, guest };
    if (JSON.stringify(index) === JSON.stringify(this.#tools)) return;
    this.#tools = index;
    this.#statusListeners.forEach((l) => l(this.status));
  }

  /**
   * @internal What the launcher `launcher` runs for args (wpm's plan, host-exec's tools/resolve.js), on host-exec's WASI
   * runner: its module, argv, environment and memory, as host-exec's spawn-route.js wasiLauncher has it for a host
   * process's child; null where its runner would do something else (a package to download first, a node program, an
   * argument the manifest sends to the guest, a need the runner has not), or the module is outside what host processes
   * see: the launcher runs then as the node script it is, on the host.
   */
  async _toolPlan(launcher: string, args: string[], env: Record<string, string>, cwd: string): Promise<{ module: string; argv: string[]; env: Record<string, string>; memoryMB?: number; what?: string } | null> {
    if (env.WEBPOD_WASI === "0") return null;
    const fs = this.#backend.fs;
    // What the program sees on the host: the workspace and the shares, and elsewhere the read-only tree, which has no
    // project's or package's files; not the guest's root file system, where pod.fs reads (waiting for the guest: a look
    // for the project's pins up to /.webpod/tools.json took seconds at a page's first tool).
    const roots = [this.#sessions!.workspace, ...this._sharePrefixes()];
    const seen = (p: string) => roots.some((r) => inside(p, r));
    // Its real path: what the marker's package directory is relative to.
    let real = launcher;
    for (let i = 0; i < 8; i++) {
      if (!seen(real)) return null;
      const st = await fs.lstat(real).catch(() => null);
      if (st?.type !== "symlink") break;
      const to = await fs.readlink(real);
      real = to.startsWith("/") ? to : `${real.slice(0, real.lastIndexOf("/"))}/${to}`;
    }
    // resolveTool reads synchronously: it runs again with what the last run asked for and had not got, until it has all.
    const texts = new Map<string, string | null>(), exists = new Map<string, boolean>();
    let plan: ToolPlan | null = null;
    for (let round = 0; round < 16; round++) {
      const wantText: string[] = [], wantExists: string[] = [];
      plan = (resolveTool as unknown as ResolveTool)(
        { launcher: real, args, env, cwd },
        {
          text: (p: string) => (texts.has(p) ? texts.get(p)! : (wantText.push(p), null)),
          exists: (p: string) => (exists.has(p) ? exists.get(p)! : (wantExists.push(p), false)),
        },
      );
      if (!wantText.length && !wantExists.length) break;
      await Promise.all([
        ...wantText.map(async (p) => texts.set(p, seen(p) ? await fs.readFile(p, "utf8").catch(() => null) : null)),
        ...wantExists.map(async (p) => exists.set(p, seen(p) && (await fs.stat(p).then(() => true, () => false)))),
      ]);
      plan = null;
    }
    const can = plan?.abi ? RUNNER_NEEDS[plan.abi] : undefined;
    if (!plan || plan.error || plan.missing || plan.guest || !can || !plan.pkg || !plan.file || !plan.argv) return null;
    if (Object.entries(plan.needs).some(([k, v]) => v && !can.has(k))) return null;
    const file = plan.file;
    if (!seen(file)) return null;
    // (its package not checked at this boot, or its file changed size since: the launcher runs as the node script it is,
    // its runner checking the package first)
    if (plan.check && plan.check.size !== (await fs.stat(file).then((s) => s.size, () => null))) return null;
    const marker = readMarker(texts.get(real) ?? "");
    const what = `${marker?.command ?? launcher} (${plan.pkg.name}@${plan.pkg.version})`;
    // (WEBPOD_WASIX_RUN: wpm's runner's, not the program's)
    const { WEBPOD_WASIX_RUN: _, ...own } = env;
    return { module: file, argv: plan.argv, env: { ...own, ...plan.env }, ...(plan.memoryMB ? { memoryMB: plan.memoryMB, what } : {}) };
  }


  get status(): HostExecStatus {
    return { ...this.#status, runners: [...this.#status.runners] };
  }

  get enabled(): boolean {
    return this.#enabled;
  }

  set enabled(on: boolean) {
    if (on !== true && this._noGuest()) throw new WebPodError("EINVAL", "hostExec.enabled = false: a host-only pod (guest: false) runs nothing anywhere else");
    this.#wanted = on === true;
    on = on === true && this.#status.node === "on";
    if (on === this.#enabled) return;
    this.#enabled = on;
    void this.#announce();
    if (on) {
      this.#fill();
      this.#fillWasi();
    } else
      for (const p of [...this.#warm.splice(0), ...this.#wasiWarm.splice(0), ...this.#threadWarm.splice(0)])
        void p.then(
          (w) => this.#retire(w),
          () => {},
        );
  }

  on<E extends HostExecEvent>(event: E, listener: (event: HostExecEvents[E]) => void): () => void {
    return this.#listeners.add(event, listener);
  }

  /** A start a pod without a guest cannot do: refused, told to needsguest listeners. */
  #refuse(req: BackendSpawnRequest, reason: string): BackendProcess & { runner: HostRunner } {
    this.#listeners.emit("needsguest", { pid: null, argv: [req.command, ...req.args], reason });
    return refusedProcess(`${req.command}: ${reason} needs the guest; ${noGuestYet(this._attachable())}`);
  }

  /**
   * Starts `req` as a host process, or returns null: it runs in the guest. `at`: the pid it has (and its parent), one a
   * host process's child was given already (node-pty's program on a host terminal: its `pid` is the process's).
   */
  spawn(req: BackendSpawnRequest, at?: { pid: number; ppid: number }): (BackendProcess & { runner: HostRunner }) | null {
    if (!this.#enabled || this.#disposed || !this.#sessions) return null;
    const route = routeTopLevel(req, { ...this.#route(), ...(this._noGuest() ? { noGuest: true as const } : {}) });
    // An IPC channel is a host node process's only: node's lib opens it (the guest's processes, a tool's program on the
    // WASI runner and the host shell have none).
    if (req.ipc && (route?.runner !== "host" || route.tool)) {
      return refusedProcess(`${req.command}: an IPC channel (ipc: true) needs a host node process; this runs ${route?.runner === "host" ? "a tool's program" : route ? `in the guest (${route.reason})` : "elsewhere than host node"}`);
    }
    if (!route && this._noGuest()) {
      // sh -c: the host shell's runner (host-exec's host-sh.js), whose commands that are no host programs are not found.
      // A builtin of the host shell's that is a program too (/usr/bin's, BUILTIN_PROGRAMS): run by the host shell, as its
      // /usr/bin script runs it for a host process's spawn.
      const name = req.command.startsWith("/usr/bin/") ? req.command.slice("/usr/bin/".length) : req.command;
      const asShell = BUILTIN_PROGRAMS.includes(name) ? { ...req, command: "sh", args: ["-c", '"$0" "$@"', name, ...req.args] } : req;
      const shell = hostShellRoute(asShell, { execPath: this.#execPath, workspace: this.#sessions.workspace, shares: this._sharePrefixes() });
      if (shell && "reason" in shell) return this.#refuse(req, shell.reason);
      if (shell) return new HostProcess(this, { ...asShell, env: shell.env }, shell.argv, shell.cwd, undefined, at);
    }
    if (!route) {
      // (the backend's spawn refuses it: no guest)
      if (this._noGuest()) this.#listeners.emit("needsguest", { pid: null, argv: [req.command, ...req.args], reason: "not a host program" });
      return null;
    }
    if (route.runner === "guest") {
      if (this._noGuest()) return this.#refuse(req, route.reason);
      // (said in the log too, where an app that does not listen for fallback events sees it; WEBPOD_NODE=guest asked for it)
      this.#log(route.reason === "WEBPOD_NODE=guest" ? "info" : "warn", `host-exec: ${req.command} runs in the guest: ${route.reason}`);
      this.#listeners.emit("fallback", { pid: null, argv: [req.command, ...req.args], reason: route.reason, rerun: false });
      return null;
    }
    return new HostProcess(this, req, route.argv, route.cwd, route.tool, at);
  }

  /** @internal `status` changed (an execution origin's mirror); returns the unsubscribe. */
  _onStatus(listener: (s: HostExecStatus) => void): () => void {
    this.#statusListeners.add(listener);
    return () => this.#statusListeners.delete(listener);
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    const warm = this.#stopAll();
    await this.#announce();
    this.#shim?.close();
    await Promise.allSettled(warm.map((p) => p.then((w) => this.#retire(w))));
  }

  /** What dispose does at once: its processes killed, its Workers terminated; the pool's booting ones, to retire. */
  #stopAll(): Promise<HostWorker>[] {
    this.#disposed = true;
    this.#enabled = false;
    this.#unhold();
    this.#offHeld?.();
    this.#offGuest?.();
    this.#offAttach?.();
    this.#statusListeners.clear();
    for (const q of this.#queue.splice(0)) q();
    if (this.#burstTimer) clearTimeout(this.#burstTimer);
    this.#burstTimer = null;
    if (this.#chunksTimer) clearTimeout(this.#chunksTimer);
    const warm = [...this.#warm.splice(0), ...this.#wasiWarm.splice(0), ...this.#threadWarm.splice(0)];
    for (const e of [...this.#table.values()]) e.kill("SIGKILL");
    for (const w of [...this.#workers]) this.#retire(w);
    // What the trees and assets hold (hostExec.tree's: npm's 17 MB) goes too: a process's streams can outlive the pod,
    // and keep this controller.
    this.#baseTrees = undefined;
    this.#baseLoaded = null;
    this.#added.length = 0;
    // (a deferred tree's parts not in: failed, for the readers that wait for them in Workers that outlive the pod)
    for (const d of this.#deferred.values()) {
      for (let i = 0; i < d.parts.length; i++) {
        if (Atomics.load(d.state, i) === PART_IN) continue;
        Atomics.store(d.state, i, PART_FAILED);
        Atomics.notify(d.state, i);
      }
    }
    this.#deferred.clear();
    this.#deferredById.clear();
    this.#treesInGuest.clear();
    this.#assets.clear();
    return warm;
  }

  get #execPath(): string {
    return this.#o.execPath ?? DEFAULT_EXEC_PATH;
  }

  // --- internals shared with HostProcess ---

  /**
   * @internal Reads the fallback tables of the guest ({ "guest": [pattern] }: the image's /etc/webpod/host-exec.json and
   * the learned $HOME/.cache/webpod/host-exec-fallback.json), which host processes apply to the node processes they
   * start, as the shim does to the guest's (the project's table, in the workspace, they read themselves).
   */
  async _reloadTables(): Promise<void> {
    const home = this.#o.env?.HOME ?? DEFAULT_ENV.HOME;
    const learned = `${home}/.cache/webpod/host-exec-fallback.json`;
    const files = ["/etc/webpod/host-exec.json", learned];
    const all = new Set<string>();
    for (const f of files) {
      try {
        const t = JSON.parse(await this.#backend.fs.readFile(f, "utf8")) as { guest?: unknown };
        // (the learned table's corepack does not count: a pod may have learned it before)
        if (Array.isArray(t.guest)) for (const g of t.guest) if (typeof g === "string" && !(f === learned && NOT_LEARNED.has(g))) all.add(g);
      } catch {
        // no table there
      }
    }
    this.#guestTable = [...all];
  }

  /** @internal */
  _guestTable(): string[] {
    return this.#guestTable;
  }

  /**
   * The pod's CA files from the guest: its file, the system bundle and the hash
   * directory the agent's profile names, and OpenSSL's default file (/etc/ssl/cert.pem: Alpine's link to the bundle),
   * for host processes' read-only tree at the same paths (start's rootFiles: a WASIX program's TLS, curl's, CPython's,
   * trusts what the guest's does), on one SharedArrayBuffer. Its variables too, for host
   * processes without them (a pod.spawn's; the shim's have the guest's). Nothing while there is no CA in the guest.
   */
  async #loadCa(): Promise<void> {
    const fs = this.#backend.fs;
    let profile: string;
    try {
      profile = await fs.readFile(CA_PROFILE, "utf8");
    } catch {
      return;
    }
    const env: Record<string, string> = {};
    for (const line of profile.split("\n")) {
      const m = /^export ([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim());
      if (m) env[m[1]] = m[2];
    }
    const paths = new Set([POD_CA_FILE, ...[env.SSL_CERT_FILE, env.CURL_CA_BUNDLE].filter((p): p is string => !!p && p.startsWith("/"))]);
    // The same profile and the same bundle (the hash directory's fingerprint of it, ca.rs's .source) as last time: the
    // same files (no 140 reads of the hash directory again).
    const indexed = env.SSL_CERT_DIR === CA_HASH_DIR;
    const source = indexed ? await fs.readFile(`${CA_HASH_DIR}/.source`, "utf8").catch(() => "") : "";
    const key = profile + "\0" + source;
    if (this.#ca?.key === key && source) return;
    if (indexed) {
      for (const e of await fs.readdir(CA_HASH_DIR).catch(() => [])) if (e.type === "file" && !e.name.startsWith(".")) paths.add(`${CA_HASH_DIR}/${e.name}`);
    }
    // OpenSSL's default file as the guest has it: a link (and the file it leads to), or a file
    const links: { path: string; mode: number; data: Uint8Array }[] = [];
    const st = await fs.lstat(OPENSSL_CA_FILE).catch(() => null);
    if (st?.type === "symlink") {
      const target = await fs.readlink(OPENSSL_CA_FILE).catch(() => "");
      if (target) {
        links.push({ path: OPENSSL_CA_FILE, mode: 0o120777, data: new TextEncoder().encode(target) });
        const out: string[] = [];
        for (const c of (target.startsWith("/") ? target : `/etc/ssl/${target}`).split("/")) if (c === "..") out.pop(); else if (c && c !== ".") out.push(c);
        paths.add(`/${out.join("/")}`);
      }
    } else if (st?.type === "file") paths.add(OPENSSL_CA_FILE);
    const read = await Promise.all([...paths].map((path) => fs.readFile(path).then((data) => ({ path, mode: 0o100644, data }), () => null)));
    const got = [...read.filter((f) => f !== null), ...links];
    if (!got.some((f) => f.path === POD_CA_FILE)) return;
    const sab = new SharedArrayBuffer(got.reduce((n, f) => n + f.data.length, 0));
    let at = 0;
    const files = got.map((f) => {
      const data = new Uint8Array(sab, at, f.data.length);
      data.set(f.data);
      at += f.data.length;
      return { path: f.path, mode: f.mode, data };
    });
    this.#ca = { files, env, key };
  }

  /**
   * @internal What a start to `w` carries besides its process: rootFiles (the pod's CA), when there are some; the wasm
   * Modules compiled since it booted (wasmModules), which a Worker of the pool booted ahead has not got.
   */
  _startFields(w: HostWorker): { rootFiles?: RootFile[]; wasmModules?: Record<string, WebAssembly.Module>; trees?: WireTree[]; libChunks?: Record<string, SharedArrayBuffer> } {
    const fresh = Object.keys(this.#wasmModules).filter((k) => !w.modules?.has(k));
    for (const k of fresh) (w.modules ??= new Set()).add(k);
    // (and node-lib.json's chunks fetched since: a node Worker's)
    const chunks = w.libChunks ? Object.keys(this.#libChunks).filter((k) => !w.libChunks!.has(k)) : [];
    for (const k of chunks) w.libChunks!.add(k);
    // The trees added since it booted (a pool's Worker).
    const trees = [...(this.#baseLoaded ?? []), ...this.#added.map((a) => a.buf)];
    const more = trees.slice(w.trees ?? trees.length);
    w.trees = trees.length;
    return { ...(this.#ca ? { rootFiles: this.#ca.files } : {}), ...(fresh.length ? { wasmModules: Object.fromEntries(fresh.map((k) => [k, this.#wasmModules[k]])) } : {}), ...(more.length ? { trees: more.map((t) => this.#wireTree(t)) } : {}), ...(chunks.length ? { libChunks: Object.fromEntries(chunks.map((k) => [k, this.#libChunks[k]])) } : {}) };
  }

  /** @internal The pod's CA variables, for a host process's environment (its own win). */
  _caEnv(): Record<string, string> {
    return this.#ca?.env ?? {};
  }

  /** @internal */
  _emit<E extends HostExecEvent>(event: E, e: HostExecEvents[E]): void {
    this.#listeners.emit(event, e);
  }

  /** @internal */
  _backend(): PodBackend {
    return this.#backend;
  }

  /** @internal */
  _options(): HostExecOptions {
    return this.#o;
  }

  /** @internal The next pid (the Workers take theirs from the same counter). */
  _pid(): number {
    return Atomics.add(new Int32Array(this.#pids!), 0, 1);
  }

  /** @internal Waits for a process slot (`maxProcesses`); `force` takes one anyway (spawnSync: the parent is blocked). */
  _acquire(force = false): Promise<void> {
    if (this.#disposed) return Promise.reject(new WebPodError("DISPOSED", "pod has been disposed"));
    if (force || this.#live < this.#max) {
      this.#live++;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      // (a wait of more than SLOT_WARN_MS says why, once while processes wait: nothing else shows it)
      const warn = setTimeout(() => {
        if (this.#slotWarned) return;
        this.#slotWarned = true;
        this.#log("warn", `host-exec: a process waits for a slot: all ${this.#max} (hostExec.maxProcesses) are taken; it starts once a process ends`);
      }, SLOT_WARN_MS);
      this.#queue.push(() => {
        clearTimeout(warn);
        if (!this.#queue.length) this.#slotWarned = false;
        if (this.#disposed) return reject(new WebPodError("DISPOSED", "pod has been disposed"));
        this.#live++;
        resolve();
      });
    });
  }

  /** @internal */
  _release(): void {
    this.#live--;
    if (this.#live < this.#max) this.#queue.shift()?.();
  }

  /** @internal The identity of pooled Workers' sessions. */
  _identity(): HostIdentity {
    return { uid: this.#o.uid ?? 0, gid: this.#o.gid ?? 0 };
  }

  /** @internal Whether processes start on the host now (enabled, not disposed). */
  _on(): boolean {
    return this.#enabled && !this.#disposed;
  }

  /** @internal Where the other shares are mounted in host processes (and in the guest). */
  _sharePrefixes(): string[] {
    return (this.#sessions?.shares ?? []).map((s) => s.prefix);
  }

  /** @internal */
  _execPath(): string {
    return this.#execPath;
  }

  /** @internal The read-only trees, in their order (a later one's entries over an earlier one's). */
  _trees(): Promise<SharedArrayBuffer[]> {
    return this.#loadTrees();
  }

  /** @internal */
  _log(level: string, text: string): void {
    this.#log(level, text);
  }

  /**
   * @internal A booted Worker: from the pool, else a new one; one of its own for another identity than the pool's
   * (supplementary groups count, except for root, whom the FS Worker does not check).
   */
  async _worker(identity?: HostIdentity): Promise<HostWorker> {
    const own = this._identity();
    const same = (i: HostIdentity) => i.uid === own.uid && i.gid === own.gid && (i.uid === 0 || (i.groups ?? []).every((g) => g === i.gid));
    if (identity && !same(identity)) return this.#boot(identity);
    // A few from the pool, then a new one whose failure is the caller's: when every boot fails (the FS Worker cannot
    // open a session), taking the next pooled one and refilling would go on for ever and freeze the page.
    // A miss right after another take (not the first process, whose Worker may still boot with the pod) is a burst.
    const now = Date.now();
    const soon = now - this.#lastTake < (this.#o.poolBurstMs ?? POOL_BURST_MS);
    this.#lastTake = now;
    if (soon && (!this.#warm.length || !this.#ready.has(this.#warm[0]))) this.#burst();
    for (let tries = 0; tries < 3 && this.#warm.length > 0; tries++) {
      const p = this.#warm.shift()!;
      this.#fill();
      try {
        const w = await p;
        if (!w.dead) return w; // its session failed while it waited
      } catch (e) {
        this.#log("warn", `host-exec: pooled Worker failed: ${(e as Error).message}`);
      }
    }
    return this.#boot();
  }

  /** @internal */
  _register(e: Entry): void {
    // (a child is in its parent's process group and session, unless detached: a group of its own; or in the group its
    // spawn's pgroup names, one of its own for 0 or one not in its session)
    if (e.pgid === undefined) {
      const parent = this.#table.get(e.ppid);
      if (parent?.pgid !== undefined) {
        e.sid = parent.sid;
        const g = e.pgroup;
        e.pgid = e.detached || g === 0 ? e.pid : g === undefined ? parent.pgid : this.#groupOf(g, e.sid) ? g : e.pid;
      }
    } else e.sid ??= e.pid;
    this.#table.set(e.pid, e);
  }

  /** Whether process group g is one of session sid's (its leader may be starting still: a pipeline's next stage joins it). */
  #groupOf(g: number, sid: number | undefined): boolean {
    if (this.#starting.has(g)) return true;
    for (const x of this.#table.values()) if (x.pgid === g && x.sid === sid) return true;
    return false;
  }

  /** @internal A terminal's foreground process group (tcgetpgrp): the one set for its session, while it has a process; else its own process's. */
  _foreground(sid: number): number {
    const g = this.#foreground.get(sid);
    if (g !== undefined && this.#groupOf(g, sid)) return g;
    this.#foreground.delete(sid);
    return sid;
  }

  /** tcsetpgrp of a process on a host terminal (tty-fg): a group of its session; 0, its own group. */
  #setForeground(pid: number | undefined, pgid: number): void {
    const e = pid === undefined ? undefined : this.#table.get(pid);
    if (e?.sid === undefined || e.pgid === undefined) return;
    const g = pgid > 0 ? pgid : e.pgid;
    if (g === e.sid) this.#foreground.delete(e.sid);
    else if (this.#groupOf(g, e.sid)) this.#foreground.set(e.sid, g);
  }

  /**
   * A process group is orphaned when none of its processes has a parent in another group of its session: a stop of its
   * terminal's (SIGTSTP, SIGTTIN, SIGTTOU) does not stop it, as POSIX has it (a terminal's own process: nobody would
   * continue it).
   */
  #orphaned(pgid: number | undefined): boolean {
    if (pgid === undefined) return true;
    for (const e of this.#table.values()) {
      if (e.pgid !== pgid) continue;
      const p = this.#table.get(e.ppid);
      if (p && p.pgid !== undefined && p.pgid !== pgid && p.sid === e.sid) return false;
    }
    return true;
  }

  /**
   * A signal to a process of the table, as the kernel gives it: SIGCONT continues a stopped one (then its handler, if any);
   * SIGSTOP stops it, as do SIGTSTP, SIGTTIN and SIGTTOU without a handler unless its group is orphaned; another to its
   * handler where it has one. "default": none of these, its default action is the caller's (the end, for most).
   */
  #deliver(e: Entry, signum: number): "taken" | "default" {
    if (signum === SIGCONT) {
      if (e.stopped) {
        e.stopped = false;
        e.cont?.();
        if (e.owner && !e.owner.dead) e.owner.w.postMessage({ type: "child-cont", pid: e.pid });
      }
      e.signal?.(signum);
      return "taken";
    }
    if (STOPPING.has(signum)) {
      if (signum !== SIGSTOP && e.signal?.(signum)) return "taken";
      if (!e.stop || e.stopped || (signum !== SIGSTOP && this.#orphaned(e.pgid))) return "taken";
      e.stopped = true;
      e.stop();
      if (e.owner && !e.owner.dead) e.owner.w.postMessage({ type: "child-stop", pid: e.pid, signal: SIGNAL_NAMES.get(signum) ?? "SIGSTOP" });
      return "taken";
    }
    return e.signal?.(signum) ? "taken" : "default";
  }

  /**
   * @internal A signal to every process of a host terminal's process group (^C, ^\, ^Z, a resize, a kill of -pgid): as
   * #deliver gives it, else its default action: the end, but for the signals whose default does nothing (SIGWINCH,
   * SIGCHLD, SIGURG). Whether the group had a process.
   */
  _signalGroup(pgid: number, signum: number): boolean {
    const name = SIGNAL_NAMES.get(signum);
    let found = false;
    for (const e of [...this.#table.values()]) {
      if (e.pgid !== pgid || !this.#table.has(e.pid)) continue;
      found = true;
      if (this.#deliver(e, signum) === "taken") continue;
      if (NO_DEFAULT_END.has(signum) || !name) continue;
      e.kill(name);
      // (its parent sees it end by the signal, as #killPid tells it)
      if (e.owner && !e.owner.dead) e.owner.w.postMessage({ type: "child-exit", pid: e.pid, signal: name });
    }
    return found;
  }

  /** @internal */
  _unregister(pid: number): void {
    this.#table.delete(pid);
    // (what it did may be a wpm install: its launchers)
    if (this.#tools) void this._indexTools();
  }

  /**
   * @internal Once the tool index read since the last process ended is in (a second at most): a top-level process's exit
   * waits for it, so that a spawn after a wpm install that exited finds its launchers.
   */
  _toolsRead(): Promise<void> {
    const reading = this.#indexing;
    return reading ? Promise.race([reading, new Promise<void>((r) => setTimeout(r, 1000))]) : Promise.resolve();
  }

  /**
   * @internal Kills the processes below `pid` (its own exit or kill ends the tree, as a process group). A detached child
   * (and what is below it) goes on, adopted as by init (ppid 1): it ends by itself, by a kill or with the pod. One that
   * ended already (its parent had not reaped it yet) is reaped now, as init would.
   */
  _killChildren(pid: number, signal: Signal): void {
    for (const e of [...this.#table.values()]) {
      if (e.ppid !== pid) continue;
      if (e.detached && !e.exited) {
        e.ppid = 1;
        // Nobody takes its output any more (its owner's port is gone): its writes do not wait for it.
        outUntaken(e.outCredit);
        e.untaken?.();
        continue;
      }
      this._killChildren(e.pid, signal);
      e.kill(signal);
    }
  }

  /**
   * @internal A debugging aid: asks every host Worker what its memory is (host-exec's src/mem-report.js: its JS
   * heap where the engine tells it, its WebAssembly.Memory objects) and sums the answers. A Worker that does not answer
   * within timeoutMs (default 1 s) is listed with its last answer, as stuck.
   */
  async _memReport(options: { timeoutMs?: number } = {}): Promise<HostMemReport> {
    const timeoutMs = options.timeoutMs ?? 1000, id = ++this.#memIds, at = Date.now();
    // (the page's SharedArrayBuffers for it: its spawnSync / listen answers, its 9P sessions' rings)
    const buffers = (rec: HostWorker) => ({ ctl: rec.ctl.byteLength, sessions: [rec.session, ...rec.shares].reduce((n, s) => n + s.memory.byteLength, 0) });
    const workers = await Promise.all(
      [...this.#workers].filter((w) => !w.dead).map(
        (rec) =>
          new Promise<HostMemReport["workers"][number]>((resolve) => {
            const mem = (rec.mem ??= { last: null, waiting: new Map() });
            const timer = setTimeout(() => {
              mem.waiting.delete(id);
              resolve({ ...(mem.last ? { ...mem.last.report, lastAt: mem.last.at } : { ...(rec.pid !== undefined ? { pid: rec.pid } : {}), uptimeMs: 0, heap: null, memories: [], webWorkers: 0 }), buffers: buffers(rec), stuck: true });
            }, timeoutMs);
            mem.waiting.set(id, (report) => {
              clearTimeout(timer);
              resolve({ ...report, buffers: buffers(rec) });
            });
            try {
              rec.w.postMessage({ type: "mem", id });
            } catch {
              // a Worker that cannot take it: it times out
            }
          }),
      ),
    );
    const sum = (): HostMemSum => ({ count: 0, bytes: 0, maximum: 0 });
    const wasm = { ...sum(), shared: sum(), byLabel: {} as Record<string, HostMemSum> };
    let heapUsed: number | null = null;
    for (const w of workers) {
      if (w.heap) heapUsed = (heapUsed ?? 0) + w.heap.used;
      for (const m of w.memories) {
        if (m.origin === "import") continue;
        for (const s of [wasm, ...(m.shared ? [wasm.shared] : []), (wasm.byLabel[m.label ?? "?"] ??= sum())]) {
          s.count++;
          s.bytes += m.bytes;
          s.maximum += m.maximum ?? m.bytes;
        }
      }
    }
    const pm = (globalThis.performance as { memory?: { usedJSHeapSize: number; totalJSHeapSize: number; jsHeapSizeLimit: number } } | undefined)?.memory;
    return {
      at,
      page: { heap: pm ? { used: pm.usedJSHeapSize, total: pm.totalJSHeapSize, limit: pm.jsHeapSizeLimit } : null },
      workers,
      totals: { workers: workers.length, stuck: workers.filter((w) => w.stuck).length, heapUsed, buffers: workers.reduce((n, w) => n + w.buffers.ctl + w.buffers.sessions, 0), wasm },
    };
  }

  /** @internal Terminates a Worker and ends its session. */
  _retire(w: HostWorker): void {
    this.#retire(w);
  }

  #retire(w: HostWorker): void {
    if (w.dead) return;
    w.dead = true;
    w.abort?.();
    this.#workers.delete(w);
    if (w.stop) {
      Atomics.store(w.stop, 0, 1);
      Atomics.notify(w.stop, 0);
    }
    w.w.terminate();
    w.session.close();
    for (const s of w.shares) s.close();
    if (w.netId) {
      // Its listens end now, as a process's death closes its sockets: the port is free for the next process (nodemon's
      // restart), where the net Worker would keep them for its second's grace (closeHostSocketSoon) without the
      // process's bye, which a killed Worker never sends. Its connections get that second for what it sent last.
      for (const l of w.listens?.values() ?? []) this.#backend.hostNet?.unlisten?.(l.inspector?.netId ?? w.netId, l.port);
      this.#backend.hostNet?.close(w.netId);
    }
    for (const l of w.listens?.values() ?? []) {
      if (!l.inspector) continue;
      this.#backend.hostNet?.close(l.inspector.netId);
      l.inspector.io.terminate();
    }
    for (const l of w.listens?.values() ?? []) {
      if (l.guest !== null) this.#backend.hostListen?.unlisten(l.guest);
      this.#listenChange("close", w, l);
    }
    w.listens?.clear();
    this.#unixGone(w);
    for (const e of [...this.#fifoEnds.values()]) if (e.rec === w) this.#fifoClose(e.id);
    this.#udp.gone(w);
    for (const t of w.threads?.values() ?? []) this.#retire(t);
    w.threads?.clear();
    if (w.root && w.root.tids?.get(w.tid!) === w) w.root.tids.delete(w.tid!);
    this.#unreserve(w);
    w.onRetire?.();
  }

  // ---- memory: processes that declare theirs share memoryBudgetMB ----
  // A small one (SPARE_MB at most) that the budget has no room for starts in memoryReserveMB if that has room (
  // psql waited for good next to postgres, which holds more than a phone's budget alone).
  #reserve(rec: HostWorker, asked: number, what: string): void {
    if (rec.dead) return;
    const mb = Math.max(0, Math.ceil(Number(asked) || 0));
    this.#unreserve(rec, false);
    const grant = (spare: boolean) => {
      const over = !spare && this.#memUsed + mb > this.#memBudget;
      if (over) this.#log("warn", `host-exec: ${what} takes ${mb} MB, more than hostExec.memoryBudgetMB (${this.#memBudget}) leaves; nothing else holds any`);
      rec.memoryMB = mb;
      if (spare) {
        this.#spareUsed += mb;
        this.#spareHeld.add(rec);
      } else {
        this.#memUsed += mb;
        this.#memHeld.add(rec);
      }
      writeCtl(rec.ctl, over ? { granted: true, over: true } : { granted: true });
    };
    const fits = () => this.#memUsed + mb <= this.#memBudget || this.#memHeld.size === 0;
    const fitsSpare = () => mb <= SPARE_MB && this.#spareUsed + mb <= this.#memSpare;
    if (!this.#memQueue.length && fits()) return grant(false);
    if (fitsSpare()) return grant(true);
    const wait = this.#o.memoryWaitMs ?? 120_000;
    const timer = setTimeout(() => {
      const i = this.#memQueue.findIndex((q) => q.rec === rec);
      if (i < 0) return;
      this.#memQueue.splice(i, 1);
      const spare = mb <= SPARE_MB && this.#memSpare > 0 ? `, and the ${this.#memSpare} MB kept for small ones (hostExec.memoryReserveMB): ${this.#spareUsed} MB by ${this.#spareHeld.size}` : "";
      writeCtl(rec.ctl, { error: `${what} needs ${mb} MB of host memory, and host processes' ${this.#memBudget} MB (hostExec.memoryBudgetMB) were taken for ${Math.round(wait / 1000)} s: ${this.#memUsed} MB by ${this.#memHeld.size} other process${this.#memHeld.size === 1 ? "" : "es"}${spare}` });
      this.#pumpMemory();
    }, wait);
    this.#memQueue.push({ rec, fits, fitsSpare, grant, timer });
  }

  #unreserve(w: HostWorker, pump = true): void {
    const i = this.#memQueue.findIndex((q) => q.rec === w);
    if (i >= 0) clearTimeout(this.#memQueue.splice(i, 1)[0].timer);
    if (this.#memHeld.delete(w)) this.#memUsed -= w.memoryMB ?? 0;
    if (this.#spareHeld.delete(w)) this.#spareUsed -= w.memoryMB ?? 0;
    w.memoryMB = 0;
    if (pump) this.#pumpMemory();
  }

  #pumpMemory(): void {
    // The budget's waiting reserves first come first served, then small ones further back into memoryReserveMB.
    while (this.#memQueue.length && this.#memQueue[0].fits()) {
      const q = this.#memQueue.shift()!;
      clearTimeout(q.timer);
      q.grant(false);
    }
    for (const q of [...this.#memQueue]) {
      if (!q.fitsSpare()) continue;
      this.#memQueue.splice(this.#memQueue.indexOf(q), 1);
      clearTimeout(q.timer);
      q.grant(true);
    }
  }

  #fill(): void {
    while (this.#enabled && !this.#disposed && this.#warm.length < this.#poolTarget) {
      const p = this.#boot();
      p.then(() => this.#ready.add(p), () => {});
      this.#warm.push(p);
    }
  }

  /** The wasi pools (wasiPool), those of a kind taken once, as far as the memory budget leaves room for idle Workers. */
  #fillWasi(): void {
    const target = this.#o.wasiPool ?? ((this.#o.pool ?? 1) === 0 ? 0 : constrainedDevice() ? 1 : 2);
    const room = () => this.#memBudget - this.#memUsed >= IDLE_WASI_MB * (this.#wasiWarm.length + this.#threadWarm.length + 1);
    for (const [used, warm, net] of [[this.#wasiUsed, this.#wasiWarm, true], [this.#threadUsed, this.#threadWarm, false]] as const) {
      while (used && this.#enabled && !this.#disposed && warm.length < target && room()) {
        const p = this.#boot(this._identity(), undefined, true, net);
        p.catch(() => {});
        warm.push(p);
      }
    }
  }

  /** @internal Whether `path` is a wpm launcher of the tool index (in a directory of PATH in the workspace or a share). */
  _isLauncher(path: string): boolean {
    const at = path.lastIndexOf("/");
    return this.#tools?.launchers[path.slice(0, at) || "/"]?.includes(path.slice(at + 1)) ?? false;
  }

  /**
   * @internal A booted wasi Worker for a wasm program (`net`: a process, with its sockets) or a WASIX program's wasm thread
   * (without): from its wasi pool, else a new one (another identity's too); the pool is filled again after.
   */
  async _wasiWorker(net = true, identity?: HostIdentity): Promise<HostWorker> {
    const own = this._identity();
    if (identity && (identity.uid !== own.uid || identity.gid !== own.gid || (identity.groups ?? []).some((g) => g !== identity.gid))) return this.#boot(identity, undefined, true, net);
    const warm = net ? this.#wasiWarm : this.#threadWarm;
    if (net) this.#wasiUsed = true;
    else this.#threadUsed = true;
    for (let tries = 0; tries < 3 && warm.length > 0; tries++) {
      const p = warm.shift()!;
      this.#fillWasi();
      try {
        const w = await p;
        if (!w.dead) return w;
      } catch (e) {
        this.#log("warn", `host-exec: pooled wasi Worker failed: ${(e as Error).message}`);
      }
    }
    const w = await this.#boot(own, undefined, true, net);
    this.#fillWasi();
    return w;
  }

  /**
   * A take found no booted Worker: processes start faster than one boots (npm scripts, test workers). The pool keeps
   * poolBurst for POOL_BURST_MS after the last miss, as far as the memory budget leaves room for idle Workers.
   */
  #burst(): void {
    const pool = this.#o.pool ?? 1;
    const burst = this.#o.poolBurst ?? (pool === 0 ? 0 : constrainedDevice() ? 2 : 3);
    const room = Math.floor((this.#memBudget - this.#memUsed) / IDLE_WORKER_MB);
    const target = Math.max(pool, Math.min(burst, room, this.#max - 1));
    if (target <= pool || this.#disposed) return;
    this.#poolTarget = target;
    if (this.#burstTimer) clearTimeout(this.#burstTimer);
    this.#burstTimer = setTimeout(() => {
      this.#burstTimer = null;
      this.#poolTarget = pool;
      // The idle Workers past the pool end now (booting ones once booted).
      for (const p of this.#warm.splice(pool)) void p.then((w) => this.#retire(w), () => {});
    }, this.#o.poolBurstMs ?? POOL_BURST_MS);
  }

  /**
   * A booted Worker: a host node one, else (wasi) one of host-exec's wasi-worker.js next to it, for a wasm child:
   * the same sessions and tree, no node lib, net or pool.
   */
  async #boot(identity = this._identity(), thread?: { tid: number; name: string }, wasi = false, net = !wasi): Promise<HostWorker> {
    if (this.#incompatibleReason) throw new WebPodError("UNSUPPORTED", this.#incompatibleReason);
    const sessions = this.#sessions!;
    const client = `h${++this.#clients}`;
    const opened = [sessions.open(client, identity), ...(sessions.shares ?? []).map((s) => s.open(client, identity))];
    let all: HostSession[];
    let trees: SharedArrayBuffer[];
    let sources: SharedArrayBuffer | undefined;
    try {
      [all, trees, sources] = await Promise.all([Promise.all(opened), this.#loadTrees(), wasi ? undefined : this.#loadSources()]);
    } catch (e) {
      for (const p of opened) void p.then((s) => s.close(), () => {});
      throw e;
    }
    const [session, ...shareSessions] = all;
    if (this.#disposed) {
      for (const s of all) s.close();
      throw new WebPodError("DISPOSED", "pod has been disposed");
    }
    const url = wasi ? wasiWorkerUrl(this.#o.workerUrl!) : this.#o.workerUrl!;
    const w = (this.#o.createWorker ?? ((u) => new Worker(u) as unknown as HostWorkerLike))(url);
    // (a wasi Worker's ctl answers a reserve only: its error says why, in a few hundred bytes)
    const rec: HostWorker = { w, session, shares: shareSessions, identity, ctl: newCtl(SYNC_HEADER + (wasi ? 4096 : (this.#o.syncBufferBytes ?? 16 << 20))), dead: false, trees: trees.length };
    if (wasi) rec.stop = new Int32Array(new SharedArrayBuffer(4));
    // (the Modules its boot hands over: a start gives it the ones compiled after, _startFields; node-lib.json's chunks too)
    rec.modules = new Set(Object.keys(this.#wasmModules));
    const libChunks = wasi ? {} : { ...this.#libChunks };
    if (!wasi) rec.libChunks = new Set(Object.keys(libChunks));
    // One of its 9P sessions failed in the FS Worker: the process ends (exit 70), the Worker is retired.
    for (const s of all)
      s.onerror = (message) => {
        this.#log("warn", `host-exec: session ${s.client} failed: ${message}`);
        if (rec.report) rec.report({ type: "error", message: `its file system session failed: ${message}` });
        else this.#retire(rec);
      };
    this.#workers.add(rec);
    const booted = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no reply to boot")), BOOT_TIMEOUT_MS);
      const settle = () => {
        clearTimeout(timer);
        rec.report = rec.abort = undefined;
      };
      rec.abort = () => {
        settle();
        reject(new Error("terminated while booting"));
      };
      rec.report = (m) => {
        if (m.type === "booted") {
          settle();
          const wrong = versionMismatch("host-exec", m.version, m.protocol);
          if (!wrong) return resolve();
          this.#incompatible(`${wrong}: serve host-exec of the same release (hostExec.workerUrl ${url})`);
          reject(new WebPodError("UNSUPPORTED", this.#incompatibleReason!));
        } else if (m.type === "error") {
          settle();
          // (one of another protocol refuses the boot)
          if (/speaks protocol \d+, got \d+/.test(m.message)) this.#incompatible(`${m.message}: not the SDK's ${VERSION}, serve host-exec of the same release (hostExec.workerUrl ${url})`);
          reject(new Error(m.message));
        }
      };
    });
    w.onmessage = ({ data }) => this.#onWorker(rec, data as WorkerToPage);
    w.onerror = (e) => rec.report?.({ type: "error", message: e.message ?? "worker error" });
    const mount = (prefix: string, s: HostSession) => {
      const { memory, req, rep, gen, eventSeq, quiet, prof, append } = s;
      return { prefix, session: { memory, req, rep, ...(gen !== undefined ? { gen } : {}), ...(eventSeq !== undefined ? { eventSeq } : {}), ...(quiet !== undefined ? { quiet } : {}), ...(prof !== undefined ? { prof } : {}), ...(append ? { append } : {}) }, ...(s.events ? { events: s.events } : {}) };
    };
    let netPort: MessagePort | undefined;
    if (this.#backend.hostNet && net) {
      const ch = new MessageChannel();
      this.#backend.hostNet.open(client, ch.port1);
      rec.netId = client;
      netPort = ch.port2;
    }
    w.postMessage(
      {
        type: "boot",
        protocol: PROTOCOL,
        sdk: VERSION,
        mounts: [mount(sessions.workspace, session), ...shareSessions.map((s, i) => mount(sessions.shares![i].prefix, s))],
      wasmModules: { ...this.#wasmModules },
        ctl: rec.ctl,
        pids: this.#pids,
        ...(this.#fifoPool ? { fifos: { sab: this.#fifoPool, slot: FIFO_SLOT } } : {}),
        cpus: this.#cpus,
        // It answers reserve, and proc.
        memory: true,
        proc: true,
        boot: this.#bootAt,
        ...(this.#backend.hostNet?.guestInterface ? { ifaces: [this.#backend.hostNet.guestInterface()] } : {}),
        // npm's tree, and the trees over it (more of hostExec.tree's, addTree's)
        ...(trees.length ? { tree: this.#wireTree(trees[0]!) } : {}),
        ...(trees.length > 1 ? { trees: trees.slice(1).map((t) => this.#wireTree(t)) } : {}),
        ...(sources ? { sources } : {}),
        ...(Object.keys(libChunks).length ? { libChunks } : {}),
        ...(netPort ? { net: netPort } : {}),
        // msize: what the sessions' rings take (a ring's largest message is half of it, less 4: 1 MiB rings)
        options: { ...this.#o.workerOptions, msize: Math.min(Number(this.#o.workerOptions?.msize ?? DEFAULT_MSIZE), ...[session, ...shareSessions].map((s) => ringMessageMax(s.memory, s.req))) },
        ...(thread ? { thread } : {}),
        ...(wasi ? {} : { wasi: true }),
        ...(this._noGuest() ? { guest: false } : {}),
        ...(rec.stop ? { stop: rec.stop.buffer as SharedArrayBuffer } : {}),
      },
      [...(netPort ? [netPort] : []), ...all.flatMap((s) => (s.events ? [s.events] : []))],
    );
    try {
      await booted;
    } catch (e) {
      this.#retire(rec);
      throw new WebPodError("ENGINE_UNAVAILABLE", `host-exec Worker ${url}: ${(e as Error).message}`);
    }
    if (this.#shim) this.#setHostOk(true);
    this.#fetchChunksAhead();
    return rec;
  }

  /**
   * host-node.js's chunks (HOST_CHUNKS), fetched once the first Worker has booted and the page is idle, so a process
   * that first needs one later (offline too) has it from the page: what host-node.js carried before. Not on
   * constrained devices: there each is fetched when a process first asks for it.
   */
  #fetchChunksAhead(): void {
    if (this.#chunksAhead || constrainedDevice()) return;
    this.#chunksAhead = true;
    this.#chunksTimer = setTimeout(() => {
      this.#chunksTimer = null;
      const fetchAll = () => {
        if (this.#disposed) return;
        for (const name of HOST_CHUNKS) this.#asset(name, "low").catch(() => {});
        for (const name of this.#libChunkFiles) this.#libChunk(name, "low").catch(() => {});
      };
      const g = globalThis as { requestIdleCallback?: (f: () => void, o?: { timeout: number }) => void };
      if (g.requestIdleCallback) g.requestIdleCallback(fetchAll, { timeout: 10_000 });
      else fetchAll();
    }, this.#o.chunksAheadMs ?? CHUNKS_AHEAD_MS);
  }

  /**
   * A node Worker's own files (host-exec's dist/boot-files.json: worker.js and what it loads as it starts), fetched once
   * at high priority while the guest boots, for the HTTP cache. The browser loads a Worker's scripts at low priority:
   * behind the guest's downloads that began first (the engine, the boot snapshot, at low priority too), which the first
   * Workers waited for (10 Mbit/s: the first host process 40 s after the boot, and a Worker's boot timed out). A
   * host-exec without the list (older) is not fetched ahead.
   */
  #prefetchBootFiles(): void {
    if (this.#bootFilesFetched || !this.#o.workerUrl) return;
    this.#bootFilesFetched = true;
    const get = (url: string) => fetch(url, { priority: "high" });
    void (async () => {
      const base = new URL(this.#o.workerUrl!, globalThis.location?.href);
      const dir = new URL(".", base).href;
      const r = await get(new URL("boot-files.json", base).href);
      const files: unknown = r.ok ? await r.json() : [];
      for (const f of Array.isArray(files) ? files : []) {
        const url = typeof f === "string" ? new URL(f, base).href : "";
        if (url.startsWith(dir)) get(url).then((x) => x.arrayBuffer(), () => {}).catch(() => {});
      }
    })().catch(() => {});
  }

  /** An asset file next to the Worker: only HOST_ASSETS' names, never a URL of the process's. */
  #asset(name: string, priority: RequestPriority = "high"): Promise<Uint8Array> {
    if (!HOST_ASSETS.includes(name)) return Promise.reject(new Error("not an asset of host-exec's"));
    let p = this.#assets.get(name);
    if (!p) {
      p = (async () => {
        // Its URL in the error: a deployment that left the file out says which (the log's warning, the process's).
        const url = new URL(name, new URL(this.#o.workerUrl!, globalThis.location?.href)).href;
        let res: Response;
        try {
          res = await fetch(url, { priority });
        } catch (e) {
          throw new Error(`${url}: ${(e as Error).message}`);
        }
        if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
        return new Uint8Array(await res.arrayBuffer());
      })();
      // A failed request is tried again by the next process that asks.
      p.catch(() => this.#assets.delete(name));
      this.#assets.set(name, p);
    }
    return p;
  }

  /** A tree as a Worker gets it: its buffer, or a deferred one's with what its reads wait on (host-exec's ro-tree.js). */
  #wireTree(t: SharedArrayBuffer): WireTree {
    const d = this.#deferred.get(t);
    return d ? { buf: d.buf, id: d.id, state: d.state.buffer as SharedArrayBuffer, offsets: d.offsets } : t;
  }

  /** A deferred tree's parts, one after the other ("background"; those a process waits for first, want). */
  #fillTree(d: Deferred): void {
    if (d.fill !== "background") return;
    while (!this.#disposed && d.loading.size < DEFERRED_LOADS && d.next < d.parts.length) {
      const i = d.next++;
      if (Atomics.load(d.state, i) === PART_NOT_IN) this.#loadPart(d, i);
    }
  }

  /**
   * A process waits for a part of a deferred tree (tree-want): loaded if it is not in, or again if its load failed (a
   * second after that at the soonest: a read of it fails meanwhile).
   */
  #want(id: number, part: number): void {
    const d = this.#deferredById.get(id);
    if (!d || this.#disposed || !Number.isInteger(part) || part < 0 || part >= d.parts.length) return;
    const state = Atomics.load(d.state, part);
    if (state === PART_NOT_IN || (state === PART_FAILED && performance.now() - (d.failedAt.get(part) ?? 0) >= DEFERRED_RETRY_MS)) this.#loadPart(d, part);
  }

  #loadPart(d: Deferred, i: number): void {
    if (d.loading.has(i)) return;
    d.loading.add(i);
    // (a part tried again: its readers from now on wait for it)
    Atomics.store(d.state, i, PART_NOT_IN);
    const part = d.parts[i]!;
    const settle = (state: number) => {
      if (this.#disposed) return;
      Atomics.store(d.state, i, state);
      Atomics.notify(d.state, i);
    };
    const into = new Uint8Array(d.buf, part.offset, part.size);
    // One load of the part: its bytes, checked.
    const once = async (): Promise<Uint8Array> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer in ${DEFERRED_LOAD_TIMEOUT_MS / 1000} s`)), DEFERRED_LOAD_TIMEOUT_MS);
      });
      try {
        const bytes = await Promise.race([(async () => d.load(i))(), late]);
        const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
        if (u8.byteLength !== part.size) throw new Error(`${u8.byteLength} bytes, not ${part.size}`);
        // (its entries' headers and links' targets are in the buffer already, and Workers have read them)
        const bad = fixedMismatch(d.fixed, part.offset, part.size, into, u8);
        if (bad !== null) throw new Error(`its bytes at ${bad} are not the tree's entries' (a part of another tree?)`);
        return u8;
      } finally {
        clearTimeout(timer);
      }
    };
    // A load that fails (a file of a deployment not at the CDN's edge yet, a dropped connection) is tried again after
    // 1, 2 and 4 s, its readers waiting, before the part fails.
    void (async () => {
      for (let t = 0; ; t++) {
        try {
          return await once();
        } catch (e) {
          if (this.#disposed || t >= DEFERRED_LOAD_BACKOFF_MS.length) throw e;
          const ms = DEFERRED_LOAD_BACKOFF_MS[t]!;
          this.#log("info", `host-exec: a deferred tree's part ${i} could not be loaded (${(e as Error)?.message ?? String(e)}): tried again in ${ms / 1000} s`);
          await new Promise((r) => setTimeout(r, ms));
          if (this.#disposed) throw e;
        }
      }
    })()
      .then((u8) => {
        if (this.#disposed) return;
        into.set(u8);
        d.failedAt.delete(i);
        settle(PART_IN);
      })
      .catch((e) => {
        if (this.#disposed) return;
        this.#log("warn", `host-exec: a deferred tree's part ${i} could not be loaded (${(e as Error)?.message ?? String(e)}): reads of its files fail with EIO, and ask for it again; the guest gets the tree once all its parts are in`);
        d.failedAt.set(i, performance.now());
        settle(PART_FAILED);
      })
      .finally(() => {
        d.loading.delete(i);
        if (this.#disposed) return;
        if (!d.complete && d.parts.every((_, k) => Atomics.load(d.state, k) === PART_IN)) {
          d.complete = true;
          d.resolveDone();
        }
        this.#fillTree(d);
      });
  }

  /** Every tree, hostExec.tree's (loaded once, each on a SharedArrayBuffer: one copy for every Worker) and then addTree's. */
  async #loadTrees(): Promise<SharedArrayBuffer[]> {
    if (this.#disposed) throw new WebPodError("DISPOSED", "pod has been disposed");
    this.#baseTrees ??= this.#loadBaseTrees().then((b) => (this.#baseLoaded = b));
    const base = await this.#baseTrees;
    return [...base, ...this.#added.map((a) => a.buf)];
  }

  #loadBaseTrees(): Promise<SharedArrayBuffer[]> {
    // (a pod without a guest: the host shell's files and wpm first, under npm's tree)
    if (this._noGuest()) return Promise.all([this.#hostOnlyTree(), this.#loadNpmTrees()]).then(([own, npm]) => [own, ...npm]);
    return this.#loadNpmTrees();
  }

  /**
   * What a pod without a guest has instead of an image's files (docs/design/host-terminal.md, 4.4 and 5.1): /bin/sh, the
   * host shell's builtins as programs in /usr/bin (a script each that runs the builtin: a node program's spawn("cat")
   * finds one), and wpm at the images' path (its files from wpm-files.json next to the Worker; none without it).
   */
  async #hostOnlyTree(): Promise<SharedArrayBuffer> {
    const files: { path: string; mode: number; data: string }[] = [{ path: "/bin/sh", mode: 0o100755, data: "#!/bin/sh\n# webpod: the host shell\n" }];
    for (const name of BUILTIN_PROGRAMS) files.push({ path: `/usr/bin/${name}`, mode: 0o100755, data: `#!/bin/sh\n# webpod: the host shell's builtin\n${name} "$@"\n` });
    let wpm: Record<string, string> | null = null;
    try {
      const url = new URL("wpm-files.json", new URL(this.#o.workerUrl!, globalThis.location?.href)).href;
      const res = await fetch(url);
      if (res.ok) wpm = (await res.json()) as Record<string, string>;
      else this.#log("warn", `host-exec: no wpm (${url}: HTTP ${res.status}): tool packages need it`);
    } catch (e) {
      this.#log("warn", `host-exec: no wpm (${(e as Error).message}): tool packages need it`);
    }
    if (wpm) {
      const dir = "/usr/local/lib/node_modules/@webpodjs/wpm";
      for (const [f, text] of Object.entries(wpm)) files.push({ path: `${dir}/${f}`, mode: f.startsWith("bin/") ? 0o100755 : 0o100644, data: text });
      files.push({ path: "/usr/local/bin/wpm", mode: 0o120777, data: "../lib/node_modules/@webpodjs/wpm/bin/wpm.cjs" });
    }
    return treeOf(files);
  }

  #loadNpmTrees(): Promise<SharedArrayBuffer[]> {
    const t = this.#o.tree;
    if (t === undefined) {
      // The default: tree.bin next to the Worker, if there is one.
      let url: string;
      try {
        url = new URL("tree.bin", new URL(this.#o.workerUrl!, globalThis.location?.href)).href;
      } catch {
        return Promise.resolve([]);
      }
      return fetchShared(url, "tree", { gzip: true }).then(
        (b) => [b],
        (e) => {
          this.#log("warn", `host-exec: no npm tree (${(e as Error).message}): npm and npx need one on the host (hostExec.tree)`);
          return [];
        },
      );
    }
    return Promise.all((Array.isArray(t) ? t : [t]).map((x) => sharedTree(x, true)));
  }

  /** node-lib.json's URL: hostExec.sources, else next to the Worker (whose chunks are next to it). */
  #sourcesUrl(): string {
    const s = this.#o.sources;
    return typeof s === "string" ? new URL(s, globalThis.location?.href).href : new URL("node-lib.json", new URL(this.#o.workerUrl!, globalThis.location?.href)).href;
  }

  /**
   * node-lib.json once for every Worker of the page (indexed: indexSources); when the default one fails, each Worker
   * fetches its own.
   */
  #loadSources(): Promise<SharedArrayBuffer | undefined> {
    const s = this.#o.sources;
    if (s === false) return Promise.resolve(undefined);
    let url: string;
    try {
      url = this.#sourcesUrl();
    } catch {
      return Promise.resolve(undefined);
    }
    // Every pod of the page shares one copy.
    let p = SOURCES.get(url);
    if (!p) {
      p = fetchShared(url, "sources").then(async (json) => {
        const chunks = new Set<string>();
        return { sab: await indexSourcesInSteps(json, chunks), chunks: [...chunks] };
      });
      SOURCES.set(url, p);
      p.catch(() => SOURCES.delete(url));
    }
    const lib = p.then(({ sab, chunks }) => {
      this.#libChunkFiles = chunks;
      return sab;
    });
    if (s !== undefined) return lib;
    return lib.catch((e) => {
      this.#log("warn", `host-exec: ${(e as Error).message}; each Worker loads its own`);
      return undefined;
    });
  }

  /**
   * A chunk of node-lib.json (node-lib-<name>.json next to it), once for the page, indexed: a process compiles a module
   * of it (lib-chunk), or the page is idle (#fetchChunksAhead). Only such a name, never a URL of the process's.
   */
  #libChunk(name: string, priority: RequestPriority = "high"): Promise<SharedArrayBuffer> {
    if (!/^node-lib-[a-z0-9-]+\.json$/.test(name)) return Promise.reject(new Error(`${name}: not a chunk of node-lib.json`));
    let url: string;
    try {
      url = new URL(name, this.#sourcesUrl()).href;
    } catch (e) {
      return Promise.reject(e);
    }
    let p = LIB_CHUNKS.get(url);
    if (!p) {
      p = fetchShared(url, "sources", { priority }).then((json) => indexSourcesInSteps(json));
      LIB_CHUNKS.set(url, p);
      p.catch(() => LIB_CHUNKS.delete(url));
    }
    return p.then((sab) => (this.#libChunks[name] = sab));
  }

  #onWorker(rec: HostWorker, m: WorkerToPage): void {
    switch (m.type) {
      case "spawn":
        this.#starting.set(m.pid, rec);
        return void this.#child(m, m.port, rec)
          .catch((e) => this.#log("warn", `host-exec: spawn ${m.argv.join(" ")}: ${(e as Error).message}`))
          .finally(() => this.#starting.delete(m.pid));
      case "spawnSync":
        return this.#spawnSync(m, rec);
      case "reap":
      case "kill": {
        const e = this.#table.get(m.pid);
        // (its owner's kill of a stop or a continuation: the controller's, the child goes on)
        const n = m.type === "kill" ? (SIGNAL_NUMBERS[signalName(m.signal)] ?? 0) : 0;
        if (e && (n === SIGCONT || STOPPING.has(n))) this.#deliver(e, n);
        else if (e) e.kill(signalName(m.type === "kill" ? m.signal : "SIGKILL"));
        // A kill can overtake the child's start; a reap comes after its exit.
        else if (m.type === "kill") this.#gone.add(m.pid);
        return;
      }
      case "kill-pid":
        return void this.#killPid(m, rec).then((errno) => writeCtl(rec.ctl, { errno }));
      case "tty-fg":
        return this.#setForeground(rec.pid, m.pgid);
      case "tree-want":
        return this.#want(m.id, m.part);
      case "fifo-open":
        return void writeCtl(rec.ctl, this.#fifoOpen(rec, m));
      case "fifo-close":
        this.#fifoClose(m.id);
        return void writeCtl(rec.ctl, {});
      case "needs-guest":
        return this.#listeners.emit("needsguest", { pid: rec.pid ?? null, argv: m.argv, reason: m.reason });
      case "guest-which":
        if (this._noGuest()) return void writeCtl(rec.ctl, { found: false });
        return void this.#guestWhich(m.candidates).then((found) => writeCtl(rec.ctl, { found }));
      case "reserve":
        return this.#reserve(rec, m.mb, m.what ?? "a host process");
      case "proc-info":
        rec.proc = { ...rec.proc, ...(m.argv ? { argv: m.argv } : {}), ...(m.env ? { env: m.env } : {}), ...(m.cwd !== undefined ? { cwd: m.cwd } : {}), ...(m.start !== undefined ? { start: m.start } : {}) };
        return;
      case "proc":
        return void (writeCtl(rec.ctl, this.#procQuery(m)) || writeCtl(rec.ctl, {}));
      case "wasm-module":
        this.#wasmModules[m.key] = m.module;
        (rec.modules ??= new Set()).add(m.key);
        return;
      case "mem": {
        const mem = (rec.mem ??= { last: null, waiting: new Map() });
        mem.last = { at: Date.now(), report: m.report };
        mem.waiting.get(m.id)?.(m.report);
        mem.waiting.delete(m.id);
        return;
      }
      case "trace":
        // WEBPOD_HOST_DIAG's traces are for someone looking into a stuck process: shown as warnings.
        return this.#log(m.text.startsWith("diag ") ? "warn" : "debug", `host-exec [${m.pid}] ${m.text}`);
      case "listen":
        return void this.#listen(rec, m).then(
          (r) => writeCtl(rec.ctl, r),
          (e) => {
            this.#log("warn", `host-exec: listen ${m.address}:${m.port}: ${(e as Error).message}`);
            writeCtl(rec.ctl, { error: -ENOTSUP });
          },
        );
      case "unlisten":
        return this.#unlisten(rec, m.req);
      case "inspector-open":
        return void this.#inspectorOpen(rec, m).then(
          (r) => writeCtl(rec.ctl, r),
          (e) => {
            this.#log("warn", `host-exec: the inspector on ${m.address}:${m.port}: ${(e as Error).message}`);
            writeCtl(rec.ctl, { error: -ENOTSUP });
          },
        );
      case "inspector-close":
        return this.#unlisten(rec, m.req);
      case "unix-listen":
        return void this.#unixListen(rec, m.key, m.umask ?? 0o22).then((r) => writeCtl(rec.ctl, r));
      case "unix-unlisten":
        for (const [key, l] of this.#unixListeners) {
          if (l.rec !== rec || l.req !== m.req) continue;
          this.#unixListeners.delete(key);
          this.#unixUnhold(l);
        }
        return;
      case "unix-connect":
        return this.#unixConnect(rec, m.id, m.key);
      case "unix-close": {
        this.#unixConns.delete(m.cid);
        this.#unixEarly.delete(m.cid);
        const b = this.#unixGuest.get(m.cid);
        if (b) this.#unixClosed(m.cid, b);
        return;
      }
      case "unix-pass":
      case "unix-adopt":
        return this.#unixMove(rec, m.type, m.cid);
      case "udp-bind":
        return void writeCtl(rec.ctl, this.#udp.bind(rec, m));
      case "udp-close":
        return this.#udp.close(rec, m.sid);
      case "udp-send": {
        const r = this.#udp.route(rec, m);
        if (r && !r[0].dead) r[0].w.postMessage(r[1], [r[1].data.buffer]);
        return;
      }
      case "thread":
        return void this.#thread(rec, m).catch((e) => this.#log("warn", `host-exec: thread ${m.tid} of ${rec.pid}: ${(e as Error).message}`));
      case "wasix-thread":
        return void this.#wasixThread(rec, m).catch((e) => this.#log("warn", `host-exec: the wasm thread of ${rec.pid}: ${(e as Error).message}`));
      case "signals":
        rec.handled = new Set(m.signals);
        if (m.word) rec.sigWord = new Int32Array(m.word);
        return rec.report?.(m);
      case "thread-end": {
        const t = rec.threads?.get(m.tid);
        // (terminate() right after new Worker(): its Worker still boots; it would start and hold a maxThreads slot)
        if (!t) { (rec.endedThreads ??= new Set()).add(m.tid); return; }
        // terminate() (or its process's end): at once, as node's; its own end: once what was sent to it is done (a WASIX
        // program's wasm thread at once: it relays nothing).
        if (!m.terminated && !t.wasix) return this.#endThread(rec, m.tid, t);
        rec.threads?.delete(m.tid);
        return this.#retire(t);
      }
      case "drained":
        return rec.ending?.();
      case "relay":
        return this.#relay(rec, m.tid, m.msg as RelayMessage, m.transfer);
      case "crypto":
        // A result that does not fit in ctl (an AES-GCM of megabytes) is NotSupportedError: the process falls back.
        return void this.#webcrypto(m.calls)
          .catch((e): CryptoResult => ({ error: { name: "OperationError", message: String((e as Error)?.message ?? e) } }))
          .then((r) => writeCtl(rec.ctl, r) || writeCtl(rec.ctl, { error: { name: "NotSupportedError", message: "a WebCrypto result larger than hostExec.syncBufferBytes" } }));
      case "lib-chunk":
        // Without it (a build without it, a failed request) the process falls back.
        return void this.#libChunk(m.name).then(
          (sab) => writeAsset(rec.ctl, { size: sab.byteLength }, new Uint8Array(sab)) || writeAsset(rec.ctl, { error: `${m.name} is larger than hostExec.syncBufferBytes` }),
          (e) => {
            this.#log("warn", `host-exec: ${m.name}: ${(e as Error).message}`);
            writeAsset(rec.ctl, { error: (e as Error).message });
          },
        );
      case "asset":
        // Without the file (a build without it, a failed request) the binding that asked falls back.
        return void this.#asset(m.name).then(
          (bytes) => writeAsset(rec.ctl, { size: bytes.length }, bytes) || writeAsset(rec.ctl, { error: `${m.name} is larger than hostExec.syncBufferBytes` }),
          (e) => {
            this.#log("warn", `host-exec: ${m.name}: ${(e as Error).message}`);
            writeAsset(rec.ctl, { error: (e as Error).message });
          },
        );
      default:
        rec.report?.(m);
    }
  }

  /**
   * A process listens: the net Worker takes the page's connections to the port, the agent holds it in the guest
   * (and forwards the guest's). A fixed port is registered on the net Worker first, so the guest's first
   * connection is not reset; port 0 needs the guest's pick first.
   */
  async #listen(rec: HostWorker, m: { address: string; port: number; uid: number }, netId = rec.netId, inspector?: { io: HostWorkerLike; netId: string }): Promise<ListenResult> {
    const net = this.#backend.hostNet;
    if (!net?.listen || !net.unlisten || !netId) return { error: -ENOTSUP };
    const id = netId;
    const guest = this.#backend.hostListen ?? null;
    const onNet = async (port: number): Promise<number | null> => {
      try {
        return await net.listen!(id, port);
      } catch {
        return null;
      }
    };
    let port: number | null;
    let held: number | null = null;
    if (m.port === 0 && guest) {
      const g = await guest.listen(m.address, 0, m.uid);
      if ("errno" in g) return { error: -g.errno };
      held = g.req;
      port = await onNet(g.port);
      if (port === null) {
        guest.unlisten(g.req);
        return { error: -EADDRINUSE };
      }
    } else {
      port = await onNet(m.port);
      if (port === null) return { error: -EADDRINUSE };
      if (guest) {
        const g = await guest.listen(m.address, port, m.uid).catch((e: Error) => {
          net.unlisten!(id, port!);
          throw e;
        });
        if ("errno" in g) {
          net.unlisten(id, port);
          return { error: -g.errno };
        }
        held = g.req;
      }
    }
    if (rec.dead) {
      if (held !== null) guest?.unlisten(held);
      return { error: -ENOTSUP };
    }
    const req = ++this.#listenReqs;
    const l = { port, guest: held, address: m.address, uid: m.uid, ...(inspector ? { inspector } : {}) };
    (rec.listens ??= new Map()).set(req, l);
    this.#listenChange("listen", rec, l);
    return { port, req };
  }

  /**
   * A process opens its inspector (docs/design/host-inspector.md): its io Worker (host-exec's inspector-worker.js) gets
   * a host socket of its own on the net Worker, and the port is held for it as a listen of the process's (the net
   * Worker's and the guest's), `inspector` in pod.net.on("listen") (pod.net.expose refuses it). It ends with the process,
   * or its inspector-close.
   */
  async #inspectorOpen(rec: HostWorker, m: Extract<WorkerToPage, { type: "inspector-open" }>): Promise<ListenResult> {
    const hostNet = this.#backend.hostNet;
    if (!hostNet || !rec.netId) return { error: -ENOTSUP };
    const io = (this.#o.createWorker ?? ((u) => new Worker(u) as unknown as HostWorkerLike))(inspectorWorkerUrl(this.#o.workerUrl!));
    const netId = `${rec.netId}/inspector`;
    const ch = new MessageChannel();
    hostNet.open(netId, ch.port1);
    const r = await this.#listen(rec, m, netId, { io, netId });
    if ("error" in r || rec.dead) {
      hostNet.close(netId);
      io.terminate();
      if (!("error" in r)) this.#unlisten(rec, r.req);
      return "error" in r ? r : { error: -ENOTSUP };
    }
    const started = new Promise<void>((resolve, reject) => {
      io.onmessage = ({ data }) => {
        const d = data as { type: string; message?: string };
        if (d.type === "started") resolve();
        else if (d.type === "error") reject(new Error(d.message));
      };
      io.onerror = (e) => reject(new Error(e.message ?? "the inspector's io Worker did not start"));
    });
    io.postMessage({ type: "start", net: ch.port2, debuggee: m.channel, mailbox: m.mailbox, uuid: m.uuid, address: m.address, port: r.port, req: r.req, target: m.target, version: m.version }, [ch.port2, m.channel]);
    try {
      await started;
    } catch (e) {
      this.#unlisten(rec, r.req);
      throw e;
    }
    return r;
  }

  /**
   * The host processes' listening ports (pod.net.on("listen"), pod.net.listening()): a watcher gets the current ones as
   * `listen` (in a microtask), then each listen and each close, a process's end closing its own.
   */
  get listens(): PodListens {
    return {
      watch: (listener) => {
        this.#listenWatchers.add(listener);
        queueMicrotask(() => {
          if (!this.#listenWatchers.has(listener)) return;
          for (const e of this.#listening()) listener({ type: "listen", ...e });
        });
        return () => void this.#listenWatchers.delete(listener);
      },
      snapshot: async () => this.#listening(),
    };
  }

  #listening(): PodListen[] {
    const out: PodListen[] = [];
    for (const w of this.#workers) if (!w.dead) for (const l of w.listens?.values() ?? []) out.push(this.#listenEntry(w, l));
    return out;
  }

  #listenEntry(w: HostWorker, l: { port: number; address: string; inspector?: unknown }): PodListen {
    const pid = w.pid ?? w.root?.pid ?? null, argv = (w.proc ?? w.root?.proc)?.argv;
    return { port: l.port, address: l.address, runner: "host", pid, ...(argv?.length ? { command: argv.join(" ").slice(0, 512) } : {}), ...(l.inspector ? { inspector: true } : {}) };
  }

  #listenChange(type: "listen" | "close", w: HostWorker, l: { port: number; address: string }): void {
    if (this.#listenWatchers.size === 0) return;
    const c: PodListenChange = { type, ...this.#listenEntry(w, l) };
    for (const f of [...this.#listenWatchers]) {
      try {
        f(c);
      } catch (e) {
        this.#log("warn", `host-exec: a listen watcher threw: ${(e as Error).message}`);
      }
    }
  }

  /**
   * A read of a host process's /proc (host-exec's src/proc-vfs.js): the processes that reported their proc-info (not
   * threads, not the guest's), one of them, or the listening sockets of every Worker (a thread's are its process's),
   * each with an inode of its own (its listen's req).
   */
  #procQuery(m: Extract<WorkerToPage, { type: "proc" }>): ProcResult {
    const procs = [...this.#workers].filter((w) => !w.dead && w.proc && w.tid === undefined && w.pid !== undefined);
    if (m.op === "pids") return { pids: procs.map((w) => w.pid!) };
    if (m.op === "get") {
      const w = procs.find((x) => x.pid === m.pid);
      if (!w) return {};
      const p = w.proc!, o = this.#o;
      const proc: ProcEntry = { pid: w.pid!, ppid: w.ppid ?? 1, uid: w.identity?.uid ?? o.uid ?? 0, gid: w.identity?.gid ?? o.gid ?? 0, argv: p.argv ?? [], env: p.env ?? {}, cwd: p.cwd ?? "/", ...(p.start !== undefined ? { start: p.start } : {}) };
      // (on a host terminal: its group, its session and the terminal's foreground group, as tcgetpgrp says it)
      const e = this.#table.get(w.pid!);
      if (e?.sid !== undefined && e.pgid !== undefined) Object.assign(proc, { pgid: e.pgid, sid: e.sid, tty: ptsDevice(e.sid), tpgid: this._foreground(e.sid) });
      return { proc };
    }
    if (m.op === "fds") {
      // What the controller knows of a process's fds (its /proc/<pid>/fd): its stdio as pipes, and its listening
      // sockets (its threads' too) as /proc/net/tcp has them, socket:[inode] (VS Code maps a port to its process so).
      if (!procs.some((w) => w.pid === m.pid)) return { fds: [] };
      const fds = [0, 1, 2].map((fd) => ({ fd, target: `pipe:[${0x200000 + m.pid! * 4 + fd}]` }));
      for (const w of this.#workers) {
        if (w.dead || !w.listens || (w.pid ?? w.root?.pid) !== m.pid) continue;
        for (const req of w.listens.keys()) fds.push({ fd: fds.length, target: `socket:[${0x100000 + req}]` });
      }
      return { fds };
    }
    const sockets = [];
    for (const w of this.#workers) {
      if (w.dead || !w.listens) continue;
      const pid = w.pid ?? w.root?.pid ?? 0, uid = w.identity?.uid ?? this.#o.uid ?? 0;
      for (const [req, l] of w.listens) sockets.push({ address: l.address, port: l.port, pid, uid, inode: 0x100000 + req });
    }
    return { sockets };
  }

  /**
   * A process listens on a unix socket: connections to key go to it from now on (as a socket file bound again after
   * the last one's was removed, the newest listener has the path). With an agent that has `host-unix` the path is
   * bound in the guest too before the listen returns (a guest client right after it finds it); while the guest boots,
   * once it is up.
   */
  async #unixListen(rec: HostWorker, key: string, umask: number): Promise<UnixListenResult> {
    if (rec.dead) return { error: -ENOTSUP };
    const req = ++this.#unixIds;
    const { uid, gid } = rec.identity ?? this._identity();
    const old = this.#unixListeners.get(key);
    if (old) this.#unixUnhold(old);
    const l: UnixListener = { rec, req, uid, gid, umask, guest: null, holding: false };
    this.#unixListeners.set(key, l);
    await this.#unixHold(key, l);
    return { req };
  }

  /** A listener's path bound in the guest (agents with `host-unix`): the guest's programs connect to it. */
  async #unixHold(key: string, l: UnixListener): Promise<void> {
    const guest = this.#backend.hostUnix;
    if (!guest || l.guest !== null || l.holding || this.#guestBooting()) return;
    l.holding = true;
    const r = await guest.listen(key, l.uid, l.gid, l.umask, (conn) => this.#unixAccept(key, l, conn)).catch(() => null);
    l.holding = false;
    if (!r) return;
    if ("errno" in r) return this.#log("warn", `host-exec: unix socket ${sockName(key)} could not be bound in the guest too (errno ${r.errno}): the guest's programs do not reach the host process's listener`);
    if (this.#unixListeners.get(key) !== l || l.rec.dead) return guest.unlisten(r.req);
    l.guest = r.req;
  }

  #unixUnhold(l: UnixListener): void {
    if (l.guest !== null) this.#backend.hostUnix?.unlisten(l.guest);
    l.guest = null;
  }

  /** A guest program connected to a host process's listener (`host-unix`): to the process as a host client's would. */
  #unixAccept(key: string, l: UnixListener, conn: HostUnixConn): void {
    if (this.#unixListeners.get(key) !== l || l.rec.dead) return conn.close();
    const cid = ++this.#unixIds;
    const { port1, port2 } = new MessageChannel();
    this.#unixBridge(cid, conn, port2, l.rec);
    l.rec.w.postMessage({ type: "unix-accept", req: l.req, cid, port: port1 } satisfies UnixToWorker, [port1]);
  }

  /**
   * A connection between two host processes: a MessageChannel, one end to each of their Workers. No host process
   * listening on key, it is a guest program's socket (`host-unix`): the agent connects as the process.
   */
  #unixConnect(rec: HostWorker, id: number, key: string): void {
    const l = this.#unixListeners.get(key);
    const post = (to: HostWorker, m: UnixToWorker) => to.w.postMessage(m, "port" in m ? [m.port] : []);
    const guest = this.#backend.hostUnix;
    if ((!l || l.rec.dead) && guest && !this.#guestBooting()) {
      const { uid, gid } = rec.identity ?? this._identity();
      void guest.connect(key, uid, gid).then(
        (r) => {
          if ("errno" in r) return post(rec, { type: "unix-connected", id, error: "ECONNREFUSED", errno: -r.errno, guest: true });
          if (rec.dead) return r.conn.close();
          const cid = ++this.#unixIds;
          const { port1, port2 } = new MessageChannel();
          this.#unixBridge(cid, r.conn, port1, rec);
          post(rec, { type: "unix-connected", id, cid, port: port2 });
        },
        () => post(rec, { type: "unix-connected", id, error: "ECONNREFUSED", guest: true }),
      );
      return;
    }
    if (!l || l.rec.dead) return post(rec, { type: "unix-connected", id, error: "ECONNREFUSED" });
    const cid = ++this.#unixIds;
    const { port1, port2 } = new MessageChannel();
    this.#unixConns.set(cid, [rec, l.rec]);
    post(l.rec, { type: "unix-accept", req: l.req, cid, port: port1 });
    post(rec, { type: "unix-connected", id, cid, port: port2 });
  }

  /**
   * A connection between a host process (the other end of `port`) and a guest program (the agent's conn): unix-socket.js's
   * protocol on the port (data and acks both ways, end, reset), the agent's messages on conn.
   */
  #unixBridge(cid: number, conn: HostUnixConn, port: MessagePort, host: HostWorker): void {
    const b: UnixBridge = { conn, port, host, ended: false, closed: false };
    this.#unixGuest.set(cid, b);
    port.onmessage = ({ data: m }: MessageEvent) => {
      if (m.type === "data") conn.write(m.data);
      else if (m.type === "ack") conn.ack(m.bytes);
      else if (m.type === "end") {
        b.ended = true;
        conn.end();
        if (b.closing) this.#unixUnbridge(cid, b, false);
      } else if (m.type === "reset") this.#unixUnbridge(cid, b, false);
    };
    conn.onmessage = (m) => {
      if (m.type === "data") {
        const data = m.data.byteLength === m.data.buffer.byteLength ? m.data : m.data.slice();
        port.postMessage({ type: "data", data }, [data.buffer]);
      } else if (m.type === "ack") port.postMessage({ type: "ack", bytes: m.bytes });
      else if (m.type === "end") port.postMessage({ type: "end" });
      else {
        port.postMessage({ type: "reset" });
        this.#unixUnbridge(cid, b, true);
      }
    };
  }

  /**
   * The process closed its end (unix-close): the guest's goes once what it sent came (its end is the port's last
   * message, or a reset), or after a while.
   */
  #unixClosed(cid: number, b: UnixBridge): void {
    if (b.ended) return this.#unixUnbridge(cid, b, false);
    b.closing = setTimeout(() => this.#unixUnbridge(cid, b, false), UNIX_CLOSE_MS);
  }

  /** The bridge is over: the agent's end closed (unless the guest's close ended it), the port with it. */
  #unixUnbridge(cid: number, b: UnixBridge, byGuest: boolean): void {
    if (b.closed) return;
    b.closed = true;
    if (b.closing) clearTimeout(b.closing);
    this.#unixGuest.delete(cid);
    b.conn.onmessage = null;
    if (!byGuest) b.conn.close();
    b.port.onmessage = null;
    b.port.close();
  }

  /**
   * A process passes its end of a connection to another (unix-pass), which adopts it (unix-adopt): the other end is
   * told when the adopting process goes, not the one that passed it.
   */
  #unixMove(rec: HostWorker, type: "unix-pass" | "unix-adopt", cid: number): void {
    const b = this.#unixGuest.get(cid);
    if (b) {
      if (type === "unix-adopt") {
        if (b.host === null) b.host = rec;
        else b.early = rec;
      } else if (b.host === rec) {
        b.host = b.early ?? null;
        delete b.early;
      }
      return;
    }
    const ends = this.#unixConns.get(cid);
    if (!ends) return;
    if (type === "unix-pass") {
      const i = ends.indexOf(rec);
      if (i < 0) return;
      ends[i] = this.#unixEarly.get(cid) ?? null;
      this.#unixEarly.delete(cid);
      return;
    }
    const i = ends.indexOf(null);
    if (i >= 0) ends[i] = rec;
    else this.#unixEarly.set(cid, rec);
  }

  /**
   * A process's Worker is gone: its listeners with it, the other ends of its connections are told (a guest program's
   * once what the process sent before has come).
   */
  // ---- FIFOs (host-exec's src/fifo.js): an open meets the others' here, one pipe for a FIFO while any end is open ----
  /** A FIFO's words (FIFO_WORDS) and its pipe's (pipe.js: [2] no writer, EOF; [3] no reader, EPIPE). */
  #fifoWords(f: Fifo): [Int32Array, Int32Array] {
    const at = f.slot * FIFO_SLOT;
    return [new Int32Array(this.#fifoPool!, at, FIFO_WORDS), new Int32Array(this.#fifoPool!, at + FIFO_WORDS * 4, 4)];
  }

  /**
   * An end of the FIFO key, as Linux's open(2) of one: the other side's opens it waits for (read-only: a writer's,
   * write-only: a reader's; neither with O_NONBLOCK or read-write), ENXIO for write-only with O_NONBLOCK and no reader.
   */
  #fifoOpen(rec: HostWorker, m: { key: string; acc: 0 | 1 | 2; nonblock: boolean }): FifoResult {
    if (!this.#fifoPool) return { errno: 95 }; // EOPNOTSUPP
    const r = m.acc !== 1, w = m.acc !== 0;
    let f = this.#fifos.get(m.key);
    if (m.nonblock && m.acc === 1 && (!f || Atomics.load(this.#fifoWords(f)[0], 4) === 0)) return { errno: 6 }; // ENXIO
    if (!f) {
      const used = new Set([...this.#fifos.values()].map((x) => x.slot));
      let slot = 0;
      while (used.has(slot)) slot++;
      if (slot >= FIFO_SLOTS) return { errno: 23 }; // ENFILE
      f = { key: m.key, slot, ends: new Set() };
      this.#fifos.set(m.key, f);
      // (empty, no end yet: EOF for a reader, EPIPE for a writer)
      new Uint8Array(this.#fifoPool, slot * FIFO_SLOT, FIFO_WORDS * 4 + 16).fill(0);
      const [, p] = this.#fifoWords(f);
      Atomics.store(p, 2, 1);
      Atomics.store(p, 3, 1);
    }
    const [words, p] = this.#fifoWords(f);
    // Whether it waits: the other side as it is now, before this end counts. Once it counts, an end that waited for it
    // goes on at once and may be gone again (a writer's open, write and close) before this one would look: a reader
    // that came while a writer was there reads what it wrote, then EOF, as Linux's.
    const wait = m.nonblock || m.acc === 2 ? null : m.acc === 0 ? (Atomics.load(words, 5) > 0 ? null : 3) : Atomics.load(words, 4) > 0 ? null : 2;
    const seen = wait === null ? 0 : Atomics.load(words, wait);
    const e: FifoEnd = { id: ++this.#fifoIds, fifo: f, rec: rec.root ?? rec, r, w };
    f.ends.add(e);
    this.#fifoEnds.set(e.id, e);
    if (r) {
      if (Atomics.add(words, 4, 1) === 0) Atomics.store(p, 3, 0);
      Atomics.add(words, 2, 1);
      Atomics.notify(words, 2);
    }
    if (w) {
      if (Atomics.add(words, 5, 1) === 0) Atomics.store(p, 2, 0);
      Atomics.add(words, 3, 1);
      Atomics.notify(words, 3);
    }
    return { id: e.id, slot: f.slot, ...(wait !== null ? { wait, seen } : {}) };
  }

  /**
   * An end let go, closed (fifo-close) or left open by a process that went, counted out: the last writer's is the
   * readers' EOF, the last reader's EPIPE.
   */
  #fifoClose(id: number): void {
    const e = this.#fifoEnds.get(id);
    if (!e) return;
    this.#fifoEnds.delete(id);
    const f = e.fifo, [words, p] = this.#fifoWords(f);
    f.ends.delete(e);
    // (a lock it held when its process went)
    for (const k of [0, 1]) if (Atomics.compareExchange(words, k, id, 0) === id) Atomics.notify(words, k);
    if (e.r && Atomics.sub(words, 4, 1) === 1) {
      Atomics.store(p, 3, 1);
      Atomics.notify(p, 1);
    }
    if (e.w && Atomics.sub(words, 5, 1) === 1) {
      Atomics.store(p, 2, 1);
      Atomics.notify(p, 0);
    }
    // (none open: what was in it is gone, as Linux's)
    if (!f.ends.size) this.#fifos.delete(f.key);
  }

  #unixGone(w: HostWorker): void {
    for (const [key, l] of this.#unixListeners) {
      if (l.rec !== w) continue;
      this.#unixListeners.delete(key);
      this.#unixUnhold(l);
    }
    for (const [cid, b] of this.#unixGuest) {
      if (b.early === w) delete b.early;
      if (b.host === w) setTimeout(() => b.host === w && this.#unixUnbridge(cid, b, false), UNIX_GONE_MS);
    }
    for (const [cid, rec] of this.#unixEarly) if (rec === w) this.#unixEarly.delete(cid);
    for (const [cid, ends] of this.#unixConns) {
      if (!ends.includes(w)) continue;
      this.#unixConns.delete(cid);
      const other = ends[0] === w ? ends[1] : ends[0];
      if (other && other !== w && !other.dead) other.w.postMessage({ type: "unix-gone", cid } satisfies UnixToWorker);
    }
  }

  #unlisten(rec: HostWorker, req: number): void {
    const l = rec.listens?.get(req);
    if (!l) return;
    rec.listens!.delete(req);
    this.#listenChange("close", rec, l);
    const netId = l.inspector?.netId ?? rec.netId;
    if (netId) this.#backend.hostNet?.unlisten?.(netId, l.port);
    if (l.guest !== null) this.#backend.hostListen?.unlisten(l.guest);
    if (l.inspector) {
      this.#backend.hostNet?.close(l.inspector.netId);
      l.inspector.io.terminate();
    }
  }

  /**
   * A process's WebCrypto calls (host-exec's impl-crypto.js webcryptoRun, for what node does synchronously), in order
   * on the page's crypto.subtle while the process waits on ctl. Only SubtleCrypto's key and cipher operations; the keys
   * stay here. Imported keys are kept: jsonwebtoken signs with the same key every time, and importing an RSA key costs
   * about half as much as a signature.
   */
  async #webcrypto(calls: WebCryptoCall[]): Promise<CryptoResult> {
    // Without WebCrypto (not a secure context) the process falls back.
    if (!globalThis.crypto?.subtle) return { error: { name: "NotSupportedError", message: "this page has no WebCrypto (crypto.subtle)" } };
    const subtle = crypto.subtle as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const out: unknown[] = [];
    const arg = (a: unknown): unknown => {
      if (!a || typeof a !== "object" || ArrayBuffer.isView(a) || a instanceof ArrayBuffer || Array.isArray(a) || a instanceof CryptoKey) return a;
      if ("ref" in a) {
        const { ref, part } = a as { ref: number; part?: string };
        if (part !== undefined && part !== "publicKey" && part !== "privateKey") throw new TypeError(`not a key pair's half: ${part}`);
        return part ? (out[ref] as CryptoKeyPair)[part] : out[ref];
      }
      return Object.fromEntries(Object.entries(a).map(([k, v]) => [k, arg(v)]));
    };
    const importKey = async (args: unknown[]): Promise<unknown> => {
      const [format, data, ...rest] = args;
      let id = `${format} ${JSON.stringify(rest)} `;
      if (format === "jwk") id += JSON.stringify(data);
      else {
        const u = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data as ArrayBuffer);
        for (let i = 0; i < u.length; i += 0x2000) id += String.fromCharCode(...u.subarray(i, i + 0x2000));
      }
      const keys = this.#importedKeys;
      let k = keys.get(id);
      if (k) keys.delete(id);
      else k = (await subtle.importKey!(...args)) as CryptoKey;
      keys.set(id, k);
      if (keys.size > 32) keys.delete(keys.keys().next().value!);
      return k;
    };
    try {
      for (const c of calls) {
        if (!WEBCRYPTO_OPS.has(c.op)) throw new TypeError(`not a WebCrypto call: ${c.op}`);
        const args = c.args.map(arg);
        out.push(await (c.op === "importKey" ? importKey(args) : subtle[c.op]!(...args)));
      }
      return { results: out.map((r) => (r instanceof ArrayBuffer ? { b64: base64(new Uint8Array(r)) } : typeof r === "boolean" || (r as JsonWebKey | null)?.kty ? r : null)) };
    } catch (e) {
      return { error: { name: (e as Error)?.name ?? "Error", message: String((e as Error)?.message ?? e) } };
    }
  }

  /**
   * A worker_threads thread of `parent`'s process: a Worker booted as a thread, with the process's pid and its own
   * sessions; it ends with the process (#retire). Threads do not count against maxProcesses.
   */
  async #thread(parent: HostWorker, m: Extract<WorkerToPage, { type: "thread" }>): Promise<void> {
    // As node reports a thread that could not start: 'error' (ERR_WORKER_INIT_FAILED), then 'exit' 1. Its environment
    // port is closed, and what its parent sent on it before the start (workerData) goes now, not at a collection.
    const refuse = (reason: string) => {
      m.envPort.close();
      m.port.postMessage({ type: "exit", code: 1, error: "ERR_WORKER_INIT_FAILED", reason });
    };
    const max = this.#maxThreads;
    if (this.#threads >= max) return refuse(`host mode runs at most ${max} worker threads at once (hostExec.maxThreads)`);
    this.#threads++;
    let w: HostWorker;
    try {
      w = await this.#boot(parent.identity, { tid: m.tid, name: m.name });
    } catch (e) {
      this.#threads--;
      refuse(`the thread's Worker did not start: ${(e as Error).message}`);
      throw e;
    }
    w.onRetire = () => this.#threads--;
    // (its parent gone, ending: drained, its own threads retired already; or its end came first)
    if (parent.dead || parent.ending || parent.endedThreads?.delete(m.tid)) {
      m.envPort.close();
      return this.#retire(w);
    }
    (parent.threads ??= new Map()).set(m.tid, w);
    w.tid = m.tid;
    w.root = parent.root ?? parent;
    (w.root.tids ??= new Map()).set(m.tid, w);
    w.pid = parent.pid;
    w.ppid = parent.ppid;
    w.report = (r) => {
      if (r.type === "error") {
        this.#log("warn", `host-exec: thread ${m.tid} of ${parent.pid} failed: ${r.message}`);
        parent.threads?.delete(m.tid);
        this.#retire(w);
      }
    };
    const o = this.#o;
    const thread = { envPort: m.envPort, envBoxes: m.envBoxes, initial: m.initial ?? [], threadIds: m.threadIds, bcPrefix: m.bcPrefix, ...(m.shareEnv ? { shareEnv: m.shareEnv } : {}), ...(m.nodeOptions !== undefined ? { nodeOptions: m.nodeOptions } : {}) };
    w.w.postMessage(
      { type: "start", argv: [this.#execPath, ...m.execArgv], env: m.env ?? {}, cwd: m.cwd, pid: parent.pid ?? 0, ppid: parent.ppid ?? 1, uid: parent.identity?.uid ?? o.uid ?? 0, gid: parent.identity?.gid ?? o.gid ?? 0, stdin: null, port: m.port, thread, relay: true, ...landlockOf(this.#table.get(parent.pid ?? 0)), ...this._startFields(w) },
      [m.port, m.envPort, ...(m.initialTransfer ?? [])],
    );
  }

  /**
   * A WASIX program's wasm thread (host-exec's wasi-worker.js): a wasi Worker booted with `parent`'s identity and
   * sessions of its own, started with the port its process sends the program on; it ends with the process (#retire) or
   * at its thread-end. Not a worker_threads thread: maxThreads does not count it.
   */
  async #wasixThread(parent: HostWorker, m: Extract<WorkerToPage, { type: "wasix-thread" }>): Promise<void> {
    let w: HostWorker;
    try {
      w = await this._wasiWorker(false, parent.identity);
    } catch (e) {
      m.port.postMessage({ type: "error", message: (e as Error).message });
      throw e;
    }
    if (parent.dead || parent.ending || parent.endedThreads?.delete(m.tid)) return this.#retire(w);
    w.wasix = true;
    (parent.threads ??= new Map()).set(m.tid, w);
    w.pid = parent.pid;
    w.ppid = parent.ppid;
    w.report = (r) => {
      if (r.type === "error") {
        this.#log("warn", `host-exec: the wasm thread of ${parent.pid} failed: ${r.message}`);
        parent.threads?.delete(m.tid);
        this.#retire(w);
      }
    };
    const o = this.#o;
    w.w.postMessage({ type: "start", argv: [], env: {}, cwd: "/", pid: parent.pid ?? 0, ppid: parent.ppid ?? 1, uid: parent.identity?.uid ?? o.uid ?? 0, gid: parent.identity?.gid ?? o.gid ?? 0, stdin: null, port: m.port, wasixThread: true, ...landlockOf(this.#table.get(parent.pid ?? 0)), ...this._startFields(w) }, [m.port]);
  }

  /**
   * A port's message to another thread of rec's process (impl-messaging.js post: Firefox delivers a SharedArrayBuffer
   * over a MessagePort between Workers only sometimes): to thread tid while it is there (not ending); else to the thread
   * the receiving end's inbox says has it now, once one has it (while the end is on its way to one, the claim there
   * notifies the header). Where none has it in RELAY_CLAIM_MS (or it closed, or its thread ended): back (relay-bounced,
   * bounced) to the thread the sending end is in, once one has it, else to rec (or the process's main thread, rec
   * ending), which sends it on the realm port, or on to the end where it is now, or closes its ports.
   */
  #relay(rec: HostWorker, tid: number, msg: RelayMessage, transfer: Transferable[], waited = 0, bounced = false): void {
    const root = rec.root ?? rec;
    const { box, back, tag = 0, count = 0 } = msg;
    const at = (t: number): HostWorker | null => {
      const w = t === 0 ? root : root.tids?.get(t);
      return w && !w.dead && !w.ending ? w : null;
    };
    // The thread whose a mailbox is (its header's): null for none, 0 while the end is on its way to one.
    const owner = (sab: SharedArrayBuffer): HostWorker | 0 | null => {
      const whose = Atomics.load(new Int32Array(sab, 0, 6), 3), t = whose - 1 - tag * count;
      return whose === 0 ? 0 : t >= 0 && t < count ? at(t) : null;
    };
    // Again once the end whose inbox sab is has a thread (its claim notifies the header), RELAY_CLAIM_MS at most.
    const later = (sab: SharedArrayBuffer): void => {
      const t0 = Date.now(), again = () => this.#relay(rec, -1, msg, transfer, waited + Math.max(1, Date.now() - t0), bounced);
      const w = waitAsync ? waitAsync(new Int32Array(sab, 0, 6), 3, 0, RELAY_CLAIM_MS - waited) : null;
      if (w?.async) void (w.value as Promise<unknown>).then(again);
      else if (w) again();
      else setTimeout(again, 5);
    };
    if (bounced) {
      const from = back instanceof SharedArrayBuffer ? owner(back) : null;
      if (from) return from.w.postMessage({ type: "relay-bounced", msg }, transfer);
      if (from === 0 && waited < RELAY_CLAIM_MS) return later(back!);
      const to = rec.dead || rec.ending ? (root.dead ? null : root) : rec;
      return to?.w.postMessage({ type: "relay-bounced", msg }, transfer);
    }
    const to = tid >= 0 ? at(tid) : null;
    if (to) return to.w.postMessage({ type: "relay", msg }, transfer);
    if (box instanceof SharedArrayBuffer && (msg.hops ?? 0) <= 16) {
      const there = owner(box);
      if (there) return there.w.postMessage({ type: "relay", msg }, transfer);
      if (there === 0 && waited < RELAY_CLAIM_MS) return later(box);
    }
    this.#relay(rec, -1, msg, transfer, 0, true);
  }

  /**
   * Thread tid of `parent`, which ended: retired once what was sent to it before is done (drain, drained), or after
   * RELAY_DRAIN_MS; one of parent's threads until then (retired with it). Its own threads end with it, at once.
   */
  #endThread(parent: HostWorker, tid: number, t: HostWorker): void {
    if (t.dead || t.ending) return;
    const retire = (): void => {
      if (parent.threads?.get(tid) === t) parent.threads.delete(tid);
      this.#retire(t);
    };
    t.ending = retire;
    for (const c of t.threads?.values() ?? []) this.#retire(c);
    t.threads?.clear();
    try {
      t.w.postMessage({ type: "drain" });
    } catch {
      return retire();
    }
    setTimeout(retire, RELAY_DRAIN_MS);
  }

  /** A child of a host process; `port` is its owner's end. Resolves once it is started. */
  async #child(spec: ChildSpec, port: MessagePort, parent: HostWorker | null, force = false): Promise<void> {
    if (spec.runner === "guest") return this.#guestChild(spec, port);
    const t0 = performance.now();
    await this._acquire(force);
    const slot = performance.now();
    let w: HostWorker;
    try {
      // (a wasi one's process side has the sockets of a WASIX program)
      w = spec.runner === "wasi" ? await this._wasiWorker() : await this._worker();
    } catch (e) {
      this._release();
      port.postMessage({ type: "out", fd: 2, data: te.encode(`webpod: cannot start ${spec.argv[0]}: ${(e as Error).message}\n`) });
      port.postMessage({ type: "exit", code: 127, signal: null });
      throw e;
    }
    let done = false;
    const end = () => {
      if (done) return;
      done = true;
      // Its children end with it: an orphan has nobody to reap it or take its output (its owner was this Worker), and
      // one waiting for its stdin (esbuild's service) would hold its slot for good.
      this._killChildren(spec.pid, "SIGKILL");
      this._unregister(spec.pid);
      this.#retire(w);
      this._release();
    };
    w.pid = spec.pid;
    w.ppid = spec.ppid;
    // (its stdin its parent's, on demand)
    if (spec.stdinDemand) w.stdinWant = parent?.stdinWant;
    if (parent?.tty) w.tty = parent.tty;
    // A signal it has a handler for goes to it; node ignores SIGPIPE: a node process without a handler for it is
    // not ended by it (true: taken). Else (false) the default action, its end.
    const signal = (signum: number): boolean => {
      if (w.dead) return false;
      if (!w.handled?.has(signum)) return spec.runner === "node" && signum === SIGPIPE;
      markSignal(w.sigWord, signum);
      w.w.postMessage({ type: "signal", signal: signum });
      return true;
    };
    const layers = this.#layersOf(spec);
    const toolsHome = this.#table.get(spec.ppid)?.toolsHome;
    const entry: Entry = { pid: spec.pid, ppid: spec.ppid, kill: end, signal, owner: parent, ...(layers.length ? { landlock: layers } : {}), ...(toolsHome ? { toolsHome } : {}), ...(spec.detached ? { detached: true } : {}), ...(spec.pgroup !== undefined ? { pgroup: spec.pgroup } : {}), ...(spec.outCredit ? { outCredit: spec.outCredit } : {}) };
    // A child stops on its stop word until it is continued: a node one's Worker waits on it at its next turn and in its
    // waits for stdin, a wasm one's at its next call and in its waits (a WASIX program's threads too).
    const stopWord = new Int32Array(new SharedArrayBuffer(4));
    {
      entry.stop = () => {
        Atomics.store(stopWord, 0, 1);
        w.w.postMessage({ type: "stop" });
      };
      entry.cont = () => {
        Atomics.store(stopWord, 0, 0);
        Atomics.notify(stopWord, 0);
      };
    }
    // A child reports on its port; what reaches the Worker itself is its end (crash or error), and a detached one's
    // exit, which ends it here once its parent is gone (nobody else reaps it then).
    w.report = (m) => {
      if (m.type === "error") {
        port.postMessage({ type: "out", fd: 2, data: te.encode(`webpod: host process failed: ${m.message}\n`) });
        port.postMessage({ type: "exit", code: EXIT_FALLBACK, signal: null });
        end();
      } else if (m.type === "detached-exit") {
        entry.exited = true;
        if (entry.ppid === 1) end();
      }
    };
    this._register(entry);
    if (this.#gone.delete(spec.pid) || (parent?.dead && !spec.detached)) return end();
    if (parent?.dead) entry.ppid = 1;
    w.w.postMessage(
      {
        type: "start",
        argv: spec.argv,
        env: spec.env,
        cwd: spec.cwd,
        pid: spec.pid,
        ppid: spec.ppid,
        uid: this.#o.uid ?? 0,
        gid: this.#o.gid ?? 0,
        stdin: spec.stdin ?? null,
        port,
        guest: this.#guestTable,
        relay: true,
        ...(spec.wasm ? { wasm: spec.wasm, ...(spec.memoryMB ? { memoryMB: spec.memoryMB, what: spec.what } : {}) } : {}),
        // (WEBPOD_HOST_STATS: where a wasm program's start went, for its stats trace)
        ...(spec.runner === "wasi" && spec.env?.WEBPOD_HOST_STATS ? { marks: { queued: Math.round(slot - t0), worker: Math.round(performance.now() - slot) } } : {}),
        ...(spec.ipc !== undefined ? { ipc: spec.ipc } : {}),
        ...(spec.fds ? { fds: spec.fds } : {}),
        ...(spec.files ? { files: spec.files } : {}),
        ...(spec.detached ? { detached: true } : {}),
        stopWord: stopWord.buffer,
        ...(spec.outCredit ? { outCredit: spec.outCredit } : {}),
        ...(spec.signals ? { signals: spec.signals } : {}),
        ...(spec.stdinDemand ? { stdinDemand: true } : {}),
        ...(spec.tty ? { tty: spec.tty, ...(spec.size ? { size: spec.size } : {}) } : {}),
        ...(layers.length ? { landlock: layers, ...(spec.landlock?.length ? { landlockNotice: spec.landlock.length } : {}) } : {}),
        ...this._startFields(w),
      },
      [port],
    );
    if (parent?.dead) outUntaken(spec.outCredit);
  }

  /**
   * A process's layers of landlock-run's rules: its parent's (a confined one's children are confined) and those its
   * spawn's route added.
   */
  #layersOf(spec: ChildSpec): LandlockLayer[] {
    // (a parent the table has not got, or not yet: the layers its Worker says it has, not none)
    // (the controller's own process for an installTool: none)
    if ((spec as PodSpec)[POD]) return [];
    const parent = this.#table.get(spec.ppid)?.landlock ?? spec.landlockInherited ?? [];
    return [...parent, ...(spec.landlock ?? [])];
  }

  /**
   * spawnSync's installTool (host-exec's worker.js): a process of the pod's own, which no layers confine, that runs
   * host-exec's podInstall with the pod's wpm (the tree's, WPM), its tool home (where pod.tools.register registers:
   * $WPM_HOME, else $HOME/.webpod, of the environment the app's spawn of the process tree had, else the pod's) and the
   * parent's layers as this table has them. What it
   * installs is a package of that home's state.json where those layers cannot change it nor wpm's files (podInstall
   * checks). Of the request only the package's name is taken, its home only when it is that one (else no layers go,
   * and podInstall does nothing), of its environment the network's.
   */
  #installTool(m: Extract<WorkerToPage, { type: "spawnSync" }>): Extract<WorkerToPage, { type: "spawnSync" }> & PodSpec {
    const t = m.installTool!;
    const home = this.#table.get(m.ppid)?.toolsHome ?? toolsHomeOf({ ...DEFAULT_ENV, ...this.#o.env });
    const layers = t.home === home ? (this.#table.get(m.ppid)?.landlock ?? m.landlockInherited ?? []) : [];
    const env: Record<string, string> = { PATH: "/usr/local/bin:/usr/bin:/bin" };
    for (const [k, v] of Object.entries(m.env ?? {})) if (POD_ENV.test(k) && typeof v === "string") env[k] = v;
    const argv = [this.#execPath, "-e", POD_INSTALL, JSON.stringify(layers), WPM.slice(0, -"/bin/wpm.cjs".length), home, String(t.key)];
    return { type: "spawnSync", pid: m.pid, ppid: m.ppid, runner: "node", file: this.#execPath, argv, guestArgv: argv, env, cwd: "/", stdio: ["ignore", "ignore", "pipe"], ...(m.timeout ? { timeout: m.timeout } : {}), [POD]: true };
  }

  /** A guest child (the agent's spawn): its stdio and exit relayed on `port`. */
  #guestChild(spec: ChildSpec, port: MessagePort): void {
    // (one a pod without a guest cannot start: told to needsguest listeners, as a start of the page's it cannot do; an
    // on-demand pod's app attaches one, for the next run)
    const needsGuest = () => this._noGuest() && this.#listeners.emit("needsguest", { pid: spec.pid, argv: spec.argv, reason: spec.reason ?? "not a host program" });
    let p: BackendProcess;
    try {
      // A confined process's child: under each layer's rules (the guest kernel's Landlock), which an agent with
      // `landlock` applies itself (its node's host process has them too); else the guest's launcher with them,
      // outermost first, its node the guest's (WEBPOD_NODE=guest: the shim's host process would not be confined).
      let command = spec.file, args = spec.argv.slice(1), env = spec.env;
      const layers = this.#layersOf(spec);
      const applied = layers.length > 0 && this.#backend.landlock === true;
      if (!applied) {
        for (const l of [...layers].reverse()) {
          args = [...l.rules.flatMap((x) => [x.rw ? "--rw" : "--ro", x.path]), "--", command, ...args];
          command = l.launcher;
        }
        if (layers.length) env = { ...env, WEBPOD_NODE: "guest" };
      }
      const req = { command, args, cwd: spec.cwd, env, ...(spec.pty ? { pty: { cols: spec.pty.cols, rows: spec.pty.rows } } : {}), ...(applied ? { landlock: layers.map((l) => ({ rules: l.rules.map(({ path, rw, dir }) => ({ path, rw, dir })) })) } : {}) };
      // A host-only pod's terminal (node-pty's) is a host one: its program a host process on a terminal of the page's,
      // with the pid its owner was given (its table entry, /proc's, the process group and session it leads).
      if (spec.pty && this._noGuest()) {
        const host = this.spawn(req, { pid: spec.pid, ppid: spec.ppid });
        if (!host) throw new Error(`${spec.file} is not a host program, and this pod has no guest (guest: false)`);
        p = host;
      } else p = this.#backend.spawn(req);
    } catch (e) {
      needsGuest();
      port.postMessage({ type: "out", fd: 2, data: te.encode(`webpod: ${spec.file}: ${(e as Error).message}\n`) });
      port.postMessage({ type: "exit", code: 127, signal: null });
      port.close();
      return;
    }
    const stdin = p.stdin.getWriter();
    if (spec.stdio[0] !== "pipe") void stdin.close().catch(() => {});
    let stdinChain = Promise.resolve();
    // Its signals go to its process group (the agent's spawn makes one; agents with `kill`): what it started ends with
    // it too, as below a host process (a shell's children: `sh -c "cd x && node app.js"` does not exec its node).
    let ended = false;
    const signal = (sig: Signal) => {
      if (!ended) void this.#signalGroup(p, sig);
    };
    // Its output goes to the owner OUT_WINDOW ahead of what the owner took (out-ack: a stuck owner's port took the
    // guest's whole output); an owner that does not say (an older host-exec) gets it as it comes.
    let ahead = 0, released = false;
    const credit: (() => void)[] = [];
    // Once its owner is gone (killed with it, or adopted: _killChildren), its output goes as it comes: nobody to say
    // it took it.
    const release = () => {
      released = true;
      for (const wake of credit.splice(0)) wake();
    };
    port.onmessage = ({ data }) => {
      const x = data as { type: string; data?: Uint8Array; signal?: string; bytes?: number; ack?: boolean; cols?: number; rows?: number };
      // (ack: the owner's write waits until this one is the guest's)
      if (x.type === "stdin" && x.data)
        stdinChain = stdinChain
          .then(() => stdin.write(x.data!))
          .catch(() => {})
          .then(() => {
            if (x.ack && !ended) port.postMessage({ type: "stdin-ack" });
          });
      else if (x.type === "stdin-end") stdinChain = stdinChain.then(() => stdin.close()).catch(() => {});
      else if (x.type === "kill") signal(signalName(x.signal));
      // (its terminal's: node-pty's resize)
      else if (x.type === "resize" && spec.pty && !ended) void p.resize({ cols: x.cols! | 0, rows: x.rows! | 0 }).catch(() => {});
      else if (x.type === "out-ack") {
        ahead -= x.bytes ?? 0;
        for (const wake of credit.splice(0)) wake();
      }
    };
    // (a host process has its own entry, by the same pid)
    const own = p.runner !== "host";
    // (its output goes as it comes once it ended, as once its owner is gone: its owner may not take the rest)
    if (!own) void p.exit.then(release, release);
    if (own) this._register({ pid: spec.pid, ppid: spec.ppid, kill: (sig) => (release(), signal(sig)), untaken: release, ...(spec.detached ? { detached: true } : {}) });
    // An owner that acknowledges its output (outAcks) waits for its stdin writes too, once told they are acknowledged.
    if (spec.outAcks) port.postMessage({ type: "acks" });
    if (this.#gone.delete(spec.pid)) signal("SIGKILL");
    const pump = async (s: ReadableStream<Uint8Array>, fd: 1 | 2) => {
      for (const reader = s.getReader(); ;) {
        while (spec.outAcks && ahead >= OUT_WINDOW && !released) await new Promise<void>((r) => credit.push(r));
        const { done, value } = await reader.read();
        if (done) return;
        ahead += value.length;
        port.postMessage({ type: "out", fd, data: value });
      }
    };
    const outs = Promise.all([pump(p.stdout, 1), pump(p.stderr, 2)]).catch(() => {});
    void p.exit
      .then(
        async (st) => {
          await outs;
          port.postMessage({ type: "exit", code: st.code, signal: st.signal });
        },
        (e) => {
          release();
          // The agent restarted: the session that ran it killed it.
          if (e instanceof WebPodError && e.code === "AGENT_RESTARTED") return void port.postMessage({ type: "exit", code: null, signal: "SIGKILL" });
          // It never started: its output may never end.
          needsGuest();
          port.postMessage({ type: "out", fd: 2, data: te.encode(`webpod: ${spec.file}: ${(e as Error).message}\n`) });
          port.postMessage({ type: "exit", code: 127, signal: null });
        },
      )
      .finally(() => {
        ended = true;
        if (own) this._unregister(spec.pid);
        port.close();
      });
  }

  /**
   * process.kill of a pid that is not the caller's child, answered as kill(2) (0 or an errno): one of this table (a host
   * process, a guest child by its host pid: its group; -pid as pid), one being started (killed once it is, #gone), else
   * the guest's below the host pids (kill(2) there with the caller's uid: its Worker's identity, not one the Worker
   * could name; agents with `kill`, else 0 as before), or none (ESRCH). -1 (every process the caller may signal) would
   * reach the pod's agent and shims: EPERM. A signal number Linux has not (above 64) is EINVAL, as kill(2)'s.
   */
  async #killPid(m: Extract<WorkerToPage, { type: "kill-pid" }>, caller: HostWorker): Promise<number> {
    if (!Number.isInteger(m.signum) || m.signum < 0 || m.signum > 64) return EINVAL;
    if (m.pid === -1) return EPERM;
    // (a host terminal's process group: each of its processes, as _signalGroup gives a terminal's signal)
    if (m.pid < -1 && [...this.#table.values()].some((x) => x.pgid === -m.pid)) {
      if (m.signal) this._signalGroup(-m.pid, m.signum);
      return 0;
    }
    const pid = Math.abs(m.pid);
    const e = this.#table.get(pid);
    // (a spawnSync's child, its Worker up or not: its parent waits in the spawnSync, which gets its end)
    const sync = this.#syncKills.get(pid);
    if (e || sync) {
      if (m.signal) {
        // (a host child with a handler for it takes it there, a stop or a continuation its own; else its default
        // action, its end)
        if (e && this.#deliver(e, m.signum) === "taken") return 0;
        if (sync?.(m.signal) || !e) return 0;
        e.kill(signalName(m.signal));
        if (e.owner && !e.owner.dead) e.owner.w.postMessage({ type: "child-exit", pid, signal: m.signal });
      }
      return 0;
    }
    const parent = this.#starting.get(pid);
    if (parent) {
      // Killed or reaped before its Worker was up: gone, as its parent saw it end.
      if (this.#gone.has(pid)) return ESRCH;
      if (m.signal) {
        // Ended once it is up (#gone); its parent is told now, as of a table's process.
        this.#gone.add(pid);
        if (!parent.dead) parent.w.postMessage({ type: "child-exit", pid, signal: m.signal });
      }
      return 0;
    }
    const killPid = this.#backend.killPid;
    if (pid >= this.#pidBase) return ESRCH;
    // Before the guest is up (or in a pod without one) no guest process can be there.
    if (!killPid) return this.#guestBooting() || this._noGuest() ? ESRCH : 0;
    return killPid(m.pid, m.signum, caller.identity?.uid ?? 0).catch(() => ESRCH);
  }

  /**
   * Whether the guest has a program at one of `candidates` (a file with an x bit, as execvp looks). A stat that fails
   * otherwise than ENOENT / ENOTDIR (EACCES, the agent) says yes: the guest's spawn tells then.
   */
  async #guestWhich(candidates: string[]): Promise<boolean> {
    const found = await Promise.all(
      candidates.map((c) =>
        this.#backend.fs.stat(c).then(
          (st) => st.type === "file" && (st.mode & 0o111) !== 0,
          (e) => !["ENOENT", "ENOTDIR"].includes((e as { code?: string })?.code ?? ""),
        ),
      ),
    );
    return found.includes(true);
  }

  /** `signal` to a guest process's group (kill(2) of -pid, with the agent's permission), else to the process. */
  async #signalGroup(p: BackendProcess, signal: Signal): Promise<void> {
    const killPid = this.#backend.killPid;
    const pid = killPid ? await p.pid.catch(() => 0) : 0;
    if (killPid && pid > 0 && (await killPid(-pid, SIGNAL_NUMBERS[signal], 0).catch(() => -1)) === 0) return;
    await p.kill(signal).catch(() => {});
  }

  /**
   * The end of a killed wasm child, once none of its Workers runs it: they run it holding its process's Web Lock
   * (shared), which this takes and keeps PROC_HOLD_MS (one that did not take it yet is gone by then); PROC_STOP_MS at
   * most (one that computes without a call: Chromium lets a Worker that does not return to its event loop run 2 s after
   * terminate()). host-exec's src/proc-lock.js names it so.
   */
  #procStopped(pid: number): Promise<void> {
    const locks = (globalThis.navigator as { locks?: LockManager } | undefined)?.locks;
    const session = this.#pids ? (Atomics.load(new Int32Array(this.#pids), 1) >>> 0).toString(16) : "";
    if (!locks || !session) return Promise.resolve();
    return new Promise((resolve) => {
      const cap = setTimeout(resolve, PROC_STOP_MS);
      const done = () => {
        clearTimeout(cap);
        resolve();
      };
      locks.request(`webpod-proc:${session}:${pid}`, () => (done(), new Promise<void>((r) => setTimeout(r, PROC_HOLD_MS)))).catch(done);
    });
  }

  /** A blocking child: this table owns it and writes the result into the parent's control SAB. */
  #spawnSync(m: Extract<WorkerToPage, { type: "spawnSync" }>, parent: HostWorker): void {
    if (m.installTool) m = this.#installTool(m);
    let ch = new MessageChannel();
    let runner = m.runner;
    const max = m.maxBuffer ?? 1024 * 1024;
    const segs: [number, Uint8Array][] = [];
    const size = [0, 0, 0];
    let error: number | undefined;
    // (the stdin pipe of the input, where this side made it)
    let fed: PipeWriter | null = null;
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (code: number | null, signal: string | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      this.#syncKills.delete(m.pid);
      ch.port1.close();
      // (what a host child left of the input in the pipe this side made: a stdin file's offset)
      const left = fed && runner !== "guest" ? fed.available() : undefined;
      writeSync(parent.ctl, { pid: m.pid, status: signal ? null : code, signal, ...(error !== undefined ? { error } : {}), segs: [], ...(left !== undefined ? { stdinLeft: left } : {}) }, segs);
      // A node child that exited goes with its Worker and its process slot: no parent reaps it as one does an async
      // child.
      if (runner !== "guest") this.#table.get(m.pid)?.kill("SIGKILL");
    };
    let killed = false;
    const kill = (signal: string) => {
      if (runner === "guest") return ch.port1.postMessage({ type: "kill", signal });
      // (once: its end is under way, the result the first signal's)
      if (killed) return;
      killed = true;
      const e = this.#table.get(m.pid);
      if (e) e.kill(signalName(signal));
      else this.#gone.add(m.pid);
      // (a wasm child's end once nothing of it runs any more: #procStopped)
      if (runner === "wasi") void this.#procStopped(m.pid).then(() => finish(null, signal));
      else finish(null, signal);
    };
    // Another process's kill of it (#killPid): as this one's.
    // (node ignores SIGPIPE)
    this.#syncKills.set(m.pid, (signal) => runner !== "guest" && ((runner === "node" && signal === "SIGPIPE") || kill(signal), true));
    // A host child that falls back: with nothing visible done yet it runs again in the guest
    // (its input written again; guestArgv: its own command line, before the route expanded it), else it ends with 70.
    // One killed or timed out meanwhile has its result already. One that read an inherited stdin (stdio[0] "inherit")
    // before it fell back is not told apart: its rerun does not get what it read.
    const fellBack = (x: { reason: string; rerun: boolean }) => {
      if (done) return;
      this.#table.get(m.pid)?.kill("SIGKILL");
      if (!x.rerun || this._noGuest()) {
        const s2 = m.stdio[2], kind = s2 === "pipe" ? 2 : s2 === "inherit" ? -2 : typeof s2 === "object" ? -s2.fd : 0;
        if (kind) segs.push([kind, te.encode(`webpod: ${x.reason}; ${needsNode(this._noGuest(), this._attachable())}\n`)]);
        if (this._noGuest()) this.#listeners.emit("needsguest", { pid: m.pid, argv: m.guestArgv ?? m.argv, reason: x.reason });
        return finish(EXIT_FALLBACK, null);
      }
      runner = "guest";
      ch.port1.close();
      ch = new MessageChannel();
      ch.port1.onmessage = onReport;
      if (m.input) ch.port1.postMessage({ type: "stdin", data: m.input });
      ch.port1.postMessage({ type: "stdin-end" });
      this.#guestChild({ ...m, runner: "guest", argv: m.guestArgv ?? m.argv, reason: x.reason }, ch.port2);
    };
    const onReport = ({ data }: MessageEvent) => {
      const x = data as ProcessReport | { type: "fallback"; reason: string; rerun: boolean } | { type: "stdin-want"; bytes: number } | { type: "tty"; fd: number; raw: boolean };
      if (x.type === "fallback") return fellBack(x);
      // (the stdin it inherited, on demand: asked for there, its parent blocked meanwhile)
      if (x.type === "stdin-want") return parent.stdinWant?.(x.bytes);
      // (its terminal's raw mode, its parent's terminal's: the shim's)
      if (x.type === "tty") return void parent.tty?.(x);
      if (x.type === "out") {
        const kind = m.stdio[x.fd];
        if (kind === "inherit") segs.push([-x.fd, x.data]);
        // (the parent's other fd, 1 or 2)
        else if (typeof kind === "object") segs.push([-kind.fd, x.data]);
        else if (kind === "pipe") {
          segs.push([x.fd, x.data]);
          size[x.fd] += x.data.length;
          if (size[x.fd] > max && error === undefined) {
            error = ENOBUFS;
            kill(m.killSignal ?? "SIGTERM");
          }
        }
      } else if (x.type === "exit") finish(x.code ?? null, x.signal ?? null);
    };
    ch.port1.onmessage = onReport;
    let stdin = m.stdin ?? null;
    if (m.runner === "guest") {
      if (m.input) ch.port1.postMessage({ type: "stdin", data: m.input });
      ch.port1.postMessage({ type: "stdin-end" });
    } else if (!stdin && m.stdio[0] !== "ignore" && m.stdio[0] !== "inherit") {
      // No stdin for "ignore", nor for an inherited none: /dev/null's to a WASI program.
      stdin = createPipe(pow2(Math.max(1 << 16, (m.input?.length ?? 0) + 1)));
      const w = (fed = new PipeWriter(stdin));
      void (m.input ? w.write(m.input) : Promise.resolve()).then(
        () => w.close(),
        () => w.close(),
      );
    }
    if (m.timeout && m.timeout > 0)
      timer = setTimeout(() => {
        error = ETIMEDOUT;
        kill(m.killSignal ?? "SIGTERM");
      }, m.timeout);
    this.#child({ ...m, stdin }, ch.port2, parent, true).catch(() => {
      error ??= ENOENT;
      finish(null, null);
    });
  }

  #log(level: string, text: string): void {
    this.#o.onLog?.(level, text);
  }
}

const pow2 = (n: number) => 2 ** Math.ceil(Math.log2(n));

/**
 * Why a Worker's build (what its booted or ready says) is not of the SDK's release, or null: another version, or none (an
 * older one), or another protocol. An unreleased build ("0.0.0", the repository's) on either side is not compared.
 */
export function versionMismatch(what: string, version: unknown, protocol?: unknown, sdk: string = VERSION): string | null {
  if (protocol !== undefined && protocol !== PROTOCOL) return `${what} speaks protocol ${String(protocol)}, the SDK ${sdk} protocol ${PROTOCOL}`;
  if (typeof version !== "string") return `${what} is of a release before the SDK's (${sdk}): it says no version`;
  if (version === sdk || version === "0.0.0" || sdk === "0.0.0") return null;
  return `${what} is ${version}, not the SDK's ${sdk}`;
}

/** host-exec's tools/resolve.js resolveTool's plan, what _toolPlan takes of it. */
interface ToolPlan {
  pkg: { name: string; version: string; dir: string } | null;
  abi: string | null;
  file: string | null;
  argv: string[] | null;
  env: Record<string, string> | null;
  needs: Record<string, boolean>;
  guest: string | null;
  memoryMB: number;
  missing: unknown;
  error: unknown;
  /** A package with wpm's record: its file's size at this boot's check of it (null: not checked yet). */
  check: { mark: string; size: number | null } | null;
}
type ResolveTool = (req: { launcher: string; args: string[]; env: Record<string, string>; cwd: string }, fs: { text(path: string): string | null; exists(path: string): boolean }) => ToolPlan;

/** A host terminal's device number, as Linux's for /dev/pts/<its session> (major 136; new_encode_dev's bits). */
const ptsDevice = (sid: number) => (136 << 8) | (sid & 0xff) | ((sid & ~0xff) << 12);

const inside = (path: string, dir: string) => path === dir || path.startsWith(dir.endsWith("/") ? dir : `${dir}/`);
/** What host-exec's WASI runner gives a tool's program, by its abi (host-exec's spawn-route.js RUNNER_NEEDS). */
const RUNNER_NEEDS: Record<string, Set<string>> = { wasip1: new Set(["stdin"]), "wasix-lite": new Set(["stdin", "spawn", "net", "threads"]) };

/** host-exec's inspector-worker.js, next to its worker.js (workerUrl). */
function inspectorWorkerUrl(workerUrl: string): string {
  try {
    return new URL("inspector-worker.js", new URL(workerUrl, globalThis.location?.href)).href;
  } catch {
    return workerUrl.replace(/[^/]*$/, "inspector-worker.js");
  }
}

/** host-exec's wasi-worker.js, next to its worker.js (workerUrl). */
function wasiWorkerUrl(workerUrl: string): string {
  try {
    return new URL("wasi-worker.js", new URL(workerUrl, globalThis.location?.href)).href;
  } catch {
    return workerUrl.replace(/[^/]*$/, "wasi-worker.js");
  }
}

/** node-lib.json by URL (indexed, and its chunks' files), and its chunks by URL (indexed): one copy for the page. */
const SOURCES = new Map<string, Promise<{ sab: SharedArrayBuffer; chunks: string[] }>>();
const LIB_CHUNKS = new Map<string, Promise<SharedArrayBuffer>>();

/**
 * node-lib.json (or one of its chunks) in the form the Workers read without parsing it whole (each keeps only the
 * modules it compiles): "WPNL", a u32 count, a u32 offset and length for each module's id and then its source (UTF-8),
 * then the bytes. A module of a chunk (`{ chunk: "node-lib-<name>.json" }` in node-lib.json) has the chunk's file for
 * its source, its length's top bit set; `chunks` gets those files.
 */
export function indexSources(json: SharedArrayBuffer, chunks?: Set<string>): SharedArrayBuffer {
  const lib = JSON.parse(new TextDecoder().decode(new Uint8Array(json).slice())) as Record<string, string | { chunk: string }>;
  const parts: Uint8Array[] = [];
  const inChunk = new Set<number>();
  for (const [id, src] of Object.entries(lib)) {
    parts.push(te.encode(id));
    if (typeof src !== "string") {
      chunks?.add(src.chunk);
      inChunk.add(parts.length);
    }
    parts.push(te.encode(typeof src === "string" ? src : src.chunk));
  }
  const head = 8 + parts.length * 8;
  const sab = new SharedArrayBuffer(head + parts.reduce((t, p) => t + p.length, 0));
  const u8 = new Uint8Array(sab);
  const dv = new DataView(sab);
  u8.set(te.encode("WPNL"));
  dv.setUint32(4, parts.length / 2, true);
  let at = head;
  parts.forEach((p, i) => {
    dv.setUint32(8 + i * 8, at, true);
    dv.setUint32(12 + i * 8, (inChunk.has(i) ? 0x80000000 : 0) + p.length, true);
    u8.set(p, at);
    at += p.length;
  });
  return sab;
}

/** Yields to the page: its input and rendering go before what follows (scheduler.yield where it has one, else a task). */
function yieldToPage(): Promise<void> {
  const s = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  if (typeof s?.yield === "function") return s.yield();
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(0);
  });
}

/** A JSON text that indexSourcesInSteps does not read as it is: indexSources reads it. */
class NotPlain extends Error {}

/**
 * indexSources' index, the same bytes, read from the JSON's bytes in steps of about `stepMs` that yield to the page
 * between them: each string is unescaped into the index as it is met, without a JSON.parse of the whole file and the
 * copies around it (node-lib.json's indexing kept the page busy 26–53 ms, its TypeScript chunk's 14–25 ms, then their
 * garbage). A file it does not read so is indexSources': a module id that is an array index or repeated (JSON.parse's
 * object would change their order or value), or another shape than modules' strings and chunks.
 */
export async function indexSourcesInSteps(json: SharedArrayBuffer, chunks?: Set<string>, stepMs = 8): Promise<SharedArrayBuffer> {
  try {
    return await scanSources(new Uint8Array(json), chunks, stepMs);
  } catch (e) {
    if (!(e instanceof NotPlain)) throw e;
    return indexSources(json, chunks);
  }
}

async function scanSources(src: Uint8Array, chunks: Set<string> | undefined, stepMs: number): Promise<SharedArrayBuffer> {
  // (unescaped bytes take no more room than their escapes)
  const data = new Uint8Array(src.length);
  // Each part's start and end in data: a module's id, then its source (or its chunk's file).
  const parts: number[] = [];
  const inChunk = new Set<number>();
  const ids = new Set<string>();
  const found = new Set<string>();
  const td = new TextDecoder();
  let i = 0;
  let o = 0;
  let check = 0;
  let step = performance.now();
  const ws = () => {
    while (src[i] === 0x20 || src[i] === 0x0a || src[i] === 0x0d || src[i] === 0x09) i++;
  };
  const expect = (b: number) => {
    ws();
    if (src[i] !== b) throw new NotPlain();
    i++;
  };
  const hex4 = (at: number): number => {
    let v = 0;
    for (let k = at; k < at + 4; k++) {
      const c = src[k];
      const d = c >= 0x30 && c <= 0x39 ? c - 0x30 : c >= 0x61 && c <= 0x66 ? c - 0x57 : c >= 0x41 && c <= 0x46 ? c - 0x37 : -1;
      if (d < 0) throw new NotPlain();
      v = v * 16 + d;
    }
    return v;
  };
  const put = (cp: number) => {
    if (cp < 0x80) data[o++] = cp;
    else if (cp < 0x800) {
      data[o++] = 0xc0 | (cp >> 6);
      data[o++] = 0x80 | (cp & 0x3f);
    } else if (cp < 0x10000) {
      data[o++] = 0xe0 | (cp >> 12);
      data[o++] = 0x80 | ((cp >> 6) & 0x3f);
      data[o++] = 0x80 | (cp & 0x3f);
    } else {
      data[o++] = 0xf0 | (cp >> 18);
      data[o++] = 0x80 | ((cp >> 12) & 0x3f);
      data[o++] = 0x80 | ((cp >> 6) & 0x3f);
      data[o++] = 0x80 | (cp & 0x3f);
    }
  };
  // The JSON string at i, unescaped into data: TextEncoder's bytes of JSON.parse's string (a lone surrogate U+FFFD).
  const string = async (): Promise<[number, number]> => {
    ws();
    if (src[i] !== 0x22) throw new NotPlain();
    i++;
    const start = o;
    for (;;) {
      if (i >= check) {
        check = i + 65536;
        if (performance.now() - step > stepMs) {
          await yieldToPage();
          step = performance.now();
        }
      }
      const b = src[i];
      if (b === 0x22) {
        i++;
        return [start, o];
      }
      if (b === undefined || b < 0x20) throw new NotPlain();
      if (b !== 0x5c) {
        data[o++] = b;
        i++;
        continue;
      }
      const e = src[i + 1];
      i += 2;
      if (e === 0x22 || e === 0x5c || e === 0x2f) data[o++] = e;
      else if (e === 0x6e) data[o++] = 0x0a;
      else if (e === 0x74) data[o++] = 0x09;
      else if (e === 0x72) data[o++] = 0x0d;
      else if (e === 0x62) data[o++] = 0x08;
      else if (e === 0x66) data[o++] = 0x0c;
      else if (e === 0x75) {
        const u = hex4(i);
        i += 4;
        if (u >= 0xd800 && u <= 0xdbff && src[i] === 0x5c && src[i + 1] === 0x75) {
          const lo = hex4(i + 2);
          if (lo >= 0xdc00 && lo <= 0xdfff) {
            i += 6;
            put(0x10000 + ((u - 0xd800) << 10) + (lo - 0xdc00));
            continue;
          }
        }
        put(u >= 0xd800 && u <= 0xdfff ? 0xfffd : u);
      } else throw new NotPlain();
    }
  };
  expect(0x7b);
  ws();
  if (src[i] === 0x7d) i++;
  else
    for (;;) {
      const key = await string();
      const id = td.decode(data.subarray(key[0], key[1]));
      if (/^(0|[1-9][0-9]*)$/.test(id) || ids.has(id)) throw new NotPlain();
      ids.add(id);
      parts.push(key[0], key[1]);
      expect(0x3a);
      ws();
      if (src[i] === 0x7b) {
        // { "chunk": "node-lib-<name>.json" }
        i++;
        const k = await string();
        if (td.decode(data.subarray(k[0], k[1])) !== "chunk") throw new NotPlain();
        o = k[0];
        expect(0x3a);
        const v = await string();
        found.add(td.decode(data.subarray(v[0], v[1])));
        expect(0x7d);
        inChunk.add(parts.length);
        parts.push(v[0], v[1]);
      } else parts.push(...(await string()));
      ws();
      if (src[i] !== 0x2c) break;
      i++;
    }
  if (parts.length > 0) expect(0x7d);
  ws();
  if (i !== src.length) throw new NotPlain();
  for (const c of found) chunks?.add(c);
  const n = parts.length / 2;
  const head = 8 + n * 8;
  const sab = new SharedArrayBuffer(head + o);
  const u8 = new Uint8Array(sab);
  const dv = new DataView(sab);
  u8.set(te.encode("WPNL"));
  dv.setUint32(4, n / 2, true);
  for (let p = 0; p < n; p++) {
    const s = parts[2 * p];
    dv.setUint32(8 + p * 8, head + s, true);
    dv.setUint32(12 + p * 8, (inChunk.has(2 * p) ? 0x80000000 : 0) + (parts[2 * p + 1] - s), true);
  }
  u8.set(data.subarray(0, o), head);
  return sab;
}

/** One copy of a resource that every process reads. */
/**
 * A URL's bytes on a SharedArrayBuffer. With a Content-Length (and no Content-Encoding, which the length would be the
 * encoded one of) the body is read into one of that size as it comes: no second copy of a big tree meanwhile.
 */
async function fetchShared(url: string, what: string, { gzip = false, priority = "high" as RequestPriority } = {}): Promise<SharedArrayBuffer> {
  // Before the guest's downloads, which go at low priority (the engine, the image, the boot snapshot): host processes
  // wait for these (what is fetched ahead goes at low priority too).
  const init: RequestInit = { priority } as RequestInit;
  // Its gzip copy first, if it has one (gzip.ts): a tree is a quarter of its size so.
  if (gzip) {
    try {
      const sab = await fetchGzipShared(url, init);
      if (sab) return sab;
    } catch {
      // (cut short, corrupt: the file itself)
    }
  }
  const r = await fetch(url, init);
  if (!r.ok) throw new WebPodError("ENGINE_UNAVAILABLE", `host-exec ${what} ${url}: HTTP ${r.status}`);
  const length = Number(r.headers.get("content-length") ?? NaN);
  const encoded = (r.headers.get("content-encoding") ?? "identity") !== "identity";
  if (r.body && Number.isSafeInteger(length) && length > 0 && !encoded) {
    const sab = new SharedArrayBuffer(length), out = new Uint8Array(sab);
    const reader = r.body.getReader();
    let at = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (at + value.length > length) {
        await reader.cancel().catch(() => {});
        throw new WebPodError("EIO", `host-exec ${what} ${url}: more than its Content-Length (${length} bytes)`);
      }
      out.set(value, at);
      at += value.length;
    }
    if (at !== length) throw new WebPodError("EIO", `host-exec ${what} ${url}: ${at} of its ${length} bytes`);
    return sab;
  }
  return toShared(new Uint8Array(await r.arrayBuffer()));
}

function toShared(bytes: Uint8Array): SharedArrayBuffer {
  const sab = new SharedArrayBuffer(bytes.length);
  new Uint8Array(sab).set(bytes);
  return sab;
}

/** A deferred tree's part's state (its Int32Array): not in yet, in, or its load failed (host-exec's ro-tree.js). */
const PART_NOT_IN = 0, PART_IN = 1, PART_FAILED = 2;
/** How many parts of a deferred tree load at once to fill it (one a process waits for always starts). */
const DEFERRED_LOADS = 2;
/** A deferred tree's part's load that takes longer fails; one that failed is tried again this long after at the soonest. */
const DEFERRED_LOAD_TIMEOUT_MS = 60_000, DEFERRED_RETRY_MS = 1000;
const DEFERRED_LOAD_BACKOFF_MS = [1000, 2000, 4000];

interface Deferred {
  id: number;
  buf: SharedArrayBuffer;
  /** Each part's state (PART_*), shared with the Workers. */
  state: Int32Array;
  /** Each part's offset, a Float64Array's, shared with the Workers. */
  offsets: SharedArrayBuffer;
  parts: { offset: number; size: number }[];
  load: (part: number) => Promise<ArrayBuffer | Uint8Array>;
  fill: "background" | "demand";
  /** The next part the background fill loads, and those loading. */
  next: number;
  loading: Set<number>;
  /** When each part whose load failed failed (performance.now()). */
  failedAt: Map<number, number>;
  /** The ranges of the buffer written from the start (entries' headers, links' targets): [start, end) pairs, in order. */
  fixed: number[];
  /** Every part is in. */
  complete: boolean;
  done: Promise<void>;
  resolveDone: () => void;
}

function isDeferredTree(t: unknown): t is DeferredHostTree {
  return typeof t === "object" && t !== null && !Array.isArray(t) && typeof (t as DeferredHostTree).load === "function";
}

/**
 * A deferred tree's buffer, with its entries' headers (and links' targets) written: a tree in ro-tree.js's format whose
 * files' data is zeros until their parts are in.
 */
function deferredTree(t: DeferredHostTree, id: number, fill: "background" | "demand"): Deferred {
  const bad = (why: string): never => {
    throw new WebPodError("EINVAL", `addTree: a deferred tree's ${why}`);
  };
  if (!Number.isSafeInteger(t.size) || t.size < 0 || t.size > 0xffffffff) bad("size is a byte count below 4 GiB");
  if (!Array.isArray(t.entries) || !Array.isArray(t.parts) || !t.parts.length) bad("entries and parts are arrays (one part at least)");
  let at = 0;
  for (const p of t.parts) {
    if (!p || p.offset !== at || !Number.isSafeInteger(p.size) || p.size <= 0) bad("parts follow each other from 0, each of a size");
    at += p.size;
  }
  if (at !== t.size) bad("parts end at its size");
  const buf = new SharedArrayBuffer(t.size), dv = new DataView(buf), u8 = new Uint8Array(buf);
  const te = new TextEncoder();
  const fixed: number[] = [];
  let o = 0;
  for (const e of t.entries) {
    const [path, mode, offset, size, target] = e ?? [];
    if (typeof path !== "string" || !path.startsWith("/") || !Number.isInteger(mode) || !Number.isInteger(size) || size < 0) bad("entries are [path, mode, offset, size, target?]");
    const p = te.encode(path);
    if (offset !== o + 12 + p.length || offset + size > t.size) bad(`entries follow each other (${path})`);
    dv.setUint32(o, p.length, true);
    u8.set(p, o + 4);
    dv.setUint32(o + 4 + p.length, mode >>> 0, true);
    dv.setUint32(o + 8 + p.length, size, true);
    const link = (mode & 0o170000) === 0o120000;
    if (link) {
      const l = te.encode(typeof target === "string" ? target : bad(`links have their target (${path})`));
      if (l.length !== size) bad(`links' targets are their data (${path})`);
      u8.set(l, offset);
    }
    const end = link ? offset + size : offset;
    if (fixed.length && fixed[fixed.length - 1] === o) fixed[fixed.length - 1] = end;
    else fixed.push(o, end);
    o = offset + size;
  }
  if (o !== t.size) bad("entries end at its size");
  const offsets = new SharedArrayBuffer(t.parts.length * 8);
  new Float64Array(offsets).set(t.parts.map((p) => p.offset));
  let resolveDone!: () => void;
  const done = new Promise<void>((r) => (resolveDone = r));
  return { id, buf, state: new Int32Array(new SharedArrayBuffer(t.parts.length * 4)), offsets, parts: t.parts.map((p) => ({ offset: p.offset, size: p.size })), load: (i) => t.load(i), fill, next: 0, loading: new Set(), failedAt: new Map(), fixed, complete: false, done, resolveDone };
}

/**
 * Where a deferred tree's part's loaded bytes (loaded, at offset) differ from what its buffer has (into) in the ranges
 * written from the start (fixed): that offset, or null.
 */
function fixedMismatch(fixed: number[], offset: number, size: number, into: Uint8Array, loaded: Uint8Array): number | null {
  // (the first range that ends after offset)
  let lo = 0, hi = fixed.length / 2;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (fixed[mid * 2 + 1]! <= offset) lo = mid + 1;
    else hi = mid;
  }
  for (let k = lo * 2; k < fixed.length && fixed[k]! < offset + size; k += 2) {
    const a = Math.max(fixed[k]!, offset) - offset, b = Math.min(fixed[k + 1]!, offset + size) - offset;
    for (let j = a; j < b; j++) if (into[j] !== loaded[j]) return offset + j;
  }
  return null;
}

/**
 * A tree on a SharedArrayBuffer: a URL fetched (`gzip`: from its gzip copy if it has one, hostExec.tree's), an
 * ArrayBuffer copied once (each Worker would get a copy of its own).
 */
function sharedTree(t: HostTree, gzip = false): Promise<SharedArrayBuffer> {
  if (typeof t === "string") return fetchShared(t, "tree", { gzip });
  if (typeof SharedArrayBuffer === "function" && t instanceof SharedArrayBuffer) return Promise.resolve(t);
  if (t instanceof ArrayBuffer) return Promise.resolve(toShared(new Uint8Array(t)));
  return Promise.reject(new WebPodError("EINVAL", "a tree is a SharedArrayBuffer, an ArrayBuffer or a URL"));
}

const WEBCRYPTO_OPS = new Set(["importKey", "exportKey", "generateKey", "sign", "verify", "encrypt", "decrypt", "deriveBits"]);

function base64(u: Uint8Array): string {
  let s = "";
  for (let i = 0; i < u.length; i += 0x2000) s += String.fromCharCode(...u.subarray(i, i + 0x2000));
  return btoa(s);
}

/** host-exec's msize, where the rings take it. */
const DEFAULT_MSIZE = 512 << 10;
/** The largest message of the ring at `offset` of `memory` (abi's ring: half its capacity, less 4), by 64 bytes. */
function ringMessageMax(memory: SharedArrayBuffer, offset: number): number {
  const cap = memory.byteLength >= offset + 16 ? Atomics.load(new Int32Array(memory, offset, 4), 2) >>> 0 : 0;
  return cap >= 256 && (cap & (cap - 1)) === 0 ? (cap / 2 - 4) & ~63 : Infinity;
}

/** What a Worker's ctl holds to start with, after its header. */
const CTL_BYTES = 1 << 20;
/** (ES2024's growable SharedArrayBuffer: not in this build's lib) */
type GrowableSab = SharedArrayBuffer & { readonly growable?: boolean; readonly maxByteLength?: number; grow?(n: number): void };

/**
 * A Worker's ctl: CTL_BYTES, growable up to `max` for an answer that needs more (ctlRoom), where the browser has
 * growable SharedArrayBuffers; else all of `max`. JavaScriptCore lets a Worker make garbage in proportion to its heap and
 * the buffers it holds (a SharedArrayBuffer's whole length, touched or not: ctl was 16 MiB in every host Worker);
 * a growable one counts as long as it is.
 */
function newCtl(max: number): SharedArrayBuffer {
  const start = SYNC_HEADER + CTL_BYTES;
  if (max <= start) return new SharedArrayBuffer(max);
  try {
    const sab = new (SharedArrayBuffer as unknown as new (n: number, o: { maxByteLength: number }) => GrowableSab)(start, { maxByteLength: max });
    if (sab.growable && sab.maxByteLength === max) return sab;
  } catch {
    // (no growable SharedArrayBuffer here)
  }
  return new SharedArrayBuffer(max);
}

/** Whether ctl has room for an answer of `bytes` after its header: a growable ctl grows (by MiBs, to its maximum at most). */
function ctlRoom(ctl: SharedArrayBuffer, bytes: number): boolean {
  const need = SYNC_HEADER + bytes, g = ctl as GrowableSab;
  if (need <= ctl.byteLength) return true;
  if (!g.growable || !g.grow || need > (g.maxByteLength ?? 0)) return false;
  try {
    g.grow(Math.min(g.maxByteLength!, Math.ceil(need / CTL_BYTES) * CTL_BYTES));
    return true;
  } catch {
    return false;
  }
}

/** A listen's, unix-listen's or crypto's answer, for the Worker blocked on ctl; false when it does not fit. */
function writeCtl(ctl: SharedArrayBuffer, res: ListenResult | UnixListenResult | CryptoResult | KillResult | WhichResult | UdpBindResult | ReserveResult | ProcResult | FifoResult): boolean {
  const json = te.encode(JSON.stringify(res));
  if (!ctlRoom(ctl, 4 + json.length)) return false;
  new DataView(ctl).setUint32(SYNC_HEADER, json.length, true);
  new Uint8Array(ctl, SYNC_HEADER + 4).set(json);
  const i = new Int32Array(ctl, 0, 2);
  Atomics.store(i, 1, 4 + json.length);
  Atomics.store(i, 0, 1);
  Atomics.notify(i, 0);
  return true;
}

/** An asset's answer, for the Worker blocked on ctl: false when its bytes do not fit. */
function writeAsset(ctl: SharedArrayBuffer, res: AssetResult, bytes?: Uint8Array): boolean {
  const json = te.encode(JSON.stringify(res));
  const total = 4 + json.length + (bytes?.length ?? 0);
  if (!ctlRoom(ctl, total)) return false;
  const u8 = new Uint8Array(ctl, SYNC_HEADER);
  new DataView(ctl).setUint32(SYNC_HEADER, json.length, true);
  u8.set(json, 4);
  if (bytes) u8.set(bytes, 4 + json.length);
  const i = new Int32Array(ctl, 0, 2);
  Atomics.store(i, 1, total);
  Atomics.store(i, 0, 1);
  Atomics.notify(i, 0);
  return true;
}

function writeSync(ctl: SharedArrayBuffer, res: SyncResult, segs: [number, Uint8Array][]): void {
  let out = segs;
  res.segs = out.map(([k, b]) => [k, b.length]);
  let json = te.encode(JSON.stringify(res));
  const total = 4 + json.length + out.reduce((t, [, b]) => t + b.length, 0);
  if (!ctlRoom(ctl, total)) {
    res.error = ENOBUFS;
    res.segs = [];
    out = [];
    json = te.encode(JSON.stringify(res));
  }
  const dv = new DataView(ctl);
  const u8 = new Uint8Array(ctl, SYNC_HEADER);
  dv.setUint32(SYNC_HEADER, json.length, true);
  u8.set(json, 4);
  let o = 4 + json.length;
  for (const [, b] of out) {
    u8.set(b, o);
    o += b.length;
  }
  const i = new Int32Array(ctl, 0, 2);
  Atomics.store(i, 1, o);
  Atomics.store(i, 0, 1);
  Atomics.notify(i, 0);
}

/** A top-level host process (`pod.spawn`), with the PodProcess surface of a guest one. */
/** What a host process that falls back after its start says it needs. */
/** Why a pod without a guest has none: a host-only pod never has one, an on-demand one until it attaches it. */
const noGuestYet = (attachable: boolean) => (attachable ? NO_GUEST_YET : NO_GUEST);
const needsNode = (noGuest: boolean, attachable: boolean) => (noGuest ? `this program needs regular node, in the guest; ${noGuestYet(attachable)}` : "this program needs regular node (WEBPOD_NODE=guest)");

/** A process a host-only pod cannot start: its exit rejects with UNSUPPORTED, saying why. */
/** @internal A process that did not start: `pid` and `exit` reject with UNSUPPORTED and `why`. */
export function refusedProcess(why: string): BackendProcess & { runner: HostRunner } {
  const error = new WebPodError("UNSUPPORTED", why);
  const exit = Promise.reject(error);
  exit.catch(() => {});
  const pid = Promise.reject(error);
  pid.catch(() => {});
  const closed = () => new ReadableStream<Uint8Array>({ start: (c) => c.close() });
  return {
    runner: "host",
    pid,
    stdin: new WritableStream<Uint8Array>(),
    stdout: closed(),
    stderr: closed(),
    exit,
    kill: async () => {},
    resize: async () => {},
  };
}

class HostProcess implements BackendProcess {
  readonly runner: HostRunner = "host";
  readonly pid: Promise<number>;
  readonly stdin: WritableStream<Uint8Array>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exit: Promise<ExitStatus>;
  readonly #c: HostExecController;
  readonly #req: BackendSpawnRequest;
  readonly #argv: string[];
  readonly #pidValue: number;
  /** Its parent's pid, a host process's (spawn's at), else none: the app's. */
  readonly #ppid: number | undefined;
  /** Its stdout and stderr: a pipe's, what the Worker wrote taken once it is read (its StartMessage.outCredit). */
  readonly #out: [ProcessOutput, ProcessOutput] = [new ProcessOutput(), new ProcessOutput()];
  readonly #credit = outCredit();
  readonly #pipe: SharedArrayBuffer;
  readonly #writer: PipeWriter;
  #resolveExit!: (s: ExitStatus) => void;
  #worker: HostWorker | null = null;
  #state: "starting" | "running" | "guest" | "done" = "starting";
  /** stdin written while on the host, for a rerun in the guest; null once over replayBytes. */
  #replay: Uint8Array[] | null = [];
  #replayed = 0;
  #guestStdin: WritableStreamDefaultWriter<Uint8Array> | null = null;
  #stdinClosed = false;
  #slot = false;
  /** The wpm launcher it runs (TopRoute.tool): its program on the WASI runner where it can be, else `argv` (host node). */
  readonly #tool: string | undefined;
  /**
   * `pty` in a host-only pod: a terminal on the page (docs/design/host-terminal.md, section 3), whose line discipline
   * takes the app's keys and hands the process its input as it reads it (stdinDemand); stdout is the screen.
   */
  readonly #term: LineDiscipline | null = null;
  #size: { cols: number; rows: number } = { cols: 80, rows: 24 };
  /** What the reader asked for and has not got (stdin-want). */
  #want = 0;
  #feeding = false;
  readonly #stdinCap: number;
  /**
   * With an IPC channel (SpawnOptions.ipc): the Worker's port, on which it reports (as a host process's child does) and
   * which carries the channel's frames, relayed to and from the request's `ipc` port.
   */
  readonly #ipc: MessageChannel | null = null;

  constructor(c: HostExecController, req: BackendSpawnRequest, argv: string[], cwd: string, tool?: string, at?: { pid: number; ppid: number }) {
    this.#c = c;
    this.#req = req;
    this.#argv = argv;
    this.#tool = tool;
    this.#pidValue = at?.pid ?? c._pid();
    this.#ppid = at?.ppid;
    this.pid = Promise.resolve(this.#pidValue);
    const o = c._options();
    this.#stdinCap = o.stdinBytes ?? 1 << 16;
    this.#pipe = createPipe(this.#stdinCap);
    this.#writer = new PipeWriter(this.#pipe);
    this.stdout = this.#out[0].stream;
    this.stderr = this.#out[1].stream;
    if (req.pty) {
      this.#size = { cols: req.pty.cols | 0 || 80, rows: req.pty.rows | 0 || 24 };
      this.#term = new LineDiscipline({
        echo: (bytes) => this.#out[0].push(bytes),
        // (to its foreground process group: its own unless a process of its session set another, tcsetpgrp's)
        signal: (signum) => void this.#c._signalGroup(this.#c._foreground(this.#pidValue), signum),
        readable: () => void this.#feed(),
      });
    }
    this.stdin = new WritableStream({
      write: (chunk) => this.#writeStdin(chunk),
      close: () => this.#closeStdin(),
      abort: () => this.#closeStdin(),
    });
    this.exit = new Promise((r) => (this.#resolveExit = r));
    if (req.ipc) {
      const app = req.ipc;
      const chan = (this.#ipc = new MessageChannel());
      chan.port1.onmessage = ({ data: m }) => {
        if (m?.type === "ipc" || m?.type === "ipc-end") app.postMessage(m, m.type === "ipc" ? [m.data.buffer] : []);
        else this.#onReport(m as WorkerToPage);
      };
      // (what the app sends before the Worker has its end waits in the port)
      app.onmessage = ({ data: m }) => {
        if (this.#state === "done") return;
        if (m?.type === "ipc" && m.data instanceof Uint8Array) chan.port1.postMessage(m, [m.data.buffer]);
        else if (m?.type === "ipc-end") chan.port1.postMessage(m);
      };
    }
    // (another process's signal: to its handler, as kill() gives it; SIGPIPE does nothing to it: node ignores it)
    const env = { ...DEFAULT_ENV, ...o.env, ...(req.pty ? { TERM: "xterm-256color" } : {}), ...req.env, ...(req.ipc ? IPC_ENV : {}) };
    c._register({ pid: this.#pidValue, ppid: this.#ppid ?? 0, kill: (sig) => void this.kill(sig), signal: (signum) => this.#signal(signum) || signum === SIGPIPE, ...(req.pty ? { pgid: this.#pidValue } : {}), toolsHome: toolsHomeOf(env) });
    void this.#start(env, cwd);
  }

  async #start(env: Record<string, string>, cwd: string): Promise<void> {
    const c = this.#c;
    try {
      const t0 = performance.now();
      await c._acquire();
      this.#slot = true;
      if (this.#state !== "starting") return this.#end();
      const slot = performance.now();
      // A tool's program on the WASI runner (none: its launcher on host node).
      const wasm = this.#tool ? await c._toolPlan(this.#tool, this.#req.args, env, cwd).catch(() => null) : null;
      if (this.#state !== "starting") return this.#end();
      const planned = performance.now();
      const w = wasm ? await c._wasiWorker() : await c._worker();
      if (this.#state !== "starting") {
        c._retire(w);
        return this.#end();
      }
      this.#worker = w;
      w.pid = this.#pidValue;
      if (this.#ppid !== undefined) w.ppid = this.#ppid;
      w.report = (m) => this.#onReport(m);
      if (this.#term) {
        // (a spawnSync child's, which reports to the controller: its reads of the terminal, its raw mode)
        w.stdinWant = (bytes) => this.#wants(bytes);
        w.tty = (x) => this.#term?.setRaw(x.raw);
      }
      this.#state = "running";
      const o = c._options();
      const program = wasm ? { argv: wasm.argv, env: wasm.env, wasm: wasm.module, ...(wasm.memoryMB ? { memoryMB: wasm.memoryMB, what: wasm.what } : {}) } : { argv: this.#argv, env };
      // (the pod's CA variables it has not got, as the guest's processes have them from the agent; its files)
      const ca = c._caEnv(), own = { ...o.env, ...this.#req.env };
      for (const k of Object.keys(ca)) if (!(k in own) && !(wasm && k in wasm.env)) program.env[k] = ca[k];
      // (WEBPOD_HOST_STATS: where a wasm program's start went, for its stats trace)
      const marks = wasm && program.env.WEBPOD_HOST_STATS ? { marks: { queued: Math.round(slot - t0), plan: Math.round(planned - slot), worker: Math.round(performance.now() - planned) } } : {};
      const tty = this.#term ? { tty: [true, true, true], size: { ...this.#size }, stdinDemand: true } : {};
      const ipc = this.#ipc ? { ipc: IPC_FD, port: this.#ipc.port2 } : {};
      w.w.postMessage({ type: "start", ...program, cwd, pid: this.#pidValue, ppid: this.#ppid ?? 1, uid: o.uid ?? 0, gid: o.gid ?? 0, stdin: this.#pipe, guest: c._guestTable(), relay: true, outCredit: this.#credit, ...tty, ...marks, ...ipc, ...c._startFields(w) }, this.#ipc ? [this.#ipc.port2] : []);
    } catch (e) {
      // Nothing ran on the host: the guest runs it from the start (none in a host-only pod; nor one with an IPC channel).
      if (this.#state === "starting" && (c._noGuest() || this.#ipc)) this.#fail(`host start failed: ${(e as Error).message}`);
      else if (this.#state === "starting") this.#toGuest(`host start failed: ${(e as Error).message}`);
      else this.#end();
    }
  }

  #onReport(m: WorkerToPage): void {
    if (this.#state !== "running") return;
    if (m.type === "out") {
      const n = m.data.length;
      // (on a terminal both are the screen)
      if (this.#term) this.#out[0].push(this.#term.output(m.data), () => outTaken(this.#credit, n));
      else this.#out[m.fd - 1]?.push(m.data, () => outTaken(this.#credit, n));
    } else if (m.type === "stdin-want") this.#wants(m.bytes);
    else if (m.type === "tty") this.#term?.setRaw(m.raw);
    else if (m.type === "exit") this.#finish({ code: m.code, signal: m.signal ? signalName(m.signal) : null });
    else if (m.type === "fallback") {
      if (m.rerun && this.#replay && !this.#c._noGuest() && !this.#ipc) this.#toGuest(m.reason);
      else this.#fail(m.reason);
    } else if (m.type === "error") this.#fail(`host process failed: ${m.message}`);
  }

  /** Runs the request in the guest from the start (stdin written so far replayed). */
  #toGuest(reason: string): void {
    const c = this.#c;
    c._emit("fallback", { pid: this.#pidValue, argv: this.#argv, reason, rerun: true });
    this.#end();
    this.#state = "guest";
    let p: BackendProcess;
    try {
      p = c._backend().spawn(this.#req);
    } catch (e) {
      this.#out[1].push(te.encode(`webpod: ${(e as Error).message}\n`));
      return this.#finish({ code: 127, signal: null });
    }
    this.#guest = p;
    const w = p.stdin.getWriter();
    for (const b of this.#replay ?? []) void w.write(b).catch(() => {});
    this.#replay = null;
    this.#guestStdin = w;
    if (this.#stdinClosed) void w.close().catch(() => {});
    const pump = async (s: ReadableStream<Uint8Array>, i: 0 | 1) => {
      for (const r = s.getReader(); ;) {
        const { done, value } = await r.read();
        if (done) return;
        await new Promise<void>((took) => this.#out[i].push(value, took));
      }
    };
    const outs = Promise.all([pump(p.stdout, 0), pump(p.stderr, 1)]).catch(() => {});
    void p.exit.then(
      async (st) => {
        await outs;
        this.#finish(st);
      },
      (e) => {
        this.#out[1].push(te.encode(`webpod: ${(e as Error).message}\n`));
        this.#finish({ code: 127, signal: null });
      },
    );
  }

  #guest: BackendProcess | null = null;

  /** A runtime fallback after visible effects: cannot rerun. */
  #fail(reason: string): void {
    this.#c._emit("fallback", { pid: this.#pidValue, argv: this.#argv, reason, rerun: false });
    if (this.#c._noGuest()) this.#c._emit("needsguest", { pid: this.#pidValue, argv: this.#argv, reason });
    this.#out[1].push(te.encode(`webpod: ${reason}; ${needsNode(this.#c._noGuest(), this.#c._attachable())}\n`));
    this.#finish({ code: EXIT_FALLBACK, signal: null });
  }

  #finish(status: ExitStatus): void {
    if (this.#state === "done") return;
    this.#state = "done";
    this.#end();
    for (const o of this.#out) o.end();
    this.#writer.close();
    if (this.#ipc && this.#req.ipc) {
      // (its channel ends with it, as a child's when it exits)
      this.#req.ipc.postMessage({ type: "ipc-end" });
      this.#req.ipc.onmessage = null;
      this.#req.ipc.close();
      this.#ipc.port1.close();
    }
    this.#c._unregister(this.#pidValue);
    void this.#c._toolsRead().then(() => this.#resolveExit(status));
  }

  /** The host side of the process is over: its Worker, session, slot and children. */
  #end(): void {
    const c = this.#c;
    c._killChildren(this.#pidValue, "SIGKILL");
    if (this.#worker) {
      c._retire(this.#worker);
      this.#worker = null;
    }
    if (this.#slot) {
      this.#slot = false;
      c._release();
    }
  }

  async #writeStdin(chunk: Uint8Array): Promise<void> {
    if (this.#guestStdin) return this.#guestStdin.write(chunk);
    if (this.#state === "done") return;
    if (this.#term) return this.#term.keys(chunk);
    if (this.#replay) {
      this.#replayed += chunk.length;
      if (this.#replayed > (this.#c._options().replayBytes ?? 1 << 20)) this.#replay = null;
      else this.#replay.push(chunk.slice());
    }
    // A process that exited leaves the rest unread, like a closed pipe.
    await this.#writer.write(chunk).catch(() => {});
  }

  async #closeStdin(): Promise<void> {
    this.#stdinClosed = true;
    if (this.#guestStdin) return this.#guestStdin.close();
    // (a terminal's input that ended, `pod.exec`'s stdin: what was typed, then an end of file, as a guest pty's)
    if (this.#term) return this.#term.end();
    this.#writer.close();
  }

  /** The reader asks for input (stdin-want): what the terminal has for it, as far as the pipe has room. */
  #wants(bytes: number): void {
    this.#want = Math.max(this.#want, bytes);
    void this.#feed();
  }

  async #feed(): Promise<void> {
    const term = this.#term;
    if (!term || this.#feeding) return;
    this.#feeding = true;
    try {
      while (this.#want > 0 && this.#state !== "done" && !this.#writer.eofPending()) {
        const room = this.#stdinCap - this.#writer.available();
        if (room <= 0) break;
        const x = term.take(Math.min(this.#want, room));
        if (x === null) break;
        if (x === EOF) {
          // (one end of file; the reader asks again once it took it)
          this.#writer.eof();
          this.#want = 0;
          break;
        }
        this.#want -= x.length;
        await this.#writer.write(x).catch(() => {});
      }
    } finally {
      this.#feeding = false;
    }
  }

  async kill(signal: Signal = "SIGTERM"): Promise<void> {
    if (this.#state === "done") return;
    if (this.#state === "guest" && this.#guest) return this.#guest.kill(signal);
    // A signal its program has a handler for goes to the handler, which may end it or not (as natively); any other
    // takes its default action, the end, but SIGPIPE, which node ignores.
    if (this.#signal(SIGNAL_NUMBERS[signal] ?? 0) || (signal as string) === "SIGPIPE") return;
    this.#finish({ code: null, signal });
  }

  /** A signal to the program's handler, as a host process's child gets it: false when it has none for it (or no Worker yet). */
  #signal(signum: number): boolean {
    const w = this.#worker;
    if (this.#state !== "running" || !w || w.dead || signum === SIGKILL || !w.handled?.has(signum)) return false;
    markSignal(w.sigWord, signum);
    w.w.postMessage({ type: "signal", signal: signum });
    return true;
  }

  async resize(size: { cols: number; rows: number }): Promise<void> {
    // (no terminal: nothing to resize)
    if (!this.#term || this.#state === "done") return;
    this.#size = { cols: size.cols | 0, rows: size.rows | 0 };
    if (this.#state === "running") this.#worker?.w.postMessage({ type: "resize", cols: this.#size.cols, rows: this.#size.rows });
    this.#c._signalGroup(this.#c._foreground(this.#pidValue), SIGWINCH);
  }
}

/**
 * The pod's host UDP ports (host-exec's src/udp-socket.js udpPorts, the same rules): a socket bound to the wildcard or
 * the loopback of its family (else EADDRNOTAVAIL), port 0 an ephemeral one (Linux's 32768 to 60999), a port taken
 * EADDRINUSE unless both have SO_REUSEADDR; a datagram goes to the socket bound to its address before one bound to the
 * wildcard, the last bound of several, a dual-stack socket's IPv4 senders IPv4-mapped. A sid is its owner's only (another
 * Worker's close or send of it does nothing), and only the loopback is delivered to, whatever a Worker sends.
 */
class UdpPorts<O> {
  readonly #sockets = new Map<number, { sid: number; owner: O; family: 4 | 6; address: string; port: number; reuse: boolean; v6only: boolean }>();
  #next = 0;

  bind(owner: O, m: { family: 4 | 6; address: string; port: number; reuse: boolean; v6only: boolean }): UdpBindResult {
    const { family, address, reuse, v6only } = m;
    const bindable = family === 4 ? address === "0.0.0.0" || /^127\.\d+\.\d+\.\d+$/.test(address) : address === "::" || address === "::1";
    if (!bindable) return { error: -99 };
    let port = m.port;
    if (port === 0) {
      for (let i = 0; i < 1000 && (port === 0 || this.#taken(family, address, port, v6only, false)); i++) port = 32768 + Math.floor(Math.random() * 28232);
      if (this.#taken(family, address, port, v6only, false)) return { error: -98 };
    } else if (this.#taken(family, address, port, v6only, reuse)) return { error: -98 };
    const sid = ++this.#next;
    this.#sockets.set(sid, { sid, owner, family, address, port, reuse: !!reuse, v6only: !!v6only });
    return { sid, port };
  }

  close(owner: O, sid: number): void {
    if (this.#sockets.get(sid)?.owner === owner) this.#sockets.delete(sid);
  }

  gone(owner: O): void {
    for (const [sid, s] of this.#sockets) if (s.owner === owner) this.#sockets.delete(sid);
  }

  route(owner: O, m: { sid: number; address: string; port: number; data: Uint8Array }): [O, UdpToWorker] | null {
    const from = this.#sockets.get(m.sid);
    if (from?.owner !== owner || !loopback(m.address)) return null;
    const all = [...this.#sockets.values()].filter((s) => s.port === m.port && this.#takes(s, m.address));
    const to = all.filter((s) => !wildcard(s.address)).at(-1) ?? all.at(-1);
    if (!to) return null;
    let src = wildcard(from.address) ? (isV4(m.address) ? "127.0.0.1" : v4Part(m.address) ? "::ffff:127.0.0.1" : "::1") : from.address;
    if (to.family === 6 && isV4(src)) src = `::ffff:${src}`;
    return [to.owner, { type: "udp-message", sid: to.sid, data: m.data, from: { address: src, family: to.family, port: from.port } }];
  }

  #taken(family: 4 | 6, address: string, port: number, v6only: boolean, reuse: boolean): boolean {
    for (const s of this.#sockets.values()) {
      if (s.port !== port || (reuse && s.reuse)) continue;
      if (s.family === family ? s.address === address || wildcard(s.address) || wildcard(address) : s.family === 6 ? s.address === "::" && !s.v6only : address === "::" && !v6only) return true;
    }
    return false;
  }

  #takes(s: { family: 4 | 6; address: string; v6only: boolean }, dest: string): boolean {
    const d4 = v4Part(dest);
    if (s.family === 4) return d4 !== null && (s.address === d4 || s.address === "0.0.0.0");
    if (d4 !== null && isV4(dest)) return s.address === "::" && !s.v6only;
    return s.address === dest || s.address === "::";
  }
}

const isV4 = (a: string) => !a.includes(":");
/** The pod's loopback, where host processes' UDP goes (host-exec's udp-socket.js loopback). */
const loopback = (a: string) => /^127\.\d+\.\d+\.\d+$/.test(a) || a === "::1" || /^::ffff:127\.\d+\.\d+\.\d+$/i.test(a);
const wildcard = (a: string) => a === "0.0.0.0" || a === "::";
/** An address's IPv4 part (127.0.0.1 of ::ffff:127.0.0.1), or null for IPv6. */
const v4Part = (a: string): string | null => (isV4(a) ? a : (/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(a)?.[1] ?? null));
