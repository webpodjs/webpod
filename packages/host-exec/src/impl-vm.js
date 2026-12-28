// vm contexts (I4, after R2's prototype) without a new realm: a Worker has no second realm (no iframe, no
// ShadowRealm), so a context is its sandbox behind Proxies, and its code runs inside `with`. Not an isolation
// boundary: the ECMAScript built-ins are this realm's (`[] instanceof vm.runInNewContext("Array")` is true, a change
// to Array.prototype in a context is seen outside), and a sloppy function of the context's scripts called without a
// receiver gets this realm's global, not the context's (one made by the context's Function gets the context's).
// vm.SourceTextModule and vm.SyntheticModule are impl-esm.js's (module_wrap), in these scopes too. Not done
// (unsupported: the fallback): microtaskMode 'afterEvaluate', timeout (no watchdog can stop the script). A name nothing
// defines reads as undefined (no ReferenceError), a strict script's assignment to one goes to the sandbox, and a
// top-level var can be deleted.
//
// The context's globalThis (`this` of its scripts, vm.runInContext("this")) is a Proxy of the sandbox: its properties
// (its prototype chain too, as V8's interceptors), then the built-ins; writes and definitions go to the sandbox.
// Code runs in three `with` scopes, innermost first: lex (the context's let, const and class bindings), global, and
// free (every other name, so that none reaches this realm's global: it reads as undefined, as typeof must not
// throw, and a sloppy assignment to it goes to the sandbox). A function found in global is called with the global as
// `this` (with's base object), as a sloppy global function is in V8. __wp_* (ours: __wp_import, the runner's names)
// are in none of them: they resolve to this realm's.
// A script's top-level declarations become the context's, as on V8's contextified global: var and function
// declarations are the sandbox's properties (functions hoisted, in order, to the start), let, const and class
// declarations the context's lexical bindings (kept from one script to the next, a TDZ until initialized,
// redeclaring one is a SyntaxError).
// The name eval in a context is the context's eval, an indirect eval in the context (`(0, eval)("this")` is its global;
// jsdom's window.eval is vm.runInContext("eval")). A direct eval must call this realm's own: the runner's, and each
// `eval(...)` of the context's sources, rewritten to `(__wp_vm_arm(), eval(...))`, arm the lookup that follows.
import { impls } from "./impls.js";

