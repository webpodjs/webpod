// Boots Node's own lib on bindings of ours, in whatever realm this runs in (a Worker in the
// browser, a vm context in the spike). Mirrors node.cc / node_realm.cc / node_builtins.cc.
import { REDIRECT, dropEnv, scriptSubstitute } from "./substitutes.js";
// The realm's Function, taken before webpod_esm wraps the global one for user code.
const BuiltinFunction = Function;
// The realm's clock, before node's bootstrap replaces the global performance (WEBPOD_HOST_STATS' timings, ctx.now).
const realmNow = performance.now.bind(performance);

// thread: a worker_threads thread (impl-worker.js): node's switches for a thread that does not own the process state,
// and internal/main/worker_thread, which runs what the parent's LOAD_SCRIPT message says.
export function bootNode({ sources, functions, makeBindings, processInfo, env = {}, mainId = "internal/main/run_main_module", thread = false, trace = () => {} }) {
  // Before node's primordials take Promise.prototype.then (AsyncLocalStorage across await, impl-acf.js).
  const acfFrame = installAcfFrame();
  // Before the primordials take Date and Date.parse.
  v8DateStrings();
  // Symbol.dispose and Symbol.asyncDispose, which node 24's lib takes from the primordials (node 22's fell back to
  // Symbol.for("nodejs.dispose") and Symbol.for("nodejs.asyncDispose")): those stand-ins where the engine has none
  // (WebKit before 27; a builtin that names a function after them fails to load without).
  for (const [k, v] of [["dispose", "nodejs.dispose"], ["asyncDispose", "nodejs.asyncDispose"]]) {
    if (typeof Symbol[k] !== "symbol") Object.defineProperty(Symbol, k, { value: Symbol.for(v), writable: false, enumerable: false, configurable: false });
  }
  // Before the primordials take WeakMap's and WeakSet's methods.
  weakSymbolKeys();
  const params = (id) =>
    id === "internal/bootstrap/realm" ? ["process", "getLinkedBinding", "getInternalBinding", "primordials"]
    : id.startsWith("internal/per_context/") ? ["exports", "primordials", "privateSymbols", "perIsolateSymbols"]
    : id.startsWith("internal/main/") || id.startsWith("internal/bootstrap/") ? ["process", "require", "internalBinding", "primordials"]
    : ["exports", "require", "module", "process", "internalBinding", "primordials"];
  // Node's lib compiled here (WEBPOD_HOST_STATS): modules, their source's length, ms in the Function constructor.
  const libCompile = { n: 0, bytes: 0, ms: 0 };
  const compile = (id) => {
    if (functions?.[id]) return functions[id];
    const src = sources[id];
    if (src === undefined) throw new Error("no builtin " + id);
    const t0 = realmNow();
    const fn = new BuiltinFunction(...params(id), src + "\n//# sourceURL=node:" + id);
    libCompile.n++; libCompile.bytes += src.length; libCompile.ms += realmNow() - t0;
    return jscStacks && jscStackMarks[id] ? markStackFrames(fn, id, jscStackMarks[id]) : fn;
  };
  // V8's stack trace API on JavaScriptCore and SpiderMonkey (src/stack-trace.js), before the primordials take Error's
  // functions: the stack of an error is what node's PrepareStackTraceCallback makes of its CallSites, once there.
  let realm = null;
  const emulatedStacks = installStackTraces(() => realm?.prepareStackTrace);
  // V8's text of native functions (src/native-text.js), before the primordials take Function.prototype.toString.
  installNativeFunctionText();
  const symbolTable = (prefix) => new Proxy({}, { get: (t, k) => (typeof k === "string" ? (t[k] ??= Symbol(prefix ? k : k)) : undefined) });
  const privateSymbols = symbolTable(true);
  const perIsolateSymbols = symbolTable(false);
  const primordials = Object.create(null);
  const perContextExports = Object.create(null);
  for (const id of ["internal/per_context/primordials", "internal/per_context/domexception", "internal/per_context/messageport"]) {
    compile(id)(perContextExports, primordials, privateSymbols, perIsolateSymbols);
  }
  // As node_process_object.cc CreateProcessObject: what exists before any JS runs. A plain function, as the
  // FunctionTemplate's: jest calls every constructor on process's prototype chain, which an ES class refuses.
  const process = new (function process() {})();
  const { versions, arch, platform, release } = processInfo;
  // READONLY_PROPERTY's: not writable, but configurable; versions' and release's own too, in objects that stay
  // extensible (yarn's PnP runtime adds process.versions.pnp).
  const readOnly = (o, props) => { for (const [k, v] of Object.entries(props)) Object.defineProperty(o, k, { value: v, enumerable: true, writable: false, configurable: true }); return o; };
  readOnly(process, { version: "v" + versions.node, versions: readOnly({}, versions), arch, platform, release: readOnly({}, release) });
  process.env = env;
  // kExiting, kExitCode, kHasExitCode (node_process_object.cc)
  const exitInfo = new Int32Array(3);
  Object.defineProperty(process, privateSymbols.exit_info_private_symbol, { value: exitInfo });
  const ctx = { exitInfo, functions, sources, compile, params, privateSymbols, perIsolateSymbols, primordials, perContextExports, process, trace, acfFrame, libCompile, now: realmNow };
  realm = ctx;
  ctx.loop = new Loop(ctx);
  syncWasmOnWebKit();
  streamWasm(ctx);
  holdWasmCompiles(ctx.loop);
  const bindings = makeBindings(ctx);
  const getInternalBinding = (name) => {
    const b = bindings[name];
    // A binding of node's that host mode does not have (sqlite: node:sqlite): a fallback, not a crash.
    if (!b) throw ctx.unsupported?.("node's internalBinding('" + name + "')") ?? new Error("No such binding: " + name);
    return typeof b === "function" ? (bindings[name] = b()) : b;
  };
  const getLinkedBinding = (name) => { throw new Error("No such binding: " + name); };
  // realm.js hands its loaders over through builtins.setInternalLoaders (ctx.internalBinding, ctx.requireBuiltin).
  compile("internal/bootstrap/realm")(process, getLinkedBinding, getInternalBinding, primordials);
  if (!emulatedStacks) nameV8CallSites();
  const run = (id) => compile(id)(process, ctx.requireBuiltin, ctx.internalBinding, primordials);
  run("internal/bootstrap/node");
  run("internal/bootstrap/web/exposed-wildcard");
  run("internal/bootstrap/web/exposed-window-or-worker");
  run(thread ? "internal/bootstrap/switches/is_not_main_thread" : "internal/bootstrap/switches/is_main_thread");
  run(thread ? "internal/bootstrap/switches/does_not_own_process_state" : "internal/bootstrap/switches/does_own_process_state");
  ctx.fatal = (err, fromPromise) => fatal(ctx, err, fromPromise);
  // node's SelectLoadMode: --help runs internal/main/print_help, -e/-p internal/main/eval_string, else the main module.
  const start = () => {
    const info = ctx.internalBinding("options").getCLIOptionsInfo();
    const cli = parseNodeArgv(ctx.host.argv, info);
    // A package's own adjustments (compat.js): not for -e / -p, nor a worker thread. Before NODE_OPTIONS is read: an
    // adjustment may add a preload there (next's turbopack.rules), for this process as for its children.
    if (!cli.main && !thread) cli.argv = packageCompat(cli.argv, { cwd: ctx.host.cwd, env: ctx.host.env, vfs: ctx.host.vfs, builtin: (id) => ctx.requireBuiltin(id), warn: (m) => ctx.host.write(2, m + "\n") });
    // NODE_OPTIONS as the process started, with its adjustments; a thread's are those its Worker took (impl-worker.js:
    // as node's, from the Worker's env, else its process's, else its parent thread's own), in worker.js
    // host.thread.nodeOptions. An SDK from before them passes none: then the thread's env's (node's but for a
    // NODE_OPTIONS changed since it started).
    ctx.host.nodeOptions = thread ? (ctx.host.thread?.nodeOptions ?? ctx.host.env.NODE_OPTIONS) : ctx.host.env.NODE_OPTIONS;
    const env = parseNodeOptions(ctx.host.nodeOptions, info);
    ctx.host.argv = cli.argv;
    ctx.host.execArgv = cli.execArgv;
    // NODE_OPTIONS' options come first: the command line's then replace them, or follow them in a list (--require).
    const options = { ...env.options };
    for (const [k, v] of Object.entries(cli.options)) options[k] = Array.isArray(v) && Array.isArray(options[k]) ? [...options[k], ...v] : v;
    ctx.host.cli = { ...(ctx.host.cli ?? {}), ...options };
    // AsyncLocalStorage across await: not for --help (print_help would say the option it sets is "currently set").
    acfFrame.enabled = !options["--help"] && acfOn(ctx.host.env, cli.main ? null : mainScript(ctx, cli.argv[1]));
    // node's StartProfilers: NODE_V8_COVERAGE (or the test runner's coverage) has precise coverage on from here,
    // before the program's code compiles (the profiler binding's connection, impl-inspector.js).
    if (ctx.host.env.NODE_V8_COVERAGE || options["--experimental-test-coverage"]) {
      ctx.coverageFromStart = true;
      ctx.internalBinding("profiler");
    }
    // The inspector (--inspect and its kin; impl-inspector.js): open before anything of the program runs, as node's
    // agent; --inspect-wait and --inspect-brk wait for a debugger there (--inspect-brk's break at the main script's
    // first statement is node's lib's callAndPauseOnStart).
    const inspect = thread ? null : inspectorOptions([...(env.options[INSPECT_WORDS] ?? []), ...cli.execArgv]);
    routeEsmLoader(ctx);
    redirectPackages(ctx);
    if (!thread) laterMains(ctx, !cli.main);
    ctx.loop.callback(() => {
      const error = cli.error ?? env.error;
      if (error) { ctx.host.write(2, (ctx.host.argv[0] ?? "node") + ": " + error + "\n"); ctx.loop.exiting = true; ctx.host.exit(9); return; }
      if (!thread && !loadEnvFiles(ctx, cli.execArgv)) return;
      // node.cc's InitializeOncePerProcess: --version and --completion-bash print and exit before anything runs, once
      // NODE_OPTIONS and the env files are read (an error there is exit 9 first).
      if (!thread && (cli.options["--version"] || cli.options["--completion-bash"])) {
        ctx.host.write(1, cli.options["--version"] ? process.version + "\n" : bashCompletion(info));
        ctx.loop.exiting = true;
        ctx.host.exit(0);
        return;
      }
      ctx.host.mark?.("run");
      if (inspect) {
        ctx.internalBinding("inspector").open(inspect.port, inspect.host);
        if (inspect.mode === "brk") ctx.inspector?.breakOnStart(ctx.host.argv[1]);
        if (inspect.mode !== "inspect") ctx.inspector?.waitForDebugger();
      }
      // As node's SelectLoadMode: then --test (the test runner) and --watch (watch mode), before the main module.
      // Without a script (none, or -): the REPL with -i or on a terminal, else the code from stdin (eval_stdin).
      const noScript = !thread && mainId === "internal/main/run_main_module" && (cli.argv.length < 2 || cli.argv[1] === "-");
      const bare = noScript ? (options["--interactive"] || ctx.host.tty?.[0] ? "internal/main/repl" : "internal/main/eval_stdin") : mainId;
      run(thread ? "internal/main/worker_thread" : cli.options["--help"] ? "internal/main/print_help" : cli.main ?? (options["--test"] ? "internal/main/test_runner" : options["--watch"] ? "internal/main/watch_mode" : bare));
    });
  };
  return { ctx, start };
}

