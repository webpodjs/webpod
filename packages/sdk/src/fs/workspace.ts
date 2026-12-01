// Page-side PodFs for the shared /workspace, served by the FS Worker over a MessagePort
// (packages/fs-worker/src/rpc.js). Works while the pod is stopped: the FS Worker owns the data.
import { errnoError } from "../agent/fs.js";
import { WebPodError } from "../errors.js";
import type { DirEntry, FileType, FsEvent, FsWatcher, PodFs, Stat } from "../types.js";

/** Bytes per RPC for reads and writes. */
const CHUNK = 1 << 20;

interface WireError {
  code: string;
  errno: number;
  message: string;
}

type Reply = { id: number; ok: true; value: unknown } | { id: number; ok: false; error: WireError };

interface WireEvent {
  origin: "page" | "guest";
  type: "create" | "modify" | "delete";
  path: string;
}

interface WireStat {
  type: FileType;
  size: number;
  mode: number;
  mtime: number;
}

export interface WorkspaceFsOptions {
  /**
   * Called with changes made through this PodFs (or another page client), to replay them in the
   * guest. The replay of a create hides the file for a moment: the FS Worker holds page ops on a
   * path being replayed, and `settle()` (which the SDK runs before starting a guest process)
   * resolves once the changes made so far are replayed, so a process started right after sees them.
   * A promise resolving to true says the guest has replayed these events (and every earlier
   * batch): the FS Worker then needs no guest event to know it.
   */
  onPageChanges?: (events: FsEvent[]) => void | Promise<boolean | undefined> | undefined;
}

/** Ops that change the workspace: `settle()` waits for their replay. */
const MUTATING = new Set(["write", "mkdir", "rm", "rename", "chmod", "symlink"]);

export type WorkspaceFs = PodFs & {
  close(): void;
  /** Resolves once the guest has replayed the page changes made so far (at once without any). */
  settle(): Promise<void>;
};

function under(path: string, root: string, recursive: boolean): boolean {
  if (path === root) return true;
  const prefix = root.endsWith("/") ? root : `${root}/`;
  if (!path.startsWith(prefix)) return false;
  return recursive || !path.slice(prefix.length).includes("/");
}

function toStat(s: WireStat): Stat {
  return { type: s.type, size: s.size, mode: s.mode, mtime: s.mtime };
}

