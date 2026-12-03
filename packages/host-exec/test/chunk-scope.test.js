// scripts/chunk-scope.mjs: the free names of code (what a lazy chunk would find in the global scope), as ES scopes
// have them.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { freeNames, functionScopeNames } from "../scripts/chunk-scope.mjs";
import { cacheDir, nodeVersion } from "../scripts/node-source.mjs";

// node's acorn, from the source tree the build uses (scripts/node-source.mjs)
const acornPath = join(process.env.NODE_SRC ?? join(cacheDir(), "node-src", "v" + nodeVersion().version), "deps/acorn/acorn/dist/acorn.mjs");
const acorn = existsSync(acornPath) ? await import(acornPath) : null;
const free = (code) => [...freeNames(acorn.parse(code, { ecmaVersion: "latest", sourceType: "script" }))].sort();

test("free names: declarations, scopes, patterns, what is no reference", { skip: !acorn && "no node source (npm run build fetches it)" }, () => {
  assert.deepEqual(free("const a = 1; a + b;"), ["b"]);
  // var hoists to the function, let stays in its block; a function's own name, its parameters and arguments
  assert.deepEqual(free("function f(p, { q, r: [s] = d1 }, ...t) { { var v = 1; let w = 2; } return v + w + p + q + s + t + arguments + f + g; }"), ["d1", "g", "w"]);
  assert.deepEqual(free("(function n() { return n; })(); n;"), ["n"]);
  assert.deepEqual(free("const h = (x = y) => x + z;"), ["y", "z"]);
  // catch's parameter, for's let, labels, members and keys that are not computed, shorthand properties
  assert.deepEqual(free("try {} catch ({ e }) { e; } e2; for (let i = 0; i < n; i++) i; l: for (;;) break l;"), ["e2", "n"]);
  assert.deepEqual(free("o.p.q; o[k]; ({ a: 1, [c]: 2, b }); class K extends B { m() { return K + this.x; } static #s = 1; [d] = 2; }"), ["B", "b", "c", "d", "k", "o"]);
  // assignment targets are references; hoisted declarations are seen before them
  assert.deepEqual(free("({ x: u } = v); [w] = []; later(); function later() {}"), ["u", "v", "w"]);
  assert.deepEqual(free("switch (s) { case 1: let c1 = 0; c1; } c1;"), ["c1", "s"]);
});

test("a function's scope: its parameters, var, and its body's declarations (not its blocks')", { skip: !acorn && "no node source" }, () => {
  const fn = acorn.parse("(function (a) { var b; let c; function d() {} class E {} { let inner; var hoisted; } })", { ecmaVersion: "latest" }).body[0].expression;
  assert.deepEqual([...functionScopeNames(fn)].sort(), ["E", "a", "arguments", "b", "c", "d", "hoisted"]);
});
