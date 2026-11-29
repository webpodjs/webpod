import assert from "node:assert/strict";
import { test } from "node:test";
import { hiddenNote, visibleDeadline, visibleTimeout } from "../dist/timers.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A document stand-in: visibilityState plus visibilitychange listeners. */
function fakeDocument(state = "visible") {
  const listeners = new Set();
  return {
    visibilityState: state,
    addEventListener: (type, l) => type === "visibilitychange" && listeners.add(l),
    removeEventListener: (type, l) => type === "visibilitychange" && listeners.delete(l),
    listeners,
    set(s) {
      this.visibilityState = s;
      for (const l of [...listeners]) l();
    },
  };
}

test("visibleTimeout: time while the page is hidden does not count", async () => {
  const doc = fakeDocument();
  const t0 = performance.now();
  let fired;
  visibleTimeout(100, (hidden) => (fired = { at: performance.now() - t0, hidden }), doc);
  await sleep(40);
  doc.set("hidden");
  await sleep(200);
  assert.equal(fired, undefined);
  doc.set("visible");
  await sleep(150);
  assert.ok(fired, "fired after the remaining visible time");
  assert.ok(fired.at >= 290, `fired at ${fired.at} ms`);
  assert.ok(fired.hidden >= 190 && fired.hidden < 400, `hidden ${fired.hidden} ms`);
  assert.equal(doc.listeners.size, 0);
});

test("visibleTimeout: a wait started on a hidden page starts counting once it is visible; cancel", async () => {
  const doc = fakeDocument("hidden");
  let fired = false;
  visibleTimeout(30, () => (fired = true), doc);
  await sleep(80);
  assert.equal(fired, false);
  doc.set("visible");
  await sleep(80);
  assert.equal(fired, true);

  let late = false;
  const cancel = visibleTimeout(30, () => (late = true), doc);
  cancel();
  doc.set("hidden");
  doc.set("visible");
  await sleep(80);
  assert.equal(late, false);
  assert.equal(doc.listeners.size, 0);
});

test("visibleTimeout without a document is a plain timer", async () => {
  let fired;
  visibleTimeout(20, (hidden) => (fired = hidden));
  await sleep(60);
  assert.equal(fired, 0);
});

test("visibleDeadline rejects with the hidden-page note", async () => {
  const { promise } = visibleDeadline(20, (note) => new Error(`no hello${note}`));
  await assert.rejects(promise, /^Error: no hello$/);
  assert.equal(hiddenNote(400), "");
  assert.match(hiddenNote(12400), /page hidden for 12 s meanwhile/);
});
