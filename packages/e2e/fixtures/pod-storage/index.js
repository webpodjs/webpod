//: Pod.listStorage / Pod.deleteStorage (pod-storage.spec.ts): host-only pods (the real FS Worker: workspace and home
// share; no engine), in this page or in the fixture's execution origin (?exec=1). The spec drives it step by step.
import { Pod } from "/sdk/index.js";
import { wipe } from "./wipe.js";

const params = new URLSearchParams(location.search);
const exec = params.get("exec") === "1" ? `http://127.0.0.1:${Number(location.port) + 5}/sdk/exec-frame.html` : undefined;
const logs = [];
const onLog = (level, text) => logs.push(level + " " + text);
let pod = null;
const err = (e) => ({ error: e?.code ?? String(e), message: String(e?.message ?? e) });

const options = (id) => ({
  guest: false,
  executionOrigin: exec ?? false,
  engine: { fs: { url: "/pkg/fs-worker/dist/worker.js", init: { podId: id, workspace: { localPaths: [] }, shares: ["webpod-home", "webpod-tmp"] }, options: { onLog } }, onLog },
  hostExec: { node: true, workerUrl: "/host-exec/dist/worker.js", onLog },
});

window.__boot = async (id) => {
  try {
    pod = await Pod.boot(options(id));
    return { storage: pod.backend.storage ?? null };
  } catch (e) {
    return { ...err(e), logs };
  }
};
/** The pod's storage gone where it runs: this page's origin, or the execution origin's (wipe.html in a frame there). */
window.__wipe = (id) => {
  if (!exec) return wipe(id);
  const origin = new URL(exec).origin;
  return new Promise((resolve) => {
    const frame = document.createElement("iframe");
    const onMessage = (e) => {
      if (e.origin !== origin) return;
      if (e.data?.type === "wipe-ready") frame.contentWindow.postMessage({ type: "wipe", id }, origin);
      if (e.data?.type !== "wiped") return;
      removeEventListener("message", onMessage);
      frame.remove();
      resolve({ stores: e.data.stores, notes: e.data.notes });
    };
    addEventListener("message", onMessage);
    frame.src = `${origin}/pod-storage/wipe.html`;
    document.body.append(frame);
  });
};
/** Where this page notes that the pod has storage (pod.backend.storage.lost): its key and its value. */
window.__registry = (id) => {
  const key = `webpod-storage:${exec ? new URL(exec).origin : location.origin}/${id}`;
  const v = localStorage.getItem(key);
  return v === null ? null : { key, ...JSON.parse(v) };
};
window.__write = async () => {
  await pod.fs.writeFile("/workspace/a.txt", "from the page");
  const r = await pod.exec("node", ["-e", "require('fs').writeFileSync('/root/b.txt', 'x'.repeat(100000)); require('fs').writeFileSync('/workspace/c.txt', 'from node')"]);
  return r.code;
};
window.__read = (path) => pod.fs.readFile(path, "utf8").catch((e) => e.code);
window.__dispose = async () => {
  await pod?.dispose();
  pod = null;
};
window.__list = (sizes) => Pod.listStorage({ executionOrigin: exec, sizes }).catch(err);
window.__delete = (id, options = {}) => Pod.deleteStorage(id, { executionOrigin: exec, ...options }).catch(err);
/** A deleteStorage that waits; resolved by __waited. */
let waited = null;
window.__deleteWaiting = (id) => void (waited = Pod.deleteStorage(id, { executionOrigin: exec, wait: true }).catch(err));
window.__waited = () => waited;
window.__deleteAborted = async (id) => {
  const ac = new AbortController();
  const p = Pod.deleteStorage(id, { executionOrigin: exec, wait: true, signal: ac.signal }).catch(err);
  setTimeout(() => ac.abort(), 200);
  return p;
};

// This page's own OPFS and IndexedDB (not the execution origin's).
const STORES = ["webpod-pods", "webpod-snapshots", "webpod-ws", "webpod-home"];
async function sub(d, name, create = false) {
  try {
    return await d.getDirectoryHandle(name, { create });
  } catch {
    return null;
  }
}
/** What a pod with a data disk, snapshots and a pod CA has besides (made here: no engine in this fixture). */
window.__seed = async (id) => {
  const root = await navigator.storage.getDirectory();
  const file = async (path, text) => {
    const parts = path.split("/");
    let d = root;
    for (const p of parts.slice(0, -1)) d = await d.getDirectoryHandle(p, { create: true });
    const w = await (await d.getFileHandle(parts.at(-1), { create: true })).createWritable();
    await w.write(text);
    await w.close();
  };
  await file(`webpod-pods/${id}/data/0`, "data chunk");
  await file(`webpod-pods/${id}/boot-snapshot.key`, "key");
  await file(`webpod-snapshots/${id}/index`, "{}");
  await file(`webpod-snapshots/${id}/manifests/m`, "manifest");
  await file(`webpod-net/${id}.ca.pem`, "pem");
  await file("webpod-snapshot-chunks/ab/abcd", "a shared chunk");
  await new Promise((resolve, reject) => {
    const req = indexedDB.open(`webpod-pod-${id}`, 1);
    req.onupgradeneeded = () => req.result.createObjectStore("chunks");
    req.onsuccess = () => (req.result.close(), resolve());
    req.onerror = () => reject(req.error);
  });
};
window.__stores = async (id) => {
  const root = await navigator.storage.getDirectory();
  const out = [];
  for (const s of STORES) {
    const d = await sub(root, s);
    if (d && (await sub(d, id))) out.push(s);
  }
  const net = await sub(root, "webpod-net");
  if (net && (await net.getFileHandle(`${id}.ca.pem`).then(() => true, () => false))) out.push("webpod-net");
  const chunks = await sub(root, "webpod-snapshot-chunks");
  if (chunks && (await sub(chunks, "ab"))) out.push("webpod-snapshot-chunks");
  if (typeof indexedDB.databases === "function") out.push(...(await indexedDB.databases()).map((d) => d.name).filter((n) => n === `webpod-pod-${id}`));
  return out;
};
window.__frames = () => document.querySelectorAll("iframe").length;
window.__logs = () => logs.join("\n");
