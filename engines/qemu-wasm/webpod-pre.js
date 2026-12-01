// Linked with --pre-js: runs in the engine Worker and in every pthread Worker before emscripten.
//
// Engine threads must not use Atomics.waitAsync. Emscripten's pthread mailbox prefers it, and in
// JavaScriptCore (Safari, iOS, Playwright WebKit) its wake-ups between Workers are lost or delayed
// by up to the 30 s fallback timeout: the main loop starves and boot takes minutes (
// #657/#662). Without it the mailbox falls back to postMessage notifications. Emscripten tests
// `typeof Atomics.waitAsync` at every call, so removing it here is enough. Only engine Worker
// globals are affected, never the page.
if (typeof Atomics !== "undefined" && typeof Atomics.waitAsync === "function") {
  try {
    delete Atomics.waitAsync;
  } catch {
    // non-configurable in this engine: shadow it instead
  }
  if (typeof Atomics.waitAsync === "function") {
    Object.defineProperty(Atomics, "waitAsync", { value: undefined, configurable: true, writable: true });
  }
}

// JavaScriptCore does not count a wasm module's compiled code toward the heuristics that start a
// garbage collection, so the TB modules the JIT evicts (patches/0006) piled up uncollected: about
// 0.7 MB each, until WebKit killed the Web process at its 8 GiB footprint limit (npm install in a
// pod, Playwright WebKit, after about 10k instantiations with at most 3000 alive). Each
// instantiation (patches/0008) reports about 1 MiB through a short-lived ArrayBuffer, which JSC
// does count. Other engines collect them without help.
if (typeof navigator !== "undefined" && /AppleWebKit\//.test(navigator.userAgent) &&
    !/(Chrome|Chromium|Edg)\//.test(navigator.userAgent)) {
  let instantiations = 0;
  Module.webpodJitAllocated = () => {
    // Kept in a property: the build's minifier drops an allocation that nothing uses. Never
    // written, so its pages are not committed; the previous one becomes garbage.
    if (++instantiations % 32 === 0) Module.webpodGcPressure = new ArrayBuffer(32 << 20);
  };
  // JavaScriptCore keeps a thread's heap access while it waits in memory.atomic.wait, so a garbage
  // collection of that thread's heap cannot end until the thread allocates again, and the page's GC
  // helper threads (one fewer than the cores, shared by every Worker) wait with it meanwhile. Idle
  // engine threads in the middle of a collection (the pressure above, then a halted vCPU) held every
  // helper, and a collection a host process waited for (a WebAssembly.Memory past JSC's 8 fast
  // memories, a Worker's heap shutting down) never ended: vite dev never listened. A futex
  // wait that times out, at least every 100 ms in a thread that waits for long
  // (emsdk-futex-cap.patch), calls this (emsdk-futex-gc.patch, webpod-lib.js): an ArrayBuffer's
  // extra memory report is where JSC lets the thread take its collection to the end.
  let futexIdleAt = 0;
  Module.webpodFutexTimedOut = () => {
    const now = performance.now();
    if (now - futexIdleAt < 50) return;
    futexIdleAt = now;
    Module.webpodFutexIdle = new ArrayBuffer(4096);
  };
}
