// The host inspector's debugger agent (docs/design/host-inspector.md, sections 2 and 5): the Chrome DevTools Protocol
// for a host process, on its own objects, in its own thread. Its sessions' messages come from the io Worker through the
// mailbox (src/inspector/mailbox.js); its answers and events go back with host.post. While the program runs they are
// taken in its event loop (host.onPoke); while it is paused (or waits for a debugger), in a loop of Atomics.wait on the
// mailbox, inside the probe that paused it.
//
// host: {
//   runtime       src/inspector/runtime.js's
//   mailbox       the mailbox's SharedArrayBuffer
//   post(m)       to the io: { t: "msg", s, m } (a session's message), { t: "drained" }
//   onPoke(f)     f() when the io wrote to the mailbox (the event loop's turn)
//   callSites()   the engine's stack, top first: [{ url, line, column, functionName }] (the source's, 1-based), the
//                 frames of the agent's own code included (they have no script)
//   parse         acorn's parse (side-effect-free evaluation's check)
//   types         node's util.types
//   pid, title    the process's
//   stderr(text)  the process's stderr (node's "Debugger attached.")
// }
import { LOC, LOC_DEBUGGER, LOC_END, LOC_RETURN, strip } from "./instrument.js";
import { mailboxReader } from "./mailbox.js";

const BP = 1, STEP = 2, INSTR = 4, DBG = 8, START = 16;
const SCOPE = Symbol("scope");

