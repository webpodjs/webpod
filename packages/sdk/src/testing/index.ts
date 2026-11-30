import { WebPodError } from "../errors.js";
import type {
  BackendProcess,
  BackendSpawnRequest,
  DirEntry,
  ExitStatus,
  FileType,
  FsEvent,
  FsWatcher,
  PodBackend,
  PodFs,
  PtySize,
  Signal,
  Stat,
} from "../types.js";

type Node =
  | { type: "file"; data: Uint8Array; mode: number; mtime: number }
  | { type: "symlink"; target: string; mode: number; mtime: number }
  | { type: "dir"; children: Map<string, Node>; mode: number; mtime: number };

function parentPath(path: string): string {
  return `/${split(path).slice(0, -1).join("/")}`;
}

function split(path: string): string[] {
  if (!path.startsWith("/")) throw new WebPodError("EINVAL", `path must be absolute: ${path}`);
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts;
}

function joinPath(cwd: string, path: string): string {
  return path.startsWith("/") ? path : `${cwd.replace(/\/$/, "")}/${path}`;
}

class MemoryFs implements PodFs {
  readonly root: Node = { type: "dir", children: new Map(), mode: 0o755, mtime: Date.now() };
  #watchers = new Set<{ prefix: string; recursive: boolean; listener: (events: FsEvent[]) => void }>();

  #emit(type: FsEvent["type"], path: string): void {
    const norm = `/${split(path).join("/")}`;
    for (const w of this.#watchers) {
      const inside = norm === w.prefix || norm.startsWith(w.prefix === "/" ? "/" : `${w.prefix}/`);
      const direct = parentPath(norm) === w.prefix || norm === w.prefix;
      if (inside && (w.recursive || direct)) queueMicrotask(() => w.listener([{ type, path: norm }]));
    }
  }

  /** Follows a final symlink (one level is enough for tests). */
  #follow(path: string): Node {
    const node = this.lookup(path);
    if (node.type !== "symlink") return node;
    const target = node.target.startsWith("/") ? node.target : `${parentPath(path)}/${node.target}`;
    return this.lookup(target);
  }

  lookup(path: string): Node {
    let node = this.root;
    for (const part of split(path)) {
      if (node.type !== "dir") throw new WebPodError("ENOTDIR", path);
      const next = node.children.get(part);
      if (!next) throw new WebPodError("ENOENT", path);
      node = next;
    }
    return node;
  }

  #parent(path: string): { dir: Extract<Node, { type: "dir" }>; name: string } {
    const parts = split(path);
    const name = parts.pop();
    if (name === undefined) throw new WebPodError("EINVAL", `not allowed on /: ${path}`);
    const dir = this.lookup(`/${parts.join("/")}`);
    if (dir.type !== "dir") throw new WebPodError("ENOTDIR", path);
    return { dir, name };
  }

  readFile(path: string): Promise<Uint8Array>;
  readFile(path: string, encoding: "utf8"): Promise<string>;
  async readFile(path: string, encoding?: "utf8"): Promise<Uint8Array | string> {
    const node = this.#follow(path);
    if (node.type !== "file") throw new WebPodError("EISDIR", path);
    return encoding === "utf8" ? new TextDecoder().decode(node.data) : node.data.slice();
  }

  createReadStream(path: string): ReadableStream<Uint8Array> {
    return new ReadableStream({
      start: async (controller) => {
        try {
          controller.enqueue(await this.readFile(path));
          controller.close();
        } catch (e) {
          controller.error(e);
        }
      },
    });
  }

  async sync(): Promise<void> {}

  async writeFile(path: string, data: Uint8Array | string | ReadableStream<Uint8Array>, options: { mode?: number; durable?: boolean } = {}): Promise<void> {
    const { dir, name } = this.#parent(path);
    const existing = dir.children.get(name);
    if (existing?.type === "dir") throw new WebPodError("EISDIR", path);
    const bytes =
      typeof data === "string"
        ? new TextEncoder().encode(data)
        : data instanceof Uint8Array
          ? data.slice()
          : new Uint8Array(await new Response(data).arrayBuffer());
    dir.children.set(name, { type: "file", data: bytes, mode: options.mode ?? existing?.mode ?? 0o644, mtime: Date.now() });
    this.#emit(existing ? "modify" : "create", path);
  }

  async readdir(path: string): Promise<DirEntry[]> {
    const node = this.lookup(path);
    if (node.type !== "dir") throw new WebPodError("ENOTDIR", path);
    return [...node.children].map(([name, child]) => ({ name, type: child.type as FileType }));
  }

  async mkdir(path: string, options: { recursive?: boolean; mode?: number } = {}): Promise<void> {
    if (options.recursive) {
      let node = this.root;
      for (const part of split(path)) {
        if (node.type !== "dir") throw new WebPodError("ENOTDIR", path);
        let next = node.children.get(part);
        if (!next) {
          next = { type: "dir", children: new Map(), mode: options.mode ?? 0o755, mtime: Date.now() };
          node.children.set(part, next);
        }
        node = next;
      }
      if (node.type !== "dir") throw new WebPodError("EEXIST", path);
      return;
    }
    const { dir, name } = this.#parent(path);
    if (dir.children.has(name)) throw new WebPodError("EEXIST", path);
    dir.children.set(name, { type: "dir", children: new Map(), mode: options.mode ?? 0o755, mtime: Date.now() });
    this.#emit("create", path);
  }

  async rm(path: string, options: { recursive?: boolean; force?: boolean } = {}): Promise<void> {
    const { dir, name } = this.#parent(path);
    const node = dir.children.get(name);
    if (!node) {
      if (options.force) return;
      throw new WebPodError("ENOENT", path);
    }
    if (node.type === "dir" && node.children.size > 0 && !options.recursive) throw new WebPodError("ENOTEMPTY", path);
    dir.children.delete(name);
    this.#emit("delete", path);
  }

  #stat(node: Node): Stat {
    const size = node.type === "file" ? node.data.length : node.type === "symlink" ? node.target.length : 0;
    return { type: node.type, size, mode: node.mode, mtime: node.mtime };
  }

  async stat(path: string): Promise<Stat> {
    return this.#stat(this.#follow(path));
  }

  async lstat(path: string): Promise<Stat> {
    return this.#stat(this.lookup(path));
  }

  async rename(from: string, to: string): Promise<void> {
    const src = this.#parent(from);
    const node = src.dir.children.get(src.name);
    if (!node) throw new WebPodError("ENOENT", from);
    const dst = this.#parent(to);
    src.dir.children.delete(src.name);
    dst.dir.children.set(dst.name, node);
    this.#emit("delete", from);
    this.#emit("create", to);
  }

  async chmod(path: string, mode: number): Promise<void> {
    this.#follow(path).mode = mode & 0o7777;
    this.#emit("modify", path);
  }

  async symlink(target: string, path: string): Promise<void> {
    const { dir, name } = this.#parent(path);
    if (dir.children.has(name)) throw new WebPodError("EEXIST", path);
    dir.children.set(name, { type: "symlink", target, mode: 0o777, mtime: Date.now() });
    this.#emit("create", path);
  }

  async readlink(path: string): Promise<string> {
    const node = this.lookup(path);
    if (node.type !== "symlink") throw new WebPodError("EINVAL", `not a symlink: ${path}`);
    return node.target;
  }

  async watch(path: string, listener: (events: FsEvent[]) => void, options: { recursive?: boolean } = {}): Promise<FsWatcher> {
    this.lookup(path);
    const entry = { prefix: `/${split(path).join("/")}`, recursive: options.recursive ?? true, listener };
    this.#watchers.add(entry);
    return { close: async () => void this.#watchers.delete(entry) };
  }
}

