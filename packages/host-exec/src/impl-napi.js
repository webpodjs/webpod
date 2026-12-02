// process.dlopen (design §10): a native addon cannot load in host mode, so known napi-rs / wasm-bindgen
// addons are replaced by the same version of their wasm build (substitutes.js NAPI, and any napi-rs platform
// package's <name>-wasm32-wasi: napiRsWasm), found next to the addon in node_modules or fetched into the cache on first
// use (host.wasmPackage); any other .node is HostUnsupported. All of it is synchronous, in dlopen: a substitute that
// loads leaves the process on the host whatever it did before (an addon required lazily, after a server listens or
// output was written, would otherwise end with 70). The user's node_modules and lockfile stay untouched, so regular
// node still loads the native .node.
import { impls } from "./impls.js";
import { NAPI, NAPI_THREADS_NODE, napiRsWasm } from "./substitutes.js";
import { linkModule } from "./esm-link.js";

const base = impls.process_methods;
impls.process_methods = (ctx, b, ref) => {
  const out = base(ctx, b, ref);
  const Module = () => ctx.requireBuiltin("internal/modules/cjs/loader").Module;
  const vfs = ctx.host.vfs;
  const td = new TextDecoder();
  const readText = (path) => { const fd = vfs.open(path, 0, 0); try { return td.decode(vfs.readAll(fd)); } finally { vfs.close(fd); } };
  const readJson = (path) => { try { return JSON.parse(readText(path)); } catch { return null; } };
  const dirOf = (p) => p.slice(0, p.lastIndexOf("/")) || "/";
  const fail = (filename, why) => {
    const e = ctx.unsupported?.("native addon " + filename + ": " + why) ?? new Error("webpod: native addon " + filename + " cannot load in host mode: " + why + " (WEBPOD_NODE=guest runs it on regular node)");
    e.code ??= "ERR_DLOPEN_FAILED";
    return e;
  };
  // The package the addon is in: the nearest package.json above it, inside node_modules.
  const ownerOf = (filename) => {
    for (let d = dirOf(filename); d.includes("/node_modules/"); d = dirOf(d)) {
      const pj = readJson(d + "/package.json");
      if (pj?.name) return { dir: d, pj };
    }
    return null;
  };
  // <pkg>@<version> installed where node would find it from dir (npm installs a wasm32-wasi build that has no "cpu"
  // field, @tailwindcss/oxide-wasm32-wasi with its bundled runtime), else null.
  const installed = (dir, pkg, version) => {
    for (let d = dir; ; d = dirOf(d)) {
      const at = (d === "/" ? "" : d) + "/node_modules/" + pkg;
      if (readJson(at + "/package.json")?.version === version) return at;
      if (d === "/") return null;
    }
  };
  // What replaces the addon: { pkg, version, entry, loader } or { reason }.
  const substituteOf = (filename) => {
    const owner = ownerOf(filename);
    const hit = NAPI.find(([re]) => re.test(filename));
    if (hit) {
      const [, pkg, entry, loader] = hit;
      if (!pkg) return { reason: "no wasm substitute (the package loads its own wasm build)" };
      const version = readJson(dirOf(filename) + "/package.json")?.version ?? owner?.pj.version;
      return version ? { pkg, version, entry, loader, from: dirOf(filename) } : { reason: "no version for " + filename };
    }
    const pkg = owner && napiRsWasm(owner.pj.name);
    if (!pkg) return { reason: "no wasm substitute" };
    return { pkg, version: owner.pj.version, loader: "napi-rs", from: owner.dir };
  };
  // How a napi-rs substitute runs its wasm threads (NAPI_THREADS): WEBPOD_NAPI_THREADS=web|node for all of them.
  const threadsOf = (pkg) => ctx.host.env.WEBPOD_NAPI_THREADS || (NAPI_THREADS_NODE.includes(pkg) ? "node" : "web");
  out.dlopen = (module, filename) => {
    const sub = substituteOf(filename);
    if (sub.reason) throw fail(filename, sub.reason);
    let dir = installed(sub.from, sub.pkg, sub.version);
    if (!dir) {
      const got = ctx.host.wasmPackage(sub.pkg, sub.version);
      if (!got.dir) throw fail(filename, got.reason);
      dir = got.dir;
    }
    const entry = sub.entry ?? readJson(dir + "/package.json")?.main;
    if (!entry) throw fail(filename, sub.pkg + "@" + sub.version + " has no main");
    const path = dir + "/" + entry.replace(/^\.\//, "");
    ctx.host.trace?.("napi", filename + " -> " + path);
    if (sub.loader === "napi-rs" && !/\.wasi\.cjs$/.test(path)) throw fail(filename, sub.pkg + "@" + sub.version + "'s main is not a napi-rs node loader (" + entry + ")");
    try {
      module.exports = sub.loader === "napi-rs" ? loadNapiRs(ctx, Module(), path, readText, readJson, threadsOf(sub.pkg) === "node") : sub.loader === "lightningcss" ? loadLightningcss(ctx, Module(), path, readText) : Module()._load(path, null, false);
    } catch (e) {
      // A loader that is not what loadNapiRs knows, or a thread script it cannot link: the program goes to regular
      // node (not a crash of the program's).
      if (e?.webpodSubstitute) throw fail(filename, e.message);
      throw e;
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
// (wasi-worker-browser.mjs, linked: linkModule), whose WASI proxies file system calls to this thread with the
// emnapi fs-proxy protocol; they are served by this process's fs module. The loader source is patched in
// two places (worker_threads, and the onCreateWorker message hook), line numbers kept. Both generations of the
// template are known: napi-rs 3.0-3.4's (@tailwindcss/oxide) and the later one with crash reporting (rolldown,
// oxc-*, unrs-resolver, @rspack/binding); the runtime (@napi-rs/wasm-runtime, emnapi) is the package's own,
// bundled or in its node_modules.
function loadNapiRs(ctx, Module, path, readText, readJson, nodeThreads) {
  const dir = path.slice(0, path.lastIndexOf("/"));
  const unexpected = (what) => Object.assign(new Error("unexpected napi-rs loader " + path + " (" + what + ")"), { webpodSubstitute: true });
  let src = readText(path);
  const threadsReq = /require\((["'])node:worker_threads\1\)/, wasiReq = /require\((["'])node:wasi\1\)/;
  const hook = /worker\.onmessage = \(\{ data \}\) => \{\s*__wasmCreateOnMessageForFsProxy\(__nodeFs\)\(data\);?\s*\};?/;
  if (!threadsReq.test(src)) throw unexpected("no node:worker_threads");
  if (!wasiReq.test(src)) throw unexpected("no node:wasi");
  if (!hook.test(src)) throw unexpected("no fs proxy hook");
  // node:wasi without its ExperimentalWarning: the WASI here is an implementation detail of the substitute (the
  // native addon prints nothing). Node warns once per feature, so a program's own node:wasi stays silent too.
  const emitWarning = ctx.process.emitWarning;
  let wasi;
  ctx.process.emitWarning = () => {};
  try { wasi = ctx.requireBuiltin("wasi"); } finally { ctx.process.emitWarning = emitWarning; }
  const key = Symbol.for("webpod.napi-rs.threads");
  if (nodeThreads) {
    globalThis[key] = { wasi, Worker: napiRsNodeWorker(ctx), module: (p, read) => wasmModuleOf(ctx, p, read) };
    return finish(src.replace(threadsReq, "__webpod_threads").replace(wasiReq, "__webpod_threads.wasi"));
  }
  src = src.replace(threadsReq, "__webpod_threads").replace(wasiReq, "__webpod_threads.wasi").replace(hook, (m) => "worker.__webpodFsProxy = __wasmCreateOnMessageForFsProxy(__webpod_threads.fs(__nodeFs));" + "\n".repeat(m.split("\n").length - 1));
  let threadScript;
  try { threadScript = linkModule(ctx, dir + "/wasi-worker-browser.mjs", readText, readJson, true); }
  catch (e) { throw Object.assign(new Error("its thread script: " + (e?.message ?? e)), { webpodSubstitute: true }); }
  const threads = napiRsThreads(ctx, threadScript);
  threads.wasi = wasi;
  globalThis[key] = threads;
  threads.module = (p, read) => wasmModuleOf(ctx, p, read);
  return finish(src);

  function finish(src) {
    // The addon's Module from the shared cache (emnapi takes a Module as well as bytes).
    src = src.replaceAll("__nodeFs.readFileSync(__wasmFilePath)", "__webpod_threads.module(__wasmFilePath, () => __nodeFs.readFileSync(__wasmFilePath))");
    src = "const __webpod_threads = globalThis[Symbol.for(\"webpod.napi-rs.threads\")];" + src;
    const exports = compilePatched(ctx, Module, path, src);
    // The loader stamps its target on the exports; the package's own loader stamps the native one it asked for.
    if (exports.__napiBindingTarget === "wasm32-wasi") delete exports.__napiBindingTarget;
    return exports;
  }
}

// worker_threads' Worker for napiRsThreads "node": the thread script (wasi-worker.mjs) as node runs it, its
// node:wasi's ExperimentalWarning silenced (the native addon prints nothing).
function napiRsNodeWorker(ctx) {
  const { Worker } = ctx.requireBuiltin("worker_threads");
  const { pathToFileURL } = ctx.requireBuiltin("url");
  return class extends Worker {
    constructor(file, options) {
      const url = JSON.stringify(pathToFileURL(String(file)).href);
      super("const w = process.emitWarning; process.emitWarning = () => {}; import(" + url + ").finally(() => { process.emitWarning = w; });", { ...options, eval: true });
    }
  };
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