export function createAgent(host) {
  const rt = host.runtime, types = host.types;
  const reader = mailboxReader(host.mailbox);
  rt.setPauseWord(reader.header);
  const P = reader.header;
  const sessions = new Map(); // id -> session
  let waiting = null; // { brk } while the process waits for a debugger
  let paused = null; // the pause's state: { frames, resume: null | action }
  let stepping = null; // { mode, depth, armed: [[script, k]...] | "all", reason }
  let pendingPause = null; // a reason: the next probe pauses
  let startURL = null; // --inspect-brk's main script: the first probe of it pauses ("Break on start")
  let breakpointsActive = true, skipAll = false;
  let nextBp = 1, nextObj = 1;
  const consoleBuffer = [];
  const contextId = 1, uniqueContextId = "webpod-" + host.pid + "-1";

  // --- sessions and messages
  class Session {
    constructor(id) {
      this.id = id;
      this.runtime = false;
      this.debugger = false;
      this.breakpoints = new Map(); // id -> { url?, urlRegex?, scriptHash?, line, column, condition, locations: [[sid, k]] }
      this.pauseOnExceptions = "none";
      this.blackbox = [];
      this.instrumentation = new Map(); // id -> kind
      this.waitDisconnect = false;
    }
    send(m) { if (host.trace) host.trace("> " + (m.method ?? "#" + m.id + (m.error ? " error " + m.error.message : ""))); host.post({ t: "msg", s: this.id, m: JSON.stringify(m) }); }
    event(method, params) { this.send({ method, params }); }
  }
  const debuggers = () => [...sessions.values()].filter((s) => s.debugger);
  const broadcast = (method, params, filter = (s) => s.debugger) => { for (const s of sessions.values()) if (filter(s)) s.event(method, params); };

  // The mailbox's messages: { t: "connect" | "disconnect", s } and { t: "msg", s, m }. While paused (or waiting) they
  // are taken as they come; deferred answers (awaitPromise) are sent when their promise settles.
  const take = () => {
    const ms = reader.take();
    if (ms.length) host.post({ t: "drained" });
    for (const raw of ms) {
      const m = JSON.parse(raw);
      if (host.trace) host.trace("mailbox " + m.t + " " + m.s);
      if (m.t === "connect") { sessions.set(m.s, new Session(m.s)); if (sessions.size === 1) host.stderr?.("Debugger attached.\n"); continue; }
      if (m.t === "disconnect") { disconnect(m.s); continue; }
      const s = sessions.get(m.s);
      if (!s) continue;
      dispatch(s, m.m);
    }
    return ms.length;
  };
  const dispatch = (s, text) => {
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    const { id, method, params = {} } = msg;
    if (host.trace) host.trace("< #" + id + " " + method);
    const handler = METHODS[method];
    if (!handler) return s.send({ id, error: { code: -32601, message: "'" + method + "' wasn't found" } });
    let result;
    try { result = handler(s, params); } catch (e) {
      return s.send({ id, error: { code: e.code ?? -32000, message: e.message ?? String(e) } });
    }
    if (result && typeof result.then === "function" && result[DEFER]) {
      result.then((r) => s.send({ id, result: r }), (e) => s.send({ id, error: { code: e.code ?? -32000, message: e.message ?? String(e) } }));
      return;
    }
    s.send({ id, result: result ?? {} });
  };
  const DEFER = Symbol("defer");
  const later = (p) => Object.assign(p, { [DEFER]: true });
  const disconnect = (id) => {
    const s = sessions.get(id);
    if (!s) return;
    for (const bp of s.breakpoints.values()) unbind(bp);
    sessions.delete(id);
    releaseGroup(id, null);
    refreshDebuggerArming();
    if (!debuggers().length && paused) paused.resume = { mode: "resume" };
    if (!sessions.size && waiting) waiting.done = true;
  };
  host.onPoke(() => { if (!paused) take(); });
  // Blocks, taking messages, until done() (paused, waiting for a debugger, waiting for it to disconnect).
  const loop = (done) => {
    while (!done()) {
      const seen = reader.counter;
      if (take()) continue;
      if (done()) break;
      reader.wait(seen, 1000);
    }
  };

  // --- scripts
  const urlOf = new Map(); // url -> [script]
  const lineStarts = (s) => {
    if (!s.lines) { s.lines = [0]; for (let i = s.source.indexOf("\n"); i >= 0; i = s.source.indexOf("\n", i + 1)) s.lines.push(i + 1); }
    return s.lines;
  };
  const offsetOf = (s, line, column) => (lineStarts(s)[line] ?? s.source.length) + column;
  // The locations, sorted by offset.
  const sorted = (s) => {
    if (!s.sorted) {
      const n = s.locs.length / LOC, ks = new Int32Array(n);
      for (let k = 0; k < n; k++) ks[k] = k;
      s.sorted = Array.from(ks).sort((a, b) => s.locs[a * LOC + 4] - s.locs[b * LOC + 4] || a - b);
    }
    return s.sorted;
  };
  const fnLocs = (s, f) => {
    s.byFn ??= new Map();
    let l = s.byFn.get(f);
    if (!l) { l = []; for (let k = 0; k < s.locs.length / LOC; k++) if (s.locs[k * LOC + 2] === f) l.push(k); s.byFn.set(f, l); }
    return l;
  };
  // The innermost function at offset.
  const fnAt = (s, off) => {
    let best = 0;
    s.fns.forEach((f, i) => { if (i > 0 && f.start <= off && off < f.end && f.start >= s.fns[best].start) best = i; });
    return best;
  };
  const hashOf = (text) => { let h1 = 0x811c9dc5, h2 = 0; for (let i = 0; i < text.length; i++) { const c = text.charCodeAt(i); h1 = Math.imul(h1 ^ c, 16777619) >>> 0; h2 = (h2 * 31 + c) >>> 0; } return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0"); };
  const sourceMapURL = (src) => { const m = /\/\/[#@] ?sourceMappingURL=([^\s'"]+)\s*$/.exec(src.slice(-2048).trimEnd() + "\n") ?? /\/\/[#@] ?sourceMappingURL=([^\s'"]+)/.exec(src.slice(-4096)); return m ? m[1] : ""; };
  const scriptParsed = (s) => {
    const ls = lineStarts(s);
    return {
      scriptId: String(s.sid), url: s.url, startLine: 0, startColumn: 0,
      endLine: ls.length - 1, endColumn: s.source.length - ls[ls.length - 1], executionContextId: contextId,
      hash: s.hash ??= hashOf(s.source), executionContextAuxData: { isDefault: true }, isLiveEdit: false,
      sourceMapURL: s.smu ??= sourceMapURL(s.source), hasSourceURL: false, isModule: s.kind === "module",
      length: s.source.length, scriptLanguage: "JavaScript", embedderName: s.url,
    };
  };
  /** A script instrumented, before it runs (rt.register's record). */
  const added = (s) => {
    (urlOf.get(s.url) ?? urlOf.set(s.url, []).get(s.url)).push(s);
    armStart(s);
    if (!debuggers().length) return;
    armDebuggerStatements(s);
    if (stepping?.armed === "all") for (let k = 0; k < s.b.length; k++) s.b[k] |= STEP;
    broadcast("Debugger.scriptParsed", scriptParsed(s));
    for (const ses of debuggers()) {
      for (const [id, bp] of ses.breakpoints) if (bp.url !== undefined || bp.urlRegex !== undefined || bp.scriptHash !== undefined) {
        const loc = bindIn(bp, s);
        if (loc) ses.event("Debugger.breakpointResolved", { breakpointId: id, location: loc });
      }
      for (const kind of ses.instrumentation.values()) if (kind === "beforeScriptExecution" || (kind === "beforeScriptWithSourceMapExecution" && scriptParsed(s).sourceMapURL)) {
        const first = sorted(s).find((k) => s.locs[k * LOC + 2] === 0);
        if (first !== undefined) { s.b[first] |= INSTR; (s.instr ??= new Set()).add(first); }
      }
    }
  };
  // --inspect-brk's main script: all of its probes (its first is the one that runs first), until the pause.
  const isStart = (s) => startURL !== null && (s.url === startURL || s.url.startsWith(startURL + ".") || s.url.startsWith(startURL + "/index."));
  const armStart = (s) => { if (isStart(s)) for (let k = 0; k < s.b.length; k++) s.b[k] |= START; };
  const armDebuggerStatements = (s) => { if (s.dbgArmed) return; s.dbgArmed = true; for (let k = 0; k < s.locs.length / LOC; k++) if (s.locs[k * LOC + 5] & LOC_DEBUGGER) s.b[k] |= DBG; };
  const refreshDebuggerArming = () => {
    const on = debuggers().length > 0;
    for (const s of rt.scripts.values()) {
      if (on) armDebuggerStatements(s);
      else if (s.dbgArmed) { s.dbgArmed = false; for (let k = 0; k < s.b.length; k++) s.b[k] &= ~DBG; }
    }
  };

  // --- breakpoints: each location's count in its script's bpCount, BP in its map while there is one
  const location = (s, k) => ({ scriptId: String(s.sid), lineNumber: s.locs[k * LOC], columnNumber: s.locs[k * LOC + 1] });
  const resolve = (s, line, column) => {
    const off = offsetOf(s, line, column ?? 0), ks = sorted(s);
    let lo = 0, hi = ks.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (s.locs[ks[m] * LOC + 4] < off) lo = m + 1; else hi = m; }
    return lo < ks.length ? ks[lo] : -1;
  };
  const bindAt = (bp, s, k) => {
    s.bpCount ??= new Map();
    s.bpCount.set(k, (s.bpCount.get(k) ?? 0) + 1);
    s.b[k] |= BP;
    (s.bps ??= new Map()).set(k, [...(s.bps.get(k) ?? []), bp]);
    bp.locations.push([s, k]);
    return location(s, k);
  };
  const matches = (bp, s) => (bp.url !== undefined ? bp.url === s.url : bp.urlRegex !== undefined ? bp.re.test(s.url) : bp.scriptHash !== undefined ? bp.scriptHash === (s.hash ??= hashOf(s.source)) : false);
  const bindIn = (bp, s) => {
    if (!matches(bp, s)) return null;
    const k = resolve(s, bp.line, bp.column);
    return k < 0 ? null : bindAt(bp, s, k);
  };
  const unbind = (bp) => {
    for (const [s, k] of bp.locations) {
      const c = (s.bpCount.get(k) ?? 1) - 1;
      if (c > 0) s.bpCount.set(k, c); else { s.bpCount.delete(k); s.b[k] &= ~BP; }
      const l = (s.bps.get(k) ?? []).filter((x) => x !== bp);
      if (l.length) s.bps.set(k, l); else s.bps.delete(k);
    }
    bp.locations = [];
  };

  // --- remote objects: per session, by group
  const objects = new Map(); // objectId -> { v, session, group }
  const consoleIds = [], CONSOLE_OBJECTS = 10000;
  const idOf = new Map(); // session -> WeakMap value -> objectId (one id per object and session)
  const remoteId = (v, ses, group) => {
    let m = idOf.get(ses.id);
    if (!m) idOf.set(ses.id, (m = new WeakMap()));
    const key = typeof v === "object" || typeof v === "function" ? v : null;
    if (key !== null && m.has(key)) { const id = m.get(key); const o = objects.get(id); if (o) { if (group && !o.group) o.group = group; return id; } }
    const id = JSON.stringify({ injectedScriptId: contextId, id: nextObj++ });
    objects.set(id, { v, session: ses.id, group });
    // (the console's arguments: the latest ones kept, as V8 keeps a bounded console history)
    if (group === "console" && consoleIds.push(id) > CONSOLE_OBJECTS) objects.delete(consoleIds.shift());
    if (key !== null) m.set(key, id);
    return id;
  };
  const objectOf = (id) => {
    const o = objects.get(id);
    if (!o) throw Object.assign(new Error("Could not find object with given id"), { code: -32000 });
    return o.v;
  };
  const releaseGroup = (session, group) => {
    for (const [id, o] of objects) if (o.session === session && (group === null || o.group === group)) { objects.delete(id); const m = idOf.get(session); if (m && (typeof o.v === "object" || typeof o.v === "function") && o.v !== null) m.delete(o.v); }
  };
  const fnToString = Function.prototype.toString;
  const safe = (f, d) => { try { return f(); } catch { return d; } };
  const className = (v) => v === globalThis ? "global" : safe(() => { const c = Object.getPrototypeOf(v)?.constructor; return typeof c === "function" && c.name ? c.name : "Object"; }, "Object");
  const subtype = (v) => {
    if (v === null) return "null";
    if (Array.isArray(v)) return "array";
    if (types.isProxy?.(v)) return "proxy";
    if (types.isNativeError(v) || v instanceof Error) return "error";
    if (types.isRegExp(v)) return "regexp";
    if (types.isDate(v)) return "date";
    if (types.isMap(v)) return "map";
    if (types.isSet(v)) return "set";
    if (types.isWeakMap(v)) return "weakmap";
    if (types.isWeakSet(v)) return "weakset";
    if (types.isMapIterator(v) || types.isSetIterator(v)) return "iterator";
    if (types.isGeneratorObject(v)) return "generator";
    if (types.isPromise(v)) return "promise";
    if (types.isTypedArray(v)) return "typedarray";
    if (types.isArrayBuffer(v) || types.isSharedArrayBuffer?.(v)) return "arraybuffer";
    if (types.isDataView(v)) return "dataview";
    return undefined;
  };
  const describe = (v, st) => {
    switch (st) {
      case "array": return className(v) + "(" + v.length + ")";
      case "error": return safe(() => { const s = String(v.stack ?? v); return s.startsWith(v.name) || !v.message ? s : v.name + ": " + v.message + "\n" + s; }, "Error");
      case "regexp": return safe(() => RegExp.prototype.toString.call(v), "RegExp");
      case "date": return safe(() => Date.prototype.toString.call(v), "Date");
      case "map": return "Map(" + safe(() => v.size, 0) + ")";
      case "set": return "Set(" + safe(() => v.size, 0) + ")";
      case "typedarray": return className(v) + "(" + safe(() => v.length, 0) + ")";
      case "arraybuffer": return className(v) + "(" + safe(() => v.byteLength, 0) + ")";
      case "dataview": return "DataView(" + safe(() => v.byteLength, 0) + ")";
      case "promise": return "Promise";
      case "proxy": return "Proxy(" + className(v) + ")";
      case "generator": return "Generator";
    }
    return className(v);
  };
  const fnSource = (f) => safe(() => strip(fnToString.call(f)), "function () { [native code] }");
  const primitive = (v) => {
    switch (typeof v) {
      case "undefined": return { type: "undefined" };
      case "boolean": return { type: "boolean", value: v };
      case "string": return { type: "string", value: v };
      case "number":
        if (Number.isNaN(v)) return { type: "number", unserializableValue: "NaN", description: "NaN" };
        if (v === Infinity || v === -Infinity) return { type: "number", unserializableValue: String(v), description: String(v) };
        if (Object.is(v, -0)) return { type: "number", unserializableValue: "-0", description: "-0" };
        return { type: "number", value: v, description: String(v) };
      case "bigint": return { type: "bigint", unserializableValue: v + "n", description: v + "n" };
    }
    if (v === null) return { type: "object", subtype: "null", value: null };
    return null;
  };
  const remote = (v, ses, { group, preview = false, byValue = false } = {}) => {
    const p = primitive(v);
    if (p) return p;
    if (typeof v === "symbol") return { type: "symbol", description: v.toString(), objectId: remoteId(v, ses, group) };
    if (byValue) {
      try { return { type: typeof v, value: JSON.parse(JSON.stringify(v) ?? "null") }; } catch { /* as an object */ }
    }
    if (typeof v === "function") {
      return { type: "function", className: "Function", description: fnSource(v), objectId: remoteId(v, ses, group), ...(preview ? { preview: objectPreview(v, "function") } : {}) };
    }
    if (v?.[SCOPE]) return { type: "object", className: "Object", description: "Object", objectId: remoteId(v, ses, group) };
    const st = subtype(v);
    const r = { type: "object", ...(st ? { subtype: st } : {}), className: st === "error" ? safe(() => v.name, "Error") : className(v), description: describe(v, st), objectId: remoteId(v, ses, group) };
    if (preview) r.preview = objectPreview(v, st);
    return r;
  };
  const short = (v) => {
    const p = primitive(v);
    if (p) return { type: p.type, value: p.type === "string" ? (v.length > 100 ? v.slice(0, 100) + "…" : v) : p.description ?? String(v), ...(p.subtype ? { subtype: p.subtype } : {}) };
    if (typeof v === "symbol") return { type: "symbol", value: v.toString() };
    if (typeof v === "function") return { type: "function", value: "" };
    const st = subtype(v);
    return { type: "object", ...(st ? { subtype: st } : {}), value: describe(v, st).split("\n")[0] };
  };
  const objectPreview = (v, st) => {
    const props = [];
    let overflow = false;
    const max = st === "array" || st === "typedarray" ? 100 : 5;
    let keys = [];
    safe(() => { keys = Reflect.ownKeys(v); });
    if (st === "map" || st === "set") {
      const entries = [];
      safe(() => { let i = 0; for (const e of st === "map" ? v.entries() : v.values()) { if (i++ >= 5) { overflow = true; break; } entries.push(st === "map" ? { key: preview1(e[0]), value: preview1(e[1]) } : { value: preview1(e) }); } });
      return { type: "object", subtype: st, description: describe(v, st), overflow, properties: [], entries };
    }
    for (const k of keys) {
      if (typeof k === "symbol") continue;
      if (st === "array" && k === "length") continue;
      if (typeof v === "function" && (k === "length" || k === "name" || k === "prototype" || k === "arguments" || k === "caller")) continue;
      const d = safe(() => Object.getOwnPropertyDescriptor(v, k), null);
      if (!d || !d.enumerable && st !== "error") continue;
      if (props.length >= max) { overflow = true; break; }
      if ("value" in d) props.push({ name: k, ...short(d.value) });
      else props.push({ name: k, type: "accessor" });
    }
    return { type: typeof v === "function" ? "function" : "object", ...(st ? { subtype: st } : {}), description: typeof v === "function" ? fnSource(v) : describe(v, st), overflow, properties: props };
  };
  const preview1 = (v) => { const p = primitive(v); if (p) return { type: p.type, description: p.description ?? (p.type === "string" ? v : String(v)), overflow: false, properties: [], ...(p.subtype ? { subtype: p.subtype } : {}) }; if (typeof v !== "object" && typeof v !== "function") return { type: typeof v, description: String(v), overflow: false, properties: [] }; return objectPreview(v, subtype(v)); };
  // A CallArgument's value.
  const argValue = (a) => {
    if (!a) return undefined;
    if (a.objectId !== undefined) return objectOf(a.objectId);
    if (a.unserializableValue !== undefined) { const u = a.unserializableValue; return u === "NaN" ? NaN : u === "Infinity" ? Infinity : u === "-Infinity" ? -Infinity : u === "-0" ? -0 : u.endsWith("n") ? BigInt(u.slice(0, -1)) : Number(u); }
    return a.value;
  };
  const exceptionDetails = (e, ses, group) => ({
    exceptionId: nextObj++, text: "Uncaught", lineNumber: 0, columnNumber: 0,
    exception: remote(e, ses, { group, preview: true }), executionContextId: contextId,
  });

  // --- the stack, at a pause: the engine's frames of instrumented scripts, the top one's scopes from its probe, the
  // others' from the shadow stack (the full tier's)
  const scriptAt = (url, line, column) => {
    const l = urlOf.get(url) ?? urlOf.get(toURL(url));
    if (!l?.length) return null;
    return l[l.length - 1];
  };
  const toURL = (u) => (typeof u === "string" && u.startsWith("/") ? "file://" + encodeURI(u).replace(/[?#]/g, encodeURIComponent) : u);
  const scopesOf = (s, f, acc, blk, block) => {
    // [{ type, names, writable, acc, fn? }] innermost first
    const out = [];
    if (blk && block >= 0) {
      const names = [], writable = [], seen = new Set();
      for (let x = block; x >= 0; x = s.blocks[x].parent) s.blocks[x].names.forEach((n, i) => { if (!seen.has(n)) { seen.add(n); names.push(n); writable.push(s.blocks[x].writable[i]); } });
      out.push({ type: "block", names, writable, acc: blk, offset: 0 });
    }
    let fi = f, a = acc, first = true;
    while (fi >= 0 && a) {
      const fnr = s.fns[fi];
      const top = fi === 0;
      const type = top ? (s.kind === "module" ? "module" : s.kind === "script" ? "script" : first ? "local" : "closure") : first ? "local" : "closure";
      out.push({ type, names: fnr.names, writable: fnr.writable, acc: a, offset: 0, name: top ? undefined : fnr.name || undefined, fn: fi });
      const pa = safe(() => a(-1), null);
      fi = fnr.parent;
      a = typeof pa === "function" ? pa : null;
      first = false;
    }
    return out;
  };
  const scopeObject = (sc) => ({ [SCOPE]: sc });
  const buildFrames = (top) => {
    // top: { s, k, acc, blk, self } of the probe that paused
    const sites = host.callSites();
    const frames = [];
    const shadow = rt.shadow();
    let cursor = 0;
    const takeShadow = (sid, f) => {
      for (let i = cursor; i < shadow.length; i++) if (shadow[i].sid === sid && shadow[i].f === f) { cursor = i + 1; return shadow[i].acc; }
      return null;
    };
    let topDone = false;
    for (const site of sites) {
      const s = scriptAt(site.url, site.line, site.column);
      if (!s) continue;
      if (!topDone) {
        if (s !== top.s) continue;
        topDone = true;
        const k = top.k, f = s.locs[k * LOC + 2];
        if (s.frames) takeShadow(s.sid, f);
        frames.push({ s, f, loc: location(s, k), scopes: scopesOf(s, f, top.acc, top.blk, s.locs[k * LOC + 3]), self: top.self, fname: site.functionName ?? s.fns[f].name });
        continue;
      }
      const off = offsetOf(s, site.line - 1, site.column - 1), f = fnAt(s, off);
      const acc = s.frames ? takeShadow(s.sid, f) : null;
      frames.push({ s, f, loc: { scriptId: String(s.sid), lineNumber: site.line - 1, columnNumber: site.column - 1 }, scopes: acc ? scopesOf(s, f, acc, null, -1) : [], self: null, fname: site.functionName ?? s.fns[f].name });
    }
    if (!topDone) {
      const s = top.s, k = top.k, f = s.locs[k * LOC + 2];
      frames.unshift({ s, f, loc: location(s, k), scopes: scopesOf(s, f, top.acc, top.blk, s.locs[k * LOC + 3]), self: top.self, fname: s.fns[f].name });
    }
    return frames;
  };
  const callFrames = (frames, ses) => frames.map((fr, i) => {
    const fnr = fr.s.fns[fr.f];
    const scopeChain = fr.scopes.map((sc) => ({ type: sc.type, object: remote(scopeObject(sc), ses, { group: "backtrace" }), ...(sc.name ? { name: sc.name } : {}),
      ...(sc.fn !== undefined && sc.fn > 0 ? { startLocation: { scriptId: String(fr.s.sid), lineNumber: fr.s.fns[sc.fn].line, columnNumber: fr.s.fns[sc.fn].column } } : {}) }));
    scopeChain.push({ type: "global", object: remote(globalThis, ses, { group: "backtrace" }) });
    let self;
    try { self = fr.self ? fr.self() : undefined; } catch { self = undefined; }
    return {
      callFrameId: JSON.stringify({ ordinal: i, injectedScriptId: contextId }),
      functionName: fr.fname || fnr.name || "",
      functionLocation: { scriptId: String(fr.s.sid), lineNumber: fnr.line, columnNumber: fnr.column },
      location: fr.loc, url: fr.s.url, scopeChain, this: remote(self, ses, { group: "backtrace" }), canBeRestarted: false,
    };
  });

  // --- pausing
  const stackDepth = () => host.callSites().length;
  const requestPause = (reason) => {
    pendingPause = reason;
    armAll();
  };
  const armAll = () => {
    if (stepping?.armed === "all") return;
    clearStepArming();
    for (const s of rt.scripts.values()) for (let k = 0; k < s.b.length; k++) s.b[k] |= STEP;
    stepping = { ...(stepping ?? {}), armed: "all" };
  };
  const clearStepArming = () => {
    if (!stepping) return;
    if (stepping.armed === "all") { for (const s of rt.scripts.values()) for (let k = 0; k < s.b.length; k++) s.b[k] &= ~STEP; }
    else for (const [s, k] of stepping.armed ?? []) s.b[k] &= ~STEP;
    stepping.armed = [];
  };
  const blackboxed = (s) => debuggers().some((ses) => ses.blackbox.some((re) => re.test(s.url)));
  const pause = (top, reason, data, hitBreakpoints = []) => {
    const frames = buildFrames(top);
    clearStepArming();
    stepping = null;
    pendingPause = null;
    paused = { frames, resume: null };
    for (const ses of debuggers()) { const d = typeof data === "function" ? data(ses) : data; ses.event("Debugger.paused", { callFrames: callFrames(frames, ses), reason, ...(d ? { data: d } : {}), hitBreakpoints }); }
    loop(() => paused.resume !== null);
    const action = paused.resume;
    paused = null;
    for (const ses of sessions.values()) releaseGroup(ses.id, "backtrace");
    broadcast("Debugger.resumed", {});
    if (action.mode === "resume") return;
    // A step: from the paused frame (its function, the engine's depth).
    const depth = stackDepth();
    const f0 = frames[0];
    stepping = { mode: action.mode, depth, armed: [] };
    if (action.mode === "into") return armAll();
    // over: the paused function's locations and its callers'; out: its callers'
    const fs = action.mode === "over" ? frames : frames.slice(1);
    const armed = [];
    for (const fr of fs) for (const k of fnLocs(fr.s, fr.f)) if (!(fr.s.b[k] & STEP)) { fr.s.b[k] |= STEP; armed.push([fr.s, k]); }
    stepping.armed = armed;
    if (action.mode === "over" && f0 && !armed.length) stepping = null;
  };
  const evalOn = (frame, expr, ses) => evaluateIn(frame.scopes, frame.self, expr);
  // A breakpoint's condition (in the frame of its probe).
  const conditionHolds = (bp, top) => {
    if (!bp.condition) return true;
    try { return !!evaluateIn(scopesOf(top.s, top.s.locs[top.k * LOC + 2], top.acc, top.blk, top.s.locs[top.k * LOC + 3]), top.self, bp.condition).value; } catch (e) { if (host.trace) host.trace("condition " + bp.condition + ": " + e); return false; }
  };
  rt.onHit((sid, k, acc, blk, self) => {
    if (Atomics.load(P, 0)) { Atomics.store(P, 0, 0); take(); }
    if (paused || !debuggers().length || skipAll) { return; }
    const s = rt.scripts.get(sid);
    if (!s) return;
    const byte = s.b[k];
    const top = { s, k, acc, blk, self };
    if (pendingPause) return pause(top, pendingPause);
    if (byte & START && isStart(s)) { startURL = null; for (let i = 0; i < s.b.length; i++) s.b[i] &= ~START; return pause(top, "Break on start"); }
    if (byte & INSTR) {
      s.b[k] &= ~INSTR;
      const sp = scriptParsed(s);
      return pause(top, "instrumentation", { scriptId: sp.scriptId, url: sp.url, sourceMapURL: sp.sourceMapURL });
    }
    if (byte & BP && breakpointsActive) {
      const hits = [];
      let once = false;
      for (const bp of s.bps?.get(k) ?? []) {
        if (bp.once) { once = true; unbind(bp); for (const ses of sessions.values()) ses.breakpoints.delete(bp.key); continue; }
        if (conditionHolds(bp, top)) hits.push(bp.id);
      }
      if (hits.length || once) return pause(top, "other", undefined, hits);
    }
    if (byte & DBG && breakpointsActive) return pause(top, "other");
    if (byte & STEP && stepping) {
      if (blackboxed(s)) return;
      if (stepping.mode === "into") return pause(top, "step");
      const depth = stackDepth();
      if (stepping.mode === "over" ? depth <= stepping.depth : depth < stepping.depth) return pause(top, "step");
    }
  });
  rt.onThrow((sid, k, acc, blk, self, x) => {
    if (paused || !debuggers().length || skipAll) return;
    const s = rt.scripts.get(sid);
    if (!s || k < 0) return;
    const states = debuggers().map((ses) => ses.pauseOnExceptions);
    if (states.every((st) => st === "none")) return;
    const caught = predictCaught(s, k);
    if (!states.some((st) => st === "all" || st === "caught" && caught || st === "uncaught" && !caught)) return;
    pause({ s, k, acc, blk, self }, "exception", (ses) => Object.assign(remote(x, ses, { group: "backtrace", preview: true }), { uncaught: !caught }));
  });
  // Caught: the throw is in a try block with a catch of its function, or an instrumented caller's call is.
  const predictCaught = (s, k) => {
    if (s.locs[k * LOC + 5] & 8) return true;
    let first = true;
    for (const site of host.callSites()) {
      const t = scriptAt(site.url);
      if (!t) continue;
      if (first && t === s) { first = false; continue; }
      first = false;
      const off = offsetOf(t, site.line - 1, site.column - 1);
      for (let i = 0; i < t.tries.length; i += 2) if (t.tries[i] <= off && off < t.tries[i + 1]) return true;
    }
    return false;
  };

  // --- evaluation
  const indirect = eval;
  // An expression in the frame's scopes (innermost first: a name once), with its this: { value } | { error }.
  // Assignments to the bindings go back through their scope's setter.
  const evaluateIn = (scopes, selfThunk, expr) => {
    const names = [], getters = [], seen = new Set();
    for (const sc of scopes) sc.names.forEach((n, i) => {
      if (seen.has(n) || !/^[\p{ID_Start}$_][\p{ID_Continue}$\u200c\u200d]*$/u.test(n) || n === "eval" || n === "arguments") return;
      let v;
      try { v = sc.acc(i); } catch { return; }
      seen.add(n); names.push(n); getters.push({ sc, i, v });
    });
    let self;
    try { self = selfThunk ? selfThunk() : undefined; } catch { self = undefined; }
    const f = new Function(...names, "__wp_expr", "return [eval(__wp_expr), [" + names.join(",") + "]]");
    const [value, after] = f.apply(self, [...getters.map((g) => g.v), expr]);
    after.forEach((v, j) => { const g = getters[j]; if (!Object.is(v, g.v) && g.sc.writable[g.i]) { try { g.sc.acc(g.i, true, v); } catch {} } });
    return { value };
  };
  // throwOnSideEffect: only what reads (names, members, literals, operators that do not assign or call).
  const sideEffectFree = (expr) => {
    let ast;
    try { ast = host.parse("(" + expr + "\n)", { ecmaVersion: "latest" }); } catch { return false; }
    const ok = (n) => {
      if (!n) return true;
      switch (n.type) {
        case "Program": return n.body.every(ok);
        case "ExpressionStatement": return ok(n.expression);
        case "Identifier": case "Literal": case "ThisExpression": case "Super": return true;
        case "TemplateLiteral": return n.expressions.every(ok);
        case "MemberExpression": return ok(n.object) && (!n.computed || ok(n.property));
        case "ChainExpression": return ok(n.expression);
        case "UnaryExpression": return n.operator !== "delete" && ok(n.argument);
        case "BinaryExpression": case "LogicalExpression": return ok(n.left) && ok(n.right);
        case "ConditionalExpression": return ok(n.test) && ok(n.consequent) && ok(n.alternate);
        case "ArrayExpression": return n.elements.every((e) => !e || ok(e.type === "SpreadElement" ? null : e));
        case "ObjectExpression": return n.properties.every((p) => p.type === "Property" && !p.computed && p.kind === "init" && ok(p.value));
        case "SequenceExpression": return n.expressions.every(ok);
        case "ArrowFunctionExpression": case "FunctionExpression": return true;
      }
      return false;
    };
    return ok(ast);
  };
  const sideEffectError = () => Object.assign(new EvalError("Possible side-effect in debug-evaluate"), {});
  const resultOf = (fn, ses, p, awaitable = true) => {
    const group = p.objectGroup;
    let value;
    try { value = fn(); } catch (e) {
      return { result: remote(e, ses, { group, preview: p.generatePreview }), exceptionDetails: exceptionDetails(e, ses, group) };
    }
    if (p.awaitPromise && awaitable && value && typeof value.then === "function") {
      return later(Promise.resolve(value).then((v) => ({ result: remote(v, ses, { group, preview: p.generatePreview, byValue: p.returnByValue }) }),
        (e) => ({ result: remote(e, ses, { group, preview: p.generatePreview }), exceptionDetails: exceptionDetails(e, ses, group) })));
    }
    return { result: remote(value, ses, { group, preview: p.generatePreview, byValue: p.returnByValue }) };
  };
  const frameOf = (callFrameId) => {
    if (!paused) throw Object.assign(new Error("Can only perform operation while paused."), { code: -32000 });
    const { ordinal } = JSON.parse(callFrameId);
    const fr = paused.frames[ordinal];
    if (!fr) throw Object.assign(new Error("Could not find call frame with given id"), { code: -32000 });
    return fr;
  };
  const withRequire = (f) => {
    const had = Object.prototype.hasOwnProperty.call(globalThis, "require");
    if (had || !host.require) return f();
    globalThis.require = host.require;
    try { return f(); } finally { delete globalThis.require; }
  };

  // --- properties
  const descriptorOf = (name, d, ses, group, preview, isOwn) => {
    const out = { name: typeof name === "symbol" ? name.toString() : String(name), configurable: !!d.configurable, enumerable: !!d.enumerable, isOwn };
    if (typeof name === "symbol") out.symbol = remote(name, ses, { group });
    if ("value" in d) { out.value = remote(d.value, ses, { group, preview }); out.writable = !!d.writable; }
    else { if (d.get) out.get = remote(d.get, ses, { group }); if (d.set) out.set = remote(d.set, ses, { group }); }
    return out;
  };
  const getProperties = (ses, p) => {
    const v = objectOf(p.objectId), group = objects.get(p.objectId)?.group, preview = !!p.generatePreview;
    if (v?.[SCOPE]) {
      const sc = v[SCOPE], result = [];
      // (a binding in its temporal dead zone: no value, as V8 has it)
      sc.names.forEach((n, i) => { let x; try { x = sc.acc(i); } catch { return result.push({ name: n, configurable: true, enumerable: true, isOwn: true }); } result.push({ name: n, value: remote(x, ses, { group, preview }), writable: sc.writable[i], configurable: true, enumerable: true, isOwn: true }); });
      return { result };
    }
    const result = [], internalProperties = [];
    if (typeof v !== "object" && typeof v !== "function" || v === null) return { result };
    const own = p.ownProperties !== false;
    const seen = new Set();
    for (let o = v, first = true; o !== null && o !== undefined; o = safe(() => Object.getPrototypeOf(o), null), first = false) {
      let keys = [];
      try { keys = Reflect.ownKeys(o); } catch {}
      for (const k of keys) {
        if (seen.has(k)) continue;
        const d = safe(() => Object.getOwnPropertyDescriptor(o, k), null);
        if (!d) continue;
        if (p.accessorPropertiesOnly && !("get" in d || "set" in d)) continue;
        if (p.nonIndexedPropertiesOnly && typeof k === "string" && /^(0|[1-9]\d*)$/.test(k)) continue;
        if (!first && !("get" in d || "set" in d)) continue;
        seen.add(k);
        result.push(descriptorOf(k, d, ses, group, preview, first));
      }
      if (own) break;
    }
    if (!p.accessorPropertiesOnly) {
      const proto = safe(() => Object.getPrototypeOf(v), undefined);
      if (proto !== undefined) internalProperties.push({ name: "[[Prototype]]", value: remote(proto, ses, { group }) });
      const st = subtype(v);
      if (st === "map" || st === "set") {
        const entries = safe(() => (st === "map" ? [...v.entries()].map(([key, value]) => ({ key, value })) : [...v.values()].map((value) => ({ value }))), []);
        internalProperties.push({ name: "[[Entries]]", value: { type: "object", subtype: "array", className: "Array", description: "Array(" + entries.length + ")", objectId: remoteId(entries, ses, group) } });
      }
      if (st === "date") internalProperties.push({ name: "[[PrimitiveValue]]", value: remote(safe(() => v.getTime(), NaN), ses, { group }) });
      if (typeof v === "function") {
        const target = host.boundTarget?.(v);
        if (target) internalProperties.push({ name: "[[TargetFunction]]", value: remote(target, ses, { group }) });
      }
    }
    return { result, internalProperties };
  };

  // --- domains
  const METHODS = {
    "Runtime.enable": (ses) => {
      if (ses.runtime) return {};
      ses.runtime = true;
      ses.event("Runtime.executionContextCreated", { context: { id: contextId, origin: "", name: "node[" + host.pid + "]", uniqueId: uniqueContextId, auxData: { isDefault: true } } });
      for (const c of consoleBuffer) ses.event("Runtime.consoleAPICalled", consoleEvent(c, ses));
      return {};
    },
    "Runtime.disable": (ses) => { ses.runtime = false; return {}; },
    "Runtime.runIfWaitingForDebugger": () => { if (waiting) waiting.done = true; return {}; },
    "Runtime.getIsolateId": () => ({ id: "webpod-" + host.pid }),
    "Runtime.getHeapUsage": () => ({ usedSize: 0, totalSize: 0 }),
    "Runtime.globalLexicalScopeNames": () => ({ names: [] }),
    "Runtime.setAsyncCallStackDepth": () => ({}),
    "Runtime.setCustomObjectFormatterEnabled": () => ({}),
    "Runtime.setMaxCallStackSizeToCapture": () => ({}),
    "Runtime.discardConsoleEntries": () => { consoleBuffer.length = 0; return {}; },
    "Runtime.releaseObject": (ses, p) => { objects.delete(p.objectId); return {}; },
    "Runtime.releaseObjectGroup": (ses, p) => { releaseGroup(ses.id, p.objectGroup); return {}; },
    "Runtime.addBinding": (ses, p) => {
      Object.defineProperty(globalThis, p.name, { value: (payload) => { for (const s of sessions.values()) if (s.runtime) s.event("Runtime.bindingCalled", { name: p.name, payload: String(payload), executionContextId: contextId }); }, writable: true, configurable: true, enumerable: false });
      return {};
    },
    "Runtime.removeBinding": (ses, p) => { delete globalThis[p.name]; return {}; },
    "Runtime.evaluate": (ses, p) => {
      if (p.throwOnSideEffect && !sideEffectFree(p.expression)) { const e = sideEffectError(); return { result: remote(e, ses, {}), exceptionDetails: exceptionDetails(e, ses) }; }
      return resultOf(() => withRequire(() => {
        try { return indirect(p.expression); } catch (e) {
          if (p.replMode && e instanceof SyntaxError && /\bawait\b/.test(p.expression)) return indirect("(async () => { return (" + p.expression + "\n) })()");
          throw e;
        }
      }), ses, p, true);
    },
    "Runtime.callFunctionOn": (ses, p) => {
      const self = p.objectId !== undefined ? objectOf(p.objectId) : undefined;
      if (p.throwOnSideEffect && !sideEffectFree(p.functionDeclaration)) { const e = sideEffectError(); return { result: remote(e, ses, {}), exceptionDetails: exceptionDetails(e, ses) }; }
      const args = (p.arguments ?? []).map(argValue);
      const group = p.objectGroup ?? (p.objectId !== undefined ? objects.get(p.objectId)?.group : undefined);
      return resultOf(() => withRequire(() => indirect("(" + p.functionDeclaration + "\n)")).apply(self?.[SCOPE] ? undefined : self, args), ses, { ...p, objectGroup: group }, true);
    },
    "Runtime.getProperties": getProperties,
    "Runtime.awaitPromise": (ses, p) => {
      const v = objectOf(p.promiseObjectId);
      return later(Promise.resolve(v).then((x) => ({ result: remote(x, ses, { preview: p.generatePreview, byValue: p.returnByValue }) }), (e) => ({ result: remote(e, ses, {}), exceptionDetails: exceptionDetails(e, ses) })));
    },
    "Runtime.compileScript": (ses, p) => {
      try { new Function(p.expression); } catch (e) { return { exceptionDetails: exceptionDetails(e, ses) }; }
      if (!p.persistScript) return {};
      const id = "c" + nextObj++;
      (ses.compiled ??= new Map()).set(id, p.expression);
      return { scriptId: id };
    },
    "Runtime.runScript": (ses, p) => resultOf(() => indirect(ses.compiled?.get(p.scriptId) ?? ""), ses, p, true),
    "Runtime.getExceptionDetails": () => ({}),

    "Debugger.enable": (ses) => {
      if (!ses.debugger) {
        ses.debugger = true;
        refreshDebuggerArming();
        for (const s of rt.scripts.values()) ses.event("Debugger.scriptParsed", scriptParsed(s));
      }
      return { debuggerId: "webpod-" + host.pid };
    },
    "Debugger.disable": (ses) => {
      ses.debugger = false;
      for (const bp of ses.breakpoints.values()) unbind(bp);
      ses.breakpoints.clear();
      refreshDebuggerArming();
      if (paused && !debuggers().length) paused.resume = { mode: "resume" };
      return {};
    },
    "Debugger.setAsyncCallStackDepth": () => ({}),
    "Debugger.setBlackboxPatterns": (ses, p) => { ses.blackbox = (p.patterns ?? []).map((x) => { try { return new RegExp(x); } catch { return /$^/; } }); return {}; },
    "Debugger.setBlackboxedRanges": () => ({}),
    "Debugger.setBlackboxExecutionContexts": () => ({}),
    "Debugger.setBreakpointsActive": (ses, p) => { breakpointsActive = !!p.active; return {}; },
    "Debugger.setSkipAllPauses": (ses, p) => { skipAll = !!p.skip; return {}; },
    "Debugger.setPauseOnExceptions": (ses, p) => { ses.pauseOnExceptions = p.state ?? "none"; return {}; },
    "Debugger.setInstrumentationBreakpoint": (ses, p) => {
      const id = "instrumentation:" + p.instrumentation;
      ses.instrumentation.set(id, p.instrumentation);
      return { breakpointId: id };
    },
    "Debugger.getScriptSource": (ses, p) => {
      const s = rt.scripts.get(Number(p.scriptId));
      if (!s) throw Object.assign(new Error("No script for id: " + p.scriptId), { code: -32000 });
      return { scriptSource: s.source };
    },
    "Debugger.setBreakpointByUrl": (ses, p) => {
      const bp = { line: p.lineNumber, column: p.columnNumber ?? 0, condition: p.condition || "", locations: [] };
      if (p.url !== undefined) bp.url = p.url;
      else if (p.urlRegex !== undefined) { bp.urlRegex = p.urlRegex; bp.re = new RegExp(p.urlRegex); }
      else if (p.scriptHash !== undefined) bp.scriptHash = p.scriptHash;
      else throw Object.assign(new Error("Either url or urlRegex must be specified."), { code: -32602 });
      const id = (p.url ?? p.urlRegex ?? p.scriptHash).length + ":" + p.lineNumber + ":" + (p.columnNumber ?? 0) + ":" + (p.url ?? "/" + (p.urlRegex ?? p.scriptHash)) + (p.condition ? ":" + nextBp++ : "");
      if (ses.breakpoints.has(id)) throw Object.assign(new Error("Breakpoint at specified location already exists."), { code: -32000 });
      bp.id = id;
      ses.breakpoints.set(id, bp);
      const locations = [];
      for (const s of rt.scripts.values()) { const l = bindIn(bp, s); if (l) locations.push(l); }
      return { breakpointId: id, locations };
    },
    "Debugger.setBreakpoint": (ses, p) => {
      const s = rt.scripts.get(Number(p.location.scriptId));
      if (!s) throw Object.assign(new Error("Could not resolve breakpoint"), { code: -32000 });
      const k = resolve(s, p.location.lineNumber, p.location.columnNumber ?? 0);
      if (k < 0) throw Object.assign(new Error("Could not resolve breakpoint"), { code: -32000 });
      const id = String(s.sid) + ":" + s.locs[k * LOC] + ":" + s.locs[k * LOC + 1] + ":" + nextBp++;
      const bp = { id, condition: p.condition || "", locations: [] };
      ses.breakpoints.set(id, bp);
      return { breakpointId: id, actualLocation: bindAt(bp, s, k) };
    },
    "Debugger.removeBreakpoint": (ses, p) => {
      if (ses.instrumentation.delete(p.breakpointId)) return {};
      const bp = ses.breakpoints.get(p.breakpointId);
      if (bp) { unbind(bp); ses.breakpoints.delete(p.breakpointId); }
      return {};
    },
    "Debugger.getPossibleBreakpoints": (ses, p) => {
      const s = rt.scripts.get(Number(p.start.scriptId));
      if (!s) throw Object.assign(new Error("Script not found"), { code: -32000 });
      const from = offsetOf(s, p.start.lineNumber, p.start.columnNumber ?? 0);
      const to = p.end ? offsetOf(s, p.end.lineNumber, p.end.columnNumber ?? 0) : Infinity;
      const restrict = p.restrictToFunction ? fnAt(s, from) : -1;
      const locations = [];
      for (const k of sorted(s)) {
        const off = s.locs[k * LOC + 4];
        if (off < from || off >= to) continue;
        if (restrict >= 0 && s.locs[k * LOC + 2] !== restrict) continue;
        const flags = s.locs[k * LOC + 5];
        locations.push({ ...location(s, k), ...(flags & LOC_DEBUGGER ? { type: "debuggerStatement" } : flags & (LOC_RETURN | LOC_END) ? { type: "return" } : {}) });
      }
      return { locations };
    },
    "Debugger.pause": () => { if (!paused) requestPause("other"); return {}; },
    "Debugger.resume": () => { if (paused) paused.resume = { mode: "resume" }; return {}; },
    "Debugger.stepOver": () => { if (paused) paused.resume = { mode: "over" }; return {}; },
    "Debugger.stepInto": () => { if (paused) paused.resume = { mode: "into" }; return {}; },
    "Debugger.stepOut": () => { if (paused) paused.resume = { mode: "out" }; return {}; },
    "Debugger.continueToLocation": (ses, p) => {
      if (!paused) return {};
      const s = rt.scripts.get(Number(p.location.scriptId));
      const k = s ? resolve(s, p.location.lineNumber, p.location.columnNumber ?? 0) : -1;
      if (k >= 0) {
        const bp = { id: "continueToLocation", key: "continueToLocation:" + nextBp++, condition: "", locations: [], once: true };
        bindAt(bp, s, k);
        ses.breakpoints.set(bp.key, bp);
      }
      paused.resume = { mode: "resume" };
      return {};
    },
    "Debugger.evaluateOnCallFrame": (ses, p) => {
      const fr = frameOf(p.callFrameId);
      if (p.throwOnSideEffect && !sideEffectFree(p.expression)) { const e = sideEffectError(); return { result: remote(e, ses, {}), exceptionDetails: exceptionDetails(e, ses) }; }
      return resultOf(() => withRequire(() => evaluateIn(fr.scopes, fr.self, p.expression).value), ses, p, false);
    },
    "Debugger.setVariableValue": (ses, p) => {
      const fr = frameOf(p.callFrameId), sc = fr.scopes[p.scopeNumber];
      if (!sc) throw Object.assign(new Error("Could not find scope"), { code: -32000 });
      const i = sc.names.indexOf(p.variableName);
      if (i < 0 || !sc.writable[i]) throw Object.assign(new Error("Could not set variable"), { code: -32000 });
      sc.acc(i, true, argValue(p.newValue));
      return {};
    },
    "Debugger.setReturnValue": () => { throw Object.assign(new Error("Not supported in host mode"), { code: -32000 }); },
    "Debugger.restartFrame": () => { throw Object.assign(new Error("Restarting frames is not supported in host mode"), { code: -32000 }); },
    "Debugger.setScriptSource": () => { throw Object.assign(new Error("Live edit is not supported in host mode"), { code: -32000 }); },

    "Profiler.enable": () => ({}),
    "Profiler.disable": () => ({}),
    "NodeRuntime.enable": () => ({}),
    "NodeRuntime.disable": () => ({}),
    "NodeRuntime.notifyWhenWaitingForDisconnect": (ses, p) => { ses.waitDisconnect = !!p.enabled; return {}; },
    "NodeWorker.enable": () => ({}),
    "NodeWorker.disable": () => ({}),
    "NodeTracing.getCategories": () => ({ categories: [] }),
    "Schema.getDomains": () => ({ domains: ["Runtime", "Debugger", "Profiler", "NodeRuntime", "NodeWorker"].map((name) => ({ name, version: "1.3" })) }),
  };

  // --- console
  const consoleEvent = (c, ses) => ({
    type: c.type, args: c.args.map((a) => remote(a, ses, { group: "console", preview: true })), executionContextId: contextId, timestamp: c.timestamp,
    ...(c.stackTrace ? { stackTrace: c.stackTrace } : {}),
  });
  const consoleTypes = { log: "log", info: "info", debug: "debug", error: "error", warn: "warning", dir: "dir", dirxml: "dirxml", table: "table", trace: "trace", group: "startGroup", groupCollapsed: "startGroupCollapsed", groupEnd: "endGroup", clear: "clear", count: "count", assert: "assert", timeEnd: "timeEnd", timeLog: "log" };
  const consoleStack = () => {
    const callFrames = [];
    for (const site of host.callSites()) {
      const s = scriptAt(site.url);
      if (!s) continue;
      callFrames.push({ functionName: site.functionName ?? "", scriptId: String(s.sid), url: s.url, lineNumber: site.line - 1, columnNumber: site.column - 1 });
      if (callFrames.length >= 20) break;
    }
    return callFrames.length ? { callFrames } : undefined;
  };

  return {
    get sessions() { return sessions.size; },
    get paused() { return !!paused; },
    /** A script instrumented and registered (rt.register): reported, its breakpoints bound. */
    added,
    /** node's console.<method>(...args) (the inspector binding's console): the sessions' consoleAPICalled. */
    console(method, args) {
      const type = consoleTypes[method];
      if (!type) return;
      const c = { type, args, timestamp: Date.now(), stackTrace: consoleStack() };
      consoleBuffer.push(c);
      if (consoleBuffer.length > 1000) consoleBuffer.shift();
      for (const ses of sessions.values()) if (ses.runtime) ses.event("Runtime.consoleAPICalled", consoleEvent(c, ses));
    },
    /** An uncaught exception, as the process reports it (Runtime.exceptionThrown). */
    exceptionThrown(e) {
      for (const ses of sessions.values()) if (ses.runtime) ses.event("Runtime.exceptionThrown", { timestamp: Date.now(), exceptionDetails: exceptionDetails(e, ses) });
    },
    /** Blocks until a session sends Runtime.runIfWaitingForDebugger (inspector.waitForDebugger(), --inspect-wait). */
    waitForDebugger() {
      waiting = { done: false };
      loop(() => waiting.done);
      waiting = null;
    },
    /** fn(...args), paused at its first statement (--inspect-brk: node's callAndPauseOnStart). */
    callAndPauseOnStart(fn, self, ...args) {
      // (breakOnStart has the main script's first statement already, whichever loader runs it)
      if (startURL === null && !this.started) { pendingPause = "Break on start"; armAll(); }
      return Reflect.apply(fn, self, args);
    },
    breakOnStart(url) {
      startURL = url;
      this.started = true;
      for (const s of rt.scripts.values()) armStart(s);
    },
    /** The program's end: while a session is connected, the process waits for it to go (node's "Waiting for the
     * debugger to disconnect..."), sending NodeRuntime.waitingForDisconnect to those that asked. */
    atExit() {
      if (!sessions.size) return false;
      host.stderr?.("Waiting for the debugger to disconnect...\n");
      if (host.trace) host.trace("waiting for " + sessions.size + " sessions to disconnect");
      // As node's Agent::WaitForDisconnect: the sessions that asked are told so, else the context is destroyed (a
      // debugger takes that for the end of its target).
      const told = [...sessions.values()].filter((ses) => ses.waitDisconnect);
      for (const ses of told) ses.event("NodeRuntime.waitingForDisconnect", {});
      if (!told.length) for (const ses of sessions.values()) if (ses.runtime) ses.event("Runtime.executionContextDestroyed", { executionContextId: contextId, executionContextUniqueId: uniqueContextId });
      loop(() => sessions.size === 0);
      return true;
    },
    /** Messages the io wrote while nothing took them (the event loop's turn). */
    take,
  };
}
