//: pod.backend.storage.lost (pod-storage-lost.spec.ts): a host-only pod (the real FS Worker: workspace and home share;
// no engine) in this page or in the fixture's execution origin (?exec=1), whose storage the spec wipes where it runs.
import { Pod } from "/sdk/index.js";
import { wipe } from "./wipe.js";

const params = new URLSearchParams(location.search);
const exec = params.get("exec") === "1" ? `http://127.0.0.1:${Number(location.port) + 5}/sdk/exec-frame.html` : undefined;
const logs = [];
const onLog = (level, text) => logs.push(level + " " + text);
let pod = null;

window.__boot = async (id) => {
  try {
    const fsInit = { podId: id, workspace: { localPaths: [] }, shares: ["webpod-home", "webpod-tmp"] };
    pod = await Pod.boot({
      guest: false,
      executionOrigin: exec ?? false,
      engine: { fs: { url: "/pkg/fs-worker/dist/worker.js", init: fsInit, options: { onLog } }, onLog },
      hostExec: { node: true, workerUrl: "/host-exec/dist/worker.js", onLog },
    });
    return { storage: pod.backend.storage ?? null };
  } catch (e) {
    return { error: e?.code ?? String(e), message: String(e?.message ?? e), logs: logs.join("\n") };
  }
};
window.__write = (path, text) => pod.fs.writeFile(path, text);
window.__read = (path) => pod.fs.readFile(path, "utf8").catch((e) => e.code);
window.__dispose = async () => {
  await pod?.dispose();
  pod = null;
};
window.__logs = () => logs.join("\n");
/** Where this page notes that the pod has storage: its value under the key the SDK uses, or null. */
window.__registry = (id) => {
  const v = localStorage.getItem(`webpod-storage:${exec ? new URL(exec).origin : location.origin}/${id}`);
  return v === null ? null : JSON.parse(v);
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
    frame.src = `${origin}/pod-storage-lost/wipe.html`;
    document.body.append(frame);
  });
};
