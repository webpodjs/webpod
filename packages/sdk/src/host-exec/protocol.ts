/**
 * Messages between the HostExec controller and a host node Worker (@webpodjs/host-exec's
 * dist/worker.js, a classic Worker), protocol 1 as agreed with.
 *
 * A Worker is booted first (its 9P sessions open, node bootstrapped, no argv yet: the pre-warm
 * pool), then started once. A top-level process reports on the Worker itself; a child of another
 * host process on the MessagePort it was started with (its owner: the parent Worker, or the
 * controller for spawnSync and guest children).
 *
 * A wasm child (ChildSpec runner "wasi") is a Worker of host-exec's dist/wasi-worker.js instead: the same boot and
 * start (start's wasm: the module), no node in it.
 */

/** One 9P session of the FS Worker's workspace. */
export interface HostSessionRef {
  memory: SharedArrayBuffer;
  /** Byte offsets in `memory`: the request ring (client -> server) and the reply ring. */
  req: number;
  rep: number;
  /** Byte offset of the Int32 cache generation word, bumped when another client changes the tree. */
  gen?: number;
  /** Byte offset of the Int32 the server increments before each events message (its seq). */
  eventSeq?: number;
  /**
   * Byte offset of an Int32 the process sets while it does not want the events messages (no fs.watch on this mount):
   * the server does not post them then. 0: posted.
   */
  quiet?: number;
  /**
   * Byte offset of an Int32 the process sets while it profiles (WEBPOD_HOST_STATS), and 8 bytes on of 256 [count, ms]
   * Float64 pairs, by 9P message type, that the server adds each of the session's requests to meanwhile.
   */
  prof?: number;
  /** The server writes at the end of a file opened with O_APPEND, whatever the offset (the FS Worker since). */
  append?: boolean;
}

/** Who a host session's requests are checked as (the FS Worker's attach uid, gid, groups). */
export interface HostIdentity {
  uid: number;
  gid: number;
  /** Supplementary groups. */
  groups?: number[];
}

export interface HostSession extends HostSessionRef {
  readonly client: string;
  /** The FS Worker's change events for this session, for fs.watch. */
  readonly events?: MessagePort;
  /** Set by the controller: the FS Worker reports this session failed (its process cannot go on). */
  onerror?: ((message: string) => void) | null;
  /** Ends the session (the process is gone). Idempotent. */
  close(): void;
}

/**
 * A child's fd 0, 1 or 2: { fd } its fd 1 or 2 to its parent's other one, out as that one's (spawn's stdio [.., .., 1]),
 * or to one of the parent's files, which the parent writes (a spawnSync child's output at that
 * fd: written there once it ended).
 */
export type Stdio = "pipe" | "inherit" | "ignore" | { fd: number };

/**
 * A detached child's fd 0, 1 or 2 that is its parent's file: opened again at its start (it goes
 * on once the parent is gone, which wrote the file otherwise): `path` with `flags` (its access, O_APPEND), at `pos`
 * unless it appends; or the same open file as its fd `of` (the same fd of the parent's).
 */
export interface StdioFile {
  fd: number;
  path?: string;
  flags?: number;
  pos?: number;
  of?: number;
}

export const PROTOCOL = 1;

