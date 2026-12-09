//: What the browser does to a pod's storage when it deletes an origin's (Safari's tracking prevention: a cross-site
// execution origin's): the pod's directories go. In this page's origin (index.js), or in the execution origin's (wipe.html in a frame
// there: the same origin under the same top-level site, so the exec frame's storage partition).
export async function wipe(id) {
  const root = await navigator.storage.getDirectory();
  const stores = [];
  for (const store of ["webpod-pods", "webpod-snapshots", "webpod-ws", "webpod-home"]) {
    try {
      await (await root.getDirectoryHandle(store)).removeEntry(id, { recursive: true });
      stores.push(store);
    } catch {
      // (not there)
    }
  }
  // What this origin's localStorage notes of pods' storage (pod.backend.storage.lost): none in an execution origin.
  const notes = Object.keys(localStorage).filter((k) => k.startsWith("webpod-storage:"));
  return { stores, notes };
}

if (window.parent !== window) {
  window.addEventListener("message", async (e) => {
    if (e.data?.type === "wipe") e.source.postMessage({ type: "wiped", ...(await wipe(e.data.id)) }, e.origin);
  });
  window.parent.postMessage({ type: "wipe-ready" }, "*");
}
