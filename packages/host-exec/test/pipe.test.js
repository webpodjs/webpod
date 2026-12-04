// src/pipe.js: a host process's stdin (and its fds 3 and up from a parent) in a SharedArrayBuffer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import { PipeReader, PipeWriter } from "../src/pipe.js";

test("the bytes written right before the close are read before EOF", () => {
  const sab = PipeWriter.create(16), w = new PipeWriter(sab), r = new PipeReader(sab);
  // The writer's last write and its close come between the reader's look at the data (none) and its look at the close.
  const closed = r.closed.bind(r);
  let raced = false;
  r.closed = () => {
    if (!raced) { raced = true; w.write(new Uint8Array([98])); w.close(); }
    return closed();
  };
  const buf = new Uint8Array(4);
  assert.equal(r.read(buf, true), 1);
  assert.equal(buf[0], 98);
  assert.equal(r.read(buf, true), 0);
  assert.ok(raced);
});

//: the close (the reader's, for a writer) between a wait's look at the flag and its Atomics.wait: the notify came
// before the wait, which looks at [0] ([1]), unchanged. In a thread, the flag set at the look (without a notify): the
// wait sees it at its next slice, where it slept for good.
const lostClose = (body) => {
  const sab = PipeWriter.create(16);
  const src = "import { workerData as sab, parentPort } from 'node:worker_threads';\n" +
    "const { PipeReader, PipeWriter } = await import(" + JSON.stringify(new URL("../src/pipe.js", import.meta.url).href) + ");\n" +
    "const i = new Int32Array(sab, 0, 4);\n" + body;
  const w = new Worker(new URL("data:text/javascript," + encodeURIComponent(src)), { workerData: sab });
  return Promise.race([new Promise((r) => w.once("message", r)), new Promise((r) => setTimeout(() => r("still waiting"), 3000))]).finally(() => w.terminate());
};

test("a reader's wait sees a close whose notify came before it", async () => {
  assert.equal(await lostClose(`
const r = new PipeReader(sab), closed = r.closed.bind(r);
let looks = 0;
r.closed = () => { if (++looks === 2) Atomics.store(i, 2, 1); return looks <= 2 ? false : closed(); };
parentPort.postMessage(r.read(new Uint8Array(4)));`), 0);
});

test("a writer's wait for room sees the reader's close whose notify came before it", async () => {
  assert.equal(await lostClose(`
const w = new PipeWriter(sab), gone = w.readerClosed.bind(w);
w.writeSync(new Uint8Array(16));
let looks = 0;
w.readerClosed = () => { if (++looks === 1) Atomics.store(i, 3, 1); return looks <= 1 ? false : gone(); };
parentPort.postMessage(w.waitRoom(Infinity));`), true);
});
