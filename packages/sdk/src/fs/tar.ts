// Tar archives (POSIX ustar, with pax headers for long names and large files) of a tree in any
// PodFs, and their extraction into one: e.g. exporting a pod's /workspace as a project archive
// and importing it into another pod.
import { WebPodError } from "../errors.js";
import type { PodFs } from "../types.js";

const BLOCK = 512;
const enc = new TextEncoder();
const dec = new TextDecoder();

export interface TarImportResult {
  files: number;
  dirs: number;
  symlinks: number;
  /** Entries left out: devices, FIFOs, unsafe paths (absolute after normalizing, `..`). */
  skipped: number;
}

function join(root: string, rel: string): string {
  return rel === "" ? root : root === "/" ? `/${rel}` : `${root.replace(/\/+$/, "")}/${rel}`;
}

function octal(field: Uint8Array, at: number, len: number, value: number): void {
  const s = value.toString(8).padStart(len - 1, "0");
  field.set(enc.encode(s.slice(-(len - 1))), at);
}

/** One pax record, "<len> key=value\n", its length in bytes counting its own digits. */
function paxRecord(key: string, value: string): string {
  const body = enc.encode(` ${key}=${value}\n`).length;
  let n = body + 1;
  while (String(n).length + body !== n) n = String(n).length + body;
  return `${n} ${key}=${value}\n`;
}

interface Entry {
  /** Relative; directories end with "/". */
  path: string;
  /** 0 file, 5 directory, 2 symlink, x pax extended header. */
  type: "0" | "5" | "2" | "x";
  mode: number;
  /** Seconds since the epoch. */
  mtime: number;
  size: number;
  link?: string;
}

/** The header blocks of `e`: a pax header first when a name or the size does not fit ustar. */
function header(e: Entry): Uint8Array[] {
  const name = enc.encode(e.path);
  const link = enc.encode(e.link ?? "");
  const pax: string[] = [];
  if (name.length > 100) pax.push(paxRecord("path", e.path));
  if (link.length > 100) pax.push(paxRecord("linkpath", e.link!));
  if (e.size > 0o77777777777) pax.push(paxRecord("size", String(e.size)));
  const out: Uint8Array[] = [];
  if (pax.length) {
    const data = enc.encode(pax.join(""));
    out.push(block({ path: "PaxHeader", type: "x", mode: 0o644, mtime: e.mtime, size: data.length }, enc.encode("PaxHeader"), new Uint8Array(0)));
    out.push(data, padding(data.length));
  }
  out.push(block(e, name.subarray(0, 100), link.subarray(0, 100)));
  return out;
}

function block(e: Entry, name: Uint8Array, link: Uint8Array): Uint8Array {
  const h = new Uint8Array(BLOCK);
  h.set(name, 0);
  octal(h, 100, 8, e.mode & 0o7777);
  octal(h, 108, 8, 0); // uid
  octal(h, 116, 8, 0); // gid
  octal(h, 124, 12, Math.min(e.size, 0o77777777777));
  octal(h, 136, 12, Math.max(0, Math.floor(e.mtime)));
  h.fill(0x20, 148, 156); // checksum computed over spaces
  h[156] = e.type.charCodeAt(0);
  h.set(link, 157);
  h.set(enc.encode("ustar\0"), 257);
  h.set(enc.encode("00"), 263);
  let sum = 0;
  for (const b of h) sum += b;
  octal(h, 148, 7, sum);
  h[155] = 0x20;
  return h;
}

const padding = (n: number) => new Uint8Array((BLOCK - (n % BLOCK)) % BLOCK);

/**
 * A chunk as a buffer of its own: copied when it is a view of a larger buffer (a file's read stream may give one, and a
 * file that grew meanwhile is cut to its size), or of shared memory. WebKit's FileSystemWritableFileStream.write(view)
 * writes the view's whole buffer, not the view: exportTar piped into an OPFS file's createWritable.
 */
const own = (u: Uint8Array): Uint8Array =>
  u.byteOffset === 0 && u.byteLength === u.buffer.byteLength && !(typeof SharedArrayBuffer !== "undefined" && u.buffer instanceof SharedArrayBuffer) ? u : u.slice();

/**
 * A tar of the tree under `root` in `fs` (its entries relative to `root`): directories, files
 * with their mode and mtime, and symlinks, in sorted depth-first order; other file types are left
 * out. Files are read as the stream is. Each chunk is a buffer of its own (`own`).
 */
