// wasix-lite: the "wasix_32v1" imports of a WASIX program, a subset of WASIX's
// (wasix-libc's api_wasix.h, wasix-org/wasix-libc 2025b44a), on createWasi's open file descriptions (wasi-preview1.js
// core). Step 1 (§2.1): the cwd, the process's ids, fd_dup / fd_dup2 / FD_CLOEXEC, fd_pipe, the terminal, signals. Every
// other import of the module is ENOSYS, but those that cannot return (stack_restore, proc_exec, proc_exec2) and
// stack_checkpoint (fork's), which trap: a module loads, and what it does outside the subset fails where it does it.
// Signals (Linux's numbers, wasix_32v1's, for preview 1's proc_raise too): the program's callback (callback_signal's
// export: libwebpod-wasix's and wasix-libc's __wasm_signal) gets each one its parent did not ignore, after the call it
// came in (createWasi's hooks.afterCall), in a wait (hooks.interrupt: a pipe's, pipe.js setWaitHook, and the clock's)
// or at once for its own (proc_raise). What it returns: 0 or nothing, the program handled it (the wait
// it came in fails with EINTR); 1, its disposition is the default: the action is taken here; 2, handled with
// SA_RESTART, or ignored (the wait goes on). A proc_raise of the signal being delivered, from the callback, is its
// default action too. Without a callback the default action is taken here: the process ends by it (WasiExit's
// signal), or it is ignored.
// Processes (stage 2, §2.2): proc_spawn3 / proc_spawn2 apply their fd_ops to a copy of the fd table and send the
// process side (proc.call, wasi-worker.js) what the child's fds 0 to 2 are, each one of the process's own stdio, a
// pipe's end (its SharedArrayBuffer and holders: the child holds that end until it ends), a connected stream socket's
// ring, a file (opened again by path in the child, at the description's offset) or nothing; the process side starts it
// through spawn-route, keeps its end for proc_join and passes proc_signal on.
// epoll and eventfd (step 5, §2.5): epoll_create, epoll_ctl, epoll_wait and fd_event, descriptions of their own whose
// waits are poll_oneoff's (core.pollSubs).
import { PipeReader, PipeWriter, waitGC } from "./pipe.js";

/** The module's imports from "wasix_32v1" (__wasixlibc_real.c's), for the ENOSYS stubs of what is not here. */
export const WASIX_IMPORTS = ["clock_time_set", "fd_dup", "fd_dup2", "fd_event", "fd_pipe", "tty_get", "tty_set", "getcwd", "chdir", "callback_signal", "thread_spawn_v2", "thread_sleep", "thread_id", "thread_join", "thread_parallelism", "thread_signal", "futex_wait", "futex_wake", "futex_wake_all", "thread_exit", "stack_checkpoint", "stack_restore", "path_open2", "fd_fdflags_get", "fd_fdflags_set", "proc_raise_interval", "proc_fork", "proc_fork_env", "proc_exit2", "proc_exec", "proc_exec2", "proc_exec3", "proc_exec4", "proc_spawn", "proc_spawn2", "proc_spawn3", "proc_id", "proc_parent", "proc_join", "proc_signal", "proc_signals_get", "proc_signals_sizes_get", "proc_snapshot", "port_bridge", "port_unbridge", "port_dhcp_acquire", "port_addr_add", "port_addr_remove", "port_addr_clear", "port_mac", "port_addr_list", "port_gateway_set", "port_route_add", "port_route_remove", "port_route_clear", "port_route_list", "sock_status", "sock_addr_local", "sock_addr_peer", "sock_open", "sock_pair", "sock_set_opt_flag", "sock_get_opt_flag", "sock_set_opt_time", "sock_get_opt_time", "sock_set_opt_size", "sock_get_opt_size", "sock_join_multicast_v4", "sock_leave_multicast_v4", "sock_join_multicast_v6", "sock_leave_multicast_v6", "sock_bind", "sock_listen", "sock_accept_v2", "sock_connect", "sock_recv_from", "sock_send_to", "sock_send_file", "resolve", "epoll_create", "epoll_ctl", "epoll_wait", "dl_invalid_handle", "dlopen", "dlsym", "call_dynamic", "closure_prepare", "closure_allocate", "closure_free", "reflect_signature", "context_create", "context_switch", "context_destroy"];
const TRAPS = new Set(["stack_checkpoint", "stack_restore", "proc_exec", "proc_exec2"]);
/** A WASI program's pipe (fd_pipe): 64 KB, a Linux pipe's. */
export const PIPE_BYTES = 1 << 16;
// Linux's (WASIX's numbering): the signals whose default action is to do nothing (CHLD, CONT, URG, WINCH; STOP, TSTP,
// TTIN, TTOU too: no job control here).
const IGNORED = new Set([17, 18, 19, 20, 21, 22, 23, 28]);
const SIGPIPE = 13;
// (wasix-sock.js's stream type)
const SOCK_STREAM = 1;
// A futex wait's slices: its signals are seen within one.
const SLICE_MS = 50;
/** A thread's end (thread_exit on a thread other than the main one): its Worker ends it as wasi_thread_start's return. */
export class ThreadExit extends Error {
  constructor(code) { super("thread exit " + code); this.code = code; }
}

