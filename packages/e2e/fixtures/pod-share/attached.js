//: the page that attaches to pod-share/index.html's pod (an iframe of it, or a window it opened): it says hello to its
// parent (or opener), gets the share's port, drives the pod with Pod.attach and reports what it found.
import { Pod } from "/sdk/index.js";

const err = (e) => ({ code: e?.code ?? null, message: String(e?.message ?? e) });
const opener = new URLSearchParams(location.search).get("opener") === "1";
const peer = opener ? window.opener : window.parent;

/** A host node process that writes /workspace/hup-<step>.txt at its SIGHUP, started and listening for it. */
async function hupWaiter(pod, step) {
  const p = pod.spawn("node", ["-e", `process.on('SIGHUP', () => { require('fs').writeFileSync('/workspace/hup-${step}.txt', 'hup'); process.exit(0) }); console.log('ready'); setInterval(() => {}, 1000)`]);
  const reader = p.stdout.getReader();
  await reader.read();
  reader.releaseLock();
  return p;
}

addEventListener("message", async (e) => {
  if (e.source !== peer || e.data?.type !== "pod" || !e.ports[0]) return;
  const { step } = e.data;
  const report = {};
  try {
    const t0 = performance.now();
    const pod = await Pod.attach(e.ports[0]);
    report.attachMs = Math.round(performance.now() - t0);
    report.attached = pod.attached;
    report.isolated = globalThis.crossOriginIsolated === true;
    report.guestState = pod.guestState;
    report.node = pod.hostExec.status.node;
    if (step === "bf") {
      // (it stays in this page as the test moves it in and out of the back/forward cache)
      pod.on("released", (ev) => {
        ev.preventDefault();
        window.__released = { reason: ev.reason, disposed: pod.disposed };
      });
      await hupWaiter(pod, "bf");
      return peer.postMessage({ type: "report", report }, location.origin);
    }
    if (step === "bf-sharer") {
      window.__afterRevoke = new Promise((resolve) => {
        const t = setInterval(() => pod.fs.readdir("/workspace").catch((x) => (clearInterval(t), resolve(x.code))), 20);
      });
      return peer.postMessage({ type: "report", report }, location.origin);
    }
    if (step === "revoked") {
      // (the sharing page revokes the share now)
      const ended = await new Promise((resolve) => {
        const t = setInterval(() => pod.fs.readdir("/workspace").catch((x) => (clearInterval(t), resolve(x))), 50);
      });
      report.afterRevoke = ended.code;
      return peer.postMessage({ type: "report", report }, location.origin);
    }
    if (step === "dispose" || step === "opener") {
      report.read = await pod.fs.readFile("/workspace/from-sharer.txt", "utf8").catch(err);
      await pod.fs.writeFile("/workspace/from-attached.txt", "the attached page's").catch((x) => (report.write = err(x)));
      const v = await pod.exec("node", ["-p", "process.version"]);
      report.exec = { code: v.code, stdout: v.stdout.trim().startsWith("v"), runner: "host" };
      // A server its process runs, reached from this page.
      const port = opener ? 3101 : 3100;
      const server = pod.spawn("node", ["-e", `require('http').createServer((q, s) => s.end('served ' + q.url)).listen(${port}, () => console.log('up'))`]);
      const r = server.stdout.getReader();
      await r.read();
      report.fetch = await (await pod.fetch(`http://localhost:${port}/a`)).text().catch(err);
      report.listening = (await pod.net.listening()).some((l) => l.port === port);
      await server.kill("SIGTERM");
      await server.exit.catch(() => {});
    }
    await hupWaiter(pod, new URLSearchParams(location.search).get("opener") === "1" ? "opener" : step);
    if (step === "dispose") await pod.dispose();
  } catch (x) {
    report.error = err(x);
  }
  peer.postMessage({ type: "report", report }, location.origin);
});

peer.postMessage({ type: "hello" }, location.origin);
