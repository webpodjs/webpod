// The FS Worker as on Safari and iOS (page.js's bigQuota checks): WebKit with a quota of tens of GB, where new
// files go through sync access handles, not createWritable. The estimate says 8 GiB of quota.
const estimate = StorageManager.prototype.estimate;
StorageManager.prototype.estimate = async function () {
  return { ...(await estimate.call(this)), quota: 8 * 2 ** 30 };
};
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
