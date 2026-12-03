// host-node.js's chunks (src/lazy.js, scripts/build.mjs 4b): each loads on its own, given only what it imports, and
// returns what its source exports; nothing but a chunk's imports is host-node.js's (the build checks the names, this
// that each evaluates). Needs dist/ (npm run build).
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const dist = new URL("../dist/", import.meta.url);
const built = existsSync(new URL("host-node-chunks.json", dist));

test("each chunk loads alone, with its imports only, and returns its exports", { skip: !built && "dist/ is not built" }, () => {
  const chunks = JSON.parse(readFileSync(new URL("host-node-chunks.json", dist), "utf8"));
  assert.ok(chunks.length >= 10, JSON.stringify(chunks));
  for (const { file, imports, exports } of chunks) {
    // a Worker's globals after node's bootstrap, and nothing of host-node.js's
    const context = vm.createContext({ TextEncoder, TextDecoder, Buffer, setImmediate, setTimeout, clearTimeout, WebAssembly, SharedArrayBuffer, Atomics, performance, console });
    context.self = context.globalThis = context;
    const factory = vm.runInContext(readFileSync(new URL(file, dist), "utf8"), context, { filename: file });
    assert.equal(typeof factory, "function", file);
    const given = Object.fromEntries(imports.map((n) => [n, n === "CACHE" ? "/cache" : () => {}]));
    const out = factory(given);
    if (exports) assert.deepEqual(Object.keys(out), exports, file);
    else assert.ok(out && typeof out === "object", file);
    for (const [k, v] of Object.entries(out)) assert.ok(v !== undefined, file + " " + k);
  }
});

test("host-node.js has no chunk's code, and lazy() knows each chunk's imports", { skip: !built && "dist/ is not built" }, () => {
  const main = readFileSync(new URL("host-node.js", dist), "utf8");
  for (const name of ["function lmdbBinding", "function betterSqlite3Binding", "function nodeSqlite3Binding", "function extractZipBinding", "function bcryptBinding", "function sharp032Binding", "function parcelHashBinding", "prismaSchemaEngine", "deflate_stored"]) assert.ok(!main.includes(name), name);
  for (const { file } of JSON.parse(readFileSync(new URL("host-node-chunks.json", dist), "utf8"))) assert.ok(main.includes(JSON.stringify(file.slice(10, -3)) + ": () => ({"), file);
});
