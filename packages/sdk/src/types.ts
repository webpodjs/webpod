/** Signals deliverable to guest processes. */
export type Signal = "SIGHUP" | "SIGINT" | "SIGQUIT" | "SIGKILL" | "SIGUSR1" | "SIGUSR2" | "SIGTERM" | "SIGCONT" | "SIGSTOP" | "SIGTSTP" | "SIGWINCH";

export const SIGNAL_NUMBERS: Record<Signal, number> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGKILL: 9,
  SIGUSR1: 10,
  SIGUSR2: 12,
  SIGTERM: 15,
  SIGCONT: 18,
  SIGSTOP: 19,
  SIGTSTP: 20,
  SIGWINCH: 28,
};

export interface PtySize {
  cols: number;
  rows: number;
}

export interface SpawnOptions {
  cwd?: string;
  /** Merged over the image's default environment. */
  env?: Record<string, string>;
  /** Allocate a PTY. stderr is merged into stdout when set; `TERM` is `xterm-256color` unless `env` has one. */
  pty?: boolean | PtySize;
  /** `uid[:gid]` or `name[:group]`; defaults to the image's user. */
  user?: string;
  /** Data piped to the process; stdin is closed when it ends. Without it, `process.stdin` is writable. */
  stdin?: ReadableStream<Uint8Array> | Uint8Array | string;
  /**
   * Bytes of each output stream (stdout, stderr) held for the app. A stream nothing reads (no `getReader`, `for await`,
   * `pipeTo` or `Response` on it, or its reader released) does not hold the process up: past that much, the oldest of
   * what it wrote is dropped (counted in `dropped`). Once something reads it, the process waits while that much is not
   * read, as a pipe's writer. Default `BootOptions.outputBuffer` (1 MiB); `Infinity` drops nothing.
   */
  outputBuffer?: number;
  /**
   * An IPC channel to the process, as node's `fork()` gives its child: the process has `process.send` and
   * `process.on("message")`, the app `PodProcess.ipc`. Messages are JSON (node's default `serialization`). Only a host
   * node process has one: a spawn that would run elsewhere (in the guest, a tool's program, the host shell) fails with
   * `UNSUPPORTED`.
   */
  ipc?: boolean;
}

export interface ExecOptions extends SpawnOptions {
  /**
   * Bytes of stdout, and of stderr, collected at most. Past it the process is killed (SIGKILL) and `exec` rejects with
   * ENOBUFS, unless `truncate`. Default 16 MiB; `Infinity`: no limit.
   */
  maxBuffer?: number;
  /** `"tail"`: past `maxBuffer`, keep the last `maxBuffer` bytes and let the process run on (the result's `dropped`). */
  truncate?: "tail";
}

/** Bytes of a process's output that did not reach the app. */
export interface DroppedOutput {
  stdout: number;
  stderr: number;
}

export interface ExitStatus {
  /** Exit code, or null when killed by a signal. */
  code: number | null;
  signal: Signal | null;
  /** Only when some output did not reach the app: `PodProcess.dropped` at the exit (for `pod.exec`, what `truncate` cut). */
  dropped?: DroppedOutput;
}

export interface PodProcess {
  readonly pid: Promise<number>;
  readonly stdin: WritableStream<Uint8Array>;
  readonly stdout: ReadableStream<Uint8Array>;
  /** Empty stream when a PTY is allocated. */
  readonly stderr: ReadableStream<Uint8Array>;
  /** Resolves when the process exits; rejects when it could not be started. */
  readonly exit: Promise<ExitStatus>;
  /** Bytes of its output dropped so far: past `outputBuffer` while nothing read the stream, or after its reader cancelled it. */
  readonly dropped: DroppedOutput;
  kill(signal?: Signal): Promise<void>;
  resize(size: PtySize): Promise<void>;
  /** Where it runs: "host" for a host node process (`Pod.boot({ hostExec })`), else "guest". */
  readonly runner?: "guest" | "host";
  /** Its IPC channel, when it was spawned with `ipc: true`. */
  readonly ipc?: ProcessIpc;
}

/**
 * The app's end of a process's IPC channel (`SpawnOptions.ipc`), as node's `ChildProcess` has it: what one side
 * `send`s, the other gets as a `message`, in order. Messages are JSON values (an `undefined` property is left out, as
 * `JSON.stringify` does). The channel ends when either side disconnects or the process exits (`disconnect`); messages
 * sent after that are dropped.
 */
