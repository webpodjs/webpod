import assert from "node:assert/strict";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { RingConsumer, RingError, RingProducer, createRing, waitReadable, waitWritable } from "../dist/host/ring.js";

const bytes = (...v) => new Uint8Array(v);

test("layout matches docs/abi.md byte for byte", () => {
  const sab = createRing(64);
  const u8 = new Uint8Array(sab);
  const dv = new DataView(sab);
  assert.equal(sab.byteLength, 256 + 64);
  assert.deepEqual([...u8.subarray(0, 4)], [0x57, 0x50, 0x52, 0x47]); // "WPRG" little-endian
  assert.equal(dv.getUint32(4, true), 1);
  assert.equal(dv.getUint32(8, true), 64);
  const p = new RingProducer(sab);
  assert.equal(p.maxMessageLen, 28);
  assert.ok(p.tryPush(bytes(1, 2, 3, 4, 5)));
  // Record: u32 len then payload padded to 4; head = 4 + 8 = 12.
  assert.equal(dv.getUint32(256, true), 5);
  assert.deepEqual([...u8.subarray(260, 265)], [1, 2, 3, 4, 5]);
  assert.equal(dv.getUint32(64, true), 12);
  const c = new RingConsumer(sab);
  assert.deepEqual(c.tryPop(), bytes(1, 2, 3, 4, 5));
  assert.equal(dv.getUint32(128, true), 12);
  // 12 bytes used; a 28-byte message (record 32) does not fit before the end (52 left? 64-12=52 fits).
  assert.ok(p.tryPush(new Uint8Array(28).fill(7))); // at 12..44
  assert.ok(c.tryPop());
  // head = 44; record of 24 bytes (20 payload) does not fit in the 20 to the end -> PAD at 44.
  assert.ok(p.tryPush(new Uint8Array(20).fill(9)));
  assert.equal(dv.getUint32(256 + 44, true), 0xffffffff);
  assert.equal(dv.getUint32(256, true), 20);
  assert.equal(dv.getUint32(64, true), 64 + 24);
  assert.deepEqual(c.tryPop(), new Uint8Array(20).fill(9));
  assert.equal(c.tryPop(), null);
});

test("full, too large, corrupt peer", () => {
  const sab = createRing(64);
  const p = new RingProducer(sab);
  const c = new RingConsumer(sab);
  assert.throws(() => p.tryPush(new Uint8Array(29)), (e) => e instanceof RingError && e.kind === "too-large");
  assert.ok(p.tryPush(new Uint8Array(28)));
  assert.ok(p.tryPush(new Uint8Array(28)));
  assert.equal(p.tryPush(new Uint8Array(1)), false);
  assert.equal(p.prepareWait(1), true);
  c.tryPop();
  assert.equal(p.prepareWait(1), false);
  new DataView(sab).setUint32(64, 7, true); // head not a multiple of 4
  assert.throws(() => c.tryPop(), (e) => e.kind === "corrupt");
  assert.throws(() => new RingConsumer(new SharedArrayBuffer(512)), (e) => e.kind === "bad-header");
});

test("cross-thread stress: ordered, lossless, sleeping peers", async () => {
  const sab = createRing(1024);
  const n = 20000;
  const worker = new Worker(
    `const { workerData, parentPort } = require("node:worker_threads");
     import(workerData.url).then(async ({ RingProducer, waitWritable }) => {
       const p = new RingProducer(workerData.sab);
       for (let i = 0; i < workerData.n; i++) {
         const msg = new Uint8Array(1 + (i % 200)).fill(i & 255);
         new DataView(msg.buffer).setUint8(0, i & 255);
         while (!p.tryPush(msg)) await waitWritable(p, msg.length, { watchdogMs: 20 });
       }
       parentPort.postMessage("done");
     });`,
    { eval: true, workerData: { sab, n, url: new URL("../dist/host/ring.js", import.meta.url).href } },
  );
  const c = new RingConsumer(sab);
  let i = 0;
  while (i < n) {
    const batch = c.drain();
    if (batch.length === 0) {
      await waitReadable(c, { watchdogMs: 20 });
      continue;
    }
    for (const m of batch) {
      assert.equal(m.length, 1 + (i % 200));
      assert.ok(m.every((b) => b === (i & 255)));
      i++;
    }
  }
  await worker.terminate();
});
