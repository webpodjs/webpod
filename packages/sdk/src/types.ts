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
  /** Allocate a PTY. stderr is merged into stdout when set. */
  pty?: boolean | PtySize;
  /** Data piped to the process; stdin is closed when it ends. Without it, `process.stdin` is writable. */
  stdin?: ReadableStream<Uint8Array> | Uint8Array | string;
}

export interface ExitStatus {
  /** Exit code, or null when killed by a signal. */
  code: number | null;
  signal: Signal | null;
}

export interface PodProcess {
  readonly pid: Promise<number>;
  readonly stdin: WritableStream<Uint8Array>;
  readonly stdout: ReadableStream<Uint8Array>;
  /** Empty stream when a PTY is allocated. */
  readonly stderr: ReadableStream<Uint8Array>;
  /** Resolves when the process exits; rejects when it could not be started. */
  readonly exit: Promise<ExitStatus>;
  kill(signal?: Signal): Promise<void>;
  resize(size: PtySize): Promise<void>;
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

export interface PodFs {
  readFile(path: string): Promise<Uint8Array>;
  readFile(path: string, encoding: "utf8"): Promise<string>;
  writeFile(path: string, data: Uint8Array | string, options?: { mode?: number }): Promise<void>;
  readdir(path: string): Promise<DirEntry[]>;
  mkdir(path: string, options?: { recursive?: boolean; mode?: number }): Promise<void>;
  rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
  stat(path: string): Promise<Stat>;
}

export interface BackendSpawnRequest {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  pty?: PtySize;
}

/** Process handle returned by a backend; stdin is always writable. */
export interface BackendProcess extends Omit<PodProcess, "stdin"> {
  readonly stdin: WritableStream<Uint8Array>;
}

/**
 * What a Pod runs on. The default backend (QEMU-Wasm engine + guest agent) is wired in by
 * webpod-host; tests and E2E harness setup can pass their own, e.g. `createMemoryBackend()`.
 */
export interface PodBackend {
  readonly fs: PodFs;
  spawn(request: BackendSpawnRequest): BackendProcess;
  dispose(): Promise<void>;
}

export type IsolationMode = "iso" | "noiso";

export interface BootOptions {
  /** Built-in image name or OCI reference. */
  image?: string;
  /** Guest RAM, e.g. `"256MiB"`, `"1GiB"` or bytes. Default 512MiB. */
  memory?: string | number;
  /** vCPUs. Values above 1 require cross-origin isolation. Default 1. */
  cpus?: number;
  /** Persistent volume name (OPFS). */
  persist?: string;
  /**
   * `"auto"` (default) uses iso mode when the page is cross-origin isolated and noiso otherwise;
   * `"require"` fails without isolation.
   */
  isolation?: "auto" | "require";
  /** Custom backend; skips the default engine. */
  backend?: PodBackend | ((config: PodConfig) => PodBackend | Promise<PodBackend>);
}

export interface PodConfig {
  image: string;
  memoryBytes: number;
  cpus: number;
  persist: string | null;
  mode: IsolationMode;
}
