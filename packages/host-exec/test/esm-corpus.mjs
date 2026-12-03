#!/usr/bin/env node
// The ES module scan's correctness check on a corpus: every.js /.mjs /.cjs file under the given directories
// (node_modules, say), scanned by src/acf-scan.js's esmScan; where it does not give up, what impl-esm.js's rewrite takes
// from acorn's AST, to the position (any other is a bug): of one that parses as a module the specifiers of the imports
// and exports from with their attributes, whether there is a default export, the import() calls (the scan's first
// argument keeps its parentheses, acorn's does not: those are counted apart) and the Function callees; of a script
// (rewriteScript's), the import() calls and the Function callees. And esmSyncScan's (require()'s modules, syncModule's):
// of a module without a top-level await, what syncModule takes from acorn's AST (its imports, its exports, what it
// re-exports) and the function it makes, the same but for spaces (an export default's expression closed before a comment
// between it and its semicolon, acorn's after: counted apart); the scan's function compiles.
// Prints the counts, the reasons it gave up and the speed.   node test/esm-corpus.mjs <dir>...
import { readdirSync, readFileSync, lstatSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { esmScan, esmSyncScan, esmScanFailed } from "../src/acf-scan.js";

const { version } = createRequire(import.meta.url)("../node-version.json");
const nodeSrc = process.env.NODE_SRC || join(process.env.WEBPOD_CACHE_DIR || join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "webpod"), "node-src", "v" + version);
const acorn = await import(join(nodeSrc, "deps/acorn/acorn/dist/acorn.mjs"));
const walk = await import(join(nodeSrc, "deps/acorn/acorn-walk/dist/walk.mjs"));
const parse = (code) => acorn.parse(code, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true, allowAwaitOutsideFunction: true });
const parseScript = (code) => acorn.parse(code, { ecmaVersion: "latest", sourceType: "script", allowHashBang: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true });
const nameOf = (n) => (n.type === "Identifier" ? n.name : n.value);
const attributesOf = (n) => (n.attributes?.length ? Object.fromEntries(n.attributes.map((a) => [nameOf(a.key), a.value.value])) : undefined);
const hasDefaultExport = (ast) => ast.body.some((n) => n.type === "ExportDefaultDeclaration" || (n.type === "ExportNamedDeclaration" && n.specifiers.some((s) => nameOf(s.exported) === "default")) || (n.type === "ExportAllDeclaration" && n.exported && nameOf(n.exported) === "default"));
const fromAst = (src, ast) => {
  const sources = [], calls = [], callees = [];
  for (const n of ast.body) {
    if ((n.type === "ImportDeclaration" || n.type === "ExportAllDeclaration" || n.type === "ExportNamedDeclaration") && n.source) {
      const a = attributesOf(n);
      sources.push([n.source.start, n.source.end, n.source.value, a, a ? src.indexOf("}", n.attributes[n.attributes.length - 1].end) + 1 : -1]);
    }
  }
  const made = (n) => { if (n.callee.type === "Identifier" && n.callee.name === "Function") callees.push([n.callee.start, n.callee.end]); };
  walk.simple(ast, { ImportExpression: (n) => calls.push([n.start, n.source.start, n.source.end]), NewExpression: made, CallExpression: made });
  const by = (a, b) => a[0] - b[0];
  return { sources, hasDefault: hasDefaultExport(ast), calls: calls.sort(by), callees: callees.sort(by) };
};
// ---- syncModule's (impl-esm.js), but for AsyncLocalStorage's edits and a top-level await's ----
const DEFAULT_HEAD = /^export(?:\s|\/\*[\s\S]*?\*\/|\/\/.*)*default/;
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
const hasTopLevelAwait = (ast) => {
  let found = false;
  walk.recursive(ast, null, { Function() {}, AwaitExpression() { found = true; }, ForOfStatement(n, st, c) { if (n.await) found = true; else walk.base.ForOfStatement(n, st, c); } });
  return found;
};
const applyFromEnd = (src, edits) => {
  const sorted = edits.map((e, i) => [e[0], e[1], e[2], i]).sort((a, b) => a[0] - b[0] || a[1] - b[1] || b[3] - a[3]);
  const parts = [];
  let at = 0;
  for (const [s, e, t] of sorted) { parts.push(src.slice(at, s), t); at = e; }
  parts.push(src.slice(at));
  return parts.join("");
};
const syncModule = (src, ast, scanned) => {
  const parent = '"file:///m.mjs"', edits = [], requests = [], attributes = [], imports = [], locals = new Map(), indirect = new Map(), stars = [];
  const request = (spec, a) => {
    const key = JSON.stringify(a ?? {});
    const i = requests.findIndex((x, j) => x === spec && JSON.stringify(attributes[j] ?? {}) === key);
    if (i >= 0) return i;
    attributes.push(a);
    return requests.push(spec) - 1;
  };
  let namedLater = "";
  const IMPORT_CALL = /\bimport\s*\(/;
  if (scanned) {
    const d = scanned.sources.map(([, , spec, a]) => request(spec, a));
    for (const [l, i, name] of scanned.imports) imports.push([l, d[i], name]);
    for (const [e, l] of scanned.locals) locals.set(e, l);
    for (const [e, i, name] of scanned.indirect) indirect.set(e, [d[i], name]);
    for (const i of scanned.stars) stars.push(d[i]);
    edits.push(...scanned.edits);
    if (scanned.namedLater) namedLater = "__wp_named(__wp_default);";
    if (IMPORT_CALL.test(src)) {
      for (const [start, arg, end] of scanned.calls) edits.push([start, arg, "__wp_import("], [end, end, ", " + parent]);
      for (const [start, end] of scanned.callees) edits.push([start, end, "(__wp_function(" + parent + "))"]);
    }
  }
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
        const head = d.type === "FunctionDeclaration" ? /^(?:async\s+)?function\s*(?:\*\s*)?/.exec(src.slice(d.start))[0].length : 5;
        locals.set("default", "__wp_default");
        blank(n.start, d.start);
        edits.push([d.start + head, d.start + head, " __wp_default "]);
        if (d.type === "FunctionDeclaration") namedLater = "__wp_named(__wp_default);";
        else edits.push([d.end, d.end, ";__wp_named(__wp_default);"]);
      } else {
        const anonymous = (d.type === "ArrowFunctionExpression" || d.type === "FunctionExpression" || d.type === "ClassExpression") && !d.id;
        locals.set("default", "__wp_default");
        const head = DEFAULT_HEAD.exec(src.slice(n.start, d.start))[0].length, end = src[n.end - 1] === ";" ? n.end - 1 : n.end;
        edits.push([n.start, n.start + head, "const __wp_default = ("], [end, end, ");" + (anonymous ? "__wp_named(__wp_default);" : "")]);
      }
    }
  }
  if (ast) {
    const made = (n) => { if (n.callee.type === "Identifier" && n.callee.name === "Function") edits.push([n.callee.start, n.callee.end, "(__wp_function(" + parent + "))"]); };
    const meta = (n) => { if (n.meta.name === "import") edits.push([n.start, n.end, "__wp_meta"]); };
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
    walk.simple(ast, IMPORT_CALL.test(src) ? {
      MetaProperty: meta, AssignmentExpression: assigned, UpdateExpression: assigned, ForOfStatement: looped, ForInStatement: looped,
      ImportExpression: (n) => { edits.push([n.start, n.source.start, "__wp_import("], [n.source.end, n.source.end, ", " + parent]); },
      NewExpression: made, CallExpression: made,
    } : { MetaProperty: meta, AssignmentExpression: assigned, UpdateExpression: assigned, ForOfStatement: looped, ForInStatement: looped });
    edits.push(...late);
  }
  let body = applyFromEnd(src, edits);
  if (body.startsWith("#!")) body = "//" + body.slice(2);
  const getters = [...locals].map(([e, l]) => JSON.stringify(e) + ": () => " + l).join(", ");
  const head = "(function (__wp_scope, __wp_meta, __wp_exports, __wp_named, __wp_touch) { with (__wp_scope) return function* () { \"use strict\"; __wp_exports({ " + getters + " }); " + namedLater + "yield; ";
  return { requests, attributes, imports, locals: [...locals], indirect: [...indirect], stars, code: head + body + "\n}; })" };
};
const sync = { modules: 0, tla: 0, scanned: 0, same: 0, comments: 0, gaveUp: {}, differ: [], notCompiled: [], scanMs: 0 };
const syncCheck = (p, src, ast) => {
  sync.modules++;
  if (hasTopLevelAwait(ast)) { sync.tla++; return; }
  const t0 = performance.now();
  const s = esmSyncScan(src);
  sync.scanMs += performance.now() - t0;
  if (!s) { (sync.gaveUp[esmScanFailed] ??= []).push(p); return; }
  sync.scanned++;
  const got = syncModule(src, null, s), want = syncModule(src, ast, null);
  try { new Function("return " + got.code); } catch (e) { sync.notCompiled.push(p + ": " + e.message); }
  const j = (x) => JSON.stringify(x), sorted = (a) => [...a].sort((x, y) => (j(x) < j(y) ? -1 : 1));
  for (const k of ["requests", "attributes", "imports", "stars"]) if (j(got[k]) !== j(want[k])) { sync.differ.push(p + ": " + k + " scan " + j(got[k]).slice(0, 300) + " acorn " + j(want[k]).slice(0, 300)); return; }
  for (const k of ["locals", "indirect"]) if (j(sorted(got[k])) !== j(sorted(want[k]))) { sync.differ.push(p + ": " + k + " scan " + j(got[k]).slice(0, 300) + " acorn " + j(want[k]).slice(0, 300)); return; }
  const flat = (c) => c.replace(/\s+/g, "");
  if (flat(got.code) === flat(want.code)) { sync.same++; return; }
  // export default x /* c */; acorn's end is after the comment: the same with the scan's closed there.
  const def = s.edits.find((e) => e[2].startsWith(");") && e[0] === e[1]);
  if (def) {
    const at = src.indexOf(";", def[0]), between = src.slice(def[0], at);
    if (at > 0 && /^(\s|\/\*[\s\S]*?\*\/|\/\/.*)+$/.test(between) && flat(syncModule(src, null, { ...s, edits: s.edits.map((e) => (e === def ? [at, at, e[2]] : e)) }).code) === flat(want.code)) { sync.comments++; return; }
  }
  const a = flat(got.code), b = flat(want.code);
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  sync.differ.push(p + ": code at " + i + " scan " + j(a.slice(Math.max(0, i - 80), i + 80)) + " acorn " + j(b.slice(Math.max(0, i - 80), i + 80)));
};
const stats = { files: 0, modules: 0, scripts: 0, bytes: 0, scanned: 0, same: 0, parens: 0, gaveUp: {}, differ: [], parseMs: 0, scanMs: 0 };
const check = (p) => {
  const src = readFileSync(p, "utf8");
  stats.files++;
  let t0 = performance.now(), ast, script = false;
  try { ast = parse(src); } catch { try { ast = parseScript(src); script = true; } catch { return; } }
  stats.parseMs += performance.now() - t0;
  if (script) stats.scripts++; else { stats.modules++; syncCheck(p, src, ast); }
  stats.bytes += src.length;
  t0 = performance.now();
  const s = esmScan(src);
  stats.scanMs += performance.now() - t0;
  if (!s) { (stats.gaveUp[esmScanFailed] ??= []).push(p); return; }
  stats.scanned++;
  const want = fromAst(src, ast);
  const got = { ...s, calls: [...s.calls].sort((a, b) => a[0] - b[0]), callees: [...s.callees].sort((a, b) => a[0] - b[0]) };
  // A script: what rewriteScript takes.
  if (script) { delete want.sources; delete want.hasDefault; delete got.sources; delete got.hasDefault; }
  const j = (x) => JSON.stringify(x);
  if (j(got) === j(want)) { stats.same++; return; }
  // import((x)): acorn's argument without its parentheses.
  const unparen = got.calls.map(([a, b, e]) => { while (src[b] === "(" && src[e - 1] === ")") { b++; e--; while (/\s/.test(src[b])) b++; while (/\s/.test(src[e - 1])) e--; } return [a, b, e]; });
  if (j({ ...got, calls: unparen }) === j(want)) { stats.parens++; return; }
  for (const k of ["sources", "hasDefault", "calls", "callees"]) if (k in want && j(got[k]) !== j(want[k])) stats.differ.push(p + ": " + k + " scan " + j(got[k]).slice(0, 300) + " acorn " + j(want[k]).slice(0, 300));
};
const walkDir = (dir) => {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n), st = lstatSync(p);
    if (st.isDirectory()) walkDir(p);
    else if (st.isFile() && /\.[cm]?js$/.test(n)) check(p);
  }
};
for (const d of process.argv.slice(2)) walkDir(d);
const mb = (stats.bytes / 1e6).toFixed(1);
console.log(stats.files + " files, " + stats.modules + " parse as modules, " + stats.scripts + " as scripts only (" + mb + " MB): scanned " + stats.scanned + ", the same " + stats.same + " (+" + stats.parens + " with import((x))), differ " + stats.differ.length);
console.log("gave up: " + JSON.stringify(Object.fromEntries(Object.entries(stats.gaveUp).map(([k, v]) => [k, v.length]))));
for (const [k, v] of Object.entries(stats.gaveUp)) console.log("  " + k + ": " + v.slice(0, 5).join(" "));
console.log("acorn " + stats.parseMs.toFixed(0) + " ms, scan " + stats.scanMs.toFixed(0) + " ms");
for (const d of stats.differ.slice(0, 40)) console.log("DIFFER " + d);
console.log("sync: " + sync.modules + " modules, " + sync.tla + " with a top-level await: scanned " + sync.scanned + ", the same " + sync.same + " (+" + sync.comments + " but comments), differ " + sync.differ.length + ", not compiled " + sync.notCompiled.length + ", scan " + sync.scanMs.toFixed(0) + " ms");
console.log("sync gave up: " + JSON.stringify(Object.fromEntries(Object.entries(sync.gaveUp).map(([k, v]) => [k, v.length]))));
for (const [k, v] of Object.entries(sync.gaveUp)) console.log("  " + k + ": " + v.slice(0, 5).join(" "));
for (const d of sync.differ.slice(0, 40)) console.log("SYNC DIFFER " + d);
for (const d of sync.notCompiled.slice(0, 20)) console.log("SYNC NOT COMPILED " + d);
if (stats.differ.length || sync.differ.length || sync.notCompiled.length) process.exitCode = 1;