interface Io {
  args: string[];
  cwd: string;
  env: Record<string, string>;
  fs: MemoryFs;
  stdin: AsyncIterable<Uint8Array>;
  out(text: string | Uint8Array): void;
  err(text: string): void;
  killed: Promise<Signal>;
}

type Builtin = (io: Io) => Promise<number | Signal>;

const BUILTINS: Record<string, Builtin> = {
  true: async () => 0,
  false: async () => 1,
  exit: async ({ args }) => Number(args[0] ?? 0) & 255,
  echo: async ({ args, out }) => {
    out(`${args.join(" ")}\n`);
    return 0;
  },
  pwd: async ({ cwd, out }) => {
    out(`${cwd}\n`);
    return 0;
  },
  env: async ({ env, out }) => {
    out(
      Object.entries(env)
        .map(([k, v]) => `${k}=${v}\n`)
        .join(""),
    );
    return 0;
  },
  cat: async ({ args, cwd, fs, stdin, out, err }) => {
    if (args.length === 0) {
      for await (const chunk of stdin) out(chunk);
      return 0;
    }
    let code = 0;
    for (const arg of args) {
      try {
        out(await fs.readFile(joinPath(cwd, arg)));
      } catch (e) {
        err(`cat: ${arg}: ${(e as WebPodError).code ?? e}\n`);
        code = 1;
      }
    }
    return code;
  },
  "wc-c": async ({ stdin, out }) => {
    let n = 0;
    for await (const chunk of stdin) n += chunk.length;
    out(`${n}\n`);
    return 0;
  },
  sleep: async ({ args, killed }) => {
    const ms = Number(args[0] ?? 0) * 1000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = new Promise<number>((resolve) => (timer = setTimeout(() => resolve(0), ms)));
    const result = await Promise.race([done, killed]);
    clearTimeout(timer);
    return result;
  },
};

