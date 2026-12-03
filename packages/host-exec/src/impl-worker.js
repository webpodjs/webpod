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
// process, no node lib in it.
import { impls } from "./impls.js";
import { linkModule } from "./esm-link.js";
import { lightThread, threadEnv } from "./substitutes.js";

const EXIT_TERMINATED = 1;
// The realm's (node's bootstrap replaces navigator).
const FIREFOX = /\bFirefox\//.test(globalThis.navigator?.userAgent ?? "");
const FENCE_MS = 2000;

// A light thread's node:worker_threads (what LIGHT_BOOT set up for it). (No line of this file starts with export:
// the build strips those.)
const LIGHT_SHIM = 'const t = globalThis[Symbol.for("webpod.light")];\n' +
  "export const isMainThread = false, parentPort = t.parentPort, workerData = t.workerData, threadId = t.threadId, resourceLimits = {};\n" +
  "export default { isMainThread, parentPort, workerData, threadId, resourceLimits };\n";
// A light thread's module Web Worker: parentPort as node's (its messages queued until a listener or start(), each
// listener given the value), the script imported once load came, console to the parent's stdout and stderr.
const LIGHT_BOOT = `const post = (m, t) => self.postMessage(m, t ?? []);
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
  postMessage(v, transfer) { post({ __webpodLight: "message", v }, Array.isArray(transfer) ? transfer : transfer?.transfer); },
  start, ref() {}, unref() {}, hasRef: () => true, close() {},
};
const fail = (e) => post({ __webpodLight: "error", error: { name: e?.name, message: e?.message ?? String(e), stack: e?.stack } });
self.addEventListener("error", (e) => { e.preventDefault(); fail(e.error ?? e.message); });
self.addEventListener("unhandledrejection", (e) => { e.preventDefault(); fail(e.reason); });
const text = (a) => a.map((x) => (typeof x === "string" ? x : x instanceof Error ? x.stack ?? String(x) : (() => { try { return JSON.stringify(x); } catch { return String(x); } })())).join(" ") + "\\n";
for (const [k, fd] of [["log", 1], ["info", 1], ["debug", 1], ["warn", 2], ["error", 2], ["trace", 2]]) console[k] = (...a) => post({ __webpodLight: "out", fd, text: text(a) });
self.onmessage = ({ data: m }) => {
  if (m?.__webpodLight !== "load") return deliver(m);
  globalThis[Symbol.for("webpod.light")] = { parentPort, workerData: m.workerData, threadId: m.threadId };
  // With its lock, as a full thread's (worker.js holdThreadLock); not at all if its parent took it first.
  let ran = false;
  const go = () => { if (ran) return; ran = true; post({ __webpodLight: "online" }); import(m.entry).catch(fail); };
  if (m.lock && self.navigator?.locks) self.navigator.locks.request(m.lock, () => { go(); return new Promise(() => {}); }).catch(go);
  else go();
};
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
        const light = href.startsWith("file:") ? lightEntry(href) : null;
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
    // The script's graph linked (its node:worker_threads this shim), or null: a thread of its own, as any other.
    function lightEntry(url) {
      if (host.env.WEBPOD_LIGHT_THREADS === "0") return null;
      let path;
      try { path = ctx.requireBuiltin("url").fileURLToPath(url); } catch { return null; }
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
        this.#env.on("message", (m) => this.#fromParent(m));
        this.#env.start();
        this.#env.unref();
      }
      #fromParent(m) {
        if (m?.type !== io().messageTypes.LOAD_SCRIPT || this.#pub) return;
        this.#pub = m.publicPort;
        m.mainThreadPort?.close?.();
        this.#pub.on("message", (v) => {
          try { this.#w?.postMessage(v); }
          catch (e) { this.#failed(Object.assign(ctx.unsupported?.("this message to a light thread (" + this.#light.path + ")") ?? new Error(String(e?.message ?? e)), { cause: e })); }
        });
        this.#pub.start();
        this.#pub.unref();
        this.#load = { __webpodLight: "load", entry: this.#light.entry, workerData: m.workerData, threadId: this.threadId, lock: host.threadLock?.(this.threadId) ?? null };
        if (this.#w) this.#w.postMessage(this.#load);
      }
      startThread() {
        if (this.#running || this.#done) return;
        this.#running = true;
        host.effects = true;
        if (this.#refd) ctx.loop.ref();
        this.#w = host.threadWorker(LIGHT_BOOT);
        this.#w.onmessage = ({ data: m }) => ctx.loop.callback(() => this.#fromThread(m));
        this.#w.onerror = (e) => { e.preventDefault?.(); ctx.loop.callback(() => this.#failed(e.error ?? new Error(e.message ?? "light thread error"))); };
        if (this.#load) this.#w.postMessage(this.#load);
      }
      #fromThread(m) {
        if (this.#done) return;
        const t = io().messageTypes;
        if (m?.__webpodLight === "message") this.#pub?.postMessage(m.v);
        else if (m?.__webpodLight === "online") this.#env.postMessage({ type: t.UP_AND_RUNNING });
        else if (m?.__webpodLight === "out") this.#env.postMessage({ type: t.STDIO_PAYLOAD, stream: m.fd === 2 ? "stderr" : "stdout", chunks: [{ chunk: m.text, encoding: "utf8" }] });
        else if (m?.__webpodLight === "error") this.#failed(Object.assign(new (globalThis[m.error?.name] ?? Error)(m.error?.message ?? "light thread error"), { stack: m.error?.stack }));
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