/** PodFs over the FS Worker port handed out by `fsWorker(...).openPort`. */
export function createWorkspaceFs(port: MessagePort, options: WorkspaceFsOptions = {}): WorkspaceFs {
  let nextId = 1;
  let closed = false;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>();
  const watchers = new Set<{ path: string; recursive: boolean; listener: (events: FsEvent[]) => void }>();

  // Page changes go to onPageChanges (the guest's replay) one batch at a time: those that come while a batch is
  // out go together in the next, so a host process writing thousands of files makes a few guest round trips, not
  // one per write. `queuedSeq`: the last seq of the queued ones, acknowledged once the guest has replayed them.
  let queued: FsEvent[] = [];
  let queuedSeq: number | undefined;
  let inFlight = false;
  const sendPageChanges = () => {
    if (inFlight || queued.length === 0) return;
    const batch = queued;
    const seq = queuedSeq;
    queued = [];
    queuedSeq = undefined;
    const done = options.onPageChanges?.(batch);
    if (typeof (done as Promise<unknown> | undefined)?.then !== "function") return;
    inFlight = true;
    void (done as Promise<boolean | undefined>)
      .then(
        (replayed) => {
          if (replayed && seq !== undefined && !closed) port.postMessage({ op: "replayed", args: [seq] });
        },
        () => {},
      )
      .finally(() => {
        inFlight = false;
        sendPageChanges();
      });
  };

  port.onmessage = ({ data }: MessageEvent) => {
    if (data?.type === "events") {
      const events = data.events as WireEvent[];
      const page = events.filter((e) => e.origin === "page").map(({ type, path }) => ({ type, path }));
      if (page.length) {
        queued.push(...page);
        if (data.seq !== undefined) queuedSeq = data.seq as number;
        sendPageChanges();
      }
      for (const w of watchers) {
        const mine = events.filter((e) => under(e.path, w.path, w.recursive)).map(({ type, path }) => ({ type, path }));
        if (mine.length) w.listener(mine);
      }
      return;
    }
    const reply = data as Reply;
    const p = pending.get(reply.id);
    if (!p) return;
    pending.delete(reply.id);
    if (reply.ok) p.resolve(reply.value);
    else p.reject(errnoError(reply.error.errno, reply.error.message));
  };
  port.start?.();

  const replayed = options.onPageChanges !== undefined;
  /** A change was made since the last `settle()`. */
  let unsettled = false;
  /** The last settle RPC: a `settle()` with nothing changed since waits for it too. */
  let settling: Promise<void> = Promise.resolve();
  /** Changes in progress: `settle()` waits for them first. */
  const changes = new Set<Promise<unknown>>();
  const change = <T>(p: Promise<T>): Promise<T> => {
    unsettled = true;
    changes.add(p);
    void p.then(
      () => changes.delete(p),
      () => changes.delete(p),
    );
    return p;
  };
  const call = <T>(op: string, ...args: unknown[]): Promise<T> => {
    if (closed) return Promise.reject(new WebPodError("DISPOSED", "workspace fs closed"));
    if (MUTATING.has(op)) unsettled = true;
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      const transfer = args.filter((a): a is Uint8Array => a instanceof Uint8Array).map((a) => a.buffer as ArrayBuffer);
      port.postMessage({ id, op, args }, transfer);
    });
  };

  async function writeChunks(path: string, chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, mode: number): Promise<void> {
    let offset = 0;
    let first = true;
    for await (const chunk of chunks) {
      for (let i = 0; i < chunk.length || (first && chunk.length === 0); i += CHUNK) {
        const part = chunk.slice(i, i + CHUNK); // a copy: its buffer is transferred (detached)
        const len = part.length;
        await call("write", path, offset, part, true, first, mode);
        offset += len;
        first = false;
        if (chunk.length === 0) break;
      }
    }
    if (first) await call("write", path, 0, new Uint8Array(0), true, true, mode);
  }

  /** The workspace's contents and metadata to storage (an FS Worker without the op: as it syncs). */
  const sync = () =>
    call("sync").then(
      () => {},
      (e: WebPodError) => {
        if (e.code !== "EINVAL") throw e;
      },
    );

  async function write(path: string, chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, opts: { mode?: number; durable?: boolean }) {
    await writeChunks(path, chunks, opts.mode ?? 0o644);
    if (opts.durable ?? true) await sync();
  }

  async function* streamChunks(stream: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array> {
    const reader = stream.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        yield value;
      }
    } finally {
      reader.releaseLock();
    }
  }

  async function mkdir(path: string, opts: { recursive?: boolean; mode?: number }): Promise<void> {
    const mode = opts.mode ?? 0o755;
    if (!opts.recursive || !replayed) {
      await call("mkdir", path, opts.recursive ?? false, mode);
      return;
    }
    // One level at a time below the deepest existing one: the FS Worker holds each mkdir until
    // its parent is replayed, so every level is replayed while still empty and recursive guest
    // watchers (watchdog, notify) watch it.
    const parts = path.split("/").filter(Boolean);
    const prefix = (n: number) => `/${parts.slice(0, n).join("/")}`;
    let have = parts.length;
    for (; have > 0; have--) {
      const st = await call<WireStat>("stat", prefix(have), true).catch((e: WebPodError) => {
        if (e.code === "ENOENT") return null;
        throw e;
      });
      if (st === null) continue;
      if (st.type !== "dir") throw errnoError(have === parts.length ? 17 : 20, `mkdir ${path}: ${prefix(have)} is not a directory`);
      break;
    }
    for (let i = have + 1; i <= parts.length; i++) {
      await call("mkdir", prefix(i), false, mode).catch((e: WebPodError) => {
        if (e.code !== "EEXIST") throw e;
      });
    }
  }

  const fs: WorkspaceFs = {
    readFile: (async (path: string, encoding?: "utf8") => {
      const size = (await call<WireStat>("stat", path, true)).size;
      let data: Uint8Array;
      if (size <= CHUNK) {
        data = await call<Uint8Array>("readFile", path);
      } else {
        data = new Uint8Array(size);
        let off = 0;
        while (off < size) {
          const part = await call<Uint8Array>("readAt", path, off, CHUNK);
          if (part.length === 0) break;
          data.set(part, off);
          off += part.length;
        }
        data = data.subarray(0, off);
      }
      return encoding === "utf8" ? new TextDecoder().decode(data) : data;
    }) as PodFs["readFile"],
    createReadStream(path) {
      let offset = 0;
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          const part = await call<Uint8Array>("readAt", path, offset, CHUNK);
          if (part.length === 0) controller.close();
          else {
            offset += part.length;
            controller.enqueue(part);
          }
        },
      });
    },
    writeFile(path, data, opts = {}) {
      if (typeof data === "string") return change(write(path, [new TextEncoder().encode(data)], opts));
      if (data instanceof Uint8Array) return change(write(path, [data], opts));
      return change(write(path, streamChunks(data), opts));
    },
    readdir: (path) => call<DirEntry[]>("readdir", path),
    mkdir: (path, opts = {}) => change(mkdir(path, opts)),
    rm: (path, opts = {}) => change(call("rm", path, opts.recursive ?? false, opts.force ?? false).then(() => {})),
    stat: async (path) => toStat(await call<WireStat>("stat", path, true)),
    lstat: async (path) => toStat(await call<WireStat>("stat", path, false)),
    rename: (from, to) => change(call("rename", from, to).then(() => {})),
    chmod: (path, mode) => change(call("chmod", path, mode).then(() => {})),
    symlink: (target, path) => change(call("symlink", target, path).then(() => {})),
    readlink: (path) => call<string>("readlink", path),
    sync,
    async watch(path, listener, opts = {}): Promise<FsWatcher> {
      const w = { path: path.length > 1 ? path.replace(/\/+$/, "") : path, recursive: opts.recursive ?? false, listener };
      watchers.add(w);
      return { close: async () => void watchers.delete(w) };
    },
    async settle() {
      if (!replayed) return;
      while (changes.size > 0) await Promise.allSettled([...changes]);
      if (unsettled && !closed) {
        unsettled = false;
        // An FS Worker without the op (older) has nothing to wait for here.
        settling = call("settle").then(
          () => {},
          () => {},
        );
      }
      await settling;
    },
    close() {
      closed = true;
      for (const p of pending.values()) p.reject(new WebPodError("DISPOSED", "workspace fs closed"));
      pending.clear();
      watchers.clear();
      port.close();
    },
  };
  return fs;
}