// Symbols as WeakMap keys and WeakSet values (ES2023, V8's since node 20), which node 24's lib uses: the ES module
// registry keys a script's referrer by its symbol (node -e failed: "WeakMap key Symbol("[eval]") must be an object").
// Firefox has them from 145. Where the realm refuses them, a map's (a set's) symbols that are not registered ones go
// to a Map (a Set) of its own, held strongly; a registered one is refused still, as V8 does.
function weakSymbolKeys() {
  try { new WeakMap().set(Symbol(), 0); return; } catch {}
  const own = (k) => typeof k === "symbol" && Symbol.keyFor(k) === undefined;
  const { get, set, has, delete: del } = WeakMap.prototype;
  const ws = WeakSet.prototype, add = ws.add, wsHas = ws.has, wsDel = ws.delete;
  const sides = new WeakMap();
  // (the receiver's, created by set or add; the native method's TypeError for a receiver that is not one)
  const side = (o, check, make) => {
    Reflect.apply(check, o, [sides]);
    let s = Reflect.apply(get, sides, [o]);
    if (!s && make) Reflect.apply(set, sides, [o, (s = make())]);
    return s;
  };
  const methods = (proto, fns) => { for (const [k, fn] of Object.entries(fns)) Object.defineProperty(proto, k, { value: fn, writable: true, enumerable: false, configurable: true }); };
  methods(WeakMap.prototype, {
    get(k) { return own(k) ? side(this, has)?.get(k) : Reflect.apply(get, this, [k]); },
    set(k, v) { if (!own(k)) return Reflect.apply(set, this, [k, v]); side(this, has, () => new Map()).set(k, v); return this; },
    has(k) { return own(k) ? side(this, has)?.has(k) ?? false : Reflect.apply(has, this, [k]); },
    delete(k) { return own(k) ? side(this, has)?.delete(k) ?? false : Reflect.apply(del, this, [k]); },
  });
  methods(ws, {
    add(v) { if (!own(v)) return Reflect.apply(add, this, [v]); side(this, wsHas, () => new Set()).add(v); return this; },
    has(v) { return own(v) ? side(this, wsHas)?.has(v) ?? false : Reflect.apply(wsHas, this, [v]); },
    delete(v) { return own(v) ? side(this, wsHas)?.delete(v) ?? false : Reflect.apply(wsDel, this, [v]); },
  });
}

