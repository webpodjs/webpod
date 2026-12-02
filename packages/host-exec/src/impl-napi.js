// process.dlopen (design §10): a native addon cannot load in host mode, so known napi-rs / wasm-bindgen
// addons are replaced by the same version of their wasm build (substitutes.js NAPI, fetched into its cache on
// first use: host.wasmPackage); any other .node is HostUnsupported. The user's node_modules and lockfile stay
// untouched, so regular node still loads the native .node.
import { impls } from "./impls.js";
import { NAPI } from "./substitutes.js";

const base = impls.process_methods;
impls.process_methods = (ctx, b, ref) => {
  const out = base(ctx, b, ref);
  const Module = () => ctx.requireBuiltin("internal/modules/cjs/loader").Module;
  const vfs = ctx.host.vfs;
  const td = new TextDecoder();
  const readText = (path) => { const fd = vfs.open(path, 0, 0); try { return td.decode(vfs.readAll(fd)); } finally { vfs.close(fd); } };
  const fail = (filename, why) => {
    const e = ctx.unsupported?.("native addon " + filename + ": " + why) ?? new Error("webpod: native addon " + filename + " cannot load in host mode: " + why + " (WEBPOD_NODE=guest runs it on regular node)");
    e.code ??= "ERR_DLOPEN_FAILED";
    return e;
  };
  out.dlopen = (module, filename) => {
    const hit = NAPI.find(([re]) => re.test(filename));
    if (!hit) throw fail(filename, "no wasm substitute");
    const [, pkg, entry, loader] = hit;
    const { version } = JSON.parse(readText(filename.slice(0, filename.lastIndexOf("/")) + "/package.json"));
    const got = ctx.host.wasmPackage(pkg, version);
    if (!got.dir) throw fail(filename, got.reason);
    const path = got.dir + "/" + entry;
    // A wasm build this host-exec cannot run (rolldown's before 1.3.4: its loader needs @napi-rs/wasm-runtime, which
    // is not fetched with it) is no native addon either: the process runs in the guest when it may (fail's
    // HostUnsupported, also as the cause the package's loader chains).
    try {
      module.exports = loader === "napi-rs" ? loadNapiRs(ctx, Module(), path, readText) : loader === "lightningcss" ? loadLightningcss(ctx, Module(), path, readText) : Module()._load(path, null, false);
    } catch (e) {
      throw fail(filename, "its wasm build " + pkg + "@" + version + " does not load here (" + String(e?.message ?? e).replace(/^webpod: /, "").split("\n")[0] + ")");
    }
  };
  return out;
};

// A compiled WebAssembly.Module for a file, shared by the processes of the page (ctx.host.wasmModule: the
// controller keeps the Modules it is given and hands them to the processes it starts), keyed by path, size
// and mtime. Without it, every process compiles the 13-16 MB addons again.
function wasmModuleOf(ctx, path, read) {
  const compile = () => new WebAssembly.Module(read());
  if (!ctx.host.wasmModule) return compile();
  const st = ctx.host.vfs.stat(path, true);
  return ctx.host.wasmModule(path + ":" + st.size + ":" + st.mtimeMs, compile);
}

// A CommonJS module compiled from patched source (line numbers kept), as Module._load would.
function compilePatched(ctx, Module, path, src) {
  const m = new Module(path, null);
  m.filename = path;
  m.paths = Module._nodeModulePaths(path.slice(0, path.lastIndexOf("/")));
  m._compile(src, path);
  m.loaded = true;
  return m.exports;
}

// lightningcss-wasm's node entry, with its Module from the shared cache.
function loadLightningcss(ctx, Module, path, readText) {
  let src = readText(path);
  const read = /var wasmBytes = (import_fs\.default\.readFileSync\(new URL\("lightningcss_node\.wasm", import_meta_url\)\));\s*var wasmModule = new WebAssembly\.Module\(wasmBytes\);/;
  if (!read.test(src)) return Module._load(path, null, false);
  const key = Symbol.for("webpod.napi.module");
  globalThis[key] = (read) => wasmModuleOf(ctx, path.slice(0, path.lastIndexOf("/")) + "/lightningcss_node.wasm", read);
  src = src.replace(read, (m, call) => "var wasmModule = globalThis[Symbol.for(\"webpod.napi.module\")](() => " + call + ");" + "\n".repeat(m.split("\n").length - 1));
  return compilePatched(ctx, Module, path, src);
}

