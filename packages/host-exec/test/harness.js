// The browser tests' controller: a small stand-in for the SDK's HostExec that speaks the Worker protocol
// (README.md "Worker protocol") to dist/worker.js. Every host process has its own 9P session of one in-memory
// server; node children are host processes too, wasi children are host processes on dist/wasi-worker.js
//, guest children fail as "not found" (exit 127).
import { initRing } from "../dist/abi/index.js";
import { PipeWriter } from "../dist/pipe.js";
import { udpPorts } from "../dist/udp-socket.js";

// 2 MiB rings: a write of msize (512 KiB) bytes fits (as the SDK's host sessions).
const CAP = 1 << 20, REQ = 0, REP = 256 + CAP, GEN = 2 * (256 + CAP), CTL = 16 << 20;
// A process's ctl as the SDK's controller has it: 1 MiB after its header to start with, growable up to CTL (its
// syncBufferBytes).
const CTL_START = 1 << 20;
const newCtl = () => { try { const b = new SharedArrayBuffer(8 + CTL_START, { maxByteLength: 8 + CTL }); if (b.growable) return b; } catch {} return new SharedArrayBuffer(8 + CTL); };
const ctlRoom = (ctl, bytes) => {
  const need = 8 + bytes;
  if (need <= ctl.byteLength) return true;
  if (!ctl.growable || need > ctl.maxByteLength) return false;
  ctl.grow(Math.min(ctl.maxByteLength, Math.ceil(need / CTL_START) * CTL_START));
  return true;
};
const te = new TextEncoder();
const EXEC = "/usr/local/bin/node";
// An installTool's process (the SDK's controller's POD, POD_INSTALL, POD_ENV)
const POD = Symbol("pod");
const POD_INSTALL = 'process.exitCode = globalThis[Symbol.for("webpod.host")].podInstall(process.argv.slice(1))';
const POD_ENV = /^(?:npm_config_registry|NPM_CONFIG_REGISTRY|https?_proxy|HTTPS?_PROXY|no_proxy|NO_PROXY)$/;
const WPM_DIR = "/usr/local/lib/node_modules/@webpodjs/wpm";

// The SDK's indexSources (packages/sdk/src/host-exec/controller.ts): "WPNL", u32 count, u32 offset and length of each
// module's id and source, the UTF-8 bytes; a chunk's module ({ chunk }) the chunk's file, its length's top bit set.
function indexSources(bytes) {
  const parts = Object.entries(JSON.parse(new TextDecoder().decode(bytes))).flatMap(([id, src]) => [te.encode(id), typeof src === "string" ? te.encode(src) : Object.assign(te.encode(src.chunk), { inChunk: true })]);
  const head = 8 + parts.length * 8;
  const sab = new SharedArrayBuffer(head + parts.reduce((t, p) => t + p.length, 0));
  const u8 = new Uint8Array(sab), dv = new DataView(sab);
  u8.set(te.encode("WPNL"));
  dv.setUint32(4, parts.length / 2, true);
  let at = head;
  parts.forEach((p, i) => { dv.setUint32(8 + i * 8, at, true); dv.setUint32(12 + i * 8, (p.inChunk ? 0x80000000 : 0) + p.length, true); u8.set(p, at); at += p.length; });
  return sab;
}

