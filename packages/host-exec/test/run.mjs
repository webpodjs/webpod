#!/usr/bin/env node
// The host-exec browser tests: serves the package (COOP/COEP), opens test/page.html in each browser and checks every
// case of cases.js against its expected stdout, exit code and stderr.
//   node test/run.mjs                      Chromium and WebKit (BROWSERS=chromium,webkit,firefox to choose)
//   node test/run.mjs --native             the same cases on the local node, to check the expectations themselves
//   node test/run.mjs --net [--no-internet] the host socket cases (net-cases.js) through a net Worker
//   node test/run.mjs --npm [fixture dir]  npm install --ignore-scripts of a fixture (default: bench/webcontainers/
//                                          fixture/vite-react) in host mode, node_modules compared with native npm's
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
// --npm: the fixture and npm's tree, generated into a temporary directory served at /test/fixture/.
const npmMode = args.includes("--npm");
let fixtureDir = null, native = null;
if (npmMode) {
  const { execFileSync } = await import("node:child_process");
  const { cpSync } = await import("node:fs");
  const src = args[args.indexOf("--npm") + 1]?.startsWith("--") === false ? args[args.indexOf("--npm") + 1] : join(root, "../../bench/webcontainers/fixture/vite-react");
  fixtureDir = mkdtempSync(join(tmpdir(), "host-exec-npm-"));
  const npmDir = join(dirname(process.execPath), "../lib/node_modules/npm");
  execFileSync(process.execPath, [join(root, "test/npm-tree.mjs"), npmDir, "/usr/local/lib/node_modules/npm", join(fixtureDir, "npm-tree.bin")], { stdio: "inherit" });
  const fixture = { "package.json": readFileSync(join(src, "package.json"), "utf8"), "package-lock.json": readFileSync(join(src, "package-lock.json"), "utf8") };
  writeFileSync(join(fixtureDir, "fixture.json"), JSON.stringify(fixture));
  // Native npm on the same machine, empty cache, for the comparison.
  const app = join(fixtureDir, "native");
  mkdirSync(app);
  for (const [p, t] of Object.entries(fixture)) writeFileSync(join(app, p), t);
  const t0 = Date.now();
  execFileSync(process.execPath, [join(npmDir, "bin/npm-cli.js"), "install", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: app, env: { ...process.env, npm_config_cache: join(fixtureDir, "native-cache"), npm_config_update_notifier: "false" }, stdio: "inherit" });
  const ms = Date.now() - t0;
  native = { ms, hash: JSON.parse(execFileSync(process.execPath, [join(root, "test/hash-tree.cjs")], { cwd: app, encoding: "utf8", maxBuffer: 1 << 28 }).trim().split("\n").pop()) };
  console.log("native npm " + execFileSync(process.execPath, [join(npmDir, "bin/npm-cli.js"), "--version"], { encoding: "utf8" }).trim() + " (node " + process.version + "): " + ms + " ms, " + native.hash.n + " entries");
}
const server = createServer((req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, "http://x").pathname));
  const file = path.startsWith("/net-worker/") ? join(netDist, path.slice("/net-worker/".length))
    : fixtureDir && path.startsWith("/test/fixture/") ? join(fixtureDir, path.slice("/test/fixture/".length))
    : join(root, path);
  if (path.startsWith("/net-worker/") && !file.startsWith(netDist)) { res.writeHead(403).end(); return; }
  if (!file.startsWith(root) && !file.startsWith(netDist) && !(fixtureDir && file.startsWith(fixtureDir))) { res.writeHead(403).end(); return; }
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
const url = "http://localhost:" + server.address().port + (npmMode ? "/test/npm.html?runs=" + (process.env.RUNS ?? 2) : "/test/page.html" + (netMode ? "?net=" + encodeURIComponent(origin) + (internet ? "" : "&internet=0") : ""));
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
      await page.waitForFunction(() => window.results !== null, null, { timeout: 30 * 60 * 1000 });
      const results = await page.evaluate(() => window.results);
      if (results.error) { console.log("FAIL " + name + ": " + results.error); failed++; continue; }
      if (npmMode) {
        for (const [i, r] of results.runs.entries()) console.log(name + " run " + (i + 1) + (i ? " (cache)" : " (empty cache)") + ": exit " + r.code + ", " + r.ms + " ms" + (r.code ? "\n" + r.stderr : ""));
        const hh = results.hash, same = hh && hh.all === native.hash.all && hh.lock === native.hash.lock;
        if (hh && !same && hh.out) {
          const keys = new Set([...Object.keys(hh.out), ...Object.keys(native.hash.out)]);
          for (const k of [...keys].sort()) if (hh.out[k] !== native.hash.out[k]) console.log("  differs " + k + ": host " + hh.out[k] + ", native " + native.hash.out[k]);
        }
        console.log((same ? "ok   " : "FAIL ") + name + " node_modules " + (hh?.n ?? "?") + " entries, " + (same ? "identical to native npm's (types, modes, nlink, sha1) and the same lockfile" : "differs from native npm's: " + JSON.stringify(hh?.error ?? "").slice(0, 300)));
        if (!same || results.runs.some((r) => r.code !== 0)) failed++;
        continue;
      }
      failed += report(name, expected, results);
    } finally {
      await browser.close();
    }
  }
  server.close();
  process.exit(failed ? 1 : 0);
}