export interface BootMessage {
  type: "boot";
  protocol: typeof PROTOCOL;
  /** The SDK's version (VERSION), for the Worker's diagnostics; the controller compares the Worker's (booted). */
  sdk?: string;
  mounts: { prefix: string; session: HostSessionRef; events?: MessagePort }[];
  /** Compiled wasm Modules other processes made (key: the Worker's), so this one does not compile them again. */
  wasmModules?: Record<string, WebAssembly.Module>;
  /** spawnSync and listen results (see SYNC_HEADER). */
  ctl: SharedArrayBuffer;
  /**
   * Int32 [0]: the next pid, shared by every process of the pod (children take theirs with Atomics.add); [1]: the
   * controller's session, a random number not 0 (host-exec's file locks: an owner of another session is gone).
   */
  pids: SharedArrayBuffer;
  /** The CPUs the process reports (os.cpus(), os.availableParallelism(), navigator.hardwareConcurrency). */
  cpus?: number;
  /** The guest's network interfaces besides loopback (IPv4), as the process reports them (os.networkInterfaces()). */
  ifaces?: { name: string; address: string; netmask: string; mac: string }[];
  /** Read-only tree mounted at "/" (npm-tree.bin format). */
  tree?: WireTree | ArrayBuffer;
  /** More trees over it, in order (more of hostExec.tree's, addTree's): a later one's entries over an earlier one's. */
  trees?: WireTree[];
  /** node-lib.json, indexed (the controller's indexSources), one copy for every Worker (else the Worker fetches it). */
  sources?: SharedArrayBuffer;
  /**
   * node-lib.json's chunks the controller has (node-lib-<name>.json: by file, each indexed): a process that compiles a
   * module of another asks for it (lib-chunk).
   */
  libChunks?: Record<string, SharedArrayBuffer>;
  /** The process's sockets: a port the net Worker serves (`host-socket`). */
  net?: MessagePort;
  options?: { msize?: number; pipeline?: boolean; clientSpinUs?: number; batchTurns?: number; asyncBatches?: boolean; debug?: boolean };
  /** A worker_threads thread of a process (ThreadSpec), booted as one. */
  thread?: { tid: number; name: string };
  /** The controller starts wasm children on dist/wasi-worker.js (ChildSpec runner "wasi"): the route may pick them. */
  wasi?: boolean;
  /**
   * A wasi Worker's stop: Int32 [0] set to 1 (and notified) before the controller terminates it; its program
   * ends at its next call or in its wait (Chromium lets a Worker that does not return to its event loop run 2 s more).
   */
  stop?: SharedArrayBuffer;
  /** The controller answers proc (the process's /proc of other processes and of the sockets): host-exec's src/proc-vfs.js. */
  proc?: boolean;
  /** When the pod's host started, in epoch ms: what os.uptime(), /proc/uptime and a process's start time count from. */
  boot?: number;
}

/**
 * An fd of 3 and up a host process gives its child (spawn's stdio, both ways as libuv's socketpair): `sab` the pipe
 * of what the child reads there (see pipe.ts); what it writes goes to its port as out messages with `fd`, its close as
 * fd-end.
 */
export interface FdPipe {
  fd: number;
  sab: SharedArrayBuffer;
}

export interface StartMessage {
  type: "start";
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  pid: number;
  ppid: number;
  uid?: number;
  gid?: number;
  umask?: number;
  /** fd 0 (a pipe, see pipe.ts), or null for EOF. */
  stdin: SharedArrayBuffer | null;
  /** Owner of a child process; absent for a top-level one. */
  port?: MessagePort;
  /** A wasi Worker's program: its module's path (argv is the program's, argv[0] included). */
  wasm?: string;
  /** A wasi Worker's program: the MB its tool's manifest declares (memoryMB), reserved before it starts, and for whom. */
  memoryMB?: number;
  what?: string;
  /** Fallback tables' patterns: node children whose script they name run in the guest (spawn-route.js listedIn). */
  guest?: string[];
  /** A child with an IPC channel (fork): its fd (NODE_CHANNEL_FD), carried on `port` as ipc / ipc-end messages. */
  ipc?: number;
  /** A child's fds 3 and up (spawn's stdio): what it writes there goes to `port` as out messages with that fd. */
  fds?: FdPipe[];
  /** A detached child's fds 0 to 2 that are its parent's files: it opens them again. */
  files?: StdioFile[];
  /** The guest shim's processes: which of fds 0-2 are terminals, and its size. */
  tty?: [boolean, boolean, boolean];
  size?: { cols: number; rows: number };
  /** Each read of an empty stdin pipe reports stdin-want (stdin is handed over as it is read). */
  stdinDemand?: boolean;
  /** A detached child: its exit (or fallback) is reported here too (detached-exit), for when its owner is gone. */
  detached?: boolean;
  /**
   * A confined process's layers of rules (landlock-run's: host-exec's src/landlock.js), its parent's and its spawn's:
   * its file system accesses are checked against them; landlockNotice: how many its spawn added (the launcher's line
   * on stderr for each).
   */
  landlock?: LandlockLayer[];
  landlockNotice?: number;
  /**
   * A node child's stop word: [0] is 1 while it is stopped (SIGSTOP, SIGTSTP: a stop message comes then), and its Worker
   * waits on it, at that message and in its waits for stdin, until the controller continues it (0, notified).
   */
  stopWord?: SharedArrayBuffer;
  /**
   * The bytes of its out messages (stdout, stderr, fds 3 and up) its owner took (OutCredit): its writes wait while it is
   * OUT_WINDOW ahead, as on a pipe that is full. Without it nothing waits.
   */
  outCredit?: SharedArrayBuffer;
  /** A thread: its environment port (node's internal port to the parent), the process's thread ids and prefix. */
  thread?: { envPort: MessagePort; envBoxes: ThreadBoxes; initial: unknown[]; threadIds: SharedArrayBuffer; bcPrefix: string; shareEnv?: SharedArrayBuffer; nodeOptions?: string };
  /** The controller relays its ports' messages to its process's other threads (relay). */
  relay?: boolean;
  /** A WASIX program's wasm thread (a wasi Worker, wasix-thread): its program comes on `port` from the process. */
  wasixThread?: boolean;
  /** The signal dispositions its WASIX parent gave it (ChildSpec.signals): a WASIX program's proc_signals_get. */
  signals?: { sig: number; disp: number }[];
  /**
   * Files of the guest's root put over the read-only tree as it starts (host-exec's ro-tree.js add): the pod's CA, its
   * system bundle and the agent's hash directory as the guest has them, on one
   * SharedArrayBuffer for every process.
   */
  rootFiles?: RootFile[];
  /** Trees added since its boot (addTree's: a Worker of the pool booted ahead), over its boot's, before rootFiles. */
  trees?: WireTree[];
  /** wasm Modules compiled since its boot (BootMessage.wasmModules'), by the same keys: a Worker of the pool booted ahead. */
  wasmModules?: Record<string, WebAssembly.Module>;
  /** node-lib.json's chunks the controller fetched since its boot (BootMessage.libChunks'). */
  libChunks?: Record<string, SharedArrayBuffer>;
}

