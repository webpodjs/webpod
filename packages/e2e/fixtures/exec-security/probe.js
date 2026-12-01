// Runs in the execution origin with the execution frame's headers (lib/exec-origin.mjs): reports
// isolation, SharedArrayBuffer and Atomics.wait in a Worker, the storage it sees, and what its
// document and a Worker served as host Workers will be (CSP connect-src 'none') can send to the
// app. Requests to the app go to /__cookie, which records their Cookie header.
const q = new URLSearchParams(location.search);
const app = q.get("app");
const id = q.get("id");
const target = (from) => `${app}/__cookie?id=${id}&from=${from}`;
const attempt = async (f) => {
  try {
    await Promise.race([f(), new Promise((_, rj) => setTimeout(() => rj(new Error("timeout")), 3000))]);
    return "allowed";
  } catch (e) {
    return `blocked: ${e?.message ?? e}`.slice(0, 120);
  }
};
const worker = (url, message) =>
  new Promise((resolve) => {
    const w = new Worker(url, { type: "module" });
    w.onmessage = (e) => (resolve(e.data), w.terminate());
    w.onerror = (e) => resolve({ error: e.message ?? "worker error" });
    w.postMessage(message);
  });
const r = { crossOriginIsolated, sab: typeof SharedArrayBuffer === "function" };
r.worker = await worker("./probe-worker.js", {});
try {
  const d = await navigator.storage.getDirectory();
  r.opfs = [];
  for await (const k of d.keys()) r.opfs.push(k);
} catch (e) {
  r.opfs = [`error: ${e}`];
}
r.idb = await indexedDB.databases().then((l) => l.map((d) => d.name), (e) => [`error: ${e}`]);
r.caches = await caches.keys().catch((e) => [`error: ${e}`]);
new BroadcastChannel("webpod-app").postMessage("from the execution origin");
r.document = {
  cors: await attempt(async () => (await fetch(target("doc-cors"), { credentials: "include", mode: "cors" })).text()),
  noCors: await attempt(() => fetch(target("doc-no-cors"), { credentials: "include", mode: "no-cors" })),
};
r.host = await worker("./host-worker.js", { app, target: target("host") });
parent.postMessage({ type: "probe-report", report: r }, app);
