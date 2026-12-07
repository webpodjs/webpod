import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { Worker } from "node:worker_threads";
import { Ring, RingConsumer, RingError, RingProducer, createRing, initRing, releaseWaits, settleWaits, waitReadable } from "../dist/index.js";

const bytes = (...v) => new Uint8Array(v);

test("layout matches docs/design/abi.md byte for byte", () => {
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
  // A 28-byte message (record 32) fits at 12..44.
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
  // head is cached: the message already published is still returned; the reload that the now
  // empty cache forces detects the corruption.
  assert.equal(c.tryPop().length, 28);
  assert.throws(() => c.tryPop(), (e) => e.kind === "corrupt");
  assert.throws(() => new RingConsumer(new SharedArrayBuffer(512)), (e) => e.kind === "bad-header");
});

test("producer waitTarget is the tail prepareWait saw: no lost wake-up", () => {
  // The consumer frees space between prepareWait() and the wait. It clears producer_waiting and
  // notifies while nobody sleeps yet, and will not notify again; a wait on waitTarget() must
  // therefore return at once instead of sleeping until its timeout.
  const sab = createRing(64);
  const p = new RingProducer(sab);
  const c = new RingConsumer(sab);
  assert.ok(p.tryPush(new Uint8Array(28)));
  assert.ok(p.tryPush(new Uint8Array(28)));
  assert.equal(p.tryPush(new Uint8Array(28)), false);
  assert.equal(p.prepareWait(28), true);
  assert.equal(c.peek().release(), true); // saw producer_waiting = 1: cleared it and notified
  const [words, index, value] = p.waitTarget();
  assert.equal(Atomics.wait(words, index, value, 0), "not-equal");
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
    { eval: true, workerData: { sab, n, url: new URL("../dist/index.js", import.meta.url).href } },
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

test("idle waits share one waitAsync per word, and settleWaits ends it", async () => {
  const sab = createRing(256);
  const p = new RingProducer(sab);
  const c = new RingConsumer(sab);
  const created = [];
  const real = Atomics.waitAsync;
  Atomics.waitAsync = (...a) => {
    created.push(a[3]);
    return real(...a);
  };
  try {
    // Watchdog-ended sleeps on a quiet ring: one waitAsync, without a timeout, reused.
    for (let i = 0; i < 5; i++) await waitReadable(c, { watchdogMs: 5 });
    assert.deepEqual(created, [undefined]);
    // A message wakes the sleep through that waiter, well before the watchdog.
    const t = performance.now();
    const woke = waitReadable(c, { watchdogMs: 5000 });
    setTimeout(() => p.tryPush(bytes(1)), 10);
    await woke;
    assert.ok(performance.now() - t < 1000);
    assert.deepEqual(c.tryPop(), bytes(1));
    // The next quiet sleep makes a new one; settleWaits() settles it (before terminate()).
    await waitReadable(c, { watchdogMs: 5 });
    assert.equal(created.length, 2);
    const s = performance.now();
    await settleWaits(5000);
    assert.ok(performance.now() - s < 1000);
    await waitReadable(c, { watchdogMs: 5 });
    assert.equal(created.length, 3);
    await settleWaits();
  } finally {
    Atomics.waitAsync = real;
  }
});

test("releaseWaits settles the waits a ring's sleeps left, and its sleeps wake", async () => {
  const sab = createRing(256), sab2 = createRing(256);
  const c = new RingConsumer(sab), c2 = new RingConsumer(sab2);
  const created = [], notified = [];
  const [realWait, realNotify] = [Atomics.waitAsync, Atomics.notify];
  Atomics.waitAsync = (...a) => {
    created.push(a[0].buffer);
    return realWait(...a);
  };
  Atomics.notify = (...a) => {
    notified.push(a[0].buffer);
    return realNotify(...a);
  };
  try {
    // An aborted sleep leaves its waitAsync to the next sleep, which reuses it; another ring has its own.
    const a = new AbortController();
    const one = waitReadable(c, { watchdogMs: 60000, signal: a.signal });
    a.abort();
    await one;
    const two = waitReadable(c, { watchdogMs: 60000 });
    const elsewhere = waitReadable(c2, { watchdogMs: 60000 });
    assert.deepEqual([created, notified], [[sab, sab2], []]);
    // releaseWaits: a notify on the ring's word settles its waitAsync, and the sleep on it wakes; the other ring's sleeps on.
    releaseWaits(c);
    await two;
    assert.deepEqual(notified, [sab]);
    let woke = false;
    elsewhere.then(() => (woke = true));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(woke, false);
    // The next sleep on the ring makes a new waitAsync.
    await waitReadable(c, { watchdogMs: 5 });
    assert.deepEqual(created, [sab, sab2, sab]);
    await settleWaits();
    await elsewhere;
  } finally {
    Atomics.waitAsync = realWait;
    Atomics.notify = realNotify;
  }
});

test("onSleep has the sleep's end: a wake without an AbortSignal; no sleep, no call", async () => {
  const sab = createRing(256);
  const p = new RingProducer(sab);
  const c = new RingConsumer(sab);
  // It sleeps: onSleep has its end at once, which wakes it well before the watchdog (twice: nothing more).
  let end = null;
  const t = performance.now();
  const sleep = waitReadable(c, { watchdogMs: 60000, onSleep: (e) => (end = e) });
  assert.equal(typeof end, "function");
  setTimeout(() => (end(), end()), 10);
  await sleep;
  assert.ok(performance.now() - t < 1000);
  // A message there already: no sleep, no onSleep.
  assert.ok(p.tryPush(bytes(1)));
  let called = false;
  await waitReadable(c, { watchdogMs: 60000, onSleep: () => (called = true) });
  assert.equal(called, false);
  assert.deepEqual(c.tryPop(), bytes(1));
  await settleWaits();
});

test("rings whose waits were released are not kept: their memory is freed", () => {
  // A pending waitAsync that is never notified kept its ring, and what its reaction holds, for as long as the thread
  // lived: 2000 rings of 4 MiB, each with an aborted sleep, released, then a collection.
  const script = `
    import("${new URL("../dist/index.js", import.meta.url).href}").then(async ({ RingConsumer, createRing, releaseWaits, waitReadable }) => {
      for (let i = 0; i < 2000; i++) {
        const c = new RingConsumer(createRing(4 << 20)), a = new AbortController();
        const p = waitReadable(c, { watchdogMs: 60000, signal: a.signal });
        a.abort();
        await p;
        releaseWaits(c);
      }
      await new Promise((r) => setTimeout(r, 50));
      globalThis.gc();
      await new Promise((r) => setTimeout(r, 50));
      globalThis.gc();
      console.log(Math.round(process.memoryUsage().arrayBuffers / 1e6));
    });`;
  const r = spawnSync(process.execPath, ["--expose-gc", "--input-type=module", "-e", script], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(Number(r.stdout) < 500, `${r.stdout.trim()} MB of ArrayBuffers left`);
});

test("peek/release is zero-copy and idempotent until released", () => {
  const sab = createRing(256);
  const p = new RingProducer(sab);
  const c = new RingConsumer(sab);
  p.tryPush(bytes(1, 2, 3));
  p.tryPush(bytes(4));
  const m = c.peek();
  assert.deepEqual(m.bytes, bytes(1, 2, 3));
  assert.equal(m.bytes.buffer, sab); // a view, not a copy
  assert.deepEqual(c.peek().bytes, bytes(1, 2, 3)); // not released: same message again
  assert.equal(m.release(), false); // producer was not waiting
  assert.throws(() => m.release(), (e) => e.kind === "corrupt");
  assert.deepEqual(c.pop(), bytes(4));
  // A waiting producer is reported.
  while (p.tryPush(new Uint8Array(100)));
  assert.equal(p.prepareWait(100), true);
  assert.equal(c.peek().release(), true);
});

test("attach at an offset validates without rewriting", () => {
  const mem = new SharedArrayBuffer(4096);
  initRing(mem, 1024, 512);
  const before = new Uint8Array(mem.slice(1024, 1024 + 256));
  const ring = Ring.attach(mem, 1024);
  ring.producer().tryPush(bytes(9, 9));
  assert.deepEqual(ring.consumer().pop(), bytes(9, 9));
  assert.deepEqual(new Uint8Array(mem.slice(1024, 1036)), before.subarray(0, 12)); // magic/version/capacity intact
  assert.throws(() => Ring.attach(mem, 0), (e) => e.kind === "bad-header");
  assert.throws(() => Ring.attach(mem, 1000), (e) => e.kind === "bad-header"); // misaligned
});
