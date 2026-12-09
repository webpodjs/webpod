//: Ephemeral pods (pod-ephemeral.spec.ts): Pod.boot({ ephemeral }) on host-only pods (the real FS Worker: its workspace
// and home share in memory), and pod.dispose({ deleteStorage }) of a persistent one; in this page or in the fixture's
// execution origin (?exec=1). The spec drives it step by step.
import { Pod, fsWorker } from "/sdk/index.js";

const params = new URLSearchParams(location.search);
const exec = params.get("exec") === "1" ? `http://127.0.0.1:${Number(location.port) + 5}/sdk/exec-frame.html` : undefined;
const logs = [];
const onLog = (level, text) => logs.push(level + " " + text);
let pod = null;
const err = (e) => ({ error: e?.code ?? String(e), message: String(e?.message ?? e) });
const fsInit = (id, extra = {}) => ({ podId: id, workspace: { localPaths: [] }, shares: ["webpod-home", "webpod-tmp"], ...extra });

window.__boot = async (id, ephemeral, extra = {}) => {
  try {
    pod = await Pod.boot({
      guest: false,
      executionOrigin: exec ?? false,
      ...(ephemeral ? { ephemeral } : {}),
      ...extra,
      engine: { fs: { url: "/pkg/fs-worker/dist/worker.js", init: fsInit(id), options: { onLog } }, onLog },
      hostExec: { node: true, workerUrl: "/host-exec/dist/worker.js", onLog },
    });
    return { storage: pod.backend.storage ?? null, config: { persist: pod.config.persist, ephemeral: pod.config.ephemeral ?? false } };
  } catch (e) {
    return { ...err(e), logs: logs.slice(-5) };
  }
};
// A factory of the app's, without ephemeral in its init: refused for an ephemeral pod.
window.__bootFactory = async (id) => {
  try {
    pod = await Pod.boot({ guest: false, executionOrigin: false, ephemeral: true, engine: { fs: () => fsWorker("/pkg/fs-worker/dist/worker.js", fsInit(id), { onLog }), onLog }, hostExec: { node: true, workerUrl: "/host-exec/dist/worker.js", onLog } });
    return { booted: true };
  } catch (e) {
    return err(e);
  }
};
window.__write = async (tag) => {
  await pod.fs.writeFile("/workspace/a.txt", "page " + tag);
  const r = await pod.exec("node", ["-e", "require('fs').writeFileSync('/root/b.txt', " + JSON.stringify("home " + tag) + "); require('fs').writeFileSync('/workspace/c.txt', 'x'.repeat(" + 200000 + "))"]);
  return r.code;
};
window.__read = (path) => pod.fs.readFile(path, "utf8").catch((e) => e.code);
window.__writeBig = (n) => pod.exec("node", ["-e", "try { require('fs').writeFileSync('/workspace/big.bin', Buffer.alloc(" + n + ")); console.log('ok') } catch (e) { console.log(e.code) }"]).then((r) => r.stdout.trim());
window.__dispose = async (options) => {
  try {
    await pod?.dispose(options);
    pod = null;
    return { ok: true };
  } catch (e) {
    return err(e);
  }
};
window.__list = () => Pod.listStorage({ executionOrigin: exec }).catch(err);
// This page's own OPFS (not the execution origin's): the pod's directories, the origin's shared caches.
window.__opfs = async (id) => {
  const root = await navigator.storage.getDirectory();
  const out = [];
  for (const s of ["webpod-pods", "webpod-snapshots", "webpod-ws", "webpod-home", "webpod-net"]) {
    try {
      const d = await root.getDirectoryHandle(s);
      for await (const name of d.keys()) if (name === id || name.startsWith(id + ".")) out.push(s + "/" + name);
    } catch {}
  }
  return out;
};
window.__locks = async (id) => (await navigator.locks.query()).held.map((l) => l.name).filter((n) => n.endsWith(":" + id));
