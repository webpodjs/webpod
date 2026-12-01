// Pod's default execution origin comes with pod.js itself: bundlers may leave index.js out (package.json
// sideEffects) when an app imports Pod from @webpodjs/sdk, and pods with hostExec.node must not then
// quietly run in the page. Only pod.js here, not index.js.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Pod } from "../dist/pod.js";
import { VERSION } from "../dist/version.js";
import { DEFAULT_PREVIEW_RELAY } from "../dist/net/preview.js";
import { createMemoryBackend } from "../dist/testing/index.js";

test("Pod.defaultExecutionOrigin is this version's webpodexec.top, without index.js", () => {
  assert.equal(Pod.defaultExecutionOrigin, `https://webpodexec.top/webpod/v${VERSION}/sdk/exec-frame.html`);
});

// Previews default to the SDK's own preview origins, but for unreleased builds, which
// webpodsandbox.top does not serve: those keep them on the app's origin.
test("Pod.defaultPreviewRelay is this version's webpodsandbox.top, false for an unreleased build", () => {
  assert.equal(Pod.defaultPreviewRelay, DEFAULT_PREVIEW_RELAY);
  assert.equal(DEFAULT_PREVIEW_RELAY, VERSION === "0.0.0" ? false : `https://{id}.webpodsandbox.top/v${VERSION}/preview-relay.html`);
});

test("pod.net.expose without relay takes Pod.defaultPreviewRelay; relay: false keeps the app's origin", async () => {
  const pod = await Pod.boot({ backend: { ...createMemoryBackend(), net: { openPort() {} } } });
  const saved = Pod.defaultPreviewRelay;
  try {
    // Here (node) there is no page for a relay frame, nor service workers: each way fails with its own error.
    Pod.defaultPreviewRelay = "https://{id}.preview.example-usercontent.test/preview-relay.html";
    await assert.rejects(pod.net.expose(8000), (e) => e.code === "UNSUPPORTED" && /preview relay needs a page/.test(e.message));
    await assert.rejects(pod.net.expose(8000, { relay: false }), (e) => e.code === "UNSUPPORTED" && /service workers/.test(e.message));
    Pod.defaultPreviewRelay = false;
    await assert.rejects(pod.net.expose(8000), (e) => e.code === "UNSUPPORTED" && /service workers/.test(e.message));
    await assert.rejects(pod.net.expose(8000, { relay: "https://{id}.other.test/preview-relay.html" }), (e) => /preview relay needs a page/.test(e.message));
  } finally {
    Pod.defaultPreviewRelay = saved;
    await pod.dispose();
  }
});
