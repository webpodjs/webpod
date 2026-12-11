// WASI preview1 for webpod's host-side runner.
// Environment-agnostic: the file system and stdio are injected, so the same code runs in a page
// Worker (backend: 9P session on the FS Worker / agent slow path) and natively in node (backend:
// node:fs, used to benchmark the shim itself). Paths seen by the program are guest paths.
// Its fds are open file descriptions: a dup shares one, the last close of it
// closes it; wasix-lite.js's imports (fd_dup, fd_pipe, ...) use them through core.

const E = { SUCCESS: 0, ACCES: 2, AGAIN: 6, BADF: 8, BUSY: 10, EXIST: 20, FBIG: 22, INVAL: 28, IO: 29,
  INTR: 27, ISDIR: 31, LOOP: 32, MFILE: 33, MLINK: 34, NAMETOOLONG: 37, NOENT: 44, NOMEM: 48, NOSPC: 51, NOSYS: 52,
  NOTDIR: 54, NOTEMPTY: 55, NOTSUP: 58, NOTTY: 59, NXIO: 60, PERM: 63, PIPE: 64, RANGE: 68, ROFS: 69, SPIPE: 70, SRCH: 71, XDEV: 75 };
const CODES = { EACCES: E.ACCES, EAGAIN: E.AGAIN, EBADF: E.BADF, EBUSY: E.BUSY, EEXIST: E.EXIST, EFBIG: E.FBIG,
  EINVAL: E.INVAL, EIO: E.IO, EISDIR: E.ISDIR, ELOOP: E.LOOP, EMFILE: E.MFILE, EMLINK: E.MLINK,
  ENAMETOOLONG: E.NAMETOOLONG, ENOENT: E.NOENT, ENOMEM: E.NOMEM, ENOSPC: E.NOSPC, ENOSYS: E.NOSYS,
  ENOTDIR: E.NOTDIR, ENOTEMPTY: E.NOTEMPTY, ENOTSUP: E.NOTSUP, EOPNOTSUPP: E.NOTSUP, ENOTTY: E.NOTTY, ENXIO: E.NXIO,
  EPERM: E.PERM, EPIPE: E.PIPE, ERANGE: E.RANGE, EROFS: E.ROFS, ESPIPE: E.SPIPE, EXDEV: E.XDEV };
const FT = { unknown: 0, block: 1, char: 2, dir: 3, file: 4, socket_dgram: 5, socket: 6, socket_stream: 6, symlink: 7, fifo: 0 };
const ALL_RIGHTS = 0x1fffffffn;
// poll_oneoff on several pipes: the slice each gets by turns.
const POLL_SLICE_MS = 5;
// A terminal's or a pipe's: without FD_SEEK and FD_TELL (wasi-libc's isatty: a character device that does not seek).
const STREAM_RIGHTS = ALL_RIGHTS & ~0x24n;
// FD_READ, FD_WRITE, FD_READDIR: what wasi-libc's fcntl(F_GETFL) reads O_RDONLY, O_WRONLY and O_RDWR from.
const RIGHT_READ = 0x2n, RIGHT_WRITE = 0x40n, RIGHT_READDIR = 0x4000n;
// A socket's: a stream's, and SOCK_ACCEPT.
const SOCKET_RIGHTS = STREAM_RIGHTS | 0x20000000n;

export class WasiExit extends Error {
  constructor(code, signal = null) { super(signal ? "signal " + signal : "exit " + code); this.code = code; this.signal = signal; }
}

function errno(e) {
  if (e instanceof WasiExit) throw e;
  if (typeof e?.wasi === "number") return e.wasi;
  const c = CODES[e?.code];
  if (c !== undefined) return c;
  throw e; // a bug in the shim or the backend, not a program error
}

const enc = new TextEncoder();
const dec = new TextDecoder();
// Taken at load: host node's bootstrap replaces the global with its own.
const webCrypto = globalThis.crypto;

function join(dir, p) {
  if (p.startsWith("/")) return p;
  if (p === "" || p === ".") return dir;
  return (dir.endsWith("/") ? dir : dir + "/") + p;
}

