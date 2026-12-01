// ESM (design §6). Modules run on the realm's native ESM engine (the browser's, behind the Service
// Worker; vm.SourceTextModule in the spike) through ctx.host.importModule(url, source). Every module
// source is produced here: specifiers resolved by Node's own resolver and rewritten to canonical
// URLs, import() rewritten to __wp_import() so it follows Node's rules, import.meta filled in, and
// builtins / CommonJS / JSON behind generated facades.
//   file:///abs/x.mjs           an ES module, rewritten
//   webpod-builtin:<id>         facade over require('<id>')
//   webpod-cjs:file:///abs/x    facade over require('/abs/x') (CommonJS and JSON)
import { impls } from "./impls.js";
// The realm's own decoder (node's TextDecoder replaces the global during bootstrap).
const td = new TextDecoder();
const IMPORT_CALL = /\bimport\s*\(/;
/** A module's `Function(` / `new Function(`: its callee becomes (__wp_function(<parent>)) (webpod_esm's Function). */
const functionCallee = (n, parent, edits) => {
  if (parent && n.callee.type === "Identifier" && n.callee.name === "Function") edits.push([n.callee.start, n.callee.end, "(__wp_function(" + parent + "))"]);
};

Object.assign(impls, {
  webpod_esm: (ctx) => {
    const req = (id) => ctx.requireBuiltin(id);
    const lazy = (f) => { let v; return () => (v ??= f()); };
    const acorn = lazy(() => req("internal/deps/acorn/acorn/dist/acorn"));
    const walk = lazy(() => req("internal/deps/acorn/acorn-walk/dist/walk"));
    const cjsLexer = lazy(() => req("internal/deps/cjs-module-lexer/lexer"));
    const Module = lazy(() => req("internal/modules/cjs/loader").Module);
    const { fileURLToPath, pathToFileURL } = req("internal/url");
    const vfs = ctx.host.vfs;
    const readText = (path) => { const fd = vfs.open(path, 0, 0); try { return td.decode(vfs.readAll(fd)); } finally { vfs.close(fd); } };
    const moduleUrl = (u) => ctx.host.moduleUrl?.(u) ?? u;
    const toParentURL = (p) => (p === undefined ? undefined : /^[a-z][a-z0-9+.-]*:/i.test(p) ? p : pathToFileURL(p).href);

    // 'module' | 'commonjs' | 'json' | 'wasm' | 'addon', as Node's get_format decides (including
    // syntax detection for .js outside a "type" scope, Node 22.12+).
    const formatOf = (url) => {
      const path = fileURLToPath(url);
      const ext = path.slice(path.lastIndexOf(".") + 1);
      if (path.lastIndexOf(".") <= path.lastIndexOf("/")) return "commonjs";
      if (ext === "mjs") return "module";
      if (ext === "cjs") return "commonjs";
      if (ext === "json") return "json";
      if (ext === "node") return "addon";
      if (ext === "wasm") return "wasm";
      const type = ctx.internalBinding("modules").getPackageType(url);
      if (type === "module") return "module";
      if (type === "commonjs" || ext !== "js") return "commonjs";
      return ctx.internalBinding("contextify").containsModuleSyntax(readText(path), path, url) ? "module" : "commonjs";
    };
    const resolve = (specifier, parentURL) => req("internal/modules/esm/resolve").defaultResolve(specifier, { parentURL }).url;
    // Node's resolution result -> the URL the module engine loads.
    const canonical = (url) => {
      if (url.startsWith("node:")) return "webpod-builtin:" + url.slice(5);
      if (!url.startsWith("file:")) throw ctx.unsupported?.("import of " + url) ?? new Error("unsupported import of " + url);
      const f = formatOf(url);
      if (f === "module") return url;
      if (f === "commonjs" || f === "json") return "webpod-cjs:" + url;
      throw ctx.unsupported?.("import of a " + f + " module (" + url + ")") ?? new Error("unsupported " + f + " module " + url);
    };

    // export { a as "a", ... } from a value, names as strings (any name is valid that way).
    const facade = (expr, names) => {
      const list = [...new Set(names)].filter((n) => n !== "default");
      let s = "const __m = " + expr + ";\nexport default __m;\n";
      if (list.length) {
        s += "const { " + list.map((n, i) => JSON.stringify(n) + ": __e" + i).join(", ") + " } = __m;\n";
        s += "export { " + list.map((n, i) => "__e" + i + " as " + JSON.stringify(n)).join(", ") + " };\n";
      }
      return s;
    };
    // Named exports of a CommonJS module as Node finds them: cjs-module-lexer, reexports followed.
    const cjsNames = (path, seen = new Set()) => {
      if (seen.has(path)) return [];
      seen.add(path);
      if (path.endsWith(".json") || path.endsWith(".node")) return [];
      let r;
      try { r = cjsLexer().parse(readText(path)); } catch { return []; }
      const names = [...r.exports];
      for (const re of r.reexports) {
        try {
          const target = Module()._resolveFilename(re, { id: path, filename: path, paths: Module()._nodeModulePaths(path.slice(0, path.lastIndexOf("/"))) });
          if (target.startsWith("/")) names.push(...cjsNames(target, seen));
        } catch {}
      }
      return names;
    };

    const rewrite = (url, src) => {
      const edits = [];
      const ast = acorn().parse(src, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true, allowAwaitOutsideFunction: true });
      for (const n of ast.body) {
        if ((n.type === "ImportDeclaration" || n.type === "ExportAllDeclaration" || n.type === "ExportNamedDeclaration") && n.source) {
          edits.push([n.source.start, n.source.end, JSON.stringify(moduleUrl(canonical(resolve(n.source.value, url))))]);
        }
      }
      if (IMPORT_CALL.test(src)) {
        const parent = JSON.stringify(url), made = (n) => functionCallee(n, parent, edits);
        walk().simple(ast, { ImportExpression: (n) => { edits.push([n.start, n.source.start, "__wp_import("], [n.source.end, n.source.end, ", " + parent]); }, NewExpression: made, CallExpression: made });
      }
      edits.sort((a, b) => b[0] - a[0] || b[1] - a[1]);
      let out = src;
      for (const [s, e, t] of edits) out = out.slice(0, s) + t + out.slice(e);
      if (out.includes("import.meta")) {
        // On the first line, so line numbers stay as they are.
        const filename = fileURLToPath(url);
        const pre = "import.meta.url=" + JSON.stringify(url) + ";import.meta.filename=" + JSON.stringify(filename) + ";import.meta.dirname=" + JSON.stringify(filename.slice(0, filename.lastIndexOf("/")) || "/") + ";import.meta.resolve=(s)=>__wp_resolve(s," + JSON.stringify(url) + ");";
        out = out.startsWith("#!") ? pre + "//" + out.slice(2) : pre + out;
      }
      return out;
    };

    const source = (url) => {
      if (url.startsWith("webpod-builtin:")) {
        const id = url.slice(15);
        return facade("__wp_builtin(" + JSON.stringify(id) + ")", Object.keys(Module()._load("node:" + id, null, false)));
      }
      if (url.startsWith("webpod-cjs:")) {
        const path = fileURLToPath(url.slice(11));
        return facade("__wp_require(" + JSON.stringify(path) + ")", cjsNames(path));
      }
      return rewrite(url, readText(fileURLToPath(url)));
    };

    const g = globalThis;
    g.__wp_builtin = (id) => Module()._load("node:" + id, null, false);
    g.__wp_require = (path) => Module()._load(path, null, false);
    g.__wp_resolve = (specifier, parentURL) => resolve(specifier, parentURL);
    g.__wp_import = async (specifier, parent, options) => {
      ctx.loop.ref();
      try {
        const url = canonical(resolve(String(specifier), toParentURL(parent)));
        return await ctx.host.importModule(moduleUrl(url), source);
      } finally { ctx.loop.unref(); }
    };

    // Scripts: import(x) -> __wp_import(x, <parent>), so it follows Node's rules instead of resolving against the
    // Worker's URL. Only sources that seem to contain one are parsed; one that does not parse is left as it is.
    // parent: a JS expression (CommonJS: __filename), or none (the cwd, as for node's eval and Function code).
    const rewriteScript = (src, parent) => {
      if (!IMPORT_CALL.test(src)) return src;
      let ast;
      try { ast = acorn().parse(src, { ecmaVersion: "latest", sourceType: "script", allowHashBang: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true }); } catch { return src; }
      const edits = [], made = (n) => functionCallee(n, parent, edits);
      walk().simple(ast, { ImportExpression: (n) => { edits.push([n.start, n.source.start, "__wp_import("]); if (parent) edits.push([n.source.end, n.source.end, ", " + parent]); }, NewExpression: made, CallExpression: made });
      edits.sort((a, b) => b[0] - a[0] || b[1] - a[1]);
      for (const [s, e, t] of edits) src = src.slice(0, s) + t + src.slice(e);
      return src;
    };
    const rewriteCJS = (src) => rewriteScript(src, "__filename");

    // Code made at run time by the Function constructor (prettier's bin: new Function("m", "return import(m)")) has
    // the realm's import(), which would resolve against the Worker's URL: its body is rewritten too. The global
    // Function and Function.prototype.constructor become a wrapper; functions are still made by the realm's.
    // Its import() resolves against the script that made the function, as in V8 (the active script at creation:
    // prettier's bin imports "../internal/cli.mjs" relative to itself). A module's own `Function(` and
    // `new Function(` (in a source with an import(), as such code is) are rewritten to name it:
    // (__wp_function(<module>))(...), whatever the engine. Other callers get the first file frame of the stack
    // (none in JavaScriptCore, which ignores //# sourceURL there), else the CommonJS module being run (scripts, kept
    // by contextify's CommonJS compile), else the cwd.
    const NativeFunction = Function.prototype.constructor;
    const scripts = [];
    // Frames of our own code have http(s) URLs, not paths; JavaScriptCore and SpiderMonkey have no message line.
    const callerFile = () => {
      for (const line of String(new Error().stack).split("\n")) {
        const m = /(?:\(|@|at )(\/[^():]+):\d+:\d+\)?\s*$/.exec(line);
        if (m) return m[1];
      }
      return undefined;
    };
    const withReferrer = (args, referrer) => {
      if (args.length) {
        const body = String(args[args.length - 1]);
        if (IMPORT_CALL.test(body)) {
          const file = typeof referrer === "function" ? referrer() : referrer;
          args[args.length - 1] = rewriteScript(body, file ? JSON.stringify(file) : undefined);
        }
      }
      return args;
    };
    const HookedFunction = function Function(...args) {
      return Reflect.construct(NativeFunction, withReferrer(args, () => callerFile() ?? scripts[scripts.length - 1]), new.target ?? NativeFunction);
    };
    g.__wp_function = (parent) => function Function(...args) {
      return Reflect.construct(NativeFunction, withReferrer(args, parent.startsWith("file:") ? fileURLToPath(parent) : parent));
    };
    Object.defineProperty(HookedFunction, "prototype", { value: NativeFunction.prototype });
    Object.defineProperty(g, "Function", { value: HookedFunction, writable: true, configurable: true, enumerable: false });
    Object.defineProperty(NativeFunction.prototype, "constructor", { value: HookedFunction, writable: true, configurable: true, enumerable: false });
    return { source, resolve, rewriteCJS, rewriteScript, scripts, importModule: g.__wp_import };
  },
});