// maxThreads: at most so many worker_threads threads at once (Workers of their own), others refused as the SDK's
// controller does (hostExec.maxThreads: 16 by default); unlimited by default.
// memoryBudgetMB, memoryWaitMs: the reserves of tools that declare their memory, as the SDK's controller has
// them (hostExec.memoryBudgetMB, memoryWaitMs); small here, for the tools-memory cases. missingAssets: asset files
// it answers as a deployment without them would (HTTP 404: the chunk-missing cases).
export async function createHost({ files = {}, dirs = [], modes = {}, workerUrl = "../dist/worker.js", network = null, netWorkerUrl = "/net-worker/worker.js", tree = null, options = null, tmp = false, cpus = null, maxThreads = Infinity, memoryBudgetMB = 300, memoryWaitMs = 1500, missingAssets = [] } = {}) {
  // setRootFiles(files): files of the guest's root every start puts over the read-only tree from then on, as the SDK's
  // controller gives the pod's CA files; null: none.
  let rootFiles = null;
  // tree: the read-only tree at / (src/ro-tree.js), one shared copy for every process.
  let sharedTree = null;
  if (tree) { sharedTree = new SharedArrayBuffer(tree.byteLength); new Uint8Array(sharedTree).set(new Uint8Array(tree)); }
  // addTree(buf): more trees over it for the processes started from then on, as the SDK's controller's addTree: a
  // top-level process gets them at its start (as a pool's Worker booted before), the others at their boot.
  const addedTrees = [];
  const fsw = new Worker(new URL("./p9-mem.js", import.meta.url), { type: "module" });
  const reply = (type, server = fsw) => new Promise((resolve, reject) => {
    const h = ({ data }) => { if (data.type === type || data.type === "error") { server.removeEventListener("message", h); data.type === "error" ? reject(new Error(data.message)) : resolve(data); } };
    server.addEventListener("message", h);
  });
let chain = Promise.resolve(), nextClient = 0;
  const session = (server = fsw) => {
    const client = "s" + ++nextClient;
    const p = chain.then(async () => {
      // (prof: WEBPOD_HOST_STATS' account of its requests, as the SDK's sessions have it)
      const memory = new SharedArrayBuffer(GEN + 64 + 8 + 256 * 16);
      initRing(memory, REQ, CAP);
      initRing(memory, REP, CAP);
      // The session's event stream (fs.watch): one end to the server, the other to the process's mount.
      const events = new MessageChannel();
      const done = reply("attached", server);
      server.postMessage({ type: "attach", memory, req: REQ, rep: REP, gen: GEN, client, events: events.port1, eventSeq: GEN + 4, quiet: GEN + 8, prof: GEN + 64 }, [events.port1]);
      await done;
      return { client, session: { memory, req: REQ, rep: REP, gen: GEN, eventSeq: GEN + 4, quiet: GEN + 8, prof: GEN + 64, append: true }, events: events.port2 };
    });
    chain = p.then(() => {}, () => {});
    return p;
  };
  const seeded = reply("seeded");
  fsw.postMessage({ type: "seed", files, dirs, modes });
  await seeded;
  // tmp: a writable /tmp of its own (the node-fast image's webpod-tmp share), an empty in-memory server.
  let tmpServer = null;
  if (tmp) {
    tmpServer = new Worker(new URL("./p9-mem.js", import.meta.url), { type: "module" });
    const done = reply("seeded", tmpServer);
    tmpServer.postMessage({ type: "seed", files: {}, dirs: [] });
    await done;
  }

  // node-lib.json once for the page, shared with child processes (top-level ones fetch it themselves: both
  // ways of the boot message are used).
  const lib = new Uint8Array(await (await fetch(new URL(workerUrl.replace(/worker\.js$/, "node-lib.json"), import.meta.url))).arrayBuffer());
  // ?sources=indexed (the SDK's form, its indexSources): every process gets it, top-level ones too.
  const indexed = new URLSearchParams(globalThis.location?.search ?? "").get("sources") === "indexed";
  const sources = indexed ? indexSources(lib) : new SharedArrayBuffer(lib.length);
  if (!indexed) new Uint8Array(sources).set(lib);
  // network: a net Worker without a guest (its NIC rings stay empty); every host process gets a host socket.
  let netw = null;
  const caWaiters = [];
  if (network) {
    netw = new Worker(netWorkerUrl, { type: "module" });
    const memory = new SharedArrayBuffer(2 * (256 + 65536));
    initRing(memory, 0, 65536);
    initRing(memory, 256 + 65536, 65536);
    const ready = new Promise((resolve, reject) => {
      // One that does not load (a 404: packages/net-worker/dist not built) has an error event only, never its ready.
      netw.addEventListener("error", (e) => reject(new Error("net Worker " + netWorkerUrl + ": " + (e.message || "it did not load") + " (sh packages/net-worker/build.sh)")));
      netw.addEventListener("message", ({ data }) => {
        if (data.type === "ready") resolve();
        else if (data.type === "ca") caWaiters.splice(0).forEach((w) => w(String(data.pem ?? "")));
        else if (data.type === "error") reject(new Error(data.message));
        else if (data.type === "log" && data.level !== "debug" && data.level !== "trace") console.log("[net " + data.level + "] " + data.text);
        // No guest here: its localhost refuses.
        else if (data.type === "host-connect-guest") netw.postMessage({ type: "host-connect-guest", req: data.req, error: "connection refused" });
      });
    });
    netw.postMessage({ type: "attach", memory, toEngine: 0, fromEngine: 256 + 65536, mac: [2, 0, 0, 0, 0, 2], network, logLevel: "info" });
    await ready;
  }
  const pids = new SharedArrayBuffer(8);
  // When this host started: what its processes' uptime and start times count from (boot's boot).
  const hostBoot = Date.now();
  // As the SDK's (HOST_PID_BASE): above every pid the guest's kernel hands out; [1] the session, as the SDK's.
  Atomics.store(new Int32Array(pids), 0, 32768);
  Atomics.store(new Int32Array(pids), 1, (crypto.getRandomValues(new Uint32Array(1))[0] | 1) >> 0);
  const kids = new Map();
  // pid -> its parent's (kill-pid tells the parent of a child another process ended).
  const parents = new Map();
  const workers = new Set();
  // worker_threads threads running now, and the most at once (threads(): what the page reports).
  let liveThreads = 0, threadsMax = 0;
  // Compiled wasm Modules the processes report, handed to every process started later (as the SDK's controller).
  const wasmModules = {};
  const traces = [];
  // Reserves: the Workers holding memory and their MB, the waiting ones first come first served.
  const held = new Map(), memQueue = [];
  let memUsed = 0;
  const memFits = (mb) => memUsed + mb <= memoryBudgetMB || held.size === 0;
  const memGrant = (w, ctl, mb) => { held.set(w, mb); memUsed += mb; answerCtl(ctl, memUsed > memoryBudgetMB ? { granted: true, over: true } : { granted: true }); };
  const memPump = () => { while (memQueue.length && memFits(memQueue[0].mb)) { const q = memQueue.shift(); clearTimeout(q.timer); memGrant(q.w, q.ctl, q.mb); } };
  const unreserve = (w) => {
    const i = memQueue.findIndex((q) => q.w === w);
    if (i >= 0) clearTimeout(memQueue.splice(i, 1)[0].timer);
    if (held.has(w)) { memUsed -= held.get(w); held.delete(w); }
    memPump();
  };
  const reserve = (w, ctl, m) => {
    const mb = Math.max(0, Math.ceil(Number(m.mb) || 0));
    if (!memQueue.length && memFits(mb)) return memGrant(w, ctl, mb);
    const timer = setTimeout(() => {
      const i = memQueue.findIndex((q) => q.w === w);
      if (i < 0) return;
      memQueue.splice(i, 1);
      answerCtl(ctl, { error: (m.what ?? "a host process") + " needs " + mb + " MB of host memory, and host processes' " + memoryBudgetMB + " MB (hostExec.memoryBudgetMB) were taken for " + Math.round(memoryWaitMs / 1000) + " s: " + memUsed + " MB by " + held.size + " other process" + (held.size === 1 ? "" : "es") });
      memPump();
    }, memoryWaitMs);
    memQueue.push({ w, ctl, mb, timer });
  };

  // A host process: boot, then start. sink gets its out/exit messages when it has no port.
  // Each confined process's layers of landlock-run's rules (src/landlock.js), its parent's and its spawn's, as the SDK's
  // controller keeps them (its threads have them too).
  const landlocks = new Map();
  // The pod's tool home (installTool's, as the SDK's controller's): the last top-level process's $WPM_HOME, else
  // $HOME/.webpod
  let toolsHome = "/root/.webpod";
  const startNode = async (spec, port, sink) => {
    const w = new Worker(new URL(spec.runner === "wasi" ? workerUrl.replace(/worker\.js$/, "wasi-worker.js") : workerUrl, import.meta.url));
    workers.add(w);
    // Its process's threads by threadId (the main thread 0), for the messages one relays to another (as the SDK's
    // controller): a thread's are its process's.
    const proc = spec.proc ?? { tids: new Map([[0, w]]) };
    w.spec = spec;
    // Who hands its stdin over on demand (the shim's stdinDemand): the run's for a top-level process, its parent's
    // for a child that inherits it (as the SDK's controller has it).
    w.stdinWant = spec.stdinDemand ? spec.parentWant ?? null : sink ? (bytes) => sink({ type: "stdin-want", bytes }) : null;
    // Where its terminal's raw mode goes: the run's for a top-level process, its parent's for a child (a spawnSync one's
    // goes there, as the SDK's controller has it).
    w.ttyUp = sink ? (x) => sink(x) : spec.ttyUp ?? null;
    // Terminated, it is let go (with its handlers, what they hold: its ctl, its sessions' memory): the page keeps no
    // ended process; and its children end with it unless detached, as the SDK's controller ends a process's tree
    // (its _killChildren): one left running kept what it had (esbuild's service, its wasm heap); its threads too,
    // a child's as well (its exit goes to its parent's port, not here: an unref'd thread kept its wasm Memory).
    // From the start: a process killed while it boots (its sessions not open yet) ends too.
    let detach = () => {}, closeNet = () => {}, dead = false;
    const threads = new Map();
    w.threads = threads;
    // A wasi Worker's stop (wasi-worker.js), set before it is terminated, as the SDK's controller retires one.
    const stopWord = spec.runner === "wasi" ? new Int32Array(new SharedArrayBuffer(4)) : null;
    const terminate = w.terminate.bind(w);
    w.terminate = () => {
      if (dead) return;
      dead = true;
      workers.delete(w);
      if (stopWord) { Atomics.store(stopWord, 0, 1); Atomics.notify(stopWord, 0); }
      detach(); closeNet(); udp.gone(w); unreserve(w); terminate(); w.onmessage = w.onerror = null;
      for (const stop of w.inspectorStops ?? []) stop();
      for (const t of threads.values()) t.then((x) => x.terminate());
      if (spec.thread) return;
      if (kids.get(spec.pid) === w) kids.delete(spec.pid);
      parents.delete(spec.pid);
      // (a detached one is adopted, as by init: it ends by itself then, its Worker with it; at once if it did already)
      for (const [pid, ppid] of [...parents]) {
        if (ppid !== spec.pid) continue;
        if (detachedKids.has(pid) && !kids.get(pid)?.detachedExit) { parents.set(pid, 1); continue; }
        stop(kids.get(pid)); kids.delete(pid); parents.delete(pid);
      }
    };
    // Its host socket on the net Worker: one per Worker, a thread's its own (as the SDK's controller has them).
    const netId = spec.thread ? spec.pid + "/" + spec.thread.tid : String(spec.pid);
    const ctl = newCtl();
    if (!spec.thread) { kids.set(spec.pid, w); parents.set(spec.pid, spec.ppid); }
    // Its stop and continuation (SIGSTOP, SIGTSTP...; SIGCONT), on its stop word, as the SDK's controller has them: its
    // parent told (child-stop, child-cont).
    w.pause = new Int32Array(new SharedArrayBuffer(4));
    w.stopCont = (signum) => {
      const parent = kids.get(parents.get(spec.pid));
      if (signum === 18) { if (Atomics.load(w.pause, 0) === 1) { Atomics.store(w.pause, 0, 0); Atomics.notify(w.pause, 0); parent?.postMessage({ type: "child-cont", pid: spec.pid }); } if (w.handled?.has(18)) w.postMessage({ type: "signal", signal: 18 }); return; }
      if (signum !== 19 && w.handled?.has(signum)) return void w.postMessage({ type: "signal", signal: signum });
      if (Atomics.load(w.pause, 0) === 1) return;
      Atomics.store(w.pause, 0, 1);
      w.postMessage({ type: "stop" });
      parent?.postMessage({ type: "child-stop", pid: spec.pid, signal: ["SIGSTOP", "SIGTSTP", "SIGTTIN", "SIGTTOU"][signum - 19] });
    };
    w.onmessage = ({ data: m }) => {
      // (the signals it has handlers for: another process's kill-pid reaches them, as the SDK's controller has it)
      if (m.type === "signals") w.handled = new Set(m.signals);
      if (m.type === "out" || m.type === "exit" || m.type === "fallback" || m.type === "tty" || m.type === "signals" || m.type === "stdin-want") sink?.(m);
      else if (m.type === "error") sink?.({ type: "out", fd: 2, data: te.encode("[worker error] " + m.message + "\n") }), sink?.({ type: "exit", code: 70, signal: null });
      else if (m.type === "spawn") spawn({ ...m, parentWant: w.stdinWant, ttyUp: w.ttyUp }, m.port);
      else if (m.type === "spawnSync") spawnSync({ ...m, parentWant: w.stdinWant, ttyUp: w.ttyUp }, ctl);
      else if (m.type === "kill" && /^SIG(CONT|STOP|TSTP|TTIN|TTOU)$/.test(m.signal ?? "")) kids.get(m.pid)?.stopCont({ SIGCONT: 18, SIGSTOP: 19, SIGTSTP: 20, SIGTTIN: 21, SIGTTOU: 22 }[m.signal]);
      else if (m.type === "reap" || m.type === "kill") { stop(kids.get(m.pid)); kids.delete(m.pid); }
      // A detached child's end (as the SDK's controller has it): its Worker goes with it once its parent is gone.
      else if (m.type === "detached-exit") { w.detachedExit = true; if (parents.get(spec.pid) === 1) { stop(w); kids.delete(spec.pid); parents.delete(spec.pid); } }
      // No guest here: it has a shell in /bin and /usr/bin (what the guest emulation below answers for), nothing else.
      else if (m.type === "guest-which") answerCtl(ctl, { found: m.candidates.some((c) => /^\/(?:usr\/)?bin\/(?:sh|bash|dash)$/.test(c)) });
      // As the SDK's: a process here (its handler takes the signal, else it ends and its parent hears: child-exit), else
      // none (no guest here).
      else if (m.type === "kill-pid") {
        const pid = Math.abs(m.pid), k = kids.get(pid);
        if (k && m.signal && m.signum >= 18 && m.signum <= 22) k.stopCont(m.signum);
        else if (k && m.signal && k.handled?.has(m.signum)) k.postMessage({ type: "signal", signal: m.signum });
        // (node ignores SIGPIPE: a node process without a handler for it goes on)
        else if (k && m.signal && m.signum === 13 && k.spec?.runner !== "wasi") {}
        // (a spawnSync's child: its end the spawnSync's result, its parent blocked in it)
        else if (k && m.signal && syncKids.has(pid)) syncKids.get(pid)(m.signal);
        else if (k && m.signal) { const ppid = parents.get(pid); stop(k); kids.delete(pid); kids.get(ppid)?.postMessage({ type: "child-exit", pid, signal: m.signal }); }
        answerCtl(ctl, { errno: k ? 0 : 3 });
      }
      else if (m.type === "wasm-module") wasmModules[m.key] = m.module;
      else if (m.type === "reserve") reserve(w, ctl, m);
      else if (m.type === "trace") traces.push(Math.round(performance.now()) + " [" + m.pid + "] " + m.text);
      else if (m.type === "listen") listen(netId, m, ctl, w);
      // The inspector (src/inspector/process.js): its io Worker, on a host socket of its own, as the SDK's controller has it.
      else if (m.type === "inspector-open") inspectorOpen(netId, m, ctl, w);
      else if (m.type === "inspector-close") { const l = listens.get(m.req); listens.delete(m.req); if (l) { netw?.postMessage({ type: "host-unlisten", id: l.netId, port: l.port }); l.io?.terminate(); } }
      // /proc (src/proc-vfs.js), as the SDK's controller answers it
      else if (m.type === "proc-info") { const { type, ...x } = m; w.proc = { ...w.proc, ...x }; }
      else if (m.type === "proc") answerCtl(ctl, procQuery(m));
      else if (m.type === "crypto") webcrypto(m.calls).then((r) => answerCtl(ctl, r) || answerCtl(ctl, { error: { name: "NotSupportedError", message: "a WebCrypto result larger than ctl" } }));
      else if (m.type === "asset") asset(m.name).then((b) => answerCtl(ctl, { size: b.length }, b) || answerCtl(ctl, { error: "larger than ctl" }), (e) => answerCtl(ctl, { error: String(e?.message ?? e) }));
      // node-lib.json's chunks, as the SDK's controller answers them (in the form of the boot's sources)
      else if (m.type === "lib-chunk") asset(m.name).then((b) => { const x = indexed ? new Uint8Array(indexSources(b)) : b; return answerCtl(ctl, { size: x.length }, x) || answerCtl(ctl, { error: "larger than ctl" }); }, (e) => answerCtl(ctl, { error: String(e?.message ?? e) }));
      else if (m.type === "unlisten") { const p = listens.get(m.req); listens.delete(m.req); if (p !== undefined) netw?.postMessage({ type: "host-unlisten", id: netId, port: p.port }); }
      else if (typeof m.type === "string" && m.type.startsWith("unix-")) unix(w, m, ctl);
      // UDP between host processes (src/udp-socket.js), as the SDK's controller has it.
      else if (m.type === "udp-bind") answerCtl(ctl, udp.bind(w, m));
      else if (m.type === "udp-close") udp.close(w, m.sid);
      else if (m.type === "udp-send") { const r = udp.route(w, m); if (r) r[0].postMessage(r[1], [r[1].data.buffer]); }
      else if (m.type === "thread") {
        if (liveThreads >= maxThreads) m.port.postMessage({ type: "exit", code: 1, error: "ERR_WORKER_INIT_FAILED", reason: "host mode runs at most " + maxThreads + " worker threads at once (hostExec.maxThreads)" });
        else {
          liveThreads++; threadsMax = Math.max(threadsMax, liveThreads);
          const t = startNode({ argv: [EXEC, ...(m.execArgv ?? [])], env: m.env ?? {}, cwd: m.cwd, pid: spec.pid, ppid: spec.ppid, thread: m, proc }, m.port, null);
          threads.set(m.tid, t);
          proc.tids.set(m.tid, t);
        }
      }
      // A thread that ended: terminated at once by terminate() (or its process's end), else (its exit) once what was sent
      // to it before is done (drain, drained), or after a second, or with its process (its thread until then), its own
      // threads at once; no relay goes to it from now on (as the SDK's controller.ts #endThread). A WASIX program's wasm
      // thread at once.
      else if (m.type === "thread-end") {
        const t = threads.get(m.tid);
        if (t) liveThreads--;
        proc.tids.delete(m.tid);
        t?.then((x) => {
          const end = () => { x.terminate(); if (threads.get(m.tid) === t) threads.delete(m.tid); };
          // (terminate(), or its process's end: at once; a WASIX program's wasm thread too, which relays nothing)
          if (m.terminated || x.spec?.thread?.wasix) return end();
          for (const c of x.threads.values()) c.then((y) => y.terminate());
          x.addEventListener("message", ({ data }) => { if (data?.type === "drained") end(); });
          try { x.postMessage({ type: "drain" }); } catch { end(); }
          setTimeout(end, 1000);
        });
      }
      // A WASIX program's wasm thread (wasi-worker.js): a wasi Worker of the process's, its sessions its own,
      // ended with it as its worker_threads threads are (not counted against maxThreads).
      else if (m.type === "wasix-thread") { liveThreads++; threadsMax = Math.max(threadsMax, liveThreads); threads.set(m.tid, startNode({ argv: [], env: {}, cwd: "/", pid: spec.pid, ppid: spec.ppid, runner: "wasi", thread: { tid: m.tid, name: "wasix", wasix: true } }, m.port, null)); }
      // A port's message to another thread of the process: to that one while it is there, else to the one the receiving
      // end's inbox header says has it now, once one has it; back to the sending end's thread, once one has it (else this
      // one, or the main thread), when none has it in time (controller.ts #relay).
      else if (m.type === "relay") relay(m.tid, m.msg, m.transfer, 0);
    };
    const relay = (tid, msg, transfer, waited, bounced = false) => {
      // (the thread whose a mailbox is, by its header: -1 for none, -2 while the end is on its way to one)
      const owner = (sab) => { const whose = Atomics.load(new Int32Array(sab, 0, 6), 3), t = whose - 1 - msg.tag * msg.count; return whose === 0 ? -2 : t >= 0 && t < msg.count && proc.tids.has(t) ? t : -1; };
      const post = (t, m) => { const to = proc.tids.get(t); Promise.resolve(to).then((x) => (proc.tids.get(t) === to ? x.postMessage(m, transfer) : relay(-1, msg, transfer, waited, m.type !== "relay"))); };
      // (again once the end whose inbox sab is has a thread, 5 s at most)
      const later = (sab) => { const t0 = Date.now(), again = () => relay(-1, msg, transfer, waited + Math.max(1, Date.now() - t0), bounced), wa = Atomics.waitAsync(new Int32Array(sab, 0, 6), 3, 0, 5000 - waited); if (wa.async) wa.value.then(again); else again(); };
      if (bounced) {
        const t = msg?.back instanceof SharedArrayBuffer ? owner(msg.back) : -1;
        if (t >= 0) return post(t, { type: "relay-bounced", msg });
        if (t === -2 && waited < 5000) return later(msg.back);
        // (this Worker, or the main thread where this one is a thread that ended)
        return (spec.thread && !proc.tids.has(spec.thread.tid) ? proc.tids.get(0) : w).postMessage({ type: "relay-bounced", msg }, transfer);
      }
      if (tid >= 0 && proc.tids.has(tid)) return post(tid, { type: "relay", msg });
      if (msg?.box instanceof SharedArrayBuffer && (msg.hops ?? 0) <= 16) {
        const t = owner(msg.box);
        if (t >= 0) return post(t, { type: "relay", msg });
        if (t === -2 && waited < 5000) return later(msg.box);
      }
      relay(-1, msg, transfer, 0, true);
    };
    // worker_threads: this process's threads (Workers of their own) end with it: its exit, or its Worker stopped (stop).
    w.addEventListener("message", ({ data: m }) => { if (m.type === "exit" && !spec.thread) for (const t of threads.values()) t.then((x) => x.terminate()); });
    w.onerror = (e) => { sink?.({ type: "out", fd: 2, data: te.encode("[worker onerror] " + (e.message ?? e) + "\n") }); sink?.({ type: "exit", code: 70, signal: null }); };
    // Its host socket ends at its exit, or when its Worker is terminated (killed), as the SDK's controller retires it.
    let net = null, netClosed = false;
    closeNet = () => { if (netw && !netClosed) { netClosed = true; netw.postMessage({ type: "host-socket-close", id: netId }); } };
    if (netw) {
      const ch = new MessageChannel();
      netw.postMessage({ type: "host-socket", id: netId, port: ch.port1 }, [ch.port1]);
      net = ch.port2;
      w.addEventListener("message", ({ data: m }) => { if (m.type === "exit") closeNet(); });
    }
    // Its sessions end with it (exit, fallback or its Worker ended), as the SDK's controller detaches a retired Worker's.
    const { client, ...s } = await session();
    const tmp = tmpServer ? await session(tmpServer) : null;
    let detached = false;
    detach = () => { if (!detached) { detached = true; fsw.postMessage({ type: "detach", client }); if (tmp) tmpServer.postMessage({ type: "detach", client: tmp.client }); } };
    if (dead) { detach(); return w; }
    w.addEventListener("message", ({ data: m }) => { if (m.type === "exit" || m.type === "fallback") { detach(); unreserve(w); } });
    const mount = { prefix: "/workspace", ...s };
    const mounts = [mount, ...(tmp ? [{ prefix: "/tmp", session: tmp.session, events: tmp.events }] : [])];
    const topLevel = spec.ppid === 1 && !spec.thread;
    const thread = spec.thread ? { thread: { tid: spec.thread.tid, name: spec.thread.name } } : {};
    // ifaces: with a network, the guest's NIC as the SDK's controller reports it (its net Worker's default lease).
    w.postMessage({ type: "boot", protocol: 1, mounts, ctl, pids, memory: true, proc: true, boot: hostBoot, ...(cpus ? { cpus } : {}), ...(net ? { ifaces: [{ name: "eth0", address: "192.168.127.2", netmask: "255.255.255.0", mac: "52:54:00:12:34:56" }] } : {}), ...thread, ...(spec.ppid !== 1 || indexed ? { sources } : {}), ...(net ? { net } : {}), ...(sharedTree ? { tree: sharedTree } : {}), ...(addedTrees.length && !topLevel ? { trees: [...addedTrees] } : {}), wasmModules: { ...wasmModules }, wasi: true, ...(options ? { options } : {}), ...(stopWord ? { stop: stopWord.buffer } : {}) }, [...mounts.map((x) => x.events), ...(net ? [net] : [])]);
    const t = spec.thread;
    const layers = t ? (landlocks.get(spec.pid) ?? []) : spec[POD] ? [] : [...(landlocks.get(spec.ppid) ?? spec.landlockInherited ?? []), ...(spec.landlock ?? [])];
    if (!t && layers.length) landlocks.set(spec.pid, layers);
    const landlock = layers.length ? { landlock: layers, ...(!t && spec.landlock?.length ? { landlockNotice: spec.landlock.length } : {}) } : {};
    const startThread = t?.wasix ? { wasixThread: true } : t ? { thread: { envPort: t.envPort, envBoxes: t.envBoxes, initial: t.initial, threadIds: t.threadIds, bcPrefix: t.bcPrefix, ...(t.shareEnv ? { shareEnv: t.shareEnv } : {}), ...(t.nodeOptions !== undefined ? { nodeOptions: t.nodeOptions } : {}) } } : {};
    w.postMessage({ type: "start", argv: spec.argv, env: spec.env, cwd: spec.cwd, pid: spec.pid, ppid: spec.ppid, stdin: spec.stdin ?? null, port, relay: true, ...(spec.thread ? {} : { stopWord: w.pause.buffer }), ...(spec.wasm ? { wasm: spec.wasm, ...(spec.memoryMB ? { memoryMB: spec.memoryMB, what: spec.what } : {}) } : {}), ...(spec.ipc !== undefined ? { ipc: spec.ipc } : {}), ...(spec.fds ? { fds: spec.fds } : {}), ...(spec.files ? { files: spec.files } : {}), ...(spec.detached ? { detached: true } : {}), ...(spec.outCredit ? { outCredit: spec.outCredit } : {}), ...(spec.signals ? { signals: spec.signals } : {}), ...(spec.tty ? { tty: spec.tty, ...(spec.size ? { size: spec.size } : {}) } : {}), ...(rootFiles ? { rootFiles } : {}), ...(addedTrees.length && topLevel ? { trees: [...addedTrees] } : {}), ...spec.shim, ...(spec.stdinDemand ? { stdinDemand: true } : {}), ...landlock, ...startThread }, [...(port ? [port] : []), ...(t && !t.wasix ? [t.envPort, ...(t.initialTransfer ?? [])] : [])]);
    return w;
  };
  // An answer a process waits for in its ctl (listen, unix-listen, an asset's with its bytes).
  const answerCtl = (ctl, res, bytes) => {
    const json = te.encode(JSON.stringify(res));
    if (!ctlRoom(ctl, 4 + json.length + (bytes?.length ?? 0))) return false;
    new DataView(ctl).setUint32(8, json.length, true);
    new Uint8Array(ctl, 12).set(json);
    if (bytes) new Uint8Array(ctl, 12 + json.length).set(bytes);
    const flag = new Int32Array(ctl, 0, 2);
    Atomics.store(flag, 0, 1);
    Atomics.notify(flag, 0);
    return true;
  };
  // Unix sockets between host processes (src/unix-socket.js), as the SDK's controller has them: listeners by key,
  // a MessageChannel between the two Workers per connection, the survivor told when a process goes.
  const unixListeners = new Map(); // key -> { w, req }
  const unixConns = new Map(); // cid -> [w, w] (null: an end passed to another process, until it adopts it)
  const unixEarly = new Map(); // cid -> w: an adopt that came before its pass
  let nextUnix = 0;
  const unix = (w, m, ctl) => {
    if (m.type === "unix-listen") {
      const req = ++nextUnix;
      unixListeners.set(m.key, { w, req });
      answerCtl(ctl, { req });
    } else if (m.type === "unix-unlisten") {
      for (const [k, l] of unixListeners) if (l.w === w && l.req === m.req) unixListeners.delete(k);
    } else if (m.type === "unix-connect") {
      const l = unixListeners.get(m.key);
      if (!l) return w.postMessage({ type: "unix-connected", id: m.id, error: "ECONNREFUSED" });
      const cid = ++nextUnix, ch = new MessageChannel();
      unixConns.set(cid, [w, l.w]);
      l.w.postMessage({ type: "unix-accept", req: l.req, cid, port: ch.port1 }, [ch.port1]);
      w.postMessage({ type: "unix-connected", id: m.id, cid, port: ch.port2 }, [ch.port2]);
    } else if (m.type === "unix-close") { unixConns.delete(m.cid); unixEarly.delete(m.cid); }
    else if (m.type === "unix-pass" || m.type === "unix-adopt") {
      const ends = unixConns.get(m.cid);
      if (!ends) return;
      if (m.type === "unix-pass") {
        const i = ends.indexOf(w);
        if (i >= 0) { ends[i] = unixEarly.get(m.cid) ?? null; unixEarly.delete(m.cid); }
      } else {
        const i = ends.indexOf(null);
        if (i >= 0) ends[i] = w; else unixEarly.set(m.cid, w);
      }
    }
  };
  // A process's Worker ends: its listens with it, the other ends of its connections are told.
  const udp = udpPorts();
  const stop = (w) => {
    if (!w) return;
    udp.gone(w);
    for (const [k, l] of unixListeners) if (l.w === w) unixListeners.delete(k);
    for (const [cid, x] of unixEarly) if (x === w) unixEarly.delete(cid);
    for (const [cid, ends] of unixConns) {
      if (!ends.includes(w)) continue;
      unixConns.delete(cid);
      ends.find((x) => x && x !== w)?.postMessage({ type: "unix-gone", cid });
    }
    // Its threads with it, as the SDK's controller retires them with their process (a kill, a reap).
    for (const t of w.threads?.values() ?? []) { liveThreads--; t.then((x) => x.terminate()); }
    w.threads?.clear();
    w.terminate();
  };
  // listen: only the net Worker here (no guest, no agent); the answer goes into the process's ctl.
  const listens = new Map();
  let nextListen = 0;
  const listen = (id, m, ctl, w) => {
    const req = ++nextListen;
    const answer = (res) => answerCtl(ctl, res);
    if (!netw) return answer({ error: -95 });
    const h = ({ data }) => {
      if (data.type !== "host-listen" || data.req !== req) return;
      netw.removeEventListener("message", h);
      if (data.error) return answer({ error: -98 });
      listens.set(req, { port: data.port, address: m.address, w });
      answer({ port: data.port, req });
    };
    netw.addEventListener("message", h);
    netw.postMessage({ type: "host-listen", req, id, port: m.port });
  };
  const inspectorOpen = (netId, m, ctl, w) => {
    if (!netw) return answerCtl(ctl, { error: -95 });
    const io = new Worker(new URL("../dist/inspector-worker.js", import.meta.url));
    const ioId = netId + "/inspector", ch = new MessageChannel(), req = ++nextListen;
    netw.postMessage({ type: "host-socket", id: ioId, port: ch.port1 }, [ch.port1]);
    let stopped = false;
    const stop = () => { if (stopped) return; stopped = true; io.terminate(); netw.postMessage({ type: "host-socket-close", id: ioId }); };
    (w.inspectorStops ??= []).push(stop);
    const h = ({ data }) => {
      if (data.type !== "host-listen" || data.req !== req) return;
      netw.removeEventListener("message", h);
      if (data.error) { stop(); return answerCtl(ctl, { error: -98 }); }
      listens.set(req, { port: data.port, address: m.address, w, netId: ioId, io });
      io.onmessage = ({ data: d }) => { if (d.type === "started") answerCtl(ctl, { port: data.port, req }); else { stop(); answerCtl(ctl, { error: -95 }); } };
      io.postMessage({ type: "start", net: ch.port2, debuggee: m.channel, mailbox: m.mailbox, uuid: m.uuid, address: m.address, port: data.port, req, target: m.target, version: m.version }, [ch.port2, m.channel]);
    };
    netw.addEventListener("message", h);
    netw.postMessage({ type: "host-listen", req, id: ioId, port: m.port });
  };
  // A read of /proc: the processes that reported their proc-info (not threads), one of them, the listening sockets.
  const procQuery = (m) => {
    const procs = [...kids].filter(([, k]) => k.proc && workers.has(k) && !k.spec?.thread);
    if (m.op === "pids") return { pids: procs.map(([pid]) => pid) };
    if (m.op === "get") {
      const k = procs.find(([pid]) => pid === m.pid)?.[1];
      return k ? { proc: { pid: m.pid, ppid: parents.get(m.pid) ?? 1, uid: 0, gid: 0, argv: k.proc.argv ?? [], env: k.proc.env ?? {}, cwd: k.proc.cwd ?? "/", start: k.proc.start } } : {};
    }
    return { sockets: [...listens].filter(([, l]) => workers.has(l.w)).map(([req, l]) => ({ address: l.address, port: l.port, pid: l.w.spec.pid, uid: 0, inode: 0x100000 + req })) };
  };
  // An asset file next to the Worker a process asks for (worker.js host.codecWasm, host-node.js's chunks: src/lazy.js,
  // node-lib.json's), as the SDK's controller fetches it.
  const assets = new Map();
  const asset = (name) => {
    if (!["sqlite3.wasm", "brotli.wasm", "zstd.wasm"].includes(name) && !/^host-node-[a-z0-9-]+\.js$/.test(name) && !/^node-lib-[a-z0-9-]+\.json$/.test(name)) return Promise.reject(new Error("not an asset of host-exec's"));
    const url = new URL(name, new URL(workerUrl, import.meta.url)).href;
    // missingAssets: files a deployment left out (the chunk-missing cases)
    if (missingAssets.includes(name)) return Promise.reject(new Error(url + ": HTTP 404"));
    if (!assets.has(name)) assets.set(name, fetch(url).then(async (r) => { if (!r.ok) throw new Error(url + ": HTTP " + r.status); return new Uint8Array(await r.arrayBuffer()); }));
    return assets.get(name);
  };
  // A host process's synchronous WebCrypto calls (impl-crypto.js webcryptoRun's, as the SDK's controller runs them).
  const WEBCRYPTO_OPS = ["importKey", "exportKey", "generateKey", "sign", "verify", "encrypt", "decrypt", "deriveBits"];
  const b64 = (buf) => { const u = new Uint8Array(buf); let s = ""; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); };
  const importedKeys = new Map();
  const importKey = async (args) => {
    const [format, data, ...rest] = args;
    let id = format + " " + JSON.stringify(rest) + " ";
    if (format === "jwk") id += JSON.stringify(data);
    else { const u = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data); for (let i = 0; i < u.length; i += 0x2000) id += String.fromCharCode.apply(null, u.subarray(i, i + 0x2000)); }
    let k = importedKeys.get(id);
    if (k) importedKeys.delete(id);
    else k = await crypto.subtle.importKey(...args);
    importedKeys.set(id, k);
    if (importedKeys.size > 32) importedKeys.delete(importedKeys.keys().next().value);
    return k;
  };
  const webcrypto = async (calls) => {
    if (!globalThis.crypto?.subtle) return { error: { name: "NotSupportedError", message: "this page has no WebCrypto (crypto.subtle)" } };
    try {
      const out = [];
      const arg = (a) => {
        if (!a || typeof a !== "object" || ArrayBuffer.isView(a) || a instanceof ArrayBuffer || Array.isArray(a) || a instanceof CryptoKey) return a;
        if ("ref" in a) {
          if (a.part !== undefined && a.part !== "publicKey" && a.part !== "privateKey") throw new TypeError("not a key pair's half: " + a.part);
          return a.part ? out[a.ref][a.part] : out[a.ref];
        }
        return Object.fromEntries(Object.entries(a).map(([k, v]) => [k, arg(v)]));
      };
      for (const c of calls) {
        if (!WEBCRYPTO_OPS.includes(c.op)) throw new TypeError("not a WebCrypto call: " + c.op);
        const args = c.args.map(arg);
        out.push(await (c.op === "importKey" ? importKey(args) : crypto.subtle[c.op](...args)));
      }
      return { results: out.map((r) => (r instanceof ArrayBuffer ? { b64: b64(r) } : typeof r === "boolean" || (r && r.kty) ? r : null)) };
    } catch (e) { return { error: { name: e?.name ?? "Error", message: String(e?.message ?? e) } }; }
  };
  /** A connection from the page to the net Worker (as pod.fetch and previews): a MessagePort, packages/net-worker. */
  const inbound = () => {
    const ch = new MessageChannel();
    netw.postMessage({ type: "inbound", port: ch.port2 }, [ch.port2]);
    return ch.port1;
  };
  // A program on a terminal of the guest's (spec.pty, node-pty's substitute): no guest here either, so a stand-in for
  // the cases, as a shell on a terminal would answer: a prompt, its input echoed and taken by lines ("size": rows and
  // columns, a resize's too; "flood <n>": n bytes of output, sent as the owner takes them, at most 64 KB ahead of its
  // out-acks, then the most it was ahead; "exit <n>"), CR LF line ends; a kill ends it by the signal.
  const ptyGuest = (spec, port) => {
    let { cols, rows } = spec.pty, ahead = 0, most = 0, done = false, line = "";
    const takes = [];
    const ptd = new TextDecoder();
    const send = (s) => { if (done) return; const data = te.encode(s); ahead += data.length; most = Math.max(most, ahead); port.postMessage({ type: "out", fd: 1, data }); };
    const end = (code, signal = null) => { if (done) return; done = true; for (const t of takes.splice(0)) t(); port.postMessage({ type: "exit", code, signal }); };
    const flood = async (n) => {
      most = ahead;
      for (let sent = 0; sent < n && !done; sent += 4096) {
        while (ahead >= 65536 && !done) await new Promise((r) => takes.push(r));
        send("x".repeat(Math.min(4096, n - sent)));
      }
      send("\r\nflooded " + n + ", at most " + (most <= 65536 + 4096 ? "the window" : most) + " ahead\r\n$ ");
    };
    const command = (l) => {
      const [c, a] = l.trim().split(" ");
      if (c === "size") send(rows + " " + cols + "\r\n$ ");
      else if (c === "exit") end(Number(a));
      else if (c === "flood") void flood(Number(a));
      else send("sh: " + c + ": not found\r\n$ ");
    };
    port.onmessage = ({ data: x }) => {
      if (x.type === "out-ack") { ahead -= x.bytes; for (const t of takes.splice(0)) t(); }
      else if (x.type === "resize") { cols = x.cols; rows = x.rows; }
      else if (x.type === "kill") end(null, x.signal);
      else if (x.type === "stdin") for (const ch of ptd.decode(x.data)) { if (ch === "\r" || ch === "\n") { send("\r\n"); command(line); line = ""; } else { line += ch; send(ch); } }
    };
    send("$ ");
  };
  const guest = (spec, port) => {
    if (spec.pty) return ptyGuest(spec, port);
    // No guest here: what sh says for a missing command.
    const send = (m) => port.postMessage(m);
    send({ type: "out", fd: 2, data: te.encode("sh: " + spec.file + ": not found" + (spec.reason ? " (host: " + spec.reason + ")" : "") + "\n") });
    send({ type: "exit", code: 127, signal: null });
  };
  const detachedKids = new Set();
  // spawnSync's node and wasi children: pid -> their end by another process's kill (as the SDK's controller has it).
  const syncKids = new Map();
  const spawn = (m, port) => { if (m.detached) detachedKids.add(m.pid); return m.runner === "node" || m.runner === "wasi" ? startNode(m, port, null) : guest(m, port); };
  // spawnSync: this side collects the child's output, then writes the result into the parent's ctl and wakes it.
  const spawnSync = (m, ctl) => {
    // installTool (worker.js): podInstall's process, with the parent's layers as this side has them, as the SDK's
    // controller's #installTool
    if (m.installTool) {
      const t = m.installTool, argv = [EXEC, "-e", POD_INSTALL, JSON.stringify(t.home === toolsHome ? landlocks.get(m.ppid) ?? m.landlockInherited ?? [] : []), WPM_DIR, toolsHome, String(t.key)];
      const env = { PATH: "/usr/local/bin:/usr/bin:/bin" };
      for (const [k, v] of Object.entries(m.env ?? {})) if (POD_ENV.test(k)) env[k] = v;
      m = { type: "spawnSync", pid: m.pid, ppid: m.ppid, runner: "node", file: EXEC, argv, guestArgv: argv, env, cwd: "/", stdio: ["ignore", "ignore", "pipe"], parentWant: m.parentWant, ttyUp: m.ttyUp, [POD]: true };
    }
    let ch = new MessageChannel(), done = false;
    const segs = [], chunks = [];
    let stdin = m.stdin, fed = null;
    if ((m.runner === "node" || m.runner === "wasi") && !stdin && m.stdio[0] !== "ignore" && m.stdio[0] !== "inherit") {
      stdin = PipeWriter.create(Math.max(16, m.input?.length ?? 0));
      const pw = (fed = new PipeWriter(stdin));
      (m.input ? pw.write(m.input) : Promise.resolve()).then(() => pw.close());
    }
    // A host child that falls back: again in the guest when it may (rerun), else exit 70 (as the SDK's controller).
    const onReport = ({ data: x }) => {
      if (x.type === "stdin-want") return m.parentWant?.(x.bytes);
      // (its terminal's raw mode: its parent's terminal's, as the SDK's controller has it)
      if (x.type === "tty") return m.ttyUp?.(x);
      if (x.type === "fallback") {
        stop(kids.get(m.pid));
        kids.delete(m.pid);
        if (x.rerun) { fed = null; ch.port1.close(); ch = new MessageChannel(); ch.port1.onmessage = onReport; return guest({ ...m, runner: "guest", argv: m.guestArgv ?? m.argv }, ch.port2); }
        const msg = te.encode("webpod: " + x.reason + "; this program needs regular node (WEBPOD_NODE=guest)\n");
        if (m.stdio[2] === "pipe" || m.stdio[2] === "inherit" || m.stdio[2]?.fd) { segs.push([m.stdio[2] === "pipe" ? 2 : -(m.stdio[2]?.fd ?? 2), msg.length]); chunks.push(msg); }
        return onReport({ data: { type: "exit", code: 70, signal: null } });
      }
      if (x.type === "out") {
        // (an fd of the parent's: -its number)
        const k = m.stdio[x.fd] === "pipe" ? x.fd : m.stdio[x.fd] === "inherit" ? -x.fd : m.stdio[x.fd]?.fd ? -m.stdio[x.fd].fd : 0;
        if (k) { segs.push([k, x.data.length]); chunks.push(x.data); }
      } else if (x.type === "exit") {
        if (done) return;
        done = true;
        syncKids.delete(m.pid);
        ch.port1.close();
        stop(kids.get(m.pid));
        kids.delete(m.pid);
        // (what a host child left of its input in the pipe: a stdin file's offset, as the SDK's)
        let json = te.encode(JSON.stringify({ pid: m.pid, status: x.code, signal: x.signal, segs, ...(fed ? { stdinLeft: fed.cap - fed.free() } : {}) }));
        // As the SDK's: what does not fit in ctl (its most) is ENOBUFS, without the output.
        if (!ctlRoom(ctl, 4 + json.length + chunks.reduce((t, c) => t + c.length, 0))) {
          json = te.encode(JSON.stringify({ pid: m.pid, status: x.code, signal: x.signal, segs: [], error: -105 }));
          chunks.length = 0;
        }
        const u8 = new Uint8Array(ctl, 8), dv = new DataView(ctl);
        dv.setUint32(8, json.length, true);
        u8.set(json, 4);
        let off = 4 + json.length;
        for (const c of chunks) { u8.set(c, off); off += c.length; }
        const flag = new Int32Array(ctl, 0, 2);
        Atomics.store(flag, 0, 1);
        Atomics.notify(flag, 0);
      }
    };
    ch.port1.onmessage = onReport;
    if (m.runner === "node" || m.runner === "wasi") {
      syncKids.set(m.pid, (signal) => onReport({ data: { type: "exit", code: null, signal } }));
      startNode({ ...m, stdin }, ch.port2, null);
    } else guest(m, ch.port2);
  };

  const td = new TextDecoder();
  /**
   * Runs one top-level host process: { code, signal, stdout, stderr, ms, events, fallback? }. shim: what the SDK's
   * shim bridge passes and sends, { tty, size, stdinDemand, stdinOpen, control: [[stdout text, message],...] }: with
   * stdinDemand, stdin is written only as stdin-want asks for it; with stdinOpen it does not end; each control message
   * goes to the Worker once stdout contains its text (a signal: the process's signal word first, as the SDK's shim
   * writes it). events: the Worker's tty / signals / fallback messages and the first stdin-want. ipc: messages for an
   * IPC channel to it, as the SDK's pod.spawn(..., { ipc: true }) gives one (its start's ipc and port, NODE_CHANNEL_FD),
   * sent at its start; then the result's ipc is what it sent (lines of JSON), and "end" once it ended the channel.
   */
  const run = async ({ argv, env = {}, cwd = "/workspace", stdin = null, timeoutMs = 30000, shim = null, ipc = null }) => {
    const pid = Atomics.add(new Int32Array(pids), 0, 1);
    let sab = null, pending = null, pw = null;
    if (stdin !== null) {
      sab = PipeWriter.create(1 << 16);
      pw = new PipeWriter(sab);
      if (shim?.stdinDemand) pending = te.encode(stdin);
      // (stdinOpen: not ended, a terminal's)
      else pw.write(te.encode(stdin)).then(() => shim?.stdinOpen || pw.close());
    }
    const out = { 1: [], 2: [] };
    const events = [];
    const control = [...(shim?.control ?? [])];
    let word = null;
    const t0 = performance.now();
    let w;
    const text = (l) => td.decode(l.reduce((a, b) => { const c = new Uint8Array(a.length + b.length); c.set(a); c.set(b, a.length); return c; }, new Uint8Array(0)));
    const { control: _, stdinOpen: _open, ...start } = shim ?? {};
    const channel = ipc ? new MessageChannel() : null, got = [];
    let partial = "";
    for (const m of ipc ?? []) { const data = te.encode(JSON.stringify(m) + "\n"); channel.port1.postMessage({ type: "ipc", data }, [data.buffer]); }
    const result = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ code: null, signal: "timeout" }), timeoutMs);
      const report = (m) => {
        if (m.type === "out") {
          out[m.fd]?.push(m.data);
          const s = text(out[1]);
          // (a signal: the process's signal word first, as the SDK's shim writes it)
          while (control.length && s.includes(control[0][0])) { const c = control.shift()[1]; if (c.type === "signal" && word) { Atomics.store(word, 0, c.signal); Atomics.add(word, 1, 1); Atomics.notify(word, 1); } w?.postMessage(c); }
        } else if (m.type === "stdin-want") {
          if (!events.some((e) => e.type === "stdin-want")) events.push({ type: "stdin-want" });
          if (pending) { const chunk = pending.subarray(0, m.bytes); pending = pending.subarray(chunk.length); pw.write(chunk).then(() => { if (!pending.length) pw.close(); }); }
        } else if (m.type === "exit") { clearTimeout(timer); resolve({ code: m.code, signal: m.signal }); }
        else if (m.type === "fallback") { events.push(m); clearTimeout(timer); resolve({ code: null, signal: null, fallback: { reason: m.reason, rerun: m.rerun } }); }
        else if (m.type === "signals" && m.word) { word = new Int32Array(m.word); events.push({ type: "signals", signals: m.signals, word: true }); }
        else events.push(m);
      };
      // With an IPC channel it reports on its port, as a host process's child does; the channel's frames come there too.
      if (channel) channel.port1.onmessage = ({ data: m }) => {
        if (m.type === "ipc-end") got.push("end");
        else if (m.type !== "ipc") report(m);
        else {
          const lines = (partial + td.decode(m.data, { stream: true })).split("\n");
          partial = lines.pop();
          got.push(...lines.map((l) => JSON.parse(l)));
        }
      };
      const ipcEnv = channel ? { NODE_CHANNEL_FD: "3", NODE_CHANNEL_SERIALIZATION_MODE: "json" } : {};
      toolsHome = env.WPM_HOME ?? (env.HOME ?? "/root") + "/.webpod";
      startNode({ argv, env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/root", ...env, ...ipcEnv }, cwd, pid, ppid: 1, stdin: sab, shim: start, ...(channel ? { ipc: 3 } : {}) }, channel?.port2 ?? null, report).then((x) => { w = x; });
    });
    channel?.port1.close();
    const ms = Math.round(performance.now() - t0);
    // WEBPOD_HOST_PROFILE: its console.profile reaches the DevTools client before the Worker ends.
    if (env.WEBPOD_HOST_PROFILE) { console.log("[profile] exit " + pid); await new Promise((r) => setTimeout(r, 3000)); }
    stop(w);
    return { ...result, stdout: text(out[1]), stderr: text(out[2]), ms, events, ...(ipc ? { ipc: got } : {}) };
  };
  const close = () => { for (const w of workers) w.terminate(); fsw.terminate(); netw?.terminate(); };
  // The 9P server's sessions not detached yet (the processes still running).
  const sessions = () => { const r = reply("sessions"); fsw.postMessage({ type: "sessions" }); return r.then((x) => x.n); };
  // The 9P requests it answered so far (a case's maxRequests).
  const requests = () => { const r = reply("requests"); fsw.postMessage({ type: "requests" }); return r.then((x) => x.n); };
  // live: the Workers not terminated yet (processes and threads), the processes of the table, the threads running.
  const live = () => ({ workers: workers.size, kids: kids.size, threads: liveThreads, running: [...workers].map((w) => w.spec.pid + (w.spec.thread ? "/" + w.spec.thread.tid : "") + " " + (w.spec.argv ?? []).slice(0, 3).join(" ")) });
  return { run, close, traces, inbound, sessions, requests, live, threads: () => ({ max: threadsMax, limit: maxThreads }), setRootFiles: (files) => { rootFiles = files; }, podCa: () => (netw ? new Promise((resolve) => (caWaiters.push(resolve), netw.postMessage({ type: "ca" }))) : Promise.resolve("")), addTree: (buf) => { const s = new SharedArrayBuffer(buf.byteLength); new Uint8Array(s).set(new Uint8Array(buf)); addedTrees.push(s); } };
}