export interface ProcessIpc {
  /** Sends one message; dropped once the channel ended. A value `JSON.stringify` cannot write throws. */
  send(message: unknown): void;
  /** Ends the channel: the process's `process.on("disconnect")`, as node's `child.disconnect()`. */
  disconnect(): void;
  /** Whether messages still go: false once either side ended the channel. */
  readonly connected: boolean;
  /** A message from the process (its `process.send`); returns the unsubscribe. */
  on(event: "message", listener: (message: unknown) => void): () => void;
  /** The channel ended (either side, or the process exited); returns the unsubscribe. */
  on(event: "disconnect", listener: () => void): () => void;
}

export interface ExecResult extends ExitStatus {
  stdout: string;
  stderr: string;
}

export type FileType = "file" | "dir" | "symlink" | "other";

export interface Stat {
  type: FileType;
  size: number;
  mode: number;
  /** Milliseconds since the epoch. */
  mtime: number;
}

export interface DirEntry {
  name: string;
  type: FileType;
}

export type FsEventType = "create" | "modify" | "delete" | "overflow";

export interface FsEvent {
  /** `overflow`: events were lost below `path`; rescan it. */
  type: FsEventType;
  path: string;
}

export interface FsWatcher {
  close(): Promise<void>;
}

export interface FsWatchOptions {
  /** Changes in subdirectories too. */
  recursive?: boolean;
  /**
   * Globs of paths whose changes the listener is not called with: a change is left out when its path relative to the
   * watched one (the absolute path for a glob that starts with `/`), or one of its directories, matches one. `*`
   * and `?` match within a path segment (names starting with `.` too), a `**` segment any number of segments,
   * `[abc]` / `[!abc]` one character, `{a,b}` either. A `**` segment then `node_modules` leaves out every
   * node_modules tree; the SDK's README has examples.
   */
  exclude?: string[];
}

/** Guest file system. Paths are absolute guest paths. */
export interface PodFs {
  readFile(path: string): Promise<Uint8Array>;
  readFile(path: string, encoding: "utf8"): Promise<string>;
  /** Streams a file in chunks, fetching the next chunk only as it is read. */
  createReadStream(path: string): ReadableStream<Uint8Array>;
  /**
   * Creates or truncates. A stream is written chunk by chunk as it arrives. `durable` (default
   * true): resolves once the file is on storage, so a reload right after keeps it (the guest
   * fsyncs it and its directory; the shared workspace syncs); `false` leaves that to the guest's
   * writeback (a few seconds), for many small writes.
   */
  writeFile(path: string, data: Uint8Array | string | ReadableStream<Uint8Array>, options?: { mode?: number; durable?: boolean }): Promise<void>;
  readdir(path: string): Promise<DirEntry[]>;
  mkdir(path: string, options?: { recursive?: boolean; mode?: number }): Promise<void>;
  rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
  /** Follows symlinks. */
  stat(path: string): Promise<Stat>;
  lstat(path: string): Promise<Stat>;
  rename(from: string, to: string): Promise<void>;
  chmod(path: string, mode: number): Promise<void>;
  symlink(target: string, path: string): Promise<void>;
  readlink(path: string): Promise<string>;
  /**
   * Calls `listener` with batches of coalesced changes under `path`. The shared workspace and the host shares
   * deliver a batch at most every 30 ms or so, however many changes it holds.
   */
  watch(path: string, listener: (events: FsEvent[]) => void, options?: FsWatchOptions): Promise<FsWatcher>;
  /**
   * Everything written so far on storage: a barrier after writes with `durable: false`
   * (`importTar` writes so, then syncs once). Optional: a PodFs without it writes durably.
   */
  sync?(): Promise<void>;
}

export interface BackendSpawnRequest {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  pty?: PtySize;
  user?: string;
  /**
   * The backend's end of the process's IPC channel (`SpawnOptions.ipc`): bytes of node's channel both ways, as
   * `{ type: "ipc", data: Uint8Array }` and, once a side ended it, `{ type: "ipc-end" }`. A backend that cannot give
   * the process a channel refuses the spawn (`UNSUPPORTED`).
   */
  ipc?: MessagePort;
  /** Landlock layers that confine the process (a host process's landlock-run): only to a backend with `landlock`. */
  landlock?: import("./agent/protocol.js").LandlockLayerMsg[];
}

