#!/usr/bin/env node
// The host-exec browser tests: serves the package (COOP/COEP), opens test/page.html in each browser and checks every
// case of cases.js against its expected stdout, exit code and stderr, and that its processes left no Worker running
// (a --project command too).
//   node test/run.mjs                      Chromium and WebKit (BROWSERS=chromium,webkit,firefox to choose)
//   node test/run.mjs --native             the same cases on the local node, to check the expectations themselves
//   node test/run.mjs --net [--no-internet] the host socket cases (net-cases.js) through a net Worker; the DNS ones
//                                          through webpod-relay (WEBPOD_RELAY=<binary>, else target/debug's, built if
//                                          missing) to a mock DNS server (packages/e2e/lib/dns.mjs)
//   node test/run.mjs --native --net       the DNS cases marked native on the local node, on that mock DNS server
//   node test/run.mjs --npm [fixture dir]  npm install --ignore-scripts of a fixture (default: bench/webcontainers/
//                                          fixture/vite-react) in host mode, node_modules compared with native npm's
//     --scripts                            with the install scripts (esbuild's postinstall runs esbuild-wasm)
//     --build                              then vite build, twice; dist/'s sha1s compared with a native vite build's
//                                          (the napi-wasm substitutes: rollup, rolldown, lightningcss)
//     --wasm-cache <dir>                   its packages (<name>@<version> directories) in the substitutes' cache
//                                          (/workspace/.webpod/cache/npm-wasm): ones the registry has not got yet
//     MAX_THREADS=<n>                      at most n worker_threads threads at once, as the SDK's hostExec.maxThreads
//                                          (16 by default); unlimited without it
//   node test/run.mjs --project <dir> <cmds.json>  commands of a project with its node_modules (npm install it natively
//                                          first), in host mode and natively: exit codes and stdout compared.
//                                          cmds.json: [{ name, args, env?, timeoutMs?, compare? }] (args after node,
//                                          no .bin links; compare: "code" for the exit code only, as test runners print times)
//     --wasm-cache <dir>                   the substitutes' wasm packages (<dir>/<pkg>@<version>/), for no network
//     PROJECT_SKIP=<regex>                 paths not packed (/node_modules/...: source maps, native builds)
//     PROJECT_OVERLAY=<dir>                files packed over the project's
//     --with-npm                           npm and corepack at /usr/local/lib/node_modules, their bin links in /usr/local/bin
//                                          ($NPM and $COREPACK in a command's args: their directories, natively too)
//   node test/run.mjs --serve [port]       only serve; open http://localhost:<port>/test/page.html (?only=a,b)
// Needs dist/ (npm run build) and Playwright's browsers (npx playwright install chromium webkit); --net and --npm also
// packages/net-worker/dist (sh packages/net-worker/build.sh).
//   PLAYWRIGHT=<dir>                       the browsers of another playwright package than the repository's (an older
//                                          one's WebKit: CI's host-exec WebKit 26 job)
//   ONLY=a,b                               those cases only
//   SHARD=i/n                              the i-th of n parts of the cases (every n-th, from the i-th): CI's jobs run
//                                          the parts side by side
import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join, normalize } from "node:path";
import { pathToFileURL } from "node:url";
import { cases } from "./cases.js";
import { netCases } from "./net-cases.js";

const root = new URL("..", import.meta.url).pathname;
const args = process.argv.slice(2);
/** npm's changes for host processes after its files in the tree at `bin`, as build-assets.sh's (scripts/npm-patches.mjs). */
async function appendNpmPatches(npmDir, bin) {
  const { appendFileSync } = await import("node:fs");
  const { patchNpm, treeBytes } = await import("../scripts/npm-patches.mjs");
  appendFileSync(bin, treeBytes(patchNpm(npmDir)));
}

