// I3: AsyncLocalStorage across await, after R2's prototype (docs: packages/host-exec/README.md "AsyncLocalStorage").
// Node 24's model on node 22's lib: --experimental-async-context-frame is on, so AsyncLocalStorage keeps its stores
// in an AsyncContextFrame that timers, nextTick, queueMicrotask and AsyncResource take and restore themselves. What
// V8 does in node (the continuation-preserved embedder data, carried into every promise reaction) is done here:
//   internalBinding('async_context_frame'): the frame is a variable, and Promise.prototype.then binds its callbacks to
//     the frame then() was called in (acf-frame.js);
//   an async function resumed from an await does not call then(): sources are rewritten (acf-rewrite.js), CommonJS
//     (contextify's compileFunctionForCJSLoader), ES modules (webpod_esm), scripts and vm code, and node's own lib
//     (at build time); __wp_acf is what the rewritten code calls. A scan (acf-scan.js) finds what to rewrite, acorn's
//     parse where it cannot tell;
//   a binding's request or handle (FSReqCallback, TCP, GetAddrInfoReqWrap, ...) runs its callbacks (oncomplete,
//     onread, ...) in the frame it was made in, as an AsyncWrap's MakeCallback; a callback from the host starts in
//     the root frame (Loop.callback).
// WEBPOD_ACF=0 turns all of it off (node's own AsyncLocalStorage on async_hooks, which does not follow awaits here);
// WEBPOD_ACF_SCAN=0 parses every source with acorn instead of the scan.
// Rewritten sources are cached (path, size, a hash of the text) under $WEBPOD_ACF_CACHE/v<ACF_VERSION>, default
// /workspace/.webpod/cache/acf (0: none): a process that loads the same files skips the scan. ACF_VERSION is the
// rewrite's fingerprint (scripts/rewrite-fingerprint.mjs: what makes its output, the parts of this file between the
// "rewrite fingerprint" markers among them). A process's first write there removes the other versions' directories but
// the most recently written one (and the files of before they had them). Some packages' files are not
// rewritten at all (SKIP_FILES).
import { impls } from "./impls.js";
import { ACF_HINT, ACF_VERSION, acfEdits, applyEdits } from "./acf-rewrite.js";
import { acfScan } from "./acf-scan.js";
import { fastParser } from "./acorn-scopes.js";
import "./acf-frame.js";

// Files left as they are (not even scanned): big ones where no await matters to an AsyncLocalStorage, each with why.
const SKIP_FILES = [
  // TypeScript's compiler (_tsc.js 6 MB, typescript.js 9 MB) runs synchronously: _tsc.js has no await in an async
  // function, typescript.js's are tsserver's, loading its plugins (importServicePluginAsync, enableRequestedPlugins*).
  // tsc itself runs without AsyncLocalStorage (ACF_SKIP); these are for what loads the compiler (eslint, vue-tsc, ...).
  /\/node_modules\/typescript\/lib\/(?:_tsc|typescript)\.js$/,
];

const CALLBACKS = ["oncomplete", "onread", "onexit", "onchange", "onerror", "ondone", "onconnection", "onwrite", "onsignal", "onshutdown", "onmessage"];
const WRAPPED = {
  fs: ["FSReqCallback", "StatWatcher"], cares_wrap: ["GetAddrInfoReqWrap", "GetNameInfoReqWrap", "QueryReqWrap", "ChannelWrap"], tcp_wrap: ["TCP", "TCPConnectWrap"],
  pipe_wrap: ["Pipe", "PipeConnectWrap"], stream_wrap: ["WriteWrap", "ShutdownWrap"], process_wrap: ["Process"], fs_event_wrap: ["FSEvent"], udp_wrap: ["UDP", "SendWrap"],
  signal_wrap: ["Signal"], tty_wrap: ["TTY"],
};

