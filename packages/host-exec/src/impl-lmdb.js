// lmdb-js 2.5.x's native addon (the @lmdb/lmdb-<platform> prebuilds, node.napi.*.node and node.abi*.*.node, and copies of
// one: gatsby's engines bundle lmdb's JS and load a copy of its addon from .cache/query-engine/assets) in host mode
//, and 2.8.x's and 3.0's to 3.5's (@parcel/cache's, Angular's persistent build cache's; what their JS
// asks besides is marked 2.8 and 3.x below): LMDB's C++ needs a memory map of its file shared by every process, which
// no host process has. The binding
// below the package's JS (its src/*.cpp: Env, Txn, Dbi, Cursor, Compression, the write instructions its JS puts in
// shared buffers for a writer thread, the cursor's positioning) is mirrored here on a store of its own, so that lmdb's
// JS (its encodings, caching, write batching and transactions) runs as it is, in node_modules and in a bundle alike.
//   The store: one file beside the environment's data.mdb (<dir>/data.webpod.mdb, or <file>.webpod-lmdb with noSubdir; a
// data.mdb there is not read: a native lmdb in the guest has its own), a header and the transactions' records after it
// (put, del, del-value, clear, drop, a named database's creation), appended by one writer at a time and never changed:
// readers take no lock. A process keeps the keys in memory (strings of their bytes, which JS orders as LMDB's memcmp
// does; integer keys and values by their number), sorted, with each value's place in the file (values up to 64 bytes
// and duplicates in memory); a value is read from the file when it is got (in blocks of 64 KB, 16 MB of them cached). Each read transaction
// lmdb renews (its first read after a turn) reads the header and applies what other processes committed since. A write
// transaction takes the lock (<file>.lock, a lock of host-lock.js's: a symlink to its owner, one whose owner is gone
// taken over), applies what others committed, then its own operations, and commits by appending them and then the
// header's committed length (a writer killed in between leaves a header that does not count its records). A file
// twice the size of its live data is rewritten whole and renamed over (its readers' old one marked superseded):
// readers load it again.
//   Addresses: the binding takes buffers by their address (getAddress: keys, values and instructions in shared
// buffers, pointers between them); here an address is a buffer's id times 2^32 plus the offset in it, so lmdb's own
// arithmetic on them holds. Not mirrored: compression (values are stored as they are given: nothing reads the file but
// this binding), the read transaction's snapshot (a read sees what the process has applied, and its own write
// transaction's operations), the data.mdb file and its free pages (stat's page counts are 0), encryption, mapSize.

import { hostLocks } from "./host-lock.js";

const SPAN = 2 ** 32;
const MDB_KEYEXIST = -30799, MDB_NOTFOUND = -30798, MDB_BAD_VALSIZE = -30781;
const MESSAGES = {
  [-30799]: "MDB_KEYEXIST: Key/data pair already exists", [-30798]: "MDB_NOTFOUND: No matching key/data pair found",
  [-30797]: "MDB_PAGE_NOTFOUND: Requested page not found", [-30796]: "MDB_CORRUPTED: Located page was wrong type",
  [-30795]: "MDB_PANIC: Update of meta page failed or environment had fatal error", [-30794]: "MDB_VERSION_MISMATCH: Database environment version mismatch",
  [-30793]: "MDB_INVALID: File is not an LMDB file", [-30792]: "MDB_MAP_FULL: Environment mapsize limit reached",
  [-30791]: "MDB_DBS_FULL: Environment maxdbs limit reached", [-30790]: "MDB_READERS_FULL: Environment maxreaders limit reached",
  [-30781]: "MDB_BAD_VALSIZE: Unsupported size of key/DB name/data, or wrong DUPFIXED size", [-30784]: "MDB_INCOMPATIBLE: Operation and DB incompatible, or DB flags changed",
  22: "Invalid argument", 2: "No such file or directory", 13: "Permission denied", 11: "Resource temporarily unavailable",
};
// lmdb's flags: the environment's (open), a database's (Dbi), a put's, the writer's instruction words (writer.cpp).
const MDB_NOSUBDIR = 0x4000, MDB_RDONLY = 0x20000, MDB_NOTLS = 0x200000;
const MDB_REVERSEKEY = 0x02, MDB_DUPSORT = 0x04, MDB_INTEGERKEY = 0x08, MDB_DUPFIXED = 0x10, MDB_INTEGERDUP = 0x20, MDB_REVERSEDUP = 0x40, MDB_CREATE = 0x40000, HAS_VERSIONS = 0x1000;
const MDB_NOOVERWRITE = 0x10, MDB_NODUPDATA = 0x20;
const TXN_ABORTABLE = 1, DELETE_ON_CLOSE = 2;
const PUT = 15, DEL = 13, DEL_VALUE = 14, START_BLOCK = 1, START_CONDITION_BLOCK = 4, BLOCK_END = 2, POINTER_NEXT = 3, USER_CALLBACK = 8, DROP_DB = 12;
const HAS_KEY = 4, HAS_VALUE = 2, CONDITIONAL = 8, CONDITIONAL_VERSION = 0x100, SET_VERSION = 0x200, COMPRESSIBLE = 0x100000, DELETE_DATABASE = 0x400, USER_CALLBACK_STRICT_ORDER = 0x100000;
// (2.8, 3.x) ifVersion's ifLessThan (and allowNotFound, which their JS gives the same flag), 3.x's instructedWrite.
const CONDITIONAL_VERSION_LESS_THAN = 0x800, CONDITIONAL_ALLOW_NOTFOUND = 0x1000, ASSIGN_TIMESTAMP = 0x2000;
const IF_NO_EXISTS = MDB_NOOVERWRITE;
const TXN_HAD_ERROR = 0x40000000, TXN_DELIMITER = 0x8000000, TXN_COMMITTED = 0x10000000, WAITING_OPERATION = 0x2000000, FAILED_CONDITION = 0x4000000, FINISHED_OPERATION = 0x1000000;
const ANY_VERSION = 3.542694326329068e-103;
// The cursor's position flags (cursor.cpp doPosition).
const C_VALUES = 0x100, C_REVERSE = 0x400, C_VALUES_FOR_KEY = 0x800, C_ONLY_COUNT = 0x1000, C_EXACT = 0x4000, C_INCLUSIVE_END = 0x8000, C_EXCLUSIVE_START = 0x10000;
const START_ADDRESS_POSITION = 4064;
const MAX_KEY_SIZE = 1978;
// The store: its header, records, what stays in memory.
const MAGIC = 0x4d4c5057, FORMAT = 1, HEADER = 64, INLINE = 64, BLOCK = 1 << 16, VALUE_CACHE = 16 << 20, RECORD = 13;
const R_DBI = 1, R_PUT = 2, R_DEL = 3, R_DELV = 4, R_CLEAR = 5, R_DROP = 6, R_COMMIT = 7;
const LOCK_WAIT = 120000;