function check(c, r) {
  const errs = [];
  // A case that falls back (shim bridge): rerun as expected instead of an exit code.
  if (c.fallback) {
    if (r.fallback?.rerun !== c.fallback.rerun) errs.push("fallback " + JSON.stringify(r.fallback ?? null) + ", expected rerun " + c.fallback.rerun);
    else if (c.fallback.reason && !c.fallback.reason.test(r.fallback.reason ?? "")) errs.push("fallback reason " + JSON.stringify(r.fallback.reason) + ", expected " + c.fallback.reason);
  }
  else if (r.code !== (c.code ?? 0)) errs.push("exit code " + r.code + (r.signal ? " (" + r.signal + ")" : "") + (r.fallback ? " (fell back: " + r.fallback.reason + ")" : "") + ", expected " + (c.code ?? 0));
  // stdoutOr: what an engine that does otherwise prints (the realm's engine's order, a feature it has not got).
  if (c.stdout !== undefined && r.stdout !== c.stdout && !c.stdoutOr?.includes(r.stdout)) errs.push("stdout " + JSON.stringify(r.stdout) + ", expected " + JSON.stringify(c.stdout));
  if (c.pageOut !== undefined && r.page !== c.pageOut) errs.push("page " + JSON.stringify(r.page) + ", expected " + JSON.stringify(c.pageOut));
  if (c.ipcOut !== undefined && JSON.stringify(r.ipc) !== JSON.stringify(c.ipcOut)) errs.push("ipc " + JSON.stringify(r.ipc) + ", expected " + JSON.stringify(c.ipcOut));
  if (c.sessions !== undefined && r.sessions !== c.sessions) errs.push("9P sessions left open " + r.sessions + ", expected " + c.sessions);
  // (host mode only: natively there is no 9P)
  if (c.maxRequests !== undefined && r.requests !== undefined && r.requests > c.maxRequests) errs.push("9P requests " + r.requests + ", expected " + c.maxRequests + " at most");
  // stats: [argv, paths] each: the stats trace (WEBPOD_HOST_STATS) of a process whose argv matches has each path
  // (dot-separated) with a count, [count, ms] or a number, above 0 (host mode only).
  for (const [argv, paths] of r.stats ? c.stats : []) {
    const s = r.stats.find((x) => argv.test(x.argv));
    if (!s) { errs.push("no stats trace of " + argv + " in " + JSON.stringify(r.stats.map((x) => x.argv))); continue; }
    for (const p of paths) {
      const v = p.split(".").reduce((o, k) => o?.[k], s);
      if (!((Array.isArray(v) ? v[0] : v) > 0)) errs.push("stats of " + argv + ": " + p + " is " + JSON.stringify(v));
    }
  }
  // (a process's children end with it, but detached ones: a Worker left running is one that did not end)
  if (r.live?.workers) errs.push("Workers left running: " + r.live.running.join(", "));
  // events: these of the Worker's messages, in this order (others may come between); absent: types never sent.
  let at = 0;
  for (const e of c.events ?? []) {
    const i = (r.events ?? []).findIndex((x, j) => j >= at && Object.entries(e).every(([k, v]) => JSON.stringify(x[k]) === JSON.stringify(v)));
    if (i < 0) { errs.push("no event " + JSON.stringify(e) + " in " + JSON.stringify(r.events ?? [])); break; }
    at = i + 1;
  }
  for (const t of c.absent ?? []) if ((r.events ?? []).some((x) => x.type === t)) errs.push("unexpected " + t + " event");
  if (c.stderr ? !c.stderr.test(r.stderr) : (c.code ?? 0) === 0 && !c.fallback && r.stderr !== "") errs.push("stderr " + JSON.stringify(r.stderr.slice(0, 600)) + (c.stderr ? ", expected " + c.stderr : ", expected none"));
  return errs;
}

function report(label, list, results) {
  let failed = 0;
  // notIn: browsers a case cannot pass in (what the browser does not do), said and skipped.
  for (const c of list.filter((x) => x.notIn?.includes(label))) console.log("skip " + label + " " + c.name + " (" + c.why + ")");
  list = list.filter((x) => !x.notIn?.includes(label));
  for (const c of list) {
    const r = results.find((x) => x.name === c.name);
    const errs = r ? check(c, r) : ["no result"];
    if (errs.length) failed++;
    console.log((errs.length ? "FAIL " : "ok   ") + label + " " + c.name + (r?.ms !== undefined ? " (" + r.ms + " ms)" : "") + errs.map((e) => "\n       " + e).join(""));
    // On GitHub Actions, an annotation too: the job's page lists the failed cases.
    if (errs.length && process.env.GITHUB_ACTIONS) console.log("::error title=" + label + " " + c.name + "::" + errs.join("; ").slice(0, 1000).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A"));
  }
  console.log(label + ": " + (list.length - failed) + "/" + list.length + " passed");
  return failed;
}

// What reached the mock DNS server: never an A or AAAA question (those are the gateway's), a question once while
// its answer is cached (net-dns-records and net-dns-srv-then-connect ask for _sip._tcp.t200.test's SRV 4 times), and
// nothing of net-dns-routes-deny's.
function dnsChecks(label, results) {
  if (!results.some((r) => r.name.startsWith("net-dns-"))) return 0;
  const addresses = dnsServer.queries.filter((q) => q.type === "A" || q.type === "AAAA");
  const srv = dnsServer.count("_sip._tcp.t200.test", "SRV"), denied = dnsServer.count("denied.t200.test", "TXT");
  const errs = [...(addresses.length ? ["A / AAAA questions upstream: " + JSON.stringify(addresses)] : []), ...(srv > 1 ? ["_sip._tcp.t200.test SRV asked " + srv + " times"] : []), ...(denied ? ["denied.t200.test reached the upstream"] : [])];
  console.log((errs.length ? "FAIL " : "ok   ") + label + " net-dns-upstream (" + dnsServer.queries.length + " questions)" + errs.map((e) => "\n       " + e).join(""));
  dnsServer.queries.length = 0;
  return errs.length ? 1 : 0;
}

if (args[0] === "--native" && args.includes("--net")) {
  // The DNS cases marked native, with node's resolvers on the mock DNS server.
  const { startDnsServer } = await import("../../e2e/lib/dns.mjs");
  const dns = await startDnsServer();
  const base = mkdtempSync(join(tmpdir(), "host-exec-native-"));
  const preload = join(base, "dns-servers.cjs");
  writeFileSync(preload, "const dns = require('dns'), s = ['127.0.0.1:" + dns.port + "']; dns.setServers(s); for (const o of [dns, dns.promises]) { const R = o.Resolver; o.Resolver = class extends R { constructor(x) { super(x); this.setServers(s); } }; }");
  const list = netCases("http://hx.test").filter((c) => c.native);
  const results = [];
  for (const c of list) {
    // (a case's files: the inspector's scenarios, test/inspector-cases.js)
    const cwd = c.files ? join(base, c.name) : base;
    for (const [p, text] of Object.entries(c.files ?? {})) { mkdirSync(dirname(join(cwd, p)), { recursive: true }); writeFileSync(join(cwd, p), text); }
    const r = await new Promise((res) => execFile(process.execPath, ["-r", preload, ...c.args], { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...c.env } }, (e, stdout, stderr) => res({ code: e ? e.code : 0, stdout, stderr })));
    results.push({ name: c.name, ...r });
  }
  dns.close();
  rmSync(base, { recursive: true, force: true });
  process.exit(report("native " + process.version, list, results) ? 1 : 0);
}

