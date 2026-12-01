// npm install of a fixture in host mode: host processes on the in-memory 9P server, npm from
// a read-only tree, the registry through a net Worker. run.mjs --npm serves the fixture and the tree, then compares
// hash-tree.cjs's result with native npm's. Results: window.results = { runs: [{ code, ms, stdout, stderr }], hash }.
import { createHost } from "./harness.js";

const out = document.getElementById("out");
const q = new URLSearchParams(location.search);
const runs = Number(q.get("runs") ?? 2);
const args = JSON.parse(q.get("args") ?? '["--ignore-scripts"]');
window.results = null;
try {
  const [tree, fixture, hashTree] = await Promise.all([
    fetch("./fixture/npm-tree.bin").then((r) => r.arrayBuffer()),
    fetch("./fixture/fixture.json").then((r) => r.json()),
    fetch("./hash-tree.cjs").then((r) => r.text()),
  ]);
  const files = Object.fromEntries(Object.entries(fixture).map(([p, text]) => ["/app/" + p, text]));
  const host = await createHost({ files, dirs: ["/app", "/home", "/tmp"], network: {}, tree });
  const env = { HOME: "/workspace/home", TMPDIR: "/workspace/tmp", npm_config_update_notifier: "false", npm_config_progress: "false", npm_config_audit: "false", npm_config_fund: "false" };
  const npm = ["/usr/local/bin/node", "/usr/local/lib/node_modules/npm/bin/npm-cli.js"];
  const results = { runs: [] };
  for (let i = 0; i < runs; i++) {
    // Run 1: empty cache. Later runs: node_modules removed, the cache kept.
    if (i > 0) await host.run({ argv: ["/usr/local/bin/node", "-e", "require('fs').rmSync('node_modules', { recursive: true, force: true })"], cwd: "/workspace/app" });
    const r = await host.run({ argv: [...npm, "install", ...args], env, cwd: "/workspace/app", timeoutMs: 15 * 60 * 1000 });
    results.runs.push({ code: r.code, ms: r.ms, stdout: r.stdout.slice(-2000), stderr: r.stderr.slice(-4000) });
    out.textContent = JSON.stringify(results.runs, null, 1);
    if (r.code !== 0) break;
    if (i === 0) {
      const h = await host.run({ argv: ["/usr/local/bin/node", "-e", hashTree], cwd: "/workspace/app", timeoutMs: 5 * 60 * 1000 });
      results.hash = h.code === 0 ? JSON.parse(h.stdout.trim().split("\n").pop()) : { error: h.stderr.slice(-2000) };
    }
  }
  host.close();
  window.results = results;
} catch (e) {
  window.results = { error: String(e?.stack ?? e) };
  out.textContent = window.results.error;
}
