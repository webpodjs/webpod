import { WebPodError, type WebPodErrorCode } from "../errors.js";
import { iterate } from "../streams.js";
import type { DirEntry, FileType, FsEvent, FsEventType, FsWatchOptions, FsWatcher, PodFs, Stat } from "../types.js";
import { type FileTypeId, type FsEventMsg, type FsOp, type FsReply, MAX_FS_CHUNK } from "./protocol.js";

const ERRNO: Record<number, WebPodErrorCode> = {
  1: "EPERM",
  2: "ENOENT",
  5: "EIO",
  13: "EACCES",
  16: "EBUSY",
  17: "EEXIST",
  18: "EXDEV",
  20: "ENOTDIR",
  21: "EISDIR",
  22: "EINVAL",
  28: "ENOSPC",
  39: "ENOTEMPTY",
};

export function errnoError(errno: number, message: string, fallback: WebPodErrorCode = "EIO"): WebPodError {
  return new WebPodError(ERRNO[errno] ?? fallback, message);
}

const FILE_TYPES: Record<FileTypeId, FileType> = { 1: "file", 2: "dir", 3: "symlink", 4: "other" };
const EVENT_TYPES: Record<FsEventMsg["kind"], FsEventType> = { 1: "create", 2: "modify", 3: "delete", 4: "overflow" };

export interface FsChannel {
  request(op: FsOp): Promise<FsReply>;
  /** Registers a listener for a watch id allocated by the channel (of `path`: watched again in a new session). */
  addWatch(listener: (events: FsEventMsg[]) => void, path: string, recursive: boolean): number;
  removeWatch(watch: number): void;
  /** The agent has the Fs op Sync (`fs-sync`). */
  readonly canSync?: boolean;
}

function expect<K extends FsReply["kind"]>(reply: FsReply, kind: K): Extract<FsReply, { kind: K }> {
  if (reply.kind !== kind) throw new WebPodError("PROTOCOL", `expected ${kind} reply, got ${reply.kind}`);
  return reply as Extract<FsReply, { kind: K }>;
}

function toStat(reply: FsReply): Stat {
  const s = expect(reply, "stat");
  return { type: FILE_TYPES[s.fileType], size: s.size, mode: s.mode, mtime: s.mtimeMs };
}

const encoder = new TextEncoder();

/** PodFs over the agent protocol; covers the whole guest file system. */
export class AgentFs implements PodFs {
  constructor(private readonly channel: FsChannel) {}

  readFile(path: string): Promise<Uint8Array>;
  readFile(path: string, encoding: "utf8"): Promise<string>;
  async readFile(path: string, encoding?: "utf8"): Promise<Uint8Array | string> {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { data } = expect(await this.channel.request({ op: "read", path, offset: size, len: MAX_FS_CHUNK }), "data");
      if (data.length === 0) break;
      chunks.push(data);
      size += data.length;
    }
    const out = new Uint8Array(size);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.length;
    }
    return encoding === "utf8" ? new TextDecoder().decode(out) : out;
  }

  createReadStream(path: string): ReadableStream<Uint8Array> {
    let offset = 0;
    return new ReadableStream<Uint8Array>(
      {
        pull: async (controller) => {
          const { data } = expect(await this.channel.request({ op: "read", path, offset, len: MAX_FS_CHUNK }), "data");
          if (data.length === 0) return controller.close();
          offset += data.length;
          controller.enqueue(data);
        },
      },
      { highWaterMark: 0 },
    );
  }

  async writeFile(
    path: string,
    data: Uint8Array | string | ReadableStream<Uint8Array>,
    options: { mode?: number; durable?: boolean } = {},
  ): Promise<void> {
    await this.#write(path, data, options.mode ?? 0o644);
    if ((options.durable ?? true) && this.channel.canSync) await this.channel.request({ op: "sync", path });
  }

  /** Every guest file system to disk (`sync`); nothing with an agent without `fs-sync`. */
  async sync(): Promise<void> {
    if (this.channel.canSync) await this.channel.request({ op: "sync", path: "" });
  }

  async #write(path: string, data: Uint8Array | string | ReadableStream<Uint8Array>, mode: number): Promise<void> {
    let offset = 0;
    let first = true;
    const put = async (chunk: Uint8Array) => {
      let i = 0;
      do {
        const part = chunk.subarray(i, i + MAX_FS_CHUNK);
        await this.channel.request({ op: "write", path, offset, data: part, create: true, truncate: first, mode });
        first = false;
        offset += part.length;
        i += part.length;
      } while (i < chunk.length);
    };
    if (typeof data === "string") return put(encoder.encode(data));
    if (data instanceof Uint8Array) return put(data);
    for await (const chunk of iterate(data)) {
      if (chunk.length > 0) await put(chunk);
    }
    if (first) await put(new Uint8Array(0));
  }

  async readdir(path: string): Promise<DirEntry[]> {
    const { entries } = expect(await this.channel.request({ op: "readdir", path }), "entries");
    return entries.map((e) => ({ name: e.name, type: FILE_TYPES[e.fileType] }));
  }

  async mkdir(path: string, options: { recursive?: boolean; mode?: number } = {}): Promise<void> {
    await this.channel.request({ op: "mkdir", path, mode: options.mode ?? 0o755, recursive: options.recursive ?? false });
  }

  async rm(path: string, options: { recursive?: boolean; force?: boolean } = {}): Promise<void> {
    try {
      await this.channel.request({ op: "remove", path, recursive: options.recursive ?? false });
    } catch (e) {
      if (!(options.force && e instanceof WebPodError && e.code === "ENOENT")) throw e;
    }
  }

  async stat(path: string): Promise<Stat> {
    return toStat(await this.channel.request({ op: "stat", path, follow: true }));
  }

  async lstat(path: string): Promise<Stat> {
    return toStat(await this.channel.request({ op: "stat", path, follow: false }));
  }

  async rename(from: string, to: string): Promise<void> {
    await this.channel.request({ op: "rename", from, to });
  }

  async chmod(path: string, mode: number): Promise<void> {
    await this.channel.request({ op: "chmod", path, mode });
  }

  async symlink(target: string, path: string): Promise<void> {
    await this.channel.request({ op: "symlink", target, path });
  }

  async readlink(path: string): Promise<string> {
    return expect(await this.channel.request({ op: "readlink", path }), "path").path;
  }

  async watch(path: string, listener: (events: FsEvent[]) => void, options: FsWatchOptions = {}): Promise<FsWatcher> {
    const recursive = options.recursive ?? true;
    const watch = this.channel.addWatch(
      (events) => listener(events.map((e) => ({ type: EVENT_TYPES[e.kind], path: e.path }))),
      path,
      recursive,
    );
    try {
      await this.channel.request({ op: "watch", watch, path, recursive });
    } catch (e) {
      this.channel.removeWatch(watch);
      throw e;
    }
    let closed = false;
    return {
      close: async () => {
        if (closed) return;
        closed = true;
        this.channel.removeWatch(watch);
        await this.channel.request({ op: "unwatch", watch }).catch(() => {});
      },
    };
  }
}