if (args[0] === "--native") {
  const base = mkdtempSync(join(tmpdir(), "host-exec-native-"));
  const list = cases.filter((c) => !c.hostOnly);
  const results = list.map((c) => {
    const dir = join(base, c.name);
    mkdirSync(dir, { recursive: true });
    for (const [p, text] of Object.entries(c.files ?? {})) { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), text); }
    // WPM_DIR: wpm (dist/wpm/) for the tools-* cases, at /usr/local/lib/node_modules/@webpodjs/wpm in host mode
    const r = spawnSync(process.execPath, c.args, { cwd: dir, input: c.stdin ?? "", env: { PATH: process.env.PATH, HOME: process.env.HOME, WPM_DIR: join(root, "dist/wpm"), ...c.env }, encoding: "utf8" });
    // (a case's directory is /workspace/<name> in host mode: the paths it prints are of that)
    const ws = (t) => t?.replaceAll(base, "/workspace");
    return { name: c.name, code: r.status, signal: r.signal, stdout: ws(r.stdout), stderr: ws(r.stderr) };
  });
  rmSync(base, { recursive: true, force: true });
  process.exit(report("native " + process.version, list, results) ? 1 : 0);
}

const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json", ".wasm": "application/wasm" };
const netDist = join(root, "../net-worker/dist");
// --npm: the fixture and npm's tree, generated into a temporary directory served at /test/fixture/.
const npmMode = args.includes("--npm"), scriptsMode = args.includes("--scripts"), buildMode = args.includes("--build");
const installArgs = scriptsMode ? [] : ["--ignore-scripts"];
// --npm's registry and --net's origin are reached through a net Worker: without its build the page would wait for it.
if ((npmMode || args.includes("--net")) && !existsSync(join(netDist, "worker.js"))) {
  console.error("run.mjs: --npm and --net need packages/net-worker/dist (sh packages/net-worker/build.sh)");
  process.exit(2);
}
const BUILD = process.env.BUILD_ARGS ? JSON.parse(process.env.BUILD_ARGS) : ["node_modules/vite/bin/vite.js", "build", "--logLevel", "warn"];
// sha1 of every file under dist/, sorted: the same script as npm-page.js's.
const DIST_HASH = "const fs=require('fs'),c=require('crypto'),o=[];const w=(d)=>{for(const n of fs.readdirSync(d).sort()){const p=d+'/'+n;fs.statSync(p).isDirectory()?w(p):o.push(c.createHash('sha1').update(fs.readFileSync(p)).digest('hex')+' '+p)}};w('dist');console.log(o.join('\\n'))";
let fixtureDir = null, native = null;
if (npmMode) {
  const { execFileSync } = await import("node:child_process");
  const { cpSync } = await import("node:fs");
  const src = args[args.indexOf("--npm") + 1]?.startsWith("--") === false ? args[args.indexOf("--npm") + 1] : join(root, "../../bench/webcontainers/fixture/vite-react");
  fixtureDir = mkdtempSync(join(tmpdir(), "host-exec-npm-"));
  const npmDir = join(dirname(process.execPath), "../lib/node_modules/npm");
  execFileSync(process.execPath, [join(root, "test/npm-tree.mjs"), npmDir, "/usr/local/lib/node_modules/npm", join(fixtureDir, "npm-tree.bin")], { stdio: "inherit" });
  await appendNpmPatches(npmDir, join(fixtureDir, "npm-tree.bin"));
  // The whole project (its sources too, for --build), binary files as { b64 }.
  const fixture = {};
  const pack = (dir, rel = "") => {
    for (const n of readdirSync(join(dir, rel))) {
      const r = rel ? rel + "/" + n : n;
      if (r === "node_modules" || r === "dist") continue;
      if (statSync(join(dir, r)).isDirectory()) pack(dir, r);
      else { const b = readFileSync(join(dir, r)); const t = b.toString("utf8"); fixture[r] = Buffer.from(t, "utf8").equals(b) ? t : { b64: b.toString("base64") }; }
    }
  };
  pack(src);
  writeFileSync(join(fixtureDir, "fixture.json"), JSON.stringify(fixture));
  // --wasm-cache: served as they are (wasm-cache/), listed in wasm-cache.json.
  if (args.includes("--wasm-cache")) {
    const cache = args[args.indexOf("--wasm-cache") + 1], list = [];
    const walk = (rel) => { for (const n of readdirSync(join(cache, rel))) { const r = rel ? rel + "/" + n : n; if (statSync(join(cache, r)).isDirectory()) walk(r); else list.push(r); } };
    walk("");
    cpSync(cache, join(fixtureDir, "wasm-cache"), { recursive: true });
    writeFileSync(join(fixtureDir, "wasm-cache.json"), JSON.stringify(list));
    console.log("wasm cache: " + list.length + " files of " + cache);
  }
  // Native npm on the same machine, empty cache, for the comparison.
  const app = join(fixtureDir, "native");
  cpSync(src, app, { recursive: true, filter: (p) => !/\/(node_modules|dist)(\/|$)/.test(p.slice(src.length)) });
  const t0 = Date.now();
  execFileSync(process.execPath, [join(npmDir, "bin/npm-cli.js"), "install", ...installArgs, "--no-audit", "--no-fund"], { cwd: app, env: { ...process.env, npm_config_cache: join(fixtureDir, "native-cache"), npm_config_update_notifier: "false" }, stdio: "inherit" });
  const ms = Date.now() - t0;
  native = { ms, hash: JSON.parse(execFileSync(process.execPath, [join(root, "test/hash-tree.cjs")], { cwd: app, encoding: "utf8", maxBuffer: 1 << 28 }).trim().split("\n").pop()) };
  console.log("native npm " + execFileSync(process.execPath, [join(npmDir, "bin/npm-cli.js"), "--version"], { encoding: "utf8" }).trim() + " (node " + process.version + "): " + ms + " ms, " + native.hash.n + " entries");
  if (buildMode) {
    const b0 = Date.now();
    execFileSync(process.execPath, BUILD, { cwd: app, stdio: "inherit" });
    native.buildMs = Date.now() - b0;
    native.dist = execFileSync(process.execPath, ["-e", DIST_HASH], { cwd: app, encoding: "utf8" }).trim();
    console.log("native vite build: " + native.buildMs + " ms, dist " + native.dist.split("\n").length + " files");
  }
}
// --project: the project (node_modules too, symlinks skipped; executable files keep their mode) and its commands,
// served at /test/fixture/.
const projectMode = args.includes("--project");
let projectCmds = null, projectNative = null;
if (projectMode) {
  const dir = args[args.indexOf("--project") + 1], cmdsFile = args[args.indexOf("--project") + 2];
  projectCmds = JSON.parse(readFileSync(cmdsFile, "utf8"));
  fixtureDir = mkdtempSync(join(tmpdir(), "host-exec-project-"));
  const { lstatSync } = await import("node:fs");
  // PROJECT_SKIP=<regex>: paths (from the project's root, /node_modules/...) not packed (source maps, other platforms').
  const skip = process.env.PROJECT_SKIP ? new RegExp(process.env.PROJECT_SKIP) : null;
  // modes: the executable files' (an ELF a substitute replaces, a bin script: spawn finds only executable ones).
  const files = {}, dirs = [], modes = {};
  const pack = (rel) => {
    for (const n of readdirSync(join(dir, rel))) {
      const r = rel ? rel + "/" + n : n;
      if (n === ".bin" || n === ".git" || (skip && skip.test("/" + r))) continue;
      const st = lstatSync(join(dir, r));
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) { dirs.push(r); pack(r); continue; }
      const b = readFileSync(join(dir, r)); const t = b.toString("utf8");
      files[r] = Buffer.from(t, "utf8").equals(b) ? t : { b64: b.toString("base64") };
      if (st.mode & 0o111) modes[r] = st.mode & 0o777;
    }
  };
  pack("");
  // PROJECT_OVERLAY=<dir>: files packed over the project's (stand-ins for what PROJECT_SKIP left out).
  if (process.env.PROJECT_OVERLAY) {
    const over = (rel) => {
      for (const n of readdirSync(join(process.env.PROJECT_OVERLAY, rel))) {
        const r = rel ? rel + "/" + n : n, p = join(process.env.PROJECT_OVERLAY, r);
        if (statSync(p).isDirectory()) { dirs.push(r); over(r); } else files[r] = readFileSync(p, "utf8");
      }
    };
    over("");
  }
  // --wasm-cache <dir>: the substitutes' packages (<pkg>@<version>/, src/substitutes.js CACHE), as if fetched before.
  const cache = args.includes("--wasm-cache") ? args[args.indexOf("--wasm-cache") + 1] : null;
  const rootFiles = {};
  if (cache) {
    const walk = (rel) => {
      for (const n of readdirSync(join(cache, rel))) {
        const r = rel ? rel + "/" + n : n, st = lstatSync(join(cache, r));
        if (st.isDirectory()) walk(r);
        else if (st.isFile()) { const b = readFileSync(join(cache, r)), t = b.toString("utf8"); rootFiles[".webpod/cache/npm-wasm/" + r] = Buffer.from(t, "utf8").equals(b) ? t : { b64: b.toString("base64") }; }
      }
    };
    walk("");
  }
  writeFileSync(join(fixtureDir, "fixture.json"), JSON.stringify({ files, dirs, modes, root: rootFiles }));
  writeFileSync(join(fixtureDir, "cmds.json"), JSON.stringify(projectCmds));
  // --with-npm: the local npm and corepack as the read-only tree at /usr/local/lib/node_modules (as --npm), with their bin
  // links, as the image's (scripts/release/build-assets.sh); a command's nativeArgs, when it has them, are what runs
  // natively (npm's own path there).
  if (args.includes("--with-npm")) {
    const { execFileSync } = await import("node:child_process");
    const prefix = join(dirname(process.execPath), ".."), pairs = [];
    for (const p of ["npm", "corepack"]) pairs.push(join(prefix, "lib/node_modules", p), "/usr/local/lib/node_modules/" + p);
    for (const b of ["npm", "npx", "corepack"]) if (existsSync(join(prefix, "bin", b))) pairs.push(join(prefix, "bin", b), "/usr/local/bin/" + b);
    //... and corepack's pnpm and pnpx shims, which the node and node-fast images have
    for (const b of ["pnpm", "pnpx"]) {
      const link = join(fixtureDir, "corepack-" + b);
      rmSync(link, { force: true });
      symlinkSync("../lib/node_modules/corepack/dist/" + b + ".js", link);
      pairs.push(link, "/usr/local/bin/" + b);
    }
    //... and yarn 1 as the images have it, when the project has one (test/fixtures/pm/setup.mjs's.yarn1, yarn's
    // npm package): at /opt/yarn-v<version>, yarn and yarnpkg in /usr/local/bin links to its bin/yarn.js, and the images'
    // /usr/local/etc/yarnrc (webpodjs/webpod-images' node/add/usr/local/etc/yarnrc, a copy in test/fixtures/images)
    if (existsSync(join(dir, ".yarn1/bin/yarn.js"))) {
      const at = "/opt/yarn-v" + JSON.parse(readFileSync(join(dir, ".yarn1/package.json"), "utf8")).version;
      pairs.push(join(dir, ".yarn1"), at, join(root, "test/fixtures/images/yarnrc"), "/usr/local/etc/yarnrc");
      for (const b of ["yarn", "yarnpkg"]) {
        const link = join(fixtureDir, "yarn1-" + b);
        rmSync(link, { force: true });
        symlinkSync(at + "/bin/yarn.js", link);
        pairs.push(link, "/usr/local/bin/" + b);
      }
    }
    execFileSync(process.execPath, [join(root, "test/npm-tree.mjs"), ...pairs, join(fixtureDir, "npm-tree.bin")], { stdio: "inherit" });
    await appendNpmPatches(join(prefix, "lib/node_modules/npm"), join(fixtureDir, "npm-tree.bin"));
  }
  // What native npm needs to reach the registry here (a TLS-inspecting egress: its CA; proxies).
  const passEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|https?_proxy|no_proxy|npm_config_.*)$/i.test(k)));
  projectNative = projectCmds.map((c) => {
    const t0 = Date.now();
    const r = spawnSync(process.execPath, (c.nativeArgs ?? c.args).map((a) => a.replaceAll("$NPM", join(dirname(process.execPath), "../lib/node_modules/npm")).replaceAll("$COREPACK", join(dirname(process.execPath), "../lib/node_modules/corepack"))), { cwd: dir, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...passEnv, ...c.env }, encoding: "utf8" });
    return { name: c.name, code: r.status, stdout: r.stdout, stderr: r.stderr, ms: Date.now() - t0 };
  });
  console.log("project " + dir + ": " + Object.keys(files).length + " files; native " + process.version + ": " + projectNative.map((r) => r.name + " exit " + r.code + " " + r.ms + " ms").join(", "));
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
let origin = null, proxy = null, dnsServer = null, relay = null;
if (netMode) {
  const big = Buffer.alloc(5e6);
  for (let i = 0; i < big.length; i++) big[i] = (i * 31) & 255;
  //: a gzip body with its Content-Length (38,889 bytes of text, 9,282 coded), as PyPI's JSON API answers.
  const text = Array.from({ length: 4000 }, (_, i) => "line " + i).join("\n"), gz = (await import("node:zlib")).gzipSync(text);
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
      // ... its coding not exposed to the page (no Access-Control-Expose-Headers: the browser's fetch hands over
      // Content-Length, not Content-Encoding), or exposed; and a body without coding whose length is not exposed either.
      else if (u.pathname === "/gzip-length" || u.pathname === "/gzip-length-exposed") res.writeHead(200, { ...(u.pathname.endsWith("exposed") ? cors : { "access-control-allow-origin": "*" }), "content-type": "application/json", "content-encoding": "gzip", "content-length": gz.length }).end(gz);
      else if (u.pathname === "/plain-length") res.writeHead(200, { "access-control-allow-origin": "*", "content-type": "text/plain", "content-length": Buffer.byteLength(text) }).end(text);
      // 2 MiB in 16 KiB writes 1 ms apart: the net Worker gets it in as many chunks, as from a registry.
      else if (u.pathname === "/chunks") {
        res.writeHead(200, { ...cors, "content-type": "application/octet-stream", "content-length": 128 * 16384 });
        let i = 0;
        const more = () => { if (i++ === 128) return res.end(); res.write(big.subarray(0, 16384)); setTimeout(more, 1); };
        more();
      }
      else res.writeHead(404, cors).end("not found");
    });
  });
  await new Promise((r) => target.listen(0, "127.0.0.1", r));
  origin = "http://hx.test:" + target.address().port;
  const { createResolverProxy } = await import("../../e2e/lib/proxy.mjs");
  proxy = createResolverProxy({ "hx.test": "127.0.0.1" });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  // DNS cases: the pod's relay is webpod-relay on loopback, its upstream resolver the mock DNS server; token2's
  // allow list has no room for the mock, so the relay refuses it.
  const { startDnsServer } = await import("../../e2e/lib/dns.mjs");
  const { startRelay } = await import("../../e2e/lib/relay.mjs");
  dnsServer = await startDnsServer();
  const r = await startRelay();
  relay = { url: r.url, token: r.token(), refused: r.token({ allow: ["127.0.0.1:9"] }), close: r.close };
}
// ONLY=a,b: those cases. SHARD=i/n: the i-th of n parts of them (every n-th case from the i-th, in their file's order,
// so that each part gets some of each kind), for CI jobs that run the parts side by side.
const shard = process.env.SHARD ? /^(\d+)\/(\d+)$/.exec(process.env.SHARD) : null;
if (process.env.SHARD && (!shard || +shard[1] < 1 || +shard[1] > +shard[2])) throw new Error("SHARD=" + process.env.SHARD + ": i/n, 1 <= i <= n");
const only = shard
  ? (netMode ? netCases(origin).filter((c) => internet || !c.internet) : cases)
      .filter((c) => !process.env.ONLY || process.env.ONLY.split(",").includes(c.name))
      .filter((_, i) => i % +shard[2] === +shard[1] - 1)
      .map((c) => c.name)
  : process.env.ONLY?.split(",");
