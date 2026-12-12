// V8's stack trace API (https://v8.dev/docs/stack-trace-api) where the realm has not got it. JavaScriptCore and
// SpiderMonkey keep error.stack a string and never call Error.prepareStackTrace, which node's lib (its default
// Error.prepareStackTrace, internal/errors' overrides) and npm packages rely on: depd and callsites read CallSites from
// it, source-map-support rewrites them. Here the engine's stack, captured when the error is made, is parsed into
// CallSites and formatted the first time error.stack is read, as V8 does, by node's PrepareStackTraceCallback
// (Error.prepareStackTrace) once node's bootstrap has set it:
//  - SpiderMonkey: Error.prototype.stack is an accessor, which is wrapped: every error goes through it.
//  - JavaScriptCore: an error gets its stack as an own value when it is made: the error constructors are wrapped, so
//    that what `new` makes (subclasses too) gets a lazy stack. Errors the engine throws (`null.x`) keep its string.
//  - Error.captureStackTrace(obj, fn): the frames up to fn's are left out (fn is found by its name), and
//    Error.stackTraceLimit (10, as V8's) frames are kept.
// Frames' files: blob: URLs (ES modules; on JavaScriptCore the project's CommonJS modules too, evaluateAs) are what
// was loaded from them (stackSources).

/**
 * blob: URL or file name -> { name, column, map } (the name a frame shows, the columns its first line is shifted by;
 * map, of code that is not the file's text (instrumented for coverage, src/coverage.js): (line, column) -> the
 * file's).
 */
export const stackSources = new Map();
const mapOf = (s) => s.map ?? stackSources.get(s.name)?.map;