export function exportTar(fs: PodFs, root: string): ReadableStream<Uint8Array> {
  async function* parts(): AsyncGenerator<Uint8Array> {
    const stack = [""];
    while (stack.length) {
      const dir = stack.pop()!;
      const names = (await fs.readdir(join(root, dir))).map((d) => d.name).sort();
      const subdirs: string[] = [];
      for (const name of names) {
        const rel = dir ? `${dir}/${name}` : name;
        const path = join(root, rel);
        const st = await fs.lstat(path);
        const mtime = st.mtime / 1000;
        if (st.type === "dir") {
          yield* header({ path: `${rel}/`, type: "5", mode: st.mode, mtime, size: 0 });
          subdirs.push(rel);
        } else if (st.type === "symlink") {
          yield* header({ path: rel, type: "2", mode: st.mode || 0o777, mtime, size: 0, link: await fs.readlink(path) });
        } else if (st.type === "file") {
          yield* header({ path: rel, type: "0", mode: st.mode, mtime, size: st.size });
          let n = 0;
          const reader = fs.createReadStream(path).getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            const part = value.subarray(0, Math.max(0, st.size - n)); // a file that grew meanwhile
            n += part.length;
            if (part.length) yield part;
          }
          if (n < st.size) yield new Uint8Array(st.size - n); // or shrank
          yield padding(st.size);
        }
      }
      for (let i = subdirs.length - 1; i >= 0; i--) stack.push(subdirs[i]); // in order
    }
    yield new Uint8Array(2 * BLOCK);
  }
  const it = parts();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await it.next();
      if (done) controller.close();
      else controller.enqueue(own(value));
    },
    async cancel() {
      await it.return(undefined);
    },
  });
}

