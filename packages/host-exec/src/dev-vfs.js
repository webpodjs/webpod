// /dev for host processes: what programs open there without a guest behind them, as Linux's devices behave:
// null (reads end at once, writes go nowhere), zero (zeros), random and urandom (the browser's crypto.getRandomValues),
// tty (the process's terminal, its stdin and stdout or stderr, where it has one: else ENXIO, as without a controlling
// terminal). Character devices with Linux's numbers; nothing else is there, and nothing can be made there (EROFS,
// onWrite first: worker.js falls back to the guest then, as for the read-only tree).
const S_IFDIR = 0o040000, S_IFCHR = 0o020000;
const E = (code, errno) => { throw { code, errno }; };
const DEVICES = { null: [1, 3], zero: [1, 5], random: [1, 8], urandom: [1, 9], tty: [5, 0] };

/** host: { tty: [stdin, stdout, stderr] are terminals, write(fd, bytes) }, readTty(buf) -> n, random(buf) */
export function devVfs({ host, readTty, random, onWrite }) {
  const now = Date.now();
  const base = { dev: 5, uid: 0, gid: 0, blksize: 4096, size: 0, blocks: 0, atimeMs: now, mtimeMs: now, ctimeMs: now, birthtimeMs: now };
  const name = (p) => (p === "/dev" ? "" : p.startsWith("/dev/") && !p.slice(5).includes("/") ? p.slice(5) : null);
  const st = (p) => {
    const n = name(p);
    if (n === "") return { ...base, mode: S_IFDIR | 0o755, nlink: 2, ino: 1, rdev: 0, size: 4096, isDir: true };
    const d = n !== null && DEVICES[n];
    if (!d) E(name(p) === null && p.startsWith("/dev/") ? "ENOTDIR" : "ENOENT", name(p) === null && p.startsWith("/dev/") ? -20 : -2);
    return { ...base, mode: S_IFCHR | 0o666, nlink: 1, ino: 2 + Object.keys(DEVICES).indexOf(n), rdev: (d[0] << 8) | d[1], isDir: false };
  };
  const fds = new Map();
  let next = 10;
  const rofs = (p) => { onWrite?.(p); E("EROFS", -30); };
  const exists = (p) => { try { st(p); return true; } catch { return false; } };
  const create = (p) => (exists(p) ? E("EEXIST", -17) : name(p) === null ? E("ENOENT", -2) : rofs(p));
  const change = (p) => (exists(p) ? rofs(p) : E("ENOENT", -2));
  // The terminal's fd to write to: stdout's, else stderr's (a program that writes its prompt to /dev/tty while its
  // stdout is a pipe).
  const ttyOut = () => (host.tty[1] ? 1 : 2);
  return {
    stat: (p) => st(p), fstat: (fd) => st(fds.get(fd).path), access: (p) => void st(p),
    open: (p, flags) => {
      const s = st(p);
      if (flags & 0o100 && flags & 0o200) E("EEXIST", -17);
      if (s.isDir && flags & 3) E("EISDIR", -21);
      if (p === "/dev/tty" && !host.tty.some(Boolean)) E("ENXIO", -6);
      const fd = next++;
      fds.set(fd, { path: p });
      return fd;
    },
    close: (fd) => void fds.delete(fd),
    pathOf: (fd) => fds.get(fd)?.path ?? null,
    read: (fd, buf, off, len) => {
      const p = fds.get(fd).path, view = buf.subarray(off, off + len);
      if (p === "/dev") E("EISDIR", -21);
      if (p === "/dev/null") return 0;
      if (p === "/dev/zero") { view.fill(0); return len; }
      if (p === "/dev/tty") return readTty(view);
      random(view);
      return len;
    },
    readAll: (fd) => { const p = fds.get(fd).path; if (p === "/dev") E("EISDIR", -21); if (p === "/dev/null") return new Uint8Array(0); E("EINVAL", -22); },
    write: (fd, buf, off, len) => {
      const p = fds.get(fd).path;
      if (p === "/dev") E("EISDIR", -21);
      if (p === "/dev/tty") host.write(ttyOut(), buf.subarray(off, off + len));
      return len;
    },
    readdir: (p) => { if (name(p) !== "") st(p).isDir || E("ENOTDIR", -20); return Object.keys(DEVICES).map((n) => [n, "char"]); },
    realpath: (p) => (st(p), p), readlink: (p) => (st(p), E("EINVAL", -22)),
    mkdir: create, mknod: create, symlink: (t, p) => create(p), link: (a, p) => create(p), copyFile: (a, p) => (exists(p) ? rofs(p) : create(p)),
    unlink: change, rmdir: change, chmod: change, chown: change, utimes: change, rename: (a, b) => (exists(a) ? rofs(b) : E("ENOENT", -2)),
    fchmod: () => rofs(), fchown: () => rofs(), futimes: () => {}, ftruncate: () => {}, fsync() {},
  };
}
