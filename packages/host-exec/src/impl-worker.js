// internalBinding('worker') (node_worker.cc): worker_threads. A thread is a host node Worker of its own, started by
// the owner (the controller) with its own 9P sessions and host socket, booted as a thread (boot.js: node's switches
// for a thread, internal/main/worker_thread) and with the process's pid; its threadId comes from a counter the
// process's threads share (host.threadIds). Node's own JS does the rest over the environment port (impl-messaging.js:
// a node port on a realm MessagePort): LOAD_SCRIPT, the public port, stdio, errors.
//   parent -> owner: { type: "thread", tid, name, env, execArgv, envPort, envBoxes, initial, port } (ports transferred:
//                    initial.messages, what the parent sent on the environment port before the start, with
//                    initial.transfer), and
//                    { type: "thread-end", tid, terminated? } once it ended (its exit, terminate(): terminated, the
//                    parent's own end); after terminate() the parent waits until the thread's Worker stopped (its lock)
//   thread -> parent, on port: out { fd, data } (writes to fds 1 and 2), exit { code, fences? }; the owner's
//                    exit { code: 1, error: "ERR_WORKER_INIT_FAILED", reason } when the thread could not start
// SHARE_ENV: the threads and the parent share one environment (host.shareEnv, a SharedArrayBuffer store).
// A script of substitutes.js LIGHT_THREADS is a light thread instead (LightThread below): a module Web Worker of this
// process, no node lib in it. So is an emscripten pthread (EM_PTHREAD).
import { impls } from "./impls.js";
import { linkModule } from "./esm-link.js";
import { lightThread, threadEnv } from "./substitutes.js";

const EXIT_TERMINATED = 1;
// The realm's (node's bootstrap replaces navigator).
const FIREFOX = /\bFirefox\//.test(globalThis.navigator?.userAgent ?? "");
const FENCE_MS = 2000;
// emscripten's pthreads on worker_threads: its node build's own script started again, named em-pthread, with workerData
// "em-pthread" (@img/sharp-wasm32's libvips and emnapi threads, 4 to 7 a sharp process, each a host Worker of its own
// was about 55 MB). The glue there takes little of node's: worker_threads' parentPort and workerData, fs.writeSync (its
// errors to stderr), path.posix (its in-memory file system's setup), os.cpus().length, process' platform, argv and
// versions, fs' constants and crypto's random fill; what it calls there that reaches node's file system, environment or
// exit is proxied to its main thread. So such a thread is a light thread (LIGHT_BOOT's emRun): the script by the glue's
// own test of being one (sharp 0.33's to 0.35's).
const EM_PTHREAD = /\bENVIRONMENT_IS_PTHREAD=ENVIRONMENT_IS_WORKER&&worker_threads(?:\["workerData"\]|\.workerData)=="em-pthread"/;
// Its thread's hook of parentPort, one emscripten's (3.1's data=>onmessage({data:data}), later msg=>global.onmessage?.(...),
// msg=>globalThis.onmessage?.(...)), and the modules it may require (LIGHT_BOOT's emRun has those, but @emnapi/runtime:
// its main thread's). Another script is a thread of its own.
const EM_PORT = /\bparentPort\.on\("message",\(?(\w+)\)?=>(?:global(?:This)?\.)?onmessage\??\.?\(\{data:\1\}\)\)/;
const EM_REQUIRES = new Set(["worker_threads", "fs", "path", "os", "crypto", "perf_hooks", "util", "tty", "@emnapi/runtime"]);
const emLight = (source) => EM_PTHREAD.test(source) && EM_PORT.test(source) && [...source.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)].every((m) => EM_REQUIRES.has(m[1].replace(/^node:/, "")));
// The glue's own read and compile of its wasm (instantiateSync's; emscripten 3.1's and 4.0's), and the import its wasm
// may call between two slices of a wait (wasm-gc.js gcWaits' hook): _emscripten_check_blocking_allowed, a check of debug
// builds the glue of a release build makes an empty function, under its minified name in the import object
// getWasmImports makes ({a: wasmImports}).
const EM_INSTANTIATE = /var binary=getBinarySync\(file\);(var )?module=new WebAssembly\.Module\(binary\);/;
const emHook = (source) => {
  if (!/\b_emscripten_check_blocking_allowed=\(\)=>\{\}/.test(source)) return null;
  const name = /[{,](\w+):_emscripten_check_blocking_allowed[,}]/.exec(source)?.[1], module = /\{(\w+):wasmImports\}/.exec(source)?.[1];
  return name && module ? { module, name } : null;
};

