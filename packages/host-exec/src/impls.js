// Binding implementations. Each entry: (ctx, base, ref) => properties overriding the traced stubs of src/bindings.js.
const hostPerf = globalThis.performance, hostNow0 = hostPerf.now.bind(hostPerf), hostOrigin0 = hostPerf.timeOrigin;
// The realm's TextDecoder takes no views of shared memory, node's Buffer and TextDecoder do: those are decoded from a
// copy (a napi-rs substitute's buffers are views of its wasm memory, which is shared: @rspack/binding's source maps).
const isShared = (x) => typeof SharedArrayBuffer !== "undefined" && x.buffer instanceof SharedArrayBuffer;
export const unshared = (x) => { if (!isShared(x)) return x; const c = new Uint8Array(x.byteLength); c.set(new Uint8Array(x.buffer, x.byteOffset, x.byteLength)); return c; };
// Firefox's TextEncoder.encodeInto writes into no view of shared memory either: there it goes through a copy.
export const encodeInto = (enc, s, dest) => {
  if (!isShared(dest)) return enc.encodeInto(s, dest);
  const tmp = new Uint8Array(Math.min(dest.length, s.length * 3)), r = enc.encodeInto(s, tmp);
  dest.set(tmp.subarray(0, r.written));
  return r;
};
// The realm's Error, before node's bootstrap (or a package) replaces the global.
const RealmError = Error;
// util.getCallSites' scriptIds: one per script name.
const scriptIds = new Map();
const scriptId = (name) => {
  let id = scriptIds.get(name);
  if (id === undefined) scriptIds.set(name, (id = String(scriptIds.size + 1)));
  return id;
};
export const impls = {
  builtins: (ctx) => {
    const ids = Object.keys(ctx.functions ?? ctx.sources);
    return {
      builtinIds: ids,
      natives: ctx.sources ?? {},
      builtinCategories: { cannotBeRequired: [], canBeRequired: ids },
      compileFunction: (id) => ctx.compile(id),
      setInternalLoaders: (ib, req) => { ctx.internalBinding = ib; ctx.requireBuiltin = req; },
      hasCachedBuiltins: () => true,
    };
  },
  util: (ctx, b) => {
    // JavaScriptCore and SpiderMonkey put a call's column at its "(", V8 at the callee's name (test(), it(): node:test's
    // locations): the name's, from the file's line.
    let lines = null;
    const calleeColumn = (file, line, column) => {
      try {
        const path = file.startsWith("file:") ? decodeURIComponent(new URL(file).pathname) : file;
        if (!path.startsWith("/")) return column;
        if (lines?.path !== path) {
          const fd = ctx.host.vfs.open(path, 0, 0);
          try { lines = { path, text: new TextDecoder().decode(ctx.host.vfs.readAll(fd)).split("\n") }; } finally { ctx.host.vfs.close(fd); }
        }
        const s = lines.text[line - 1];
        if (s?.[column - 1] !== "(") return column;
        let i = column - 2;
        while (i >= 0 && /\s/.test(s[i])) i--;
        const end = i;
        while (i >= 0 && /[\w$]/.test(s[i])) i--;
        return end > i ? i + 2 : column;
      } catch { return column; }
    };
    return {
    privateSymbols: ctx.privateSymbols,
    constructSharedArrayBuffer: (n) => new SharedArrayBuffer(n),
    getSharedArrayBufferGrowable: function () { return this.growable; },
    // V8's MarkAsHandled: a handler that does nothing does it here (no unhandled rejection for it).
    markPromiseAsHandled: (p) => { p.then(undefined, () => {}); },
    shouldAbortOnUncaughtToggle: new Uint32Array(1),
    getOwnNonIndexProperties: (obj, filter) => {
      // filter: ONLY_ENUMERABLE = 2 (v8::PropertyFilter), SKIP_SYMBOLS = 16
      const keys = Reflect.ownKeys(obj).filter((k) => typeof k !== "string" || !/^(0|[1-9]\d*)$/.test(k) || Number(k) >= 2 ** 32 - 1);
      return keys.filter((k) => (!(filter & 2) || Object.getOwnPropertyDescriptor(obj, k)?.enumerable) && (!(filter & 16) || typeof k !== "symbol"));
    },
    defineLazyProperties: (target, id, keys, enumerable = true) => {
      for (const key of keys) {
        let value, done = false;
        Object.defineProperty(target, key, {
          __proto__: null, enumerable, configurable: true,
          get() { if (!done) { value = ctx.requireBuiltin(id)[key]; done = true; } return value; },
          set(v) { Object.defineProperty(target, key, { __proto__: null, value: v, writable: true, enumerable, configurable: true }); },
        });
      }
    },
    // index into ['TCP', 'TTY', 'UDP', 'FILE', 'PIPE', 'UNKNOWN'] (internal/util.js)
    guessHandleType: (fd) => ["TCP", "TTY", "UDP", "FILE", "PIPE", "UNKNOWN"].indexOf(ctx.host.handleType?.(fd) ?? (fd <= 2 ? "FILE" : "UNKNOWN")),
    // node_util.cc IsInsideNodeModules: whether the first frame of a file (not node:, not ours: http(s) URLs) is in a
    // node_modules (punycode's and Buffer()'s deprecation warnings are only for code outside them).
    isInsideNodeModules: (frameLimit = 10, defaultValue = false) => {
      const limit = Error.stackTraceLimit;
      Error.stackTraceLimit = frameLimit + 1;
      const stack = String(new Error().stack);
      Error.stackTraceLimit = limit;
      for (const line of stack.split("\n").slice(1)) {
        const m = /(?:\(|@|at )(\/[^():]+):\d+:\d+\)?\s*$/.exec(line);
        if (m) return m[1].includes("/node_modules/");
      }
      // JavaScriptCore's stacks have no //# sourceURL: the CommonJS module being run, if any (contextify's).
      const scripts = ctx.internalBinding("webpod_esm").scripts, top = scripts[scripts.length - 1];
      return top ? top.includes("/node_modules/") : defaultValue;
    },
    getConstructorName: (o) => { for (let p = o; p; p = Object.getPrototypeOf(p)) { const c = Object.getOwnPropertyDescriptor(p, "constructor")?.value; if (typeof c === "function" && c.name) return c.name; } return ""; },
    getProxyDetails: () => undefined,
    previewEntries: (o, isIterator) => { try { const a = [...o]; return isIterator ? [a, false] : a; } catch { return []; } },
    getPromiseDetails: () => [0, undefined],
    isConstructor: (f) => { try { Reflect.construct(String, [], f); return true; } catch { return false; } },
    // util.getCallSites: the frames of node:util's caller, as the realm's CallSites tell them (V8's, or
    // src/stack-trace.js' on JavaScriptCore and SpiderMonkey).
    getCallSites: (frameCount) => {
      const prep = RealmError.prepareStackTrace, limit = RealmError.stackTraceLimit, o = {};
      let sites;
      try {
        RealmError.prepareStackTrace = (e, s) => s;
        RealmError.stackTraceLimit = frameCount + 2;
        RealmError.captureStackTrace(o);
        sites = o.stack;
      } finally {
        RealmError.prepareStackTrace = prep;
        RealmError.stackTraceLimit = limit;
      }
      if (!Array.isArray(sites)) return [];
      const file = (c) => c.getFileName() ?? c.getScriptNameOrSourceURL() ?? "";
      // This function's frame, then node:util's getCallSites' (Function code: node:util, or no file on
      // JavaScriptCore, where it is gone when its return is a proper tail call).
      let at = 1;
      if (sites[at]?.getFunctionName() === "getCallSites" && ["node:util", ""].includes(file(sites[at]))) at++;
      return sites.slice(at, at + frameCount).map((c) => {
        const scriptName = file(c), column = c.getColumnNumber() ?? 0;
        return { __proto__: null, functionName: c.getFunctionName() ?? "", scriptId: scriptId(scriptName), scriptName, lineNumber: c.getLineNumber() ?? 0, columnNumber: column, column };
      });
    },
    toUSVString: (s) => s.toWellFormed(),
    WeakReference: class WeakReference { #r; #s = 0; #v; constructor(o) { this.#r = new WeakRef(o); } get() { return this.#r.deref(); } incRef() { if (this.#s++ === 0) this.#v = this.#r.deref(); } decRef() { if (--this.#s === 0) this.#v = undefined; } },
    sleep: (ms) => { (ctx.host?.waitGC ?? Atomics.wait)(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); },
    arrayBufferViewHasBuffer: () => true,
    // node:test's (test(), describe(), it(), ...): where its caller was called, as V8's CurrentStackTrace(2) has it in the
    // binding, [line, column, script name]; undefined without such a frame. This function's frame, its caller's, then that.
    getCallerLocation: () => {
      const prep = RealmError.prepareStackTrace, limit = RealmError.stackTraceLimit, o = {};
      let sites;
      try {
        RealmError.prepareStackTrace = (e, s) => s;
        RealmError.stackTraceLimit = 3;
        RealmError.captureStackTrace(o);
        sites = o.stack;
      } finally {
        RealmError.prepareStackTrace = prep;
        RealmError.stackTraceLimit = limit;
      }
      const c = Array.isArray(sites) ? sites[2] : undefined;
      if (!c) return undefined;
      const line = c.getLineNumber() ?? 0, column = c.getColumnNumber() ?? 0, file = c.getScriptNameOrSourceURL?.() ?? c.getFileName() ?? "";
      return [line, calleeColumn(file, line, column), file];
    },
    isArrayBufferDetached: (buf) => buf.detached === true,
    parseEnv: (content) => parseDotenv(String(content)),
    };
  },
  errors: (ctx) => ({
    setPrepareStackTraceCallback: (f) => { ctx.prepareStackTrace = f; },
    setGetSourceMapErrorSource: () => {},
    setSourceMapsEnabled: () => {},
    setMaybeCacheGeneratedSourceMap: () => {},
    setEnhanceStackForFatalException: (a, c) => { ctx.enhanceStack = [a, c]; },
    noSideEffectsToString: (v) => { try { return String(v); } catch { return "[object]"; } },
    triggerUncaughtException: (err, fromPromise) => { ctx.fatal(err, fromPromise); },
    // node_errors.cc GetErrorSourcePositions: the line of source where an error was made, for assert.ok's message (the
    // expression that was falsy). Not looked up here: the message is node's without the source ("0 == true"), an
    // AssertionError still.
    getErrorSourcePositions: () => ({ sourceLine: "", scriptResourceName: undefined, lineNumber: 0, startColumn: 0 }),
  }),
  credentials: (ctx) => ({
    safeGetenv: (k) => ctx.host.env[k],
    // uv_os_tmpdir
    getTempDir: () => { const e = ctx.host.env; const d = e.TMPDIR || e.TMP || e.TEMP || e.TEMPDIR || "/tmp"; return d.length > 1 && d.endsWith("/") ? d.slice(0, -1) : d; },
    implementsPosixCredentials: true,
    getuid: () => ctx.host.uid, geteuid: () => ctx.host.uid, getgid: () => ctx.host.gid, getegid: () => ctx.host.gid, getgroups: () => [ctx.host.gid],
  }),
  options: (ctx, b, ref) => ({
    getCLIOptionsValues: () => ({ ...ref.cli, ...(ctx.host.cli ?? {}) }),
    // node's own options as flags (node --test passes them on to its children; node_options.cc GetOptionsAsFlags):
    // booleans that differ from their default, integers always, non-empty strings, each item of a list.
    getOptionsAsFlags: () => {
      const values = { ...ref.cli, ...(ctx.host.cli ?? {}) }, T = b.types, flags = [];
      for (const [name, o] of [...ref.info.options].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))) {
        if (!name || name.startsWith("[") || o.type === T.kNoOp || o.type === T.kV8Option || !(name in values)) continue;
        const v = values[name];
        if (o.type === T.kBoolean) { if (o.defaultIsTrue ? !v : v) flags.push(o.defaultIsTrue ? "--no-" + name.slice(2) : name); }
        else if (o.type === T.kInteger || o.type === T.kUInteger) flags.push(name + "=" + v);
        else if (o.type === T.kString) { if (v) flags.push(name + "=" + v); }
        else if (o.type === T.kStringList) for (const x of v ?? []) flags.push(name + "=" + x);
        else if (o.type === T.kHostPort && (v?.host || v?.port)) flags.push(name + "=" + [v.host, v.port || ""].filter(Boolean).join(":"));
      }
      return flags;
    },
    getCLIOptionsInfo: () => ({ options: new Map(ref.info.options), aliases: new Map(ref.info.aliases) }),
    getEmbedderOptions: () => ref.embedder,
  }),
  process_methods: (ctx, b) => {
    const t0 = hostNow0();
    const now = () => BigInt(Math.round((hostOrigin0 + hostNow0()) * 1e6));
    return {
      hrtime: () => { const ns = now(); const s = ns / 1000000000n; b.hrtimeBuffer[0] = Number(s >> 32n); b.hrtimeBuffer[1] = Number(s & 0xffffffffn); b.hrtimeBuffer[2] = Number(ns % 1000000000n); },
      hrtimeBigInt: () => { new BigUint64Array(b.hrtimeBuffer.buffer, 0, 1)[0] = now(); },
      cwd: () => ctx.host.cwd,
      chdir: (d) => {
        const out = [];
        for (const c of (d.startsWith("/") ? d : ctx.host.cwd + "/" + d).split("/")) { if (!c || c === ".") continue; if (c === "..") out.pop(); else out.push(c); }
        const target = "/" + out.join("/");
        let st;
        try { st = ctx.host.vfs.stat(target, true); } catch (e) { throw new (ctx.requireBuiltin("internal/errors").UVException)({ errno: e.errno ?? -2, code: e.code ?? "ENOENT", syscall: "chdir", path: process.cwd?.() ?? ctx.host.cwd, dest: d }); }
        if (!st.isDir) throw new (ctx.requireBuiltin("internal/errors").UVException)({ errno: -20, code: "ENOTDIR", syscall: "chdir", path: ctx.host.cwd, dest: d });
        ctx.host.cwd = target;
        ctx.host.cwdChanged?.();
      },
      umask: (m) => { const o = ctx.host.umask; if (m !== undefined) ctx.host.umask = m; return o; },
      memoryUsage: (a) => { a[0] = 64e6; a[1] = 32e6; a[2] = 16e6; a[3] = 0; a[4] = 0; },
      rss: () => 64e6,
      _rawDebug: (s) => ctx.host.write(2, s + "\n"),
      // Nothing of the program runs after it, as in node (the code after a process.exit() went on until the controller
      // ended the Worker: a tool's launcher that exited 75 started the tool).
      reallyExit: (code) => {
        ctx.loop.exiting = true;
        ctx.host.exit(code);
        for (const stop = new Int32Array(new SharedArrayBuffer(4)); ; ) Atomics.wait(stop, 0, 0);
      },
      // process.execve (node 22.15): the program in this process's place, as near as a host process gets: run as a
      // child on this process's stdio (spawnSync, routed as any child: a native executable's substitute too), then
      // this process ends as it ended, and nothing of its own runs after (TS 7's bin/tsc execs its executable).
      execve: (file, args, envPairs) => {
        const env = {};
        for (const p of envPairs ?? []) { const i = p.indexOf("="); if (i > 0) env[p.slice(0, i)] = p.slice(i + 1); }
        const r = ctx.host.spawnSync({ file, args, env, cwd: ctx.host.cwd, stdio: ["inherit", "inherit", "inherit"] });
        if (r.error) throw new (ctx.requireBuiltin("internal/errors").ErrnoException)(r.error, "execve");
        if (r.signal) ctx.host.kill(ctx.host.pid, ctx.requireBuiltin("os").constants.signals[r.signal] ?? 15);
        ctx.loop.exiting = true;
        ctx.host.exit(r.status ?? 1);
        for (const stop = new Int32Array(new SharedArrayBuffer(4)); ; ) Atomics.wait(stop, 0, 0);
      },
      patchProcessObject: (p) => {
        Object.assign(p, { title: "node", argv: [...ctx.host.argv], execArgv: [...(ctx.host.execArgv ?? [])], pid: ctx.host.pid, ppid: ctx.host.ppid, execPath: ctx.host.execPath, debugPort: ctx.inspectorPort ?? 9229 });
      },
      setEmitWarningSync: () => {},
      uptime: () => (hostNow0() - t0) / 1000,
      cpuUsage: (a) => { a[0] = 0; a[1] = 0; },
      threadCpuUsage: (a) => { a[0] = 0; a[1] = 0; },
      // getrusage: CPU times as cpuUsage's, maxRSS (KiB) as rss's, the rest 0.
      resourceUsage: (a) => { a.fill(0); a[2] = 64e6 / 1024; },
      // The guest's memory, as os.totalmem() / os.freemem() report it.
      constrainedMemory: () => ctx.internalBinding("os").getTotalMem(),
      availableMemory: () => ctx.internalBinding("os").getFreeMem(),
      _getActiveRequests: () => [], _getActiveHandles: () => [], getActiveResourcesInfo: () => [],
      _kill: (pid, sig) => ctx.host.kill?.(pid, sig) ?? 0,
      // Native addons (design §10): impl-napi.js wraps this with the napi-wasm substitutes.
      // process.loadEnvFile (node_process_methods.cc LoadEnvFile): what the environment does not have yet.
      loadEnvFile: (path = ".env") => {
        let text;
        try { text = ctx.requireBuiltin("fs").readFileSync(path, "utf8"); } catch { throw new (ctx.requireBuiltin("internal/errors").UVException)({ errno: -2, code: "ENOENT", syscall: "open", path: String(path) }); }
        const env = ctx.process.env;
        for (const [k, v] of Object.entries(parseDotenv(text))) if (env[k] === undefined) env[k] = v;
      },
      dlopen: (module, filename) => { throw ctx.unsupported("native addon " + filename); },
    };
  },
};

