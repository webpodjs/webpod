// A wasm program's host process: a dedicated (classic) Worker that runs one WASI preview1 program on the
// process's 9P mounts, without Node's lib (no host-node.js, no node-lib.json): a few milliseconds and the program's own
// memory where a host node Worker takes about 200 ms and 55 MB. The controller starts it for a child whose route is
// kind "wasi" (src/spawn-route.js: an executable wasm module, or a tool launcher's marker) and speaks the same
// protocol 1 as to worker.js (README.md "Worker protocol"), the part a WASI program needs:
//   -> { type: "boot", protocol: 1, mounts, ctl, pids?, memory?, tree?, wasmModules?, net?, ifaces?, options?, stop? }      <- { type: "booted", version, protocol } | { type: "error" }
//   -> { type: "start", argv, env, cwd, pid, ppid, uid?, gid?, umask?, stdin, port?, wasm, memoryMB?, what?, tty?, stdinDemand?, detached?, outCredit?, rootFiles?, wasmModules?, marks?, landlock?, landlockNotice? }
//      (argv: the program's, argv[0] included; wasm: the module's path; env: as the program sees it, with
//      WEBPOD_LOCK_OWNER; memoryMB: what its manifest declares, reserved first when the controller answers reserves)
// <- { type: "reserve", mb, what } (blocks on ctl for { granted, over? } | { error }: then exit 75)
//   -> { type: "out-closed", fd }                                               (after start)
//   <- { type: "out", fd, data } ... { type: "exit", code, signal }  (on port when given, else here)
//   <- { type: "fallback", reason, rerun } | { type: "stdin-want", bytes } | { type: "wasm-module", key, module }
// A WASI program has no signal handlers: a kill is the controller's terminate(), as for a node process without one.
// Its stop (boot's: an Int32 the controller sets before it terminates this Worker) ends the program at its next
// call or in its wait, nothing more of it seen: Chromium lets a Worker that does not return to its event loop run 2 s
// after terminate(). On WebKit, which does not end a terminated Worker's wasm loop at all, in its loops too: its module
// is rewritten so (wasm-stop.js: pollsOn). The program runs holding its process's Web Lock (proc-lock.js): the
// end of a killed process is seen once the lock is free (its owner's kill, wasix-proc.js's).
// What it writes to a pipe nobody reads any more ends it with SIGPIPE, as the kernel's default action. A trap
// (unreachable: wasi-libc's abort(), a Rust panic) is SIGABRT. A module that cannot be instantiated here (imports
// other than WASI preview1's, wasi-threads' and wasix-lite's: the rest of WASIX) falls back: the guest runs the command
// instead (rerun).
// A WASIX program (one that imports wasix_32v1: wasix-lite.js, docs/design/wasix-lite.md §4.1), and a program of
// wasi-threads alone (wasm32-wasip1-threads, env.memory and wasi.thread-spawn without WASIX's calls: a Rust program's
// std threads), runs on a thread of the process: this Worker again, which the controller boots as one (sessions of its
// own) and starts with the port to the process side; the process side (this Worker as started above) sends it the program and takes the process's
// events meanwhile. The signals its owner sends (once the program has a signal callback it says "signals": all but
// SIGKILL and SIGSTOP), and its pipes the owner closed, go to the thread in a SharedArrayBuffer word, looked at after
// each call and in its waits (EINTR, or the wait goes on, as the program's callback says).
//   <- { type: "wasix-thread", tid, port } ... { type: "thread-end", tid }                  (the process side)
//   -> { type: "start", wasixThread: true, pid, ppid, uid?, gid?, port }                    (the thread, after its boot)
//   port -> { type: "run", module, argv, env, cwd, pid, ppid, uid, gid, umask, tty, size?, stdin, stdinDemand, outCredit, word, chan, signals? }
//   port <- { type: "out" | "exit" | "fallback" | "signals" | "tty" | "stdin-want", ... } | { type: "error", message }
// port <- { type: "call", id, op: "spawn" | "join" | "signal",... } | { type: "call-cancel", id }
//   port <- { type: "call", id, op: "sock-bind" | "sock-listen" | "sock-accept" | "sock-connect" | "resolve", ... }
// | { type: "sock-bell" | "sock-close", sid } | { type: "sock-send-to", sid, address, port, family, data }
// Its children are the process side's, as a node process's (spawn, reap, kill, kill-pid,
// guest-which); start's signals, its parent's dispositions, go to the thread's proc_signals_get. So are its sockets (
// wasix-net.js, on boot's net port, a host node process's listen, udp-* and unix-* with the controller; the thread's side
// wasix-sock.js).
"use strict";
const hostImport = (u) => import(u), hostPost = self.postMessage.bind(self);
const PROTOCOL = 1;
// This build's version (worker.js's VERSION): booted tells it.
const VERSION = "0.0.0";
const te = new TextEncoder(), td = new TextDecoder();
/** Output its owner has not taken past which a write waits. */
const OUT_WINDOW = 1 << 20;
// A WASIX program's thread: its id, and the word the process side tells it the process's events in (Int32:
// [W_SEQ] bumped at each, [W_SIG, +1] the signals that came, bits of 1-31 and 32-63, [W_OUT + fd - 1] fd 1's or 2's
// reader gone).
const WASIX_TID = 1, W_SEQ = 0, W_SIG = 1, W_OUT = 3, WORD_BYTES = 32;
// A program with threads: each thread's chan, CHAN_SLOTS slots of [id, value, flags, 0]; preview 1's calls a
// thread answers itself; wasix_32v1's the process side answers (with sock_*: the fd table's, the cwd's, the children's,
// the timer's); at most MAX_THREADS threads at once (wasi-threads' tid of a thread past them: EAGAIN in pthread_create).
const CHAN_SLOTS = 8, MAX_THREADS = 64, E_AGAIN = 6, E_INTR = 27;
const THREAD_P1 = new Set(["args_get", "args_sizes_get", "environ_get", "environ_sizes_get", "clock_res_get", "clock_time_get", "proc_exit", "proc_raise", "random_get", "sched_yield"]);
const PROCESS_WASIX = new Set(["fd_dup", "fd_dup2", "fd_fdflags_get", "fd_fdflags_set", "fd_pipe", "fd_event", "epoll_create", "epoll_ctl", "epoll_wait", "tty_get", "tty_set", "getcwd", "chdir", "proc_spawn", "proc_spawn2", "proc_spawn3", "proc_join", "proc_parent", "proc_raise_interval", "resolve"]);
/** The signals a WASIX program with a callback takes (its owner sends them): all but SIGKILL and SIGSTOP. */
const CATCHABLE = Array.from({ length: 31 }, (_, i) => i + 1).filter((n) => n !== 9 && n !== 19);
// Linux errnos (the 9P server's Rlerror) -> their names, for the errors of the VFS (wasi-preview1.js maps the names).
const ERRNO = { 1: "EPERM", 2: "ENOENT", 4: "EINTR", 5: "EIO", 7: "E2BIG", 9: "EBADF", 11: "EAGAIN", 12: "ENOMEM", 13: "EACCES", 16: "EBUSY", 17: "EEXIST", 18: "EXDEV", 19: "ENODEV", 20: "ENOTDIR", 21: "EISDIR", 22: "EINVAL", 23: "ENFILE", 24: "EMFILE", 25: "ENOTTY", 26: "ETXTBSY", 27: "EFBIG", 28: "ENOSPC", 29: "ESPIPE", 30: "EROFS", 31: "EMLINK", 32: "EPIPE", 34: "ERANGE", 36: "ENAMETOOLONG", 38: "ENOSYS", 39: "ENOTEMPTY", 40: "ELOOP", 95: "EOPNOTSUPP", 122: "EDQUOT" };

// (the start waits for its process's lock: the process's events after it)
let booting = null, starting = null, control = null;
// (ms from this Worker's creation to its boot's end: WEBPOD_HOST_STATS's marks.boot)
let bootedAt = 0;
self.addEventListener("message", ({ data: m }) => {
  if (m?.type === "boot") {
    booting = boot(m).then((start) => { bootedAt = Math.round(performance.now()); hostPost({ type: "booted", version: VERSION, protocol: PROTOCOL }); return start; }, (e) => { hostPost({ type: "error", message: String(e?.message ?? e) }); throw e; });
  } else if (m?.type === "start") {
    if (!booting) return hostPost({ type: "error", message: "start before boot" });
    starting = booting.then((start) => start(m), () => {});
  } else if (m?.type === "out-closed" || m?.type === "signal" || m?.type === "child-exit") (starting ?? booting)?.then(() => control?.(m), () => {});
  // (a WASIX program's sockets: the controller's for its unix and UDP sockets)
  else if (m?.type === "udp-message" || (typeof m?.type === "string" && m.type.startsWith("unix-"))) (starting ?? booting)?.then(() => netMessage?.(m), () => {});
});
let netMessage = null;
/** A program's end by its stop: through its frames and this Worker's handlers, none of them its error. */
class Stopped extends Error {}
self.addEventListener("error", (e) => { if (e.error instanceof Stopped) e.preventDefault(); });
self.addEventListener("unhandledrejection", (e) => { if (e.reason instanceof Stopped) e.preventDefault(); });

