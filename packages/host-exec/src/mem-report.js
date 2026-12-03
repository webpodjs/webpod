// A host Worker's memory, for the controller's mem message: its JS heap where
// the engine tells it (performance.memory: no engine has it in a Worker yet, Chromium only in a page), and each
// WebAssembly.Memory alive in it, with where it came from.
// installMemRegistry() wraps this realm's WebAssembly.Memory (a memory made here), Instance and instantiate (a module's
// own memory among its exports; the one it imports, when another Worker made it) and Module, compile and
// compileStreaming (the module's memories' limits, from its bytes; what made it), before anything makes one;
// memReport() lists those alive. A label: the package whose code made it, else the script (from the stack: on
// JavaScriptCore only the project's own scripts, stack-trace.js's blob: ones, since eval'd code has no location there),
// else the label of the module that uses it, else what host-exec named the module (labelModule: a napi-rs substitute's
// wasm, by its path).
const PAGE = 65536;
const entries = []; // { ref: WeakRef<Memory>, origin: "new" | "instance" | "import", label, shared, initial, maximum } (pages)
const byMemory = new WeakMap();
const modules = new WeakMap(); // Module -> { label, limits: [{ initial, maximum, shared, imported }] | null }

// The limits of a module's memories (imported, then its own), from its bytes: null when they do not parse.
function memoryLimits(bytes) {
  try {
    const b = bytes instanceof Uint8Array ? bytes : ArrayBuffer.isView(bytes) ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : new Uint8Array(bytes);
    if (b.length < 8 || b[0] !== 0 || b[1] !== 0x61 || b[2] !== 0x73 || b[3] !== 0x6d) return null;
    let p = 8;
    const leb = () => { let r = 0, s = 0, x; do { x = b[p++]; r += (x & 0x7f) * 2 ** s; s += 7; } while (x & 0x80 && p < b.length); return r; };
    const limits = (imported) => { const f = b[p++], initial = leb(), maximum = f & 1 ? leb() : null; return { initial, maximum, shared: !!(f & 2), imported }; };
    const out = [];
    while (p < b.length) {
      const id = b[p++], n = leb(), end = p + n;
      if (id === 2) {
        for (let k = leb(); k > 0; k--) {
          p += leb(); p += leb();
          const kind = b[p++];
          if (kind === 0) leb();
          else if (kind === 1) { p++; const f = b[p++]; leb(); if (f & 1) leb(); }
          else if (kind === 2) out.push(limits(true));
          else if (kind === 3) p += 2;
          else if (kind === 4) { p++; leb(); }
          else return out;
        }
      } else if (id === 5) for (let k = leb(); k > 0; k--) out.push(limits(false));
      else if (id > 5 && id !== 13) break;
      p = end;
    }
    return out;
  } catch { return null; }
}

// The package (or script) of the first frame of the stack that is not host-exec's own or node's. Null when the stack
// cannot tell, or reading it fails: it runs the program's Error.prepareStackTrace (source-map-support, bundlers), which
// may throw; what a program makes must not fail for this report.
const OURS = /\/(?:worker|host-node|node-ref|mem-report|wasm-gc|pipe|p9-vfs|net-client|substitutes|spawn-route)\.js$/;
function callerLabel() {
  let stack;
  try {
    stack = String(new Error().stack ?? "");
  } catch {
    return null;
  }
  for (const line of stack.split("\n").slice(1)) {
    const t = line.trim();
    let url = t.endsWith(")") ? t.slice(t.lastIndexOf("(") + 1, -1) : t.startsWith("at ") ? t.slice(3) : t.slice(t.indexOf("@") + 1);
    url = url.replace(/:\d+(?::\d+)?$/, "");
    if (!url || url.startsWith("node:") || OURS.test(url) || /^(?:https?|blob):/.test(url) && !url.includes("/node_modules/")) continue;
    const nm = url.lastIndexOf("/node_modules/");
    if (nm >= 0) { const parts = url.slice(nm + 14).split("/"); return parts[0].startsWith("@") ? parts[0] + "/" + parts[1] : parts[0]; }
    if (url.startsWith("/")) return url;
  }
  return null;
}
const keyLabel = (key) => {
  const nm = String(key).lastIndexOf("/node_modules/");
  if (nm < 0) return String(key);
  const parts = String(key).slice(nm + 14).split("/");
  return parts[0].startsWith("@") ? parts[0] + "/" + parts[1] : parts[0];
};

