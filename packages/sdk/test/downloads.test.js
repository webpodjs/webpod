// Waits on downloads: the FS Worker's download messages keep a boot snapshot's import (a DeviceWorker request
// with downloadStallMs; the engine's too, which it waits behind) and the agent's hello open while they make progress;
// they fail once they make none.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DeviceWorker, createAgentBackend } from "../dist/index.js";
import { progressTimeout } from "../dist/timers.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("progressTimeout: past ms only once there was no progress for stallMs; cancel", async () => {
  const t0 = performance.now();
  let at;
  const w = progressTimeout(100, 80, () => (at = performance.now() - t0));
  for (let i = 0; i < 6; i++) {
    await sleep(40);
    w.progress();
  }
  assert.equal(at, undefined, "kept open by progress");
  await sleep(200);
  assert.ok(at >= 300 && at < 450, `fired at ${at} ms (last progress at 240)`);
  // No progress at all: at ms (the longer of the two)
  const t1 = performance.now();
  let at1;
  progressTimeout(120, 40, () => (at1 = performance.now() - t1));
  await sleep(200);
  assert.ok(at1 >= 115 && at1 < 190, `fired at ${at1} ms`);
  let late = false;
  const c = progressTimeout(30, 30, () => (late = true));
  c.cancel();
  c.progress();
  await sleep(80);
  assert.equal(late, false);
});

function fakeWorker() {
  let fake;
  const dw = new DeviceWorker("fake", {
    createWorker: () => (fake = { onmessage: null, onerror: null, terminate() {}, posted: [], postMessage(m) { this.posted.push(m); } }),
    timeoutMs: 50,
    onLog: () => {},
  });
  return { dw, fake, download: (bytes) => fake.onmessage({ data: { type: "download", bytes } }) };
}

test("DeviceWorker: stop waits longer for a Worker that says it is storing (a boot snapshot's RAM), else its grace", async () => {
  // Its answer to stop: "stopped" after 300 ms, saying "storing" first or not.
  const stopper = (storing) => {
    let fake;
    const dw = new DeviceWorker("fake", {
      createWorker: () => (fake = {
        onmessage: null, onerror: null, terminated: false,
        terminate() { this.terminated = true; },
        postMessage(m) {
          if (m.type !== "stop") return;
          if (storing) this.onmessage({ data: { type: "storing", what: "the boot snapshot's RAM" } });
          setTimeout(() => !this.terminated && this.onmessage({ data: { type: "stopped" } }), 300);
        },
      }),
      onLog: () => {},
    });
    return { dw, fake: () => fake };
  };
  let w = stopper(true);
  let t0 = performance.now();
  await w.dw.stop(100);
  assert.ok(performance.now() - t0 >= 290, "waited for its stopped");
  w = stopper(false);
  t0 = performance.now();
  await w.dw.stop(100);
  const took = performance.now() - t0;
  assert.ok(took >= 95 && took < 250, `its grace only (${Math.round(took)} ms)`);
  assert.equal(w.fake().terminated, true);
});

test("DeviceWorker.stopNow: a stop that waits for what the Worker stores ends at once, the Worker terminated; its own bounds stay", async () => {
  // A Worker that stores at stop and has not stopped when the page goes into the back/forward cache.
  let fake;
  const dw = new DeviceWorker("fake", {
    createWorker: () => (fake = {
      onmessage: null, onerror: null, terminated: false, posted: [],
      terminate() { this.terminated = true; },
      postMessage(m) {
        this.posted.push(m);
        if (m.type === "stop" && !m.quick) this.onmessage({ data: { type: "storing", what: "the boot snapshot's RAM" } });
      },
    }),
    onLog: () => {},
  });
  let ended = false;
  const stopping = dw.stop(100).then(() => (ended = true));
  await sleep(300);
  assert.equal(fake.terminated, false, "past its grace: it waits for the store");
  const t0 = performance.now();
  assert.equal(dw.stopNow(), true);
  assert.ok(performance.now() - t0 < 50, "at once");
  assert.equal(fake.terminated, true);
  assert.deepEqual(fake.posted.map((m) => m.type), ["stop"], "no other stop");
  await stopping;
  assert.equal(ended, true);
  await assert.rejects(dw.request({ type: "snapshots" }, () => true), (e) => e.code === "DISPOSED");
  // stopNow's own quick stop: its ring waits settled at once, its stopped never: its grace (150 ms), whatever it says.
  let q;
  const quick = new DeviceWorker("fake", {
    createWorker: () => (q = {
      onmessage: null, onerror: null, terminated: false,
      terminate() { this.terminated = true; },
      postMessage(m) {
        if (m.type !== "stop") return;
        Atomics.store(new Int32Array(m.done), 0, 1);
        this.onmessage({ data: { type: "storing", what: "the boot snapshot's RAM" } });
      },
    }),
    onLog: () => {},
  });
  const t1 = performance.now();
  assert.equal(quick.stopNow(), true);
  const took = performance.now() - t1;
  assert.ok(took >= 140 && took < 400, `its grace only (${Math.round(took)} ms)`);
  assert.equal(q.terminated, true);
});

