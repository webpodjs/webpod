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
}
