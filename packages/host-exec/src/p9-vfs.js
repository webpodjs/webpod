// 9P2000.L client codec and a synchronous VFS over it (design §5.1). The transport is a blocking
// call(Tmsg) -> Rmsg: the ring to the FS Worker's 9P session with Atomics.wait in the browser, a
// socket to webpod-fs's p9_serve in the spike.
//
// Paths are resolved here, component by component as the kernel's v9fs does: one Twalk for the
// whole path, and on a symlink (qid type QTSYMLINK) a Treadlink and a restart. A target leaving
// this mount (absolute, or ".." above its root) is handed back to the mount table as P9Escape.

// Tfsync's datasync word with this bit: a sync of the server's whole store (webpod-fs p9::wire::FSYNC_SYNCFS).
const FSYNC_SYNCFS = 0x2;
const T = { LERROR: 6, STATFS: 8, LOPEN: 12, LCREATE: 14, SYMLINK: 16, MKNOD: 18, RENAME: 20, READLINK: 22, GETATTR: 24, SETATTR: 26, READDIR: 40, FSYNC: 50, LINK: 70, MKDIR: 72, RENAMEAT: 74, UNLINKAT: 76, VERSION: 100, ATTACH: 104, WALK: 110, READ: 116, WRITE: 118, CLUNK: 120 };
const NOFID = 0xffffffff, QTDIR = 0x80, QTSYMLINK = 0x02, MAX_WALK = 16, IOHDR = 24;
// Prefetched stats: the first batch, the most in one (a directory of node_modules/.pnpm may have tens of thousands
// of entries), the misses in a row in a directory not listed that list it; the bytes a read-ahead reads with an open.
const PREFETCH_FIRST = 32, PREFETCH = 256, PREFETCH_STREAK = 4, AHEAD = 65536;
// Opens sent ahead (openAheadFrom): the first batch and the most in one, the opens in readdir order in a row that start it.
const OPENS_FIRST = 8, OPENS = 32, OPENS_STREAK = 2;
// Lookups under a directory that found a directory of their path missing, before it is listed (missedIn).
const ABSENT_STREAK = 4;
// Read-ahead: the window a sequential read gets next, and what the windows of a client's fds hold at most.
const AHEAD_NEXT = 256 << 10, AHEAD_BUDGET = 8 << 20;
const O = { ACCMODE: 3, RDONLY: 0, CREAT: 0o100, EXCL: 0o200, TRUNC: 0o1000, APPEND: 0o2000, DIRECTORY: 0o200000, NOFOLLOW: 0o400000 };
const S_IFMT = 0o170000, S_IFDIR = 0o040000, S_IFLNK = 0o120000, S_IFREG = 0o100000, S_IFIFO = 0o010000;
const DT = { 1: "fifo", 2: "char", 4: "dir", 6: "block", 8: "file", 10: "link", 12: "socket" };
const te9 = new TextEncoder(), td9 = new TextDecoder();

// Messages are built in one scratch buffer (they are copied into the ring when sent, before the next is
// built); a second Enc while one is open (none today) gets its own.
let scratch = new Uint8Array(4096), scratchView = new DataView(scratch.buffer), scratchBusy = false;
class Enc {
  constructor(type) {
    if (scratchBusy) { this.b = new Uint8Array(256); this.v = new DataView(this.b.buffer); this.own = true; }
    else { scratchBusy = true; this.b = scratch; this.v = scratchView; }
    this.n = 4; this.u8(type); this.u16(1);
  }
  room(k) {
    if (this.n + k <= this.b.length) return;
    const nb = new Uint8Array(Math.max(this.b.length * 2, this.n + k)); nb.set(this.b.subarray(0, this.n)); this.b = nb; this.v = new DataView(nb.buffer);
    if (!this.own) { scratch = nb; scratchView = this.v; }
  }
  u8(x) { this.room(1); this.v.setUint8(this.n, x); this.n += 1; return this; }
  u16(x) { this.room(2); this.v.setUint16(this.n, x, true); this.n += 2; return this; }
  u32(x) { this.room(4); this.v.setUint32(this.n, x >>> 0, true); this.n += 4; return this; }
  u64(x) { this.room(8); this.v.setBigUint64(this.n, BigInt(x), true); this.n += 8; return this; }
  str(s) {
    if (typeof s !== "string") { this.u16(s.length); return this.raw(s); }
    this.room(2 + s.length * 3);
    const { written } = te9.encodeInto(s, this.b.subarray(this.n + 2));
    this.v.setUint16(this.n, written, true); this.n += 2 + written;
    return this;
  }
  raw(a) { this.room(a.length); this.b.set(a, this.n); this.n += a.length; return this; }
  done() { this.v.setUint32(0, this.n, true); if (!this.own) scratchBusy = false; return this.b.subarray(0, this.n); }
}
class Dec {
  constructor(m) { this.m = m; this.v = new DataView(m.buffer, m.byteOffset, m.byteLength); this.n = 7; }
  u8() { return this.v.getUint8(this.n++); }
  u16() { const x = this.v.getUint16(this.n, true); this.n += 2; return x; }
  u32() { const x = this.v.getUint32(this.n, true); this.n += 4; return x; }
  // (as Number(getBigUint64), without a BigInt: 15 of them in each Rgetattr)
  u64() { const lo = this.v.getUint32(this.n, true), hi = this.v.getUint32(this.n + 4, true); this.n += 8; return hi * 4294967296 + lo; }
  str() { const k = this.u16(); const s = td9.decode(this.m.subarray(this.n, this.n + k)); this.n += k; return s; }
  qid() { const type = this.u8(); this.n += 4; return { type, path: this.u64() }; }
  bytes(k) { const b = this.m.subarray(this.n, this.n + k); this.n += k; return b; }
}

export class P9Escape { constructor(path) { this.path = path; } }

/**
 * How long a host process's blocking wait for a 9P reply spins before it sleeps (µs; options.clientSpinUs, 0: it sleeps
 * at once): the FS Worker answers most requests within it, and waking a thread from Atomics.wait took about as long as
 * the request (Chromium: microsoft/TypeScript's 69,827 files read with readFileSync in 3.5 s instead of 5.7, searched by
 * rg in 6.3 s instead of 10.3).
 */
export const CLIENT_SPIN_US = 50;

// (9P's message names by type, Twalk for 110: WEBPOD_HOST_STATS's counts; a type T has no name for keeps its number)
const T_NAMES = Object.fromEntries(Object.entries(T).map(([k, v]) => [v, "T" + k.toLowerCase()]));
/** counts by 9P message type (their numbers) by their names. */
export const byTypeName = (counts) => Object.fromEntries(Object.entries(counts).map(([t, n]) => [T_NAMES[t] ?? t, n]));

/**
 * WEBPOD_HOST_STATS: the FS Worker's time on a session's requests. The session's prof is the byte offset of an Int32
 * the process sets while it profiles, and 8 bytes on of [count, ms] by 9P message type (256 Float64 pairs), which the
 * FS Worker adds each of the session's requests to while the word is set. start() empties them and sets it; take() stops it and
 * gives { Twalk: [count, ms], ... } of the types it served. null for a session without prof (an FS Worker before it).
 */
export function serverProfile(s) {
  if (typeof s.prof !== "number") return null;
  const on = new Int32Array(s.memory, s.prof, 1), tab = new Float64Array(s.memory, s.prof + 8, 512);
  return {
    start() { tab.fill(0); Atomics.store(on, 0, 1); },
    take() {
      Atomics.store(on, 0, 0);
      const out = {};
      for (let t = 0; t < 256; t++) if (tab[2 * t]) out[T_NAMES[t] ?? t] = [tab[2 * t], Math.round(tab[2 * t + 1] * 10) / 10];
      return out;
    },
  };
}

/**
 * A 9P session's transport over its two rings (worker.js's mounts): call(Tmsg) -> Rmsg blocking, post(Tmsg, cb)
 * without waiting, drain() (every posted reply taken), whenDrained(cb) (once the replies up to now are in, without
 * blocking: the replies taken as they come, Atomics.waitAsync on the reply ring). The server answers in order, so the
 * replies go to the requests in the order they were sent: a call is one of them too, and what a reply's callback posts
 * meanwhile (cacheMade's clunk once the tree changed, a directory the cache drops) comes after the call's request and
 * its reply after the call's. (Before, call() drained the posted replies and then took the next one as its own: a
 * clunk a callback posted in that drain took the call's reply, the call got the Rclunk, and a walk read past it, as
 * docusaurus's dev server died at an edit.)
 *   tx, rx: the request ring's producer and the reply ring's consumer (@webpodjs/abi's).
 *   o: { st (stats: calls, posts, bytesOut, types, callTypes, waits, waitMs, async), spinMs, defer(f) (a later turn),
 *        diag(text), where() (more for a diag), letGCRun(), waitGC(ta, i, v, ms), wait(ta, i, v, ms) (for the request
 *        ring's room), waitAsync, setTimer(f, ms), clearTimer(t), label }
 */
export function p9Link(tx, rx, o) {
  const st = o.st, types = (st.types ??= {}), callTypes = (st.callTypes ??= {});
  // The callbacks of the requests sent and not answered yet, in their order; [the count to reach, cb] of whenDrained.
  const posted = [];
  let postedN = 0, takenN = 0, waiting = false;
  const waiters = [];
  const settle = () => { while (waiters.length && takenN >= waiters[0][0]) o.defer(waiters.shift()[1]); };
  const take = (r) => { takenN++; posted.shift()?.(r); };
  const nextReply = (block) => {
    let r = rx.tryPop();
    if (r || !block) return r;
    const t0 = performance.now();
    try {
      if (o.spinMs) { const until = performance.now() + o.spinMs; do { r = rx.tryPop(); if (r) return r; } while (performance.now() < until); }
      for (let n = 0; ; n++) {
        r = rx.tryPop();
        if (r) return r;
        if (rx.prepareWait()) { const [w, i, v] = rx.waitTarget(); o.waitGC(w, i, v, 1000); }
        if (n % 5 === 4) o.diag("waiting for a 9P reply on " + o.label + " " + (n + 1) + " s, posted " + posted.length + (o.where?.() ?? ""));
      }
    } finally { st.waits++; st.waitMs += performance.now() - t0; }
  };
  const send = (msg) => {
    for (let spins = 1; !tx.tryPush(msg); spins++) {
      if (!(spins % 100)) o.letGCRun();
      // The server may be waiting for room in the reply ring: take what is there.
      const r = posted.length ? nextReply(false) : null;
      if (r) { take(r); settle(); } else { o.wait(...tx.waitTarget(), 1); if (spins % 5000 === 0) o.diag("request ring full on " + o.label + " " + spins + " ms"); }
    }
  };
  const count = (msg) => { st.bytesOut += msg.length; types[msg[4]] = (types[msg[4]] ?? 0) + 1; };
  const drain = () => { while (posted.length) take(nextReply(true)); settle(); };
  const poll = () => { while (posted.length) { const r = rx.tryPop(); if (!r) break; take(r); } settle(); };
  const call = (msg) => {
    st.calls++; count(msg); callTypes[msg[4]] = (callTypes[msg[4]] ?? 0) + 1;
    send(msg);
    let reply = null;
    postedN++;
    posted.push((r) => { reply = r; });
    while (reply === null) take(nextReply(true));
    settle();
    return reply;
  };
  const post = (msg, onReply) => { st.posts++; count(msg); send(msg); postedN++; posted.push(onReply ?? (() => {})); };
  // The wait for more replies: one Atomics.waitAsync on the reply ring outstanding at a time, and a watchdog on the
  // realm's own timer (node's would keep its loop alive and post loop turns; WebKit can lose a waitAsync wake-up).
  let armed = null, watchdog = 0;
  const wake = () => { if (!waiting) return; waiting = false; o.clearTimer(watchdog); takeReplies(); };
  const takeReplies = () => {
    while (posted.length) { const r = rx.tryPop(); if (!r) break; take(r); }
    settle();
    if (!waiters.length || waiting) return;
    waiting = true;
    if (!rx.prepareWait()) { Promise.resolve().then(wake); return; }
    if (!armed) {
      const [w, i, v] = rx.waitTarget(), res = o.waitAsync(w, i, v);
      if (!res.async) { Promise.resolve().then(wake); return; }
      armed = res.value.then(() => { armed = null; });
    }
    armed.then(wake);
    watchdog = o.setTimer(wake, 20);
  };
  const whenDrained = (cb) => {
    if (!posted.length) return cb();
    st.async = (st.async ?? 0) + 1;
    waiters.push([postedN, cb]);
    takeReplies();
  };
  return { call, post, drain, poll, whenDrained, pending: () => posted.length };
}

// p's components but empty ones and "." (as p.split("/").filter(...), one array and no closure per path)
const split = (p) => {
  const out = [];
  for (let s = 0, i = 0; i <= p.length; i++) {
    if (i < p.length && p.charCodeAt(i) !== 47) continue;
    if (i > s && !(i === s + 1 && p.charCodeAt(s) === 46)) out.push(p.slice(s, i));
    s = i + 1;
  }
  return out;
};
const timeOf = (sec, nsec) => sec * 1000 + nsec / 1e6;
/** A finish() that needs no reply (a cache's answer): stat() takes only the replies already in, without waiting. */
const cached = (f) => { f.cached = true; return f; };

