// The 9P2000.L server of the browser tests: an in-memory tree, one session per attach, on the same rings and the
// same generation word as the FS Worker's host sessions. It answers what
// src/p9-vfs.js sends; permissions are not checked (the tests run as root).
//   -> { type: "seed", files: { "/abs/path": "text" | Uint8Array }, dirs?: ["/abs/dir"], modes?: { "/abs/path": 0o755 } }
//                                                                                              <- { type: "seeded" }
//   -> { type: "attach", memory, req, rep, gen?, client?, events?, eventSeq?, quiet?, prof? }   <- { type: "attached" }
//   -> { type: "detach", client }: the session ends (its process did), as the FS Worker's detach: its generation word and
//      event port are no longer served                                                        <- { type: "detached" }
//   -> { type: "sessions" }                                                                    <- { type: "sessions", n }
//   -> { type: "requests" }: the requests answered so far, every session's                     <- { type: "requests", n }
// events: a MessagePort that gets the FS Worker's event stream: { type: "events", events: [{ origin, type:
// "create" | "modify" | "delete", path, dir }] } for every change of every session, its own included; origin
// "host:<client>", paths under the mount point /workspace, a rename is a delete and a create, repeats coalesced.
// eventSeq: byte offset in memory of an Int32 incremented before each events message to that port, its seq.
// quiet: byte offset in memory of an Int32 the client sets while it watches nothing: no events messages to it then.
// prof: byte offset in memory of an Int32 the client sets while it profiles (WEBPOD_HOST_STATS), and 8 bytes on of
// [count, ms] by 9P message type (256 Float64 pairs): each request adds to its type's then, as the FS Worker's.
import { RingConsumer, RingProducer, releaseWaits, waitReadable, waitWritable } from "../dist/abi/index.js";

const T = { LERROR: 6, STATFS: 8, LOPEN: 12, LCREATE: 14, SYMLINK: 16, MKNOD: 18, READLINK: 22, GETATTR: 24, SETATTR: 26, READDIR: 40, FSYNC: 50, LINK: 70, MKDIR: 72, RENAMEAT: 74, UNLINKAT: 76, VERSION: 100, ATTACH: 104, WALK: 110, READ: 116, WRITE: 118, CLUNK: 120 };
const MUTATES = new Set([T.LCREATE, T.SYMLINK, T.MKNOD, T.LINK, T.MKDIR, T.RENAMEAT, T.UNLINKAT, T.WRITE]);
// A Tsetattr's attributes that make it a change, as the FS Worker's (webpod-fs Workspace::setattr's event, which moves
// the other sessions' generation words): the mode, the owner, the size or the mtime; not the atime alone (since
// fix/setattr-mode-event; before, only the size or the mtime: 0x28).
const SETATTR_CHANGES = 0x2f;
const S_IFDIR = 0o040000, S_IFREG = 0o100000, S_IFLNK = 0o120000, S_IFMT = 0o170000;
const E = { NOENT: 2, BADF: 9, EXIST: 17, NOTDIR: 20, ISDIR: 21, INVAL: 22, NOTEMPTY: 39 };
const te = new TextEncoder(), td = new TextDecoder();

let nextIno = 1;
const nowT = () => { const ms = Date.now(); return [Math.floor(ms / 1000), (ms % 1000) * 1e6]; };
function inode(mode, extra = {}) {
  const t = nowT();
  return { ino: nextIno++, mode, uid: 0, gid: 0, nlink: (mode & S_IFMT) === S_IFDIR ? 2 : 1, data: new Uint8Array(0), size: 0, children: (mode & S_IFMT) === S_IFDIR ? new Map() : null, target: "", atime: t, mtime: t, ctime: t, ...extra };
}
const root = inode(S_IFDIR | 0o755);
root.parent = root;
const isDir = (n) => (n.mode & S_IFMT) === S_IFDIR;
const touch = (n) => { n.mtime = n.ctime = nowT(); };