/**
 * The memory a module imports (wasm32-wasip1-threads: env.memory, shared), from its binary's import section:
 * { module, name, initial, maximum, shared } in pages, or null.
 */
export function memoryImport(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let p = 8;
  const leb = () => { let r = 0, shift = 0, x; do { x = b[p++]; r += (x & 0x7f) * 2 ** shift; shift += 7; } while (x & 0x80); return r; };
  const name = () => { const n = leb(), s = new TextDecoder().decode(b.subarray(p, p + n)); p += n; return s; };
  const limits = () => { const flags = b[p++], initial = leb(), maximum = flags & 1 ? leb() : undefined; return { initial, maximum, shared: !!(flags & 2) }; };
  while (p < b.length) {
    const id = b[p++], size = leb(), end = p + size;
    if (id !== 2) { p = end; continue; }
    for (let n = leb(); n > 0; n--) {
      const module = name(), field = name(), kind = b[p++];
      if (kind === 0) leb();
      else if (kind === 1) { p++; limits(); }
      else if (kind === 2) return { module, name: field, ...limits() };
      else if (kind === 3) p += 2;
      else if (kind === 4) { p++; leb(); }
      else return null;
    }
    return null;
  }
  return null;
}

/** Linux's names by number (a process's end by a signal, a signal message's). */
export const SIGNAL_NAMES = [null, "SIGHUP", "SIGINT", "SIGQUIT", "SIGILL", "SIGTRAP", "SIGABRT", "SIGBUS", "SIGFPE", "SIGKILL", "SIGUSR1", "SIGSEGV", "SIGUSR2", "SIGPIPE", "SIGALRM", "SIGTERM", "SIGSTKFLT", "SIGCHLD", "SIGCONT", "SIGSTOP", "SIGTSTP", "SIGTTIN", "SIGTTOU", "SIGURG", "SIGXCPU", "SIGXFSZ", "SIGVTALRM", "SIGPROF", "SIGWINCH", "SIGIO", "SIGPWR", "SIGSYS"];

/**
 * @param core createWasi(...).core
 * @param {object} [proc] the process: pid, ppid, cpus, signals ([{ sig, disp }]: 0 default, 1 ignore, from its parent),
 *   tty() -> { cols, rows } of its terminal, setRaw(raw) its terminal's raw mode, pending() -> signals that came meanwhile,
 *   onCallback(name) once the program has a signal callback, call(msg, interruptible) -> reply, the process side's
 *   answer (spawn, join, signal: stage 2), env (the process's, a child's when its proc_spawn gives none), imports: more
 *   of wasix_32v1's (stage 3's sockets, wasix-sock.js), which replace the stubs, looked at for signals after each call
 * too. Threads: tid (its id; the main thread's is 1), callback (the signal
 *   callback the main thread registered), threadSpawn(arg) -> tid, or a negative number when there is none,
 *   threadJoin(tid) -> errno, threadSignal(tid, sig) -> errno. The process side of a program with threads (core.async):
 *   timer(sig, ms, repeat), its interval timer; calls yielded, as createWasi's
 * @returns {{ imports: object, hooks: { afterCall, interrupt, onPipe, raise }, gens: object, threadSpawn }}
 *   imports.wasix_32v1, createWasi's hooks (give createWasi an o.hooks object and Object.assign these into it); interrupt()
 *   is for a wait's slices (it throws EINTR's { wasi } when the program handled a signal that came); the calls that can
 *   wait as generators (core.async's); wasi-threads' wasi.thread-spawn
 */
