// Commands of a project with its node_modules in host mode (run.mjs --project): the project, packed with
// node_modules by run.mjs, is /workspace/app; each command of the list runs there in turn.
// Results: window.results = [{ name, code, signal, ms, stdout, stderr, fallback? }].
import { createHost } from "./harness.js";

const out = document.getElementById("out");
window.results = null;
try {
  const [fixture, cmds, tree] = await Promise.all([fetch("./fixture/fixture.json").then((r) => r.json()), fetch("./fixture/cmds.json").then((r) => r.json()), fetch("./fixture/npm-tree.bin").then((r) => (r.ok ? r.arrayBuffer() : null))]);
  const bytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const files = Object.fromEntries(Object.entries(fixture.files).map(([p, v]) => ["/app/" + p, typeof v === "string" ? v : bytes(v.b64)]));
  for (const [p, v] of Object.entries(fixture.root ?? {})) files["/" + p] = typeof v === "string" ? v : bytes(v.b64);
  // Sockets through a net Worker (packages/net-worker/dist) when run.mjs serves one: localhost servers, the registry.
  const net = (await fetch("/net-worker/worker.js", { method: "HEAD" })).ok;
  // tmp: a /tmp of its own, as node-fast's webpod-tmp share (pnpm 12's store operation locks are there).
  const modes = Object.fromEntries(Object.entries(fixture.modes ?? {}).map(([p, m]) => ["/app/" + p, m]));
  const host = await createHost({ files, dirs: ["/app", "/home", "/tmp", ...fixture.dirs.map((d) => "/app/" + d)], modes, network: net ? {} : null, tree, tmp: true });
  // The net Worker's CA, as the SDK's controller hands it to a host-only pod's processes: a wasm program's TLS (CPython's
  // ssl, curl) trusts its interception.
  const pem = await host.podCa();
  const caEnv = {};
  if (pem) {
    const data = new Uint8Array(new SharedArrayBuffer(new TextEncoder().encode(pem).length));
    data.set(new TextEncoder().encode(pem));
    host.setRootFiles([{ path: "/etc/webpod/pod-ca.pem", mode: 0o100644, data }]);
    Object.assign(caEnv, { SSL_CERT_FILE: "/etc/webpod/pod-ca.pem", CURL_CA_BUNDLE: "/etc/webpod/pod-ca.pem" });
  }
  const results = [];
  for (const c of cmds) {
    const env = { HOME: "/workspace/home", TMPDIR: "/workspace/tmp", ...caEnv, ...c.env };
    const r = await host.run({ argv: ["/usr/local/bin/node", ...c.args.map((a) => a.replaceAll("$NPM", "/usr/local/lib/node_modules/npm").replaceAll("$COREPACK", "/usr/local/lib/node_modules/corepack"))], env, cwd: "/workspace/app", timeoutMs: c.timeoutMs ?? 10 * 60 * 1000 });
    // WEBPOD_HOST_STATS=1 in a command's env: its processes' stats traces (src/worker.js reportStats).
    const stats = c.env?.WEBPOD_HOST_STATS ? host.traces.splice(0).filter((t) => / stats /.test(t)) : (host.traces.length = 0, undefined);
    // live: the Workers it left running (a child ends with its parent).
    const live = host.live();
    results.push({ name: c.name, code: r.code, signal: r.signal, ms: r.ms, stdout: r.stdout, stderr: r.stderr.length > 12000 && !c.verbose ? r.stderr.slice(0, 6000) + "\n[...]\n" + r.stderr.slice(-6000) : r.stderr, fallback: r.fallback, stats, live });
    out.textContent = results.map((x) => x.name + " " + x.code + " " + x.ms + " ms").join("\n");
    console.log("[project] " + c.name + ": exit " + r.code + ", " + r.ms + " ms");
  }
  host.close();
  window.results = results;
} catch (e) {
  window.results = { error: String(e?.stack ?? e) };
  out.textContent = window.results.error;
}