const te = new TextEncoder(), td = new TextDecoder();
// Keys and duplicates as strings of their bytes (a char per byte): JS compares those as memcmp does.
const str = (b) => {
  if (b.length <= 4096) return String.fromCharCode.apply(null, b);
  let s = "";
  for (let i = 0; i < b.length; i += 4096) s += String.fromCharCode.apply(null, b.subarray(i, i + 4096));
  return s;
};
const bytesOf = (s) => { const b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); return b; };
const scmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const srev = (a, b) => { let i = a.length - 1, j = b.length - 1; for (; i >= 0 && j >= 0; i--, j--) { const d = a.charCodeAt(i) - b.charCodeAt(j); if (d) return d; } return a.length - b.length; };
// MDB_INTEGERKEY / INTEGERDUP: unsigned ints of 4 or 8 bytes, the machine's (little-endian) order.
const sint = (a, b) => { if (a.length !== b.length) return a.length - b.length; for (let i = a.length - 1; i >= 0; i--) { const d = a.charCodeAt(i) - b.charCodeAt(i); if (d) return d; } return 0; };
const keyCmp = (flags) => (flags & MDB_INTEGERKEY ? sint : flags & MDB_REVERSEKEY ? srev : scmp);
const dupCmp = (flags) => (flags & MDB_INTEGERDUP ? sint : flags & MDB_REVERSEDUP ? srev : scmp);
const lower = (arr, x, cmp) => { let lo = 0, hi = arr.length; while (lo < hi) { const m = (lo + hi) >> 1; if (cmp(arr[m], x) < 0) lo = m + 1; else hi = m; } return lo; };
const lowerKey = (arr, x, cmp) => { let lo = 0, hi = arr.length; while (lo < hi) { const m = (lo + hi) >> 1; if (cmp(arr[m].s, x) < 0) lo = m + 1; else hi = m; } return lo; };
const w32 = (b, p, x) => { b[p] = x; b[p + 1] = x >>> 8; b[p + 2] = x >>> 16; b[p + 3] = x >>> 24; };
const r32 = (b, p) => (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0;
const vsize = (e) => (typeof e.v === "number" ? e.l : e.v.length);

// ---- per process (thread): the address space of buffers, the binding's objects, the open stores ----
const states = new WeakMap();
function stateOf(ctx) {
  let st = states.get(ctx);
  if (st) return st;
  const ids = new WeakMap(), bufs = new Map();
  let nextBuf = 1, sinceSweep = 0;
  const objects = new Map();
  let nextObj = 1;
  st = {
    // A buffer's base address: an id of its own times 2^32.
    base(ab) {
      let id = ids.get(ab);
      if (!id) {
        id = nextBuf++;
        ids.set(ab, id);
        bufs.set(id, new WeakRef(ab));
        if (++sinceSweep > 4096) { sinceSweep = 0; for (const [i, r] of bufs) if (!r.deref()) bufs.delete(i); }
      }
      return id * SPAN;
    },
    address(view) { return st.base(view.buffer) + view.byteOffset; },
    // An address's buffer and offset.
    at(addr) {
      const id = Math.floor(addr / SPAN), ab = bufs.get(id)?.deref();
      if (!ab) throw new Error("lmdb (host mode): no buffer at address " + addr);
      return { ab, off: addr - id * SPAN };
    },
    bytes(addr, len) { const { ab, off } = st.at(addr); return new Uint8Array(ab, off, len); },
    put(o) { const a = nextObj++ * 8; objects.set(a, o); return a; },
    get(a) { const o = objects.get(a); if (!o) throw new Error("lmdb (host mode): no object at " + a); return o; },
    drop(a) { objects.delete(a); },
    stores: new Map(), // file -> Store
    target: null, // setGlobalBuffer's
  };
  states.set(ctx, st);
  return st;
}

// ---- the writer lock: <file>.lock, a lock of host-lock.js's (a symlink to its owner, taken over once it is gone) ----
const sleepArr = new Int32Array(new SharedArrayBuffer(4));
const sleep = (ms) => Atomics.wait(sleepArr, 0, 0, ms);
// A thread its parent saw end (terminate()) while it still runs: it does not commit (its lock may be another's).
const ended = (ctx) => !!(ctx.host.thread && ctx.host.threadAlive && !ctx.host.threadAlive(ctx.host.thread.tid));
function takeLock(ctx, path) {
  const locks = hostLocks(ctx), started = Date.now();
  for (let wait = 1; !locks.take(path); wait = Math.min(wait * 2, 32)) {
    if (Date.now() - started > LOCK_WAIT) throw new Error("lmdb (host mode): " + path + " has been locked for " + LOCK_WAIT / 1000 + " s");
    sleep(wait);
  }
}
const releaseLock = (ctx, path) => { try { hostLocks(ctx).release(path); } catch {} };

// ---- the store ----
let versions = 0;
class Db {
  constructor(id, name, flags) {
    this.id = id; this.name = name; this.flags = flags;
    this.dup = !!(flags & MDB_DUPSORT);
    this.cmp = keyCmp(flags); this.dcmp = dupCmp(flags);
    this.empty();
  }
  // Entries: { s: key, v: value, l } ({ s, vals: [...] } with dupSort): v a small value's string of bytes, a larger
  // one's offset in the file (l its length), or its bytes until the transaction that wrote it commits.
  empty() { this.map = new Map(); this.sorted = []; this.fresh = []; this.stale = false; this.n = 0; this.bytes = 0; this.touch(); }
  // Changes with every mutation: cursors position again.
  touch() { this.version = ++versions; }
  entries() {
    if (this.fresh.length || this.stale) {
      let a = this.stale ? this.sorted.filter((e) => !e.dead) : this.sorted;
      if (this.fresh.length) {
        const cmp = this.cmp, b = this.fresh.filter((e) => !e.dead).sort((x, y) => cmp(x.s, y.s));
        const out = new Array(a.length + b.length);
        let i = 0, j = 0, o = 0;
        while (i < a.length && j < b.length) out[o++] = cmp(a[i].s, b[j].s) <= 0 ? a[i++] : b[j++];
        while (i < a.length) out[o++] = a[i++];
        while (j < b.length) out[o++] = b[j++];
        a = out;
      }
      this.sorted = a; this.fresh = []; this.stale = false;
    }
    return this.sorted;
  }
}

// A transaction's records: in chunks (a record in one) of 4 KB, then as large as the records so far, up to a megabyte;
// t.n bytes in all.
const CHUNK = 1 << 20;
const newBuf = () => ({ chunks: [], cur: null, base: 0, pos: 0, n: 0 });
const room = (t, need) => {
  if (t.cur && t.pos + need <= t.cur.length) return;
  if (t.cur) { t.chunks.push(t.cur.subarray(0, t.pos)); t.base += t.pos; }
  t.cur = new Uint8Array(Math.max(need, Math.min(CHUNK, Math.max(4096, t.n)))); t.pos = 0;
};
// A record to t: [u32 size][u8 op] then u32s, byte arrays and strings of bytes; where its last part is in t.
function encode(t, op, parts) {
  let n = 1;
  for (const x of parts) n += typeof x === "number" ? 4 : x.length;
  room(t, 4 + n);
  const b = t.cur;
  let p = t.pos, last = p;
  w32(b, p, n); b[p + 4] = op; p += 5;
  for (const x of parts) {
    last = p;
    if (typeof x === "number") { w32(b, p, x); p += 4; }
    else if (typeof x === "string") { for (let i = 0; i < x.length; i++) b[p + i] = x.charCodeAt(i); p += x.length; }
    else { b.set(x, p); p += x.length; }
  }
  t.pos = p; t.n = t.base + p;
  return t.base + last;
}
// Bytes of the record just encoded, at (in t), as they are in t's chunk.
const viewOf = (t, at, len) => t.cur.subarray(at - t.base, at - t.base + len);
const truncate = (t, n) => {
  while (n < t.base) { const c = t.chunks.pop(); t.base -= c.length; t.cur = new Uint8Array(c.buffer); }
  t.pos = n - t.base; t.n = n;
};
const writeOut = (fs, fd, t, at) => {
  for (const c of t.cur ? [...t.chunks, t.cur.subarray(0, t.pos)] : t.chunks) {
    for (let w = 0; w < c.length; ) w += fs.writeSync(fd, c, w, c.length - w, at + w);
    at += c.length;
  }
};

// An environment directory's store: <dir>/data.webpod.mdb. It was <dir>/.webpod-lmdb, a dot file, which a clean of the
// directory's files that skips dot files (gatsby's delete of its cache: globby's `.cache/**`, dot: false) left behind,
// as it does not native lmdb's data.mdb. A
// store of the old name moves to the new one when the new one is not there, its lock first (a writer holding it is still
// waited for); a rename that finds nothing is another process's move. Where it cannot move (read-only), the old one is
// used.
function storeIn(fs, dir) {
  const file = dir + "/data.webpod.mdb", old = dir + "/.webpod-lmdb";
  const there = (f) => { try { fs.lstatSync(f); return true; } catch { return false; } };
  if (there(file) || !there(old)) return file;
  try {
    if (there(old + ".lock") && !there(file + ".lock")) try { fs.renameSync(old + ".lock", file + ".lock"); } catch (e) { if (e?.code !== "ENOENT") throw e; }
    fs.renameSync(old, file);
  } catch (e) { if (e?.code !== "ENOENT") return old; }
  return file;
}

class Store {
  constructor(ctx, file, readOnly) {
    this.ctx = ctx; this.file = file; this.lockPath = file + ".lock"; this.readOnly = readOnly;
    this.fs = ctx.requireBuiltin("fs");
    this.fd = null; this.generation = 0; this.applied = HEADER; this.txnId = 0;
    this.dbis = new Map(); this.names = new Map();
    this.txn = null; this.refs = 0; this.writers = new Set();
    this.reset();
    this.refresh();
  }
  reset() {
    this.dbis.clear(); this.names.clear(); this.nextDbi = 2; this.applied = HEADER;
    this.cache = new Map(); this.cached = 0; this.last = null;
    this.dbis.set(1, new Db(1, null, 0)); this.names.set(null, 1);
  }
  open() {
    if (this.fd !== null) return true;
    try { this.fd = this.fs.openSync(this.file, this.readOnly ? "r" : "r+"); return true; } catch (e) {
      if (e?.code !== "ENOENT") throw e;
      return false;
    }
  }
  header() {
    const h = new Uint8Array(HEADER), dv = new DataView(h.buffer);
    if (this.fs.readSync(this.fd, h, 0, HEADER, 0) < HEADER || dv.getUint32(0, true) !== MAGIC) return null;
    return { superseded: !!(dv.getUint32(12, true) & 1), committed: dv.getFloat64(16, true), generation: dv.getFloat64(24, true), txnId: dv.getFloat64(32, true) };
  }
  // What other processes committed since this one last looked (all of it again when the file was rewritten).
  refresh() {
    if (this.fd === null && !this.open()) return;
    let h = this.header();
    if (h?.superseded) {
      try { this.fs.closeSync(this.fd); } catch {}
      this.fd = null;
      if (!this.open()) { this.reset(); this.generation = 0; return; }
      h = this.header();
    }
    if (!h) return;
    if (h.generation !== this.generation || h.committed < this.applied) { this.reset(); this.generation = h.generation; }
    if (h.committed > this.applied) this.scan(this.applied, h.committed);
    this.txnId = h.txnId;
  }
  scan(from, to) {
    const CHUNK = 1 << 20;
    let buf = new Uint8Array(0), bufAt = from;
    const need = (pos, n) => {
      if (pos + n <= bufAt + buf.length) return;
      const b = new Uint8Array(Math.min(Math.max(CHUNK, n), to - pos));
      let got = 0;
      while (got < b.length) { const k = this.fs.readSync(this.fd, b, got, b.length - got, pos + got); if (!k) break; got += k; }
      if (got < n) throw new Error("lmdb (host mode): " + this.file + " is shorter than its header says");
      buf = b; bufAt = pos;
    };
    for (let pos = from; pos < to; ) {
      need(pos, 5);
      const len = r32(buf, pos - bufAt);
      need(pos, 4 + len);
      this.apply(buf, pos - bufAt + 4, bufAt);
      pos += 4 + len;
    }
    this.applied = to;
  }
  // One record of the file, at o in b (whose first byte is at the file's offset base).
  apply(b, o, base) {
    const op = b[o];
    let p = o + 1;
    const u32 = () => { const v = r32(b, p); p += 4; return v; };
    if (op === R_DBI) {
      const id = u32(), flags = u32(), n = u32(), name = n === 0xffffffff ? null : td.decode(b.subarray(p, p + n));
      this.dbis.set(id, new Db(id, name, flags)); this.names.set(name, id); this.nextDbi = Math.max(this.nextDbi, id + 1);
      return;
    }
    if (op === R_COMMIT) return;
    const db = this.dbis.get(u32());
    if (!db) return;
    if (op === R_CLEAR || op === R_DROP) { this.clearDb(db); if (op === R_DROP && db.id !== 1) { this.dbis.delete(db.id); this.names.delete(db.name); } return; }
    const klen = u32(), s = str(b.subarray(p, p + klen));
    p += klen;
    if (op === R_DEL) { this.delKey(db, s); return; }
    const vlen = u32();
    if (db.dup) { const v = str(b.subarray(p, p + vlen)); if (op === R_PUT) this.putDup(db, s, v, 0); else this.delDup(db, s, v); return; }
    if (vlen <= INLINE) this.putKey(db, s, str(b.subarray(p, p + vlen)), 0, 0); else this.putKey(db, s, base + p, vlen, 0);
  }
  // ---- the index's operations (a write transaction's, with their undo; the file's when scanned) ----
  putKey(db, s, v, l, flags, undo) {
    const e = db.map.get(s);
    if (e) {
      if (flags & MDB_NOOVERWRITE) return MDB_KEYEXIST;
      const ov = e.v, ol = e.l, ob = vsize(e);
      e.v = v; e.l = l; db.bytes += vsize(e) - ob; db.touch();
      undo?.push(() => { db.bytes += ob - vsize(e); e.v = ov; e.l = ol; db.touch(); });
      return 0;
    }
    const n = { s, v, l };
    db.map.set(s, n); db.fresh.push(n); db.n++; db.bytes += RECORD + s.length + vsize(n); db.touch();
    undo?.push(() => { n.dead = true; db.map.delete(s); db.stale = true; db.n--; db.bytes -= RECORD + s.length + vsize(n); db.touch(); });
    return 0;
  }
  putDup(db, s, v, flags, undo) {
    const e = db.map.get(s);
    if (e) {
      if (flags & MDB_NOOVERWRITE) return MDB_KEYEXIST;
      const i = lower(e.vals, v, db.dcmp);
      if (i < e.vals.length && db.dcmp(e.vals[i], v) === 0) return flags & MDB_NODUPDATA ? MDB_KEYEXIST : 1;
      e.vals.splice(i, 0, v); db.n++; db.bytes += RECORD + s.length + v.length; db.touch();
      undo?.push(() => { e.vals.splice(lower(e.vals, v, db.dcmp), 1); db.n--; db.bytes -= RECORD + s.length + v.length; db.touch(); });
      return 0;
    }
    const n = { s, vals: [v] };
    db.map.set(s, n); db.fresh.push(n); db.n++; db.bytes += RECORD + s.length + v.length; db.touch();
    undo?.push(() => { n.dead = true; db.map.delete(s); db.stale = true; db.n--; db.bytes -= RECORD + s.length + v.length; db.touch(); });
    return 0;
  }
  delKey(db, s, undo) {
    const e = db.map.get(s);
    if (!e) return MDB_NOTFOUND;
    const count = db.dup ? e.vals.length : 1, size = db.dup ? e.vals.reduce((t, v) => t + RECORD + s.length + v.length, 0) : RECORD + s.length + vsize(e);
    e.dead = true; db.map.delete(s); db.stale = true; db.n -= count; db.bytes -= size; db.touch();
    undo?.push(() => { const n = db.dup ? { s, vals: e.vals } : { s, v: e.v, l: e.l }; db.map.set(s, n); db.fresh.push(n); db.n += count; db.bytes += size; db.touch(); });
    return 0;
  }
  delDup(db, s, v, undo) {
    const e = db.map.get(s);
    if (!e) return MDB_NOTFOUND;
    const i = lower(e.vals, v, db.dcmp);
    if (i >= e.vals.length || db.dcmp(e.vals[i], v) !== 0) return MDB_NOTFOUND;
    if (e.vals.length === 1) return this.delKey(db, s, undo);
    e.vals.splice(i, 1); db.n--; db.bytes -= RECORD + s.length + v.length; db.touch();
    undo?.push(() => { e.vals.splice(lower(e.vals, v, db.dcmp), 0, v); db.n++; db.bytes += RECORD + s.length + v.length; db.touch(); });
    return 0;
  }
  clearDb(db, undo) {
    const saved = { map: db.map, sorted: db.entries(), n: db.n, bytes: db.bytes };
    db.empty();
    undo?.push(() => { db.map = saved.map; db.sorted = saved.sorted; db.fresh = []; db.stale = false; db.n = saved.n; db.bytes = saved.bytes; db.touch(); });
  }
  // A value as stored: in memory, or read from the file, in blocks of 64 KB (VALUE_CACHE bytes of them cached; the file
  // below its committed length does not change).
  value(e) {
    const off = e.v;
    if (typeof off === "string") return bytesOf(off);
    if (typeof off !== "number") return off;
    const len = e.l, i = Math.floor(off / BLOCK), j = Math.floor((off + len - 1) / BLOCK);
    if (len > BLOCK) return this.read(off, len);
    if (i === j) { const b = this.block(i), o = off - i * BLOCK; return b.subarray(o, o + len); }
    const out = new Uint8Array(len), a = this.block(i), o = off - i * BLOCK;
    out.set(a.subarray(o), 0);
    out.set(this.block(j).subarray(0, len - (a.length - o)), a.length - o);
    return out;
  }
  block(i) {
    const end = Math.min((i + 1) * BLOCK, this.applied) - i * BLOCK;
    let b = this.last?.i === i ? this.last.b : this.cache.get(i);
    if (b && b.length >= end) {
      if (this.last?.i !== i) { this.cache.delete(i); this.cache.set(i, b); this.last = { i, b }; }
      return b;
    }
    if (b) { this.cache.delete(i); this.cached -= b.length; }
    b = this.read(i * BLOCK, end);
    this.cache.set(i, b); this.cached += b.length; this.last = { i, b };
    for (const [k, x] of this.cache) { if (this.cached <= VALUE_CACHE) break; this.cache.delete(k); this.cached -= x.length; }
    return b;
  }
  read(off, len) {
    const b = new Uint8Array(len);
    for (let got = 0; got < len; ) { const k = this.fs.readSync(this.fd, b, got, len - got, off + got); if (!k) throw new Error("lmdb (host mode): " + this.file + " ends inside a value"); got += k; }
    return b;
  }
  // ---- write transactions ----
  begin() {
    if (this.readOnly) throw lmdbErr(13);
    if (this.txn) throw new Error("lmdb (host mode): a write transaction is open on " + this.file + " in this thread already (another copy of lmdb's)");
    takeLock(this.ctx, this.lockPath);
    try { this.refresh(); } catch (e) { releaseLock(this.ctx, this.lockPath); throw e; }
    this.txn = { ...newBuf(), undo: [], marks: [], puts: [] };
  }
  record(op, parts) { return encode(this.txn, op, parts); }
  mark() { const t = this.txn; t.marks.push({ n: t.n, undo: t.undo.length, puts: t.puts.length }); }
  release() { this.txn.marks.pop(); }
  rollback() {
    const t = this.txn, m = t.marks.pop();
    while (t.undo.length > m.undo) t.undo.pop()();
    truncate(t, m.n); t.puts.length = m.puts;
  }
  abort() {
    const t = this.txn;
    this.txn = null;
    try { while (t.undo.length) t.undo.pop()(); } finally { releaseLock(this.ctx, this.lockPath); this.wake(); }
  }
  commit() {
    const t = this.txn;
    try {
      if (!t.n) return;
      if (ended(this.ctx)) throw new Error("lmdb (host mode): this thread ended: its write transaction on " + this.file + " is not committed");
      if (this.fd === null && !this.create()) throw lmdbErr(2);
      const commit = new Uint8Array(8);
      new DataView(commit.buffer).setFloat64(0, ++this.txnId, true);
      encode(t, R_COMMIT, [commit]);
      const at = this.applied;
      writeOut(this.fs, this.fd, t, at);
      this.applied = at + t.n;
      this.writeHeader();
      // The values now in the file: their places instead of their bytes (not the small ones).
      for (const p of t.puts) if (!p.e.dead && p.e.v === p.v) { p.e.v = at + p.at; p.e.l = p.v.length; }
      let live = 0;
      for (const db of this.dbis.values()) live += db.bytes;
      if (this.applied - HEADER > 2 * Math.max(live, 1 << 20)) this.compact();
    } catch (e) {
      try { while (t.undo.length) t.undo.pop()(); } catch {}
      throw e;
    } finally {
      this.txn = null;
      releaseLock(this.ctx, this.lockPath);
      this.wake();
    }
  }
  // The writers (of this store's environments) that waited for a transaction to end.
  wake() { for (const w of this.writers) w.resume(); }
  create() {
    try { this.fd = this.fs.openSync(this.file, "wx+"); } catch (e) { if (e?.code === "EEXIST") return this.open(); throw e; }
    this.generation = Math.floor(Math.random() * 2 ** 52) + 1;
    this.applied = HEADER;
    this.writeHeader();
    return true;
  }
  writeHeader(fd = this.fd, committed = this.applied, generation = this.generation, flags = 0) {
    const h = new Uint8Array(HEADER), dv = new DataView(h.buffer);
    dv.setUint32(0, MAGIC, true); dv.setUint32(8, FORMAT, true); dv.setUint32(12, flags, true);
    dv.setFloat64(16, committed, true); dv.setFloat64(24, generation, true); dv.setFloat64(32, this.txnId, true);
    this.fs.writeSync(fd, h, 0, HEADER, 0);
  }
  // The file rewritten with what is live (in the lock), renamed over the old one, which is marked superseded.
  compact() {
    const tmp = this.file + ".c" + Math.floor(Math.random() * 2 ** 32).toString(36);
    const fd = this.fs.openSync(tmp, "w+");
    try {
      const generation = Math.floor(Math.random() * 2 ** 52) + 1;
      let t = newBuf(), base = HEADER;
      const moved = [];
      const flush = () => { writeOut(this.fs, fd, t, base); base += t.n; t = newBuf(); };
      for (const db of this.dbis.values()) {
        if (db.id !== 1) { const name = db.name === null ? null : te.encode(db.name); encode(t, R_DBI, [db.id, db.flags, name === null ? 0xffffffff : name.length, ...(name ? [name] : [])]); }
        for (const e of db.entries()) {
          if (db.dup) { for (const v of e.vals) encode(t, R_PUT, [db.id, e.s.length, e.s, v.length, v]); }
          else {
            const v = this.value(e), at = encode(t, R_PUT, [db.id, e.s.length, e.s, v.length, v]);
            if (v.length > INLINE) moved.push([e, base + at, v.length]);
          }
          if (t.n > 1 << 20) flush();
        }
      }
      const commit = new Uint8Array(8);
      new DataView(commit.buffer).setFloat64(0, this.txnId, true);
      encode(t, R_COMMIT, [commit]);
      flush();
      this.writeHeader(fd, base, generation);
      this.fs.closeSync(fd);
      // The old file marked superseded before the new one takes its name: killed in between, it stays the store (a
      // writer's next commit unmarks it); the other way round, a process that has it open would go on with it, and
      // commit to a file that is no longer the store.
      this.writeHeader(this.fd, this.applied, this.generation, 1);
      this.fs.renameSync(tmp, this.file);
      this.fs.closeSync(this.fd);
      this.fd = this.fs.openSync(this.file, "r+");
      this.generation = generation; this.applied = base;
      for (const [e, off, len] of moved) { e.v = off; e.l = len; }
      this.cache.clear(); this.cached = 0; this.last = null;
    } catch (e) {
      try { this.fs.closeSync(fd); } catch {}
      try { this.fs.unlinkSync(tmp); } catch {}
      throw e;
    }
  }
  // ---- what a transaction does (records and undo) ----
  openDb(name, flags, create) {
    const id = this.names.get(name ?? null);
    if (id !== undefined) return this.dbis.get(id);
    if (!create) return null;
    if (!this.txn) throw lmdbErr(22);
    const db = new Db(this.nextDbi++, name ?? null, flags & (MDB_REVERSEKEY | MDB_DUPSORT | MDB_INTEGERKEY | MDB_DUPFIXED | MDB_INTEGERDUP | MDB_REVERSEDUP));
    this.dbis.set(db.id, db); this.names.set(db.name, db.id);
    const n = db.name === null ? null : te.encode(db.name);
    this.record(R_DBI, [db.id, db.flags, n === null ? 0xffffffff : n.length, ...(n ? [n] : [])]);
    this.txn.undo.push(() => { this.dbis.delete(db.id); this.names.delete(db.name); this.nextDbi--; });
    return db;
  }
  put(db, k, v, flags) {
    const s = str(k), undo = this.txn.undo;
    if (db.dup) {
      const val = str(v), rc = this.putDup(db, s, val, flags, undo);
      if (rc === 0) this.record(R_PUT, [db.id, s.length, s, v.length, v]);
      return rc > 0 ? 0 : rc;
    }
    if (flags & MDB_NOOVERWRITE && db.map.has(s)) return MDB_KEYEXIST;
    // (v is lmdb's buffer, written again after this write: the value's bytes are the record's; a small one a string)
    const at = this.record(R_PUT, [db.id, s.length, s, v.length, v]), val = v.length > INLINE ? viewOf(this.txn, at, v.length) : str(v);
    this.putKey(db, s, val, 0, 0, undo);
    if (val.length > INLINE) this.txn.puts.push({ e: db.map.get(s), v: val, at });
    return 0;
  }
  del(db, k) { const s = str(k), rc = this.delKey(db, s, this.txn.undo); if (rc === 0) this.record(R_DEL, [db.id, s.length, s]); return rc; }
  delVal(db, k, v) {
    if (!db.dup) return this.del(db, k);
    const s = str(k), val = str(v), rc = this.delDup(db, s, val, this.txn.undo);
    if (rc === 0) this.record(R_DELV, [db.id, s.length, s, v.length, v]);
    return rc;
  }
  clear(db) { this.clearDb(db, this.txn.undo); this.record(R_CLEAR, [db.id]); }
  drop(db) {
    this.clearDb(db, this.txn.undo);
    if (db.id !== 1) { this.dbis.delete(db.id); this.names.delete(db.name); this.txn.undo.push(() => { this.dbis.set(db.id, db); this.names.set(db.name, db.id); }); }
    this.record(R_DROP, [db.id]);
  }
}
const COMMITTED_KEY = "__committed__";
const lmdbErr = (rc) => { const e = new Error(MESSAGES[rc] ?? MESSAGES[-rc] ?? "lmdb error " + rc); e.code = rc; return e; };

export function lmdbBinding(ctx, version) {
  const st = stateOf(ctx);
  // lmdb 2.8's and 3.x's JS ask more of their addon than 2.5's (below where they do).
  const [major, minor] = String(version ?? "").split(".").map(Number);
  const v28 = major > 2 || (major === 2 && minor >= 8), v3 = major >= 3;
  const fs = ctx.requireBuiltin("fs"), path = ctx.requireBuiltin("path"), { Buffer } = ctx.requireBuiltin("buffer");
  const later = (f) => { ctx.loop.ref(); ctx.host.defer(() => { ctx.loop.unref(); ctx.loop.callback(f); }); };

  class Compression {
    constructor(options) {
      this.threshold = options?.threshold ?? 1000;
      this.target = null; this.targetSize = 0;
      this.address = st.put(this);
    }
    // (2.8 and 3.x: the target's ArrayBuffer, its offset, its size; 2.5: the target, its size)
    setBuffer(target, a, b) {
      if (v28) { this.target = new Uint8Array(target, a); this.targetSize = b; } else { this.target = target; this.targetSize = a; }
    }
  }

  // An environment: its store (one per file in the process: lmdb's copies in a process share it, as LMDB's envs do).
  class Env {
    // $txn: this binding's write transaction (its nesting, a writer's); lmdb's JS has an env.writeTxn of its own.
    constructor() { this.address = st.put(this); this.store = null; this.$txn = null; this.renewed = false; this.writer = null; this.flags = 0; this.jsFlags = 0; }
    open(options, flags, jsFlags) {
      const p = path.resolve(String(options.path));
      const file = flags & MDB_NOSUBDIR ? p + ".webpod-lmdb" : storeIn(ctx.requireBuiltin("fs"), p);
      let store = st.stores.get(file);
      if (!store) { store = new Store(ctx, file, !!(flags & MDB_RDONLY)); store.flags = flags | MDB_NOTLS; st.stores.set(file, store); }
      store.refs++;
      this.store = store; this.keyBuffer = options.keyBytes; this.compression = options.compression ?? null;
      this.flags = store.flags; this.jsFlags = jsFlags;
      return 0;
    }
    getMaxKeySize() { return MAX_KEY_SIZE; }
    close() {
      if (!this.store) throw new Error("The environment is already closed.");
      const s = this.store;
      this.store = null;
      if (this.writer) { s.writers.delete(this.writer); this.writer = null; }
      if (--s.refs <= 0) {
        st.stores.delete(s.file);
        if (s.fd !== null) try { fs.closeSync(s.fd); } catch {}
        if (this.jsFlags & DELETE_ON_CLOSE) try { fs.unlinkSync(s.file); } catch {}
      }
    }
    // Reads: what other processes committed, at the first read of a renewed read transaction.
    read() { if (!this.$txn && !this.renewed) { this.store.refresh(); this.renewed = true; } }
    beginTxn(flags) {
      if (this.$txn) {
        if (flags & TXN_ABORTABLE) { this.store.mark(); this.$txn = { flags, parent: this.$txn, child: true }; }
        else this.$txn = { flags, parent: this.$txn, joined: true };
        return;
      }
      this.store.begin();
      this.$txn = { flags: flags | TXN_ABORTABLE, parent: null };
    }
    commitTxn() {
      const t = this.$txn;
      this.$txn = t.parent;
      if (t.child) this.store.release();
      else if (!t.joined) { this.renewed = false; this.store.commit(); }
    }
    abortTxn() {
      const t = this.$txn;
      if (t.joined) throw new Error("Can not abort this transaction");
      this.$txn = t.parent;
      if (t.child) this.store.rollback();
      else { this.renewed = false; this.store.abort(); }
    }
    sync(callback) { if (typeof callback === "function") later(() => callback()); }
    // (2.8, 3.x) The asynchronous transaction callbacks of a writer's transaction are done: it goes on.
    resumeWriting() { this.writer?.resumeWriting(); }
    // (3.x) The id the write transaction open now commits with.
    getWriteTxnId() { if (!this.$txn) throw new Error("There is no active write transaction."); return this.store.txnId + 1; }
    startWriting(address, callback) {
      if (!this.store) throw new Error("The environment is already closed.");
      const w = new Writer(this, address, callback);
      if (this.writer) this.store.writers.delete(this.writer);
      this.writer = w;
      this.store.writers.add(w);
      w.schedule();
    }
    stat() { return dbStat(this.store.dbis.get(1)); }
    freeStat() { return dbStat(null); }
    info() { return { mapSize: 0x20000, lastPageNumber: 1, lastTxnId: this.store.txnId, maxReaders: 126, numReaders: 1 }; }
    readerCheck() { return 0; }
    readerList() { return []; }
    copy(target, compact, callback) {
      const cb = typeof compact === "function" ? compact : callback;
      try { this.store.refresh(); if (this.store.fd !== null) fs.copyFileSync(this.store.file, String(target)); later(() => cb?.()); } catch (e) { later(() => cb?.(e)); }
    }
    resetCurrentReadTxn() { this.renewed = false; }
  }
  const dbStat = (db) => ({ pageSize: 4096, treeDepth: db && db.map.size ? 1 : 0, treeBranchPageCount: 0, treeLeafPageCount: db && db.map.size ? 1 : 0, entryCount: db ? db.n : 0, overflowPages: 0 });

  // A read transaction (lmdb's JS has only these; its writes go through the env): renewed lazily, as LMDB's.
  class Txn {
    constructor(env, options) {
      const flags = typeof options === "number" ? options : options?.readOnly ? MDB_RDONLY : 0;
      if (!(flags & MDB_RDONLY)) throw new Error("lmdb (host mode): a write Txn object is not supported (transactions go through the environment)");
      this.env = env; this.address = st.put(this); this.open = true;
      env.renewed = false;
    }
    commit() { if (!this.open) throw new Error("The transaction is already closed."); this.open = false; this.env.renewed = false; st.drop(this.address); }
    abort() { if (!this.open) throw new Error("The transaction is already closed."); this.open = false; this.env.renewed = false; st.drop(this.address); }
    renew() { this.env.renewed = false; }
  }

  // A database handle: its store's database by id (the store loads its databases again when the file was rewritten).
  class Dbi {
    constructor(env, flags, name, keyType, compression) {
      this.env = env; this.address = st.put(this); this.keyType = keyType; this.compression = compression ?? null;
      // (useVersions: 0x1000 in 2.5, 0x100 in 2.8 and 3.x)
      const versions = v28 ? 0x100 : HAS_VERSIONS;
      this.hasVersions = !!(flags & versions);
      env.read();
      const db = env.store.openDb(typeof name === "string" ? name : null, flags & ~versions, !!(flags & MDB_CREATE));
      this.dbi = db ? db.id : 0xffffffff;
      // (whether a database has versions is its Dbi's, not in the file: getAsync's values leave them out)
      if (db && this.hasVersions) (env.versioned ??= new Set()).add(db.id);
    }
    get db() { return this.env.store?.dbis.get(this.dbi) ?? null; }
    close() { st.drop(this.address); }
    drop(options) {
      const del = options && typeof options.justFreePages === "boolean" ? !options.justFreePages : true;
      if (!this.env.$txn) throw lmdbErr(22);
      const db = this.db;
      if (!db) return;
      if (del) this.env.store.drop(db); else this.env.store.clear(db);
    }
    stat() { this.env.read(); return dbStat(this.db); }
  }

  // A value to the buffer the JS reads it from (the compression's for a compressed database, else setGlobalBuffer's),
  // when it fits; its version (useVersions: the value's first 8 bytes) to the key buffer, as LMDB's getVersionAndUncompress.
  const deliver = (dbi, value) => {
    let data = value;
    if (dbi.hasVersions) { dbi.env.keyBuffer.set(value.subarray(0, 8), 16); data = value.subarray(8); }
    const target = dbi.compression ? dbi.compression.target : st.target;
    // (the size of setGlobalBuffer's buffer, not its length: lmdb's JS sets that to the last value's size)
    const room = dbi.compression ? dbi.compression.targetSize : (target?.byteLength ?? 0);
    if (target && data.length <= room) target.set(data, 0);
    return data;
  };
  const entryOf = (dbi, keySize) => {
    dbi.env.read();
    return dbi.db?.map.get(str(dbi.env.keyBuffer.subarray(0, keySize)));
  };
  const firstValue = (dbi, e) => (dbi.db.dup ? bytesOf(e.vals[0]) : dbi.env.store.value(e));
  const unversioned = (dbi, v) => { if (dbi.hasVersions) { dbi.env.keyBuffer.set(v.subarray(0, 8), 16); return v.subarray(8); } return v; };

  // Cursors: (i, j) in the database's sorted entries (j a duplicate), positioned again by key when the database changed.
  class Cursor {
    constructor(dbi) { this.dbi = dbi; this.address = st.put(this); this.i = -1; this.j = 0; this.flags = 0; this.endKey = null; this.key = null; this.val = null; this.gap = false; this.version = 0; dbi.env.read(); }
    close() { st.drop(this.address); }
    del() {
      const e = this.current();
      if (!e) throw lmdbErr(22);
      const db = this.dbi.db, store = this.dbi.env.store;
      if (db.dup) store.delVal(db, bytesOf(e.s), bytesOf(e.vals[this.j])); else store.del(db, bytesOf(e.s));
    }
    entries() {
      const db = this.dbi.db, list = db ? db.entries() : [];
      if (db && this.version !== db.version && this.i >= 0 && this.key !== null) {
        // the current (key, value) found again after a change of the database
        const i = lowerKey(list, this.key, db.cmp);
        if (i < list.length && list[i].s === this.key) {
          if (db.dup && this.val !== null) {
            const vals = list[i].vals, j = lower(vals, this.val, db.dcmp);
            if (j < vals.length && vals[j] === this.val) { this.j = j; this.gap = false; } else { this.j = j; this.gap = j >= vals.length ? "end" : true; }
          } else this.gap = false;
        } else { this.j = 0; this.gap = "key"; }
        this.i = i;
      }
      this.version = db ? db.version : 0;
      return list;
    }
    current() { const list = this.entries(); return this.i >= 0 && this.i < list.length && !this.gap ? list[this.i] : null; }
    count(e) { return this.dbi.db.dup ? e.vals.length : 1; }
    set(list, i, j) {
      if (i < 0 || i >= list.length) { this.i = -1; this.key = null; this.val = null; return false; }
      this.i = i; this.j = j; this.key = list[i].s; this.val = this.dbi.db.dup ? list[i].vals[j] : null; this.gap = false;
      return true;
    }
    // MDB_cursor_op as LMDB moves (FIRST, LAST, NEXT[_DUP|_NODUP], PREV[_DUP|_NODUP], SET_KEY, SET_RANGE, GET_BOTH[_RANGE], LAST_DUP).
    // A cursor whose entry was deleted (gap) is before the next one: NEXT goes there, PREV to the one before.
    move(op, key, val) {
      const db = this.dbi.db;
      if (!db) return false;
      const list = this.entries(), dup = db.dup;
      const last = (i) => (dup ? list[i].vals.length - 1 : 0);
      switch (op) {
        case "first": return this.set(list, 0, 0);
        case "last": return list.length ? this.set(list, list.length - 1, last(list.length - 1)) : this.set(list, -1, 0);
        case "next": {
          if (this.i < 0) return false;
          if (this.gap === "key") return this.set(list, this.i, 0);
          if (this.gap === true) return this.set(list, this.i, this.j);
          if (dup && this.j + 1 < list[this.i].vals.length) return this.set(list, this.i, this.j + 1);
          return this.set(list, this.i + 1, 0);
        }
        case "nextNoDup": if (this.i < 0) return false; return this.set(list, this.gap === "key" ? this.i : this.i + 1, 0);
        case "nextDup": {
          if (this.i < 0 || this.gap === "key" || !dup) return false;
          if (this.gap === true) return this.set(list, this.i, this.j);
          if (this.j + 1 >= list[this.i].vals.length) return false;
          return this.set(list, this.i, this.j + 1);
        }
        case "prev": {
          if (this.i < 0) return false;
          if (dup && this.gap !== "key" && this.j > 0) return this.set(list, this.i, this.j - 1);
          return this.i - 1 >= 0 ? this.set(list, this.i - 1, last(this.i - 1)) : this.set(list, -1, 0);
        }
        case "prevNoDup": if (this.i < 0) return false; return this.i - 1 >= 0 ? this.set(list, this.i - 1, last(this.i - 1)) : this.set(list, -1, 0);
        case "prevDup": if (this.i < 0 || this.gap === "key" || !dup || this.j === 0) return false; return this.set(list, this.i, this.j - 1);
        case "setKey": { const i = lowerKey(list, key, db.cmp); return i < list.length && list[i].s === key ? this.set(list, i, 0) : this.set(list, -1, 0); }
        case "setRange": return this.set(list, lowerKey(list, key, db.cmp), 0);
        case "getBoth": case "getBothRange": {
          const i = lowerKey(list, key, db.cmp);
          if (!(i < list.length && list[i].s === key)) return this.set(list, -1, 0);
          const vals = dup ? list[i].vals : [str(this.dbi.env.store.value(list[i]))];
          const j = lower(vals, val, db.dcmp);
          if (j >= vals.length || (op === "getBoth" && vals[j] !== val)) return this.set(list, -1, 0);
          return this.set(list, i, dup ? j : 0);
        }
        case "lastDup": if (this.i < 0) return false; return this.set(list, this.i, last(this.i));
      }
      return false;
    }
    // [key, value]: the value's bytes (a duplicate's string with dupSort).
    keyVal() { const e = this.current(); return e ? [e.s, this.dbi.db.dup ? e.vals[this.j] : this.dbi.env.store.value(e)] : null; }
    // cursor.cpp returnEntry: the value to the value buffer and its size to the key buffer's first bytes, the key
    // after the key buffer's 32nd byte (null-terminated); the key's size, 0 at the end, past endKey.
    entry(found) {
      if (!found) return 0;
      const kv = this.keyVal();
      if (!kv) return 0;
      const [s, v] = kv, db = this.dbi.db, kb = this.dbi.env.keyBuffer;
      if (this.endKey !== null) {
        const c = this.flags & C_VALUES_FOR_KEY ? db.dcmp(this.endKey, typeof v === "string" ? v : str(v)) : db.cmp(this.endKey, s);
        if ((this.flags & C_REVERSE ? c >= 0 : c <= 0) && !(this.flags & C_INCLUSIVE_END && c === 0)) return 0;
      }
      if (this.flags & C_VALUES) {
        const data = deliver(this.dbi, typeof v === "string" ? bytesOf(v) : v);
        w32(kb, 0, data.length);
        kb[4] = kb[5] = kb[6] = kb[7] = 0;
      }
      if (!(this.flags & C_VALUES_FOR_KEY)) { for (let i = 0; i < s.length; i++) kb[32 + i] = s.charCodeAt(i); kb[32 + s.length] = 0; }
      return s.length;
    }
  }

  // The write instructions (writer.cpp DoWrites): one at address in the current write transaction (worker null), or
  // from address on for a writer, until it reaches one not written yet.
  const doWrites = (env, address, worker) => {
    let { ab, off } = st.at(address), dv = new DataView(ab), p = off;
    let rc = 0;
    const store = env.store;
    do {
      const start = p;
      const flags = dv.getUint32(p, true);
      p += 4;
      let dbi = 0, key = null, value = null, validated = worker ? worker.conditionDepth === worker.validatedDepth : true, setVersion = 0;
      if (flags & (v3 ? 0xc0c0 : 0xf0c0)) { const e = new Error("Unknown flags " + flags); if (worker) { worker.error = e; return 0; } throw e; }
      if (v3 && flags & ASSIGN_TIMESTAMP) { const e = new Error("lmdb (host mode): instructedWrite (timestamps, direct writes in instructions) is not supported"); if (worker) { worker.error = e; return 0; } throw e; }
      if (flags & HAS_KEY) {
        dbi = dv.getUint32(p, true); p += 4;
        const keySize = dv.getUint32(p, true); p += 4;
        key = new Uint8Array(ab, p, keySize).slice();
        p = (p + keySize + 16) & ~7;
        if (flags & HAS_VALUE) {
          const size = dv.getUint32(p - 4, true), ptr = dv.getFloat64(p, true);
          value = size ? st.bytes(ptr, size) : new Uint8Array(0);
          p += flags & COMPRESSIBLE ? 16 : 8;
        }
        const db = store.dbis.get(dbi);
        if (flags & CONDITIONAL_VERSION) {
          const want = dv.getFloat64(p, true); p += 8;
          const e = db?.map.get(str(key));
          if (!e) validated = v28 && !!(flags & CONDITIONAL_ALLOW_NOTFOUND);
          else if (want !== ANY_VERSION) {
            const v = db.dup ? bytesOf(e.vals[0]) : store.value(e), have = v.length >= 8 ? new DataView(v.buffer, v.byteOffset, 8).getFloat64(0, true) : NaN;
            validated = validated && (v28 && flags & CONDITIONAL_VERSION_LESS_THAN ? have <= want : have === want);
          }
        }
        if (flags & SET_VERSION) { setVersion = dv.getFloat64(p, true); p += 8; }
        if (flags & IF_NO_EXISTS && flags & START_CONDITION_BLOCK) validated = validated && !db?.map.has(str(key));
      } else p += 4;
      let result;
      if (validated || !(flags & CONDITIONAL)) {
        const op = flags & 0xf;
        if (op === 0) {
          p = start;
          if (!worker) return 0;
          if (!worker.finished || worker.conditionDepth) {
            if (dv.getUint32(start, true) === flags) dv.setUint32(start, WAITING_OPERATION, true);
            return { wait: start, ab };
          }
          if (dv.getUint32(start, true) === flags) { dv.setUint32(start, TXN_DELIMITER, true); worker.end = { ab, off: start }; return 0; }
          continue;
        }
        if (op === BLOCK_END) { worker.conditionDepth--; if (worker.validatedDepth > worker.conditionDepth) worker.validatedDepth--; continue; }
        if (op === POINTER_NEXT) { ({ ab, off: p } = st.at(dv.getFloat64(p, true))); dv = new DataView(ab); continue; }
        const db = store.dbis.get(dbi);
        rc = 0;
        if (op === PUT || op === DEL || op === DEL_VALUE || op === DROP_DB) if (!db) rc = 22;
        if (!rc) switch (op) {
          case PUT: {
            let v = value;
            if (flags & SET_VERSION) { v = new Uint8Array(value.length + 8); new DataView(v.buffer).setFloat64(0, setVersion, true); v.set(value, 8); }
            rc = store.put(db, key, v, flags & (MDB_NOOVERWRITE | MDB_NODUPDATA));
            break;
          }
          case DEL: rc = store.del(db, key); break;
          case DEL_VALUE: rc = store.delVal(db, key, value); break;
          case START_BLOCK: case START_CONDITION_BLOCK:
            rc = validated ? 0 : MDB_NOTFOUND;
            if (worker) { if (validated) worker.validatedDepth++; worker.conditionDepth++; }
            break;
          case USER_CALLBACK:
            worker.finished = false;
            if (flags & USER_CALLBACK_STRICT_ORDER) { dv.setUint32(start, dv.getUint32(start, true) | FINISHED_OPERATION, true); worker.progress(); }
            break;
          case DROP_DB: if (flags & DELETE_DATABASE) store.drop(db); else store.clear(db); break;
          default: { const e = new Error("Unknown flags " + flags); if (worker) { worker.error = e; return 0; } throw e; }
        }
        if (rc && rc !== MDB_KEYEXIST && rc !== MDB_NOTFOUND) {
          if (worker) worker.error = lmdbErr(rc); else return rc;
        }
        result = rc ? FINISHED_OPERATION | FAILED_CONDITION : FINISHED_OPERATION;
      } else result = FINISHED_OPERATION | FAILED_CONDITION;
      dv.setUint32(start, dv.getUint32(start, true) | result, true);
    } while (worker);
    return rc;
  };

  // A batch of asynchronous writes (writer.cpp's AsyncWriteWorker), run on a later turn: its own transaction, committed
  // when it reaches an instruction not written yet (marked the delimiter), or before it waits for one (in a block, or
  // while the JS runs its transaction callbacks): the lock is not held across turns, but while 2.8's and 3.x's
  // asynchronous transaction callbacks run (their transaction waits for env.resumeWriting()).
  class Writer {
    constructor(env, address, callback) {
      this.env = env; this.address = address; this.callback = callback;
      this.conditionDepth = 0; this.validatedDepth = 0; this.finished = true; this.error = null; this.end = null;
      this.scheduled = false; this.waiting = false; this.done = false; this.frame = null; this.paused = false;
    }
    schedule() { if (this.scheduled || this.done) return; this.scheduled = true; ctx.loop.ref(); ctx.host.defer(() => { this.scheduled = false; ctx.loop.unref(); this.run(); }); }
    resume() { if (this.waiting) { this.waiting = false; this.schedule(); } }
    // The JS's transaction callbacks, in this transaction (writer.cpp OnProgress, callback(2)): true when one of them
    // is asynchronous (2.8, 3.x), and the transaction stays open, in a turn of its own, until it says it is done.
    progress() {
      const env = this.env;
      env.$txn = { flags: 0, parent: this.frame, joined: true, writer: true };
      let more = false;
      try { ctx.loop.callback(() => { more = this.callback(2) === true && v28; }); } finally { if (!more) { env.$txn = this.frame; this.finished = true; } }
      if (more) { this.paused = true; ctx.loop.ref(); }
      return more;
    }
    resumeWriting() {
      if (!this.paused) return;
      this.paused = false; ctx.loop.unref();
      this.env.$txn = this.frame; this.finished = true;
      this.schedule();
    }
    finish(e) {
      this.done = true;
      this.env.store?.writers.delete(this);
      if (this.env.writer === this) this.env.writer = null;
      // (2.8, 3.x: an LMDB error's code, else the error, which their JS throws with lmdbError)
      ctx.loop.callback(() => this.callback(v28 && e ? (typeof e.code === "number" ? e.code : e) : e));
    }
    run() {
      if (this.done || this.paused) return;
      const env = this.env, store = env.store;
      if (!store) return;
      if (!this.frame) {
        // A synchronous transaction is open (this environment's, or another copy of lmdb's on the store): after it.
        if (env.$txn || store.txn) { this.waiting = true; return; }
        try { store.begin(); } catch (e) { this.error = e; return this.failed(); }
        env.$txn = this.frame = { flags: TXN_ABORTABLE, parent: null, writer: true };
      }
      let r;
      try {
        for (;;) {
          r = doWrites(env, this.address, this);
          if (r?.wait !== undefined && !this.finished) {
            this.address = st.base(r.ab) + r.wait;
            if (this.progress()) return;
            continue;
          }
          break;
        }
      } catch (e) { this.error = e; r = 0; }
      env.$txn = null; this.frame = null;
      env.renewed = false;
      if (this.error) { try { if (store.txn) store.abort(); } catch {} return this.failed(); }
      try { store.commit(); } catch (e) { this.error = e; return this.failed(); }
      if (r?.wait !== undefined) {
        // in a block, or at the end of what was written: what is done is committed; on with a transaction of its
        // own once the JS writes on (write(env, 0))
        this.address = st.base(r.ab) + r.wait;
        this.waiting = true;
        return;
      }
      const end = this.end;
      if (end) {
        const dv = new DataView(end.ab);
        // (2.8, 3.x: the transaction's id in the word before its delimiter, which their JS's aftercommit reads)
        if (v28 && end.off >= 4) dv.setUint32(end.off - 4, store.txnId, true);
        dv.setUint32(end.off, dv.getUint32(end.off, true) | TXN_COMMITTED, true);
      }
      if (v3) userNotify(env, COMMITTED_KEY);
      this.finish(0);
    }
    failed() {
      const first = this.end ?? st.at(this.address);
      const dv = new DataView(first.ab);
      dv.setUint32(first.off, dv.getUint32(first.off, true) | TXN_HAD_ERROR, true);
      this.finish(this.error);
    }
  }

  // (2.8, 3.x) Asynchronous gets (getAsync): a read instruction (read.js recordReadInstruction: the read transaction's
  // address, the dbi, the key's size, the key) done on a later turn, its value put in this thread's results buffer
  // (getSharedBuffer's, by its id: rc, the buffer's id, the offset, the size over the instruction), then
  // setReadCallback's function called with its id. lmdb's JS keeps what getSharedBuffer gives for an id for good
  // (natively a 256 KB buffer of values, a new one when it is full: memory that grows with the reads), so the results
  // buffer is a view, of a resizable buffer and tracking its length, of the last value read only, which getAsync's
  // new Uint8Array(buffer, offset, size) copies whole (offset and size are an ArrayBuffer's): each value its own, the
  // reads keeping no memory. Without the value's version (useVersions), as getAsync's offset past it is not applied;
  // a value larger than the buffer can be, in a new one (by a new id).
  let readCallback = null, results = null, resultsId = 0, resultsOff = 0;
  const RESULTS = 0x40000;
  // (an engine without resizable ArrayBuffers: as natively, results buffers of 256 KB, a new one when one is full, kept,
  // each value in one with its version, which getAsync's offset steps over)
  const resizable = typeof ArrayBuffer.prototype.resize === "function", resultBuffers = new Map();
  const startRead = (address, callbackId) => later(() => {
    const { ab, off } = st.at(address), dv = new DataView(ab);
    const txn = st.get(dv.getFloat64(off, true)), env = txn.env, keySize = dv.getUint32(off + 12, true);
    env.read();
    const id = dv.getUint32(off + 8, true) & 0xffff, db = env.store?.dbis.get(id), e = db?.map.get(str(new Uint8Array(ab, off + 16, keySize)));
    if (!e) dv.setUint32(off, MDB_NOTFOUND >>> 0, true);
    else {
      const v = db.dup ? bytesOf(e.vals[0]) : env.store.value(e), data = env.versioned?.has(id) ? v.subarray(8) : v;
      if (!resizable) {
        if (!results || RESULTS - resultsOff < v.length) { results = new ArrayBuffer(Math.max(RESULTS, v.length)); resultBuffers.set(++resultsId, results); resultsOff = 0; }
        new Uint8Array(results, resultsOff, v.length).set(v);
        dv.setUint32(off, 1, true); dv.setUint32(off + 4, resultsId, true); dv.setUint32(off + 8, resultsOff, true); dv.setUint32(off + 12, v.length, true);
        resultsOff = (resultsOff + v.length + 7) & ~7;
        return readCallback?.(callbackId);
      }
      if (!results || results.buffer.maxByteLength < data.length) {
        results?.buffer.resize(0);
        results = new Uint8Array(new ArrayBuffer(0, { maxByteLength: Math.max(RESULTS, 2 ** Math.ceil(Math.log2(data.length))) }));
        resultsId++;
      }
      results.buffer.resize(data.length);
      results.set(data);
      dv.setUint32(off, 1, true); dv.setUint32(off + 4, resultsId, true); dv.setUint32(off + 8, 0, true); dv.setUint32(off + 12, v.length, true);
    }
    readCallback?.(callbackId);
  });
  // (3.x) User shared buffers (getUserSharedBuffer: what the callbacks registered with one are told of, the
  // 'committed' event's) and locks (attemptLock, unlock), by key, of the environment's store in this thread.
  const userOf = (env) => (env.store.user ??= { buffers: new Map(), locks: new Map() });
  const userKey = (env, keySize) => str(env.keyBuffer.subarray(0, keySize));
  const userNotify = (env, key) => {
    const u = env.store?.user?.buffers.get(key);
    for (const f of u?.callbacks ?? []) later(() => f());
    return !!u;
  };
  const exports = {
    version: { versionString: "LMDB 0.9.90: (May 1, 2017)", major: 0, minor: 9, patch: 90 },
    Env, Txn, Dbi, Cursor, Compression,
    setGlobalBuffer(buffer) { st.target = buffer; },
    // (2.8, 3.x: their writer's callback gets an error's code, or this binding's error)
    lmdbError(rc) { throw rc instanceof Error ? rc : lmdbErr(rc | 0); },
    enableDirectV8() {},
    createBufferForAddress(address, length) { const { ab, off } = st.at(address); return Buffer.from(ab, off, length); },
    // (2.8 and 3.x: an ArrayBuffer's, getBufferAddress a view's)
    getAddress(x) { return ArrayBuffer.isView(x) ? st.address(x) : st.base(x); },
    detachBuffer() {},
    getEnvFlags(address) { return st.get(address).flags; },
    setJSFlags(address, flags) { st.get(address).jsFlags = flags; },
    getEnvsPointer() { return 1; },
    setEnvsPointer() {},
    onExit() {},
    compress() {},
    write(envAddress, instructionAddress) {
      const env = st.get(envAddress);
      if (!env.store) throw new Error("The environment is already closed.");
      if (!instructionAddress) { env.writer?.resume(); return 0; }
      if (!env.$txn) throw new Error("lmdb (host mode): a synchronous write outside a transaction");
      const rc = doWrites(env, instructionAddress, null);
      if (rc && rc !== MDB_KEYEXIST && rc !== MDB_NOTFOUND) throw lmdbErr(rc);
      return 0;
    },
    getByBinary(address, keySize) {
      const dbi = st.get(address);
      if (keySize === 0) return MDB_BAD_VALSIZE;
      const e = entryOf(dbi, keySize);
      if (!e) return MDB_NOTFOUND;
      return deliver(dbi, firstValue(dbi, e)).length;
    },
    getStringByBinary(address, keySize) {
      const dbi = st.get(address), e = entryOf(dbi, keySize);
      return e ? td.decode(unversioned(dbi, firstValue(dbi, e))) : undefined;
    },
    getSharedByBinary(address, keySize) {
      const dbi = st.get(address), e = entryOf(dbi, keySize);
      return e ? Buffer.from(unversioned(dbi, firstValue(dbi, e))) : undefined;
    },
    prefetch(address, keys, callback) { later(() => callback(null)); },
    resetTxn(address) { st.get(address).env.renewed = false; },
    position(address, flags, offset, keySize, endKeyAddress) {
      const c = st.get(address), dbi = c.dbi, db = dbi.db, kb = dbi.env.keyBuffer;
      c.flags = flags;
      dbi.env.read();
      if (!db) return 0;
      const sized = (addr) => { const { ab, off } = st.at(addr), size = new DataView(ab).getUint32(off, true); return size ? str(new Uint8Array(ab, off + 4, size)) : null; };
      c.endKey = endKeyAddress ? sized(endKeyAddress) : null;
      const reverse = flags & C_REVERSE;
      c.op = reverse ? (flags & C_VALUES ? (flags & C_VALUES_FOR_KEY ? "prevDup" : "prev") : "prevNoDup") : (flags & C_VALUES ? (flags & C_VALUES_FOR_KEY ? "nextDup" : "next") : "nextNoDup");
      const key = str(kb.subarray(0, keySize));
      let found;
      if (keySize === 0) found = c.move(reverse ? "last" : "first");
      else if (flags & C_VALUES_FOR_KEY) {
        const startAddr = new DataView(kb.buffer, kb.byteOffset, kb.length).getFloat64(START_ADDRESS_POSITION, true);
        const start = endKeyAddress && startAddr ? sized(startAddr) : null;
        if (reverse) {
          found = start !== null ? c.move("getBothRange", key, start) : c.move("setKey", key);
          if (!found) { if (start !== null) { found = c.move("setKey", key); if (found) found = c.move("lastDup"); } }
          else if (start === null) found = c.move("lastDup");
          else { const v = c.keyVal()[1]; if (db.dcmp(start, typeof v === "string" ? v : str(v)) !== 0) found = c.move("prevDup"); }
        } else found = start !== null ? c.move(flags & C_EXACT ? "getBoth" : "getBothRange", key, start) : c.move("setKey", key);
        if (!found) return 0;
        if (flags & C_ONLY_COUNT && (!endKeyAddress || flags & C_EXACT)) return c.count(c.current());
        // (2.8, 3.x: exclusiveStart, past the start's value)
        if (flags & C_EXCLUSIVE_START) while (found && start !== null) { const v = c.keyVal()[1]; if (db.dcmp(start, typeof v === "string" ? v : str(v)) !== 0) break; found = c.move(c.op); }
      } else {
        if (reverse) {
          found = c.move("setRange", key);
          if (!found) found = c.move("last");
          else if (db.cmp(key, c.keyVal()[0]) !== 0) found = c.move("prev");
          // (2.8, 3.x: the key's last value)
          else if (v28 && db.dup) found = c.move("lastDup");
        } else found = c.move(flags & C_EXACT ? "setKey" : "setRange", key);
        if (flags & C_EXCLUSIVE_START) while (found && db.cmp(key, c.keyVal()[0]) === 0) found = c.move(c.op);
      }
      while (offset-- > 0 && found) found = c.move(c.op);
      if (flags & C_ONLY_COUNT) {
        let count = 0, op = c.op, perKey = false;
        if (db.dup && (op === "prev" || op === "next")) { op = op === "prev" ? "prevNoDup" : "nextNoDup"; perKey = true; }
        while (found) {
          if (c.endKey !== null) {
            const [s, v] = c.keyVal();
            const cmp = flags & C_VALUES_FOR_KEY ? db.dcmp(c.endKey, typeof v === "string" ? v : str(v)) : db.cmp(c.endKey, s);
            if ((reverse ? cmp >= 0 : cmp <= 0) && !(flags & C_INCLUSIVE_END && cmp === 0)) return count;
          }
          count += perKey ? c.count(c.current()) : 1;
          found = c.move(op);
        }
        return count;
      }
      return c.entry(found);
    },
    iterate(address) { const c = st.get(address); return c.entry(c.move(c.op)); },
    getCurrentValue(address) { const c = st.get(address); return c.entry(!!c.current()); },
    getCurrentShared(address) {
      const c = st.get(address), kv = c.keyVal();
      if (!kv) return c.entry(false);
      return Buffer.from(unversioned(c.dbi, typeof kv[1] === "string" ? bytesOf(kv[1]) : kv[1]));
    },
    renew(address) { st.get(address).dbi.env.read(); },
  };
  for (const name of ["getByBinaryPtr", "iteratePtr", "positionPtr", "resetTxnPtr", "writePtr"]) exports[name] = 0;
  if (v28) {
    // The buffer gets copy values to until the JS gives another (setGlobalBuffer).
    exports.globalBuffer = st.target = Buffer.alloc(0x10000);
    exports.getBufferAddress = (view) => st.address(view);
    exports.enableThreadSafeCalls = () => {};
    exports.startRead = startRead;
    exports.setReadCallback = (f) => { readCallback = f; };
    exports.getSharedBuffer = (id) => (!resizable ? resultBuffers.get(id) : id === resultsId ? results : undefined);
  }
  if (v3) {
    // A value's bytes from offset on replaced (in the write transaction open, else in one of its own).
    exports.directWrite = (address, keySize, offset, size) => {
      const dbi = st.get(address), env = dbi.env, kb = env.keyBuffer, key = kb.slice(0, keySize);
      const bytes = kb.slice(((keySize >> 3) + 1) << 3, (((keySize >> 3) + 1) << 3) + size);
      const own = !env.$txn;
      // (another copy of lmdb's has a write transaction open on the store in this thread: MDB_BAD_TXN)
      if (own) { if (env.store.txn) return -30782; env.store.begin(); }
      let rc = 0;
      try {
        const db = dbi.db, e = db?.map.get(str(key));
        if (!e) rc = MDB_NOTFOUND;
        else {
          const v = (db.dup ? bytesOf(e.vals[0]) : env.store.value(e)).slice(), at = offset + (dbi.hasVersions ? 8 : 0);
          if (at + size > v.length) rc = -22;
          else { v.set(bytes, at); rc = env.store.put(db, key, v, 0); }
        }
      } catch (e) { if (own) { env.store.abort(); } throw e; }
      if (own) { if (rc) env.store.abort(); else { env.store.commit(); env.renewed = false; } }
      return rc;
    };
    exports.getUserSharedBuffer = (envAddress, keySize, defaultBuffer, callback) => {
      const env = st.get(envAddress), key = userKey(env, keySize), u = userOf(env).buffers;
      if (!(defaultBuffer instanceof ArrayBuffer)) throw new Error("The default buffer must be an ArrayBuffer");
      let b = u.get(key);
      if (!b) u.set(key, (b = { ab: defaultBuffer.slice(0), callbacks: [] }));
      if (callback) b.callbacks.push(callback);
      return b.ab;
    };
    exports.notifyUserCallbacks = (envAddress, keySize) => { const env = st.get(envAddress); return userNotify(env, userKey(env, keySize)); };
    exports.attemptLock = (envAddress, keySize, callback) => {
      const env = st.get(envAddress), key = userKey(env, keySize), locks = userOf(env).locks;
      if (!locks.has(key)) { locks.set(key, []); return true; }
      if (callback) locks.get(key).push(callback);
      return false;
    };
    exports.unlock = (envAddress, keySize, onlyCheck) => {
      const env = st.get(envAddress), key = userKey(env, keySize), locks = userOf(env).locks, waiting = locks.get(key);
      if (!waiting) return false;
      if (!onlyCheck) { locks.delete(key); for (const f of waiting) later(() => f()); }
      return true;
    };
  }
  return exports;
}