/**
 * Process handle returned by a backend; stdin is always writable. Its output may hold the process until it is read, as a
 * pipe's: pod.spawn takes it as `SpawnOptions.outputBuffer` says.
 */
export interface BackendProcess extends Omit<PodProcess, "stdin" | "dropped"> {
  readonly stdin: WritableStream<Uint8Array>;
}

/**
 * What a Pod runs on. The default backend (QEMU-Wasm engine + guest agent) is wired in by
 * webpod-host; tests and E2E harness setup can pass their own, e.g. `createMemoryBackend()`.
 */
export interface PodBackend {
  readonly fs: PodFs;
  /** Inbound networking (previews, pod.fetch, pod.net.connect): hands MessagePorts to the net Worker. */
  readonly net?: import("./net/protocol.js").NetPortSink | null;
  /** Guest console byte stream, when the backend has one. */
  readonly console?: { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> };
  spawn(request: BackendSpawnRequest): BackendProcess;
  /** Whether `spawn` gives a process the IPC channel of a request with `ipc` itself (an execution origin's backend does). */
  readonly spawnsIpc?: boolean;
  /** 9P sessions of the shared workspace for host processes (`Pod.boot({ hostExec })`). */
  readonly hostSessions?: import("./host-exec/controller.js").HostSessions | null;
  /** Sockets of host processes through the guest's egress (the net Worker's host sockets). */
  readonly hostNet?: import("./host-exec/controller.js").HostNet | null;
  /** Host processes' ports held in the guest and forwarded to them (agents with `host-listen`). */
  readonly hostListen?: import("./host-exec/controller.js").HostGuestPorts | null;
  /** Host processes' unix sockets bound in the guest, guest programs' sockets reached (agents with `host-unix`). */
  readonly hostUnix?: import("./host-exec/controller.js").HostGuestUnix | null;
  /** Whether spawn confines a process to its request's `landlock` itself (agents with `landlock`). */
  readonly landlock?: boolean;
  /** Read-only trees in the guest (the FS Worker's `webpod-trees` share, once the guest is up), else null. */
  readonly hostTrees?: import("./host-exec/controller.js").HostGuestTrees | null;
  /** The guest's node shim (agents with `host-exec`): HostSpawn and its stdio. */
  readonly hostMode?: import("./agent/backend.js").HostModeChannel | null;
  /**
   * kill(2) in the guest with user `uid`'s permission (0: the agent's; agents with `kill`): `signal` 0 only checks,
   * a pid below -1 is a process group. 0 or the errno.
   */
  readonly killPid?: ((pid: number, signal: number, uid: number) => Promise<number>) | null;
  /** `pod.on("agent-restart")`, for backends with a guest agent: unsubscribes when called. */
  onAgentRestart?(listener: (event: AgentRestart) => void): () => void;
  /**
   * A backend handed out before its guest is up (a staged boot, docs/design/staged-boot.md): where the guest is, a
   * listener for when it is up (`guest` waits for what it returns), and that promise. Absent: the guest is up.
   */
  readonly guestState?: "booting" | "ready" | "failed" | "none";
  onGuest?(listener: () => unknown): () => void;
  readonly guest?: Promise<void>;
  /** Each change of guestState (`pod.on("guest-state")`). */
  onGuestState?(listener: (state: "booting" | "ready" | "failed" | "none") => void): () => void;
  /** A backend of a pod booted with `guest: "on-demand"`: boots its guest (`pod.attachGuest()`). */
  attachGuest?(): Promise<void>;
  /**
   * A backend handed out before its host stage is done (`waitFor: "workspace"`): resolves once the net Worker has
   * started (host processes and `pod.net` wait for it), rejects with why it did not. Absent: done.
   */
  readonly hostStage?: Promise<void>;
  /** The pod CA certificate, before the guest has it installed ("" without one). */
  readonly podCa?: Promise<string>;
  /**
   * Listening ports the backend knows of (`pod.net.on("listen")`): the guest's (agents with `listen-watch`), or, an
   * execution origin's backend, all of the pod's. The host processes' of this page come from its hostExec.
   */
  readonly listens?: PodListens | null;
  /**
   * `deleteStorage`: the pod's storage is deleted once it is disposed. An execution origin's backend deletes it there;
   * a local one does not store what it keeps for the pod's next boot (a boot snapshot's RAM), and `Pod.dispose` deletes it.
   */
  dispose(options?: { deleteStorage?: boolean }): Promise<void>;
}