export class P9Vfs {
  /**
   * @param call      (Uint8Array) => Uint8Array, blocking
   * @param prefix    where this session is mounted ("/workspace")
   * @param errname   errno (positive, Linux) -> code ("ENOENT")
   * @param creds     () => ({ uid, gid, umask })
   * @param gen       Int32Array of one word the server bumps when another client changed the tree
   *                  (FS Worker events); the caches are dropped when it moves. Without it nothing
   *                  is cached (other writers would go unnoticed).
   * @param post      optional (Tmsg, onReply) => void: sends without waiting; the server answers in
   *                  order, so a later call() first hands the earlier replies to their onReply. With
   *                  it, Tclunk is not waited for, dependent requests go out together (stat: Twalk +
   * Tgetattr + Tclunk in one round trip) and writeBehind() does not wait.
   * @param drain     with post: () => void, blocks until every posted request has its reply.
   * @param whenDrained with post, optional: (cb) => void, calls cb (on a later turn) once every request posted so far
   * has its reply, without blocking; without it, whenDrained() drains, then calls cb.
   * @param serverAppend the server writes at the end of a file opened with O_APPEND whatever the offset (the FS
   * Worker's): appends need no Tgetattr first and are posted like other writes.
   * @param dev       the mount's st_dev: each mount has its own, as each of the guest's 9P mounts has (servers number
   *                  their inodes alike, from 1: fs.cp's (dev, ino) checks would take one for another's)
   */
  constructor({ call, post = null, drain = null, poll = null, whenDrained = null, prefix, errname, creds, msize = 1 << 20, aname = "", gen = null, maxDirs = 4096, serverAppend = false, dev = 0x9f9 }) {
    Object.assign(this, { call, post, drain, poll, drainedFn: whenDrained, serverAppend, prefix: prefix === "/" ? "" : prefix.replace(/\/$/, ""), errname, creds, dev });
    this.nextFid = 1; this.freeFids = []; this.fds = new Map(); this.nextFd = 3;
    // Metadata caches (design §5, risk "9P round trips"): directory fids by path (walks start at
    // the deepest cached directory; mkdir/create/unlink/rename use the parent's fid without a walk
    // or clunk) and stat/lstat results, negative ones included. Own changes invalidate what they
    // touch; anyone else's bump gen, which drops everything.
    this.gen = gen; this.seenGen = gen ? Atomics.load(gen, 0) : 0; this.maxDirs = maxDirs;
    this.dirs = new Map(); this.stats = new Map();
    // Cached directory fids a call holds (withParent), by count, and those the cache let go meanwhile: clunked when the
    // call lets them go (rename looks the destination's parent up while it holds the source's; another client's
    // change seen there flushed the cache, and the source's fid, clunked, went to the destination's walk).
    this.holds = new Map(); this.dropped = new Set();
    // The stat entries of paths a resolve answered (it may have followed a symlink: the entry is another path's too,
    // which an own change does not name): dropped at this client's next change (touched).
    this.linked = new Set();
    // Directories this client made, with every name made in them since: while nobody else changed the tree
    // (gen), any other name is not there. Extracting a tarball into new directories then looks up nothing.
    this.listed = new Map();
    // Directories a batch's mkdir is making (key -> { names made in them meanwhile, calls in flight }): the call that
    // made one may finish after others of the batch made things in it (a one-phase mkdir a call fell back to).
    this.making = new Map();
    // What is in a directory read whole (entryType: node's module resolution looks up package.json in each
    // directory up a module's path, and its extensions one by one): its names go into listed, their kinds (file, dir)
    // here; lookups: per directory, the entryType calls before its listing is read (false: not to be read, a symlink
    // on its path).
    this.kinds = new Map(); this.lookups = new Map();
    // What a directory's readdir gave the program: its
    // names in order, for the stats of the next ones, fetched in one round trip at the second miss there (prefetch).
    // A prefetch's answers are kept unless something changed meanwhile: anyone else (gen), a tree here (mutTree), or
    // something in that directory (dirMut).
    this.listings = new Map(); this.dirMut = new Map(); this.mutTree = 0; this.streak = { dir: null, n: 0 };
    // The keys a prefetch asked for, until their replies are taken: a stat of one waits for them rather than asks again.
    this.inflight = new Set();
    // Read-only opens sent ahead of the program's, by key (openAheadFrom): a program that opens a directory's files in
    // readdir order (rg, grep -r) finds the next ones open, their attributes and first bytes there.
    this.opens = new Map();
    // Lookups that found a directory of their path missing, by the directory they were in (missedIn).
    this.misses = new Map();
    // The keys of the stats, listings and dirs entries by their directory's key, the directories' up to the root:
    // what a tree's change drops (touched(path, true): a rename, a directory removed, each of rm -rf's), without a look
    // at every entry. Names whose entries went otherwise stay until then, or flush().
    this.below = new Map();
    // The keys of listed and kinds (directories) by their directory's key, likewise: what unnamed(key, true) drops below
    // a directory renamed or removed.
    this.dirKeys = new Map();
    // Read-ahead windows: this client's changes of a file's contents by its inode (writes, truncates; the windows
    // of its other fds are dropped), and the fds with a window, oldest first, within AHEAD_BUDGET bytes.
    this.inoMut = new Map(); this.contentMut = 0; this.aheads = new Map(); this.aheadBytes = 0;
    // (and its changes of attributes by path or of names, a link count's: a window's attributes go with them)
    this.attrMut = 0;
    this.cstats = { statHits: 0, statMisses: 0, dirHits: 0, flushes: 0 };
    const r = this.rpc(new Enc(T.VERSION).u32(msize).str("9P2000.L").done());
    this.msize = r.u32();
    this.root = this.fid();
    this.rpc(new Enc(T.ATTACH).u32(this.root).u32(NOFID).str("root").str(aname).u32(creds().uid).done());
  }
  err(errno) { return { code: this.errname(errno) ?? "EIO", errno: -errno }; }
  rpc(msg) {
    const r = this.call(msg);
    if (r[4] === T.LERROR + 1) throw this.err(new DataView(r.buffer, r.byteOffset).getUint32(7, true));
    return new Dec(r);
  }
  fid() { return this.freeFids.pop() ?? this.nextFid++; }
  // Nothing to learn from an Rclunk: posted when the transport can. The fid number can be reused at once
  // (the server takes requests in order).
  clunk(fid) {
    if (this.post) { this.post(new Enc(T.CLUNK).u32(fid).done(), null); this.freeFids.push(fid); return; }
    try { this.rpc(new Enc(T.CLUNK).u32(fid).done()); } finally { this.freeFids.push(fid); }
  }
  lerror(r) { return r[4] === T.LERROR + 1 ? this.err(new DataView(r.buffer, r.byteOffset).getUint32(7, true)) : null; }
  /** Twalk from root over names (any count): [qids, fid or undefined when partial]. */
  walkNames(names) {
    const fid = this.fid();
    let from = this.root, qids = [];
    // Start at the deepest cached directory (its components are known directories, no symlinks).
    if (this.gen) {
      this.fresh();
      for (let k = names.length; k > 0; k--) {
        const d = this.dirs.get(names.slice(0, k).join("/"));
        if (d) { from = d.fid; this.cstats.dirHits++; qids = Array.from({ length: k - 1 }, () => ({ type: QTDIR, path: 0 })); qids.push(d.qid); names = names.slice(k); break; }
      }
      if (from !== this.root && !names.length) {
        // The whole path is a cached directory: the caller gets a clone (it clunks its fid).
        try { this.rpc(new Enc(T.WALK).u32(from).u32(fid).u16(0).done()); } catch (e) { this.freeFids.push(fid); throw e; }
        return [qids, fid];
      }
    }
    try {
      for (let i = 0; i < names.length || i === 0; i += MAX_WALK) {
        const part = names.slice(i, i + MAX_WALK);
        const e = new Enc(T.WALK).u32(from).u32(fid).u16(part.length);
        for (const n of part) e.str(n);
        const d = this.rpc(e.done());
        const k = d.u16();
        for (let j = 0; j < k; j++) qids.push(d.qid());
        if (k < part.length) { if (from === fid) this.clunk(fid); else this.freeFids.push(fid); return [qids, undefined]; }
        from = fid;
        if (!names.length) break;
      }
    } catch (e) {
      if (from === fid) this.clunk(fid); else this.freeFids.push(fid);
      if (e?.code === "ENOENT") return [qids, undefined];
      throw e;
    }
    return [qids, fid];
  }
  /** Resolves a path under this mount: { fid, names, qid } with symlinks followed (the last one only if follow). */
  resolve(path, follow = true, keep = true) {
    let names = this.namesOf(path);
    for (let hops = 0; hops < 40; hops++) {
      const [qids, fid] = this.walkNames(names);
      let link = -1;
      for (let i = 0; i < qids.length; i++) if (qids[i].type & QTSYMLINK && (i < names.length - 1 || follow)) { link = i; break; }
      if (link < 0) {
        if (fid === undefined) {
          const last = qids[qids.length - 1];
          throw this.err(qids.length && !(last.type & QTDIR) ? 20 : 2); // ENOTDIR : ENOENT
        }
        if (!keep) { this.clunk(fid); return { names, qid: qids[qids.length - 1] }; }
        return { fid, names, qid: qids[qids.length - 1] ?? { type: QTDIR, path: 0 } };
      }
      if (fid !== undefined) this.clunk(fid);
      const target = this.readlinkNames(names.slice(0, link + 1));
      names = this.join(names.slice(0, link), target, names.slice(link + 1));
    }
    throw this.err(40); // ELOOP
  }
  namesOf(path) {
    if (path !== this.prefix && !path.startsWith(this.prefix + "/")) throw new P9Escape(path);
    const out = [], cs = split(path.slice(this.prefix.length));
    for (let i = 0; i < cs.length; i++) {
      if (cs[i] !== "..") out.push(cs[i]);
      else if (out.length) out.pop();
      // ".." at the mount's root: the rest of the path, from the parent of the mount point (/workspace/../tmp/x is /tmp/x)
      else throw new P9Escape(this.prefix.slice(0, this.prefix.lastIndexOf("/")) + "/" + cs.slice(i + 1).join("/"));
    }
    return out;
  }
  // Names after substituting a symlink at base/<link> -> target, then rest; escapes the mount if it leaves it.
  join(base, target, rest) {
    const abs = target.startsWith("/") ? target : this.prefix + "/" + [...base, target].join("/");
    const full = abs + (rest.length ? "/" + rest.join("/") : "");
    const parts = [];
    for (const c of split(full)) { if (c === "..") parts.pop(); else parts.push(c); }
    const norm = "/" + parts.join("/");
    if (norm !== this.prefix && !norm.startsWith(this.prefix + "/")) throw new P9Escape(norm);
    return split(norm.slice(this.prefix.length));
  }
  readlinkNames(names) {
    const [, fid] = this.walkNames(names);
    if (fid === undefined) throw this.err(2);
    try { return this.rpc(new Enc(T.READLINK).u32(fid).done()).str(); } finally { this.clunk(fid); }
  }
  /** Parent directory fid (followed) and the last name. */
  parent(path) {
    const names = this.namesOf(path);
    if (!names.length) throw this.err(16); // EBUSY: the mount root itself
    const name = names.pop();
    if (this.gen) {
      this.fresh();
      const key = names.join("/");
      if (!names.length) return { dfid: this.root, name, dirNames: names, cached: true };
      const hit = this.dirs.get(key);
      if (hit) { this.dirs.delete(key); this.dirs.set(key, hit); this.cstats.dirHits++; return { dfid: hit.fid, name, dirNames: names, cached: true }; }
      const dir = this.resolve(this.prefix + "/" + key, true);
      // Cached under the literal path only when it had no symlink (then names are the same).
      if (dir.names.join("/") === key && dir.qid.type & QTDIR) { this.cacheDir(key, dir.fid, dir.qid); return { dfid: dir.fid, name, dirNames: names, cached: true }; }
      return { dfid: dir.fid, name, dirNames: dir.names };
    }
    const dir = this.resolve(this.prefix + "/" + names.join("/"), true);
    return { dfid: dir.fid, name, dirNames: dir.names };
  }
  withFid(path, follow, f) { const r = this.resolve(path, follow); try { return f(r.fid, r); } finally { this.clunk(r.fid); } }
  withParent(path, f) {
    const p = this.parent(path), held = p.cached && p.dfid !== this.root;
    if (held) this.hold(p.dfid);
    try { return f(p.dfid, p.name, p); } finally { if (held) this.release(p.dfid); else if (!p.cached) this.clunk(p.dfid); }
  }

  /** cb once the requests posted so far have their replies (constructor's whenDrained). */
  whenDrained(cb) { if (this.drainedFn) this.drainedFn(cb); else { this.drain?.(); cb(); } }

  // ---- caches ----
  fresh() { const g = Atomics.load(this.gen, 0); if (g !== this.seenGen) { this.seenGen = g; this.flush(); } }
  flush() { this.cstats.flushes++; this.dropOpens(null, 0); this.inflight.clear(); this.misses.clear(); this.below.clear(); this.dirKeys.clear(); this.stats.clear(); this.linked.clear(); this.listed.clear(); this.kinds.clear(); this.lookups.clear(); this.listings.clear(); this.dirMut.clear(); this.streak = { dir: null, n: 0 }; this.mutTree++; for (const m of this.making.values()) m.names.clear(); for (const d of this.dirs.values()) this.dropDir(d.fid); this.dirs.clear(); this.mut = (this.mut ?? 0) + 1; }
  /** A fid the directory cache lets go: clunked, or once no call holds it. */
  dropDir(fid) { if (this.holds.has(fid)) this.dropped.add(fid); else this.clunk(fid); }
  hold(fid) { this.holds.set(fid, (this.holds.get(fid) ?? 0) + 1); }
  release(fid) {
    const n = this.holds.get(fid) - 1;
    if (n > 0) { this.holds.set(fid, n); return; }
    this.holds.delete(fid);
    if (this.dropped.delete(fid)) this.clunk(fid);
  }
  /**
   * A directory made here (key: its names from the mount's root, no symlink): empty but for what is made in it next,
   * and for what the batch made in it while the call that made it was in flight (making).
   */
  madeDir(key) { this.listed.set(key, new Set(this.making.get(key)?.names)); this.kinds.set(key, new Map()); this.noteDirKey(key); this.named(key, "dir"); }
  /** A batch's mkdir of `key` begins (makingDone when it finishes): the names made in it meanwhile are kept. */
  makingDir(key) { const m = this.making.get(key); if (m) m.n++; else this.making.set(key, { names: new Set(), n: 1 }); }
  makingDone(key) { const m = this.making.get(key); if (m && !--m.n) this.making.delete(key); }
  /**
   * `key` now names something (made, linked, renamed to): its directory's listing has it; kind: "file" or "dir" when this
   * client made it so, else its kind is not known.
   */
  named(key, kind) {
    const i = key.lastIndexOf("/"), dir = i < 0 ? "" : key.slice(0, i), name = key.slice(i + 1);
    this.listed.get(dir)?.add(name);
    const kinds = this.kinds.get(dir);
    if (kinds) { if (kind) kinds.set(name, kind); else kinds.delete(name); }
    this.making.get(dir)?.names.add(name);
  }
  /** `key` names nothing any more; tree: nor anything below it (a directory removed or moved). */
  unnamed(key, tree = false) {
    const i = key.lastIndexOf("/"), dir = i < 0 ? "" : key.slice(0, i), name = key.slice(i + 1);
    this.listed.get(dir)?.delete(name);
    this.kinds.get(dir)?.delete(name);
    this.making.get(dir)?.names.delete(name);
    if (!tree) return;
    this.kinds.delete(key); this.listed.delete(key);
    if (key !== "") {
      this.dirKeys.get(dir)?.delete(key);
      for (const todo = [key]; todo.length; ) {
        const k = todo.pop(), names = this.dirKeys.get(k);
        if (!names) continue;
        this.dirKeys.delete(k);
        for (const n of names) { this.kinds.delete(n); this.listed.delete(n); todo.push(n); }
      }
    }
    if (this.making.size) for (const [k, m] of this.making) if (k === key || k.startsWith(key + "/")) m.names.clear();
  }
  /**
   * Not there, for sure: its directory was made here, or read whole (listingOf), and nothing made it since (call
   * after fresh()). A batch's call that may make a name names it when it begins (mkdirBegin, mkdirpBegin,
   * openPipelined, renameBegin): the calls of the batch after it are then sent to the server, which takes them in
   * order, instead of answered "absent" here.
   */
  knownAbsent(key) { if (!key) return false; const i = key.lastIndexOf("/"), names = this.listed.get(i < 0 ? "" : key.slice(0, i)); return !!names && !names.has(key.slice(i + 1)); }
  /**
   * knownAbsent, of key or of a directory on its way (what a module resolution probes below a node_modules or a
   * package that is not there, rolldown's resolver most), for a stat or a lookup: ENOENT either way. Not for a create.
   */
  knownAbsentUp(key) {
    for (let k = key; k; k = k.slice(0, Math.max(0, k.lastIndexOf("/")))) if (this.knownAbsent(k)) return true;
    return false;
  }
  cacheDir(key, fid, qid) {
    this.dirs.set(key, { fid, qid });
    this.noteKey(key);
    if (this.dirs.size > this.maxDirs) { const [k, d] = this.dirs.entries().next().value; this.dirs.delete(k); this.dropDir(d.fid); }
  }
  untouch(k) { this.stats.delete(k + "\0" + 1); this.stats.delete(k + "\0" + 0); this.dirMut.set(k, (this.dirMut.get(k) ?? 0) + 1); }
  /** Drops the stat entries of path (and its parent's: mtime, nlink); tree: also everything below. */
  touched(path, tree = false) {
    this.mut = (this.mut ?? 0) + 1;
    if (!this.gen) return;
    if (this.linked.size) { for (const k of this.linked) this.stats.delete(k); this.linked.clear(); }
    const key = this.keyOf(path);
    if (key === null) return;
    const parentKey = key.slice(0, Math.max(0, key.lastIndexOf("/")));
    this.untouch(key); this.untouch(parentKey);
    if (tree) {
      this.mutTree++;
      const drop = (k) => {
        this.listings.delete(k);
        const d = this.dirs.get(k);
        if (d) { this.dirs.delete(k); this.dropDir(d.fid); }
      };
      drop(key);
      if (key === "") return;
      this.below.get(parentKey)?.delete(key);
      for (const todo = [key]; todo.length; ) {
        const k = todo.pop(), names = this.below.get(k);
        if (!names) continue;
        this.below.delete(k);
        for (const n of names) { this.stats.delete(n + "\0" + 1); this.stats.delete(n + "\0" + 0); drop(n); todo.push(n); }
      }
    }
  }
  /** Notes key (a directory of listed and kinds) in dirKeys, with its directories up to the first one there. */
  noteDirKey(key) {
    for (let k = key; k !== ""; ) {
      const i = k.lastIndexOf("/"), dir = i < 0 ? "" : k.slice(0, i);
      let names = this.dirKeys.get(dir);
      if (!names) this.dirKeys.set(dir, (names = new Set()));
      else if (names.has(k)) return;
      names.add(k);
      k = dir;
    }
  }
  /** Notes key (an entry of stats, listings or dirs) in below, with its directories up to the first one there. */
  noteKey(key) {
    for (let k = key; k !== ""; ) {
      const i = k.lastIndexOf("/"), dir = i < 0 ? "" : k.slice(0, i);
      let names = this.below.get(dir);
      if (!names) this.below.set(dir, (names = new Set()));
      else if (names.has(k)) return;
      names.add(k);
      k = dir;
    }
  }
  keyOf(path) { try { return this.namesOf(path).join("/"); } catch { return null; } }
  /** A directory in the directory cache (walked without a symlink, the tree unchanged since): no round trip. */
  knownDir(path) { if (!this.gen) return false; this.fresh(); const k = this.keyOf(path); return k === "" || (k !== null && this.dirs.has(k)); }
  getattr(fid) { return this.attrs(this.rpc(new Enc(T.GETATTR).u32(fid).u64(0x3fff).done())); }
  attrs(d) {
    d.u64(); const qid = d.qid();
    const mode = d.u32(), uid = d.u32(), gid = d.u32(), nlink = d.u64(), rdev = d.u64(), size = d.u64(), blksize = d.u64(), blocks = d.u64();
    const at = timeOf(d.u64(), d.u64()), mt = timeOf(d.u64(), d.u64()), ct = timeOf(d.u64(), d.u64()), bt = timeOf(d.u64(), d.u64());
    return { dev: this.dev, mode, nlink, uid, gid, rdev, blksize, ino: qid.path, size, blocks, atimeMs: at, mtimeMs: mt, ctimeMs: ct, birthtimeMs: bt || ct, isDir: (mode & S_IFMT) === S_IFDIR };
  }
  setattr(fid, valid, { mode = 0, uid = 0, gid = 0, size = 0, atime = 0, mtime = 0 } = {}) {
    const sec = (t) => Math.floor(t), nsec = (t) => Math.round((t - Math.floor(t)) * 1e9);
    this.rpc(new Enc(T.SETATTR).u32(fid).u32(valid).u32(mode).u32(uid).u32(gid).u64(size).u64(sec(atime)).u64(nsec(atime)).u64(sec(mtime)).u64(nsec(mtime)).done());
  }
  fd(fd) { const f = this.fds.get(fd); if (!f) throw this.err(9); return f; }