export function wasixLite(core, proc = {}) {
  const { E, WasiExit, errno, u8, dv, str, fds, install, lowest, run, wrapGen } = core;
  const async = !!core.async;
  // A call of the process side's: yielded on it (async), else this thread's, waiting in place.
  function* ask(msg, interruptible = false) { return async ? yield { call: msg, interruptible } : proc.call(msg, interruptible); }
  const ECHILD = 12;
  const wrap = (fn) => (...a) => { try { return fn(...a) ?? E.SUCCESS; } catch (e) { return errno(e); } };
  const u32 = (p, v) => dv().setUint32(p, v >>> 0, true);
  const dispositions = new Map((proc.signals ?? []).map((s) => [s.sig, s.disp]));
  let callback = proc.callback ?? null;
  const delivering = new Set();
  const timers = new Map(); // sig -> { next (ms), interval (ms, 0: once) }
  let checking = false;

  /** The default action of sig: the end of the process, or nothing. */
  const fallThrough = (sig) => { if (!IGNORED.has(sig)) throw new WasiExit(null, sig); };
  /** sig delivered now: to the callback, else its default action (ignored ones go). "restart" when a wait goes on. */
  const deliver = (sig) => {
    if (dispositions.get(sig) === 1) return "restart";
    const fn = callback && core.instance()?.exports[callback];
    if (typeof fn !== "function") return fallThrough(sig), "restart";
    let r;
    delivering.add(sig);
    try { r = fn(sig); } finally { delivering.delete(sig); }
    if (r === 1) return fallThrough(sig), "restart";
    return r === 2 ? "restart" : "interrupt";
  };
  const raise = (sig) => {
    if (delivering.has(sig)) return fallThrough(sig), E.SUCCESS;
    deliver(sig);
    return E.SUCCESS;
  };
  /** The timers that are due and what the process side has for it, delivered; true if one interrupts a wait. */
  const check = () => {
    if (checking || (!timers.size && !proc.pending)) return false;
    checking = true;
    let interrupted = false;
    try {
      const now = performance.now();
      for (const [sig, t] of [...timers]) {
        if (now < t.next) continue;
        if (t.interval > 0) t.next = now + t.interval; else timers.delete(sig);
        if (deliver(sig) === "interrupt") interrupted = true;
      }
      for (const sig of proc.pending?.() ?? []) if (deliver(sig) === "interrupt") interrupted = true;
    } finally { checking = false; }
    return interrupted;
  };
  const afterCall = () => { check(); };
  const interrupt = () => { if (check()) throw { wasi: E.INTR }; };
  // A write to a pipe without a reader: SIGPIPE, and EPIPE if the program goes on.
  const onPipe = () => deliver(SIGPIPE);

  // The cwd as the runtime knows it (getcwd, a child's start): absolute, its "." and ".." taken out.
  const absolute = (p, from = core.cwd()) => {
    const out = [];
    for (const c of (p.startsWith("/") ? p : from + "/" + p).split("/")) { if (c === "..") out.pop(); else if (c && c !== ".") out.push(c); }
    return "/" + out.join("/");
  };
  // A NUL-terminated string.
  const cstr = (p) => { const m = u8(); let e = p; while (m[e]) e++; return str(p, e - p); };
  const cstrs = (p, n) => { const out = []; for (let i = 0; i < n; i++) out.push(cstr(dv().getUint32(p + i * 4, true))); return out; };
  const lines = (t) => t.split("\n").filter((l, i, a) => l !== "" || i < a.length - 1);
  const envOf = (list) => { const env = {}; for (const kv of list) { const i = kv.indexOf("="); if (i > 0) env[kv.slice(0, i)] = kv.slice(i + 1); } return env; };
  // The pids of the children it started and has not joined (proc_parent of one is this process).
  const kids = new Set();

  // A child's fds from a copy of the table, after its fd_ops (__wasi_proc_spawn_fd_op_t, 56 bytes each: cmd, fd,
  // src_fd, path, path_len, dirflags, oflags, rights, fdflags, fdflagsext) in order and its FD_CLOEXEC fds closed, as
  // exec does; and its cwd (CHDIR, FCHDIR). OPEN opens the file here (its O_CREAT, O_TRUNC, O_EXCL) for the child to open
  // again by path.
  const childFds = (ops, n) => {
    const t = new Map([...fds].map(([fd, e]) => [fd, { d: e.d, cloexec: e.cloexec }]));
    let cwd = core.cwd();
    for (let i = 0; i < n; i++) {
      const d = dv(), p = ops + i * 56, cmd = d.getUint8(p), fd = d.getUint32(p + 4, true), src = d.getUint32(p + 8, true);
      const path = () => absolute(str(d.getUint32(p + 12, true), d.getUint32(p + 16, true)), cwd);
      if (cmd === 0) t.delete(fd);
      else if (cmd === 1) { const e = t.get(src); if (!e) throw { wasi: E.BADF }; t.set(fd, { d: e.d, cloexec: false }); }
      else if (cmd === 2) {
        const at = path(), oflags = d.getUint16(p + 24, true), fdflags = d.getUint16(p + 48, true), rights = d.getBigUint64(p + 32, true);
        let st = null;
        try { st = core.fs.stat(at, !!(d.getUint32(p + 20, true) & 1)); } catch (e) { if (e?.code !== "ENOENT" || !(oflags & 1)) throw e; }
        if (st && (oflags & 5) === 5) throw { wasi: E.EXIST };
        if (st?.type === "dir") { t.set(fd, { d: { kind: "dir", path: at }, cloexec: false }); continue; }
        const write = (rights & 0x40n) !== 0n || (oflags & 9) !== 0;
        if (write || !st) core.fs.close(core.fs.open(at, { read: true, write, create: !!(oflags & 1), excl: !!(oflags & 4), trunc: !!(oflags & 8), follow: true }));
        t.set(fd, { d: { kind: "file", path: at, pos: 0, append: !!(fdflags & 1), char: st?.type === "char", write }, cloexec: !!(d.getUint16(p + 50, true) & 1) });
      } else if (cmd === 3) { const at = path(); if (core.fs.stat(at, true).type !== "dir") throw { wasi: E.NOTDIR }; cwd = at; }
      else if (cmd === 4) { const e = t.get(fd); if (!e) throw { wasi: E.BADF }; if (e.d.kind !== "dir") throw { wasi: E.NOTDIR }; cwd = e.d.path; }
      else throw { wasi: E.INVAL };
    }
    for (const [fd, e] of t) if (e.cloexec) t.delete(fd);
    return { t, cwd };
  };
  // What a child's fd is (wasi-worker.js's process side reads it): the process's own fd n, a pipe's end, a file, a
  // connected stream socket's buffers (its stdin rx, which the child reads as a pipe; its stdout or stderr tx, which
  // the process side writes its output into and sends: socket, its sid), nothing.
  const specOf = (d, fd) => {
    if (!d) return null;
    if (d.kind === "stdio") return { kind: "inherit", n: d.n };
    if (d.kind === "socket" && d.s?.reg && d.s.sabs && d.s.type === SOCK_STREAM && d.s.connected) return fd === 0 ? { kind: "read", sab: d.s.sabs.rx, socket: d.s.sid } : { kind: "write", sab: d.s.sabs.tx, socket: d.s.sid };
    if (d.kind === "pipe") return { kind: d.r ? "read" : "write", sab: (d.r ?? d.w).i.buffer, holders: d.holders.buffer };
    if (d.kind === "file") return d.char && d.path === "/dev/null" ? null : { kind: "file", path: d.path, pos: d.pos ?? 0, append: !!d.append };
    return null;
  };
  function* spawn(name, args, env, ops, nops, sigs, nsigs, search, path, out) {
    if (!proc.call && !async) return E.NOSYS;
    const { t, cwd } = childFds(ops, nops);
    const stdio = [0, 1, 2].map((fd) => specOf(t.get(fd)?.d, fd));
    // fds 3 and up: a pipe's ends only (a node child's)
    const extra = [...t].filter(([fd, e]) => fd > 2 && e.d.kind === "pipe").map(([fd, e]) => ({ fd, ...specOf(e.d) }));
    const signals = [];
    for (let i = 0; i < nsigs; i++) signals.push({ sig: dv().getUint8(sigs + i * 2), disp: dv().getUint8(sigs + i * 2 + 1) });
    // The child holds the pipes' ends it got until it ends (the process side lets them go then).
    const held = new Map();
    for (const x of [...stdio, ...extra]) if (x?.holders) held.set(x.sab, [x.holders, x.kind === "write" ? 0 : 1]);
    for (const [h, side] of held.values()) Atomics.add(new Int32Array(h), side, 1);
    const r = yield* ask({ op: "spawn", file: name, args, env: env ?? proc.env ?? {}, cwd, search: !!search, path, stdio, fds: extra, signals });
    if (r.errno) { for (const [h, side] of held.values()) Atomics.sub(new Int32Array(h), side, 1); return r.errno; }
    kids.add(r.pid);
    u32(out, r.pid);
  }
  // The terminal's state of tty_set (wasix's: echo, line_buffered, line_feeds), its raw mode the process's.
  const term = { echo: true, line_buffered: true, line_feeds: true };
  const isTty = () => !!core.stdio?.tty?.some(Boolean);

  const imp = {};
  for (const name of WASIX_IMPORTS) {
    imp[name] = TRAPS.has(name)
      ? () => { throw new WebAssembly.RuntimeError("wasix-lite: " + name + " is not supported (no fork, no exec here)"); }
      : () => E.NOSYS;
  }
  Object.assign(imp, {
    getcwd: wrap((buf, lenPtr) => {
      const b = new TextEncoder().encode(core.cwd()), max = dv().getUint32(lenPtr, true);
      u32(lenPtr, b.length);
      if (b.length > max) return E.RANGE;
      if (!buf || !max) return E.INVAL;
      u8().set(b, buf);
      if (b.length < max) u8()[buf + b.length] = 0;
    }),
    chdir: wrap((p, n) => {
      const path = absolute(str(p, n));
      if (core.fs.stat(path, true).type !== "dir") return E.NOTDIR;
      core.setCwd(path);
    }),
    proc_id: (out) => (u32(out, proc.pid ?? 1), E.SUCCESS),
    proc_parent: (pid, out) => (kids.has(pid) ? (u32(out, proc.pid ?? 1), E.SUCCESS) : pid !== (proc.pid ?? 1) ? E.SRCH : (u32(out, proc.ppid ?? 0), E.SUCCESS)),
    fd_dup: (fd, out) => {
      const e = fds.get(fd);
      if (!e) return E.BADF;
      u32(out, install(lowest(0), e.d));
      return E.SUCCESS;
    },
    // F_DUPFD's (Wasmer's too): the lowest free fd from min on, with FD_CLOEXEC or not.
    fd_dup2: (fd, min, cloexec, out) => {
      const e = fds.get(fd);
      if (!e) return E.BADF;
      u32(out, install(lowest(min >>> 0), e.d, { cloexec: !!cloexec }));
      return E.SUCCESS;
    },
    fd_fdflags_get: (fd, out) => {
      const e = fds.get(fd);
      if (!e) return E.BADF;
      dv().setUint16(out, e.cloexec ? 1 : 0, true);
      return E.SUCCESS;
    },
    fd_fdflags_set: (fd, flags) => {
      const e = fds.get(fd);
      if (!e) return E.BADF;
      e.cloexec = !!(flags & 1);
      return E.SUCCESS;
    },
    // One way, as Wasmer's: the first fd reads what the second writes. Its holders: this process, of each end.
    fd_pipe: (rp, wp) => {
      const sab = PipeWriter.create(PIPE_BYTES), holders = new Int32Array(new SharedArrayBuffer(8));
      holders[0] = holders[1] = 1;
      const r = install(lowest(0), { kind: "pipe", r: new PipeReader(sab), holders });
      const w = install(lowest(0), { kind: "pipe", w: new PipeWriter(sab), holders });
      u32(rp, r);
      u32(wp, w);
      return E.SUCCESS;
    },
    // __wasi_tty_t: cols, rows, width, height (u32), stdin_tty, stdout_tty, stderr_tty, echo, line_buffered, line_feeds (u8).
    tty_get: (p) => {
      if (!isTty()) return E.NOTSUP;
      const size = proc.tty?.() ?? { cols: 80, rows: 24 }, d = dv(), tty = core.stdio.tty;
      d.setUint32(p, size.cols, true); d.setUint32(p + 4, size.rows, true); d.setUint32(p + 8, 0, true); d.setUint32(p + 12, 0, true);
      [tty[0], tty[1], tty[2], term.echo, term.line_buffered, term.line_feeds].forEach((v, i) => d.setUint8(p + 16 + i, v ? 1 : 0));
      return E.SUCCESS;
    },
    tty_set: (p) => {
      if (!isTty()) return E.NOTSUP;
      const d = dv(), was = term.line_buffered;
      term.echo = d.getUint8(p + 19) !== 0;
      term.line_buffered = d.getUint8(p + 20) !== 0;
      term.line_feeds = d.getUint8(p + 21) !== 0;
      if (term.line_buffered !== was) proc.setRaw?.(!term.line_buffered);
      return E.SUCCESS;
    },
    // The dispositions the parent left (__wasi_signal_disposition_t: sig, disp, u8 each).
    proc_signals_sizes_get: (p) => (u32(p, dispositions.size), E.SUCCESS),
    proc_signals_get: (p) => {
      let i = 0;
      for (const [sig, disp] of dispositions) { dv().setUint8(p + i * 2, sig); dv().setUint8(p + i * 2 + 1, disp); i++; }
      return E.SUCCESS;
    },
    callback_signal: (p, n) => { callback = str(p, n) || "_signal"; proc.onCallback?.(callback); },
    // setitimer: sig once after interval (ns), or every interval; 0 cancels it. (With threads: the process side's timer,
    // its signal the process's.)
    proc_raise_interval: (sig, interval, repeat) => {
      const ms = Number(interval) / 1e6;
      if (proc.timer) proc.timer(sig, ms, !!repeat);
      else if (!ms) timers.delete(sig);
      else timers.set(sig, { next: performance.now() + ms, interval: repeat ? ms : 0 });
      return E.SUCCESS;
    },
    proc_exit2: (code) => { throw new WasiExit(code); },
    // The main thread's: the process's exit (stage 1 has one thread); another's ends it alone.
    thread_exit: (code) => { throw (proc.tid ?? 1) === 1 ? new WasiExit(code) : new ThreadExit(code); },
    // (a signal the program handled ends it: EINTR)
    thread_sleep: wrap((ns) => { core.sleep(BigInt(ns)); }),
    // (a program without threads: 0, as before)
    thread_id: (out) => (u32(out, proc.threadSpawn ? proc.tid ?? 1 : 0), E.SUCCESS),
    thread_parallelism: (out) => (u32(out, proc.cpus ?? globalThis.navigator?.hardwareConcurrency ?? 1), E.SUCCESS),
    // ---- threads: another thread Worker on the module and its shared memory, wasi_thread_start(tid, start) ----
    // __wasi_thread_start_t's address as wasi-threads' start_arg (Wasmer's thread_spawn_v2 calls wasi_thread_start too)
    thread_spawn_v2: (start, out) => {
      if (!proc.threadSpawn) return E.NOTSUP;
      const tid = proc.threadSpawn(start);
      if (tid < 0) return E.AGAIN;
      u32(out, tid);
      return E.SUCCESS;
    },
    thread_join: (tid) => (proc.threadJoin ? proc.threadJoin(tid) : E.SRCH),
    // (to itself: at once, as raise)
    thread_signal: (tid, sig) => {
      if (sig < 0 || sig > 64) return E.INVAL;
      if (tid === (proc.tid ?? 1)) return sig ? raise(sig) : E.SUCCESS;
      return proc.threadSignal ? proc.threadSignal(tid, sig) : E.SRCH;
    },
    // futex_wait(*futex, expected, *timeout: __wasi_option_timestamp_t, *woken: bool): Atomics.wait on the shared memory
    // (waitGC's slices on WebKit), its signals looked at between slices; a value that changed is a wake-up, as Linux's
    // EAGAIN that callers loop on.
    futex_wait: wrap((p, expected, tp, out) => {
      const mem = core.memory?.();
      if (!mem || !(mem.buffer instanceof SharedArrayBuffer)) return E.NOTSUP;
      const i32 = new Int32Array(mem.buffer), d = dv(), ns = d.getUint8(tp) === 1 ? d.getBigUint64(tp + 8, true) : null;
      const end = ns === null ? Infinity : performance.now() + Number(ns) / 1e6;
      for (;;) {
        const left = end - performance.now();
        if (left <= 0) { dv().setUint8(out, 0); return; }
        const r = waitGC(i32, p >>> 2, expected | 0, Math.min(left, SLICE_MS));
        if (r !== "timed-out") { dv().setUint8(out, 1); return; }
        interrupt();
      }
    }),
    futex_wake: (p, out) => { const mem = core.memory?.(); if (!mem) return E.NOTSUP; dv().setUint8(out, Atomics.notify(new Int32Array(mem.buffer), p >>> 2, 1) > 0 ? 1 : 0); return E.SUCCESS; },
    futex_wake_all: (p, out) => { const mem = core.memory?.(); if (!mem) return E.NOTSUP; dv().setUint8(out, Atomics.notify(new Int32Array(mem.buffer), p >>> 2) > 0 ? 1 : 0); return E.SUCCESS; },
  }, proc.imports);

  // ---- epoll and eventfd (wasix_32v1's epoll_create, epoll_ctl, epoll_wait, fd_event): descriptions of their own ----
  // __wasi_epoll_event_t: events (u32) at 0, __wasi_epoll_data_t (24 bytes: ptr, fd, data1, data2) at 8; 32 bytes.
  // An epoll's interest list is by fd, with the description it named then: one closed (or its number another's
  // since) goes from it, as Linux's at its file's last close. Level-triggered; EPOLLET as that (a program that reads
  // until EAGAIN, as edge-triggered ones do, sees no difference), EPOLLONESHOT off once reported (until EPOLL_CTL_MOD).
  const EP = { IN: 1, OUT: 2, RDHUP: 4, PRI: 8, ERR: 16, HUP: 32, ET: 64, ONESHOT: 128 };
  const EVENT_MAX = 0xfffffffffffffffen;
  const epollOf = (fd) => { const d = core.get(fd); if (!d) throw { wasi: E.BADF }; if (d.kind !== "epoll") throw { wasi: E.INVAL }; return d; };
  const live = (ep) => { for (const [fd, e] of ep.interest) if (core.get(fd) !== e.d) ep.interest.delete(fd); };
  const subsOf = (ep) => {
    const subs = [];
    for (const [fd, e] of ep.interest) {
      if (e.events & (EP.IN | EP.PRI | EP.RDHUP)) subs.push({ tag: 1, fd });
      if (e.events & EP.OUT) subs.push({ tag: 2, fd });
    }
    return subs;
  };
  // (sync: a slice of a wait in place, its signals looked at)
  const slice = (ms) => { core.sleep(BigInt(Math.round(Math.max(1, Math.min(ms, SLICE_MS)) * 1e6))); };
  function* epollWait(epfd, evp, max, timeout, outp) {
    const ep = epollOf(epfd);
    if ((max | 0) <= 0) return E.INVAL;
    live(ep);
    const ns = BigInt.asUintN(64, BigInt(timeout)), forever = ns === 0xffffffffffffffffn;
    const subs = subsOf(ep);
    if (!subs.length && forever) {
      // nothing to wait for: until a signal ends the wait (EINTR)
      if (async) yield { ready: () => false, end: Infinity };
      else for (;;) core.sleep(1000000000n);
    }
    if (!forever) subs.push({ tag: 0, t: ns });
    const fired = yield* core.pollSubs(subs, forever ? null : ns);
    const got = new Map();
    for (const { x, error, hangup } of fired) {
      if (x.tag === 0 || error === E.BADF) continue;
      const e = ep.interest.get(x.fd);
      if (!e) continue;
      let bits = got.get(x.fd) ?? 0;
      if (x.tag === 1) bits |= e.events & (EP.IN | EP.PRI);
      else bits |= EP.OUT;
      if (error) bits |= EP.ERR;
      if (hangup) bits |= EP.HUP | (e.events & EP.RDHUP);
      got.set(x.fd, bits);
    }
    let n = 0;
    for (const [fd, bits] of got) {
      if (n >= max) break;
      const e = ep.interest.get(fd), at = evp + n++ * 32;
      dv().setUint32(at, bits, true);
      u8().set(e.data, at + 8);
      if (e.events & EP.ONESHOT) e.events = 0;
    }
    u32(outp, n);
  }
  const eventKind = {
    *rw(d, list, write) {
      const [b, l] = list[0] ?? [0, 0];
      if (l < 8) throw { wasi: E.INVAL };
      const view = new DataView(u8().buffer, b, 8);
      if (write) {
        const v = view.getBigUint64(0, true);
        if (v === 0xffffffffffffffffn) throw { wasi: E.INVAL };
        while (d.count + v > EVENT_MAX) {
          if (d.nonblock) throw { wasi: E.AGAIN };
          if (async) yield { ready: () => d.count + v <= EVENT_MAX }; else { slice(SLICE_MS); interrupt(); }
        }
        d.count += v;
        return 8;
      }
      while (d.count === 0n) {
        if (d.nonblock) throw { wasi: E.AGAIN };
        if (async) yield { ready: () => d.count > 0n }; else { slice(SLICE_MS); interrupt(); }
      }
      const v = d.sem ? 1n : d.count;
      d.count -= v;
      view.setBigUint64(0, v, true);
      return 8;
    },
    close() {},
    stat: () => ({ type: "unknown" }),
    waiter(d, tag) {
      const ready = tag === 1 ? () => d.count > 0n : () => d.count < EVENT_MAX;
      return ready() ? null : (ms) => { slice(ms); return ready(); };
    },
    event: () => ({ n: 8 }),
  };
  const epollKind = {
    // (not read or written: EINVAL, as Linux's)
    *rw() { throw { wasi: E.INVAL }; },
    close() {},
    stat: () => ({ type: "unknown" }),
    // (in a poll or another epoll: readable once one of its list is)
    waiter(d, tag) {
      const ready = () => { live(d); return tag === 1 && subsOf(d).some((x) => core.readyNow(x.fd, x.tag)); };
      return ready() ? null : (ms) => { slice(ms); return ready(); };
    },
    event: () => ({ n: 1 }),
  };
  Object.assign(imp, {
    epoll_create: (out) => (u32(out, install(lowest(0), { kind: "epoll", interest: new Map() })), E.SUCCESS),
    epoll_ctl: wrap((epfd, op, fd, evp) => {
      const ep = epollOf(epfd), d = core.get(fd);
      if (!d) return E.BADF;
      if (d === ep) return E.INVAL;
      live(ep);
      const has = ep.interest.has(fd);
      if (op === 2) { if (!has) return E.NOENT; ep.interest.delete(fd); return; }
      if (op !== 0 && op !== 1) return E.INVAL;
      if (op === 0 && has) return E.EXIST;
      if (op === 1 && !has) return E.NOENT;
      ep.interest.set(fd, { d, events: dv().getUint32(evp, true), data: u8().slice(evp + 8, evp + 32) });
    }),
    // fd_event(initial_val: u64, flags: __wasi_eventfdflags_t (SEMAPHORE 1), *fd)
    fd_event: (initial, flags, out) => (u32(out, install(lowest(0), { kind: "event", count: BigInt.asUintN(64, BigInt(initial)), sem: !!(flags & 1) })), E.SUCCESS),
  });

  // The calls that can wait or ask the process side (generators: core.async's; run in place otherwise).
  const gens = {
    epoll_wait: wrapGen(epollWait),
    // (its strings as pointer and length, as wasix_32v1's ABI lowers them; args and envs arrays of NUL-terminated
    // strings, envs none or empty: the process's, as wasix-libc's system() passes an empty one)
    proc_spawn3: wrapGen((name, nameLen, args, nargs, envs, nenvs, ops, nops, sigs, nsigs, search, path, pathLen, out) => spawn(str(name, nameLen), cstrs(args, nargs), envs && nenvs ? envOf(cstrs(envs, nenvs)) : null, ops, nops, sigs, nsigs, search, path ? str(path, pathLen) : "", out)),
    // (args, envs: line-feed lists)
    proc_spawn2: wrapGen((name, nameLen, args, argsLen, envs, envsLen, ops, nops, sigs, nsigs, search, path, pathLen, out) => { const e = envs && envsLen ? lines(str(envs, envsLen)) : null; return spawn(str(name, nameLen), lines(str(args, argsLen)), e?.length ? envOf(e) : null, ops, nops, sigs, nsigs, search, path ? str(path, pathLen) : "", out); }),
    // pid: __wasi_option_pid_t (tag, pid at 4); status: __wasi_join_status_t (tag; exit_normal's code, or exit_signal's
    // code and signal, at 2 and 4). A signal the program takes meanwhile ends a wait with EINTR (proc.call's).
    proc_join: wrapGen(function* (pp, flags, sp) {
      if (!proc.call && !async) return ECHILD;
      const some = dv().getUint8(pp) === 1, r = yield* ask({ op: "join", pid: some ? dv().getUint32(pp + 4, true) : null, nonblock: !!(flags & 1) }, true);
      if (r.errno) return r.errno;
      const d = dv();
      d.setUint8(pp, 1); d.setUint32(pp + 4, r.pid ?? 0, true);
      d.setUint8(sp, r.nothing ? 0 : r.signal ? 2 : 1);
      d.setUint16(sp + 2, r.nothing || r.signal ? 0 : r.code & 0xff, true);
      d.setUint8(sp + 4, r.signal ?? 0);
      if (!r.nothing) kids.delete(r.pid);
    }),
    // To itself (its pid): proc_raise's; anyone else's through the process side (its children's kill, else kill-pid).
    proc_signal: wrapGen(function* (pid, sig) {
      if (sig < 0 || sig > 64) return E.INVAL;
      if (pid === (proc.pid ?? 1)) return sig ? raise(sig) : E.SUCCESS;
      if (!proc.call && !async) return E.NOSYS;
      return (yield* ask({ op: "signal", pid, sig })).errno || E.SUCCESS;
    }),
  };
  for (const name of Object.keys(gens)) imp[name] = (...a) => run(gens[name](...a));
  for (const [name, fn] of Object.entries(imp)) {
    if (TRAPS.has(name) || name === "proc_exit2" || name === "thread_exit") continue;
    imp[name] = (...a) => { const r = fn(...a); afterCall(); return r; };
  }
  // wasi-threads' wasi.thread-spawn(start_arg) -> tid, or a negative number (wasi-libc's pthread_create: EAGAIN).
  const threadSpawn = (arg) => { const tid = proc.threadSpawn ? proc.threadSpawn(arg) : -1; afterCall(); return tid; };
  return { imports: imp, hooks: { afterCall, interrupt, onPipe, raise, kinds: { epoll: epollKind, event: eventKind } }, gens, threadSpawn };
}
