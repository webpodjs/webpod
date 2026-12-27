// A read-only file tree in one buffer, mounted at "/" under the 9P mounts: what a host process sees outside the
// shared directories (npm itself, until the image's lazy package of design §5.2). A SharedArrayBuffer is one copy
// for all processes. Format: entries of [u32 path length][path, UTF-8][u32 mode][u32 data length][data],
// little-endian; directories are implied by the paths. The execPath is always there: child processes resolve node
// to it, and it is the header of an ELF executable whose interpreter is musl's (EXEC_ELF), the guest's node's, as
// process.report says (sass-embedded tells its compiler package by the interpreter of process.execPath). A symlink's data
// is its target (the image's bin links: /usr/local/bin/npm, corepack; a package manager's links to a package's
// directory): followed through MountVfs (P9Escape), into a mount too, at the path's end and on its way.
import { P9Escape } from "./p9-vfs.js";
import { GUEST_FILES } from "./guest-files.js";
const td = new TextDecoder();
const S_IFMT = 0o170000, S_IFLNK = 0o120000;
const E = (code, errno) => { throw { code, errno }; };
// ELF64 little-endian x86-64, one program header: PT_INTERP, "/lib/ld-musl-x86_64.so.1".
const INTERP = "/lib/ld-musl-x86_64.so.1\0";
const EXEC_ELF = (() => {
  const b = new Uint8Array(120 + INTERP.length), v = new DataView(b.buffer);
  b.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  v.setUint16(16, 2, true); v.setUint16(18, 0x3e, true); v.setUint32(20, 1, true); // ET_EXEC, EM_X86_64, EV_CURRENT
  v.setBigUint64(32, 64n, true); v.setUint16(52, 64, true); v.setUint16(54, 56, true); v.setUint16(56, 1, true); v.setUint16(58, 64, true);
  v.setUint32(64, 3, true); v.setUint32(68, 4, true); v.setBigUint64(72, 120n, true); // PT_INTERP, PF_R, p_offset
  v.setBigUint64(96, BigInt(INTERP.length), true); v.setBigUint64(104, BigInt(INTERP.length), true); v.setBigUint64(112, 1n, true);
  for (let i = 0; i < INTERP.length; i++) b[120 + i] = INTERP.charCodeAt(i);
  return b;
})();
const parentOf = (p) => p.slice(0, p.lastIndexOf("/")) || "/";
// (up to the first one dirs has: its own are there too, as only parents() adds below "/"; a tree's sorted paths share
// theirs with the entry before: DeepSeek Harness's 11,500 entries have 2,600 directories)
const parents = (p, dirs) => { for (let d = p; (d = d.slice(0, d.lastIndexOf("/")) || "/") !== "/";) { if (dirs.has(d)) return; dirs.add(d); } };

