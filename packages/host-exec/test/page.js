// Runs every case of cases.js as a host process (or ?only=name,name), each in /workspace/<name>, one after the other;
// the results are window.results (run.mjs reads them) and the <pre>.
import { cases } from "./cases.js";
import { NETWORK, netCases } from "./net-cases.js";
import { createHost } from "./harness.js";

const out = document.getElementById("out");
const q = new URLSearchParams(location.search);
const only = q.get("only")?.split(",");
// ?net=<origin>: the host socket cases against that origin, with a net Worker; &internet=0 skips registry.npmjs.org.
const net = q.get("net");
const all = net ? netCases(net).filter((c) => q.get("internet") !== "0" || !c.internet) : cases;
const list = only ? all.filter((c) => only.includes(c.name)) : all;
window.results = null;
try {
  if (!crossOriginIsolated) throw new Error("the page is not cross-origin isolated (COOP/COEP)");
  // The 9P server's root is the mount's, /workspace.
  const files = {}, dirs = [];
  for (const c of list) {
    dirs.push("/" + c.name);
    for (const [p, text] of Object.entries(c.files ?? {})) files["/" + c.name + "/" + p] = text;
  }
  const host = await createHost({ files, dirs, network: net ? NETWORK : null });
  const results = [];
  for (const c of list) {
    const r = await host.run({ argv: ["/usr/local/bin/node", ...c.args], env: c.env, cwd: "/workspace/" + c.name, stdin: c.stdin ?? null, shim: c.shim ?? null });
    results.push({ name: c.name, ...r });
    out.textContent = results.map((x) => x.name + " " + x.code + " " + x.ms + " ms").join("\n");
  }
  host.close();
  window.results = results;
} catch (e) {
  window.results = { error: String(e?.stack ?? e) };
  out.textContent = window.results.error;
}
