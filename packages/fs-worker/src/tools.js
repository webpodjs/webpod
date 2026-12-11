// The webpod-tools share (docs/design/tool-store.md): wpm's tool packages kept once per origin, for every pod. A
// package's tarball, published by a process of any pod, is checked and unpacked here into the origin's storage under
// its own sha512 (OPFS webpod-tools/<hex>/), and served read-only to host processes and the guest at
// /run/webpod/tools/<hex>/; a pod's $HOME/.webpod/pkgs/<name>@<version> is a symbolic link there (wpm). What is in the
// store is what this Worker unpacked from bytes whose sha512 it computed itself: a process cannot put anything else
// under a key.
//   /.webpod-store.json   { version: 1, writable }: wpm's sign that the store is there (writable: it takes packages)
//   /.incoming/<name>     the one place a process writes: a tarball, published at its last close (Tclunk); the close
//                         answers once it is in the store, or with why it is not (EINVAL: not a package the store
//                         takes, EFBIG, ENOSPC, EIO); the file goes either way
//   /<hex>/...            a package's files, as wpm unpacks them (its tarball's first directory stripped)
// Each entry's .store.json, written last, says it is complete: { format: 1, name, version, integrity, bytes,
// files: { <path>: [size, mode] }, dirs, published }; .used, when this origin's Workers last used it (one write a Worker).
// Locks (Web Locks): webpod:tools:publish:<hex> while it is unpacked, webpod:tools:use:<hex> held shared by each
// Worker that served it while that Worker lives; an entry is only removed under its exclusive use lock (evict, and
// Pod.deleteSharedStorage in the SDK). Other tabs hear of an entry published or removed (BroadcastChannel
// webpod:tools), which their host sessions' caches are told of as a change.

const td = new TextDecoder(), te = new TextEncoder();
const S_IFDIR = 0o040000, S_IFREG = 0o100000;
const QTDIR = 0x80, QTFILE = 0;
const DT_DIR = 4, DT_REG = 8;
const EIO = 5, ENOENT = 2, EBADF = 9, EEXIST = 17, ENOTDIR = 20, EISDIR = 21, EINVAL = 22, EFBIG = 27, ENOSPC = 28, EROFS = 30, ENODATA = 61, EOPNOTSUPP = 95;
const IOHDR = 11, MAX_WALK = 16, V9FS_MAGIC = 0x01021997, GETATTR_BASIC = 0x7ffn;
const O_ACCMODE = 3, O_TRUNC = 0o1000;
/** The most a tarball may be, and what it may unpack to. */
export const MAX_TARBALL = 1 << 30, MAX_UNPACKED = 2 ** 31;
/** An entry's name: the hex of its tarball's sha512. */
const KEY = /^[0-9a-f]{128}$/;
const MARKER = ".webpod-store.json", INCOMING = ".incoming", INDEX = ".store.json", USED = ".used";
const NAME = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
export const USE_LOCK = "webpod:tools:use:", PUBLISH_LOCK = "webpod:tools:publish:", CHANNEL = "webpod:tools";

