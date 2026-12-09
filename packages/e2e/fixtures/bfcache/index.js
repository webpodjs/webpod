//: the page going into the back/forward cache (pagehide with persisted): its pod lets go of its storage and host
// processes, so that another page of the pod boots with them; once back (pageshow), "released", then the page reloads
// unless a listener prevents it. A host-only pod on the real FS Worker, net Worker and host-exec's node Worker; the
// page transitions are synthetic (PageTransitionEvent), as a browser fires them. window.__bf: ready (what the boot
// found), hide(), show(prevent).
import { Pod, fsWorker, netWorker } from "/sdk/index.js";

const params = new URLSearchParams(location.search);
const podId = params.get("pod") ?? "bfcache-" + Date.now();
// &exec=1: the pod in the fixture's execution origin (its frame gets its own page transitions: the spec's)
const exec = params.get("exec") === "1" ? `http://127.0.0.1:${Number(location.port) + 5}/sdk/exec-frame.html` : false;
const logs = [];
const onLog = (level, text) => logs.push(level + " " + text);
let pod = null;

async function boot() {
  const t0 = performance.now();
  const init = { podId, workspace: { localPaths: [] }, shares: ["webpod-home", "webpod-tmp"] };
  pod = await Pod.boot({
    guest: false,
    executionOrigin: exec,
    engine: exec
      ? { fs: { url: "/pkg/fs-worker/dist/worker.js", init }, net: { url: "/pkg/net-worker/dist/worker.js" }, onLog }
      : { fs: () => fsWorker("/pkg/fs-worker/dist/worker.js", init, { onLog }), net: netWorker("/pkg/net-worker/dist/worker.js", { onLog }), onLog },
    hostExec: { node: true, workerUrl: "/host-exec/dist/worker.js", onLog },
  });
  const out = { bootMs: Math.round(performance.now() - t0), storage: pod.backend.storage };
  if (params.get("role") === "a") {
    await pod.fs.writeFile("/workspace/a.txt", "from a");
    // A host process that runs on (its Worker, its 9P sessions).
    const p = pod.spawn("node", ["-e", "setInterval(() => {}, 1000); console.log('up')"]);
    const reader = p.stdout.getReader();
    await reader.read();
    out.running = p.exit.then((e) => "exit " + JSON.stringify(e), (e) => "rejected " + e.code);
  } else {
    out.text = await pod.fs.readFile("/workspace/a.txt", "utf8").catch((e) => e.code);
    out.node = (await pod.exec("node", ["-e", "console.log(require('fs').readFileSync('/workspace/a.txt', 'utf8'))"])).stdout.trim();
  }
  return out;
}

const ready = boot().catch((e) => ({ error: String(e?.stack ?? e), logs: logs.slice(-20) }));
window.__bf = {
  ready: ready.then(({ running, ...r }) => r),
  // pagehide with persisted: what the pod does then, and how long it took
  async hide() {
    const t0 = performance.now();
    dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    const ms = Math.round(performance.now() - t0);
    const spawn = (() => {
      try {
        pod.spawn("node", ["-e", "0"]);
        return "spawned";
      } catch (e) {
        return e.code + " " + e.message;
      }
    })();
    const running = await Promise.race([(await ready).running, new Promise((r) => setTimeout(() => r("still running"), 2000))]);
    return { ms, disposed: pod.disposed, spawn, running };
  },
  // pageshow with persisted: the pod's released events (prevent: a listener keeps the page)
  show(prevent) {
    const seen = [];
    pod.on("released", (e) => {
      seen.push(e.reason);
      if (prevent) e.preventDefault();
    });
    dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    return seen;
  },
  logs: () => logs.slice(-30),
};