const baseContextify = impls.contextify;
impls.contextify = (ctx, b, ref) => {
  const base = baseContextify(ctx, b, ref);
  const RealmFunction = BuiltinFunction;
  const realmEval = globalThis.eval;
  const kContext = ctx.privateSymbols.contextify_context_private_symbol;
  const acorn = () => ctx.requireBuiltin("internal/deps/acorn/acorn/dist/acorn");
  const walk = () => ctx.requireBuiltin("internal/deps/acorn/acorn-walk/dist/walk");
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
  const isOurs = (k) => typeof k === "string" && k.startsWith("__wp_");
  let armed = false;
  const arm = () => { armed = true; };

  // Sloppy (`with`), made by the realm's Function; called with the context's global as `this`.
  const SCOPES = ["__wp_vm_free", "__wp_vm_global", "__wp_vm_lex", "__wp_vm_arm"];
  const runner = new RealmFunction(...SCOPES, "__wp_vm_code", "with (__wp_vm_free) with (__wp_vm_global) with (__wp_vm_lex) return (__wp_vm_arm(), eval(__wp_vm_code));");

  class VmContext {
    constructor(sandbox, name) {
      if (!builtins) takeBuiltins();
      this.sandbox = sandbox;
      this.name = name;
      this.lex = new Map();
      const s = sandbox, lex = this.lex, self = this;
      const get = (k) => {
        if (k === "eval") { const v = k in s ? Reflect.get(s, k, s) : realmEval; return v === realmEval ? self.eval : v; }
        // A property whose value is the sandbox reads as the global (contextify's PropertyGetterCallback).
        if (k in s) { const v = Reflect.get(s, k, s); return v === s ? self.global : v; }
        if (k === "globalThis") return self.global;
        if (k === "Function") return self.Function;
        return builtins.get(k);
      };
      // The sandbox's own property k as the global's. A Proxy may report a non-configurable property only when its
      // target has it: such a property is copied to the target (jest's sharedEnv, jsdom's [LegacyUnforgeable] ones).
      const own = (t, k) => {
        const d = Reflect.getOwnPropertyDescriptor(s, k);
        if (d && "value" in d && d.value === s) d.value = self.global;
        if (d && !d.configurable) Reflect.defineProperty(t, k, d);
        return d;
      };
      this.global = new Proxy({}, {
        has: (t, k) => (k === "eval" ? !armed : k in s || builtins.has(k)),
        get: (t, k) => (k === Symbol.unscopables ? undefined : get(k)),
        set: (t, k, v) => Reflect.set(s, k, v, s),
        defineProperty: (t, k, d) => Reflect.defineProperty(s, k, d) && (own(t, k), true),
        deleteProperty: (t, k) => Reflect.deleteProperty(s, k),
        ownKeys: () => { const keys = Reflect.ownKeys(s); const seen = new Set(keys); return [...keys, ...[...builtins.keys()].filter((k) => !seen.has(k))]; },
        getOwnPropertyDescriptor: (t, k) => own(t, k) ?? (builtins.has(k) ? { value: get(k), writable: k !== "undefined" && k !== "NaN" && k !== "Infinity", enumerable: false, configurable: true } : undefined),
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
      this.free = new Proxy({}, {
        has: (t, k) => typeof k === "string" && !isOurs(k),
        get: (t, k) => {
          if (k !== "eval") return undefined;
          if (!armed) return self.eval;
          armed = false;
          return realmEval;
        },
        set: (t, k, v) => Reflect.set(s, k, v, s),
      });
      this.scopes = [this.free, this.global, this.lexScope, arm];
      this.eval = { eval(code) { return typeof code === "string" ? self.run(code) : code; } }.eval;
      // The context's Function: code made at run time (new Function, Function(...)) sees the context, and a sloppy
      // one called without a receiver gets its global, as a Function of the context's own realm would
      // (Function("return this")() is how lodash, core-js and regenerator-runtime find the global). The realm's
      // Function itself (instanceof, Function.prototype, a function's .constructor) is unchanged.
      this.Function = new Proxy(RealmFunction, { apply: (t, r, args) => self.makeFunction(args), construct: (t, args) => self.makeFunction(args) });
      Object.defineProperty(sandbox, kContext, { value: this, configurable: true });
    }
    makeFunction(args) {
      const params = args.slice(0, -1).map(String), body = args.length ? String(args[args.length - 1]) : "";
      // Its syntax errors as Function's.
      new RealmFunction(...params, body);
      // AsyncLocalStorage across await (impl-acf.js): the body rewritten, or as it is where that would not compile.
      const make = (code) => {
        if (DIRECT_EVAL.test(code)) { try { code = directEvals(code, parse(code, { allowReturnOutsideFunction: true })); } catch {} }
        return new RealmFunction(...SCOPES, "with (__wp_vm_free) with (__wp_vm_global) with (__wp_vm_lex) return function anonymous(" + params.join(",") + "\n) {\n" + code + "\n}");
      };
      const fn = (ctx.acf ? ctx.acf.compile(body, undefined, make) : make(body))(...this.scopes);
      if (STRICT.test(body)) return fn;
      const global = this.global;
      return new Proxy(fn, { apply: (t, r, a) => Reflect.apply(t, r === undefined || r === globalThis ? global : r, a) });
    }
    run(code, hoisted) {
      const t = hoisted ?? declarations(code);
      for (const [k] of t.lex) if (this.lex.has(k) || t.vars.includes(k)) throw new SyntaxError("Identifier '" + k + "' has already been declared");
      for (const k of t.vars) if (this.lex.has(k)) throw new SyntaxError("Identifier '" + k + "' has already been declared");
      for (const [k, kind] of t.lex) this.lex.set(k, { kind, init: false, value: undefined });
      for (const k of t.vars) if (!(k in this.sandbox)) this.sandbox[k] = undefined;
      return Reflect.apply(runner, this.global, [...this.scopes, t.code]);
    }
  }
  // A function body's directive prologue says "use strict" (after comments).
  const STRICT = /^\s*(?:(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)\s*)*(["'])use strict\1/;
  // vm's timeout: a host process cannot stop a running script (no watchdog thread), so a script that does not end would
  // hang it: such a call falls back to the guest instead.
  const timed = (timeout) => typeof timeout === "number" && timeout > 0;
  const noTimeout = () => ctx.unsupported("vm's timeout option (a host process cannot stop a running script)");
  const contextOf = (o) => { const c = o?.[kContext]; return c instanceof VmContext ? c : undefined; };

  const parse = (code, options) => acorn().parse(code, { ecmaVersion: "latest", sourceType: "script", allowHashBang: true, ...options });
  // Edits that do not overlap (an insertion at the start of a replaced range goes before it), in one pass.
  const apply = (code, edits) => {
    edits.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
    const parts = [];
    let at = 0;
    for (const [s, e, t] of edits) { parts.push(code.slice(at, s), t); at = e; }
    parts.push(code.slice(at));
    return parts.join("");
  };
  // Direct evals: eval(...) -> (__wp_vm_arm(), eval(...)). Sources that do not say eval( are not parsed.
  const DIRECT_EVAL = /\beval\s*\(/;
  const directEvals = (code, ast, out) => {
    const edits = [];
    walk().simple(ast, { CallExpression: (n) => { if (n.callee.type === "Identifier" && n.callee.name === "eval" && !n.optional) edits.push([n.start, n.start, "(__wp_vm_arm(), "], [n.end, n.end, ")"]); } });
    if (!edits.length) return code;
    code = apply(code, edits);
    out?.push(...edits);
    return code;
  };
  // map (code instrumented for coverage), then edits made on what map's code is: what runs -> the source.
  const after = (code, edits, map) => { if (!map || !edits?.length) return map; const inner = coverage.positionMap(code, edits); return (l, c) => map(...inner(l, c)); };

  // The names a script declares at its top level, and its source with those declarations turned into assignments.
  // var a = 1, b  ->  var __wp_vm_t = (a = 1)   (a var statement: its completion value stays empty)
  // function f() {}  ->  moved, as var __wp_vm_t = (f = function f() {}), after the directive prologue
  // let x = 1 / const y = 2 / class C {}  ->  the same assignments, to the context's lexical bindings
  // Sources without such a declaration are not parsed, as jest's module wrapper (one expression).
  const JEST_WRAPPER = /^\(\{"[^"\\]*":function\(/;
  const JEST_WRAPPER_END = /\}\}\);?\s*(?:\/\/# sourceURL=[^\n]*)?\s*$/;
  const DECL = /\b(?:var|function|let|const|class)\b/;
  const declarations = (code) => {
    const none = { code, vars: [], lex: [] };
    const evals = DIRECT_EVAL.test(code);
    const decls = DECL.test(code) && !(JEST_WRAPPER.test(code) && JEST_WRAPPER_END.test(code));
    if (!evals && !decls) return none;
    let ast;
    try {
      ast = parse(code);
      if (evals) { code = directEvals(code, ast); none.code = code; if (decls) ast = parse(code); }
    } catch { return none; }
    if (!decls) return none;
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
    const visit = (n) => {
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
          return visit(n.body);
        case "ForInStatement": case "ForOfStatement":
          if (n.left.type === "VariableDeclaration" && n.left.kind === "var") {
            names(n.left.declarations[0].id, []).forEach((k) => vars.add(k));
            edits.push([n.left.start, n.left.end, text(n.left.declarations[0].id)]);
          }
          return visit(n.body);
        case "BlockStatement": case "StaticBlock": return n.body.forEach(visit);
        case "IfStatement": visit(n.consequent); return visit(n.alternate);
        case "WhileStatement": case "DoWhileStatement": case "LabeledStatement": case "WithStatement": return visit(n.body);
        case "TryStatement": visit(n.block); visit(n.handler?.body); return visit(n.finalizer);
        case "SwitchStatement": return n.cases.forEach((c) => c.consequent.forEach(visit));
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
      } else visit(n);
    }
    if (!edits.length) return none;
    // After the directive prologue ("use strict" keeps applying) and a hashbang.
    let prologue = code.startsWith("#!") ? code.indexOf("\n") + 1 || code.length : 0;
    for (const n of ast.body) { if (n.type === "ExpressionStatement" && n.directive !== undefined) prologue = Math.max(prologue, n.end); else break; }
    if (hoist.length) edits.push([prologue, prologue, hoist.join(" ")]);
    // As GlobalDeclarationInstantiation: the functions' properties first, then the vars'.
    return { code: apply(code, edits), vars: [...new Set([...fns, ...vars])], lex };
  };

  class ContextifyScript extends base.ContextifyScript {
    runInContext(contextified, timeout, ...rest) {
      if (timed(timeout)) throw noTimeout();
      if (contextified == null) return super.runInContext(contextified, timeout, ...rest);
      const c = contextOf(contextified);
      if (!c) throw new TypeError("not a vm context");
      // Rewritten once per Script, run in any number of contexts.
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
    // In a parsing context, or with context extensions (more `with` scopes, the last innermost).
    compileFunction: (code, filename, lineOffset, columnOffset, cachedData, produceCachedData, parsingContext, contextExtensions, params, hostDefinedOptionId) => {
      const c = parsingContext == null ? undefined : contextOf(parsingContext);
      const ext = contextExtensions ?? [];
      if (!c && !ext.length) return base.compileFunction(code, filename, lineOffset, columnOffset, cachedData, produceCachedData, parsingContext, contextExtensions, params, hostDefinedOptionId);
      const names = [...(c ? SCOPES : []), ...ext.map((_, i) => "__wp_vm_x" + i)];
      const scopes = names.filter((n) => n !== "__wp_vm_arm").map((n) => "with (" + n + ") ").join("");
      // While precise coverage is on, instrumented as the base compileFunction's body (src/coverage.js); the await
      // rewrite after, on the instrumented body, then the direct evals': map, what runs -> the source.
      const cov = ctx.covered(code, "function", filename, ctx.internalBinding("webpod_esm").scriptImports(hostDefinedOptionId, filename));
      const acfEdits = cov.map ? [] : undefined;
      // The body from the first line on, as the base compileFunction's (its line numbers are the source's).
      const head = "(function (" + names.join(", ") + ") { " + scopes + "return function (" + (params ?? []).join(", ") + ") { ";
      const make = (body) => {
        let map = after(cov.code, acfEdits, cov.map);
        if (c && DIRECT_EVAL.test(body)) {
          try {
            const edits = [], before = body;
            body = directEvals(body, parse(body, { allowReturnOutsideFunction: true }), edits);
            map = after(before, edits, map);
          } catch {}
        }
        return evaluateAs(head + body + "\n}; })", filename, head.length, map);
      };
      const made = ctx.acf ? ctx.acf.compile(cov.code, { filename, ...(acfEdits ? { edits: acfEdits } : {}) }, make) : make(cov.code);
      const fn = made(...(c ? c.scopes : []), ...ext);
      // (As the base compileFunction: node's vm registers importModuleDynamically under it.)
      if (hostDefinedOptionId !== undefined) Object.defineProperty(fn, ctx.privateSymbols.host_defined_option_symbol, { value: hostDefinedOptionId });
      return { function: fn, sourceMapURL: undefined, cachedDataRejected: false };
    },
  };
};