/**
 * @param {object} o
 * @param {string[]} o.args argv, argv[0] included
 * @param {Record<string,string>} o.env
 * @param {string} o.cwd guest cwd (absolute)
 * @param {object} o.fs sync backend: stat, open, fstat, read, write, ftruncate, fsync, close, readdir,
 *   mkdir, rmdir, unlink, rename, symlink, readlink, link, utimes, futimes; optional fsyncDir(path), a directory's
 *   fsync. Errors carry .code (ENOENT ...).
 * @param {object} o.stdio { read(u8, nonblock) -> n (0 at EOF, -1 would block), wait(ms) -> stdin readable,
 *   write(fd, u8), tty: [fds 0-2 are terminals], pipe: the file type of the others, or one for each, fstat(fd): the stat
 *   of one that is a file (as o.fs.fstat's; null: none) }. wait is optional (stdin then always counts as readable); pipe
 * is "unknown" by default (wasmtime's: p1 has no FIFO; node's uvwasi says "socket").
 * @param {(ns: bigint) => void} [o.sleep] blocks the thread (Atomics.wait in a Worker)
 * @param {() => void} [o.onYield] called by sched_yield (impl-wasi.js: a napi-rs substitute's thread spawns)
 * @param {[string, string][]} [o.preopens] the preopened directories, [guest name, absolute path] (default "/" alone, and
 * o.cwd as $PWD: p1 has no current directory, wasi-libc starts at "/"; with "." preopened too it takes an absolute path
 * for one below "." (both are "" to it))
 * @param {object} [o.hooks] wasix-lite.js's, read at each call: afterCall() after every import (its signals), onPipe() at
 *   a write to a pipe whose reader is gone (SIGPIPE; the write fails with EPIPE if the program goes on); kinds, open file
 * descriptions of other kinds, each { rw(d, iovs, write, pos) -> bytes, close(d),
 *   stat(d) -> { type }, waiter(d, tag) -> null when ready, else (ms) => wait, event(d, tag) -> { n, hangup, error } }
 *   (iovs: [ptr, len] pairs; tag: poll_oneoff's FD_READ 1, FD_WRITE 2; errors thrown as { wasi }); and sock_accept,
 *   sock_recv, sock_send, sock_shutdown, preview 1's socket calls (ENOSYS without them)
 * @param {boolean} [o.async] the process side of a WASIX program with threads: this table is the
 *   process's, its calls come from the threads, and nothing here may wait. A call that would (a pipe's read or write, a
 *   socket's, stdin, poll_oneoff, the owner's credit) is a generator (core.gens) that yields what it waits for,
 *   { ready() -> boolean, end? (ms, o.now's: then it is resumed with false) }, and is resumed with true once ready; a
 *   call of the process side's (wasix-lite.js, wasix-sock.js) yields { call }. stdio.full(fd, n) then says that a write
 *   of n bytes waits for the owner, stdio.readable() that stdin has bytes or its end.
 * @param {() => number} [o.now] the monotonic clock, ms (performance.now(): a Worker's own; a process with threads has
 *   one for all of them)
 */
