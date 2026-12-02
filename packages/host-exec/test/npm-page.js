// npm install of a fixture in host mode: host processes on the in-memory 9P server, npm from
// a read-only tree, the registry through a net Worker. run.mjs --npm serves the fixture and the tree, then compares
// hash-tree.cjs's result with native npm's. Results: window.results = { runs: [{ code, ms, stdout, stderr }], hash }.
// &build=<argv JSON>: after the first install, that command (e.g. vite build) and the hash of its dist/ (results.build).
import { createHost } from "./harness.js";

const out = document.getElementById("out");
const q = new URLSearchParams(location.search);
const runs = Number(q.get("runs") ?? 2);
const args = JSON.parse(q.get("args") ?? '["--ignore-scripts"]');
window.results = null;
// sha1 of every file under dist/, sorted (the same script natively in run.mjs).
const DIST_HASH = "const fs=require('fs'),c=require('crypto'),o=[];const w=(d)=>{for(const n of fs.readdirSync(d).sort()){const p=d+'/'+n;fs.statSync(p).isDirectory()?w(p):o.push(c.createHash('sha1').update(fs.readFileSync(p)).digest('hex')+' '+p)}};w('dist');console.log(o.join('\\n'))";
try {
  const [tree, fixture, hashTree] = await Promise.all([
    fetch("./fixture/npm-tree.bin").then((r) => r.arrayBuffer()),
    fetch("./fixture/fixture.json").then((r) => r.json()),
    fetch("./hash-tree.cjs").then((r) => r.text()),
  ]);
  // Binary files come as { b64 }.
  const bytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const files = Object.fromEntries(Object.entries(fixture).map(([p, v]) => ["/app/" + p, typeof v === "string" ? v : bytes(v.b64)]));
  // run.mjs --wasm-cache: packages in the substitutes' cache (/workspace/.webpod/cache/npm-wasm).
  const cached = await fetch("./fixture/wasm-cache.json").then((r) => (r.ok ? r.json() : []));
  for (const [p, b] of await Promise.all(cached.map(async (p) => [p, new Uint8Array(await (await fetch("./fixture/wasm-cache/" + p)).arrayBuffer())]))) files["/.webpod/cache/npm-wasm/" + p] = b;
  const build = q.get("build") ? JSON.parse(q.get("build")) : null;
  // &maxThreads=<n>: the SDK's thread limit (hostExec.maxThreads, 16 by default); none without it.
  const host = await createHost({ files, dirs: ["/app", "/home", "/tmp"], network: {}, tree, tmp: true, ...(q.get("maxThreads") ? { maxThreads: Number(q.get("maxThreads")) } : {}) });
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
      if (build) {
        const runs = [];
        // Twice: the first run compiles the wasm substitutes, the second has their Modules.
        for (let k = 0; k < 2; k++) {
          const b = await host.run({ argv: ["/usr/local/bin/node", ...build], env, cwd: "/workspace/app", timeoutMs: Number(q.get("buildTimeout") ?? 15 * 60 * 1000) });
          const d = b.code === 0 ? await host.run({ argv: ["/usr/local/bin/node", "-e", DIST_HASH], cwd: "/workspace/app" }) : null;
          runs.push({ code: b.code, ms: b.ms, stdout: b.stdout.slice(-2000), stderr: b.stderr.slice(-4000), dist: d?.stdout.trim() });
        }
        results.build = runs;
        results.threads = host.threads();
      }
    }
  }
  host.close();
  window.results = results;
} catch (e) {
  window.results = { error: String(e?.stack ?? e) };
  out.textContent = window.results.error;
}
