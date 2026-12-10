// The published dist/ stands alone: @webpodjs/abi's ring is compiled in (copied from packages/abi
// at build time, scripts/sync-abi.mjs), and every relative import names a file that is there.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const dist = fileURLToPath(new URL("../dist", import.meta.url));
const files = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
const modules = files(dist).filter((f) => f.endsWith(".js"));
const specifiers = (src) => [...src.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["']([^"']+)["']/g)].map((m) => m[1]);

test("dist has no runtime dependency on @webpodjs/abi; the ring copy is current", () => {
  for (const f of modules) {
    assert.ok(!specifiers(readFileSync(f, "utf8")).some((s) => s.startsWith("@webpodjs/")), `${f} imports a @webpod package`);
  }
  assert.ok(existsSync(join(dist, "host/ring.js")));
  const abi = readFileSync(new URL("../../abi/src/ring.ts", import.meta.url), "utf8");
  assert.equal(readFileSync(new URL("../src/host/ring.ts", import.meta.url), "utf8"), abi, "rebuild: src/host/ring.ts differs from @webpodjs/abi");
});

test("every source map in dist carries its sources: a bundler serving dist (vite dev) finds none missing", () => {
  const maps = files(dist).filter((f) => f.endsWith(".map"));
  assert.ok(maps.length > 0);
  for (const f of maps) {
    const map = JSON.parse(readFileSync(f, "utf8"));
    assert.ok(map.sources.length > 0 && map.sourcesContent?.length === map.sources.length && map.sourcesContent.every((s) => typeof s === "string"), `${f}: its sources are not in it (sourcesContent)`);
  }
});

test("every relative import in dist resolves", () => {
  for (const f of modules) {
    for (const s of specifiers(readFileSync(f, "utf8")).filter((s) => s.startsWith("."))) {
      assert.ok(existsSync(resolve(dirname(f), s)), `${f}: ${s} is missing`);
    }
  }
});
