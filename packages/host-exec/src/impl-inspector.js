// node:inspector's Session (internalBinding('inspector').Connection) on src/coverage.js: the Profiler methods code
// coverage tools call (@vitest/coverage-v8, jest's v8 provider: enable, startPreciseCoverage, takePreciseCoverage,
// stopPreciseCoverage, disable) and Debugger.enable / disable, which they call and need nothing of. Messages are
// answered at once, as node's in-process Connection does. Any other method: the process falls back to regular node
// when nothing visible happened yet (as an unimplemented binding does, src/bindings.js), else an error answers it.
// A session is the thread's: a worker_threads thread has its own (connectToMainThread is not supported).
import { impls } from "./impls.js";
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
    return { Connection, MainThreadConnection };
  },
});
