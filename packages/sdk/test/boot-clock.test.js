// The boot's deadline against an engine that reports its download: bootTimeoutMs counts from the download's
// end, the download fails the boot only when it makes no progress for downloadStallMs; an engine that reports none
// has the deadline from the boot message, as before.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PodHost } from "../dist/index.js";

const manifest = {
  abi: 1, engine: "mock", arch: "x86_64", worker: "engine.js", threads: true, maxCpus: 4, defaultCmdline: "console=hvc0",
  assets: {}, build: { commit: "mock", wasm: "0".repeat(64) }, kernel: { vmlinux: "1".repeat(64), initramfs: "2".repeat(64) },
};

// A Worker that answers prepare and boot with the messages script gives it (after their delays, ms), then never anything.
function fakeEngine(onBoot, onPrepare = () => []) {
  return () => {
    const w = {
      onmessage: null,
      onerror: null,
      terminated: false,
      postMessage(m) {
        const script = m.type === "boot" ? onBoot() : m.type === "prepare" ? onPrepare() : [];
        let at = 0;
        for (const [delay, msg] of script) {
          at += delay;
          setTimeout(() => { if (!w.terminated) w.onmessage?.({ data: msg }); }, at);
        }
      },
      terminate() { w.terminated = true; },
    };
    return w;
  };
}
const progress = (loaded, total, done = false) => ({ type: "progress", loaded, total, done });
const start = (createWorker, extra = {}) =>
  PodHost.start({ manifestUrl: "http://x/manifest.json", loadManifest: async () => manifest, createWorker, memoryBytes: 1 << 28, cpus: 1, ...extra });

test("a download longer than the boot's deadline: the deadline counts from its end", async () => {
  // 600 ms of download in steps of 100 (bootTimeoutMs 200), then 100 ms to the engine's own failure
  const steps = Array.from({ length: 6 }, (_, i) => [100, progress((i + 1) * 1e6, 6e6)]);
  const t0 = performance.now();
  await assert.rejects(start(fakeEngine(() => [...steps, [0, progress(6e6, 6e6, true)], [100, { type: "error", message: "after the download" }]]), { bootTimeoutMs: 200, downloadStallMs: 1000 }),
    (e) => e.code === "ENGINE_UNAVAILABLE" && /engine stopped during boot: after the download/.test(e.message));
  assert.ok(performance.now() - t0 >= 650);
});

test("a download that makes no progress fails the boot, saying how far it got", async () => {
  await assert.rejects(start(fakeEngine(() => [[50, progress(1.5e6, 0)], [50, progress(12.3e6, 28.8e6)]]), { bootTimeoutMs: 100, downloadStallMs: 1000 }),
    (e) => e.code === "ENGINE_UNAVAILABLE" && e.message === "ENGINE_UNAVAILABLE: downloading the engine (12.3 / 28.8 MB) made no progress for 1 s");
  // its size unknown (a coded response)
  await assert.rejects(start(fakeEngine(() => [[0, progress(4e6, 0)]]), { bootTimeoutMs: 100, downloadStallMs: 1000 }),
    (e) => e.message === "ENGINE_UNAVAILABLE: downloading the engine (4.0 MB) made no progress for 1 s");
});

test("the deadline runs again once the download is done, and without progress from the boot message", async () => {
  await assert.rejects(start(fakeEngine(() => [[0, progress(1e6, 2e6)], [50, progress(2e6, 2e6, true)]]), { bootTimeoutMs: 200, downloadStallMs: 5000 }),
    (e) => e.code === "ENGINE_UNAVAILABLE" && /^ENGINE_UNAVAILABLE: engine did not report its channels/.test(e.message));
  const t0 = performance.now();
  await assert.rejects(start(fakeEngine(() => []), { bootTimeoutMs: 200 }), (e) => /^ENGINE_UNAVAILABLE: engine did not report its channels/.test(e.message));
  assert.ok(performance.now() - t0 < 1000);
});

test("a prepared engine's download: its progress before the boot, its watch from the boot message", async () => {
  const prepared = await PodHost.prepare({ manifestUrl: "http://x/manifest.json", loadManifest: async () => manifest, createWorker: fakeEngine(() => [], () => [[0, progress(3e6, 9e6)]]), memoryBytes: 1 << 28 });
  await new Promise((r) => setTimeout(r, 50));
  await assert.rejects(start(undefined, { prepared, bootTimeoutMs: 100, downloadStallMs: 1000 }),
    (e) => e.message === "ENGINE_UNAVAILABLE: downloading the engine (3.0 / 9.0 MB) made no progress for 1 s");
  // done before the boot: the deadline from the boot message
  const ready = await PodHost.prepare({ manifestUrl: "http://x/manifest.json", loadManifest: async () => manifest, createWorker: fakeEngine(() => [], () => [[0, progress(9e6, 9e6, true)], [0, { type: "prepared" }]]), memoryBytes: 1 << 28 });
  await ready.ready;
  await assert.rejects(start(undefined, { prepared: ready, bootTimeoutMs: 100, downloadStallMs: 5000 }), (e) => /^ENGINE_UNAVAILABLE: engine did not report its channels/.test(e.message));
});

test("the deadline's error says where the boot got to", async () => {
  await assert.rejects(start(fakeEngine(() => [[0, progress(2e6, 2e6, true)], [0, { type: "phase", name: "main" }]]), { bootTimeoutMs: 100, downloadStallMs: 5000 }),
    (e) => /^ENGINE_UNAVAILABLE: engine did not report its channels \(its last step: engine main, at 0\.\d s\)$/.test(e.message));
  await assert.rejects(start(fakeEngine(() => []), { bootTimeoutMs: 100 }),
    (e) => /^ENGINE_UNAVAILABLE: engine did not report its channels \(its last step: worker, at 0\.\d s\)$/.test(e.message));
});

test("the deadline waits on while the boot's other downloads progress (a boot snapshot's import), not past their stall", async () => {
  const listeners = new Set();
  const downloads = { onDownload: (l) => (listeners.add(l), () => listeners.delete(l)) };
  // 500 ms of the FS Worker's progress, every 50 ms (bootTimeoutMs 100): the boot fails 200 ms after its last
  const timer = setInterval(() => { for (const l of listeners) l(); }, 50);
  setTimeout(() => clearInterval(timer), 500);
  const t0 = performance.now();
  await assert.rejects(start(fakeEngine(() => [[0, progress(2e6, 2e6, true)]]), { bootTimeoutMs: 100, downloadStallMs: 200, downloads }),
    (e) => /^ENGINE_UNAVAILABLE: engine did not report its channels/.test(e.message));
  const ms = performance.now() - t0;
  assert.ok(ms >= 650 && ms < 1500, `${Math.round(ms)} ms`);
  assert.equal(listeners.size, 0, "unsubscribed");
  // none: the deadline as before
  const t1 = performance.now();
  await assert.rejects(start(fakeEngine(() => [[0, progress(2e6, 2e6, true)]]), { bootTimeoutMs: 100, downloadStallMs: 200, downloads }),
    (e) => /^ENGINE_UNAVAILABLE: engine did not report its channels/.test(e.message));
  assert.ok(performance.now() - t1 < 450);
});