class Pipe {
  #queue: Uint8Array[] = [];
  #closed = false;
  #wake: (() => void) | undefined;

  push(chunk: Uint8Array): void {
    this.#queue.push(chunk);
    this.#wake?.();
  }

  close(): void {
    this.#closed = true;
    this.#wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
    for (;;) {
      const chunk = this.#queue.shift();
      if (chunk) yield chunk;
      else if (this.#closed) return;
      else await new Promise<void>((resolve) => (this.#wake = resolve));
    }
  }
}

function output(): { stream: ReadableStream<Uint8Array>; write(data: string | Uint8Array): void; close(): void } {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
  const encoder = new TextEncoder();
  return {
    stream,
    write: (data) => {
      const bytes = typeof data === "string" ? encoder.encode(data) : data;
      if (bytes.length > 0) controller.enqueue(bytes);
    },
    close: () => controller.close(),
  };
}

let nextPid = 100;

class MemoryProcess implements BackendProcess {
  readonly pid: Promise<number>;
  readonly stdin: WritableStream<Uint8Array>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exit: Promise<ExitStatus>;
  readonly ptySizes: PtySize[] = [];
  #kill!: (signal: Signal) => void;
  #exited = false;

  constructor(fs: MemoryFs, req: BackendSpawnRequest, defaultEnv: Record<string, string>) {
    this.pid = Promise.resolve(nextPid++);
    if (req.pty) this.ptySizes.push(req.pty);
    const pipe = new Pipe();
    this.stdin = new WritableStream({ write: (chunk) => pipe.push(chunk), close: () => pipe.close(), abort: () => pipe.close() });
    const stdout = output();
    const stderr = req.pty ? stdout : output();
    this.stdout = stdout.stream;
    this.stderr = req.pty ? new ReadableStream({ start: (c) => c.close() }) : stderr.stream;
    const killed = new Promise<Signal>((resolve) => (this.#kill = resolve));
    const run = async (): Promise<ExitStatus> => {
      const builtin = BUILTINS[req.command === "wc" && req.args[0] === "-c" ? "wc-c" : req.command];
      const cwd = req.cwd ?? "/";
      const node = fs.lookup(cwd);
      if (node.type !== "dir") throw new WebPodError("ENOTDIR", cwd);
      let result: number | Signal;
      if (!builtin) {
        stderr.write(`${req.command}: command not found\n`);
        result = 127;
      } else {
        const args = req.command === "wc" ? req.args.slice(1) : req.args;
        const env = { ...defaultEnv, ...req.env };
        result = await Promise.race([builtin({ args, cwd, env, fs, stdin: pipe, out: stdout.write, err: stderr.write, killed }), killed]);
      }
      this.#exited = true;
      stdout.close();
      if (!req.pty) stderr.close();
      return typeof result === "number" ? { code: result, signal: null } : { code: null, signal: result };
    };
    this.exit = run();
  }

  async kill(signal: Signal = "SIGTERM"): Promise<void> {
    if (!this.#exited) this.#kill(signal);
  }

  async resize(size: PtySize): Promise<void> {
    this.ptySizes.push(size);
  }
}

export interface MemoryBackendOptions {
  env?: Record<string, string>;
  /** Inbound networking sink (for example a simulated net Worker in tests). */
  net?: import("../net/protocol.js").NetPortSink;
}

export interface MemoryBackend extends PodBackend {
  readonly disposed: boolean;
}

/**
 * In-memory backend for tests and E2E harness wiring: a JS file system and a handful of
 * builtin commands (echo, cat, true, false, exit, pwd, env, sleep, `wc -c`). Not a Linux guest.
 */
export function createMemoryBackend(options: MemoryBackendOptions = {}): MemoryBackend {
  const fs = new MemoryFs();
  const env = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/root", ...options.env };
  const procs = new Set<MemoryProcess>();
  let disposed = false;
  return {
    fs,
    net: options.net,
    get disposed() {
      return disposed;
    },
    spawn(req) {
      const proc = new MemoryProcess(fs, req, env);
      procs.add(proc);
      void proc.exit.finally(() => procs.delete(proc)).catch(() => {});
      return proc;
    },
    async dispose() {
      disposed = true;
      await Promise.all([...procs].map((p) => p.kill("SIGKILL")));
    },
  };
}