class Enc {
  #b = new Uint8Array(256);
  #v = new DataView(this.#b.buffer);
  #n = 7;
  constructor(type, tag) {
    this.#b[4] = type;
    this.#v.setUint16(5, tag, true);
  }
  #room(n) {
    if (this.#n + n <= this.#b.length) return;
    const b = new Uint8Array(Math.max(this.#b.length * 2, this.#n + n));
    b.set(this.#b.subarray(0, this.#n));
    this.#b = b;
    this.#v = new DataView(b.buffer);
  }
  u8(x) { this.#room(1); this.#b[this.#n++] = x; return this; }
  u16(x) { this.#room(2); this.#v.setUint16(this.#n, x, true); this.#n += 2; return this; }
  u32(x) { this.#room(4); this.#v.setUint32(this.#n, x, true); this.#n += 4; return this; }
  u64(x) { this.#room(8); this.#v.setBigUint64(this.#n, BigInt(x), true); this.#n += 8; return this; }
  raw(bytes) { this.#room(bytes.length); this.#b.set(bytes, this.#n); this.#n += bytes.length; return this; }
  str(bytes) { return this.u16(bytes.length).raw(bytes); }
  done() {
    this.#v.setUint32(0, this.#n, true);
    return this.#b.slice(0, this.#n);
  }
}

class Dec {
  constructor(msg) {
    this.m = msg;
    this.v = new DataView(msg.buffer, msg.byteOffset, msg.byteLength);
    this.o = 7;
  }
  #take(n) {
    if (this.o + n > this.m.length) throw EINVAL;
    const at = this.o;
    this.o += n;
    return at;
  }
  u8() { return this.m[this.#take(1)]; }
  u16() { return this.v.getUint16(this.#take(2), true); }
  u32() { return this.v.getUint32(this.#take(4), true); }
  u64() { return Number(this.v.getBigUint64(this.#take(8), true)); }
  str() { const n = this.u16(); const at = this.#take(n); return this.m.subarray(at, at + n); }
  rest(n) { const at = this.#take(n); return this.m.subarray(at, at + n); }
}

const parentOf = (p) => p.slice(0, p.lastIndexOf("/")) || "/";
const join = (dir, name) => (dir === "/" ? "/" + name : dir + "/" + name);
const time = (ms) => ({ sec: Math.floor(ms / 1000), nsec: Math.floor((ms % 1000) * 1e6) });
const hex = (bytes) => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
const base64 = (bytes) => btoa(Array.from(new Uint8Array(bytes), (b) => String.fromCharCode(b)).join(""));
const errno = (code, message) => Object.assign(new Error(message), { errno: code });

/** The sha512 of bytes: { key (hex), integrity (sha512-<base64>) }. */
export async function digest(bytes) {
  const d = await crypto.subtle.digest("SHA-512", bytes);
  return { key: hex(d), integrity: "sha512-" + base64(d) };
}

/** A gzip's bytes, at most max of them (EFBIG past it). */
async function gunzip(bytes, max) {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")).getReader();
  const parts = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > max) {
      await reader.cancel().catch(() => {});
      throw errno(EFBIG, "it unpacks to more than " + max + " bytes");
    }
    parts.push(value);
  }
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) out.set(p, at), (at += p.length);
  return out;
}

/**
 * A package's files from its tarball, as wpm's unpack (host-exec's npmLib) makes them: files and directories, the first
 * component of each path stripped, nothing outside, an executable 0755 and the rest 0644. -> { files: Map<path,
 * { data, mode }>, dirs: Set<path> } (paths relative, without a leading /).
 */
export async function untar(tgz, max = MAX_UNPACKED) {
  const tar = await gunzip(tgz, max + 2 ** 24);
  const octal = (o, n) => parseInt(td.decode(tar.subarray(o, o + n)).replace(/\0.*$/s, "").trim() || "0", 8);
  const str = (b, o, n) => td.decode(b.subarray(o, o + n)).replace(/\0.*$/s, "");
  const files = new Map(), dirs = new Set();
  let longName = null, total = 0;
  for (let o = 0; o + 512 <= tar.length; ) {
    const h = tar.subarray(o, o + 512);
    if (h.every((x) => x === 0)) break;
    const size = octal(o + 124, 12), type = String.fromCharCode(h[156] || 48);
    const ustar = td.decode(h.subarray(257, 262)) === "ustar";
    const name = longName ?? ((ustar && str(h, 345, 155) ? str(h, 345, 155) + "/" : "") + str(h, 0, 100));
    const body = tar.subarray(o + 512, o + 512 + size);
    const mode = octal(o + 100, 8);
    o += 512 + Math.ceil(size / 512) * 512;
    if (type === "L") { longName = str(body, 0, body.length); continue; }
    if (type === "x") { const m = /\d+ path=([^\n]*)\n/.exec(td.decode(body)); longName = m ? m[1] : null; continue; }
    longName = null;
    if (type !== "0" && type !== "5") continue;
    const rel = name.replace(/^[^/]+\//, "").replace(/\/+$/, "");
    if (!rel || rel.startsWith("/") || rel.split("/").some((c) => c === ".." || c === "." || c === "")) continue;
    if (type === "5") { dirs.add(rel); continue; }
    if ((total += size) > max) throw errno(EFBIG, "it unpacks to more than " + max + " bytes");
    files.set(rel, { data: body, mode: mode & 0o111 ? 0o755 : 0o644 });
    for (let d = rel; d.includes("/"); ) dirs.add((d = d.slice(0, d.lastIndexOf("/"))));
  }
  return { files, dirs, bytes: total };
}

/**
 * Why a package is not one the store takes (a string), or null: its package.json, a webpod manifest of its own (not
 * wpm's recipe, which wpm writes next to it), no dependencies (wpm installs those into the package).
 */
export function refuses(files) {
  const pj = files.get("package.json");
  if (!pj) return "no package.json";
  let p;
  try { p = JSON.parse(td.decode(pj.data)); } catch { return "its package.json is not JSON"; }
  if (typeof p?.name !== "string" || !NAME.test(p.name) || typeof p.version !== "string" || !VERSION.test(p.version)) return "its package.json has no valid name and version";
  if (!p.webpod || typeof p.webpod !== "object") return p.name + "@" + p.version + " has no webpod manifest of its own";
  if (Object.keys(p.dependencies ?? {}).length) return p.name + "@" + p.version + " has dependencies";
  return null;
}

/** The store in OPFS: the origin's webpod-tools directory (OPFS directory handle). */
export function opfsBackend(root) {
  const dirOf = async (key, rel, create) => {
    let d = await root.getDirectoryHandle(key, { create });
    const parts = rel.split("/");
    for (const p of parts.slice(0, -1)) d = await d.getDirectoryHandle(p, { create });
    return { d, name: parts[parts.length - 1] };
  };
  const text = async (key, name) => {
    try { return await (await (await (await root.getDirectoryHandle(key)).getFileHandle(name)).getFile()).text(); } catch { return null; }
  };
  return {
    async keys() {
      const out = [];
      for await (const [name, h] of root.entries()) if (h.kind === "directory" && KEY.test(name)) out.push(name);
      return out;
    },
    text,
    async file(key, rel) {
      const { d, name } = await dirOf(key, rel, false);
      return (await d.getFileHandle(name)).getFile();
    },
    async write(key, rel, data) {
      const { d, name } = await dirOf(key, rel, true);
      const fh = await d.getFileHandle(name, { create: true });
      if (typeof fh.createSyncAccessHandle === "function") {
        const h = await fh.createSyncAccessHandle();
        try {
          h.truncate(0);
          let at = 0;
          while (at < data.length) at += h.write(data.subarray(at), { at });
          h.flush();
        } finally {
          h.close();
        }
      } else {
        const w = await fh.createWritable();
        await w.write(data);
        await w.close();
      }
    },
    async remove(key) {
      await root.removeEntry(key, { recursive: true }).catch((e) => { if (e?.name !== "NotFoundError") throw e; });
    },
  };
}

/** The store in memory (tests). */
export function memoryBackend() {
  const entries = new Map();
  return {
    entries,
    async keys() { return [...entries.keys()]; },
    async text(key, name) { const d = entries.get(key)?.get(name); return d ? td.decode(d) : null; },
    async file(key, rel) { const d = entries.get(key)?.get(rel); if (!d) throw errno(ENOENT, rel); return new Blob([d]); },
    async write(key, rel, data) { if (!entries.has(key)) entries.set(key, new Map()); entries.get(key).set(rel, typeof data === "string" ? te.encode(data) : data.slice()); },
    async remove(key) { entries.delete(key); },
  };
}

/** An entry's index (.store.json) as nodes: path ("/<key>/...") -> { kind, mode, size }. */
function nodesOf(key, index) {
  const nodes = new Map([["/" + key, { kind: "dir", mode: S_IFDIR | 0o755, size: 0 }]]);
  for (const [rel, [size, mode]] of Object.entries(index.files ?? {})) {
    nodes.set("/" + key + "/" + rel, { kind: "file", mode: S_IFREG | (mode & 0o777), size });
    for (let d = rel; d.includes("/"); ) {
      d = d.slice(0, d.lastIndexOf("/"));
      nodes.set("/" + key + "/" + d, { kind: "dir", mode: S_IFDIR | 0o755, size: 0 });
    }
  }
  for (const d of index.dirs ?? []) nodes.set("/" + key + "/" + d, { kind: "dir", mode: S_IFDIR | 0o755, size: 0 });
  return nodes;
}

export class ToolStore {
  /** null: no store here (an ephemeral pod without the origin's caches, no OPFS): only the marker, writable false. */
  #backend;
  #locks;
  #log;
  #msize;
  #now;
  /** key -> { nodes, index } of the entries this Worker has read. */
  #entries = new Map();
  /** Files of .incoming: name -> { chunks: Uint8Array[], size, ino, opens } */
  #incoming = new Map();
  /** path -> inode number. */
  #inos = new Map([["/", 1]]);
  #nextIno = 2;
  #used = new Set();
  #events = [];
  #channel;
  #guest;
  #started;
  /** Evictions, one at a time. */
  #evicting = null;
  /** navigator.storage.estimate, or null. */
  #estimate;

  /**
   * backend: opfsBackend(...) or memoryBackend(), null for none; locks: navigator.locks (or null); log(level, text);
   * channel: a BroadcastChannel to the origin's other Workers (or null).
   */
  constructor({ backend = null, locks = null, log = () => {}, msize = 512 << 10, now = Date.now, channel = null, estimate = null } = {}) {
    this.#backend = backend;
    this.#locks = locks;
    this.#log = log;
    this.#msize = msize;
    this.#now = now;
    this.#estimate = estimate;
    this.#started = now();
    this.#channel = channel;
    if (channel) {
      channel.onmessage = (e) => {
        const { type, key } = e.data ?? {};
        if ((type !== "published" && type !== "removed") || typeof key !== "string" || !KEY.test(key)) return;
        if (type === "removed") this.#entries.delete(key);
        this.#events.push({ origin: "store", type: type === "removed" ? "delete" : "create", path: "/" + key, dir: true });
      };
    }
    this.#guest = this.forHost("guest");
  }

  /** Whether packages can be published (a store to keep them in). */
  get writable() {
    return !!this.#backend;
  }

  /** A session of its own (its fids): the guest's, a host process's. */
  forHost() {
    return new Session(this);
  }

  /** The guest's request. */
  p9Fast(msg) {
    return this.#guest.p9Fast(msg);
  }

  /** Changes other Workers made (published, removed), as a WorkspaceFs's events. */
  takeEvents() {
    const out = this.#events;
    this.#events = [];
    return out;
  }

  sync() {}

  get msize() {
    return this.#msize;
  }

  ino(path) {
    let i = this.#inos.get(path);
    if (i === undefined) this.#inos.set(path, (i = this.#nextIno++));
    return i;
  }

  get started() {
    return this.#started;
  }

  /** The node at path, or null: { kind, mode, size, mtime? } (async for an entry not read yet). */
  async node(path) {
    if (path === "/" || path === "/" + INCOMING) return { kind: "dir", mode: S_IFDIR | (path === "/" ? 0o755 : 0o1777), size: 0 };
    if (path === "/" + MARKER) return { kind: "file", mode: S_IFREG | 0o444, size: this.#marker().length, marker: true };
    if (path.startsWith("/" + INCOMING + "/")) {
      const f = this.#incoming.get(path.slice(INCOMING.length + 2));
      return f ? { kind: "file", mode: S_IFREG | 0o644, size: f.size, incoming: f } : null;
    }
    const key = path.split("/")[1];
    const e = await this.#entry(key);
    return e?.nodes.get(path) ?? null;
  }

  #marker() {
    return te.encode(JSON.stringify({ version: 1, writable: this.writable }) + "\n");
  }

  /** Entry key as read from the store (its index), or null when it is not there (or not complete). */
  async #entry(key) {
    if (!KEY.test(key ?? "") || !this.#backend) return null;
    const had = this.#entries.get(key);
    if (had) return had;
    const t = await this.#backend.text(key, INDEX);
    let index;
    try { index = t && JSON.parse(t); } catch { index = null; }
    if (!index || index.format !== 1) return null;
    const e = { index, nodes: nodesOf(key, index) };
    this.#entries.set(key, e);
    return e;
  }

  /** The names in directory path. */
  async list(path) {
    if (path === "/") {
      const keys = this.#backend ? await this.#backend.keys() : [];
      const done = [];
      for (const k of keys) if (await this.#entry(k)) done.push(k);
      return [MARKER, INCOMING, ...done.sort()];
    }
    if (path === "/" + INCOMING) return [...this.#incoming.keys()].sort();
    const key = path.split("/")[1], e = await this.#entry(key);
    if (!e) return [];
    const prefix = path + "/";
    const out = new Set();
    for (const p of e.nodes.keys()) if (p.startsWith(prefix)) out.add(p.slice(prefix.length).split("/")[0]);
    return [...out].sort();
  }

  /** count bytes of the file at path from offset. */
  async read(path, offset, count) {
    if (path === "/" + MARKER) return this.#marker().subarray(offset, offset + count);
    if (path.startsWith("/" + INCOMING + "/")) {
      const f = this.#incoming.get(path.slice(INCOMING.length + 2));
      if (!f) throw ENOENT;
      return concat(f.chunks, f.size).subarray(offset, offset + count);
    }
    const [, key, ...rest] = path.split("/");
    this.#use(key);
    const file = await this.#backend.file(key, rest.join("/")).catch(() => { throw EIO; });
    return new Uint8Array(await file.slice(offset, offset + count).arrayBuffer());
  }

  /** Its use, once a Worker: the shared lock that keeps it from eviction while this Worker lives, and .used. */
  #use(key) {
    if (this.#used.has(key)) return;
    this.#used.add(key);
    this.#locks?.request(USE_LOCK + key, { mode: "shared" }, () => new Promise(() => {})).catch(() => {});
    void this.#backend?.write(key, USED, te.encode(String(this.#now()))).catch(() => {});
  }

  create(name) {
    if (!this.writable) throw EROFS;
    if (!name || name.includes("/") || name === "." || name === "..") throw EINVAL;
    if (this.#incoming.has(name)) throw EEXIST;
    const f = { chunks: [], size: 0, opens: 0 };
    this.#incoming.set(name, f);
    return f;
  }

  removeIncoming(name) {
    if (!this.#incoming.delete(name)) throw ENOENT;
  }

  write(f, offset, data) {
    if (offset !== f.size) {
      // Written in order (a tarball written whole): anything else gathers it first.
      const all = concat(f.chunks, f.size);
      const out = new Uint8Array(Math.max(f.size, offset + data.length));
      out.set(all);
      out.set(data, offset);
      f.chunks = [out];
      f.size = out.length;
    } else {
      f.chunks.push(data.slice());
      f.size += data.length;
    }
    if (f.size > MAX_TARBALL) throw EFBIG;
  }

  truncate(f, size) {
    const all = concat(f.chunks, f.size).subarray(0, size);
    f.chunks = [all.slice()];
    f.size = size;
  }

  /** The last close of a written file of .incoming: publishes it, whatever it was, then the file goes. */
  async closed(name, f) {
    if (this.#incoming.get(name) !== f) return;
    this.#incoming.delete(name);
    if (!f.size) return;
    await this.publish(concat(f.chunks, f.size));
  }

  /** A tarball into the store, under its own sha512: { key, integrity, name, version } (errors carry an errno). */
  async publish(tgz) {
    if (!this.#backend) throw errno(EROFS, "no store");
    const { key, integrity } = await digest(tgz);
    const had = await this.#entry(key);
    if (had) return { key, integrity, name: had.index.name, version: had.index.version };
    const run = async () => {
      const again = await this.#entry(key);
      if (again) return { key, integrity, name: again.index.name, version: again.index.version };
      let pkg;
      try {
        pkg = await untar(tgz);
      } catch (e) {
        throw e?.errno ? e : errno(EINVAL, "not a gzip'd tarball: " + (e?.message ?? e));
      }
      const why = refuses(pkg.files);
      if (why) throw errno(EINVAL, why);
      await this.#room(pkg.bytes);
      const pj = JSON.parse(td.decode(pkg.files.get("package.json").data));
      // Leftovers of a publish cut short (no index) go first.
      await this.#backend.remove(key);
      const files = {};
      try {
        for (const [rel, { data, mode }] of pkg.files) {
          await this.#backend.write(key, rel, data);
          files[rel] = [data.length, mode];
        }
        const index = { format: 1, name: pj.name, version: pj.version, integrity, bytes: pkg.bytes, files, dirs: [...pkg.dirs].filter((d) => ![...pkg.files.keys()].some((f) => f.startsWith(d + "/"))), published: this.#now() };
        await this.#backend.write(key, USED, te.encode(String(this.#now())));
        await this.#backend.write(key, INDEX, te.encode(JSON.stringify(index)));
      } catch (e) {
        await this.#backend.remove(key).catch(() => {});
        throw e?.name === "QuotaExceededError" ? errno(ENOSPC, "the origin's storage is full") : e?.errno ? e : errno(EIO, String(e?.message ?? e));
      }
      this.#entries.delete(key);
      this.#events.push({ origin: "store", type: "create", path: "/" + key, dir: true });
      this.#channel?.postMessage({ type: "published", key });
      this.#log("info", "webpod-tools: " + pj.name + "@" + pj.version + " published (" + pkg.bytes + " bytes, " + integrity.slice(0, 20) + "...)");
      return { key, integrity, name: pj.name, version: pj.version };
    };
    return this.#locks ? this.#locks.request(PUBLISH_LOCK + key, run) : run();
  }

  /**
   * Room for bytes more: while the origin has less than a tenth of its quota free (or not bytes), the entries no
   * Worker uses go, least recently used first (estimate: navigator.storage.estimate; none, nothing goes).
   */
  async #room(bytes) {
    if (!this.#estimate) return;
    while (this.#evicting) await this.#evicting.catch(() => {});
    this.#evicting = (async () => {
      const est = await this.#estimate().catch(() => null);
      if (!est?.quota || typeof est.usage !== "number") return;
      const want = Math.max(bytes * 2, est.quota / 10) - (est.quota - est.usage);
      if (want <= 0) return;
      const removed = await this.evict(want);
      if (removed < want) this.#log("warn", "webpod-tools: the origin's storage is nearly full, and the store had " + removed + " bytes it could give back");
    })();
    try { await this.#evicting; } finally { this.#evicting = null; }
  }

  /** Removes entries no Worker uses, least recently used first, until want bytes went: the bytes removed. */
  async evict(want) {
    const list = [];
    for (const key of await this.#backend.keys()) {
      const t = await this.#backend.text(key, INDEX);
      let index = null;
      try { index = t && JSON.parse(t); } catch {}
      const used = Number(await this.#backend.text(key, USED)) || index?.published || 0;
      list.push({ key, bytes: index?.bytes ?? 0, used });
    }
    list.sort((a, b) => a.used - b.used);
    let removed = 0;
    for (const e of list) {
      if (removed >= want) break;
      if (this.#used.has(e.key)) continue;
      const gone = await this.remove(e.key);
      if (gone) removed += e.bytes;
    }
    return removed;
  }

  /** Removes entry key unless a Worker uses it (its use lock held): whether it went. */
  async remove(key) {
    if (!KEY.test(key) || !this.#backend) return false;
    const go = async (lock) => {
      if (lock === null) return false;
      await this.#backend.remove(key);
      this.#entries.delete(key);
      this.#events.push({ origin: "store", type: "delete", path: "/" + key, dir: true });
      this.#channel?.postMessage({ type: "removed", key });
      return true;
    };
    return this.#locks ? this.#locks.request(USE_LOCK + key, { ifAvailable: true }, go) : go(true);
  }
}

function concat(chunks, size) {
  if (chunks.length === 1 && chunks[0].length === size) return chunks[0];
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) out.set(c.subarray(0, Math.min(c.length, size - at)), at), (at += c.length);
  return out;
}

/** One 9P session of the store (fids of its own). */
class Session {
  #store;
  /** fid -> { path, open, write?, listing?, xattr? } */
  #fids = new Map();
  #msize;

  constructor(store) {
    this.#store = store;
    this.#msize = store.msize;
  }

  /** Forgets the session's fids (a host session's detach). */
  p9Reset() {
    for (const f of this.#fids.values()) if (f.write) f.write.opens--;
    this.#fids.clear();
  }

  /**
   * One 9P request -> its reply (a promise when the store's storage is read). A session's requests are answered in
   * order (a batch's Tlopen after the Twalk that made its fid), each once the one before it is.
   */
  p9Fast(msg) {
    const type = msg[4], tag = msg[5] | (msg[6] << 8);
    const fail = (e) => new Enc(7, tag).u32(typeof e === "number" ? e : e?.errno ?? EIO).done();
    const one = () => {
      try {
        const r = this.#dispatch(type, tag, new Dec(msg.slice()));
        return r instanceof Promise ? r.catch(fail) : r;
      } catch (e) {
        return fail(e);
      }
    };
    if (!this.#busy) {
      const r = one();
      if (!(r instanceof Promise)) return r;
      this.#busy = r.finally(() => { if (this.#busy === done) this.#busy = null; });
      const done = this.#busy;
      return r;
    }
    const r = this.#busy.then(one);
    const done = (this.#busy = r.finally(() => { if (this.#busy === done) this.#busy = null; }));
    return r;
  }
  /** The last request in flight (a promise), or null. */
  #busy = null;

  #fid(fid) {
    const f = this.#fids.get(fid);
    if (!f || f.xattr) throw EBADF;
    return f;
  }

  async #node(fid) {
    const f = this.#fid(fid);
    const n = await this.#store.node(f.path);
    if (!n) throw ENOENT;
    return [f, n];
  }

  #qid(path, n) {
    const q = new Uint8Array(13);
    q[0] = n.kind === "dir" ? QTDIR : QTFILE;
    new DataView(q.buffer).setBigUint64(5, BigInt(this.#store.ino(path)), true);
    return q;
  }

  #dispatch(type, tag, d) {
    const r = new Enc(type + 1, tag);
    const s = this.#store;
    switch (type) {
      case 100: { // Tversion
        const msize = d.u32(), version = td.decode(d.str());
        this.p9Reset();
        this.#msize = Math.min(msize, s.msize);
        return r.u32(this.#msize).str(te.encode(version.startsWith("9P2000.L") ? "9P2000.L" : "unknown")).done();
      }
      case 102: // Tauth
        throw EOPNOTSUPP;
      case 104: { // Tattach
        const fid = d.u32();
        if (this.#fids.has(fid)) throw EBADF;
        this.#fids.set(fid, { path: "/", open: false });
        return r.raw(this.#qid("/", { kind: "dir" })).done();
      }
      case 108: // Tflush
        return r.done();
      case 110: return (async () => { // Twalk
        const fid = d.u32(), newfid = d.u32(), n = d.u16();
        if (n > MAX_WALK) throw EINVAL;
        const f = this.#fid(fid);
        if (newfid !== fid && this.#fids.has(newfid)) throw EBADF;
        let path = f.path;
        const qids = [];
        for (let i = 0; i < n; i++) {
          const name = td.decode(d.str());
          let next;
          if (name === "..") next = parentOf(path);
          else if (name === "." || name === "") next = path;
          else {
            const here = await s.node(path);
            if (here?.kind !== "dir") { if (i === 0) throw ENOTDIR; break; }
            next = join(path, name);
          }
          const node = await s.node(next);
          if (!node) { if (i === 0) throw ENOENT; break; }
          path = next;
          qids.push(this.#qid(path, node));
        }
        if (qids.length === n) this.#fids.set(newfid, { path, open: false });
        r.u16(qids.length);
        for (const q of qids) r.raw(q);
        return r.done();
      })();
      case 12: return (async () => { // Tlopen
        const fid = d.u32(), flags = d.u32();
        const [f, n] = await this.#node(fid);
        if (f.open) throw EINVAL;
        const writing = (flags & O_ACCMODE) !== 0 || (flags & O_TRUNC) !== 0;
        if (writing) {
          if (n.kind === "dir") throw EISDIR;
          if (!n.incoming) throw EROFS;
          if (flags & O_TRUNC) s.truncate(n.incoming, 0);
          f.write = n.incoming;
          f.write.opens++;
        }
        f.open = true;
        return r.raw(this.#qid(f.path, n)).u32(0).done();
      })();
      case 14: { // Tlcreate: in .incoming only
        const fid = d.u32(), name = td.decode(d.str());
        d.u32(); d.u32(); d.u32(); // flags, mode, gid
        const f = this.#fid(fid);
        if (f.path !== "/" + INCOMING) throw EROFS;
        const file = s.create(name);
        file.opens++;
        const path = join(f.path, name);
        this.#fids.set(fid, { path, open: true, write: file });
        return r.raw(this.#qid(path, { kind: "file" })).u32(0).done();
      }
      case 24: return (async () => { // Tgetattr
        const fid = d.u32();
        const [f, n] = await this.#node(fid);
        const t = time(s.started);
        const size = n.kind === "dir" ? 4096 : n.size;
        r.u64(GETATTR_BASIC).raw(this.#qid(f.path, n)).u32(n.mode).u32(0).u32(0);
        r.u64(n.kind === "dir" ? 2 : 1).u64(0).u64(size).u64(4096).u64(Math.ceil(size / 512));
        for (let i = 0; i < 3; i++) r.u64(t.sec).u64(t.nsec);
        return r.u64(0).u64(0).u64(0).u64(0).done();
      })();
      case 26: return (async () => { // Tsetattr: a written file's size (truncate); the rest as asked, kept nowhere
        const fid = d.u32(), valid = d.u32();
        d.u32(); d.u32(); d.u32();
        const size = d.u64();
        const [, n] = await this.#node(fid);
        if (!n.incoming) throw EROFS;
        if (valid & 8) s.truncate(n.incoming, size);
        return r.done();
      })();
      case 22: // Treadlink: no links
        this.#fid(d.u32());
        throw EINVAL;
      case 30: { // Txattrwalk
        const fid = d.u32(), newfid = d.u32(), name = d.str();
        this.#fid(fid);
        if (name.length) throw ENODATA;
        if (newfid !== fid && this.#fids.has(newfid)) throw EBADF;
        this.#fids.set(newfid, { xattr: true });
        return r.u64(0).done();
      }
      case 40: return (async () => { // Treaddir
        const fid = d.u32(), offset = d.u64(), count = Math.min(d.u32(), this.#msize - IOHDR);
        const [f, n] = await this.#node(fid);
        if (n.kind !== "dir") throw ENOTDIR;
        if (!f.open) throw EBADF;
        if (offset === 0 || !f.listing) {
          const list = [[".", f.path, n], ["..", parentOf(f.path), { kind: "dir" }]];
          for (const name of await s.list(f.path)) {
            const p = join(f.path, name), x = await s.node(p);
            if (x) list.push([name, p, x]);
          }
          f.listing = list.map(([name, p, x]) => [te.encode(name), this.#qid(p, x), x.kind === "dir" ? DT_DIR : DT_REG]);
        }
        const body = new Enc(0, 0);
        let bytes = 0;
        for (let i = offset; i < f.listing.length; i++) {
          const [name, q, dt] = f.listing[i];
          if (bytes + 24 + name.length > count) break;
          body.raw(q).u64(i + 1).u8(dt).str(name);
          bytes += 24 + name.length;
        }
        return r.u32(bytes).raw(body.done().subarray(7)).done();
      })();
      case 116: return (async () => { // Tread
        const fid = d.u32(), offset = d.u64(), count = Math.min(d.u32(), this.#msize - IOHDR);
        const f = this.#fids.get(fid);
        if (f?.xattr) return r.u32(0).done();
        const [, n] = await this.#node(fid);
        if (!f.open) throw EBADF;
        if (n.kind === "dir") throw EISDIR;
        const bytes = await s.read(f.path, Math.min(offset, n.size), Math.max(0, Math.min(count, n.size - offset)));
        return r.u32(bytes.length).raw(bytes).done();
      })();
      case 118: { // Twrite: a file of .incoming
        const fid = d.u32(), offset = d.u64(), count = d.u32();
        const f = this.#fid(fid);
        if (!f.write) throw f.open ? EBADF : EROFS;
        s.write(f.write, offset, d.rest(count));
        return r.u32(count).done();
      }
      case 120: { // Tclunk: the last close of a written file of .incoming publishes it
        const fid = d.u32();
        const f = this.#fids.get(fid);
        if (!f || !this.#fids.delete(fid)) throw EBADF;
        if (!f.write || --f.write.opens > 0) return r.done();
        return s.closed(f.path.slice(INCOMING.length + 2), f.write).then(() => r.done());
      }
      case 76: return (async () => { // Tunlinkat: a file of .incoming
        const fid = d.u32(), name = td.decode(d.str());
        d.u32();
        const f = this.#fid(fid);
        if (f.path !== "/" + INCOMING) throw (await s.node(join(f.path, name))) ? EROFS : ENOENT;
        s.removeIncoming(name);
        return r.done();
      })();
      case 122: { // Tremove
        const fid = d.u32();
        const f = this.#fids.get(fid);
        this.#fids.delete(fid);
        if (!f?.path?.startsWith("/" + INCOMING + "/")) throw EROFS;
        s.removeIncoming(f.path.slice(INCOMING.length + 2));
        return r.done();
      }
      case 50: // Tfsync
        this.#fid(d.u32());
        return r.done();
      case 52: // Tlock: granted
        this.#fid(d.u32());
        return r.u8(0).done();
      case 54: { // Tgetlock: F_UNLCK
        const fid = d.u32();
        d.u8();
        const start = d.u64(), len = d.u64(), proc = d.u32(), client = d.str();
        this.#fid(fid);
        return r.u8(2).u64(start).u64(len).u32(proc).str(client).done();
      }
      case 8: // Tstatfs
        this.#fid(d.u32());
        return r.u32(V9FS_MAGIC).u32(4096).u64(0).u64(0).u64(0).u64(0).u64(0).u64(0).u32(255).done();
      case 16: case 18: case 20: case 32: case 70: case 72: case 74: // Tsymlink, Tmknod, Trename, Txattrcreate, Tlink, Tmkdir, Trenameat
        throw EROFS;
      default:
        throw EOPNOTSUPP;
    }
  }
}

