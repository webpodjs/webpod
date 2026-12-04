// src/pipe.js: a host process's stdin (and its fds 3 and up from a parent) in a SharedArrayBuffer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import { PipeWriter } from "../src/pipe.js";

//: the writer's close between a wait's look at the flag and its Atomics.wait: the notify came before the wait,
// which looks at [0], unchanged. In a thread, the flag set at the look (without a notify): the wait sees it at its next
// slice, where it slept for good.
test("a reader's wait sees a close whose notify came before it", async () => {
  const sab = PipeWriter.create(16);
  const src = "import { workerData as sab, parentPort } from 'node:worker_threads';\n" +
    "const { PipeReader } = await import(" + JSON.stringify(new URL("../src/pipe.js", import.meta.url).href) + ");\n" +
    "const i = new Int32Array(sab, 0, 4);\n" +
    "const r = new PipeReader(sab), closed = r.closed.bind(r);\n" +
    "let looks = 0;\n" +
    "r.closed = () => { if (++looks === 2) Atomics.store(i, 2, 1); return looks <= 2 ? false : closed(); };\n" +
    "parentPort.postMessage(r.read(new Uint8Array(4)));";
  const w = new Worker(new URL("data:text/javascript," + encodeURIComponent(src)), { workerData: sab });
  const got = await Promise.race([new Promise((r) => w.once("message", r)), new Promise((r) => setTimeout(() => r("still waiting"), 3000))]).finally(() => w.terminate());
  assert.equal(got, 0);
});
