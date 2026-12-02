// A read-only file tree in one buffer, mounted at "/" under the 9P mounts: what a host process sees outside the
// shared directories (npm itself, until the image's lazy package of design §5.2). A SharedArrayBuffer is one copy
// for all processes. Format: entries of [u32 path length][path, UTF-8][u32 mode][u32 data length][data],
// little-endian; directories are implied by the paths. The execPath is always there: child processes resolve node
// to it, and it is the header of an ELF executable whose interpreter is musl's (EXEC_ELF), the guest's node's, as
// process.report says (sass-embedded tells its compiler package by the interpreter of process.execPath).
const td = new TextDecoder();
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
const parents = (p, dirs) => { for (let d = p; (d = d.slice(0, d.lastIndexOf("/")) || "/") !== "/";) dirs.add(d); };

export function roTree(buf, { execPath }) {
  const tree = new Map(), dirs = new Set(["/"]), shared = typeof SharedArrayBuffer !== "undefined" && buf instanceof SharedArrayBuffer;
  if (buf) {
    const dv = new DataView(buf), u8 = new Uint8Array(buf);
    for (let o = 0; o < u8.length;) {
      const pl = dv.getUint32(o, true), p = td.decode(u8.slice(o + 4, o + 4 + pl));
      o += 4 + pl;
      const mode = dv.getUint32(o, true), dl = dv.getUint32(o + 4, true);
      o += 8;
      tree.set(p, { mode, data: u8.subarray(o, o + dl) });
      o += dl;
      parents(p, dirs);
    }
  }
  if (!tree.has(execPath) || !tree.get(execPath).data.length) { tree.set(execPath, { mode: 0o100755, data: EXEC_ELF }); parents(execPath, dirs); }
  const now = Date.now();
  const base = { dev: 2, nlink: 1, uid: 0, gid: 0, rdev: 0, blksize: 4096, atimeMs: now, mtimeMs: now, ctimeMs: now, birthtimeMs: now };
  const st = (p) => dirs.has(p) ? { ...base, mode: 0o40755, nlink: 2, ino: 1, size: 4096, blocks: 8, isDir: true }
    : tree.has(p) ? { ...base, mode: tree.get(p).mode, ino: 2, size: tree.get(p).data.length, blocks: Math.ceil(tree.get(p).data.length / 512), isDir: false }
    : E("ENOENT", -2);
  const fds = new Map();
  let next = 10;
  const rofs = () => E("EROFS", -30);
  return {
    stat: (p) => st(p), fstat: (fd) => st(fds.get(fd).path), access: (p) => void st(p),
    open: (p, flags) => {
      if (flags & 3 || flags & 0o100) E("EROFS", -30);
      st(p);
      const fd = next++;
      fds.set(fd, { path: p, pos: 0 });
      return fd;
    },
    close: (fd) => void fds.delete(fd),
    read: (fd, buf, off, len, pos) => {
      const h = fds.get(fd);
      if (dirs.has(h.path)) E("EISDIR", -21);
      const f = tree.get(h.path).data, at = pos < 0 ? h.pos : pos, n = Math.max(0, Math.min(len, f.length - at));
      buf.set(f.subarray(at, at + n), off);
      if (pos < 0) h.pos += n;
      return n;
    },
    // TextDecoder and node's Buffer take no shared views: file data is copied out of a shared tree.
    readAll: (fd) => (shared ? tree.get(fds.get(fd).path).data.slice() : tree.get(fds.get(fd).path).data),
    readdir: (p) => {
      if (!dirs.has(p)) E(tree.has(p) ? "ENOTDIR" : "ENOENT", tree.has(p) ? -20 : -2);
      const pre = p === "/" ? "/" : p + "/", out = new Map();
      for (const k of [...tree.keys(), ...dirs]) if (k.startsWith(pre) && k !== p) { const n = k.slice(pre.length).split("/")[0]; out.set(n, dirs.has(pre + n) ? "dir" : "file"); }
      return [...out];
    },
    realpath: (p) => (st(p), p), readlink: () => E("EINVAL", -22),
    write: rofs, mkdir: rofs, mknod: rofs, unlink: rofs, rmdir: rofs, rename: rofs, chmod: rofs, fchmod: rofs, chown: rofs, fchown: rofs,
    utimes: rofs, futimes: rofs, fsync() {}, ftruncate: rofs, symlink: rofs, link: rofs, copyFile: rofs,
  };
}
