// Runs every case of cases.js as a host process (or ?only=name,name), each in /workspace/<name>, one after the other;
// the results are window.results (run.mjs reads them) and the <pre>.
import { cases } from "./cases.js";
import { NETWORK, netCases } from "./net-cases.js";
import { createHost } from "./harness.js";

const out = document.getElementById("out");
const td = new TextDecoder();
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
  // ?debug=post: each case's binding traces (stub calls, fallbacks) in its result (run.mjs TRACE=<file>).
  const debug = q.get("debug");
  // cpus: as the SDK's controller sends its own (the case os-cpus checks that it arrives). tmp: a /tmp of its own, as
  // node-fast's webpod-tmp share (fs-cp-mounts).
  // tree: wpm (dist/wpm/) where the npm tree has it, /usr/local/lib/node_modules/@webpodjs/wpm (the tools-* cases).
  const tree = await wpmTree();
  const create = (network, missingAssets) => createHost({ files, dirs, network, tree, options: debug ? { debug } : null, cpus: 3, tmp: true, missingAssets });
  // A case's podCa: the pod's CA file in its processes' starts, as the SDK's controller hands it over (rootFiles), on a
  // SharedArrayBuffer.
  const ca = new TextEncoder().encode("-----BEGIN CERTIFICATE-----\nthe harness's pod CA\n-----END CERTIFICATE-----\n"), caShared = new Uint8Array(new SharedArrayBuffer(ca.length));
  caShared.set(ca);
  const caFiles = [{ path: "/etc/webpod/pod-ca.pem", mode: 0o100644, data: caShared }];
  const host0 = await create(net ? NETWORK : null);
  // A case's `network`: a pod of its own, with the relay run.mjs started (&relay, &token: one whose
  // allow list has no room for the upstream, &token2) and its mock DNS server as the upstream resolver (&dns).
  const relay = (token) => ({ url: q.get("relay"), token: q.get(token) });
  const networks = {
    relay: { ...NETWORK, relay: relay("token"), dns: { upstream: q.get("dns") } },
    "relay-dns-off": { ...NETWORK, relay: relay("token"), dns: false },
    "relay-refused": { ...NETWORK, relay: relay("token2"), dns: { upstream: q.get("dns") } },
    "relay-routes-deny": { ...NETWORK, routes: [...NETWORK.routes, { host: "127.0.0.1", via: "deny" }], relay: relay("token"), dns: { upstream: q.get("dns") } },
  };
  const hosts = new Map([[undefined, host0]]);
  const results = [];
  for (const c of list) {
    // A case's missingAssets (chunk-missing): a pod of its own whose page has not got those files.
    // A case's trees (addTree's, [[path, mode, text]] each): a pod of its own with them added.
    const key = c.missingAssets ? "missing " + c.missingAssets.join(",") : c.trees ? "trees " + c.name : c.network;
    if (!hosts.has(key)) {
      const h = await create(networks[c.network], c.missingAssets);
      for (const t of c.trees ?? []) h.addTree(packTree(t));
      hosts.set(key, h);
    }
    const host = hosts.get(key);
    // sessions: the 9P sessions its processes left open (each ends with its process).
    const open0 = c.sessions !== undefined ? await host.sessions() : 0;
    host.setRootFiles(c.podCa ? caFiles : null);
    // maxRequests: the 9P requests its processes make at most.
    const req0 = c.maxRequests !== undefined ? await host.requests() : 0;
    const running = host.run({ argv: ["/usr/local/bin/node", ...c.args], env: c.env, cwd: "/workspace/" + c.name, stdin: c.stdin ?? null, shim: c.shim ?? null, timeoutMs: c.timeoutMs, ipc: c.ipc ?? null });
    const page = c.page ? pageSteps(host, c.page) : null;
    const t0 = host.traces.length;
    const r = await running;
    // live: the Workers its processes left running (a child ends with its parent, a detached one does not).
    // stats (a case with WEBPOD_HOST_STATS): its processes' stats traces.
    const stats = c.stats ? host.traces.slice(t0).filter((t) => / stats \{/.test(t)).map((t) => JSON.parse(t.slice(t.indexOf(" stats {") + 7))) : null;
    results.push({ name: c.name, ...r, live: host.live(), ...(page ? { page: await page } : {}), ...(debug ? { traces: host.traces.slice(t0) } : {}), ...(stats ? { stats } : {}), ...(c.sessions !== undefined ? { sessions: (await host.sessions()) - open0 } : {}), ...(c.maxRequests !== undefined ? { requests: (await host.requests()) - req0 } : {}) });
    out.textContent = results.map((x) => x.name + " " + x.code + " " + x.ms + " ms").join("\n");
  }
  for (const h of hosts.values()) h.close();
  window.results = results;
} catch (e) {
  window.results = { error: String(e?.stack ?? e) };
  out.textContent = window.results.error;
}