function lookup(path, create = false) {
  let n = root;
  for (const c of path.split("/").filter(Boolean)) {
    let k = n.children.get(c);
    if (!k) { if (!create) return null; k = inode(S_IFDIR | 0o755); k.parent = n; n.children.set(c, k); n.nlink++; }
    n = k;
  }
  return n;
}
function seed(files = {}, dirs = [], modes = {}) {
  for (const d of dirs) lookup(d, true);
  for (const [p, text] of Object.entries(files)) {
    const i = p.lastIndexOf("/"), dir = lookup(p.slice(0, i), true), f = inode(S_IFREG | (modes[p] ?? 0o644));
    f.data = typeof text === "string" ? te.encode(text) : new Uint8Array(text); f.size = f.data.length;
    dir.children.set(p.slice(i + 1), f);
  }
}

class Reader {
  constructor(m) { this.m = m; this.v = new DataView(m.buffer, m.byteOffset, m.byteLength); this.n = 7; }
  u8() { return this.v.getUint8(this.n++); }
  u16() { const x = this.v.getUint16(this.n, true); this.n += 2; return x; }
  u32() { const x = this.v.getUint32(this.n, true); this.n += 4; return x; }
  u64() { const x = Number(this.v.getBigUint64(this.n, true)); this.n += 8; return x; }
  str() { const k = this.u16(); const s = td.decode(this.m.subarray(this.n, this.n + k)); this.n += k; return s; }
  bytes(k) { const b = this.m.subarray(this.n, this.n + k); this.n += k; return b; }
}
class Writer {
  constructor(type, tag) { this.b = new Uint8Array(256); this.v = new DataView(this.b.buffer); this.n = 4; this.u8(type); this.u16(tag); }
  room(k) { if (this.n + k > this.b.length) { const nb = new Uint8Array(Math.max(this.b.length * 2, this.n + k)); nb.set(this.b); this.b = nb; this.v = new DataView(nb.buffer); } }
  u8(x) { this.room(1); this.v.setUint8(this.n++, x); return this; }
  u16(x) { this.room(2); this.v.setUint16(this.n, x, true); this.n += 2; return this; }
  u32(x) { this.room(4); this.v.setUint32(this.n, x >>> 0, true); this.n += 4; return this; }
  u64(x) { this.room(8); this.v.setBigUint64(this.n, BigInt(x), true); this.n += 8; return this; }
  str(s) { const b = te.encode(s); this.u16(b.length); return this.raw(b); }
  raw(b) { this.room(b.length); this.b.set(b, this.n); this.n += b.length; return this; }
  qid(n) { const t = n.mode & S_IFMT; return this.u8(t === S_IFDIR ? 0x80 : t === S_IFLNK ? 0x02 : 0).u32(0).u64(n.ino); }
  done() { this.v.setUint32(0, this.n, true); return this.b.slice(0, this.n); }
}
class P9Error { constructor(errno) { this.errno = errno; } }
const fail = (errno) => { throw new P9Error(errno); };

const MOUNT = "/workspace";
const join = (p, name) => (name === "." ? p : name === ".." ? p.slice(0, p.lastIndexOf("/")) : p + "/" + name);

