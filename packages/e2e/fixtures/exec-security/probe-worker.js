// SharedArrayBuffer and Atomics.wait in a Worker of the execution origin (what the engine and the
// FS Worker need).
self.onmessage = () => {
  const r = { sab: typeof SharedArrayBuffer === "function", coi: self.crossOriginIsolated };
  try {
    const i32 = new Int32Array(new SharedArrayBuffer(8));
    r.wait = Atomics.wait(i32, 0, 0, 10);
    Atomics.store(i32, 1, 7);
    r.notify = Atomics.notify(i32, 1);
  } catch (e) {
    r.wait = `error: ${e}`;
  }
  self.postMessage(r);
};
