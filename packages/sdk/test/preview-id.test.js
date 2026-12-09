import assert from "node:assert/strict";
import { test } from "node:test";

// A page's localStorage and Web Locks (navigator.locks with ifAvailable), as the preview ids use them.
const store = new Map();
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, String(v)) };
const held = new Set();
const locks = {
  async request(name, options, cb) {
    if (held.has(name)) {
      assert.equal(options.ifAvailable, true);
      return cb(null);
    }
    held.add(name);
    try {
      return await cb({ name });
    } finally {
      held.delete(name);
    }
  },
};
Object.defineProperty(globalThis, "navigator", { value: { locks }, configurable: true, writable: true });
const { claimPreviewId, unexposePod } = await import("../dist/net/preview.js");

test("a persistent pod's preview id is the same after a reload; another tab of it gets its own while the first holds it", async () => {
  const first = await claimPreviewId("persist:proj", "pod-a", 5173);
  assert.match(first, /^[0-9a-f]{32}$/);
  assert.equal(await claimPreviewId("persist:proj", "pod-a", 5173), first, "the same exposure again");
  // Another tab of the pod, while the first holds the id: a new one, not kept.
  const other = await claimPreviewId("persist:proj", "pod-b", 5173);
  assert.notEqual(other, first);
  assert.equal(JSON.parse(store.get("webpod-preview-ids"))["persist:proj:5173"], first);
  // The first page goes (its pod disposed, or the page reloaded: its locks released); the next boot, another pod id.
  unexposePod("pod-a");
  unexposePod("pod-b");
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(held.size, 0);
  assert.equal(await claimPreviewId("persist:proj", "pod-c", 5173), first);
  // Another port, another id; a pod without a persist name keeps its ids by its own id.
  assert.notEqual(await claimPreviewId("persist:proj", "pod-c", 3000), first);
  assert.notEqual(await claimPreviewId("pod-d", "pod-d", 5173), first);
  unexposePod("pod-c");
  unexposePod("pod-d");
});

test("an ephemeral pod's preview ids are this page's alone: none kept in localStorage", async () => {
  const before = store.get("webpod-preview-ids");
  const a = await claimPreviewId("pod-eph", "pod-eph", 5173, false);
  assert.match(a, /^[0-9a-f]{32}$/);
  assert.equal(store.get("webpod-preview-ids"), before);
  assert.equal(await claimPreviewId("pod-eph", "pod-eph", 5173, false), a, "the same exposure again");
  unexposePod("pod-eph");
});

test("without Web Locks the kept id", async () => {
  const saved = globalThis.navigator;
  Object.defineProperty(globalThis, "navigator", { value: {}, configurable: true, writable: true });
  try {
    const a = await claimPreviewId("persist:nolocks", "pod-e", 8080);
    assert.equal(await claimPreviewId("persist:nolocks", "pod-f", 8080), a);
  } finally {
    Object.defineProperty(globalThis, "navigator", { value: saved, configurable: true, writable: true });
  }
});
