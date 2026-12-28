// process.dlopen (design §10): a native addon cannot load in host mode, so known napi-rs / wasm-bindgen
// addons are replaced by the same version of their wasm build (substitutes.js NAPI, and any napi-rs platform
// package's <name>-wasm32-wasi: napiRsWasm), found next to the addon in node_modules or fetched into the cache on first
// use (host.wasmPackage); any other .node is HostUnsupported. All of it is synchronous, in dlopen: a substitute that
// loads leaves the process on the host whatever it did before (an addon required lazily, after a server listens or
// output was written, would otherwise end with 70). The user's node_modules and lockfile stay untouched, so regular
// node still loads the native .node.
import { impls } from "./impls.js";
import { NAPI, NAPI_THREADS_AHEAD, NAPI_THREADS_NODE, PASSWORD_HASH, napiRsWasm } from "./substitutes.js";
import { linkModule } from "./esm-link.js";
import { guestLoads } from "./guest-elf.js";
// The bindings written here (impl-better-sqlite3.js, impl-lmdb.js, ...) are chunks, loaded when first used (lazy.js).
import { lazy } from "./lazy.js";

// @img/sharp-wasm32's version, which sharp 0.32's binding is on (impl-sharp.js), and the emnapi runtime it needs.
const SHARP_WASM_VERSION = "0.33.5", SHARP_WASM_RUNTIME = "1.2.0";

// lmdb's addon (substitutes.js NAPI), and a copy of one by its name (impl-lmdb.js): the versions its binding is.
const LMDB_COPY = /\/node\.(?:napi|abi\d+)(?:\.(?:glibc|musl))?\.node$/;
const LMDB_VERSIONS = /^(?:2\.5\.[0-5]|2\.8\.\d+|3\.[0-5]\.\d+)$/;

