import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import worker, { previewHost, versionFile } from "../src/worker.js";
import { headersFor } from "../headers.mjs";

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

// _headers (or the text of one) as rules: a path pattern, then its indented headers.
const headerRules = (text = readFileSync(new URL("../_headers", import.meta.url), "utf8")) => {
  const rules = [];
  for (const l of text.split("\n")) {
    if (!l || l.startsWith("#")) continue;
    if (!/^\s/.test(l)) rules.push({ path: l, headers: {} });
    else {
      const [k, v] = l.trim().split(/:\s*/, 2);
      rules.at(-1).headers[k] = v;
    }
  }
  return rules;
};

test("_headers gives the static assets the Worker's headers and a day of cache", () => {
  const [all] = headerRules();
  assert.equal(all.path, "/*");
  assert.equal(all.headers["Cross-Origin-Embedder-Policy"], "require-corp");
  assert.equal(all.headers["Cross-Origin-Resource-Policy"], "cross-origin");
  assert.equal(all.headers["X-Content-Type-Options"], "nosniff");
  assert.equal(all.headers["Cache-Control"], "public, max-age=86400");
});

test("_headers lets the preview worker of each version from 0.3.0 on take the scope / (previews at the origin's root); older versions' headers stay", () => {
  // _headers itself has no such rule: build.sh adds one a version (headers.mjs).
  assert.deepEqual(headerRules().filter((r) => r.headers["Service-Worker-Allowed"]), []);
  const base = readFileSync(new URL("../_headers", import.meta.url), "utf8");
  const built = headersFor(base, ["0.1.1", "0.2.4", "0.2.5", "0.3.0-dev.5", "0.3.0", "0.10.1", "1.0.0"]);
  assert.ok(built.startsWith(base.trimEnd()));
  const rules = headerRules(built).filter((r) => r.headers["Service-Worker-Allowed"]);
  assert.deepEqual(rules.map((r) => r.path), ["/v0.3.0-dev.5/preview-serviceworker.js", "/v0.3.0/preview-serviceworker.js", "/v0.10.1/preview-serviceworker.js", "/v1.0.0/preview-serviceworker.js"]);
  for (const r of rules) assert.deepEqual(r.headers, { "Service-Worker-Allowed": "/" });
  // The /* rule is unchanged, and first.
  assert.deepEqual(headerRules(built)[0], headerRules()[0]);
});