// SOURCES=indexed: node-lib.json in the SDK's indexed form for every process (harness.js).
const srcQ = process.env.SOURCES === "indexed" ? "sources=indexed" : "";
const url0 = "http://localhost:" + server.address().port + (projectMode ? "/test/project.html" : npmMode ? "/test/npm.html?runs=" + (process.env.RUNS ?? 2) + "&args=" + encodeURIComponent(JSON.stringify(installArgs)) + (buildMode ? "&build=" + encodeURIComponent(JSON.stringify(BUILD)) + (process.env.BUILD_TIMEOUT ? "&buildTimeout=" + process.env.BUILD_TIMEOUT : "") : "") + (process.env.MAX_THREADS ? "&maxThreads=" + process.env.MAX_THREADS : "") : "/test/page.html" + (netMode ? "?net=" + encodeURIComponent(origin) + (internet ? "" : "&internet=0") : "") + (only ? (netMode ? "&" : "?") + "only=" + only.join(",") : "") + (process.env.TRACE ? (netMode || only ? "&" : "?") + "debug=post" : ""));
const url1 = netMode ? url0 + "&relay=" + encodeURIComponent(relay.url) + "&token=" + relay.token + "&token2=" + relay.refused + "&dns=127.0.0.1:" + dnsServer.port : url0;
const url = srcQ ? url1 + (url1.includes("?") ? "&" : "?") + srcQ : url1;
const expected = (netMode ? netCases(origin).filter((c) => internet || !c.internet) : cases).filter((c) => !only || only.includes(c.name));
const launchOptions = (name) => !netMode ? {}
  : name === "chromium" ? { args: ["--host-resolver-rules=MAP hx.test 127.0.0.1"] }
  : name === "firefox" ? { firefoxUserPrefs: { "network.dns.localDomains": "hx.test" } }
  : { proxy: { server: "http://127.0.0.1:" + proxy.address().port, bypass: "localhost,127.0.0.1" } };
