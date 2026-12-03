// The origin's storage calls of the FS Worker in flight: which one does not answer, for an init step that does
// not finish (its error names it) and a pod whose storage stops answering later (a warning). WebKit's storage of a
// site left inconsistent (its website data deleted in part) may never settle some calls, and the pod waited for them
// without a word. Wraps the asynchronous entry points of OPFS, IndexedDB and Web Locks in this Worker (not a sync
// access handle's read and write: they are synchronous).

const pending = new Map();
let next = 0;

/** `p` (a promise) tracked as `what` until it settles. */
function track(what, p) {
  const id = next++;
  pending.set(id, { what, since: performance.now() });
  const done = () => pending.delete(id);
  p.then(done, done);
  return p;
}

const names = (args) => (typeof args[0] === "string" ? JSON.stringify(args[0]) : "");
function wrap(proto, key, label) {
  const orig = proto?.[key];
  if (typeof orig !== "function") return;
  Object.defineProperty(proto, key, {
    configurable: true,
    writable: true,
    value: function (...args) {
      const r = orig.apply(this, args);
      return r && typeof r.then === "function" ? track(label + "(" + names(args) + ")", r) : r;
    },
  });
}

/** Installs the tracking (once). */
export function watchStorage() {
  if (self.__webpodStorageWatch) return;
  self.__webpodStorageWatch = true;
  const sm = self.StorageManager?.prototype;
  wrap(sm, "getDirectory", "OPFS getDirectory");
  for (const k of ["estimate", "persist", "persisted"]) wrap(sm, k, "navigator.storage." + k);
  const dir = self.FileSystemDirectoryHandle?.prototype;
  for (const k of ["getDirectoryHandle", "getFileHandle", "removeEntry"]) wrap(dir, k, "OPFS " + k);
  const file = self.FileSystemFileHandle?.prototype;
  for (const k of ["createSyncAccessHandle", "createWritable", "getFile"]) wrap(file, k, "OPFS " + k);
  const stream = self.FileSystemWritableFileStream?.prototype;
  for (const k of ["write", "close"]) wrap(stream, k, "OPFS writable " + k);
  // A lock request that does not wait (ifAvailable: it is granted or not at once) is pending until its callback runs.
  // Others wait for the lock's holder (another tab's workspace) as long as it holds it.
  const locks = self.LockManager?.prototype;
  if (typeof locks?.request === "function") {
    const orig = locks.request;
    Object.defineProperty(locks, "request", {
      configurable: true,
      writable: true,
      value: function (name, ...rest) {
        if (rest.length < 2 || rest[0]?.ifAvailable !== true) return orig.call(this, name, ...rest);
        const cb = rest.pop();
        let granted;
        track("Web Locks request(" + JSON.stringify(String(name)) + ")", new Promise((r) => (granted = r)));
        const r = orig.call(this, name, ...rest, (lock) => {
          granted();
          return cb(lock);
        });
        r.catch?.(() => granted());
        return r;
      },
    });
  }
  // An IndexedDB open is pending until its request succeeds, fails or is blocked.
  const idb = self.IDBFactory?.prototype;
  for (const k of ["open", "deleteDatabase"]) {
    const orig = idb?.[k];
    if (typeof orig !== "function") continue;
    Object.defineProperty(idb, k, {
      configurable: true,
      writable: true,
      value: function (...args) {
        const req = orig.apply(this, args);
        let settled;
        track("IndexedDB " + k + "(" + names(args) + ")", new Promise((r) => (settled = r)));
        for (const e of ["success", "error", "blocked"]) req.addEventListener(e, () => settled(), { once: true });
        return req;
      },
    });
  }
}

/** The storage call in flight longest, `{ what, ms }`, or null. */
export function oldestStorageCall() {
  let oldest = null;
  for (const c of pending.values()) if (!oldest || c.since < oldest.since) oldest = c;
  return oldest && { what: oldest.what, ms: Math.round(performance.now() - oldest.since) };
}

/** The calls in flight for `ms` and more, longest first, that `seen` has not got yet (added to it). */
export function stalledStorageCalls(ms, seen) {
  const now = performance.now(), out = [];
  for (const [id, c] of pending) {
    if (now - c.since < ms || seen.has(id)) continue;
    seen.add(id);
    out.push({ what: c.what, ms: Math.round(now - c.since) });
  }
  return out.sort((a, b) => b.ms - a.ms);
}

/** What a user does about a site's storage that does not answer. */
export const STORAGE_ADVICE = "this site's storage is not responding (left inconsistent: its data deleted in part?); clearing the site's data in the browser's settings fixes it (Safari: Website Data)";
