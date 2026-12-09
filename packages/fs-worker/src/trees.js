// The webpod-trees share (docs/design/agent-protocol.md "Read-only trees in the guest"): the read-only trees host
// processes see at "/" (host-exec's tree format: entries of [u32 path length][path, UTF-8][u32 mode][u32 data
// length][data], little-endian, directories implied by the paths), served to the guest as a 9P2000.L file system
// straight from the SharedArrayBuffers the page hands over (tree-add): nothing is copied, nothing kept in storage.
// Each tree added goes over the ones before, as for host processes (host-exec's ro-tree.js): a later one's entry at
// a path over an earlier one's, the directories of all of them together. Owner root, the trees' modes (a directory's
// 0755), times the tree's addition; every change is EROFS.

const td = new TextDecoder();
const S_IFMT = 0o170000, S_IFDIR = 0o040000, S_IFLNK = 0o120000, S_IFREG = 0o100000;
const QTDIR = 0x80, QTSYMLINK = 0x02, QTFILE = 0;
const DT_DIR = 4, DT_REG = 8, DT_LNK = 10;
const ENOENT = 2, EBADF = 9, ENOTDIR = 20, EISDIR = 21, EINVAL = 22, EROFS = 30, ENODATA = 61, EOPNOTSUPP = 95;
const IOHDR = 11, MAX_WALK = 16, V9FS_MAGIC = 0x01021997, GETATTR_BASIC = 0x7ffn;
const O_ACCMODE = 3, O_TRUNC = 0o1000;
// Tlcreate, Tsymlink, Tmknod, Trename, Tsetattr, Txattrcreate, Tlink, Tmkdir, Trenameat, Tunlinkat, Twrite, Tremove.
const CHANGES = new Set([14, 16, 18, 20, 26, 32, 70, 72, 74, 76, 118, 122]);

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
  #at = 7;
  constructor(msg) {
    this.m = msg;
    this.v = new DataView(msg.buffer, msg.byteOffset, msg.byteLength);
  }
  #take(n) {
    if (this.#at + n > this.m.length) throw EINVAL;
    const at = this.#at;
    this.#at += n;
    return at;
  }
  u8() { return this.m[this.#take(1)]; }
  u16() { return this.v.getUint16(this.#take(2), true); }
  u32() { return this.v.getUint32(this.#take(4), true); }
  u64() { return Number(this.v.getBigUint64(this.#take(8), true)); }
  str() { const n = this.u16(); const at = this.#take(n); return this.m.subarray(at, at + n); }
}

const kindOf = (mode) => ((mode & S_IFMT) === S_IFLNK ? "link" : (mode & S_IFMT) === S_IFDIR ? "dir" : "file");
const parentOf = (p) => p.slice(0, p.lastIndexOf("/")) || "/";
const join = (dir, name) => (dir === "/" ? "/" + name : dir + "/" + name);

export class TreeShare {
  /** path -> { ino, kind, mode, data?: Uint8Array (a view of its tree), children?: Set<string>, sec, nsec } */
  #nodes = new Map();
  /** fid -> { path, open, listing? } | { xattr: true } */
  #fids = new Map();
  #nextIno = 2;
  #msize;
  #maxMsize;
  /** The trees added, in order (their SharedArrayBuffers, kept for the share's life). */
  trees = [];

  /** `msize`: the most a message may be (the device's). */
  constructor(msize = 512 << 10, now = Date.now()) {
    this.#maxMsize = this.#msize = msize;
    this.#nodes.set("/", { ino: 1, kind: "dir", mode: S_IFDIR | 0o755, children: new Set(), ...time(now) });
  }

  /** A tree over the ones before (its entries replace theirs at the same paths; directories merge). */
  add(tree, now = Date.now()) {
    const t = time(now);
    const u8 = new Uint8Array(tree), dv = new DataView(tree);
    const entries = [];
    for (let o = 0; o < u8.length; ) {
      if (o + 4 > u8.length) throw new Error("tree-add: a truncated tree");
      const pl = dv.getUint32(o, true);
      if (o + 12 + pl > u8.length) throw new Error("tree-add: a truncated tree");
      const path = td.decode(u8.slice(o + 4, o + 4 + pl));
      o += 4 + pl;
      const mode = dv.getUint32(o, true), dl = dv.getUint32(o + 4, true);
      o += 8;
      if (o + dl > u8.length) throw new Error("tree-add: a truncated tree");
      entries.push([path, mode, u8.subarray(o, o + dl)]);
      o += dl;
    }
    for (const [path, mode, data] of entries) {
      const p = normal(path);
      if (p === null || p === "/") continue;
      this.#dir(parentOf(p), t).children.add(p.slice(p.lastIndexOf("/") + 1));
      const kind = kindOf(mode);
      const had = this.#nodes.get(p);
      const typed = kind === "dir" ? S_IFDIR | (mode & 0o7777) : (mode & S_IFMT) === 0 ? S_IFREG | (mode & 0o7777) : mode;
      if (kind === "dir") this.#nodes.set(p, { ino: had?.ino ?? this.#nextIno++, kind, mode: typed, children: had?.children ?? new Set(), ...t });
      else this.#nodes.set(p, { ino: had?.ino ?? this.#nextIno++, kind, mode: typed, data, ...t });
    }
    this.trees.push(tree);
  }

  /** The directory at p, made (with its parents) if missing; a file there gives way to it. */
  #dir(p, t) {
    const n = this.#nodes.get(p);
    if (n?.kind === "dir") return n;
    if (p !== "/") this.#dir(parentOf(p), t).children.add(p.slice(p.lastIndexOf("/") + 1));
    const d = { ino: n?.ino ?? this.#nextIno++, kind: "dir", mode: S_IFDIR | 0o755, children: new Set(), ...t };
    this.#nodes.set(p, d);
    return d;
  }

  /** Change events, as a WorkspaceFs's: none (nothing changes it). */
  takeEvents() {
    return [];
  }

  /** One 9P request (a raw message) -> its reply. */
  p9Fast(msg) {
    const type = msg[4], tag = msg[5] | (msg[6] << 8);
    try {
      return this.#dispatch(type, tag, new Dec(msg));
    } catch (e) {
      const errno = typeof e === "number" ? e : EINVAL;
      return new Enc(7, tag).u32(errno).done();
    }
  }

  #node(fid) {
    const f = this.#fids.get(fid);
    if (!f || f.xattr) throw EBADF;
    const n = this.#nodes.get(f.path);
    if (!n) throw ENOENT;
    return [f, n];
  }

  #child(path, name) {
    const s = td.decode(name);
    if (s === "..") return parentOf(path);
    if (s === "." || s === "") return path;
    const n = this.#nodes.get(path);
    if (n?.kind !== "dir") throw ENOTDIR;
    if (!n.children.has(s)) throw ENOENT;
    return join(path, s);
  }

  #dispatch(type, tag, d) {
    if (CHANGES.has(type)) {
      if (type === 122) this.#fids.delete(d.u32()); // Tremove clunks the fid, failed or not
      throw EROFS;
    }
    const r = new Enc(type + 1, tag);
    switch (type) {
      case 100: { // Tversion
        const msize = d.u32(), version = td.decode(d.str());
        this.#fids.clear();
        this.#msize = Math.min(msize, this.#maxMsize);
        return r.u32(this.#msize).str(new TextEncoder().encode(version.startsWith("9P2000.L") ? "9P2000.L" : "unknown")).done();
      }
      case 102: // Tauth
        throw EOPNOTSUPP;
      case 104: { // Tattach
        const fid = d.u32();
        if (this.#fids.has(fid)) throw EBADF;
        this.#fids.set(fid, { path: "/", open: false });
        return r.raw(qid(this.#nodes.get("/"))).done();
      }
      case 108: // Tflush: requests are answered in order
        return r.done();
      case 110: { // Twalk
        const fid = d.u32(), newfid = d.u32(), n = d.u16();
        if (n > MAX_WALK) throw EINVAL;
        const [f] = this.#node(fid);
        if (newfid !== fid && this.#fids.has(newfid)) throw EBADF;
        let path = f.path;
        const qids = [];
        for (let i = 0; i < n; i++) {
          const name = d.str();
          try {
            path = this.#child(path, name);
          } catch (e) {
            if (i === 0) throw e;
            break;
          }
          qids.push(qid(this.#nodes.get(path)));
        }
        if (qids.length === n) this.#fids.set(newfid, { path, open: false });
        r.u16(qids.length);
        for (const q of qids) r.raw(q);
        return r.done();
      }
      case 12: { // Tlopen
        const fid = d.u32(), flags = d.u32();
        const [f, n] = this.#node(fid);
        if ((flags & O_ACCMODE) !== 0 || flags & O_TRUNC) throw n.kind === "dir" ? EISDIR : EROFS;
        if (f.open) throw EINVAL;
        f.open = true;
        return r.raw(qid(n)).u32(0).done();
      }
      case 24: { // Tgetattr
        const [, n] = this.#node(d.u32());
        const size = n.kind === "dir" ? 4096 : n.data.length;
        r.u64(GETATTR_BASIC).raw(qid(n)).u32(n.mode).u32(0).u32(0);
        r.u64(n.kind === "dir" ? 2 : 1).u64(0).u64(size).u64(4096).u64(Math.ceil(size / 512));
        for (let i = 0; i < 3; i++) r.u64(n.sec).u64(n.nsec);
        return r.u64(0).u64(0).u64(0).u64(0).done(); // btime, gen, data_version
      }
      case 22: { // Treadlink
        const [, n] = this.#node(d.u32());
        if (n.kind !== "link") throw EINVAL;
        return r.str(n.data).done();
      }
      case 30: { // Txattrwalk: no extended attributes (an empty list; any one ENODATA)
        const fid = d.u32(), newfid = d.u32(), name = d.str();
        this.#node(fid);
        if (name.length) throw ENODATA;
        if (newfid !== fid && this.#fids.has(newfid)) throw EBADF;
        this.#fids.set(newfid, { xattr: true });
        return r.u64(0).done();
      }
      case 40: { // Treaddir
        const fid = d.u32(), offset = d.u64(), count = Math.min(d.u32(), this.#msize - IOHDR);
        const [f, n] = this.#node(fid);
        if (!f.open || n.kind !== "dir") throw n.kind === "dir" ? EBADF : ENOTDIR;
        if (offset === 0 || !f.listing) {
          const up = this.#nodes.get(parentOf(f.path));
          const list = [[".", n], ["..", up]];
          for (const name of [...n.children].sort()) list.push([name, this.#nodes.get(join(f.path, name))]);
          f.listing = list.map(([name, x]) => [new TextEncoder().encode(name), qid(x), x.kind === "dir" ? DT_DIR : x.kind === "link" ? DT_LNK : DT_REG]);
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
      }
      case 116: { // Tread
        const fid = d.u32(), offset = d.u64(), count = Math.min(d.u32(), this.#msize - IOHDR);
        const f = this.#fids.get(fid);
        if (f?.xattr) return r.u32(0).done();
        const [, n] = this.#node(fid);
        if (!f.open) throw EBADF;
        if (n.kind === "dir") throw EISDIR;
        const bytes = n.data.subarray(Math.min(offset, n.data.length), Math.min(offset + count, n.data.length));
        return r.u32(bytes.length).raw(bytes).done();
      }
      case 120: { // Tclunk
        const fid = d.u32();
        if (!this.#fids.delete(fid)) throw EBADF;
        return r.done();
      }
      case 50: // Tfsync
        this.#node(d.u32());
        return r.done();
      case 52: // Tlock: granted (nothing writes)
        this.#node(d.u32());
        return r.u8(0).done();
      case 54: { // Tgetlock: F_UNLCK
        const fid = d.u32();
        d.u8(); // the lock's type
        const start = d.u64(), len = d.u64(), proc = d.u32(), client = d.str();
        this.#node(fid);
        return r.u8(2).u64(start).u64(len).u32(proc).str(client).done();
      }
      case 8: { // Tstatfs
        this.#node(d.u32());
        let bytes = 0;
        for (const n of this.#nodes.values()) bytes += n.data?.length ?? 0;
        return r.u32(V9FS_MAGIC).u32(4096).u64(Math.ceil(bytes / 4096)).u64(0).u64(0).u64(this.#nodes.size).u64(0).u64(0).u32(255).done();
      }
      default:
        throw EOPNOTSUPP;
    }
  }
}

function time(ms) {
  return { sec: Math.floor(ms / 1000), nsec: Math.floor((ms % 1000) * 1e6) };
}

function qid(n) {
  const q = new Uint8Array(13);
  q[0] = n.kind === "dir" ? QTDIR : n.kind === "link" ? QTSYMLINK : QTFILE;
  new DataView(q.buffer).setBigUint64(5, BigInt(n.ino), true);
  return q;
}

/** An absolute path without empty, "." and ".." components; null for one that is not absolute or leaves "/". */
function normal(p) {
  if (!p.startsWith("/")) return null;
  const out = [];
  for (const c of p.split("/")) {
    if (c === "" || c === ".") continue;
    if (c === "..") return null;
    out.push(c);
  }
  return "/" + out.join("/");
}
