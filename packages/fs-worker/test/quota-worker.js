// The FS Worker with an origin out of storage on demand (page.js's quota checks): while armed, every
// OPFS sync access handle write throws QuotaExceededError, as a full origin's does. With webkit,
// as WebKit's full origin does instead: writes through open handles go on, but no new sync
// access handle is granted (InvalidStateError, not QuotaExceededError) and the estimate is at the quota.
// Either way no createWritable stream is granted (QuotaExceededError): WebKit writes new files with
// one where it has it.
let armed = false;
let webkit = false;
const write = FileSystemSyncAccessHandle.prototype.write;
FileSystemSyncAccessHandle.prototype.write = function (...args) {
  if (armed && !webkit) throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
  return write.apply(this, args);
};
const createSync = FileSystemFileHandle.prototype.createSyncAccessHandle;
FileSystemFileHandle.prototype.createSyncAccessHandle = function (...args) {
  if (armed && webkit) return Promise.reject(new DOMException("The object is in an invalid state.", "InvalidStateError"));
  return createSync.apply(this, args);
};
const createWritable = FileSystemFileHandle.prototype.createWritable;
if (createWritable) {
  FileSystemFileHandle.prototype.createWritable = function (...args) {
    if (armed) return Promise.reject(new DOMException("The quota has been exceeded.", "QuotaExceededError"));
    return createWritable.apply(this, args);
  };
}
const estimate = StorageManager.prototype.estimate;
StorageManager.prototype.estimate = async function (...args) {
  const e = await estimate.apply(this, args);
  return armed && webkit ? { ...e, usage: e.quota } : e;
};
// Messages that arrive while the worker module loads wait for its handler.
let early = [];
self.addEventListener("message", (e) => {
  if (e.data?.type === "test-quota") {
    e.stopImmediatePropagation();
    armed = e.data.armed;
    webkit = e.data.webkit === true;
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