/** A file of the guest's root (StartMessage.rootFiles): its absolute path, mode (S_IFREG and the bits) and bytes; or a link (S_IFLNK), its target's. */
export interface RootFile {
  path: string;
  mode: number;
  data: Uint8Array;
}

/** After start (the guest shim's processes): a signal for its handlers, the terminal's size, a stream without reader. */
export type ControlMessage =
  | { type: "signal"; signal: number }
  | { type: "resize"; cols: number; rows: number }
  | { type: "out-closed"; fd: 1 | 2 }
  /** A node child of the process that another process's kill (kill-pid) ended: its exit by that signal. */
  | { type: "child-exit"; pid: number; signal: string }
  /** The process is stopped (StartMessage.stopWord): it waits on its stop word now. */
  | { type: "stop" }
  /** A node child of the process stopped by that signal (waitpid's WUNTRACED), or continued (WCONTINUED). */
  | { type: "child-stop"; pid: number; signal: string }
  | { type: "child-cont"; pid: number }
  /** A port's message another thread of its process relayed (relay); one of its own back, no thread has its end. */
  | { type: "relay" | "relay-bounced"; msg: unknown }
  /** What the Worker's memory is: answered with a mem message of the same id, at any time (before its start too). */
  | { type: "mem"; id: number }
  /** A thread that ended, before it is terminated: answered (drained) once what came before is done. */
  | { type: "drain" };

export type PageToWorker = BootMessage | StartMessage | ControlMessage;

/** A layer of landlock-run's rules (host-exec's src/landlock.js): each grant's resolved path, and the launcher's path. */
export interface LandlockLayer {
  rules: { path: string; dir: boolean; rw: boolean; rights: number }[];
  launcher: string;
}

