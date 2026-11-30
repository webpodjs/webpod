// The FS Worker with an origin out of storage on demand (page.js's quota checks): while armed, every
// OPFS sync access handle write throws QuotaExceededError, as a full origin's does.
let armed = false;
const write = FileSystemSyncAccessHandle.prototype.write;
FileSystemSyncAccessHandle.prototype.write = function (...args) {
  if (armed) throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
  return write.apply(this, args);
};
// Messages that arrive while the worker module loads wait for its handler.
let early = [];
self.addEventListener("message", (e) => {
  if (e.data?.type === "test-quota") {
    e.stopImmediatePropagation();
    armed = e.data.armed;
    self.postMessage({ type: "test-quota", armed });
  } else if (early && !e.__replayed) {
    e.stopImmediatePropagation();
    early.push(e);
  }
});
await import("/dist/worker.js");
const queued = early;
early = null;
for (const e of queued) {
  const again = new MessageEvent("message", { data: e.data, ports: [...e.ports] });
  again.__replayed = true;
  self.dispatchEvent(again);
}
