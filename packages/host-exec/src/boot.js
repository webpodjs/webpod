// Boots Node's own lib on bindings of ours, in whatever realm this runs in (a Worker in the
// browser, a vm context in the spike). Mirrors node.cc / node_realm.cc / node_builtins.cc.
// The realm's Function, taken before webpod_esm wraps the global one for user code.
const BuiltinFunction = Function;

// thread: a worker_threads thread (impl-worker.js): node's switches for a thread that does not own the process state,
// and internal/main/worker_thread, which runs what the parent's LOAD_SCRIPT message says.
export function bootNode({ sources, functions, makeBindings, processInfo, env = {}, mainId = "internal/main/run_main_module", thread = false, trace = () => {} }) {
  const params = (id) =>
    id === "internal/bootstrap/realm" ? ["process", "getLinkedBinding", "getInternalBinding", "primordials"]
    : id.startsWith("internal/per_context/") ? ["exports", "primordials", "privateSymbols", "perIsolateSymbols"]
    : id.startsWith("internal/main/") || id.startsWith("internal/bootstrap/") ? ["process", "require", "internalBinding", "primordials"]
    : ["exports", "require", "module", "process", "internalBinding", "primordials"];
  const compile = (id) => {
    if (functions?.[id]) return functions[id];
    const src = sources[id];
    if (src === undefined) throw new Error("no builtin " + id);
    const fn = new BuiltinFunction(...params(id), src + "\n//# sourceURL=node:" + id);
    return jscStacks && jscStackMarks[id] ? markStackFrames(fn, id, jscStackMarks[id]) : fn;
  };
  // V8's stack trace API on JavaScriptCore and SpiderMonkey (src/stack-trace.js), before the primordials take Error's
  // functions: the stack of an error is what node's PrepareStackTraceCallback makes of its CallSites, once there.
  let realm = null;
  const emulatedStacks = installStackTraces(() => realm?.prepareStackTrace);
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
  for (const [k, v] of Object.entries({ version: "v" + versions.node, versions: Object.freeze({ ...versions }), arch, platform, release: { ...release } })) {
    Object.defineProperty(process, k, { value: v, enumerable: true, writable: false, configurable: false });
  }
  process.env = env;
  // kExiting, kExitCode, kHasExitCode (node_process_object.cc)
  const exitInfo = new Int32Array(3);
  Object.defineProperty(process, privateSymbols.exit_info_private_symbol, { value: exitInfo });
  const ctx = { exitInfo, functions, sources, compile, params, privateSymbols, perIsolateSymbols, primordials, perContextExports, process, trace };
  realm = ctx;
  ctx.loop = new Loop(ctx);
  syncWasmOnWebKit();
  holdWasmCompiles(ctx.loop);
  const bindings = makeBindings(ctx);
  const getInternalBinding = (name) => {
    const b = bindings[name];
    if (!b) throw new Error("No such binding: " + name);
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
  // node's SelectLoadMode: -e/-p run internal/main/eval_string, else the main module.
  const start = () => {
    const cli = parseNodeArgv(ctx.host.argv, ctx.internalBinding("options").getCLIOptionsInfo());
    ctx.host.argv = cli.argv;
    ctx.host.execArgv = cli.execArgv;
    ctx.host.cli = { ...(ctx.host.cli ?? {}), ...cli.options };
    routeEsmLoader(ctx);
    ctx.loop.callback(() => run(thread ? "internal/main/worker_thread" : cli.main ?? mainId));
  };
  return { ctx, start };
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
 * entry, --import, import() from Node's own code) goes to webpod_esm instead, and so does require(esm)
 * (loadESMFromCJS's importSyncForRequire: webpod_esm's synchronous graphs).
 */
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
  if (!ctx.requireBuiltin("internal/modules/esm/utils").forceDefaultLoader() && ctx.requireBuiltin("internal/options").getOptionValue("--experimental-loader").length > 0) esm.customize();
  const get = L.getOrInitializeCascadedLoader;
  L.getOrInitializeCascadedLoader = () => {
    const loader = get();
    if (!loader.__webpod) Object.assign(loader, { __webpod: true, import: (specifier, parentURL) => esm.importModule(specifier, parentURL), importSyncForRequire: esm.importSyncForRequire });
    return loader;
  };
}

// node_options.h OptionType
const OPTION_NOOP = 0, OPTION_V8 = 1, OPTION_BOOLEAN = 2, OPTION_INTEGER = 3, OPTION_UINTEGER = 4, OPTION_STRING_LIST = 7;
const EVAL_OPTIONS = new Set(["--eval", "--print", "-e", "-p"]);

/**
 * Splits a node command line as node's option parser does for what host mode supports:
 * node [options] [-e code | -p code | script] [args]. Unknown options before the script are kept in
 * execArgv (the shim's preflight, design §11.1, has already sent unsupported ones to guest node).
 */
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
      if (o.type === OPTION_STRING_LIST) (options[name] ??= []).push(value);
      else options[name] = o.type === OPTION_INTEGER || o.type === OPTION_UINTEGER ? Number(value) : value;
      continue;
    }
    if (o?.type === OPTION_BOOLEAN) { execArgv.push(a); options[negated ? "--" + name.slice(5) : name] = !negated; continue; }
    if (a === "-e" || a === "--eval" || a === "-p" || a === "--print") {
      execArgv.push(a, rest[i + 1]);
      options["--eval"] = rest[++i] ?? "";
      options["[has_eval_string]"] = true;
      if (a === "-p" || a === "--print") options["--print"] = true;
      main = "internal/main/eval_string";
      i++;
      break;
    }
    if (a === "--") { i++; break; }
    if (!a.startsWith("-") || a === "-") break;
    execArgv.push(a);
    // Options node's lib reads that host mode honours (getOptionValue): require(esm) and its format detection.
    const flag = /^--(no-)?(experimental-require-module|experimental-detect-module)$/.exec(a);
    if (flag) options["--" + flag[2]] = !flag[1];
    else if (a.startsWith("--trace-require-module=")) options["--trace-require-module"] = a.slice(a.indexOf("=") + 1);
    else if (a === "--trace-require-module" && i + 1 < rest.length) { options["--trace-require-module"] = rest[++i]; execArgv.push(rest[i]); }
  }
  return { argv: [exec, ...rest.slice(i)], execArgv, options, main };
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