/** A child process a host process starts; `runner` is the route its spawn-route.js chose. */
export interface ChildSpec {
  pid: number;
  ppid: number;
  runner: "node" | "wasi" | "guest";
  file: string;
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  stdio: [Stdio, Stdio, Stdio];
  /** node children: fd 0 of the child. */
  stdin?: SharedArrayBuffer | null;
  /** node children: the fd of an IPC channel to the parent (fork), on the child's port. */
  ipc?: number;
  /** node children: fds 3 and up (spawn's stdio), each with the pipe of what comes in on it (see FdPipe). */
  fds?: FdPipe[];
  /** detached node children: fds 0 to 2 that are the parent's files, which the child opens again (StartMessage.files). */
  files?: StdioFile[];
  /** wasi children: the module's path. */
  wasm?: string;
  /** wasi children: the memory their tool's manifest declares, and what they are (its reserve's words). */
  memoryMB?: number;
  what?: string;
  /**
   * Its stdin is its parent's, which comes on demand: it asks for it
   * too (stdin-want), on its port (its owner passes it on) or, a spawnSync child, to the controller.
   */
  stdinDemand?: boolean;
  /** A WASIX parent's dispositions for it, as its start passes them on. */
  signals?: { sig: number; disp: number }[];
  /**
   * Which of its fds 0-2 are its parent's terminal (inherited), and the terminal's size: a terminal in the child too, as
   * its start passes them on. Its raw mode goes to its parent's owner.
   */
  tty?: [boolean, boolean, boolean];
  size?: { cols: number; rows: number };
  /** Why a guest child is not a host one (the Worker's route). */
  reason?: string;
  /** guest children: a terminal of the guest's (the agent's pty) of this size, its output on fd 1 (node-pty's substitute). */
  pty?: { cols: number; rows: number };
  /** spawn's detached: the child does not end with its parent (it is adopted, as by init). */
  detached?: boolean;
  /**
   * Its process group on a host terminal (setpgid's, the host shell's jobs: docs/design/host-terminal.md, 3.5): 0 one of
   * its own, else that group of its session. None: its parent's.
   */
  pgroup?: number;
  /** node children: StartMessage.outCredit, which the owner (this spec's process) advances. */
  outCredit?: SharedArrayBuffer;
  /** guest children: the owner acknowledges their out messages (out-ack), and the controller sends OUT_WINDOW ahead. */
  outAcks?: boolean;
  /** host children of landlock-run: the layers its route added (its parent's are the controller's). */
  landlock?: LandlockLayer[];
  /** A confined parent's own layers, as its Worker has them: the controller's when it has none in its table. */
  landlockInherited?: LandlockLayer[];
  /**
   * A spawnSync that asks for a tool package's download on the pod's account (host-exec's worker.js installTool: a
   * confined launcher's package, and the home it has): the controller runs its own process for it instead of argv
   * (POD_INSTALL), with the pod's wpm and tool home and the layers its table has for the parent, which decides.
   */
  installTool?: { home: string; key: string };
}

/** A cross-thread port's two mailboxes, as its thread's end sees them. */
export interface ThreadBoxes {
  id: string;
  inbox: SharedArrayBuffer;
  outbox: SharedArrayBuffer;
}

/**
 * A worker_threads thread a process starts (host-exec's src/impl-worker.js): another Worker with the process's pid.
 * envPort and port (to the parent: its out and exit) go to the thread's start.
 */
export interface ThreadSpec {
  tid: number;
  name: string;
  /** null: SHARE_ENV (shareEnv). */
  env: Record<string, string> | null;
  execArgv: string[];
  /** The thread's NODE_OPTIONS, as node's Worker takes them (its env's, else its process's, else its parent's own). */
  nodeOptions?: string;
  cwd: string;
  envPort: MessagePort;
  /** The environment port's mailboxes (receiveMessageOnPort while the thread cannot take realm messages). */
  envBoxes: ThreadBoxes;
  /** What the parent sent on envPort before the start (node's LOAD_SCRIPT), and their transferables: the thread's first. */
  initial: unknown[];
  initialTransfer: Transferable[];
  port: MessagePort;
  threadIds: SharedArrayBuffer;
  bcPrefix: string;
  shareEnv?: SharedArrayBuffer;
}

/** Output and exit of a process: on the Worker (top level) or on its port (child). exit comes last. */
export type ProcessReport = { type: "out"; fd: 1 | 2; data: Uint8Array } | { type: "exit"; code: number | null; signal: string | null };

