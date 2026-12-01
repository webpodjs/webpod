// vm contexts (I4, after R2's prototype) without a new realm: a Worker has no second realm (no iframe, no
// ShadowRealm), so a context is its sandbox behind Proxies, and its code runs inside `with`. Not an isolation
// boundary: the ECMAScript built-ins are this realm's (`[] instanceof vm.runInNewContext("Array")` is true, a change
// to Array.prototype in a context is seen outside), and a sloppy function called without a receiver gets this
// realm's global, not the context's. Not done: vm.SourceTextModule, microtaskMode 'afterEvaluate' (unsupported:
// the fallback), timeout (the script runs to its end), a ReferenceError for a name nothing defines (undefined).
// The context's globalThis (`this` of its scripts, vm.runInContext("this")) is a Proxy of the sandbox: its properties
// (its prototype chain too, as V8's interceptors), then the built-ins; writes and definitions go to the sandbox.
// A script's top-level declarations become the context's, as on V8's contextified global: var and function
// declarations are the sandbox's properties (functions hoisted, in order, to the start), let, const and class
// declarations the context's lexical bindings (kept from one script to the next, a TDZ until initialized,
// redeclaring one is a SyntaxError).
import { impls } from "./impls.js";

const baseContextify = impls.contextify;
impls.contextify = (ctx, b, ref) => {
  const base = baseContextify(ctx, b, ref);
  const RealmFunction = BuiltinFunction;
  const kContext = ctx.privateSymbols.contextify_context_private_symbol;
  const acorn = () => ctx.requireBuiltin("internal/deps/acorn/acorn/dist/acorn");
  // A new V8 context's own global properties, in V8's order (ECMA-262's, console, WebAssembly). console is V8's, whose
  // calls go to the inspector only: methods that do nothing.
  const BUILTINS = ["Object", "Function", "Array", "Number", "parseFloat", "parseInt", "Infinity", "NaN", "undefined", "Boolean", "String", "Symbol", "Date", "Promise", "RegExp", "Error", "AggregateError", "EvalError", "RangeError",
    "ReferenceError", "SyntaxError", "TypeError", "URIError", "globalThis", "JSON", "Math", "Intl", "ArrayBuffer", "Atomics", "Uint8Array", "Int8Array", "Uint16Array", "Int16Array", "Uint32Array", "Int32Array", "Float32Array",
    "Float64Array", "Uint8ClampedArray", "BigUint64Array", "BigInt64Array", "DataView", "Map", "BigInt", "Set", "WeakMap", "WeakSet", "Proxy", "Reflect", "FinalizationRegistry", "WeakRef", "decodeURI", "decodeURIComponent",
    "encodeURI", "encodeURIComponent", "escape", "unescape", "eval", "isFinite", "isNaN", "console", "Iterator", "SharedArrayBuffer", "WebAssembly"];
  const CONSOLE = ["debug", "error", "info", "log", "warn", "dir", "dirxml", "table", "trace", "group", "groupCollapsed", "groupEnd", "clear", "count", "countReset", "assert", "profile", "profileEnd", "time", "timeLog", "timeEnd", "timeStamp", "context", "createTask"];
  let builtins;
  // Taken at the first context, after the bootstrap (webpod_esm's Function is the global one by then).
  const takeBuiltins = () => {
    const console = Object.fromEntries(CONSOLE.map((n) => [n, { [n]() {} }[n]]));
    builtins = new Map(BUILTINS.filter((n) => n in globalThis).map((n) => [n, n === "console" ? console : globalThis[n]]));
  };
  const isOurs = (k) => k === "eval" || (typeof k === "string" && k.startsWith("__wp_"));

  // Code runs in three \`with\` scopes, innermost first: lex (the context's let, const and class bindings), global, and
  // free (every other name, so that none reaches this realm's global). A function found in global is called with the
  // global as \`this\` (with's base object), as a sloppy one is in V8. eval is not in global's \`in\` and __wp_* (ours:
  // __wp_import, the runner's names) are in none, so they resolve to this realm's: a direct eval stays direct.
  const runner = new RealmFunction("__wp_vm_free", "__wp_vm_global", "__wp_vm_lex", "__wp_vm_code", "with (__wp_vm_free) with (__wp_vm_global) with (__wp_vm_lex) return eval(__wp_vm_code);");

  class VmContext {
    constructor(sandbox, name) {
      if (!builtins) takeBuiltins();
      this.sandbox = sandbox;
      this.name = name;
      this.lex = new Map();
      const s = sandbox, lex = this.lex, self = this;
      const get = (k) => {
        if (k in s) return Reflect.get(s, k, s);
        if (k === "globalThis") return self.global;
        if (k === "eval") return self.eval;
        return builtins.get(k);
      };
      this.global = new Proxy({}, {
        has: (t, k) => k in s || (builtins.has(k) && k !== "eval"),
        get: (t, k) => (k === Symbol.unscopables ? undefined : get(k)),
        set: (t, k, v) => Reflect.set(s, k, v, s),
        defineProperty: (t, k, d) => Reflect.defineProperty(s, k, d),
        deleteProperty: (t, k) => Reflect.deleteProperty(s, k),
        ownKeys: () => { const own = Reflect.ownKeys(s); const seen = new Set(own); return [...own, ...[...builtins.keys()].filter((k) => !seen.has(k))]; },
        getOwnPropertyDescriptor: (t, k) => {
          const d = Reflect.getOwnPropertyDescriptor(s, k) ?? (builtins.has(k) ? { value: get(k), writable: k !== "undefined" && k !== "NaN" && k !== "Infinity", enumerable: false } : undefined);
          if (d) d.configurable = true;
          return d;
        },
        getPrototypeOf: () => Reflect.getPrototypeOf(s),
        setPrototypeOf: (t, p) => Reflect.setPrototypeOf(s, p),
        preventExtensions: () => false,
      });
      this.lexScope = new Proxy({}, {
        has: (t, k) => lex.has(k),
        get: (t, k) => {
          const e = lex.get(k);
          if (!e) return undefined;
          if (!e.init) throw new ReferenceError("Cannot access '" + String(k) + "' before initialization");
          return e.value;
        },
        set: (t, k, v) => {
          const e = lex.get(k);
          if (e.init && e.kind === "const") throw new TypeError("Assignment to constant variable.");
          e.value = v; e.init = true;
          return true;
        },
      });
      // A name nothing defines: reads as undefined (not a ReferenceError: typeof must not throw), assigned to the sandbox.
      this.free = new Proxy({}, {
        has: (t, k) => typeof k === "string" && !isOurs(k),
        get: () => undefined,
        set: (t, k, v) => Reflect.set(s, k, v, s),
      });
      // eval as the context's global property (window.eval(code), globalThis.eval): an indirect eval in the context.
      this.eval = { eval(code) { return typeof code === "string" ? self.run(code) : code; } }.eval;
      Object.defineProperty(sandbox, kContext, { value: this, configurable: true });
    }
    run(code, hoisted) {
      const t = hoisted ?? declarations(code);
      for (const [k] of t.lex) if (this.lex.has(k) || t.vars.includes(k)) throw new SyntaxError("Identifier '" + k + "' has already been declared");
      for (const k of t.vars) if (this.lex.has(k)) throw new SyntaxError("Identifier '" + k + "' has already been declared");
      for (const [k, kind] of t.lex) this.lex.set(k, { kind, init: false, value: undefined });
      for (const k of t.vars) if (!(k in this.sandbox)) this.sandbox[k] = undefined;
      return Reflect.apply(runner, this.global, [this.free, this.global, this.lexScope, t.code]);
    }
  }
  const contextOf = (o) => { const c = o?.[kContext]; return c instanceof VmContext ? c : undefined; };

  // The names a script declares at its top level, and its source with those declarations turned into assignments.
  // var a = 1, b  ->  var __wp_vm_t = (a = 1)   (a var statement: its completion value stays empty)
  // function f() {}  ->  moved, as var __wp_vm_t = (f = function f() {}), after the directive prologue
  // let x = 1 / const y = 2 / class C {}  ->  the same assignments, to the context's lexical bindings
  // Sources without such a declaration are not parsed, as jest's module wrapper (one expression).
  const JEST_WRAPPER = /^\(\{"[^"\\]*":function\(/;
  const DECL = /\b(?:var|function|let|const|class)\b/;
  const declarations = (code) => {
    const none = { code, vars: [], lex: [] };
    if (!DECL.test(code) || (JEST_WRAPPER.test(code) && /\}\}\);?\s*(?:\/\/# sourceURL=[^\n]*)?\s*$/.test(code))) return none;
    let ast;
    try { ast = acorn().parse(code, { ecmaVersion: "latest", sourceType: "script", allowHashBang: true }); } catch { return none; }
    const fns = [], vars = new Set(), lex = [], edits = [], hoist = [];
    const text = (n) => code.slice(n.start, n.end);
    const names = (p, out) => {
      if (!p) return out;
      if (p.type === "Identifier") out.push(p.name);
      else if (p.type === "ObjectPattern") for (const q of p.properties) names(q.type === "RestElement" ? q.argument : q.value, out);
      else if (p.type === "ArrayPattern") for (const q of p.elements) names(q, out);
      else if (p.type === "RestElement") names(p.argument, out);
      else if (p.type === "AssignmentPattern") names(p.left, out);
      return out;
    };
    const assignments = (d, all) => d.declarations.filter((x) => x.init || all).map((x) => text(x.id) + " = " + (x.init ? text(x.init) : "undefined")).join(", ");
    const statement = (d, all) => { const a = assignments(d, all); return a ? "var __wp_vm_t = (" + a + ");" : ";"; };
    // var declarations anywhere outside functions: in blocks, loops, try, switch, labels.
    const walk = (n) => {
      if (!n || typeof n.type !== "string") return;
      switch (n.type) {
        case "VariableDeclaration":
          if (n.kind !== "var") return;
          for (const x of n.declarations) names(x.id, []).forEach((k) => vars.add(k));
          edits.push([n.start, n.end, statement(n, false)]);
          return;
        case "ForStatement":
          if (n.init?.type === "VariableDeclaration" && n.init.kind === "var") {
            for (const x of n.init.declarations) names(x.id, []).forEach((k) => vars.add(k));
            const a = assignments(n.init, false);
            edits.push([n.init.start, n.init.end, a ? "(" + a + ")" : ""]);
          }
          return walk(n.body);
        case "ForInStatement": case "ForOfStatement":
          if (n.left.type === "VariableDeclaration" && n.left.kind === "var") {
            names(n.left.declarations[0].id, []).forEach((k) => vars.add(k));
            edits.push([n.left.start, n.left.end, text(n.left.declarations[0].id)]);
          }
          return walk(n.body);
        case "BlockStatement": case "StaticBlock": return n.body.forEach(walk);
        case "IfStatement": walk(n.consequent); return walk(n.alternate);
        case "WhileStatement": case "DoWhileStatement": case "LabeledStatement": case "WithStatement": return walk(n.body);
        case "TryStatement": walk(n.block); walk(n.handler?.body); return walk(n.finalizer);
        case "SwitchStatement": return n.cases.forEach((c) => c.consequent.forEach(walk));
      }
    };
    for (const n of ast.body) {
      if (n.type === "FunctionDeclaration") {
        fns.push(n.id.name);
        hoist.push("var __wp_vm_t = (" + n.id.name + " = " + text(n) + ");");
        edits.push([n.start, n.end, ""]);
      } else if (n.type === "ClassDeclaration") {
        lex.push([n.id.name, "let"]);
        edits.push([n.start, n.end, "var __wp_vm_t = (" + n.id.name + " = " + text(n) + ");"]);
      } else if (n.type === "VariableDeclaration" && n.kind !== "var") {
        for (const x of n.declarations) for (const k of names(x.id, [])) lex.push([k, n.kind]);
        edits.push([n.start, n.end, statement(n, true)]);
      } else walk(n);
    }
    if (!edits.length) return none;
    // After the directive prologue ("use strict" keeps applying) and a hashbang.
    let prologue = code.startsWith("#!") ? code.indexOf("\n") + 1 || code.length : 0;
    for (const n of ast.body) { if (n.type === "ExpressionStatement" && n.directive !== undefined) prologue = Math.max(prologue, n.end); else break; }
    if (hoist.length) edits.push([prologue, prologue, hoist.join(" ")]);
    edits.sort((x, y) => y[0] - x[0] || y[1] - x[1]);
    let out = code;
    for (const [s, e, t] of edits) out = out.slice(0, s) + t + out.slice(e);
    // As GlobalDeclarationInstantiation: the functions' properties first, then the vars'.
    return { code: out, vars: [...new Set([...fns, ...vars])], lex };
  };

  const BaseScript = base.ContextifyScript;
  class ContextifyScript extends BaseScript {
    runInContext(contextified, ...rest) {
      if (contextified == null) return super.runInContext(contextified, ...rest);
      const c = contextOf(contextified);
      if (!c) throw new TypeError("not a vm context");
      // Parsed once per Script, run in any number of contexts.
      this.declared ??= declarations(this.code);
      return c.run(this.code, this.declared);
    }
  }

  return {
    ...base,
    ContextifyScript,
    makeContext: (sandbox, name, origin, strings, wasm, microtaskQueue, hostDefinedOptionId) => {
      if (microtaskQueue) throw ctx.unsupported("vm contexts with microtaskMode 'afterEvaluate'");
      const own = sandbox === ctx.perIsolateSymbols.vm_context_no_contextify;
      const c = new VmContext(own ? {} : sandbox, name);
      if (hostDefinedOptionId !== undefined) Object.defineProperty(c.sandbox, ctx.privateSymbols.host_defined_option_symbol, { value: hostDefinedOptionId, configurable: true });
      // vm.constants.DONT_CONTEXTIFY: the context's global itself.
      return own ? c.global : sandbox;
    },
    compileFunction: (code, filename, lineOffset, columnOffset, cachedData, produceCachedData, parsingContext, contextExtensions, params) => {
      const c = parsingContext == null ? undefined : contextOf(parsingContext);
      const ext = contextExtensions ?? [];
      if (!c && !ext.length) return base.compileFunction(code, filename, lineOffset, columnOffset, cachedData, produceCachedData, parsingContext, contextExtensions, params);
      const scopes = [...(c ? [c.free, c.global, c.lexScope] : []), ...ext];
      const names = scopes.map((_, i) => "__wp_vm_s" + i);
      const make = new RealmFunction(...names, names.map((n) => "with (" + n + ") ").join("") + "return function (" + (params ?? []).join(", ") + ") {\n" + code + "\n};\n//# sourceURL=" + filename);
      return { function: make(...scopes), sourceMapURL: undefined, cachedDataRejected: false };
    },
  };
};
