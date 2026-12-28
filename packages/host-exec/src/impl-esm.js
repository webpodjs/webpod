// ESM (design §6). Modules run on the realm's native ESM engine (the browser's, behind the Service
// Worker; vm.SourceTextModule in the spike) through ctx.host.importModule(url, source). Every module
// source is produced here: specifiers resolved by Node's own resolver and rewritten to canonical
// URLs, import() rewritten to __wp_import() so it follows Node's rules, import.meta filled in, and
// builtins / CommonJS / JSON behind generated facades.
//   webpod-builtin:<id>         facade over require('<id>')
//   webpod-cjs:file:///abs/x    facade over require('/abs/x') (CommonJS and JSON)
//   webpod-esm:file:///x        what importers of file:///x load: a thin wrapper over the module itself that
//                               records its namespace once evaluated, so a later require() gets that same instance
//   file:///x.mjs               the module itself, rewritten
//   webpod-required:file:///x   facade over the namespace of a module require() loaded (below)
// require(esm) (Node 22.12+) needs a module graph loaded and evaluated synchronously, which the realm's engine
// cannot do: such graphs are run here instead (requireModule), each module compiled to a function (syncModule).
// With loader hooks (module.registerHooks, module.register, --experimental-loader), every module of a graph is
// resolved and loaded through them, synchronously, and its source is the one they give (hookedLoad). A module's URL is
// a file's, a data: URL's, or one the hooks give.
import { impls } from "./impls.js";
import { fastParser } from "./acorn-scopes.js";
import { esmScan, esmSyncScan } from "./acf-scan.js";
// The realm's own decoder (node's TextDecoder replaces the global during bootstrap).
const td = new TextDecoder();
// rewrite fingerprint: begin
const IMPORT_CALL = /\bimport\s*\(/;
// export default, with what may be between them (syncModule).
const DEFAULT_HEAD = /^export(?:\s|\/\*[\s\S]*?\*\/|\/\/.*)*default/;
/**
 * Edits [start, end, text] applied as from the end, one after the other (insertions at one place: the last one first),
 * in one pass: a module with many edits (an await rewritten is three) is not copied once per edit (pnpm 11's
 * bundle: 26.5 s to load).
 */
const applyFromEnd = (src, edits) => {
  const sorted = edits.map((e, i) => [e[0], e[1], e[2], i]).sort((a, b) => a[0] - b[0] || a[1] - b[1] || b[3] - a[3]);
  const parts = [];
  let at = 0;
  for (const [s, e, t] of sorted) { parts.push(src.slice(at, s), t); at = e; }
  parts.push(src.slice(at));
  return parts.join("");
};
/** A module's `Function(` / `new Function(`: its callee becomes (__wp_function(<parent>)) (webpod_esm's Function). */
const functionCallee = (n, parent, edits) => {
  if (parent && n.callee.type === "Identifier" && n.callee.name === "Function") edits.push([n.callee.start, n.callee.end, "(__wp_function(" + parent + "))"]);
};
// rewrite fingerprint: end

Object.assign(impls, {
  // A CommonJS module's names for import (merve in node, cjs-module-lexer here): [exports, reexports], empty for a
  // source it cannot lex.
  cjs_lexer: (ctx) => ({
    parse: (source) => {
      if (source == null) return [new Set(), []];
      try { const r = ctx.requireBuiltin("internal/deps/cjs-module-lexer/lexer").parse(source); return [new Set(r.exports), r.reexports]; } catch { return [new Set(), []]; }
    },
  }),
  // node's CommonJS loader takes createRequiredModuleFacade from here for require(esm) of a module with a default export.
  // vm.SourceTextModule and vm.SyntheticModule (--experimental-vm-modules) take ModuleWrap from here: webpod_esm's
  // records (vmModules), and node's esm/utils its callbacks for import() and import.meta in them (and in vm Scripts).
  module_wrap: (ctx) => {
    const esm = () => ctx.internalBinding("webpod_esm");
    const callbacks = (ctx.esmCallbacks ??= {});
    const records = new WeakMap(), rec = (w) => records.get(w);
    class ModuleWrap {
      // (url, context, source, lineOffset, columnOffset, cachedData | hostDefinedOption) or (url, context, exportNames,
      // evaluationSteps)
      constructor(url, context, ...rest) {
        Object.defineProperty(this, "url", { value: url, enumerable: true });
        records.set(this, esm().vmModules.create(this, url, context, ...rest));
      }
      // (wraps: an array, or array-like: [kLink]'s SafePromiseAllReturnArrayLike's)
      link(wraps) { esm().vmModules.link(rec(this), Array.from(wraps, rec)); }
      instantiate() { esm().vmModules.instantiate(rec(this)); }
      evaluate(timeout, breakOnSigint) { return esm().vmModules.evaluate(rec(this), timeout, breakOnSigint); }
      getModuleRequests() { return esm().vmModules.requests(rec(this)); }
      getNamespace() { return esm().vmModules.namespace(rec(this)); }
      getStatus() { return esm().vmModules.status(rec(this)); }
      getError() { return rec(this).error; }
      setExport(name, value) { esm().vmModules.setExport(rec(this), name, value); }
      getModuleSourceObject() { throw ctx.unsupported("vm modules' source phase imports"); }
      createCachedData() { return ctx.requireBuiltin("buffer").Buffer.alloc(0); }
      get hasTopLevelAwait() { return !!rec(this).tla; }
      get hasAsyncGraph() { return esm().vmModules.hasAsyncGraph(rec(this)); }
    }
    return {
      ModuleWrap,
      createRequiredModuleFacade: (wrap) => esm().createRequiredModuleFacade(wrap),
      setImportModuleDynamicallyCallback: (f) => { callbacks.importModuleDynamically = f; },
      setInitializeImportMetaObjectCallback: (f) => { callbacks.initializeImportMeta = f; },
    };
  },
  webpod_esm: (ctx) => {
    const req = (id) => ctx.requireBuiltin(id);
    const lazy = (f) => { let v; return () => (v ??= f()); };
    const acorn = lazy(() => req("internal/deps/acorn/acorn/dist/acorn"));
    const walk = lazy(() => req("internal/deps/acorn/acorn-walk/dist/walk"));
    const cjsLexer = lazy(() => req("internal/deps/cjs-module-lexer/lexer"));
    const Module = lazy(() => req("internal/modules/cjs/loader").Module);
    const { fileURLToPath, pathToFileURL } = req("internal/url");
    const vfs = ctx.host.vfs;
    // A file's text: from the VFS (in one round trip where its mount can, vfs.readFile:, a module's read was three,
    // open, getattr and read), else through node's fs, as node reads it (yarn's PnP patches fs to read in zip archives: a
    // CommonJS package's re-exports in .yarn/cache/<pkg>.zip/node_modules/...).
    const readText = (path) => {
      const t0 = ctx.now();
      let all, fd;
      try { all = vfs.readFile?.(path); if (!all) fd = vfs.open(path, 0, 0); } catch { return req("fs").readFileSync(path, "utf8"); }
      try { return td.decode(all ?? vfs.readAll(fd)); } finally { if (fd !== undefined) vfs.close(fd); if (ctx.esmStats) ctx.esmStats.readMs += ctx.now() - t0; }
    };
    // rewrite fingerprint: begin
    const moduleUrl = (u) => ctx.host.moduleUrl?.(u) ?? u;
    // rewrite fingerprint: end
    const toParentURL = (p) => (p === undefined ? undefined : /^[a-z][a-z0-9+.-]*:/i.test(p) ? p : pathToFileURL(p).href);

    // TypeScript (--strip-types, on by default since node 22.18): a .ts, .mts or .cts module's format is
    // module-typescript or commonjs-typescript, and what runs is its source with the types stripped, as node's
    // translators of those formats strip it (with the module's URL; the CommonJS loader strips what it loads itself).
    const stripTypes = lazy(() => req("internal/options").getOptionValue("--strip-types"));
    const TS_FORMATS = new Set(["module-typescript", "commonjs-typescript"]);
    const isTsPath = (path) => /\.[cm]?ts$/.test(path);
    /** url -> a TypeScript module's source, its types stripped (once: amaro is no quick parse). */
    const strippedText = new Map();
    const stripped = (url, src) => {
      let s = strippedText.get(url);
      if (s === undefined) strippedText.set(url, (s = req("internal/modules/typescript").stripTypeScriptModuleTypes(src, url)));
      return s;
    };
    // 'module' | 'commonjs' | 'json' | 'wasm' | 'addon' | 'module-typescript' | 'commonjs-typescript', as Node's
    // get_format decides (including syntax detection for .js and .ts outside a "type" scope, Node 22.12+; a .ts's on
    // its source with the types stripped).
    const formatOf = (url) => {
      const path = fileURLToPath(url);
      const ext = path.slice(path.lastIndexOf(".") + 1);
      if (isTsPath(path) && stripTypes()) {
        if (ext === "mts") return "module-typescript";
        if (ext === "cts") return "commonjs-typescript";
        const type = ctx.internalBinding("modules").getPackageType(url);
        if (type === "module" || type === "commonjs") return type + "-typescript";
        return ctx.internalBinding("contextify").containsModuleSyntax(stripped(url, readText(path)), path, url) ? "module-typescript" : "commonjs-typescript";
      }
      if (path.lastIndexOf(".") <= path.lastIndexOf("/")) {
        // Extensionless (bin/oxlint): the package's type, else syntax detection.
        const type = ctx.internalBinding("modules").getPackageType(url);
        if (type === "module" || type === "commonjs") return type;
        return ctx.internalBinding("contextify").containsModuleSyntax(readText(path), path, url) ? "module" : "commonjs";
      }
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
    // ---- loader hooks: module.registerHooks' run in this thread; module.register's (and --experimental-loader's) on
    // node's hooks thread, asked synchronously (this thread waits for its answer, as node 24's loader does for an import
    // too: its resolveSync and load block on that thread).
    // With any, the cascaded loader resolves every specifier and loads every module (its format and source, kept
    // here as text): the native path rewrites that source as it would a file's. Without, Node's defaults run here.
    const customization = lazy(() => req("internal/modules/customization_hooks"));
    // Not on node's hooks thread, where they are registered (it spawns no hooks thread of its own: node sets that once
    // the thread's process started, with the main thread's --experimental-loader in its options).
    let customized = false;
    const hooksThread = () => !req("internal/modules/esm/utils").shouldSpawnLoaderHookWorker();
    const registered = () => customized && !hooksThread();
    const hooked = () => registered() || customization().resolveHooks.length > 0 || customization().loadHooks.length > 0;
    const cascaded = () => req("internal/modules/esm/loader").getOrInitializeCascadedLoader();
    // A module that is no file (a data: URL, or what the hooks resolved to): node's loader loads it, the hooks' load
    // or its default one (data: URLs, as node's getSourceSync decodes them).
    const byLoader = (url) => hooked() || !url.startsWith("file:");
    /** url -> the format its resolution suggested (a hint for its load); url -> { format, source } as loaded. */
    const resolvedFormats = new Map(), loaded = new Map();
    const hookedLoad = (url, attributes) => {
      let r = loaded.get(url);
      if (r) return r;
      const context = { __proto__: null, format: resolvedFormats.get(url), importAttributes: attributes ?? { __proto__: null } };
      const load = req("internal/modules/esm/load");
      // The loader's load is synchronous, through registerHooks' hooks and register's (blocking on the hooks thread),
      // except on the hooks thread itself, whose loader's load is register's chain, asynchronous.
      const res = hooksThread() ? load.defaultLoadSync(url, context) : cascaded().load(url, context);
      if (res?.format == null) load.throwUnknownModuleFormat(url, res?.format);
      const s = res.source;
      loaded.set(url, (r = { format: res.format, source: s == null ? null : typeof s === "string" ? s : td.decode(s) }));
      return r;
    };
    /** Module sources given as text (node --input-type=module -e, the loader's eval): no file, no load hooks. */
    const evals = new Map();
    const formatFor = (url, attributes) => (evals.has(url) ? "module" : byLoader(url) ? hookedLoad(url, attributes).format : formatOf(url));
    /** A module's text: an eval's, what the load hooks gave, else the file's; a TypeScript one's with its types stripped. */
    const textOf = (url) => {
      if (evals.has(url)) return evals.get(url);
      const r = byLoader(url) ? hookedLoad(url) : null;
      if (r?.source != null) return TS_FORMATS.has(r.format) ? stripped(url, r.source) : r.source;
      const path = fileURLToPath(url), src = esmCompat(path, readText(path), ctx.host?.env, ctx.trace);
      return isTsPath(path) && TS_FORMATS.has(r?.format ?? formatOf(url)) ? stripped(url, src) : src;
    };
    // node --watch's child (WATCH_REPORT_DEPENDENCIES, with an IPC channel): each ES module file it loads, as node's ESM
    // loader reports them ('watch:import'); its CommonJS loader reports the others itself.
    const reported = new Set();
    const watched = (url) => {
      const p = ctx.process;
      if (!p.env.WATCH_REPORT_DEPENDENCIES || typeof p.send !== "function" || !url.startsWith("file:") || reported.has(url)) return;
      reported.add(url);
      p.send({ "watch:import": [url] });
    };
    /** A CommonJS file's text, for its export names: the load hooks' source when they gave one; a .cts's stripped. */
    const cjsText = (path) => {
      const url = pathToFileURL(path).href, r = hooked() ? loaded.get(url) : null;
      if (r?.source != null) return TS_FORMATS.has(r.format) ? stripped(url, r.source) : r.source;
      const src = readText(path);
      return isTsPath(path) && TS_FORMATS.has(r?.format ?? formatOf(url)) ? stripped(url, src) : src;
    };
    // import.meta.resolve (initialize_import_meta.js createImportMetaResolve): a module that is not there still has
    // a URL, the one its ERR_MODULE_NOT_FOUND carries; a second argument only with --experimental-import-meta-resolve.
    const metaResolve = (specifier, parentURL, base) => {
      if (parentURL === undefined || !req("internal/options").getOptionValue("--experimental-import-meta-resolve")) parentURL = base;
      try { return resolve(specifier, parentURL); } catch (e) {
        if ((e?.code === "ERR_MODULE_NOT_FOUND" || e?.code === "ERR_UNSUPPORTED_DIR_IMPORT") && e.url) return e.url;
        throw e;
      }
    };
    const resolve = (specifier, parentURL, attributes) => {
      // A package substitutes.js REDIRECT names: the target's self-reference (boot.js redirectPackages).
      const to = ctx.redirect?.(specifier, parentURL?.startsWith("file:") ? fileURLToPath(parentURL) : ctx.host.cwd + "/");
      if (to) { specifier = to.specifier; parentURL = pathToFileURL(to.parent).href; }
      if (!hooked()) {
        // A program that replaced the cascaded loader's resolveSync (DeepSeek Harness's profile resolution routes its
        // plugins' packages so) resolves every module through it, as node's loader does through its own resolve: node 22's
        // resolveSync(specifier, parentURL, attributes), or node 24's resolveSync(parentURL, { specifier, attributes }) (its
        // loader has getOrCreateModuleJob).
        const loader = cascaded(), a = attributes ?? { __proto__: null };
        const url = !Object.hasOwn(loader, "resolveSync") ? req("internal/modules/esm/resolve").defaultResolve(specifier, { parentURL }).url
          : (typeof loader.getOrCreateModuleJob === "function" ? loader.resolveSync(parentURL, { specifier, attributes: a }) : loader.resolveSync(specifier, parentURL, a)).url;
        const by = url.startsWith("file:") && url.includes("/node_modules/") ? ctx.redirectPath?.(fileURLToPath(url)) : null;
        return by ? req("internal/modules/esm/resolve").defaultResolve(by.specifier, { parentURL: pathToFileURL(by.parent).href }).url : url;
      }
      const r = cascaded().resolveSync(parentURL, { specifier, attributes: attributes ?? { __proto__: null } });
      if (r.format != null) resolvedFormats.set(r.url, r.format);
      return r.url;
    };
    // An import's attributes, checked as node's default load checks them: a JSON module needs with { type: "json" },
    // other attributes are refused (a builtin's too). With load hooks that load ends their chain (hookedLoad) and
    // checks the attributes the hooks pass on (tsx's add type: "json", and its JSON module is an ES one), or is not
    // reached (a hook short-circuits): nothing to check here then, as in node.
    const checkAttributes = (url, format, attributes) => {
      if (!hooked()) req("internal/modules/esm/assert").validateAttributes(url, format, attributes ?? { __proto__: null });
    };
    // Node's resolution result -> the URL the module engine loads.
    const canonical = (url, attributes) => {
      if (url.startsWith("node:")) {
        checkAttributes(url, "builtin", attributes);
        return "webpod-builtin:" + url.slice(5);
      }
      // (other schemes: node's resolve refuses them, but where hooks resolve to them; a data: URL's or such a module's
      // source is the loader's)
      const file = url.startsWith("file:");
      if (!file && !url.startsWith("data:") && !hooked()) throw ctx.unsupported?.("import of " + url) ?? new Error("unsupported import of " + url);
      const f = formatFor(url, attributes);
      checkAttributes(url, f, attributes);
      if (!file && f === "json") return "webpod-json:" + url;
      if (!file && f !== "module" && f !== "module-typescript") throw ctx.unsupported?.("import of a " + f + " module (" + url + ")") ?? new Error("unsupported " + f + " module " + url);
      if (f === "module" || f === "module-typescript") {
        // A module of a cycle the realm's engine evaluates (sccStubs): its stub, but once it threw (its error again).
        const s = sync.get(url);
        return s?.kind === "esm" && !(s.scc && s.status !== MW().kErrored) ? "webpod-required:" + url : "webpod-esm:" + url;
      }
      if (f === "commonjs" || f === "commonjs-typescript" || f === "json") return "webpod-cjs:" + url;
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
    // A builtin's (node's BuiltinModule.getESMFacade): its named exports are the exports object's own values when it is
    // first imported, and again at each module.syncBuiltinESMExports() (node's syncExports; a name it had not got
    // then stays out, one it lost is the exports object itself, as getOwn has it).
    const builtinSyncs = [];
    globalThis[Symbol.for("webpod.esm.syncBuiltins")] = () => { for (const f of builtinSyncs) f(); };
    const ownValue = (m, n) => (Object.hasOwn(m, n) ? m[n] : m);
    const builtinFacade = (id, names) => {
      const list = [...new Set(names)].filter((n) => n !== "default");
      let s = "const __m = __wp_builtin(" + JSON.stringify(id) + "), __own = __wp_builtin_own;\nexport default __m;\n";
      if (list.length) {
        const set = list.map((n, i) => "__e" + i + " = __own(__m, " + JSON.stringify(n) + ")").join(", ");
        s += "let " + set + ";\n";
        s += "export { " + list.map((n, i) => "__e" + i + " as " + JSON.stringify(n)).join(", ") + " };\n";
        s += "__wp_builtin_synced(() => { " + set + "; });\n";
      }
      return s;
    };
    // Named exports of a CommonJS module as Node finds them: cjs-module-lexer, reexports followed.
    const cjsNames = (path, seen = new Set()) => {
      if (seen.has(path)) return [];
      seen.add(path);
      if (path.endsWith(".json") || path.endsWith(".node")) return [];
      let r;
      try { r = cjsLexer().parse(cjsText(path)); } catch { return []; }
      const names = [...r.exports];
      for (const re of r.reexports) {
        try {
          const target = Module()._resolveFilename(re, { id: path, filename: path, paths: Module()._nodeModulePaths(path.slice(0, path.lastIndexOf("/"))) });
          if (target.startsWith("/")) names.push(...cjsNames(target, seen));
        } catch {}
      }
      return names;
    };

    // ---- require(esm): synchronous module graphs (Node's importSyncForRequire / ModuleJobSync) ----
    // The realm's engine evaluates modules only asynchronously, so a graph require() loads runs here: each ES module
    // is compiled to a generator whose first step is its instantiation (export getters recorded; function
    // declarations are hoisted, let / const / class stay in their TDZ) and whose second is its evaluation. Its import
    // bindings are getters of a scope object it runs in (with), so they stay live and cannot be assigned. Records
    // carry module_wrap's statuses: node's CommonJS loader reads them (getExportsForCircularRequire).
    const MW = lazy(() => ctx.internalBinding("module_wrap"));
    const errors = lazy(() => req("internal/errors").codes);
    const kRequiredModuleSymbol = lazy(() => req("internal/modules/cjs/loader").kRequiredModuleSymbol);
    /** url -> record of a module require() loaded (or one of its graph): { kind: "esm" | "cjs" | "builtin" | "native", ... } */
    const sync = new Map();
    /** url -> the namespace of a native module once evaluated; nativeStarted: those whose evaluation began (starts: how
     * many evaluations began, one per module instance). */
    const native = new Map(), nativeStarted = new Set();
    let starts = 0;
    /** The URLs of the process's entry point (import.meta.main): an import()'s, an eval's, a require()'s of an ES module. */
    const mains = new Set();
    // rewrite fingerprint: begin
    const nameOf = (n) => (n.type === "Identifier" ? n.name : n.value);
    // An import or export declaration's with { ... } as an object (undefined without).
    const attributesOf = (n) => (n.attributes?.length ? Object.fromEntries(n.attributes.map((a) => [nameOf(a.key), a.value.value])) : undefined);
    // rewrite fingerprint: end
    const AMBIGUOUS = {};

    // rewrite fingerprint: begin
    const hasTopLevelAwait = (ast) => {
      let found = false;
      const w = walk();
      w.recursive(ast, null, {
        Function() {},
        AwaitExpression() { found = true; },
        ForOfStatement(n, st, c) { if (n.await) found = true; else w.base.ForOfStatement(n, st, c); },
      });
      return found;
    };
    // The names a declaration binds (export const { a, b: [c] } = ...).
    const bound = (d, out = []) => {
      if (!d) return out;
      if (d.type === "VariableDeclaration") for (const x of d.declarations) bound(x.id, out);
      else if (d.type === "Identifier") out.push(d.name);
      else if (d.type === "FunctionDeclaration" || d.type === "ClassDeclaration") out.push(d.id.name);
      else if (d.type === "ObjectPattern") for (const p of d.properties) bound(p.type === "RestElement" ? p.argument : p.value, out);
      else if (d.type === "ArrayPattern") for (const e of d.elements) bound(e, out);
      else if (d.type === "RestElement") bound(d.argument, out);
      else if (d.type === "AssignmentPattern") bound(d.left, out);
      return out;
    };
    // rewrite fingerprint: end

    // A module namespace object: sorted keys, live values, non-configurable writable data properties, not extensible.
    const namespaces = new WeakSet();
    const makeNamespace = (getters) => {
      const target = Object.create(null);
      for (const k of [...getters.keys()].sort()) Object.defineProperty(target, k, { value: undefined, writable: true, enumerable: true, configurable: false });
      Object.defineProperty(target, Symbol.toStringTag, { value: "Module" });
      Object.preventExtensions(target);
      const own = (k) => typeof k === "string" && getters.has(k);
      const ns = new Proxy(target, {
        get: (t, k) => (own(k) ? getters.get(k)() : t[k]),
        getOwnPropertyDescriptor: (t, k) => (own(k) ? { value: getters.get(k)(), writable: true, enumerable: true, configurable: false } : Reflect.getOwnPropertyDescriptor(t, k)),
        set: () => false,
        defineProperty: () => false,
        deleteProperty: (t, k) => !(k in t),
        setPrototypeOf: (t, p) => p === null,
      });
      namespaces.add(ns);
      return ns;
    };
    // export { a as "a", ... } of a namespace: the realm's modules importing one require() loaded. Its bindings are
    // updated (__wp_facade's updater) whenever a module of ours assigns one of its exported variables (__wp_touch).
    const namespaceFacade = (expr, names) => {
      let s = "const __m = " + expr + ";\n";
      if (names.length) {
        s += "let " + names.map((n, i) => "__e" + i).join(", ") + ";\n";
        s += "__wp_facade(() => { " + names.map((n, i) => "__e" + i + " = __m[" + JSON.stringify(n) + "];").join(" ") + " });\n";
        s += "export { " + names.map((n, i) => "__e" + i + " as " + JSON.stringify(n)).join(", ") + " };\n";
      }
      return s;
    };
    const facades = [];
    globalThis.__wp_facade = (update) => { update(); facades.push(update); };
    const touch = (v) => {
      for (const update of facades) try { update(); } catch {}
      return v;
    };

    // Export resolution (ResolveExport): a binding { module, name } or { module, ns: true }, null or AMBIGUOUS. A pending
    // module's names are not known yet: its binding is read once it is evaluated.
    const resolveExport = (m, name, seen = []) => {
      if (m.pending) return { module: m, name };
      if (m.kind !== "esm") return m.names.includes(name) ? { module: m, name } : null;
      if (seen.some(([x, n]) => x === m && n === name)) return null;
      seen.push([m, name]);
      if (m.locals.has(name)) return { module: m, name };
      if (m.indirect.has(name)) {
        const [d, n] = m.indirect.get(name), dep = m.deps[d];
        return n === "*" ? { module: dep, ns: true } : resolveExport(dep, n, seen);
      }
      if (name === "default") return null;
      let star = null;
      for (const d of m.stars) {
        const r = resolveExport(m.deps[d], name, seen);
        if (r === AMBIGUOUS) return r;
        if (r && star && (r.module !== star.module || r.name !== star.name || !!r.ns !== !!star.ns)) return AMBIGUOUS;
        star ??= r;
      }
      return star;
    };
    const exportedNames = (m, seen = new Set()) => {
      if (m.kind !== "esm") return m.names;
      if (seen.has(m)) return [];
      seen.add(m);
      const out = [...m.locals.keys(), ...m.indirect.keys()];
      for (const d of m.stars) for (const n of exportedNames(m.deps[d], seen)) if (n !== "default") out.push(n);
      return out;
    };
    const reader = (b) => (b.ns ? () => namespaceOf(b.module) : b.module.read(b.name));
    const namespaceOf = (m) => {
      if (m.namespace) return m.namespace;
      if (m.pending) return pendingNs(m.url);
      if (m.kind === "native") return (m.namespace = m.ns);
      const getters = new Map();
      for (const n of new Set(exportedNames(m))) {
        const b = resolveExport(m, n);
        if (b && b !== AMBIGUOUS) getters.set(n, reader(b));
      }
      return (m.namespace = makeNamespace(getters));
    };
    // module_wrap.createRequiredModuleFacade: the namespace plus __esModule: true (node's facade module's).
    const createRequiredModuleFacade = (m) => {
      if (m.facade) return m.facade;
      const ns = namespaceOf(m), getters = new Map(Object.keys(ns).map((k) => [k, () => ns[k]]));
      getters.set("__esModule", () => true);
      return (m.facade = makeNamespace(getters));
    };

    const record = (url, kind, props) => ({ url, kind, status: MW().kInstantiated, error: undefined, namespace: null, deps: [], getStatus() { return this.status; }, ...props });
    const urlToFilename = (u) => (typeof u === "string" && u.startsWith("file:") ? fileURLToPath(u) : u);
    const cycleError = (filename, parentFilename) => {
      let message = "Cannot require() ES Module " + filename + " in a cycle.";
      if (parentFilename) message += " (from " + parentFilename + ")";
      message += " A cycle involving require(esm) is not allowed to maintain invariants mandated by the ECMAScript specification. Try making at least part of the dependency in the graph lazily loaded.";
      return new (errors().ERR_REQUIRE_CYCLE_MODULE)(message);
    };
    // A native module a cycle the realm's engine evaluates imports (link's scc), before the engine evaluated it: its
    // namespace, read once it is (its importer's body runs after it: it is not of the cycle).
    const pendingNs = (url) => {
      const ns = native.get(url);
      if (!ns) throw new ReferenceError("Cannot access " + url + " before it is evaluated");
      return ns;
    };
    const pendingRecord = (url) => record(url, "native", { pending: true, read: (n) => () => pendingNs(url)[n] });
    // A native module require() reaches: its namespace once evaluated; while it evaluates, node's kEvaluating.
    const nativeRecords = new Map();
    const nativeRecord = (url, parentFilename, parent) => {
      if (native.has(url)) {
        let m = nativeRecords.get(url);
        if (!m) {
          const ns = native.get(url);
          nativeRecords.set(url, (m = record(url, "native", { status: MW().kEvaluated, ns, names: Object.keys(ns), read: (n) => () => ns[n] })));
        }
        return m;
      }
      if (!nativeStarted.has(url)) return null;
      // Suspended at a top-level await (looked for only now: rare, and a walk of the whole tree).
      if (hasTopLevelAwait(parseModule(textOf(url)))) throw new (errors().ERR_REQUIRE_ASYNC_MODULE)(urlToFilename(url), parent, undefined);
      throw cycleError(urlToFilename(url), parentFilename);
    };

    // syncModule's edits as positionMap takes them (single-line ones, in order): one that replaces line breaks with
    // line breaks (a blanked import over lines, a top-level await's head) is one edit per line, its text on the first.
    const lineEdits = (code, edits) => {
      const out = [];
      for (const [s, e, t] of edits) {
        const old = code.slice(s, e), nl = t.indexOf("\n");
        if (nl < 0 && !old.includes("\n")) { out.push([s, e, t]); continue; }
        if (t.slice(nl).replace(/\n/g, "") !== "" || t.split("\n").length !== old.split("\n").length) { out.push([s, e, t]); continue; }
        let at = s;
        for (const [i, part] of old.split("\n").entries()) { out.push([at, at + part.length, i ? "" : t.slice(0, nl)]); at += part.length + 1; }
      }
      return out.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    };
    // rewrite fingerprint: begin
    // An ES module as a function: (scope, meta, setExports, named) -> generator (instantiate, then evaluate). Its syntax:
    // acorn's AST, or the scan's (scanned: esmSyncScan's), which makes the same function (but for spaces).
    // dyn: a vm module's key for its import() (__wp_dyn: node's callback for it), whose Function( is not rewritten.
    const syncModule = (url, src, ast, tla, scanned, dyn) => {
      const edits = [], requests = [], attributes = [], imports = [], locals = new Map(), indirect = new Map(), stars = [];
      // A module request: a specifier and its attributes (the same specifier with others is another request).
      const request = (spec, a) => {
        const key = JSON.stringify(a ?? {});
        const i = requests.findIndex((x, j) => x === spec && JSON.stringify(attributes[j] ?? {}) === key);
        if (i >= 0) return i;
        attributes.push(a);
        return requests.push(spec) - 1;
      };
      const parent = JSON.stringify(url);
      let namedLater = "";
      if (scanned) {
        const d = scanned.sources.map(([, , spec, a]) => request(spec, a));
        for (const [l, i, name] of scanned.imports) imports.push([l, d[i], name]);
        for (const [e, l] of scanned.locals) locals.set(e, l);
        for (const [e, i, name] of scanned.indirect) indirect.set(e, [d[i], name]);
        for (const i of scanned.stars) stars.push(d[i]);
        edits.push(...scanned.edits);
        if (scanned.namedLater) namedLater = "__wp_named(__wp_default);";
        if (IMPORT_CALL.test(src)) {
          for (const [start, arg, end] of scanned.calls) edits.push([start, arg, dyn ? "__wp_dyn(" : "__wp_import("], [end, end, ", " + (dyn ?? parent)]);
          if (!dyn) for (const [start, end] of scanned.callees) edits.push([start, end, "(__wp_function(" + parent + "))"]);
        }
      }
      // Removed text keeps its line breaks, so line numbers stay as they are.
      const blank = (s, e) => edits.push([s, e, src.slice(s, e).replace(/[^\n]/g, "")]);
      for (const n of ast?.body ?? []) {
        if (n.type === "ImportDeclaration") {
          const d = request(n.source.value, attributesOf(n));
          for (const s of n.specifiers) imports.push([s.local.name, d, s.type === "ImportNamespaceSpecifier" ? "*" : s.type === "ImportDefaultSpecifier" ? "default" : nameOf(s.imported)]);
          blank(n.start, n.end);
        } else if (n.type === "ExportAllDeclaration") {
          const d = request(n.source.value, attributesOf(n));
          if (n.exported) indirect.set(nameOf(n.exported), [d, "*"]); else stars.push(d);
          blank(n.start, n.end);
        } else if (n.type === "ExportNamedDeclaration") {
          if (n.source) {
            const d = request(n.source.value, attributesOf(n));
            for (const s of n.specifiers) indirect.set(nameOf(s.exported), [d, nameOf(s.local)]);
            blank(n.start, n.end);
          } else if (n.declaration) {
            for (const id of bound(n.declaration)) locals.set(id, id);
            blank(n.start, n.declaration.start);
          } else {
            for (const s of n.specifiers) locals.set(nameOf(s.exported), s.local.name);
            blank(n.start, n.end);
          }
        } else if (n.type === "ExportDefaultDeclaration") {
          const d = n.declaration;
          if ((d.type === "FunctionDeclaration" || d.type === "ClassDeclaration") && d.id) {
            locals.set("default", d.id.name);
            blank(n.start, d.start);
          } else if (d.type === "FunctionDeclaration" || d.type === "ClassDeclaration") {
            // export default function () {}: a hoisted declaration named "default".
            const head = d.type === "FunctionDeclaration" ? /^(?:async\s+)?function\s*(?:\*\s*)?/.exec(src.slice(d.start))[0].length : 5;
            locals.set("default", "__wp_default");
            blank(n.start, d.start);
            edits.push([d.start + head, d.start + head, " __wp_default "]);
            if (d.type === "FunctionDeclaration") namedLater = "__wp_named(__wp_default);";
            else edits.push([d.end, d.end, ";__wp_named(__wp_default);"]);
          } else {
            const anonymous = (d.type === "ArrowFunctionExpression" || d.type === "FunctionExpression" || d.type === "ClassExpression") && !d.id;
            locals.set("default", "__wp_default");
            // From export default to the end of the expression (its ; left), with the parentheses around it: acorn's node is
            // the expression in them (export default ({ a: 1 }): from its {).
            const head = DEFAULT_HEAD.exec(src.slice(n.start, d.start))[0].length, end = src[n.end - 1] === ";" ? n.end - 1 : n.end;
            edits.push([n.start, n.start + head, "const __wp_default = ("], [end, end, ");" + (anonymous ? "__wp_named(__wp_default);" : "")]);
          }
        }
      }
      const made = (n) => { if (!dyn) functionCallee(n, parent, edits); };
      const meta = (n) => { if (n.meta.name === "import") edits.push([n.start, n.end, "__wp_meta"]); };
      // An assignment to a name this module exports (or to a shadowing one: no harm) updates the facades; a for (x of /
      // in ...) of one at each turn, at its body's start (a body that is no block in one: its } after the
      // AsyncLocalStorage rewrite's, which wraps a for await's body there too, closes first: late).
      const exported = new Set(locals.values()), late = [];
      const assigned = (n) => {
        const target = n.type === "UpdateExpression" ? n.argument : n.left;
        if (bound(target).some((id) => exported.has(id))) edits.push([n.start, n.start, "__wp_touch("], [n.end, n.end, ")"]);
      };
      const looped = (n) => {
        if (n.left.type === "VariableDeclaration" || !bound(n.left).some((id) => exported.has(id))) return;
        if (n.body.type === "BlockStatement") edits.push([n.body.start + 1, n.body.start + 1, "__wp_touch();"]);
        else { edits.push([n.body.start, n.body.start, "{ __wp_touch(); "]); late.push([n.body.end, n.body.end, " }"]); }
      };
      if (ast) walk().simple(ast, IMPORT_CALL.test(src) ? {
        MetaProperty: meta, AssignmentExpression: assigned, UpdateExpression: assigned, ForOfStatement: looped, ForInStatement: looped,
        ImportExpression: (n) => { edits.push([n.start, n.source.start, dyn ? "__wp_dyn(" : "__wp_import("], [n.source.end, n.source.end, ", " + (dyn ?? parent)]); },
        NewExpression: made, CallExpression: made,
      } : { MetaProperty: meta, AssignmentExpression: assigned, UpdateExpression: assigned, ForOfStatement: looped, ForInStatement: looped });
      // A top-level await: a yield of its operand, which instantiate's run awaits (after the edits above: its closing
      // parentheses come first where they end together). A top-level for await is not rewritten (forAwait).
      // AsyncLocalStorage across await (impl-acf.js): the yield takes the frame once its operand is evaluated and sets
      // it again after, as the rewrite does for an await (acf-rewrite.js, which leaves this module's top-level awaits
      // to this one, and gives it its __wp_f and its top-level catch / finally).
      const acfOn = !!ctx.acf?.enabled;
      let forAwait = false;
      if (tla) {
        const w = walk();
        w.recursive(ast, null, {
          Function() {},
          AwaitExpression(n, st, c) {
            // The keyword only: what is between it and the operand stays (await (x): the operand's parentheses).
            edits.push([n.start, n.start + 5, acfOn ? "__wp_acf.v((yield __wp_acf.v((" : "(yield ("], [n.end, n.end, acfOn ? "), __wp_f = __wp_acf.c())), __wp_f = __wp_acf.k(__wp_f))" : "))"]);
            c(n.argument, st);
          },
          ForOfStatement(n, st, c) { if (n.await) forAwait = true; w.base.ForOfStatement(n, st, c); },
        });
      }
      edits.push(...(ctx.acf?.edits(src, ast, { filename: url, topLevel: false }) ?? []), ...late);
      let body = applyFromEnd(src, edits);
      if (body.startsWith("#!")) body = "//" + body.slice(2);
      const getters = [...locals].map(([e, l]) => JSON.stringify(e) + ": () => " + l).join(", ");
      const head = "(function (__wp_scope, __wp_meta, __wp_exports, __wp_named, __wp_touch) { with (__wp_scope) return function* () { \"use strict\"; __wp_exports({ " + getters + " }); " + namedLater + "yield; ";
      return { requests, attributes, imports, locals, indirect, stars, code: head + body + "\n}; })", column: head.length, forAwait, edits };
    };
    // rewrite fingerprint: end
    const named = (v) => {
      const d = (typeof v === "function") && Object.getOwnPropertyDescriptor(v, "name");
      if (d && d.value === "__wp_default" || d && d.value === "") Object.defineProperty(v, "name", { value: "default", configurable: true });
    };

    // Links url (and its dependencies) into sync; the records it made go to created. attributes: those of the import
    // that reached it, checked as canonical checks them (a module linked already too: each import's are). scc: a cycle
    // the realm's engine evaluates (sccStubs): an ES module not of it is the engine's (a pending record until evaluated).
    const link = (url, created, given, attributes, scc) => {
      let m = sync.get(url);
      if (m) {
        checkAttributes(url, m.format, attributes);
        return m;
      }
      if (url.startsWith("node:")) {
        checkAttributes(url, "builtin", attributes);
        const exports = Module()._load(url, null, false), keys = Object.keys(exports), values = {};
        const take = () => { for (const k of keys) values[k] = ownValue(exports, k); };
        take();
        builtinSyncs.push(take);
        m = record(url, "builtin", { format: "builtin", status: MW().kEvaluated, names: ["default", ...keys], read: (n) => (n === "default" ? () => exports : () => values[n]) });
      } else {
        const f = given === undefined ? formatFor(url, attributes) : "module";
        checkAttributes(url, f, attributes);
        if (f === "commonjs" || f === "commonjs-typescript" || f === "json") {
          const path = fileURLToPath(url), values = {};
          const names = f === "json" ? ["default"] : ["default", ...cjsNames(path).filter((n) => n !== "default")];
          m = record(url, "cjs", {
            format: f, names, read: (n) => () => values[n],
            run() {
              const exports = Module()._load(path, null, false);
              for (const n of names) values[n] = n === "default" ? exports : exports?.[n];
            },
          });
        } else if (f === "module" || f === "module-typescript") {
          if (scc && !scc.members.has(url)) {
            // (one that a cycle made after this one has: the engine's or not, not told yet)
            if (scc.later.has("webpod-esm:" + url)) throw SCC_LATER;
            return native.has(url) ? nativeRecord(url) : pendingRecord(url);
          }
          if ((m = nativeRecord(url))) return m;
          watched(url);
          const src = given ?? textOf(url);
          cacheSourceMap(url, src);
          // While precise coverage is on, the module is instrumented (src/coverage.js) before it becomes a function.
          const cov = coverage.active ? coverage.instrument(src, "module", url, acorn().parse) : null;
          const code = cov ? cov.code : src;
          const key = cov ? null : syncCache.keyOf(url, src);
          let fn = syncCache.load(key), made;
          if (!fn) {
            // On the scan's syntax where it can tell (about 4 times as fast as acorn's parse; not while coverage
            // instruments), compiled at once: a function it made that does not compile is made again on acorn's AST,
            // whose parse throws the module's SyntaxError, as node's. WEBPOD_ESM_SCAN=0: acorn's always.
            const scanned = cov || ctx.host.env?.WEBPOD_ESM_SCAN === "0" ? null : esmSyncScan(code);
            if (scanned) {
              fn = { ...syncModule(url, code, null, false, scanned), tla: false };
              try { made = evaluateAs(fn.code, urlToFilename(url), fn.column); } catch (e) {
                if (!(e instanceof SyntaxError)) throw e;
                fn = made = undefined;
              }
            }
            if (!fn) {
              const ast = parseModule(code), tla = hasTopLevelAwait(ast);
              fn = { ...syncModule(url, code, ast, tla), tla };
            }
            syncCache.store(key, fn);
          }
          m = record(url, "esm", { format: f, ...fn, made, getters: null, read: (n) => () => m.getters[n]() });
          if (cov) m.covered = { src, edits: cov.edits, code };
        } else {
          throw ctx.unsupported?.("require() of a " + f + " module (" + url + ")") ?? new Error("unsupported " + f + " module " + url);
        }
      }
      sync.set(url, m);
      created.push(m);
      if (m.kind === "esm") {
        if (scc) m.scc = scc;
        m.deps = m.requests.map((spec, i) => link(resolve(spec, url, m.attributes[i]), created, undefined, m.attributes[i], scc));
      }
      return m;
    };
    // The import bindings of a linked module: getters of an object its function runs in (with).
    const importScope = (m) => {
      const scope = Object.create(null);
      for (const [local, d, name] of m.imports) {
        const dep = m.deps[d];
        let get;
        if (name === "*") get = () => namespaceOf(dep);
        else {
          const b = resolveExport(dep, name);
          if (!b || b === AMBIGUOUS) {
            const spec = JSON.stringify(m.requests[d]).slice(1, -1);
            throw new SyntaxError(dep.kind === "cjs"
              ? "Named export '" + name + "' not found. The requested module '" + spec + "' is a CommonJS module, which may not support all module.exports as named exports.\nCommonJS modules can always be imported via the default export, for example using:\n\nimport pkg from '" + spec + "';\nconst { " + name + " } = pkg;\n"
              : b ? "The requested module '" + spec + "' contains conflicting star exports for name '" + name + "'" : "The requested module '" + spec + "' does not provide an export named '" + name + "'");
          }
          get = reader(b);
        }
        Object.defineProperty(scope, local, { get, set() { throw new TypeError("Assignment to constant variable."); }, enumerable: true });
      }
      return scope;
    };
    // A top-level await is a yield of its operand (syncModule): the body runs up to the first one at once, as in the
    // engine, and on once each value settles (a promise of its end; none when it ended without awaiting).
    const stepper = (gen) => () => {
      let r = gen.next();
      if (r.done) return undefined;
      return (async () => {
        while (!r.done) {
          let v, failed = false;
          try { v = await r.value; } catch (e) { (v = e), (failed = true); }
          r = failed ? gen.throw(v) : gen.next(v);
        }
      })();
    };
    // A linked module, compiled and instantiated.
    const instantiate = (m) => {
      const scope = importScope(m);
      const filename = urlToFilename(m.url);
      const meta = Object.assign(Object.create(null), m.url.startsWith("file:") ? { dirname: filename.slice(0, filename.lastIndexOf("/")) || "/", filename } : {}, { main: mains.has(m.url), resolve: (s, p) => metaResolve(s, p, m.url), url: m.url });
      // Instrumented: positions of what runs -> the instrumented module's (its edits here) -> the file's.
      let map;
      if (m.covered) {
        const outer = coverage.positionMap(m.covered.src, m.covered.edits), inner = coverage.positionMap(m.covered.code, lineEdits(m.covered.code, m.edits));
        map = (l, c) => outer(...inner(l, c));
      }
      const gen = (m.made ?? evaluateAs(m.code, filename, m.column, map))(scope, meta, (getters) => { m.getters = getters; }, named, touch)();
      m.covered = m.edits = m.made = undefined;
      gen.next();
      m.run = stepper(gen);
      m.code = null;
    };
    // Post-order evaluation; a module already evaluating is part of a cycle among ES modules. A pending one (a cycle's
    // import the realm's engine has not evaluated: required on the way) is part of one through require().
    const evaluate = (m) => {
      const { kEvaluating, kEvaluated, kErrored } = MW();
      if (m.status === kEvaluated || m.status === kEvaluating) return;
      if (m.status === kErrored) throw m.error;
      if (m.pending) {
        if (!native.has(m.url)) throw cycleError(urlToFilename(m.url));
        m.status = kEvaluated;
        return;
      }
      // (A module of a cycle the realm's engine is to evaluate, or after its first body, not run yet: its stub runs it, in
      // its place; the error of the graph that did not get to it.)
      if (m.scc) throw m.scc.error ?? cycleError(urlToFilename(m.url));
      m.status = kEvaluating;
      try {
        for (const d of m.deps) evaluate(d);
        m.run?.();
        m.status = kEvaluated;
      } catch (e) {
        m.status = kErrored;
        m.error = e;
        throw e;
      }
    };
    const graph = (m, out = new Set()) => { if (!out.has(m)) { out.add(m); for (const d of m.deps) graph(d, out); } return out; };

    // The cascaded loader's importSyncForRequire (internal/modules/esm/loader.js), for loadESMFromCJS.
    const importSyncForRequire = (mod, filename, source, isMain, parent) => {
      const url = pathToFileURL(filename).href, parentFilename = urlToFilename(parent?.filename);
      if (isMain) mains.add(url);
      const { kEvaluating, kEvaluated } = MW();
      let m = sync.get(url) ?? nativeRecord(url, parentFilename, parent);
      if (m) {
        mod[kRequiredModuleSymbol()] = m;
        // (A module of a cycle the realm's engine is to evaluate, on that graph's way: as one evaluating; the error of the
        // graph that did not get to it.)
        if (m.scc && m.status === MW().kInstantiated) throw m.scc.error ?? cycleError(filename, parentFilename);
        if (m.status === kEvaluating) throw cycleError(filename, parentFilename);
        if (m.status !== kEvaluated && [...graph(m)].some((x) => x.tla && x.status !== kEvaluated)) throw new (errors().ERR_REQUIRE_ASYNC_MODULE)(filename, parent, undefined);
        evaluate(m);
        return { wrap: m, namespace: namespaceOf(m) };
      }
      const created = [];
      try {
        m = link(url, created, source);
        if ([...graph(m)].some((x) => x.tla && x.status !== kEvaluated)) throw new (errors().ERR_REQUIRE_ASYNC_MODULE)(filename, parent, undefined);
        for (const x of created) if (x.kind === "esm") instantiate(x);
      } catch (e) {
        // Nothing of the graph ran: a later import() loads it on the realm's engine, a later require() tries again.
        for (const x of created) sync.delete(x.url);
        throw e;
      }
      mod[kRequiredModuleSymbol()] = m;
      evaluate(m);
      return { wrap: m, namespace: namespaceOf(m) };
    };

    // The modules of m's graph whose evaluation waits for a top-level await: those with one, and those that import
    // them, directly or not (not evaluated yet).
    const asyncOf = (m) => {
      const { kEvaluated } = MW();
      const all = [...graph(m)].filter((x) => x.status !== kEvaluated), users = new Map(all.map((x) => [x, []]));
      for (const x of all) for (const d of x.deps) users.get(d)?.push(x);
      const out = new Set(all.filter((x) => x.tla)), todo = [...out];
      while (todo.length) for (const u of users.get(todo.pop())) if (!out.has(u)) (out.add(u), todo.push(u));
      return out;
    };
    // evaluate() for a graph with a top-level await (import() only): the same post-order, a module of asyncs
    // evaluated once the asynchronous ones it imports are done (a promise), the others at once, so that the ones
    // that do not wait for an await run during the walk, as in the engine's. path: the modules being walked (one
    // reached again is a cycle's, not waited for).
    const evaluateAsync = (m, asyncs, path = new Set()) => {
      const { kEvaluating, kEvaluated, kErrored } = MW();
      if (m.status === kEvaluated) return undefined;
      if (m.status === kErrored) throw m.error;
      if (m.status === kEvaluating) return path.has(m) ? undefined : m.done;
      if (!asyncs.has(m)) return void evaluate(m);
      const fail = (e) => {
        m.status = kErrored;
        m.error = e;
        throw e;
      };
      m.status = kEvaluating;
      path.add(m);
      const pending = [];
      try {
        for (const d of m.deps) {
          const p = evaluateAsync(d, asyncs, path);
          // Done already (no await on its way), or failed: no need to wait.
          if (d.status === kErrored) {
            p?.catch(() => {});
            throw d.error;
          }
          if (p && d.status !== kEvaluated) pending.push(p);
        }
      } catch (e) {
        fail(e);
      } finally {
        path.delete(m);
      }
      m.done = (async () => {
        try {
          if (pending.length) await Promise.all(pending);
          const r = m.run?.();
          if (m.tla) await r;
          m.status = kEvaluated;
        } catch (e) {
          fail(e);
        }
      })();
      return m.done;
    };

    // import() of a graph with a cycle among its ES modules (the realm's engine cannot load it, worker.js blobOf):
    // the whole graph is linked and evaluated here, as require() does, in the same order, and its modules are then
    // those of this process (a later import gets them as webpod-required:). A top-level await in it makes the
    // evaluation asynchronous (evaluateAsync); a top-level for await, not rewritten, leaves it unsupported (cause: the
    // guest runs it).
    const importCycle = async (url, cause) => {
      ctx.trace?.("esm-cycle", url);
      const created = [];
      let m;
      try {
        m = link(url, created);
        if (created.some((x) => x.forAwait)) throw cause;
        for (const x of created) if (x.kind === "esm") instantiate(x);
      } catch (e) {
        for (const x of created) sync.delete(x.url);
        throw e;
      }
      const asyncs = asyncOf(m);
      if (asyncs.size) await evaluateAsync(m, asyncs);
      else evaluate(m);
      return namespaceOf(m);
    };

    // ---- a cycle of an import graph the realm's engine loads (worker.js blobOf: a strongly connected component of the
    // graph) ----
    // Its modules are linked and instantiated here, as require()'s, and each one becomes a stub the engine evaluates
    // where it would have evaluated the module: the stub imports what the module imports, in order, but the modules of
    // the cycle on the walk's path (the edges that close it, which the engine's walk skips too), then runs the module's
    // body (__wp_scc_run) and exports its namespace's bindings (live: the facades' updates). The engine's walk over the
    // stubs is its walk over the modules: they are evaluated in its order, the cycle's in its post-order, in the same
    // pass (a top-level await of one is its stub's). So are the ES modules the engine evaluates after the cycle's first
    // body ran, before its last's (after: what a body may call there, instantiated before, as in the engine: its
    // function declarations, its vars, its namespace). Their imports of modules not of these are of the engine's
    // (pending records), evaluated before the module's body runs. A stub's exports must be known at once: a cycle whose
    // modules star-export a module the engine is to load (or with a top-level for await, or one that imports a module a
    // cycle made after it has) runs here whole instead (null: importCycle). cycle, after: worker.js's nodes, the modules'
    // wrappers (webpod-esm:) and bodies, in the order the walk was done with them (the module it reached first, last);
    // later: the nodes of the cycles made after this one.
    const SCC_LATER = {};
    const sccsMade = [];
    const sccStubs = (cycle, after, later) => {
      const bodiesOf = (nodes) => {
        const b = new Map(nodes.filter((n) => !n.url.startsWith("webpod-esm:")).map((n) => [n.url, n]));
        return nodes.length === 2 * b.size && nodes.every((n) => !n.url.startsWith("webpod-esm:") || b.has(n.url.slice(11))) ? b : null;
      };
      const mine = bodiesOf(cycle), theirs = bodiesOf(after);
      if (!mine || !theirs) return null;
      const bodies = new Map([...mine, ...theirs]);
      // (frame: the AsyncLocalStorage frame of the import that loads it, which its bodies start in.)
      const acf = ctx.acf?.enabled ? ctx.acf : null;
      const scc = { members: new Set(bodies.keys()), cycle: new Set(mine.keys()), entry: cycle.at(-1).url.slice(11), later, started: false, failed: false, error: undefined, frame: acf?.current() };
      const created = [];
      try {
        for (const u of bodies.keys()) link(u, created, undefined, undefined, scc);
        const mods = [...bodies.keys()].map((u) => sync.get(u));
        if (created.some((x) => x.forAwait) || mods.some((m) => m.stars.some((d) => m.deps[d].pending))) {
          for (const x of created) sync.delete(x.url);
          return null;
        }
        for (const x of created) if (x.kind === "esm") instantiate(x);
      } catch (e) {
        for (const x of created) sync.delete(x.url);
        if (e === SCC_LATER) return null;
        throw e;
      }
      sccsMade.push(scc);
      // (their bodies start in the cycle's frame, from their stubs: their sources' frames are not entered)
      for (const u of bodies.keys()) esmFrames.delete(u);
      const stubs = new Map();
      for (const [u, n] of bodies) {
        // Its exports' names (not their values: in their TDZ yet).
        const m = sync.get(u), ds = n.edges.filter((e) => e[1] !== "back").map((e) => e[0]), q = JSON.stringify(u);
        const names = Reflect.ownKeys(namespaceOf(m)).filter((k) => typeof k === "string");
        let text = ds.map((d) => "import " + JSON.stringify(d) + ";\n").join("") + (m.tla ? "await " : "") + "__wp_scc_run(" + q + ");\nconst __m = __wp_scc_ns(" + q + ");\n";
        // A binding of the cycle in its TDZ (one this module re-exports): undefined until the module that has it runs.
        if (names.length) {
          text += "let " + names.map((x, i) => "__e" + i).join(", ") + ";\n";
          text += "__wp_facade(() => { " + names.map((x, i) => "try { __e" + i + " = __m[" + JSON.stringify(x) + "]; } catch {}").join(" ") + " });\n";
          text += "export { " + names.map((x, i) => "__e" + i + " as " + JSON.stringify(x)).join(", ") + " };\n";
        }
        stubs.set("webpod-esm:" + u, { text, deps: ds });
      }
      return stubs;
    };
    // The first error of a cycle's module (or of one after its first body) is every one of the cycle's: theirs, its
    // error; m's too.
    const sccFailed = (scc, e, m) => {
      const { kErrored } = MW();
      Object.assign(scc, { failed: true, error: e });
      for (const u of scc.cycle) Object.assign(sync.get(u), { status: kErrored, error: e });
      if (m) Object.assign(m, { status: kErrored, error: e });
    };

    // rewrite fingerprint: begin
    const parseModule = (src) => fastParser(acorn()).parse(src, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true, allowAwaitOutsideFunction: true });
    // A native module's syntax, as its rewrite takes it: the scan's (acf-scan.js esmScan: about 4 times as fast as
    // acorn's parse), else acorn's AST ({ ast }); with its text (src) and whether it has a default export. WEBPOD_ESM_SCAN=0:
    // acorn's always.
    const syntaxOf = (src) => {
      const t0 = ctx.now();
      try {
        const s = ctx.host.env?.WEBPOD_ESM_SCAN === "0" ? null : esmScan(src);
        if (s) return { src, ast: null, ...s };
        const ast = parseModule(src);
        return { src, ast, hasDefault: hasDefaultExport(ast) };
      } finally { esmStats.parseMs += ctx.now() - t0; }
    };
    // A native module's, made for its wrapper (whether it has a default export) and kept for its body, which then
    // neither reads its file again nor scans it.
    const syntaxes = new Map();
    const syntaxFor = (url) => { let s = syntaxes.get(url); if (!s) syntaxes.set(url, (s = syntaxOf(textOf(url)))); return s; };
    const textFor = (url) => syntaxes.get(url)?.src ?? textOf(url);
    // [url, text] of the modules rewritten on the scan's syntax, which does not check it (importGraph).
    const unchecked = [];
    // node's compileSourceTextModule: the source map of a module whose ModuleWrap would have a sourceMapURL is cached
    // (NODE_V8_COVERAGE's source-map-cache, --enable-source-maps). The cache keeps an entry while an object stands for
    // the module (a ModuleWrap there): here one per URL, as long as the realm, as its modules.
    const sourceMapOwners = new Map();
    const cacheSourceMap = (url, src) => {
      const { sourceURL, sourceMapURL } = moduleSourceMaps(ctx, src, url, "module");
      if (!sourceMapURL) return false;
      let owner = sourceMapOwners.get(url);
      if (!owner) sourceMapOwners.set(url, (owner = {}));
      ctx.requireBuiltin("internal/source_map/source_map_cache").maybeCacheSourceMap(url, src, owner, false, sourceURL, sourceMapURL);
      return true;
    };
    // WEBPOD_HOST_STATS: ES modules rewritten, their length, ms (parse: the scan's or acorn's part).
    const esmStats = (ctx.esmStats = { n: 0, bytes: 0, ms: 0, parseMs: 0, readMs: 0, cached: 0, stored: 0 });
    // info (the rewrite cache's, below): gets its static dependencies ([specifier, attributes' JSON, URL]), whether it
    // has a default export and a source map.
    const rewrite = (url, src, info) => {
      const t0 = ctx.now();
      try { return rewriteTimed(url, src, info); } finally { esmStats.n++; esmStats.bytes += src.length; esmStats.ms += ctx.now() - t0; }
    };
    const rewriteTimed = (url, src, info) => {
      const map = cacheSourceMap(url, src);
      const edits = [];
      let syntax = syntaxes.get(url);
      syntaxes.delete(url);
      if (syntax?.src !== src) syntax = syntaxOf(src);
      const { ast } = syntax;
      if (!ast) unchecked.push([url, src]);
      if (info) Object.assign(info, { deps: [], hasDefault: syntax.hasDefault, sourceMap: map });
      // A module specifier (from start to end in src) and its attributes (their with { ... } to close).
      const specifier = (start, end, value, attributes, close) => {
        const dep = canonical(resolve(value, url, attributes), attributes);
        info?.deps.push([value, attributes ? JSON.stringify(attributes) : null, dep]);
        edits.push([start, end, JSON.stringify(moduleUrl(dep))]);
        // The attributes are Node's (the format they asked for is checked by its resolve and load): what the realm
        // loads is our JavaScript (a JSON module's facade), which with { type: "json" } it would refuse. Removed text
        // keeps its line breaks.
        if (attributes) edits.push([end, close, src.slice(end, close).replace(/[^\n]/g, "")]);
      };
      if (!ast) for (const x of syntax.sources) specifier(...x);
      else {
        for (const n of ast.body) {
          if ((n.type === "ImportDeclaration" || n.type === "ExportAllDeclaration" || n.type === "ExportNamedDeclaration") && n.source) {
            const attributes = attributesOf(n);
            specifier(n.source.start, n.source.end, n.source.value, attributes, attributes ? src.indexOf("}", n.attributes[n.attributes.length - 1].end) + 1 : -1);
          }
        }
      }
      if (IMPORT_CALL.test(src)) {
        const parent = JSON.stringify(url), made = (n) => functionCallee(n, parent, edits);
        const call = (start, arg, end) => { edits.push([start, arg, "__wp_import("], [end, end, ", " + parent]); };
        if (ast) walk().simple(ast, { ImportExpression: (n) => call(n.start, n.source.start, n.source.end), NewExpression: made, CallExpression: made });
        else {
          for (const x of syntax.calls) call(...x);
          for (const [start, end] of syntax.callees) edits.push([start, end, "(__wp_function(" + parent + "))"]);
        }
      }
      let out;
      // While precise coverage is on, the module is instrumented too (src/coverage.js): its additions and these edits,
      // in order (its first where both edit at a position: none of its falls inside a replaced range).
      const cov = coverage.active ? coverage.instrument(src, "module", url, acorn().parse) : null;
      let merged, acfEdits, instrumented;
      if (cov) {
        // theirs as applyFromEnd orders them (where two insert at one place, the later one first)
        const ours = cov.edits, theirs = edits.map((e, i) => [e[0], e[1], e[2], i]).sort((a, b) => a[0] - b[0] || a[1] - b[1] || b[3] - a[3]).map(([a, b, t]) => [a, b, t]);
        merged = [];
        for (let i = 0, j = 0; i < ours.length || j < theirs.length; ) merged.push(j >= theirs.length || (i < ours.length && ours[i][0] <= theirs[j][0]) ? ours[i++] : theirs[j++]);
        const parts = [];
        let at = 0;
        for (const [s, e, t] of merged) { parts.push(src.slice(at, s), t); at = e; }
        parts.push(src.slice(at));
        out = parts.join("");
        // AsyncLocalStorage across await (impl-acf.js) on the instrumented module, its edits kept for the stack's map.
        instrumented = out;
        if (ctx.acf) { acfEdits = []; out = ctx.acf.rewrite(out, { module: true, filename: url, edits: acfEdits }); }
      } else {
        // AsyncLocalStorage across await (impl-acf.js), after the edits above (an await's close goes before import()'s parent):
        // its scan's where this one had no AST.
        edits.push(...(ctx.acf?.edits(src, ast, { filename: url }) ?? []));
        out = applyFromEnd(src, edits);
      }
      // On the first line, so line numbers stay as they are.
      let pre = "__wp_esm_started(" + JSON.stringify(url) + ");";
      if (out.includes("import.meta")) {
        // (filename and dirname: a file's only, as node's initializeImportMeta)
        const filename = url.startsWith("file:") ? fileURLToPath(url) : null;
        pre += "import.meta.url=" + JSON.stringify(url) + ";" + (filename ? "import.meta.filename=" + JSON.stringify(filename) + ";import.meta.dirname=" + JSON.stringify(filename.slice(0, filename.lastIndexOf("/")) || "/") + ";" : "") + "import.meta.main=__wp_esm_main(" + JSON.stringify(url) + ");import.meta.resolve=(s,p)=>__wp_resolve(s,p," + JSON.stringify(url) + ");";
      }
      const bang = out.startsWith("#!");
      if (cov) {
        // what runs (pre, then the module rewritten) -> the instrumented module with pre -> the source
        let map = coverage.positionMap(src, [[0, 0, pre], ...(bang ? [[0, 2, "//"]] : []), ...merged]);
        if (acfEdits?.length) {
          const P = pre.length, inner = coverage.positionMap(pre + instrumented, acfEdits.map(([a, b, t]) => [a + P, b + P, t])), outer = map;
          map = (l, c) => outer(...inner(l, c));
        }
        stackSources.set(url, { name: url, column: 0, map });
      }
      return bang ? pre + "//" + out.slice(2) : pre + out;
    };
    const hasDefaultExport = (ast) => ast.body.some((n) => n.type === "ExportDefaultDeclaration" || (n.type === "ExportNamedDeclaration" && n.specifiers.some((s) => nameOf(s.exported) === "default")) || (n.type === "ExportAllDeclaration" && n.exported && nameOf(n.exported) === "default"));
    // A native module: a wrapper that re-exports its body and records the body's namespace once evaluated (under the
    // wrapper's own URL: the body's is replaced in this text by the blob's, worker.js blobOf).
    const wrapper = (url) => {
      const hit = rewriteCache.load(url), body = JSON.stringify(moduleUrl(url));
      return "import * as __wp_ns from " + body + ";\n__wp_esm_done(" + JSON.stringify("webpod-esm:" + url) + ", __wp_ns);\nexport * from " + body + ";\n" + ((hit ? hit.hasDefault : syntaxFor(url).hasDefault) ? "export { default } from " + body + ";\n" : "");
    };

    // ---- the rewrite of a big ES module (64 KB and more), kept in the AsyncLocalStorage rewrite's cache (impl-acf.js:
    // /workspace/.webpod/cache/acf/v<ACF_VERSION>, WEBPOD_ACF_CACHE) as e<ESM_REWRITE_VERSION>-<size>-<hash>:
    // pnpm 11's dist/pnpm.mjs (16 MB) is parsed in about 0.9 s. The hash: of the file's URL, size, mtime, ctime and inode
    // (a write keeps the size and an mtime set back, cp -p's, but not the ctime), and whether AsyncLocalStorage is on; a
    // hit is the rewritten text, whole (its length), once the file's first and last 4 KB are what they were and its
    // dependencies resolve to what they did (the URLs in it). Not with loader hooks (the source is theirs, not the
    // file's) nor precise coverage. ESM_REWRITE_VERSION is the rewrite's fingerprint, which scripts/build.mjs puts here
    // (scripts/rewrite-fingerprint.mjs: the AsyncLocalStorage rewrite's, this file's parts between the "rewrite
    // fingerprint" markers, node's acorn-walk). ----
    const ESM_REWRITE_VERSION = "__ESM_FINGERPRINT__";
    // The files in dir of versions other than version (named as other matches, its first group the version), but those of
    // the most recently written other version (its newest file's mtime): the rewrite caches'.
    const pruneVersions = (dir, other, version) => {
      let entries;
      try { entries = vfs.readdir(dir); } catch { return; }
      const versions = new Map();
      for (const [n, t] of entries) {
        const m = t !== "dir" && other.exec(n);
        if (!m || m[1] === version) continue;
        let mtime = 0;
        try { mtime = vfs.stat(dir + "/" + n, true).mtimeMs; } catch {}
        const v = versions.get(m[1]) ?? { mtime: 0, files: [] };
        v.mtime = Math.max(v.mtime, mtime);
        v.files.push(n);
        versions.set(m[1], v);
      }
      const kept = [...versions.values()].sort((a, b) => b.mtime - a.mtime)[0];
      for (const v of versions.values()) if (v !== kept) for (const n of v.files) try { vfs.unlink(dir + "/" + n); } catch {}
    };
    const rewriteCache = (() => {
      const MIN = 64 * 1024, PROBE = 4096, PREFIX = "e" + ESM_REWRITE_VERSION + "-";
      const loaded = new Map();
      let pruned = false;
      const cache = () => ctx.acf?.cache;
      // A read-only tree's file (pod.hostExec.addTree, npm's): its mtime is its process's start, its text the key.
      const inTree = (path) => { try { return vfs.find(path).prefix === "/"; } catch { return false; } };
      const fileOf = (url) => {
        if (!url.startsWith("file:") || !cache() || hooked() || coverage.active || evals.has(url)) return null;
        const path = fileURLToPath(url);
        let st;
        try { st = vfs.stat(path, true); } catch { return null; }
        if (st.isDir || st.size < MIN || inTree(path)) return null;
        return { path, size: st.size, key: PREFIX + st.size + "-" + cache().hash(url + "\0" + st.size + "\0" + st.mtimeMs + "\0" + st.ctimeMs + "\0" + (st.ino ?? "") + "\0" + (ctx.acf.enabled ? 1 : 0)) };
      };
      const probe = (f) => {
        const fd = vfs.open(f.path, 0, 0);
        try {
          const b = new Uint8Array(2 * PROBE);
          const n = vfs.read(fd, b, 0, PROBE, 0), m = vfs.read(fd, b, PROBE, PROBE, Math.max(0, f.size - PROBE));
          return cache().hash(td.decode(b.subarray(0, n)) + "\0" + td.decode(b.subarray(PROBE, PROBE + m)));
        } finally { vfs.close(fd); }
      };
      // A smaller module's rewrite, and a read-only tree's: in the AsyncLocalStorage rewrite's pack (impl-acf.js), by a
      // hash of its URL, its text and whether AsyncLocalStorage is on (no file's metadata: a tree's mtimes are its
      // process's start). url -> its key, until its rewrite is done.
      const keys = new Map();
      const packKeyOf = (url) => {
        if (keys.has(url)) return keys.get(url);
        let key = null;
        if (url.startsWith("file:") && cache()?.packGet && !hooked() && !coverage.active && !evals.has(url)) {
          const src = textFor(url);
          if (src.length < MIN || inTree(fileURLToPath(url))) key = PREFIX + src.length + "-" + cache().hash(url + "\0" + (ctx.acf.enabled ? 1 : 0) + "\0" + src);
        }
        keys.set(url, key);
        return key;
      };
      /** url's cached rewrite ({ text, deps, hasDefault, sourceMap, key? }) when it holds, else null. */
      const load = (url) => {
        if (loaded.has(url)) return loaded.get(url);
        const f = fileOf(url), key = f ? null : packKeyOf(url);
        let hit = null;
        const all = f ? cache().read(f.key) : key ? cache().packGet(key) : undefined;
        if (all !== undefined) {
          try {
            const nl = all.indexOf("\n"), head = JSON.parse(all.slice(0, nl));
            if (head.length === all.length - nl - 1 && (!f || head.probe === probe(f)) && head.deps.every(([spec, attrs, dep]) => { const a = attrs ? JSON.parse(attrs) : undefined; return canonical(resolve(spec, url, a), a) === dep; })) hit = { ...head, text: all.slice(nl + 1) };
          } catch {}
        }
        loaded.set(url, hit);
        return hit;
      };
      // The other versions' files, once (only names of ours: e<version>-<size>-<16 hex digits>, the e1- of before), but
      // the most recently written version's: another release's on the same workspace.
      const prune = () => {
        pruned = true;
        const dir = cache().dir();
        if (dir) pruneVersions(dir, /^\.?e([0-9a-f]+)-\d+-[0-9a-f]{16}(?:\.\d+){0,2}$/, ESM_REWRITE_VERSION);
      };
      /** url's module rewritten: from the cache, else rewritten (and kept when it is big enough). */
      const rewritten = (url) => {
        const f = fileOf(url), key = f ? null : packKeyOf(url);
        if (!f && !key) return rewrite(url, textFor(url));
        const hit = load(url);
        loaded.delete(url);
        keys.delete(url);
        if (hit) {
          for (const d of hit.deps) moduleUrl(d[2]);
          if (hit.sourceMap) cacheSourceMap(url, textOf(url));
          esmStats.cached++;
          return hit.text;
        }
        const info = {}, text = rewrite(url, textFor(url), info);
        if (!f) cache().packPut(key, JSON.stringify({ ...info, length: text.length }) + "\n" + text, true);
        else {
          cache().write(f.key, JSON.stringify({ ...info, probe: probe(f), length: text.length }) + "\n" + text);
          if (!pruned) prune();
        }
        esmStats.stored++;
        return text;
      };
      return { load, rewritten };
    })();
    // rewrite fingerprint: end

    // rewrite fingerprint: begin
    // ---- require()'s function of a big ES module (syncModule, 64 KB and more), kept with the rewrite cache's files as
    // r<ESM_REWRITE_VERSION>-<length>-<hash of its URL, whether AsyncLocalStorage is on and its text>: @emnapi/core's
    // 340 KB took 60 ms to parse and rewrite in every process and thread that loads a napi-rs wasm addon. A hit is the
    // function's text and what its link and instantiation take; its requests resolve again at each link. Not while precise
    // coverage is on (its instrumentation's edits). Its version is the ES module rewrite's fingerprint, which syncModule
    // (between its "rewrite fingerprint" markers) is part of. ----
    const syncCache = (() => {
      const MIN = 64 * 1024, PREFIX = "r" + ESM_REWRITE_VERSION + "-";
      let pruned = false;
      const cache = () => ctx.acf?.cache;
      /** The cache file's name for url's module of text src, or null when it is not kept. */
      const keyOf = (url, src) => (src.length >= MIN && cache()?.dir() ? PREFIX + src.length + "-" + cache().hash(url + "\0" + (ctx.acf.enabled ? 1 : 0) + "\0" + src) : null);
      const load = (key) => {
        const all = key ? cache().read(key) : undefined;
        if (all === undefined) return null;
        try {
          const nl = all.indexOf("\n"), head = JSON.parse(all.slice(0, nl));
          if (head.length !== all.length - nl - 1) return null;
          return { ...head, attributes: head.attributes.map((a) => a ?? undefined), locals: new Map(head.locals), indirect: new Map(head.indirect), code: all.slice(nl + 1), edits: [] };
        } catch { return null; }
      };
      // The other versions' files, once (only names of ours: r<version>-<length>-<16 hex digits>, the r1- of before), but
      // the most recently written version's, as the ES module rewrite's.
      const prune = () => {
        pruned = true;
        const dir = cache().dir();
        if (dir) pruneVersions(dir, /^\.?r([0-9a-f]+)-\d+-[0-9a-f]{16}(?:\.\d+){0,2}$/, ESM_REWRITE_VERSION);
      };
      const store = (key, fn) => {
        if (!key) return;
        const { code, edits, locals, indirect, ...rest } = fn;
        cache().write(key, JSON.stringify({ ...rest, locals: [...locals], indirect: [...indirect], length: code.length }) + "\n" + code);
        if (!pruned) prune();
      };
      return { keyOf, load, store };
    })();
    // rewrite fingerprint: end

    // AsyncLocalStorage (impl-acf.js): the frame of the import a module's source is made for (importGraph), which the
    // module enters as it starts to evaluate (its body's __wp_esm_started, a CommonJS or a required module's facade's
    // __wp_esm_frame): node evaluates an import()'s graph in the import's context. Its first import's, once.
    const NO_FRAME = {};
    // importing: the imports under way (importGraph), by the order their graphs were walked in (walks).
    let importFrame = NO_FRAME, framed = null, walks = 0;
    const importing = new Set();
    const esmFrames = new Map();
    const enterFrame = (url) => {
      if (!esmFrames.has(url)) return;
      const f = esmFrames.get(url);
      esmFrames.delete(url);
      ctx.acf?.set(f);
    };
    const source = (url) => {
      // (not a wrapper's nor a builtin's: no code of the program's, nothing that enters it)
      if (importFrame !== NO_FRAME && !url.startsWith("webpod-esm:") && !url.startsWith("webpod-builtin:")) { esmFrames.set(url, importFrame); framed.push(url); }
      if (url.startsWith("webpod-builtin:")) {
        const id = url.slice(15);
        return builtinFacade(id, Object.keys(Module()._load("node:" + id, null, false)));
      }
      const entered = "__wp_esm_frame(" + JSON.stringify(url) + ");\n";
      if (url.startsWith("webpod-cjs:")) {
        const path = fileURLToPath(url.slice(11));
        return entered + facade("__wp_require(" + JSON.stringify(path) + ")", cjsNames(path));
      }
      if (url.startsWith("webpod-required:")) {
        // Its names, not their values (a module whose evaluation threw: in their TDZ, the facade throws its error).
        const u = url.slice(16);
        return entered + namespaceFacade("__wp_required(" + JSON.stringify(u) + ")", Reflect.ownKeys(namespaceOf(sync.get(u))).filter((k) => typeof k === "string"));
      }
      // A JSON module that is no file (data:application/json,...): its value.
      if (url.startsWith("webpod-json:")) return entered + "export default JSON.parse(" + JSON.stringify(textOf(url.slice(12))) + ");\n";
      if (url.startsWith("webpod-esm:")) return wrapper(url.slice(11));
      watched(url);
      return rewriteCache.rewritten(url);
    };
    source.cycle = sccStubs;
    source.linked = (url, deps) => moduleCache.linked(url, deps);
    source.stale = (url) => moduleCache.stale(url);

    // ---- node's module cache: the cascaded loader's loadCache has a job for each native module the realm evaluates,
    // under its URL, as node's has its ModuleJob: { url, module: { getStatus(), getNamespace() }, linked } (a promise of
    // the jobs of what it imports: the modules', a stand-in { url, linked } for a builtin's, a CommonJS module's, a
    // module require() loaded), status kEvaluating from its body's start, kEvaluated once it ran, kErrored once an import
    // of its graph failed while it was evaluating. Programs that replace modules read it and evict from it with
    // Map.prototype (DeepSeek Harness's HMR, cordis's): an evicted module, once its job is not in the cache, is made again
    // from its file by the next walk that reaches it (source.stale: its blobs forgotten, its records here dropped), so an
    // import() evaluates it again and the modules that import it and stayed in the cache keep its old instance, as in
    // node. Not in it: CommonJS and JSON modules an import loads, modules of a cycle require()'s linker runs (sccStubs).
    const moduleCache = (() => {
      const { kEvaluating, kEvaluated, kErrored } = MW();
      /** URL -> its job; a module body's URL -> the URLs of what it imports (the walk's, worker.js blobOf). */
      const jobs = new Map(), imports = new Map();
      const type = lazy(() => req("internal/modules/esm/assert").kImplicitTypeAttribute);
      const loadCache = () => (hooksThread() ? undefined : cascaded().loadCache);
      const get = Map.prototype.get, set = Map.prototype.set;
      const cached = (url, job) => { const c = loadCache(); return !c || get.call(c, url)?.[type()] === job; };
      // What a walk's URL is in the cache: webpod-esm:, webpod-required: and webpod-cjs: name a file's module, webpod-
      // builtin: node's; null for a JSON module's value (webpod-json:).
      const keyOf = (u) => {
        const m = /^webpod-(esm|required|cjs|builtin|json):(.*)$/s.exec(u);
        return !m ? u : m[1] === "builtin" ? "node:" + m[2] : m[1] === "json" ? null : m[2];
      };
      const jobOf = (u) => { const url = keyOf(u); return url === null ? null : jobs.get(url) ?? { url, linked: Promise.resolve([]) }; };
      const linkedOf = (url) => Promise.resolve((imports.get(url) ?? []).map(jobOf).filter((j) => j));
      return {
        linked: (url, deps) => { if (!url.startsWith("webpod-")) imports.set(url, deps); },
        started: (url, seq) => {
          const job = { url, seq, status: kEvaluating, namespace: undefined };
          job.module = {
            url,
            getStatus: () => job.status,
            getNamespace: () => {
              if (job.status !== kEvaluated) throw new ReferenceError("the namespace of " + url + " is not available: the module did not finish evaluating");
              return job.namespace;
            },
          };
          Object.defineProperty(job, "linked", { get: () => linkedOf(url), enumerable: true });
          jobs.set(url, job);
          const c = loadCache();
          if (!c) return;
          const types = get.call(c, url) ?? { __proto__: null };
          types[type()] = job;
          set.call(c, url, types);
        },
        done: (url, ns) => { const job = jobs.get(url); if (job) { job.namespace = ns; job.status = kEvaluated; } },
        // An import's graph failed: the modules that began evaluating since seq and did not finish (another import's under
        // way too, which its own failure would mark).
        failed: (seq) => { for (const job of jobs.values()) if (job.seq > seq && job.status === kEvaluating) job.status = kErrored; },
        stale: (u) => {
          const url = keyOf(u), job = url !== null && jobs.get(url);
          if (!job || cached(url, job)) return null;
          jobs.delete(url);
          imports.delete(url);
          native.delete(url);
          nativeStarted.delete(url);
          nativeRecords.delete(url);
          syntaxes.delete(url);
          strippedText.delete(url);
          loaded.delete(url);
          if (sync.get(url)?.kind === "esm") sync.delete(url);
          return ["webpod-esm:" + url, url, "webpod-required:" + url];
        },
      };
    })();

    // The realm's import of url's graph, its modules' sources made at once (worker.js blobOf): what that throws (a cycle)
    // is thrown at once, in the caller's frame (AsyncLocalStorage: importCycle evaluates the graph in it). A SyntaxError of
    // the engine with modules in it only the scan saw: acorn's parse of them says which and why, as V8's (node's) message
    // would, as it did when it parsed them all (the other engines' messages are their own); none fails: the engine's error.
    const importGraph = (url) => {
      let p, mine, sccs;
      const started = starts, prior = [importFrame, framed], urls = [];
      importFrame = ctx.acf?.enabled ? ctx.acf.current() : NO_FRAME;
      framed = urls;
      // A link error (a SyntaxError, an export not found) evaluated none of its modules, the engine links them again for
      // the next import: where no import walked after it is under way (one that may run them), the blobs made for it are
      // forgotten (worker.js), and so are its cycles' records, for the next to make them again, with its frame
      //.
      const walk = ++walks;
      const unran = () => {
        if (starts !== started || sccs.some((scc) => scc.started) || [...importing].some((w) => w > walk)) return false;
        for (const scc of sccs) for (const u of scc.members) sync.delete(u);
        return true;
      };
      importing.add(walk);
      try { p = ctx.host.importModule(url, source, unran); } catch (e) {
        importing.delete(walk);
        // No blobs for it (a cycle that has no stubs: importCycle runs the graph; a SyntaxError): the cycles made before
        // that one never load, their modules are linked again by what imports or requires them next; its modules'
        // frames are not entered.
        for (const scc of sccsMade) for (const u of scc.members) sync.delete(u);
        for (const u of urls) esmFrames.delete(u);
        throw e;
      } finally { [importFrame, framed] = prior; mine = unchecked.splice(0); sccs = sccsMade.splice(0); }
      // The cycles made for it that it did not get to, once its evaluation began (a module before them threw): their
      // modules' error is that one. (The frames of its modules that did not start: none.)
      p = p.then((ns) => { importing.delete(walk); return ns; }, (e) => {
        importing.delete(walk);
        if (starts > started) for (const scc of sccs) if (!scc.started) sccFailed(scc, e);
        moduleCache.failed(started);
        for (const u of urls) esmFrames.delete(u);
        throw e;
      });
      return !mine.length ? p : p.catch((e) => {
        if (e instanceof SyntaxError) for (const [, src] of mine) try { parseModule(src); } catch (x) { if (x instanceof SyntaxError) throw x; }
        throw e;
      });
    };

    const g = globalThis;
    g.__wp_builtin = (id) => Module()._load("node:" + id, null, false);
    g.__wp_builtin_own = ownValue;
    g.__wp_builtin_synced = (f) => { builtinSyncs.push(f); };
    g.__wp_require = (path) => Module()._load(path, null, false);
    g.__wp_resolve = (specifier, parentURL, base) => metaResolve(specifier, parentURL, base);
    g.__wp_required = (url) => { const m = sync.get(url); evaluate(m); return namespaceOf(m); };
    // A cycle's module's body (or one's after its first body), from its stub (sccStubs), its imports evaluated (the
    // values of its CommonJS ones taken): the cycle's modules are evaluating from the first body's run on, evaluated once
    // the one the walk reached first ran; one after is evaluated once it ran. The first error of one is every one's of
    // the cycle (sccFailed).
    g.__wp_scc_run = (url) => {
      const { kEvaluating, kEvaluated } = MW();
      const m = sync.get(url), scc = m.scc, mine = scc.cycle.has(url);
      if (mine && scc.failed) throw scc.error;
      if (!scc.started) { scc.started = true; for (const u of scc.cycle) sync.get(u).status = kEvaluating; }
      if (!mine) m.status = kEvaluating;
      const fail = (e) => { sccFailed(scc, e, mine ? null : m); throw e; };
      const done = () => {
        touch();
        if (!mine) m.status = kEvaluated;
        else if (url === scc.entry) for (const u of scc.cycle) sync.get(u).status = kEvaluated;
      };
      const acf = ctx.acf?.enabled ? ctx.acf : null, prior = acf?.current();
      let r;
      try {
        for (const d of m.deps) if (d.kind === "cjs" && d.status !== kEvaluated) evaluate(d);
        // What it imports and re-exports of the engine's modules (evaluated now), checked as the link checks the rest.
        const missing = [...m.imports.map(([, d, name]) => [d, name]), ...m.indirect.values()].find(([d, name]) => m.deps[d].pending && name !== "*" && !(name in pendingNs(m.deps[d].url)));
        if (missing) throw new SyntaxError("The requested module '" + JSON.stringify(m.requests[missing[0]]).slice(1, -1) + "' does not provide an export named '" + missing[1] + "'");
        acf?.set(scc.frame);
        r = m.run();
      } catch (e) { fail(e); } finally { acf?.set(prior); }
      if (r) return r.then(done, fail);
      done();
      return undefined;
    };
    g.__wp_scc_ns = (url) => namespaceOf(sync.get(url));
    g.__wp_esm_started = (url) => { nativeStarted.add(url); starts++; moduleCache.started(url, starts); enterFrame(url); };
    g.__wp_esm_frame = enterFrame;
    g.__wp_esm_done = (url, ns) => { native.set(url.slice(11), ns); moduleCache.done(url.slice(11), ns); };
    g.__wp_esm_main = (url) => mains.has(url);
    // main: the process's entry point (the cascaded loader's import with isEntryPoint, boot.js routeEsmLoader), whose
    // import.meta.main is true.
    g.__wp_import = async (specifier, parent, options, main = false) => {
      ctx.loop.ref();
      try {
        // Only with: V8 ignores assert (removed with import assertions, node 22).
        const attributes = options?.with;
        const url = canonical(resolve(String(specifier), toParentURL(parent), attributes), attributes);
        if (main && url.startsWith("webpod-esm:")) mains.add(url.slice(11));
        // The namespace require() returns too: that of a module it loaded, or the body's of a native one.
        if (url.startsWith("webpod-required:")) return g.__wp_required(url.slice(16));
        let ns;
        try {
          ns = await importGraph(moduleUrl(url));
        } catch (e) {
          if (!e?.esmCycle) throw e;
          return await importCycle(url.slice(11), e);
        }
        return (url.startsWith("webpod-esm:") && native.get(url.slice(11))) || ns;
      } finally { ctx.loop.unref(); }
    };

    // The cascaded loader's eval(source, url) (evalModuleEntryPoint: --input-type=module -e / --eval of module syntax):
    // that source as the module at url, imported as any other.
    const evalModule = async (text, url, isEntryPoint = false) => {
      evals.set(url, String(text));
      if (isEntryPoint) mains.add(url);
      ctx.loop.ref();
      try {
        return { __proto__: null, namespace: await importGraph(moduleUrl("webpod-esm:" + url)) };
      } finally { ctx.loop.unref(); }
    };

    // Scripts: import(x) -> __wp_import(x, <parent>), so it follows Node's rules instead of resolving against the
    // Worker's URL. Only sources that seem to contain one are looked at: by the scan (esmScan: rolldown's 300 KB
    // napi-rs loader, babel's), else acorn's parse, a source that does not parse being left as it is.
    // parent: a JS expression (CommonJS: __filename), or none (the cwd, as for node's eval and Function code).
    // out: gets the edits ([start, end, text] of src, in order). dyn: parent is a vm script's key for __wp_dyn (node's
    // callback for its import()), and its Function( is not rewritten.
    const rewriteScript = (src, parent, out, dyn = false) => {
      if (!IMPORT_CALL.test(src)) return src;
      const edits = [];
      // Without a parent, undefined in its place: import(x, options) keeps its options.
      const call = (start, arg, end) => { edits.push([start, arg, dyn ? "__wp_dyn(" : "__wp_import("], [end, end, ", " + (parent ?? "undefined")]); };
      const scanned = ctx.host.env?.WEBPOD_ESM_SCAN === "0" ? null : esmScan(src);
      if (scanned) {
        for (const x of scanned.calls) call(...x);
        if (parent && !dyn) for (const [start, end] of scanned.callees) edits.push([start, end, "(__wp_function(" + parent + "))"]);
      } else {
        let ast;
        try { ast = fastParser(acorn()).parse(src, { ecmaVersion: "latest", sourceType: "script", allowHashBang: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true }); } catch { return src; }
        const made = (n) => { if (!dyn) functionCallee(n, parent, edits); };
        walk().simple(ast, { ImportExpression: (n) => call(n.start, n.source.start, n.source.end), NewExpression: made, CallExpression: made });
      }
      // out: the edits in the order applyFromEnd makes them (by position; at one place, the last one first).
      out?.push(...edits.map((e, i) => [e, i]).sort((a, b) => a[0][0] - b[0][0] || a[0][1] - b[0][1] || b[1] - a[1]).map(([e]) => e));
      src = applyFromEnd(src, edits);
      return src;
    };
    const rewriteCJS = (src, out) => rewriteScript(src, "__filename", out);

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
    const construct = (args, referrer, newTarget) => {
      if (!args.length) return Reflect.construct(NativeFunction, args, newTarget);
      const make = (body) => {
        const a = [...args];
        if (IMPORT_CALL.test(body)) {
          const file = typeof referrer === "function" ? referrer() : referrer;
          body = rewriteScript(body, file ? JSON.stringify(file) : undefined);
        }
        a[a.length - 1] = body;
        return Reflect.construct(NativeFunction, a, newTarget);
      };
      const body = String(args[args.length - 1]);
      return ctx.acf ? ctx.acf.compile(body, undefined, make) : make(body);
    };
    const HookedFunction = function Function(...args) {
      return construct(args, () => callerFile() ?? scripts[scripts.length - 1], new.target ?? NativeFunction);
    };
    g.__wp_function = (parent) => function Function(...args) {
      return construct(args, parent.startsWith("file:") ? fileURLToPath(parent) : parent, NativeFunction);
    };
    Object.defineProperty(HookedFunction, "prototype", { value: NativeFunction.prototype });
    Object.defineProperty(g, "Function", { value: HookedFunction, writable: true, configurable: true, enumerable: false });
    Object.defineProperty(NativeFunction.prototype, "constructor", { value: HookedFunction, writable: true, configurable: true, enumerable: false });
    // ---- vm.SourceTextModule and vm.SyntheticModule (module_wrap's ModuleWrap, --experimental-vm-modules) ----
    // A vm module is a record as require()'s (syncModule, importScope, resolveExport, namespaceOf, evaluate), but its
    // dependencies are the records the program links it to, and it is none of the process's modules (not in sync, nor in
    // node's loadCache). In a vm context its function runs in the context's scopes (impl-vm.js), as the context's
    // scripts. Its import() calls node's callback (__wp_dyn) with the module's host-defined option, as V8 does, so that
    // the program's importModuleDynamically gets it; its import.meta is made at its first use, by node's
    // initializeImportMeta (the program's). Not: timeout and breakOnSigint, cached data, source phase imports, a top-level
    // for await.
    /** __wp_dyn's keys: a vm module's or a vm script's { id: its host-defined option, name: its URL or file name }; one
     * only for a source with an import(). Held as long as the process: the code compiled with a key may outlive its
     * Script (a function a REPL cell kept), as V8's code keeps its host-defined options (and node's registry for them). */
    const dyns = [];
    const dynKey = (id, name) => String(dyns.push({ id, name }) - 1);
    g.__wp_dyn = async (specifier, key, options) => {
      const { id, name } = dyns[key], phase = MW().kEvaluationPhase;
      const attributes = options?.with ?? { __proto__: null };
      const callback = ctx.esmCallbacks.importModuleDynamically;
      // (node 24's takes the import's phase)
      return phase !== undefined ? callback(id, String(specifier), phase, attributes, name) : callback(id, String(specifier), attributes, name);
    };
    // A vm Script's or compileFunction's import(), by its host-defined option (node's vm's): node's default loader's for the
    // main context's (USE_MAIN_CONTEXT_DEFAULT_LOADER) and node's own scripts', as before; else node's callback (the
    // program's importModuleDynamically, or node's error without one). A rewrite for covered (impl-misc.js).
    const scriptImports = (id, filename) => {
      const S = ctx.perIsolateSymbols;
      if (typeof id !== "symbol" || id === S.vm_dynamic_import_main_context_default || id === S.vm_dynamic_import_default_internal) {
        const parent = typeof filename === "string" && filename.startsWith("/") ? JSON.stringify(filename) : undefined;
        return (src, edits) => rewriteScript(src, parent, edits);
      }
      let key;
      return (src, edits) => (IMPORT_CALL.test(src) ? rewriteScript(src, (key ??= dynKey(id, filename)), edits, true) : src);
    };
    const kContext = ctx.privateSymbols.contextify_context_private_symbol;
    const vmModules = {
      create(wrap, url, context, a, b, c, d) {
        const { kUninstantiated } = MW();
        let scopes;
        if (context !== undefined && !(scopes = context[kContext]?.scopes)) throw ctx.unsupported("vm modules in this context");
        if (typeof a !== "string") {
          // A SyntheticModule: its export names and evaluation steps, called with the wrap as this, as node's.
          const values = Object.create(null), steps = b;
          return record(url, "synthetic", { status: kUninstantiated, names: [...a], values, read: (n) => () => values[n], run: () => { Reflect.apply(steps, wrap, []); } });
        }
        // (d: node's own modules' host-defined option, compileSourceTextModule's; else V8's, one per module)
        const id = typeof d === "symbol" ? d : Symbol(url);
        Object.defineProperty(wrap, ctx.privateSymbols.host_defined_option_symbol, { value: id });
        const ast = parseModule(a), tla = hasTopLevelAwait(ast), fn = syncModule(url, a, ast, tla, null, IMPORT_CALL.test(a) ? dynKey(id, url) : undefined);
        if (fn.forAwait) throw ctx.unsupported("a top-level for await in a vm module");
        const m = record(url, "esm", { ...fn, tla, status: kUninstantiated, wrap, id, scopes, lineOffset: b ?? 0, columnOffset: c ?? 0, getters: null, read: (n) => () => m.getters[n]() });
        return m;
      },
      link(m, deps) { m.deps = deps; },
      // root's graph: the modules not instantiated yet, once all their imports resolve (else none, the error thrown).
      instantiate(root) {
        const { kUninstantiated, kInstantiated } = MW();
        const fresh = [...graph(root)].filter((x) => x.status === kUninstantiated);
        for (const x of fresh) if (x.kind === "esm" && x.deps.length !== x.requests.length) throw new (errors().ERR_VM_MODULE_LINK_FAILURE)("request for '" + x.requests[x.deps.length] + "' is not linked");
        const scopes = new Map(fresh.filter((x) => x.kind === "esm").map((x) => [x, importScope(x)]));
        for (const x of fresh) {
          if (x.kind === "esm") vmCompile(x, scopes.get(x));
          x.status = kInstantiated;
        }
      },
      evaluate(m, timeout, breakOnSigint) {
        const { kEvaluating, kEvaluated, kErrored } = MW();
        try {
          if ((typeof timeout === "number" && timeout > 0) || breakOnSigint) throw ctx.unsupported("vm modules' timeout and breakOnSigint (a host process cannot stop a running module)");
          if (m.status === kErrored) throw m.error;
          if (m.status === kEvaluated) return Promise.resolve();
          if (m.status === kEvaluating) return Promise.resolve(m.done).then(() => undefined);
          const asyncs = asyncOf(m);
          if (!asyncs.size) {
            evaluate(m);
            return Promise.resolve();
          }
          return Promise.resolve(evaluateAsync(m, asyncs)).then(() => undefined);
        } catch (e) {
          return Promise.reject(e);
        }
      },
      requests(m) {
        const phase = MW().kEvaluationPhase;
        return m.kind !== "esm" ? [] : m.requests.map((specifier, i) => ({ specifier, attributes: Object.assign(Object.create(null), m.attributes[i]), ...(phase !== undefined ? { phase } : {}) }));
      },
      namespace: (m) => namespaceOf(m),
      // Suspended at a top-level await: evaluated, as V8 says of a module evaluating asynchronously.
      status: (m) => (m.status === MW().kEvaluating && m.done ? MW().kEvaluated : m.status),
      setExport(m, name, value) {
        if (!m.names.includes(name)) throw new ReferenceError("Export '" + name + "' is not defined in module");
        m.values[name] = value;
      },
      hasAsyncGraph: (m) => [...graph(m)].some((x) => x.tla),
    };
    // A vm module's function: compiled in its context's scopes (with lineOffset and columnOffset in its stacks), its
    // import.meta made at first use, its function declarations hoisted.
    const vmCompile = (m, scope) => {
      let meta;
      Object.defineProperty(scope, "__wp_meta", { get: () => { if (!meta) { meta = Object.create(null); ctx.esmCallbacks.initializeImportMeta?.(m.id, meta, m.wrap); } return meta; } });
      let code = m.code, column = m.column;
      if (m.scopes) {
        const head = "(function (__wp_vm_free, __wp_vm_global, __wp_vm_lex) { with (__wp_vm_free) with (__wp_vm_global) with (__wp_vm_lex) return ";
        code = head + code + "; })";
        column += head.length;
      }
      const { lineOffset, columnOffset } = m;
      let made = evaluateAs(code, m.url, column, lineOffset || columnOffset ? (l, c) => [l + lineOffset, l === 1 ? c + columnOffset : c] : undefined);
      if (m.scopes) made = made(...m.scopes.slice(0, 3));
      const gen = made(scope, undefined, (getters) => { m.getters = getters; }, named, touch)();
      gen.next();
      m.run = stepper(gen);
      m.code = m.edits = undefined;
    };

    // module.register was called (boot.js routeEsmLoader): its hooks run on node's hooks thread from now on.
    const customize = () => { customized = true; };
    return { source, resolve, rewriteCJS, rewriteScript, scriptImports, vmModules, scripts, importModule: g.__wp_import, evalModule, importSyncForRequire, createRequiredModuleFacade, customize };
  },
});
