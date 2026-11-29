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
