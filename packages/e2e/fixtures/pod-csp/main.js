import { Pod, fsWorker } from "/csp/sdk/index.js";

const q = new URLSearchParams(location.search);
const out = document.getElementById("out");
const log = (s) => (out.textContent += s + "\n");
// Violations other than this page's own eval probe below.
const violations = [];
document.addEventListener("securitypolicyviolation", (e) => {
  if (!e.sourceFile?.endsWith("/pod-csp/main.js")) violations.push(`${e.effectiveDirective} ${e.blockedURI} ${e.sourceFile}`);
});

window.__podCsp = (async () => {
  const result = { isolated: crossOriginIsolated };
  // The policy is in force: the page itself cannot eval.
  try {
    new Function("return 1");
    result.evalBlocked = false;
  } catch (e) {
    result.evalBlocked = e instanceof EvalError;
  }
  try {
    const fs = await fsWorker("/csp/fs-worker/worker.js", {
      podId: q.get("pod") ?? "e2e-pod-csp",
      imageUrl: "/csp/images/base/root.erofs",
      manifestUrl: "/csp/images/base/root.erofs.wpim",
      dataSize: 256 << 20,
      workspace: false,
    }, { onLog: (l, t) => log(`[fs ${l}] ${t}`) });
    const pod = await Pod.boot({
      memory: "512MiB",
      engine: { manifestUrl: "/csp/engine/engine-manifest.json", fs, onLog: (l, t) => log(`[engine ${l}] ${t}`) },
    });
    result.echo = await pod.exec("echo", ["hi"]);
    await pod.dispose();
    result.ok = true;
  } catch (e) {
    result.ok = false;
    result.error = `${e?.name ?? "Error"}: ${e?.message ?? e}`;
  }
  result.violations = violations;
  result.log = out.textContent.slice(-4000);
  log(JSON.stringify(result, null, 2));
  return result;
})();