async function boot(m) {
  if (m.protocol !== PROTOCOL) throw new Error("host-exec wasi worker " + VERSION + " speaks protocol " + PROTOCOL + ", got " + m.protocol);
  const opt = m.options ?? {};
  const [{ RingConsumer, RingProducer }, { P9Vfs, MountVfs, CLIENT_SPIN_US, byTypeName, serverProfile }, { PipeReader, waitGC, letGCRun, setWaitHook, isWebKit }, { roTree }, { createWasi, WasiExit }, { wasiFs, wasiStdio }, { devVfs }, { wasixLite, WASIX_IMPORTS, SIGNAL_NAMES, ThreadExit, memoryImport }, { wasixProcess }, { wasixSockets }, { wasixNet }, { netClient }, { udpClient }, { unixClient }, { gcWaits, gcYield }, { procLock, holdProcLock, procStopped }, { stopLoops }, { fifoVfs }, { procVfs }, { confine, NOTICE: LANDLOCK_NOTICE }] = await Promise.all(
    ["./abi/index.js", "./p9-vfs.js", "./pipe.js", "./ro-tree.js", "./wasi-preview1.js", "./wasi-vfs.js", "./dev-vfs.js", "./wasix-lite.js", "./wasix-proc.js", "./wasix-sock.js", "./wasix-net.js", "./net-client.js", "./udp-socket.js", "./unix-socket.js", "./wasm-gc.js", "./proc-lock.js", "./wasm-stop.js", "./fifo.js", "./proc-vfs.js", "./landlock.js"].map((p) => hostImport(new URL(p, self.location.href).href)),
  );
  // tty: which of fds 0-2 are a terminal (start's, the guest shim's processes); stdin: its pipe, once started.
  const proc = { uid: 0, gid: 0, umask: 0o22, effects: false, exited: false, tty: [false, false, false], stdin: null, out: null };
  // Where stdio and the exit go: the owner's port (a child process) or the controller.
  let sink = hostPost;
  // The controller's session (worker.js's: host-lock.js names a lock's owner by it).
  const pids = m.pids ? new Int32Array(m.pids) : null;
  const session = pids && pids.length > 1 && Atomics.load(pids, 1) ? (Atomics.load(pids, 1) >>> 0).toString(16) : "";
  // Its stop (see the top), looked at in each wait (its slices shorter with one) and at each of the program's calls.
  const stopWord = m.stop ? new Int32Array(m.stop) : null, slice = (ms) => (stopWord ? Math.min(ms, 100) : ms);
  const stopped = () => !!stopWord && Atomics.load(stopWord, 0) !== 0;
  // Its pause (start's stopWord, a run's pause: SIGSTOP, SIGTSTP): [0] 1 while it is stopped, waited out at the same
  // places, its stop looked at meanwhile.
  let pauseWord = null;
  const checkStop = () => {
    if (stopped()) throw new Stopped();
    while (pauseWord && Atomics.load(pauseWord, 0) === 1) { waitGC(pauseWord, 0, 1, 100); if (stopped()) throw new Stopped(); }
  };
  // (wasm-stop.js's import: the stop, which the program's polled loops then end with a trap)
  const webpod = { poll: () => (stopped() ? 1 : 0) };
  // A message the controller answers in ctl while this process waits (worker.js's ctlCall): a reserve.
  const ctlCall = (msg) => {
    const ctl = new Int32Array(m.ctl, 0, 2);
    Atomics.store(ctl, 0, 0);
    hostPost(msg);
    while (Atomics.load(ctl, 0) === 0) { waitGC(ctl, 0, 0, slice(5000)); checkStop(); }
    const n = new DataView(m.ctl).getUint32(8, true);
    return JSON.parse(td.decode(new Uint8Array(m.ctl, 12, n).slice()));
  };

  // ---- WEBPOD_HOST_STATS: the program's calls by name ([count, ms], its 9P waits in them), its 9P requests as worker.js
  // counts a node process's (p9Link's st) and the FS Worker's time on them (serverProfile); from profileOn(), at a
  // start with it in the env. Without it nothing is counted or timed. ----
  let st = null, calls = null;
  const profs = [];
  const profileOn = () => {
    st = { calls: 0, posts: 0, waits: 0, waitMs: 0, bytesOut: 0, types: {}, callTypes: {} };
    calls = {};
    for (const [, p] of profs) p.start();
  };
  /** An import namespace with each function timed into calls (as it is before profileOn). */
  const profiled = (ns) => {
    if (!calls) return ns;
    const out = {};
    for (const [k, fn] of Object.entries(ns)) {
      out[k] = typeof fn !== "function" ? fn : (...a) => {
        const t = performance.now();
        try { return fn(...a); } finally { const e = (calls[k] ??= [0, 0]); e[0]++; e[1] += performance.now() - t; }
      };
    }
    return out;
  };
  const profile = () => {
    if (!st) return null;
    // (the requests posted answered: the server counted them)
    try { drainAll(); } catch {}
    const ms = (x) => Math.round(x * 10) / 10;
    const server = Object.fromEntries(profs.map(([prefix, p]) => [prefix, p.take()]).filter(([, t]) => Object.keys(t).length));
    return {
      calls: Object.fromEntries(Object.entries(calls).sort((a, b) => b[1][1] - a[1][1]).map(([k, [n, t]]) => [k, [n, ms(t)]])),
      p9: { ...st, waitMs: Math.round(st.waitMs), types: byTypeName(st.types), callTypes: byTypeName(st.callTypes) },
      server,
    };
  };
  const count = (msg, call) => {
    st.bytesOut += msg.length;
    st.types[msg[4]] = (st.types[msg[4]] ?? 0) + 1;
    if (call) { st.calls++; st.callTypes[msg[4]] = (st.callTypes[msg[4]] ?? 0) + 1; } else st.posts++;
  };

  // ---- 9P mounts: one session each, a request ring and a reply ring (worker.js's, without the asynchronous batches:
  // a WASI program's calls are all synchronous) ----
  const drains = [];
  const clientSpin = (opt.clientSpinUs ?? CLIENT_SPIN_US) / 1000;
  const p9mount = ({ prefix, session: s, dev }, index) => {
    const tx = new RingProducer(s.memory, s.req), rx = new RingConsumer(s.memory, s.rep);
    const posted = [];
    const waitReply = () => {
      let r;
      if (clientSpin) { const until = performance.now() + clientSpin; do { r = rx.tryPop(); if (r) return r; } while (performance.now() < until); }
      for (;;) {
        r = rx.tryPop();
        if (r) return r;
        if (rx.prepareWait()) { const [w, i, v] = rx.waitTarget(); waitGC(w, i, v, slice(1000)); checkStop(); }
      }
    };
    const nextReply = (block) => {
      const r = rx.tryPop();
      if (r || !block) return r;
      if (!st) return waitReply();
      const t0 = performance.now(), w = waitReply();
      st.waits++;
      st.waitMs += performance.now() - t0;
      return w;
    };
    const send = (msg) => {
      for (let spins = 1; !tx.tryPush(msg); spins++) {
        if (!(spins % 100)) { letGCRun(); checkStop(); }
        const r = posted.length ? nextReply(false) : null;
        if (r) posted.shift()(r); else Atomics.wait(...tx.waitTarget(), 1);
      }
    };
    const drain = () => { while (posted.length) posted.shift()(nextReply(true)); };
    const poll = () => { while (posted.length) { const r = nextReply(false); if (!r) return; posted.shift()(r); } };
    const call = (msg) => { if (st) count(msg, true); send(msg); drain(); return nextReply(true); };
    const post = (msg, onReply) => { if (st) count(msg, false); send(msg); posted.push(onReply ?? (() => {})); };
    drains.push(drain);
    const prof = serverProfile(s);
    if (prof) profs.push([prefix, prof]);
    // No fs.watch here: the server need not post this session's events.
    if (typeof s.quiet === "number") Atomics.store(new Int32Array(s.memory, s.quiet, 1), 0, 1);
    const vfs = new P9Vfs({
      call, post, drain, poll, prefix, errname: (e) => ERRNO[e], creds: () => ({ uid: proc.uid, gid: proc.gid, umask: proc.umask }), dev: Number.isInteger(dev) ? dev : 0x9f9 + index,
      msize: Math.min(opt.msize ?? 512 << 10, tx.maxMessageLen & ~63), gen: typeof s.gen === "number" ? new Int32Array(s.memory, s.gen, 1) : null, serverAppend: s.append === true,
    });
    return { prefix, vfs };
  };
  const drainAll = () => { for (const d of drains) d(); };
  // A write to the read-only tree (the guest's root file system, writable there): the guest runs the command instead
  // while nothing visible happened yet, as worker.js does for a node process.
  const outsideShares = (p) => { if (!proc.effects) fallback("writing " + p + ", outside the host's shares,"); };
  // /dev's devices (dev-vfs.js), as a node process has them: its terminal is the process's.
  const dev = devVfs({ host: { tty: proc.tty, write: (fd, b) => proc.out(fd, b.slice()) }, readTty: (buf) => (proc.tty[0] && proc.stdin ? proc.stdin.read(buf, false) : 0), random: (buf) => { for (let i = 0; i < buf.length; i += 65536) { const b = new Uint8Array(Math.min(65536, buf.length - i)); crypto.getRandomValues(b); buf.set(b, i); } }, onWrite: outsideShares });
  // (the guest's root as the read-only tree has it, and start's rootFiles over it: the pod's CA files)
  const root = roTree(m.tree ?? null, { execPath: "/usr/local/bin/node", onWrite: outsideShares, want: (id, part) => hostPost({ type: "tree-want", id, part }) });
  for (const t of Array.isArray(m.trees) ? m.trees : []) root.addTree(t);
  // /proc, as a node process's (proc-vfs.js): this program's own entry from its start's, the others' from the controller
  const procFs = procVfs({
    self: () => ({ pid: proc.pid ?? 0, ppid: proc.ppid ?? 0, uid: proc.uid, gid: proc.gid, umask: proc.umask, argv: proc.argv ?? [], env: proc.env ?? {}, cwd: proc.cwd ?? "/", start: proc.start }),
    query: m.proc ? (msg) => ctlCall(msg) : null,
    os: () => ({ cpus: m.cpus, ...(m.boot ? { boot: m.boot } : {}) }),
    mounts: () => vfs.mounts.map((x) => x.prefix).sort((a, b) => (a === "/" ? -1 : b === "/" ? 1 : a < b ? -1 : 1)),
    fds: () => vfs.openFiles(),
  });
  root.addMountPoints((m.mounts ?? []).map((x) => x.prefix));
  const vfs = new MountVfs([...(m.mounts ?? []).map(p9mount), { prefix: "/dev", vfs: dev }, { prefix: "/proc", vfs: procFs }, { prefix: "/", vfs: root }]);
  if (m.fifos) vfs.fifo = fifoVfs({ pool: m.fifos, call: ctlCall });
  // What changes a file system is a side effect (worker.js's list); /dev's devices change nothing.
  const devFd = (fd) => vfs.fds.get(fd)?.v === dev;
  for (const k of ["write", "mkdir", "mknod", "rmdir", "unlink", "symlink", "chmod", "chown", "utimes", "rename", "link", "fchmod", "fchown", "futimes", "ftruncate"]) {
    const f = vfs[k];
    vfs[k] = function (...a) { const r = f.apply(this, a); if (!(k === "write" && devFd(a[0]))) proc.effects = true; return r; };
  }
  const open = vfs.open;
  vfs.open = function (p, flags, mode) { const fd = open.call(this, p, flags, mode); if (((flags & 3) !== 0 || (flags & 0o1100) !== 0) && !devFd(fd)) proc.effects = true; return fd; };

  // Compiled Modules shared by the page's processes (worker.js host.wasmModule; the key is impl-wasi.js's, so node:wasi
  // and this runner share them): the controller's at boot, the ones compiled here posted to it.
  const modules = new Map(Object.entries(m.wasmModules ?? {}));
  // (the bytes of the ones compiled here: a module that imports its memory says its limits only there)
  const bytesOf = new WeakMap();
  const readBytes = (path) => {
    const b = vfs.readFile(path);
    if (b) return b;
    const fd = vfs.open(path, 0, 0);
    try { return vfs.readAll(fd); } finally { vfs.close(fd); }
  };
  const bytesAt = (path, mod) => bytesOf.get(mod) ?? readBytes(path);
  // WEBPOD_HOST_STATS: the phases of the program's start (start's marks, the controller's; then its module's read,
  // rewrite and compile here, none when the page had it, and its instantiation), for its stats trace.
  let marks = null;
  const timed = (k, f) => {
    if (!marks) return f();
    const t = performance.now();
    try { return f(); } finally { marks[k] = (marks[k] ?? 0) + Math.round(performance.now() - t); }
  };
  const moduleOf = (path, bytes) => {
    const st = vfs.stat(path, true), key = path + ":" + st.size + ":" + st.mtimeMs;
    let mod = modules.get(key);
    if (mod) return mod;
    bytes ??= timed("read", () => readBytes(path));
    mod = timed("compile", () => new WebAssembly.Module(bytes));
    bytesOf.set(mod, bytes);
    modules.set(key, mod);
    hostPost({ type: "wasm-module", key, module: mod });
    return mod;
  };
  // On WebKit, which does not end a terminated Worker's wasm loop, the program's loops polled: wasm-stop.js's
  // webpod.poll, its stop word, every POLL_EVERY iterations of a call's loops. WEBPOD_WASM_STOP in its env: 0 not, 1 on
  // any browser (Chromium's 2 s after terminate() spared too).
  const pollsOn = (env) => !!stopWord && (env?.WEBPOD_WASM_STOP === "1" || (isWebKit && env?.WEBPOD_WASM_STOP !== "0"));
  // The module of path so rewritten, as moduleOf shares it (a rewritten Module's key ends in its rewrites), compiled
  // from its bytes (not as it was too); as it was when it cannot be, shared under the same key, so that no later
  // process tries again. null for one with threads, which imports its memory: threaded's rewrite polls its loops.
  const polledOf = (path) => {
    const st = vfs.stat(path, true), key = path + ":" + st.size + ":" + st.mtimeMs + ":stop-poll";
    let pm = modules.get(key);
    if (pm) return pm;
    const bytes = timed("read", () => readBytes(path));
    try { if (memoryImport(bytes)) return null; } catch { return null; }
    let rb = null;
    try { rb = timed("rewrite", () => stopLoops(bytes)); } catch {}
    if (rb) try { pm = timed("compile", () => new WebAssembly.Module(rb)); } catch {}
    pm ??= moduleOf(path, bytes);
    modules.set(key, pm);
    hostPost({ type: "wasm-module", key, module: pm });
    return pm;
  };

  // The end: once, after the last request reached the server (a child that looks next sees what this one wrote); the
  // program does nothing more (its lock let go: unlock, the start's).
  const exit = (code, signal = null) => {
    if (proc.exited) return;
    proc.exited = true;
    try { drainAll(); } catch {}
    sink({ type: "exit", code, signal, ...(proc.stats?.() ?? {}) });
    proc.unlock?.();
  };
  const fallback = (reason) => {
    if (proc.exited) return;
    proc.exited = true;
    try { drainAll(); } catch {}
    sink({ type: "fallback", reason, rerun: !proc.effects });
    proc.unlock?.();
    // Nothing of the program's runs any more: the owner ends this Worker.
    for (const stop = new Int32Array(new SharedArrayBuffer(4)); ; ) waitGC(stop, 0, 0);
  };
  class Ended extends Error {}

  // ---- A thread of a WASIX program with threads: the module again, on
  // the process's shared memory; the main thread runs _start, another wasi_thread_start(tid, its start). Its fd calls
  // go to the process side, which has the fd table (fwd); what is a thread's own stays here: argv, the environment, the
  // clocks, random, its signals (its word: the main thread's has the process's), futexes, thread_*. ----
  const runThreaded = (r) => {
    Object.assign(proc, { pid: r.pid, ppid: r.ppid ?? 0, uid: r.uid ?? proc.uid, gid: r.gid ?? proc.gid, umask: r.umask ?? proc.umask });
    pauseWord = r.pause ? new Int32Array(r.pause) : null;
    for (let i = 0; i < 3; i++) proc.tty[i] = !!r.tty?.[i];
    const memory = r.memory, tid = r.tid, main = tid === WASIX_TID, word = new Int32Array(r.word), chan = new Int32Array(r.chan);
    // (the process's monotonic clock: the process side's performance.now())
    const offset = performance.timeOrigin - r.base, now = () => performance.now() + offset;
    const none = [];
    let seen = 0, wx = null;
    // (its stop with them: at each call, and in each wait, as wasix-lite.js looks at them)
    const pending = () => {
      checkStop();
      const q = Atomics.load(word, W_SEQ);
      if (q === seen) return none;
      seen = q;
      const sigs = [];
      for (let k = 0; k < 2; k++) for (let bits = Atomics.exchange(word, W_SIG + k, 0) >>> 0, b = 0; bits; b++, bits >>>= 1) if (bits & 1) sigs.push(k * 32 + b);
      return sigs;
    };
    const sleep = (ns) => {
      for (let end = performance.now() + Number(ns) / 1e6, left; (left = end - performance.now()) > 0; ) {
        waitGC(word, W_SEQ, Atomics.load(word, W_SEQ), Math.min(left, 50));
        wx.hooks.interrupt();
      }
    };
    // A call of the process side's: posted, its answer in this thread's slot of chan ([id, value, flags]: 1 SIGPIPE, this
    // thread's), one slot a depth (a signal's handler that makes calls in a wait). A signal the program handled in its
    // wait (EINTR) is cancel: the process side answers EINTR, or what the call did meanwhile.
    let seq = 0, depth = 0;
    const ask = (name, args) => {
      if (depth >= CHAN_SLOTS) return E_AGAIN;
      const at = depth++ * 4, id = ++seq;
      try {
        Atomics.store(chan, at, 0);
        sink({ type: "fd", id, slot: at, name, args });
        let cancelled = false;
        for (;;) {
          const v = Atomics.load(chan, at);
          if (v === id) break;
          waitGC(chan, at, v, 50);
          checkStop();
          if (cancelled || Atomics.load(chan, at) === id) continue;
          try { wx.hooks.interrupt(); } catch (e) { if (e?.wasi !== E_INTR) throw e; cancelled = true; sink({ type: "fd-cancel", id }); }
        }
        if (Atomics.load(chan, at + 2) & 1) wx.hooks.onPipe();
        return Atomics.load(chan, at + 1);
      } finally { depth--; }
    };
    const fwd = (name) => (...args) => { const v = ask(name, args); wx.hooks.afterCall(); return v; };
    const hooks = {};
    const w = createWasi({ args: r.argv, env: r.env, cwd: r.cwd ?? "/", fs: {}, preopens: [], stdio: { read: () => 0, write: () => {}, tty: proc.tty, pipe: "socket" }, sleep, hooks, now });
    w.setMemory(memory);
    let announced = false;
    wx = wasixLite(w.core, {
      pid: proc.pid, ppid: proc.ppid, cpus: navigator.hardwareConcurrency, pending, env: r.env, signals: r.signals ?? [], tid, callback: r.callback ?? null,
      onCallback: (name) => { if (!announced) { announced = true; sink({ type: "signals", signals: CATCHABLE, name }); } },
      threadSpawn: (arg) => ask("thread-spawn", [arg]),
      threadJoin: (t) => ask("thread-join", [t]),
      threadSignal: (t, sig) => ask("thread-signal", [t, sig]),
    });
    Object.assign(hooks, wx.hooks);
    setWaitHook(wx.hooks.interrupt);
    // preview 1's: a thread's own here, the rest the process side's (poll_oneoff of clocks alone: a sleep, here)
    const p1 = {};
    for (const [name, fn] of Object.entries(w.imports.wasi_snapshot_preview1)) p1[name] = THREAD_P1.has(name) ? fn : fwd(name);
    const clocksOnly = (inp, n) => { const d = new DataView(memory.buffer); for (let i = 0; i < n; i++) if (d.getUint8(inp + i * 48 + 8) !== 0) return false; return n > 0; };
    const pollHere = w.imports.wasi_snapshot_preview1.poll_oneoff, pollThere = fwd("poll_oneoff");
    p1.poll_oneoff = (inp, outp, n, np) => (clocksOnly(inp, n) ? pollHere(inp, outp, n, np) : pollThere(inp, outp, n, np));
    const x = { ...wx.imports };
    for (const name of Object.keys(x)) if (PROCESS_WASIX.has(name) || name.startsWith("sock_")) x[name] = fwd(name);
    // (a signal to itself: its own, at once)
    const signalThere = fwd("proc_signal");
    x.proc_signal = (pid, sig) => (pid === proc.pid ? wx.imports.proc_signal(pid, sig) : signalThere(pid, sig));
    // (WEBPOD_HOST_STATS: the main thread's calls, for the process side's stats trace, which has its 9P: the fd calls')
    if (main && r.env?.WEBPOD_HOST_STATS) { profileOn(); proc.stats = () => ({ profile: { calls: profile().calls } }); }
    const tp1 = profiled(p1);
    let instance, code;
    // (on WebKit its waits in slices, the module rewritten by the process side: sched_yield lets a collection end, wasm-gc.js)
    try { instance = new WebAssembly.Instance(r.module, gcYield(r.module, { env: { memory }, wasi: { "thread-spawn": wx.threadSpawn }, wasi_snapshot_preview1: tp1, wasi_unstable: tp1, wasix_32v1: profiled(x), webpod }, letGCRun)); }
    catch (e) {
      if (main) return fallback("instantiating " + (r.argv[0] ?? "the module") + ": " + (e?.message ?? e));
      return sink({ type: "error", message: "instantiating a thread: " + (e?.message ?? e) });
    }
    const ended = (e) => {
      if (e instanceof Stopped || stopped()) return;
      if (e instanceof ThreadExit) return sink({ type: "thread-done", tid });
      if (e instanceof WasiExit) return e.signal ? exit(null, SIGNAL_NAMES[e.signal] ?? "SIGTERM") : exit(e.code >>> 0 & 0xff);
      try { sink({ type: "out", fd: 2, data: te.encode((r.argv[0] ?? "wasm") + ": wasm trap: " + (e?.message ?? e) + "\n") }); } catch {}
      exit(null, "SIGABRT");
    };
    if (!main) {
      w.setInstance(instance);
      // (its pthread_create returns now: the thread runs)
      sink({ type: "thread-started", tid });
      // (a thread_exit that libwebpod-wasix's pthread_exit made, its frames unwound: wasi_thread_start again, whose start
      // routine returns pthread_exit's value at once, and wasi-libc ends the thread as at its return: its keys'
      // destructors, its joiner woken, its stack freed)
      const exiting = (e) => e instanceof ThreadExit && instance.exports.__webpod_thread_exiting?.() === 1;
      try { instance.exports.wasi_thread_start(tid, r.startArg); } catch (e) {
        if (!exiting(e)) return ended(e);
        try { instance.exports.wasi_thread_start(tid, r.startArg); } catch (e2) { return ended(e2); }
      }
      return sink({ type: "thread-done", tid });
    }
    try { code = w.start(instance); } catch (e) { return ended(e); }
    exit(code >>> 0 & 0xff);
  };

  // ---- A WASIX program's thread (see the top): the program from the process side, run here with wasix-lite.js on this
  // Worker's mounts; its output, its end and what its owner should know go back on the port. ----
  const runThread = (r) => {
    Object.assign(proc, { pid: r.pid, ppid: r.ppid ?? 0, uid: r.uid ?? proc.uid, gid: r.gid ?? proc.gid, umask: r.umask ?? proc.umask });
    pauseWord = r.pause ? new Int32Array(r.pause) : null;
    for (let i = 0; i < 3; i++) proc.tty[i] = !!r.tty?.[i];
    proc.stdin = r.stdin ? new PipeReader(r.stdin) : null;
    const word = new Int32Array(r.word);
    const gone = (fd) => Atomics.load(word, W_OUT + fd - 1) !== 0;
    let wx = null, w = null;
    // What its owner has not taken yet: past OUT_WINDOW a write waits, its signals
    // looked at meanwhile.
    const credit = r.outCredit ? new Int32Array(r.outCredit) : null;
    let outSent = 0;
    const waitOut = (fd, n) => {
      if (!credit) return;
      for (;;) {
        const taken = Atomics.load(credit, 0), ahead = (outSent - taken) | 0;
        if (ahead <= 0 || ahead + n <= OUT_WINDOW || Atomics.load(credit, 1) || gone(fd)) break;
        waitGC(credit, 0, taken, 50);
        wx.hooks.interrupt();
      }
      outSent = (outSent + n) | 0;
    };
    // A pipe without a reader: SIGPIPE (its callback may take it), then EPIPE.
    proc.out = (fd, buf) => {
      if (gone(fd)) { wx.hooks.onPipe(); throw { wasi: w.core.E.PIPE }; }
      proc.effects = true;
      waitOut(fd, buf.length);
      sink({ type: "out", fd, data: buf }, [buf.buffer]);
    };
    const stdio = wasiStdio({ stdin: proc.stdin, want: r.stdinDemand ? (bytes) => sink({ type: "stdin-want", bytes }) : undefined, write: proc.out, tty: proc.tty, pipe: [proc.stdin ? "socket" : "char", "socket", "socket"] });
    // The signals the process side put in word (their bits, then W_SEQ bumped): each taken once; its stop with them.
    const none = [];
    let seen = 0;
    const pending = () => {
      checkStop();
      const q = Atomics.load(word, W_SEQ);
      if (q === seen) return none;
      seen = q;
      const sigs = [];
      for (let k = 0; k < 2; k++) for (let bits = Atomics.exchange(word, W_SIG + k, 0) >>> 0, b = 0; bits; b++, bits >>>= 1) if (bits & 1) sigs.push(k * 32 + b);
      return sigs;
    };
    // A sleep (thread_sleep, poll_oneoff's clock) waits on W_SEQ, which a signal bumps, in slices for the timers.
    const sleep = (ns) => {
      for (let end = performance.now() + Number(ns) / 1e6, left; (left = end - performance.now()) > 0; ) {
        waitGC(word, W_SEQ, Atomics.load(word, W_SEQ), Math.min(left, 50));
        wx.hooks.interrupt();
      }
    };
    // A call the process side answers: posted, its answer in chan ([0] the call's id once
    // it is there, [1] its length, JSON after 8 bytes). A wait a signal ends (interruptible: a join's) is EINTR, the call
    // given up (call-cancel: a join answered meanwhile is put back).
    const chan = new Int32Array(r.chan, 0, 2), chanData = new Uint8Array(r.chan, 8);
    let callId = 0;
    const call = (msg, interruptible = false) => {
      const id = ++callId;
      Atomics.store(chan, 0, 0);
      // (what this process wrote is on the server before a child looks)
      if (msg.op === "spawn") drainAll();
      sink({ type: "call", id, ...msg });
      for (;;) {
        const now = Atomics.load(chan, 0);
        if (now === id) return JSON.parse(td.decode(chanData.slice(0, Atomics.load(chan, 1))));
        waitGC(chan, 0, now, 50);
        checkStop();
        if (!interruptible || Atomics.load(chan, 0) === id) continue;
        try { wx.hooks.interrupt(); } catch (e) { sink({ type: "call-cancel", id }); throw e; }
      }
    };
    const hooks = {};
    w = createWasi({ args: r.argv, env: r.env, cwd: r.cwd ?? "/", fs: wasiFs(vfs), preopens: [["/", "/"]], stdio, sleep, hooks });
    let announced = false;
    // Its sockets: their rings this thread's, the rest the process side's calls.
    const sockets = wasixSockets(w.core, { call, post: (msg, transfer) => sink(msg, transfer), interrupt: () => wx.hooks.interrupt(), onPipe: () => wx.hooks.onPipe() });
    wx = wasixLite(w.core, {
      pid: proc.pid, ppid: proc.ppid, cpus: navigator.hardwareConcurrency, pending, call, env: r.env, signals: r.signals ?? [],
      tty: () => ({ cols: r.size?.cols ?? 80, rows: r.size?.rows ?? 24 }),
      setRaw: (raw) => sink({ type: "tty", fd: 0, raw }),
      onCallback: () => { if (!announced) { announced = true; sink({ type: "signals", signals: CATCHABLE }); } },
      imports: sockets.imports,
    });
    Object.assign(hooks, wx.hooks, sockets.hooks);
    hooks.kinds = { ...wx.hooks.kinds, ...sockets.hooks.kinds };
    setWaitHook(wx.hooks.interrupt);
    // (WEBPOD_HOST_STATS: its memory at its end and its profile, for the process side's stats trace)
    if (r.env?.WEBPOD_HOST_STATS) profileOn();
    const imp = profiled(w.imports.wasi_snapshot_preview1);
    let instance, code;
    if (r.env?.WEBPOD_HOST_STATS) proc.stats = () => ({ memoryBytes: instance?.exports.memory?.buffer.byteLength ?? 0, profile: profile() });
    try { instance = new WebAssembly.Instance(r.module, { wasi_snapshot_preview1: imp, wasi_unstable: imp, wasix_32v1: profiled(wx.imports), webpod }); }
    catch (e) { return fallback("instantiating " + (r.argv[0] ?? "the module") + ": " + (e?.message ?? e)); }
    try { code = w.start(instance); }
    catch (e) {
      if (e instanceof Stopped || stopped()) return;
      if (e instanceof WasiExit) { if (e.signal) return exit(null, SIGNAL_NAMES[e.signal] ?? "SIGTERM"); code = e.code; }
      else {
        try { sink({ type: "out", fd: 2, data: te.encode((r.argv[0] ?? "wasm") + ": wasm trap: " + (e?.message ?? e) + "\n") }); } catch {}
        return exit(null, "SIGABRT");
      }
    }
    exit(code >>> 0 & 0xff);
  };

  // A program runs holding its process's lock (proc-lock.js): a WASI program's process, a WASIX program's process side
  // and thread. Not a thread of a program with threads: what it does goes through the process side, which answers
  // nothing once it ended or was killed (its calls, its output, its 9P), and one in a wait the module's own
  // (memory.atomic.wait32) would keep a kill's end 2 s on Chromium.
  const held = (pid, run) => holdProcLock(procLock(session, pid)).then((release) => { proc.unlock = release; return run(); });
  const start = (s) => {
    // Files of the guest's root as the controller has them now (rootFiles: the pod's CA), over the tree's.
    for (const t of Array.isArray(s.trees) ? s.trees : []) root.addTree(t);
    if (Array.isArray(s.rootFiles)) root.add(s.rootFiles);
    // The Modules compiled since this Worker booted (a Worker of the pool booted ahead of them).
    for (const [key, mod] of Object.entries(s.wasmModules ?? {})) if (!modules.has(key)) modules.set(key, mod);
    if (s.wasixThread) {
      sink = (msg, transfer) => s.port.postMessage(msg, transfer);
      s.port.onmessage = ({ data: r }) => { if (r?.type === "run") void (r.threaded ? runThreaded(r) : held(r.pid, () => runThread(r))); };
      return;
    }
    Object.assign(proc, { pid: s.pid, ppid: s.ppid ?? 0, argv: s.argv ?? [], env: s.env ?? {}, cwd: s.cwd ?? "/", start: Date.now() });
    pauseWord = s.stopWord ? new Int32Array(s.stopWord) : null;
    if (s.uid !== undefined) proc.uid = s.uid;
    if (s.gid !== undefined) proc.gid = s.gid;
    if (s.umask !== undefined) proc.umask = s.umask;
    if (s.port) sink = (msg, transfer) => s.port.postMessage(msg, transfer);
    // A detached child's end goes to the controller too (worker.js's), which reaps it once its owner is gone.
    if (s.port && s.detached) {
      const toOwner = sink;
      sink = (msg, transfer) => { toOwner(msg, transfer); if (msg.type === "exit" || msg.type === "fallback") hostPost({ type: "detached-exit" }); };
    }
    const outClosed = [false, false, false];
    control = (c) => { if (c.type === "out-closed" && (c.fd === 1 || c.fd === 2)) outClosed[c.fd] = true; };
    if (s.port) s.port.onmessage = ({ data: x }) => { if (x?.type === "fd-closed" && (x.fd === 1 || x.fd === 2)) outClosed[x.fd] = true; };
    if (Array.isArray(s.tty)) for (let i = 0; i < 3; i++) proc.tty[i] = !!s.tty[i];
    proc.stdin = s.stdin ? new PipeReader(s.stdin) : null;
    const stdinDemand = s.stdinDemand === true;
    // What its owner has not taken yet of its output: past OUT_WINDOW bytes a write waits,
    // as on a full pipe. Start's outCredit, which the owner advances; nothing waits without it, nor once nobody takes
    // them (its [1]).
    const credit = s.outCredit ? new Int32Array(s.outCredit) : null;
    let outSent = 0;
    const waitOut = (n) => {
      if (!credit) return;
      for (;;) {
        const taken = Atomics.load(credit, 0), ahead = (outSent - taken) | 0;
        if (ahead <= 0 || ahead + n <= OUT_WINDOW || Atomics.load(credit, 1)) break;
        Atomics.wait(credit, 0, taken, slice(1000));
        checkStop();
      }
      outSent = (outSent + n) | 0;
    };
    proc.out = (fd, buf) => {
      // A pipe without a reader: SIGPIPE's default action ends the process (a WASI program cannot ignore it).
      if (outClosed[fd]) { exit(null, "SIGPIPE"); throw new Ended(); }
      proc.effects = true;
      waitOut(buf.length);
      sink({ type: "out", fd, data: buf }, [buf.buffer]);
    };
    // fds 0-2 as uvwasi has them (node:wasi's): a terminal a character device, a pipe a socket, and no stdin
    // (spawn's "ignore", an inherited none) /dev/null's, a character device (ripgrep searches the cwd then).
    const pipe = [proc.stdin ? "socket" : "char", "socket", "socket"];
    const stdio = wasiStdio({ stdin: proc.stdin, want: stdinDemand ? (bytes) => sink({ type: "stdin-want", bytes }) : undefined, write: proc.out, tty: proc.tty, pipe });
    const argv = s.argv ?? [], env = {};
    for (const [k, v] of Object.entries(s.env ?? {})) env[k] = String(v);
    // A confined process (landlock-run's rules, landlock.js), as worker.js's.
    if (Array.isArray(s.landlock) && s.landlock.length) {
      confine(vfs, s.landlock, s.pid);
      for (let i = 0; i < (s.landlockNotice | 0); i++) proc.out(2, te.encode(LANDLOCK_NOTICE));
    }
    marks = env.WEBPOD_HOST_STATS ? { ...(s.marks ?? {}), boot: bootedAt } : null;
    if (env.WEBPOD_HOST_STATS) profileOn();
    // The owner host-lock.js names this process's locks by (<pid>.<thread id>.<session>), for a WASI program that takes
    // the same dot-file locks ( sqlite3; impl-wasi.js gives node:wasi's the same): this process's,
    // not an inherited one.
    env.WEBPOD_LOCK_OWNER = proc.pid + ".0." + (session || "-");
    // Its memory (the manifest's memoryMB): it starts once the host's budget has room, else exits 75 saying why
    // (wpm's runner's words).
    if (s.memoryMB && m.memory) {
      const r = ctlCall({ type: "reserve", mb: s.memoryMB, what: s.what ?? argv[0] ?? s.wasm });
      if (r.error) { sink({ type: "out", fd: 2, data: te.encode("webpod: " + r.error + "\n") }); return exit(75); }
    }
    // WASI p1 has no cwd: only "/" is preopened; the route put the cwd in env's PWD ( convention: the tools' crt
    // chdirs there), but for a command whose manifest says cwd "none".
    // (a sleep on its stop, which ends it)
    const wait = stopWord ?? new Int32Array(new SharedArrayBuffer(4));
    const w = createWasi({ args: argv, env, cwd: s.cwd ?? "/", fs: wasiFs(vfs), preopens: [["/", "/"]], stdio, sleep: (ns) => { waitGC(wait, 0, 0, Number(ns) / 1e6); checkStop(); } });
    // WEBPOD_HOST_STATS (as worker.js's): the program's end as a stats trace: its wasm memory, a WASIX program's threads,
    // the phases of its start (marks), its calls, 9P requests and the FS Worker's time on them (a WASIX program's: what
    // its thread counted, over the process side's).
    const t0 = performance.now();
    const statsTrace = (x, more) => {
      if (!env.WEBPOD_HOST_STATS) return;
      const mb = (b) => Math.round((b ?? 0) / 2 ** 20 * 10) / 10;
      hostPost({ type: "trace", pid: proc.pid, text: "stats " + JSON.stringify({ pid: proc.pid, argv: argv.slice(0, 3).join(" ").slice(0, 80), code: x.code ?? null, signal: x.signal ?? null, wallMs: Math.round(performance.now() - t0), wasm: { memoryMB: mb(x.memoryBytes), ...more }, ...(marks ? { marks } : {}), ...profile(), ...x.profile }) });
    };
    // The signals its program has a handler for (its thread's callback): to its owner, and a child's to the controller
    // too, so that another process's kill of it reaches the handler (kill-pid) rather than ending it.
    const announce = (signals) => { sink({ type: "signals", signals }); if (s.port) hostPost({ type: "signals", signals }); };
    // A WASIX program with threads: this Worker is its process side and has
    // its fd table (createWasi's, o.async), its 9P sessions, sockets (wasix-sock.js and wasix-net.js both here) and
    // children, which its threads' calls reach (fwd of runThreaded); a thread Worker each (wasix-thread, as the
    // controller boots them: the main one's tid 1), the module on one shared memory made here. Nothing here waits: a call
    // that would is a generator (core.gens) left in waiting until what it yielded is ready (kick: after every call, at
    // the events here, else by a timer from 1 to 16 ms), or until a signal its thread's program handled ends it
    // (fd-cancel: EINTR thrown in), or a call of the process side's answers (router). A signal of the process's goes to
    // the main thread's word, one of a thread's (thread_signal) to its own; the end of any thread's program (exit, a
    // signal's default action, a trap) is the process's: every thread ends with it.
    const threaded = (mod, mi) => {
      let limits = null;
      try { limits = memoryImport(bytesAt(s.wasm, mod)); } catch {}
      if (!limits || limits.module !== mi.module || limits.name !== mi.name) return fallback("cannot read the memory " + s.wasm + " imports");
      if (!limits.shared) return fallback(s.wasm + " imports a memory that is not shared");
      let memory;
      try { memory = new WebAssembly.Memory({ initial: limits.initial, maximum: limits.maximum ?? limits.initial, shared: true }); }
      catch (e) { return fallback("a shared memory of " + (limits.maximum ?? limits.initial) + " pages: " + (e?.message ?? e)); }
      // On WebKit its memory.atomic.wait32 / wait64 (pthread's mutexes, conditions, joins) in slices with sched_yield
      // between them, as a napi-rs substitute's (wasm-gc.js): a thread blocked there keeps its heap's collection
      // from ending; its loops polled (pollsOn). The rewritten Module is shared as the others are (wasm-module).
      const poll = pollsOn(s.env);
      if (isWebKit || poll) {
        const st = vfs.stat(s.wasm, true), key = s.wasm + ":" + st.size + ":" + st.mtimeMs + (isWebKit ? ":gc-wait" : "") + (poll ? ":stop-poll" : "");
        let gm = modules.get(key);
        if (!gm) {
          const bytes = bytesAt(s.wasm, mod);
          let g = null, p = null;
          if (isWebKit) try { g = gcWaits(bytes); } catch {}
          if (poll) try { p = stopLoops(g ?? bytes); } catch {}
          // (one that does not compile: the one rewritten less, else the module as it was)
          for (const b of [p, g]) {
            if (!b || gm) continue;
            try { gm = new WebAssembly.Module(b); } catch {}
          }
          if (gm) { modules.set(key, gm); hostPost({ type: "wasm-module", key, module: gm }); }
        }
        if (gm) mod = gm;
      }
      // ---- its stdio (fds 0 to 2 the process's own) ----
      const stdin = s.stdin ? new PipeReader(s.stdin) : null, outClosed = [false, false, false];
      const credit = s.outCredit ? new Int32Array(s.outCredit) : null;
      let outSent = 0, cur = null;
      const full = (fd, n) => {
        if (!credit || outClosed[fd]) return false;
        const ahead = (outSent - Atomics.load(credit, 0)) | 0;
        return ahead > 0 && ahead + n > OUT_WINDOW && !Atomics.load(credit, 1);
      };
      const out = (fd, buf) => {
        if (outClosed[fd]) { if (cur) cur.sigpipe = true; throw { wasi: 64 }; }
        proc.effects = true;
        outSent = (outSent + buf.length) | 0;
        sink({ type: "out", fd, data: buf }, [buf.buffer]);
      };
      const stdio = { ...wasiStdio({ stdin, want: stdinDemand ? (bytes) => sink({ type: "stdin-want", bytes }) : undefined, write: out, tty: proc.tty, pipe: [stdin ? "socket" : "char", "socket", "socket"] }), full };
      // ---- its threads ----
      const threads = new Map(); // tid -> { tid, port, chan, word, gone }
      let nextTid = WASIX_TID + 1, callback = null, announced = false, threadsMax = 0;
      const notify = (t) => { for (let k = 0; k < CHAN_SLOTS; k++) Atomics.notify(t.chan, k * 4); };
      const raiseIn = (t, n) => {
        if (!t || !(n > 0 && n < 64)) return;
        Atomics.or(t.word, W_SIG + (n >> 5), 1 << (n & 31));
        Atomics.add(t.word, W_SEQ, 1);
        Atomics.notify(t.word, W_SEQ);
        notify(t);
      };
      const raiseMain = (n) => raiseIn(threads.get(WASIX_TID), n);
      const answerT = (t, at, id, value, flags) => {
        if (t.gone) return;
        Atomics.store(t.chan, at + 1, value | 0);
        Atomics.store(t.chan, at + 2, flags | 0);
        Atomics.store(t.chan, at, id);
        Atomics.notify(t.chan, at);
      };
      // ---- the process side's calls (spawn, join, signal; sockets, resolve): answered here (router) ----
      const calls = new Map();
      let callSeq = 0;
      const router = (id, reply) => { const k = calls.get(id); if (k) { calls.delete(id); k(reply); } };
      // ---- calls that wait (jobs), and what they wait for ----
      const jobs = new Map(), waiting = new Set();
      let timer = null, delay = 1;
      const errOf = (e) => { if (e instanceof Stopped) throw e; if (typeof e?.wasi === "number") return e.wasi; console.warn("host-exec: a WASIX call failed:", e); return 29; };
      const finish = (job, value) => { jobs.delete(job.key); waiting.delete(job); answerT(job.t, job.at, job.id, value, job.sigpipe ? 1 : 0); };
      const step = (job, input, error) => {
        if (proc.exited || job.t.gone) return jobs.delete(job.key);
        const was = cur;
        cur = job;
        let r;
        try { r = error ? job.gen.throw(error) : job.gen.next(input); }
        catch (e) { cur = was; return finish(job, errOf(e)); }
        cur = was;
        if (r.done) return finish(job, r.value ?? 0);
        const req = r.value;
        if (req.call) {
          const cid = ++callSeq;
          job.call = { cid, interruptible: !!req.interruptible };
          calls.set(cid, (reply) => { job.call = null; step(job, reply); });
          proc.effects = true;
          // (what this process wrote is on the server before a child looks)
          if (req.call.op === "spawn") drainAll();
          if (sockets.handles(req.call.op)) sockets.call({ ...req.call, id: cid }); else kids.call({ ...req.call, id: cid });
          return;
        }
        if (req.ready()) return step(job, true);
        if ((req.end ?? Infinity) <= performance.now()) return step(job, false);
        job.wait = req;
        waiting.add(job);
        schedule();
      };
      // Each waiting call whose wait is over, resumed (true: ready; false: its time is up), until none is.
      const kick = () => {
        let progressed = false;
        for (let again = true; again && waiting.size; ) {
          again = false;
          for (const job of [...waiting]) {
            if (!waiting.has(job)) continue;
            const ready = job.wait.ready();
            if (!ready && (job.wait.end ?? Infinity) > performance.now()) continue;
            waiting.delete(job);
            job.wait = null;
            step(job, ready);
            again = progressed = true;
          }
        }
        if (progressed) delay = 1;
        schedule();
        return progressed;
      };
      const schedule = () => {
        if (timer !== null || !waiting.size || proc.exited) return;
        let ms = delay;
        for (const j of waiting) if (Number.isFinite(j.wait.end)) ms = Math.min(ms, Math.max(0, j.wait.end - performance.now()));
        timer = setTimeout(() => { timer = null; if (!kick()) delay = Math.min(delay * 2, 16); schedule(); }, ms);
      };
      const soon = () => queueMicrotask(kick);
      // ---- the fd table, sockets, children: this Worker's (the program's calls come from its threads) ----
      const hooks = { onPipe: () => { if (cur) cur.sigpipe = true; } };
      const w = createWasi({ args: argv, env, cwd: s.cwd ?? "/", fs: wasiFs(vfs), preopens: [["/", "/"]], stdio, hooks, async: true });
      w.setMemory(memory);
      const socks = wasixSockets(w.core, { post: (msg) => queueMicrotask(() => { sockets.message(msg); kick(); }), onPipe: hooks.onPipe });
      Object.assign(hooks, socks.hooks);
      // the interval timer (setitimer): its signal the process's
      const timers = new Map();
      const setTimer = (sig, ms, repeat) => {
        const t = timers.get(sig);
        if (t) (t.repeat ? clearInterval : clearTimeout)(t.h);
        timers.delete(sig);
        if (!ms) return;
        timers.set(sig, { repeat, h: repeat ? setInterval(() => raiseMain(sig), ms) : setTimeout(() => { timers.delete(sig); raiseMain(sig); }, ms) });
      };
      const wx = wasixLite(w.core, { pid: proc.pid, ppid: proc.ppid, cpus: navigator.hardwareConcurrency, env, signals: Array.isArray(s.signals) ? s.signals : [], tty: () => ({ cols: s.size?.cols ?? 80, rows: s.size?.rows ?? 24 }), setRaw: (raw) => sink({ type: "tty", fd: 0, raw }), timer: setTimer, imports: socks.imports });
      // (its epolls and eventfds: wasix-lite's, the sockets' wasix-sock's)
      hooks.kinds = { ...wx.hooks.kinds, ...hooks.kinds };
      const gens = { ...w.core.gens, ...wx.gens, ...socks.gens };
      const plain = { ...w.imports.wasi_snapshot_preview1, ...wx.imports };
      let nextChild = 0;
      const kids = wasixProcess({
        vfs, post: hostPost, ctlCall, sink: (msg, transfer) => { proc.effects = true; sink(msg, transfer); }, answer: router, pid: proc.pid, env, stdin: s.stdin ?? null, guest: s.guest, noGuest: m.guest === false, execPath: "/usr/local/bin/node",
        stopped: (pid) => procStopped(procLock(session, pid)),
        stdinDemand,
        newPid: () => (pids ? Atomics.add(pids, 0, 1) : proc.pid * 100 + ++nextChild),
        raise: (sig) => raiseMain(sig), onEvent: soon,
        bell: (sid) => { sockets.message({ type: "sock-bell", sid }); kick(); },
      });
      const warn = (why) => { try { sink({ type: "out", fd: 2, data: te.encode("webpod: " + why + "\n") }); } catch {} };
      const net = m.net ? netClient(m.net, { warn, listen: (address, port) => { proc.effects = true; return ctlCall({ type: "listen", address, port, uid: proc.uid }); }, unlisten: (req) => hostPost({ type: "unlisten", req }) }) : null;
      const sockets = wasixNet({
        net, answer: router, iface: m.ifaces?.[0]?.address, onEvent: soon,
        udp: udpClient({ post: hostPost, call: ctlCall, warn }),
        unix: unixClient({ post: hostPost, call: ctlCall, vfs, abs: (p) => p, umask: () => proc.umask, setTimeout: (fn, ms) => setTimeout(fn, ms) }),
      });
      netMessage = (x) => { sockets.onController(x); kick(); };
      // ---- the end: the process's, every thread's ----
      const endAll = () => {
        for (const t of threads.values()) { t.gone = true; hostPost({ type: "thread-end", tid: t.tid }); }
        threads.clear();
        for (const t of timers.values()) (t.repeat ? clearInterval : clearTimeout)(t.h);
        timers.clear();
        if (timer !== null) clearTimeout(timer);
        waiting.clear();
        jobs.clear();
        try { sockets.bye(); } catch {}
        try { w.core.closeAll(); } catch {}
      };
      // ---- a thread's calls ----
      const special = {
        // (answered once the thread runs, as pthread_create returns with a thread that does: a Worker's start takes a
        // while; one that does not start is EAGAIN)
        "thread-spawn": (t, x) => {
          if (threads.size >= MAX_THREADS) return answerT(t, x.slot, x.id, -E_AGAIN, 0);
          const tid = nextTid++;
          start(tid, x.args[0]).started = (ok) => answerT(t, x.slot, x.id, ok ? tid : -E_AGAIN, 0);
        },
        "thread-join": (t, x) => {
          const tid = x.args[0];
          if (!threads.has(tid)) return answerT(t, x.slot, x.id, tid > 0 && tid < nextTid ? 0 : 71, 0);
          exec(t, x, (function* () { yield { ready: () => !threads.has(tid) }; return 0; })());
        },
        "thread-signal": (t, x) => {
          const target = threads.get(x.args[0]);
          if (!target) return answerT(t, x.slot, x.id, 71, 0);
          if (x.args[1]) raiseIn(target, x.args[1]);
          answerT(t, x.slot, x.id, 0, 0);
        },
      };
      const exec = (t, x, gen) => {
        const key = t.tid + ":" + x.id;
        if (gen) {
          const job = { key, t, id: x.id, at: x.slot, gen, sigpipe: false, wait: null, call: null };
          jobs.set(key, job);
          return step(job);
        }
        const fn = plain[x.name], job = { t, sigpipe: false };
        const was = cur;
        cur = job;
        let v;
        try { v = fn ? fn(...x.args) : 52; } catch (e) { v = errOf(e); } finally { cur = was; }
        answerT(t, x.slot, x.id, v ?? 0, job.sigpipe ? 1 : 0);
      };
      const fromThread = (t, x) => {
        if (proc.exited) return;
        if (x.type === "fd") {
          if (special[x.name]) special[x.name](t, x);
          else exec(t, x, gens[x.name] ? gens[x.name](...x.args) : null);
          kick();
        } else if (x.type === "fd-cancel") {
          const job = jobs.get(t.tid + ":" + x.id);
          if (!job) return;
          if (job.wait) { waiting.delete(job); job.wait = null; step(job, undefined, { wasi: E_INTR }); }
          else if (job.call?.interruptible) { calls.delete(job.call.cid); kids.cancel(job.call.cid); job.call = null; step(job, undefined, { wasi: E_INTR }); }
          kick();
        } else if (x.type === "signals") {
          callback = x.name ?? callback;
          if (!announced) { announced = true; announce(x.signals); }
        } else if (x.type === "thread-started") { t.started?.(true); t.started = null; }
        else if (x.type === "thread-done") {
          if (t.tid === WASIX_TID) return;
          t.gone = true;
          threads.delete(t.tid);
          hostPost({ type: "thread-end", tid: t.tid });
          kick();
        } else if (x.type === "out") { proc.effects = true; sink(x, [x.data.buffer]); }
        else if (x.type === "exit") { statsTrace({ ...x, memoryBytes: memory.buffer.byteLength }, { maxMemoryMB: (limits.maximum ?? limits.initial) / 16, threadsMax }); endAll(); exit(x.code, x.signal); }
        else if (x.type === "fallback" || (x.type === "error" && t.tid === WASIX_TID)) {
          endAll();
          if (x.type === "fallback" && !x.rerun) proc.effects = true;
          fallback(x.type === "error" ? "its wasm thread did not start (" + x.message + ")" : x.reason);
        } else if (x.type === "error" && t.started) {
          // (a thread that did not start: its pthread_create says EAGAIN)
          t.started(false);
          t.gone = true;
          threads.delete(t.tid);
          hostPost({ type: "thread-end", tid: t.tid });
        } else if (x.type === "error") {
          // (a thread that failed after it started)
          endAll();
          try { sink({ type: "out", fd: 2, data: te.encode("webpod: a thread of " + (argv[0] ?? s.wasm) + " did not start (" + x.message + ")\n") }); } catch {}
          exit(null, "SIGABRT");
        } else sink(x);
      };
      const start = (tid, startArg) => {
        const ch = new MessageChannel(), chan = new SharedArrayBuffer(CHAN_SLOTS * 16), word = new SharedArrayBuffer(WORD_BYTES);
        const t = { tid, port: ch.port1, chan: new Int32Array(chan), word: new Int32Array(word), gone: false, started: null };
        threads.set(tid, t);
        threadsMax = Math.max(threadsMax, threads.size);
        ch.port1.onmessage = ({ data: x }) => fromThread(t, x);
        hostPost({ type: "wasix-thread", tid, port: ch.port2 }, [ch.port2]);
        ch.port1.postMessage({ type: "run", threaded: true, module: mod, memory, tid, startArg, argv, env, cwd: s.cwd ?? "/", pid: proc.pid, ppid: proc.ppid, uid: proc.uid, gid: proc.gid, umask: proc.umask, tty: proc.tty, chan, word, base: performance.timeOrigin, callback, ...(s.stopWord ? { pause: s.stopWord } : {}), ...(Array.isArray(s.signals) ? { signals: s.signals } : {}) });
        return t;
      };
      // ---- the process's events: its owner's signals and pipes, its children's ends ----
      const take = (x) => {
        if (x?.type === "signal") raiseMain(typeof x.signal === "string" ? SIGNAL_NAMES.indexOf(x.signal) : x.signal);
        else if ((x?.type === "fd-closed" || x?.type === "out-closed") && (x.fd === 1 || x.fd === 2)) { outClosed[x.fd] = true; kick(); }
      };
      control = (x) => { if (x?.type === "child-exit") kids.childExit(x.pid, x.signal); else take(x); kick(); };
      if (s.port) s.port.onmessage = ({ data: x }) => take(x);
      start(WASIX_TID, null);
    };
    // A WASIX program (see the top): its thread runs it, this Worker takes the process's events meanwhile. One that
    // imports its memory has threads (wasm32-wasip1-threads: env.memory, shared, and wasi.thread-spawn).
    const wasix = (mod, known) => {
      const mi = WebAssembly.Module.imports(mod).find((i) => i.kind === "memory");
      if (mi) Object.assign(known, { [mi.module]: { ...known[mi.module], [mi.name]: true }, wasi: { "thread-spawn": true } });
      const missing = WebAssembly.Module.imports(mod).filter((i) => !(i.module in known) || (i.kind === "function" && !(i.name in known[i.module])));
      if (missing.length) return fallback("the wasm imports " + missing.slice(0, 3).map((i) => i.module + "." + i.name).join(", ") + (missing.length > 3 ? ", ..." : ""));
      if (!WebAssembly.Module.exports(mod).some((x) => x.kind === "function" && x.name === "_start")) return fallback(s.wasm + " is no WASI command (no _start)");
      if (mi) return threaded(mod, mi);
      const word = new Int32Array(new SharedArrayBuffer(WORD_BYTES)), stdinWord = s.stdin ? new Int32Array(s.stdin, 0, 1) : null;
      // (a read of stdin wakes at once, the other waits at their next slice)
      const bump = () => { Atomics.add(word, W_SEQ, 1); Atomics.notify(word, W_SEQ); if (stdinWord) Atomics.notify(stdinWord, 0); };
      const take = (x) => {
        if (x?.type === "signal") {
          const n = typeof x.signal === "string" ? SIGNAL_NAMES.indexOf(x.signal) : x.signal;
          if (n > 0 && n < 64) { Atomics.or(word, W_SIG + (n >> 5), 1 << (n & 31)); bump(); }
        } else if ((x?.type === "fd-closed" || x?.type === "out-closed") && (x.fd === 1 || x.fd === 2)) { Atomics.store(word, W_OUT + x.fd - 1, 1); bump(); }
      };
      // Its children: the thread's calls answered in chan.
      const chan = new SharedArrayBuffer(8 + 4096), chanI = new Int32Array(chan, 0, 2), chanData = new Uint8Array(chan, 8);
      const answer = (id, reply) => {
        const b = te.encode(JSON.stringify(reply));
        chanData.set(b);
        Atomics.store(chanI, 1, b.length);
        Atomics.store(chanI, 0, id);
        Atomics.notify(chanI, 0);
      };
      let nextChild = 0;
      const kids = wasixProcess({
        vfs, post: hostPost, ctlCall, sink: (msg, transfer) => { proc.effects = true; sink(msg, transfer); }, answer, pid: proc.pid, env, stdin: s.stdin ?? null, guest: s.guest, noGuest: m.guest === false, execPath: "/usr/local/bin/node",
        stopped: (pid) => procStopped(procLock(session, pid)),
        stdinDemand,
        newPid: () => (pids ? Atomics.add(pids, 0, 1) : proc.pid * 100 + ++nextChild),
        raise: (sig) => take({ type: "signal", signal: sig }),
        bell: (sid) => sockets.message({ type: "sock-bell", sid }),
      });
      control = (x) => (x?.type === "child-exit" ? kids.childExit(x.pid, x.signal) : take(x));
      if (s.port) s.port.onmessage = ({ data: x }) => take(x);
      // Its sockets, as a host node process's: boot's net port to the net Worker (its listens the
      // controller's and the agent's), UDP and unix sockets with the controller. A listen is visible (its port is taken).
      const warn = (why) => { try { sink({ type: "out", fd: 2, data: te.encode("webpod: " + why + "\n") }); } catch {} };
      const net = m.net ? netClient(m.net, { warn, listen: (address, port) => { proc.effects = true; return ctlCall({ type: "listen", address, port, uid: proc.uid }); }, unlisten: (req) => hostPost({ type: "unlisten", req }) }) : null;
      const sockets = wasixNet({
        net, answer, iface: m.ifaces?.[0]?.address,
        udp: udpClient({ post: hostPost, call: ctlCall, warn }),
        unix: unixClient({ post: hostPost, call: ctlCall, vfs, abs: (p) => p, umask: () => proc.umask, setTimeout: (f, ms) => setTimeout(f, ms) }),
      });
      netMessage = (x) => sockets.onController(x);
      const ch = new MessageChannel();
      ch.port1.onmessage = ({ data: x }) => {
        if (x.type === "call") { proc.effects = true; if (sockets.handles(x.op)) sockets.call(x); else kids.call(x); }
        else if (x.type === "sock-bell" || x.type === "sock-close" || x.type === "sock-send-to") sockets.message(x);
        else if (x.type === "call-cancel") kids.cancel(x.id);
        else if (x.type === "out") { proc.effects = true; sink(x, [x.data.buffer]); }
        else if (x.type === "exit" || x.type === "fallback" || x.type === "error") {
          // (what its sockets were sent goes out, their FIN after it)
          try { sockets.bye(); } catch {}
          hostPost({ type: "thread-end", tid: WASIX_TID });
          if (x.type === "exit") { statsTrace(x, { threadsMax: 1 }); return exit(x.code, x.signal); }
          if (x.type === "fallback" && !x.rerun) proc.effects = true;
          fallback(x.type === "error" ? "its wasm thread did not start (" + x.message + ")" : x.reason);
        } else if (x.type === "signals") announce(x.signals);
        else sink(x);
      };
      hostPost({ type: "wasix-thread", tid: WASIX_TID, port: ch.port2 }, [ch.port2]);
      ch.port1.postMessage({ type: "run", module: mod, argv, env, cwd: s.cwd ?? "/", pid: proc.pid, ppid: proc.ppid, uid: proc.uid, gid: proc.gid, umask: proc.umask, tty: proc.tty, size: s.size, stdin: s.stdin ?? null, stdinDemand, outCredit: s.outCredit ?? null, word: word.buffer, chan, ...(s.stopWord ? { pause: s.stopWord } : {}), ...(Array.isArray(s.signals) ? { signals: s.signals } : {}) });
    };
    let instance;
    try {
      const mod = (pollsOn(s.env) && polledOf(s.wasm)) || moduleOf(s.wasm);
      const imports = { wasi_snapshot_preview1: w.imports.wasi_snapshot_preview1, wasi_unstable: w.imports.wasi_snapshot_preview1, webpod };
      // (a program of wasi-threads alone, wasm32-wasip1-threads without WASIX's calls, has its threads there too)
      if (WebAssembly.Module.imports(mod).some((i) => i.module === "wasix_32v1" || (i.module === "wasi" && i.name === "thread-spawn"))) return wasix(mod, { ...imports, wasix_32v1: Object.fromEntries(WASIX_IMPORTS.map((n) => [n, true])) });
      const missing = WebAssembly.Module.imports(mod).filter((i) => !(i.module in imports) || (i.kind === "function" && !(i.name in imports[i.module])));
      if (missing.length) return fallback("the wasm imports " + missing.slice(0, 3).map((i) => i.module + "." + i.name).join(", ") + (missing.length > 3 ? ", ..." : ""));
      // (its stop at each call, and in a pipe's wait: pipe.js's hook)
      if (stopWord) {
        const p1 = Object.fromEntries(Object.entries(imports.wasi_snapshot_preview1).map(([k, fn]) => [k, (...a) => { checkStop(); return fn(...a); }]));
        imports.wasi_snapshot_preview1 = imports.wasi_unstable = p1;
        setWaitHook(checkStop);
      }
      imports.wasi_snapshot_preview1 = imports.wasi_unstable = profiled(imports.wasi_snapshot_preview1);
      instance = timed("instantiate", () => new WebAssembly.Instance(mod, imports));
      if (typeof instance.exports._start !== "function") return fallback(s.wasm + " is no WASI command (no _start)");
    } catch (e) {
      // Not there, not a module: as exec(2) of it, 127 and 126 from a shell.
      if (e?.code === "ENOENT" || e?.code === "ENOTDIR") { sink({ type: "out", fd: 2, data: te.encode((argv[0] ?? s.wasm) + ": " + s.wasm + ": No such file or directory\n") }); return exit(127); }
      if (e instanceof WebAssembly.CompileError) { sink({ type: "out", fd: 2, data: te.encode((argv[0] ?? s.wasm) + ": " + s.wasm + ": " + e.message + "\n") }); return exit(126); }
      return fallback("instantiating " + s.wasm + ": " + (e?.message ?? e));
    }
    let code;
    const memoryBytes = () => instance.exports.memory?.buffer.byteLength;
    try { code = w.start(instance); }
    catch (e) {
      if (e instanceof Ended || e instanceof Stopped || stopped()) return;
      if (e instanceof WasiExit) code = e.code;
      else {
        // A trap: what the kernel does to a program that aborts.
        try { sink({ type: "out", fd: 2, data: te.encode((argv[0] ?? "wasm") + ": wasm trap: " + (e?.message ?? e) + "\n") }); } catch {}
        statsTrace({ signal: "SIGABRT", memoryBytes: memoryBytes() });
        return exit(null, "SIGABRT");
      }
    }
    statsTrace({ code: code >>> 0 & 0xff, memoryBytes: memoryBytes() });
    exit(code >>> 0 & 0xff);
  };
  return (s) => (s.wasixThread ? start(s) : held(s.pid, () => start(s)));
}
