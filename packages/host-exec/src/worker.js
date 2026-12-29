// A host node process: one dedicated (classic) Worker running Node's own lib on our bindings (design
// §3). The controller (the SDK's HostExec) drives it with the messages of
// protocol 1, README.md "Worker protocol":
//   -> { type: "boot", protocol: 1, mounts, ctl, pids?, cpus?, ifaces?, tree?, trees?, sources?, net?, options?, proc?, boot? }   <- { type: "booted", version, protocol } | { type: "error" }
//   -> { type: "start", argv, env, cwd, pid, ppid, uid?, gid?, umask?, stdin, port?, tty?, size?, stdinDemand?, guest?, detached?, stopWord?, landlock?, landlockNotice? }
//   -> { type: "signal", signal } | { type: "resize", cols, rows } | { type: "out-closed", fd }   (after start)
//   -> { type: "child-exit", pid, signal }   (a node child another process's kill ended)
//   -> { type: "stop" } (stopped: it waits on start's stopWord until continued) | { type: "child-stop", pid, signal } |
//      { type: "child-cont", pid } (a node child stopped or continued)
// -> { type: "mem", id } <- { type: "mem", id, report } (what its memory is, src/mem-report.js; any time)
//   <- { type: "out", fd, data } ... { type: "exit", code, signal }  (on port when given, else here)
//   <- { type: "fallback", reason, rerun } | { type: "signals", signals } | { type: "tty", fd, raw } | { type: "stdin-want", bytes }
//   <- spawn / spawnSync / reap / kill (child processes, always here); detached-exit (a detached child's end, here too)
//   <- tty-fg { pgid } (tcsetpgrp of its host terminal: the host shell's jobs)
//   <- tree-want { id, part } (a deferred tree's part a read waits for: ro-tree.js)
//   <- needs-guest { argv, reason } (a pod without a guest: a child only a guest would run, which got ENOENT)
//   <- listen { address, port, uid } (blocks on ctl for { port, req } | { error }), unlisten { req }
//   <- inspector-open { address, port, uid, mailbox, uuid, target, version, channel } (as listen; src/inspector/process.js),
//      inspector-close { req }
//   <- proc-info { argv?, env?, cwd?, start? } (its /proc/<pid> for other processes), proc { op, pid? } (a read of /proc,
//      blocks on ctl for the answer; with boot's proc, src/proc-vfs.js)
//   <-> unix-* (unix sockets between host processes, src/unix-socket.js)
//   <- thread { tid, name, env, execArgv, nodeOptions?, cwd, envPort, envBoxes, initial, initialTransfer, port, threadIds,
//      bcPrefix, shareEnv? } / thread-end { tid, terminated? }
//      (worker_threads, src/impl-worker.js); a thread is booted with boot's thread { tid, name } and started with
//      start's thread { envPort, envBoxes, initial, threadIds, bcPrefix, shareEnv?, nodeOptions? }, its out and exit on start's port (the parent's)
//   <- relay { tid, msg, transfer } -> relay { msg } | relay-bounced { msg }   (start's relay: true: a port's message to
//      thread tid of this process, through the controller, on Firefox; where that thread is gone (or ending), the one
//      msg.box's header says has the port's end now, once one has it (-1: that one); back to the one with the sending
//      end (msg.back's header), else here, when none has it in time; impl-messaging.js)
//   -> drain <- drained   (a thread that ended by itself, before the controller terminates it: what came before is done)
// A signal without a handler is the controller's terminate(). Sockets go to the net Worker over net
// (src/net-client.js), listening through the controller; fs.watch takes each mount's event stream (mounts[i].events).
"use strict";
// WEBPOD_HOST_STATS' phases: [name, ms] from this Worker's start (performance.timeOrigin: its creation).
const workerNow = performance.now.bind(performance), workerOrigin = performance.timeOrigin;
const MARKS = [["script", workerNow()]];
const mark = (name) => MARKS.push([name, workerNow()]);
// Node's bootstrap replaces these globals with its own; the realm's are needed later.
const HostBlob = Blob, HostWorker = Worker, HostMessageChannel = MessageChannel, hostSetTimeout = setTimeout, hostClearTimeout = clearTimeout;
// The Worker's Web Locks (node's bootstrap replaces navigator): a worker_threads thread holds one while it runs.
const webLocks = self.navigator?.locks ?? null;
const createObjectURL = URL.createObjectURL.bind(URL), hostImport = (u) => import(u), hostPost = self.postMessage.bind(self), hostConsole = console;
// Whether the Worker may import data: modules (its CSP's script-src, HOST_EXEC_CSP's from 0.7.0: an execution origin of
// before has blob: only): known in a few ms, long before a process imports a module; until then, and without, blobs.
let dataModules = false;
import("data:text/javascript,").then(() => (dataModules = true), () => {});
importScripts("./host-node.js", "./node-ref.js");
mark("importScripts");
const PROTOCOL = 1;
// This build's version: the package's (scripts/release/version.mjs sets it for a release; the repository stays at 0.0.0),
// which booted tells the controller, whose SDK refuses another release's Workers.
const VERSION = "0.0.0";
const td = new TextDecoder(), te = new TextEncoder();
const copyBytes = (b) => Uint8Array.prototype.slice.call(b);
// Promise rejections nobody handled, as the realm reports them (node's PromiseRejectCallback; src/impl-loop.js).
let onRejection = null;
self.addEventListener("unhandledrejection", (e) => { if (onRejection) { e.preventDefault(); onRejection(0, e.promise, e.reason); } });
self.addEventListener("rejectionhandled", (e) => onRejection?.(1, e.promise));
const EXEC_PATH = "/usr/local/bin/node";
// The controller's indexed node-lib.json (the SDK's indexSources: "WPNL", u32 count, u32 offset and length of each
// module's id and source, the UTF-8 bytes): each source is decoded when node compiles it, so a Worker holds only the
// modules it uses (a JSON.parse of node-lib.json keeps all 4 MB in every Worker). A module of one of its chunks
// (scripts/build.mjs LIB_CHUNKS; { chunk } in node-lib.json) has the chunk's file name for its source, its length's top
// bit set: chunk(file) gives that chunk's sources.
const isIndexed = (buf) => buf.byteLength >= 8 && td.decode(new Uint8Array(buf, 0, 4).slice()) === "WPNL";
const IN_CHUNK = 0x80000000;
function indexedSources(buf, chunk) {
  const u8 = new Uint8Array(buf), dv = new DataView(buf), out = {};
  const part = (i) => u8.slice(dv.getUint32(8 + i * 8, true), dv.getUint32(8 + i * 8, true) + (dv.getUint32(12 + i * 8, true) & ~IN_CHUNK));
  for (let i = 0, n = dv.getUint32(4, true); i < n; i++) {
    const id = td.decode(part(2 * i));
    const file = dv.getUint32(12 + (2 * i + 1) * 8, true) & IN_CHUNK ? td.decode(part(2 * i + 1)) : null;
    Object.defineProperty(out, id, { enumerable: true, configurable: true, get: file ? () => chunk(file)[id] : () => td.decode(part(2 * i + 1)) });
  }
  return out;
}
// node-lib.json as it is (the Worker's own fetch, an unindexed copy): its chunks' modules the same way.
function parsedSources(text, chunk) {
  const out = JSON.parse(text);
  for (const [id, v] of Object.entries(out)) if (typeof v !== "string") Object.defineProperty(out, id, { enumerable: true, configurable: true, get: () => chunk(v.chunk)[id] });
  return out;
}
// Signals that do nothing to a node process without a handler for them: SIGCHLD, SIGCONT, SIGURG, SIGWINCH (their
// default action), SIGPIPE (node ignores it).
const DEFAULT_IGNORED = new Set([13, 17, 18, 23, 28]);
// How often a read of stdin that a signal may interrupt looks at the signal word: ^C to EINTR in 50 ms at most.
const SIGNAL_SLICE_MS = 50;
// A signal delivered to a handler of a process with a signal word: [0] the signal, [1] one more.
const markSignal = (word, signum) => { Atomics.store(word, 0, signum); Atomics.add(word, 1, 1); Atomics.notify(word, 1); };

let booting = null;
// Its stop word (start's stopWord): [0] 1 while it is stopped (SIGSTOP, SIGTSTP). A stop message, at this Worker's next
// turn, holds everything of the process until it is continued; so do its waits for stdin.
let stopWord = null;
const waitStopped = () => { while (stopWord && Atomics.load(stopWord, 0) === 1) Atomics.wait(stopWord, 0, 1, 1000); };
self.addEventListener("message", ({ data: m }) => {
  if (m?.type === "stop") return waitStopped();
  if (m?.type === "boot") {
    booting = boot(m).then((start) => { hostPost({ type: "booted", version: VERSION, protocol: PROTOCOL }); return start; }, (e) => { hostPost({ type: "error", message: String(e?.message ?? e) }); throw e; });
  } else if (m?.type === "start") {
    if (!booting) return hostPost({ type: "error", message: "start before boot" });
    booting.then((start) => start(m), () => {});
  } else if (m?.type === "mem") {
    // (answered when the Worker's loop gets to it: a process busy in a long task, or waiting in Atomics.wait, later)
    hostPost({ type: "mem", id: m.id, report: { ...(memWho ?? { warm: true }), uptimeMs: Math.round(workerNow()), ...(memReport ? memReport() : { heap: null, memories: [] }), webWorkers: liveThreadWorkers.size } });
  } else if (m?.type === "signal" || m?.type === "resize" || m?.type === "out-closed" || m?.type === "child-exit" || m?.type === "child-stop" || m?.type === "child-cont") {
    booting?.then(() => control?.(m), () => {});
  } else if (typeof m?.type === "string" && m.type.startsWith("unix-")) {
    booting?.then(() => unixMessage?.(m), () => {});
  } else if (m?.type === "relay" || m?.type === "relay-bounced") {
    booting?.then(() => relayIn?.(m), () => {});
  } else if (m?.type === "udp-message") {
    booting?.then(() => udpMessage?.(m), () => {});
  } else if (m?.type === "drain") {
    // (after the relays before it: the same promise's reactions, in order)
    const drained = () => hostPost({ type: "drained" });
    if (booting) booting.then(drained, drained); else drained();
  }
});
// Node's globals are this Worker's: a program's globalThis.onmessage (an emscripten or napi-rs thread script run on
// worker_threads sets it) is a property of its own, as in node, not this Worker's handler of the controller; and
// there is no global postMessage, as in node (emscripten's pthreads on worker_threads hook parentPort only without
// one: @img/sharp-wasm32), nor importScripts (@tybys/wasm-util takes a realm with it and no require for a worker
// thread, whose postMessage it then calls: @pnpm/wasm's file system), nor XMLHttpRequest (axios takes its xhr adapter
// when there is one, whose requests keep no process alive: gatsby build's adapters request ended it, exit 0), nor what
// would end or stop this Worker where node has nothing: close() (a sloppy function's this.close() closed it,
// the process gone without an exit), reportError() (an error event of the Worker: the owner took the process for
// failed), and the error and rejection event handlers onerror, onunhandledrejection, onrejectionhandled and
// onmessageerror (one returning true kept an error from the owner): there they are ordinary globals a program may
// set. (The getter-only globals, self among them, become ordinary ones at start.)
{
  let onmessage = null;
  Object.defineProperty(self, "onmessage", { get: () => onmessage, set: (f) => { onmessage = f; }, configurable: true, enumerable: true });
  // (A [Global] interface's operations are the global object's own properties, as well as on its prototypes.)
  for (let p = self; p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
    for (const k of ["postMessage", "importScripts", "XMLHttpRequest", "XMLHttpRequestEventTarget", "XMLHttpRequestUpload", "close", "reportError", "onerror", "onunhandledrejection", "onrejectionhandled", "onmessageerror"]) if (Object.prototype.hasOwnProperty.call(p, k)) delete p[k];
  }
}
// The started process's handler of the controller's signal / resize / out-closed.
let control = null;
// The controller's mem message: this Worker's memory (memReport, once booted) and whose it is.
let memReport = null, memWho = null;
// The process's Web Workers of host.threadWorker (napi-rs substitutes' threads, light threads) not terminated.
const liveThreadWorkers = new Set();
// Its unix sockets' messages from the controller (unix-accept, unix-connected, unix-gone).
let unixMessage = null;
// Its ports' messages the controller relayed (relay, relay-bounced: impl-messaging.js).
let relayIn = null;
// Its UDP sockets' datagrams from the controller (udp-message).
let udpMessage = null;

/** SHARE_ENV's store: [i32 lock][i32 version][u32 length][the environment as JSON]. */
const ENV_BYTES = 1 << 20;
// host.threadIds: the process's next thread id, then a bit per thread id (65536 of them) for the threads that run, then
// the doorbells of the threads' mailboxes (impl-messaging.js): this buffer's tag (random, set where it is made) and a
// counter per thread id below BELLS.
const BELL_TAG = 1 + 2048, BELLS = 4096;
const THREAD_IDS_BYTES = (BELL_TAG + 1 + BELLS) * 4;
// How long a terminated thread's parent waits for it to stop (host.terminateThread) at most.
const THREAD_STOP_MS = 5000;
// (tag * BELLS + thread id + 1 stays an Int32: a mailbox's header has it)
const newThreadIds = () => { const b = new SharedArrayBuffer(THREAD_IDS_BYTES); new Int32Array(b)[BELL_TAG] = 1 + Math.floor(Math.random() * 524286); return b; };
function sharedEnv(sab, initial) {
  const hdr = new Int32Array(sab, 0, 3), bytes = new Uint8Array(sab, 12);
  let version = -1, cache = {};
  const lock = () => { while (Atomics.compareExchange(hdr, 0, 0, 1) !== 0) Atomics.wait(hdr, 0, 1, 5); };
  const unlock = () => { Atomics.store(hdr, 0, 0); Atomics.notify(hdr, 0); };
  const parse = () => (hdr[2] ? JSON.parse(td.decode(bytes.slice(0, hdr[2]))) : {});
  const read = () => {
    if (Atomics.load(hdr, 1) === version) return cache;
    lock();
    try { version = Atomics.load(hdr, 1); cache = parse(); } finally { unlock(); }
    return cache;
  };
  const write = (f) => {
    lock();
    try {
      const env = parse();
      f(env);
      const enc = te.encode(JSON.stringify(env));
      if (enc.length > bytes.length) throw new RangeError("the shared environment is over " + bytes.length + " bytes");
      bytes.set(enc);
      hdr[2] = enc.length;
      Atomics.add(hdr, 1, 1);
      version = -1;
    } finally { unlock(); }
  };
  if (initial) write((env) => Object.assign(env, initial));
  const str = (k) => typeof k === "string";
  return new Proxy({}, {
    get: (_, k) => (str(k) ? read()[k] : undefined),
    set: (_, k, v) => { if (str(k)) write((env) => { env[k] = String(v); }); return true; },
    defineProperty: (_, k, d) => { if (str(k)) write((env) => { env[k] = String(d.value); }); return true; },
    deleteProperty: (_, k) => { if (str(k)) write((env) => { delete env[k]; }); return true; },
    has: (_, k) => str(k) && Object.hasOwn(read(), k),
    ownKeys: () => Object.keys(read()),
    getOwnPropertyDescriptor: (_, k) => (str(k) && Object.hasOwn(read(), k) ? { value: read()[k], writable: true, enumerable: true, configurable: true } : undefined),
  });
}

