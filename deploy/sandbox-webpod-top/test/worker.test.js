import assert from "node:assert/strict";
import { test } from "node:test";
import worker, { objectKey, previewHost } from "../src/worker.js";

const id = "0123456789abcdef0123456789abcdef";

test("previewHost: one 32-hex-digit label under the domain", () => {
  assert.equal(previewHost(`${id}.sandbox.webpod.top`, "sandbox.webpod.top"), true);
  for (const bad of ["sandbox.webpod.top", `x${id}.sandbox.webpod.top`, `a.${id}.sandbox.webpod.top`, `${id}.webpod.top`, `${id.toUpperCase()}.sandbox.webpod.top`]) {
    assert.equal(previewHost(bad, "sandbox.webpod.top"), false, bad);
  }
});

test("objectKey: the four files of a version directory", () => {
  assert.equal(objectKey("/v0.2.0/preview-relay.html"), "v0.2.0/preview-relay.html");
  assert.equal(objectKey("/v0.2.0-rc.1/preview-serviceworker.js"), "v0.2.0-rc.1/preview-serviceworker.js");
  assert.equal(objectKey("/v0.2.0/webpod-preview.json"), "v0.2.0/webpod-preview.json");
  for (const bad of ["/", "/preview-relay.html", "/v0.2.0/__webpod/p/8000/", "/v0.2.0/index.js", "/v0.2/preview-relay.js", "/v0.2.0/../x.js"]) {
    assert.equal(objectKey(bad), null, bad);
  }
});

const files = { "v0.2.0/preview-relay.html": "<script src=./preview-relay.js></script>" };
const env = {
  DOMAIN: "sandbox.webpod.top",
  BUCKET: {
    async head(k) {
      return k in files ? { size: files[k].length, httpEtag: '"e1"' } : null;
    },
    async get(k, { onlyIf } = {}) {
      if (!(k in files)) return null;
      const meta = { size: files[k].length, httpEtag: '"e1"' };
      if (onlyIf?.get?.("If-None-Match") === meta.httpEtag) return meta;
      return { ...meta, body: new Blob([files[k]]).stream() };
    },
  },
};
const get = (host, path, headers = {}, method = "GET") => worker.fetch(new Request(`https://${host}${path}`, { method, headers }), env);

test("serves a version's files, embeddable by isolated apps", async () => {
  const r = await get(`${id}.sandbox.webpod.top`, "/v0.2.0/preview-relay.html");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("Content-Type"), "text/html; charset=utf-8");
  assert.equal(r.headers.get("Cross-Origin-Embedder-Policy"), "require-corp");
  assert.equal(r.headers.get("Cross-Origin-Resource-Policy"), "cross-origin");
  assert.equal(await r.text(), files["v0.2.0/preview-relay.html"]);
  assert.equal((await get(`${id}.sandbox.webpod.top`, "/v0.2.0/preview-relay.html", { "If-None-Match": '"e1"' })).status, 304);
  const head = await get(`${id}.sandbox.webpod.top`, "/v0.2.0/preview-relay.html", {}, "HEAD");
  assert.equal(head.headers.get("Content-Length"), String(files["v0.2.0/preview-relay.html"].length));
});

test("404 for other names, paths and versions; 405 for other methods", async () => {
  for (const [host, path] of [["sandbox.webpod.top", "/v0.2.0/preview-relay.html"], [`${id}.sandbox.webpod.top`, "/v0.2.0/__webpod/p/8000/"], [`${id}.sandbox.webpod.top`, "/v9.9.9/preview-relay.html"]]) {
    const r = await get(host, path);
    assert.equal(r.status, 404, host + path);
    assert.equal(r.headers.get("Cross-Origin-Resource-Policy"), "cross-origin");
  }
  assert.equal((await get(`${id}.sandbox.webpod.top`, "/v0.2.0/preview-relay.html", {}, "POST")).status, 405);
});