// A light thread's node:worker_threads (what LIGHT_BOOT set up for it). (No line of this file starts with export:
// the build strips those.)
const LIGHT_SHIM = 'const t = globalThis[Symbol.for("webpod.light")];\n' +
  "export const isMainThread = false, parentPort = t.parentPort, workerData = t.workerData, threadId = t.threadId, resourceLimits = {};\n" +
  "export default { isMainThread, parentPort, workerData, threadId, resourceLimits };\n";
// A light thread's module Web Worker: parentPort as node's (its messages queued until a listener or start(), each
// listener given the value), the script imported once load came (an emscripten pthread's run: emRun), console to the
// parent's stdout and stderr.
const LIGHT_BOOT = `const realPost = self.postMessage.bind(self), post = (m, t) => realPost(m, t ?? []);
const listeners = new Map(), queue = [];
let started = false;
const flush = () => { while (queue.length) emit("message", queue.shift()); };
const emit = (type, ...a) => { for (const f of [...(listeners.get(type) ?? [])]) f(...a); return true; };
const deliver = (v) => { queue.push(v); if (started && queue.length === 1) flush(); };
const start = () => { if (!started) { started = true; setTimeout(flush); } };
const parentPort = {
  on(type, f) { const l = listeners.get(type) ?? []; l.push(f); listeners.set(type, l); if (type === "message") start(); return parentPort; },
  addListener(type, f) { return parentPort.on(type, f); },
  once(type, f) { const g = (...a) => { parentPort.off(type, g); f(...a); }; g.listener = f; return parentPort.on(type, g); },
  off(type, f) { const l = listeners.get(type); const i = l ? l.findIndex((x) => x === f || x.listener === f) : -1; if (i >= 0) l.splice(i, 1); return parentPort; },
  removeListener(type, f) { return parentPort.off(type, f); },
  removeAllListeners(type) { if (type === undefined) listeners.clear(); else listeners.delete(type); return parentPort; },
  listenerCount(type) { return listeners.get(type)?.length ?? 0; },
  emit,
  postMessage(v, transfer) { const t = Array.isArray(transfer) ? transfer : transfer?.transfer; post({ __webpodLight: "message", v, ...(t?.some((x) => x instanceof MessagePort) ? { ports: true } : {}) }, t); },
  start, ref() {}, unref() {}, hasRef: () => true, close() {},
};
// (an emscripten pthread's also to the browser's console: its main thread may be blocked, waiting for it)
let emFile = null;
const realError = console.error.bind(console);
const fail = (e) => {
  if (emFile) realError("webpod: an emscripten pthread of " + emFile + " failed: " + (e?.stack ?? e));
  post({ __webpodLight: "error", error: { name: e?.name, message: e?.message ?? String(e), stack: e?.stack, code: e?.code } });
};
self.addEventListener("error", (e) => { e.preventDefault(); fail(e.error ?? e.message); });
self.addEventListener("unhandledrejection", (e) => { e.preventDefault(); fail(e.reason); });
const text = (a) => a.map((x) => (typeof x === "string" ? x : x instanceof Error ? x.stack ?? String(x) : (() => { try { return JSON.stringify(x); } catch { return String(x); } })())).join(" ") + "\\n";
for (const [k, fd] of [["log", 1], ["info", 1], ["debug", 1], ["warn", 2], ["error", 2], ["trace", 2]]) console[k] = (...a) => post({ __webpodLight: "out", fd, text: text(a) });
// An emscripten pthread: its glue as node runs it (a CommonJS module, with node's modules it takes there), and node's
// globals: global, process, no postMessage nor importScripts, and an onmessage of its own (the glue hooks parentPort
// only without a postMessage, and sets self.onmessage).
const emRun = (m) => {
  const em = m.em;
  const unsupported = (what) => Object.assign(new Error(what + " in a light thread (" + em.filename + ", an emscripten pthread)"), { code: "ERR_WEBPOD_HOST_UNSUPPORTED" });
  const only = (name, o) => new Proxy(o, { get: (t, k) => (k in t || typeof k === "symbol" ? t[k] : () => { throw unsupported(name + "." + k + "()"); }) });
  const td = new TextDecoder();
  // (a view of shared memory through a private buffer, as node fills any view)
  const fill = (v) => { const u8 = new Uint8Array(v.buffer, v.byteOffset, v.byteLength); for (let i = 0; i < u8.length; i += 65536) { const b = new Uint8Array(Math.min(65536, u8.length - i)); crypto.getRandomValues(b); u8.set(b, i); } return v; };
  const writeSync = (fd, b) => { post({ __webpodLight: "out", fd, text: typeof b === "string" ? b : td.decode(b) }); return typeof b === "string" ? b.length : b.byteLength; };
  const cpus = () => Array.from({ length: em.cpus }, () => ({ model: "WebPod vCPU", speed: 0, times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 } }));
  // node's path.posix, for the glue's own in-memory file system (its PATH and PATH_FS; emscripten 3.1 sets it up in
  // each thread, then calls node's fs through it, on the main thread)
  const segs = (p, abs) => { const out = []; for (const s of p.split("/")) { if (!s || s === ".") continue; if (s !== "..") out.push(s); else if (out.length && out[out.length - 1] !== "..") out.pop(); else if (!abs) out.push(".."); } return out.join("/"); };
  const trim = (p) => { let e = p.length; while (e > 1 && p[e - 1] === "/") e--; return p.slice(0, e); };
  const posix = {
    sep: "/", delimiter: ":",
    isAbsolute: (p) => String(p).startsWith("/"),
    normalize: (p) => { p = String(p); if (!p) return "."; const abs = p.startsWith("/"); const s = segs(p, abs); return abs ? "/" + s + (s && p.endsWith("/") ? "/" : "") : (s || ".") + (s && p.endsWith("/") ? "/" : ""); },
    join: (...a) => { const j = a.map(String).filter((x) => x).join("/"); return j ? posix.normalize(j) : "."; },
    resolve: (...a) => { let r = ""; for (let i = a.length - 1; i >= -1 && !r.startsWith("/"); i--) { const p = i >= 0 ? String(a[i]) : em.cwd; if (p) r = r ? p + "/" + r : p; } return "/" + segs(r, true); },
    relative: (from, to) => { const f = posix.resolve(from).split("/").filter((x) => x), t = posix.resolve(to).split("/").filter((x) => x); let i = 0; while (i < f.length && i < t.length && f[i] === t[i]) i++; return [...f.slice(i).map(() => ".."), ...t.slice(i)].join("/"); },
    dirname: (p) => { p = trim(String(p)); const i = p.lastIndexOf("/"); return i < 0 ? "." : i === 0 ? "/" : trim(p.slice(0, i)); },
    basename: (p, ext) => { p = trim(String(p)); const b = p === "/" ? "" : p.slice(p.lastIndexOf("/") + 1); return ext && b !== ext && b.endsWith(ext) ? b.slice(0, -ext.length) : b; },
    extname: (p) => { const b = posix.basename(p), i = b.lastIndexOf("."); return i > 0 ? b.slice(i) : ""; },
  };
  posix.posix = posix;
  const mods = {
    worker_threads: only("worker_threads", { isMainThread: false, parentPort, workerData: m.workerData, threadId: m.threadId, resourceLimits: {} }),
    fs: only("fs", { constants: em.constants, writeSync }),
    path: only("path", posix),
    os: only("os", { cpus, availableParallelism: () => em.cpus }),
    crypto: only("crypto", { randomFillSync: fill, getRandomValues: fill, webcrypto: crypto }),
    perf_hooks: only("perf_hooks", { performance }),
    util: only("util", { inspect: (x) => { try { return JSON.stringify(x); } catch { return String(x); } } }),
    tty: only("tty", {}),
  };
  const require = (id) => { const x = mods[String(id).replace(/^node:/, "")]; if (!x) throw unsupported("require(" + JSON.stringify(id) + ")"); return x; };
  let onmessage = null;
  Object.defineProperty(self, "onmessage", { get: () => onmessage, set: (f) => { onmessage = f; }, configurable: true, enumerable: true });
  for (let p = self; p && p !== Object.prototype; p = Object.getPrototypeOf(p)) for (const k of ["postMessage", "importScripts"]) if (Object.prototype.hasOwnProperty.call(p, k)) delete p[k];
  // (the getter-only globals, self among them, ordinary ones: as worker.js makes them, the glue assigns self)
  const G = globalThis;
  for (let p = Object.getPrototypeOf(G); p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
    for (const [k, d] of Object.entries(Object.getOwnPropertyDescriptors(p))) {
      if (!d.get || d.set || Object.prototype.hasOwnProperty.call(G, k)) continue;
      let v;
      try { v = Reflect.get(p, k, G); } catch { continue; }
      if (Reflect.deleteProperty(p, k)) Object.defineProperty(G, k, { value: v, writable: true, enumerable: d.enumerable, configurable: true });
    }
  }
  globalThis.global = globalThis;
  const proc = globalThis.process = Object.assign(Object.create(null), em.process, {
    argv: [em.process.execPath, em.filename], exitCode: undefined, cwd: () => em.cwd,
    binding: (n) => { if (n === "constants") return { fs: em.constants, os: {} }; throw unsupported("process.binding(" + JSON.stringify(n) + ")"); },
    on: () => proc, once: () => proc, off: () => proc, emit: () => false, nextTick: (f, ...a) => queueMicrotask(() => f(...a)),
  });
  const module = { exports: {}, id: em.filename, filename: em.filename, loaded: false, children: [], paths: [] };
  const fn = (0, eval)("(function (exports, require, module, __filename, __dirname) {" + em.source + "\\n})\\n//# sourceURL=" + em.url);
  fn.call(module.exports, module.exports, require, module, em.filename, em.filename.slice(0, em.filename.lastIndexOf("/")) || "/");
};
// @pnpm/wasm's wasm threads (compat.js ESM_COMPAT): the WASI calls that need nothing of its supervisor's here,
// without a message to it and back: its clocks (as @tybys/wasm-util has them there: in milliseconds, the monotonic one
// from the supervisor's timeOrigin), random bytes, and sched_yield as a pause of YIELD_MS (about what its round trip to
// the supervisor took, so that a thread that yields in a loop still sleeps between two).
const YIELD_MS = 0.2;
const wasiLocal = (namespace, memory, timeOrigin, imports) => {
  if (namespace !== "wasi_snapshot_preview1" || !(memory instanceof WebAssembly.Memory) || typeof timeOrigin !== "number") return {};
  const pause = new Int32Array(new SharedArrayBuffer(4)), out = {};
  if (imports.sched_yield) out.sched_yield = () => { Atomics.wait(pause, 0, 0, YIELD_MS); return 0; };
  if (imports.clock_time_get) out.clock_time_get = (id, _precision, time) => {
    time = Number(time);
    if (time === 0) return 28;
    const view = new DataView(memory.buffer);
    if (id === 0) { view.setBigUint64(time, BigInt(Date.now()) * BigInt(1e6), true); return 0; }
    if (id !== 1 && id !== 2 && id !== 3) return 28;
    const t = (performance.timeOrigin + performance.now() - timeOrigin) / 1e3, s = Math.trunc(t), ms = Math.floor(1e3 * (t - s));
    view.setBigUint64(time, BigInt(s) * BigInt(1e9) + BigInt(ms) * BigInt(1e6), true);
    return 0;
  };
  if (imports.random_get) out.random_get = (buf, len) => {
    buf = Number(buf); len = Number(len);
    if (buf === 0) return 28;
    const tmp = new Uint8Array(Math.min(len, 65536));
    for (let o = 0; o < len; o += tmp.length) { const n = Math.min(tmp.length, len - o); crypto.getRandomValues(tmp.subarray(0, n)); new Uint8Array(memory.buffer, buf + o, n).set(tmp.subarray(0, n)); }
    return 0;
  };
  return out;
};
self.addEventListener("message", ({ data: m }) => {
  if (m?.__webpodLight !== "load") return deliver(m);
  globalThis[Symbol.for("webpod.light")] = { parentPort, workerData: m.workerData, threadId: m.threadId, wasiLocal };
  // With its lock, as a full thread's (worker.js holdThreadLock); not at all if its parent took it first.
  let ran = false;
  const go = () => {
    if (ran) return;
    ran = true;
    post({ __webpodLight: "online" });
    if (!m.em) return void import(m.entry).catch(fail);
    emFile = m.em.filename;
    try { emRun(m); } catch (e) { fail(e); }
  };
  if (m.lock && self.navigator?.locks) self.navigator.locks.request(m.lock, () => { go(); return new Promise(() => {}); }).catch(go);
  else go();
});
post({ __webpodLight: "ready" });
`;

