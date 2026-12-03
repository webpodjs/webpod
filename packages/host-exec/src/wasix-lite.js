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
import { PipeReader, PipeWriter } from "./pipe.js";

/** The module's imports from "wasix_32v1" (__wasixlibc_real.c's), for the ENOSYS stubs of what is not here. */
export const WASIX_IMPORTS = ["clock_time_set", "fd_dup", "fd_dup2", "fd_event", "fd_pipe", "tty_get", "tty_set", "getcwd", "chdir", "callback_signal", "thread_spawn_v2", "thread_sleep", "thread_id", "thread_join", "thread_parallelism", "thread_signal", "futex_wait", "futex_wake", "futex_wake_all", "thread_exit", "stack_checkpoint", "stack_restore", "path_open2", "fd_fdflags_get", "fd_fdflags_set", "proc_raise_interval", "proc_fork", "proc_fork_env", "proc_exit2", "proc_exec", "proc_exec2", "proc_exec3", "proc_exec4", "proc_spawn", "proc_spawn2", "proc_spawn3", "proc_id", "proc_parent", "proc_join", "proc_signal", "proc_signals_get", "proc_signals_sizes_get", "proc_snapshot", "port_bridge", "port_unbridge", "port_dhcp_acquire", "port_addr_add", "port_addr_remove", "port_addr_clear", "port_mac", "port_addr_list", "port_gateway_set", "port_route_add", "port_route_remove", "port_route_clear", "port_route_list", "sock_status", "sock_addr_local", "sock_addr_peer", "sock_open", "sock_pair", "sock_set_opt_flag", "sock_get_opt_flag", "sock_set_opt_time", "sock_get_opt_time", "sock_set_opt_size", "sock_get_opt_size", "sock_join_multicast_v4", "sock_leave_multicast_v4", "sock_join_multicast_v6", "sock_leave_multicast_v6", "sock_bind", "sock_listen", "sock_accept_v2", "sock_connect", "sock_recv_from", "sock_send_to", "sock_send_file", "resolve", "epoll_create", "epoll_ctl", "epoll_wait", "dl_invalid_handle", "dlopen", "dlsym", "call_dynamic", "closure_prepare", "closure_allocate", "closure_free", "reflect_signature", "context_create", "context_switch", "context_destroy"];
const TRAPS = new Set(["stack_checkpoint", "stack_restore", "proc_exec", "proc_exec2"]);
/** A WASI program's pipe (fd_pipe): 64 KB, a Linux pipe's. */
export const PIPE_BYTES = 1 << 16;
// Linux's (WASIX's numbering): the signals whose default action is to do nothing (CHLD, CONT, URG, WINCH; STOP, TSTP,
// TTIN, TTOU too: no job control here).
const IGNORED = new Set([17, 18, 19, 20, 21, 22, 23, 28]);
const SIGPIPE = 13;
/** Linux's names by number (a process's end by a signal, a signal message's). */
export const SIGNAL_NAMES = [null, "SIGHUP", "SIGINT", "SIGQUIT", "SIGILL", "SIGTRAP", "SIGABRT", "SIGBUS", "SIGFPE", "SIGKILL", "SIGUSR1", "SIGSEGV", "SIGUSR2", "SIGPIPE", "SIGALRM", "SIGTERM", "SIGSTKFLT", "SIGCHLD", "SIGCONT", "SIGSTOP", "SIGTSTP", "SIGTTIN", "SIGTTOU", "SIGURG", "SIGXCPU", "SIGXFSZ", "SIGVTALRM", "SIGPROF", "SIGWINCH", "SIGIO", "SIGPWR", "SIGSYS"];

/**
 * @param core createWasi(...).core
 * @param {object} [proc] the process: pid, ppid, cpus, signals ([{ sig, disp }]: 0 default, 1 ignore, from its parent),
 *   tty() -> { cols, rows } of its terminal, setRaw(raw) its terminal's raw mode, pending() -> signals that came meanwhile,
 *   onCallback() once the program has a signal callback
 * @returns {{ imports: object, hooks: { afterCall, interrupt, onPipe, raise } }} imports.wasix_32v1, and createWasi's
 *   hooks (give createWasi an o.hooks object and Object.assign these into it); interrupt() is for a wait's slices (it
 *   throws EINTR's { wasi } when the program handled a signal that came)
 */
export function wasixLite(core, proc = {}) {
  const { E, WasiExit, errno, u8, dv, str, fds, install, lowest } = core;
  const wrap = (fn) => (...a) => { try { return fn(...a) ?? E.SUCCESS; } catch (e) { return errno(e); } };
  const u32 = (p, v) => dv().setUint32(p, v >>> 0, true);
  const dispositions = new Map((proc.signals ?? []).map((s) => [s.sig, s.disp]));
  let callback = null;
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

  // The cwd as the runtime knows it (getcwd, and later a child's start): absolute, its "." and ".." taken out.
  const absolute = (p) => {
    const out = [];
    for (const c of (p.startsWith("/") ? p : core.cwd() + "/" + p).split("/")) { if (c === "..") out.pop(); else if (c && c !== ".") out.push(c); }
    return "/" + out.join("/");
  };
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
    proc_parent: (pid, out) => (pid !== (proc.pid ?? 1) ? E.SRCH : (u32(out, proc.ppid ?? 0), E.SUCCESS)),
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
    // One way, as Wasmer's: the first fd reads what the second writes.
    fd_pipe: (rp, wp) => {
      const sab = PipeWriter.create(PIPE_BYTES);
      const r = install(lowest(0), { kind: "pipe", r: new PipeReader(sab) });
      const w = install(lowest(0), { kind: "pipe", w: new PipeWriter(sab) });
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
    callback_signal: (p, n) => { callback = str(p, n) || "_signal"; proc.onCallback?.(); },
    // setitimer: sig once after interval (ns), or every interval; 0 cancels it.
    proc_raise_interval: (sig, interval, repeat) => {
      const ms = Number(interval) / 1e6;
      if (!ms) timers.delete(sig);
      else timers.set(sig, { next: performance.now() + ms, interval: repeat ? ms : 0 });
      return E.SUCCESS;
    },
    proc_exit2: (code) => { throw new WasiExit(code); },
    // The last thread (stage 1 has one): the process's exit.
    thread_exit: (code) => { throw new WasiExit(code); },
    // (a signal the program handled ends it: EINTR)
    thread_sleep: wrap((ns) => { core.sleep(BigInt(ns)); }),
    thread_id: (out) => (u32(out, 0), E.SUCCESS),
    thread_parallelism: (out) => (u32(out, proc.cpus ?? globalThis.navigator?.hardwareConcurrency ?? 1), E.SUCCESS),
  });
  for (const [name, fn] of Object.entries(imp)) {
    if (TRAPS.has(name) || name === "proc_exit2" || name === "thread_exit") continue;
    imp[name] = (...a) => { const r = fn(...a); afterCall(); return r; };
  }
  return { imports: imp, hooks: { afterCall, interrupt, onPipe, raise } };
}