/** Reads exactly n bytes (or fewer at the end) from a byte stream. */
class ByteReader {
  #reader: ReadableStreamDefaultReader<Uint8Array>;
  #buf = new Uint8Array(0);
  constructor(stream: ReadableStream<Uint8Array>) {
    this.#reader = stream.getReader();
  }
  async #fill(n: number): Promise<void> {
    while (this.#buf.length < n) {
      const { done, value } = await this.#reader.read();
      if (done) return;
      const b = new Uint8Array(this.#buf.length + value.length);
      b.set(this.#buf);
      b.set(value, this.#buf.length);
      this.#buf = b;
    }
  }
  async read(n: number): Promise<Uint8Array> {
    await this.#fill(n);
    const out = this.#buf.subarray(0, n);
    this.#buf = this.#buf.subarray(out.length);
    return out;
  }
  /** At most `max` bytes, as they come (for streaming a file's data). */
  async some(max: number): Promise<Uint8Array> {
    if (this.#buf.length === 0) await this.#fill(1);
    const out = this.#buf.subarray(0, max);
    this.#buf = this.#buf.subarray(out.length);
    return out;
  }
  cancel(): void {
    void this.#reader.cancel().catch(() => {});
  }
}

function cstr(h: Uint8Array, at: number, len: number): string {
  const f = h.subarray(at, at + len);
  const end = f.indexOf(0);
  return dec.decode(end < 0 ? f : f.subarray(0, end));
}

function num(h: Uint8Array, at: number, len: number): number {
  if (h[at] & 0x80) {
    // base-256 (GNU, for large values)
    let v = 0;
    for (let i = at + 1; i < at + len; i++) v = v * 256 + h[i];
    return v;
  }
  const s = cstr(h, at, len).trim();
  return s ? parseInt(s, 8) : 0;
}

/** pax records ("<len> key=value\n", len in bytes) into a map. */
function parsePax(data: Uint8Array): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < data.length) {
    const sp = data.indexOf(0x20, i);
    const len = sp < 0 ? NaN : parseInt(dec.decode(data.subarray(i, sp)), 10);
    if (!(len > sp - i) || i + len > data.length) break;
    const rec = dec.decode(data.subarray(sp + 1, i + len)).replace(/\n$/, "");
    const eq = rec.indexOf("=");
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += len;
  }
  return out;
}

/** A relative path inside the archive root, or null when it would leave it. */
function safe(path: string): string | null {
  const parts: string[] = [];
  for (const p of path.split("/")) {
    if (p === "" || p === ".") continue;
    if (p === "..") return null;
    parts.push(p);
  }
  return parts.join("/");
}

/**
 * Extracts a tar (ustar, pax or GNU long names) into `root` in `fs`: directories, files with
 * their mode, symlinks; hard links become copies. Existing files are overwritten. Entries that
 * would land outside `root` (`..`) and other file types are skipped. Files are written with
 * `durable: false`, then `fs.sync()` once: all on storage when it resolves.
 */
export async function importTar(fs: PodFs, tar: Blob | ReadableStream<Uint8Array> | Uint8Array, root: string): Promise<TarImportResult> {
  const stream = tar instanceof Uint8Array ? new Blob([tar as BlobPart]).stream() : tar instanceof Blob ? tar.stream() : tar;
  const r = new ByteReader(stream);
  const result: TarImportResult = { files: 0, dirs: 0, symlinks: 0, skipped: 0 };
  let pax: Record<string, string> = {};
  let global: Record<string, string> = {};
  let longName: string | undefined;
  let longLink: string | undefined;
  const made = new Set<string>();
  const parentOf = (p: string) => p.slice(0, Math.max(0, p.lastIndexOf("/")));
  const ensureDir = async (rel: string) => {
    if (rel === "" || made.has(rel)) return;
    await fs.mkdir(join(root, rel), { recursive: true });
    made.add(rel);
  };
  try {
    for (;;) {
      const h = await r.read(BLOCK);
      if (h.length < BLOCK || h.every((b) => b === 0)) break;
      let sum = 0;
      for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i];
      if (num(h, 148, 8) !== sum) throw new WebPodError("EINVAL", "tar: bad header checksum");
      const type = String.fromCharCode(h[156] || 0x30);
      const meta = { ...global, ...pax };
      const size = meta.size !== undefined ? Number(meta.size) : num(h, 124, 12);
      const ustar = cstr(h, 257, 6) === "ustar";
      const prefix = ustar ? cstr(h, 345, 155) : "";
      const name = meta.path ?? longName ?? (prefix ? `${prefix}/${cstr(h, 0, 100)}` : cstr(h, 0, 100));
      const link = meta.linkpath ?? longLink ?? cstr(h, 157, 100);
      if (type === "x" || type === "g" || type === "L" || type === "K") {
        const data = (await r.read(size)).slice();
        await r.read(padding(size).length);
        if (type === "x") pax = parsePax(data);
        else if (type === "g") global = { ...global, ...parsePax(data) };
        else if (type === "L") longName = cstr(data, 0, data.length);
        else longLink = cstr(data, 0, data.length);
        continue;
      }
      pax = {};
      longName = longLink = undefined;
      const mode = num(h, 100, 8) & 0o7777;
      const rel = safe(name);
      const skip = async () => {
        await r.read(size + padding(size).length);
        result.skipped++;
      };
      if (rel === "" && type === "5") {
        await r.read(size + padding(size).length); // the root itself ("./")
        continue;
      }
      if (rel === null || rel === "") {
        await skip();
        continue;
      }
      if (type === "5") {
        await ensureDir(rel);
        await fs.chmod(join(root, rel), mode || 0o755);
        result.dirs++;
        await r.read(size + padding(size).length);
      } else if (type === "0" || type === "7") {
        await ensureDir(parentOf(rel));
        let left = size;
        const data = new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (left === 0) return controller.close();
            const part = await r.some(Math.min(left, 1 << 20));
            if (part.length === 0) return controller.error(new WebPodError("EINVAL", "tar: truncated"));
            left -= part.length;
            controller.enqueue(part.slice());
          },
        });
        await fs.writeFile(join(root, rel), data, { mode: mode || 0o644, durable: false });
        if (left > 0) throw new WebPodError("EINVAL", "tar: truncated");
        await fs.chmod(join(root, rel), mode || 0o644);
        await r.read(padding(size).length);
        result.files++;
      } else if (type === "2") {
        await ensureDir(parentOf(rel));
        await fs.rm(join(root, rel), { force: true });
        await fs.symlink(link, join(root, rel));
        result.symlinks++;
        await r.read(size + padding(size).length);
      } else if (type === "1") {
        const target = safe(link);
        await r.read(size + padding(size).length);
        if (target === null) {
          result.skipped++;
          continue;
        }
        await ensureDir(parentOf(rel));
        const st = await fs.stat(join(root, target));
        await fs.writeFile(join(root, rel), await fs.readFile(join(root, target)), { mode: st.mode & 0o7777, durable: false });
        result.files++;
      } else {
        await skip();
      }
    }
    // Written without a sync each: one for them all.
    await fs.sync?.();
  } finally {
    r.cancel();
  }
  return result;
}
