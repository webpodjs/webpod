// The webpod-trees share's 9P server (src/trees.js), message by message.
import assert from "node:assert/strict";
import { test } from "node:test";
import { TreeShare } from "../src/trees.js";

const te = new TextEncoder(), td = new TextDecoder();

/** A tree (host-exec's format) on a SharedArrayBuffer: [path, mode, data] entries. */
function tree(entries) {
  const parts = entries.map(([p, mode, data]) => [te.encode(p), mode, typeof data === "string" ? te.encode(data) : data]);
  const sab = new SharedArrayBuffer(parts.reduce((n, [p, , d]) => n + 12 + p.length + d.length, 0));
  const u8 = new Uint8Array(sab), dv = new DataView(sab);
  let o = 0;
  for (const [p, mode, d] of parts) {
    dv.setUint32(o, p.length, true);
    u8.set(p, o + 4);
    o += 4 + p.length;
    dv.setUint32(o, mode, true);
    dv.setUint32(o + 4, d.length, true);
    u8.set(d, o + 8);
    o += 8 + d.length;
  }
  return sab;
}

/** A 9P request: type, then [kind, value] fields (u8 u16 u32 u64 s). */
function msg(type, ...fields) {
  const bytes = [0, 0, 0, 0, type, 1, 0];
  const push = (n, v) => { for (let i = 0; i < n; i++) bytes.push(Number((BigInt(v) >> BigInt(8 * i)) & 0xffn)); };
  for (const [k, v] of fields) {
    if (k === "s") { const b = te.encode(v); push(2, b.length); bytes.push(...b); }
    else push({ u8: 1, u16: 2, u32: 4, u64: 8 }[k], v);
  }
  const m = Uint8Array.from(bytes);
  new DataView(m.buffer).setUint32(0, m.length, true);
  return m;
}

class Reply {
  constructor(r) { this.r = r; this.v = new DataView(r.buffer, r.byteOffset); this.at = 7; this.type = r[4]; }
  u8() { return this.r[this.at++]; }
  u16() { const x = this.v.getUint16(this.at, true); this.at += 2; return x; }
  u32() { const x = this.v.getUint32(this.at, true); this.at += 4; return x; }
  u64() { const x = Number(this.v.getBigUint64(this.at, true)); this.at += 8; return x; }
  qid() { const t = this.u8(); this.u32(); return { type: t, path: this.u64() }; }
  s() { const n = this.u16(); const x = td.decode(this.r.subarray(this.at, this.at + n)); this.at += n; return x; }
  bytes(n) { const x = this.r.subarray(this.at, this.at + n); this.at += n; return x; }
}

const call = (share, type, ...fields) => new Reply(share.p9Fast(msg(type, ...fields)));
const errno = (r) => (assert.equal(r.type, 7, `expected Rlerror, got ${r.type}`), r.u32());

function session(share) {
  const v = call(share, 100, ["u32", 1 << 20], ["s", "9P2000.L"]);
  assert.equal(v.type, 101);
  assert.equal(v.u32(), 512 << 10);
  assert.equal(v.s(), "9P2000.L");
  assert.equal(call(share, 104, ["u32", 0], ["u32", 0xffffffff], ["s", "root"], ["s", ""], ["u32", 0]).type, 105);
  let next = 1;
  const walk = (path) => {
    const fid = next++;
    const names = path.split("/").filter(Boolean);
    const r = call(share, 110, ["u32", 0], ["u32", fid], ["u16", names.length], ...names.map((n) => ["s", n]));
    if (r.type === 7) return { errno: r.u32() };
    const n = r.u16();
    return { fid, qids: Array.from({ length: n }, () => r.qid()), whole: n === names.length };
  };
  const getattr = (fid) => {
    const r = call(share, 24, ["u32", fid], ["u64", 0x7ff]);
    if (r.type === 7) return { errno: r.u32() };
    r.u64();
    const q = r.qid(), mode = r.u32(), uid = r.u32(), gid = r.u32();
    r.u64(); r.u64();
    const size = r.u64();
    r.u64(); r.u64(); r.u64(); r.u64();
    const mtime = r.u64();
    return { q, mode, uid, gid, size, mtime };
  };
  const open = (fid, flags = 0) => call(share, 12, ["u32", fid], ["u32", flags]);
  const read = (fid, offset, count) => { const r = call(share, 116, ["u32", fid], ["u64", offset], ["u32", count]); if (r.type === 7) return { errno: r.u32() }; return td.decode(r.bytes(r.u32())); };
  const readdir = (fid, offset = 0, count = 8192) => {
    const r = call(share, 40, ["u32", fid], ["u64", offset], ["u32", count]);
    if (r.type === 7) return { errno: r.u32() };
    const end = r.at + 4 + r.u32(), out = [];
    while (r.at < end) { const q = r.qid(), off = r.u64(), dt = r.u8(), name = r.s(); out.push({ name, dt, off, type: q.type }); }
    return out;
  };
  return { walk, getattr, open, read, readdir };
}