// The realm's, before node's bootstrap (or a package) replaces the globals.
const realmEval = eval;
const realmImportScripts = typeof importScripts === "function" ? importScripts : null;
const RealmBlob = typeof Blob === "function" ? Blob : null;
const realmObjectURL = typeof URL === "function" && URL.createObjectURL ? [URL.createObjectURL.bind(URL), URL.revokeObjectURL.bind(URL)] : null;
// JavaScriptCore gives code made by eval or Function no location in error stacks (it ignores //# sourceURL); a
// script's frames have its URL. There, the project's own modules are loaded as blob: scripts, which costs about 0.6 ms
// more per module: all of an npm install's would add 0.5 s in Playwright's WebKit. Not the packages' (PACKAGE_FILES): under
// node_modules, the ones host-exec fetches for the workspace's cache (.webpod/cache: substitutes.js CACHE, the compat
// scripts) and wpm's ($HOME/.webpod/pkgs: a tool package's node scripts), whose first one after a fetch Safari's
// synchronous importScripts of a blob: URL in a Worker now and then took about a second over (@rollup/wasm-node's
// dist/native.js, 933 bytes, in a cold pod's vite start).
const PACKAGE_FILES = /\/(?:node_modules|\.webpod\/(?:cache|pkgs))\//;
let scriptsForStacks = !!(realmImportScripts && RealmBlob && realmObjectURL) && !String(realmEval("new Error().stack\n//# sourceURL=webpod:probe")).includes("webpod:probe");
// What finds its own file from its frames gets them there too: the bindings package (its getFileName, a native
// addon's loader: better-sqlite3 before 13.x, its substitute impl-better-sqlite3.js) and the modules that call it.
const framesFor = (expr, name) => name.endsWith("/node_modules/bindings/bindings.js") || (expr.includes("bindings") && /\brequire\(\s*["']bindings["']\s*\)/.test(expr));

/**
 * The value of the expression `expr` evaluated in the global scope as code named `name` (its frames' file), whose
 * first line's columns are shifted by `column` (a wrapper's). Syntax errors throw as eval's.
 */
export function evaluateAs(expr, name, column = 0, map = undefined) {
  if (scriptsForStacks && (!PACKAGE_FILES.test(name) || framesFor(expr, name))) {
    const head = "self.__webpodScript = ";
    const url = realmObjectURL[0](new RealmBlob([head + expr + ";"], { type: "text/javascript" }));
    try {
      realmImportScripts(url);
      stackSources.set(url, { name, column: column + head.length, map });
      const v = self.__webpodScript;
      self.__webpodScript = undefined;
      return v;
    } catch (e) {
      if (e instanceof SyntaxError) throw e;
      // Not allowed (a CSP without blob: scripts): eval from now on.
      scriptsForStacks = false;
    } finally {
      realmObjectURL[1](url);
    }
  }
  if (column || map) stackSources.set(name, { name, column, map });
  return realmEval(expr + "\n//# sourceURL=" + name);
}

const ERRORS = ["Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "EvalError", "URIError", "AggregateError"];
// A frame: [async*]name@location, location url:line:column, [native code] or nothing (JavaScriptCore's code made by
// eval or Function). SpiderMonkey's code made by eval or Function without a sourceURL: "<url> line <n> > eval".
const FRAME = /^(async\*)?([^@]*)@(.*)$/;
const LOCATION = /^(.*):(\d+):(\d+)$/;
const EVAL_IN = /^(.*) line (\d+) > (?:eval|Function)$/;
// JavaScriptCore's names for code that is not in a function.
const TOP_LEVEL = new Set(["global code", "module code", "eval code"]);

/** The frames of an engine's stack string. */
export function parseStack(stack) {
  const frames = [];
  for (const text of String(stack).split("\n")) {
    const m = FRAME.exec(text);
    if (!m) continue;
    const [, async, rawName, where] = m;
    const f = { name: null, file: null, line: null, column: null, native: where === "[native code]", eval: rawName === "eval code", evalOrigin: undefined, toplevel: true, async: !!async };
    // SpiderMonkey names an anonymous function after where it is (outer/<, arrow<, a.b/<.c): V8 gives it no name.
    if (rawName && !TOP_LEVEL.has(rawName) && !rawName.includes("<")) f.name = rawName;
    if (!f.native && where) {
      const l = LOCATION.exec(where);
      let file = l ? l[1] : where;
      if (l) { f.line = Number(l[2]); f.column = Number(l[3]); }
      const e = EVAL_IN.exec(file);
      if (e) {
        f.eval = true;
        f.evalOrigin = "eval at <anonymous> (" + source(e[1]).name + ":" + e[2] + ")";
        file = null;
      }
      if (file) {
        const s = source(file);
        f.file = s.name;
        if (f.line === 1 && s.column) f.column = Math.max(1, f.column - s.column);
        const map = mapOf(s);
        if (map && f.line !== null) [f.line, f.column] = map(f.line, f.column);
      }
    }
    frames.push(f);
  }
  return frames;
}

function source(file) {
  return stackSources.get(file) ?? { name: file, column: 0 };
}

const callSite = new WeakMap();
/** A frame as V8's CallSite (only what the stack string tells: no receiver, no function). */
export class CallSite {
  constructor(frame) { callSite.set(this, frame); }
  getThis() { return undefined; }
  getTypeName() { return null; }
  getFunction() { return undefined; }
  getFunctionName() { return callSite.get(this).name; }
  getMethodName() { return null; }
  getFileName() { const f = callSite.get(this); return f.eval ? undefined : f.file; }
  getLineNumber() { return callSite.get(this).line; }
  getColumnNumber() { return callSite.get(this).column; }
  getEvalOrigin() { return callSite.get(this).evalOrigin; }
  isToplevel() { return callSite.get(this).toplevel; }
  isEval() { return callSite.get(this).eval; }
  isNative() { return false; }
  isConstructor() { return false; }
  isAsync() { return callSite.get(this).async; }
  isPromiseAll() { return false; }
  getPromiseIndex() { return null; }
  getScriptNameOrSourceURL() { return this.getFileName() ?? null; }
  getScriptHash() { return ""; }
  getEnclosingColumnNumber() { return null; }
  getEnclosingLineNumber() { return null; }
  getPosition() { return 0; }
  /** As V8 prints a frame: "fn (file:line:column)", "file:line:column", "async fn (...)". */
  toString() {
    const f = callSite.get(this);
    let where = f.file ? f.file + (f.line !== null ? ":" + f.line + ":" + f.column : "") : "<anonymous>";
    if (f.eval) where = (f.evalOrigin ? f.evalOrigin + ", " : "") + where;
    const fn = f.name;
    return (f.async ? "async " : "") + (fn ? fn + " (" + where + ")" : where);
  }
}

/**
 * V8 makes its own CallSites, but code compiled here is eval code to it (CommonJS: no getFileName, isEval) or a blob:
 * URL (ES modules): the function in Error.prepareStackTrace (node's default, or a package's) gets CallSites that name
 * the file, as node's. Call it once node's bootstrap has set Error.prepareStackTrace (it defines the property anew).
 */
export function nameV8CallSites() {
  const NativeError = globalThis.Error;
  const d = Object.getOwnPropertyDescriptor(NativeError, "prepareStackTrace");
  if (d && !("value" in d)) return;
  const named = (c) => {
    let file, src;
    try {
      file = c.getFileName();
      src = typeof file === "string" && file.startsWith("blob:") ? stackSources.get(file) : c.isEval() ? stackSources.get(c.getScriptNameOrSourceURL()) : stackSources.get(file)?.map ? stackSources.get(file) : undefined;
    } catch {
      return c;
    }
    if (!src) return c;
    const line = c.getLineNumber();
    const column = () => (line === 1 && src.column ? Math.max(1, c.getColumnNumber() - src.column) : c.getColumnNumber());
    const blobName = (s) => (typeof file === "string" && file.startsWith("blob:") ? s.split(file).join(src.name) : s);
    const over = {
      // V8 names an anonymous function of eval code "eval": the CommonJS module wrapper is one here.
      getFunctionName: () => { const n = c.getFunctionName(); return n === "eval" && c.isEval() ? null : n; },
      getFileName: () => src.name,
      getScriptNameOrSourceURL: () => src.name,
      isEval: () => false,
      getEvalOrigin: () => undefined,
      getColumnNumber: column,
      toString: () => blobName(c.toString()),
    };
    // Code instrumented for coverage: its positions are the file's.
    const map = mapOf(src);
    if (map && typeof line === "number") {
      const raw = c.getColumnNumber(), [l, col] = map(line, column());
      over.getLineNumber = () => l;
      over.getColumnNumber = () => col;
      over.toString = () => blobName(c.toString()).replace(new RegExp(":" + line + ":" + raw + "(\\)?)$"), ":" + l + ":" + col + "$1");
    }
    return new Proxy(c, { get: (t, k) => (Object.hasOwn(over, k) ? over[k] : typeof t[k] === "function" ? t[k].bind(t) : t[k]) });
  };
  const wrappers = new WeakMap(), users = new WeakMap();
  const wrap = (f) => {
    if (typeof f !== "function") return f;
    let w = wrappers.get(f);
    if (!w) {
      w = function prepareStackTrace(error, sites) {
        return Reflect.apply(f, this, [error, Array.isArray(sites) ? sites.map(named) : sites]);
      };
      wrappers.set(f, w);
      users.set(w, f);
    }
    return w;
  };
  let user = d?.value;
  // Without one of its own, V8's format, of CallSites with the file's positions, once code is instrumented for coverage.
  Object.defineProperty(NativeError, "prepareStackTrace", {
    enumerable: false, configurable: true,
    get: () => wrap(user ?? (coverage.instrumented ? v8Format : undefined)),
    set: (v) => { user = users.get(v) ?? v; },
  });
}

/** The default formatting (node's defaultPrepareStackTrace), before node's own is there. */
function v8Format(error, trace) {
  let head;
  try { head = Error.prototype.toString.call(error); } catch { head = "<error>"; }
  return trace.length ? head + "\n    at " + trace.join("\n    at ") : head;
}

/**
 * Installs the API on this realm's Error unless the engine has it (V8); returns whether it did. callback(): the
 * function that makes a stack, (globalThis, error, callSites) => value (node's PrepareStackTraceCallback), when there
 * is one; else Error.prepareStackTrace(error, callSites) does, or V8's format.
 */
export function installStackTraces(callback) {
  const NativeError = globalThis.Error;
  const prep = NativeError.prepareStackTrace;
  let v8;
  try {
    NativeError.prepareStackTrace = (e, s) => s;
    v8 = Array.isArray(new NativeError().stack);
  } finally {
    NativeError.prepareStackTrace = prep;
  }
  if (v8) return false;
  const proto = Object.getOwnPropertyDescriptor(NativeError.prototype, "stack");
  const accessor = typeof proto?.get === "function"; // SpiderMonkey
  // The engine's stack of an error it made.
  const rawStack = accessor ? (e) => proto.get.call(e) : (e) => e.stack;
  const formatting = new Set();
  const stackOf = (error, frames) => {
    // Read again while it is being formatted (by its formatter): what the engine has.
    if (formatting.has(error)) return undefined;
    // Another error's, read while one is formatted (in Error.prepareStackTrace): V8's format, as V8 does then.
    const nested = formatting.size > 0;
    formatting.add(error);
    try {
      const sites = frames.map((f) => new CallSite(f));
      if (nested) return v8Format(error, sites);
      const make = callback?.();
      if (make) return make(globalThis, error, sites);
      return typeof NativeError.prepareStackTrace === "function" ? NativeError.prepareStackTrace(error, sites) : v8Format(error, sites);
    } finally {
      formatting.delete(error);
    }
  };
  const settle = (obj, value) => {
    try { Object.defineProperty(obj, "stack", { value, writable: true, enumerable: false, configurable: true }); } catch {}
    return value;
  };
  // A lazy stack on obj, of the frames framesOf() returns: formatted when first read (with the Error.prepareStackTrace
  // of then), as V8 does.
  const lazy = (obj, framesOf) => {
    try {
      Object.defineProperty(obj, "stack", {
        get() { return settle(this, stackOf(this, framesOf())); },
        set(v) { settle(this, v); },
        enumerable: false, configurable: true,
      });
    } catch {}
  };
  const limit = () => {
    const n = NativeError.stackTraceLimit;
    return typeof n === "number" && n >= 0 ? n : 0;
  };
  // V8's default; the engines' (100, 128) cost more and differ from what node's users see.
  NativeError.stackTraceLimit = 10;

  Object.defineProperty(NativeError, "captureStackTrace", {
    writable: true, enumerable: false, configurable: true,
    value: function captureStackTrace(obj, fn) {
      if (obj === null || (typeof obj !== "object" && typeof obj !== "function")) throw new TypeError("Invalid argument");
      const n = limit();
      // The frames up to fn's (node's: a few) do not count: some more, then; this function's own one more. The
      // engine's error holds them; its stack is read when obj's is.
      let holder;
      NativeError.stackTraceLimit = (typeof fn === "function" ? n + 10 : n) + 1;
      try {
        holder = new NativeError();
      } finally {
        NativeError.stackTraceLimit = n;
      }
      const name = typeof fn === "function" ? String(fn.name).replace(/^bound /, "") : "";
      lazy(obj, () => {
        let frames = parseStack(rawStack(holder)).slice(1);
        const i = name ? frames.findIndex((f) => f.name === name) : -1;
        if (i >= 0) frames = frames.slice(i + 1);
        return frames.slice(0, n);
      });
    },
  });

  if (accessor) {
    // Only an error has a stack, as in V8: not Error.prototype (SpiderMonkey's getter says "") nor another object
    // inheriting it.
    const isError = NativeError.isError ?? ((v) => Object.prototype.toString.call(v) === "[object Error]" && !ERRORS.some((n) => globalThis[n]?.prototype === v));
    const getStack = function get() {
      // An error with a stack of its own (settled, set, lazy) has that one: only a call of this getter reaches here
      // then (node's error_serdes reads the prototype chain's getters on the error: test runner children's errors).
      const own = Object.getOwnPropertyDescriptor(this, "stack");
      if (own && own.get !== getStack) return "value" in own ? own.value : own.get?.call(this);
      let raw;
      try { raw = rawStack(this); } catch { return undefined; }
      if (!isError(this)) return undefined;
      if (typeof raw !== "string") return raw;
      return settle(this, stackOf(this, parseStack(raw).slice(0, limit())));
    };
    Object.defineProperty(NativeError.prototype, "stack", {
      enumerable: false, configurable: true,
      get: getStack,
      set(v) { settle(this, v); },
    });
    return true;
  }

  // JavaScriptCore: what `new` (or a call) of an error constructor makes. The traps' frames (a call's, then a native
  // one; `new`'s are not shown, except on iOS 26's Safari: Reflect.construct's native frame above its trap's) are not
  // the error's.
  const trap = (f) => /^__webpodError/.test(f?.name ?? "");
  const own = (frames) => {
    let i = 0;
    if (frames[0]?.native && trap(frames[1])) i++;
    while (i < frames.length && trap(frames[i])) i++;
    while (i > 0 && i < frames.length && frames[i].native) i++;
    return frames.slice(i);
  };
  const made = (e) => {
    const raw = Object.getOwnPropertyDescriptor(e, "stack")?.value;
    const n = limit();
    if (typeof raw === "string") lazy(e, () => own(parseStack(raw)).slice(0, n));
    return e;
  };
  for (const name of ERRORS) {
    const Native = globalThis[name];
    if (typeof Native !== "function") continue;
    const wrapped = new Proxy(Native, {
      // No function between a trap and the constructor: its frame would be the stack's.
      construct: function __webpodErrorNew(target, args, newTarget) {
        const n = limit();
        NativeError.stackTraceLimit = n + 3;
        let e;
        try {
          e = Reflect.construct(target, args, newTarget);
        } finally {
          NativeError.stackTraceLimit = n;
        }
        made(e);
        return e;
      },
      apply: function __webpodErrorCall(target, thisArg, args) {
        const n = limit();
        NativeError.stackTraceLimit = n + 2;
        let e;
        try {
          e = Reflect.apply(target, thisArg, args);
        } finally {
          NativeError.stackTraceLimit = n;
        }
        made(e);
        return e;
      },
    });
    Object.defineProperty(Native.prototype, "constructor", { value: wrapped, writable: true, enumerable: false, configurable: true });
    Object.defineProperty(globalThis, name, { value: wrapped, writable: true, enumerable: false, configurable: true });
  }
  return true;
}

// V8's magic comments (scanner.cc TryToParseMagicComment, V8 12.4): a single-line comment //# or //@, one white
// space, name=, white space, the value up to white space or the line's end, then only white space (else the value is
// empty). The last one of a name wins; an empty value is none.
const MAGIC_WS = /[\t\v\f \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufeff]/;
const LINE_END = /\r\n?|[\n\u2028\u2029]/;
// What may follow the last magic comment without any doubt that it is one: closing punctuation (a module wrapper's
// end, jest's "}});") and comment lines (see magicComment).
const CLOSING = /^[\s})\];,]*$/;
const ENCLOSERS = /["'`]|\*\//;
/** text: a comment's, after its //. The value of the magic comment name it is, "" for an empty one, else null. */
function magicValue(text, name) {
  if ((text[0] !== "#" && text[0] !== "@") || !MAGIC_WS.test(text[1] ?? "") || !text.startsWith(name + "=", 2)) return null;
  let i = 2 + name.length + 1;
  while (i < text.length && MAGIC_WS.test(text[i])) i++;
  let j = i;
  while (j < text.length && !MAGIC_WS.test(text[j])) j++;
  for (let k = j; k < text.length; k++) if (!MAGIC_WS.test(text[k])) return "";
  return text.slice(i, j);
}
/**
 * The value of code's magic comment name ("sourceURL", "sourceMappingURL"), as V8 reads it, or undefined.
 * comments(code): the texts (after the //) of code's single-line comments in order, or null when it does not parse:
 * asked only when the last line that has the name is not one nothing can enclose (a string, a template, a block
 * comment): a comment line followed by nothing but closing punctuation and comment lines, without quotes, backquotes
 * or a comment's end (what compilers and module wrappers make).
 */
export function magicComment(code, name, comments) {
  if (typeof code !== "string") return undefined;
  const at = code.lastIndexOf(name + "=");
  if (at < 0) return undefined;
  let start = at;
  while (start > 0 && !"\n\r\u2028\u2029".includes(code[start - 1])) start--;
  const [line, ...rest] = code.slice(start).split(LINE_END);
  const t = line.trimStart();
  if (t.startsWith("//") && !ENCLOSERS.test(t) && rest.every((l) => CLOSING.test(l) || (l.trimStart().startsWith("//") && !ENCLOSERS.test(l)))) {
    const v = magicValue(t.slice(2), name);
    if (v !== null) return v || undefined;
  }
  const texts = comments(code);
  if (!texts) return undefined;
  let value;
  for (const c of texts) { const v = magicValue(c, name); if (v !== null) value = v; }
  return value || undefined;
}

/** The texts (after the //) of code's single-line comments, in order (acorn's), or null when it does not parse. */
export const lineComments = (ctx, sourceType) => (code) => {
  const out = [];
  try {
    ctx.requireBuiltin("internal/deps/acorn/acorn/dist/acorn").parse(code, {
      ecmaVersion: "latest", sourceType, allowHashBang: true, allowReturnOutsideFunction: sourceType === "script", allowAwaitOutsideFunction: sourceType === "module",
      onComment: (block, text, start) => { if (!block && code.startsWith("//", start)) out.push(text); },
    });
  } catch { return null; }
  return out;
};
/**
 * A module's { sourceURL, sourceMapURL } (V8's, from its magic comments), which node's loaders read from a compile
 * result (compileFunctionForCJSLoader's, a ModuleWrap's) to cache its source map: read only when node would cache it
 * (maybeCacheSourceMap: NODE_V8_COVERAGE or --enable-source-maps; under node_modules with that option's nodeModules
 * only), else {}.
 */
export function moduleSourceMaps(ctx, code, file, sourceType) {
  const support = ctx.requireBuiltin("internal/source_map/source_map_cache").getSourceMapsSupport();
  if (!ctx.process.env?.NODE_V8_COVERAGE && !support.enabled) return {};
  if (!support.nodeModules && typeof file === "string" && file.includes("/node_modules/")) return {};
  const comments = lineComments(ctx, sourceType);
  return { sourceURL: magicComment(code, "sourceURL", comments), sourceMapURL: magicComment(code, "sourceMappingURL", comments) };
}
