import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { indexSources, indexSourcesInSteps } from "../dist/host-exec/controller.js";

const shared = (bytes) => {
  const s = new SharedArrayBuffer(bytes.length);
  new Uint8Array(s).set(bytes);
  return s;
};

/** indexSourcesInSteps' index of json is indexSources', byte for byte, and so are the chunks it names. */
async function same(json, what, stepMs = 0) {
  const a = new Set(), b = new Set();
  const want = Buffer.from(indexSources(shared(json), a));
  const got = Buffer.from(await indexSourcesInSteps(shared(json), b, stepMs));
  assert.ok(got.equals(want), what);
  assert.deepEqual([...b].sort(), [...a].sort(), what);
}

test("node-lib.json and its chunks: the stepped index is indexSources', byte for byte", async (t) => {
  const dist = new URL("../../host-exec/dist/", import.meta.url);
  const files = existsSync(dist) ? readdirSync(dist).filter((f) => /^node-lib.*\.json$/.test(f)) : [];
  if (!files.length) return t.skip("host-exec is not built");
  for (const f of files) await same(readFileSync(new URL(f, dist)), f, 8);
});

test("escapes, non-ASCII, surrogates, chunks and whitespace: the stepped index is indexSources'", async () => {
  const lib = { a: "x\n\t\r\b\f\"\\/ é 😀 \u2028 \u0000", "b/c": { chunk: "node-lib-x.json" }, "\ud800": "lone \udc00 \ud83d", e: "", f: "\u{10ffff}" };
  await same(Buffer.from(JSON.stringify(lib)), "stringify");
  await same(Buffer.from(JSON.stringify(lib, null, 2)), "stringify, indented");
  await same(Buffer.from('{"k\\u00e9": "\\ud83d\\ude00 \\u0041 \\uD800x \\uDBFF\\u0041", "\\/": "\\u2028", "z": { "chunk" : "node-lib-y.json" } }'), "\\u escapes");
  await same(Buffer.from(" { } "), "empty");
});

test("module ids JSON.parse would reorder or keep once: indexSources' index", async () => {
  await same(Buffer.from('{"b": "1", "10": "2", "2": "3"}'), "array indices");
  await same(Buffer.from('{"a": "1", "b": "2", "a": "3"}'), "a repeated id");
});

test("JSON it does not expect: indexSources' answer, or its error", async () => {
  await same(Buffer.from('{"a": ["not", "a string"]}'), "an array");
  await assert.rejects(indexSourcesInSteps(shared(Buffer.from('{"a": "cut')), undefined, 0));
});

test("the stepped index yields to other tasks while it works", async (t) => {
  const dist = new URL("../../host-exec/dist/node-lib.json", import.meta.url);
  if (!existsSync(dist)) return t.skip("host-exec is not built");
  const json = shared(readFileSync(dist));
  let ticks = 0;
  const timer = setInterval(() => ticks++, 0);
  try {
    await indexSourcesInSteps(json, undefined, 1);
  } finally {
    clearInterval(timer);
  }
  assert.ok(ticks > 0, "a timer ran meanwhile");
});