  // ---- the VFS interface (impl-fs.js) ----
  /** list: a stat of a program that walks directories (WASI's): see prefetchAt. */
  stat(path, follow, list) {
    const finish = list ? this.statBegin(path, follow, true) : this.begin("stat", path, follow);
    if (finish.cached && this.poll) this.poll(); else this.drain?.();
    return finish();
  }
  /**
   * Two-phase operations for a batch of asynchronous fs calls (impl-fs.js): begin(op,...args) sends what it
   * can and returns finish(), to be called after drain(); a batch of n calls then waits once instead of n times.
   * op: stat (path, follow), open (path, flags, mode), close (fd), fstat (fd), mkdir (path, mode), mkdirp (path, mode,
   * slow: the one-phase mkdir -p, (path) => first made), readdir (path), rename (from, to). Results and errors are those
   * of the one-phase calls.
   */
  begin(op, a0, a1, a2) {
    if (op === "stat") return this.statBegin(a0, a1);
    if (op === "open") return this.openBegin(a0, a1, a2);
    if (op === "close") return this.closeBegin(a0);
    if (op === "fstat") return this.fstatBegin(a0);
    if (op === "mkdir") return this.mkdirBegin(a0, a1);
    if (op === "mkdirp") return this.mkdirpBegin(a0, a1, a2);
    if (op === "readdir") return this.readdirBegin(a0);
    if (op === "rename") return this.renameBegin(a0, a1);
    const a = Array.prototype.slice.call(arguments, 1);
    return () => this[op](...a);
  }
  statBegin(path, follow, list = false) {
    if (!this.gen) return () => this.withFid(path, follow, (fid) => this.getattr(fid));
    this.fresh();
    const key = this.keyOf(path);
    const ck = key + "\0" + (follow ? 1 : 0);
    let hit = key !== null && this.stats.get(ck);
    if (!hit && key !== null && this.inflight.has(key)) { this.drain?.(); hit = this.stats.get(ck); }
    if (hit) { this.cstats.statHits++; if (this.listings.size) this.prefetchAhead(key); return cached(() => { if (hit.err) throw hit.err; return hit.st; }); }
    if (key !== null && (this.listings.size || list)) this.prefetchAt(key, list);
    if (key !== null && this.knownAbsentUp(key)) { this.cstats.absent = (this.cstats.absent ?? 0) + 1; const err = this.err(2); this.stats.set(ck, { err }); this.noteKey(key); return cached(() => { throw err; }); }
    this.cstats.statMisses++;
    const fast = this.post && key !== null ? this.statPipelined(key, follow) : null;
    // A change between begin and finish (another call of the batch) leaves the result uncached.
    const mut = this.mut;
    // Not answered by the walk (statPipelined: no symlink on the way), by a resolve: a linked entry.
    let resolved = false;
    const keep = (v) => { this.stats.set(ck, v); this.noteKey(key); if (resolved) this.linked.add(ck); };
    return () => {
      try {
        let st = fast && fast();
        if (!st) { resolved = true; st = this.withFid(path, follow, (fid) => this.getattr(fid)); }
        // Hard-linked files change behind other names: not cached.
        if (key !== null && mut === this.mut && (st.isDir || st.nlink === 1)) keep({ st });
        return st;
      } catch (e) {
        if (key !== null && mut === this.mut && (e?.code === "ENOENT" || e?.code === "ENOTDIR")) keep({ err: e });
        throw e;
      }
    };
  }
  fstatBegin(fd) {
    const f = this.fd(fd);
    if (!this.post) return () => this.getattr(f.fid);
    // (the open's: openBegin's read-ahead; the last write's)
    const st = this.aheadStat(f) ?? this.wroteStat(f);
    if (st) return cached(() => st);
    let r;
    this.post(new Enc(T.GETATTR).u32(f.fid).u64(0x3fff).done(), (x) => { r = x; });
    return () => { const e = this.lerror(r); if (e) throw e; return this.attrs(new Dec(r)); };
  }
  /**
   * A stat cache miss in one round trip: Twalk from the deepest cached directory, Tgetattr and Tclunk on
   * the new fid, sent together; returns the parse of their replies (after drain), or null if not eligible. It answers what it can be sure of (the attributes; ENOENT / ENOTDIR from a
   * walk that stopped at a known directory or file); a symlink on the way, or anything else, returns
   * null for the component-by-component path.
   */
  statPipelined(key, follow) {
    let names = key === "" ? [] : key.split("/"), from = this.root, base = 0;
    for (let k = names.length; k > 0; k--) { const d = this.dirs.get(names.slice(0, k).join("/")); if (d) { from = d.fid; base = k; break; } }
    const rest = names.slice(base);
    if (rest.length > MAX_WALK) return null;
    const fid = this.fid(), e = new Enc(T.WALK).u32(from).u32(fid).u16(rest.length);
    for (const n of rest) e.str(n);
    let walk, attr;
    this.post(e.done(), (r) => { walk = r; });
    this.post(new Enc(T.GETATTR).u32(fid).u64(0x3fff).done(), (r) => { attr = r; });
    this.clunk(fid);
    return () => this.statReplies(walk, attr, rest, follow, names, base);
  }
  statReplies(walk, attr, rest, follow, names, base) {
    const werr = this.lerror(walk);
    // first name missing in a directory
    if (werr) { if (werr.code !== "ENOENT") return null; if (rest.length > 1) this.missedIn(names.slice(0, base).join("/")); throw werr; }
    const w = new Dec(walk), k = w.u16(), qids = [];
    for (let j = 0; j < k; j++) qids.push(w.qid());
    for (let i = 0; i < qids.length; i++) if (qids[i].type & QTSYMLINK && (i < rest.length - 1 || follow)) { this.cstats.pipeFallback = (this.cstats.pipeFallback ?? 0) + 1; return null; }
    if (k < rest.length) {
      if (!(qids[k - 1].type & QTDIR)) throw this.err(20); // ENOTDIR
      if (k < rest.length - 1) this.missedIn(names.slice(0, base + k).join("/"));
      throw this.err(2);
    }
    if (this.lerror(attr)) { this.cstats.pipeFallback = (this.cstats.pipeFallback ?? 0) + 1; return null; }
    this.cstats.pipelined = (this.cstats.pipelined ?? 0) + 1;
    return this.attrs(new Dec(attr));
  }
  fstat(fd) { const f = this.fd(fd), st = this.aheadStat(f) ?? this.wroteStat(f); return st ?? this.getattr(f.fid); }
  /** The attributes the fd's last write brought (write), while they hold: nothing changed the file or the tree since. */
  wroteStat(f) {
    const w = f.wst;
    if (!w) return null;
    if (w.g === this.seenGen && Atomics.load(this.gen, 0) === w.g && (this.inoMut.get(f.ino) ?? 0) === w.m && w.am === this.attrMut) { this.cstats.wroteStats = (this.cstats.wroteStats ?? 0) + 1; return w.st; }
    f.wst = null;
    return null;
  }
  /** The attributes the fd's open read ahead (keepAhead), while they hold: the file unchanged, nor its names here. */
  aheadStat(f) { const a = f.ahead && this.aheadOf(f); return a && a.am === this.attrMut ? a.st : null; }
  /** This client changed the contents of inode ino (written, truncated): the read-ahead windows on it are dropped. */
  inoChanged(ino) { if (ino === undefined) return; this.inoMut.set(ino, (this.inoMut.get(ino) ?? 0) + 1); this.contentMut++; }
  /**
   * An open's read-ahead (openBegin): its attributes (attr) and the first bytes (data, of want asked for) read with it,
   * kept as fd's window while nobody else changed the tree (gen, at the open's begin g) and this client did not change the
   * file's contents (inoMut; none of its own changes of contents between begin and finish, c); a regular file's only.
   * Its attributes go with this client's changes of attributes by path and of names too (attrMut, am).
   */
  keepAhead(fd, f, { attr, data, want, g, c, am }) {
    if (this.lerror(attr) || this.lerror(data) || this.seenGen !== g || this.contentMut !== c) return;
    const st = this.attrs(new Dec(attr));
    if ((st.mode & S_IFMT) !== S_IFREG) return;
    const d = new Dec(data), n = d.u32();
    // (a view of the reply: each is a copy of its own, the ring's tryPop's)
    f.ahead = { fd, st, am, off: 0, bytes: d.bytes(n), eof: n < want, g, ino: f.ino, m: this.inoMut.get(f.ino) ?? 0, next: null };
    this.aheadAdd(fd, f, n);
  }
  aheadAdd(fd, f, n) {
    this.aheads.delete(fd);
    this.aheads.set(fd, f);
    this.aheadBytes += n;
    for (const [k, o] of this.aheads) { if (this.aheadBytes <= AHEAD_BUDGET || k === fd) break; this.aheadDrop(k, o); }
  }
  aheadDrop(fd, f) {
    const a = f.ahead;
    if (!a) return;
    this.aheadBytes -= a.bytes.length + (a.next?.bytes?.length ?? 0);
    a.next = null;
    f.ahead = null;
    this.aheads.delete(fd);
  }
  /**
   * What the caches say path is not: a regular file (its directory listing's kind, or its stat): a read-only open of it
   * reads nothing ahead (a directory, a FIFO or a device node, which webpod-fs reads as empty anyway).
   */
  knownNotFile(path) {
    const key = this.keyOf(path);
    if (key === null) return true;
    const i = key.lastIndexOf("/"), kind = this.kinds.get(i < 0 ? "" : key.slice(0, i))?.get(key.slice(i + 1));
    if (kind !== undefined) return kind !== "file";
    const st = this.stats.get(key + "\0" + 1)?.st;
    return !!st && (st.mode & S_IFMT) !== S_IFREG;
  }
  /** WASI's path_open for reading: open(), which reads ahead for every read-only open now. */
  openAhead(path, flags) { return this.open(path, flags); }
  /**
   * A read-only open of key in a directory the program listed (readdir): when it follows the last one there in readdir's
   * order (an entry or a few after it), OPENS_STREAK times in a row, the next files' opens go out in the same round trip
   * (openAheadFrom), OPENS_FIRST of them, more as the opens go on. The ones before it it did not open are let go.
   */
  noteOpen(key) {
    const i = key.lastIndexOf("/"), dir = i < 0 ? "" : key.slice(0, i), L = this.listings.get(dir);
    if (!L?.types) { if (this.opens.size) this.dropOpens(null, 0); return; }
    L.index ??= new Map(L.names.map((n, k) => [n, k]));
    const j = L.index.get(key.slice(i + 1));
    if (j === undefined) return;
    const seq = L.lastOpen !== undefined && j > L.lastOpen && j - L.lastOpen <= 4;
    L.lastOpen = j;
    // (this client changed something in the directory, or a tree, since the last ones went: they go again)
    if (L.openM !== undefined && (L.openM !== (this.dirMut.get(dir) ?? 0) || L.openT !== this.mutTree)) { this.dropOpens(null, 0); L.openNext = j + 1; L.openM = undefined; }
    if (this.opens.size) this.dropOpens(dir, j);
    if (!seq) { L.openStreak = 0; return; }
    L.openStreak = (L.openStreak ?? 0) + 1;
    if (L.openStreak < OPENS_STREAK) return;
    L.openNext = Math.max(L.openNext ?? 0, j + 1);
    L.openBatch ??= OPENS_FIRST;
    if (L.openNext < L.names.length && L.openNext - j <= L.openBatch / 2) this.openAheadFrom(dir, L);
  }
  /** The next files of the listing from L.openNext on: Twalk, Tlopen, Tgetattr and a first Tread each, not waited for. */
  openAheadFrom(dir, L) {
    const dfid = dir === "" ? this.root : this.dirs.get(dir)?.fid;
    if (dfid === undefined) return;
    const g = this.seenGen, t = this.mutTree, m = this.dirMut.get(dir) ?? 0, want = Math.min(this.msize - IOHDR, AHEAD);
    let k = L.openNext, n = 0;
    for (; k < L.names.length && n < L.openBatch; k++) {
      const name = L.names[k], key = dir ? dir + "/" + name : name;
      if (L.types[k] !== "file" || this.opens.has(key)) continue;
      n++;
      const fid = this.fid(), o = { fid, dir, index: k, g, t, m, want, walk: null, lopen: null, attr: null, data: null };
      this.opens.set(key, o);
      // (its attributes are its stat's too: the program's stat of it before the open waits for them)
      this.inflight.add(key);
      this.post(new Enc(T.WALK).u32(dfid).u32(fid).u16(1).str(name).done(), (r) => { o.walk = r; });
      this.post(new Enc(T.LOPEN).u32(fid).u32(O.RDONLY).done(), (r) => { o.lopen = r; });
      this.post(new Enc(T.GETATTR).u32(fid).u64(0x3fff).done(), (r) => { o.attr = r; this.prefetched(key, o.walk, r, g, t, dir, m); });
      this.post(new Enc(T.READ).u32(fid).u64(0).u32(want).done(), (r) => { o.data = r; });
    }
    L.openNext = k;
    L.openBatch = Math.min(OPENS, L.openBatch * 2);
    L.openM = m;
    L.openT = t;
    this.cstats.opensAhead = (this.cstats.opensAhead ?? 0) + n;
  }
  /**
   * key's open sent ahead, taken (its replies waited for if not in yet): a finish() giving the fd, with the attributes
   * and first bytes as its read-ahead (keepAhead), or null (none, or not usable: the tree changed since, anyone's
   * change or this client's in its directory; not a regular file of one link; an error): open's own way then.
   */
  opened(key, path) {
    const o = this.opens.get(key);
    if (!o) return null;
    this.opens.delete(key);
    if (o.data === null) this.drain?.();
    const fresh = o.g === this.seenGen && Atomics.load(this.gen, 0) === o.g && o.t === this.mutTree && (this.dirMut.get(o.dir) ?? 0) === o.m;
    const w = this.lerror(o.walk) ? null : new Dec(o.walk);
    if (!w || w.u16() !== 1) { this.freeFids.push(o.fid); return null; }
    const qid = w.qid(), st = fresh && !this.lerror(o.lopen) && !this.lerror(o.attr) ? this.attrs(new Dec(o.attr)) : null;
    if (!st || qid.type & (QTSYMLINK | QTDIR) || (st.mode & S_IFMT) !== S_IFREG || st.nlink !== 1) { this.clunk(o.fid); return null; }
    this.cstats.opened = (this.cstats.opened ?? 0) + 1;
    return cached(() => {
      const fd = this.nextFd++, f = { fid: o.fid, pos: 0, append: false, acc: O.RDONLY, dir: false, path, ino: qid.path };
      this.fds.set(fd, f);
      this.keepAhead(fd, f, { attr: o.attr, data: o.data, want: o.want, g: o.g, c: this.contentMut, am: this.attrMut });
      return fd;
    });
  }
  /** Lets go of the opens sent ahead but those of dir from index `from` on (dir null: all). */
  dropOpens(dir, from) {
    for (const [key, o] of this.opens) {
      if (o.dir === dir && o.index >= from) continue;
      this.opens.delete(key);
      if (o.walk && this.lerror(o.walk)) this.freeFids.push(o.fid); else this.clunk(o.fid);
    }
  }
  /** An fd's read-ahead while it is current: nobody else changed the tree since, nor this client the file. */
  aheadOf(f) {
    const a = f.ahead;
    if (this.seenGen === a.g && Atomics.load(this.gen, 0) === a.g && (this.inoMut.get(a.ino) ?? 0) === a.m) return a;
    this.aheadDrop(a.fd, f);
    return null;
  }
  /**
   * What fd's windows have of [at, at + len) from at on, into buf at off: the bytes copied (0: at is not in them). The
   * next window is taken once the read reaches it (waited for if its reply is not in yet); past half of the last one, a
   * read of up to AHEAD bytes sends the one after it (AHEAD_NEXT), so that a sequential read of small pieces finds it
   * there (a bigger read gets what it wants past the windows in one Tread: read).
   */
  fromAhead(fd, f, a, buf, off, len, at) {
    let k = 0;
    while (k < len) {
      const p = at + k;
      if (a.next && p >= a.next.off) {
        if (!a.next.done) this.drain();
        // (a change meanwhile: aheadOf drops the windows; its read failed: so does this)
        if (!a.next?.bytes || this.aheadOf(f) !== a) { if (f.ahead) this.aheadDrop(fd, f); break; }
        const nx = a.next;
        this.aheadBytes -= a.bytes.length;
        Object.assign(a, { off: nx.off, bytes: nx.bytes, eof: nx.eof, next: null });
      }
      const end = a.off + a.bytes.length;
      if (p < a.off || p >= end) break;
      const n = Math.min(len - k, end - p);
      buf.set(a.bytes.subarray(p - a.off, p - a.off + n), off + k);
      k += n;
      // (small reads only: a big one takes the rest of what it wants in one Tread, as before)
      if (!a.eof && !a.next && len <= AHEAD && p + n > a.off + a.bytes.length / 2) this.aheadNext(f, a, end);
    }
    return k;
  }
  aheadNext(f, a, from) {
    const want = Math.min(this.msize - IOHDR, AHEAD_NEXT), nx = { off: from, done: false, bytes: null, eof: false };
    a.next = nx;
    this.post(new Enc(T.READ).u32(f.fid).u64(from).u32(want).done(), (r) => {
      nx.done = true;
      if (this.lerror(r) || a.next !== nx || f.ahead !== a) return;
      const d = new Dec(r), n = d.u32();
      nx.bytes = d.bytes(n);
      nx.eof = n < want;
      this.aheadBytes += n;
    });
    this.cstats.aheadNext = (this.cstats.aheadNext ?? 0) + 1;
  }
  /**
   * A stat that missed in a directory the program listed here (listings): when it follows the last one there in
   * readdir's order (an entry or a few after it: a walk, git's index in name order), the stats of the entries from this
   * one on go out in the same round trip (prefetch), PREFETCH_FIRST of them, more as the walk goes on (prefetchAhead).
   * Stats here and there in a big directory (node's resolution after a readdir) fetch nothing more.
   */
  prefetchAt(key, list) {
    const i = key.lastIndexOf("/"), dir = i < 0 ? "" : key.slice(0, i), name = key.slice(i + 1);
    let L = this.listings.get(dir);
    // A directory not listed, for a stat that may list it (list: WASI's: git refreshes its index in the index's order,
    // without a readdir): listed at the PREFETCH_STREAK-th miss there in a row, in one round trip.
    if (!L) {
      if (!list || !key) return;
      if (this.streak.dir !== dir) this.streak = { dir, n: 0 };
      if (++this.streak.n < PREFETCH_STREAK) return;
      this.streak = { dir: null, n: 0 };
      try { const fin = this.readdirBegin(this.prefix + (dir ? "/" + dir : "")); this.drain?.(); fin(); } catch { return; }
      L = this.listings.get(dir);
      if (!L) return;
      L.last = L.names.indexOf(name) - 1;
    }
    const j = L.index ? L.index.get(name) : L.names.indexOf(name);
    if (j === undefined || j < 0) return;
    const seq = L.last !== undefined && j > L.last && j - L.last <= 4;
    L.last = j;
    if (!seq) return;
    L.index ??= new Map(L.names.map((n, k) => [n, k]));
    // One the last prefetch here asked for already (its answer still on its way): stats of a directory's entries all at
    // once, as rimraf's fs.promises.rm makes them, each fetched the next ones again (npm ci's removal of
    // node_modules, 16k files, a million 9P requests and 128 s in Chromium; 100k and 3.6 s now).
    if (j < L.next) return;
    this.prefetch(dir, L, j, name);
  }
  /** A hit on a prefetched entry near the end of what was fetched: the next ones (twice as many), without waiting. */
  prefetchAhead(key) {
    const i = key.lastIndexOf("/"), dir = i < 0 ? "" : key.slice(0, i), L = this.listings.get(dir);
    if (!L?.index) return;
    const j = L.index.get(key.slice(i + 1));
    if (j === undefined) return;
    L.last = j;
    if (L.next >= L.names.length || j < L.next - L.batch / 2) return;
    L.batch = Math.min(PREFETCH, L.batch * 2);
    this.prefetch(dir, L, L.next, null);
  }
  prefetch(dir, L, from, skip) {
    const dfid = dir === "" ? this.root : this.dirs.get(dir)?.fid;
    if (dfid === undefined) return;
    const g = this.seenGen, t = this.mutTree, m = this.dirMut.get(dir) ?? 0;
    let j = from, n = 0;
    for (; j < L.names.length && n < L.batch; j++) {
      const name = L.names[j], key = dir ? dir + "/" + name : name;
      if (name === skip || this.stats.has(key + "\0" + 0) || this.inflight.has(key)) continue;
      n++;
      const fid = this.fid();
      let walk;
      this.inflight.add(key);
      this.post(new Enc(T.WALK).u32(dfid).u32(fid).u16(1).str(name).done(), (r) => { walk = r; });
      this.post(new Enc(T.GETATTR).u32(fid).u64(0x3fff).done(), (r) => this.prefetched(key, walk, r, g, t, dir, m));
      this.clunk(fid);
    }
    L.next = Math.max(L.next, j);
    this.cstats.prefetches = (this.cstats.prefetches ?? 0) + 1;
  }
  /** A prefetched stat, kept as statBegin keeps one (not a hard-linked file's; a symlink's as lstat's only). */
  prefetched(key, walk, attr, g, t, dir, m) {
    this.inflight.delete(key);
    if (this.seenGen !== g || Atomics.load(this.gen, 0) !== g || this.mutTree !== t || (this.dirMut.get(dir) ?? 0) !== m) return;
    if (!walk || this.lerror(walk) || this.lerror(attr)) return;
    const w = new Dec(walk);
    if (w.u16() !== 1) return;
    const q = w.qid(), st = this.attrs(new Dec(attr));
    if (!st.isDir && st.nlink !== 1) return;
    this.stats.set(key + "\0" + 0, { st });
    if (!(q.type & QTSYMLINK)) this.stats.set(key + "\0" + 1, { st });
    this.noteKey(key);
    this.cstats.prefetched = (this.cstats.prefetched ?? 0) + 1;
  }
  /**
   * What path is, from its directory's listing: "file", "dir", null (nothing there), or undefined (not known here: a
   * symlink, another kind, no listing; stat it). The listing is read at the second lookup in a directory (one
   * round trip, as a stat's), and kept as the stat cache is (others' changes drop it: gen; ours update it).
   */
  entryType(path) {
    if (!this.gen || !this.post) return undefined;
    this.fresh();
    const key = this.keyOf(path);
    if (!key) return undefined;
    const i = key.lastIndexOf("/"), dir = i < 0 ? "" : key.slice(0, i), name = key.slice(i + 1);
    // Its directory not there (a listing up its path): nor anything in it, without a lookup there.
    if (this.knownAbsentUp(dir)) { this.cstats.absent = (this.cstats.absent ?? 0) + 1; return null; }
    const names = this.listingOf(dir);
    if (!names) return undefined;
    if (!names.has(name)) { this.cstats.absent = (this.cstats.absent ?? 0) + 1; return null; }
    const k = this.kinds.get(dir)?.get(name);
    if (k) this.cstats.kinds = (this.cstats.kinds ?? 0) + 1;
    return k;
  }
  /**
   * A lookup in directory dir (its key) found the next directory of its path missing: git's lookups of a loose object
   * (.git/objects/<xx>/<rest>, for each blob a checkout writes, whose objects are in a pack) were a round trip each. At the
   * ABSENT_STREAK-th, dir is read (one round trip, listingOf), and the lookups under the names it does not have are
   * answered here (knownAbsentUp) while nobody else changes the tree.
   */
  missedIn(dir) {
    if (!this.gen || !this.post || this.listed.has(dir) || this.lookups.get(dir) === false) return;
    const n = (this.misses.get(dir) ?? 0) + 1;
    this.misses.set(dir, n);
    if (n < ABSENT_STREAK) return;
    this.misses.delete(dir);
    this.lookups.set(dir, 1);
    if (this.listingOf(dir)) this.cstats.absentListed = (this.cstats.absentListed ?? 0) + 1;
  }
  /** The names in directory dir (its key), read whole at its second lookup here (entryType), else null. */
  listingOf(dir) {
    const have = this.listed.get(dir);
    if (have) return have;
    const seen = this.lookups.get(dir);
    if (seen === false) return null;
    this.lookups.set(dir, (seen ?? 0) + 1);
    if (!seen) return null;
    const g = this.seenGen;
    let entries;
    try { const fin = this.readdirBegin(this.prefix + (dir ? "/" + dir : ""), true); this.drain?.(); entries = fin(); } catch { entries = null; }
    // A symlink on its path (its names would be another directory's too), an error: not read again.
    if (!entries) { this.lookups.set(dir, false); return null; }
    // Anyone's change meanwhile: not kept.
    if (Atomics.load(this.gen, 0) !== g || this.seenGen !== g || this.listed.has(dir)) return null;
    const names = new Set(entries.map((e) => e[0]));
    this.listed.set(dir, names);
    this.kinds.set(dir, new Map(entries.filter((e) => e[1] === "file" || e[1] === "dir")));
    this.noteDirKey(dir);
    this.cstats.listings = (this.cstats.listings ?? 0) + 1;
    return names;
  }
  access(path, mode) {
    const st = this.stat(path, true), { uid, gid } = this.creds();
    if (!mode) return;
    if (uid === 0) { if (mode & 1 && !(st.mode & 0o111) && !st.isDir) throw this.err(13); return; }
    const bits = st.uid === uid ? (st.mode >> 6) & 7 : st.gid === gid ? (st.mode >> 3) & 7 : st.mode & 7;
    if ((bits & mode) !== mode) throw this.err(13);
  }
  open(path, flags, mode = 0o666) {
    const finish = this.openBegin(path, flags, mode);
    if (finish.cached && this.poll) this.poll(); else this.drain?.();
    return finish();
  }
  /**
   * A file's bytes, as open() then readAll(), in one round trip for one of up to msize - IOHDR bytes (a module's
   * load was three, open, getattr and read): its Tgetattr and first Tread go with open's walk and Tlopen, on its fid.
   * Open's errors are open()'s.
   */
  readFile(path) {
    let attr, data;
    const want = this.msize - IOHDR;
    const sent = { send: (fid) => {
      this.post(new Enc(T.GETATTR).u32(fid).u64(0x3fff).done(), (r) => { attr = r; });
      this.post(new Enc(T.READ).u32(fid).u64(0).u32(want).done(), (r) => { data = r; });
    } };
    const finish = this.openBegin(path, O.RDONLY, 0, sent);
    this.drain?.();
    const fd = finish();
    // A directory: null, for open() and read()'s EISDIR (node's syscall is read).
    if (this.fd(fd).dir) { this.close(fd); return null; }
    try {
      // Not sent with the open, or the open took its slow path (a symlink on the way: its fid, which may be the same
      // number, was let go), or the read failed: the plain read.
      // (a FIFO: its open and reads, MountVfs's)
      const a = sent.took ? attr : this.fd(fd).attr;
      if (a && !this.lerror(a) && (new DataView(a.buffer, a.byteOffset).getUint32(28, true) & S_IFMT) === S_IFIFO) return null;
      if (!sent.took || this.lerror(attr) || this.lerror(data)) return this.readAll(fd);
      const size = this.attrs(new Dec(attr)).size, d = new Dec(data), n = d.u32(), f = this.fd(fd);
      const buf = new Uint8Array(Math.max(size, n, 4096));
      buf.set(d.bytes(n), 0);
      f.pos = n;
      // A short read is the end (read()'s rule), else what is left of the size its stat gave.
      return n < want ? buf.subarray(0, n) : this.readOn(fd, buf, n, size);
    } finally { this.close(fd); }
  }
  openBegin(path, flags, mode = 0o666, after) {
    // What another client did since (a child made the file a lookup here found missing: create-expo-app's template) first.
    if (this.gen) this.fresh();
    if (this.gen && (flags & (O.ACCMODE | O.TRUNC | O.CREAT))) this.touched(path);
    if (this.gen && !(flags & O.CREAT)) {
      const key = this.keyOf(path), neg = this.stats.get(key + "\0" + (flags & O.NOFOLLOW ? 0 : 1));
      if (neg?.err) { this.cstats.statHits++; return cached(() => { throw neg.err; }); }
      // (a directory of its path not there: its listing up the path says so)
      if (key !== null && this.knownAbsentUp(key)) { this.cstats.absent = (this.cstats.absent ?? 0) + 1; const err = this.err(2); return cached(() => { throw err; }); }
    }
    // A read-only open ( for WASI, every one since: pnpm's reads a file 4 KB at a time and fstats it, @pnpm/wasm's
    // WASI on node's fs): a Tgetattr and a Tread of up to AHEAD bytes on its fid go with the open's, for the first fstat
    // and the reads within them (keepAhead, read, fstat).
    let ahead = null;
    if (!after && this.post && this.gen && !(flags & (O.ACCMODE | O.CREAT | O.TRUNC | O.DIRECTORY)) && !this.knownNotFile(path)) {
      const key = this.keyOf(path);
      if (key) {
        const pre = this.opened(key, path);
        this.noteOpen(key);
        if (pre) return pre;
      }
      ahead = { want: Math.min(this.msize - IOHDR, AHEAD), attr: null, data: null, g: this.seenGen, c: this.contentMut, am: this.attrMut };
      after = { send: (fid) => {
        this.post(new Enc(T.GETATTR).u32(fid).u64(0x3fff).done(), (r) => { ahead.attr = r; });
        this.post(new Enc(T.READ).u32(fid).u64(0).u32(ahead.want).done(), (r) => { ahead.data = r; });
      } };
    }
    // (the attributes of what it opens, with the open's requests: a FIFO's open is MountVfs's, fifoStat)
    const probe = !after && this.post ? { attr: null } : null;
    const fast = this.post && this.gen ? this.openPipelined(path, flags, mode, after, probe) : null;
    return () => {
      const got = fast && fast();
      // after (readFile): whether what it sent went with the fid the open took.
      if (after) after.took = !!got;
      const { fid, qid, attr } = got || this.openSlow(path, flags, mode);
      const fd = this.nextFd++, f = { fid, pos: 0, append: !!(flags & O.APPEND), acc: flags & O.ACCMODE, dir: !!(qid.type & QTDIR), path, ino: qid.path, made: !!(flags & (O.CREAT | O.TRUNC)), attr: (got ? probe?.attr ?? (ahead ? ahead.attr : null) : attr) ?? null };
      this.fds.set(fd, f);
      if (flags & O.TRUNC && !f.dir) this.inoChanged(f.ino);
      if (ahead && after.took && !f.dir) this.keepAhead(fd, f, ahead);
      return fd;
    };
  }
  openSlow(path, flags, mode) {
    // O_CREAT without O_EXCL makes the file or opens it, as open(2) does: a create that finds it made meanwhile (by
    // another client, between the walk and the Tlcreate: EEXIST) opens it then.
    for (let tries = 1; ; tries++) {
      try { return this.openOnce(path, flags, mode); }
      catch (e) { if (e?.code !== "EEXIST" || !(flags & O.CREAT) || flags & O.EXCL || tries === 3) throw e; }
    }
  }
  openOnce(path, flags, mode) {
    let fid, qid, attr = null;
    try {
      ({ fid, qid } = this.resolve(path, !(flags & O.NOFOLLOW)));
      if (flags & O.CREAT && flags & O.EXCL) { this.clunk(fid); throw this.err(17); }
      if (qid.type & QTSYMLINK) { this.clunk(fid); throw this.err(40); }
      if (flags & O.DIRECTORY && !(qid.type & QTDIR)) { this.clunk(fid); throw this.err(20); }
      if (qid.type & QTDIR && (flags & O.ACCMODE) !== O.RDONLY) { this.clunk(fid); throw this.err(21); }
      const lopen = new Enc(T.LOPEN).u32(fid).u32(flags & (O.ACCMODE | O.TRUNC | O.APPEND | O.DIRECTORY)).done();
      if (this.post) {
        // (its attributes in the same round trip: fifoStat's)
        let lo;
        this.post(lopen, (r) => { lo = r; });
        this.post(new Enc(T.GETATTR).u32(fid).u64(0x3fff).done(), (r) => { attr = r; });
        this.drain();
        const le = this.lerror(lo);
        if (le) { this.clunk(fid); throw le; }
      } else try { this.rpc(lopen); } catch (e) { this.clunk(fid); throw e; }
    } catch (e) {
      if (!(flags & O.CREAT) || e?.code !== "ENOENT") throw e;
      const p = this.parent(path);
      fid = p.dfid;
      // Tlcreate turns the directory fid into the new file's: a cached one is cloned first.
      if (p.cached) { fid = this.fid(); try { this.rpc(new Enc(T.WALK).u32(p.dfid).u32(fid).u16(0).done()); } catch (e) { this.freeFids.push(fid); throw e; } }
      const { gid, umask } = this.creds();
      try { qid = this.rpc(new Enc(T.LCREATE).u32(fid).str(p.name).u32(flags & ~(O.CREAT | O.EXCL)).u32(mode & ~umask & 0o7777).u32(gid).done()).qid(); }
      catch (e2) { this.clunk(fid); throw e2; }
      this.named([...p.dirNames, p.name].join("/"), "file");
    }
    return { fid, qid, attr };
  }
  /**
   * open() in one round trip (returns the parse of the replies, for after drain), from the deepest cached directory: Twalk + Tlopen of the path and, with O_CREAT
   * and the parent cached, a speculative clone of the parent + Tlcreate (which fails with EEXIST, without
   * effect, when the walk found the file). The server takes them in order, so exactly one of the two can
   * succeed. Anything it is not sure of (a symlink, an error other than the plain ones) undoes what it got
   * and returns null for the component-by-component path. Throws what that path would.
   */
  openPipelined(path, flags, mode, after, probe) {
    this.fresh();
    const names = this.namesOf(path);
    if (!names.length) return null;
    let from = this.root, base = 0;
    for (let k = names.length - 1; k > 0; k--) { const d = this.dirs.get(names.slice(0, k).join("/")); if (d) { from = d.fid; base = k; break; } }
    const rest = names.slice(base);
    if (rest.length > MAX_WALK) return null;
    const create = !!(flags & O.CREAT), g = this.seenGen, key = names.join("/");
    // Not there for sure (a directory made here): ENOENT, or with O_CREAT only the create (clone + Tlcreate).
    if (this.knownAbsent(key)) {
      if (!create) { this.cstats.absent = (this.cstats.absent ?? 0) + 1; const err = this.err(2); return () => { throw err; }; }
      const d = names.length === 1 ? { fid: this.root } : this.dirs.get(names.slice(0, -1).join("/"));
      if (d) {
        const cfid = this.fid(), { gid, umask } = this.creds();
        let clone, lcreate;
        this.post(new Enc(T.WALK).u32(d.fid).u32(cfid).u16(0).done(), (r) => { clone = r; });
        this.post(new Enc(T.LCREATE).u32(cfid).str(names[names.length - 1]).u32(flags & ~(O.CREAT | O.EXCL)).u32(mode & ~umask & 0o7777).u32(gid).done(), (r) => { lcreate = r; });
        this.named(key);
        return () => {
          if (!this.lerror(clone) && !this.lerror(lcreate)) { this.named(key, "file"); this.cstats.absent = (this.cstats.absent ?? 0) + 1; return { fid: cfid, qid: new Dec(lcreate).qid() }; }
          if (!this.lerror(clone)) this.clunk(cfid); else this.freeFids.push(cfid);
          return null;
        };
      }
    }
    // The parent not cached: a walk to it goes first, the create is made in it, and it is cached.
    let pfid, pwalk;
    if (create && rest.length > 1) {
      pfid = this.fid();
      const pe = new Enc(T.WALK).u32(from).u32(pfid).u16(rest.length - 1);
      for (const n of rest.slice(0, -1)) pe.str(n);
      this.post(pe.done(), (r) => { pwalk = r; });
    }
    const fid = this.fid(), e = new Enc(T.WALK).u32(from).u32(fid).u16(rest.length);
    for (const n of rest) e.str(n);
    let walk, lopen, clone, lcreate, cfid;
    this.post(e.done(), (r) => { walk = r; });
    // With O_EXCL a file that is there is EEXIST: its Tlopen, sent ahead, must not truncate it (fs.openSync(f, "wx")).
    this.post(new Enc(T.LOPEN).u32(fid).u32(flags & (O.ACCMODE | O.TRUNC | O.APPEND | O.DIRECTORY) & ~(create && flags & O.EXCL ? O.TRUNC : 0)).done(), (r) => { lopen = r; });
    // What the caller sends on the opened file with it (readFile): taken in order, it fails as the open did.
    if (!create) after?.send(fid);
    if (probe) this.post(new Enc(T.GETATTR).u32(fid).u64(0x3fff).done(), (r) => { probe.attr = r; });
    if (create) {
      cfid = this.fid();
      const { gid, umask } = this.creds();
      this.post(new Enc(T.WALK).u32(pfid ?? from).u32(cfid).u16(0).done(), (r) => { clone = r; });
      this.post(new Enc(T.LCREATE).u32(cfid).str(rest[rest.length - 1]).u32(flags & ~(O.CREAT | O.EXCL)).u32(mode & ~umask & 0o7777).u32(gid).done(), (r) => { lcreate = r; });
      this.named(key);
    }
    return () => {
      this.keepParent(pwalk, pfid, names.slice(0, -1).join("/"), rest.length - 1, g);
      return this.openReplies({ walk, lopen, clone, lcreate }, { fid, cfid, rest, create, flags, key, names, base });
    };
  }
  /**
   * The reply of a walk over `n` names to a parent directory, sent ahead of a create in it (openPipelined,
   * mkdirBegin): its fid is cached under `pkey` (unless the tree changed since `g`), or let go. Whether it got
   * there: all `n` names walked, no symlink, a directory.
   */
  keepParent(pwalk, pfid, pkey, n, g) {
    if (pfid === undefined) return true;
    const d = this.lerror(pwalk) ? null : new Dec(pwalk), k = d ? d.u16() : 0, qids = [];
    for (let j = 0; j < k; j++) qids.push(d.qid());
    if (k < n) { this.freeFids.push(pfid); return false; }
    const ok = qids.every((q) => !(q.type & QTSYMLINK)) && !!(qids[n - 1].type & QTDIR);
    if (ok && this.seenGen === g && Atomics.load(this.gen, 0) === g && !this.dirs.has(pkey)) this.cacheDir(pkey, pfid, qids[n - 1]);
    else this.clunk(pfid);
    return ok;
  }
  openReplies({ walk, lopen, clone, lcreate }, { fid, cfid, rest, create, flags, key, names, base }) {
    const walked = !this.lerror(walk) && new Dec(walk).u16() === rest.length;
    const qids = [];
    if (!this.lerror(walk)) { const w = new Dec(walk), k = w.u16(); for (let j = 0; j < k; j++) qids.push(w.qid()); }
    const created = create && !this.lerror(clone) && !this.lerror(lcreate);
    const undo = () => { if (walked) this.clunk(fid); else this.freeFids.push(fid); if (create) { if (!this.lerror(clone)) this.clunk(cfid); else this.freeFids.push(cfid); } return null; };
    if (qids.some((q, i) => q.type & QTSYMLINK && (i < rest.length - 1 || !(flags & O.NOFOLLOW)))) return undo();
    if (walked) {
      const qid = qids[qids.length - 1] ?? { type: QTDIR, path: 0 };
      if (create) { if (!this.lerror(clone)) this.clunk(cfid); else this.freeFids.push(cfid); }
      const fail = (errno) => { this.clunk(fid); throw this.err(errno); };
      if (flags & O.CREAT && flags & O.EXCL) fail(17);
      if (qid.type & QTSYMLINK) fail(40);
      if (flags & O.DIRECTORY && !(qid.type & QTDIR)) fail(20);
      if (qid.type & QTDIR && (flags & O.ACCMODE) !== O.RDONLY) fail(21);
      const le = this.lerror(lopen);
      if (le) { this.clunk(fid); throw le; }
      return { fid, qid };
    }
    this.freeFids.push(fid);
    if (created) { this.named(key, "file"); return { fid: cfid, qid: new Dec(lcreate).qid() }; }
    if (create) { if (!this.lerror(clone)) this.clunk(cfid); else this.freeFids.push(cfid); }
    // Not there, and not created: the plain errors when the walk stopped at a known directory or file. Another error of
    // the walk (EACCES: a directory it may not search) is the component-by-component path's.
    const werr = this.lerror(walk);
    if (!(flags & O.CREAT) && (werr ? werr.code === "ENOENT" : qids.length < rest.length)) {
      const last = qids[qids.length - 1];
      if (qids.length && !(last.type & QTDIR)) throw this.err(20);
      // a directory of its path missing: in the one the walk got to
      if (qids.length < rest.length - 1) this.missedIn(names.slice(0, base + qids.length).join("/"));
      throw this.err(2);
    }
    return null;
  }
  close(fd) { const finish = this.closeBegin(fd); if (this.fdPending) this.drain(); return finish(); }
  /** fd's stat when its file is a FIFO, from its open's attributes where they came with it (MountVfs's open), else null. */
  fifoStat(fd) {
    const f = this.fds.get(fd), a = f?.attr;
    if (!a) return null;
    f.attr = null;
    if (this.lerror(a) || (new DataView(a.buffer, a.byteOffset).getUint32(28, true) & S_IFMT) !== S_IFIFO) return null;
    return this.attrs(new Dec(a));
  }
  // A write-behind failure shows at close, as with a kernel's page cache: finish() after the writes' replies.
  closeBegin(fd) {
    const f = this.fd(fd);
    this.fds.delete(fd);
    if (f.ahead) this.aheadDrop(fd, f);
    this.fdPending = !!f.pending;
    this.clunk(f.fid);
    return () => { if (f.err) throw f.err; };
  }
  read(fd, buf, off, len, pos) {
    const f = this.fd(fd);
    if (f.dir) throw this.err(21);
    // After appends the server placed: the position is the end of the file.
    if (pos < 0 && f.atEnd) { f.pos = this.getattr(f.fid).size; f.atEnd = false; }
    const at = pos < 0 ? f.pos : pos;
    // What the fd's read-ahead windows have (openBegin's, then the next ones as a sequential read goes on), while nothing
    // changed the file: what is past the last one at the file's end is nothing.
    let k = 0;
    const a = f.ahead && this.aheadOf(f);
    if (a) {
      k = this.fromAhead(fd, f, a, buf, off, len, at);
      if (k) this.cstats.aheadReads = (this.cstats.aheadReads ?? 0) + 1;
      if (k === len || (f.ahead === a && a.eof && !a.next && at + k >= a.off + a.bytes.length)) { if (pos < 0) f.pos += k; return k; }
    }
    // One Tread carries at most msize - IOHDR bytes: keep reading until len or EOF, as v9fs does, since
    // callers take a short read from a regular file as its end (fs.promises.readFile does).
    while (k < len) {
      const want = Math.min(len - k, this.msize - IOHDR);
      const d = this.rpc(new Enc(T.READ).u32(f.fid).u64(at + k).u32(want).done());
      const n = d.u32();
      buf.set(d.bytes(n), off + k);
      k += n;
      if (n < want) break;
    }
    if (pos < 0) f.pos += k;
    return k;
  }
  // As node's readFileSync: the size its stat gave (no read after it: a round trip per module), or up to the end
  // of a file whose size it does not know (0) or that is shorter now.
  readAll(fd) {
    const f = this.fd(fd);
    const size = (this.aheadStat(f) ?? this.getattr(f.fid)).size;
    return this.readOn(fd, new Uint8Array(size || 4096), 0, size);
  }
  readOn(fd, buf, n, size) {
    while (!size || n < size) {
      if (n === buf.length) { const nb = new Uint8Array(buf.length * 2); nb.set(buf); buf = nb; }
      const k = this.read(fd, buf, n, buf.length - n, -1);
      if (!k) break;
      n += k;
    }
    return buf.subarray(0, n);
  }
  // An fd's offset and a new one, what opens its file again (its path, its access and O_APPEND): a child's stdio of one
  // of the process's files (worker.js).
  tell(fd) { const f = this.fd(fd); if (f.atEnd) { f.pos = this.getattr(f.fid).size; f.atEnd = false; } return f.pos; }
  seek(fd, pos) { const f = this.fd(fd); f.pos = pos; f.atEnd = false; }
  reopen(fd) { const f = this.fd(fd); return { path: f.path, flags: f.acc | (f.append ? O.APPEND : 0) }; }
  pathOf(fd) { return this.fds.get(fd)?.path ?? null; }
  write(fd, buf, off, len, pos) {
    const f = this.fd(fd);
    // An append the server places: sent behind like an asynchronous write, its failure at close or fsync (npm's
    // debug log, a writeSync per line, waited each time for everything sent before it).
    if (f.append && this.serverAppend && this.post) return this.writeBehind(fd, buf, off, len, pos);
    if (this.gen) this.touched(f.path);
    this.inoChanged(f.ino);
    const placed = f.append && this.serverAppend;
    let at = placed ? 0 : f.append ? this.getattr(f.fid).size : pos < 0 ? f.pos : pos, done = 0;
    const src = buf instanceof Uint8Array ? buf : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    // A file this fd made or truncated (a checkout's, an extract's): the last chunk's Tgetattr goes with it, for the
    // fstat that comes next (git's of each file it checks out, a round trip of its own: wroteStat).
    const stat = f.made && this.post && this.gen && !placed;
    while (done < len) {
      const chunk = src.subarray(off + done, off + Math.min(len, done + this.msize - IOHDR));
      const msg = new Enc(T.WRITE).u32(f.fid).u64(at + done).u32(chunk.length).raw(chunk).done();
      let k;
      if (stat && done + chunk.length >= len) {
        let w, a;
        this.post(msg, (r) => { w = r; });
        this.post(new Enc(T.GETATTR).u32(f.fid).u64(0x3fff).done(), (r) => { a = r; });
        this.drain();
        const e = this.lerror(w);
        if (e) throw e;
        k = new Dec(w).u32();
        f.wst = !this.lerror(a) && k === chunk.length ? { st: this.attrs(new Dec(a)), g: this.seenGen, m: this.inoMut.get(f.ino) ?? 0, am: this.attrMut } : null;
      } else k = this.rpc(msg).u32();
      done += k;
      if (k < chunk.length) break;
    }
    if (placed) f.atEnd = true;
    else if (pos < 0 || f.append) f.pos = at + done;
    return done;
  }
  /**
   * write() for an asynchronous fs.write (impl-fs.js): with a posting transport the Twrite is sent and the
   * write counts as done; a failure is kept and reported by close() or fsync(), as with a kernel's page
   * cache. The data is copied into the message, so the caller may reuse its buffer.
   */
  writeBehind(fd, buf, off, len, pos) {
    const f = this.fd(fd);
    if (!this.post || (f.append && !this.serverAppend)) return this.write(fd, buf, off, len, pos);
    if (f.err) throw f.err;
    if (this.gen) this.touched(f.path);
    this.inoChanged(f.ino);
    const at = pos < 0 ? f.pos : pos;
    const src = buf instanceof Uint8Array ? buf : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    for (let done = 0; done < len;) {
      const chunk = src.subarray(off + done, off + Math.min(len, done + this.msize - IOHDR));
      f.pending = (f.pending ?? 0) + 1;
      this.post(new Enc(T.WRITE).u32(f.fid).u64(at + done).u32(chunk.length).raw(chunk).done(), (r) => {
        f.pending--;
        const e = this.lerror(r);
        if (e) f.err ??= e;
        else if (new Dec(r).u32() < chunk.length) f.err ??= this.err(28); // ENOSPC
      });
      done += chunk.length;
    }
    if (f.append) f.atEnd = true;
    else if (pos < 0) f.pos = at + len;
    return len;
  }
  /**
   * readdir() in one round trip: Twalk from the deepest cached directory, Tlopen, a first Treaddir; a short
   * reply is the whole listing (the server stops only when the next entry would not fit), else the rest is read on.
   * A walk that does not end at the path (missing, a symlink) or a failure: the one-phase readdir, with its errors;
   * plain (listingOf): null then.
   */
  readdirBegin(path, plain = false) {
    if (!this.post || !this.gen) return () => (plain ? null : this.readdirOne(path));
    this.fresh();
    const names = this.namesOf(path);
    let from = this.root, base = 0;
    for (let k = names.length; k > 0; k--) { const d = this.dirs.get(names.slice(0, k).join("/")); if (d) { from = d.fid; base = k; break; } }
    const rest = names.slice(base);
    if (rest.length > MAX_WALK) return () => (plain ? null : this.readdirOne(path));
    const fid = this.fid(), count = this.msize - IOHDR, e = new Enc(T.WALK).u32(from).u32(fid).u16(rest.length);
    for (const n of rest) e.str(n);
    let walk, lopen, rd, dwalk;
    this.post(e.done(), (r) => { walk = r; });
    this.post(new Enc(T.LOPEN).u32(fid).u32(O.DIRECTORY).done(), (r) => { lopen = r; });
    this.post(new Enc(T.READDIR).u32(fid).u64(0).u32(count).done(), (r) => { rd = r; });
    // The program's listing: the directory's own fid too, for the cache (its entries' stats walk from it).
    const key = names.join("/"), g = this.seenGen, dfid = !plain && key && !this.dirs.has(key) ? this.fid() : null;
    if (dfid !== null) { const e2 = new Enc(T.WALK).u32(from).u32(dfid).u16(rest.length); for (const n of rest) e2.str(n); this.post(e2.done(), (r) => { dwalk = r; }); }
    return () => {
      const qids = [];
      if (!this.lerror(walk)) { const w = new Dec(walk), k = w.u16(); for (let j = 0; j < k; j++) qids.push(w.qid()); }
      const walked = !this.lerror(walk) && qids.length === rest.length;
      const fresh = this.seenGen === g && Atomics.load(this.gen, 0) === g;
      if (dfid !== null) {
        const ok = walked && !this.lerror(dwalk) && new Dec(dwalk).u16() === rest.length;
        if (ok && fresh && qids.every((q) => q.type & QTDIR) && !this.dirs.has(key)) this.cacheDir(key, dfid, qids[qids.length - 1]);
        else if (ok) this.clunk(dfid); else this.freeFids.push(dfid);
      }
      if (!walked || qids.some((q) => q.type & QTSYMLINK) || this.lerror(lopen) || this.lerror(rd)) {
        if (walked) this.clunk(fid); else this.freeFids.push(fid);
        if (plain) return null;
        this.cstats.pipeFallback = (this.cstats.pipeFallback ?? 0) + 1;
        return this.readdirOne(path);
      }
      try {
        const out = [];
        let d = new Dec(rd), offset = 0;
        for (;;) {
          const n = d.u32(), end = d.n + n;
          while (d.n < end) { d.qid(); offset = d.u64(); const type = d.u8(); const name = d.str(); if (name !== "." && name !== "..") out.push([name, DT[type] ?? "unknown"]); }
          if (n === 0 || n < count - 300) break; // NAME_MAX + an entry's fixed part: the next one would have fit
          d = this.rpc(new Enc(T.READDIR).u32(fid).u64(offset).u32(count).done());
        }
        this.cstats.pipelined = (this.cstats.pipelined ?? 0) + 1;
        if (!plain && fresh && this.seenGen === g) { this.listings.set(key, { names: out.map((x) => x[0]), types: out.map((x) => x[1]), index: null, last: undefined, next: 0, batch: PREFETCH_FIRST }); this.noteKey(key); }
        return out;
      } finally { this.clunk(fid); }
    };
  }
  /** rename() in one round trip when both parents are cached directories. */
  renameBegin(from, to) {
    if (!this.post || !this.gen) return () => this.rename(from, to);
    this.fresh();
    const fn = this.namesOf(from), tn = this.namesOf(to);
    if (!fn.length || !tn.length) return () => this.rename(from, to);
    // A directory or symlink may move: drop every stat (aliases through symlinks) and the fids below both.
    this.attrMut++; this.touched(from, true); this.touched(to, true); this.stats.clear();
    const dir = (names) => (names.length === 1 ? this.root : this.dirs.get(names.slice(0, -1).join("/"))?.fid);
    const ofid = dir(fn), nfid = dir(tn);
    if (ofid === undefined || nfid === undefined) return () => this.rename(from, to);
    let r;
    this.post(new Enc(T.RENAMEAT).u32(ofid).str(fn[fn.length - 1]).u32(nfid).str(tn[tn.length - 1]).done(), (x) => { r = x; });
    this.named(tn.join("/"));
    return () => {
      const e = this.lerror(r);
      if (e) throw e;
      this.unnamed(fn.join("/"), true); this.unnamed(tn.join("/"), true); this.named(tn.join("/"));
      this.cstats.pipelined = (this.cstats.pipelined ?? 0) + 1;
    };
  }
  /** A directory's entries: in one round trip where readdirBegin can (WASI's fd_readdir), else readdirOne. */
  readdir(path) { if (!this.post || !this.gen) return this.readdirOne(path); const fin = this.readdirBegin(path); this.drain?.(); return fin(); }
  readdirOne(path) {
    return this.withFid(path, true, (fid, r) => {
      if (!(r.qid.type & QTDIR)) throw this.err(20);
      this.rpc(new Enc(T.LOPEN).u32(fid).u32(O.DIRECTORY).done());
      const out = [];
      for (let offset = 0; ;) {
        const d = this.rpc(new Enc(T.READDIR).u32(fid).u64(offset).u32(this.msize - IOHDR).done());
        const end = d.n + 4 + d.u32();
        if (end === d.n) break;
        while (d.n < end) { d.qid(); offset = d.u64(); const type = d.u8(); const name = d.str(); if (name !== "." && name !== "..") out.push([name, DT[type] ?? "unknown"]); }
      }
      return out;
    });
  }
  mkdir(path, mode = 0o777) {
    if (!this.namesOf(path).length) throw this.err(17); // the mount root exists
    // mkdir -p (libuv's order: the full path first) mostly finds directories that exist.
    if (this.gen) { this.fresh(); const k = this.keyOf(path); if (this.dirs.has(k) || this.stats.get(k + "\0" + 0)?.st || this.stats.get(k + "\0" + 1)?.st?.isDir) { this.cstats.statHits++; throw this.err(17); } }
    this.touched(path);
    const { gid, umask } = this.creds();
    this.withParent(path, (dfid, name, p) => {
      this.rpc(new Enc(T.MKDIR).u32(dfid).str(name).u32(mode & ~umask & 0o7777).u32(gid).done());
      this.madeDir([...p.dirNames, name].join("/"));
      // What is made next usually goes into it (tar, mkdir -p): its fid for the cache, without waiting.
      if (p.cached) this.cacheMade(dfid, [...p.dirNames, name].join("/"), name);
    });
  }
  /**
   * A directory this client just made: a Twalk to it is sent behind (its reply is taken at the next drain) for a
   * fid in the directory cache. Not cached when anyone else changed the tree meanwhile (gen), or the name is not a
   * directory then.
   */
  cacheMade(dfid, key, name) {
    if (!this.post || !this.gen || this.dirs.has(key)) return;
    const nfid = this.fid(), g = this.seenGen;
    this.post(new Enc(T.WALK).u32(dfid).u32(nfid).u16(1).str(name).done(), (r) => {
      if (this.lerror(r)) { this.freeFids.push(nfid); return; }
      const d = new Dec(r), qid = d.u16() === 1 ? d.qid() : null;
      if (qid && qid.type & QTDIR && this.seenGen === g && Atomics.load(this.gen, 0) === g && !this.dirs.has(key)) this.cacheDir(key, nfid, qid);
      else this.clunk(nfid);
    });
  }
  /**
   * mkdir -p in one round trip: from the deepest cached
   * directory, a Tmkdir and a Twalk to it for each name after it, sent together (an EEXIST is fine, the walk goes on);
   * the walked directories are cached. Returns the first directory made (or undefined), as node's mkdir({ recursive }).
   * A walk that does not reach a directory (a symlink, a file, an error) stops the chain there without effect: slow(path),
   * the component-by-component mkdir -p, does the rest with its errors.
   */
  mkdirpBegin(path, mode = 0o777, slow) {
    if (!this.post || !this.gen) return () => slow(path);
    const names = this.namesOf(path);
    if (!names.length) return () => undefined;
    this.fresh();
    let from = this.root, base = 0;
    for (let k = names.length; k > 0; k--) { const d = this.dirs.get(names.slice(0, k).join("/")); if (d) { from = d.fid; base = k; break; } }
    if (base === names.length) { this.cstats.dirHits++; return () => undefined; }
    const rest = names.slice(base);
    if (rest.length > MAX_WALK) return () => slow(path);
    const { gid, umask } = this.creds(), g = this.seenGen, levels = [];
    let dfid = from;
    for (let i = 0; i < rest.length; i++) {
      const key = names.slice(0, base + i + 1).join("/"), fid = this.fid(), lv = { key, fid, made: null, walk: null };
      this.touched(this.prefix + "/" + key);
      this.named(key);
      this.makingDir(key);
      this.post(new Enc(T.MKDIR).u32(dfid).str(rest[i]).u32(mode & ~umask & 0o7777).u32(gid).done(), (r) => { lv.made = r; });
      this.post(new Enc(T.WALK).u32(dfid).u32(fid).u16(1).str(rest[i]).done(), (r) => { lv.walk = r; });
      levels.push(lv);
      dfid = fid;
    }
    return () => {
      const fresh = this.seenGen === g && Atomics.load(this.gen, 0) === g;
      let first, stop = -1;
      levels.forEach((lv, i) => {
        if (stop >= 0) { this.freeFids.push(lv.fid); return; } // its walk started from a fid that was not made
        const walked = !this.lerror(lv.walk) && new Dec(lv.walk).u16() === 1;
        if (!walked) { this.freeFids.push(lv.fid); stop = i; return; }
        const d = new Dec(lv.walk); d.u16(); const qid = d.qid();
        if (!(qid.type & QTDIR)) { this.clunk(lv.fid); stop = i; return; }
        // Its listing only while nobody else changed the tree since the call began.
        if (!this.lerror(lv.made)) { first ??= this.prefix + "/" + lv.key; if (fresh) this.madeDir(lv.key); }
        if (fresh && !this.dirs.has(lv.key)) this.cacheDir(lv.key, lv.fid, qid); else this.clunk(lv.fid);
      });
      if (stop < 0) { for (const lv of levels) this.makingDone(lv.key); this.cstats.pipelined = (this.cstats.pipelined ?? 0) + 1; return first; }
      this.cstats.pipeFallback = (this.cstats.pipeFallback ?? 0) + 1;
      try { const rest2 = slow(path); return first ?? rest2; } finally { for (const lv of levels) this.makingDone(lv.key); }
    };
  }
  /**
   * mkdir() in one round trip (for a batch of asynchronous calls): Tmkdir in the parent's cached fid, or in a
   * fid walked to it from the deepest cached directory in the same round trip (then cached), and a Twalk to the new
   * directory for the cache. A walk to the parent that does not get there (a missing name, a symlink on the way)
   * makes the Tmkdir fail without effect: the component-by-component path then runs, with its errors.
   */
  mkdirBegin(path, mode = 0o777) {
    if (!this.post || !this.gen) return () => this.mkdir(path, mode);
    const names = this.namesOf(path);
    if (!names.length) return () => { throw this.err(17); };
    this.fresh();
    const key = names.join("/");
    if (this.dirs.has(key) || this.stats.get(key + "\0" + 0)?.st || this.stats.get(key + "\0" + 1)?.st?.isDir) { this.cstats.statHits++; return () => { throw this.err(17); }; }
    const name = names[names.length - 1], dirNames = names.slice(0, -1), pkey = dirNames.join("/");
    let dfid = dirNames.length ? this.dirs.get(pkey)?.fid : this.root, pfid, rest, pwalk, made, walk;
    if (dfid !== undefined && dirNames.length) { const hit = this.dirs.get(pkey); this.dirs.delete(pkey); this.dirs.set(pkey, hit); this.cstats.dirHits++; }
    if (dfid === undefined) {
      let from = this.root, base = 0;
      for (let k = dirNames.length - 1; k > 0; k--) { const d = this.dirs.get(dirNames.slice(0, k).join("/")); if (d) { from = d.fid; base = k; break; } }
      rest = dirNames.slice(base);
      if (rest.length > MAX_WALK) return () => this.mkdir(path, mode);
      pfid = dfid = this.fid();
      const e = new Enc(T.WALK).u32(from).u32(pfid).u16(rest.length);
      for (const n of rest) e.str(n);
      this.post(e.done(), (r) => { pwalk = r; });
    }
    this.touched(path);
    this.named(key);
    this.makingDir(key);
    const { gid, umask } = this.creds(), nfid = this.fid(), g = this.seenGen;
    this.post(new Enc(T.MKDIR).u32(dfid).str(name).u32(mode & ~umask & 0o7777).u32(gid).done(), (r) => { made = r; });
    this.post(new Enc(T.WALK).u32(dfid).u32(nfid).u16(1).str(name).done(), (r) => { walk = r; });
    return () => {
      const walked = !this.lerror(walk) && new Dec(walk).u16() === 1;
      const fresh = this.seenGen === g && Atomics.load(this.gen, 0) === g;
      if (!this.keepParent(pwalk, pfid, pkey, rest?.length ?? 0, g)) {
        // Not at the parent: nothing was made. As the one-phase call, with its errors.
        if (walked) this.clunk(nfid); else this.freeFids.push(nfid);
        this.cstats.pipeFallback = (this.cstats.pipeFallback ?? 0) + 1;
        try { return this.mkdir(path, mode); } finally { this.makingDone(key); }
      }
      const e = this.lerror(made);
      if (!e && fresh) this.madeDir(key);
      this.makingDone(key);
      let qid = null;
      if (walked) { const d = new Dec(walk); d.u16(); qid = d.qid(); }
      // Made, or there already (EEXIST): a directory is cached either way (what comes next goes into it).
      if (qid && qid.type & QTDIR && fresh && !this.dirs.has(key)) this.cacheDir(key, nfid, qid);
      else if (walked) this.clunk(nfid); else this.freeFids.push(nfid);
      this.cstats.pipelined = (this.cstats.pipelined ?? 0) + 1;
      if (e) throw e;
    };
  }
  /** A special file: a socket (S_IFSOCK) or a FIFO; mode's permission bits under the umask. */
  mknod(path, mode, rdev = 0) {
    if (!this.namesOf(path).length) throw this.err(17);
    this.touched(path);
    const { gid, umask } = this.creds();
    this.withParent(path, (dfid, name, p) => {
      this.rpc(new Enc(T.MKNOD).u32(dfid).str(name).u32((mode & S_IFMT) | (mode & ~umask & 0o7777)).u32((rdev >>> 8) & 0xfff).u32(rdev & 0xff).u32(gid).done());
      this.named([...p.dirNames, name].join("/"));
    });
  }
  rmdir(path) { this.attrMut++; this.touched(path, true); this.withParent(path, (dfid, name, p) => { this.rpc(new Enc(T.UNLINKAT).u32(dfid).str(name).u32(0x200).done()); this.unnamed([...p.dirNames, name].join("/"), true); }); }
  unlink(path) { this.attrMut++; this.touched(path); this.withParent(path, (dfid, name, p) => { this.rpc(new Enc(T.UNLINKAT).u32(dfid).str(name).u32(0).done()); this.unnamed([...p.dirNames, name].join("/")); }); }
  rename(from, to) {
    // A directory or symlink may move: drop every stat (aliases through symlinks) and the fids below both.
    this.attrMut++;
    if (this.gen) { this.touched(from, true); this.touched(to, true); this.stats.clear(); }
    this.withParent(from, (ofid, oname, op) => this.withParent(to, (nfid, nname, np) => {
      this.rpc(new Enc(T.RENAMEAT).u32(ofid).str(oname).u32(nfid).str(nname).done());
      const ok = [...op.dirNames, oname].join("/"), nk = [...np.dirNames, nname].join("/");
      this.unnamed(ok, true); this.unnamed(nk, true); this.named(nk);
    }));
  }
  /**
   * readlink, from the caches where they know (@pnpm/wasm's WASI, @tybys/wasm-util's, readlinks each path a
   * path_open follows, 1440 in a pnpm install, nearly all EINVAL or ENOENT, three round trips each): the directory
   * listing's kind or the lstat's says it is no symlink (EINVAL) or not there (ENOENT); a symlink's target, once read, is
   * kept with its lstat (dropped with it). Else an lstat (one round trip, kept as stat's) and, for a symlink, its
   * Treadlink with its walk (readlinkPipelined).
   */
  readlink(path) {
    const key = this.gen && this.post ? this.keyOf(path) : null;
    if (key) {
      const kind = this.entryType(path);
      if (kind === null || kind === "file" || kind === "dir") { this.cstats.links = (this.cstats.links ?? 0) + 1; throw this.err(kind === null ? 2 : 22); }
      const st = this.stat(path, false), e = this.stats.get(key + "\0" + 0);
      if ((st.mode & S_IFMT) !== S_IFLNK) throw this.err(22);
      if (e?.st === st && e.target !== undefined) { this.cstats.links = (this.cstats.links ?? 0) + 1; return e.target; }
      const target = this.readlinkPipelined(key) ?? this.readlinkNames(this.resolve(path, false, false).names);
      if (e?.st === st && this.stats.get(key + "\0" + 0) === e) e.target = target;
      return target;
    }
    const r = this.resolve(path, false, false);
    return this.readlinkNames(r.names);
  }
  /** A symlink's target in one round trip (Twalk from the deepest cached directory, Treadlink), or null: a symlink before it. */
  readlinkPipelined(key) {
    const names = key.split("/");
    let from = this.root, base = 0;
    for (let k = names.length - 1; k > 0; k--) { const d = this.dirs.get(names.slice(0, k).join("/")); if (d) { from = d.fid; base = k; break; } }
    const rest = names.slice(base);
    if (rest.length > MAX_WALK) return null;
    const fid = this.fid(), e = new Enc(T.WALK).u32(from).u32(fid).u16(rest.length);
    for (const n of rest) e.str(n);
    let walk, link;
    this.post(e.done(), (r) => { walk = r; });
    this.post(new Enc(T.READLINK).u32(fid).done(), (r) => { link = r; });
    this.drain();
    const qids = [];
    if (!this.lerror(walk)) { const w = new Dec(walk), k = w.u16(); for (let j = 0; j < k; j++) qids.push(w.qid()); }
    if (qids.length < rest.length) { this.freeFids.push(fid); return null; }
    this.clunk(fid);
    if (qids.slice(0, -1).some((q) => q.type & QTSYMLINK)) return null;
    const err = this.lerror(link);
    if (err) throw err;
    return new Dec(link).str();
  }
  symlink(target, path) { this.touched(path); const { gid } = this.creds(); this.withParent(path, (dfid, name, p) => { this.rpc(new Enc(T.SYMLINK).u32(dfid).str(name).str(target).u32(gid).done()); this.named([...p.dirNames, name].join("/")); }); }
  link(from, to) { this.attrMut++; this.touched(from); this.touched(to); this.withFid(from, false, (fid) => this.withParent(to, (dfid, name, p) => { this.rpc(new Enc(T.LINK).u32(dfid).u32(fid).str(name).done()); this.named([...p.dirNames, name].join("/")); })); }
  realpath(path) { const r = this.resolve(path, true, false); return this.prefix + "/" + r.names.join("/") || "/"; }
  chmod(path, mode) { this.attrChanged(path); this.withFid(path, true, (fid) => this.setattr(fid, 0x1, { mode })); }
  fchmod(fd, mode) { this.inoChanged(this.fd(fd).ino); this.touched(this.fd(fd).path); this.setattr(this.fd(fd).fid, 0x1, { mode }); }
  chown(path, uid, gid, follow) { this.attrChanged(path); this.withFid(path, follow, (fid) => this.setattr(fid, (uid !== -1 ? 0x2 : 0) | (gid !== -1 ? 0x4 : 0), { uid, gid })); }
  fchown(fd, uid, gid) { this.inoChanged(this.fd(fd).ino); this.touched(this.fd(fd).path); this.setattr(this.fd(fd).fid, (uid !== -1 ? 0x2 : 0) | (gid !== -1 ? 0x4 : 0), { uid, gid }); }
  utimes(path, atime, mtime, follow) { this.attrChanged(path); this.withFid(path, follow, (fid) => this.setattr(fid, 0x10 | 0x20 | 0x80 | 0x100, { atime, mtime })); }
  futimes(fd, atime, mtime) { this.inoChanged(this.fd(fd).ino); this.touched(this.fd(fd).path); this.setattr(this.fd(fd).fid, 0x10 | 0x20 | 0x80 | 0x100, { atime, mtime }); }
  ftruncate(fd, size) { const f = this.fd(fd); this.touched(f.path); this.inoChanged(f.ino); this.setattr(f.fid, 0x8, { size }); }
  // chmod/chown/utimes through a path: through a symlink they change its target, whose own path is
  // not known here, so a cached symlink drops all stats.
  attrChanged(path) {
    this.attrMut++;
    if (!this.gen) return;
    const k = this.keyOf(path);
    if (this.stats.get(k + "\0" + 0)?.st && (this.stats.get(k + "\0" + 0).st.mode & S_IFMT) === S_IFLNK) this.stats.clear();
    this.touched(path);
  }
  fsync(fd) { const f = this.fd(fd); this.rpc(new Enc(T.FSYNC).u32(f.fid).u32(0).done()); if (f.err) throw f.err; }
  /**
   * syncfs(2) of this mount: the server makes its whole store durable, as for the guest's sync (a Tfsync on the root
   * with FSYNC_SYNCFS in its datasync word: docs/design/workspace-fs.md). The writes posted before it go first (the
   * server answers in order). A server that does not know the bit fsyncs the root directory.
   */
  syncfs() { this.rpc(new Enc(T.FSYNC).u32(this.root).u32(FSYNC_SYNCFS).done()); }
  copyFile(from, to, mode) {
    const src = this.open(from, 0);
    try {
      const st = this.fstat(src);
      if (mode & COPYFILE_FICLONE_FORCE) {
        // libuv opens the destination without truncating it: one that is the source itself (without COPYFILE_EXCL)
        // is a copy done, before the clone is tried.
        const dst = this.open(to, 1 | O.CREAT | (mode & 1 ? O.EXCL : 0), st.mode & 0o7777);
        if (!(mode & 1) && this.fstat(dst).ino === st.ino) return this.close(dst);
        noClone(this, dst, to, { code: "ENOTSUP", errno: -95 });
      }
      const data = this.readAll(src);
      const dst = this.open(to, 1 | O.CREAT | O.TRUNC | (mode & 1 ? O.EXCL : 0), st.mode & 0o7777);
      try { this.write(dst, data, 0, data.length, 0); } finally { this.close(dst); }
    } finally { this.close(src); }
  }
}

