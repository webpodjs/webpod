// internalBinding() for Node's lib in a plain JS realm. Data comes from the reference dump of a
// real node (dist/bindings-ref.json: constants, option defaults, error maps); behaviour from impls.
// Functions not written yet are stubs: calling one records it (ctx.trace) and, when the process made no side effect yet,
// falls back to regular node at once (ctx.host.forceFallback); otherwise it throws ERR_WEBPOD_HOST_UNSUPPORTED
// (ctx.unsupported), instead of going on with undefined (a TypeError further on, or a wrong result). Only the stubs of
// HARMLESS return undefined; strict makes those throw too.
export function makeBindingsFactory(ref, impls, { strict = false } = {}) {
  return (ctx) => {
    const out = {};
    const stub = (name, f) => {
      const key = name + "." + f;
      const harmless = !strict && HARMLESS.has(key);
      const what = "node's internalBinding('" + name + "')." + f;
      const fn = function stub() {
        ctx.trace("call", key, arguments);
        if (harmless) return;
        // Before any side effect the process falls back at once (ctx.host.forceFallback does not return then), so that
        // code that catches errors (test runners' workers, plugin loaders) cannot make a failure of it.
        if (!strict) ctx.host?.forceFallback?.(what);
        throw ctx.unsupported?.(what) ?? Object.assign(new Error("unimplemented binding " + key), { code: "ERR_WEBPOD_HOST_UNSUPPORTED" });
      };
      Object.defineProperty(fn, "name", { value: f });
      return fn;
    };
    for (const name of Object.keys(ref)) {
      if (!ref[name].fns) continue;
      out[name] = () => {
        const r = ref[name];
        const b = JSON.parse(JSON.stringify(r.data));
        for (const [k, o] of Object.entries(r.other ?? {})) {
          if (o.typed) b[k] = new globalThis[o.typed](o.length);
          else if (o.kind === "[object Symbol]") b[k] = ctx.perIsolateSymbols[k];
        }
        for (const f of r.fns) b[f] = stub(name, f);
        const impl = impls[name]?.(ctx, b, r);
        if (impl) Object.assign(b, impl);
        // Functions node deletes from its bindings after bootstrap are not in the dump: stubs too.
        return new Proxy(b, { get: (t, k) => {
          if (k in t || typeof k !== "string" || k === "then") return t[k];
          ctx.trace("missing", name + "." + k);
          return (t[k] = stub(name, k));
        } });
      };
    }
    for (const [name, f] of Object.entries(impls)) if (!out[name]) out[name] = () => f(ctx, {}, {});
    return out;
  };
}

// Stubs that may stay no-ops: node's lib registers callbacks or reports events through them, for what host mode does
// not have (the inspector, V8's module and promise hooks, snapshot and certificate machinery), and nothing it does
// depends on what they return. Every other stub throws. A stub called on a common path that is not harmless needs an
// implementation, not an entry here (ctx.trace "call" lists them: test/run.mjs TRACE=<file>).
export const HARMLESS = new Set([
  // bootstrap: callbacks node's lib hands to C++
  "async_wrap.setupHooks", "async_wrap.setCallbackTrampoline", "async_wrap.registerDestroyHook", "async_wrap.queueDestroyAsyncId",
  "async_wrap.clearAsyncIdStack", "async_wrap.pushAsyncContext", "async_wrap.popAsyncContext",
  // AsyncLocalStorage across await (promise hooks, async_context_frame) is: until then these stay what they were.
  "async_wrap.setPromiseHooks", "async_wrap.getPromiseHooks", "async_wrap.executionAsyncResource",
  "async_context_frame.getContinuationPreservedEmbedderData", "async_context_frame.setContinuationPreservedEmbedderData",
  "module_wrap.setImportModuleDynamicallyCallback", "module_wrap.setInitializeImportMetaObjectCallback",
  "messaging.setDeserializerCreateObjectFunction",
  "wasm_web_api.setImplementation",
  "http2.setCallbackFunctions",
  "crypto.startLoadingCertificatesOffThread",
  // the inspector: none (config.hasInspector is the dump's, but nothing connects)
  // url(): undefined, the inspector is not open (inspector.url(), vitest's isInspectorOpen at startup: L2)
  "inspector.setConsoleExtensionInstaller", "inspector.registerAsyncHook", "inspector.isEnabled", "inspector.url",
  "inspector.asyncTaskScheduled", "inspector.asyncTaskCanceled", "inspector.asyncTaskStarted", "inspector.asyncTaskFinished",
  "inspector.emitProtocolEvent", "inspector.setupNetworkTracking", "inspector.putNetworkResource",
  "builtins.getCacheUsage",
]);
