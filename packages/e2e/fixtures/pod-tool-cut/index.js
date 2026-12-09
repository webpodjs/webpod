//: Files a host process wrote, the pod's Workers gone right after (as in a crash: terminated, no pagehide flush), read at
// the next boot (pod-tool-cut.spec.ts): a tree renamed into place, a tool package wpm installed. A host-only pod: the
// real FS Worker (its $HOME a host share in OPFS) and host processes, wpm from host-exec's dist (wpm-files.json) copied
// into the workspace.
import { Pod } from "/sdk/index.js";

// Every Worker the page makes, for __kill.
const workers = [];
globalThis.Worker = class extends globalThis.Worker {
  constructor(...args) {
    super(...args);
    workers.push(this);
  }
};

const logs = [];
const onLog = (level, text) => logs.push(level + " " + text);
let pod = null;

window.__boot = async (id) => {
  try {
    const fsInit = { podId: id, workspace: { localPaths: [] }, shares: ["webpod-home", "webpod-tmp"] };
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
/** wpm (host-exec's dist/wpm/) at /workspace/wpm, and a file of base64 bytes. */
window.__wpm = async () => {
  for (const [f, text] of Object.entries(await (await fetch("/host-exec/dist/wpm-files.json")).json())) {
    await pod.fs.mkdir("/workspace/wpm/" + f.slice(0, f.lastIndexOf("/")), { recursive: true }).catch(() => {});
    await pod.fs.writeFile("/workspace/wpm/" + f, text);
  }
};
window.__put = (path, b64) => pod.fs.writeFile(path, Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
/** The pod's Workers terminated at once (its FS Worker's with what it had not synced), the pod left as it was. */
window.__kill = () => {
  for (const w of workers.splice(0)) w.terminate();
  pod = null;
};
/** A host process started, resolved once its stdout has `text` (it goes on). */
window.__spawnUntil = async (cmd, args, text) => {
  const p = pod.spawn(cmd, args, { cwd: "/workspace" });
  const reader = p.stdout.getReader(), td = new TextDecoder();
  let out = "";
  while (!out.includes(text)) {
    const { value, done } = await reader.read();
    if (done) return out;
    out += td.decode(value);
  }
  return out;
};
window.__exec = async (cmd, args) => {
  const r = await pod.exec(cmd, args, { cwd: "/workspace" });
  return { code: r.code, stdout: r.stdout, stderr: r.stderr };
};
