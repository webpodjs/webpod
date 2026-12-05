// The FS Worker with an origin out of storage on demand (page.js's quota checks): while armed, every
// OPFS sync access handle write throws QuotaExceededError, as a full origin's does. With webkit,
// as WebKit's full origin does instead: writes through open handles go on, but no new sync
// access handle is granted (InvalidStateError, not QuotaExceededError) and the estimate is at the quota.
// Either way no createWritable stream is granted (QuotaExceededError): WebKit writes new files with
// one where it has it. With disk, as a full disk does in Chromium: besides the failing
// writes, no new directory or file is made (NotFoundError, where an existing one opens as before).
// With untilRemoved, it is disarmed by the first removal of an entry (the room it frees). Each test-quota reply
// counts the sync access handles and createWritable streams refused since the last one (refused).
let armed = false;
let refused = 0;
let webkit = false;
let disk = false;
let untilRemoved = false;
const removeEntry = FileSystemDirectoryHandle.prototype.removeEntry;
FileSystemDirectoryHandle.prototype.removeEntry = async function (...args) {
  const r = await removeEntry.apply(this, args);
  if (armed && untilRemoved) armed = false;
  return r;
};
for (const [proto, method] of [[FileSystemDirectoryHandle.prototype, "getDirectoryHandle"], [FileSystemDirectoryHandle.prototype, "getFileHandle"]]) {
  const get = proto[method];
  proto[method] = async function (name, options) {
    if (!(armed && disk && options?.create)) return get.call(this, name, options);
    try {
      return await get.call(this, name, { create: false });
    } catch {
      throw new DOMException("A requested file or directory could not be found at the time an operation was processed.", "NotFoundError");
    }
  };
}
const write = FileSystemSyncAccessHandle.prototype.write;
FileSystemSyncAccessHandle.prototype.write = function (...args) {
  if (armed && !webkit) throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
  return write.apply(this, args);
};
const createSync = FileSystemFileHandle.prototype.createSyncAccessHandle;
FileSystemFileHandle.prototype.createSyncAccessHandle = function (...args) {
  if (armed && webkit) {
    refused++;
    return Promise.reject(new DOMException("The object is in an invalid state.", "InvalidStateError"));
  }
  return createSync.apply(this, args);
};
const createWritable = FileSystemFileHandle.prototype.createWritable;
if (createWritable) {
  FileSystemFileHandle.prototype.createWritable = function (...args) {
    if (armed) {
      refused++;
      return Promise.reject(new DOMException("The quota has been exceeded.", "QuotaExceededError"));
    }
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
    disk = e.data.disk === true;
    untilRemoved = e.data.untilRemoved === true;
    self.postMessage({ type: "test-quota", armed, refused });
    refused = 0;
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
