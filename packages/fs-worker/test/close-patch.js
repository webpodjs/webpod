// The metadata logs' sync access handles closed under the FS Worker, as WebKit closes a handle it invalidates: set up
// before the FS Worker's module (test/close-worker.js); the message { type: "t79-close-logs" } closes those open, then
// answers { type: "t79-closed", closed }.
const logs = new Set();
const orig = FileSystemFileHandle.prototype.createSyncAccessHandle;
FileSystemFileHandle.prototype.createSyncAccessHandle = async function (...args) {
  const h = await orig.apply(this, args);
  if (/^meta2?\.[ab]$/.test(this.name)) logs.add(h);
  return h;
};
self.addEventListener("message", ({ data }) => {
  if (data?.type !== "t79-close-logs") return;
  for (const h of logs) h.close();
  self.postMessage({ type: "t79-closed", closed: logs.size });
  logs.clear();
});
