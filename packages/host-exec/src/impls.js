// Binding implementations. Each entry: (ctx, base, ref) => properties overriding the traced stubs of src/bindings.js.
const hostPerf = globalThis.performance, hostNow0 = hostPerf.now.bind(hostPerf), hostOrigin0 = hostPerf.timeOrigin;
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
  util: (ctx, b) => ({
    privateSymbols: ctx.privateSymbols,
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
    isInsideNodeModules: () => false,
    getConstructorName: (o) => { for (let p = o; p; p = Object.getPrototypeOf(p)) { const c = Object.getOwnPropertyDescriptor(p, "constructor")?.value; if (typeof c === "function" && c.name) return c.name; } return ""; },
    getProxyDetails: () => undefined,
    previewEntries: (o, isIterator) => { try { const a = [...o]; return isIterator ? [a, false] : a; } catch { return []; } },
    getPromiseDetails: () => [0, undefined],
    isConstructor: (f) => { try { Reflect.construct(String, [], f); return true; } catch { return false; } },
    getCallSites: () => [],
    toUSVString: (s) => s.toWellFormed(),
    WeakReference: class WeakReference { #r; #s = 0; #v; constructor(o) { this.#r = new WeakRef(o); } get() { return this.#r.deref(); } incRef() { if (this.#s++ === 0) this.#v = this.#r.deref(); } decRef() { if (--this.#s === 0) this.#v = undefined; } },
    sleep: (ms) => { (ctx.host?.waitGC ?? Atomics.wait)(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); },
    arrayBufferViewHasBuffer: () => true,
    getCallerLocation: () => undefined,
    isArrayBufferDetached: (buf) => buf.detached === true,
  }),
  errors: (ctx) => ({
    setPrepareStackTraceCallback: (f) => { ctx.prepareStackTrace = f; },
    setGetSourceMapErrorSource: () => {},
    setSourceMapsEnabled: () => {},
    setMaybeCacheGeneratedSourceMap: () => {},
    setEnhanceStackForFatalException: (a, c) => { ctx.enhanceStack = [a, c]; },
    noSideEffectsToString: (v) => { try { return String(v); } catch { return "[object]"; } },
    triggerUncaughtException: (err, fromPromise) => { ctx.fatal(err, fromPromise); },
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
      },
      umask: (m) => { const o = ctx.host.umask; if (m !== undefined) ctx.host.umask = m; return o; },
      memoryUsage: (a) => { a[0] = 64e6; a[1] = 32e6; a[2] = 16e6; a[3] = 0; a[4] = 0; },
      rss: () => 64e6,
      _rawDebug: (s) => ctx.host.write(2, s + "\n"),
      reallyExit: (code) => { ctx.loop.exiting = true; ctx.host.exit(code); },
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
        Object.assign(p, { title: "node", argv: [...ctx.host.argv], execArgv: [...(ctx.host.execArgv ?? [])], pid: ctx.host.pid, ppid: ctx.host.ppid, execPath: ctx.host.execPath, debugPort: 9229 });
      },
      setEmitWarningSync: () => {},
      uptime: () => (hostNow0() - t0) / 1000,
      cpuUsage: (a) => { a[0] = 0; a[1] = 0; },
      _getActiveRequests: () => [], _getActiveHandles: () => [], getActiveResourcesInfo: () => [],
      _kill: (pid, sig) => ctx.host.kill?.(pid, sig) ?? 0,
      // Native addons (design §10): impl-napi.js wraps this with the napi-wasm substitutes.
      dlopen: (module, filename) => { throw ctx.unsupported("native addon " + filename); },
    };
  },
};
