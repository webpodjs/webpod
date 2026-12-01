import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import worker, { previewHost, versionFile } from "../src/worker.js";

const id = "0123456789abcdef0123456789abcdef";

test("previewHost: one 32-hex-digit label under the domain", () => {
  assert.equal(previewHost(`${id}.webpodsandbox.top`, "webpodsandbox.top"), true);
  for (const bad of ["webpodsandbox.top", `x${id}.webpodsandbox.top`, `a.${id}.webpodsandbox.top`, `${id}.webpod.top`, `${id.toUpperCase()}.webpodsandbox.top`]) {
    assert.equal(previewHost(bad, "webpodsandbox.top"), false, bad);
  }
});

test("versionFile: the four files of a version directory", () => {
  assert.equal(versionFile("/v0.2.0/preview-relay.html"), true);
  assert.equal(versionFile("/v0.2.0-rc.1/preview-serviceworker.js"), true);
  assert.equal(versionFile("/v0.2.0/webpod-preview.json"), true);
  for (const bad of ["/", "/preview-relay.html", "/v0.2.0/__webpod/p/8000/", "/v0.2.0/index.js", "/v0.2/preview-relay.js", "/v0.2.0/../x.js"]) {
    assert.equal(versionFile(bad), false, bad);
  }
});

const env = { DOMAIN: "webpodsandbox.top" };
const get = (host, path, method = "GET") => worker.fetch(new Request(`https://${host}${path}`, { method }), env);

test("what the static assets do not have: 404 pages, embeddable; 405 for other methods", async () => {
  for (const [host, path, text] of [
    ["webpodsandbox.top", "/v0.2.0/preview-relay.html", "each on a name of its own"],
    [`${id}.webpodsandbox.top`, "/v0.2.0/__webpod/p/8000/", "Open it from there"],
    [`${id}.webpodsandbox.top`, "/v9.9.9/preview-relay.html", "does not serve"],
  ]) {
    const r = await get(host, path);
    assert.equal(r.status, 404, host + path);
    assert.equal(r.headers.get("Cross-Origin-Embedder-Policy"), "require-corp");
    assert.equal(r.headers.get("Cross-Origin-Resource-Policy"), "cross-origin");
    assert.match(await r.text(), new RegExp(text));
  }
  assert.equal((await get(`${id}.webpodsandbox.top`, "/v0.2.0/preview-relay.html", "POST")).status, 405);
});

test("_headers gives the static assets the Worker's headers and a day of cache", () => {
  const rules = readFileSync(new URL("../_headers", import.meta.url), "utf8").split("\n").filter((l) => l && !l.startsWith("#"));
  assert.equal(rules[0], "/*");
  const headers = Object.fromEntries(rules.slice(1).map((l) => l.trim().split(/:\s*/, 2)));
  assert.equal(headers["Cross-Origin-Embedder-Policy"], "require-corp");
  assert.equal(headers["Cross-Origin-Resource-Policy"], "cross-origin");
  assert.equal(headers["X-Content-Type-Options"], "nosniff");
  assert.equal(headers["Cache-Control"], "public, max-age=86400");
});
