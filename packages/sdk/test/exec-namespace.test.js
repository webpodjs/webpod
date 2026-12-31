// Execution origins namespaced by their embedder (exec/namespace.ts): the key, the {key} template, a host's key.
// The frame's check runs in the e2e suite (packages/e2e/tests/exec-origin.spec.ts).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { NAMESPACED_EXECUTION_ORIGIN, VERSION, executionKey, resolveExecutionOrigin } from "../dist/index.js";
import { isNamespaced, namespaceKeyOf } from "../dist/exec/namespace.js";

const sha = (s) => createHash("sha256").update(s).digest("hex").slice(0, 32);

test("an embedder's key: 128 bits of SHA-256 over its serialized origin", async () => {
  assert.equal(await executionKey("https://app.example"), sha("https://app.example"));
  // The origin, whatever else the URL has; the default port is not part of it.
  assert.equal(await executionKey("https://app.example:443/a/b?c#d"), sha("https://app.example"));
  assert.equal(await executionKey("https://APP.example"), sha("https://app.example"));
  assert.notEqual(await executionKey("https://a.example"), await executionKey("https://b.example"));
  assert.notEqual(await executionKey("http://app.example"), await executionKey("https://app.example"));
  assert.match(await executionKey("http://localhost:5173"), /^[0-9a-f]{32}$/);
  await assert.rejects(executionKey("data:text/html,x"), /opaque/);
  await assert.rejects(executionKey("not a url"), TypeError);
});

test("{key} in an execution origin's host name is the embedder's key", async () => {
  const key = sha("https://abc-code.webpodapps.top");
  assert.equal(await resolveExecutionOrigin("https://{key}.webpodexec.top/webpod/v1/sdk/exec-frame.html", "https://abc-code.webpodapps.top"), `https://${key}.webpodexec.top/webpod/v1/sdk/exec-frame.html`);
  assert.equal(await resolveExecutionOrigin("http://{key}.localhost:5175/webpod/v1/sdk/exec-frame.html", "http://localhost:5173"), `http://${sha("http://localhost:5173")}.localhost:5175/webpod/v1/sdk/exec-frame.html`);
  // Without it, unchanged (a {key} elsewhere is not a namespace).
  for (const u of ["https://webpodexec.top/webpod/v1/sdk/exec-frame.html", "/exec/exec-frame.html", "https://x.example/{key}/exec-frame.html"]) {
    assert.equal(await resolveExecutionOrigin(u, "https://app.example"), u);
    assert.equal(isNamespaced(u), false);
  }
  assert.equal(isNamespaced(NAMESPACED_EXECUTION_ORIGIN), true);
  assert.equal(NAMESPACED_EXECUTION_ORIGIN, `https://{key}.webpodexec.top/webpod/v${VERSION}/sdk/exec-frame.html`);
  await assert.rejects(resolveExecutionOrigin("https://exec.{key}.example/f.html", "https://app.example"), /first label/);
  await assert.rejects(resolveExecutionOrigin("https://{key}/f.html", "https://app.example"), /first label/);
});

test("a host's namespace: a first label of 32 hex digits under a domain", () => {
  const key = "0123456789abcdef0123456789abcdef";
  assert.equal(namespaceKeyOf(`${key}.webpodexec.top`), key);
  assert.equal(namespaceKeyOf(`${key.toUpperCase()}.webpodexec.top`), key);
  assert.equal(namespaceKeyOf(`${key}.localhost`), key);
  for (const h of ["webpodexec.top", "exec.webpod.top", "localhost", "127.0.0.1", key, `x${key}.webpodexec.top`, `${key.slice(1)}.webpodexec.top`, `a.${key}.webpodexec.top`]) assert.equal(namespaceKeyOf(h), null, h);
});