export type WorkerToPage =
  /** Its build's version (host-exec's package version, a release's; "0.0.0" unreleased) and protocol; none: an older one. */
  | { type: "booted"; version?: string; protocol?: number }
  | ProcessReport
  /** Runtime fallback: `rerun` when nothing visible happened yet. */
  | { type: "fallback"; reason: string; rerun: boolean }
  | ({ type: "spawn"; port: MessagePort } & ChildSpec)
  /** guestArgv: the child's own command line (argv before the route expanded a shebang), for a rerun in the guest. */
  | ({ type: "spawnSync"; input?: Uint8Array | null; timeout?: number; maxBuffer?: number; killSignal?: string; guestArgv?: string[] } & ChildSpec)
  | { type: "reap"; pid: number }
  /**
   * A FIFO's open (host-exec's src/fifo.js): key its mount and inode, acc its O_ACCMODE; blocks on ctl for a FifoResult.
   * fifo-close: its end's close, blocking on ctl for {} (ordered with the opens and with the process's end).
   */
  | { type: "fifo-open"; key: string; acc: 0 | 1 | 2; nonblock: boolean }
  | { type: "fifo-close"; id: number }
  /** A pod without a guest: a child it would have run (argv), and why (spawn-route's reason); the spawn got ENOENT. */
  | { type: "needs-guest"; argv: string[]; reason: string }
  /** A detached child ended (StartMessage.detached): what its owner got on its port, for when the owner is gone. */
  | { type: "detached-exit" }
  | { type: "kill"; pid: number; signal?: string }
  /** tcsetpgrp of the process's host terminal (the host shell's): that process group of its session the foreground one; 0, its own. */
  | { type: "tty-fg"; pgid: number }
  /** A deferred tree's part a read of the process waits for (host-exec's ro-tree.js): the controller puts it in. */
  | { type: "tree-want"; id: number; part: number }
  /**
   * process.kill of a pid that is not the process's own child, blocking on ctl for a KillResult: signal (a name; null
   * for 0, the check) and its number. The guest's kill(2) checks the uid the controller started the process with.
   */
  | { type: "kill-pid"; pid: number; signal: string | null; signum: number }
  /**
   * A program the host has not got (spawn-route: not found on the host): which of the paths its PATH gives (in order)
   * the guest has one it can run of, blocking on ctl for a WhichResult. None: the spawn is ENOENT, as node's.
   */
  | { type: "guest-which"; candidates: string[] }
  /**
   * The process will hold mb MB more than a node process (a tool's manifest memoryMB: Pyodide's 220), blocking
   * on ctl for a ReserveResult: granted within hostExec.memoryBudgetMB, or an error after hostExec.memoryWaitMs.
   * `what` names it in that error. Only when the boot said `memory`.
   */
  | { type: "reserve"; mb: number; what?: string }
  /**
   * What the process's /proc/<pid> shows (host-exec's src/proc-vfs.js), posted once it starts (argv, env as it started,
   * cwd, start in epoch ms) and again when its cwd changes (cwd alone). Not a thread's.
   */
  | { type: "proc-info"; argv?: string[]; env?: Record<string, string>; cwd?: string; start?: number }
  /**
   * A read of /proc, blocking on ctl for a ProcResult: the host processes' pids, one of them (`pid`), or the listening
   * sockets (`tcp`). Only when the boot said `proc`.
   */
  | { type: "proc"; op: "pids" | "get" | "tcp" | "fds"; pid?: number }
  | { type: "error"; message: string }
  /** A Module a process compiled (napi-wasm substitutes): handed to the Workers booted later. */
  | { type: "wasm-module"; key: string; module: WebAssembly.Module }
  /**
   * The signals the process has handlers for (the others take their default action), and its signal word once its
   * program asked for one (webpod.host.useSignals()): whoever delivers it such a signal writes it first (markSignal).
   */
  | { type: "signals"; signals: number[]; word?: SharedArrayBuffer }
  /** setRawMode of terminal fd. */
  | { type: "tty"; fd: number; raw: boolean }
  /** With stdinDemand: a read of fd 0 waits for up to bytes. */
  | { type: "stdin-want"; bytes: number }
  /** The answer to a mem message (host-exec's src/mem-report.js). */
  | { type: "mem"; id: number; report: HostMemWorkerReport }
  | { type: "trace"; pid: number; text: string }
  /**
   * The process listens (tcp_wrap's listen, blocking on ctl until the controller wrote a ListenResult):
   * the guest's agent holds the port, the net Worker hands its connections over (`accept` on net).
   */
  | { type: "listen"; address: string; port: number; uid: number }
  /** Ends the listen `req` of a ListenResult. */
  | { type: "unlisten"; req: number }
  /**
   * The process opens its inspector (host-exec's src/inspector/process.js, docs/design/host-inspector.md): the
   * controller starts its io Worker (host-exec's inspector-worker.js, next to worker.js) on `channel`'s other end and
   * the mailbox, and listens on address:port for it, as for a listen; the process blocks on ctl for a ListenResult.
   */
  | { type: "inspector-open"; address: string; port: number; uid: number; mailbox: SharedArrayBuffer; uuid: string; target: { title: string; url: string }; version: string; channel: MessagePort }
  /** Closes the inspector of ListenResult `req`. */
  | { type: "inspector-close"; req: number }
  /**
   * Unix sockets between host processes (host-exec's src/unix-socket.js): a listener by key (its socket file's
   * real path, or an abstract "\0" name), blocking on ctl for a UnixListenResult (umask: the process's, for its socket
   * file in the guest); a connection asked for (answered `unix-connected`, a UnixToWorker); one of the process's
   * connections it closed.
   */
  | { type: "unix-listen"; key: string; umask?: number }
  | { type: "unix-unlisten"; req: number }
  | { type: "unix-connect"; id: number; key: string }
  | { type: "unix-close"; cid: number }
  /** The process passes its end of connection cid to another (a handle sent over IPC); that one adopts it. */
  | { type: "unix-pass"; cid: number }
  | { type: "unix-adopt"; cid: number }
  /**
   * UDP between host processes (host-exec's src/udp-socket.js): a socket bound where host processes reach it (the
   * wildcard or the loopback; port 0: an ephemeral one), blocking on ctl for a UdpBindResult; its close; a datagram to
   * the socket bound at address:port (the pod's loopback), handed over as a UdpToWorker.
   */
  | { type: "udp-bind"; family: 4 | 6; address: string; port: number; reuse: boolean; v6only: boolean }
  | { type: "udp-close"; sid: number }
  | { type: "udp-send"; sid: number; family: 4 | 6; address: string; port: number; data: Uint8Array }
  /** worker_threads: start a thread; it ended (its exit, terminate(): terminated, its parent waits until it stopped). */
  | ({ type: "thread" } & ThreadSpec)
  /** (terminated: by terminate() or its process's end, not by itself) */
  | { type: "thread-end"; tid: number; terminated?: boolean }
  /**
   * A port's message (and what it transfers: realm ports) for thread tid (0: the main one) of its process; -1, or where
   * that one is gone or ending: the one its msg.box's header says has the port's end (controller.ts #relay).
   */
  | { type: "relay"; tid: number; msg: unknown; transfer: Transferable[] }
  /** A thread's answer to drain. */
  | { type: "drained" }
  /**
   * A WASIX program's process (a wasi Worker, host-exec's wasi-worker.js): start its wasm thread, a wasi Worker
   * with the process's pid and sessions of its own, which ends with it (or at thread-end); `port` goes to its start.
   */
  | { type: "wasix-thread"; tid: number; port: MessagePort }
  /**
   * WebCrypto calls the page runs while the process blocks on ctl for their CryptoResult (host-exec's impl-crypto.js:
   * what node does synchronously, createSign, crypto.sign, generateKeyPairSync, publicEncrypt, ...).
   */
  | { type: "crypto"; calls: WebCryptoCall[] }
  /**
   * One of host-exec's files next to the Worker (HOST_ASSETS) that a binding needs synchronously, which the Worker
   * cannot fetch itself (its CSP is connect-src 'none'): the page fetches it while the process blocks on ctl for an
   * AssetResult, the bytes after it.
   */
  | { type: "asset"; name: string }
  /**
   * A chunk of node-lib.json (node-lib-<name>.json, next to it) the process compiles a module of, as an asset: the page
   * fetches it (once for the page) while the process blocks on ctl for an AssetResult, its indexed bytes after it.
   */
  | { type: "lib-chunk"; name: string };

