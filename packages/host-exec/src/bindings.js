// internalBinding() for Node's lib in a plain JS realm. Data comes from the reference dump of a
// real node (dist/bindings-ref.json: constants, option defaults, error maps); behaviour from impls.
// Functions not written yet are traced stubs: calling one records it (ctx.trace) and returns
// undefined, or throws with strict.
export function makeBindingsFactory(ref, impls, { strict = false } = {}) {
  return (ctx) => {
    const out = {};
    for (const name of Object.keys(ref)) {
      if (!ref[name].fns) continue;
      out[name] = () => {
        const r = ref[name];
        const b = JSON.parse(JSON.stringify(r.data));
        for (const [k, o] of Object.entries(r.other ?? {})) {
          if (o.typed) b[k] = new globalThis[o.typed](o.length);
          else if (o.kind === "[object Symbol]") b[k] = ctx.perIsolateSymbols[k];
        }
        for (const f of r.fns) {
          b[f] = function stub() {
            ctx.trace("call", name + "." + f, arguments);
            if (strict) throw new Error("unimplemented binding " + name + "." + f);
          };
          Object.defineProperty(b[f], "name", { value: f });
        }
        const impl = impls[name]?.(ctx, b, r);
        if (impl) Object.assign(b, impl);
        // Functions node deletes from its bindings after bootstrap are not in the dump: traced too.
        return new Proxy(b, { get: (t, k) => {
          if (k in t || typeof k !== "string" || k === "then") return t[k];
          ctx.trace("missing", name + "." + k);
          return (t[k] = function missing() { ctx.trace("call", name + "." + k); if (strict) throw new Error("unimplemented binding " + name + "." + k); });
        } });
      };
    }
    for (const [name, f] of Object.entries(impls)) if (!out[name]) out[name] = () => f(ctx, {}, {});
    return out;
  };
}
