#!/usr/bin/env node
// The host-exec browser tests: serves the package (COOP/COEP), opens test/page.html in each browser and checks every
// case of cases.js against its expected stdout, exit code and stderr.
//   node test/run.mjs                      Chromium and WebKit (BROWSERS=chromium,webkit,firefox to choose)
//   node test/run.mjs --native             the same cases on the local node, to check the expectations themselves
//   node test/run.mjs --net [--no-internet] the host socket cases (net-cases.js) through a net Worker
//   node test/run.mjs --serve [port]       only serve; open http://localhost:<port>/test/page.html (?only=a,b)
// Needs dist/ (npm run build) and Playwright's browsers (npx playwright install chromium webkit); --net also
// packages/net-worker/dist (sh packages/net-worker/build.sh).
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join, normalize } from "node:path";
import { cases } from "./cases.js";
import { netCases } from "./net-cases.js";

const root = new URL("..", import.meta.url).pathname;
const args = process.argv.slice(2);

function check(c, r) {
  const errs = [];
  if (r.code !== (c.code ?? 0)) errs.push("exit code " + r.code + (r.signal ? " (" + r.signal + ")" : "") + ", expected " + (c.code ?? 0));
  if (c.stdout !== undefined && r.stdout !== c.stdout) errs.push("stdout " + JSON.stringify(r.stdout) + ", expected " + JSON.stringify(c.stdout));
  if (c.stderr ? !c.stderr.test(r.stderr) : (c.code ?? 0) === 0 && r.stderr !== "") errs.push("stderr " + JSON.stringify(r.stderr.slice(0, 600)) + (c.stderr ? ", expected " + c.stderr : ", expected none"));
  return errs;
}

function report(label, list, results) {
  let failed = 0;
  for (const c of list) {
    const r = results.find((x) => x.name === c.name);
    const errs = r ? check(c, r) : ["no result"];
    if (errs.length) failed++;
    console.log((errs.length ? "FAIL " : "ok   ") + label + " " + c.name + (r?.ms !== undefined ? " (" + r.ms + " ms)" : "") + errs.map((e) => "\n       " + e).join(""));
  }
  console.log(label + ": " + (list.length - failed) + "/" + list.length + " passed");
  return failed;
}

if (args[0] === "--native") {
  const base = mkdtempSync(join(tmpdir(), "host-exec-native-"));
  const list = cases.filter((c) => !c.hostOnly);
  const results = list.map((c) => {
    const dir = join(base, c.name);
    mkdirSync(dir, { recursive: true });
    for (const [p, text] of Object.entries(c.files ?? {})) { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), text); }
    const r = spawnSync(process.execPath, c.args, { cwd: dir, input: c.stdin ?? "", env: { PATH: process.env.PATH, HOME: process.env.HOME, ...c.env }, encoding: "utf8" });
    return { name: c.name, code: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr };
  });
  rmSync(base, { recursive: true, force: true });
  process.exit(report("native " + process.version, list, results) ? 1 : 0);
}

const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json", ".wasm": "application/wasm" };
const netDist = join(root, "../net-worker/dist");
const server = createServer((req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, "http://x").pathname));
  const file = path.startsWith("/net-worker/") ? join(netDist, path.slice("/net-worker/".length)) : join(root, path);
  if (path.startsWith("/net-worker/") && !file.startsWith(netDist)) { res.writeHead(403).end(); return; }
  if (!file.startsWith(root) && !file.startsWith(netDist)) { res.writeHead(403).end(); return; }
  let body;
  try { if (statSync(file).isFile()) body = readFileSync(file); } catch {}
  if (!body) { res.writeHead(404).end(); return; }
  res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream", "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp", "cache-control": "no-store" });
  res.end(body);
});
const port = args[0] === "--serve" ? Number(args[1] ?? 8124) : 0;
await new Promise((r) => server.listen(port, "127.0.0.1", r));

// --net: the origin host processes talk to, under a name only the browser maps to loopback (hx.test).
const netMode = args.includes("--net"), internet = !args.includes("--no-internet");
let origin = null, proxy = null;
if (netMode) {
  const big = Buffer.alloc(5e6);
  for (let i = 0; i < big.length; i++) big[i] = (i * 31) & 255;
  const target = createServer((req, res) => {
    const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*", "access-control-expose-headers": "*" };
    if (req.method === "OPTIONS") { res.writeHead(204, cors).end(); return; }
    const chunks = [];
    req.on("data", (c) => chunks.push(c)).on("end", () => {
      const u = new URL(req.url, "http://x");
      if (u.pathname === "/hello") res.writeHead(200, { ...cors, "content-type": "text/plain" }).end("hello " + req.method + " " + req.url);
      else if (u.pathname === "/echo") res.writeHead(200, { ...cors, "content-type": "text/plain" }).end(Buffer.concat(chunks));
      else if (u.pathname === "/json") res.writeHead(200, { ...cors, "content-type": "application/json" }).end(JSON.stringify({ ok: true, n: 42 }));
      else if (u.pathname === "/big") res.writeHead(200, { ...cors, "content-type": "application/octet-stream", "content-length": big.length }).end(big);
      else res.writeHead(404, cors).end("not found");
    });
  });
  await new Promise((r) => target.listen(0, "127.0.0.1", r));
  origin = "http://hx.test:" + target.address().port;
  const { createResolverProxy } = await import("../../e2e/lib/proxy.mjs");
  proxy = createResolverProxy({ "hx.test": "127.0.0.1" });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
}
const url = "http://localhost:" + server.address().port + "/test/page.html" + (netMode ? "?net=" + encodeURIComponent(origin) + (internet ? "" : "&internet=0") : "");
const expected = netMode ? netCases(origin).filter((c) => internet || !c.internet) : cases;
const launchOptions = (name) => !netMode ? {}
  : name === "chromium" ? { args: ["--host-resolver-rules=MAP hx.test 127.0.0.1"] }
  : name === "firefox" ? { firefoxUserPrefs: { "network.dns.localDomains": "hx.test" } }
  : { proxy: { server: "http://127.0.0.1:" + proxy.address().port, bypass: "localhost,127.0.0.1" } };
if (args[0] === "--serve") {
  console.log("serving " + url);
} else {
  const pw = await import("@playwright/test");
  let failed = 0;
  for (const name of (process.env.BROWSERS ?? "chromium,webkit").split(",")) {
    const browser = await pw[name].launch(launchOptions(name));
    try {
      // PW_IGNORE_HTTPS_ERRORS=1 behind a TLS-inspecting egress gateway (the internet cases).
      const page = await browser.newPage({ ignoreHTTPSErrors: process.env.PW_IGNORE_HTTPS_ERRORS === "1" });
      page.on("console", (m) => { if (process.env.DEBUG) console.log("[" + name + "] " + m.text()); });
      page.on("pageerror", (e) => console.log("[" + name + "] page error: " + e.message));
      await page.goto(url);
      await page.waitForFunction(() => window.results !== null, null, { timeout: 10 * 60 * 1000 });
      const results = await page.evaluate(() => window.results);
      if (results.error) { console.log("FAIL " + name + ": " + results.error); failed++; continue; }
      failed += report(name, expected, results);
    } finally {
      await browser.close();
    }
  }
  server.close();
  process.exit(failed ? 1 : 0);
}
