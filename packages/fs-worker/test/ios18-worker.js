// The FS Worker as on iOS 18 (page.js's packs checks): WebKit without createWritable, where every new object is
// written through a sync access handle, which WebKit charges at least 1 MiB of the origin's quota.
delete FileSystemFileHandle.prototype.createWritable;
// Messages that arrive while the worker module loads wait for its handler.
let early = [];
self.addEventListener("message", (e) => {
  if (early && !e.__replayed) {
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