test("DeviceWorker: a download request waits while the Worker's downloads make progress, fails once they make none", async () => {
  const { dw, fake, download } = fakeWorker();
  download(1e6); // before the request: not counted in its error
  const t0 = performance.now();
  const req = dw.request({ type: "fetch-boot-snapshot" }, (m) => m.type === "boot-snapshot", [], { downloadStallMs: 100 });
  for (let i = 1; i <= 5; i++) {
    await sleep(50);
    download(1e6 + i * 1.5e6);
  }
  assert.equal(dw.downloaded, 8.5e6);
  await assert.rejects(req, (e) => e.code === "ENGINE_UNAVAILABLE" && /^ENGINE_UNAVAILABLE: device worker fake: fetch-boot-snapshot: its download made no progress for \d+ s \(7\.5 MB downloaded\)$/.test(e.message));
  assert.ok(performance.now() - t0 >= 330, "past the Worker's timeoutMs and the last progress");
  // Answered while it downloads: resolves; other requests keep the Worker's timeoutMs.
  const ok = dw.request({ type: "fetch-boot-snapshot" }, (m) => m.type === "boot-snapshot", [], { downloadStallMs: 100 });
  await sleep(60);
  download(9e6);
  await sleep(60);
  fake.onmessage({ data: { type: "boot-snapshot", fetchedBytes: 1 } });
  assert.equal((await ok).fetchedBytes, 1);
  await assert.rejects(dw.request({ type: "ping" }, (m) => m.type === "pong"), /no reply to ping$/);
});

test("DeviceWorker: a download request waits on while other downloads it waits behind make progress (the engine's)", async () => {
  const { dw, download } = fakeWorker();
  const others = downloadsOf();
  const t0 = performance.now();
  const req = dw.request({ type: "fetch-boot-snapshot" }, (m) => m.type === "boot-snapshot", [], { downloadStallMs: 100, downloads: others.worker });
  for (let i = 0; i < 6; i++) {
    await sleep(50);
    others.tick(1e6);
  }
  download(2e5);
  await assert.rejects(req, (e) => /its download made no progress for \d+ s \(0\.2 MB downloaded\)$/.test(e.message));
  assert.ok(performance.now() - t0 >= 380, "past the others' last progress");
  assert.equal(others.listeners.size, 0, "unsubscribed");
});

function silentTransport() {
  return { readable: new ReadableStream({}), writable: new WritableStream({}) };
}

function downloadsOf() {
  const listeners = new Set();
  const worker = { downloaded: 0, onDownload: (l) => (listeners.add(l), () => listeners.delete(l)) };
  return { worker, listeners, tick: (n) => ((worker.downloaded += n), [...listeners].forEach((l) => l())) };
}

test("the agent's hello waits on past helloTimeoutMs while the FS Worker downloads, then says what it downloaded", async () => {
  const d = downloadsOf();
  const t0 = performance.now();
  const booting = createAgentBackend({ transport: silentTransport(), helloTimeoutMs: 100, helloDownloads: { stallMs: 100, worker: d.worker }, onLog: () => {} });
  booting.catch(() => {});
  for (let i = 0; i < 6; i++) {
    await sleep(50);
    d.tick(2e6);
  }
  await assert.rejects(booting, (e) => /^ENGINE_UNAVAILABLE: guest agent did not say hello \(the FS Worker downloaded 12\.0 MB meanwhile, nothing for the last \d+ s\)$/.test(e.message));
  assert.ok(performance.now() - t0 >= 380, "past the last progress");
  assert.equal(d.listeners.size, 0);
  // Nothing downloaded: at helloTimeoutMs, as before.
  const quiet = downloadsOf();
  const t1 = performance.now();
  await assert.rejects(createAgentBackend({ transport: silentTransport(), helloTimeoutMs: 100, helloDownloads: { stallMs: 50, worker: quiet.worker }, onLog: () => {} }), (e) => e.message === "ENGINE_UNAVAILABLE: guest agent did not say hello");
  assert.ok(performance.now() - t1 < 250);
});