/**
 * host-node.js's chunks (host-exec's src/lazy.js, its dist/host-node-chunks.json): parts of it a process loads when it
 * first needs one (pako, coverage, the dlopen bindings), which the controller fetches ahead once the pod is idle.
 */
export const HOST_CHUNKS: readonly string[] = ["host-node-pako.js", "host-node-better-sqlite3.js", "host-node-node-sqlite3.js", "host-node-lmdb.js", "host-node-parcel.js", "host-node-sharp.js", "host-node-password-hash.js", "host-node-extract-zip.js", "host-node-node-pty.js", "host-node-node-addon-system.js", "host-node-prisma-engine.js", "host-node-coverage.js", "host-node-inspector.js"];

/** The files an asset message may ask for: wasm builds a process loads when it first needs one (node:sqlite's, zlib's brotli and zstd), host-node.js's chunks. */
export const HOST_ASSETS: readonly string[] = ["sqlite3.wasm", "brotli.wasm", "zstd.wasm", ...HOST_CHUNKS];

/** An asset message's answer in ctl, in the layout of a SyncResult: its bytes as the one segment, or why there are none. */
export type AssetResult = { size: number } | { error: string };

/**
 * A SubtleCrypto call (importKey, exportKey, generateKey, sign, verify, encrypt, decrypt, deriveBits); an argument
 * { ref: i, part? } is call i's result (a CryptoKey, or a key pair's publicKey / privateKey).
 */
