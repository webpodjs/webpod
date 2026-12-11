// 's WASI runner on host mode's VFS: the file system
// interface createWasi() takes, over the node-style VFS of impl-fs.js, so a wasm executable sees the same
// workspace as host node and the guest.
export function wasiFs(vfs) {
  const O = { RDONLY: 0, WRONLY: 1, RDWR: 2, CREAT: 0o100, EXCL: 0o200, TRUNC: 0o1000, NONBLOCK: 0o4000, NOFOLLOW: 0o400000 };
  const TYPE = { 0o100000: "file", 0o040000: "dir", 0o120000: "symlink", 0o020000: "char", 0o060000: "block", 0o010000: "fifo", 0o140000: "socket" };
  const ns = (ms) => BigInt(Math.round((ms ?? 0) * 1e6));
  const st = (s) => ({ type: TYPE[s.mode & 0o170000] ?? "unknown", mode: s.mode, dev: s.dev, ino: s.ino, nlink: s.nlink, size: Number(s.size), atimeNs: ns(s.atimeMs), mtimeNs: ns(s.mtimeMs), ctimeNs: ns(s.ctimeMs) });
  // WASI times are ns (bigint) or null (keep): the VFS takes seconds.
  const sec = (t, keep) => (t === null ? keep : Number(t) / 1e9);
  return {
    // (list: a WASI program walks directories, its stats may list one: P9Vfs.prefetchAt)
    stat: (p, follow) => st(vfs.stat(p, follow, true)),
    fstat: (h) => st(vfs.fstat(h)),
    // For reading, its first bytes and attributes with the open where the mount can.
    open: (p, f) => {
      const acc = f.fifo && f.write && !f.fifo.readable ? O.WRONLY : f.write ? O.RDWR : O.RDONLY;
      const flags = acc | (f.create ? O.CREAT : 0) | (f.excl ? O.EXCL : 0) | (f.trunc ? O.TRUNC : 0) | (f.follow ? 0 : O.NOFOLLOW) | (f.fifo?.nonblock ? O.NONBLOCK : 0);
      return !f.write && !f.create && !f.trunc && vfs.openAhead ? vfs.openAhead(p, flags) : vfs.open(p, flags, 0o666);
    },
    read: (h, buf, pos) => vfs.read(h, buf, 0, buf.length, pos),
    write: (h, buf, pos) => vfs.write(h, buf, 0, buf.length, pos),
    ftruncate: (h, n) => vfs.ftruncate(h, Number(n)),
    fsync: (h) => vfs.fsync(h),
    fsyncDir: (p) => { const h = vfs.open(p, O.RDONLY, 0); try { vfs.fsync(h); } finally { vfs.close(h); } },
    close: (h) => vfs.close(h),
    readdir: (p) => vfs.readdir(p).map(([name, type]) => ({ name, type: type === "dir" || type === "file" || type === "symlink" ? type : "unknown" })),
    mkdir: (p, m) => vfs.mkdir(p, m ?? 0o777),
    rmdir: (p) => vfs.rmdir(p),
    unlink: (p) => vfs.unlink(p),
    rename: (a, b) => vfs.rename(a, b),
    symlink: (t, p) => vfs.symlink(t, p),
    readlink: (p) => vfs.readlink(p),
    link: (a, b) => vfs.link(a, b),
    utimes: (p, follow, a, m) => { const s = vfs.stat(p, follow); vfs.utimes(p, sec(a, s.atimeMs / 1e3), sec(m, s.mtimeMs / 1e3), follow); },
    futimes: (h, a, m) => { const s = vfs.fstat(h); vfs.futimes(h, sec(a, s.atimeMs / 1e3), sec(m, s.mtimeMs / 1e3)); },
  };
}

// createWasi's stdio over a process's stdin pipe (pipe.js's PipeReader; null: at its end) and its output (the wasi
// Worker's too): a read blocks until data or the end, as a pipe's (nonblock: -1 when it would block), wait(ms)
// waits for either (poll_oneoff); want(bytes), if given, asks the owner for stdin before waiting on an empty pipe (the
// guest shim's stdin-want); tty, pipe and fstat are createWasi's (which of fds 0-2 are terminals, the others' file types,
// the stat of one that is a file); readable() whether a read would not wait now, asking nothing.
export function wasiStdio({ stdin, want, write, tty, pipe, fstat }) {
  const empty = () => !!stdin && stdin.available() === 0 && !stdin.closed();
  return {
    read: (buf, nonblock) => { if (!stdin) return 0; if (empty()) want?.(buf.length); return stdin.read(buf, nonblock); },
    wait: (ms) => { if (!stdin) return true; if (empty()) want?.(65536); return stdin.wait(ms); },
    available: () => stdin?.available() ?? 0,
    readable: () => !stdin || stdin.available() > 0 || stdin.closed(),
    closed: () => !stdin || stdin.closed(),
    write, tty, pipe, fstat,
  };
}