export function createWasi(o) {
  let mem, instance = null;
  let cwd = o.cwd ?? "/";
  const u8 = () => new Uint8Array(mem.buffer);
  const dv = () => new DataView(mem.buffer);
  // A copy: TextDecoder rejects views of shared memory (wasi-threads).
  const str = (p, n) => dec.decode(u8().slice(p, p + n));
  // fd -> { d, cloexec, pre }: d its open file description, shared by the fds a dup made of one (d.refs) and closed
  // with the last of them: stdio { n } (the process's fd n), dir { path }, file { h, pos, append, ... }, pipe { r, w,
  // holders } (wasix-lite.js's fd_pipe: a PipeReader or a PipeWriter; holders, an Int32Array on a SharedArrayBuffer, the
  // processes that hold its write end [0] and its read end [1]: its children too, so that the last one's close
  // is the end, EOF or EPIPE). Flags of the description: append, nonblock.
  const fds = new Map();
  const install = (fd, d, extra) => { d.refs = (d.refs ?? 0) + 1; fds.set(fd, { d, cloexec: false, ...extra }); return fd; };
  const release = (d) => {
    if (--d.refs > 0) return;
    if (d.kind === "file") o.fs.close(d.h);
    else if (d.kind === "pipe") closePipe(d);
    else kindOf(d)?.close(d);
  };
  // A description of another kind (o.hooks.kinds: a socket), or undefined.
  const kindOf = (d) => (d && d.kind !== "stdio" && d.kind !== "dir" && d.kind !== "file" && d.kind !== "pipe" ? o.hooks?.kinds?.[d.kind] : undefined);
  /** The fd's entry out of the table, its description released. */
  const drop = (fd) => { const e = fds.get(fd); if (!e) return false; fds.delete(fd); release(e.d); return true; };
  /** The lowest fd not in use from min on (dup, pipe), as POSIX allocates them. */
  const lowest = (min = 0) => { let fd = min; while (fds.has(fd)) fd++; return fd; };
  for (let n = 0; n < 3; n++) install(n, { kind: "stdio", n });
  // A pipe end this process no longer holds: closed once no process does.
  function closePipe(d) {
    if (d.r && (!d.holders || Atomics.sub(d.holders, 1, 1) === 1)) d.r.close();
    if (d.w && (!d.holders || Atomics.sub(d.holders, 0, 1) === 1)) d.w.close();
  }
  // fd 3 = "/", and the cwd as $PWD (a program linked with webpod's crt-cwd.o, or Go's runtime, starts there). o.preopens
  // instead: node:wasi's, [name, dir] pairs, and its environment as given.
  let nextFd = 3;
  const alloc = () => { while (fds.has(nextFd)) nextFd++; return nextFd++; };
  for (const [pre, path] of o.preopens ?? [["/", "/"]]) install(alloc(), { kind: "dir", path }, { pre });
  if (!o.preopens && o.cwd && o.env.PWD === undefined) o.env = { ...o.env, PWD: o.cwd };
  // fds 0-2 as a program tells them apart: a terminal is a character device that does not seek, anything else is
  // o.stdio.pipe's, which seeks if a file or a device (/dev/null); so is a file opened at /dev/tty a terminal.
  const stdioType = (n) => (o.stdio.tty?.[n] ? "char" : (Array.isArray(o.stdio.pipe) ? o.stdio.pipe[n] : o.stdio.pipe) ?? "unknown");
  const streams = (f) => (f.kind === "stdio" ? !!o.stdio.tty?.[f.n] || !["file", "char"].includes(stdioType(f.n)) : f.kind === "pipe" || !!f.tty || !!kindOf(f));
  const sleep = o.sleep ?? ((ns) => { const end = performance.now() + Number(ns) / 1e6; while (performance.now() < end); });
  const now = o.now ?? (() => performance.now());
  const async = !!o.async;
  // A generator run to its end where nothing waits by yielding (this thread's own calls: they wait in place).
  const run = (g) => { const r = g.next(); if (!r.done) throw new Error("wasi: a call waited outside the process side"); return r.value; };

  const get = (fd) => fds.get(fd)?.d;
  const dirPath = (fd) => { const f = get(fd); if (!f) throw { wasi: E.BADF }; if (f.kind !== "dir") throw { wasi: E.NOTDIR }; return f.path; };
  const iovs = (ptr, n) => { const d = dv(); const out = []; for (let i = 0; i < n; i++) out.push([d.getUint32(ptr + i * 8, true), d.getUint32(ptr + i * 8 + 4, true)]); return out; };

  // __wasi_filestat_t. Its padding after filetype (17 to 23) carries the file's permission bits, a runner's extension of
  // ours: at 20 a u32, 0x80000000 |
  // (st_mode & 07777), 0 when they are not known. The padding is zeroed otherwise.
  function putStat(ptr, s) {
    const d = dv();
    d.setBigUint64(ptr, BigInt(s.dev ?? 0), true);
    d.setBigUint64(ptr + 8, BigInt(s.ino ?? 0), true);
    d.setUint8(ptr + 16, FT[s.type] ?? 0);
    for (let k = 17; k < 20; k++) d.setUint8(ptr + k, 0);
    d.setUint32(ptr + 20, s.mode === undefined ? 0 : (0x80000000 | (s.mode & 0o7777)) >>> 0, true);
    d.setBigUint64(ptr + 24, BigInt(s.nlink ?? 1), true);
    d.setBigUint64(ptr + 32, BigInt(s.size ?? 0), true);
    d.setBigUint64(ptr + 40, BigInt(s.atimeNs ?? 0), true);
    d.setBigUint64(ptr + 48, BigInt(s.mtimeNs ?? 0), true);
    d.setBigUint64(ptr + 56, BigInt(s.ctimeNs ?? 0), true);
  }

  const wrap = (fn) => (...a) => { try { return fn(...a) ?? E.SUCCESS; } catch (e) { return errno(e); } };

  // A pipe's write of l bytes at b on the process side (async): all of them, as a blocking write, each wait yielded; what
  // went before a signal's EINTR (thrown in at a yield), a short write.
  function* writeAll(end, b, l) {
    let off = 0;
    try {
      while (off < l) {
        const n = end.writeSync(u8().slice(b + off, b + l), true);
        if (n === -2) return off > 0 ? off : -2;
        if (n > 0) { off += n; continue; }
        yield { ready: () => end.free() > 0 || end.readerClosed() };
      }
    } catch (e) { if (off > 0 && e?.wasi === E.INTR) return off; throw e; }
    return off;
  }
  // fd_read / fd_write and their p- forms: a generator (o.async), run to its end in place otherwise.
  function* rw(fd, iovPtr, iovCnt, nPtr, pos, write) {
    const f = get(fd);
    if (!f) return E.BADF;
    let total = 0;
    if (f.kind === "stdio") {
      for (const [b, l] of iovs(iovPtr, iovCnt)) {
        // (a wait for the owner a signal ended: what went before it, a short write)
        if (write) {
          if (async && total === 0 && o.stdio.full?.(f.n, l)) yield { ready: () => !o.stdio.full(f.n, l) };
          try { o.stdio.write(f.n, u8().slice(b, b + l)); } catch (e) { if (total > 0 && e?.wasi === E.INTR) break; throw e; }
          total += l;
        } else {
          let n = o.stdio.read(u8().subarray(b, b + l), (f.nonblock && total === 0) || async);
          // (the process side: the first bytes waited for, as a pipe's)
          while (async && n < 0 && total === 0 && !f.nonblock) { yield { ready: () => o.stdio.readable() }; n = o.stdio.read(u8().subarray(b, b + l), true); }
          if (n < 0) { if (total > 0) break; return E.AGAIN; }
          total += n; if (n < l) break;
          if (o.stdio.wait && !(async ? o.stdio.readable() : o.stdio.wait(0))) break; // a short read, like a pipe
        }
      }
    } else if (f.kind === "pipe") {
      if (pos !== undefined) return E.SPIPE;
      const end = write ? f.w : f.r;
      if (!end) return E.BADF;
      for (const [b, l] of iovs(iovPtr, iovCnt)) {
        if (l === 0) continue;
        // Blocks for the first bytes (unless nonblock), then takes what there is: a pipe's short read and write.
        const nb = f.nonblock || total > 0;
        let n;
        if (!async) n = write ? end.writeSync(u8().slice(b, b + l), nb) : end.read(u8().subarray(b, b + l), nb);
        else if (write) n = nb ? end.writeSync(u8().slice(b, b + l), true) : yield* writeAll(end, b, l);
        else for (;;) {
          n = end.read(u8().subarray(b, b + l), true);
          if (n !== -1 || nb) break;
          yield { ready: () => end.available() > 0 || end.closed() };
        }
        if (n === -2) { if (total > 0) break; o.hooks?.onPipe?.(); return E.PIPE; }
        if (n < 0) { if (total > 0) break; return E.AGAIN; }
        total += n;
        if (n < l) break;
      }
    } else if (f.kind === "file") {
      let p = pos ?? (write && f.append ? o.fs.fstat(f.h).size : f.pos);
      for (const [b, l] of iovs(iovPtr, iovCnt)) {
        if (l === 0) continue;
        const n = write ? o.fs.write(f.h, u8().subarray(b, b + l), p) : o.fs.read(f.h, u8().subarray(b, b + l), p);
        total += n; p += n;
        if (n < l) break;
      }
      if (pos === undefined) f.pos = p;
    } else if (kindOf(f)) total = yield* kindOf(f).rw(f, iovs(iovPtr, iovCnt), write, pos);
    else return f.kind === "dir" ? E.ISDIR : E.BADF;
    dv().setUint32(nPtr, total, true);
  }
  // A generator's errors as the errno it returns (wrap's).
  const wrapGen = (g) => function* (...a) { try { return (yield* g(...a)) ?? E.SUCCESS; } catch (e) { return errno(e); } };

  function times(fst, a, m) {
    const now = BigInt(Date.now()) * 1000000n;
    return [fst & 2 ? now : fst & 1 ? a : null, fst & 8 ? now : fst & 4 ? m : null];
  }

  // What a subscription waits for, or null once it is ready: stdin (any fd of its description) and a pipe's ends
  // can be "not ready"; files, directories and output always are.
  // (quiet: stdin looked at without asking its owner for more, the process side's checks after the first)
  const waiter = (x, quiet) => {
    if (x.tag === 0) return null;
    const f = get(x.fd);
    if (kindOf(f)) return kindOf(f).waiter(f, x.tag);
    if (f?.kind === "stdio" && f.n === 0 && x.tag === 1) return o.stdio.wait && !(quiet ? o.stdio.readable() : o.stdio.wait(0)) ? (ms) => o.stdio.wait(ms) : null;
    if (f?.kind === "pipe" && x.tag === 1 && f.r && !(f.r.available() > 0 || f.r.closed())) return (ms) => f.r.wait(ms);
    if (f?.kind === "pipe" && x.tag === 2 && f.w && !(f.w.free() > 0 || f.w.readerClosed())) return (ms) => f.w.waitRoom(ms);
    return null;
  };

  // poll_oneoff (a generator: rw's).
  function* poll(inp, outp, nsubs, neventsPtr) {
    const d = dv();
    const subs = [];
    let minTimeout = null;
    for (let i = 0; i < nsubs; i++) {
      const s = inp + i * 48, ud = d.getBigUint64(s, true), tag = d.getUint8(s + 8);
      if (tag === 0) {
        let t = d.getBigUint64(s + 24, true);
        if (d.getUint16(s + 40, true) & 1) t -= BigInt(Math.round(now() * 1e6));
        if (t < 0n) t = 0n;
        subs.push({ ud, tag, t });
        if (minTimeout === null || t < minTimeout) minTimeout = t;
      } else subs.push({ ud, tag, fd: d.getUint32(s + 16, true) });
    }
    const fired = yield* pollSubs(subs, minTimeout);
    let events = 0;
    for (const { x, error, n, hangup } of fired) {
      const e = outp + events++ * 32;
      d.setBigUint64(e, x.ud, true); d.setUint16(e + 8, error, true); d.setUint8(e + 10, x.tag);
      d.setBigUint64(e + 16, BigInt(n), true); d.setUint16(e + 24, hangup ? 1 : 0, true);
    }
    d.setUint32(neventsPtr, events, true);
  }
  /**
   * The readiness of subscriptions (poll_oneoff's, wasix-lite.js's epoll_wait): subs [{ tag: 0 (a clock), t } | { tag:
   * 1 (read) | 2 (write), fd }], minTimeout ns (a BigInt) or null (none: no end); waits (yields, async) until one is
   * ready or the time is up. What fired: [{ x (its sub), error (an errno), n (bytes there, room), hangup }].
   */
  function* pollSubs(subs, minTimeout) {
    const readyNow = (quiet) => subs.filter((x) => x.tag !== 0 && !waiter(x, quiet));
    let fired = readyNow();
    if (fired.length === 0 && async) {
      // (the process side: what it waits for yielded, resumed once one is ready or the time is up)
      const end = minTimeout === null ? Infinity : now() + Number(minTimeout) / 1e6;
      yield { ready: () => readyNow(true).length > 0, end };
      fired = readyNow(true);
      if (fired.length === 0) fired = subs.filter((x) => x.tag === 0 && x.t === minTimeout);
    } else if (fired.length === 0) {
      const waits = subs.map(waiter).filter(Boolean);
      const end = minTimeout === null ? Infinity : performance.now() + Number(minTimeout) / 1e6;
      // Several: a slice on each by turns (a thread waits on one address at a time). One may come back before it is
      // ready or the time is up (a WASIX thread's waits are slices too, for its signals: pipe.js setWaitHook).
      // One that is ready since the first look has no waiter now: no wait (a socket's connect that ended in between
      // was slept through to the clock's timeout: CPython's urllib). The clock alone: its sleep.
      const fds = subs.filter((x) => x.tag !== 0).length;
      if (waits.length && waits.length === fds) for (let i = 0; fired.length === 0 && performance.now() < end; i++) { waits[i % waits.length](waits.length > 1 ? Math.min(POLL_SLICE_MS, end - performance.now()) : end - performance.now()); fired = readyNow(); }
      else if (!fds && minTimeout !== null) sleep(minTimeout);
      fired = readyNow();
      if (fired.length === 0) fired = subs.filter((x) => x.tag === 0 && x.t === minTimeout);
    }
    return fired.map((x) => {
      const f = x.tag === 0 ? null : get(x.fd);
      if (x.tag === 0) return { x, error: 0, n: 0, hangup: false };
      // (another kind's: its own; a socket's error, a failed connect's, one that was reset)
      if (kindOf(f)) { const ev = kindOf(f).event(f, x.tag); return { x, error: ev.error ?? 0, n: ev.n ?? 0, hangup: !!ev.hangup }; }
      const stdin = f?.kind === "stdio" && f.n === 0 && x.tag === 1, pipe = f?.kind === "pipe";
      const n = stdin && o.stdio.available ? o.stdio.available() : pipe && x.tag === 1 && f.r ? f.r.available() : pipe && x.tag === 2 && f.w ? f.w.free() : 1;
      const hangup = stdin ? !!o.stdio.closed?.() : pipe ? (x.tag === 1 ? !!f.r?.closed() : !!f.w?.readerClosed()) : false;
      // A pipe's end the other one left, with nothing to read: EPIPE (Linux's POLLHUP; for a write end its POLLOUT and
      // POLLERR, which libwebpod-wasix's poll makes of it, wasi-libc's a POLLHUP). With bytes left: those, and hang-up.
      const broken = pipe && hangup && (x.tag === 2 || f.r.available() === 0);
      return { x, error: !f ? E.BADF : broken ? E.PIPE : 0, n, hangup };
    });
  }

  const imp = {
    args_sizes_get: (c, s) => { dv().setUint32(c, o.args.length, true); dv().setUint32(s, o.args.reduce((t, a) => t + enc.encode(a).length + 1, 0), true); },
    args_get: (argv, buf) => { for (const a of o.args) { dv().setUint32(argv, buf, true); argv += 4; const b = enc.encode(a + "\0"); u8().set(b, buf); buf += b.length; } },
    environ_sizes_get: (c, s) => { const e = Object.entries(o.env); dv().setUint32(c, e.length, true); dv().setUint32(s, e.reduce((t, [k, v]) => t + enc.encode(k + "=" + v).length + 1, 0), true); },
    environ_get: (envp, buf) => { for (const [k, v] of Object.entries(o.env)) { dv().setUint32(envp, buf, true); envp += 4; const b = enc.encode(k + "=" + v + "\0"); u8().set(b, buf); buf += b.length; } },
    clock_res_get: (id, p) => { dv().setBigUint64(p, 1000n, true); },
    clock_time_get: (id, _prec, p) => {
      const ns = id === 0 ? BigInt(Date.now()) * 1000000n + BigInt(Math.floor((performance.now() % 1) * 1e6))
        : BigInt(Math.round(now() * 1e6));
      dv().setBigUint64(p, ns, true);
    },
    fd_advise: () => {}, fd_allocate: () => E.NOTSUP,
    // A preopen stays (wasi-libc resolves paths through it); fds 0 to 2 close as any other.
    fd_close: wrap((fd) => { const e = fds.get(fd); if (!e) return E.BADF; if (!e.pre) drop(fd); }),
    // A directory's too (its entries made durable: a file renamed into place, then its directory synced), where the
    // backend has fsyncDir.
    fd_datasync: wrap((fd) => { const f = get(fd); if (f?.kind === "file") o.fs.fsync(f.h); else if (f?.kind === "dir") o.fs.fsyncDir?.(f.path); }),
    fd_sync: wrap((fd) => { const f = get(fd); if (f?.kind === "file") o.fs.fsync(f.h); else if (f?.kind === "dir") o.fs.fsyncDir?.(f.path); }),
    fd_fdstat_get: wrap((fd, p) => {
      const f = get(fd); if (!f) return E.BADF;
      const d = dv();
      const k = kindOf(f);
      d.setUint8(p, FT[k ? k.stat(f).type : f.kind === "dir" ? "dir" : f.kind === "stdio" ? stdioType(f.n) : f.kind === "pipe" ? "socket" : f.char ? "char" : "file"] ?? 0);
      d.setUint16(p + 2, (f.append ? 1 : 0) | (f.nonblock ? 4 : 0), true);
      // A file's as it was opened, a pipe end's its way's.
      const most = k ? SOCKET_RIGHTS : streams(f) ? STREAM_RIGHTS : ALL_RIGHTS;
      const rights = f.kind === "pipe" ? most & (f.r ? ~RIGHT_WRITE : ~(RIGHT_READ | RIGHT_READDIR)) : f.rights !== undefined ? f.rights & most : most;
      d.setBigUint64(p + 8, rights, true); d.setBigUint64(p + 16, rights, true);
    }),
    fd_fdstat_set_flags: wrap((fd, fl) => { const f = get(fd); if (!f) return E.BADF; f.append = !!(fl & 1); f.nonblock = !!(fl & 4); }),
    fd_fdstat_set_rights: () => {},
    fd_filestat_get: wrap((fd, p) => {
      const f = get(fd); if (!f) return E.BADF;
      if (f.kind === "file") putStat(p, o.fs.fstat(f.h));
      else if (f.kind === "dir") putStat(p, o.fs.stat(f.path, true));
      else if (f.kind === "pipe") putStat(p, { type: "socket" });
      else if (kindOf(f)) putStat(p, kindOf(f).stat(f));
      else putStat(p, o.stdio.fstat?.(f.n) ?? { type: stdioType(f.n) });
    }),
    fd_filestat_set_size: wrap((fd, size) => { const f = get(fd); if (f?.kind !== "file") return E.BADF; o.fs.ftruncate(f.h, Number(size)); }),
    fd_filestat_set_times: wrap((fd, a, m, fst) => { const f = get(fd); if (!f) return E.BADF; const [at, mt] = times(fst, a, m); f.kind === "file" ? o.fs.futimes(f.h, at, mt) : o.fs.utimes(f.path, true, at, mt); }),
    fd_pread: wrap((fd, iov, n, off, np) => run(rw(fd, iov, n, np, Number(off), false))),
    fd_pwrite: wrap((fd, iov, n, off, np) => run(rw(fd, iov, n, np, Number(off), true))),
    fd_read: wrap((fd, iov, n, np) => run(rw(fd, iov, n, np, undefined, false))),
    fd_write: wrap((fd, iov, n, np) => run(rw(fd, iov, n, np, undefined, true))),
    fd_prestat_get: (fd, p) => { const e = fds.get(fd); if (!e?.pre) return E.BADF; dv().setUint8(p, 0); dv().setUint32(p + 4, enc.encode(e.pre).length, true); },
    fd_prestat_dir_name: (fd, p, n) => { const e = fds.get(fd); if (!e?.pre) return E.BADF; u8().set(enc.encode(e.pre).subarray(0, n), p); },
    fd_readdir: wrap((fd, buf, len, cookie, usedPtr) => {
      const f = get(fd); if (f?.kind !== "dir") return E.NOTDIR;
      if (cookie === 0n || !f.entries) f.entries = [{ name: ".", type: "dir", ino: 0 }, { name: "..", type: "dir", ino: 0 }, ...o.fs.readdir(f.path)];
      let used = 0;
      const m = u8(), d = dv();
      for (let i = Number(cookie); i < f.entries.length && used < len; i++) {
        const e = f.entries[i], name = enc.encode(e.name), ent = new Uint8Array(24 + name.length), ed = new DataView(ent.buffer);
        ed.setBigUint64(0, BigInt(i + 1), true); ed.setBigUint64(8, BigInt(e.ino ?? 0), true);
        ed.setUint32(16, name.length, true); ed.setUint8(20, FT[e.type] ?? 0); ent.set(name, 24);
        const n = Math.min(ent.length, len - used);
        m.set(ent.subarray(0, n), buf + used); used += n;
      }
      d.setUint32(usedPtr, used, true);
    }),
    // Preview 1's: from goes to to (closed first), from is no more (Wasmer's WASIX keeps from: dup2).
    fd_renumber: wrap((from, to) => { const e = fds.get(from); if (!e) return E.BADF; if (from === to) return; drop(to); fds.set(to, e); fds.delete(from); }),
    fd_seek: wrap((fd, off, whence, p) => {
      const f = get(fd); if (!f) return E.BADF; if (f.kind !== "file") return E.SPIPE;
      const base = whence === 0 ? 0 : whence === 1 ? f.pos : o.fs.fstat(f.h).size;
      const np = base + Number(off); if (np < 0) return E.INVAL;
      f.pos = np; dv().setBigUint64(p, BigInt(np), true);
    }),
    fd_tell: wrap((fd, p) => { const f = get(fd); if (f?.kind !== "file") return E.SPIPE; dv().setBigUint64(p, BigInt(f.pos), true); }),
    path_create_directory: wrap((fd, p, n) => o.fs.mkdir(join(dirPath(fd), str(p, n)), 0o777)),
    path_filestat_get: wrap((fd, fl, p, n, out) => putStat(out, o.fs.stat(join(dirPath(fd), str(p, n)), !!(fl & 1)))),
    path_filestat_set_times: wrap((fd, fl, p, n, a, m, fst) => { const [at, mt] = times(fst, a, m); o.fs.utimes(join(dirPath(fd), str(p, n)), !!(fl & 1), at, mt); }),
    path_link: wrap((ofd, _fl, op, on, nfd, np, nn) => o.fs.link(join(dirPath(ofd), str(op, on)), join(dirPath(nfd), str(np, nn)))),
    path_open: wrap((fd, lookup, p, n, oflags, rights, _inh, fdflags, out) => {
      const path = join(dirPath(fd), str(p, n));
      const follow = !!(lookup & 1);
      const wantDir = !!(oflags & 2);
      let st = null;
      try { st = o.fs.stat(path, follow); } catch (e) { if (e?.code !== "ENOENT" || !(oflags & 1)) throw e; }
      if (st && (oflags & 4) && (oflags & 1)) return E.EXIST;
      if (st?.type === "dir" || (wantDir && st)) {
        if (st.type !== "dir") return E.NOTDIR;
        dv().setUint32(out, install(alloc(), { kind: "dir", path }), true); return;
      }
      if (wantDir) return E.NOENT;
      const write = (rights & 0x40n) !== 0n || (oflags & 9) !== 0; // fd_write right, creat/trunc
      // (a FIFO's open waits for its other end: read-only, write-only, as the rights say; O_NONBLOCK)
      const fifo = st?.type === "fifo" ? { readable: (rights & 0x2n) !== 0n, nonblock: !!(fdflags & 4) } : null;
      const h = o.fs.open(path, { read: true, write, create: !!(oflags & 1), excl: !!(oflags & 4), trunc: !!(oflags & 8), follow, fifo });
      const nfd = install(alloc(), { kind: "file", h, pos: 0, append: !!(fdflags & 1), nonblock: !!(fdflags & 4), rights: BigInt.asUintN(64, rights), path, char: st?.type === "char", tty: st?.type === "char" && path === "/dev/tty" });
      dv().setUint32(out, nfd, true);
    }),
    path_readlink: wrap((fd, p, n, buf, len, usedPtr) => { const t = enc.encode(o.fs.readlink(join(dirPath(fd), str(p, n)))); const k = Math.min(t.length, len); u8().set(t.subarray(0, k), buf); dv().setUint32(usedPtr, k, true); }),
    path_remove_directory: wrap((fd, p, n) => o.fs.rmdir(join(dirPath(fd), str(p, n)))),
    path_rename: wrap((ofd, op, on, nfd, np, nn) => o.fs.rename(join(dirPath(ofd), str(op, on)), join(dirPath(nfd), str(np, nn)))),
    path_symlink: wrap((op, on, fd, np, nn) => o.fs.symlink(str(op, on), join(dirPath(fd), str(np, nn)))),
    path_unlink_file: wrap((fd, p, n) => o.fs.unlink(join(dirPath(fd), str(p, n)))),
    poll_oneoff: wrap((inp, outp, nsubs, neventsPtr) => run(poll(inp, outp, nsubs, neventsPtr))),
    proc_exit: (code) => { throw new WasiExit(code); },
    proc_raise: (sig) => (o.hooks?.raise ? o.hooks.raise(sig) : E.NOSYS),
    // Through a private buffer: getRandomValues rejects views of shared memory (wasi-threads).
    random_get: (p, n) => { for (let i = 0; i < n; i += 65536) { const b = new Uint8Array(Math.min(n - i, 65536)); webCrypto.getRandomValues(b); u8().set(b, p + i); } },
    sched_yield: () => { o.onYield?.(); },
    sock_accept: (...a) => (o.hooks?.sock_accept ? o.hooks.sock_accept(...a) : E.NOSYS),
    sock_recv: (...a) => (o.hooks?.sock_recv ? o.hooks.sock_recv(...a) : E.NOSYS),
    sock_send: (...a) => (o.hooks?.sock_send ? o.hooks.sock_send(...a) : E.NOSYS),
    sock_shutdown: (...a) => (o.hooks?.sock_shutdown ? o.hooks.sock_shutdown(...a) : E.NOSYS),
  };

  if (o.profile) {
    for (const [k, fn] of Object.entries(imp)) {
      imp[k] = (...a) => { const t = performance.now(); try { return fn(...a); } finally { const p = (o.profile[k] ??= { calls: 0, ms: 0 }); p.calls++; p.ms += performance.now() - t; } };
    }
  }
  // wasix-lite: what it does after each call (signals) after every preview 1 call too.
  if (o.hooks) for (const [k, fn] of Object.entries(imp)) imp[k] = (...a) => { const r = fn(...a); o.hooks.afterCall?.(); return r; };
  const closeAll = () => {
    for (const d of new Set([...fds.values()].map((e) => e.d))) {
      try { if (d.kind === "file") o.fs.close(d.h); else if (d.kind === "pipe") closePipe(d); else kindOf(d)?.close(d); } catch {}
    }
  };
  return {
    imports: { wasi_snapshot_preview1: imp },
    /** Runs _start; returns the exit code. */
    // For a module that imports its memory (wasi-threads, emnapi): node:wasi's initialize() sets it.
    setMemory(memory) { mem = memory; },
    // A thread's instance that runs no _start (wasi-threads' wasi_thread_start): its exports (the signal callback).
    setInstance(inst) { instance = inst; mem ??= inst.exports.memory; },
    start(inst) {
      instance = inst;
      mem ??= inst.exports.memory;
      // The end by a signal is thrown on (e.signal: its number).
      try { inst.exports._start(); return 0; } catch (e) { if (e instanceof WasiExit && !e.signal) return e.code; throw e; }
      finally { closeAll(); }
    },
    /** What wasix-lite.js builds on: the memory, the fd table, the cwd. */
    core: {
      E, WasiExit, errno, wrap, wrapGen, run, async, now, u8, dv, str, join, fs: o.fs, sleep, stdio: o.stdio,
      // (the calls that can wait, as generators: o.async's)
      gens: {
        fd_pread: wrapGen((fd, iov, n, off, np) => rw(fd, iov, n, np, Number(off), false)),
        fd_pwrite: wrapGen((fd, iov, n, off, np) => rw(fd, iov, n, np, Number(off), true)),
        fd_read: wrapGen((fd, iov, n, np) => rw(fd, iov, n, np, undefined, false)),
        fd_write: wrapGen((fd, iov, n, np) => rw(fd, iov, n, np, undefined, true)),
        poll_oneoff: wrapGen(poll),
      },
      pollSubs,
      /** Whether fd is ready for tag (1 read, 2 write) now, without waiting. */
      readyNow: (fd, tag) => !waiter({ tag, fd }, true),
      closeAll,
      fds, get, install, drop, lowest,
      instance: () => instance,
      memory: () => mem,
      cwd: () => cwd,
      setCwd: (p) => { cwd = p; },
    },
  };
}
