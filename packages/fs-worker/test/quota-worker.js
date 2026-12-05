// The FS Worker with an origin out of storage on demand (page.js's quota checks): while armed, every
// OPFS sync access handle write throws QuotaExceededError, as a full origin's does. With webkit,
// as WebKit's full origin does instead: writes through open handles go on, but no new sync
// access handle is granted (InvalidStateError, not QuotaExceededError) and the estimate is at the quota.
// Either way no createWritable stream is granted (QuotaExceededError): WebKit writes new files with
// one where it has it. With disk, as a full disk does in Chromium: besides the failing
// writes, no new directory or file is made (NotFoundError, where an existing one opens as before).
// With untilRemoved, it is disarmed by the first removal of an entry (the room it frees). Each test-quota reply
// counts the sync access handles and createWritable streams refused since the last one (refused).
// With capacity, a sync access handle's file holds what WebKit charges it (docs/design/opfs-quota.md §2): the
// power of two above its last byte written or truncated to, 1 MiB at least, as much as its size when it is opened;
// while armed nothing grows past that (QuotaExceededError, also with webkit). The reply then has, for each metadata log
// file opened (meta*), its name, size, capacity and where its last write that was not all zeros ended (records). And
// logReserve sets the FS Worker's setLogReserve (WebKit's, in any browser).
let armed = false;
let refused = 0;
let webkit = false;
let disk = false;
let untilRemoved = false;
let capacity = false;
const MIB = 1 << 20;
/** The least power of two above `n`, 1 MiB at least. */
const above = (n) => { let p = MIB; while (p <= n) p *= 2; return p; };
/** Sync access handles and what their files hold: { name, cap, records }; the logs' too, in order. */
const held = new WeakMap();
const logs = [];
const quotaExceeded = () => new DOMException("The quota has been exceeded.", "QuotaExceededError");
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
  if (armed && !webkit) throw quotaExceeded();
  const f = capacity && held.get(this);
  if (f) {
    const end = (args[1]?.at ?? 0) + (args[0].byteLength ?? args[0].length);
    if (end > f.cap) {
      if (armed) {
        refused++;
        throw quotaExceeded();
      }
      f.cap = above(end);
    }
    if (f.log && end > f.records && new Uint8Array(args[0].buffer ?? args[0], args[0].byteOffset ?? 0, args[0].byteLength).some((b) => b !== 0)) f.records = end;
  }
  return write.apply(this, args);
};
const truncate = FileSystemSyncAccessHandle.prototype.truncate;
FileSystemSyncAccessHandle.prototype.truncate = function (n) {
  const f = capacity && held.get(this);
  if (f && n > 0 && above(n) > f.cap) {
    if (armed) {
      refused++;
      throw quotaExceeded();
    }
    f.cap = above(n);
  }
  if (f?.log) f.records = Math.min(f.records, n);
  return truncate.call(this, n);
};
const createSync = FileSystemFileHandle.prototype.createSyncAccessHandle;
FileSystemFileHandle.prototype.createSyncAccessHandle = async function (...args) {
  if (armed && webkit) {
    refused++;
    throw new DOMException("The object is in an invalid state.", "InvalidStateError");
  }
  const h = await createSync.apply(this, args);
  const size = h.getSize();
  const f = { name: this.name, cap: size ? above(size - 1) : 0, records: size, log: /^meta/.test(this.name), h };
  held.set(h, f);
  if (f.log) logs.push(f);
  return h;
};
const createWritable = FileSystemFileHandle.prototype.createWritable;
if (createWritable) {
  FileSystemFileHandle.prototype.createWritable = function (...args) {
    if (armed) {
      refused++;
      return Promise.reject(quotaExceeded());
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
let pkg = null;
self.addEventListener("message", (e) => {
  if (e.data?.type === "test-quota") {
    e.stopImmediatePropagation();
    armed = e.data.armed;
    webkit = e.data.webkit === true;
    disk = e.data.disk === true;
    untilRemoved = e.data.untilRemoved === true;
    capacity = e.data.capacity === true;
    if (typeof e.data.logReserve === "boolean") pkg?.setLogReserve(e.data.logReserve);
    const open = logs.filter((f) => { try { f.size = f.h.getSize(); return true; } catch { return false; } });
    self.postMessage({ type: "test-quota", armed, refused, logs: open.map(({ name, size, cap, records }) => ({ name, size, cap, records })) });
    refused = 0;
  } else if (early && !e.__replayed) {
    e.stopImmediatePropagation();
    early.push(e);
  }
});
await import("/dist/worker.js");
pkg = await import("/dist/pkg/webpod_fs_wasm.js");
const queued = early;
early = null;
for (const e of queued) {
  const again = new MessageEvent("message", { data: e.data, ports: [...e.ports] });
  again.__replayed = true;
  self.dispatchEvent(again);
}
