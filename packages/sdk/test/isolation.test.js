import assert from "node:assert/strict";
import { test } from "node:test";
import { Pod, isolationStatus, openIsolated } from "../dist/index.js";
import { frameReason, notIsolated } from "../dist/isolation.js";
import { createMemoryBackend } from "../dist/testing/index.js";

const UA = {
  chrome: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
  chrome120: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  firefox: "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0",
  safari: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Safari/605.1.15",
  iosChrome: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/136.0.7103.56 Mobile/15E148 Safari/604.1",
};

// A page: its user agent, isolation and frame, as globals for the duration of fn.
async function inPage({ ua, isolated = false, embedded = false, open }, fn) {
  const saved = {};
  const top = {};
  const self = embedded ? {} : top;
  const set = { navigator: { userAgent: ua }, crossOriginIsolated: isolated, document: {}, top, self, location: { href: "https://app.example/editor?x=1" }, open };
  for (const k of Object.keys(set)) {
    saved[k] = Object.getOwnPropertyDescriptor(globalThis, k);
    Object.defineProperty(globalThis, k, { value: set[k], configurable: true, writable: true });
  }
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(set)) {
      if (saved[k]) Object.defineProperty(globalThis, k, saved[k]);
      else delete globalThis[k];
    }
  }
}

test("isolationStatus: the browser, the frame, and what would isolate the page", async () => {
  await inPage({ ua: UA.firefox, isolated: true }, () => {
    assert.deepEqual(isolationStatus(), { isolated: true, engine: "firefox", version: 140, embedded: false, frameIsolation: true, reason: null });
  });
  await inPage({ ua: UA.firefox }, () => {
    const s = isolationStatus();
    assert.equal(s.frameIsolation, false);
    assert.match(s.reason, /^this page is not cross-origin isolated: .*SharedArrayBuffer.*Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp, or call ensureCrossOriginIsolation\(\)/);
  });
  await inPage({ ua: UA.safari, embedded: true }, () => {
    const s = isolationStatus();
    assert.deepEqual([s.engine, s.version, s.embedded, s.frameIsolation], ["webkit", 18, true, false]);
    assert.match(s.reason, /in a frame of a page that is not isolated, and Safari \(WebKit\) isolates a frame only under a cross-origin isolated top-level page\. Open the app in a window of its own \(openIsolated\(\)\)/);
  });
  await inPage({ ua: UA.iosChrome, embedded: true }, () => assert.equal(isolationStatus().engine, "webkit"));
  await inPage({ ua: UA.chrome, embedded: true }, () => {
    const s = isolationStatus();
    assert.deepEqual([s.engine, s.version, s.frameIsolation], ["chromium", 140, true]);
    assert.match(s.reason, /Document-Isolation-Policy: isolate-and-require-corp, or open the app in a window of its own/);
  });
  await inPage({ ua: UA.chrome120, embedded: true }, () => {
    const s = isolationStatus();
    assert.equal(s.frameIsolation, false);
    assert.match(s.reason, /Chromium before 137 isolates a frame only under a cross-origin isolated top-level page/);
  });
});

test("an execution origin's frame that is not isolated: why, from the app's page", async () => {
  const exec = "https://exec.example/sdk/exec-frame.html";
  await inPage({ ua: UA.chrome }, () => assert.match(frameReason(exec), /Chromium isolates its frame by the frame's own Document-Isolation-Policy: serve the execution origin's files with Document-Isolation-Policy: isolate-and-require-corp/));
  await inPage({ ua: UA.firefox, isolated: true }, () => assert.match(frameReason(exec), /, although this page is: serve the execution origin's files with Cross-Origin-Embedder-Policy/));
  await inPage({ ua: UA.firefox }, () => assert.match(frameReason(exec), /^the execution origin https:\/\/exec\.example\/sdk\/exec-frame\.html is not cross-origin isolated: .*\. Firefox isolates the execution origin's frame only when this page is cross-origin isolated: serve this page with/));
  await inPage({ ua: UA.safari, embedded: true }, () => {
    const e = notIsolated(exec);
    assert.equal(e.code, "NOT_ISOLATED");
    assert.match(e.message, /^NOT_ISOLATED: the execution origin .* Safari \(WebKit\) isolates the execution origin's frame only under a cross-origin isolated top-level page, and this page is in a frame of one that is not: open the app in a window of its own \(openIsolated\(\)\)/);
  });
});

test("Pod.boot: NOT_ISOLATED with isolation require, and for an engine without SharedArrayBuffer", async () => {
  await inPage({ ua: UA.firefox, embedded: true }, async () => {
    await assert.rejects(Pod.boot({ backend: createMemoryBackend(), isolation: "require" }), (e) => e.code === "NOT_ISOLATED" && /openIsolated/.test(e.message));
    const sab = Object.getOwnPropertyDescriptor(globalThis, "SharedArrayBuffer");
    delete globalThis.SharedArrayBuffer;
    try {
      let created = 0;
      const engine = { manifestUrl: "https://app.example/engine/engine-manifest.json", fs: () => ((created++), Promise.reject(new Error("not here"))) };
      await assert.rejects(Pod.boot({ engine, executionOrigin: false }), (e) => e.code === "NOT_ISOLATED" && /in a frame of a page that is not isolated, and Firefox isolates/.test(e.message));
      assert.equal(created, 0, "nothing started");
    } finally {
      Object.defineProperty(globalThis, "SharedArrayBuffer", sab);
    }
  });
});

test("openIsolated: a window of its own, without an opener; false when blocked", async () => {
  const opened = [];
  const open = (url, target) => {
    const w = { opener: "the app" };
    opened.push({ url, target, w });
    return w;
  };
  await inPage({ ua: UA.firefox, embedded: true, open }, () => {
    assert.equal(openIsolated(), true);
    assert.equal(openIsolated("/full?pod=a", "editor"), true);
  });
  assert.deepEqual(opened.map(({ url, target, w }) => [url, target, w.opener]), [["https://app.example/editor?x=1", "_blank", null], ["https://app.example/full?pod=a", "editor", null]]);
  await inPage({ ua: UA.firefox, embedded: true, open: () => null }, () => assert.equal(openIsolated(), false));
  await inPage({ ua: UA.firefox, open: undefined }, () => assert.throws(() => openIsolated(), (e) => e.code === "UNSUPPORTED"));
});