/** One session: its fids (each with its path, for the events). */
function session(onMutate, event) {
  const fids = new Map();
  const fidOf = (r) => fids.get(r.u32()) ?? fail(E.BADF);
  const child = (dir, name) => { if (!isDir(dir)) fail(E.NOTDIR); return name === ".." ? dir.parent : name === "." ? dir : dir.children.get(name); };
  const handlers = {
    [T.VERSION]: (r, w) => { const msize = r.u32(); w.u32(msize).str("9P2000.L"); },
    [T.ATTACH]: (r, w) => { fids.set(r.u32(), { node: root, path: "" }); w.qid(root); },
    [T.WALK]: (r, w) => {
      const from = fidOf(r), newfid = r.u32(), k = r.u16(), qids = [];
      let n = from.node, path = from.path;
      for (let i = 0; i < k; i++) {
        const name = r.str();
        const c = isDir(n) ? child(n, name) : null;
        if (!c) { if (i === 0) fail(isDir(n) ? E.NOENT : E.NOTDIR); break; }
        n = c; path = n === root ? "" : join(path, name); qids.push(n);
      }
      if (qids.length === k) fids.set(newfid, { node: n, path });
      w.u16(qids.length);
      for (const q of qids) w.qid(q);
    },
    [T.GETATTR]: (r, w) => {
      const n = fidOf(r).node;
      w.u64(0x3fff).qid(n).u32(n.mode).u32(n.uid).u32(n.gid).u64(n.nlink).u64(0).u64(isDir(n) ? 4096 : (n.mode & S_IFMT) === S_IFLNK ? te.encode(n.target).length : n.size).u64(4096).u64(Math.ceil(n.size / 512));
      for (const t of [n.atime, n.mtime, n.ctime, n.ctime]) w.u64(t[0]).u64(t[1]);
      w.u64(0).u64(0);
    },
    [T.SETATTR]: (r, w) => {
      const f = fidOf(r), n = f.node, valid = r.u32(), mode = r.u32(), uid = r.u32(), gid = r.u32(), size = r.u64();
      const at = [r.u64(), r.u64()], mt = [r.u64(), r.u64()];
      if (valid & 1) n.mode = (n.mode & S_IFMT) | (mode & 0o7777);
      if (valid & 2) n.uid = uid;
      if (valid & 4) n.gid = gid;
      if (valid & 8) { if (isDir(n)) fail(E.ISDIR); resize(n, size); touch(n); }
      if (valid & 0x10) n.atime = valid & 0x80 ? at : nowT();
      if (valid & 0x20) n.mtime = valid & 0x100 ? mt : nowT();
      n.ctime = nowT();
      if (valid & SETATTR_CHANGES) { event("modify", f.path, isDir(n)); onMutate(); }
    },
    // O_APPEND: the fid's writes go to the end whatever their offset (the FS Worker's P9Server).
    [T.LOPEN]: (r, w) => { const f = fidOf(r), flags = r.u32(); if (flags & 0o1000 && !isDir(f.node)) { resize(f.node, 0); touch(f.node); event("modify", f.path, false); } f.open = true; f.append = !!(flags & 0o2000) && !isDir(f.node); w.qid(f.node).u32(0); },
    [T.LCREATE]: (r, w) => {
      const f = fidOf(r), name = r.str(), flags = r.u32(), mode = r.u32(), gid = r.u32();
      if (child(f.node, name)) fail(E.EXIST);
      const n = inode(S_IFREG | (mode & 0o7777), { gid });
      f.node.children.set(name, n); touch(f.node);
      if (flags & 0o1000) resize(n, 0);
      f.node = n; f.path = join(f.path, name); f.open = true; f.append = !!(flags & 0o2000);
      event("create", f.path, false);
      w.qid(n).u32(0);
    },
    [T.READ]: (r, w) => {
      const n = fidOf(r).node, off = r.u64(), count = r.u32();
      if (isDir(n)) fail(E.ISDIR);
      const b = n.data.subarray(Math.min(off, n.size), Math.min(off + count, n.size));
      w.u32(b.length).raw(b);
    },
    [T.WRITE]: (r, w) => {
      const f = fidOf(r), n = f.node, at = r.u64(), count = r.u32(), b = r.bytes(count), off = f.append ? n.size : at;
      event("modify", f.path, false);
      if (off + count > n.size) resize(n, off + count);
      n.data.set(b, off); touch(n);
      w.u32(count);
    },
    [T.CLUNK]: (r) => { fids.delete(r.u32()); },
    [T.READDIR]: (r, w) => {
      const n = fidOf(r).node, off = r.u64(), count = r.u32();
      if (!isDir(n)) fail(E.NOTDIR);
      const entries = [[".", n], ["..", n.parent], ...n.children];
      const body = new Writer(0, 0);
      body.n = 0;
      for (let i = off; i < entries.length; i++) {
        const [name, c] = entries[i], len = 13 + 8 + 1 + 2 + te.encode(name).length;
        if (body.n + len > count) break;
        const t = c.mode & S_IFMT;
        body.qid(c).u64(i + 1).u8(t === S_IFDIR ? 4 : t === S_IFLNK ? 10 : 8).str(name);
      }
      w.u32(body.n).raw(body.b.subarray(0, body.n));
    },
    [T.MKDIR]: (r, w) => {
      const df = fidOf(r), d = df.node, name = r.str(), mode = r.u32(), gid = r.u32();
      if (child(d, name)) fail(E.EXIST);
      const n = inode(S_IFDIR | (mode & 0o7777), { gid });
      n.parent = d; d.children.set(name, n); d.nlink++; touch(d);
      event("create", join(df.path, name), true);
      w.qid(n);
    },
    [T.UNLINKAT]: (r) => {
      const df = fidOf(r), d = df.node, name = r.str(), flags = r.u32(), n = child(d, name) ?? fail(E.NOENT);
      if (flags & 0x200) { if (!isDir(n)) fail(E.NOTDIR); if (n.children.size) fail(E.NOTEMPTY); d.nlink--; }
      else if (isDir(n)) fail(E.ISDIR);
      d.children.delete(name); n.nlink--; touch(d);
      event("delete", join(df.path, name), isDir(n));
    },
    [T.RENAMEAT]: (r) => {
      const of = fidOf(r), od = of.node, on = r.str(), nf = fidOf(r), nd = nf.node, nn = r.str(), n = child(od, on) ?? fail(E.NOENT);
      const old = child(nd, nn);
      if (old === n) return;
      if (old) {
        if (isDir(old) !== isDir(n)) fail(isDir(old) ? E.ISDIR : E.NOTDIR);
        if (isDir(old) && old.children.size) fail(E.NOTEMPTY);
        old.nlink--;
      }
      od.children.delete(on); nd.children.set(nn, n);
      if (isDir(n)) { n.parent = nd; od.nlink--; nd.nlink++; }
      touch(od); touch(nd); n.ctime = nowT();
      event("delete", join(of.path, on), isDir(n));
      event("create", join(nf.path, nn), isDir(n));
    },
    [T.SYMLINK]: (r, w) => {
      const df = fidOf(r), d = df.node, name = r.str(), target = r.str(), gid = r.u32();
      if (child(d, name)) fail(E.EXIST);
      const n = inode(S_IFLNK | 0o777, { target, gid });
      d.children.set(name, n); touch(d);
      event("create", join(df.path, name), false);
      w.qid(n);
    },
    // A socket or FIFO (host processes' unix sockets).
    [T.MKNOD]: (r, w) => {
      const df = fidOf(r), d = df.node, name = r.str(), mode = r.u32();
      r.u32(); r.u32();
      const gid = r.u32();
      if (child(d, name)) fail(E.EXIST);
      const n = inode(mode, { gid });
      d.children.set(name, n); touch(d);
      event("create", join(df.path, name), false);
      w.qid(n);
    },
    [T.READLINK]: (r, w) => { const n = fidOf(r).node; if ((n.mode & S_IFMT) !== S_IFLNK) fail(E.INVAL); w.str(n.target); },
    [T.LINK]: (r) => {
      const df = fidOf(r), d = df.node, n = fidOf(r).node, name = r.str();
      if (isDir(n)) fail(1); // EPERM
      if (child(d, name)) fail(E.EXIST);
      d.children.set(name, n); n.nlink++; touch(d); n.ctime = nowT();
      event("create", join(df.path, name), false);
    },
    [T.FSYNC]: (r) => { fidOf(r); },
    [T.STATFS]: (r, w) => { fidOf(r); w.u32(0x01021997).u32(4096).u64(1 << 20).u64(1 << 19).u64(1 << 19).u64(1 << 16).u64(1 << 15).u64(0).u32(255); },
  };
  return (msg) => {
    const r = new Reader(msg), type = msg[4], tag = r.v.getUint16(5, true);
    const h = handlers[type];
    const w = new Writer(type + 1, tag);
    try {
      if (!h) fail(95); // EOPNOTSUPP
      h(r, w);
      if (MUTATES.has(type)) onMutate();
      return w.done();
    } catch (e) {
      if (!(e instanceof P9Error)) throw e;
      return new Writer(T.LERROR + 1, tag).u32(e.errno).done();
    }
  };
}
function resize(n, size) {
  if (size > n.data.length) { const b = new Uint8Array(Math.max(size, n.data.length * 2)); b.set(n.data.subarray(0, n.size)); n.data = b; }
  else if (size < n.size) n.data.fill(0, size, n.size);
  n.size = size;
}