// onWrite(path): a write here (the guest's root file system, which is writable there and of which this is a host
// process's read-only copy) before it fails with EROFS: worker.js runs the process in the guest instead if nothing visible
// happened yet (corepack enable's links in /usr/local/bin).
// The guest's root has more than the tree (npm's): the image's platform files (guest-files.js:
// /etc/alpine-release, /etc/os-release) are there too, under the tree's own; add(files) puts more over them all
// ([{ path, mode, data }], data a Uint8Array or a string), as a process starts (the controller's start message:
// rootFiles). More trees go over it in their order (boot's trees, start's: the app's addTree), each one's entries
// over the ones before, the directories of all of them together.
//
// A deferred tree (the app's addTree of one whose data comes later: { buf, id, state, offsets }) has its entries in buf
// from the start, its files' data in parts: offsets (a Float64Array's SharedArrayBuffer) has each part's start, state
// (an Int32Array's) its state, 0 until its bytes are in buf, 1 then, 2 when they could not be had. A read of a file whose
// part is not in yet asks for it, want(id, part), and waits (asking again every 5 s; EIO after 2 minutes): EIO for a part
// that failed, which it asks for again.
const te = new TextEncoder();
const NOT_IN = 0, IN = 1, FAILED = 2;
const WANT_AGAIN_MS = 5000, WAIT_MAX_MS = 120_000;
export function roTree(buf, { execPath, onWrite, want }) {
  const tree = new Map(), dirs = new Set(["/"]);
  const put = (list) => { for (const f of list) { tree.set(f.path, { mode: f.mode, data: typeof f.data === "string" ? te.encode(f.data) : f.data }); parents(f.path, dirs); } };
  const addTree = (t) => {
    const b = t.buf ?? t, deferred = t.buf ? { id: t.id, state: new Int32Array(t.state), offsets: new Float64Array(t.offsets) } : null;
    const dv = new DataView(b), u8 = new Uint8Array(b);
    // (the part an entry's data is in: the last that starts at or before it)
    let part = 0;
    for (let o = 0; o < u8.length;) {
      const pl = dv.getUint32(o, true), p = td.decode(u8.slice(o + 4, o + 4 + pl));
      o += 4 + pl;
      const mode = dv.getUint32(o, true), dl = dv.getUint32(o + 4, true);
      o += 8;
      const e = { mode, data: u8.subarray(o, o + dl) };
      if (deferred && dl && (mode & S_IFMT) !== S_IFLNK) {
        while (part + 1 < deferred.offsets.length && deferred.offsets[part + 1] <= o) part++;
        if (Atomics.load(deferred.state, part) !== IN) e.part = { ...deferred, part };
      }
      tree.set(p, e);
      o += dl;
      parents(p, dirs);
    }
  };
  // A file's data, once its part is in (a deferred tree's). Asked for again each WANT_AGAIN_MS it is not (a message
  // lost, the page's load gone), EIO after WAIT_MAX_MS; a part whose load failed: EIO, and asked for again (the
  // controller loads it again, so a later read waits for it).
  const dataOf = (p) => {
    const e = tree.get(p), d = e.part;
    if (d) {
      for (let waited = 0, asked = false; ;) {
        const v = Atomics.load(d.state, d.part);
        if (v === IN) break;
        // (a part that failed as this read waited for it: not asked for again by it)
        if (!asked) want?.(d.id, d.part);
        if (v === FAILED || waited >= WAIT_MAX_MS) E("EIO", -5);
        asked = Atomics.wait(d.state, d.part, v, WANT_AGAIN_MS) !== "timed-out";
        if (!asked) waited += WANT_AGAIN_MS;
      }
      delete e.part;
    }
    return e.data;
  };
  put(GUEST_FILES);
  if (buf) addTree(buf);
  if (!tree.has(execPath) || !tree.get(execPath).data.length) { tree.set(execPath, { mode: 0o100755, data: EXEC_ELF }); parents(execPath, dirs); }
  const now = Date.now();
  const base = { dev: 2, nlink: 1, uid: 0, gid: 0, rdev: 0, blksize: 4096, atimeMs: now, mtimeMs: now, ctimeMs: now, birthtimeMs: now };
  const isLink = (p) => (tree.get(p)?.mode & S_IFMT) === S_IFLNK;
  const linkTarget = (p) => td.decode(tree.get(p).data.slice());
  // The path a link at p leads to, then rest (lexically): MountVfs starts over there.
  const follow = (p, rest = "") => {
    const t = linkTarget(p), out = [];
    for (const c of ((t.startsWith("/") ? t : p.slice(0, p.lastIndexOf("/")) + "/" + t) + rest).split("/")) { if (c === "..") out.pop(); else if (c && c !== ".") out.push(c); }
    throw new P9Escape("/" + out.join("/"));
  };
  // A path that is not here may be below a link (node_modules/<name> -> a copy elsewhere): followed there.
  const via = (p) => {
    if (dirs.has(p) || tree.has(p)) return;
    for (let d = parentOf(p); d !== "/"; d = parentOf(d)) if (isLink(d)) follow(d, p.slice(d.length));
  };
  const st = (p, through = true) => (via(p), dirs.has(p)) ? { ...base, mode: 0o40755, nlink: 2, ino: 1, size: 4096, blocks: 8, isDir: true }
    : through && isLink(p) ? follow(p)
    : tree.has(p) ? { ...base, mode: tree.get(p).mode, ino: 2, size: tree.get(p).data.length, blocks: Math.ceil(tree.get(p).data.length / 512), isDir: false }
    : E("ENOENT", -2);
  const fds = new Map();
  let next = 10;
  // A change: what Linux's lookup says first (EEXIST, ENOENT), else EROFS, onWrite(path) before it.
  const exists = (p) => (via(p), dirs.has(p) || tree.has(p));
  const rofs = (p) => { if (typeof p === "string") onWrite?.(p); E("EROFS", -30); };
  const create = (p) => (exists(p) ? E("EEXIST", -17) : dirs.has(parentOf(p)) ? rofs(p) : E("ENOENT", -2));
  const change = (p) => (exists(p) ? rofs(p) : E("ENOENT", -2));
  return {
    stat: (p, through) => st(p, through === true), fstat: (fd) => st(fds.get(fd).path), access: (p) => void st(p),
    open: (p, flags) => {
      via(p);
      if (isLink(p)) follow(p);
      // O_WRONLY / O_RDWR, O_CREAT (O_EXCL)
      if (flags & 3 || flags & 0o100) { if (exists(p)) (flags & 0o300) === 0o300 ? E("EEXIST", -17) : rofs(p); else flags & 0o100 ? create(p) : E("ENOENT", -2); }
      st(p);
      const fd = next++;
      fds.set(fd, { path: p, pos: 0 });
      return fd;
    },
    close: (fd) => void fds.delete(fd),
    pathOf: (fd) => fds.get(fd)?.path ?? null,
    read: (fd, buf, off, len, pos) => {
      const h = fds.get(fd);
      if (dirs.has(h.path)) E("EISDIR", -21);
      const f = dataOf(h.path), at = pos < 0 ? h.pos : pos, n = Math.max(0, Math.min(len, f.length - at));
      buf.set(f.subarray(at, at + n), off);
      if (pos < 0) h.pos += n;
      return n;
    },
    // TextDecoder and node's Buffer take no shared views: file data is copied out of a shared tree, and out of files
    // added on a SharedArrayBuffer (the controller's rootFiles: one copy for every process).
    readAll: (fd) => { const d = dataOf(fds.get(fd).path); return typeof SharedArrayBuffer !== "undefined" && d.buffer instanceof SharedArrayBuffer ? d.slice() : d; },
    // (a child's stdio of one of its files: worker.js)
    tell: (fd) => fds.get(fd).pos, seek: (fd, pos) => { fds.get(fd).pos = pos; }, reopen: (fd) => ({ path: fds.get(fd).path, flags: 0 }),
    readdir: (p) => {
      via(p);
      if (isLink(p)) follow(p);
      if (!dirs.has(p)) E(tree.has(p) ? "ENOTDIR" : "ENOENT", tree.has(p) ? -20 : -2);
      const pre = p === "/" ? "/" : p + "/", out = new Map();
      for (const k of [...tree.keys(), ...dirs]) if (k.startsWith(pre) && k !== p) { const n = k.slice(pre.length).split("/")[0]; out.set(n, dirs.has(pre + n) ? "dir" : isLink(pre + n) ? "link" : "file"); }
      return [...out];
    },
    realpath: (p) => (st(p), p), readlink: (p) => (via(p), isLink(p) ? linkTarget(p) : exists(p) ? E("EINVAL", -22) : E("ENOENT", -2)),
    mkdir: create, mknod: create, symlink: (t, p) => create(p), link: (a, p) => create(p), copyFile: (a, p) => (exists(p) ? rofs(p) : create(p)),
    unlink: change, rmdir: change, chmod: change, chown: change, utimes: change, rename: (a, b) => (exists(a) ? rofs(b) : E("ENOENT", -2)),
    write: () => rofs(), fchmod: () => rofs(), fchown: () => rofs(), futimes: () => rofs(), ftruncate: () => rofs(), fsync() {},
    add: put,
    addTree,
    // The directories on the way to the mount points (/run and /run/webpod of /run/webpod/tools): Linux has them in
    // the root file system, under the mounts.
    addMountPoints: (points) => { for (const p of points) parents(p, dirs); },
  };
}
