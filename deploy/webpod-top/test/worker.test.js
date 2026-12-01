import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import worker, { cacheControl, parseRange } from "../src/worker.js";

test("parseRange", () => {
  assert.equal(parseRange(null), null);
  assert.deepEqual(parseRange("bytes=0-99"), { offset: 0, length: 100 });
  assert.deepEqual(parseRange("bytes=100-"), { offset: 100 });
  assert.deepEqual(parseRange("bytes=-10"), { suffix: 10 });
  for (const bad of ["bytes=5-1", "bytes=-", "bytes=-0", "bytes=0-1,5-6", "items=0-1"]) assert.equal(parseRange(bad), "bad", bad);
});

test("cacheControl", () => {
  assert.match(cacheControl("/assets/index-abc.js"), /immutable/);
  assert.match(cacheControl("/webpod/v0.1.0/images/node/root.erofs.wpz"), /immutable/);
  assert.equal(cacheControl("/"), "no-cache");
  assert.equal(cacheControl("/webpod-sw.js"), "no-cache");
});

// A bucket of one object, enough for the Worker's R2 path.
function bucket(key, bytes) {
  const meta = { size: bytes.length, httpEtag: '"e1"', uploaded: new Date(0) };
  return {
    async head(k) {
      return k === key ? meta : null;
    },
    async get(k, { range, onlyIf } = {}) {
      if (k !== key) return null;
      if (onlyIf?.get?.("If-None-Match") === meta.httpEtag) return meta;
      let start = 0;
      let end = bytes.length;
      if (range) {
        start = "suffix" in range ? bytes.length - range.suffix : range.offset;
        if (start >= bytes.length) throw new Error("range not satisfiable");
        end = range.length === undefined ? bytes.length : Math.min(bytes.length, start + range.length);
      }
      return { ...meta, body: new Blob([bytes.slice(start, end)]).stream() };
    },
  };
}

const env = {
  BUCKET: bucket("webpod/v1/images/node/root.erofs.wpz", new Uint8Array(1000).map((_, i) => i % 251)),
};
const get = (path, headers = {}, method = "GET") => worker.fetch(new Request("https://webpod.top" + path, { method, headers }), env);
const img = "/webpod/v1/images/node/root.erofs.wpz";

test("R2: ranges, HEAD, 304, 416, 404, 405", async () => {
  let r = await get(img, { Range: "bytes=10-19" });
  assert.equal(r.status, 206);
  assert.equal(r.headers.get("Content-Range"), "bytes 10-19/1000");
  assert.equal(r.headers.get("Content-Length"), "10");
  assert.deepEqual([...new Uint8Array(await r.arrayBuffer())], [10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  assert.equal(r.headers.get("Cross-Origin-Embedder-Policy"), "require-corp");
  r = await get(img, { Range: "bytes=990-2000" });
  assert.equal(r.headers.get("Content-Range"), "bytes 990-999/1000");
  r = await get(img, { Range: "bytes=-5" });
  assert.equal(r.headers.get("Content-Range"), "bytes 995-999/1000");
  r = await get(img);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("Accept-Ranges"), "bytes");
  assert.equal((await r.arrayBuffer()).byteLength, 1000);
  r = await get(img, {}, "HEAD");
  assert.equal(r.headers.get("Content-Length"), "1000");
  assert.equal((await get(img, { "If-None-Match": '"e1"' })).status, 304);
  r = await get(img, { Range: "bytes=1000-" });
  assert.equal(r.status, 416);
  assert.equal(r.headers.get("Content-Range"), "bytes */1000");
  assert.equal((await get("/webpod/v1/images/node/missing")).status, 404);
  assert.equal((await get("/", {}, "POST")).status, 405);
  assert.equal((await get("/%E0%A4%A")).status, 400);
});

test("_headers gives the static assets the Worker's isolation and cache headers", () => {
  const rules = {};
  let rule;
  for (const line of readFileSync(new URL("../_headers", import.meta.url), "utf8").split("\n")) {
    if (!line || line.startsWith("#")) continue;
    if (!line.startsWith(" ")) rules[(rule = line)] = {};
    else {
      const [name, ...value] = line.trim().split(":");
      rules[rule][name] = value.join(":").trim();
    }
  }
  assert.deepEqual(rules["/*"], { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp", "Cross-Origin-Resource-Policy": "same-origin" });
  // Hashed Vite assets and versioned webpod assets: the same as cacheControl() for the R2 objects.
  for (const r of ["/assets/*", "/webpod/*"]) assert.deepEqual(rules[r], { "Cache-Control": cacheControl(r.replace("*", "v1/x.js")) });
});