let Mem = null, Mod = null, perf = null;
function addMemory(m, origin, label, limits) {
  if (!Mem || !(m instanceof Mem)) return;
  const known = byMemory.get(m);
  if (known) { known.label ??= label ?? null; return; }
  const e = { ref: new WeakRef(m), origin, label: label ?? null, shared: typeof SharedArrayBuffer === "function" && m.buffer instanceof SharedArrayBuffer, initial: limits?.initial ?? null, maximum: limits?.maximum ?? null };
  byMemory.set(m, e);
  entries.push(e);
}
// What the registry records never changes what the program gets: a failure to record is left out of the report.
const quietly = (f) => {
  try {
    f();
  } catch {}
};
function tagModule(mod, bytes, label) {
  quietly(() => Mod && mod instanceof Mod && !modules.has(mod) && modules.set(mod, { label: label ?? null, limits: bytes ? memoryLimits(bytes) : null }));
  return mod;
}
// A module host-exec compiled or was handed (the controller's shared Modules): its label, as its key names it.
export function labelModule(mod, key) {
  if (!Mod || !(mod instanceof Mod)) return;
  const info = modules.get(mod);
  if (info) info.label = keyLabel(key);
  else modules.set(mod, { label: keyLabel(key), limits: null });
}
function instanceMemories(inst, mod, imports) {
  quietly(() => instanceMemoriesOf(inst, mod, imports));
}
function instanceMemoriesOf(inst, mod, imports) {
  const info = modules.get(mod) ?? null, label = info?.label ?? null;
  const limits = info?.limits ?? [], own = limits.filter((l) => !l.imported), imp = limits.filter((l) => l.imported);
  for (const v of Object.values(inst?.exports ?? {})) if (v instanceof Mem) addMemory(v, "instance", label, own.shift());
  // Only the memories the module imports: a namespace of the import object may be a Proxy whose get makes or marks
  // what it is asked for (emscripten's GOT.mem and GOT.func, where every name read became a required symbol: php-wasm
  // and duckdb-wasm failed to link).
  for (const d of mod instanceof Mod ? Mod.imports(mod) : []) {
    if (d.kind !== "memory") continue;
    const v = imports?.[d.module]?.[d.name];
    if (v instanceof Mem) addMemory(v, "import", label, imp.shift());
  }
}

export function installMemRegistry() {
  const W = globalThis.WebAssembly;
  if (!W || W.Memory.webpodMem) return;
  // (the realm's performance: node's bootstrap replaces the global with perf_hooks')
  Mem = W.Memory; Mod = W.Module; perf = globalThis.performance;
  const Inst = W.Instance, inst = W.instantiate, comp = W.compile, compS = W.compileStreaming, instS = W.instantiateStreaming;
  const MemoryP = new Proxy(Mem, {
    construct(t, args, nt) {
      const m = Reflect.construct(t, args, nt), d = args[0] ?? {};
      quietly(() => addMemory(m, "new", callerLabel(), { initial: Number(d.initial ?? d.minimum ?? 0), maximum: d.maximum === undefined ? null : Number(d.maximum) }));
      return m;
    },
    get: (t, k, r) => (k === "webpodMem" ? true : Reflect.get(t, k, r)),
  });
  const ModuleP = new Proxy(Mod, { construct: (t, args, nt) => tagModule(Reflect.construct(t, args, nt), args[0], callerLabel()) });
  const InstanceP = new Proxy(Inst, { construct(t, args, nt) { const i = Reflect.construct(t, args, nt); instanceMemories(i, args[0], args[1]); return i; } });
  const fns = {
    instantiate(source, imports, ...rest) {
      const label = callerLabel();
      return inst.call(W, source, imports, ...rest).then((r) => {
        quietly(() => {
          if (r instanceof Inst) instanceMemories(r, source, imports);
          else { tagModule(r.module, source, label); instanceMemories(r.instance, r.module, imports); }
        });
        return r;
      });
    },
    compile(bytes, ...rest) { const label = callerLabel(); return comp.call(W, bytes, ...rest).then((m) => tagModule(m, bytes, label)); },
    ...(compS ? { compileStreaming(source, ...rest) { const label = callerLabel(); return compS.call(W, source, ...rest).then((m) => tagModule(m, null, label)); } } : {}),
    ...(instS ? { instantiateStreaming(source, imports, ...rest) { const label = callerLabel(); return instS.call(W, source, imports, ...rest).then((r) => { tagModule(r.module, null, label); instanceMemories(r.instance, r.module, imports); return r; }); } } : {}),
  };
  const set = (o, k, value) => Object.defineProperty(o, k, { ...Object.getOwnPropertyDescriptor(o, k), value });
  for (const [k, v] of [["Memory", MemoryP], ["Module", ModuleP], ["Instance", InstanceP], ...Object.entries(fns)]) set(W, k, v);
  // (x.constructor === WebAssembly.Memory as before)
  for (const [C, P] of [[Mem, MemoryP], [Mod, ModuleP], [Inst, InstanceP]]) set(C.prototype, "constructor", P);
}

// The Worker's memory: { heap: { used, total, limit } | null, memories: [{ label, origin, shared, initial, maximum,
// bytes }] } (bytes: initial and maximum as the limits say, null where unknown; bytes the memory's buffer now).
export function memReport() {
  const memories = [];
  for (let i = 0; i < entries.length; ) {
    const e = entries[i], m = e.ref.deref();
    if (!m) { entries.splice(i, 1); continue; }
    let bytes = 0;
    try { bytes = m.buffer.byteLength; } catch {}
    memories.push({ label: e.label, origin: e.origin, shared: e.shared, initial: e.initial === null ? null : e.initial * PAGE, maximum: e.maximum === null ? null : e.maximum * PAGE, bytes });
    i++;
  }
  const pm = perf?.memory;
  return { heap: pm ? { used: pm.usedJSHeapSize, total: pm.totalJSHeapSize, limit: pm.jsHeapSizeLimit } : null, memories };
}
