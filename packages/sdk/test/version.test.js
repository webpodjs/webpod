// Pod's default execution origin comes with pod.js itself: bundlers may leave index.js out (package.json
// sideEffects) when an app imports Pod from @webpodjs/sdk, and pods with hostExec.node must not then
// quietly run in the page. Only pod.js here, not index.js.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Pod } from "../dist/pod.js";
import { VERSION } from "../dist/version.js";

test("Pod.defaultExecutionOrigin is this version's webpodexec.top, without index.js", () => {
  assert.equal(Pod.defaultExecutionOrigin, `https://webpodexec.top/webpod/v${VERSION}/sdk/exec-frame.html`);
});