const COPYFILE_FICLONE_FORCE = 4;
/**
 * copyFile with COPYFILE_FICLONE_FORCE: no reflinks here, as on ext4 (its FICLONE is ENOTSUP; across file systems
 * EXDEV), and as libuv does then, the destination it opened goes. COPYFILE_FICLONE copies.
 */
function noClone(vfs, fd, path, err) {
  vfs.close(fd);
  try { vfs.unlink(path); } catch {}
  throw err;
}

// Repeated slashes and "." components are nothing to Linux, nor is ".." at the root: //workspace/x (fileURLToPath of
// file:////workspace/x, which react-router's vite plugin imports) or /./workspace/x is /workspace/x. A path
// with any is cleaned before its mount is chosen (an interior ".." is left to the mount: a symlink before it counts).
const UNCLEAN = /\/\/|\/\.(?:\/|$)|^\/\.\.(?:\/|$)/;
const clean = (p) => {
  if (!UNCLEAN.test(p)) return p;
  const out = [];
  for (const c of p.split("/")) if (c && c !== "." && (c !== ".." || out.length)) out.push(c);
  return "/" + out.join("/") + (out.length && /\/\.$/.test(p) ? "/." : out.length && /\/$/.test(p) ? "/" : "");
};
// A path that ends with a slash names a directory: its last component must be one, a symlink to one
// followed ("x/"), or the path is that directory itself ("x/."): { base, dot }, else null (the mount's root, or none).
const trail = (p) => {
  const dot = p.length > 2 && p.endsWith("/."), slash = !dot && p.length > 1 && p.endsWith("/");
  return dot || slash ? { base: p.slice(0, dot ? -2 : -1) || "/", dot } : null;
};
const fail = (code, errno) => { throw { code, errno: -errno }; };

