import assert from "node:assert/strict";
import { test } from "node:test";
import worker, { R2_PATH, cacheControl } from "../src/worker.js";
import { headersFile } from "../headers.mjs";

test("R2_PATH: a version's images only", () => {
  assert.ok(R2_PATH.test("/webpod/v0.1.4/images/node/root.erofs.wpz"));
  assert.ok(R2_PATH.test("/webpod/v0.2.0-rc.1/images/base/boot/boot.json"));
  for (const p of ["/webpod/v0.1.4/engine/engine-worker.js", "/webpod/v0.1.4/sdk/exec-frame.html", "/images/node/x", "/webpod/latest/images/node/x"]) assert.equal(R2_PATH.test(p), false, p);
});

test("cacheControl: versioned files for a year", () => {
  assert.match(cacheControl("/webpod/v0.1.4/images/node/root.erofs.wpz"), /immutable/);
  assert.equal(cacheControl("/"), "no-cache");
});

function bucket(key, bytes) {
  const meta = { size: bytes.length, httpEtag: '"e1"', uploaded: new Date(0) };
  return {
    async head(k) {
      return k === key ? meta : null;
    },
    async get(k, { range } = {}) {
      if (k !== key) return null;
      let start = 0;
      let end = bytes.length;
      if (range) {
        start = "suffix" in range ? bytes.length - range.suffix : range.offset;
        end = range.length === undefined ? bytes.length : Math.min(bytes.length, start + range.length);
      }
      return { ...meta, body: new Blob([bytes.slice(start, end)]).stream() };
    },
  };
}

const img = "/webpod/v0.1.4/images/node/root.erofs.wpz";
const env = { BUCKET: bucket(img.slice(1), new Uint8Array(100).map((_, i) => i)) };
const get = (path, headers = {}, method = "GET") => worker.fetch(new Request("https://webpodexec.top" + path, { method, headers }), env);

test("images from R2 with ranges, embeddable by any isolated app; the rest 404 / 405", async () => {
  const r = await get(img, { Range: "bytes=10-19" });
  assert.equal(r.status, 206);
  assert.equal(r.headers.get("Content-Range"), "bytes 10-19/100");
  assert.equal(r.headers.get("Cross-Origin-Embedder-Policy"), "require-corp");
  assert.equal(r.headers.get("Cross-Origin-Resource-Policy"), "cross-origin");
  assert.deepEqual([...new Uint8Array(await r.arrayBuffer())], [10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  // Only image paths reach R2: a missing static file is a 404, not an R2 lookup.
  assert.equal((await get("/webpod/v0.1.4/sdk/missing.js")).status, 404);
  assert.equal((await get("/webpod/v0.1.4/images/node/missing")).status, 404);
  assert.equal((await get(img, {}, "POST")).status, 405);
});

test("_headers: one CSP per path, from each version's plugin", () => {
  // A fake plugin: the CSPs differ by version, so the blocks show whose they are.
  const headersOf = (v) => (path, hosts) => {
    const h = { "Cross-Origin-Embedder-Policy": "require-corp", "Cross-Origin-Resource-Policy": "cross-origin" };
    if (path.endsWith("/exec-frame.html")) h["Content-Security-Policy"] = `frame-ancestors ${hosts.join(" ")}; v${v}`;
    else if (path.endsWith(".js")) h["Content-Security-Policy"] = /\/host-exec\//.test(path) ? `connect-src 'none'; v${v}` : `script-src 'self'; v${v}`;
    return h;
  };
  const text = headersFile(["0.1.4", "0.1.5"], headersOf);
  const rules = {};
  let rule;
  for (const line of text.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    if (!line.startsWith(" ")) rules[(rule = line)] = {};
    else {
      const [name, ...value] = line.trim().split(":");
      rules[rule][name] = value.join(":").trim();
    }
  }
  assert.deepEqual(rules["/*"], { "Cross-Origin-Embedder-Policy": "require-corp", "Cross-Origin-Resource-Policy": "cross-origin" });
  assert.equal(rules["/webpod/v0.1.4/sdk/exec-frame.html"]["Content-Security-Policy"], "frame-ancestors *; v0.1.4");
  assert.equal(rules["/webpod/v0.1.5/host-exec/*"]["Content-Security-Policy"], "connect-src 'none'; v0.1.5");
  assert.equal(rules["/webpod/v0.1.5/engine/*"]["Content-Security-Policy"], "script-src 'self'; v0.1.5");
  assert.deepEqual(rules["/webpod/*"], { "Cache-Control": "public, max-age=31536000, immutable" });
  // No other block carries COEP, CORP or Cache-Control: a path matching two blocks would get them twice.
  for (const [r, h] of Object.entries(rules)) if (r !== "/*" && r !== "/webpod/*") assert.deepEqual(Object.keys(h), ["Content-Security-Policy"], r);
});