// A read-only tree (src/ro-tree.js's format) of [path, mode, text] entries.
function packTree(entries) {
  const enc = new TextEncoder(), parts = [];
  const u32 = (n) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };
  for (const [path, mode, text] of entries) { const p = enc.encode(path), data = enc.encode(text); parts.push(u32(p.length), p, u32(mode), u32(data.length), data); }
  const out = new Uint8Array(parts.reduce((n, b) => n + b.length, 0));
  let o = 0;
  for (const b of parts) { out.set(b, o); o += b.length; }
  return out.buffer;
}

// dist/wpm-files.json as a read-only tree (src/ro-tree.js's format) at the npm tree's path.
async function wpmTree() {
  const files = await (await fetch("../dist/wpm-files.json")).json(), enc = new TextEncoder(), parts = [];
  const u32 = (n) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };
  for (const [f, text] of Object.entries(files)) {
    const p = enc.encode("/usr/local/lib/node_modules/@webpodjs/wpm/" + f), data = enc.encode(text);
    parts.push(u32(p.length), p, u32(f.startsWith("bin/") ? 0o100755 : 0o100644), u32(data.length), data);
  }
  const out = new Uint8Array(parts.reduce((n, b) => n + b.length, 0));
  let o = 0;
  for (const b of parts) { out.set(b, o); o += b.length; }
  return out.buffer;
}

// The page's side of a server case: each step retried (nothing listening yet: no answer, or a reset) for 15 s.
async function pageSteps(host, steps) {
  const outs = [];
  for (const s of steps) {
    const until = performance.now() + 15000;
    for (;;) {
      try {
        outs.push(await (s.ws ? wsOnce(host, s.ws) : httpOnce(host, s.http)));
        break;
      } catch (e) {
        if (performance.now() > until) { outs.push("failed: " + e.message); break; }
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  }
  return outs.join("|");
}

function httpOnce(host, { port, target, size }) {
  return new Promise((resolve, reject) => {
    const p = host.inbound();
    let status = 0, body = "", n = 0, sum = 0;
    // Nothing listening yet: no answer at all. Once the head is there, the body may take a while.
    const fail = () => { p.close(); reject(new Error("timeout")); };
    let t = setTimeout(fail, 500);
    p.onmessage = ({ data: m }) => {
      if (m.t === "head") { status = m.status; clearTimeout(t); t = setTimeout(fail, 10000); }
      else if (m.t === "data") {
        const b = new Uint8Array(m.chunk);
        p.postMessage({ t: "ack", bytes: b.length });
        if (size) { n += b.length; for (const x of b) sum = (sum + x) % 65521; } else body += td.decode(b, { stream: true });
      }
      else if (m.t === "end" || m.t === "error") {
        clearTimeout(t);
        p.close();
        if (m.t === "end") resolve(status + " " + (size ? n + " " + sum : body)); else reject(new Error(m.message));
      }
    };
    p.postMessage({ t: "http", port, method: "GET", target, headers: [], bodyLength: 0 });
  });
}

function wsOnce(host, { port, target, send }) {
  return new Promise((resolve, reject) => {
    const p = host.inbound();
    const seen = [];
    const t = setTimeout(() => { p.close(); reject(new Error("timeout")); }, 2000);
    p.onmessage = ({ data: m }) => {
      if (m.t === "open") { seen.push("open"); }
      else if (m.t === "message") {
        seen.push(m.text ?? td.decode(m.chunk));
        if (seen.length === 2) p.postMessage({ t: "send", text: send });
        else p.postMessage({ t: "close", code: 1000 });
      } else if (m.t === "closed" || m.t === "error") {
        clearTimeout(t);
        p.close();
        if (m.t === "closed" && seen.length) resolve(seen.join(" ")); else reject(new Error(m.message ?? "closed"));
      }
    };
    p.postMessage({ t: "ws", port, target, protocols: [], headers: [] });
  });
}
