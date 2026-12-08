// node-pty's native binding (its pty.node: fork, open, process, resize; substitutes.js), on a terminal of the guest's.
// fork starts the program there (worker.js host.spawn's pty: the agent's pty, as pod.spawn's), and gives node-pty's own
// JS (lib/unixTerminal.js, as it is) a master fd of this process's: tty.ReadStream of it reads the terminal's output
// (tty_wrap's TTY, impl-tty.js), fs.write to it and the stream's writes are the terminal's input, pty.resize its size;
// process.kill of the pid signals the program's process group in the guest. Its output is taken as the stream hands it
// to the program: a paused stream (pause(), handleFlowControl's XOFF) takes none, and the controller sends no more than
// its window ahead (out-ack), so the program waits on its writes, as on a terminal nobody reads. At the program's end
// the stream ends once its output is read, then onexit(code, signal). No guest (a host-only pod): fork throws.

const UV_EOF = -4095, S_IFCHR = 0o020000;
const fail = (code, errno) => { throw { code, errno }; };

export function nodePtyBinding(ctx) {
  const host = ctx.host;
  // fd -> its master, which tty_wrap's TTY of the fd reads (impl-tty.js)
  const masters = (ctx.ptyMasters ??= new Map());
  let ptys = 0;
  const signum = (name) => (name ? (ctx.requireBuiltin("os").constants.signals[name] ?? 0) : 0);
  const master = (fd) => masters.get(fd) ?? fail("EBADF", -9);
  // The master fds' file system (MountVfs: fs.write, fstat and close of them): a character device, written only.
  const vfs = {
    write: (fd, buf, off, len) => { master(fd).write(buf.slice(off, off + len)); return len; },
    read: () => fail("EAGAIN", -11),
    fstat: (fd) => (master(fd), { dev: 5, ino: fd, mode: S_IFCHR | 0o620, nlink: 1, uid: 0, gid: 0, rdev: (5 << 8) | 2, size: 0, blksize: 4096, blocks: 0, atimeMs: 0, mtimeMs: 0, ctimeMs: 0, birthtimeMs: 0, isDir: false }),
    close: (fd) => masters.get(fd)?.closeFd(),
    fsync() {},
  };
  // ["K=V", ...] (node-pty's parsedEnv) or an object.
  const envOf = (env) => (Array.isArray(env) ? Object.fromEntries(env.map((kv) => { const s = String(kv), i = s.indexOf("="); return i < 0 ? [s, ""] : [s.slice(0, i), s.slice(i + 1)]; })) : { ...env });
  return {
    fork(file, args, env, cwd, cols, rows, ...rest) {
      // (0.10's fork has no helperPath: the exit callback is its last argument either way)
      const onexit = rest.reverse().find((f) => typeof f === "function");
      if (host.noGuest) throw new Error("node-pty: a terminal's program runs in the guest, and this pod has none (guest: false)");
      const m = { tty: null, queue: [], ended: false, exited: false, ttyClosed: false, cols: cols | 0 || 80, rows: rows | 0 || 24, title: String(file).split("/").pop() };
      let fd = -1;
      const child = host.spawn({ file: String(file), args: (args ?? []).map(String), cwd: cwd || host.cwd, env: envOf(env ?? {}), stdio: ["pipe", "pipe", "pipe"], pty: { cols: m.cols, rows: m.rows } }, {
        ondata: (k, bytes, took) => ctx.loop.callback(() => (k === 1 ? m.data(bytes, took) : took?.(bytes.length))),
        onend: (k) => ctx.loop.callback(() => { if (k === 1) m.end(); }),
        onexit: (code, signal) => ctx.loop.callback(() => m.exit(code, signal)),
      });
      if (child.error) throw new Error("node-pty: cannot start " + file + " (errno " + child.error + ")");
      // Its output: to the stream once there is one (what its program does not take holds the rest back), nowhere once
      // the stream is closed.
      m.data = (bytes, took) => { if (m.ttyClosed) took?.(bytes.length); else if (m.tty) m.tty.deliver(bytes, took); else m.queue.push([bytes, took]); };
      m.end = () => { if (m.ended) return; m.ended = true; if (m.tty) m.tty.deliver(UV_EOF); };
      m.exit = (code, signal) => { m.end(); if (m.exited) return; m.exited = true; onexit?.(code ?? 0, signum(signal)); };
      m.write = (bytes) => { if (!m.exited) child.write(0, bytes); };
      m.resize = (c, r) => { m.cols = c | 0; m.rows = r | 0; child.resize(m.cols, m.rows); };
      m.attach = (tty) => {
        m.tty = tty;
        for (const [b, took] of m.queue.splice(0)) tty.deliver(b, took);
        if (m.ended) tty.deliver(UV_EOF);
      };
      // The TTY's close is the fd's (libuv's uv_tty closes it).
      m.closeTty = () => {
        m.ttyClosed = true; m.tty = null;
        for (const [b, took] of m.queue.splice(0)) took?.(b.length);
        masters.delete(fd); host.vfs.fds.delete(fd);
      };
      m.closeFd = () => { if (!m.tty) { m.ttyClosed = true; masters.delete(fd); } };
      fd = host.vfs.nextFd++;
      host.vfs.fds.set(fd, { v: vfs, inner: fd });
      masters.set(fd, m);
      return { fd, pid: child.pid, pty: "/dev/pts/" + ptys++ };
    },
    open() { throw new Error("node-pty: open() (a terminal without a process) is not supported on the host"); },
    // (the terminal's foreground process: the program it started, as node-pty names it without one)
    process: (fd) => masters.get(fd)?.title ?? "",
    resize: (fd, cols, rows) => {
      const m = masters.get(fd);
      if (!m) throw new Error("ioctl(2) failed, EBADF");
      m.resize(cols, rows);
    },
  };
}