export interface WebCryptoCall {
  op: string;
  args: unknown[];
}

/** A crypto message's answer in ctl: each call's result (ArrayBuffers as { b64 }, JWKs, booleans; CryptoKeys null), or the first error. */
export type CryptoResult = { results: unknown[] } | { error: { name: string; message: string } };

/** A udp-bind's answer in ctl: the socket and its port, or an errno (EADDRINUSE, EADDRNOTAVAIL). */
export type UdpBindResult = { sid: number; port: number } | { error: number };

/** To a host process: a datagram for its socket sid, from a host process's socket. */
export type UdpToWorker = { type: "udp-message"; sid: number; data: Uint8Array; from: { address: string; family: 4 | 6; port: number } };

/** A unix-listen's answer in ctl. */
export type UnixListenResult = { req: number } | { error: number };

/**
 * To a host process for its unix sockets: a connection to its listener `req` (one end of a MessageChannel whose other
 * end the connecting process got), its connect's answer, a connection whose other process is gone.
 */
export type UnixToWorker =
  | { type: "unix-accept"; req: number; cid: number; port: MessagePort }
  | { type: "unix-connected"; id: number; cid: number; port: MessagePort }
  /** errno: the guest's (a negative Linux errno), when the agent tried there too (`guest`, agents with host-unix). */
  | { type: "unix-connected"; id: number; error: "ECONNREFUSED"; errno?: number; guest?: true }
  | { type: "unix-gone"; cid: number };

/** On a guest child's port, from its owner (a node child's stdin is its pipe; kill goes to the controller). */
export type OwnerToGuestChild = { type: "stdin"; data: Uint8Array; ack?: boolean } | { type: "stdin-end" } | { type: "kill"; signal: string } | { type: "out-ack"; bytes: number };
/** On a guest child's port, to an owner that acknowledges its output (ChildSpec.outAcks): stdin writes marked ack are. */
export type GuestChildAcks = { type: "acks" } | { type: "stdin-ack" };

/**
 * StartMessage.outCredit: Int32 [0] the bytes of out messages the owner took (wrapping), [1] 1 once nobody takes
 * them any more (a detached child's owner gone): the process's writes wait while OUT_WINDOW bytes are not taken.
 */
export const OUT_WINDOW = 1 << 20;
export function outCredit(): SharedArrayBuffer {
  return new SharedArrayBuffer(8);
}
/** The owner took bytes of a process's out messages (StartMessage.outCredit). */
export function outTaken(credit: SharedArrayBuffer | undefined, bytes: number): void {
  if (!credit || !bytes) return;
  const i = new Int32Array(credit);
  Atomics.add(i, 0, bytes);
  Atomics.notify(i, 0);
}
/** Nobody takes a process's out messages any more: its writes do not wait. */
export function outUntaken(credit: SharedArrayBuffer | undefined): void {
  if (!credit) return;
  const i = new Int32Array(credit);
  Atomics.store(i, 1, 1);
  Atomics.notify(i, 0);
}

/**
 * A signal delivered to a handler of a process with a signal word, before
 * it is posted: Int32 [0] the signal (the program clears it), [1] one more (a read of stdin that waits ends with EINTR).
 */
export function markSignal(word: Int32Array | undefined, signum: number): void {
  if (!word) return;
  Atomics.store(word, 0, signum);
  Atomics.add(word, 1, 1);
  Atomics.notify(word, 1);
}

/**
 * spawnSync result in BootMessage.ctl: Int32 [0] set to 1 when done, [1] bytes used; from byte 8
 * [u32 json length][json SyncResult][segments], each segment's bytes in order.
 */
export const SYNC_HEADER = 8;

