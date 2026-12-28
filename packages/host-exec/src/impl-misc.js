// Small bindings: uv, trace_events, contextify (CJS compile), credentials helpers, timers glue.
import { impls } from "./impls.js";
// The realm's Web Locks (node's bootstrap puts its own navigator over the realm's).
const realmLocks = globalThis.navigator?.locks ?? null;
Object.assign(impls, {
  // node:sea (node_sea.cc): a host process is no single executable application.
  sea: () => ({ isSea: () => false, isExperimentalSeaWarningNeeded: () => false, getAsset: () => undefined, getAssetKeys: () => [] }),
  // node 24's Web Locks (navigator.locks, node_locks.cc): a process's locks, every thread's, as the realm's of names
  // of this process's own (its page session and pid). A request's callback runs in this process's loop; a lock stolen
  // from it ends its request with LOCK_STOLEN, as there.
  locks: (ctx, b) => {
    if (!realmLocks) return {};
    const prefix = () => "webpod-node-lock:" + (ctx.host.session || "-") + ":" + ctx.process.pid + ":";
    const clients = new Map();
    return {
      request: (name, clientId, mode, steal, ifAvailable, callback) => {
        ctx.loop.ref();
        const key = prefix() + name;
        const released = realmLocks.request(key, { mode, steal, ifAvailable }, (lock) => new Promise((resolve, reject) => {
          if (lock) clients.set(key, clientId);
          ctx.loop.callback(() => {
            let r;
            try { r = callback(lock ? { name, mode: lock.mode } : null); } catch (e) { return reject(e); }
            Promise.resolve(r).then(resolve, reject);
          });
        }));
        return new Promise((resolve, reject) => released.then(
          (v) => { ctx.loop.unref(); ctx.loop.callback(() => resolve(v)); },
          (e) => { ctx.loop.unref(); ctx.loop.callback(() => reject(e?.name === "AbortError" && steal !== true ? new Error(b.LOCK_STOLEN_ERROR) : e)); },
        ));
      },
      query: async () => {
        const q = await realmLocks.query(), p = prefix();
        const mine = (list) => (list ?? []).filter((l) => l.name?.startsWith(p)).map((l) => ({ name: l.name.slice(p.length), mode: l.mode, clientId: clients.get(l.name) ?? l.clientId }));
        return { held: mine(q.held), pending: mine(q.pending) };
      },
    };
  },
  uv: (ctx, b, ref) => {
    const map = new Map(ref.errmap);
    return { errmap: new Map(ref.errmap), errname: (e) => map.get(e)?.[0] ?? "Unknown system error " + e, getErrorMap: () => new Map(ref.errmap), getErrorMessage: (e) => map.get(e)?.[1] ?? "Unknown system error " + e };
  },
  // node's callback for WebAssembly.compileStreaming and instantiateStreaming (boot.js streamWasm).
  wasm_web_api: (ctx) => ({ setImplementation: (fn) => { ctx.wasmStreaming = fn; } }),
  internal_only_v8: (ctx) => ({ queryObjects: () => { throw ctx.unsupported?.("v8.queryObjects") ?? new Error("v8.queryObjects is not supported in host mode"); } }),
  // v8.getHeapStatistics() and friends: the realm has no heap API; report a plausible fixed heap.
  v8: (ctx, b, ref) => ({
    cachedDataVersionTag: () => 0,
    setFlagsFromString: () => {},
    isStringOneByteRepresentation: (s) => !/[^\u0000-\u00ff]/.test(s),
    updateHeapStatisticsBuffer: () => {
      const a = b.heapStatisticsBuffer, k = ref.data;
      const limit = globalThis.performance?.memory?.jsHeapSizeLimit ?? 4144e6;
      a.fill(0);
      a[k.kTotalHeapSizeIndex] = 64e6; a[k.kTotalPhysicalSizeIndex] = 64e6; a[k.kUsedHeapSizeIndex] = 32e6;
      a[k.kTotalAvailableSize] = limit - 32e6; a[k.kHeapSizeLimitIndex] = limit; a[k.kNumberOfNativeContextsIndex] = 1;
    },
    updateHeapCodeStatisticsBuffer: () => b.heapCodeStatisticsBuffer.fill(0),
    updateHeapSpaceStatisticsBuffer: () => b.heapSpaceStatisticsBuffer.fill(0),
    getCppHeapStatistics: () => ({}),
    setHeapSnapshotNearHeapLimit: () => {},
  }),
  // ICU's default locale (navigator.language), as node takes it at start from the first of LC_ALL, LC_MESSAGES and LANG
  // that is set: de_DE.UTF-8 is de-DE, C or POSIX en-US, an empty one und, none en-US. emscripten's environment asks for
  // it (navigator.languages: @img/sharp-wasm32).
  config: (ctx) => ({
    getDefaultLocale: () => {
      const v = ["LC_ALL", "LC_MESSAGES", "LANG"].map((k) => ctx.host.env[k]).find((x) => x !== undefined);
      if (v === undefined) return "en-US";
      const base = v.split(/[.@]/)[0], m = /^([a-zA-Z]{2,3})(?:_([a-zA-Z]{2}|\d{3}))?$/.exec(base);
      return base === "C" || base === "POSIX" ? "en-US" : m ? m[1].toLowerCase() + (m[2] ? "-" + m[2].toUpperCase() : "") : "und";
    },
  }),
  // process.report: a minimal report of the guest (tools read the libc family from it, e.g. npm's
  // platform checks for optional dependencies). host.os.libc: { family: "glibc"|"musl", version }.
  report: (ctx) => {
    const state = { compact: false, excludeNetwork: false, excludeEnv: false, directory: "", filename: "", signal: "SIGUSR2", onFatal: false, onSignal: false, onUncaught: false };
    const getReport = () => {
      const libc = ctx.host.os?.libc ?? { family: "glibc", version: "2.36" };
      const p = ctx.process;
      const header = { reportVersion: 3, event: "JavaScript API", trigger: "GetReport", nodejsVersion: p.version, arch: p.arch, platform: p.platform, componentVersions: p.versions, release: p.release, osName: "Linux", host: ctx.host.os?.hostname ?? "webpod", cwd: ctx.host.cwd, commandLine: [...ctx.host.argv] };
      if (libc.family === "glibc") header.glibcVersionRuntime = header.glibcVersionCompiler = libc.version;
      const sharedObjects = libc.family === "musl" ? ["/lib/ld-musl-x86_64.so.1"] : ["/lib/x86_64-linux-gnu/libc.so.6"];
      return JSON.stringify({ header, javascriptStack: { message: "No stack.", stack: [] }, javascriptHeap: {}, libuv: [], workers: [], environmentVariables: state.excludeEnv ? undefined : { ...ctx.host.env }, sharedObjects });
    };
    return {
      writeReport: () => { throw ctx.unsupported?.("process.report.writeReport") ?? new Error("writeReport is not supported in host mode"); },
      getReport,
      getCompact: () => state.compact, setCompact: (v) => { state.compact = v; },
      getExcludeNetwork: () => state.excludeNetwork, setExcludeNetwork: (v) => { state.excludeNetwork = v; },
      getExcludeEnv: () => state.excludeEnv, setExcludeEnv: (v) => { state.excludeEnv = v; },
      getDirectory: () => state.directory, setDirectory: (v) => { state.directory = v; },
      getFilename: () => state.filename, setFilename: (v) => { state.filename = v; },
      getSignal: () => state.signal, setSignal: (v) => { state.signal = v; },
      shouldReportOnFatalError: () => state.onFatal, setReportOnFatalError: (v) => { state.onFatal = v; },
      shouldReportOnSignal: () => state.onSignal, setReportOnSignal: (v) => { state.onSignal = v; },
      shouldReportOnUncaughtException: () => state.onUncaught, setReportOnUncaughtException: (v) => { state.onUncaught = v; },
    };
  },
  trace_events: () => ({ getCategoryEnabledBuffer: () => new Uint8Array(1), isTraceCategoryEnabled: () => false, trace: () => {}, setTraceCategoryStateUpdateHandler: () => {}, getEnabledCategories: () => undefined, hasAgent: () => false }),
  // The channels node's C++ publishes to (linked by name, their subscriber counts in `subscribers`): none here.
  diagnostics_channel: () => ({ linkNativeChannel: () => {}, notifyChannelActive: () => {}, notifyChannelInactive: () => {} }),
  contextify: (ctx) => {
    const IMPORT_CALL = /\bimport\s*\(/;
    const ESM_HINTS = [/Cannot use import statement outside a module/, /Unexpected token 'export'/, /Cannot use 'import\.meta' outside a module/, /await is only valid in async functions/];
    // A hashbang is only valid at the very start of a script, not in a Function body: keep it as a comment.
    // The realm's own Function (webpod_esm wraps the global one for code made at run time).
    const RealmFunction = Function.prototype.constructor;
    // Node retries a CommonJS compile that failed on ES module syntax as a module (--experimental-detect-module).
    // V8's messages name that syntax; JavaScriptCore's and SpiderMonkey's differ, so otherwise acorn decides: the
    // source parses as a module.
    const esmSyntax = (code, e) => {
      if (ESM_HINTS.some((r) => r.test(e.message))) return true;
      try {
        ctx.requireBuiltin("internal/deps/acorn/acorn/dist/acorn").parse(code, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true });
        return true;
      } catch { return false; }
    };
    // map, then edits made on what map's code is: the positions of what runs -> the source's.
    const after = (code, edits, map) => { if (!edits?.length) return map; const inner = coverage.positionMap(code, edits); return (l, c) => map(...inner(l, c)); };
    // AsyncLocalStorage across await (impl-acf.js): { code: the source rewritten, or as it is, map }. Code instrumented
    // for coverage (map) is rewritten as it is (src/coverage.js's order: the instrumentation first, on the source),
    // its edits added to map (not cached then).
    const acf = (code, filename, map) => {
      if (!ctx.acf) return { code, map };
      if (!map) return { code: ctx.acf.rewrite(code, { filename }), map };
      const edits = [];
      const out = ctx.acf.rewrite(code, { filename, edits });
      return { code: out, map: after(code, edits, map) };
    };
    // As node's old Module.wrap: the source's lines keep their numbers in error stacks (the Function constructor's
    // would be two lines down), only the first line's columns are shifted.
    const kContext = ctx.privateSymbols.contextify_context_private_symbol, INTERNAL = Symbol("internal context");
    const compile = (params, code, filename, map) => {
      const head = "(function (" + params.join(", ") + ") { ";
      const edits = map ? [] : undefined;
      const make = (c) => evaluateAs(head + (c.startsWith("#!") ? "//" + c.slice(2) : c) + "\n})", filename, head.length, after(code, edits, map));
      return ctx.acf ? ctx.acf.compile(code, { filename, ...(edits ? { edits } : {}) }, make) : make(code);
    };
    // While precise coverage is on (src/coverage.js), code compiled as kind is instrumented: { code, map } (map: the
    // positions of what runs -> the source's), import() rewritten after (rewrite(code, edits)). Else the source.
    const covered = (code, kind, filename, rewrite) => {
      const url = typeof filename === "string" && filename.startsWith("/") ? ctx.requireBuiltin("internal/url").pathToFileURL(filename).href : filename;
      const cov = coverage.active ? coverage.instrument(code, kind, url, ctx.requireBuiltin("internal/deps/acorn/acorn/dist/acorn").parse) : null;
      if (!cov) return { code: rewrite && IMPORT_CALL.test(code) ? rewrite(code) : code, map: undefined };
      let map = coverage.positionMap(code, cov.edits), out = cov.code;
      if (rewrite && IMPORT_CALL.test(out)) {
        const edits = [];
        out = rewrite(out, edits);
        if (edits.length) { const inner = coverage.positionMap(cov.code, edits), outer = map; map = (l, c) => outer(...inner(l, c)); }
      }
      return { code: out, map };
    };
    // For the vm contexts' compileFunction (impl-vm.js).
    ctx.covered = covered;
    return {
      compileFunctionForCJSLoader: (content, filename, isSeaMain, shouldDetect) => {
        // WEBPOD_HOST_STATS: CommonJS modules compiled, their length, ms.
        const st = (ctx.cjsStats ??= { n: 0, bytes: 0, ms: 0 }), t0 = ctx.now();
        st.n++; st.bytes += content.length;
        // A package's file host mode compiles with an edit (compat.js MODULE_COMPAT).
        content = moduleCompat(filename, content, ctx.host?.env);
        // emscripten's pthreads glue: light Web Workers started ahead for its pthreads, its wasm's waits sliced on WebKit
        // (impl-worker.js host.emGlue).
        if (content.includes('"em-pthread"')) { ctx.internalBinding("worker"); content = ctx.host?.emGlue?.(content) ?? content; }
        try {
          const esm = ctx.internalBinding("webpod_esm");
          const { code, map } = covered(content, "function", filename, esm.rewriteCJS);
          const fn = compile(["exports", "require", "module", "__filename", "__dirname"], code, filename, map);
          // While the module runs, functions it makes with the Function constructor resolve import() against it.
          const run = function (...args) {
            esm.scripts.push(filename);
            try { return Reflect.apply(fn, this, args); } finally { esm.scripts.pop(); }
          };
          const { sourceMapURL, sourceURL } = moduleSourceMaps(ctx, content, filename, "script");
          return { cachedDataRejected: false, sourceMapURL, sourceURL, function: run, canParseAsESM: false };
        } catch (e) {
          if (shouldDetect && e instanceof SyntaxError && esmSyntax(content, e)) return { cachedDataRejected: false, sourceMapURL: undefined, function: undefined, canParseAsESM: true };
          ctx.trace("compile-error", filename + ": " + e.message + " :: " + JSON.stringify(String(content).slice(0, 120)));
          throw e;
        } finally {
          st.ms += ctx.now() - t0;
        }
      },
      compileFunction: (code, filename, lineOffset, columnOffset, cachedData, produceCachedData, parsingContext, contextExtensions, params, hostDefinedOptionId) => {
        // (its import(): by its host-defined option, webpod_esm scriptImports)
        const c = covered(code, "function", filename, ctx.internalBinding("webpod_esm").scriptImports(hostDefinedOptionId, filename));
        const fn = compile(params ?? [], c.code, filename, c.map);
        // The key node's vm registers importModuleDynamically under (esm/utils registerModule), as ContextifyScript's.
        if (hostDefinedOptionId !== undefined) Object.defineProperty(fn, ctx.privateSymbols.host_defined_option_symbol, { value: hostDefinedOptionId });
        return { function: fn, sourceMapURL: undefined, cachedDataRejected: false };
      },
      containsModuleSyntax: (code) => { try { new RealmFunction(code.startsWith("#!") ? "//" + code.slice(2) : code); return false; } catch (e) { return e instanceof SyntaxError && esmSyntax(code, e); } },
      ContextifyScript: class ContextifyScript {
        // Compiled as node does at construction (syntax errors throw here), run by indirect eval
        // (global scope, script semantics). node's vm.Script overrides runInThisContext and calls
        // this method with a null context.
        constructor(code, filename, lineOffset, columnOffset, cachedData, produceCachedData, parsingContext, hostDefinedOptionId) {
          new RealmFunction(code);
          // V8's sourceURL and sourceMapURL (vm.Script's; node's CommonJS loader reads them), read when first asked.
          for (const [k, name] of [["sourceURL", "sourceURL"], ["sourceMapURL", "sourceMappingURL"]]) {
            const own = (v) => Object.defineProperty(this, k, { value: v, writable: true, enumerable: true, configurable: true });
            Object.defineProperty(this, k, { get: () => (own(magicComment(code, name, lineComments(ctx, "script"))), this[k]), set: own, enumerable: true, configurable: true });
          }
          this.internal = code === "this";
          // import() in it (node -e, vm with the main context's loader) goes to Node's loader, relative to the file
          // when the script has one, else to the cwd, as in node; with an importModuleDynamically of the program's, to
          // that (webpod_esm scriptImports).
          const c = covered(code, "script", filename, ctx.internalBinding("webpod_esm").scriptImports(hostDefinedOptionId, filename));
          const a = acf(c.code, typeof filename === "string" && filename.startsWith("/") ? filename : undefined, c.map);
          if (a.map) stackSources.set(filename, { name: filename, column: 0, map: a.map });
          this.code = a.code + "\n//# sourceURL=" + filename;
          // The key node's ESM loader registers dynamic import() callbacks under (esm/utils registerModule).
          if (hostDefinedOptionId !== undefined) this[ctx.privateSymbols.host_defined_option_symbol] = hostDefinedOptionId;
        }
        runInContext(contextified) {
          if (contextified != null && !(this.internal && contextified[kContext] === INTERNAL)) throw ctx.unsupported?.("vm contexts") ?? new Error("vm contexts are not supported in host mode");
          return contextified != null ? globalThis : (0, eval)(this.code);
        }
      },
      // node's internal/util getInternalGlobal, vm.runInNewContext("this", undefined, { contextName: "internal" }): another
      // realm's RegExp for its side-effect-free calls (web streams' reader release: the end of every for await over a
      // ReadableStream). Without vm contexts, this realm's: the one context, for that script only.
      makeContext: (sandbox, name) => {
        if (name !== "internal") throw ctx.unsupported("vm.createContext");
        Object.defineProperty(sandbox, kContext, { value: INTERNAL });
        return sandbox;
      },
      // (no watchdog can stop a running script: started, as the REPL asks before each line, and never had a SIGINT)
      startSigintWatchdog: () => true, stopSigintWatchdog: () => false, watchdogHasPendingSigint: () => false,
    };
  },
});
