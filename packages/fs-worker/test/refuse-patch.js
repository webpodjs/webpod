// Sync access handles refused for a while from the FS Worker's start (Safari under load, or while the page that held
// the origin's files goes), set up before the FS Worker's module (test/refuse-worker.js): ?refuseMs=<ms>.
const until = performance.now() + Number(new URL(self.location.href).searchParams.get("refuseMs") ?? 0);
const orig = FileSystemFileHandle.prototype.createSyncAccessHandle;
FileSystemFileHandle.prototype.createSyncAccessHandle = function (...args) {
  return performance.now() < until ? Promise.reject(new DOMException("I/O error", "UnknownError")) : orig.apply(this, args);
};