/** A TCP port a process of the pod listens on (`pod.net.on("listen")`, `pod.net.listening()`). */
export interface PodListen {
  port: number;
  /** The address it listens on, as the process gave it: "0.0.0.0", "::", "127.0.0.1", "::1" (a name: as given). */
  address: string;
  /** Where the process runs. */
  runner: "host" | "guest";
  /** Its pid, null when not known. A host process the guest's node shim started has the shim's (a guest pid). */
  pid: number | null;
  /** Its command line, space-separated, when known (best effort). */
  command?: string;
  /** A host process's inspector port (node --inspect): a debugger's, which pod.net.expose refuses. */
  inspector?: true;
}

/** A listener that came (`listen`) or went (`close`): a close carries the fields of its listen. */
export interface PodListenChange extends PodListen {
  type: "listen" | "close";
}

/**
 * Where listening ports come from (the host processes', the guest's): while watched, the current ones as `listen`,
 * then each change; `snapshot` asks once without watching. Entries are keyed by runner, address and port.
 */
export interface PodListens {
  watch(listener: (change: PodListenChange) => void): () => void;
  snapshot(): Promise<PodListen[]>;
}

/**
 * `pod.on("agent-restart")`: the guest agent started a new session (it was killed, ran out of memory, or its stream
 * broke). What it ran has ended: those processes' `exit` and what else waited for the agent rejected with
 * `AGENT_RESTARTED`; the pod goes on with the new session unless `final`.
 */
export interface AgentRestart {
  /** The new session: 2 at the first restart. */
  session: number;
  /** Processes of the last session that ended with it. */
  ended: number;
  /**
   * The pod does not go on: every later call fails with `AGENT_RESTARTED` (the agent restarted 4 times within a
   * minute, came back as another agent, or is too old to take a new session).
   */
  final: boolean;
  reason: string;
}

export type IsolationMode = "iso" | "noiso";