/** node_dotenv.cc Dotenv::ParseContent: KEY=value lines of a .env file (util.parseEnv, process.loadEnvFile, --env-file). */
export function parseDotenv(input) {
  const store = new Map();
  const trim = (x) => x.replace(/^[ \t\n]+|[ \t\n]+$/g, "");
  let content = trim(input.replaceAll("\r", ""));
  while (content.length) {
    if (content[0] === "\n" || content[0] === "#") {
      const nl = content.indexOf("\n");
      content = nl >= 0 ? content.slice(nl + 1) : "";
      continue;
    }
    const at = content.search(/[=\n]/);
    if (at < 0) break;
    if (content[at] === "\n") { content = trim(content.slice(at + 1)); continue; }
    let key = trim(content.slice(0, at));
    content = content.slice(at + 1);
    if (!content.length || content[0] === "\n") { store.set(key, ""); continue; }
    content = trim(content);
    if (!key) continue;
    if (key.startsWith("export ")) key = trim(key.slice(7));
    if (!content.length) { store.set(key, ""); break; }
    const q = content[0];
    const close = q === '"' || q === "'" || q === "`" ? content.indexOf(q, 1) : -1;
    if (q === '"' && close >= 0) {
      store.set(key, content.slice(1, close).replaceAll("\\n", "\n"));
      const nl = content.indexOf("\n", close + 1);
      content = nl >= 0 ? content.slice(nl + 1) : "";
      continue;
    }
    if (q === "'" || q === '"' || q === "`") {
      if (close < 0) {
        const nl = content.indexOf("\n");
        store.set(key, nl >= 0 ? content.slice(0, nl) : content);
        if (nl < 0) break;
        content = content.slice(nl + 1);
      } else {
        store.set(key, content.slice(1, close));
        const nl = content.indexOf("\n", close + 1);
        content = nl >= 0 ? content.slice(nl + 1) : "";
        continue;
      }
    } else {
      const nl = content.indexOf("\n");
      let value = nl >= 0 ? content.slice(0, nl) : content;
      const hash = value.indexOf("#");
      if (hash >= 0) value = value.slice(0, hash);
      store.set(key, trim(value));
      content = nl >= 0 ? content.slice(nl + 1) : "";
    }
    content = trim(content);
  }
  // A std::map: in key order.
  return Object.fromEntries([...store].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}
