// compat.js's ESM_COMPAT: its edits of a module, and those a module has not got the text of, which it says to
// trace (another version of the package: what it goes without, @pnpm/wasm's threads' WASI in the supervisor).
import { test } from "node:test";
import assert from "node:assert/strict";
import { ESM_COMPAT, esmCompat } from "../src/compat.js";

const RUN = "/workspace/node_modules/@pnpm/wasm/dist/run.mjs";
const runEdits = ESM_COMPAT.filter((m) => m.test.test(RUN));

test("esmCompat edits a module that has each edit's text, and says nothing", () => {
  const traced = [];
  const text = runEdits.map((m) => "// a\n" + m.from + "\n").join("");
  const out = esmCompat(RUN, text, {}, (k, w) => traced.push([k, w]));
  for (const m of runEdits) assert.ok(out.includes(m.to), m.to);
  assert.deepEqual(traced, []);
});

test("esmCompat says which edits a module goes without (compat-missed), and makes the others", () => {
  const traced = [];
  const [kept, ...missed] = runEdits;
  const out = esmCompat(RUN, "// a\n" + kept.from + "\n", {}, (k, w) => traced.push([k, w]));
  assert.ok(out.includes(kept.to));
  assert.deepEqual(traced, missed.map((m) => ["compat-missed", RUN + ": " + m.from.slice(0, 80)]));
});

test("esmCompat leaves other modules and WEBPOD_COMPAT=0 alone", () => {
  const traced = [];
  const text = runEdits[0].from;
  assert.equal(esmCompat("/workspace/app.mjs", text, {}, (k, w) => traced.push([k, w])), text);
  assert.equal(esmCompat(RUN, text, { WEBPOD_COMPAT: "0" }, (k, w) => traced.push([k, w])), text);
  assert.deepEqual(traced, []);
});