test("a tree: walk, getattr, open, read, readdir, readlink; every change EROFS", () => {
  const share = new TreeShare(512 << 10, 1_700_000_000_123);
  share.add(tree([
    ["/opt/srv/package.json", 0o100644, '{"name":"srv"}'],
    ["/opt/srv/bin/terminate.sh", 0o100755, "#!/bin/sh\nkill $1\n"],
    ["/opt/srv/out/link", 0o120777, "../package.json"],
  ]), 1_700_000_100_500);
  const s = session(share);
  const pkg = s.walk("/opt/srv/package.json");
  assert.equal(pkg.whole, true);
  assert.deepEqual(pkg.qids.map((q) => q.type), [0x80, 0x80, 0]);
  const a = s.getattr(pkg.fid);
  assert.deepEqual({ mode: a.mode, uid: a.uid, gid: a.gid, size: a.size, mtime: a.mtime }, { mode: 0o100644, uid: 0, gid: 0, size: 14, mtime: 1_700_000_100 });
  assert.equal(s.getattr(s.walk("/opt").fid).mode, 0o40755);
  assert.equal(s.getattr(s.walk("/opt/srv/bin/terminate.sh").fid).mode, 0o100755);
  assert.equal(s.open(pkg.fid).type, 13);
  assert.equal(s.read(pkg.fid, 0, 1 << 20), '{"name":"srv"}');
  assert.equal(s.read(pkg.fid, 9, 3), 'srv');
  assert.equal(s.read(pkg.fid, 100, 10), "");
  // Writing: EROFS, the open, a truncate, a create, a write, a mkdir, an unlink, a setattr.
  const again = s.walk("/opt/srv/package.json");
  assert.equal(errno(s.open(again.fid, 1)), 30);
  assert.equal(errno(s.open(again.fid, 0o1000)), 30);
  assert.equal(errno(call(share, 14, ["u32", again.fid], ["s", "x"], ["u32", 0o102], ["u32", 0o644], ["u32", 0])), 30);
  assert.equal(errno(call(share, 118, ["u32", pkg.fid], ["u64", 0], ["u32", 1], ["u8", 65])), 30);
  assert.equal(errno(call(share, 72, ["u32", 0], ["s", "d"], ["u32", 0o755], ["u32", 0])), 30);
  assert.equal(errno(call(share, 76, ["u32", 0], ["s", "opt"], ["u32", 0x200])), 30);
  assert.equal(errno(call(share, 26, ["u32", pkg.fid], ["u32", 1], ["u32", 0o777], ["u32", 0], ["u32", 0], ["u64", 0], ["u64", 0], ["u64", 0], ["u64", 0], ["u64", 0])), 30);
  // A directory: its entries, with . and ..; at an offset, the rest.
  const dir = s.walk("/opt/srv");
  assert.equal(s.open(dir.fid).type, 13);
  const list = s.readdir(dir.fid);
  assert.deepEqual(list.map((e) => [e.name, e.dt]), [[".", 4], ["..", 4], ["bin", 4], ["out", 4], ["package.json", 8]]);
  assert.deepEqual(s.readdir(dir.fid, 3).map((e) => e.name), ["out", "package.json"]);
  assert.deepEqual(s.readdir(dir.fid, 5), []);
  // A count that fits two entries (24 bytes and the name each): two.
  assert.equal(s.readdir(dir.fid, 0, 51).length, 2);
  assert.equal(s.readdir(dir.fid, 0, 50).length, 1);
  // A link and its target.
  const link = s.walk("/opt/srv/out/link");
  assert.equal(link.qids.at(-1).type, 0x02);
  assert.equal(s.getattr(link.fid).mode, 0o120777);
  const rl = call(share, 22, ["u32", link.fid]);
  assert.equal(rl.type, 23);
  assert.equal(rl.s(), "../package.json");
  assert.equal(errno(call(share, 22, ["u32", pkg.fid])), 22);
  // Missing: ENOENT at the first name; a partial walk's qids after it; below a file ENOTDIR.
  assert.deepEqual(s.walk("/nope"), { errno: 2 });
  const partial = s.walk("/opt/none");
  assert.equal(partial.whole, false);
  assert.equal(partial.qids.length, 1);
  assert.equal(errno(call(share, 24, ["u32", partial.fid], ["u64", 0x7ff])), 9);
  const below = s.walk("/opt/srv/package.json/x");
  assert.equal(below.whole, false);
  // .. walks up.
  assert.equal(s.walk("/opt/srv/../srv/bin").whole, true);
  // No xattrs: an empty list, any name ENODATA.
  const xw = call(share, 30, ["u32", pkg.fid], ["u32", 900], ["s", ""]);
  assert.equal(xw.type, 31);
  assert.equal(xw.u64(), 0);
  assert.equal(errno(call(share, 30, ["u32", pkg.fid], ["u32", 901], ["s", "security.capability"])), 61);
  // statfs, clunk (twice: EBADF), unknown requests.
  const st = call(share, 8, ["u32", 0]);
  assert.equal(st.type, 9);
  assert.equal(st.u32(), 0x01021997);
  assert.equal(call(share, 120, ["u32", pkg.fid]).type, 121);
  assert.equal(errno(call(share, 120, ["u32", pkg.fid])), 9);
  assert.equal(errno(call(share, 102, ["u32", 5], ["s", "u"], ["s", ""])), 95);
  // A version resets the fids.
  call(share, 100, ["u32", 8192], ["s", "9P2000.L"]);
  assert.equal(errno(call(share, 24, ["u32", dir.fid], ["u64", 0x7ff])), 9);
});

