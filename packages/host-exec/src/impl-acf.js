// I3: AsyncLocalStorage across await, after R2's prototype (docs: packages/host-exec/README.md "AsyncLocalStorage").
// Node 24's model on node 22's lib: --experimental-async-context-frame is on, so AsyncLocalStorage keeps its stores
// in an AsyncContextFrame that timers, nextTick, queueMicrotask and AsyncResource take and restore themselves. What
// V8 does in node (the continuation-preserved embedder data, carried into every promise reaction) is done here:
//   internalBinding('async_context_frame'): the frame is a variable, and Promise.prototype.then binds its callbacks to
//     the frame then() was called in (acf-frame.js);
//   an async function resumed from an await does not call then(): sources are rewritten (acf-rewrite.js), CommonJS
//     (contextify's compileFunctionForCJSLoader), ES modules (webpod_esm), scripts and vm code, and node's own lib
//     (at build time); __wp_acf is what the rewritten code calls;
//   a binding's request or handle (FSReqCallback, TCP, GetAddrInfoReqWrap, ...) runs its callbacks (oncomplete,
//     onread, ...) in the frame it was made in, as an AsyncWrap's MakeCallback; a callback from the host starts in
//     the root frame (Loop.callback).
// WEBPOD_ACF=0 turns all of it off (node's own AsyncLocalStorage on async_hooks, which does not follow awaits here).
// Rewritten sources are cached (path, size, a hash of the text) under $WEBPOD_ACF_CACHE/v<ACF_VERSION>, default
// /workspace/.webpod/cache/acf/v5: a process that loads the same files skips the parse. A process's first write there
// removes the other versions' directories (and the files of before they had them).
import { impls } from "./impls.js";
import { ACF_HINT, ACF_VERSION, acfEdits, applyEdits } from "./acf-rewrite.js";
import "./acf-frame.js";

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
  // the bound one, which StreamBase calls (impl-net.js).
  const bound = new WeakMap();
  const wrapClass = (C) => new Proxy(C, {
    construct(t, args, nt) {
      const o = Reflect.construct(t, args, nt), f = current();
      if (!on()) return o;
      const mine = {};
      bound.set(o, mine);
      for (const k of CALLBACKS) {
        if (k in o) continue;
        let v;
        Object.defineProperty(o, k, { get: k === "onread" ? () => v : () => mine[k], set: (fn) => { v = fn; mine[k] = bind(fn, f); }, configurable: true, enumerable: false });
      }
      return o;
    },
  });
  const callback = (o, k) => bound.get(o)?.[k] ?? o[k];

  // The rewrite, cached. The cache: a directory per version of the rewrite, in it one file per source, named by its key.
  let acorn, cacheRoot, cacheDir, cacheOk;
  const parse = (code, module) => (acorn ??= ctx.requireBuiltin("internal/deps/acorn/acorn/dist/acorn")).parse(code, { ecmaVersion: "latest", sourceType: module ? "module" : "script", allowHashBang: true, allowReturnOutsideFunction: !module, allowAwaitOutsideFunction: module });
  const hash = (s) => { let h1 = 0x811c9dc5, h2 = 0x01000193; for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 16777619); h2 = Math.imul(h2 ^ c, 2246822519); } return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0"); };
  const CACHE_MIN = 8192;
  const vfs = () => ctx.host.vfs;
  const cacheRead = (key) => {
    if (cacheOk === false) return undefined;
    cacheRoot ??= (ctx.host.env?.WEBPOD_ACF_CACHE || "/workspace/.webpod/cache/acf").replace(/\/+$/, "");
    cacheDir ??= cacheRoot + "/v" + ACF_VERSION;
    try { const fd = vfs().open(cacheDir + "/" + key, 0, 0); try { return new TextDecoder().decode(vfs().readAll(fd)); } finally { vfs().close(fd); } } catch { return undefined; }
  };
  const cacheWrite = (key, text) => {
    if (cacheOk === false) return;
    try {
      if (!cacheOk) { let p = ""; for (const c of cacheDir.split("/").filter(Boolean)) { p += "/" + c; try { vfs().mkdir(p, 0o755); } catch {} } cacheOk = true; prune(); }
      const tmp = cacheDir + "/." + key + "." + (ctx.host.pid ?? 0);
      const fd = vfs().open(tmp, 0o1101, 0o644);
      try { const b = new TextEncoder().encode(text); vfs().write(fd, b, 0, b.length, 0); } finally { vfs().close(fd); }
      vfs().rename(tmp, cacheDir + "/" + key);
    } catch (e) { cacheOk = false; ctx.trace("acf-cache", String(e?.message ?? e)); }
  };
  // Other versions' directories (v4, ...) and the files of before them (v4s-..., .v4m-....<pid>): only names of ours,
  // whatever else $WEBPOD_ACF_CACHE holds stays.
  const OLD = /^(?:v\d+|\.?v\d+[ms]-\d+-[0-9a-f]{16}(?:\.\d+)?)$/;
  const removeTree = (p) => {
    let entries;
    try { entries = vfs().readdir(p); } catch { return; }
    for (const [n, t] of entries) { if (t === "dir") removeTree(p + "/" + n); else try { vfs().unlink(p + "/" + n); } catch {} }
    try { vfs().rmdir(p); } catch {}
  };
  const prune = () => {
    let entries;
    try { entries = vfs().readdir(cacheRoot); } catch { return; }
    for (const [n, t] of entries) {
      if (n === "v" + ACF_VERSION || !OLD.test(n)) continue;
      if (t === "dir") removeTree(cacheRoot + "/" + n); else try { vfs().unlink(cacheRoot + "/" + n); } catch {}
    }
  };
  const stats = (ctx.host.acfStats = { parsed: 0, cached: 0, bytes: 0, ms: 0 });
  const now = () => globalThis.performance.now();
  /** src rewritten (unchanged when nothing needs it, or it does not parse). extra(ast): more edits on the same AST. */
  const rewrite = (src, { module = false, filename, extra } = {}) => {
    if (!on() || !ACF_HINT.test(src)) return extra ? withExtra(src, module, extra) : src;
    const key = filename && src.length >= CACHE_MIN && !extra ? (module ? "m" : "s") + "-" + src.length + "-" + hash(filename + "\0" + src) : undefined;
    if (key) { const hit = cacheRead(key); if (hit !== undefined) { stats.cached++; return hit; } }
    const t0 = now();
    let ast;
    try { ast = parse(src, module); } catch { return src; }
    const edits = acfEdits(src, ast, (c) => parse(c, false));
    if (extra) edits.push(...extra(ast));
    const out = edits.length ? applyEdits(src, edits) : src;
    stats.parsed++; stats.bytes += src.length; stats.ms += now() - t0;
    if (key) cacheWrite(key, out);
    return out;
  };
  const withExtra = (src, module, extra) => { let ast; try { ast = parse(src, module); } catch { return src; } const e = extra(ast); return e.length ? applyEdits(src, e) : src; };
  /** The acf edits for a module whose AST another rewrite has (webpod_esm). */
  const edits = (src, ast, options) => (on() && ACF_HINT.test(src) ? acfEdits(src, ast, (c) => parse(c, false), options) : []);
  ctx.acf = { get enabled() { return on(); }, current, set, bind, rewrite, edits, wrapClass, callback };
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