// Date strings that V8 parses and JavaScriptCore (or SpiderMonkey) does not (NaN): an ISO date with a UTC designator
// after it ("2019-05-28Z", "2019-05-28 GMT": docusaurus's blog post dates, from their file names, were null and its
// blog archive page failed on WebKit), lowercase "t" and "z" in an ISO date-time, whitespace around, a month and a year
// ("May 2019"). Where the realm's parse gives NaN, such a string is read as V8 reads it, by Date.parse and new Date(s)
// (a Proxy of Date, Date.prototype.constructor too). Nothing changes where the realm parses them (V8).
function v8DateStrings() {
  const NativeDate = Date, parse = NativeDate.parse;
  if (!["2019-05-28Z", "2019-05-28t10:00z", "May 2019", " 2019-05-28"].some((s) => Number.isNaN(parse(s)))) return;
  const retry = (s) => {
    const t = s.trim();
    const utc = /^([+-]\d{6}|\d{4})(?:-(\d{2})(?:-(\d{2}))?)?\s*(?:Z|UTC|UT|GMT)$/i.exec(t);
    if (utc) return parse(utc[1] + "-" + (utc[2] ?? "01") + "-" + (utc[3] ?? "01") + "T00:00:00Z");
    // With whitespace around, V8's legacy parser reads an ISO date at local midnight (not UTC's), an ISO date-time not.
    const date = t !== s && /^([+-]\d{6}|\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(t);
    if (date) return parse(date[1] + "-" + (date[2] ?? "01") + "-" + (date[3] ?? "01") + "T00:00:00");
    if (/^(?:[+-]\d{6}|\d{4})-\d{2}-\d{2}t\d/i.test(t)) return t !== s ? NaN : parse(t.toUpperCase());
    const monthYear = /^([a-z]{3,}\.?)\s+(\d{4})$/i.exec(t);
    if (monthYear) return parse(monthYear[1] + " 1 " + monthYear[2]);
    // A date and a time with a space between (V8's legacy parser; with a "T", only the ISO form), then Z, UTC, GMT or an
    // offset, after whitespace too (+h, +hh, +hhh, +hhmm, +h:mm, after UTC or GMT too): sequelize's SQLite dates,
    // "2020-02-02 00:00:00.000 +00:00", which JavaScriptCore reads as NaN.
    const dt = /^((?:[+-]\d{6}|\d{4})-\d{2}-\d{2}) +(\d{2}:\d{2})(?::(\d{2})(?:\.(\d+))?)?\s*(z|utc|ut|gmt|(?:utc|ut|gmt)?\s*([+-])(?:(\d{1,2})(?::(\d{2}))?|(\d)(\d{2})|(\d{2})(\d{2})))$/i.exec(t);
    if (dt) {
      const two = (n) => String(n).padStart(2, "0");
      const zone = dt[6] ? dt[6] + two(dt[7] ?? dt[9] ?? dt[11]) + ":" + two(dt[8] ?? dt[10] ?? dt[12] ?? 0) : "Z";
      return parse(dt[1] + "T" + dt[2] + ":" + (dt[3] ?? "00") + "." + (dt[4] ?? "").slice(0, 3).padEnd(3, "0") + zone);
    }
    return t !== s ? parse(t) : NaN;
  };
  const v8Parse = { parse(s) { const str = String(s), t = parse(str); return Number.isNaN(t) ? retry(str) : t; } }.parse;
  Object.defineProperty(NativeDate, "parse", { value: v8Parse, writable: true, configurable: true, enumerable: false });
  const V8Date = new Proxy(NativeDate, {
    construct: (target, args, newTarget) => Reflect.construct(target, args.length === 1 && typeof args[0] === "string" ? [v8Parse(args[0])] : args, newTarget),
  });
  Object.defineProperty(NativeDate.prototype, "constructor", { value: V8Date, writable: true, configurable: true, enumerable: false });
  Object.defineProperty(globalThis, "Date", { value: V8Date, writable: true, configurable: true, enumerable: false });
}

// On WebKit WebAssembly.compile and instantiate are the synchronous constructors, in a microtask (the bytes copied as
// they are called, as the asynchronous ones copy them). There an asynchronous instantiation could wait for ever: one
// whose memory goes past JavaScriptCore's fast memories waits for a garbage collection, which threads blocked in a wasm
// wait (a napi-rs substitute's idle threads, rolldown's: pipe.js's waitGC cannot slice those) can keep from ending.
// react-router build stopped at es-module-lexer's instantiation, which never settled; the constructors went on.
function syncWasmOnWebKit() {
  const ua = globalThis.navigator?.userAgent ?? "";
  if (!/AppleWebKit\//.test(ua) || /(Chrome|Chromium|Edg)\//.test(ua)) return;
  const W = globalThis.WebAssembly, { Module, Instance } = W;
  const copied = (b) => (ArrayBuffer.isView(b) ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength).slice()
    : b instanceof ArrayBuffer || (typeof SharedArrayBuffer === "function" && b instanceof SharedArrayBuffer) ? new Uint8Array(b).slice() : b);
  const define = (k, f) => {
    Object.defineProperty(f, "length", { value: W[k].length });
    Object.defineProperty(W, k, { value: f, writable: true, enumerable: true, configurable: true });
  };
  define("compile", { compile(bytes) { const b = copied(bytes); return Promise.resolve().then(() => new Module(b)); } }.compile);
  define("instantiate", { instantiate(source, imports) {
    const b = source instanceof Module ? source : copied(source);
    return Promise.resolve().then(() => {
      if (b instanceof Module) return new Instance(b, imports);
      const module = new Module(b);
      return { module, instance: new Instance(module, imports) };
    });
  } }.instantiate);
}

// WebAssembly.compileStreaming and instantiateStreaming take node's Response (undici's), as in node, whose V8 hands the
// source to the callback node's lib gives wasm_web_api.setImplementation (lib/internal/wasm_web_api.js: it checks the
// Response, its MIME type, status and body, then pushes the body's chunks) and compiles what was pushed. The realm's own
// functions take only the browser's Response: a TypeError on the three for every node one.
function streamWasm(ctx) {
  const W = globalThis.WebAssembly;
  if (typeof W?.compileStreaming !== "function") return;
  const { compile, instantiate, compileStreaming, instantiateStreaming } = W;
  const pushed = (source) => new Promise((resolve, reject) => {
    const chunks = [];
    const state = {
      setURL() {},
      push(chunk) {
        if (ArrayBuffer.isView(chunk)) chunk = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        else if (chunk instanceof ArrayBuffer) chunk = new Uint8Array(chunk);
        else throw Object.assign(new TypeError("chunk must be an ArrayBufferView or an ArrayBuffer"), { code: "ERR_INVALID_ARG_TYPE" });
        chunks.push(chunk.slice());
      },
      finish() {
        const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
        chunks.reduce((at, c) => (bytes.set(c, at), at + c.length), 0);
        resolve(bytes);
      },
      abort: reject,
    };
    // As V8: the source, a Response or a promise of one, resolved first.
    Promise.resolve(source).then((response) => ctx.wasmStreaming(state, response), reject);
  });
  const define = (k, f) => {
    Object.defineProperty(f, "length", { value: W[k].length });
    Object.defineProperty(W, k, { value: f, writable: true, enumerable: true, configurable: true });
  };
  define("compileStreaming", { compileStreaming(source) {
    return ctx.wasmStreaming ? pushed(source).then((bytes) => Reflect.apply(compile, W, [bytes])) : Reflect.apply(compileStreaming, W, [source]);
  } }.compileStreaming);
  define("instantiateStreaming", { instantiateStreaming(source, imports) {
    return ctx.wasmStreaming ? pushed(source).then((bytes) => Reflect.apply(instantiate, W, [bytes, imports])) : Reflect.apply(instantiateStreaming, W, [source, imports]);
  } }.instantiateStreaming);
}

// An asynchronous WebAssembly compilation or instantiation holds the loop until it settles, as V8's tasks for it hold
// node's (@angular/build's xxhash-wasm: ng build exited before it built anything).
function holdWasmCompiles(loop) {
  const W = globalThis.WebAssembly, release = () => loop.unref();
  for (const k of ["compile", "instantiate", "compileStreaming", "instantiateStreaming"]) {
    const f = W?.[k];
    if (typeof f !== "function") continue;
    const held = { [k](...args) { const p = Reflect.apply(f, W, args); loop.ref(); p.then(release, release); return p; } }[k];
    Object.defineProperty(held, "length", { value: f.length });
    Object.defineProperty(W, k, { value: held, writable: true, enumerable: true, configurable: true });
  }
}

// JSC (Safari) has no //# sourceURL in Error.stack and does proper tail calls in strict code, so
// a stack never shows a frame of node:https (https.request ends in a tail call). agent-base (npm's
// agents, the proxy agents) tells https from http by finding "node:https:" in new Error().stack;
// without it, npm's https requests fail with ERR_INVALID_PROTOCOL. On JSC, the listed exports get a
// wrapper named "node:<id>:" that calls them in non-tail position and has displayName "node:<id>:" (JSC names stack frames by
// displayName), so the frame reads node:https:@...
const jscStacks = !/^\s+at /m.test(new Error().stack);
const jscStackMarks = { https: ["request", "get"] };
function markStackFrames(fn, id, names) {
  return function (exports, require, module, ...rest) {
    const r = fn.call(this, exports, require, module, ...rest);
    for (const n of names) {
      const inner = module.exports[n];
      const wrapped = function (...args) { const v = Reflect.apply(inner, this, args); return v; };
      Object.defineProperties(wrapped, { name: { value: inner.name }, length: { value: inner.length }, displayName: { value: "node:" + id + ":" } });
      module.exports[n] = wrapped;
    }
    return r;
  };
}

/**
 * Node's ESM loader (ModuleJob over module_wrap) is not ours: the realm's native ESM engine is (design §6).
 * Every caller reaches the loader through getOrInitializeCascadedLoader(), so its import() (an ESM main
 * entry, --import, import() from Node's own code) and eval (--input-type=module -e, evalModules) go to webpod_esm instead, and so does require(esm)
 * (loadESMFromCJS's importSyncForRequire: webpod_esm's synchronous graphs).
 */
// substitutes.js REDIRECT: a bare specifier naming one of these packages, installed, or a path another resolver found
// to one of its entry points, resolves to the same version of another package: the one installed where node finds it
// from the first's directory, else the substitutes' cache's (fetched on first use, complete with its dependencies);
// without it, as it is. CommonJS here (Module._resolveFilename), ES modules in webpod_esm's resolve (ctx.redirect,
// ctx.redirectPath). The target resolves as its own self-reference ("exports", node's conditions). Only an exact
// package name, or a path under node_modules/<name>/, is looked at: no loader hook on every resolution.
// A program another one runs as its main module in its own process: corepack sets process.argv, then calls
// Module.runMain(bin). substitutes.js SCRIPT applies to it as to a process's own main at its start (worker.js): pnpm
// 12's bin/pnpm.mjs runs as @pnpm/wasm's (unless WEBPOD_HOST_PNPM_WASM=0), not as the wrapper that downloads and execs
// pnpm's native executable; its environment as the substitute says (dropEnv). own: the process's main module comes
// through here first (worker.js substituted it already).
function laterMains(ctx, own) {
  const { Module } = ctx.requireBuiltin("internal/modules/cjs/loader");
  const process = ctx.process, vfs = ctx.host.vfs, td = new TextDecoder();
  const fs = {
    realpath: (p) => { try { return vfs.realpath(p); } catch { return null; } },
    text: (p) => { try { const fd = vfs.open(p, 0, 0); try { return td.decode(vfs.readAll(fd)); } finally { vfs.close(fd); } } catch { return null; } },
  };
  // An accessor: node's initializeCJS sets runMain (executeUserEntryPoint) after this, as a program may.
  let runMain = Module.runMain, first = own;
  const wrapped = function (main = process.argv[1], ...rest) {
    if (first) { first = false; return runMain.call(this, main, ...rest); }
    const sub = typeof main === "string" && ctx.host.wasmPackage ? scriptSubstitute([process.execPath, main], ctx.host.cwd, fs, process.env) : null;
    if (sub) {
      const got = ctx.host.wasmPackage(sub.pkg, sub.version);
      ctx.trace("script", main + " -> " + (got.dir ? sub.pkg + "@" + sub.version + " " + (sub.bin ?? "(nothing)") : got.reason));
      if (got.dir && !sub.bin) return;
      if (got.dir) {
        if (process.argv[1] === main) process.argv[1] = got.dir + "/" + sub.bin;
        main = got.dir + "/" + sub.bin;
        dropEnv(sub.dropEnv, process.env, true);
      }
    }
    return runMain.call(this, main, ...rest);
  };
  Object.defineProperty(Module, "runMain", { get: () => wrapped, set: (f) => { runMain = f; }, enumerable: true, configurable: true });
}

function redirectPackages(ctx) {
  const { Module } = ctx.requireBuiltin("internal/modules/cjs/loader");
  // node's own Module._load, before the program's code (which may replace it): the substitutes' own modules load with
  // it (impl-napi.js; gatsby's engines' validation allows only builtins and the engines' files).
  ctx.moduleLoad = Module._load;
  const vfs = ctx.host.vfs;
  const td = new TextDecoder();
  const readJson = (p) => { try { const fd = vfs.open(p, 0, 0); try { return JSON.parse(td.decode(vfs.readAll(fd))); } finally { vfs.close(fd); } } catch { return null; } };
  const found = (dir, name, version) => {
    for (const nm of Module._nodeModulePaths(dir)) {
      const pj = readJson(nm + "/" + name + "/package.json");
      if (pj && (version === undefined || pj.version === version)) return { dir: nm + "/" + name, pj };
    }
    return null;
  };
  // A fetched copy only with its dependencies (FETCH installs them into its node_modules).
  const complete = (dir) => (dir && Object.keys(readJson(dir + "/package.json")?.dependencies ?? {}).every((d) => found(dir, d)) ? dir : null);
  const memo = new Map();
  /** For the package REDIRECT names installed at `pkgDir` (its package.json `pj`): { name, dir, entries } or null. */
  const targetOf = (r, pkgDir, pj) => {
    if (!memo.has(pkgDir)) {
      const to = found(pkgDir.slice(0, pkgDir.lastIndexOf("/node_modules/")) || "/", r.use, pj.version)?.dir ?? complete(ctx.host.wasmPackage?.(r.use, pj.version)?.dir) ?? null;
      ctx.trace("redirect", r.name + "@" + pj.version + " -> " + (to ?? "(none)"));
      // Its entry points (main, the "." export's targets): a path another resolver found (vite's) is redirected too.
      const leaves = (x) => (typeof x === "string" ? [x] : x && typeof x === "object" ? Object.values(x).flatMap(leaves) : []);
      const ex = pj.exports && (typeof pj.exports === "string" || Array.isArray(pj.exports) || !Object.keys(pj.exports).some((k) => k.startsWith(".")) ? pj.exports : pj.exports?.["."]);
      const entries = new Set([pj.main ?? "index.js", ...leaves(ex)].map((p) => pkgDir + "/" + p.replace(/^\.\//, "")));
      memo.set(pkgDir, to && { name: r.use, dir: to, entries });
    }
    return memo.get(pkgDir);
  };
  // A bare specifier from a module in fromDir, or a resolved path that is one of such a package's entry points.
  const bySpecifier = (specifier, fromDir) => {
    const r = REDIRECT.find((x) => x.name === specifier);
    const from = r && found(fromDir, r.name);
    return from ? targetOf(r, from.dir, from.pj) : null;
  };
  const byPath = (path) => {
    for (const r of REDIRECT) {
      const i = path.lastIndexOf("/node_modules/" + r.name + "/");
      if (i < 0) continue;
      const pkgDir = path.slice(0, i + 14 + r.name.length), pj = readJson(pkgDir + "/package.json");
      const t = pj?.name === r.name && targetOf(r, pkgDir, pj);
      if (t && t.entries.has(path)) return t;
    }
    return null;
  };
  const self = (t) => ({ id: t.dir + "/package.json", filename: t.dir + "/package.json", paths: Module._nodeModulePaths(t.dir) });
  const resolveFilename = Module._resolveFilename;
  Module._resolveFilename = function _resolveFilename(request, parent, isMain, options) {
    if (REDIRECT.some((x) => x.name === request)) {
      const dir = parent?.filename ? parent.filename.slice(0, parent.filename.lastIndexOf("/")) || "/" : options?.paths?.[0] ?? ctx.host.cwd;
      const t = bySpecifier(request, dir);
      if (t) return resolveFilename.call(this, t.name, self(t), isMain);
    }
    const path = resolveFilename.call(this, request, parent, isMain, options);
    const t = typeof path === "string" && path.includes("/node_modules/") && byPath(path);
    return t ? resolveFilename.call(this, t.name, self(t), isMain) : path;
  };
  /** For webpod_esm's resolve: the specifier and parent to resolve instead of (specifier, parent), or null. */
  ctx.redirect = (specifier, parentPath) => {
    const t = bySpecifier(specifier, parentPath.slice(0, parentPath.lastIndexOf("/")) || "/");
    return t && { specifier: t.name, parent: t.dir + "/package.json" };
  };
  ctx.redirectPath = (path) => {
    const t = path.includes("/node_modules/") && byPath(path);
    return t && { specifier: t.name, parent: t.dir + "/package.json" };
  };
}

function routeEsmLoader(ctx) {
  const esm = ctx.internalBinding("webpod_esm");
  const L = ctx.requireBuiltin("internal/modules/esm/loader");
  // module.register (node:module's, taken from here when node:module loads) and --experimental-loader: hooks on
  // node's hooks thread, which webpod_esm then asks for every module.
  const nodeRegister = L.register;
  L.register = function register(...args) {
    esm.customize();
    return nodeRegister.apply(this, args);
  };
  const { Module } = ctx.requireBuiltin("internal/modules/cjs/loader");
  if (Module.register === nodeRegister) Module.register = L.register;
  if (ctx.requireBuiltin("internal/modules/esm/utils").shouldSpawnLoaderHookWorker() && ctx.requireBuiltin("internal/options").getOptionValue("--experimental-loader").length > 0) esm.customize();
  const get = L.getOrInitializeCascadedLoader;
  // import's last argument: isEntryPoint (node 22: after the attributes; node 24: after the phase). Its attributes: an
  // import()'s that node's callback passes on (the importModuleDynamically of node -e's script, a program's of a vm one).
  L.getOrInitializeCascadedLoader = () => {
    const loader = get();
    if (!loader.__webpod) Object.assign(loader, { __webpod: true, import: (specifier, parentURL, attributes, ...rest) => esm.importModule(specifier, parentURL, attributes ? { with: attributes } : undefined, rest.at(-1) === true), importSyncForRequire: esm.importSyncForRequire, ...evalModules(ctx, esm) });
    return loader;
  };
}

/**
 * --env-file / --env-file-if-exists (node.cc, before the environment exists: Dotenv::GetDataFromArgs, ParsePath, then
 * SetEnvironment): the files in order, a later one's keys over an earlier one's, none over the environment's. False:
 * a file is missing, the process exited.
 * NODE_OPTIONS from a file would change node's options, which host mode took already: that process falls back.
 */
function loadEnvFiles(ctx, execArgv) {
  const files = [];
  for (let i = 0; i < execArgv.length; i++) {
    const m = /^(--env-file(?:-if-exists)?)(?:=(.*))?$/s.exec(execArgv[i]);
    if (m) files.push({ path: m[2] ?? execArgv[++i], optional: m[1] === "--env-file-if-exists" });
  }
  if (!files.length) return true;
  const fs = ctx.requireBuiltin("fs"), { parseEnv } = ctx.internalBinding("util");
  const store = {}, missing = [];
  for (const f of files) {
    let text;
    try { text = fs.readFileSync(f.path, "utf8"); } catch {
      if (f.optional) ctx.host.write(2, f.path + " not found. Continuing without it.\n");
      else missing.push(f.path);
      continue;
    }
    Object.assign(store, parseEnv(text));
  }
  if (missing.length) {
    ctx.host.write(2, missing.map((p) => (ctx.host.argv[0] ?? "node") + ": " + p + ": not found\n").join(""));
    ctx.loop.exiting = true;
    ctx.host.exit(9);
    return false;
  }
  if (store.NODE_OPTIONS !== undefined && store.NODE_OPTIONS !== ctx.process.env.NODE_OPTIONS) throw ctx.unsupported?.("NODE_OPTIONS in an --env-file") ?? new Error("NODE_OPTIONS in an --env-file is not supported in host mode");
  const env = ctx.process.env;
  for (const [k, v] of Object.entries(store)) if (env[k] === undefined) env[k] = v;
  return true;
}

/**
 * The loader's eval (--input-type=module -e) and the eval of module syntax (-e with import / export, through
 * evalTypeScriptModuleEntryPoint) are createModuleWrap(source, url) then executeModuleJob(url, wrap): the source is
 * checked as a module there (a syntax error lets node retry with the types stripped), and runs as webpod_esm's module
 * at url.
 */
function evalModules(ctx, esm) {
  return {
    createModuleWrap(source, url) {
      ctx.requireBuiltin("internal/deps/acorn/acorn/dist/acorn").parse(source, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true });
      return { __webpodEval: true, source, url };
    },
    executeModuleJob(url, wrap, isEntryPoint) { return esm.evalModule(wrap.source, url, isEntryPoint === true); },
  };
}

// node_options.h OptionType
const OPTION_NOOP = 0, OPTION_V8 = 1, OPTION_BOOLEAN = 2, OPTION_INTEGER = 3, OPTION_UINTEGER = 4, OPTION_STRING_LIST = 7;
const EVAL_OPTIONS = new Set(["--eval", "--print", "-e", "-p"]);
// The guest node's preload (the images' node wrapper): V8's tiers for an emulated CPU, nothing to the host's V8,
// and not in what host processes see. A guest node's execArgv has it, which tools pass on in a child's NODE_OPTIONS or
// command line: a child that runs on the host does not load it (node would throw MODULE_NOT_FOUND on the host).
const GUEST_PRELOAD = "/usr/libexec/webpod/node-flags.cjs";
const loads = (name, value) => name !== "--require" || value !== GUEST_PRELOAD;

// A boolean option, and its --no- name as node's getCLIOptionsValues has it (process.noDeprecation reads --no-deprecation).
// Boolean options that are one field of node's options (node_options.cc: --experimental-require-module, the legacy alias
// of --require-module, sets it too).
const SAME_FIELD = { "--experimental-require-module": "--require-module", "--require-module": "--experimental-require-module" };
const setBoolean = (options, key, value, same = true) => {
  options[key] = value;
  if (key.startsWith("--")) options["--no-" + key.slice(2)] = !value;
  if (same && SAME_FIELD[key]) setBoolean(options, SAME_FIELD[key], value, false);
};

/**
 * NODE_OPTIONS as node takes it (ParseNodeOptionsEnvVar, then its options): words at spaces, a double-quoted part one
 * word (a backslash in it escapes the next character); they end at a word that is no option (node ignores the rest). An
 * option node does not allow there (eval, envVarSettings, --) or without its value is an error. { options, error }: the
 * options as parseNodeArgv's.
 */
const INSPECT_WORDS = Symbol("inspect words");
/**
 * The inspector's options (node's --inspect[=[host:]port], --inspect-brk, --inspect-wait, --inspect-port, its alias
 * --debug-port), of NODE_OPTIONS' words and the command line's: { mode: "inspect" | "wait" | "brk", host, port } or
 * null (none of them activates it). The last host:port given holds, the waiting modes over --inspect.
 */
export function inspectorOptions(words) {
  let mode = null, host = "127.0.0.1", port = 9229;
  const hostPort = (v) => {
    if (v === undefined || v === "") return;
    const i = v.lastIndexOf(":");
    if (i >= 0) { host = v.slice(0, i).replace(/^\[|\]$/g, "") || host; v = v.slice(i + 1); }
    if (/^\d+$/.test(v)) port = Number(v);
  };
  for (let i = 0; i < words.length; i++) {
    const m = /^--(inspect|inspect-brk|inspect-wait|inspect-port|debug-port)(?:=(.*))?$/.exec(words[i]);
    if (!m) continue;
    if (m[1] === "inspect-port" || m[1] === "debug-port") { hostPort(m[2] ?? words[++i]); continue; }
    hostPort(m[2]);
    const k = m[1] === "inspect" ? "inspect" : m[1] === "inspect-brk" ? "brk" : "wait";
    mode = mode === "brk" || (mode === "wait" && k === "inspect") ? mode : k;
  }
  return mode ? { mode, host, port } : null;
}

export function parseNodeOptions(text, info) {
  if (!text) return { options: {} };
  const words = [];
  let quoted = false, fresh = true;
  for (let i = 0; i < text.length; i++) {
    let c = text[i];
    if (c === "\\" && quoted) { if (i + 1 === text.length) return { options: {}, error: "invalid value for NODE_OPTIONS (invalid escape)" }; c = text[++i]; }
    else if (c === " " && !quoted) { fresh = true; continue; }
    else if (c === '"') { quoted = !quoted; continue; }
    if (fresh) { words.push(c); fresh = false; } else words[words.length - 1] += c;
  }
  if (quoted) return { options: {}, error: "invalid value for NODE_OPTIONS (unterminated string)" };
  const options = {};
  if (words.some((w) => w.startsWith("--inspect") || w.startsWith("--debug-port"))) Object.defineProperty(options, INSPECT_WORDS, { value: words });
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (!w.startsWith("-") || w === "-") break;
    const eq = w.startsWith("--") ? w.indexOf("=") : -1, raw = eq > 0 ? w.slice(0, eq) : w;
    const name = info?.aliases.get(raw)?.[0] ?? raw;
    const negated = !info?.options.has(name) && name.startsWith("--no-") && info?.options.get("--" + name.slice(5))?.type === OPTION_BOOLEAN;
    const key = negated ? "--" + name.slice(5) : name, o = info?.options.get(key);
    if (w === "--" || EVAL_OPTIONS.has(name) || o?.envVarSettings === 1) return { options: {}, error: raw + " is not allowed in NODE_OPTIONS" };
    if (!o || o.type === OPTION_NOOP || o.type === OPTION_V8) continue;
    if (o.type === OPTION_BOOLEAN) { setBoolean(options, key, !negated); continue; }
    const value = eq > 0 ? w.slice(eq + 1) : words[++i];
    if (!value || (eq < 0 && value.startsWith("-"))) return { options: {}, error: w + " requires an argument" };
    if (o.type === OPTION_STRING_LIST) { if (loads(key, value)) (options[key] ??= []).push(value); }
    else options[key] = o.type === OPTION_INTEGER || o.type === OPTION_UINTEGER ? Number(value) : value;
  }
  return { options };
}

/**
 * Splits a node command line as node's option parser does for what host mode supports:
 * node [options] [-e code | -p code | script] [options after -e or -p's code] [--] [args]. Unknown options before the
 * script are kept in execArgv (the shim's preflight, design §11.1, has already sent unsupported ones to guest node).
 */
/** The main script's real path (symlinks resolved, as node runs it: npx's node_modules/.bin links), or null. */
function mainScript(ctx, arg) {
  if (typeof arg !== "string" || !arg) return null;
  const out = [];
  for (const c of (arg.startsWith("/") ? arg : String(ctx.host.cwd ?? "/").replace(/\/$/, "") + "/" + arg).split("/")) { if (c === "..") out.pop(); else if (c && c !== ".") out.push(c); }
  const path = "/" + out.join("/");
  try { return ctx.host.vfs.realpath(path); } catch { return path; }
}

export function parseNodeArgv(argv, info) {
  const [exec, ...rest] = argv;
  const execArgv = [], options = {};
  let main, i = 0;
  for (; i < rest.length; i++) {
    const a = rest[i];
    // An option node knows (getCLIOptionsInfo): its value, inline (--x=v) or the next argument, goes into the
    // options (--require, --import and --conditions take effect that way), never taken for the script.
    const eq = a.startsWith("--") ? a.indexOf("=") : -1;
    let name = eq > 0 ? a.slice(0, eq) : a;
    name = info?.aliases.get(name)?.[0] ?? name;
    const negated = !info?.options.has(name) && name.startsWith("--no-") && info?.options.get("--" + name.slice(5))?.type === OPTION_BOOLEAN;
    const o = EVAL_OPTIONS.has(name) ? undefined : info?.options.get(negated ? "--" + name.slice(5) : name);
    if (o && o.type !== OPTION_BOOLEAN && o.type !== OPTION_NOOP && o.type !== OPTION_V8) {
      const value = eq > 0 ? a.slice(eq + 1) : rest[++i];
      execArgv.push(...(eq > 0 ? [a] : [a, value]));
      if (value === undefined) break;
      if (o.type === OPTION_STRING_LIST) { if (loads(name, value)) (options[name] ??= []).push(value); }
      else options[name] = o.type === OPTION_INTEGER || o.type === OPTION_UINTEGER ? Number(value) : value;
      continue;
    }
    if (o?.type === OPTION_BOOLEAN) { execArgv.push(a); setBoolean(options, negated ? "--" + name.slice(5) : name, !negated); continue; }
    // The code (-e, --eval, -p, --print, node's alias -pe for --print --eval): -e's, --eval's and -pe's the next word,
    // which is no option (else node's "requires an argument", exit 9), --eval=code's inline; -p's and --print's (=x: x
    // is none) the next word when it is no option (node's alias "--print <arg>"), else they print what the script, or
    // stdin, gives. Node's options go on after it (a later -e's code replaces it), then its arguments: from the first
    // word that is no option, or after --.
    const ev = eq > 0 ? a.slice(0, eq) : a;
    if (ev === "-e" || ev === "--eval" || ev === "-p" || ev === "--print" || (ev === "-pe" && eq < 0)) {
      const word = rest[i + 1] !== undefined && !rest[i + 1].startsWith("-");
      const string = (ev === "-e" || ev === "--eval" || ev === "-pe") && eq < 0;
      if (string && !word) return { argv: [exec], execArgv, options, error: (ev === "-e" ? "-e" : "--eval") + " requires an argument" };
      const inline = ev === "--eval" && eq > 0;
      const code = inline ? a.slice(eq + 1) : word ? rest[++i] : null;
      execArgv.push(a, ...(!inline && code !== null ? [code] : []));
      if (ev !== "-e" && ev !== "--eval") options["--print"] = true;
      if (code === null) continue;
      options["--eval"] = code;
      options["[has_eval_string]"] = true;
      main = "internal/main/eval_string";
      continue;
    }
    if (a === "--") { i++; break; }
    if (!a.startsWith("-") || a === "-") break;
    execArgv.push(a);
    // Options node's lib reads that host mode honours (getOptionValue): require(esm) and its format detection.
    const flag = /^--(no-)?(experimental-require-module|require-module|experimental-detect-module)$/.exec(a);
    if (flag) setBoolean(options, "--" + flag[2], !flag[1]);
    else if (a.startsWith("--trace-require-module=")) options["--trace-require-module"] = a.slice(a.indexOf("=") + 1);
    else if (a === "--trace-require-module" && i + 1 < rest.length) { options["--trace-require-module"] = rest[++i]; execArgv.push(rest[i]); }
  }
  // -p without its code, nor a script: node's eval_stdin (the code from stdin), printed
  if (!main && options["--print"] && (i >= rest.length || rest[i] === "-")) main = "internal/main/eval_stdin";
  return { argv: [exec, ...rest.slice(i)], execArgv, options, main };
}

/** node_options.cc GetBashCompletion: `node --completion-bash`, of the options node knows. */
function bashCompletion({ options, aliases }) {
  const names = [...options.keys(), ...aliases.keys()].filter((k) => k[0] !== "[");
  return "_node_complete() {\n  local cur_word options\n  cur_word=\"${COMP_WORDS[COMP_CWORD]}\"\n  if [[ \"${cur_word}\" == -* ]] ; then\n" +
    "    COMPREPLY=( $(compgen -W '" + names.join(" ") + "' -- \"${cur_word}\") )\n    return 0\n  else\n    COMPREPLY=( $(compgen -f \"${cur_word}\") )\n" +
    "    return 0\n  fi\n}\ncomplete -o filenames -o nospace -o bashdefault -F _node_complete node node_g\n";
}

/**
 * JSC's Error.stack is only frames ("fn@url:line:col"), without the "Name: message" line V8 starts with; node
 * prints such an error as [stack]. An error JSC made itself (`null.x`'s TypeError: src/stack-trace.js formats the
 * others) gets V8's shape when an uncaught exception prints it, made by node's PrepareStackTraceCallback.
 */
function v8StyleStack(ctx, err) {
  const s = err?.stack;
  if (typeof s !== "string" || /^\s+at /m.test(s) || !(err instanceof Error) || !ctx.prepareStackTrace) return;
  let value;
  try { value = ctx.prepareStackTrace(globalThis, err, parseStack(s).map((f) => new CallSite(f))); } catch { return; }
  try { Object.defineProperty(err, "stack", { value, writable: true, configurable: true }); } catch {}
}

function unsupportedCause(err) {
  for (let e = err, n = 0; e && n < 64; e = e.cause, n++) {
    if (e.code === "ERR_WEBPOD_HOST_UNSUPPORTED" || (n > 0 && /^webpod: .+ is not supported in host mode/.test(e.message))) return e;
  }
  return null;
}

/** errors.triggerUncaughtException: process._fatalException, else print as node does and exit. */
export function fatal(ctx, err, fromPromise) {
  const process = ctx.process;
  if (jscStacks) v8StyleStack(ctx, err);
  ctx.trace("fatal", String(err?.stack ?? err).slice(0, 600));
  let handled = false;
  try { handled = process._fatalException(err, fromPromise); } catch (e) { ctx.host.write(2, String(e?.stack ?? e) + "\n"); ctx.host.exit(7); return; }
  // Handled, or it exited (a worker thread's handler ends with process.exit(), which never returns in node).
  if (handled || ctx.loop.exiting) return;
  // Something host mode cannot do: the owner falls back to regular node. Also when it is
  // what the error was caused by: napi-rs loaders catch each failed attempt (our dlopen's among them) and throw
  // "Cannot find native binding" with copies of those errors (their messages only) chained as its cause (oxlint,
  // which has no wasm build).
  const unsupported = unsupportedCause(err);
  if (unsupported && ctx.host.fallback) {
    ctx.loop.exiting = true;
    ctx.host.fallback(String(unsupported.message).replace(/^webpod: /, "").replace(/ \(WEBPOD_NODE=guest.*$/, ""));
    return;
  }
  let text;
  try {
    const [before, after] = ctx.enhanceStack ?? [];
    if (before) before(err);
    text = after ? after(err) : err?.stack ?? String(err);
  } catch { text = String(err?.stack ?? err); }
  const source = ctx.errorSource?.(err) ?? "";
  ctx.host.write(2, source + (typeof text === "string" ? text : String(err)) + "\n\nNode.js " + process.version + "\n");
  // _fatalException emitted 'exit' (node then exits without it again: the listeners ran twice).
  ctx.loop.exiting = true;
  ctx.host.exit(ctx.exitInfo[2] ? ctx.exitInfo[1] : 1);
}
