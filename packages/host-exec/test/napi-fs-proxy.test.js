// A napi-rs substitute's thread's fs calls (impl-napi.js threadFsProxy): each waits for its own answer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import { threadFsProxy } from "../src/impl-napi.js";

// The process's side of the protocol in a Worker: each call's answer is its number (type 3, a float64), its status
// stored first and its notify late (300 ms for the first, 100 ms for the others). The thread sees the first answer
// without waiting (it waits for the flag instead), so its next call is waiting when that notify comes, and so on.
const SERVER = `
const { parentPort, workerData: { flag } } = require("node:worker_threads");
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
let n = 0;
parentPort.on("message", ({ __fs__: { sab } }) => {
  const i = n++;
  new Uint8Array(sab.buffer).set(new Uint8Array(Float64Array.of(i).buffer), 16);
  Atomics.store(sab, 1, 3);
  Atomics.store(sab, 2, 8);
  Atomics.store(sab, 0, 0);
  if (i === 0) { Atomics.store(flag, 0, 1); Atomics.notify(flag, 0); sleep(300); }
  else sleep(100);
  Atomics.notify(sab, 0);
});
`;

test("a thread's fs call takes its own answer, not the late wake-up of the call before", async () => {
  const flag = new Int32Array(new SharedArrayBuffer(4));
  const server = new Worker(SERVER, { eval: true, workerData: { flag } });
  const realPost = globalThis.postMessage;
  let first = true;
  globalThis.postMessage = (m) => {
    server.postMessage(m);
    // (the first answer's status is there before this thread waits for it)
    if (first) { first = false; Atomics.wait(flag, 0, 0); }
  };
  try {
    const fs = threadFsProxy({ Stats: class {}, Dirent: class {} });
    // Each woken by the call before's notify while its own answer is not there yet: it waits on (before: that wake was
    // its answer, the call before's number).
    assert.equal(fs.lstatSync("/a"), 0);
    assert.equal(fs.lstatSync("/b"), 1);
    assert.equal(fs.lstatSync("/c"), 2);
    assert.equal(fs.lstatSync("/d"), 3);
  } finally {
    globalThis.postMessage = realPost;
    await server.terminate();
  }
});

// @tybys/wasm-util 0.11's path_open maps WASI's open flags with fs.constants: the proxy's are the process's own (host
// node's, Linux's values, whatever the machine running this test), a value, not a call to the process.
const LINUX = { O_RDONLY: 0, O_WRONLY: 1, O_RDWR: 2, O_CREAT: 0o100, O_EXCL: 0o200, O_TRUNC: 0o1000, O_APPEND: 0o2000, O_NONBLOCK: 0o4000, O_DIRECTORY: 0o200000, O_NOFOLLOW: 0o400000, O_SYNC: 0o4010000, S_IFMT: 0o170000, S_IFREG: 0o100000, S_IFDIR: 0o040000, S_IFLNK: 0o120000 };
test("a thread's fs.constants are host node's (Linux's), without a call", () => {
  const realPost = globalThis.postMessage;
  globalThis.postMessage = () => { throw new Error("fs.constants made a call"); };
  try {
    const { constants } = threadFsProxy({ Stats: class {}, Dirent: class {} });
    for (const [k, v] of Object.entries(LINUX)) assert.equal(constants[k], v, k);
  } finally {
    globalThis.postMessage = realPost;
  }
});
