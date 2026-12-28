// node:inspector's Session (internalBinding('inspector').Connection) on src/coverage.js: the Profiler methods code
// coverage tools call (@vitest/coverage-v8, jest's v8 provider: enable, startPreciseCoverage, takePreciseCoverage,
// stopPreciseCoverage, disable) and Debugger.enable / disable, which they call and need nothing of. Messages are
// answered at once, as node's in-process Connection does. Any other method: the process falls back to regular node
// when nothing visible happened yet (as an unimplemented binding does, src/bindings.js), else an error answers it.
// A session is the thread's: a worker_threads thread has its own (connectToMainThread is not supported).
// The inspector itself (open, url, waitForDebugger, callAndPauseOnStart; --inspect and the options like it, boot.js):
// the host inspector (src/inspector/process.js, a chunk), whose debugger serves the protocol on the inspector port to
// clients (docs/design/host-inspector.md). The inspector console (node's consoleCall): what console prints goes to its
// sessions too.
import { impls } from "./impls.js";
import { lazy, setInspector } from "./lazy.js";

/** The process's host inspector (created at its first use). */
export function hostInspector(ctx) {
  if (!ctx.inspector) {
    ctx.inspector = lazy("inspector").inspectorProcess(ctx);
    setInspector(ctx.inspector);
  }
  return ctx.inspector;
}
const CONSOLE_METHODS = ["debug", "error", "info", "log", "warn", "dir", "dirxml", "table", "trace", "group", "groupCollapsed", "groupEnd", "clear", "count", "countReset", "assert", "profile", "profileEnd", "time", "timeLog", "timeEnd", "timeStamp", "context"];
Object.assign(impls, {
  inspector: (ctx) => {
    // The sessions with precise coverage on (V8's mode is the isolate's: on while one has it).
    const covering = new Set();
    const fail = (message) => Object.assign(new Error(message), { code: -32000 });
    class Connection {
      #reply;
      #enabled = false;
      constructor(onMessage) { this.#reply = onMessage; }
      #call(method, params) {
        switch (method) {
          case "Profiler.enable": this.#enabled = true; return {};
          case "Profiler.disable": this.#stop(); this.#enabled = false; return {};
          case "Profiler.startPreciseCoverage":
            if (!this.#enabled) throw fail("Profiler is not enabled");
            covering.add(this);
            return coverage.start(params);
          case "Profiler.takePreciseCoverage":
            if (!covering.has(this)) throw fail("Precise coverage has not been started.");
            return coverage.take();
          case "Profiler.stopPreciseCoverage": this.#stop(); return {};
          case "Debugger.enable": return { debuggerId: "webpod-host-" + (ctx.host?.pid ?? 0) + "." + (ctx.host?.thread?.tid ?? 0) };
          case "Debugger.disable": return {};
        }
        ctx.host?.forceFallback?.("node:inspector's " + method);
        throw Object.assign(new Error("'" + method + "' wasn't found"), { code: -32601 });
      }
      #stop() {
        if (covering.delete(this) && covering.size === 0) coverage.stop();
      }
      dispatch(message) {
        const m = JSON.parse(message);
        let out;
        try { out = { id: m.id, result: this.#call(m.method, m.params ?? {}) }; } catch (e) { out = { id: m.id, error: { code: e.code ?? -32000, message: e.message } }; }
        this.#reply(JSON.stringify(out));
      }
      disconnect() { this.#stop(); this.#enabled = false; }
    }
    class MainThreadConnection {
      constructor() { throw ctx.unsupported?.("inspector Session.connectToMainThread") ?? new Error("connectToMainThread is not supported in host mode"); }
    }
    // The inspector console: its methods report to the sessions only (node's inspector.console); consoleCall is what
    // node's console methods are wrapped in (wrapConsole), both.
    const inspectorConsole = {};
    for (const m of CONSOLE_METHODS) inspectorConsole[m] = (...args) => ctx.inspector?.console(m, args);
    return {
      Connection, MainThreadConnection,
      console: inspectorConsole,
      consoleCall(inspectorMethod, nodeMethod, ...args) {
        if (ctx.inspector?.sessions) Reflect.apply(inspectorMethod, inspectorConsole, args);
        return Reflect.apply(nodeMethod, this, args);
      },
      // open(port, host): node's inspector.open (the port: process.debugPort's when not given)
      open: (port, address) => {
        if (ctx.thread || ctx.host?.thread) throw ctx.unsupported?.("the inspector of a worker_threads thread") ?? new Error("not supported");
        hostInspector(ctx).open({ port: typeof port === "number" ? port : ctx.process.debugPort ?? 9229, address: address || "127.0.0.1" });
      },
      url: () => ctx.inspector?.url() ?? undefined,
      isEnabled: () => !!ctx.inspector?.active,
      waitForDebugger: () => {
        if (!ctx.inspector?.active) return false;
        ctx.inspector.waitForDebugger();
        return true;
      },
      callAndPauseOnStart: (fn, thisArg, ...args) => (ctx.inspector?.active ? ctx.inspector.callAndPauseOnStart(fn, thisArg, ...args) : Reflect.apply(fn, thisArg, args)),
    };
  },
  // node's profiler binding (inspector_profiler.cc). Its V8CoverageConnection is a session of the Connection above,
  // opened by boot.js start() before the program's code compiles when NODE_V8_COVERAGE (or the test runner's
  // --experimental-test-coverage) is set: Profiler.enable, startPreciseCoverage({ callCount, detailed }). Each
  // takeCoverage() and the end (endCoverage(), or the exit: ctx.host.exit, as node's AtExit) write the
  // takePreciseCoverage result to the directory pre-execution set (setupCoverageHooks), with node's source map cache
  // when it has any. Without NODE_V8_COVERAGE they do nothing, as there.
  profiler: (ctx) => {
    let directory, getter;
    const open = () => coverageConnection(ctx, (result) => writeProfile(ctx, result, directory, getter));
    let conn = ctx.coverageFromStart ? open() : null;
    const option = (name) => ctx.requireBuiltin("internal/options").getOptionValue(name);
    return {
      // (node 24's test runner, --experimental-test-coverage: its own process's coverage from here; not in the parent of
      // --test with process isolation, which has no inspector there)
      startCoverage: () => { if (!conn && !(option("--test") && option("--test-isolation") === "process")) conn = open(); },
      setCoverageDirectory: (d) => { directory = d; },
      setSourceMapCacheGetter: (f) => { getter = f; },
      takeCoverage: () => conn?.take(),
      stopCoverage: () => conn?.stop(),
      endCoverage: () => conn?.end(),
    };
  },
});

// node's V8ProfilerConnection: messages dispatched on a session of its own; the response to a profile request (a
// takePreciseCoverage) goes to write, an error response to stderr, as there.
function coverageConnection(ctx, write) {
  const { Connection } = ctx.internalBinding("inspector");
  const profiles = new Set();
  let id = 0, ending = false;
  const session = new Connection((message) => {
    const m = JSON.parse(message);
    if (!profiles.delete(m.id)) return;
    if (m.result) write(m.result);
    else ctx.host.write(2, "Failed to get 'result' from coverage profile response:\n" + message + "\n");
  });
  const dispatch = (method, params, profile = false) => {
    if (profile) profiles.add(++id); else ++id;
    session.dispatch(JSON.stringify(params ? { id, method, params } : { id, method }));
  };
  dispatch("Profiler.enable");
  dispatch("Profiler.startPreciseCoverage", { callCount: true, detailed: true });
  const end = () => {
    if (ending) return;
    ending = true;
    dispatch("Profiler.takePreciseCoverage", null, true);
  };
  const exit = ctx.host.exit;
  ctx.host.exit = (code) => {
    try { end(); } catch {}
    return exit(code);
  };
  return { take: () => dispatch("Profiler.takePreciseCoverage", null, true), stop: () => dispatch("Profiler.stopPreciseCoverage"), end };
}

// V8CoverageConnection::WriteProfile: coverage-<pid>-<ms>-<threadId>.json in directory (made as MKDirpSync does, 0777),
// the result as it is, or with "source-map-cache" when node's getter gives one; a file of 0600, as WriteFileSync's.
// Nothing without the getter (pre-execution did not run), nor when the getter throws.
const wallClock = Date.now;
function writeProfile(ctx, result, directory, getter) {
  if (!getter) return;
  let maps;
  try { maps = getter(); } catch { return; }
  const vfs = ctx.host.vfs;
  const mkdirp = (p) => {
    try { vfs.mkdir(p, 0o777); } catch (e) {
      if (e.code === "EEXIST") return;
      if (e.code !== "ENOENT" || p.lastIndexOf("/") <= 0) throw e;
      mkdirp(p.slice(0, p.lastIndexOf("/")));
      try { vfs.mkdir(p, 0o777); } catch (e2) { if (e2.code !== "EEXIST") throw e2; }
    }
  };
  try { mkdirp(directory); } catch (e) {
    ctx.host.write(2, (e.code ?? "EIO") + ": Failed to create coverage profile directory " + directory + "\n");
    return;
  }
  const path = directory + "/coverage-" + ctx.host.pid + "-" + wallClock() + "-" + (ctx.host.thread?.tid ?? 0) + ".json";
  const bytes = new TextEncoder().encode(JSON.stringify(maps === undefined ? result : { ...result, "source-map-cache": maps }));
  try {
    const fd = vfs.open(path, 0o1101, 0o600);
    try { vfs.write(fd, bytes, 0, bytes.length, 0); } finally { vfs.close(fd); }
  } catch (e) { ctx.host.write(2, (e.code ?? "EIO") + ": Failed to write file " + path + "\n"); }
}