const base = impls.process_methods;
impls.process_methods = (ctx, b, ref) => {
  const out = base(ctx, b, ref);
  // For impl-worker.js: an emscripten glue's own Module (host.emGlue), the page's shared one.
  ctx.wasmModuleOf = (path, read, hook) => wasmModuleOf(ctx, path, read, "", hook);
  // For an ES module compat.js's ESM_COMPAT edits (@pnpm/wasm's runtime): the page's shared Module of the file, or
  // undefined (it compiles it itself then).
  globalThis[Symbol.for("webpod.wasm.module")] = (file) => {
    try {
      const path = ctx.requireBuiltin("path").resolve(String(file));
      return wasmModuleOf(ctx, path, () => { const fd = ctx.host.vfs.open(path, 0, 0); try { return ctx.host.vfs.readAll(fd); } finally { ctx.host.vfs.close(fd); } });
    } catch (e) { ctx.host.trace?.("wasm-module", file + ": " + (e?.message ?? e)); return undefined; }
  };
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
  // A copy of lmdb's addon (gatsby's engines load .cache/query-engine/assets/node.abi83.glibc.node): the version of the
  // @lmdb/lmdb-<platform> prebuild of the same name and bytes installed above it (node_modules/@lmdb, or lmdb's own).
  const lmdbCopyOf = (filename) => {
    const fs = ctx.requireBuiltin("fs"), name = filename.slice(filename.lastIndexOf("/") + 1);
    let size, bytes = null;
    try { size = fs.statSync(filename).size; } catch { return null; }
    for (let d = dirOf(filename); ; d = dirOf(d)) {
      const nm = (d === "/" ? "" : d) + "/node_modules";
      for (const scope of [nm + "/@lmdb", nm + "/lmdb/node_modules/@lmdb"]) {
        let pkgs = [];
        try { pkgs = fs.readdirSync(scope); } catch {}
        for (const p of pkgs) {
          const f = scope + "/" + p + "/" + name;
          try { if (fs.statSync(f).size !== size) continue; } catch { continue; }
          bytes ??= fs.readFileSync(filename);
          if (bytes.equals(fs.readFileSync(f))) return readJson(scope + "/" + p + "/package.json")?.version ?? null;
        }
      }
      if (d === "/") return null;
    }
  };
  // A substitute's own modules (what they require as they load) with node's Module._load, not a program's hook of it.
  const nodeLoader = (f) => {
    const M = Module(), load = ctx.moduleLoad, hooked = M._load;
    if (!load || hooked === load) return f();
    M._load = load;
    try { return f(); } finally { M._load = hooked; }
  };
  // The sharp (its package.json) an addon is of: the package it is in; for a copy (gatsby's engines), the project's
  // (node_modules/sharp above it).
  const sharpOf = (filename) => {
    const owner = ownerOf(filename);
    if (owner?.pj.name === "sharp") return owner.pj;
    for (let d = dirOf(filename); ; d = dirOf(d)) {
      const pj = readJson((d === "/" ? "" : d) + "/node_modules/sharp/package.json");
      if (pj?.version) return pj;
      if (d === "/") return null;
    }
  };
  // What replaces the addon: { pkg, version, entry, loader } or { reason }.
  const substituteOf = (filename) => {
    const owner = ownerOf(filename);
    const hit = NAPI.find(([re]) => re.test(filename));
    if (!hit && LMDB_COPY.test(filename) && !owner) {
      const version = lmdbCopyOf(filename);
      if (version) return { loader: "lmdb", version };
    }
    if (hit) {
      const [, pkg, entry, loader] = hit;
      if (!pkg && loader) return { loader, version: owner?.pj.version };
      if (!pkg) return { reason: "no wasm substitute (the package loads its own wasm build)" };
      const version = readJson(dirOf(filename) + "/package.json")?.version ?? owner?.pj.version;
      return version ? { pkg, version, entry, loader, from: dirOf(filename) } : { reason: "no version for " + filename };
    }
    const pkg = owner && napiRsWasm(owner.pj.name);
    if (!pkg) return { reason: "no wasm substitute" };
    return { pkg, version: owner.pj.version, loader: "napi-rs", from: owner.dir };
  };
  // An addon with no substitute, in a package's install script (npm_lifecycle_event): the script to the guest now,
  // before it did anything visible (forceFallback), not as an error its loader would catch and turn into its own
  // (electron's postinstall loads @electron-internal/extract-zip, a napi-rs binding with no wasm build: "Cannot find
  // native binding", npm install exit 1). A program's own require of such an addon keeps the error (ws, piscina and
  // others load optional addons that way and carry on without them).
  const installScript = () => /^(?:pre|post)?install$/.test(ctx.host.env?.npm_lifecycle_event ?? "");
  const unavailable = (filename, why) => {
    if (installScript()) ctx.host.forceFallback?.("native addon " + filename + " (" + why + ") in an install script");
    return fail(filename, why);
  };
  // node-gyp-build's install test: node-gyp-build-test and node-gyp-build-optional-packages-test (bufferutil,
  // utf-8-validate, msgpackr-extract, ...) require the prebuild their package's loader picks for this platform, to see
  // that it loads, and nothing else. When regular node in the guest loads the one it picks there (guest-elf.js says so
  // from the file), the test passes here as it does there, on an empty stand-in for the addon's exports, instead of
  // running again in the guest (a guest node: about 700 engine JIT modules and 10 s of an npm ci). A package's own test
  // (package.json prebuild.test, which may use the addon) goes on to the guest.
  const loadTest = (filename) => {
    if (!installScript()) return false;
    const main = ctx.process.argv[1], cwd = ctx.process.cwd().replace(/\/$/, "");
    let real = null;
    try { real = main && vfs.realpath(main.startsWith("/") ? main : cwd + "/" + main); } catch {}
    if (!/\/node_modules\/node-gyp-build(?:-optional-packages)?\/build-test\.js$/.test(real ?? "")) return false;
    if (readJson(cwd + "/package.json")?.prebuild?.test) return false;
    // The prebuild the guest's node picks: node-gyp-build's choice, from a copy of its module that takes the guest's
    // libc, musl, as node-gyp-build-optional-packages' detect-libc does here (node-gyp-build 4.x asks
    // /etc/alpine-release, which host processes have not: a glibc or untagged prebuild where the guest's is musl's).
    // None (no build for it) fails the test there too: the guest says.
    const env = ctx.process.env, libc = Object.prototype.hasOwnProperty.call(env, "LIBC");
    let pick = null;
    if (!libc) env.LIBC = "musl";
    try {
      const gyp = dirOf(real) + "/node-gyp-build.js";
      pick = nodeLoader(() => compilePatched(ctx, Module(), gyp, readText(gyp))).path(cwd);
    } catch {} finally { if (!libc) delete env.LIBC; }
    try { return !!pick && guestLoads(ctx.requireBuiltin("fs").readFileSync(pick)); } catch { return false; }
  };
  // How a napi-rs substitute runs its wasm threads (NAPI_THREADS): WEBPOD_NAPI_THREADS=web|node for all of them.
  const threadsOf = (pkg) => ctx.host.env.WEBPOD_NAPI_THREADS || (NAPI_THREADS_NODE.includes(pkg) ? "node" : "web");
  // nx's wasm32-wasi loader for its addon: in the nx package whose loader requires it (nx/dist/src/native/, the
  // requiring module: the addon's copy in nx's native file cache has no package), else in the nx of the platform
  // package's version beside it; null without one.
  const nxWasiOf = (module, filename) => {
    const wasi = (dir) => {
      if (readJson(dir + "/package.json")?.name !== "nx") return null;
      try { ctx.host.vfs.stat(dir + "/dist/src/native/nx.wasi.cjs", true); return dir + "/dist/src/native/nx.wasi.cjs"; } catch { return null; }
    };
    const from = Object.values(Module()._cache).find((m) => m?.children?.includes(module))?.filename ?? "";
    const i = from.lastIndexOf("/dist/src/native/");
    const owner = ownerOf(filename), beside = owner && installed(owner.dir, "nx", owner.pj.version);
    return (i > 0 && wasi(from.slice(0, i))) || (beside && wasi(beside)) || null;
  };
  out.dlopen = (module, filename) => {
    const sub = substituteOf(filename);
    if (sub.reason && loadTest(filename)) {
      ctx.host.trace?.("napi", filename + " -> a stand-in: node-gyp-build's install test (the guest's node loads it)");
      module.exports = {};
      return;
    }
    if (sub.reason) throw unavailable(filename, sub.reason);
    // A binding written here, on host mode's own APIs (no package to fetch).
    if (sub.loader === "parcel-watcher") { module.exports = parcelWatcherBinding(ctx); return; }
    if (sub.loader === "require-builtin" || sub.loader === "internal-loader") { module.exports = requireBuiltinBinding(ctx, sub.loader, filename); return; }
    if (sub.loader === "better-sqlite3") { module.exports = lazy("better-sqlite3").betterSqlite3Binding(ctx, sub.version); return; }
    if (sub.loader === "sqlite3") {
      // 6.x is 5.1.7 with newer dependencies (the same lib/ and src/).
      if (!/^[56]\./.test(sub.version ?? "")) throw fail(filename, "sqlite3 " + sub.version + "'s binding (5.x and 6.x only)");
      module.exports = lazy("node-sqlite3").nodeSqlite3Binding(ctx);
      return;
    }
    // @vscode/sqlite3 5.1.x-vscode: 5.1.7's lib/ and API.
    if (sub.loader === "vscode-sqlite3") {
      if (!/^5\.1\./.test(sub.version ?? "")) throw fail(filename, "@vscode/sqlite3 " + sub.version + "'s binding (5.1.x only)");
      module.exports = lazy("node-sqlite3").nodeSqlite3Binding(ctx, { extended: true });
      return;
    }
    // nx's own wasm32-wasi build.
    if (sub.loader === "nx") {
      const path = nxWasiOf(module, filename);
      if (!path) throw fail(filename, "no nx package with its wasm32-wasi build (dist/src/native/nx.wasi.cjs) for it");
      ctx.host.trace?.("napi", filename + " -> " + path);
      try { module.exports = loadNapiRs(ctx, Module(), path, readText, readJson, threadsOf("nx") === "node", NX_WASI); }
      catch (e) { if (e?.webpodSubstitute) throw fail(filename, e.message); throw e; }
      return;
    }
    if (sub.loader === "extract-zip") { module.exports = lazy("extract-zip").extractZipBinding(ctx); return; }
    if (sub.loader === "node-pty") { module.exports = lazy("node-pty").nodePtyBinding(ctx); return; }
    if (sub.loader === "node-addon-system") { module.exports = lazy("node-addon-system").flockBinding(ctx); return; }
    if (sub.loader === "bcrypt" || sub.loader === "argon2") {
      const [major, minor] = String(sub.version).split(".").map(Number);
      if (sub.loader === "argon2" && !(major > 0 || minor >= 40)) throw fail(filename, "argon2 " + sub.version + "'s binding (0.40 and up only)");
      const use = PASSWORD_HASH[sub.loader];
      let dir = installed(dirOf(filename), use.pkg, use.version);
      if (!dir) {
        const got = ctx.host.wasmPackage(use.pkg, use.version, use.pins);
        if (!got.dir) throw fail(filename, got.reason);
        dir = got.dir;
      }
      const entry = dir + "/" + (use.entry ?? readJson(dir + "/package.json")?.main);
      ctx.host.trace?.("napi", filename + " -> " + entry);
      try {
        const { bcryptBinding, argon2Binding } = lazy("password-hash");
        module.exports = sub.loader === "bcrypt" ? bcryptBinding(ctx, Module()._load(entry, null, false), readText(entry)) : argon2Binding(ctx, loadNapiRs(ctx, Module(), entry, readText, readJson, false));
      } catch (e) {
        if (e?.webpodSubstitute) throw fail(filename, e.message);
        throw e;
      }
      return;
    }
    // sharp 0.32 (gatsby-plugin-sharp's): @img/sharp-wasm32 0.33.5's binding below its JS (impl-sharp.js), fetched into
    // the cache. That build needs emnapi 1.2's runtime (a later 1.x one's context breaks it, and ^1.2.0 is what npm and
    // FETCH install): its loader requires that one; its wasm Module from the shared cache.
    if (sub.loader === "sharp-0.32") {
      const pj = sharpOf(filename), version = pj?.version;
      if (!/^0\.32\.\d+$/.test(version ?? "")) throw fail(filename, "sharp " + (version ?? "of an unknown version") + ": host mode has sharp 0.32's binding on @img/sharp-wasm32 " + SHARP_WASM_VERSION + " (sharp 0.33 and later load their own wasm build)");
      const wasmPkg = ctx.host.wasmPackage("@img/sharp-wasm32", SHARP_WASM_VERSION), runtime = ctx.host.wasmPackage("@emnapi/runtime", SHARP_WASM_RUNTIME);
      if (!wasmPkg.dir || !runtime.dir) throw fail(filename, wasmPkg.reason ?? runtime.reason);
      const path = wasmPkg.dir + "/lib/sharp-wasm32.node.js", require = 'require("@emnapi/runtime")', compile = "var binary=getBinarySync(file);module=new WebAssembly.Module(binary);";
      const src = readText(path);
      if (!src.includes(require) || !src.includes(compile)) throw fail(filename, "@img/sharp-wasm32 " + SHARP_WASM_VERSION + "'s loader is not the one host mode knows");
      ctx.host.trace?.("napi", filename + " -> " + path);
      globalThis[Symbol.for("webpod.napi.module")] = (read) => wasmModuleOf(ctx, wasmPkg.dir + "/lib/sharp-wasm32.node.wasm", read, "", ctx.host.emHook?.(src));
      module.exports = lazy("sharp").sharp032Binding(ctx, pj.config?.libvips, nodeLoader(() => compilePatched(ctx, Module(), path, src.replace(require, "require(" + JSON.stringify(runtime.dir) + ")").replace(compile, 'module=globalThis[Symbol.for("webpod.napi.module")](()=>getBinarySync(file));'))));
      return;
    }
    if (sub.loader === "parcel-fs-search") { module.exports = lazy("parcel").parcelFsSearchBinding(ctx); return; }
    if (sub.loader === "parcel-hash") { module.exports = lazy("parcel").parcelHashBinding(ctx); return; }
    if (sub.loader === "parcel-source-map") {
      const js = filename.replace(/\/parcel_sourcemap_node\/artifacts\/[^/]+$/, "/parcel_sourcemap_wasm/dist-node/parcel_sourcemap_wasm.js");
      module.exports = lazy("parcel").parcelSourceMapBinding(ctx, loadWasmBindgen(ctx, Module(), js, readText, "parcel_sourcemap_wasm_bg.wasm"));
      return;
    }
    // lmdb: the binding of 2.5.x, 2.8.x and 3.0 to 3.5 (the versions whose JS it knows); another one goes to the guest.
    if (sub.loader === "lmdb") {
      if (!LMDB_VERSIONS.test(sub.version ?? "")) {
        ctx.host.forceFallback?.("lmdb " + sub.version + "'s native addon");
        throw fail(filename, "lmdb " + (sub.version ?? "of an unknown version") + ": host mode has the binding of lmdb 2.5.0-2.5.5, 2.8.x and 3.0-3.5");
      }
      module.exports = lazy("lmdb").lmdbBinding(ctx, sub.version);
      return;
    }
    // A project that declares swc wasm plugins, which @swc/wasm cannot run: to the guest now, before anything of the
    // program's happened (vite's plugin-react-swc transforms after its server listens: a fallback then ends with 70),
    // and not as an error @swc/core's loader would catch (forceFallback; after a side effect, in a thread or a child
    // with IPC, the error).
    const plugins = sub.loader === "swc" && swcPluginsDeclared(ctx, readText);
    if (plugins) {
      ctx.host.forceFallback?.("@swc/core's wasm plugins (" + plugins + ") with @swc/wasm");
      throw fail(filename, "the project's swc wasm plugins (" + plugins + ")");
    }
    let dir = installed(sub.from, sub.pkg, sub.version);
    if (!dir) {
      const got = ctx.host.wasmPackage(sub.pkg, sub.version);
      if (!got.dir) throw unavailable(filename, got.reason);
      dir = got.dir;
    }
    const entry = sub.entry ?? readJson(dir + "/package.json")?.main;
    if (!entry) throw fail(filename, sub.pkg + "@" + sub.version + " has no main");
    const path = dir + "/" + entry.replace(/^\.\//, "");
    ctx.host.trace?.("napi", filename + " -> " + path);
    if (sub.loader === "napi-rs" && !/\.wasi\.cjs$/.test(path)) throw fail(filename, sub.pkg + "@" + sub.version + "'s main is not a napi-rs node loader (" + entry + ")");
    try {
      module.exports = sub.loader === "napi-rs" ? rspackBrowserslist(sub.pkg, loadNapiRs(ctx, Module(), path, readText, readJson, threadsOf(sub.pkg) === "node", null, NAPI_THREADS_AHEAD[sub.pkg] ?? 0), ctx, readText)
        : sub.loader === "lightningcss" ? loadLightningcss(ctx, Module(), path, readText)
        : sub.loader === "swc" ? swcBinding(ctx, loadWasmBindgen(ctx, Module(), path, readText, "wasm_bg.wasm"))
        : sub.loader === "swc-html" ? swcHtmlBinding(loadWasmBindgen(ctx, Module(), path, readText, "wasm_bg.wasm"))
        : Module()._load(path, null, false);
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
function wasmModuleOf(ctx, path, read, tag = "", hook = null, sliced = false) {
  // On WebKit with its waits sliced (worker.js host.gcWaits; WEBPOD_WASM_GC=0: as it is), hook: the import called
  // between two slices if not wasi's sched_yield (an emscripten module's, impl-worker.js emHook). sliced: on every engine
  // (a napi-rs substitute's with threads: its main thread serves their thread spawns between two slices).
  const gc = ctx.host.env.WEBPOD_WASM_GC !== "0" ? ctx.host.gcWaits ?? (sliced ? ctx.host.sliceWaits : null) : null;
  const compile = () => {
    const bytes = read(), sliced = gc?.(bytes, hook);
    // A rewrite this engine does not take (a wasm-gc.js bug): the module as it is, as without the rewrite.
    if (sliced) try { const m = new WebAssembly.Module(sliced); ctx.host.trace?.("wasm-gc", path + ": waits sliced"); return m; } catch (e) { ctx.host.trace?.("wasm-gc", path + ": " + e.message); }
    ctx.host.trace?.("wasm-module", path + ": compiled");
    return new WebAssembly.Module(bytes);
  };
  if (!ctx.host.wasmModule) return compile();
  const st = ctx.host.vfs.stat(path, true);
  return ctx.host.wasmModule(path + ":" + st.size + ":" + st.mtimeMs + tag + (gc ? ":gc" + (hook ? ":" + hook.module + "." + hook.name : "") : ""), compile);
}

// The shared memory a napi-rs loader makes for its addon (`new WebAssembly.Memory({ initial, maximum: 65536, shared:
// true })`: 4 GiB), which its threads share. WebKit keeps about 15 shared Memories of a 4 GiB maximum alive at once in
// a page, 22 of 2 GiB (docs/host-exec.md, Known gaps): one more is a RangeError, which the loader reports as "Cannot find
// native binding", so a few processes with such addons at once (vite's with rolldown, tailwind's oxide and
// lightningcss) failed there. On WebKit the maximum is NAPI_MEMORY_MAX_MIB, or WEBPOD_NAPI_MEMORY_MAX (MiB) of the
// process's environment on every engine (0: as the loader asks), never below the memory's initial size: an addon that
// needs more than that fails to grow (its allocation fails) rather than to load. The module's import takes a smaller
// maximum than it declares.
const NAPI_MEMORY_MAX_MIB = 2048;
function napiSharedMemory(ctx) {
  const env = ctx.host.env.WEBPOD_NAPI_MEMORY_MAX;
  const mib = env !== undefined && env !== "" ? Number(env) : ctx.host.webkit ? NAPI_MEMORY_MAX_MIB : 0;
  return (desc) => {
    const max = Number(desc?.maximum), initial = Number(desc?.initial ?? desc?.minimum ?? 0);
    const cap = Math.max(Math.floor(mib * 16), initial);
    if (!(mib > 0) || desc?.shared !== true || !(cap < max)) return new WebAssembly.Memory(desc);
    ctx.host.trace?.("napi-memory", "a shared memory of " + cap + " pages at most, not " + max);
    return new WebAssembly.Memory({ ...desc, maximum: cap });
  };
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

// A wasm-bindgen node module (wasm-pack's nodejs target: wasm.js reads <name>_bg.wasm and instantiates it at load),
// with its Module from the shared cache.
function loadWasmBindgen(ctx, Module, path, readText, wasmFile) {
  let src = readText(path);
  const read = "const bytes = require('fs').readFileSync(path);\n\nconst wasmModule = new WebAssembly.Module(bytes);";
  if (!src.includes(read)) return Module._load(path, null, false);
  const dir = path.slice(0, path.lastIndexOf("/"));
  globalThis[Symbol.for("webpod.napi.module")] = (read) => wasmModuleOf(ctx, dir + "/" + wasmFile, read);
  src = src.replace(read, "const wasmModule = globalThis[Symbol.for(\"webpod.napi.module\")](() => require('fs').readFileSync(path));\n\n");
  return compilePatched(ctx, Module, path, src);
}

// Where the project (the cwd and up) declares swc wasm plugins, or null: .swcrc's jsc.experimental.plugins, a vite
// config or package.json naming a plugin package (@swc/plugin-*, swc-plugin-*: plugin-react-swc's plugins option).
function swcPluginsDeclared(ctx, readText) {
  const read = (p) => { try { return readText(p); } catch { return null; } };
  const PKG = /@swc\/plugin-|swc-plugin-/;
  for (let d = ctx.host.cwd; ; d = d.slice(0, d.lastIndexOf("/")) || "/") {
    const at = d === "/" ? "" : d;
    const rc = read(at + "/.swcrc");
    if (rc && /"plugins"\s*:\s*\[\s*\[/.test(rc)) return at + "/.swcrc";
    const pj = read(at + "/package.json");
    if (pj) {
      for (const n of ["vite.config.js", "vite.config.mjs", "vite.config.cjs", "vite.config.ts", "vite.config.mts", "vite.config.cts"]) if (PKG.test(read(at + "/" + n) ?? "")) return at + "/" + n;
      try { const j = JSON.parse(pj); if (Object.keys({ ...j.dependencies, ...j.devDependencies }).some((k) => PKG.test(k))) return at + "/package.json"; } catch {}
      return null;
    }
    if (d === "/") return null;
  }
}

// Options of a .swcrc that the call's replace whole rather than merge into (swc's Option fields, enums among them):
// the others are merged field by field, the call's over the .swcrc's.
const SWCRC_LEAVES = new Set(["env", "module", "minify", "sourceMaps", "isModule", "jsc.parser", "jsc.minify", "jsc.paths", "jsc.transform.optimizer", "jsc.transform.constModules"]);
const swcMerge = (base, over, at = "") => {
  if (over == null) return base;
  if (base == null || typeof base !== "object" || typeof over !== "object" || Array.isArray(base) || Array.isArray(over) || SWCRC_LEAVES.has(at)) return over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = swcMerge(base[k], v, at ? at + "." + k : k);
  return out;
};
// JSON with comments and trailing commas, as swc reads a .swcrc.
const jsonc = (text) => JSON.parse(text.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m, s) => s ?? "").replace(/("(?:[^"\\]|\\.)*")|,(\s*[}\]])/g, (m, s, close) => s ?? close));

// @rspack/binding-wasm32-wasi's loadBrowserslist finds no configuration: its wasm build has no lookup of the project's
// files or environment, so it answers [] for a package.json "browserslist", a .browserslistrc or BROWSERSLIST (natively
// too, with that build), and rspack then throws "Rspack cannot parse the browserslist query" for its target
// "browserslist" (docusaurus 3.10's start and build). Asked without a query, it gets the configuration's as
// browserslist finds it (node.js: BROWSERSLIST, BROWSERSLIST_CONFIG, else from the context up: browserslist,
// .browserslistrc or package.json; its environment's section, BROWSERSLIST_ENV, NODE_ENV or production, else defaults).
function rspackBrowserslist(pkg, binding, ctx, readText) {
  if (pkg !== "@rspack/binding-wasm32-wasi" || typeof binding?.loadBrowserslist !== "function") return binding;
  const load = binding.loadBrowserslist;
  const text = (p) => { try { return readText(p); } catch { return null; } };
  const parse = (src) => {
    const out = { defaults: [] };
    let sections = ["defaults"];
    for (const raw of src.split(/\r?\n/)) {
      const line = raw.replace(/#.*$/, "").trim();
      if (!line) continue;
      const m = /^\[(.+)\]$/.exec(line);
      if (m) { sections = m[1].trim().split(/\s+/); for (const n of sections) out[n] ??= []; continue; }
      for (const n of sections) out[n].push(line);
    }
    return out;
  };
  const config = (from) => {
    const env = ctx.process.env;
    if (env.BROWSERSLIST) return { defaults: [env.BROWSERSLIST] };
    if (env.BROWSERSLIST_CONFIG) { const t = text(env.BROWSERSLIST_CONFIG); if (t !== null) return parse(t); }
    for (let d = String(from).replace(/\/+$/, "") || "/"; ; d = d.slice(0, d.lastIndexOf("/")) || "/") {
      const file = text(d.replace(/\/$/, "") + "/browserslist") ?? text(d.replace(/\/$/, "") + "/.browserslistrc");
      if (file !== null) return parse(file);
      let pj = null;
      try { pj = JSON.parse(text(d.replace(/\/$/, "") + "/package.json") ?? "null"); } catch {}
      const b = pj?.browserslist;
      if (b) return typeof b === "string" || Array.isArray(b) ? { defaults: [].concat(b) } : b;
      if (d === "/") return null;
    }
  };
  binding.loadBrowserslist = function loadBrowserslist(input, context) {
    if (input != null) return load.call(this, input, context);
    const c = config(context);
    if (!c) return load.call(this, input, context);
    const env = ctx.process.env, name = env.BROWSERSLIST_ENV || env.NODE_ENV || "production";
    const queries = [].concat(c[name] ?? c.defaults ?? []);
    return load.call(this, queries.length ? queries.join(", ") : "defaults", context);
  };
  return binding;
}

// @swc/html's binding on the same version of @swc/html-wasm, swc's wasm-bindgen build of the same minifier: the content
// as a string instead of a Buffer, the options as an object instead of JSON in a Buffer. The output is the same; its
// diagnostics' spans are {} (no primary_spans).
function swcHtmlBinding(wasm) {
  const call = (f) => (content, options) => wasm[f](String(content), JSON.parse(String(options)));
  return { minify: call("minify"), minifySync: call("minifySync"), minifyFragment: call("minifyFragment"), minifyFragmentSync: call("minifyFragmentSync") };
}

// @swc/core's binding (its binding.d.ts) on the same version of @swc/wasm: swc's own build for wasm, the same
// compiler with its options as an object instead of JSON in a Buffer, and no file system (transformFile and parseFile
// read the file here, and the .swcrc). What it does not have (bundle, analyze, wasm plugins; jsc.baseUrl and jsc.paths,
// which need the files they map to) is HostUnsupported: a fallback.
function swcBinding(ctx, wasm) {
  const fs = ctx.requireBuiltin("fs"), nodePath = ctx.requireBuiltin("path");
  const unsupported = (what) => { throw ctx.unsupported?.("@swc/core's " + what + " with @swc/wasm") ?? new Error("webpod: @swc/core's " + what + " is not supported in host mode"); };
  // A .swcrc's config for the file (swc's Rc::into_config): of an array the first entry whose test matches the name
  // and whose exclude does not, without them.
  const configFor = (rc, filename) => {
    const matches = (c) => {
      const re = (p) => [].concat(p ?? []).map((s) => new RegExp(s));
      return (!re(c.test).length || re(c.test).some((r) => r.test(filename))) && !re(c.exclude).some((r) => r.test(filename));
    };
    const strip = ({ test, exclude, $schema, ...c }) => c;
    if (Array.isArray(rc)) {
      if (filename == null) return {};
      const c = rc.find(matches);
      if (!c) throw new Error(".swcrc exists but not matched");
      return strip(c);
    }
    if (filename != null && !matches(rc)) throw new Error("cannot process file because it's ignored by .swcrc");
    return strip(rc);
  };
  // The options @swc/core's binding goes by (swc's read_config), which @swc/wasm reads no file for: for a file that
  // exists, unless swcrc is false, the first .swcrc from its directory up to root (the working directory; past it with
  // rootMode "upward"), over configFile's; else configFile's; the call's options over them. Without cwd and swcrcRoots,
  // which @swc/wasm does not take.
  const json = (buf) => (buf == null ? {} : JSON.parse(String(buf)));
  const options = (buf, filename) => {
    let o = json(buf);
    const { cwd, swcrcRoots, swcrc, configFile, ...call } = o ?? {};
    const load = (file) => { try { return jsonc(fs.readFileSync(file, "utf8")); } catch (e) { throw new Error("failed to read .swcrc file for input file at `" + filename + "`: " + e.message); } };
    let base = typeof configFile === "string" ? configFor(load(configFile), filename) : null;
    if (filename != null && swcrc !== false) {
      // From the file's real path, as swc does (a name that is no file has no .swcrc).
      const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
      const file = real(filename), root = real(nodePath.resolve(call.root ?? "."));
      for (let dir = file && nodePath.dirname(file); dir; ) {
        const rc = nodePath.join(dir, ".swcrc");
        if (fs.existsSync(rc)) {
          base = swcMerge(base, configFor(load(rc), filename));
          break;
        }
        const up = nodePath.dirname(dir);
        if ((dir === root && call.rootMode !== "upward") || up === dir) break;
        dir = up;
      }
    }
    o = { ...swcMerge(base ?? {}, call), swcrc: false };
    if (o.jsc?.experimental?.plugins?.length) unsupported("wasm plugins (jsc.experimental.plugins)");
    if (o.jsc?.baseUrl || (o.jsc?.paths && Object.keys(o.jsc.paths).length)) unsupported("jsc.baseUrl and jsc.paths");
    return o;
  };
  // A Program as stringifyProgram gives it: the Program, or { program, sourceContext }.
  const program = (json) => { const p = JSON.parse(json); return p && typeof p === "object" && !p.type && p.program ? p.program : p; };
  const input = (src, isModule) => (isModule ? program(src) : String(src));
  const file = (path) => fs.readFileSync(path, "utf8");
  // The file name the .swcrc is looked for from: the options' (@swc/core sets transformFile's to its path).
  const named = (o) => json(o)?.filename;
  return {
    getTargetTriple: () => "wasm32-unknown-unknown",
    initCustomTraceSubscriber: () => {},
    newMangleNameCache: () => ({}),
    transform: async (src, isModule, o) => wasm.transform(input(src, isModule), options(o, named(o))),
    transformSync: (src, isModule, o) => wasm.transformSync(input(src, isModule), options(o, named(o))),
    transformFile: async (path, isModule, o) => wasm.transform(file(path), options(o, named(o))),
    transformFileSync: (path, isModule, o) => wasm.transformSync(file(path), options(o, named(o))),
    parse: async (src, o) => JSON.stringify(await wasm.parse(String(src), json(o))),
    parseSync: (src, o) => JSON.stringify(wasm.parseSync(String(src), json(o))),
    parseFile: async (path, o) => JSON.stringify(await wasm.parse(file(path), json(o))),
    parseFileSync: (path, o) => JSON.stringify(wasm.parseSync(file(path), json(o))),
    print: async (ast, o) => wasm.print(program(ast), options(o)),
    printSync: (ast, o) => wasm.printSync(program(ast), options(o)),
    // extras.mangleNameCache (experimental): not kept between calls.
    minify: async (code, o, isJson) => wasm.minify(isJson ? JSON.parse(String(code)) : String(code), json(o)),
    minifySync: (code, o, isJson) => wasm.minifySync(isJson ? JSON.parse(String(code)) : String(code), json(o)),
    bundle: async () => unsupported("bundle (spack)"),
    analyze: async () => unsupported("experimental_analyze"),
    Compiler: class Compiler {},
  };
}

// @parcel/watcher's binding (its index.js wraps it: wrapper.js) on this process's fs.watch, which follows the 9P
// server's change events. @parcel/watcher-wasm is the wrapped API on an fs of its own, no binding. Events
// are batched as the native backend's are (one call per batch, a path once: create then delete is nothing, delete
// then create an update); a snapshot is the tree's files with their mtime and size.
// node-addon-require-builtin's and node-addon-internal-loader's binding (substitutes.js NAPI): node's internal require,
// which their addon finds in V8's and node's private state, is host mode's own (ctx.requireBuiltin). node-addon-internal-
// loader allows the two loader modules only. Its errors are the addon's (their code its probe's status): a refused id
// Unsupported/disallowed-target, an id node's require does not load Partial/require-builtin-only. getNativeBindingInfo
// is what node-addon-native-custom-loader checks against the file it loaded: its backend (napi, or nodeabi for a
// source build of that backend) and ABI tag.
const INTERNAL_LOADER_IDS = ["internal/modules/cjs/loader", "internal/modules/esm/loader"];
function requireBuiltinBinding(ctx, product, filename) {
  const pkg = "node-addon-" + product, whitelist = product === "internal-loader";
  const backend = /\/build\/nodeabi\/|-nodeabi-v\d+\.node$/.test(filename) ? "nodeabi" : "napi";
  const abi = backend === "napi" ? "napi-v9" : "node-v" + ctx.process.versions.modules;
  const allowed = (id) => !whitelist || INTERNAL_LOADER_IDS.includes(id);
  const unsupported = (status, why) => Object.assign(new Error(pkg + " unsupported: " + status + " (" + why + ")"), { code: status });
  return {
    requireBuiltin(id) {
      if (typeof id !== "string") throw new TypeError("moduleId must be a string");
      if (!allowed(id)) throw unsupported("Unsupported/disallowed-target", "moduleId must be one of: " + INTERNAL_LOADER_IDS.join(", "));
      try { return ctx.requireBuiltin(id); } catch { throw unsupported("Partial/require-builtin-only", "target internal module load failed"); }
    },
    isAllowedInternalId: (id) => typeof id === "string" && allowed(id),
    getNativeBindingInfo: () => ({ mode: backend, product, backend, abi }),
  };
}

function parcelWatcherBinding(ctx) {
  const fs = ctx.requireBuiltin("fs"), path = ctx.requireBuiltin("path");
  const BATCH_MS = 50;
  // ignorePaths are absolute; an ignoreGlobs regular expression matches a path under dir relative to it, whole (the
  // native watcher's regex_match).
  const filter = (dir, opts) => {
    const paths = opts?.ignorePaths ?? [], globs = (opts?.ignoreGlobs ?? []).map((g) => new RegExp("^(?:" + g + ")$"));
    return (p) => paths.some((x) => p === x || p.startsWith(x + "/")) || (p.startsWith(dir + "/") && globs.some((r) => r.test(p.slice(dir.length + 1))));
  };
  const walk = (dir, ignored, out = new Map()) => {
    let list;
    try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
    for (const d of list) {
      const p = dir + "/" + d.name;
      if (ignored(p)) continue;
      if (d.isDirectory()) { out.set(p, "d"); walk(p, ignored, out); }
      else { try { const st = fs.statSync(p); out.set(p, st.mtimeMs + ":" + st.size); } catch {} }
    }
    return out;
  };
  const subs = [];
  return {
    subscribe(dir, fn, opts) {
      const ignored = filter(dir, opts);
      let pending = new Map(), timer = null;
      const flush = () => {
        timer = null;
        // By path, as the native watcher's event list (a std::map) has them.
        const events = [...pending].filter(([, t]) => t).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([p, type]) => ({ path: p, type }));
        pending = new Map();
        if (events.length) fn(null, events);
      };
      const merge = (p, type) => {
        const prev = pending.get(p);
        pending.set(p, prev === "create" ? (type === "delete" ? null : "create") : prev === "delete" && type === "create" ? "update" : prev === null && type === "create" ? "create" : type);
        timer ??= setTimeout(flush, BATCH_MS);
      };
      // The mount's events under dir as they are, as the native watcher's inotify ones (node's recursive fs.watch on
      // Linux watches each file: after another file was renamed over one, it no longer saw it).
      let real, w;
      try {
        real = fs.realpathSync(dir);
        w = ctx.host.watch(real, { recursive: true, raw: true }, (type, p) => ctx.loop.callback(() => {
          p = dir + p.slice(real.length);
          if (!ignored(p)) merge(p, type === "modify" ? "update" : type);
        }));
      } catch (e) { return Promise.reject(e); }
      // (The watch keeps the process alive, as the native subscription does.)
      ctx.loop.ref();
      subs.push({ dir, fn, w: { close: () => { w.close(); ctx.loop.unref(); } } });
      return Promise.resolve();
    },
    unsubscribe(dir, fn) {
      for (let i = subs.length - 1; i >= 0; i--) {
        if (subs[i].dir !== dir || subs[i].fn !== fn) continue;
        subs[i].w.close();
        subs.splice(i, 1);
      }
      return Promise.resolve();
    },
    writeSnapshot(dir, snapshot, opts) {
      const files = walk(dir, filter(dir, opts));
      fs.writeFileSync(snapshot, JSON.stringify({ webpod: 1, dir, files: [...files] }));
      return Promise.resolve(snapshot);
    },
    getEventsSince(dir, snapshot, opts) {
      const before = new Map(JSON.parse(fs.readFileSync(snapshot, "utf8")).files), now = walk(dir, filter(dir, opts)), events = [];
      for (const [p, v] of now) if (!before.has(p)) events.push({ path: p, type: "create" }); else if (before.get(p) !== v) events.push({ path: p, type: "update" });
      for (const p of before.keys()) if (!now.has(p)) events.push({ path: p, type: "delete" });
      return Promise.resolve(events);
    },
  };
}

// napi-rs's generated loader for node (<name>.wasi.cjs) runs the addon on node:wasi (ours: impl-wasi.js) and
// its threads on node:worker_threads, each thread a node Worker running wasi-worker.mjs with node's own WASI.
// Here a thread is a Web Worker (ctx.host.threadWorker) running the package's browser thread script
// (wasi-worker-browser.mjs, linked: linkModule), whose WASI proxies file system calls to this thread; they are served
// by this process's fs module (threadFsProxy: @napi-rs/wasm-runtime's protocol, for results of any size). The loader
// source is patched in two places (worker_threads, and the onCreateWorker message hook), line numbers kept. Both generations of the
// template are known: napi-rs 3.0-3.4's (@tailwindcss/oxide) and the later one with crash reporting (rolldown,
// oxc-*, unrs-resolver, @rspack/binding); the runtime (@napi-rs/wasm-runtime, emnapi) is the package's own,
// bundled or in its node_modules.
function loadNapiRs(ctx, Module, path, readText, readJson, nodeThreads, fix = null, ahead = 0) {
  const dir = path.slice(0, path.lastIndexOf("/"));
  const unexpected = (what) => Object.assign(new Error("unexpected napi-rs loader " + path + " (" + what + ")"), { webpodSubstitute: true });
  let src = readText(path);
  if (fix?.registerAll) {
    const init = /(function __napi_rs_initialize_modules\(__napiInstance\) \{)([\s\S]*?)(\n\})/;
    if (!init.test(src)) throw unexpected("no __napi_rs_initialize_modules");
    src = src.replace(init, (m, head, body, end) => head + " for (const n of Object.keys(__napiInstance.exports).filter((n) => n.startsWith(\"__napi_register__\")).sort((a, b) => a.slice(a.lastIndexOf(\"_\") + 1) - b.slice(b.lastIndexOf(\"_\") + 1))) __napiInstance.exports[n]();" + "\n".repeat(body.split("\n").length - 1) + end);
    src += "\nObject.assign(module.exports, __napiModule.exports);\n";
  }
  // (with the addresses its wasi-libc's current directory may be at: wasi-cwd.js, ctx.host.wasiCwd)
  let addon = null;
  const cwd = ctx.host.wasiCwd, candidates = (bytes) => (cwd ? cwd.candidates(bytes) : bytes);
  const moduleOf = (p, read) => (addon = fix?.wasm ? wasmModuleOf(ctx, p, () => candidates(fix.wasm(read())), fix.tag, null, !nodeThreads) : wasmModuleOf(ctx, p, () => candidates(read()), "", null, !nodeThreads));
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
  // Its WASI starts the addon in the process's directory (wasi-libc's own starts at "/": wasi-cwd.js), once its
  // _initialize ran, before the addon registers anything or starts a thread (its threads share that memory).
  // (a function: node's WASI constructor returns an object of its own, which a subclass would not get)
  const { WASI } = wasi;
  wasi = { ...wasi, WASI: function (options) {
    const w = new WASI(options), initialize = w.initialize;
    w.initialize = function (instance) {
      const r = initialize.call(this, instance);
      // (not found for sure: nothing changes, the addon starts in "/" as before)
      if (cwd?.set(addon, instance, ctx.host.cwd)) ctx.host.trace?.("wasi-cwd", path + ": " + ctx.host.cwd);
      return r;
    };
    return w;
  } };
  const key = Symbol.for("webpod.napi-rs.threads");
  if (nodeThreads) {
    globalThis[key] = { wasi, Worker: napiRsNodeWorker(ctx), module: moduleOf, preload: (manager) => preloadThreads(manager, ahead), sharedMemory: napiSharedMemory(ctx) };
    return finish(src.replace(threadsReq, "__webpod_threads").replace(wasiReq, "__webpod_threads.wasi"));
  }
  src = src.replace(threadsReq, "__webpod_threads").replace(wasiReq, "__webpod_threads.wasi").replace(hook, (m) => "worker.__webpodFsProxy = __webpod_threads.fsProxy(__nodeFs);" + "\n".repeat(m.split("\n").length - 1));
  let threadScript;
  try { threadScript = linkModule(ctx, dir + "/wasi-worker-browser.mjs", (p) => fastReaddir(readText(p)), readJson, true); }
  catch (e) { throw Object.assign(new Error("its thread script: " + (e?.message ?? e)), { webpodSubstitute: true }); }
  // Its fs, if its WASI has one: const fs = createFsProxy(<memfs>) (rolldown's script is one bundle:
  // createFsProxy(import_lib); oxc-parser's and @astrojs/compiler-binding's threads have no file system).
  const fsProxy = /\bfs = createFsProxy\(([\w$]+)\)/g;
  if ((threadScript.match(fsProxy)?.length ?? 0) > 1) throw unexpected("more than one fs = createFsProxy(...) in its thread script");
  threadScript = threadScript.replace(fsProxy, (m, memfs) => "fs = (" + threadFsProxy + ")(" + memfs + ")") + SPAWN_SLOT;
  const threads = napiRsThreads(ctx, threadScript);
  ctx.host.wasmYields?.add(threads.serve);
  threads.wasi = wasi;
  globalThis[key] = threads;
  threads.module = moduleOf;
  threads.preload = (manager) => preloadThreads(manager, ahead);
  threads.sharedMemory = napiSharedMemory(ctx);
  return finish(src);

  function finish(src) {
    // The addon's Module from the shared cache (emnapi takes a Module as well as bytes).
    src = src.replaceAll("__nodeFs.readFileSync(__wasmFilePath)", "__webpod_threads.module(__wasmFilePath, () => __nodeFs.readFileSync(__wasmFilePath))");
    // Its shared memory with a smaller maximum where the engine keeps few of 4 GiB (napiSharedMemory).
    src = src.replace(/(\bconst __sharedMemory = )new WebAssembly\.Memory\(/, "$1__webpod_threads.sharedMemory(");
    // Threads loaded ahead (NAPI_THREADS_AHEAD), in the pool of its thread manager (emnapi's), once the addon is loaded.
    if (ahead) src += "\n;try { __webpod_threads.preload(typeof __getWasiThreadManager === \"function\" ? __getWasiThreadManager() : __napiModule.PThread); } catch {}\n";
    // Its thread manager (emnapi's), whose threadSpawn napiRsThreads' serve calls.
    if (!nodeThreads) src += "\n;try { __webpod_threads.manager = typeof __getWasiThreadManager === \"function\" ? __getWasiThreadManager() : __napiModule.PThread; } catch {}\n";
    src = "const __webpod_threads = globalThis[Symbol.for(\"webpod.napi-rs.threads\")];" + src;
    const exports = compilePatched(ctx, Module, path, src);
    // The loader stamps its target on the exports; the package's own loader stamps the native one it asked for.
    if (exports.__napiBindingTarget === "wasm32-wasi") delete exports.__napiBindingTarget;
    return exports;
  }
}

// nx's wasm32-wasi build (nx 24: nx.wasi.cjs, nx.wasm32-wasi.debug.wasm and nx.wasm32-wasi.wasm in dist/src/native),
// which nx's loader falls back to when no native binding loads (nx then runs its WebAssembly mode: no daemon, no
// pseudo terminal, its file cache instead of its database), loaded as napi-rs's generated loader with two fixes.
// Its __napi_rs_initialize_modules lists an older build's registrations (WorkspaceContext_struct_56 where the build has
// _107): most classes went unregistered and nx stopped with "WorkspaceContext is not a constructor"; every
// __napi_register__ export of the instance is called instead, in the order of their numbers, and all the exports
// re-exported. Its WorkspaceContext names the files archive's staging file with std::process::id(), which panics on
// wasip1 ("unsupported", a RuntimeError: unreachable): that function answers 1 (wasi has no pid; the name has a random
// part too), found by name in the debug build's name section (the build nx loads when it is there; the stripped one
// has none and stays as it is).
const NX_WASI = {
  registerAll: true,
  wasm: (bytes) => withBodies(bytes, (name) => (/^std(?:\[[0-9a-f]+\])?::process::id$/.test(name) ? { type: [[], [0x7f]], body: [0x00, 0x41, 0x01, 0x0b] } : null)),
  tag: ":nx-wasi",
};

// A wasm binary with some functions' bodies replaced, the functions found by name in its "name" section (a binary
// without one is returned as it is). replace(name) -> null, or { type: [params, results] (value type bytes) the
// function must have, body: its new body (locals, code, end) }.
function withBodies(bytes, replace) {
  const td = new TextDecoder();
  const u32 = (p) => { let r = 0, s = 0, b; do { b = bytes[p++]; r += (b & 0x7f) * 2 ** s; s += 7; } while (b & 0x80); return [r, p]; };
  const leb = (n) => { const o = []; do { let b = n % 128; n = Math.floor(n / 128); if (n) b |= 0x80; o.push(b); } while (n); return o; };
  const sections = [];
  for (let p = 8; p < bytes.length; ) { const [size, q] = u32(p + 1); sections.push({ id: bytes[p], start: p, at: q, end: q + size }); p = q + size; }
  const section = (id) => sections.find((x) => x.id === id);
  const wanted = new Map();
  for (const x of sections.filter((x) => x.id === 0)) {
    let [n, p] = u32(x.at);
    if (td.decode(bytes.subarray(p, p + n)) !== "name") continue;
    for (p += n; p < x.end; ) {
      const [size, q] = u32(p + 1);
      if (bytes[p] === 1) {
        let [count, r] = u32(q);
        for (let i = 0, index, len; i < count; i++) { [index, r] = u32(r); [len, r] = u32(r); const w = replace(td.decode(bytes.subarray(r, r + len))); if (w) wanted.set(index, w); r += len; }
      }
      p = q + size;
    }
  }
  if (!wanted.size) return bytes;
  // The function index space: the imported functions, then the code section's.
  let imported = 0;
  if (section(2)) {
    let [count, p] = u32(section(2).at), len;
    const limits = (p) => { const flags = bytes[p]; p = u32(p + 1)[1]; return flags & 1 ? u32(p)[1] : p; };
    for (let i = 0; i < count; i++) {
      [len, p] = u32(p); p += len; [len, p] = u32(p); p += len;
      const kind = bytes[p++];
      if (kind === 0) { p = u32(p)[1]; imported++; } else if (kind === 1) p = limits(p + 1); else if (kind === 2) p = limits(p); else if (kind === 3) p += 2; else p = u32(p + 1)[1];
    }
  }
  const types = [];
  if (section(1)) {
    let [count, p] = u32(section(1).at), n;
    for (let i = 0; i < count; i++) { if (bytes[p++] !== 0x60) return bytes; [n, p] = u32(p); const params = [...bytes.subarray(p, p + n)]; p += n; [n, p] = u32(p); types.push([params, [...bytes.subarray(p, p + n)]]); p += n; }
  }
  const funcTypes = [];
  if (section(3)) { let [count, p] = u32(section(3).at), t; for (let i = 0; i < count; i++) { [t, p] = u32(p); funcTypes.push(t); } }
  const code = section(10);
  let [count, p] = u32(code.at);
  const parts = [leb(count)];
  for (let i = 0; i < count; i++) {
    const [size, q] = u32(p);
    const w = wanted.get(imported + i), t = w && types[funcTypes[i]];
    if (w && t && String(t[0]) === String(w.type[0]) && String(t[1]) === String(w.type[1])) parts.push(leb(w.body.length), w.body);
    else parts.push(bytes.subarray(p, q + size));
    p = q + size;
  }
  const content = parts.reduce((n, x) => n + x.length, 0), head = [10, ...leb(content)];
  const out = new Uint8Array(code.start + head.length + content + bytes.length - code.end);
  out.set(bytes.subarray(0, code.start));
  let o = code.start;
  out.set(head, o); o += head.length;
  for (const x of parts) { out.set(x, o); o += x.length; }
  out.set(bytes.subarray(code.end), o);
  return out;
}

// @tybys/wasm-util's WASI (@napi-rs/wasm-runtime's, a Web Worker thread's) reads a directory for each fd_readdir: the
// whole listing again (readdirSync), a statSync of each entry from the cookie on (its inode), past the end of the
// buffer, whose rest it drops. Rust's read_dir passes a buffer of a few entries, so a directory of N entries took N/2
// listings and N²/4 stats, each a call through the fs proxy to the process's thread: 239 s for rspack's context module
// of 3000 files on Chromium, stuck on WebKit. fastReaddir gives its sync fd_readdir (0.9 and 0.10, the
// ESM build and the bundles: the text from its signature to the async one's) a listing per pass, kept on the fd (cookie
// 0 lists again), entries until the buffer is full, each entry's stat once (an entry gone meanwhile: inode 0): N
// stats, a listing a pass. A directory changed during a pass is the listing of its start, as POSIX allows. Another
// text is left as it is.
const READDIR_AT = "defineImport('fd_readdir', function fd_readdir(fd, buf, buf_len, cookie, bufused) {";
const READDIR_END = "}, async function fd_readdir(fd, buf, buf_len, cookie, bufused) {";
const READDIR = `${READDIR_AT}
            // webpod (host-exec's impl-napi.js, fastReaddir): a listing per pass, until the buffer is full, a stat an entry.
            buf = Number(buf);
            buf_len = Number(buf_len);
            bufused = Number(bufused);
            if (buf === 0 || bufused === 0)
                return 0;
            const wasi = _wasi.get(this);
            const fileDescriptor = wasi.fds.get(fd, WasiRights.FD_READDIR, BigInt(0));
            const fs = getFs(this);
            const from = Number(cookie);
            let entries = fileDescriptor.__webpodEntries;
            if (from === 0 || !entries)
                entries = fileDescriptor.__webpodEntries = fs.readdirSync(fileDescriptor.realPath, { withFileTypes: true });
            const { HEAPU8, view } = getMemory(this, Math.max(buf + buf_len, bufused + 4));
            let bufferUsed = 0;
            for (let i = from; i < entries.length && bufferUsed < buf_len; i++) {
                const entry = entries[i];
                if (entry.__webpodIno === undefined) {
                    let ino = 0;
                    try { ino = fs.statSync(resolve(fileDescriptor.realPath, entry.name), { bigint: true }).ino; } catch (_) {}
                    entry.__webpodIno = BigInt(ino ? ino : 0);
                }
                const nameData = encoder.encode(entry.name);
                const entryData = new Uint8Array(24 + nameData.byteLength);
                const entryView = new DataView(entryData.buffer);
                entryView.setBigUint64(0, BigInt(i + 1), true);
                entryView.setBigUint64(8, entry.__webpodIno, true);
                entryView.setUint32(16, nameData.byteLength, true);
                entryView.setUint8(20, entry.isFile() ? 4 : entry.isDirectory() ? 3 : entry.isSymbolicLink() ? 7 : entry.isCharacterDevice() ? 2 : entry.isBlockDevice() ? 1 : entry.isSocket() ? 6 : 0);
                entryData.set(nameData, 24);
                const data = entryData.subarray(0, Math.min(entryData.length, buf_len - bufferUsed));
                HEAPU8.set(data, buf + bufferUsed);
                bufferUsed += data.byteLength;
            }
            view.setUint32(bufused, bufferUsed, true);
            return 0;
        `;
function fastReaddir(text) {
  const at = text.indexOf(READDIR_AT);
  if (at < 0) return text;
  const end = text.indexOf(READDIR_END, at);
  if (end < 0 || text.indexOf(READDIR_AT, at + 1) >= 0) return text;
  return text.slice(0, at) + READDIR + text.slice(end);
}

// n more threads in the pool of an addon's thread manager (emnapi's ThreadManager), loading now (NAPI_THREADS_AHEAD): a
// thread's start takes one of them (the last made first), loaded or still loading.
function preloadThreads(manager, n) {
  if (typeof manager?.allocateUnusedWorker !== "function" || typeof manager.loadWasmModuleToWorker !== "function") return;
  for (let i = 0; i < n; i++) manager.loadWasmModuleToWorker(manager.allocateUnusedWorker()).catch(() => {});
}

// A thread given work before it has loaded keeps the process alive until it has: from emnapi's "start" message to a
// thread that has not said "loaded" until its first message (its "loaded"), its error or exit. The loaders' workers are
// unref'd (as in node), and a Web Worker starts once this thread has returned to its event loop, then loads the module
// (megabytes: rolldown's): seconds when the pod is busy, while the addon waits for its new thread asynchronously and
// nothing else may be pending. The loop went idle then and emitted beforeExit, on which emnapi destroys its contexts,
// every addon's env with them; all napi calls then failed (astro build beside another busy process: the compiler's
// [UnknownCompilerError] unreachable, its napi-rs asserting on a null env). A thread that says "loaded" runs the start
// it was given next (emnapi's handler goes on to the messages that came during its load), as a loaded pool thread runs
// one: from there on as in node, whose thread spawn returns with the thread running. A thread loaded ahead of any start
// keeps nothing alive: a program that needs none of its threads does not wait for their load. (The hold lasted until
// a thread's first message after its "loaded", 1 s at most: a thread parked in wasm kept each oxlint run 1 s longer,
//.)
function threadLoad(ctx) {
  let loaded = false, held = false;
  const done = () => { if (held) { held = false; ctx.loop.unref(); } };
  return {
    sent(m) { if (m?.__emnapi__?.type === "start" && !loaded && !held) { held = true; ctx.loop.ref(); } },
    got(data) { if (data?.__emnapi__?.type === "loaded") loaded = true; done(); },
    done,
  };
}

// worker_threads' Worker for napiRsThreads "node": the thread script (wasi-worker.mjs) as node runs it, its
// node:wasi's ExperimentalWarning silenced (the native addon prints nothing).
function napiRsNodeWorker(ctx) {
  const { Worker } = ctx.requireBuiltin("worker_threads");
  const { pathToFileURL } = ctx.requireBuiltin("url");
  const { Module } = ctx.requireBuiltin("internal/modules/cjs/loader");
  return class extends Worker {
    #load = threadLoad(ctx);
    constructor(file, options) {
      const url = JSON.stringify(pathToFileURL(String(file)).href);
      // The require() resolutions this process made to files of the thread script's package (its runtime's, which the
      // loader loaded), the thread's for the same requests from the same modules: each is a few 9P round trips.
      const dir = String(file).slice(0, String(file).lastIndexOf("/") + 1);
      const known = Object.fromEntries(Object.entries(Module._pathCache).filter(([, f]) => typeof f === "string" && f.startsWith(dir)));
      super("Object.assign(require(\"module\")._pathCache, " + JSON.stringify(known) + "); const w = process.emitWarning; process.emitWarning = () => {}; import(" + url + ").finally(() => { process.emitWarning = w; });", { ...options, eval: true });
      this.on("message", (d) => this.#load.got(d));
      this.on("error", () => this.#load.done());
      this.on("exit", () => this.#load.done());
    }
    postMessage(m, transfer) { this.#load.sent(m); return super.postMessage(m, transfer); }
  };
}

// Appended to a thread's script: its thread spawns (emnapi's spawn-thread message to the process's main thread, which
// makes or takes a Worker for the new thread while this thread waits in Atomics.wait for its tid) also in its slot of
// shared memory, which the main thread made with the thread and sent with its first message (napiRsThreads): [0] the
// pending spawn's number (0: none), [1] its startArg, [2] its errorOrTid (the result's address). The main thread takes
// it from there (napiRsThreads' serve) while it waits in the addon's wasm and reads no message; the message, which
// carries the number, then finds it taken.
const SPAWN_SLOT = `
;{
  let slot = null, spawns = 0;
  const post = globalThis.postMessage;
  addEventListener("message", (e) => { const s = e.data && e.data.__webpodSpawnSlot; if (s) slot = new Uint32Array(s); });
  globalThis.postMessage = function (m, transfer) {
    const x = m && m.__emnapi__;
    if (slot && x && x.type === "spawn-thread" && x.payload) {
      m.__webpodSpawn = ++spawns;
      Atomics.store(slot, 1, x.payload.startArg >>> 0);
      Atomics.store(slot, 2, x.payload.errorOrTid >>> 0);
      Atomics.store(slot, 0, spawns);
    }
    return post.call(globalThis, m, transfer);
  };
}
`;

// What the napi-rs loader takes from node:worker_threads: Worker, with node's event API over a Web Worker.
function napiRsThreads(ctx, threadScript) {
  let nextId = 0;
  // The threads, each with its spawn slot (SPAWN_SLOT).
  const slotted = new Set();
  class Worker {
    constructor() {
      this.threadId = ++nextId;
      this.listeners = new Map();
      this.refd = false;
      this.load = threadLoad(ctx);
      this.w = ctx.host.threadWorker(threadScript);
      this.spawnSlot = new Uint32Array(new SharedArrayBuffer(12));
      slotted.add(this);
      const dbg = ctx.host.env.WEBPOD_NAPI_DEBUG ? (...a) => ctx.host.write(2, "[napi thread " + this.threadId + "] " + a.join(" ") + "\n") : null;
      this.dbg = dbg;
      dbg?.("created");
      // Proxied fs calls are answered at once (the thread is blocked on them); the rest runs as a loop callback.
      this.w.onmessage = (e) => {
        this.dbg?.("message", JSON.stringify(e.data?.__emnapi__?.type ?? (e.data?.__fs__ ? "fs " + e.data.__fs__.type : Object.keys(e.data ?? {}))));
        if (e.data && e.data.__fs__) { this.__webpodFsProxy?.(e); return; }
        // A thread spawn that serve made already (this thread waited in wasm then): its message is dropped.
        const spawn = e.data?.__webpodSpawn;
        if (spawn && Atomics.compareExchange(this.spawnSlot, 0, spawn, 0) !== spawn) return;
        ctx.loop.callback(() => { this.emit("message", e.data); this.load.got(e.data); });
      };
      this.w.onerror = (e) => { e.preventDefault?.(); ctx.loop.callback(() => { this.emit("error", e.error ?? new Error(e.message ?? "worker error")); this.load.done(); }); };
      this.w.onmessageerror = (e) => ctx.loop.callback(() => this.emit("messageerror", e));
    }
    on(type, f) { const l = this.listeners.get(type) ?? []; l.push(f); this.listeners.set(type, l); return this; }
    addListener(type, f) { return this.on(type, f); }
    once(type, f) { const g = (...a) => { this.off(type, g); f(...a); }; return this.on(type, g); }
    off(type, f) { const l = this.listeners.get(type); if (l) { const i = l.indexOf(f); if (i >= 0) l.splice(i, 1); } return this; }
    removeListener(type, f) { return this.off(type, f); }
    emit(type, ...a) { for (const f of [...(this.listeners.get(type) ?? [])]) f(...a); }
    postMessage(m, transfer) {
      this.dbg?.("post", JSON.stringify(m?.__emnapi__?.type ?? Object.keys(m ?? {})));
      this.load.sent(m);
      // (its spawn slot with the first: emnapi's load)
      if (!this.slotSent && m && typeof m === "object") { this.slotSent = true; m.__webpodSpawnSlot = this.spawnSlot.buffer; }
      this.w.postMessage(m, transfer);
    }
    // A pool thread does not keep the process alive (node: unref'd workers); a busy one is waited for by the
    // addon's own promise / threadsafe-function refs.
    ref() { if (!this.refd) { this.refd = true; ctx.loop.ref(); } }
    unref() { if (this.refd) { this.refd = false; ctx.loop.unref(); } }
    terminate() { slotted.delete(this); this.unref(); this.load.done(); this.w.terminate(); ctx.loop.later?.(() => this.emit("exit", 1)); return Promise.resolve(1); }
  }
  // The threads' file system calls (threadFsProxy's), served by this process's fs module. A result goes back in the
  // thread's buffer, as @napi-rs/wasm-runtime's createOnMessage writes it (status, type, size, then the payload: JSON
  // for an object, its Stats and Dirent tagged for the thread to revive as memfs's, which answer isFile() & co. from
  // mode); one larger than the buffer (10 KB: a readdir of a big directory, docusaurus build) is kept, its size
  // and id in the buffer (status 2), for the thread to fetch with a buffer of that size ("__webpod_more__").
  const S_IFDIR = 0o040000, S_IFLNK = 0o120000, S_IFREG = 0o100000;
  const te = new TextEncoder();
  // A call whose answer the VFS's directory listings give (P9Vfs.entryType): a path that is not there (ENOENT), readlink
  // of one that is a file or a directory (EINVAL); null: node's fs is asked. The error as json() would give node's, without
  // making it: node's has a stack (rolldown's resolver in vite dev's start, about 700 of them at 0.2 ms each, an
  // lstat of a path that is not there most). Only absolute paths; open only without O_CREAT and for reading.
  const KNOWN = { lstatSync: "lstat", statSync: "stat", readlinkSync: "readlink", openSync: "open" };
  const known = (type, args) => {
    const syscall = KNOWN[type], p = args[0];
    if (!syscall || typeof p !== "string" || !p.startsWith("/")) return null;
    if (type === "openSync" && !(args[1] === undefined || args[1] === 0 || args[1] === "r")) return null;
    let t;
    try { t = ctx.host.vfs.entryType?.(p); } catch { return null; }
    const error = (code, errno, what) => ({ errno, code, syscall, path: p, message: code + ": " + what + ", " + syscall + " '" + p + "'", stack: "", __error__: "Error" });
    if (t === null) return error("ENOENT", -2, "no such file or directory");
    if (type === "readlinkSync" && (t === "file" || t === "dir")) return error("EINVAL", -22, "invalid argument");
    return null;
  };
  const fsProxy = (nodeFs) => {
    const pending = new Map();
    let nextCall = 0;
    const call = (type, args) => {
      const r = Reflect.apply(nodeFs[type], nodeFs, args);
      if (type === "statSync" || type === "lstatSync" || type === "fstatSync") return r && { ...r, __constructor__: "Stats" };
      if (type === "readdirSync" && args[1]?.withFileTypes) return r.map((d) => ({ name: d.name, path: d.parentPath ?? d.path, mode: d.isDirectory() ? S_IFDIR : d.isSymbolicLink() ? S_IFLNK : S_IFREG, __constructor__: "Dirent" }));
      return r;
    };
    const json = (v) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? "BigInt(" + x + ")" : x instanceof Error ? { ...x, message: x.message, stack: x.stack, __error__: x.constructor.name } : x));
    // [type, payload] (napi_valuetype: 0 undefined, 1 null, 2 boolean, 3 number, 4 string, 6 JSON, 9 bigint)
    const encode = (v) => {
      if (v === undefined) return [0, new Uint8Array(0)];
      if (v === null) return [1, new Uint8Array(0)];
      if (typeof v === "boolean") return [2, new Uint8Array(Int32Array.of(v ? 1 : 0).buffer)];
      if (typeof v === "number") return [3, new Uint8Array(Float64Array.of(v).buffer)];
      if (typeof v === "string") return [4, te.encode(v)];
      if (typeof v === "bigint") return [9, new Uint8Array(BigInt64Array.of(v).buffer)];
      if (typeof v === "object") return [6, te.encode(json(v))];
      throw new Error("unsupported data");
    };
    const answer = (sab, status, type, bytes) => {
      Atomics.store(sab, 1, type);
      Atomics.store(sab, 2, bytes.length);
      if (bytes.length > sab.buffer.byteLength - 16) {
        pending.set(++nextCall, { status, type, bytes });
        Atomics.store(sab, 3, nextCall);
        status = 2;
      } else new Uint8Array(sab.buffer).set(bytes, 16);
      Atomics.store(sab, 0, status);
      Atomics.notify(sab, 0);
    };
    return (e) => {
      const { sab, type, payload } = e.data.__fs__;
      if (type === "__webpod_more__") {
        const p = pending.get(payload[0]);
        pending.delete(payload[0]);
        return answer(sab, p.status, p.type, p.bytes);
      }
      const fast = known(type, payload);
      if (fast) return answer(sab, 1, ...encode(fast));
      let r;
      try { r = [0, ...encode(call(type, payload))]; }
      catch (err) {
        try { r = [1, ...encode(err)]; } catch { r = [1, ...encode(String(err))]; }
      }
      answer(sab, ...r);
    };
  };
  // The thread spawns the threads asked for in their slots, made now by the addon's thread manager (emnapi's threadSpawn,
  // as their messages' handler would; manager: set by the loader, loadNapiRs): from the addon's wasi sched_yield, which
  // the waits of its wasm call between two slices of 100 ms and when a timed one runs out (wasm-gc.js), while this
  // thread waits there and reads no message. A thread's spawn waits for this thread; one asked for while this
  // thread was in a sync call of the addon that waited, in turn, for that thread waited for good, and this thread with
  // it: rolldown's in Vite 8's dev server (nuxt dev in Firefox stopped at "Building server", deaf to SIGTERM). A module
  // that imports no wasi sched_yield (() -> i32) is not rewritten (wasm-gc.js), nor any with WEBPOD_WASM_GC=0: their
  // threads' spawns wait for this thread's event loop, as before.
  const threads = {
    Worker, fsProxy, manager: null,
    serve() {
      const spawn = threads.manager?.threadSpawn;
      if (typeof spawn !== "function") return;
      for (const t of slotted) {
        const s = t.spawnSlot, n = Atomics.load(s, 0);
        if (n === 0 || Atomics.compareExchange(s, 0, n, 0) !== n) continue;
        spawn(Atomics.load(s, 1), Atomics.load(s, 2));
        ctx.host.trace?.("napi-rs", "thread " + t.threadId + "'s thread spawn made in a wasm wait");
      }
    },
  };
  return threads;
}

// The thread script's fs (its WASI's): @napi-rs/wasm-runtime's createFsProxy(memfs), whose results the thread revives
// with memfs's classes, and a result larger than its buffer fetched with one of that size (napiRsThreads' fsProxy).
// Source text for the thread: it uses nothing of this scope.
export function threadFsProxy(memfs) {
  const td = new TextDecoder();
  const revive = (obj, seen = new WeakSet()) => {
    if (!obj || typeof obj !== "object" || seen.has(obj)) return;
    seen.add(obj);
    if (obj.__constructor__) {
      Object.setPrototypeOf(obj, memfs[obj.__constructor__].prototype);
      delete obj.__constructor__;
    }
    for (const v of Object.values(obj)) revive(v, seen);
  };
  const decode = (bytes, type) => {
    if (type === 0) return undefined;
    if (type === 1) return null;
    if (type === 2) return new Int32Array(bytes.slice().buffer)[0] !== 0;
    if (type === 3) return new Float64Array(bytes.slice().buffer)[0];
    if (type === 4) return td.decode(bytes.slice());
    if (type === 9) return new BigInt64Array(bytes.slice().buffer)[0];
    const obj = JSON.parse(td.decode(bytes.slice()), (_, v) => {
      const m = typeof v === "string" && /^BigInt\((-?\d+)\)$/.exec(v);
      return m ? BigInt(m[1]) : v;
    });
    revive(obj);
    if (!obj?.__error__) return obj;
    const name = obj.__error__, err = new (globalThis[name] || Error)(obj.message);
    Object.defineProperty(err, Symbol.toStringTag, { configurable: true, enumerable: false, writable: true, value: name });
    for (const [k, v] of Object.entries(obj)) if (k !== "message" && k !== "stack" && k !== "__error__") err[k] = v;
    return err;
  };
  // Until its answer is there, whatever wakes the wait: with one buffer for all of the thread's calls (below), the
  // process's notify of the call before may come late, after this thread saw that answer's status without waiting and
  // made this call (the process's thread between its store and its notify:, a Firefox page under load). One wait
  // took that wake as this call's answer and decoded the last one's in its place: rolldown's thread read an lstat's
  // ENOENT as its stats, failed (`can't convert undefined to BigInt`), and every later call of the addon, vite's
  // resolveId of nuxt's SSR entry among them, waited for good.
  const ask = (sab, type, payload) => {
    Atomics.store(sab, 0, 21);
    postMessage({ __fs__: { sab, type, payload } });
    while (Atomics.load(sab, 0) === 21) Atomics.wait(sab, 0, 21);
    return Atomics.load(sab, 0);
  };
  // One buffer for the thread's calls (it waits for each): a new SharedArrayBuffer for every stat of a resolver's took
  // its allocation each time; a larger result comes in one of its size.
  let small = null;
  // fs.constants, as the process's fs has them (Linux's): @tybys/wasm-util 0.11's path_open maps WASI's open flags with
  // them, and a call in their place gave it no O_CREAT, O_TRUNC, ...: rolldown's writes (vite's dependency optimizer,
  // Vite 8) opened a new file without O_CREAT and failed with ENOENT.
  const constants = { O_RDONLY: 0, O_WRONLY: 1, O_RDWR: 2, O_CREAT: 0o100, O_EXCL: 0o200, O_NOCTTY: 0o400, O_TRUNC: 0o1000, O_APPEND: 0o2000, O_NONBLOCK: 0o4000, O_DSYNC: 0o10000, O_DIRECTORY: 0o200000, O_NOFOLLOW: 0o400000, O_NOATIME: 0o1000000, O_SYNC: 0o4010000, F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1, S_IFMT: 0o170000, S_IFREG: 0o100000, S_IFDIR: 0o040000, S_IFCHR: 0o020000, S_IFBLK: 0o060000, S_IFIFO: 0o010000, S_IFLNK: 0o120000, S_IFSOCK: 0o140000 };
  return new Proxy({}, {
    get(_target, type) {
      if (type === "constants") return constants;
      return function (...args) {
        let sab = (small ??= new Int32Array(new SharedArrayBuffer(16 + 10240)));
        let status = ask(sab, type, args);
        if (status === 2) {
          const id = Atomics.load(sab, 3);
          sab = new Int32Array(new SharedArrayBuffer(16 + Math.ceil(Atomics.load(sab, 2) / 4) * 4));
          status = ask(sab, "__webpod_more__", [id]);
        }
        const value = decode(new Uint8Array(sab.buffer, 16, Atomics.load(sab, 2)), Atomics.load(sab, 1));
        if (status === 1) throw value;
        return value;
      };
    },
  });
}
