import assert from "node:assert/strict";
import { test } from "node:test";
import { hiddenNote, progressTimeout, visibleDeadline, visibleTimeout } from "../dist/timers.js";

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

/** Blocks this thread for ms: a long task. */
const block = (ms) => { const end = performance.now() + ms; while (performance.now() < end); };

test("visibleTimeout: time the main thread is busy does not count; its note says so", async () => {
  const doc = fakeDocument();
  const t0 = performance.now();
  let fired;
  visibleTimeout(200, (hidden, busy) => (fired = { at: performance.now() - t0, hidden, busy }), doc);
  await sleep(50);
  block(500);
  await sleep(100);
  assert.equal(fired, undefined, "not yet: the busy time moved the deadline on");
  await sleep(500);
  assert.ok(fired, "fired after the rest of its time");
  assert.ok(fired.at >= 650, `fired at ${fired.at} ms`);
  assert.ok(fired.busy >= 350 && fired.busy < 800, `busy ${fired.busy} ms`);
  assert.equal(fired.hidden, 0);
  assert.equal(doc.listeners.size, 0, "the meter stops with the last deadline");
  assert.match(hiddenNote(0, 2400), /main thread busy for 2 s meanwhile, not counted/);
  assert.equal(hiddenNote(0, 400), "");
});

test("visibleTimeout: an answer that came while the main thread was busy runs before the deadline", async () => {
  const doc = fakeDocument();
  let timedOut = false;
  const cancel = visibleTimeout(200, () => (timedOut = true), doc);
  await sleep(50);
  // The answer arrives during a long task that ends past the deadline.
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = () => (port1.close(), cancel());
  port2.postMessage("answer");
  block(400);
  await sleep(300);
  assert.equal(timedOut, false);
  assert.equal(doc.listeners.size, 0);
});

test("visibleTimeout: busy time while the page is hidden is the hidden time's, not counted twice", async () => {
  const doc = fakeDocument();
  const t0 = performance.now();
  let fired;
  visibleTimeout(150, (hidden, busy) => (fired = { at: performance.now() - t0, hidden, busy }), doc);
  await sleep(30);
  doc.set("hidden");
  block(400);
  await sleep(20);
  doc.set("visible");
  await sleep(400);
  assert.ok(fired);
  assert.ok(fired.hidden >= 380, `hidden ${fired.hidden} ms`);
  assert.ok(fired.busy < 100, `busy ${fired.busy} ms`);
  assert.ok(fired.at >= 550, `fired at ${fired.at} ms`);
});

test("visibleDeadline and progressTimeout carry the busy time into their errors", async () => {
  const doc = fakeDocument();
  let got;
  progressTimeout(100, 100, (hidden, busy) => (got = busy), doc);
  await sleep(20);
  block(1200);
  await sleep(1500);
  assert.ok(got >= 1000, `busy ${got} ms`);
});

