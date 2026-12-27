// Served as host node Workers are in the execution origin (lib/exec-origin.mjs:
// script-src 'self' blob: data: 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'none'): whatever npm's code
// does with the Worker's own APIs, no request leaves; blob: and data: modules (the ESM loader) still load.
const attempt = async (f) => {
  try {
    await Promise.race([f(), new Promise((_, rj) => setTimeout(() => rj(new Error("timeout")), 3000))]);
    return "allowed";
  } catch (e) {
    return `blocked: ${e?.message ?? e}`.slice(0, 120);
  }
};
self.onmessage = async ({ data: { app, target } }) => {
  const r = {
    fetch: await attempt(() => fetch(target + "-fetch", { credentials: "include", mode: "no-cors" })),
    ws: await attempt(() => new Promise((ok, fail) => { const s = new WebSocket(app.replace(/^http/, "ws") + "/"); s.onopen = ok; s.onerror = () => fail(new Error("ws error")); })),
    xhr: await attempt(() => new Promise((ok, fail) => { const x = new XMLHttpRequest(); x.open("GET", target + "-xhr"); x.withCredentials = true; x.onload = ok; x.onerror = () => fail(new Error("xhr error")); x.send(); })),
    es: await attempt(() => new Promise((ok, fail) => { const s = new EventSource(target + "-es", { withCredentials: true }); s.onopen = ok; s.onerror = () => (s.close(), fail(new Error("es error"))); })),
    blobImport: await import(URL.createObjectURL(new Blob(["export default 1"], { type: "text/javascript" }))).then(() => "ok", (e) => `failed: ${e}`),
    dataImport: await import("data:text/javascript,export%20default%201").then(() => "ok", (e) => `failed: ${e}`),
  };
  self.postMessage(r);
};