impls.webpod_acf = (ctx) => {
  const { current, set, bind } = ctx.acfFrame;
  const on = () => ctx.acfFrame.enabled;
  // A binding's class whose instances call back into JS: made in a frame, their callbacks run in it: the property
  // reads as the callback bound to that frame, which is what the bindings call. Except onread, which reads as what was
  // assigned (node's http agent takes its free-socket guard off by identity, handle.onread === freeSocketOnReadGuard: a
  // wrapper left it on a reused keep-alive socket, which it then destroyed at the response); callback(o, "onread") is
  // the bound one, which StreamBase calls (impl-net.js). A subclass, its accessors on its prototype (an fs request is
  // made for each call: no more than a property more per instance).
  const FRAME = Symbol("acf frame"), OFF = Symbol("acf off");
  const slots = Object.fromEntries(CALLBACKS.map((k) => [k, { fn: Symbol(k), bound: Symbol(k + " bound") }]));
  const wrapClass = (C) => {
    const Wrapped = class extends C {
      constructor(...args) { super(...args); this[FRAME] = on() ? current() : OFF; }
    };
    Object.defineProperty(Wrapped, "name", { value: C.name });
    // The binding's own instances are the class's too (an accepted connection's handle, one passed over IPC): node's
    // lib tells handles by instanceof (child_process's send of a TCP or Pipe handle).
    Object.defineProperty(Wrapped, Symbol.hasInstance, { value: (o) => o instanceof C });
    for (const k of CALLBACKS) {
      if (k in C.prototype) continue;
      const { fn, bound } = slots[k];
      Object.defineProperty(Wrapped.prototype, k, {
        get: k === "onread" ? function () { return this[fn]; } : function () { return this[bound]; },
        set(v) { const f = this[FRAME]; this[fn] = v; this[bound] = f === OFF ? v : bind(v, f); },
        configurable: true, enumerable: false,
      });
    }
    return Wrapped;
  };
  const callback = (o, k) => o[slots[k].bound] ?? o[k];

  // The rewrite, cached. The cache: a directory per version of the rewrite, in it one file per source, named by its key.
  let acorn, cacheRoot, cacheDir, cacheOk;
  // rewrite fingerprint: begin
  const parse = (code, module) => fastParser(acorn ??= ctx.requireBuiltin("internal/deps/acorn/acorn/dist/acorn")).parse(code, { ecmaVersion: "latest", sourceType: module ? "module" : "script", allowHashBang: true, allowReturnOutsideFunction: !module, allowAwaitOutsideFunction: module });
  // rewrite fingerprint: end
  const hash = (s) => { let h1 = 0x811c9dc5, h2 = 0x01000193; for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 16777619); h2 = Math.imul(h2 ^ c, 2246822519); } return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0"); };
  // Sources of 64 KB and more (the size the scan warms up for, acf-scan.js): a smaller one is rewritten in a few ms,
  // less than its cache file's 9P round trips cost in a cold pod.
  const CACHE_MIN = 64 * 1024;
  const vfs = () => ctx.host.vfs;
  const cacheInit = () => {
    if (cacheOk === false) return false;
    cacheRoot ??= (ctx.host.env?.WEBPOD_ACF_CACHE || "/workspace/.webpod/cache/acf").replace(/\/+$/, "");
    if (cacheRoot === "0") { cacheOk = false; return false; }
    cacheDir ??= cacheRoot + "/v" + ACF_VERSION;
    return true;
  };
  const cacheRead = (key) => {
    if (!cacheInit()) return undefined;
    try { const fd = vfs().open(cacheDir + "/" + key, 0, 0); try { return new TextDecoder().decode(vfs().readAll(fd)); } finally { vfs().close(fd); } } catch { return undefined; }
  };
  const cacheWrite = (key, text) => {
    if (cacheOk === false) return;
    // Not a side effect of the program's: a fallback still runs it again from the start (an unsupported addon
    // required after a large module, lmdb's after msgpackr).
    const effects = ctx.host.effects;
    try {
      if (!cacheOk) { let p = ""; for (const c of cacheDir.split("/").filter(Boolean)) { p += "/" + c; try { vfs().mkdir(p, 0o755); } catch {} } cacheOk = true; prune(); }
      // Per writer: a process's threads may write the same file at once.
      const tmp = cacheDir + "/." + key + "." + (ctx.host.pid ?? 0) + (ctx.host.thread ? "." + ctx.host.thread.tid : "");
      const fd = vfs().open(tmp, 0o1101, 0o644);
      try { const b = new TextEncoder().encode(text); vfs().write(fd, b, 0, b.length, 0); } finally { vfs().close(fd); }
      vfs().rename(tmp, cacheDir + "/" + key);
    } catch (e) { cacheOk = false; ctx.trace("acf-cache", String(e?.message ?? e)); } finally { ctx.host.effects = effects; }
  };
  // Other versions' directories (v<fingerprint>, the v4 to v6 of before) and the files of before them (v4s-...,
  // .v4m-....<pid>): only names of ours, whatever else $WEBPOD_ACF_CACHE holds stays. Of the other directories the most
  // recently written one stays too: another release's on the same workspace (an app and its preview of the next).
  const OLD_DIR = /^v[0-9a-f]+$/, OLD_FILE = /^\.?v\d+[ms]-\d+-[0-9a-f]{16}(?:\.\d+){0,2}$/;
  const removeTree = (p) => {
    let entries;
    try { entries = vfs().readdir(p); } catch { return; }
    for (const [n, t] of entries) { if (t === "dir") removeTree(p + "/" + n); else try { vfs().unlink(p + "/" + n); } catch {} }
    try { vfs().rmdir(p); } catch {}
  };
  const prune = () => {
    let entries;
    try { entries = vfs().readdir(cacheRoot); } catch { return; }
    const dirs = [];
    for (const [n, t] of entries) {
      if (n === "v" + ACF_VERSION) continue;
      if (t === "dir" && OLD_DIR.test(n)) { let mtime = 0; try { mtime = vfs().stat(cacheRoot + "/" + n, true).mtimeMs; } catch {} dirs.push([mtime, n]); }
      else if (t !== "dir" && OLD_FILE.test(n)) try { vfs().unlink(cacheRoot + "/" + n); } catch {}
    }
    for (const [, n] of dirs.sort((a, b) => b[0] - a[0]).slice(1)) removeTree(cacheRoot + "/" + n);
  };
  // Files scanned, parsed (where the scan could not tell), walked (ES modules: their AST), cached, skipped; bytes and
  // ms: of the first three.
  const stats = (ctx.host.acfStats = { scanned: 0, parsed: 0, walked: 0, cached: 0, skipped: 0, bytes: 0, ms: 0 });
  const now = () => globalThis.performance.now();
  // rewrite fingerprint: begin
  const scan = (src, options) => (ctx.host.env?.WEBPOD_ACF_SCAN === "0" ? null : acfScan(src, options));
  const skipped = (filename) => { if (filename && SKIP_FILES.some((r) => r.test(filename))) { stats.skipped++; return true; } return false; };
  /**
   * src rewritten (unchanged when nothing needs it, or it does not parse). edits: an array the edits made go to (as
   * acfEdits makes them: by start, no line terminator), for a caller that maps positions (coverage); not cached then.
   */
  const rewrite = (src, { module = false, filename, edits: made } = {}) => {
    if (!on() || !ACF_HINT.test(src) || skipped(filename)) return src;
    const key = filename && src.length >= CACHE_MIN && !made ? (module ? "m" : "s") + "-" + src.length + "-" + hash(filename + "\0" + src) : undefined;
    if (key) { const hit = cacheRead(key); if (hit !== undefined) { stats.cached++; return hit; } }
    const t0 = now();
    let edits = scan(src, { module });
    if (edits) stats.scanned++;
    else {
      try { edits = acfEdits(src, parse(src, module), (c) => parse(c, false)); } catch { return src; }
      stats.parsed++;
    }
    const out = edits.length ? applyEdits(src, edits) : src;
    stats.bytes += src.length; stats.ms += now() - t0;
    if (made) made.push(...edits);
    if (key) cacheWrite(key, out);
    return out;
  };
  /**
   * The acf edits for a module of another rewrite's (webpod_esm), with its AST when it has one (else null: the scan's,
   * acorn's parse where it cannot tell). topLevel: false, not its top level's.
   */
  const edits = (src, ast, { filename, topLevel = true } = {}) => {
    if (!on() || !ACF_HINT.test(src) || skipped(filename)) return [];
    // Its AST at hand: a walk of it (in V8 as fast as the scan, not yet optimized while the first modules load).
    const t0 = now();
    let e = ast ? null : scan(src, { module: true, topLevel });
    if (e) stats.scanned++;
    else {
      e = acfEdits(src, ast ?? parse(src, true), (c) => parse(c, false), { topLevel });
      if (ast) stats.walked++; else stats.parsed++;
    }
    stats.bytes += src.length; stats.ms += now() - t0;
    return e;
  };
  // rewrite fingerprint: end
  /**
   * make(src rewritten), or make(src) where that throws a SyntaxError: a source that does not parse is left as it is
   * (its own error), so is one whose rewrite would not compile (options.edits: none made, then).
   */
  const compile = (src, options, make) => {
    const n = options?.edits?.length;
    const out = rewrite(src, options);
    if (out === src) return make(src);
    try { return make(out); } catch (e) {
      if (!(e instanceof SyntaxError)) throw e;
      ctx.trace("acf", (options?.filename ?? "<source>") + ": rewritten, " + e.message + "; as it is");
      if (n !== undefined) options.edits.length = n;
      return make(src);
    }
  };
  // The cache's files, for the ES module rewrite's (impl-esm.js: its names start with e<version>-), with the hash.
  const cache = { read: cacheRead, write: cacheWrite, hash, dir: () => (cacheInit() ? cacheDir : null) };
  ctx.acf = { get enabled() { return on(); }, current, set, bind, rewrite, edits, compile, wrapClass, callback, cache };
  return ctx.acf;
};

// The frame is a variable (node's getContinuationPreservedEmbedderData).
impls.async_context_frame = (ctx) => {
  const acf = ctx.internalBinding("webpod_acf");
  return { getContinuationPreservedEmbedderData: () => acf.current(), setContinuationPreservedEmbedderData: (f) => acf.set(f) };
};

const baseOptions = impls.options;
impls.options = (ctx, b, ref) => {
  const out = baseOptions(ctx, b, ref);
  const values = out.getCLIOptionsValues;
  out.getCLIOptionsValues = () => {
    const v = values();
    if (ctx.acfFrame.enabled) v["--experimental-async-context-frame"] = true;
    return v;
  };
  return out;
};

for (const [name, classes] of Object.entries(WRAPPED)) {
  const base = impls[name];
  if (!base) continue;
  impls[name] = (ctx, b, ref) => {
    const out = base(ctx, b, ref);
    ctx.internalBinding("webpod_acf");
    for (const c of classes) if (typeof out?.[c] === "function") out[c] = ctx.acf.wrapClass(out[c]);
    return out;
  };
}