async function boot(m) {
  mark("boot");
  if (m.protocol !== PROTOCOL) throw new Error("host-exec worker " + VERSION + " speaks protocol " + PROTOCOL + ", got " + m.protocol);
  const opt = m.options ?? {};
  // Node's lib: the controller's shared copy of node-lib.json (one fetch for the page), else our own fetch.
  // A shared view cannot be decoded: copied first. Its chunks: libChunk, below.
  const chunk = (file) => libChunk(file);
  const libSources = (m.sources
    ? Promise.resolve().then(() => (isIndexed(m.sources) ? indexedSources(m.sources, chunk) : parsedSources(td.decode(new Uint8Array(m.sources).slice()), chunk)))
    : fetch(new URL("./node-lib.json", self.location.href)).then((r) => {
      if (!r.ok) throw new Error("node-lib.json: HTTP " + r.status);
      return r.text().then((text) => parsedSources(text, chunk));
    })).then((x) => (mark("lib"), x));
  // The chunks the controller has (libChunks: the boot's, then each start's), file -> its indexed copy.
  const givenChunks = { ...m.libChunks };
  const libChunks = new Map();
  let libChunk = null;
  const [{ RingConsumer, RingProducer }, { P9Vfs, MountVfs, p9Link, CLIENT_SPIN_US, byTypeName, serverProfile }, { PipeWriter, PipeReader, waitGC, letGCRun, isWebKit, atomicsWaitGC }, { route, vfsRouteFs, listedIn, SIGNALS, which, probedOnly }, { roTree }, { netClient }, { CACHE, FETCH, scriptSubstitute, dropEnv }, { unixClient }, { gcWaits, patchWasmYield }, { devVfs }, { udpClient }, { installMemRegistry, memReport: report, labelModule }, { procLock, procStopped }, { SHELL_RUNNER }, { procVfs }, { WSH_SOURCE }, { fifoVfs }, wasiCwd, { confine, changeable, NOT_POD, NOTICE: LANDLOCK_NOTICE }] = await Promise.all(
    ["./abi/index.js", "./p9-vfs.js", "./pipe.js", "./spawn-route.js", "./ro-tree.js", "./net-client.js", "./substitutes.js", "./unix-socket.js", "./wasm-gc.js", "./dev-vfs.js", "./udp-socket.js", "./mem-report.js", "./proc-lock.js", "./host-sh.js", "./proc-vfs.js", "./wsh.js", "./fifo.js", "./wasi-cwd.js", "./landlock.js"].map((p) => hostImport(new URL(p, self.location.href).href)),
  );
  mark("modules");
  // The WebAssembly.Memory objects the process makes, listed for the controller's mem message (mem-report.js).
  installMemRegistry();
  memReport = report;
  if (m.thread) memWho = { tid: m.thread.tid, name: m.thread.name ?? "WorkerThread" };
  // On WebKit the waits of a napi-rs substitute's wasm go in slices, and its sched_yield between them lets a garbage
  // collection end (wasm-gc.js): the modules impl-napi.js compiles (host.gcWaits), instantiated here and in
  // the substitute's threads (threadEnd). Before node's bootstrap, whose WebAssembly.instantiate takes this Instance.
  if (isWebKit) patchWasmYield(letGCRun);
  const errmap = new Map(NodeRef.uv.errmap); // [-errno, [name, message]]
  // On WebKit every Atomics.wait of the process is pipe.js's waitGC, as host-exec's own are: the program's, and
  // emnapi's in a napi-rs substitute's threads (its async work threads wait on condition variables there).
  // Before each, host.beforeWait (impl-messaging.js: the realm messages it holds for the end of the turn go, which
  // the thread may be about to wait for).
  const baseWait = isWebKit ? atomicsWaitGC : Atomics.wait;
  let waitHooks = null;
  Atomics.wait = function wait(typedArray, index, value, timeout) { waitHooks?.beforeWait?.(); return baseWait(typedArray, index, value, timeout); };
  // WEBPOD_HOST_STATS: where the process's time went, posted as a trace at its exit.
  const stats = { t0: performance.now(), busyMs: 0, callbacks: 0, p9: { calls: 0, posts: 0, waits: 0, waitMs: 0, bytesOut: 0 } };
  const reportStats = (code) => {
    if (!host.env.WEBPOD_HOST_STATS) return;
    const r = (x) => Math.round(x);
    const n = host.net?.stats?.();
    const vfs = Object.fromEntries((host.vfs?.mounts ?? []).filter((x) => x.vfs.cstats).map((x) => [x.prefix, x.vfs.cstats]));
    mark("exit");
    const c = host.ctx ?? {}, ms = (o) => (o ? { ...o, ms: r(o.ms) } : undefined);
    const p9 = { ...stats.p9, waitMs: r(stats.p9.waitMs), types: byTypeName(stats.p9.types ?? {}), callTypes: byTypeName(stats.p9.callTypes ?? {}) };
    // (the FS Worker's time on its requests, by mount)
    const server = Object.fromEntries((host.vfs?.mounts ?? []).filter((x) => x.prof).map((x) => [x.prefix, x.prof.take()]).filter(([, t]) => Object.keys(t).length));
    const out = { pid: host.pid, argv: host.argv.slice(1, 3).join(" ").slice(0, 80), code, wallMs: r(performance.now() - stats.t0), busyMs: r(stats.busyMs), callbacks: stats.callbacks, p9, server, ...(n ? { net: n } : {}), vfs, batches: host.batchSizes ?? {}, ...(host.acfStats ? { acf: { ...host.acfStats, ms: r(host.acfStats.ms) } } : {}),
      timeOrigin: r(workerOrigin), marks: MARKS.map(([k, t]) => [k, r(t)]), lib: ms(c.libCompile), cjs: ms(c.cjsStats), esm: ms(c.esmStats) };
    hostPost({ type: "trace", pid: host.pid, text: "stats " + JSON.stringify(out) });
  };
  // WEBPOD_HOST_DIAG: traces ("diag...", the controller logs them as warnings) of what the process waits for:
  // a heartbeat every 2 s with its state (the last fs operations, its loop, mounts, sockets, children), blocking
  // waits longer than 5 s, and each wasm compile and instantiation before and after. self.__webpodDiag() returns the
  // same state (Playwright's worker.evaluate asks it; it answers only while the event loop is free).
  const diag = (text) => { if (host.env.WEBPOD_HOST_DIAG) hostPost({ type: "trace", pid: host.pid, text: "diag " + text }); };
  const installDiag = () => {
    host.diagOps = [];
    const state = () => {
      const l = host.ctx?.loop;
      return {
        pid: host.pid, argv: host.argv.slice(1, 4).join(" ").slice(0, 160), fsOp: host.fsOp ?? null, ops: host.diagOps.slice(-12), exitPosted: host.exitPosted ?? 0,
        loop: l ? { refs: l.refs, timer: l.timer !== null, timerRef: l.timerRef, inCallback: !!l.inCallback, exiting: l.exiting, checkPosted: l.checkPosted, phase: l.phase, resume: l.resume, timersDue: l.timersDue, immediates: Array.from(l.ctx.immediateInfo ?? []), ticks: [l.ctx.tickInfo?.[0], l.ctx.tickInfo?.[1]] } : null,
        jobs: jobs.length, mounts: (host.vfs?.mounts ?? []).filter((x) => x.diag).map((x) => ({ prefix: x.prefix, ...x.diag() })), net: host.net?.diag?.() ?? null, children: [...children.keys()],
      };
    };
    self.__webpodDiag = state;
    // WebKit stopped in an instantiation now and then (a garbage collection that never ended, pipe.js's waitGC).
    const W = WebAssembly, size = (b) => b?.byteLength ?? b?.length ?? "?";
    const Mod = W.Module, Inst = W.Instance, inst = W.instantiate.bind(W), comp = W.compile.bind(W);
    W.Module = function Module(bytes) { diag("wasm compile " + size(bytes) + " B"); const m = new Mod(bytes); diag("wasm compiled"); return m; };
    W.Module.prototype = Mod.prototype; Object.setPrototypeOf(W.Module, Mod);
    W.Instance = function Instance(mod, imports) { diag("wasm instantiate (" + Mod.exports(mod).length + " exports)"); const i = new Inst(mod, imports); diag("wasm instantiated"); return i; };
    W.Instance.prototype = Inst.prototype; Object.setPrototypeOf(W.Instance, Inst);
    W.instantiate = (a, b) => { diag("wasm instantiate, async (" + size(a) + ")"); return inst(a, b).then((x) => (diag("wasm instantiated, async"), x)); };
    W.compile = (a) => { diag("wasm compile, async (" + size(a) + " B)"); return comp(a).then((x) => (diag("wasm compiled, async"), x)); };
    const beat = () => { diag("alive " + JSON.stringify(state()).slice(0, 1500)); hostSetTimeout(beat, 2000); };
    hostSetTimeout(beat, 2000);
  };
  // WEBPOD_HOST_PROFILE: the process's CPU profile, from its start to its exit, as console.profile (a DevTools client
  // attached to the Worker gets it; bench/webcontainers/profile.mjs).
  const profileTitle = () => "host-exec " + host.pid + " " + host.argv.slice(1, 2).join(" ").split("/").pop().slice(0, 40);
  const host = {
    stats,
    // Blocking waits of the bindings (sleep): pipe.js's waitGC, which lets WebKit's garbage collector go on.
    waitGC,
    argv: [EXEC_PATH], env: {}, cwd: "/", umask: 0o22, uid: 0, gid: 0, pid: 0, ppid: 0, execPath: EXEC_PATH,
    // The guest's: the image's libc (node-version.json), so that npm installs what the guest's node can load too.
    // ifaces: the guest's network interfaces besides loopback (the SDK's: its NIC, when the pod has one).
    // boot: when the pod's host started (epoch ms), what os.uptime() and /proc count from; else this Worker's start.
    os: { libc: NodeRef.libc ?? { family: "musl", version: "1.2.6" }, ...(m.cpus > 0 ? { cpus: m.cpus } : {}), ...(Array.isArray(m.ifaces) ? { ifaces: m.ifaces } : {}), boot: m.boot > 0 ? m.boot : workerOrigin },
    // debug: "post" sends the trace to the controller ({ type: "trace" }; consoles of Workers are not always visible).
    trace: opt.debug === "post" ? (kind, what) => hostPost({ type: "trace", pid: host.pid, text: kind + " " + String(what).slice(0, 300) })
      : opt.debug ? (kind, what) => console.debug("[host-exec " + host.pid + "] " + kind + " " + String(what).slice(0, 300)) : () => {},
  };
  waitHooks = host;
  // Where stdio and the exit go: the owner's port (a child process) or the controller.
  let sink = hostPost;
  // What this process wrote to its owner (stdout, stderr, fds 3 and up) and the owner has not taken yet (with a
  // reader stuck, its queue grew without end): past OUT_WINDOW bytes a write waits, as on a full pipe (node writes to a
  // pipe synchronously on Linux). Start's outCredit, which the owner advances (protocol.ts outTaken); without it (an
  // older owner) nothing waits, nor once nobody takes them (its [1]: a detached child's owner gone).
  let outCredit = null, outSent = 0;
  const OUT_WINDOW = 1 << 20;
  const waitOut = (n) => {
    if (!outCredit) return;
    for (let k = 1; ; k++) {
      const taken = Atomics.load(outCredit, 0), ahead = (outSent - taken) | 0;
      if (ahead <= 0 || ahead + n <= OUT_WINDOW || Atomics.load(outCredit, 1)) break;
      if (waitGC(outCredit, 0, taken, 1000) === "timed-out" && k % 5 === 0) diag("output not taken for " + k + " s, " + ahead + " bytes ahead");
    }
    outSent = (outSent + n) | 0;
  };
  // fds 0 to 2 that are files: a detached child's stdio of its parent's files, which it opened again (start's files).
  const fileFds = new Set();
  host.write = (fd, s) => {
    host.effects = true;
    // (fd 1 or 2 a file: there)
    if (fileFds.has(fd)) { const b = typeof s === "string" ? te.encode(s) : s; try { host.vfs.writeBehind(fd, b, 0, b.length, -1); } catch {} return; }
    // A copy of its own (a node Buffer's slice() is a view, often of the shared pool): its buffer is transferred.
    const data = typeof s === "string" ? te.encode(s) : copyBytes(s);
    waitOut(data.length);
    sink({ type: "out", fd, data }, [data.buffer]);
  };

  // Deferred work on a MessageChannel (setTimeout(0) is clamped to 4 ms once nested).
  const ch = new HostMessageChannel(), jobs = [];
  ch.port1.onmessage = () => jobs.shift()?.();
  host.defer = (f) => { jobs.push(f); ch.port2.postMessage(0); };
  // After the work queued so far, and again while more keeps coming (at most batchTurns times): the fs batch of
  // impl-fs.js gathers the calls of several callbacks that way.
  const batchTurns = opt.batchTurns ?? 8;
  host.deferIdle = (f) => { let n = 0; const g = () => { if (jobs.length && n++ < batchTurns) host.defer(g); else f(); }; host.defer(g); };
  host.onRejection = (f) => { onRejection = f; };
  // Sockets: the net Worker's host connections, when the controller gave this process a port to it. A listen
  // blocks until the controller answered (libuv's listen is synchronous: vite tries the next port on EADDRINUSE).
  // A message the controller answers in ctl, while this process waits; with bytes, the answer's bytes after its JSON
  // (an asset's, { size }) as its bytes.
  const ctlCall = (msg, bytes, transfer) => {
    const ctl = new Int32Array(m.ctl, 0, 2);
    Atomics.store(ctl, 0, 0);
    hostPost(msg, transfer ?? []);
    for (let n = 0; Atomics.load(ctl, 0) === 0; n++) if (waitGC(ctl, 0, 0, 5000) === "timed-out") diag("waiting in " + msg.type + " " + (n + 1) * 5 + " s");
    const n = new DataView(m.ctl).getUint32(8, true);
    const res = JSON.parse(td.decode(new Uint8Array(m.ctl, 12, n).slice()));
    if (bytes && res.size) res.bytes = new Uint8Array(m.ctl, 12 + n, res.size).slice();
    return res;
  };
  // A listen is visible too (its port is taken): no rerun in the guest for a write to the read-only tree after one.
  const listen = (address, port) => { host.listened = true; return ctlCall({ type: "listen", address, port, uid: host.uid }); };
  // WebCrypto calls run by the page while this process waits (impl-crypto.js: what node does synchronously in C++,
  // createSign, generateKeyPairSync, ...): { results } (ArrayBuffers as { b64 }) or { error: { name, message } }.
  host.webcrypto = (calls) => {
    const r = ctlCall({ type: "crypto", calls });
    if (r.results) r.results = r.results.map((x) => (x && typeof x.b64 === "string" ? Uint8Array.from(atob(x.b64), (c) => c.charCodeAt(0)).buffer : x));
    return r;
  };
  const unlisten = (req) => hostPost({ type: "unlisten", req });
  // The inspector (src/inspector/process.js): the controller starts its io Worker, which listens on address:port in
  // the pod's port space ({ port, req } | { error: errno }); the io and this process talk on the channel's other end
  // and through the mailbox. The program's end waits for the inspector's sessions to go (host.exit).
  host.inspectorOpen = ({ address, port, mailbox, uuid, target, version }) => {
    if (!m.net) return { error: -95, message: "no network for host processes" };
    const ch = new HostMessageChannel();
    host.listened = true;
    const r = ctlCall({ type: "inspector-open", address, port, uid: host.uid, mailbox, uuid, target, version, channel: ch.port1 }, false, [ch.port1]);
    if (r.error) { ch.port2.close(); return r; }
    return { ...r, channel: ch.port2 };
  };
  host.inspectorClose = (req) => hostPost({ type: "inspector-close", req });
  if (m.net) host.net = netClient(m.net, { warn: (why) => host.write(2, "webpod: " + why + "\n"), listen, unlisten });
  host.setTimeout = (f, ms) => hostSetTimeout(f, ms);
  host.clearTimeout = (t) => hostClearTimeout(t);

  // ---- 9P mounts: one session each, a request ring and a reply ring with Atomics.wait ----
  const clientSpin = (opt.clientSpinUs ?? CLIENT_SPIN_US) / 1000;
  const drains = [];
  // Batches of asynchronous fs calls complete without blocking (whenDrained below) where Atomics.waitAsync wakes this
  // thread; without it a batch waits for its replies (options.asyncBatches: false, the same everywhere).
  const asyncBatches = opt.asyncBatches !== false && typeof Atomics.waitAsync === "function";
  // A mount's st_dev: the boot message's (dev), else one per mount in its order, 0x9f9 (major 9, minor 249: no guest's
  // block device, nor an anonymous one, which the guest's own 9P mounts have) for the first (/workspace), up from there.
  const p9mount = ({ prefix, session: s, events, dev }, index) => {
    const tx = new RingProducer(s.memory, s.req), rx = new RingConsumer(s.memory, s.rep);
    const st = host.stats.p9;
    // call, post, drain, whenDrained: the session's
    // transport, each reply to its request in the order they were sent.
    const { call, post, drain, poll, whenDrained } = p9Link(tx, rx, {
      st, spinMs: clientSpin, label: prefix, defer: (f) => host.defer(f), diag: (t) => diag(t), where: () => ", fsOp " + host.fsOp, letGCRun, waitGC,
      wait: (ta, i, v, ms) => Atomics.wait(ta, i, v, ms), waitAsync: (ta, i, v) => Atomics.waitAsync(ta, i, v), setTimer: (f, ms) => hostSetTimeout(f, ms), clearTimer: (t) => hostClearTimeout(t),
    });
    drains.push(drain);
    const pipeline = opt.pipeline !== false;
    const vfs = new P9Vfs({
      call, prefix, errname: (e) => errmap.get(-e)?.[0], creds: () => ({ uid: host.uid, gid: host.gid, umask: host.umask }), dev: Number.isInteger(dev) ? dev : 0x9f9 + index,
      msize: Math.min(opt.msize ?? 512 << 10, tx.maxMessageLen & ~63), gen: typeof s.gen === "number" ? new Int32Array(s.memory, s.gen, 1) : null, serverAppend: s.append === true,
      ...(pipeline ? { post, drain, poll, ...(asyncBatches ? { whenDrained } : {}) } : {}),
    });
    // eventSeq: an Int32 the server increments before it posts an events message, whose seq is the new value. A watch
    // started at seq n skips messages up to n: changes made before it (this process's own included, once drained).
    const seq = events && typeof s.eventSeq === "number" ? new Int32Array(s.memory, s.eventSeq, 1) : null;
    if (events) events.onmessage = ({ data }) => { if (data?.type === "events") onEvents(data.events, data.seq); };
    // quiet: set while no fs.watch is on this mount, so the server does not post its events.
    const quiet = events && typeof s.quiet === "number" ? new Int32Array(s.memory, s.quiet, 1) : null;
    if (quiet) Atomics.store(quiet, 0, 1);
    return { prefix, vfs, events, seqNow: () => (seq ? Atomics.load(seq, 0) : null), quiet, watching: 0, prof: serverProfile(s) };
  };
  // ---- fs.watch (src/impl-fsevent.js): the mounts' event streams (the FS Worker's: every origin, this
  // process's own changes included) as inotify reports them to libuv. A watched file: "change" when it is
  // modified, "rename" when it is deleted or renamed, which ends the watch (an unlink is "change" first: the link
  // count), or when another entry is renamed over it. A watched directory: the
  // same for itself, and for each direct entry "rename" (created, deleted, renamed) or "change" (modified), with the
  // entry's name. Recursive watching is node's own on Linux (internal/fs/recursive_watch.js), on these; a raw one
  // ({ recursive, raw }) gets every event under its path as it is (type, path, dir). ----
  const watchers = new Set();
  const baseOf = (p) => p.slice(p.lastIndexOf("/") + 1);
  const onEvents = (events, seq) => {
    const live = [...watchers].filter((w) => w.since === null || typeof seq !== "number" || seq > w.since);
    events.forEach((e, i) => {
      const parent = e.path.slice(0, e.path.lastIndexOf("/")) || "/";
      // A rename is a delete and a create of the same kind of entry, one after the other.
      const renamed = e.type === "delete" && events[i + 1]?.type === "create" && !!events[i + 1].dir === !!e.dir;
      // A raw recursive watch (the @parcel/watcher substitute's, impl-napi.js): every event under its path, as it is.
      for (const w of live) if (w.raw && e.path.startsWith(w.path + "/") && watchers.has(w)) w.cb(e.type, e.path, !!e.dir);
      const self = () => {
        for (const w of live) {
          if (e.path !== w.path || w.raw || !watchers.has(w)) continue;
          if (e.type === "modify") w.cb("change", baseOf(w.path));
          // The watched entry deleted, or another renamed over it (a create of its path: sed -i's temporary file):
          // inotify's watch is on the old one, which is gone: its link count (IN_ATTRIB), IN_DELETE_SELF, then
          // IN_IGNORED as the watch goes. One renamed away has IN_MOVE_SELF.
          else if (e.type === "delete" && renamed) { unwatch(w); w.cb("rename", baseOf(w.path)); }
          else if (e.type === "delete" || e.type === "create") { unwatch(w); if (!w.dir) w.cb("change", baseOf(w.path)); w.cb("rename", baseOf(w.path)); w.cb("rename", baseOf(w.path)); }
        }
      };
      const dir = () => { for (const w of live) if (w.dir && !w.raw && parent === w.path && watchers.has(w)) w.cb(e.type === "modify" ? "change" : "rename", baseOf(e.path)); };
      // inotify's order: a modification reaches the directory's watch first, a deletion the entry's own.
      if (e.type === "delete") { self(); dir(); } else { dir(); self(); }
    });
  };
  host.watch = (path, opts, cb) => {
    let real = host.vfs.realpath(absDir(path));
    if (real.length > 1 && real.endsWith("/")) real = real.slice(0, -1);
    const st = host.vfs.stat(real, true);
    const mount = host.vfs.find(real);
    // The read-only tree at / never changes; a mount without an event stream cannot be watched.
    if (mount.prefix !== "/" && !mount.events) throw { code: "ENOSYS", errno: -38 };
    drainAll();
    // Events posted again before the seq is read: what comes after it reaches the watch.
    if (mount.prefix !== "/" && mount.watching++ === 0 && mount.quiet) Atomics.store(mount.quiet, 0, 0);
    const w = { path: real, dir: st.isDir, cb, since: mount.seqNow?.() ?? null, mount, raw: !!(opts?.recursive && opts.raw) };
    if (mount.prefix !== "/") watchers.add(w);
    return { close: () => unwatch(w) };
  };
  const unwatch = (w) => {
    if (!watchers.delete(w)) return;
    if (--w.mount.watching === 0 && w.mount.quiet) Atomics.store(w.mount.quiet, 0, 1);
  };
  const drainAll = () => { for (const d of drains) d(); };

  let stdinPipe = null;
  // stdout and stderr are pipes (to the controller or the parent): node gives them net.Sockets on a Pipe
  // (impl-proc.js), whose write callbacks are asynchronous like a real pipe's (esbuild-wasm's Go runtime relies on
  // it). stdin stays a file read (readFileSync(0) and the read loop of fs streams). A terminal (start's tty, the
  // guest shim's fds) is a TTY (impl-tty.js) instead.
  host.tty = [false, false, false];
  host.winsize = { cols: 0, rows: 0 };
  host.handleType = (fd) => (fd <= 2 && host.tty[fd] ? "TTY" : fileFds.has(fd) ? "FILE" : fd === 1 || fd === 2 || fdPipes.has(fd) ? "PIPE" : undefined);
  // fds 3 and up a parent gave this process (spawn's stdio): each a pipe both ways, as libuv's socketpair: what the
  // owner writes comes in a pipe of its own (fdPipes: fd -> PipeReader), what this process writes goes out as its out
  // messages with that fd, and its end (a socket's shutdown, its close) is the owner's EOF (fd-end).
  const fdPipes = new Map(), fdEnded = new Set();
  // What one of this process's fds is to a child's stdio (impl-proc.js): "own" (0 to 2, a pipe its parent gave
  // it), "null" (/dev/null's), "file" (a regular file's, a FIFO's: fifo.js); else undefined.
  host.fdKind = (fd) => {
    if ((fd >= 0 && fd <= 2) || fdPipes.has(fd)) return "own";
    if (!host.vfs.fds.has(fd)) return undefined;
    try {
      const st = host.vfs.fstat(fd), type = st.mode & 0o170000;
      return type === 0o020000 && st.rdev === 0x103 ? "null" : type === 0o100000 || type === 0o010000 ? "file" : undefined;
    } catch { return undefined; }
  };
  // What a child wrote to one of this process's fds (its stdio's { fd }): out as this process's own, else into the file at
  // its offset.
  host.writeFd = (fd, data) => {
    if (fd <= 2 || fdPipes.has(fd)) return host.write(fd, data);
    try { host.vfs.writeBehind(fd, data, 0, data.length, -1); } catch {}
  };
  host.fdIn = (fd) => fdPipes.get(fd)?.sab ?? null;
  host.fdBlocked = (fd) => { const p = fdPipes.get(fd); return !!p && p.available() === 0 && !p.closed(); };
  host.readFd = (fd, buf) => fdPipes.get(fd)?.read(buf, true) ?? 0;
  // cb once ready(): Atomics.waitAsync on a pipe's write word i, raced by a poll (WebKit sometimes never settles a
  // waitAsync, notified or timed out). One wait and one poll at a time: a wake-up that finds it not ready starts again
  // only the one that is not pending. (Each wake-up starting both made them multiply while nothing came: a terminal's
  // stdin that nobody typed into took the page's memory within a minute.) The poll backs off while the word stays as it
  // was, from 2 ms to 20 (2 ms without waitAsync): a wait that ends soon ends at once, a long one costs a timer every
  // 20 ms. With a poll of 20 ms from the start, Firefox in a page that had run many processes took 16 s instead of 11
  // for 81 forks and their IPC: there a hop often waited for the poll.
  const whenWord = (i, ready, cb) => {
    let done = false, waiting = false, polling = false, delay = 2, seen = Atomics.load(i, 0);
    const check = () => {
      if (done) return;
      const w = Atomics.load(i, 0);
      if (ready()) { done = true; return cb(); }
      if (w !== seen) { seen = w; delay = 2; }
      if (!waiting && Atomics.waitAsync) {
        const x = Atomics.waitAsync(i, 0, w, 1000);
        if (x.async) { waiting = true; x.value.then(() => { waiting = false; check(); }); }
      }
      if (!polling) {
        polling = true;
        const ms = delay;
        if (Atomics.waitAsync) delay = Math.min(2 * delay, 20);
        hostSetTimeout(() => { polling = false; check(); }, ms);
      }
    };
    check();
  };
  host.whenFd = (fd, cb) => {
    const p = fdPipes.get(fd);
    if (!p) return cb();
    whenWord(new Int32Array(p.sab, 0, 4), () => !host.fdBlocked(fd), cb);
  };
  host.endFd = (fd) => { if (fdPipes.has(fd) && !fdEnded.has(fd)) { fdEnded.add(fd); sink({ type: "fd-end", fd }); } };
  // A close is that and more: what the owner writes there goes nowhere now (its writes fail with EPIPE: fd-closed).
  host.closeFd = (fd) => { if (!fdPipes.has(fd)) return; host.endFd(fd); fdPipes.delete(fd); sink({ type: "fd-closed", fd }); };
  // The owner's raw mode for a terminal fd (setRawMode).
  host.setRawMode = (fd, raw) => sink({ type: "tty", fd, raw: !!raw });
  // fd 1 / 2 with no reader any more (out-closed): writes fail with EPIPE.
  host.outClosed = [false, false, false];
  // Side effects: a process that made none can run again from the start in the guest.
  host.effects = false;
  // stdinDemand (the guest shim's processes): the owner hands stdin over only when it is read, so each read of an
  // empty pipe says how much it wants.
  let stdinDemand = false;
  const wantStdin = (bytes) => { if (stdinDemand) sink({ type: "stdin-want", bytes }); };
  // Asynchronous reads of fd 0 wait for data or EOF without blocking (impl-fs.js).
  host.stdinBlocked = () => !!stdinPipe && stdinPipe.available() === 0 && !stdinPipe.closed();
  host.readStdin = (buf) => stdinPipe ? stdinPipe.read(buf, true) : 0;
  // WASI's stdin (impl-wasi.js, wasi-vfs.js's wasiStdio): the pipe (null: none, at its end), and the ask for more.
  host.stdinPipe = () => stdinPipe;
  host.wantStdin = wantStdin;
  host.whenStdin = (cb, bytes = 65536) => {
    if (host.stdinBlocked()) wantStdin(bytes);
    whenWord(new Int32Array(host.stdin, 0, 4), () => !host.stdinBlocked(), cb);
  };
  const now = Date.now();
  const stdio = {
    // A pipe; no stdin is /dev/null (spawn's "ignore", a guest's `< /dev/null`), a character device.
    fstat: (fd) => (fd === 0 && !stdinPipe ? dev.stat("/dev/null") : { dev: 1, mode: 0o10600, nlink: 1, uid: host.uid, gid: host.gid, rdev: 0, blksize: 4096, ino: 3, size: 0, blocks: 0, atimeMs: now, mtimeMs: now, ctimeMs: now, birthtimeMs: now, isDir: false }),
    write: (fd, buf, off, len) => {
      if (host.outClosed[fd]) throw { code: "EPIPE", errno: -32 };
      host.write(fd, buf.subarray(off, off + len));
      return len;
    },
    // fd 0 reads the stdin pipe, blocking like a read of a pipe; no pipe is EOF.
    read: (fd, buf, off, len) => (fd === 0 && stdinPipe ? readBlocking(buf.subarray(off, off + len)) : fdPipes.has(fd) ? fdPipes.get(fd).read(buf.subarray(off, off + len)) : 0),
    readAll: (fd) => {
      const parts = [];
      for (let n = 0; ;) { const b = new Uint8Array(65536); const k = fd === 0 && stdinPipe ? readBlocking(b) : fdPipes.has(fd) ? fdPipes.get(fd).read(b) : 0; if (!k) break; parts.push(b.subarray(0, k)); n += k; }
      const out = new Uint8Array(parts.reduce((t, p) => t + p.length, 0));
      let o = 0;
      for (const p of parts) { out.set(p, o); o += p.length; }
      return out;
    },
    close(fd) { if (fd > 2) host.closeFd(fd); },
  };
  // The process's signal word, once its program asked for it (webpod.host.useSignals(); docs/host-exec.md, "The
  // signal word"): each signal delivered to a handler of its own ends a read of stdin that waits with EINTR, the one
  // waiting then or the next one (its handler had no turn to run in yet), the error's signal its name (Pyodide's input()
  // takes ^C so); several before a read, one EINTR. Without it the read goes on, as node's (libuv restarts it). sigSeen:
  // the deliveries ([1]) an EINTR told of.
  let sigWord = null, sigSeen = 0;
  const readBlocking = (buf) => {
    if (host.stdinBlocked()) wantStdin(buf.length);
    if (!sigWord && !stopWord) return stdinPipe.read(buf, false);
    for (;;) {
      // (a stopped process reads nothing: what is typed meanwhile is the foreground's)
      waitStopped();
      const k = stdinPipe.read(buf, true);
      if (k >= 0) return k;
      if (!sigWord) { stdinPipe.wait(SIGNAL_SLICE_MS); continue; }
      const seen = Atomics.load(sigWord, 1);
      if (seen !== sigSeen) {
        sigSeen = seen;
        const n = Atomics.load(sigWord, 0);
        throw { code: "EINTR", errno: -4, signal: Object.keys(SIGNALS).find((s) => SIGNALS[s] === n) };
      }
      stdinPipe.wait(SIGNAL_SLICE_MS);
    }
  };
  // The browser's (node's bootstrap puts its own on the global); through a private buffer: getRandomValues takes no view
  // of shared memory (a wasm program's).
  const hostCrypto = globalThis.crypto;
  const outsideShares = (p) => host.listened || host.forceFallback?.("writing " + p + ", outside the host's shares,");
  // /dev's devices (dev-vfs.js): its terminal is the process's (a read of it is one of stdin's).
  const dev = devVfs({ host, readTty: (buf) => (host.tty[0] && stdinPipe ? readBlocking(buf) : 0), random: (buf) => { for (let i = 0; i < buf.length; i += 65536) { const b = new Uint8Array(Math.min(65536, buf.length - i)); hostCrypto.getRandomValues(b); buf.set(b, i); } }, onWrite: outsideShares });
  // (a deferred tree's part it waits for: the controller puts it in, tree-want)
  const root = roTree(m.tree ?? null, { execPath: EXEC_PATH, onWrite: outsideShares, want: (id, part) => hostPost({ type: "tree-want", id, part }) });
  // More trees over it (the app's addTree), in their order.
  for (const t of Array.isArray(m.trees) ? m.trees : []) root.addTree(t);
  // /proc (proc-vfs.js): this process's own from here, the other host processes' and the sockets from the controller
  // (where its boot says it answers proc); its start's argv and environment, as Linux's cmdline and environ.
  host.procStart = { argv: [EXEC_PATH], env: {}, at: Date.now() };
  const proc = procVfs({
    self: () => ({ pid: host.pid, ppid: host.ppid, uid: host.uid, gid: host.gid, umask: host.umask, argv: host.procStart.argv, env: host.procStart.env, cwd: host.cwd, start: host.procStart.at, cpuMs: stats.busyMs }),
    query: m.proc ? (msg) => ctlCall(msg) : null,
    os: () => host.os,
    mounts: () => host.vfs.mounts.map((x) => x.prefix).sort((a, b) => (a === "/" ? -1 : b === "/" ? 1 : a < b ? -1 : 1)),
    execPath: EXEC_PATH,
    fds: () => host.vfs?.openFiles?.() ?? [],
  });
  root.addMountPoints((m.mounts ?? []).map((x) => x.prefix));
  host.vfs = new MountVfs([...(m.mounts ?? []).map(p9mount), { prefix: "/dev", vfs: dev }, { prefix: "/proc", vfs: proc }, { prefix: "/", vfs: root }], stdio);
  // FIFOs on the mounts: their pipes the controller's (fifo.js)
  if (m.fifos) host.vfs.fifo = fifoVfs({ pool: m.fifos, call: ctlCall });
  // The controller's /proc of this process (proc-info): at its start and when its cwd changes (impls.js chdir).
  host.cwdChanged = () => { if (m.proc && !host.thread) hostPost({ type: "proc-info", cwd: host.cwd }); };
  // What changes a file system is a side effect (an open for writing or creating included); what fails changed nothing
  // (the read-only tree's onWrite comes before its EROFS). /dev's devices change nothing (a write of /dev/tty is output,
  // host.write's), nor does /proc (nothing there opens for writing).
  const devFd = (fd) => host.vfs.fds.get(fd)?.v === dev;
  for (const k of ["write", "writeBehind", "mkdir", "mknod", "rmdir", "unlink", "symlink", "chmod", "chown", "utimes", "rename", "link", "copyFile", "fchmod", "fchown", "futimes", "ftruncate"]) {
    const f = host.vfs[k];
    // (apply with arguments: no rest array)
    host.vfs[k] = function (fd) { const r = f.apply(this, arguments); if (!(k === "write" && ((fd <= 2 && !fileFds.has(fd)) || devFd(fd)))) host.effects = true; return r; };
  }
  const writing = (flags) => (flags & 3) !== 0 || (flags & 0o1100) !== 0;
  const open = host.vfs.open, begin = host.vfs.begin;
  host.vfs.open = function (p, flags, mode) { const fd = open.call(this, p, flags, mode); if (writing(flags) && !devFd(fd)) host.effects = true; return fd; };
  host.vfs.begin = function (op, a0, a1) { if ((op === "open" && writing(a1) && !/^\/(?:dev\/[^/]+|proc(?:\/.*)?)$/.test(a0)) || op === "mkdir" || op === "mkdirp" || op === "rename") host.effects = true; return begin.apply(this, arguments); };

  // ---- ESM: every module of a graph becomes a blob: URL, dependencies first (design §6 serves them from a
  // Service Worker instead; that loader replaces host.importModule / host.moduleUrl). A cycle cannot be one (a blob's
  // text names its dependencies' blobs): the modules of one, a strongly connected component of the graph (Tarjan's, on
  // the engine's walk: each module's dependencies in order), become what source.cycle makes of them (src/impl-esm.js:
  // stubs, each one's dependencies but the edges that close the cycle, "back"), and so do the ES modules the engine
  // evaluates after the cycle's first module's body ran and before its last's (on the walk under the cycle's first
  // module, done after another of the cycle: what that body may call has to be there already, instantiated); where it
  // makes nothing, the error says so (esmCycle), and src/impl-esm.js runs that graph itself. ----
  let deps = null;
  const blobs = new Map();
  // What it gives is in the ES module rewrite's cached text (src/impl-esm.js, scripts/rewrite-fingerprint.mjs).
  // rewrite fingerprint: begin
  host.moduleUrl = (u) => { deps?.push(u); return u; };
  // rewrite fingerprint: end
  const LONG_URL = 1024;
  // The modules made here, small (a wrapper, a builtin's or a CommonJS module's facade: webpod-*: URLs, up to
  // DATA_MODULE text), are data: URLs where the Worker may import them: a blob: URL is a synchronous call into the
  // browser to make (about 0.25 ms in Chromium: DeepSeek Harness's start made 1638, 0.4 s, half of them these) and a
  // request to load, a data: URL neither. A module body stays a blob: its importers' text names its URL (a data: URL
  // would hold its text, and theirs all of it).
  const DATA_MODULE = 8192;
  // Each one's text its own (a serial number): the engine keeps a module by its URL, and one made again (forgotten after
  // an import that failed, or for HMR: a facade over a CommonJS module required again) must be a module of its own.
  let dataSerial = 0;
  // u's blob of text, its dependencies' URLs ds (as the rewrite wrote them, JSON strings) -> their blobs', in one pass;
  // long ones first, each by its places (a regular expression of a data: URL's, VS Code's API facade of 35 KB and more,
  // was too large for Chromium's). One JSON string is no part of another.
  const made = (u, text, ds) => {
    const to = new Map(ds.map((d) => [JSON.stringify(d), JSON.stringify(blobs.get(d))]));
    const long = [...to].filter(([k]) => k.length > LONG_URL);
    if (long.length) {
      const at = [];
      for (const [k, v] of long) for (let i = text.indexOf(k); i >= 0; i = text.indexOf(k, i + k.length)) at.push([i, k.length, v]);
      at.sort((a, b) => a[0] - b[0]);
      const parts = [];
      let end = 0;
      for (const [i, n, v] of at) { parts.push(text.slice(end, i), v); end = i + n; }
      parts.push(text.slice(end));
      text = parts.join("");
      for (const [k] of long) to.delete(k);
    }
    if (to.size) text = text.replace(new RegExp([...to.keys()].map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g"), (k) => to.get(k));
    const b = dataModules && text.length <= DATA_MODULE && u.startsWith("webpod-")
      ? "data:text/javascript;charset=utf-8," + encodeURIComponent(text + "\n// " + ++dataSerial + "\n//# sourceURL=" + u)
      : createObjectURL(new HostBlob([text + "\n//# sourceURL=" + u], { type: "text/javascript" }));
    blobs.set(u, b);
    // JavaScriptCore names a module's frames after the blob: URL (src/stack-trace.js: its CallSites, the module's).
    HostNode.stackSources.set(b, { name: u, column: 0 });
    return b;
  };
  // (a module body: a file's, or one of another scheme, data:)
  const esmNode = (u) => u.startsWith("webpod-esm:") || !u.startsWith("webpod-");
  const forget = (us) => { for (const u of us) { HostNode.stackSources.delete(blobs.get(u)); blobs.delete(u); } };
  // Whether u has its blob: not when source.stale names blobs to forget (src/impl-esm.js: a module the program evicted
  // from node's module cache, which the walk makes again from its file).
  const has = (u, source) => {
    if (!blobs.has(u)) return false;
    const stale = source.stale?.(u);
    if (!stale) return true;
    forget(stale);
    return false;
  };
  // kept: the URLs of the blobs it makes.
  const blobOf = (root, source, kept = []) => {
    if (has(root, source)) return blobs.get(root);
    // Each module walked: its index, the lowest one it reaches, whether it is on the stack, its text, its dependencies
    // with what each edge is ("tree", "back": to one on the walk's path, "cross": to one of its component walked
    // before, "done": to one that has its blob), the order it was done in, its cycle.
    const at = new Map(), stack = [], path = new Set(), order = [], cycles = [];
    let index = 0;
    const visit = (u) => {
      const v = { url: u, index, low: index, on: true, text: null, deps: null, edges: [], done: 0, cycle: null, after: null };
      index++;
      at.set(u, v);
      stack.push(u);
      path.add(u);
      const mine = (deps = []);
      v.text = source(u);
      deps = null;
      v.deps = [...new Set(mine)];
      source.linked?.(u, v.deps);
      for (const d of v.deps) {
        let w = at.get(d);
        if (!w && has(d, source)) v.edges.push([d, "done"]);
        else if (blobs.has(d)) v.edges.push([d, "done"]);
        else if (!w) { visit(d); w = at.get(d); v.low = Math.min(v.low, w.low); v.edges.push([d, w.on ? "tree" : "done"]); }
        else if (w.on) { v.low = Math.min(v.low, w.index); v.edges.push([d, path.has(d) ? "back" : "cross"]); }
        else v.edges.push([d, "done"]);
      }
      path.delete(u);
      v.done = order.push(v) - 1;
      if (v.low !== v.index) return;
      const members = [];
      let w;
      do { w = at.get(stack.pop()); w.on = false; members.push(w); } while (w !== v);
      if (members.length === 1 && !v.edges.some((e) => e[1] === "back")) return;
      const c = { root: v, members: members.sort((x, y) => x.done - y.done), after: [] };
      for (const x of members) x.cycle = c;
      cycles.push(c);
    };
    visit(root);
    // Each cycle's modules after its first one's body (the inner cycle's first: in the order the walk was done with them).
    for (const c of cycles) {
      const first = c.members[0].done;
      for (let i = first + 1; i < c.root.done; i++) {
        const x = order[i];
        if (x.index > c.root.index && !x.cycle && !x.after && esmNode(x.url)) { x.after = c; c.after.push(x); }
      }
    }
    // The blobs, each one after its dependencies' (in the order the walk was done with them); a cycle's stubs, and those
    // of the modules after its first body, at its first module. One cycle without stubs (esmCycle), or an error: none of
    // the graph's blobs is kept (a later import's walk makes them again; a cycle's stubs, made before, are of records
    // src/impl-esm.js links again then).
    const make = (u, text, ds) => { made(u, text, ds); kept.push(u); };
    try {
      for (const x of order) {
        if (x.after) continue;
        if (!x.cycle) { make(x.url, x.text, x.deps); continue; }
        if (x !== x.cycle.root) continue;
        const c = x.cycle, later = new Set(cycles.filter((d) => d.root.done > c.root.done).flatMap((d) => [...d.members, ...d.after]).map((n) => n.url));
        const stubs = source.cycle?.(c.members.map(({ url, edges }) => ({ url, edges })), c.after.map(({ url, edges }) => ({ url, edges })), later);
        if (!stubs) throw Object.assign(unsupported("an ES module cycle through " + c.root.url), { esmCycle: true });
        for (const n of [...c.members, ...c.after].sort((p, q) => p.done - q.done)) { const t = stubs.get(n.url); if (t) make(n.url, t.text, t.deps); }
      }
    } catch (e) {
      forget(kept);
      throw e;
    }
    return blobs.get(root);
  };
  // url's graph imported. Where it fails and unran() says none of its modules ran (a link error: the engine links them
  // again for the next import), the blobs made for it are forgotten too: the next import walks them again
  // (src/impl-esm.js: their AsyncLocalStorage frames are that import's).
  host.importModule = (url, source, unran) => {
    const kept = [];
    const p = hostImport(blobOf(url, source, kept));
    return unran ? p.catch((e) => { if (unran()) forget(kept); throw e; }) : p;
  };

  // ---- worker_threads (src/impl-worker.js): a thread is another host Worker the owner starts, with the process's
  // pid; the process's threads take their ids from one counter (threadIds) and share a BroadcastChannel prefix. ----
  host.thread = m.thread ? { tid: m.thread.tid, name: m.thread.name ?? "WorkerThread" } : null;
  host.RealmChannel = HostMessageChannel;
  host.newThreadId = () => Atomics.add(new Int32Array(host.threadIds), 0, 1) + 1;
  // Which of them run (lmdb's write lock, impl-lmdb.js: a thread that held it may be gone): a thread's bit is set by
  // its parent when it starts it and cleared once it ended (impl-worker.js). The main thread (0) runs while the
  // process does; an id beyond the bits counts as running.
  const threadBit = (tid) => { const ids = host.threadIds, word = 1 + (tid >> 5); return ids && tid > 0 && ids.byteLength >= (word + 1) * 4 ? [new Int32Array(ids), word, 1 << (tid & 31)] : null; };
  host.threadStarted = (tid) => { const b = threadBit(tid); if (b) Atomics.or(b[0], b[1], b[2]); };
  host.threadEnded = (tid) => { const b = threadBit(tid); if (b) Atomics.and(b[0], b[1], ~b[2]); };
  host.threadAlive = (tid) => { const b = threadBit(tid); return !b || (Atomics.load(b[0], b[1]) & b[2]) !== 0; };
  host.bells = () => {
    const ids = host.threadIds;
    if (!ids || ids.byteLength < THREAD_IDS_BYTES) return null;
    const board = new Int32Array(ids), tag = Atomics.load(board, BELL_TAG);
    return tag ? { board, base: BELL_TAG + 1, count: BELLS, tag } : null;
  };
  // A port's message to thread tid of this process through the controller (start's relay: true), and what it hands
  // here (impl-messaging.js).
  host.relay = null;
  host.onRelay = (f) => { relayIn = f; };
  host.startThread = (t) => {
    host.effects = true;
    drainAll();
    hostPost({ type: "thread", tid: t.tid, name: t.name, env: t.env, execArgv: t.execArgv, ...(t.nodeOptions !== undefined ? { nodeOptions: t.nodeOptions } : {}), cwd: host.cwd, envPort: t.envPort, envBoxes: t.envBoxes, initial: t.initial.messages,
      initialTransfer: t.initial.transfer, port: t.port, threadIds: host.threadIds, bcPrefix: host.bcPrefix, ...(t.shareEnv ? { shareEnv: host.shareEnv } : {}) }, [t.envPort, t.port, ...t.initial.transfer]);
  };
  host.endThread = (tid, terminated = false) => hostPost({ type: "thread-end", tid, ...(terminated ? { terminated } : {}) });
  // A thread runs its program holding a Web Lock of its own (start below; LIGHT_BOOT for a light thread), which the
  // browser releases once the thread's Worker no longer runs: terminate() ends the thread (end) and takes that lock
  // before the 'exit'. Worker.terminate() does not stop a busy Worker at once (Chromium lets one that does not
  // return to its event loop run 2 s more, Firefox and WebKit some ms), where node's terminate() stops the thread
  // before it resolves. A thread that does not hold its lock yet never will: its parent takes it first, keeps it, and
  // the thread does not run. Resolves with whether the thread ran its program (null: not known).
  host.threadLock = (tid) => (webLocks && host.bcPrefix ? host.bcPrefix + "thread:" + tid : null);
  host.terminateThread = (tid, end) => new Promise((resolve) => {
    const name = host.threadLock(tid);
    if (!name) { end(); return resolve(null); }
    let ended = false;
    const endOnce = () => { if (!ended) { ended = true; end(); } };
    // (at most THREAD_STOP_MS: a Worker the owner did not end, an older owner)
    const cap = hostSetTimeout(() => { endOnce(); resolve(null); }, THREAD_STOP_MS);
    const done = (ran) => { hostClearTimeout(cap); endOnce(); resolve(ran); };
    // First whether the thread holds it (ended before, a thread whose Worker ended would have let it go)
    webLocks.request(name, { ifAvailable: true }, (lock) => {
      if (lock) { done(false); return new Promise(() => {}); }
      endOnce();
      webLocks.request(name, () => done(true)).catch(() => done(null));
      return null;
    }).catch(() => done(null));
  });
  host.holdThreadLock = (tid, run) => {
    const name = host.threadLock(tid);
    if (!name) return run();
    let ran = false;
    const go = () => { if (!ran) { ran = true; run(); } };
    webLocks.request(name, () => { go(); return new Promise(() => {}); }).catch(go);
  };
  // SHARE_ENV: the environment moves to a SharedArrayBuffer store the threads get too.
  host.shareEnvironment = () => {
    if (host.shareEnv) return;
    host.shareEnv = new SharedArrayBuffer(12 + ENV_BYTES);
    host.env = sharedEnv(host.shareEnv, { ...booted.ctx.process.env });
    booted.ctx.process.env = host.env;
  };

  // ---- child processes (design §8): src/spawn-route.js picks node (another host node Worker) or the guest; the
  // controller starts them. A child talks to its owner over a MessagePort; spawnSync blocks on ctl. ----
  const pids = m.pids ? new Int32Array(m.pids) : null;
  // The controller's session (host-lock.js: a lock's owner in another one is gone), where it has one.
  host.session = pids && pids.length > 1 && Atomics.load(pids, 1) ? (Atomics.load(pids, 1) >>> 0).toString(16) : "";
  let nextChild = 0;
  const newPid = () => (pids ? Atomics.add(pids, 0, 1) : host.pid * 100 + ++nextChild);
  const sigName = (s) => (typeof s === "string" ? s : Object.keys(SIGNALS).find((k) => SIGNALS[k] === s) ?? "SIGTERM");
  const absDir = (d) => { const out = []; for (const c of (d.startsWith("/") ? d : host.cwd + "/" + d).split("/")) { if (c === "..") out.pop(); else if (c && c !== ".") out.push(c); } return "/" + out.join("/"); };
  // Unix sockets with the pod's other host processes (src/unix-socket.js), registered with the controller.
  host.unix = unixClient({ post: hostPost, call: ctlCall, vfs: host.vfs, abs: absDir, umask: () => host.umask, setTimeout: hostSetTimeout });
  unixMessage = (msg) => host.unix.onMessage(msg);
  // UDP with the pod's other host processes (src/udp-socket.js): a bound socket is a side effect (others reach it).
  host.udp = udpClient({ post: hostPost, call: ctlCall, warn: (why) => host.write(2, "webpod: " + why + "\n") });
  for (const k of ["bind", "send"]) { const f = host.udp[k]; host.udp[k] = (...a) => { host.effects = true; return f(...a); }; }
  udpMessage = (msg) => host.udp.onMessage(msg);
  const noWasm = { has: () => false };
  const substitute = ({ pkg, version, pins }) => host.wasmPackage(pkg, version, pins);
  // The fallback tables for this process's node children: the image's and the learned one (start's guest, from the
  // controller), the project's (/workspace/.webpod/host-exec.json, read when a child starts).
  const projectTable = () => { try { const t = JSON.parse(td.decode(vfsRouteFs(host.vfs).head("/workspace/.webpod/host-exec.json", 1 << 16) ?? new Uint8Array())); return Array.isArray(t?.guest) ? t.guest : []; } catch { return []; } };
  const listed = (script) => {
    const p = listedIn(host.guestPatterns, script) ?? listedIn(projectTable(), script);
    return p && "listed in a fallback table (" + p + ")";
  };
  // A wasm program on the light WASI runner (wasi-worker.js), where the controller has one (boot's wasi); not
  // with an IPC channel (a WASI program has none).
  const wasi = m.wasi === true;
  // A pod without a guest (boot's guest: false, docs/design/host-only.md): what would run there is not found, or (a node
  // option, WEBPOD_NODE=guest) unsupported; the fallback tables send nothing there.
  const noGuest = m.guest === false;
  host.noGuest = noGuest;
  // sh -c's runner on the host (host-sh.js): for a child with no fds but 0 to 2 (the runner's commands get those).
  const routeOf = (o) => { o.cwd = absDir(o.cwd ?? host.cwd); return route(o, { fs: vfsRouteFs(host.vfs), execPath: host.execPath, wasm: noWasm, wasi: wasi && !o.stdio?.includes("ipc"), substitute, listed: noGuest ? () => null : listed, shell: !o.stdio?.some((x, i) => x === "ipc" || (i > 2 && x !== "ignore")), noGuest }); };
  // A child's stdin: this process's (inherit), a pipe this process writes, or none for "ignore" (as /dev/null, which
  // a WASI program tells from an empty pipe; so is an inherited none); a closed pipe for anything else.
  const stdinOf = (o) => {
    if (o.stdio[0] === "inherit") return host.stdin ?? null;
    if (o.stdio[0] === "ignore") return null;
    const sab = PipeWriter.create();
    if (o.stdio[0] !== "pipe") new PipeWriter(sab).close();
    return sab;
  };
  // A child's fds 3 and up: "pipe" (a pipe both ways: its input a pipe of its own, which this process writes) or
  // { fd } (one of this process's own: its stdin's or its fd's pipe, what the child writes going out at that fd); others
  // are not open in the child (ignore).
  const extraFds = (o) => {
    const out = [];
    for (let i = 3; i < o.stdio.length; i++) {
      const x = o.stdio[i];
      if (x === "pipe") out.push({ fd: i, sab: PipeWriter.create() });
      else if (x && typeof x === "object") {
        const own = x.fd === 0 ? host.stdin : host.fdIn(x.fd);
        let sab = own;
        if (!sab) { sab = PipeWriter.create(16); new PipeWriter(sab).close(); }
        out.push({ fd: i, sab, from: x.fd });
      }
    }
    return out;
  };
  // reason: why a guest child is not a host one (the route's), for the controller's diagnostics.
  // A wasi child's: its module's path, its environment (the command's own added: a tool launcher's), and the memory its
  // manifest declares (memoryMB, what: the runner reserves it before the program starts).
  // A host child that inherits this process's stdin while it comes on demand (stdinDemand: the guest shim's) asks for it
  // too, its stdin-want through this process (an asynchronous child's) or the controller (spawnSync's).
  // A child's fds 0 to 2 that are this process's terminal (inherited, or { fd } of its fd 1 or 2 that is one): a terminal
  // in the child too, with the terminal's size (python3.15's REPL, its launcher's spawnSync child; isTTY in a node
  // child). Not the guest's children's (the agent's spawn has pipes). null: none.
  const ttyOf = (o, r) => {
    if (r.kind === "guest") return null;
    const t = [0, 1, 2].map((k) => { const x = o.stdio[k], fd = x === "inherit" ? k : x && typeof x === "object" && x.fd <= 2 ? x.fd : -1; return fd >= 0 && !!host.tty[fd]; });
    return t.some(Boolean) ? { tty: t, ...(host.winsize.cols ? { size: { ...host.winsize } } : {}) } : null;
  };
  const spec = (o, r, pid) => ({ pid, ppid: host.pid, runner: r.kind, argv: r.argv, file: o.file, env: r.env ?? o.env, cwd: o.cwd, ...(r.kind === "wasi" ? { wasm: r.module, ...(r.memoryMB ? { memoryMB: r.memoryMB, what: r.what } : {}) } : {}), stdio: o.stdio.slice(0, 3), ...ttyOf(o, r), ...(o.pty ? { pty: { cols: o.pty.cols | 0, rows: o.pty.rows | 0 } } : {}), ...(r.reason ? { reason: r.reason } : {}), ...(o.detached ? { detached: true } : {}), ...(Number.isInteger(o.pgroup) && o.pgroup >= 0 ? { pgroup: o.pgroup } : {}), ...(stdinDemand && r.kind !== "guest" && o.stdio[0] === "inherit" && host.stdin ? { stdinDemand: true } : {}), ...(r.landlock ? { landlock: r.landlock } : {}), ...(host.vfs.landlock ? { landlockInherited: host.vfs.landlock.layers } : {}), ...(Object.hasOwn(o, "installTool") ? { installTool: o.installTool } : {}) });
  // An IPC channel over a child's port (src/impl-proc.js): { type: "ipc", data, handle? } and { type: "ipc-end" } both
  // ways. What arrives before node binds it waits; once either side ended it, writes are dropped. A message with a
  // handle (send's sendHandle) goes once the handle is ready to go (pass(send): send(handle, transfer)), and what is
  // written after it waits for it, so the messages keep their order.
  const ipcChannel = (post) => {
    let peer = null, sentEnd = false, gotEnd = false, early = [];
    /** Messages behind one whose handle is not ready yet: [message, transfer] (message null: that one's place). */
    const waiting = [];
    const send = (m, t) => { if (waiting.length) waiting.push([m, t]); else post(m, t); };
    const take = (m) => {
      if (gotEnd) return;
      if (m.type === "ipc") peer.ondata(m.data, m.handle);
      else { gotEnd = true; peer.onend(); }
    };
    return {
      write: (b, pass) => {
        if (sentEnd || gotEnd) return;
        const copy = copyBytes(b);
        if (!pass) return send({ type: "ipc", data: copy }, [copy.buffer]);
        const slot = [null, null];
        waiting.push(slot);
        pass((handle, transfer = []) => {
          slot[0] = { type: "ipc", data: copy, handle };
          slot[1] = [copy.buffer, ...transfer];
          while (waiting.length && waiting[0][0]) { const [m, t] = waiting.shift(); post(m, t); }
        });
      },
      end: () => { if (!sentEnd) { sentEnd = true; send({ type: "ipc-end" }); } },
      bind: (p) => { peer = p; for (const m of early) take(m); early = null; },
      // From the other side.
      receive: (m) => (peer ? take(m) : early.push(m)),
    };
  };
  // A program that is not on the host: the guest's lookup (the controller stats what its PATH makes of the name there),
  // so that one that is nowhere is ENOENT, as node's spawn has it, not what the guest says of it (the shell of
  // `sh -c` is there: its own 127).
  // Its spawn's error (libuv's, negative), or 0: in a pod without a guest a child only the guest would run fails to
  // spawn with ENOENT, the parent going on (a node that needs regular node too: an option, WEBPOD_NODE=guest; node's
  // spawn throws other errors where ENOENT is its error event).
  const nowhere = (o, r) => {
    // (a confined process's: the program's file needs its execute right, landlock.js)
    // (and a landlock-run's command, its own layer's checked by the route: landlockExec)
    if (host.vfs.landlock) {
      const cwd = absDir(o.cwd ?? host.cwd), p = which(o.file, o.env ?? host.env, cwd, vfsRouteFs(host.vfs));
      for (const x of [p, r.landlockExec]) if (x && !host.vfs.landlock.executable(x)) { host.trace("spawn-eacces", x); return -13; } // UV_EACCES
    }
    if (noGuest && r.kind === "guest") {
      if (probedOnly(o.file, r.reason)) { host.trace("spawn-enoent", o.file + " (probed only)"); return -2; } // UV_ENOENT
      hostPost({ type: "needs-guest", argv: o.args?.length ? [...o.args] : [o.file], reason: r.reason ?? "" });
      host.trace("spawn-enoent", o.file + " (no guest: " + r.reason + ")");
      return -2; // UV_ENOENT
    }
    if (r.kind !== "guest" || r.reason !== "not found on the host") return 0;
    const cwd = absDir(o.cwd ?? host.cwd), at = (p) => absDir(p.startsWith("/") ? p : cwd + "/" + p);
    const dirs = o.file.includes("/") ? [null] : (o.env?.PATH ?? "/bin:/usr/bin").split(":");
    const candidates = dirs.map((d) => (d === null ? at(o.file) : at(d || ".") + "/" + o.file));
    if (ctlCall({ type: "guest-which", candidates }).found) return 0;
    host.trace("spawn-enoent", o.file);
    return -2;
  };
  // A child's stdio of one of this process's files: what the child writes there this
  // process writes into the file at its offset, through a dup of the fd (the child's, as natively: this process may close
  // its own meanwhile); its stdin is the file from the offset on, fed to its pipe (feed), the offset where the feed got
  // to once it ends. A detached node child opens the files again itself (it goes on once this process is gone): at the
  // offset, O_APPEND as the fd is, one open file for the same fd at two of its fds (files: start's, of: that other fd);
  // what this process writes there is a fallback's note. A detached guest or wasm child with them is unsupported here
  // (the process runs in the guest, as before). null: no files; else their dups, the feed, a detached child's files.
  const FEED_CHUNK = 1 << 16;
  const fileStdio = (o, r) => {
    // (and an inherit of this process's own fd 0 to 2 that is a file: a detached child's)
    const direct = !!o.detached && r.kind === "node";
    const given = [0, 1, 2].filter((k) => o.stdio[k] && typeof o.stdio[k] === "object" && host.fdKind(o.stdio[k].fd) === "file");
    const at = [0, 1, 2].filter((k) => given.includes(k) || (o.stdio[k] === "inherit" && fileFds.has(k)));
    if (!at.length) return null;
    if (given.length && o.detached && !direct && r.kind !== "answer") throw unsupported("a detached child's stdio of a file (spawn's stdio) where it runs " + (r.kind === "guest" ? "in the guest (" + (r.reason ?? r.argv[0]) + ")" : "as wasm"));
    const held = { dups: [], feed: null, files: direct ? [] : null }, from = new Map();
    for (const k of at) {
      const fd = given.includes(k) ? o.stdio[k].fd : k;
      // (one open file at two fds, the same fd's or a dup's: one in the child too)
      const same = host.vfs.fds.get(fd);
      if (direct && from.has(same)) held.files.push({ fd: k, of: from.get(same) });
      else if (direct) {
        const again = host.vfs.reopen(fd), pos = host.vfs.tell(fd);
        if (!again || pos === null) throw unsupported("a detached child's stdio of a file that cannot be opened again");
        held.files.push({ fd: k, path: again.path, flags: again.flags, pos });
        from.set(same, k);
      }
      const dup = host.vfs.dup(fd);
      held.dups.push(dup);
      if (k > 0) o.stdio[k] = { fd: dup };
      else {
        held.feed = { fd: dup, start: host.vfs.tell(dup) ?? 0, at: null };
        o.stdio[0] = direct ? "ignore" : "pipe";
      }
    }
    return held;
  };
  // Once the child is done: the feed's offset, the dups closed.
  const dropFiles = (held) => {
    if (!held) return;
    if (held.feed && held.feed.at !== null) { try { host.vfs.seek(held.feed.fd, held.feed.at); } catch {} }
    for (const d of held.dups) { try { host.vfs.close(d); } catch {} }
  };
  host.spawn = (o, ev) => {
    drainAll(); // what this process wrote is on the server before a child (another session) looks
    // o.pty ({ cols, rows }: node-pty's substitute, impl-node-pty.js): the program on a terminal of the guest's, which
    // says itself what it makes of the name; in a host-only pod on a host terminal, the controller's.
    if (o.pty) o.cwd = absDir(o.cwd ?? host.cwd);
    const r = o.pty ? { kind: "guest", argv: [o.file, ...o.args], reason: "a terminal (node-pty)" } : routeOf(o);
    host.trace("spawn", r.kind + " " + r.argv.join(" ") + (r.reason ? " (" + r.reason + ")" : ""));
    if (r.kind === "answer") return answered(o, r, ev);
    const missing = o.pty ? 0 : nowhere(o, r);
    if (missing) return { error: missing };
    let guest = r.kind === "guest";
    const ipcFd = o.stdio.indexOf("ipc");
    // The guest's processes have no channel to a host one: the whole tree goes to the guest instead (fallback; no
    // side effect of the child's yet).
    if (ipcFd >= 0 && guest) throw unsupported("an IPC channel (fork, stdio 'ipc') to a child that runs in the guest (" + (r.reason ?? r.argv[0]) + ")");
    // Nor fds above 2 (the agent's spawn has stdin, stdout and stderr): the same.
    if (guest && o.stdio.some((x, i) => i > 2 && x !== "ignore" && x !== "ipc" && x != null)) throw unsupported("stdio fds 3 and up (spawn's stdio) to a child that runs in the guest (" + (r.reason ?? r.argv[0]) + ")");
    const extra = guest ? [] : extraFds(o);
    const held = fileStdio(o, r);
    host.effects = true;
    const pid = newPid();
    let chan = new HostMessageChannel();
    // (a child on this process's terminal: its resizes)
    if (ttyOf(o, r)) ttyKids.set(pid, () => chan.port1);
    const sab = guest ? null : stdinOf(o), stdin = sab && o.stdio[0] === "pipe" ? new PipeWriter(sab) : null;
    const ipc = ipcFd >= 0 ? ipcChannel((m, t) => chan.port1.postMessage(m, t)) : null;
    // This process's writes to the child's pipes at fds 3 and up, in order per fd; which of them ended.
    const fdWriters = new Map(extra.filter((x) => x.from === undefined).map((x) => [x.fd, { w: new PipeWriter(x.sab), chain: Promise.resolve() }]));
    const ended = new Set();
    const endOf = (fd) => { if (!ended.has(fd)) { ended.add(fd); ev.onend(fd); } };
    let exited = false, killed = null, writes = Promise.resolve(), wroteStdin = false, endedStdin = false, handled = [], word = null;
    // A guest child's stdin writes the controller has not written yet.
    let stdinAcks = false;
    const stdinWaits = [];
    const finish = (code, signal) => {
      if (exited) return;
      exited = true;
      for (const r of stdinWaits.splice(0)) r();
      // (a host child's offset where it stopped reading: what it left in its pipe is not read; a guest child's, the feed's)
      if (held?.feed && held.feed.at !== null && !guest && stdin) held.feed.at -= stdin.cap - stdin.free();
      dropFiles(held);
      children.delete(pid);
      childEnds.delete(pid);
      childStops.delete(pid);
      ttyKids.delete(pid);
      o.stdio.forEach((x, fd) => { if (fd > 0 && x === "pipe") endOf(fd); });
      // The channel closes with the process, after everything it sent (the same port).
      if (ipc) { ipc.receive({ type: "ipc-end" }); ipc.end(); }
      ev.onexit(code, signal);
      chan.port1.close();
      hostPost({ type: "reap", pid });
    };
    // Output after the end (a killed child's, still on the way: Firefox delivers what was queued on the closed port) is
    // no data of the stream any more.
    // What this process took of the child's out messages: a node child's outCredit, a guest child's out-ack (the
    // controller sends it OUT_WINDOW ahead): when its stream gave them to the program (ev.ondata's took: a paused one
    // does not), when they went on to this process's own output, at once when they go nowhere.
    let credit = guest ? null : new SharedArrayBuffer(8);
    const took = (n) => {
      if (!n) return;
      if (guest) { chan.port1.postMessage({ type: "out-ack", bytes: n }); return; }
      const i = new Int32Array(credit);
      Atomics.add(i, 0, n);
      Atomics.notify(i, 0);
    };
    const out = (fd, data) => {
      if (exited) return took(data.length);
      const x = o.stdio[fd];
      if (x === "pipe") { if (!ended.has(fd)) ev.ondata(fd, data, took); else took(data.length); }
      else if (x === "inherit") { host.write(fd, data); took(data.length); }
      else if (x && typeof x === "object") { host.writeFd(x.fd, data); took(data.length); }
      else took(data.length);
    };
    // fd 0's writes (the program's, a file's feed) and its end.
    const toStdin = (copy) => {
      if (guest) {
        chan.port1.postMessage({ type: "stdin", data: copy, ...(stdinAcks ? { ack: true } : {}) }, [copy.buffer]);
        return stdinAcks ? new Promise((r) => stdinWaits.push(r)) : null;
      }
      return stdin ? (writes = writes.then(() => stdin.write(copy))) : null;
    };
    const endStdin = () => {
      endedStdin = true;
      if (guest) chan.port1.postMessage({ type: "stdin-end" }); else if (stdin) writes = writes.then(() => stdin.close());
    };
    // A file's feed (fileStdio's): from its offset on, a chunk at a time, each once there is room for it in a host
    // child's pipe (one that no longer reads holds no write of this process's), once the controller took the last for a
    // guest child (its acks; else on a later turn); a rerun's from the offset again (feeds: the current one).
    let feeds = 0;
    const feed = () => {
      const f = held.feed, n = ++feeds;
      f.at = f.start;
      (async () => {
        for (;;) {
          while (!guest && stdin && stdin.free() < FEED_CHUNK && !exited && n === feeds) await new Promise((r) => hostSetTimeout(r, 10));
          if (exited || n !== feeds) return;
          const b = new Uint8Array(FEED_CHUNK);
          let k = 0;
          // (a FIFO's: its bytes once there, this process's other work going on meanwhile)
          const ready = host.vfs.whenReadable(f.fd);
          if (ready) await ready;
          if (exited || n !== feeds) return;
          try { k = host.vfs.read(f.fd, b, 0, b.length, f.at); } catch {}
          if (!k) break;
          f.at += k;
          await (toStdin(b.slice(0, k)) ?? new Promise((r) => hostSetTimeout(r, 0)));
        }
        if (n === feeds && !exited) { endStdin(); try { host.vfs.seek(f.fd, f.at); } catch {} }
      })();
    };
    const listen = () => {
      chan.port1.onmessage = ({ data: x }) => {
        if (x.type === "out") out(x.fd, x.data);
        else if (x.type === "fd-end") { if (o.stdio[x.fd] === "pipe" && x.fd > 2) endOf(x.fd); }
        else if (x.type === "fd-closed") { if (o.stdio[x.fd] === "pipe" && x.fd > 2) ev.onclosed?.(x.fd); }
        else if (x.type === "exit") finish(x.code ?? null, x.signal ?? null);
        else if ((x.type === "ipc" || x.type === "ipc-end") && ipc) ipc.receive(x);
        else if (x.type === "fallback") fellBack(x);
        else if (x.type === "signals") { handled = x.signals; if (x.word) word = new Int32Array(x.word); }
        // A guest child's controller says it acknowledges stdin (acks), then each write marked so (stdin-ack).
        else if (x.type === "acks") stdinAcks = true;
        else if (x.type === "stdin-ack") stdinWaits.shift()?.();
        // (the stdin it inherited, read on demand: asked for of this process's owner)
        else if (x.type === "stdin-want") wantStdin(x.bytes);
        // Its terminal's raw mode, this process's terminal's: asked of this process's owner
        else if (x.type === "tty") host.setRawMode(x.fd, x.raw);
      };
    };
    // A host child that falls back: its Worker goes; with nothing visible done yet it runs again
    // from the start in the guest, under the same pid and stdio, unless it has an IPC channel (the guest's processes
    // have none to a host one) or this process already wrote its stdin; otherwise it ends with 70, as the SDK's do.
    // One that ended meanwhile is done; one this process killed meanwhile ends with that signal, not again in the guest.
    // A child that read an inherited stdin (stdio[0] "inherit": this process's) before it fell back is not told apart:
    // its rerun does not get what it read.
    const fellBack = (x) => {
      if (exited) return;
      hostPost({ type: "reap", pid });
      host.trace("child-fallback", pid + " " + x.reason + (x.rerun ? " (rerun)" : ""));
      if (killed) return finish(null, killed);
      if (x.rerun && !ipc && !wroteStdin && !extra.length) {
        guest = true;
        chan.port1.close();
        chan = new HostMessageChannel();
        listen();
        credit = null;
        // (a detached one's files: this process writes them now, feeds its stdin)
        if (held?.feed) o.stdio[0] = "pipe";
        hostPost({ type: "spawn", ...spec(o, { kind: "guest", argv: o.args, reason: x.reason }, pid), outAcks: true, port: chan.port2 }, [chan.port2]);
        if (held?.feed) { endedStdin = false; feed(); }
        else if (endedStdin) chan.port1.postMessage({ type: "stdin-end" });
        return;
      }
      out(2, te.encode("webpod: " + x.reason + "; this program needs regular node (WEBPOD_NODE=guest)\n"));
      finish(70, null);
    };
    listen();
    hostPost({ type: "spawn", ...spec(o, r, pid), ...(ipc ? { ipc: ipcFd } : {}), ...(extra.length ? { fds: extra.map(({ fd, sab }) => ({ fd, sab })) } : {}), ...(held?.files ? { files: held.files } : {}), ...(credit ? { outCredit: credit } : { outAcks: true }), stdin: sab, port: chan.port2 }, [chan.port2]);
    if (held?.feed && !held.files) feed();
    // A host child with a handler for the signal (its "signals") takes it there (watch mode's SIGTERM, a server's
    // graceful stop); otherwise the controller ends its Worker: the signal's default action.
    const kill = (sig) => {
      const signum = typeof sig === "string" ? SIGNALS[sig] : sig;
      // (a stop or a continuation: the controller's, which tells this process; the child goes on)
      if (!guest && signum >= 18 && signum <= 22) return void hostPost({ type: "kill", pid, signal: sigName(sig) });
      if (!guest && handled.includes(signum)) { if (word) markSignal(word, signum); return void chan.port1.postMessage({ type: "signal", signal: signum }); }
      // (node ignores SIGPIPE: a node child without a handler for it goes on)
      if (!guest && r.kind === "node" && signum === SIGNALS.SIGPIPE) return;
      killed ??= sigName(sig);
      if (guest) chan.port1.postMessage({ type: "kill", signal: sigName(sig) });
      else { hostPost({ type: "kill", pid, signal: sigName(sig) }); stoppedThen(() => finish(null, sigName(sig))); }
    };
    // A killed wasm child's end once nothing of it runs any more (its Workers hold its lock while they run it:
    // proc-lock.js), else on a turn of its own; another process's kill of it (child-exit) as well.
    const stoppedThen = (end) => (r.kind === "wasi" ? procStopped(procLock(host.session, pid)).then(end) : hostSetTimeout(end, 0));
    children.set(pid, kill);
    childStops.set(pid, (signal) => { if (!exited) (signal ? ev.onstop : ev.oncont)?.(signal); });
    childEnds.set(pid, (code, signal) => (r.kind === "wasi" ? stoppedThen(() => finish(code, signal)) : finish(code, signal)));
    return {
      pid,
      // A write to the child's stdin or a pipe at fd 3 and up: the promise of its end in the pipe (the program's stream
      // waits for it:, a child that does not read held everything written to it), none when it is posted.
      write: (fd, b) => {
        wroteStdin = true;
        const copy = copyBytes(b);
        if (fd > 2) { const p = fdWriters.get(fd); if (p) return (p.chain = p.chain.then(() => p.w.write(copy))); return null; }
        return toStdin(copy);
      },
      end: (fd = 0) => {
        if (fd > 2) { const p = fdWriters.get(fd); if (p) p.chain = p.chain.then(() => p.w.close()); return; }
        endStdin();
      },
      // This process closed its end of the child's pipe at fd 3 and up: the child's writes there fail with EPIPE.
      closed: (fd) => { if (fd > 2 && fdWriters.has(fd)) chan.port1.postMessage({ type: "fd-closed", fd }); },
      // (a terminal's, o.pty: its size)
      resize: (cols, rows) => { if (o.pty && !exited) chan.port1.postMessage({ type: "resize", cols, rows }); },
      kill,
      ...(ipc ? { ipc } : {}),
    };
  };
  /** pid -> kill of this process's running children (process.kill of their pid); their ends, when another's kill; their stops and continuations. */
  const children = new Map(), childEnds = new Map(), childStops = new Map();
  // The children on this process's terminal (ttyOf): pid -> their port, which a resize goes to.
  const ttyKids = new Map();
  // A child the route answers itself (kind "answer": its stdout, exit 0), on later turns as a child's events come.
  const answered = (o, r, ev) => {
    const held = fileStdio(o, r);
    host.effects = true;
    const pid = newPid(), outs = [null, te.encode(r.stdout ?? ""), te.encode(r.stderr ?? "")];
    hostSetTimeout(() => {
      for (const fd of [1, 2]) {
        const out = outs[fd];
        if (out.length && o.stdio[fd] === "pipe") ev.ondata(fd, out); else if (out.length && o.stdio[fd] === "inherit") host.write(fd, out); else if (out.length && o.stdio[fd]?.fd) host.writeFd(o.stdio[fd].fd, out);
      }
      dropFiles(held);
      o.stdio.forEach((x, fd) => { if (fd > 0 && x === "pipe") ev.onend(fd); });
      ev.onexit(r.code ?? 0, null);
    }, 0);
    return { pid, write: () => {}, end: () => {}, kill: () => {} };
  };
  host.spawnSync = (o) => {
    host.effects = true;
    drainAll();
    const r = routeOf(o);
    host.trace("spawnSync", r.kind + " " + r.argv.join(" ") + (r.reason ? " (" + r.reason + ")" : ""));
    const missing = nowhere(o, r);
    if (missing) return { pid: 0, status: null, signal: null, output: null, error: missing };
    if (r.kind === "answer") {
      const out = te.encode(r.stdout ?? ""), err = te.encode(r.stderr ?? "");
      if (o.stdio[1] === "inherit" || o.stdio[1]?.fd) host.writeFd(o.stdio[1]?.fd ?? 1, out);
      if (err.length && (o.stdio[2] === "inherit" || o.stdio[2]?.fd)) host.writeFd(o.stdio[2]?.fd ?? 2, err);
      return { pid: newPid(), status: r.code ?? 0, signal: null, output: [null, o.stdio[1] === "pipe" ? out : null, o.stdio[2] === "pipe" ? err : null], error: undefined };
    }
    // stdin one of this process's files, its own fd 0 that is one too: the file from its offset on as the input
    // (spawnSync's own input is not used then, as node's), the offset then where the child stopped reading (a host
    // child's: what it left in its pipe, the controller's stdinLeft; else the file's end).
    if (o.stdio[0] === "inherit" && fileFds.has(0)) o.stdio[0] = { fd: 0 };
    let fileIn = null;
    if (o.stdio[0]?.fd !== undefined) {
      const fd = o.stdio[0].fd, start = host.vfs.tell(fd) ?? 0, parts = [];
      for (let at = start; ;) {
        const b = new Uint8Array(FEED_CHUNK);
        let n = 0;
        try { n = host.vfs.read(fd, b, 0, b.length, at); } catch {}
        if (!n) break;
        parts.push(b.subarray(0, n));
        at += n;
      }
      const all = new Uint8Array(parts.reduce((t, x) => t + x.length, 0));
      let at = 0;
      for (const x of parts) { all.set(x, at); at += x.length; }
      fileIn = { fd, end: start + all.length };
      o.input = all;
      o.stdio[0] = "pipe";
    }
    const pid = newPid(), ctl = new Int32Array(m.ctl, 0, 2);
    Atomics.store(ctl, 0, 0);
    const input = o.input ? new Uint8Array(o.input.buffer ?? o.input, o.input.byteOffset ?? 0, o.input.byteLength ?? o.input.length).slice() : null;
    hostPost({ type: "spawnSync", ...spec(o, r, pid), guestArgv: o.args, stdin: o.stdio[0] === "inherit" ? host.stdin ?? null : null, input, timeout: o.timeout, maxBuffer: o.maxBuffer, killSignal: o.killSignal === undefined ? undefined : sigName(o.killSignal) });
    for (let n = 0; Atomics.load(ctl, 0) === 0; n++) if (waitGC(ctl, 0, 0, 5000) === "timed-out") diag("waiting in spawnSync " + pid + " " + (n + 1) * 5 + " s");
    // [u32 json length][json { pid, status, signal, error, segs: [[kind, length]] }][segments]; kind 1/2 the
    // pipes, -1/-2 output to inherit (written here, in order, now that this process runs again).
    const dv = new DataView(m.ctl), u8 = new Uint8Array(m.ctl, 8);
    const jl = dv.getUint32(8, true), res = JSON.parse(td.decode(u8.slice(4, 4 + jl)));
    const output = [null, o.stdio[1] === "pipe" ? [] : null, o.stdio[2] === "pipe" ? [] : null];
    let off = 4 + jl;
    for (const [k, n] of res.segs) { const b = u8.slice(off, off + n); off += n; if (k > 0) output[k].push(b); else host.writeFd(-k, b); }
    if (fileIn) { try { host.vfs.seek(fileIn.fd, fileIn.end - (res.stdinLeft ?? 0)); } catch {} }
    const cat = (l) => { if (!l) return null; const b = new Uint8Array(l.reduce((t, x) => t + x.length, 0)); let p = 0; for (const x of l) { b.set(x, p); p += x.length; } return b; };
    return { pid: res.pid, status: res.status, signal: res.signal, output: output.map(cat), error: res.error };
  };

  // ---- wasm substitutes (substitutes.js): <pkg>@<version> unpacked in the workspace's cache, fetched from the
  // registry on first use by a host node child (FETCH; its sockets follow the guest's egress rules). ----
  const packages = new Map();
  const isFile = (p) => { try { return !host.vfs.stat(p, true).isDir; } catch { return false; } };
  // A package the registry had not got (its .none) is asked for again after a day: ours, @webpodjs/typescript-wasip1,
  // is published after TypeScript's release, and a project that ran its tsc in between would stay in the guest.
  const NONE_FOR = 24 * 3600 * 1000;
  const noneYet = (p) => { try { const st = host.vfs.stat(p, true); return !st.isDir && Date.now() - st.mtimeMs < NONE_FOR; } catch { return false; } };
  // pins: FETCH's (each package of the install, version and sha512).
  host.wasmPackage = (pkg, version, pins) => {
    const key = pkg + "@" + version, dir = CACHE + "/" + key;
    if (packages.has(key)) return packages.get(key);
    let got;
    if (isFile(dir + "/package.json")) got = { dir };
    else if (noneYet(dir + ".none")) got = { reason: key + " is not in the registry" };
    else if (!host.net) got = { reason: key + " is not in " + CACHE + " and this process has no network to fetch it" };
    else {
      const registry = host.env.npm_config_registry || host.env.NPM_CONFIG_REGISTRY || "https://registry.npmjs.org";
      // The fetch is not a side effect of the program's (its output is piped, it writes only the cache): an addon
      // that then cannot load still falls back from the start.
      const effects = host.effects;
      const r = host.spawnSync({ file: host.execPath, args: [host.execPath, "-e", FETCH, pkg, version, CACHE, registry, ...(pins ? ["", JSON.stringify(pins)] : [])], env: host.env, cwd: host.cwd, stdio: ["ignore", "pipe", "pipe"] });
      host.effects = effects;
      got = r.status === 0 && isFile(dir + "/package.json") ? { dir }
        : r.status === 2 ? { reason: key + " is not in the registry" }
        : { reason: "fetching " + key + " failed: " + (r.output?.[2] ? td.decode(r.output[2]).trim() : "exit " + r.status + (r.error ? " (" + r.error + ")" : "")) };
    }
    host.trace("wasm-package", key + " " + (got.dir ?? got.reason));
    packages.set(key, got);
    return got;
  };
  // ---- a tool package the pod registered, installed for a confined process (src/tools/run.cjs: the launcher of a
  // package not downloaded yet, or one to download again). The tools stand in for the image's programs, which a
  // sandbox only reads: their download is the pod's, not a write of the process's, so it is not under its layers.
  // This Worker only asks (spawnSync's installTool: the package, and the home the launcher has): the controller starts,
  // on the pod's account, a process of its own that runs podInstall below with the pod's wpm and tool home and the
  // layers its table has for this one, whatever else the request says (a home that is not the pod's: NOT_POD). Without
  // layers: null (the launcher installs it itself, as before), and null where podInstall would not (NOT_POD).
  // -> { status, stderr } | null
  const POD_ENV = /^(?:npm_config_registry|NPM_CONFIG_REGISTRY|https?_proxy|HTTPS?_PROXY|no_proxy|NO_PROXY)$/;
  host.installTool = (home, key) => {
    if (!host.vfs.landlock?.layers?.length || typeof key !== "string") return null;
    const env = { ...Object.fromEntries(Object.entries(host.env).filter(([k]) => POD_ENV.test(k))), PATH: host.env.PATH ?? "/usr/local/bin:/usr/bin:/bin" };
    const effects = host.effects;
    const r = host.spawnSync({ file: host.execPath, args: [host.execPath], env, cwd: "/", stdio: ["ignore", "ignore", "pipe"], installTool: { home: absDir(String(home)), key } });
    host.effects = effects;
    host.trace("install-tool", key + " " + (r.status ?? r.error));
    if (r.status === NOT_POD) return null;
    return { status: r.status ?? null, stderr: r.output?.[2] ? td.decode(r.output[2]) : r.error ? String(r.error) : "" };
  };
  // The controller's process for an installTool (argv: the requester's layers as JSON, the pod's wpm's directory, its
  // tool home, the package): wpm install or repair of a package of home's state.json where those layers cannot change it, by wpm's
  // own files where they cannot change them either, its integrity the state's; else NOT_POD. Its exit code. (Anyone
  // may call it: a confined caller's wpm is its child, under its layers.)
  host.podInstall = (argv) => {
    let layers;
    try { layers = JSON.parse(String(argv[0])); } catch {}
    if (!Array.isArray(layers) || !layers.length) return NOT_POD;
    const fsr = vfsRouteFs(host.vfs);
    const files = ["bin/wpm.cjs", "lib/resolve.cjs", "lib/npm.cjs"].map((f) => fsr.realpath(absDir(String(argv[1]) + "/" + f)));
    const state = fsr.realpath(absDir(String(argv[2]) + "/state.json")), key = String(argv[3]);
    if (!state || files.some((f) => !f || fsr.size(f) === null) || [...files, state].some((f) => changeable(layers, f))) return NOT_POD;
    let entry;
    try { entry = JSON.parse(fsr.text(state) ?? "null")?.packages?.[key]; } catch {}
    if (!entry || typeof entry !== "object") return NOT_POD;
    const args = entry.lazy ? ["install", "--quiet", "--integrity", String(entry.lazy), key] : ["repair", "--quiet", key];
    const r = host.spawnSync({ file: host.execPath, args: [host.execPath, files[0], ...args], env: { ...host.env, WPM_HOME: state.slice(0, state.lastIndexOf("/")) }, cwd: "/", stdio: ["ignore", "ignore", "inherit"] });
    return r.status ?? 1;
  };
  // Compiled wasm Modules shared by the page's processes: the controller hands over the ones it has (boot's
  // wasmModules) and keeps the ones a process compiles ({ type: "wasm-module" }).
  const modules = new Map(Object.entries(m.wasmModules ?? {}));
  for (const [key, mod] of modules) labelModule(mod, key);
  host.wasmModule = (key, compile) => {
    let mod = modules.get(key);
    diag("wasm module " + key + (mod ? ", shared" : ""));
    if (!mod && compile) {
      mod = compile();
      labelModule(mod, key);
      modules.set(key, mod);
      hostPost({ type: "wasm-module", key, module: mod });
    }
    return mod;
  };
  // What wpm's runner (src/tools/run.cjs) finds in a host process: the host's means for a tool's wasm (what it
  // cannot give, the tool's manifest sends to the guest), the page's shared Modules, and reserve(mb, what): the
  // memory a tool's manifest declares, blocking until the controller grants it ({ granted, over? }) or says why
  // not ({ error }); none when the controller does not answer reserves (an older SDK's). lockOwner(): this process (its
  // thread) as host-lock.js names a lock's owner, "<pid>.<tid>.<session>", a WASI program's WEBPOD_LOCK_OWNER:
  // for a tool's node program's lock files, whose owner another process tells gone by its session (the pids count
  // from 32768 again after a reload) or by kill(pid, 0).
  Object.defineProperty(globalThis, Symbol.for("webpod.host"), {
    // stdin: the host's WASI reads the process's. jspi: this Worker's engine has JavaScript Promise Integration
    //, the browser's. webkit: the browser is WebKit, whose storage quota is the
    // tight one (npm's patched cache keeps its packuments gzipped there, scripts/npm-patches.mjs).
    value: Object.freeze({
      caps: Object.freeze({ stdin: true, net: true, spawn: true, threads: true, wasixLite: true, jspi: typeof WebAssembly.Suspending === "function" && typeof WebAssembly.promising === "function" }),
      webkit: isWebKit,
      wasmModule: (key, compile) => host.wasmModule(key, compile),
      lockOwner: () => host.pid + "." + (host.thread?.tid ?? 0) + "." + (host.session || "-"),
      // The process's signal word: an Int32Array(2) on shared memory, [0]
      // the last signal delivered to a handler of its own (the program clears it: Pyodide's interrupt buffer), [1] how
      // many were; from the call on, a read of stdin that waits ends with EINTR when one comes.
      useSignals: () => host.useSignals(),
      // tcsetpgrp of its host terminal (docs/design/host-terminal.md, 3.5: the host shell's jobs): that process group
      // of its session the foreground one, which the terminal's ^C, ^Z and resizes go to; 0 or none, its own group.
      tty: Object.freeze({ setForeground: (pgid) => hostPost({ type: "tty-fg", pgid: Number(pgid) | 0 }) }),
      // setpgid of the children fn() spawns (the host shell's jobs): in process group pgid of its session, 0 one of their
      // own. (node 24's lib hands ProcessWrap.spawn no options object, which webpod's own spawn option was on)
      inGroup: (pgid, fn) => { const was = host.spawnGroup; host.spawnGroup = Number(pgid) | 0; try { return fn(); } finally { host.spawnGroup = was; } },
      // sh -c's runner (host-sh.js): the source its route's node -e evaluates
      shell: SHELL_RUNNER,
      // the host shell (wsh.js) of a pod without a guest: the source its route's node -e evaluates
      wsh: WSH_SOURCE,
      // sync(2) and syncfs(2), which node has not (a shell's sync): every 9P mount's store made durable, or the one
      // path is on (MountVfs.sync, syncfs); blocking, an error thrown as fs's ({ code, errno }).
      sync: () => host.vfs.sync(),
      syncfs: (p) => host.vfs.syncfs(absDir(String(p))),
      // A tool package the pod registered, downloaded (or again) for this process on the pod's account when the process
      // is confined (wpm's runner, src/tools/run.cjs): { status, stderr }, or null (not that: the runner installs it).
      installTool: (home, key) => host.installTool(home, key),
      podInstall: (argv) => host.podInstall(argv),
      // FIFOs (fifo.js) for the host shell, whose jobs run in this process: mkfifo(3), an open whose wait for the other
      // end does not hold the thread (a promise of the fd), and promises of an end readable or writable (null: now).
      mkfifo: (p, mode) => host.vfs.mknod(absDir(String(p)), 0o010000 | (Number(mode) & 0o7777)),
      openAsync: (p, flags, mode) => host.vfs.openAsync(absDir(String(p)), flags, mode),
      whenReadable: (fd) => host.vfs.whenReadable(fd),
      whenWritable: (fd) => host.vfs.whenWritable(fd),
      ...(m.memory ? { reserve: (mb, what) => ctlCall({ type: "reserve", mb, what }) } : {}),
    }),
    configurable: true,
  });
  // A wasm build of host-exec's next to this Worker (the controller's HOST_ASSETS: sqlite3.wasm, brotli.wasm,
  // zstd.wasm), compiled once for the
  // page's processes; null without one (the build has no such file), and the binding that asked falls back. The page
  // fetches it: this Worker fetches nothing (connect-src 'none').
  host.codecWasm = (name) => {
    const key = "codec-" + name;
    const mod = host.wasmModule(key);
    if (mod) return mod;
    const r = ctlCall({ type: "asset", name: name + ".wasm" }, true);
    if (!r.bytes) diag("asset " + name + ".wasm: " + r.error);
    return r.bytes ? host.wasmModule(key, () => new WebAssembly.Module(r.bytes)) : null;
  };
  // A Web Worker running an ES module source (the wasm threads of napi-rs addons, impl-napi.js), and the blob: URL of
  // a module source it can import (the thread script's own imports, linked by impl-napi.js).
  // On WebKit its Atomics.wait is waitGC too (appended: the script's lines keep their numbers; it waits in handlers only).
  // Its wasm's waits too, in a module host.gcWaits rewrote (wasm-gc.js).
  const threadEnd = isWebKit ? "\nimport { atomicsWaitGC as __webpodWaitGC, letGCRun as __webpodLetGC } from " + JSON.stringify(new URL("./pipe.js", self.location.href).href) + "; import { patchWasmYield as __webpodWasmYield } from " + JSON.stringify(new URL("./wasm-gc.js", self.location.href).href) + "; Atomics.wait = __webpodWaitGC; __webpodWasmYield(__webpodLetGC);\n" : "";
  host.threadWorker = (source) => {
    const w = new HostWorker(createObjectURL(new HostBlob([source, threadEnd], { type: "text/javascript" })), { type: "module" });
    // (counted for the mem message until it is terminated)
    liveThreadWorkers.add(w);
    const end = w.terminate.bind(w);
    w.terminate = () => { liveThreadWorkers.delete(w); end(); };
    return w;
  };
  host.blobModule = (source) => createObjectURL(new HostBlob([source], { type: "text/javascript" }));
  // A substitute's wasm with its waits sliced, on WebKit (wasm-gc.js; null: as it is).
  host.gcWaits = isWebKit ? gcWaits : null;
  // The same on every engine (impl-napi.js: a napi-rs substitute's with threads), and what the process's wasi
  // sched_yield calls (impl-wasi.js; their thread spawns, napiRsThreads' serve).
  host.sliceWaits = gcWaits;
  // A napi-rs substitute's wasi-libc current directory, the process's (wasi-cwd.js; impl-napi.js loadNapiRs).
  host.wasiCwd = { candidates: wasiCwd.withCwdCandidates, set: wasiCwd.setCwd };
  host.wasmYields = new Set();
  // (the bindings' engine checks: a socket's data copied on WebKit only, impl-net.js)
  host.webkit = isWebKit;

  host.exit = (code) => {
    // (node's "Waiting for the debugger to disconnect...", while the inspector has sessions)
    try { host.inspectorAtExit?.(); } catch {}
    drainAll(); // posted writes and clunks answered before the process is gone
    if (host.env.WEBPOD_HOST_PROFILE) hostConsole.profileEnd(profileTitle());
    reportStats(code);
    host.net?.bye(); // its sockets' last data reaches the net Worker before it closes them
    host.unix.bye();
    host.udp.bye();
    // A thread's realm messages on its ports, which its parent waits for (impl-messaging.js).
    const fences = host.thread ? host.fences?.() : undefined;
    const held = host.thread ? host.heldPorts?.() : undefined;
    sink({ type: "exit", code, signal: null, ...(fences?.length ? { fences } : {}), ...(held?.length ? { held } : {}) });
    host.exitPosted = (host.exitPosted ?? 0) + 1;
  };
  // An uncaught HostUnsupported (boot.js fatal): the owner runs the program on regular node instead, from the start
  // when nothing visible happened yet (rerun), else it ends with 70.
  host.fallback = (reason) => {
    drainAll();
    sink({ type: "fallback", reason, rerun: !host.effects });
  };
  // A binding stub reached (I1, src/bindings.js) before any side effect: the process falls back now, whatever catches the
  // error it would throw, and this Worker's JS stops here (the owner reruns it in the guest and ends this Worker). Not
  // in a worker thread (the process cannot rerun without it) nor with an IPC channel (a forked child cannot rerun in the
  // guest): those throw, as after a side effect. WEBPOD_NODE_TRACE prints which stub, as the shim prints why.
  host.forceFallback = (what) => {
    if (host.effects || host.thread || host.ipc) return;
    host.trace("forced-fallback", what);
    // Not for the guest shim's processes: output would be a start (no rerun then, the shim's #fail); the guest's shim
    // prints the reason itself when it runs the guest's node.
    if (host.env.WEBPOD_NODE_TRACE && !stdinDemand) sink({ type: "out", fd: 2, data: te.encode("webpod: node runs in the guest: " + what + " is not supported in host mode\n") });
    host.fallback(what + " is not supported in host mode");
    for (const stop = new Int32Array(new SharedArrayBuffer(4)); ; ) waitGC(stop, 0, 0);
  };
  // Signals with a handler (signal_wrap): the owner delivers those, and takes the default action for the others.
  // (a child's go to its owner, and to the controller too: another process's kill of it then reaches its handler)
  // With them its signal word once it has one (useSignals): who delivers it such a signal writes the word first.
  let handledNow = [];
  host.onSignals = (signals) => {
    handledNow = signals;
    const msg = { type: "signals", signals, ...(sigWord ? { word: sigWord.buffer } : {}) };
    sink(msg);
    if (sink !== hostPost) hostPost(msg);
  };
  host.useSignals = () => {
    if (!sigWord) { sigWord = new Int32Array(new SharedArrayBuffer(8)); host.onSignals(handledNow); }
    return sigWord;
  };
  // process.kill: a child's pid is its kill (0: the check, alive until reaped); another pid goes to the controller,
  // which answers as kill(2) does, 0 or the errno (its table has the host processes and the guest children, the guest
  // any other pid below the host ones: kill(2) there with this process's uid). The process's own (or its group's) is
  // delivered to a handler, else takes the default action, as the kernel does: npm run re-raises its script's SIGINT
  // that way (exit 130 after ^C). Ending by a signal stops this Worker's JS here. marked: its deliverer wrote the signal
  // word already (an owner's signal).
  host.kill = (pid, signum, marked = false) => {
    if (pid !== host.pid && pid !== 0 && pid !== -host.pid) {
      if (children.has(pid)) {
        if (signum) children.get(pid)(signum);
        return 0;
      }
      // A signal host processes do not take (SIGWINCH, SIGCONT, ...) has no name here: only the guest's get it.
      const name = Object.keys(SIGNALS).find((k) => SIGNALS[k] === signum) ?? null;
      const r = ctlCall({ type: "kill-pid", pid, signal: name, signum });
      return r.errno ? -r.errno : 0;
    }
    if (!signum) return 0;
    // (SIGSTOP; SIGTSTP, SIGTTIN, SIGTTOU without a handler: the controller's stop, which holds this process here at
    // once, as the kernel stops it; readline's ^Z in raw mode)
    if (signum === 19 || (signum >= 20 && signum <= 22 && !booted.ctx.handles?.(signum))) {
      ctlCall({ type: "kill-pid", pid: host.pid, signal: sigName(signum), signum });
      waitStopped();
      return 0;
    }
    if (booted.ctx.deliverSignal?.(signum)) { if (sigWord && !marked) markSignal(sigWord, signum); return 0; }
    if (DEFAULT_IGNORED.has(signum) || (signum >= 18 && signum <= 22)) return 0;
    drainAll();
    host.net?.bye?.();
    host.unix.bye();
    host.udp.bye();
    sink({ type: "exit", code: null, signal: sigName(signum) });
    for (const stop = new Int32Array(new SharedArrayBuffer(4)); ; ) waitGC(stop, 0, 0);
  };

  const unsupported = (what) => {
    const e = new Error("webpod: " + what + " is not supported in host mode (WEBPOD_NODE=guest runs it on regular node)");
    e.code = "ERR_WEBPOD_HOST_UNSUPPORTED";
    return e;
  };
  // host-node.js's chunks (src/lazy.js), from the page as assets: host-node-<name>.js next to this Worker, as
  // host-node.js. Without one (a deployment that left it out, a failed request) the process falls back (before any
  // effect) or the call that needed it throws, naming the file and its URL.
  HostNode.setChunkHost((name) => {
    const file = "host-node-" + name + ".js", url = new URL("./" + file, self.location.href).href;
    const r = ctlCall({ type: "asset", name: file }, true);
    if (r.bytes) return { text: td.decode(r.bytes), url };
    const why = r.error ?? "no answer";
    const what = "host mode's " + file + " (" + (why.includes(url) ? why : url + ": " + why) + ")";
    host.forceFallback(what);
    const e = new Error("webpod: " + what + " could not be loaded; WEBPOD_NODE=guest runs this on regular node");
    e.code = "ERR_WEBPOD_HOST_UNSUPPORTED";
    throw e;
  });
  // node-lib.json's chunks, as a process first compiles one of their modules: the controller's copy, else asked for on
  // ctl (lib-chunk), which it fetches next to node-lib.json. Without it the process falls back as for host-node.js's.
  libChunk = (file) => {
    let s = libChunks.get(file);
    if (s) return s;
    let buf = givenChunks[file];
    if (!buf) {
      const r = ctlCall({ type: "lib-chunk", name: file }, true);
      if (!r.bytes) {
        const what = "host mode's " + file + " (" + (r.error ?? "no answer") + ")";
        host.forceFallback(what);
        const e = new Error("webpod: " + what + " could not be loaded; WEBPOD_NODE=guest runs this on regular node");
        e.code = "ERR_WEBPOD_HOST_UNSUPPORTED";
        throw e;
      }
      buf = r.bytes.buffer;
    }
    s = isIndexed(buf) ? indexedSources(buf, chunk) : parsedSources(td.decode(new Uint8Array(buf).slice()), chunk);
    libChunks.set(file, s);
    return s;
  };
  const sources = await libSources;
  mark("bootNode");
  const booted = HostNode.bootNode({
    sources, processInfo: NodeRef.process, env: host.env, thread: !!host.thread,
    makeBindings: (ctx) => { ctx.host = host; host.ctx = ctx; ctx.trace = (k, w) => host.trace(k, w); ctx.unsupported = unsupported; return HostNode.makeBindingsFactory(NodeRef, HostNode.impls)(ctx); },
  });
  mark("booted");
  host.mark = mark;
  return (s) => {
    mark("start");
    // The Modules compiled since this Worker booted (a Worker of the pool booted ahead of them).
    for (const [key, mod] of Object.entries(s.wasmModules ?? {})) if (!modules.has(key)) { labelModule(mod, key); modules.set(key, mod); }
    // (and node-lib.json's chunks the controller fetched since)
    Object.assign(givenChunks, s.libChunks);
    Object.assign(host, { argv: s.argv, env: s.env ?? {}, cwd: s.cwd ?? "/", pid: s.pid, ppid: s.ppid ?? 0, stdin: s.stdin ?? null, guestPatterns: s.guest ?? [] });
    // Files of the guest's root as the controller has them now (rootFiles), over the read-only tree's (ro-tree.js).
    // Trees added since this Worker booted (a pool's), then the guest's root files over them all.
    for (const t of Array.isArray(s.trees) ? s.trees : []) root.addTree(t);
    if (Array.isArray(s.rootFiles)) root.add(s.rootFiles);
    memWho = { ...memWho, pid: s.pid, ppid: s.ppid ?? 0, argv: s.argv };
    host.procStart = { argv: [...(s.argv ?? [])], env: { ...(s.env ?? {}) }, at: Date.now() };
    if (m.proc && !host.thread) hostPost({ type: "proc-info", argv: host.procStart.argv, env: host.procStart.env, cwd: host.cwd, start: host.procStart.at });
    stats.t0 = performance.now();
    if (host.env.WEBPOD_HOST_STATS) for (const x of host.vfs.mounts) x.prof?.start();
    if (host.env.WEBPOD_HOST_PROFILE) hostConsole.profile(profileTitle());
    if (host.env.WEBPOD_HOST_DIAG) installDiag();
    if (Array.isArray(s.tty)) host.tty = [0, 1, 2].map((i) => !!s.tty[i]);
    if (s.size) host.winsize = { cols: s.size.cols | 0, rows: s.size.rows | 0 };
    stdinDemand = s.stdinDemand === true;
    stopWord = s.stopWord ? new Int32Array(s.stopWord) : null;
    control = (c) => {
      if (c.type === "signal") booted.ctx.deliverSignal?.(c.signal);
      else if (c.type === "child-exit") childEnds.get(c.pid)?.(null, c.signal);
      else if (c.type === "child-stop" || c.type === "child-cont") childStops.get(c.pid)?.(c.type === "child-stop" ? c.signal : null);
      else if (c.type === "out-closed") { if (c.fd === 1 || c.fd === 2) host.outClosed[c.fd] = true; }
      else if (c.type === "resize") {
        host.winsize = { cols: c.cols | 0, rows: c.rows | 0 };
        for (const port of ttyKids.values()) port().postMessage({ type: "resize", cols: c.cols, rows: c.rows });
        booted.ctx.deliverSignal?.(28); // SIGWINCH
      }
    };
    if (host.thread) {
      host.thread.envPort = s.thread?.envPort ?? null;
      host.thread.envBoxes = s.thread?.envBoxes ?? null;
      host.thread.initial = s.thread?.initial ?? [];
      host.thread.nodeOptions = s.thread?.nodeOptions;
      host.threadIds = s.thread?.threadIds ?? newThreadIds();
      host.bcPrefix = s.thread?.bcPrefix ?? "webpod-bc:" + crypto.randomUUID() + ":";
      if (s.thread?.shareEnv) { host.shareEnv = s.thread.shareEnv; host.env = sharedEnv(host.shareEnv); }
    } else {
      host.threadIds = newThreadIds();
      host.bcPrefix = "webpod-bc:" + crypto.randomUUID() + ":";
    }
    if (s.relay === true) host.relay = (tid, msg, transfer) => hostPost({ type: "relay", tid, msg, transfer }, transfer);
    if (s.uid !== undefined) host.uid = s.uid;
    if (s.gid !== undefined) host.gid = s.gid;
    if (s.umask !== undefined) host.umask = s.umask;
    // Variables a thread's parent added for its script (impl-worker.js, substitutes.js THREAD_ENV): readable, not listed.
    const added = host.thread && !host.shareEnv ? host.env.WEBPOD_THREAD_ENV : undefined;
    if (added !== undefined) {
      delete host.env.WEBPOD_THREAD_ENV;
      for (const name of added.split(",")) if (Object.hasOwn(host.env, name)) Object.defineProperty(host.env, name, { enumerable: false });
    }
    booted.ctx.process.env = host.env;
    if (s.port) sink = (msg, transfer) => s.port.postMessage(msg, transfer);
    // A detached child: its end goes to the controller too, which reaps it once its owner is gone (it is not ended
    // with its owner).
    if (s.port && s.detached) {
      const toOwner = sink;
      sink = (msg, transfer) => { toOwner(msg, transfer); if (msg.type === "exit" || msg.type === "fallback") hostPost({ type: "detached-exit" }); };
    }
    // Started with an IPC channel (fork): node's bootstrap opens it at NODE_CHANNEL_FD (pre_execution's _forkChild).
    // From its owner: the IPC channel's messages, and a signal it has a handler for (the owner's kill), taken as
    // kill(2) of itself.
    if (s.port) {
      const channel = Number.isInteger(s.ipc) ? ipcChannel((m, t) => s.port.postMessage(m, t)) : null;
      s.port.onmessage = ({ data: x }) => {
        if ((x?.type === "ipc" || x?.type === "ipc-end") && channel) channel.receive(x);
        else if (x?.type === "signal") host.kill(host.pid, x.signal, true);
        // The owner closed its end of a pipe at fd 3 and up: writes there fail with EPIPE (a socketpair's).
        else if (x?.type === "fd-closed") host.outClosed[x.fd] = true;
        // Its terminal resized (it is on its owner's): as the controller's resize.
        else if (x?.type === "resize") control?.(x);
      };
      if (channel) host.ipc = (fd) => (fd === s.ipc ? channel : null);
    }
    outCredit = s.outCredit ? new Int32Array(s.outCredit) : null;
    stdinPipe = host.stdin ? new PipeReader(host.stdin) : null;
    if (stdinPipe && host.env.WEBPOD_HOST_DIAG) stdinPipe.onLongWait = (s) => diag("waiting for stdin " + s + " s");
    for (const { fd, sab } of Array.isArray(s.fds) ? s.fds : []) {
      const p = new PipeReader(sab);
      p.sab = sab;
      fdPipes.set(fd, p);
      host.vfs.fds.set(fd, { v: stdio, inner: fd });
    }
    // A detached child's stdio of its parent's files: opened again here, at the parent's
    // offset (O_APPEND as its fd), before the program starts; one open file for the same fd of the parent's (of). Not a
    // side effect (a fallback runs it again in the guest). One that cannot be opened again stays the parent's (which
    // writes the file while it is there).
    for (const x of Array.isArray(s.files) ? s.files : []) {
      try {
        if (x.of !== undefined) { if (fileFds.has(x.of)) { host.vfs.dup(x.of, x.fd); fileFds.add(x.fd); } continue; }
        const v = open.call(host.vfs, x.path, x.flags, 0o666);
        if (!(x.flags & 0o2000)) host.vfs.seek(v, x.pos);
        host.vfs.dup(v, x.fd);
        host.vfs.close(v);
        fileFds.add(x.fd);
      } catch (e) { host.trace("stdio-file", x.fd + " " + x.path + ": " + (e?.code ?? e)); }
    }
    // The Worker's globals that are accessors on its prototypes become the global's own, as a global of its own would
    // be in node: a getter only (self, location, name, ...) an ordinary global the program may replace or delete
    // (vitest's jsdom environment assigns the window's self, location, ..., deletes them and puts the old ones back),
    // the others (scheduler, origin, onerror, ...) the same accessor on the global. An object made from the global's
    // prototype reads none of them (jest 30's environment global: their getters throw on another receiver).
    for (let p = Object.getPrototypeOf(globalThis); p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
      for (const [k, d] of Object.entries(Object.getOwnPropertyDescriptors(p))) {
        if (!d.get && !d.set) continue;
        const own = Object.prototype.hasOwnProperty.call(globalThis, k);
        let v;
        if (!own && !d.set) { try { v = Reflect.get(p, k, globalThis); } catch { continue; } }
        if (!Reflect.deleteProperty(p, k) || own) continue;
        Object.defineProperty(globalThis, k, d.set ? { get: d.get, set: d.set, enumerable: d.enumerable, configurable: true } : { value: v, writable: true, enumerable: d.enumerable, configurable: true });
      }
    }
    // A confined process (landlock-run's rules: its parent's and its spawn's, landlock.js): its file system for good, its
    // stdio and the files above opened already; under a partial ABI the launcher's line on stderr, once for each layer
    // its spawn added.
    if (Array.isArray(s.landlock) && s.landlock.length) {
      confine(host.vfs, s.landlock, s.pid);
      for (let i = 0; i < (s.landlockNotice | 0); i++) host.write(2, LANDLOCK_NOTICE);
    }
    // A program run as another package's script (substitutes.js SCRIPT: pnpm 12's wrapper as @pnpm/wasm), that
    // package fetched first if it has to be; without it, the program itself.
    const sub = !host.thread && scriptSubstitute(host.argv, host.cwd, vfsRouteFs(host.vfs), host.env);
    if (sub) {
      const got = host.wasmPackage(sub.pkg, sub.version);
      host.trace("script", host.argv[sub.index] + " -> " + (got.dir ? sub.pkg + "@" + sub.version + " " + (sub.bin ?? "(nothing)") : got.reason));
      if (got.dir) host.argv = sub.bin ? [...host.argv.slice(0, sub.index), got.dir + "/" + sub.bin, ...host.argv.slice(sub.index + 1)] : [host.argv[0], "-e", ""];
      // (process.env is host.env: what the substitute is not to see goes)
      if (got.dir) dropEnv(sub.dropEnv, host.env, true);
    }
    mark("node");
    // A thread: with its lock (host.terminateThread), not at all if its parent took it first (terminated before this).
    if (host.thread) host.holdThreadLock(host.thread.tid, () => booted.start());
    else booted.start();
  };
}