// napi-rs's generated loader for node (<name>.wasi.cjs) runs the addon on node:wasi (ours: impl-wasi.js) and
// its threads on node:worker_threads, each thread a node Worker running wasi-worker.mjs with node's own WASI.
// Here a thread is a Web Worker (ctx.host.threadWorker) running the package's browser thread script
// (wasi-worker-browser.mjs, self-contained), whose WASI proxies file system calls to this thread with the
// emnapi fs-proxy protocol; they are served by this process's fs module. The loader source is patched in
// two places (worker_threads, and the onCreateWorker message hook), line numbers kept.
function loadNapiRs(ctx, Module, path, readText) {
  const dir = path.slice(0, path.lastIndexOf("/"));
  let src = readText(path);
  const hook = /worker\.onmessage = \(\{ data \}\) => \{\s*__wasmCreateOnMessageForFsProxy\(__nodeFs\)\(data\);\s*\};/;
  if (!src.includes('require("node:worker_threads")') || !hook.test(src)) throw new Error("webpod: unexpected napi-rs loader " + path);
  if (!src.includes('require("node:wasi")')) throw new Error("webpod: unexpected napi-rs loader " + path);
  src = src.replace('require("node:worker_threads")', "__webpod_threads").replace('require("node:wasi")', "__webpod_threads.wasi").replace(hook, (m) => "worker.__webpodFsProxy = __wasmCreateOnMessageForFsProxy(__webpod_threads.fs(__nodeFs));" + "\n".repeat(m.split("\n").length - 1));
  const threads = napiRsThreads(ctx, readText(dir + "/wasi-worker-browser.mjs"));
  // node:wasi without its ExperimentalWarning: the WASI here is an implementation detail of the substitute (the
  // native addon prints nothing). Node warns once per feature, so a program's own node:wasi stays silent too.
  const emitWarning = ctx.process.emitWarning;
  ctx.process.emitWarning = () => {};
  try { threads.wasi = ctx.requireBuiltin("wasi"); } finally { ctx.process.emitWarning = emitWarning; }
  const key = Symbol.for("webpod.napi-rs.threads");
  globalThis[key] = threads;
  // The addon's Module from the shared cache (emnapi takes a Module as well as bytes).
  const wasmRead = "const __wasmFile = __nodeFs.readFileSync(__wasmFilePath);";
  if (src.includes(wasmRead)) { threads.module = (p, read) => wasmModuleOf(ctx, p, read); src = src.replace(wasmRead, "const __wasmFile = __webpod_threads.module(__wasmFilePath, () => __nodeFs.readFileSync(__wasmFilePath));"); }
  src = "const __webpod_threads = globalThis[Symbol.for(\"webpod.napi-rs.threads\")];" + src;
  const exports = compilePatched(ctx, Module, path, src);
  // The loader stamps its target on the exports; the package's own loader stamps the native one it asked for.
  if (exports.__napiBindingTarget === "wasm32-wasi") delete exports.__napiBindingTarget;
  return exports;
}

// What the napi-rs loader takes from node:worker_threads: Worker, with node's event API over a Web Worker.
function napiRsThreads(ctx, threadScript) {
  let nextId = 0;
  class Worker {
    constructor() {
      this.threadId = ++nextId;
      this.listeners = new Map();
      this.refd = false;
      this.w = ctx.host.threadWorker(threadScript);
      const dbg = ctx.host.env.WEBPOD_NAPI_DEBUG ? (...a) => ctx.host.write(2, "[napi thread " + this.threadId + "] " + a.join(" ") + "\n") : null;
      this.dbg = dbg;
      dbg?.("created");
      // Proxied fs calls are answered at once (the thread is blocked on them); the rest runs as a loop callback.
      this.w.onmessage = (e) => {
        this.dbg?.("message", JSON.stringify(e.data?.__emnapi__?.type ?? (e.data?.__fs__ ? "fs " + e.data.__fs__.type : Object.keys(e.data ?? {}))));
        if (e.data && e.data.__fs__) { this.__webpodFsProxy?.(e); return; }
        ctx.loop.callback(() => this.emit("message", e.data));
      };
      this.w.onerror = (e) => { e.preventDefault?.(); ctx.loop.callback(() => this.emit("error", e.error ?? new Error(e.message ?? "worker error"))); };
      this.w.onmessageerror = (e) => ctx.loop.callback(() => this.emit("messageerror", e));
    }
    on(type, f) { const l = this.listeners.get(type) ?? []; l.push(f); this.listeners.set(type, l); return this; }
    addListener(type, f) { return this.on(type, f); }
    once(type, f) { const g = (...a) => { this.off(type, g); f(...a); }; return this.on(type, g); }
    off(type, f) { const l = this.listeners.get(type); if (l) { const i = l.indexOf(f); if (i >= 0) l.splice(i, 1); } return this; }
    removeListener(type, f) { return this.off(type, f); }
    emit(type, ...a) { for (const f of [...(this.listeners.get(type) ?? [])]) f(...a); }
    postMessage(m, transfer) { this.dbg?.("post", JSON.stringify(m?.__emnapi__?.type ?? Object.keys(m ?? {}))); this.w.postMessage(m, transfer); }
    // A pool thread does not keep the process alive (node: unref'd workers); a busy one is waited for by the
    // addon's own promise / threadsafe-function refs.
    ref() { if (!this.refd) { this.refd = true; ctx.loop.ref(); } }
    unref() { if (this.refd) { this.refd = false; ctx.loop.unref(); } }
    terminate() { this.unref(); this.w.terminate(); ctx.loop.later?.(() => this.emit("exit", 1)); return Promise.resolve(1); }
  }
  // fs for the threads' proxied calls. The protocol sends results as JSON and has the thread revive them
  // with memfs's classes, chosen by which export of this fs object is their constructor: so stats and
  // dirents go out as instances of the two classes exported here (memfs answers isFile() & co. from mode).
  class Stats {}
  class Dirent {}
  const S_IFDIR = 0o040000, S_IFLNK = 0o120000, S_IFREG = 0o100000;
  const fs = (nodeFs) => new Proxy(nodeFs, {
    get(t, k) {
      if (k === "Stats") return Stats;
      if (k === "Dirent") return Dirent;
      if (k === "statSync" || k === "lstatSync" || k === "fstatSync") return (...a) => { const r = t[k](...a); return r && Object.assign(Object.create(Stats.prototype), { ...r }); };
      if (k === "readdirSync") {
        return (p, opts) => {
          const r = t.readdirSync(p, opts);
          if (!opts?.withFileTypes) return r;
          return r.map((d) => Object.assign(Object.create(Dirent.prototype), { name: d.name, path: d.parentPath ?? d.path, mode: d.isDirectory() ? S_IFDIR : d.isSymbolicLink() ? S_IFLNK : S_IFREG }));
        };
      }
      return t[k];
    },
  });
  return { Worker, fs };
}
