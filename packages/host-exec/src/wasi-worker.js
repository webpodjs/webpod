// A wasm program's host process: a dedicated (classic) Worker that runs one WASI preview1 program on the
// process's 9P mounts, without Node's lib (no host-node.js, no node-lib.json): a few milliseconds and the program's own
// memory where a host node Worker takes about 200 ms and 55 MB. The controller starts it for a child whose route is
// kind "wasi" (src/spawn-route.js: an executable wasm module, or a tool launcher's marker) and speaks the same
// protocol 1 as to worker.js (README.md "Worker protocol"), the part a WASI program needs:
//   -> { type: "boot", protocol: 1, mounts, ctl, pids?, memory?, tree?, wasmModules?, net?, ifaces?, options? }      <- { type: "booted" } | { type: "error" }
//   -> { type: "start", argv, env, cwd, pid, ppid, uid?, gid?, umask?, stdin, port?, wasm, memoryMB?, what?, tty?, stdinDemand?, detached?, outCredit?, rootFiles? }
//      (argv: the program's, argv[0] included; wasm: the module's path; env: as the program sees it, with
//      WEBPOD_LOCK_OWNER; memoryMB: what its manifest declares, reserved first when the controller answers reserves)
// <- { type: "reserve", mb, what } (blocks on ctl for { granted, over? } | { error }: then exit 75)
//   -> { type: "out-closed", fd }                                               (after start)
//   <- { type: "out", fd, data } ... { type: "exit", code, signal }  (on port when given, else here)
//   <- { type: "fallback", reason, rerun } | { type: "stdin-want", bytes } | { type: "wasm-module", key, module }
// A WASI program has no signal handlers: a kill is the controller's terminate(), as for a node process without one.
// What it writes to a pipe nobody reads any more ends it with SIGPIPE, as the kernel's default action. A trap
// (unreachable: wasi-libc's abort(), a Rust panic) is SIGABRT. A module that cannot be instantiated here (imports
// other than WASI preview1's and wasix-lite's: threads, the rest of WASIX) falls back: the guest runs the command
// instead (rerun).
// A WASIX program (one that imports wasix_32v1: wasix-lite.js, docs/design/wasix-lite.md §4.1) runs on a thread
// of the process: this Worker again, which the controller boots as one (sessions of its own) and starts with the port
// to the process side; the process side (this Worker as started above) sends it the program and takes the process's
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
const te = new TextEncoder(), td = new TextDecoder();
/** Output its owner has not taken past which a write waits. */
const OUT_WINDOW = 1 << 20;
// A WASIX program's thread: its id, and the word the process side tells it the process's events in (Int32:
// [W_SEQ] bumped at each, [W_SIG, +1] the signals that came, bits of 1-31 and 32-63, [W_OUT + fd - 1] fd 1's or 2's
// reader gone).
const WASIX_TID = 1, W_SEQ = 0, W_SIG = 1, W_OUT = 3, WORD_BYTES = 32;
/** The signals a WASIX program with a callback takes (its owner sends them): all but SIGKILL and SIGSTOP. */
const CATCHABLE = Array.from({ length: 31 }, (_, i) => i + 1).filter((n) => n !== 9 && n !== 19);
// Linux errnos (the 9P server's Rlerror) -> their names, for the errors of the VFS (wasi-preview1.js maps the names).
const ERRNO = { 1: "EPERM", 2: "ENOENT", 4: "EINTR", 5: "EIO", 7: "E2BIG", 9: "EBADF", 11: "EAGAIN", 12: "ENOMEM", 13: "EACCES", 16: "EBUSY", 17: "EEXIST", 18: "EXDEV", 19: "ENODEV", 20: "ENOTDIR", 21: "EISDIR", 22: "EINVAL", 23: "ENFILE", 24: "EMFILE", 25: "ENOTTY", 26: "ETXTBSY", 27: "EFBIG", 28: "ENOSPC", 29: "ESPIPE", 30: "EROFS", 31: "EMLINK", 32: "EPIPE", 34: "ERANGE", 36: "ENAMETOOLONG", 38: "ENOSYS", 39: "ENOTEMPTY", 40: "ELOOP", 95: "EOPNOTSUPP", 122: "EDQUOT" };

