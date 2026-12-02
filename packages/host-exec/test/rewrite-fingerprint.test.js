import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { marked, rewriteFingerprints } from "../scripts/rewrite-fingerprint.mjs";

const src = (f) => readFileSync(new URL("../src/" + f, import.meta.url), "utf8");
const deps = { acorn: "acorn's text", acornWalk: "acorn-walk's text" };
// The fingerprints with one replacement made in src/<file> (from null: to added at its end).
const fp = (file, from, to) =>
  rewriteFingerprints((f) => {
    const t = src(f);
    if (f !== file) return t;
    if (from === null) return t + to;
    assert.equal(t.split(from).length, 2, f + ": " + from + " once");
    return t.replace(from, to);
  }, deps);
const base = fp();

test("12 hex digits each", () => {
  assert.match(base.acf, /^[0-9a-f]{12}$/);
  assert.match(base.esm, /^[0-9a-f]{12}$/);
  assert.notEqual(base.acf, base.esm);
  assert.deepEqual(fp(), base);
});

test("what the AsyncLocalStorage rewrite makes changes both", () => {
  for (const [file, from, to] of [
    ["acf-rewrite.js", "export const ACF_HINT", "export  const ACF_HINT"],
    ["acf-scan.js", null, "\n"],
    ["acorn-scopes.js", null, "\n"],
    ["impl-acf.js", "allowHashBang: true", "allowHashBang: false"],
    ["impl-acf.js", "if (edits) stats.scanned++;", "if (edits) stats.scanned += 1;"],
  ]) {
    const f = fp(file, from, to);
    assert.notEqual(f.acf, base.acf, file + ": " + from);
    assert.notEqual(f.esm, base.esm, file + ": " + from);
  }
  const a = rewriteFingerprints(src, { ...deps, acorn: "another acorn" });
  assert.notEqual(a.acf, base.acf);
  assert.notEqual(a.esm, base.esm);
});

test("what only the ES module rewrite makes changes its fingerprint only", () => {
  for (const [file, from, to] of [
    ["impl-esm.js", "const IMPORT_CALL", "const  IMPORT_CALL"],
    ["impl-esm.js", "const nameOf", "const  nameOf"],
    ["impl-esm.js", "const moduleUrl", "const  moduleUrl"],
    ["impl-esm.js", "const hasDefaultExport", "const  hasDefaultExport"],
    ["impl-esm.js", "const MIN = 64 * 1024, PROBE", "const MIN = 32 * 1024, PROBE"],
    ["impl-esm.js", "const syncModule", "const  syncModule"],
    ["impl-esm.js", "const hasTopLevelAwait", "const  hasTopLevelAwait"],
    ["impl-esm.js", "const MIN = 64 * 1024, PREFIX", "const MIN = 32 * 1024, PREFIX"],
    ["worker.js", "host.moduleUrl = (u)", "host.moduleUrl = (url)"],
  ]) {
    const f = fp(file, from, to);
    assert.equal(f.acf, base.acf, file + ": " + from);
    assert.notEqual(f.esm, base.esm, file + ": " + from);
  }
  const w = rewriteFingerprints(src, { ...deps, acornWalk: "another acorn-walk" });
  assert.equal(w.acf, base.acf);
  assert.notEqual(w.esm, base.esm);
});

test("code outside the markers changes neither", () => {
  for (const [file, from, to] of [
    ["impl-acf.js", "const CACHE_MIN = 64 * 1024;", "const CACHE_MIN = 32 * 1024;"],
    ["impl-esm.js", "const AMBIGUOUS = {};", "const AMBIGUOUS = { ambiguous: true };"],
    ["worker.js", "const blobs = new Map();", "const blobs = new Map(); // blob: URLs"],
    ["impl-acf.js", null, "\n"],
    ["impl-esm.js", null, "\n"],
    ["boot.js", null, "\n"],
  ]) assert.deepEqual(fp(file, from, to), base, file + ": " + from);
});

test("markers: in pairs, at least one", () => {
  const B = "  // rewrite fingerprint: begin", E = "  // rewrite fingerprint: end";
  assert.deepEqual(marked("a.js", ["x", B, "a", "b", E, "y", B, E, "z"].join("\n")), ["a\nb", ""]);
  assert.throws(() => marked("a.js", "x\ny"), /a\.js: no rewrite fingerprint markers/);
  assert.throws(() => marked("a.js", [B, "a"].join("\n")), /a\.js:1: a rewrite fingerprint begin without its end/);
  assert.throws(() => marked("a.js", ["a", E].join("\n")), /a\.js:2: a rewrite fingerprint end without its begin/);
  assert.throws(() => marked("a.js", [B, B, E].join("\n")), /a\.js:2: a rewrite fingerprint begin inside another/);
  assert.throws(() => fp("impl-acf.js", "  // rewrite fingerprint: end\n", ""), /impl-acf\.js/);
});