/**
 * The mount table: longest prefix wins; fds are global; a P9Escape restarts the operation on the
 * escaped path; rename/link across mounts are EXDEV, copyFile across mounts is read+write.
 */
export class MountVfs {
  /** stdio: the vfs that owns fds 0-2 (the process's inherited stdio). */
  constructor(mounts, stdio) { this.mounts = [...mounts].sort((a, b) => b.prefix.length - a.prefix.length); this.fds = new Map(); this.nextFd = 100; this.fifo = null; this.fifoNoWait = false; if (stdio) for (let i = 0; i < 3; i++) this.fds.set(i, { v: stdio, inner: i }); }
  /**
   * The fd of v's open inner: a FIFO's (fifo.js, with this.fifo: the pod's FIFOs) is an end of its pipe, the mount's
   * open of the node let go.
   */
  fdOf(v, inner, flags, path) {
    const st = this.fifo && v.fifoStat?.(inner);
    if (st) {
      let end;
      try { end = this.fifo.open((v.prefix || "/") + ":" + st.ino, st, flags, !this.fifoNoWait, path); } finally { v.close(inner); }
      v = this.fifo;
      inner = end;
    }
    const fd = this.nextFd++;
    this.fds.set(fd, { v, inner });
    return fd;
  }
  /** open() whose wait for a FIFO's other end does not hold the thread: a promise of the fd. */
  async openAsync(p, flags, mode) {
    this.fifoNoWait = true;
    let fd;
    try { fd = this.open(p, flags, mode); } finally { this.fifoNoWait = false; }
    const f = this.fds.get(fd), w = f.v === this.fifo ? this.fifo.whenOpen(f.inner) : null;
    if (w) { try { await w; } catch (e) { this.close(fd); throw e; } }
    return fd;
  }
  /** For a FIFO's end: a promise of fd readable (whenReadable), of room (whenWritable); null: now, or no FIFO's. */
  whenReadable(fd) { const f = this.fds.get(fd); return f && f.v === this.fifo ? this.fifo.whenReadable(f.inner) : null; }
  whenWritable(fd) { const f = this.fds.get(fd); return f && f.v === this.fifo ? this.fifo.whenWritable(f.inner) : null; }
  find(path) {
    for (let i = 0; i < this.mounts.length; i++) { const m = this.mounts[i]; if (m.prefix === "/" || path === m.prefix || path.startsWith(m.prefix + "/")) return m; }
    throw { code: "ENOENT", errno: -2 };
  }
  on(path, f) { path = clean(path); for (let i = 0; i < 40; i++) { try { return f(this.find(path).vfs, path); } catch (e) { if (!(e instanceof P9Escape)) throw e; path = clean(e.path); } } throw { code: "ELOOP", errno: -40 }; }
  fd(fd) { const f = this.fds.get(fd); if (!f) throw { code: "EBADF", errno: -9 }; return f; }
  stat(p, follow, list) { const t = trail(clean(p)); return t ? this.dirOf(t) : this.on(p, (v, p) => v.stat(p, follow, list)); }
  // ---- a path with a trailing slash (trail): what Linux does with each call, the checks here, the call on the
  // base path then ----
  /** The directory t names (its base followed): its stat; ENOTDIR for anything else, the stat's ENOENT for nothing. */
  dirOf(t) { const st = this.stat(t.base, true); if (!st.isDir) fail("ENOTDIR", 20); return st; }
  /** The lstat of p, or null for nothing there (ENOENT; another error is thrown). */
  lstatOf(p) { try { return this.stat(p, false); } catch (e) { if (e?.code === "ENOENT") return null; throw e; } }
  /** An open of t: with O_CREAT EISDIR (its parent there), else its directory, for reading only. */
  openTrail(t, flags, mode, open) {
    if (flags & O.CREAT) {
      if (t.dot) this.dirOf(t);
      else { const i = t.base.lastIndexOf("/"); if (i > 0) this.dirOf({ base: t.base.slice(0, i) }); }
      fail("EISDIR", 21);
    }
    this.dirOf(t);
    if ((flags & O.ACCMODE) !== O.RDONLY) fail("EISDIR", 21);
    return open(t.base, flags & ~O.NOFOLLOW, mode);
  }
  /**
   * P9Vfs.begin across the mounts: a P9Escape (at begin or at finish) restarts the call one-phase. (Its arguments, three
   * at most, as P9Vfs.begin's, and one closure for the finish: a rest array and four closures per call were most of
   * what an fs call allocated here.)
   */
  begin(op, a0, a1, a2) {
    if (op === "stat" || op === "open" || op === "mkdir" || op === "mkdirp" || op === "readdir") a0 = clean(a0);
    else if (op === "rename") { a0 = clean(a0); a1 = clean(a1); }
    // (a trailing slash: one-phase, its checks first)
    if ((op === "stat" || op === "open" || op === "mkdir" || op === "readdir" || op === "rename") && (trail(a0) || (op === "rename" && trail(a1)))) return () => this.once(op, a0, a1, a2);
    if (op === "stat" || op === "open" || op === "mkdir" || op === "mkdirp" || op === "readdir") {
      let fin;
      try { fin = this.beginAt(this.find(a0).vfs, op, a0, a1, a2); } catch (e) { if (!(e instanceof P9Escape)) throw e; const p = e.path; return () => this.once(op, p, a1, a2); }
      return () => { try { return fin(); } catch (e) { if (e instanceof P9Escape) return this.once(op, e.path, a1, a2); throw e; } };
    }
    if (op === "rename") {
      const va = this.find(a0).vfs;
      if (va !== this.find(a1).vfs || !va.begin) return () => this.rename(a0, a1);
      return va.begin("rename", a0, a1);
    }
    if (op === "close" || op === "fstat") {
      const f = this.fd(a0);
      if (op === "close") { this.fds.delete(a0); if (f.refs > 1) { f.refs--; return () => {}; } f.unlock?.(); }
      return f.v.begin ? f.v.begin(op, f.inner) : () => f.v[op](f.inner);
    }
    const a = Array.prototype.slice.call(arguments, 1);
    return () => this[op](...a);
  }
  /** begin's stat, open, mkdir, mkdirp or readdir on the mount v: its finish. */
  beginAt(v, op, p, a1, a2) {
    if (op === "stat") return v.begin ? v.begin("stat", p, a1) : () => v.stat(p, a1);
    if (op === "open") {
      const fin = v.begin ? v.begin("open", p, a1, a2) : () => v.open(p, a1, a2);
      return () => this.fdOf(v, fin(), a1, p);
    }
    if (op === "mkdir") return v.begin ? v.begin("mkdir", p, a1) : () => v.mkdir(p, a1);
    if (op === "mkdirp") return v.begin ? v.begin("mkdirp", p, a1, a2) : () => a2(p);
    const fin = v.begin ? v.begin("readdir", p) : () => v.readdir(p);
    return () => this.withMounts(p, fin());
  }
  /** begin's op in one phase (a trailing slash, an escape): stat, open, mkdir, mkdirp (its slow one), readdir, rename. */
  once(op, p, a1, a2) {
    if (op === "stat") return this.stat(p, a1);
    if (op === "open") return this.open(p, a1, a2);
    if (op === "mkdir") return this.mkdir(p, a1);
    if (op === "mkdirp") return a2(p);
    if (op === "readdir") return this.readdir(p);
    return this.rename(p, a1);
  }
  drain() { for (const m of this.mounts) m.vfs.drain?.(); }
  /** cb once every mount's posted requests have their replies (P9Vfs.whenDrained); mounts without posting have none. */
  whenDrained(cb) {
    let n = 1;
    const one = () => { if (--n === 0) cb(); };
    for (const m of this.mounts) if (m.vfs.whenDrained) { n++; m.vfs.whenDrained(one); }
    one();
  }
  knownDir(p) { p = clean(p); try { return !!this.find(p).vfs.knownDir?.(p); } catch { return false; } }
  access(p, m) { const t = trail(clean(p)); if (t) { this.dirOf(t); p = t.base; } return this.on(p, (v, p) => v.access(p, m)); }
  open(p, flags, mode) {
    const t = trail(clean(p));
    if (t) return this.openTrail(t, flags, mode, (b, f, m) => this.open(b, f, m));
    return this.on(p, (v, p) => this.fdOf(v, v.open(p, flags, mode), flags, p));
  }
  /** open() for reading with a read-ahead where the mount has one (P9Vfs.openAhead). */
  openAhead(p, flags) {
    const t = trail(clean(p));
    if (t) return this.openTrail(t, flags, 0o666, (b, f) => this.openAhead(b, f));
    return this.on(p, (v, p) => this.fdOf(v, v.openAhead ? v.openAhead(p, flags) : v.open(p, flags, 0o666), flags, p));
  }
  /** What p is, where its mount knows (P9Vfs.entryType): "file", "dir", null (nothing), else undefined. */
  entryType(p) {
    const t = trail(clean(p));
    // (not there: null; ENOTDIR and the rest: not known, node's fs says)
    if (t) { try { this.dirOf(t); return "dir"; } catch (e) { return e?.code === "ENOENT" ? null : undefined; } }
    return this.on(p, (v, p) => v.entryType?.(p));
  }
  /** A file's bytes in one call where its mount can (P9Vfs.readFile), else null: open and readAll then. */
  readFile(p) { const t = trail(clean(p)); if (t) { this.dirOf(t); fail("EISDIR", 21); } return this.on(p, (v, p) => (v.readFile && v.post && v.gen ? v.readFile(p) : null)); }
  // (f.unlock: its flock's release, impl-flock.js, when the last fd of the open file closes)
  close(fd) { const f = this.fd(fd); this.fds.delete(fd); if (f.refs > 1) f.refs--; else { f.unlock?.(); f.v.close(f.inner); } }
  /** dup(2): fd's open file at another fd (to: dup2's, replacing what is there), its offset the same; it closes with the last of them. */
  dup(fd, to = this.nextFd++) { const f = this.fd(fd); f.refs = (f.refs ?? 1) + 1; this.fds.set(to, f); return to; }
  /** An fd's offset, a new one, what opens its file again (P9Vfs.reopen): null where its mount has none. */
  tell(fd) { const f = this.fd(fd); return f.v.tell ? f.v.tell(f.inner) : null; }
  seek(fd, pos) { const f = this.fd(fd); f.v.seek?.(f.inner, pos); }
  reopen(fd) { const f = this.fd(fd); return f.v.reopen ? f.v.reopen(f.inner) : null; }
  /** The open files: [{ fd, target }], each its path where its mount knows it (/proc/<pid>/fd's links). */
  openFiles() { const out = []; for (const [fd, f] of this.fds) { const p = f.v.pathOf?.(f.inner); if (p) out.push({ fd, target: p }); } return out; }
  fstat(fd) { const f = this.fd(fd); return f.v.fstat(f.inner); }
  read(fd, buf, off, len, pos) { const f = this.fd(fd); return f.v.read(f.inner, buf, off, len, pos); }
  readAll(fd) { const f = this.fd(fd); return f.v.readAll(f.inner); }
  write(fd, buf, off, len, pos) { const f = this.fd(fd); return f.v.write(f.inner, buf, off, len, pos); }
  writeBehind(fd, buf, off, len, pos) { const f = this.fd(fd); return (f.v.writeBehind ?? f.v.write).call(f.v, f.inner, buf, off, len, pos); }
  fchmod(fd, m) { const f = this.fd(fd); return f.v.fchmod(f.inner, m); }
  fchown(fd, u, g) { const f = this.fd(fd); return f.v.fchown(f.inner, u, g); }
  futimes(fd, a, m) { const f = this.fd(fd); return f.v.futimes(f.inner, a, m); }
  ftruncate(fd, l) { const f = this.fd(fd); return f.v.ftruncate(f.inner, l); }
  fsync(fd) { const f = this.fd(fd); return f.v.fsync(f.inner); }
  /** syncfs(2) of the mount p is on (its realpath's): a 9P mount's store made durable (P9Vfs.syncfs); the others hold nothing to sync. */
  syncfs(p) { p = this.realpath(p); const v = this.find(p).vfs; v.syncfs?.(); }
  /** sync(2): every 9P mount's store made durable, each tried; the first error is thrown once all were. */
  sync() {
    let err = null;
    for (const m of this.mounts) { try { m.vfs.syncfs?.(); } catch (e) { err ??= e; } }
    if (err) throw err;
  }
  readdir(p) { const t = trail(clean(p)); if (t) { this.dirOf(t); p = t.base; } return this.on(p, (v, p) => this.withMounts(p, v.readdir(p))); }
  // A listing of p with the mount points directly below it ("/" was the read-only tree's usr alone, and a program
  // that walks the root, php-wasm's, found no workspace, tmp or dev).
  withMounts(p, list) {
    let names = null;
    for (const m of this.mounts) {
      const i = m.prefix.lastIndexOf("/"), name = m.prefix.slice(i + 1);
      if (m.prefix === "/" || (m.prefix.slice(0, i) || "/") !== p) continue;
      names ??= new Set(list.map((e) => e[0]));
      if (!names.has(name)) { names.add(name); list = [...list, [name, "dir"]]; }
    }
    return list;
  }
  // (a name made with a trailing slash: there already, EEXIST; nothing, ENOENT but mkdir's, which makes it)
  mkdir(p, m) {
    const t = trail(clean(p));
    if (t) { if (t.dot) { this.dirOf(t); fail("EEXIST", 17); } if (this.lstatOf(t.base)) fail("EEXIST", 17); p = t.base; }
    return this.on(p, (v, p) => v.mkdir(p, m));
  }
  mknod(p, m, d) { const t = trail(clean(p)); if (t) { if (t.dot) this.dirOf(t); else if (!this.lstatOf(t.base)) fail("ENOENT", 2); fail("EEXIST", 17); } return this.on(p, (v, p) => v.mknod(p, m, d)); }
  // (rmdir and unlink do not follow a symlink at the base: one there is ENOTDIR)
  rmdir(p) {
    const t = trail(clean(p));
    if (t) { if (t.dot) { this.dirOf(t); fail("EINVAL", 22); } if (!this.stat(t.base, false).isDir) fail("ENOTDIR", 20); p = t.base; }
    return this.on(p, (v, p) => v.rmdir(p));
  }
  unlink(p) {
    const t = trail(clean(p));
    if (t) { if (t.dot) { this.dirOf(t); fail("EISDIR", 21); } if (this.stat(t.base, false).isDir) fail("EISDIR", 21); fail("ENOTDIR", 20); }
    return this.on(p, (v, p) => v.unlink(p));
  }
  readlink(p) { const t = trail(clean(p)); if (t) { this.dirOf(t); fail("EINVAL", 22); } return this.on(p, (v, p) => v.readlink(p)); }
  symlink(target, p) { const t = trail(clean(p)); if (t) { if (t.dot) this.dirOf(t); else if (!this.lstatOf(t.base)) fail("ENOENT", 2); fail("EEXIST", 17); } return this.on(p, (v, p) => v.symlink(target, p)); }
  realpath(p) { const t = trail(clean(p)); if (t) { this.dirOf(t); p = t.base; } return this.on(p, (v, p) => v.realpath(p)); }
  chmod(p, m) { const t = trail(clean(p)); if (t) { this.dirOf(t); p = t.base; } return this.on(p, (v, p) => v.chmod(p, m)); }
  chown(p, u, g, f) { const t = trail(clean(p)); if (t) { this.dirOf(t); p = t.base; f = true; } return this.on(p, (v, p) => v.chown(p, u, g, f)); }
  utimes(p, a, m, f) { const t = trail(clean(p)); if (t) { this.dirOf(t); p = t.base; f = true; } return this.on(p, (v, p) => v.utimes(p, a, m, f)); }
  rename(a, b) {
    a = clean(a); b = clean(b);
    const ta = trail(a), tb = trail(b);
    if (ta || tb) {
      // (a directory itself, x/.: EBUSY; a slash: a directory, not a symlink to one, on either side)
      if (ta?.dot || tb?.dot) { if (ta?.dot) this.dirOf(ta); if (tb?.dot) this.dirOf(tb); fail("EBUSY", 16); }
      if (ta) { if (!this.stat(ta.base, false).isDir) fail("ENOTDIR", 20); a = ta.base; }
      if (tb) { const to = this.lstatOf(tb.base); if ((to && !to.isDir) || !this.stat(a, false).isDir) fail("ENOTDIR", 20); b = tb.base; }
    }
    const va = this.find(a).vfs;
    if (va !== this.find(b).vfs) throw { code: "EXDEV", errno: -18 };
    return va.rename(a, b);
  }
  link(a, b) {
    a = clean(a); b = clean(b);
    const ta = trail(a), tb = trail(b);
    if (ta) { this.dirOf(ta); fail("EPERM", 1); }
    if (tb) { if (tb.dot) this.dirOf(tb); else if (!this.lstatOf(tb.base)) fail("ENOENT", 2); fail("EEXIST", 17); }
    const va = this.find(a).vfs;
    if (va !== this.find(b).vfs) throw { code: "EXDEV", errno: -18 };
    return va.link(a, b);
  }
  copyFile(a, b, mode) {
    a = clean(a); b = clean(b);
    const ta = trail(a), tb = trail(b);
    if (ta) { this.dirOf(ta); fail("EISDIR", 21); }
    if (tb) this.openTrail(tb, 1 | O.CREAT, 0o666, () => {});
    const va = this.find(a).vfs;
    if (va === this.find(b).vfs) return va.copyFile(a, b, mode);
    const src = this.open(a, 0);
    try {
      const st = this.fstat(src);
      const flags = 1 | O.CREAT | O.TRUNC | (mode & 1 ? O.EXCL : 0);
      if (mode & COPYFILE_FICLONE_FORCE) noClone(this, this.open(b, flags, st.mode & 0o7777), b, { code: "EXDEV", errno: -18 });
      const data = this.readAll(src);
      const dst = this.open(b, flags, st.mode & 0o7777);
      try { this.write(dst, data, 0, data.length, 0); } finally { this.close(dst); }
    } finally { this.close(src); }
  }
}
