// Linked with --js-library (Dockerfile): JavaScript the engine's C calls.
mergeInto(LibraryManager.library, {
  // emscripten_futex_wait calls it when a wait times out (emsdk-futex-gc.patch): webpod-pre.js's
  // Module.webpodFutexTimedOut, set in JavaScriptCore only.
  webpod_futex_timed_out: () => {
    if (Module.webpodFutexTimedOut) Module.webpodFutexTimedOut();
  },
});
