#!/usr/bin/env node
// The await rewrite's correctness check on a corpus (R2 §1.4): every .js / .mjs / .cjs file under the given
// directories (node_modules, say) rewritten by src/acf-rewrite.js, then parsed again; any that no longer parses is a
// bug, and so is one whose awaits are not all still awaits (`await[a]` rewritten to the call `await__wp_acf.t(...)`).
// And by src/acf-scan.js: where it does not give up, the same text as acorn's, to the byte (any other is a bug).
// Prints the counts, the size growth and the speed.   node test/acf-corpus.mjs <dir>...
import { readdirSync, readFileSync, lstatSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { ACF_HINT, acfEdits, applyEdits } from "../src/acf-rewrite.js";
import { acfScan, acfScanFailed } from "../src/acf-scan.js";

const { version } = createRequire(import.meta.url)("../node-version.json");
const nodeSrc = process.env.NODE_SRC || join(process.env.WEBPOD_CACHE_DIR || join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "webpod"), "node-src", "v" + version);
const acorn = await import(join(nodeSrc, "deps/acorn/acorn/dist/acorn.mjs"));
const parse = (code, module) => acorn.parse(code, { ecmaVersion: "latest", sourceType: module ? "module" : "script", allowHashBang: true, allowReturnOutsideFunction: !module, allowAwaitOutsideFunction: module });
const stats = { files: 0, bytes: 0, candidates: 0, rewritten: 0, unparsed: 0, broken: [], growth: 0, ms: 0, scanMs: 0, scanned: 0, gaveUp: {}, differ: [] };
const awaits = (n) => {
  if (!n || typeof n !== "object") return 0;
  if (Array.isArray(n)) return n.reduce((s, x) => s + awaits(x), 0);
  let s = n.type === "AwaitExpression" ? 1 : 0;
  for (const k in n) if (k !== "type" && n[k] && typeof n[k] === "object") s += awaits(n[k]);
  return s;
};
const walk = (dir) => {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n), st = lstatSync(p);
    if (st.isDirectory()) walk(p);
    else if (st.isFile() && /\.(c|m)?js$/.test(n)) check(p);
  }
};
const check = (p) => {
  const src = readFileSync(p, "utf8");
  stats.files++; stats.bytes += src.length;
  if (!ACF_HINT.test(src)) return;
  stats.candidates++;
  // As node would: .mjs a module, .cjs a script, .js whichever parses (as the original does).
  let module = p.endsWith(".mjs"), ast;
  try { ast = parse(src, module); } catch { if (p.endsWith(".cjs")) { stats.unparsed++; return; } try { module = !module; ast = parse(src, module); } catch { stats.unparsed++; return; } }
  // Timed as the runtime does it: the parse, then the rewrite.
  let t0 = performance.now();
  const edits = acfEdits(src, parse(src, module), (c) => parse(c, false));
  const out = edits.length ? applyEdits(src, edits) : src;
  stats.ms += performance.now() - t0;
  t0 = performance.now();
  const scanned = acfScan(src, { module });
  const byScan = scanned && (scanned.length ? applyEdits(src, scanned) : src);
  stats.scanMs += performance.now() - t0;
  if (!scanned) stats.gaveUp[acfScanFailed] = (stats.gaveUp[acfScanFailed] ?? 0) + 1;
  else if (byScan === out) stats.scanned++;
  else { let i = 0; while (byScan[i] === out[i]) i++; stats.differ.push(p + " at " + i + ": " + JSON.stringify(out.slice(Math.max(0, i - 60), i + 40)) + " (acorn), " + JSON.stringify(byScan.slice(Math.max(0, i - 60), i + 40)) + " (scan)"); }
  if (!edits.length) return;
  stats.rewritten++; stats.growth += out.length - src.length;
  try {
    const again = parse(out, module);
    if (awaits(again) !== awaits(ast)) stats.broken.push(p + ": " + awaits(ast) + " awaits, " + awaits(again) + " after the rewrite");
  } catch (e) { stats.broken.push(p + ": " + e.message); }
};
for (const d of process.argv.slice(2)) walk(d);
const mb = (n) => (n / 1e6).toFixed(1) + " MB";
console.log(stats.files + " files (" + mb(stats.bytes) + "), " + stats.candidates + " with await, " + stats.rewritten + " rewritten, " + stats.unparsed + " not parsed by acorn (left as they are), growth " + mb(stats.growth) + ", " + Math.round(stats.ms) + " ms of rewriting");
console.log("the scan: " + stats.scanned + " the same as acorn's, " + Object.values(stats.gaveUp).reduce((s, x) => s + x, 0) + " gave up " + JSON.stringify(stats.gaveUp) + ", " + stats.differ.length + " different; " + Math.round(stats.ms) + " ms (acorn's parse and the rewrite) against " + Math.round(stats.scanMs) + " ms");
for (const b of stats.broken) console.log("BROKEN " + b);
for (const d of stats.differ) console.log("DIFFERENT " + d);
process.exit(stats.broken.length || stats.differ.length ? 1 : 0);