const gens = [];
// Every session's event port, and the changes not sent yet: sent before the answer of the request that made them,
// as the FS Worker flushes its events while there are host sessions.
const ports = []; // [port, seq word | null, quiet word | null]
let pending = [];
const flushEvents = () => {
  if (!pending.length) return;
  const events = pending;
  pending = [];
  for (const [p, seq, quiet] of ports) if (!(quiet && Atomics.load(quiet, 0))) p.postMessage({ type: "events", events, ...(seq ? { seq: Atomics.add(seq, 0, 1) + 1 } : {}) });
};
let sessions = 0;
// The requests answered, every session's (a case's maxRequests).
let served = 0;
// The sessions attached and not detached: client -> its end.
const live = new Map();
async function pump(m) {
  const gen = typeof m.gen === "number" ? new Int32Array(m.memory, m.gen, 1) : null;
  if (gen) gens.push(gen);
  const port = m.events ? [m.events, typeof m.eventSeq === "number" ? new Int32Array(m.memory, m.eventSeq, 1) : null, typeof m.quiet === "number" ? new Int32Array(m.memory, m.quiet, 1) : null] : null;
  if (port) ports.push(port);
  const client = m.client ?? "s" + ++sessions, origin = "host:" + client;
  let ended = false;
  // Its sleeps end with the session (a reply waits for room no more).
  const abort = new AbortController(), signal = abort.signal;
  // Without it every process the page ever ran had its word bumped and its port sent every change (a page's later
  // processes slower and slower, a killed watcher's port never quiet).
  live.set(client, () => {
    ended = true;
    abort.abort();
    if (gen) gens.splice(gens.indexOf(gen), 1);
    if (port) { ports.splice(ports.indexOf(port), 1); port[0].close(); }
  });
  const event = (type, path, dir) => {
    const last = pending.at(-1);
    path = MOUNT + path;
    if (last && last.type === type && last.path === path) return;
    pending.push({ origin, type, path, dir });
  };
  // Any change bumps the generation word of every other session (their caches are dropped).
  const serve = session(() => { for (const g of gens) if (g !== gen) Atomics.add(g, 0, 1); }, event);
  const rx = new RingConsumer(m.memory, m.req), tx = new RingProducer(m.memory, m.rep);
  const prof = typeof m.prof === "number" ? { on: new Int32Array(m.memory, m.prof, 1), tab: new Float64Array(m.memory, m.prof + 8, 512) } : null;
  while (!ended) {
    const batch = rx.drain(256);
    if (!batch.length) { await waitReadable(rx, { signal }); continue; }
    for (const msg of batch) {
      served++;
      const t = performance.now(), reply = serve(msg);
      if (prof && Atomics.load(prof.on, 0)) { prof.tab[msg[4] * 2]++; prof.tab[msg[4] * 2 + 1] += performance.now() - t; }
      flushEvents();
      while (!ended && !tx.tryPush(reply)) await waitWritable(tx, reply.length, { signal });
    }
  }
  // Nothing writes its rings again: a wait left on them kept them, and Chromium had no room for an ArrayBuffer after
  // about 700 processes.
  releaseWaits(rx);
  releaseWaits(tx);
}

// A session's request handler on this tree.
export { session };

self.onmessage = ({ data: m }) => {
  if (m.type === "seed") { seed(m.files, m.dirs, m.modes); self.postMessage({ type: "seeded" }); }
  else if (m.type === "attach") { pump(m).catch((e) => self.postMessage({ type: "error", message: String(e?.stack ?? e) })); self.postMessage({ type: "attached" }); }
  else if (m.type === "detach") { live.get(m.client)?.(); live.delete(m.client); self.postMessage({ type: "detached" }); }
  else if (m.type === "sessions") self.postMessage({ type: "sessions", n: live.size });
  else if (m.type === "requests") self.postMessage({ type: "requests", n: served });
};
