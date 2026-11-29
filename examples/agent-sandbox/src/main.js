import { createSandbox } from "./sandbox.js";

const $ = (id) => document.getElementById(id);
const allow = $("allow").value.split(/[\s,]+/).filter(Boolean);
const t0 = performance.now();
const dec = new TextDecoder();
const sandbox = await createSandbox({
  allow,
  // The guest console (hvc0), for debugging from the browser console.
  onConsole: (b) => (window.__console = (window.__console ?? "") + dec.decode(b, { stream: true })),
});
window.sandbox = sandbox; // the same API from the console: await sandbox.run({ code: "console.log(1)" })
$("status").textContent = `Pod ready after ${((performance.now() - t0) / 1000).toFixed(1)} s; allowed: ${allow.join(", ") || "nothing"} (reload to change)`;
$("run").disabled = false;

$("run").onclick = async () => {
  $("run").disabled = true;
  $("meta").textContent = "running…";
  try {
    const r = await sandbox.run({ code: $("code").value, timeoutMs: Number($("timeout").value) * 1000 });
    $("stdout").textContent = r.stdout;
    $("stderr").textContent = r.stderr;
    $("meta").textContent = `${r.timedOut ? "timed out" : `exit ${r.exitCode ?? r.signal}`} in ${r.durationMs} ms (${r.dir})`;
  } catch (e) {
    $("meta").textContent = `failed: ${e.message}`;
  } finally {
    $("run").disabled = false;
  }
};