Object.assign(impls, {
  worker: (ctx, b) => {
    const host = ctx.host;
    const self = host.thread ?? null;
    ctx.internalBinding("messaging");
    class Worker {
      #tid; #env; #envPort; #refd = true; #running = false; #done = false; #terminated = false; #name; #execArgv; #nodeOptions;
      constructor(url, env, execArgv, limits, trackFds, isInternal, name) {
        // (url: a URL, a script's; null for eval)
        const href = url == null || isInternal ? "" : String(url.href ?? url);
        const light = href.startsWith("file:") ? lightEntry(href, name) : null;
        if (light) return new LightThread(light, name);
        this.#tid = host.newThreadId();
        this.#name = name || "WorkerThread";
        this.threadId = this.#tid;
        this.threadName = this.#name;
        // null: a copy of this thread's environment now; undefined: SHARE_ENV.
        this.#env = env === undefined ? null : env === null ? { ...ctx.process.env } : { ...env };
        if (env === undefined) host.shareEnvironment();
        // What its script needs here (substitutes.js THREAD_ENV: piscina's worker), unless its environment has it: there
        // readable, not listed (worker.js), so that neither its program's view of the environment nor its children have it.
        const more = this.#env && href.startsWith("file:") ? threadEnvOf(href) : null;
        const added = Object.keys(more ?? {}).filter((k) => this.#env[k] === undefined);
        for (const k of added) this.#env[k] = more[k];
        if (added.length) this.#env.WEBPOD_THREAD_ENV = added.join(",");
        this.#execArgv = Array.isArray(execArgv) ? execArgv.map(String) : [...(host.execArgv ?? [])];
        // NODE_OPTIONS as node's Worker takes them: from the env it was given; else, with execArgv, from this process's
        // env now; else this thread's own (as they were when it started).
        // "" for none: an older controller (SDK) passes no nodeOptions at all, which the thread tells apart (boot.js).
        this.#nodeOptions = (env != null ? env.NODE_OPTIONS : Array.isArray(execArgv) ? ctx.process.env.NODE_OPTIONS : host.nodeOptions) ?? "";
        const { local, remote } = ctx.newRemoteChannel({ hold: true, far: this.#tid });
        this.messagePort = local;
        this.#envPort = remote;
      }
      startThread() {
        if (this.#running || this.#done) return;
        this.#running = true;
        if (this.#refd) ctx.loop.ref();
        const ctl = new host.RealmChannel();
        ctl.port1.onmessage = ({ data: m }) => {
          if (m?.type === "out") host.write(m.fd, m.data);
          else if (m?.type === "exit") this.#exited(m.code ?? 0, m.fences, m.error, m.reason, m.held ?? []);
        };
        this.ctl = ctl.port1;
        host.threadStarted?.(this.#tid);
        const e = this.#envPort;
        // node's LOAD_SCRIPT (and what else was sent so far): on the environment port now, its ports with the start
        // (impl-messaging.js sendHeld), so that workerData's SharedArrayBuffers do not go through the controller's realm
        //; on Firefox all with the start (takeHeld): a message posted there to a port on its way goes once this
        // thread's event loop runs, which a parent blocked in Atomics.wait until its thread answers does not get to.
        const initial = FIREFOX ? ctx.takeHeld(this.messagePort) : ctx.sendHeld(this.messagePort);
        host.startThread({ tid: this.#tid, name: this.#name, env: this.#env, shareEnv: this.#env === null, execArgv: this.#execArgv, nodeOptions: this.#nodeOptions, envPort: e.port, envBoxes: { id: e.id, inbox: e.inbox, outbox: e.outbox }, initial, port: ctl.port2 });
      }
      stopThread() {
        if (!this.#running || this.#done) return;
        this.#terminated = true;
        this.#exited(EXIT_TERMINATED);
      }
      // error, reason: it could not start (node's customErr: ERR_WORKER_INIT_FAILED and why). held: the ports it still
      // had (its exit's; null when terminated).
      #exited(code, fences, error, reason, held = null) {
        if (this.#done) return;
        this.#done = true;
        if (this.#running && this.#refd) ctx.loop.unref();
        this.ctl?.close();
        if (this.#running) host.threadEnded?.(this.#tid);
        // terminate(): its 'exit' once it no longer runs, as node's (worker.js terminateThread); its Worker ended by the owner
        const stopped = this.#terminated && this.#running && host.terminateThread ? host.terminateThread(this.#tid, () => host.endThread(this.#tid, true)) : null;
        // (terminated: terminate() or the process's end, which sends no ports back; controller does not drain it)
        if (!stopped) host.endThread(this.#tid, held === null);
        ctx.loop.ref();
        // After what the thread posted before it ended (its last messages, its error) reached this thread's ports:
        // the realm delivers each channel in order, not the channels in order (FENCE_MS at most).
        const until = performance.now() + FENCE_MS;
        // Its ports' 'close' first, then 'exit' (as node tears down a thread's environment before it reports the exit).
        const done = () => { ctx.portsEndedWith(this.#tid, held); ctx.host.defer(() => { ctx.loop.unref(); ctx.loop.callback(() => this.onexit?.(code, error, reason)); }); };
        const wait = () => (ctx.fencesMet(fences) || performance.now() > until ? done() : ctx.host.setTimeout(wait, 2));
        // A thread stopped before it ran its program exits with 0, as node's stopped before its environment existed.
        if (stopped) stopped.then((ran) => { if (ran === false) code = 0; ctx.host.setTimeout(wait, 0); });
        else ctx.host.setTimeout(wait, 0);
      }
      /** The process ends: its threads with it. */
      kill() { this.#exited(EXIT_TERMINATED); }
      ref() { if (!this.#refd) { this.#refd = true; if (this.#running && !this.#done) ctx.loop.ref(); } }
      unref() { if (this.#refd) { this.#refd = false; if (this.#running && !this.#done) ctx.loop.unref(); } }
      getResourceLimits() { return new Float64Array(b.kTotalResourceLimitCount ?? 4); }
      loopStartTime() { return -1; }
      loopIdleTime() { return 0; }
      takeHeapSnapshot() { throw ctx.unsupported("worker.getHeapSnapshot()"); }
    }
    // ---- light threads (substitutes.js LIGHT_THREADS) ----
    const vfs = host.vfs, td = new TextDecoder();
    const readText = (path) => { const fd = vfs.open(path, 0, 0); try { return td.decode(vfs.readAll(fd)); } finally { vfs.close(fd); } };
    const readJson = (path) => { try { return JSON.parse(readText(path)); } catch { return null; } };
    let shim = null;
    function threadEnvOf(url) {
      let path;
      try { path = ctx.requireBuiltin("url").fileURLToPath(url); } catch { return null; }
      const env = threadEnv(path, { text: (p) => { try { return readText(p); } catch { return null; } } });
      if (env) host.trace("thread-env", path + ": " + Object.keys(env).join(" "));
      return env;
    }
    // Light threads' Web Workers started ahead (LIGHT_BOOT, waiting for their load; ready once they said so): Chromium
    // and WebKit start a Worker's own Worker only when that Worker's event loop runs, and emscripten's main thread may
    // wait for a pthread right after it made it, in wasm (libuv's pool at emnapi's first async work), which then never
    // started. An emscripten pthread is a light thread on one that is ready, else a thread of its own (the owner starts
    // those). EM_AHEAD are started when this thread compiles an emscripten pthreads glue (impl-misc.js, host.emGlue: by
    // EM_PTHREAD and EM_PORT, host mode may have edited its requires, sharp 0.32's binding), sharp's four at concurrency
    // 1, for its first operations, which often come later than its load; one more once they are taken.
    const EM_AHEAD = 4;
    const spares = [];
    let emGlue = false;
    const spare = () => {
      const s = { w: host.threadWorker(LIGHT_BOOT), ready: false };
      s.w.onmessage = ({ data }) => { if (data?.__webpodLight === "ready") s.ready = true; };
      spares.push(s);
    };
    const takeSpare = () => {
      const i = spares.findIndex((s) => s.ready);
      if (i < 0) return null;
      const [s] = spares.splice(i, 1);
      if (!spares.length) spare();
      return s.w;
    };
    // The source of a CommonJS module this thread compiles that is an emscripten pthreads glue (impl-misc.js): light
    // Workers started ahead; its own read and compile of its wasm (EM_INSTANTIATE, once in it) host mode's: the page's
    // shared Module of the file, on WebKit with the waits sliced (wasm-gc.js gcWaits, its hook emHook's; WEBPOD_WASM_GC=0:
    // as it is). Returns the source, so edited.
    host.emGlue = (source) => {
      if (!EM_PTHREAD.test(source) || !EM_PORT.test(source)) return source;
      if (!emGlue && host.env.WEBPOD_LIGHT_THREADS !== "0" && !String(self?.name ?? "").startsWith("em-pthread")) {
        emGlue = true;
        for (let i = 0; i < EM_AHEAD; i++) spare();
      }
      if (source.match(new RegExp(EM_INSTANTIATE.source, "g"))?.length !== 1) return source;
      const hook = host.gcWaits && host.env.WEBPOD_WASM_GC !== "0" ? emHook(source) : null;
      return source.replace(EM_INSTANTIATE, (all, v) => (v ?? "") + "module=globalThis[Symbol.for(\"webpod.em.module\")](()=>getBinarySync(file),file," + JSON.stringify(hook) + ");");
    };
    host.emHook = emHook;
    // An emscripten glue's Module (host.emGlue): the page's shared one of its file (impl-napi.js wasmModuleOf: by its
    // path, size and mtime, and the hook; a rewrite this engine does not take, the module as it is), else (no such file,
    // a compile that fails) its own, as the glue compiles it, its waits sliced still.
    globalThis[Symbol.for("webpod.em.module")] = (read, file, hook) => {
      try { return ctx.wasmModuleOf(String(file), read, hook); } catch (e) { host.trace("wasm-module", file + ": " + (e?.message ?? e)); }
      const bytes = read();
      let sliced = null;
      try { sliced = hook ? host.gcWaits?.(bytes, hook) : null; } catch {}
      if (sliced) try { return new WebAssembly.Module(sliced); } catch {}
      return new WebAssembly.Module(bytes);
    };
    // An emscripten pthread's script (EM_PTHREAD): its source, once a process; null for another one.
    const emSources = new Map();
    const emSource = (path) => {
      if (!emSources.has(path)) { let s = null; try { s = readText(path); } catch {} emSources.set(path, s !== null && emLight(s) ? s : null); }
      return emSources.get(path);
    };
    // The script's graph linked (its node:worker_threads this shim), or an emscripten pthread's script (its Worker's name
    // em-pthread), or null: a thread of its own, as any other.
    function lightEntry(url, name) {
      if (host.env.WEBPOD_LIGHT_THREADS === "0") return null;
      let path;
      try { path = ctx.requireBuiltin("url").fileURLToPath(url); } catch { return null; }
      if (String(name ?? "").startsWith("em-pthread")) {
        const source = emSource(path);
        if (source === null) return null;
        const worker = takeSpare();
        host.trace("light-thread", path + (worker ? " (an emscripten pthread)" : " (an emscripten pthread, no light Worker started yet: a thread of its own)"));
        return worker ? { path, worker, em: { source, filename: path, url: String(url) } } : null;
      }
      const t = lightThread(path, { text: (p) => { try { return readText(p); } catch { return null; } } });
      if (!t) return null;
      try {
        shim ??= host.blobModule(LIGHT_SHIM);
        const entry = linkModule(ctx, path, readText, readJson, false, [], { worker_threads: shim });
        host.trace("light-thread", path + " (" + t.name + "@" + t.version + ")");
        return { entry, path };
      } catch (e) {
        host.trace("light-thread", path + ": not light, " + (e?.message ?? e));
        return null;
      }
    }
    // The binding's Worker for node's lib (internal/worker.js) as a full thread's, the thread a module Web Worker
    // running LIGHT_BOOT. The thread's side of node's protocol is here, in this thread: LOAD_SCRIPT arrives on the
    // environment channel's other end, the public port's other end is kept here and relays the thread's messages
    // both ways (the realm's structured clone: SharedArrayBuffers shared, WebAssembly modules and memories as they
    // are); online, an uncaught error (then the end, with 1, as node's), and console output (the thread's stdout and
    // stderr) go back as node's messages. No process, require or node builtin in the thread but node:worker_threads'
    // parentPort, workerData, threadId and isMainThread; it ends by terminate() or the process's end.
    const io = () => ctx.requireBuiltin("internal/worker/io");
    // What an emscripten pthread takes of this process's node (LIGHT_BOOT's emRun).
    const emLoad = (em) => {
      const p = ctx.process;
      return { ...em, cpus: ctx.requireBuiltin("os").cpus().length, constants: { ...ctx.requireBuiltin("fs").constants }, cwd: p.cwd(), process: { version: p.version, versions: { ...p.versions }, platform: p.platform, arch: p.arch, execPath: p.execPath, pid: p.pid, ppid: p.ppid, env: { ...p.env } } };
    };
    class LightThread {
      #w = null; #env; #pub = null; #load = null; #refd = true; #running = false; #done = false; #terminated = false; #light;
      constructor(light, name) {
        this.#light = light;
        this.threadId = host.newThreadId();
        this.threadName = name || "WorkerThread";
        const { MessageChannel } = ctx.internalBinding("messaging");
        const ch = new MessageChannel();
        this.messagePort = ch.port1;
        this.#env = ch.port2;
        ctx.tapPort(this.#env, (m) => this.#fromParent(m));
      }
      #fromParent(m) {
        if (m?.type !== io().messageTypes.LOAD_SCRIPT || this.#pub) return;
        this.#pub = m.publicPort;
        m.mainThreadPort?.close?.();
        ctx.tapPort(this.#pub, (v) => {
          try { this.#w?.postMessage(v); }
          catch (e) { ctx.loop.callback(() => this.#failed(Object.assign(ctx.unsupported?.("this message to a light thread (" + this.#light.path + ")") ?? new Error(String(e?.message ?? e)), { cause: e }))); }
        });
        this.#load = { __webpodLight: "load", entry: this.#light.entry, em: this.#light.em ? emLoad(this.#light.em) : undefined, workerData: m.workerData, threadId: this.threadId, lock: host.threadLock?.(this.threadId) ?? null };
        if (this.#w) this.#w.postMessage(this.#load);
      }
      startThread() {
        if (this.#running || this.#done) return;
        this.#running = true;
        host.effects = true;
        if (this.#refd) ctx.loop.ref();
        this.#w = this.#light.worker ?? host.threadWorker(LIGHT_BOOT);
        this.#w.onmessage = ({ data: m }) => ctx.loop.callback(() => this.#fromThread(m));
        this.#w.onerror = (e) => { e.preventDefault?.(); ctx.loop.callback(() => this.#failed(e.error ?? new Error(e.message ?? "light thread error"))); };
        if (this.#load) this.#w.postMessage(this.#load);
      }
      // Its messages straight to the Worker's listeners (ctx.passLocal; one with ports through the public port, as
      // before), also those it posted before a terminate() that come after it, until its exit (as node's: what it sent
      // first comes first).
      #fromThread(m) {
        if (this.#done && m?.__webpodLight !== "message") return;
        const t = io().messageTypes;
        if (m?.__webpodLight === "message") { if (m.ports) this.#pub?.postMessage(m.v); else if (this.#pub) ctx.passLocal(this.#pub, m.v, [this.#env]); }
        else if (m?.__webpodLight === "online") this.#env.postMessage({ type: t.UP_AND_RUNNING });
        else if (m?.__webpodLight === "out") this.#env.postMessage({ type: t.STDIO_PAYLOAD, stream: m.fd === 2 ? "stderr" : "stdout", chunks: [{ chunk: m.text, encoding: "utf8" }] });
        else if (m?.__webpodLight === "error") this.#failed(Object.assign(new (globalThis[m.error?.name] ?? Error)(m.error?.message ?? "light thread error"), { stack: m.error?.stack }, m.error?.code !== undefined ? { code: m.error.code } : {}));
      }
      // An uncaught error: 'error' on the Worker, then its end with 1.
      #failed(error) {
        if (this.#done) return;
        const { serializeError } = ctx.requireBuiltin("internal/error_serdes");
        this.#env.postMessage({ type: io().messageTypes.ERROR_MESSAGE, error: serializeError(error) });
        this.#exited(1);
      }
      stopThread() { if (this.#running && !this.#done) { this.#terminated = true; this.#exited(EXIT_TERMINATED); } }
      kill() { this.#exited(EXIT_TERMINATED); }
      #exited(code) {
        if (this.#done) return;
        this.#done = true;
        // terminate(): its 'exit' once it no longer runs (worker.js terminateThread)
        const stopped = this.#terminated && this.#running && host.terminateThread ? host.terminateThread(this.threadId, () => this.#w?.terminate()) : null;
        if (!stopped) this.#w?.terminate();
        if (this.#running && this.#refd) ctx.loop.unref();
        // Later, as a thread's end is (terminate() listens for it after stopThread()).
        ctx.loop.ref();
        const end = () => host.defer(() => {
          ctx.loop.unref();
          ctx.loop.callback(() => {
            this.onexit?.(code);
            this.#pub?.close();
            this.#env.close();
          });
        });
        if (stopped) stopped.then((ran) => { if (ran === false) code = 0; end(); });
        else end();
      }
      ref() { if (!this.#refd) { this.#refd = true; if (this.#running && !this.#done) ctx.loop.ref(); } }
      unref() { if (this.#refd) { this.#refd = false; if (this.#running && !this.#done) ctx.loop.unref(); } }
      getResourceLimits() { return new Float64Array(b.kTotalResourceLimitCount ?? 4); }
      loopStartTime() { return -1; }
      loopIdleTime() { return 0; }
      takeHeapSnapshot() { throw ctx.unsupported("worker.getHeapSnapshot() of a light thread"); }
    }
    return {
      Worker,
      isMainThread: !self,
      isInternalThread: false,
      ownsProcessState: !self,
      threadId: self?.tid ?? 0,
      threadName: self?.name ?? b.threadName ?? "",
      resourceLimits: new Float64Array(b.kTotalResourceLimitCount ?? 4),
      getEnvMessagePort: () => {
        if (!self?.envPort) return undefined;
        self.port ??= ctx.envPort(self.envPort, self.envBoxes, self.initial ?? []);
        return self.port;
      },
    };
  },
});