test("trees in order: a later one's entry over an earlier one's, the directories of both", () => {
  const share = new TreeShare();
  share.add(tree([["/opt/a/x.js", 0o100644, "first"], ["/opt/a/y.js", 0o100644, "y"]]));
  const s = session(share);
  const x = s.walk("/opt/a/x.js");
  const ino = x.qids.at(-1).path;
  share.add(tree([["/opt/a/x.js", 0o100600, "second"], ["/opt/b/z.js", 0o100644, "z"], ["/usr/lib/q", 0o644, "no type bits"]]));
  // The same file (its inode), its new contents and mode.
  const x2 = s.walk("/opt/a/x.js");
  assert.equal(x2.qids.at(-1).path, ino);
  s.open(x2.fid);
  assert.equal(s.read(x2.fid, 0, 100), "second");
  assert.equal(s.getattr(x2.fid).mode, 0o100600);
  const opt = s.walk("/opt");
  s.open(opt.fid);
  assert.deepEqual(s.readdir(opt.fid).map((e) => e.name), [".", "..", "a", "b"]);
  const a = s.walk("/opt/a");
  s.open(a.fid);
  assert.deepEqual(s.readdir(a.fid).map((e) => e.name), [".", "..", "x.js", "y.js"]);
  // A mode without its type bits is a regular file's.
  assert.equal(s.getattr(s.walk("/usr/lib/q").fid).mode, 0o100644);
  assert.equal(share.trees.length, 2);
  assert.throws(() => share.add(new Uint8Array([9, 0, 0, 0, 1]).buffer), /truncated/);
});