/** listen's answer in ctl, in the layout of a SyncResult without segments. */
export type ListenResult = { port: number; req: number } | { error: number };

/** kill-pid's answer, as kill(2)'s: errno 0, or ESRCH (no such process), EPERM, EINVAL. */
export type KillResult = { errno: number };

/** guest-which's answer: whether the guest has one of the candidates (a file with an x bit). */
export type WhichResult = { found: boolean };

/** A host process as /proc shows it (proc-info's, with the controller's pid, ppid and identity). */
export interface ProcEntry {
  pid: number;
  ppid: number;
  uid: number;
  gid: number;
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  start?: number;
  /**
   * On a host terminal (docs/design/host-terminal.md, 3.3): its process group, its session (the terminal's process's
   * pid), the terminal's device number (/proc's tty_nr: a pts of its session's) and its foreground process group.
   */
  pgid?: number;
  sid?: number;
  tty?: number;
  tpgid?: number;
}

/**
 * A tree as a Worker gets it: its buffer, or a deferred tree's (addTree's DeferredHostTree), whose files' data comes in
 * parts: each part's offset in buf (a Float64Array's buffer), its state (an Int32Array's: 0 not in yet, 1 in, 2 its load
 * failed), and the id a Worker asks for a part with (tree-want). host-exec's ro-tree.js reads it.
 */
export type WireTree = SharedArrayBuffer | { buf: SharedArrayBuffer; id: number; state: SharedArrayBuffer; offsets: SharedArrayBuffer };

/** proc's answer: `pids`; `get`: the process, none when it is not a host process; `tcp`: the listening sockets. */
export type ProcResult = { pids: number[] } | { proc?: ProcEntry } | { sockets: { address: string; port: number; pid: number; uid: number; inode: number }[] } | { fds: { fd: number; target: string }[] };

/** A reserve's answer: granted (over: alone above the budget), or why not. */
export type ReserveResult = { granted: true; over?: boolean } | { error: string };

/**
 * The pod's FIFOs' pipes (boot's fifos, host-exec's src/fifo.js): FIFO_SLOTS slots of FIFO_SLOT bytes, each FIFO_WORDS
 * Int32s (the locks, the opens so far, the readers and writers now) then a pipe (pipe.js) of 64 KiB, Linux's pipe size.
 */
export const FIFO_SLOTS = 32, FIFO_WORDS = 8, FIFO_SLOT = FIFO_WORDS * 4 + 16 + (1 << 16);

/** A fifo-open's answer: its end, its pipe's slot, and what an open that waits waits for (the word, its value). */
export type FifoResult = { id: number; slot: number; wait?: number; seen?: number } | { errno: number };

export interface SyncResult {
  pid: number;
  status: number | null;
  signal: string | null;
  /** Negative errno (ENOBUFS, ETIMEDOUT, ENOENT), when it failed. */
  error?: number;
  /** [kind, length]: kind 1 / 2 the pipes, -1 / -2 output the parent writes to its own fd (-n: its fd n). */
  segs: [number, number][];
  /** A host child's input it did not read (what is still in its stdin pipe): the offset of a file the input was. */
  stdinLeft?: number;
}

/** A WebAssembly.Memory alive in a host Worker (bytes; initial and maximum as its limits say, null where unknown). */
export interface HostMemWasm {
  /** The package (or script) that made it, else that of the module using it; null when the stack does not tell (WebKit). */
  label: string | null;
  /** Made by new WebAssembly.Memory, a module's own (an instance's export), or imported (another Worker made it). */
  origin: "new" | "instance" | "import";
  shared: boolean;
  initial: number | null;
  maximum: number | null;
  /** Its buffer's byteLength now. */
  bytes: number;
}

/** A host Worker's memory: whose it is, its JS heap where the engine tells it (Chromium), its wasm Memories. */
export interface HostMemWorkerReport {
  /** A pre-warmed Worker that started nothing yet. */
  warm?: boolean;
  pid?: number;
  ppid?: number;
  argv?: string[];
  /** A worker_threads thread: its threadId and name. */
  tid?: number;
  name?: string;
  uptimeMs: number;
  heap: { used: number; total: number; limit: number } | null;
  memories: HostMemWasm[];
  /** Its Web Workers (napi-rs substitutes' threads, light threads), not terminated. */
  webWorkers: number;
}
