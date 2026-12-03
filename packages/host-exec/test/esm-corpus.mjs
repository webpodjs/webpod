#!/usr/bin/env node
// The ES module scan's correctness check on a corpus: every.js /.mjs /.cjs file under the given directories
// (node_modules, say), scanned by src/acf-scan.js's esmScan; where it does not give up, what impl-esm.js's rewrite takes
// from acorn's AST, to the position (any other is a bug): of one that parses as a module the specifiers of the imports
// and exports from with their attributes, whether there is a default export, the import() calls (the scan's first
// argument keeps its parentheses, acorn's does not: those are counted apart) and the Function callees; of a script
// (rewriteScript's), the import() calls and the Function callees.
// Prints the counts, the reasons it gave up and the speed.   node test/esm-corpus.mjs <dir>...
import { readdirSync, readFileSync, lstatSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { esmScan, esmScanFailed } from "../src/acf-scan.js";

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
const stats = { files: 0, modules: 0, scripts: 0, bytes: 0, scanned: 0, same: 0, parens: 0, gaveUp: {}, differ: [], parseMs: 0, scanMs: 0 };
const check = (p) => {
  const src = readFileSync(p, "utf8");
  stats.files++;
  let t0 = performance.now(), ast, script = false;
  try { ast = parse(src); } catch { try { ast = parseScript(src); script = true; } catch { return; } }
  stats.parseMs += performance.now() - t0;
  if (script) stats.scripts++; else stats.modules++;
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
if (stats.differ.length) process.exitCode = 1;
