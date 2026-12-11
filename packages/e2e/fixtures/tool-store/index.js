//: The origin's tool store (docs/design/tool-store.md; the FS Worker's webpod-tools share), across pods: host-only pods on
// the real FS Worker (tool-store.spec.ts), wpm from host-exec's dist (wpm-files.json) copied into each one's workspace.
import { Pod } from "/sdk/index.js";

const logs = [];
const onLog = (level, text) => logs.push(level + " " + text);
let pod = null;

window.__boot = async (id) => {
  try {
    const fsInit = { podId: id, workspace: { localPaths: [] }, shares: ["webpod-home", "webpod-tmp", "webpod-tools"] };
    pod = await Pod.boot({
      guest: false,
      executionOrigin: false,
      engine: { fs: { url: "/pkg/fs-worker/dist/worker.js", init: fsInit, options: { onLog } }, onLog },
      hostExec: { node: true, workerUrl: "/host-exec/dist/worker.js", onLog },
    });
    return null;
  } catch (e) {
    return String(e?.message ?? e) + "\n" + logs.join("\n");
  }
};
window.__dispose = async () => {
  await pod?.dispose();
  pod = null;
};
/** wpm (host-exec's dist/wpm/) at /workspace/wpm, and a file of base64 bytes. */
window.__wpm = async () => {
  for (const [f, text] of Object.entries(await (await fetch("/host-exec/dist/wpm-files.json")).json())) {
    await pod.fs.mkdir("/workspace/wpm/" + f.slice(0, f.lastIndexOf("/")), { recursive: true }).catch(() => {});
    await pod.fs.writeFile("/workspace/wpm/" + f, text);
  }
};
window.__put = (path, b64) => pod.fs.writeFile(path, Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
window.__exec = async (cmd, args) => {
  const r = await pod.exec(cmd, args, { cwd: "/workspace" });
  return { code: r.code, stdout: r.stdout, stderr: r.stderr };
};
window.__shared = () => Pod.listSharedStorage({ sizes: true });
window.__deleteShared = (tools) => Pod.deleteSharedStorage({ tools });
window.__storage = () => Pod.listStorage({ sizes: true });
window.__logs = () => logs.join("\n");