if (args[0] === "--serve") {
  console.log("serving " + url);
} else {
  const pw = process.env.PLAYWRIGHT ? await import(pathToFileURL(join(process.env.PLAYWRIGHT, "index.mjs")).href) : await import("@playwright/test");
  let failed = 0;
  // WPE's lock-up: Linux's Playwright WebKit sometimes stops for good while Workers start and end in numbers (the
  // page's main thread and a Worker's waiting on WebKit's own lock; Apple's WebKit does not). A page that does not answer
  // for STUCK_MS is that: its cases run again in a new browser, once.
  const STUCK_MS = 60_000, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const resultsOf = async (page) => {
    for (let quiet = 0, t0 = Date.now(); Date.now() - t0 < 30 * 60 * 1000; ) {
      const r = await Promise.race([page.evaluate(() => window.results ?? null), sleep(10_000).then(() => undefined)]);
      if (r === undefined) { if ((quiet += 10_000) >= STUCK_MS) return undefined; continue; }
      if (r !== null) return r;
      quiet = 0;
      await sleep(1000);
    }
    throw new Error("no results in 30 minutes");
  };
  const browsers = (process.env.BROWSERS ?? "chromium,webkit").split(",");
  let rerun = false;
  for (let k = 0; k < browsers.length; k++) {
    const name = browsers[k];
    const browser = await pw[name].launch(launchOptions(name));
    console.log(name + " " + browser.version());
    try {
      // PW_IGNORE_HTTPS_ERRORS=1 behind a TLS-inspecting egress gateway (the internet cases).
      const page = await browser.newPage({ ignoreHTTPSErrors: process.env.PW_IGNORE_HTTPS_ERRORS === "1" });
      // --net: an AbortError nobody handled (the net Worker's, of a fetch it cancelled: net-abort-body) fails the run;
      // Chromium reports it as a page error, Firefox and WebKit on the console.
      const aborts = [];
      page.on("console", (m) => {
        if (process.env.DEBUG) console.log("[" + name + "] " + m.text());
        if (netMode && m.type() === "error" && /AbortError/.test(m.text())) aborts.push(m.text());
      });
      page.on("pageerror", (e) => {
        console.log("[" + name + "] page error: " + e.message);
        if (netMode && /AbortError/.test(String(e))) aborts.push(String(e));
      });
      await page.goto(url);
      const results = await resultsOf(page);
      if (results === undefined) {
        if (name === "webkit" && !rerun) { rerun = true; browsers.splice(k + 1, 0, name); console.log(name + ": the page does not answer (WPE's lock-up): its cases again in a new browser"); continue; }
        console.log("FAIL " + name + ": the page does not answer");
        failed++;
        continue;
      }
      if (results.error) { console.log("FAIL " + name + ": " + results.error); failed++; continue; }
      // flakyIn: { <browser>: why }, a browser's own failure a case meets now and then (webkit26: Playwright's WebKit 26,
      // the WebKit 26 job): where it failed, it runs once more in a new page, and that result counts.
      const tag = name === "webkit" && /^26\./.test(browser.version()) ? "webkit26" : name;
      const again = !projectMode && !npmMode ? expected.filter((c) => c.flakyIn?.[tag] && !c.notIn?.includes(name) && check(c, results.find((x) => x.name === c.name) ?? {}).length) : [];
      if (again.length) {
        console.log(name + ": again in a new page: " + again.map((c) => c.name + " (" + c.flakyIn[tag] + ")").join(", "));
        const u = new URL(url);
        u.searchParams.set("only", again.map((c) => c.name).join(","));
        const retry = await browser.newPage({ ignoreHTTPSErrors: process.env.PW_IGNORE_HTTPS_ERRORS === "1" });
        await retry.goto(u.href);
        const more = await resultsOf(retry);
        if (Array.isArray(more)) for (const x of more) results.splice(results.findIndex((y) => y.name === x.name), 1, x);
      }
      if (projectMode) {
        for (const r of results) {
          const n = projectNative.find((x) => x.name === r.name);
          const c = projectCmds.find((x) => x.name === r.name);
          const ok = !r.fallback && r.code === n.code && (c.compare === "code" || r.stdout === n.stdout) && !r.live?.workers;
          if (!ok) failed++;
          console.log((ok ? "ok   " : "FAIL ") + name + " " + r.name + ": " + (r.fallback ? "fallback (" + r.fallback.reason + ")" : "exit " + r.code + (r.signal ? " (" + r.signal + ")" : "")) + ", " + r.ms + " ms (native exit " + n.code + ", " + n.ms + " ms)"
            + (r.stdout !== n.stdout && (c.compare !== "code" || !ok || process.env.VERBOSE) ? "\n  stdout " + JSON.stringify(r.stdout.slice(0, 1500)) + "\n  native " + JSON.stringify(n.stdout.slice(0, 1500)) : "")
            + (!ok || process.env.VERBOSE || c.verbose ? "\n  stderr " + (c.verbose ? r.stderr : r.stderr.slice(-3000)).replace(/\n/g, "\n         ") : "")
            + (r.live?.workers ? "\n  Workers left running: " + r.live.running.join(", ") : "")
            + (r.stats?.length ? "\n  " + r.stats.join("\n  ") : "")
            + (ok && c.compare === "code" && r.stdout.length < 300 ? "\n  host:   " + r.stdout.trim() + "\n  native: " + n.stdout.trim() : ""));
        }
        continue;
      }
      if (npmMode) {
        for (const [i, r] of results.runs.entries()) console.log(name + " run " + (i + 1) + (i ? " (cache)" : " (empty cache)") + ": exit " + r.code + ", " + r.ms + " ms" + (r.code ? "\n" + r.stderr : ""));
        const hh = results.hash, same = hh && hh.all === native.hash.all && hh.lock === native.hash.lock;
        if (hh && !same && hh.out) {
          const keys = new Set([...Object.keys(hh.out), ...Object.keys(native.hash.out)]);
          for (const k of [...keys].sort()) if (hh.out[k] !== native.hash.out[k]) console.log("  differs " + k + ": host " + hh.out[k] + ", native " + native.hash.out[k]);
        }
        console.log((same ? "ok   " : "FAIL ") + name + " node_modules " + (hh?.n ?? "?") + " entries, " + (same ? "identical to native npm's (types, modes, nlink, sha1) and the same lockfile" : "differs from native npm's: " + JSON.stringify(hh?.error ?? "").slice(0, 300)));
        if (!same || results.runs.some((r) => r.code !== 0)) failed++;
        for (const [i, b] of (results.build ?? []).entries()) {
          const ok = b.code === 0 && b.dist === native.dist;
          console.log((ok ? "ok   " : "FAIL ") + name + " vite build " + (i + 1) + ": exit " + b.code + ", " + b.ms + " ms (native " + native.buildMs + " ms), dist " + (ok ? "identical to native's (sha1)" : "differs") + (b.code !== 0 ? "\n" + b.stdout + "\n" + b.stderr : ""));
          if (!ok && b.code === 0) console.log("  host:\n" + b.dist + "\n  native:\n" + native.dist);
          if (!ok) failed++;
        }
        if (results.threads?.max) console.log(name + " worker_threads threads: at most " + results.threads.max + " at once" + (Number.isFinite(results.threads.limit) ? " (limit " + results.threads.limit + ")" : ""));
        continue;
      }
      failed += report(name, expected, results);
      if (aborts.length) {
        console.log("FAIL " + name + ": an AbortError the page did not handle: " + aborts.join("; "));
        failed++;
      }
      if (dnsServer) failed += dnsChecks(name, results);
      // TRACE=<file>: the binding stubs each case called ("call"), the bindings' missing properties it read ("missing").
      if (process.env.TRACE) {
        const stubs = {};
        for (const x of results) for (const t of x.traces ?? []) {
          const m = /^\d+ \[\d+\] (call|missing) (\S+)/.exec(t);
          if (m) ((stubs[m[2]] ??= { call: [], missing: [] })[m[1]]).includes(x.name) || stubs[m[2]][m[1]].push(x.name);
        }
        const file = process.env.TRACE.replace(/(\.json)?$/, "-" + name + ".json");
        writeFileSync(file, JSON.stringify(stubs, null, 1) + "\n");
        console.log(name + ": " + Object.keys(stubs).length + " stubs traced -> " + file);
      }
    } finally {
      await Promise.race([browser.close(), sleep(10_000)]);
    }
  }
  server.close();
  relay?.close();
  dnsServer?.close();
  process.exit(failed ? 1 : 0);
}