export interface BootOptions {
  /**
   * The pod's image. A built-in one by name (`base`, `node`, `node-fast`, `python`, or `webpod/<name>`) with no
   * `engine.fs` of the app's (or one given as data without `init.imageUrl`) is the execution origin's copy of it
   * (`images/<name>/` next to its `sdk/`): its disk, host shares, boot snapshots, `hostExec.guestPath` and `tools`,
   * on that origin's engine, FS and net Workers, each unless the options give it. Such a pod runs in
   * `Pod.defaultExecutionOrigin` unless `executionOrigin` says otherwise or the app gives an engine of its own
   * (`engine.manifestUrl`, `engine.fs`), with which `image` is only the pod's label (`pod.config.image`).
   */
  image?: string;
  /** Guest RAM, e.g. `"256MiB"`, `"1GiB"` or bytes. Default 512MiB. */
  memory?: string | number;
  /** vCPUs. Values above 1 require cross-origin isolation. Default 1. */
  cpus?: number;
  /** Persistent volume name (OPFS). */
  persist?: string;
  /**
   * Nothing of the pod is kept in the origin's storage: its data disk, workspace and host shares are in memory, as its
   * snapshots' index (the boot snapshot's import too), and it holds none of the pod's locks: another tab's pod of the id
   * is another pod. Its pod CA is this boot's, its preview ids this page's. `maxBytes`: what the workspace and $HOME may
   * hold each (ENOSPC past it; default: no limit but the browser's memory). Its image's and boot snapshot's chunks go to
   * the origin's shared caches, which a later pod of the image reads instead of downloading them; `cache: false`: in
   * memory too, so the pod writes nothing to the origin's storage. Needs `engine.fs`, given as data (`{ url, init }`)
   * or with `ephemeral` in its init (`fsWorker(url, { ...init, ephemeral: true })`); not with `persist`.
   */
  ephemeral?: boolean | { maxBytes?: number; cache?: boolean };
  /**
   * `"auto"` (default) uses iso mode when the page is cross-origin isolated and noiso otherwise;
   * `"require"` fails without isolation.
   */
  isolation?: "auto" | "require";
  /**
   * Boot a real guest with this engine build (webpod-host). `fs` and `net` may also be given as
   * data (`{ url, init, options }` / `{ url, options }`, the arguments of fsWorker / netWorker):
   * required with `executionOrigin`, where functions cannot be passed.
   */
  engine?: import("./host/backend.js").EngineOptions | import("./exec/options.js").ExecutionEngineOptions;
  /**
   * URL of dist/exec-frame.html on a site of its own (the execution origin): the pod (engine, FS
   * and net Workers, guest agent) runs in a hidden cross-origin iframe there, and this page talks
   * to it over one MessagePort. The pod's code and its storage then live apart from the app's:
   * it cannot read the app's OPFS, IndexedDB, cookies or DOM. Worker and engine URLs are resolved
   * against that page; only `engine.onLog`, `engine.onConsole`, the Workers' `options.onLog`
   * and `network.relay.getToken` may be functions. Pods with the same URL share one frame.
   * `{key}` as the first label of its host name (`https://{key}.webpodexec.top/...`,
   * `NAMESPACED_EXECUTION_ORIGIN`) is this page's key (`executionKey(location.origin)`): an
   * execution origin of this page's own, whose storage other pages of the same top-level site
   * do not share. Unset: the pod runs in this page, unless it has `hostExec.node`: then in
   * `Pod.defaultExecutionOrigin`, so that the code npm installs runs apart from the app.
   * `false`: in this page, host processes too (only for code you trust). docs/deploy.md,
   * "Execution origin".
   */
  executionOrigin?: string | false;
  /** Guest networking (egress routes, CORS proxy, relay); needs `engine.net` (netWorker). */
  network?: import("./net/options.js").NetworkOptions;
  /**
   * Experimental: run node, npm and npx on the host instead of in the guest (needs cross-origin
   * isolation and a shared workspace). Off by default; `pod.hostExec.status` tells whether it is on.
   * With `node`, the pod runs in an execution origin unless `executionOrigin` says otherwise.
   */
  hostExec?: import("./host-exec/controller.js").HostExecOptions;
  /**
   * Tool packages the pod gets launchers for (`pod.tools.register`), downloaded on their first use: an
   * image's build.json `tools` (the Vite plugin's bootPod passes them). Needs an image with wpm (node,
   * node-fast).
   */
  tools?: import("./tools.js").ToolLock[];
  /** Custom backend; skips the engine. */
  backend?: PodBackend | ((config: PodConfig) => PodBackend | Promise<PodBackend>);
  /** `SpawnOptions.outputBuffer` of this pod's processes unless their spawn says otherwise. Default 1 MiB. */
  outputBuffer?: number;
  /**
   * When `Pod.boot` resolves (docs/design/staged-boot.md): `"guest"` (default) once the guest is up; `"host"` once the
   * pod's devices are (the workspace in `pod.fs`, host processes, their ports), the guest booting on: what needs it
   * waits for it (`pod.ready.guest`, `pod.guestState`); `"workspace"` once the FS Worker serves the workspace and the
   * host shares in `pod.fs`, the net Worker and host processes starting on (`pod.ready.host`): processes and
   * `pod.net` wait for them, `pod.hostExec.status.node` is `"starting"` meanwhile. The same for a backend without stages.
   */
  waitFor?: "workspace" | "host" | "guest";
  /**
   * `false`: a host-only pod (docs/design/host-only.md): no engine and no guest, host processes only (node, npm, npx,
   * `sh -c` of the host shell's subset, wasm programs) on the FS Worker's workspace and host shares and the net Worker.
   * Needs `hostExec.node` and `engine.fs` (with a workspace, its init without an image); `engine.net` for networking.
   * What needs the guest fails at once with `UNSUPPORTED`. Default true.
   * `"on-demand"` (docs/design/attach-guest.md): a host-only pod until `pod.attachGuest()` boots its guest into it (the
   * host processes running on); it takes a full pod's options (`engine.manifestUrl`, `image`, `bootSnapshot`, ...).
   */
  guest?: boolean | "on-demand";
}

export interface PodConfig {
  image: string;
  memoryBytes: number;
  cpus: number;
  persist: string | null;
  mode: IsolationMode;
  /** Values the caller left to their defaults (an engine boot snapshot may supply them). */
  defaults?: { memory?: boolean; cpus?: boolean };
  /** false: a host-only pod; "on-demand": one until `pod.attachGuest()` (BootOptions.guest). */
  guest?: false | "on-demand";
  /** An ephemeral pod (BootOptions.ephemeral): nothing of it kept. */
  ephemeral?: true;
}