let booting = null, control = null;
self.addEventListener("message", ({ data: m }) => {
  if (m?.type === "boot") {
    booting = boot(m).then((start) => { hostPost({ type: "booted" }); return start; }, (e) => { hostPost({ type: "error", message: String(e?.message ?? e) }); throw e; });
  } else if (m?.type === "start") {
    if (!booting) return hostPost({ type: "error", message: "start before boot" });
    booting.then((start) => start(m), () => {});
  } else if (m?.type === "out-closed" || m?.type === "signal" || m?.type === "child-exit") booting?.then(() => control?.(m), () => {});
  // (a WASIX program's sockets: the controller's for its unix and UDP sockets)
  else if (m?.type === "udp-message" || (typeof m?.type === "string" && m.type.startsWith("unix-"))) booting?.then(() => netMessage?.(m), () => {});
});
let netMessage = null;

async function boot(m) {
  if (m.protocol !== PROTOCOL) throw new Error("host-exec wasi worker speaks protocol " + PROTOCOL + ", got " + m.protocol);
  const opt = m.options ?? {};
  const [{ RingConsumer, RingProducer }, { P9Vfs, MountVfs }, { PipeReader, waitGC, letGCRun, setWaitHook }, { roTree }, { createWasi, WasiExit }, { wasiFs, wasiStdio }, { devVfs }, { wasixLite, WASIX_IMPORTS, SIGNAL_NAMES }, { wasixProcess }, { wasixSockets }, { wasixNet }, { netClient }, { udpClient }, { unixClient }] = await Promise.all(
    ["./abi/index.js", "./p9-vfs.js", "./pipe.js", "./ro-tree.js", "./wasi-preview1.js", "./wasi-vfs.js", "./dev-vfs.js", "./wasix-lite.js", "./wasix-proc.js", "./wasix-sock.js", "./wasix-net.js", "./net-client.js", "./udp-socket.js", "./unix-socket.js"].map((p) => hostImport(new URL(p, self.location.href).href)),
  );
  // tty: which of fds 0-2 are a terminal (start's, the guest shim's processes); stdin: its pipe, once started.
  const proc = { uid: 0, gid: 0, umask: 0o22, effects: false, exited: false, tty: [false, false, false], stdin: null, out: null };
  // Where stdio and the exit go: the owner's port (a child process) or the controller.
  let sink = hostPost;
  // The controller's session (worker.js's: host-lock.js names a lock's owner by it).
  const pids = m.pids ? new Int32Array(m.pids) : null;
  const session = pids && pids.length > 1 && Atomics.load(pids, 1) ? (Atomics.load(pids, 1) >>> 0).toString(16) : "";
  // A message the controller answers in ctl while this process waits (worker.js's ctlCall): a reserve.
  const ctlCall = (msg) => {
    const ctl = new Int32Array(m.ctl, 0, 2);
    Atomics.store(ctl, 0, 0);
    hostPost(msg);
    while (Atomics.load(ctl, 0) === 0) waitGC(ctl, 0, 0, 5000);
    const n = new DataView(m.ctl).getUint32(8, true);
    return JSON.parse(td.decode(new Uint8Array(m.ctl, 12, n).slice()));
  };

  // ---- 9P mounts: one session each, a request ring and a reply ring (worker.js's, without the asynchronous batches:
  // a WASI program's calls are all synchronous) ----
  const drains = [];
  const p9mount = ({ prefix, session: s, dev }, index) => {
    const tx = new RingProducer(s.memory, s.req), rx = new RingConsumer(s.memory, s.rep);
    const posted = [];
    const nextReply = (block) => {
      let r = rx.tryPop();
      if (r || !block) return r;
      for (;;) {
        r = rx.tryPop();
        if (r) return r;
        if (rx.prepareWait()) { const [w, i, v] = rx.waitTarget(); waitGC(w, i, v, 1000); }
      }
    };
    const send = (msg) => {
      for (let spins = 1; !tx.tryPush(msg); spins++) {
        if (!(spins % 100)) letGCRun();
        const r = posted.length ? nextReply(false) : null;
        if (r) posted.shift()(r); else Atomics.wait(...tx.waitTarget(), 1);
      }
    };
    const drain = () => { while (posted.length) posted.shift()(nextReply(true)); };
    const call = (msg) => { send(msg); drain(); return nextReply(true); };
    const post = (msg, onReply) => { send(msg); posted.push(onReply ?? (() => {})); };
    drains.push(drain);
    // No fs.watch here: the server need not post this session's events.
    if (typeof s.quiet === "number") Atomics.store(new Int32Array(s.memory, s.quiet, 1), 0, 1);
    const vfs = new P9Vfs({
      call, post, drain, prefix, errname: (e) => ERRNO[e], creds: () => ({ uid: proc.uid, gid: proc.gid, umask: proc.umask }), dev: Number.isInteger(dev) ? dev : 0x9f9 + index,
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
  const root = roTree(m.tree ?? null, { execPath: "/usr/local/bin/node", onWrite: outsideShares });
  const vfs = new MountVfs([...(m.mounts ?? []).map(p9mount), { prefix: "/dev", vfs: dev }, { prefix: "/", vfs: root }]);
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
  const moduleOf = (path) => {
    const st = vfs.stat(path, true), key = path + ":" + st.size + ":" + st.mtimeMs;
    let mod = modules.get(key);
    if (mod) return mod;
    let bytes = vfs.readFile(path);
    if (!bytes) { const fd = vfs.open(path, 0, 0); try { bytes = vfs.readAll(fd); } finally { vfs.close(fd); } }
    mod = new WebAssembly.Module(bytes);
    modules.set(key, mod);
    hostPost({ type: "wasm-module", key, module: mod });
    return mod;
  };

  // The end: once, after the last request reached the server (a child that looks next sees what this one wrote).
  const exit = (code, signal = null) => {
    if (proc.exited) return;
    proc.exited = true;
    try { drainAll(); } catch {}
    sink({ type: "exit", code, signal });
  };
  const fallback = (reason) => {
    if (proc.exited) return;
    proc.exited = true;
    try { drainAll(); } catch {}
    sink({ type: "fallback", reason, rerun: !proc.effects });
    // Nothing of the program's runs any more: the owner ends this Worker.
    for (const stop = new Int32Array(new SharedArrayBuffer(4)); ; ) waitGC(stop, 0, 0);
  };
  class Ended extends Error {}

  // ---- A WASIX program's thread (see the top): the program from the process side, run here with wasix-lite.js on this
  // Worker's mounts; its output, its end and what its owner should know go back on the port. ----
  const runThread = (r) => {
    Object.assign(proc, { pid: r.pid, ppid: r.ppid ?? 0, uid: r.uid ?? proc.uid, gid: r.gid ?? proc.gid, umask: r.umask ?? proc.umask });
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
    // The signals the process side put in word (their bits, then W_SEQ bumped): each taken once.
    const none = [];
    let seen = 0;
    const pending = () => {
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
    setWaitHook(wx.hooks.interrupt);
    const imp = w.imports.wasi_snapshot_preview1;
    let instance, code;
    try { instance = new WebAssembly.Instance(r.module, { wasi_snapshot_preview1: imp, wasi_unstable: imp, wasix_32v1: wx.imports }); }
    catch (e) { return fallback("instantiating " + (r.argv[0] ?? "the module") + ": " + (e?.message ?? e)); }
    try { code = w.start(instance); }
    catch (e) {
      if (e instanceof WasiExit) { if (e.signal) return exit(null, SIGNAL_NAMES[e.signal] ?? "SIGTERM"); code = e.code; }
      else {
        try { sink({ type: "out", fd: 2, data: te.encode((r.argv[0] ?? "wasm") + ": wasm trap: " + (e?.message ?? e) + "\n") }); } catch {}
        return exit(null, "SIGABRT");
      }
    }
    exit(code >>> 0 & 0xff);
  };

  return (s) => {
    // Files of the guest's root as the controller has them now (rootFiles: the pod's CA), over the tree's.
    if (Array.isArray(s.rootFiles)) root.add(s.rootFiles);
    if (s.wasixThread) {
      sink = (msg, transfer) => s.port.postMessage(msg, transfer);
      s.port.onmessage = ({ data: r }) => { if (r?.type === "run") runThread(r); };
      return;
    }
    Object.assign(proc, { pid: s.pid, ppid: s.ppid ?? 0 });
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
        Atomics.wait(credit, 0, taken, 1000);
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
    const wait = new Int32Array(new SharedArrayBuffer(4));
    const w = createWasi({ args: argv, env, cwd: s.cwd ?? "/", fs: wasiFs(vfs), preopens: [["/", "/"]], stdio, sleep: (ns) => waitGC(wait, 0, 0, Number(ns) / 1e6) });
    // A WASIX program (see the top): its thread runs it, this Worker takes the process's events meanwhile.
    const wasix = (mod, known) => {
      const missing = WebAssembly.Module.imports(mod).filter((i) => !(i.module in known) || (i.kind === "function" && !(i.name in known[i.module])));
      if (missing.length) return fallback("the wasm imports " + missing.slice(0, 3).map((i) => i.module + "." + i.name).join(", ") + (missing.length > 3 ? ", ..." : ""));
      if (!WebAssembly.Module.exports(mod).some((x) => x.kind === "function" && x.name === "_start")) return fallback(s.wasm + " is no WASI command (no _start)");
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
        vfs, post: hostPost, ctlCall, sink: (msg, transfer) => { proc.effects = true; sink(msg, transfer); }, answer, pid: proc.pid, env, stdin: s.stdin ?? null, guest: s.guest, execPath: "/usr/local/bin/node",
        newPid: () => (pids ? Atomics.add(pids, 0, 1) : proc.pid * 100 + ++nextChild),
        raise: (sig) => take({ type: "signal", signal: sig }),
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
        unix: unixClient({ post: hostPost, call: ctlCall, vfs, abs: (p) => p, setTimeout: (f, ms) => setTimeout(f, ms) }),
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
          if (x.type === "exit") return exit(x.code, x.signal);
          if (x.type === "fallback" && !x.rerun) proc.effects = true;
          fallback(x.type === "error" ? "its wasm thread did not start (" + x.message + ")" : x.reason);
        } else sink(x);
      };
      hostPost({ type: "wasix-thread", tid: WASIX_TID, port: ch.port2 }, [ch.port2]);
      ch.port1.postMessage({ type: "run", module: mod, argv, env, cwd: s.cwd ?? "/", pid: proc.pid, ppid: proc.ppid, uid: proc.uid, gid: proc.gid, umask: proc.umask, tty: proc.tty, size: s.size, stdin: s.stdin ?? null, stdinDemand, outCredit: s.outCredit ?? null, word: word.buffer, chan, ...(Array.isArray(s.signals) ? { signals: s.signals } : {}) });
    };
    let instance;
    try {
      const mod = moduleOf(s.wasm);
      const imports = { wasi_snapshot_preview1: w.imports.wasi_snapshot_preview1, wasi_unstable: w.imports.wasi_snapshot_preview1 };
      if (WebAssembly.Module.imports(mod).some((i) => i.module === "wasix_32v1")) return wasix(mod, { ...imports, wasix_32v1: Object.fromEntries(WASIX_IMPORTS.map((n) => [n, true])) });
      const missing = WebAssembly.Module.imports(mod).filter((i) => !(i.module in imports) || (i.kind === "function" && !(i.name in imports[i.module])));
      if (missing.length) return fallback("the wasm imports " + missing.slice(0, 3).map((i) => i.module + "." + i.name).join(", ") + (missing.length > 3 ? ", ..." : ""));
      instance = new WebAssembly.Instance(mod, imports);
      if (typeof instance.exports._start !== "function") return fallback(s.wasm + " is no WASI command (no _start)");
    } catch (e) {
      // Not there, not a module: as exec(2) of it, 127 and 126 from a shell.
      if (e?.code === "ENOENT" || e?.code === "ENOTDIR") { sink({ type: "out", fd: 2, data: te.encode((argv[0] ?? s.wasm) + ": " + s.wasm + ": No such file or directory\n") }); return exit(127); }
      if (e instanceof WebAssembly.CompileError) { sink({ type: "out", fd: 2, data: te.encode((argv[0] ?? s.wasm) + ": " + s.wasm + ": " + e.message + "\n") }); return exit(126); }
      return fallback("instantiating " + s.wasm + ": " + (e?.message ?? e));
    }
    let code;
    try { code = w.start(instance); }
    catch (e) {
      if (e instanceof Ended) return;
      if (e instanceof WasiExit) code = e.code;
      else {
        // A trap: what the kernel does to a program that aborts.
        try { sink({ type: "out", fd: 2, data: te.encode((argv[0] ?? "wasm") + ": wasm trap: " + (e?.message ?? e) + "\n") }); } catch {}
        return exit(null, "SIGABRT");
      }
    }
    exit(code >>> 0 & 0xff);
  };
}
