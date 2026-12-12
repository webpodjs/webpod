#!/usr/bin/env node
// with the real FS Worker: the SDK's hostExec on host sessions of packages/fs-worker instead of the
// in-memory 9P server: host and page see each other's changes (also in a running process: the generation word),
// children, parallel processes, a page rename; then host-exec's 39 cases with the FS Worker as the workspace.
//   node scripts/host-exec-fs-worker.mjs        Chromium and WebKit (BROWSERS=...)
// Needs packages/fs-worker/dist with host sessions, packages/host-exec/dist, packages/sdk/dist, and cargo
// (webpod-build makes the small root image the FS Worker needs to start).
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const fixture = mkdtempSync(join(tmpdir(), "hx-fsw-"));
writeFileSync(join(fixture, "root.img"), Buffer.alloc(1 << 20, 7));
for (const args of [["manifest", join(fixture, "root.img"), "--chunk-size", "65536"], ["pack", join(fixture, "root.img")]])
  execFileSync("cargo", ["run", "-q", "-p", "webpod-build", "--", ...args], { cwd: repo, stdio: "inherit" });
const roots = { "/fsw/": join(repo, "packages/fs-worker/dist/"), "/sdk/": join(repo, "packages/sdk/dist/"), "/host-exec/": join(repo, "packages/host-exec/"), "/fixture/": fixture + "/" };
const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json", ".wasm": "application/wasm" };
const page = "<!doctype html><meta charset=\"utf-8\"><pre id=\"out\">running</pre><script type=\"module\">\nimport { Pod, fsWorker, createWorkspaceFs } from \"/sdk/index.js\";\nimport { createMemoryBackend } from \"/sdk/testing/index.js\";\nimport { cases } from \"/host-exec/test/cases.js\";\nwindow.results = null;\nconst checks = [];\nconst check = (name, ok, detail) => checks.push({ name, ok: !!ok, ...(ok ? {} : { detail }) });\ntry {\n  const att = await fsWorker(\"/fsw/worker.js\", { podId: \"hx-\" + Math.random().toString(36).slice(2), imageUrl: \"/fixture/root.img\", dataSize: 64 << 20, workspace: { uid: 0, gid: 0, msize: 512 << 10, localPaths: [] } });\n  const { port1, port2 } = new MessageChannel();\n  att.openPort(port2);\n  const wfs = createWorkspaceFs(port1, { onPageChanges() {} });\n  const mem = createMemoryBackend();\n  const opened = [];\n  const hostSessions = { workspace: att.workspaceMount, open: async (c, id) => { const s = await att.openHostSession(c, id); opened.push(c); return s; } };\n  const pod = await Pod.boot({ backend: { fs: mem.fs, spawn: (r) => mem.spawn(r), dispose: () => mem.dispose(), hostSessions }, hostExec: { node: true, workerUrl: \"/host-exec/dist/worker.js\" } });\n  check(\"status on\", pod.hostExec.status.node === \"on\", pod.hostExec.status);\n  // host writes, the page reads\n let r = await pod.exec(\"node\", [\"-e\", \"const fs=require('fs');fs.mkdirSync('a',{recursive:true});fs.writeFileSync('a/out.txt','from host');console.log(fs.readdirSync('a'))\"]);\n check(\"host writes\", r.code === 0 && r.stdout === \"[ 'out.txt' ]\\n\", r);\n check(\"the page reads the host's file\", (await wfs.readFile(\"/workspace/a/out.txt\", \"utf8\")) === \"from host\");\n // the page writes, the host reads; again after a change (generation word)\n await wfs.writeFile(\"/workspace/in.txt\", \"page v1\");\n r = await pod.exec(\"node\", [\"-p\", \"require('fs').readFileSync('in.txt','utf8')\"]);\n check(\"the host reads the page's file\", r.stdout === \"page v1\\n\", r);\n const p = pod.spawn(\"node\", [\"-e\", \"const fs=require('fs');const a=fs.readFileSync('in.txt','utf8');process.stdin.once('data',()=>{console.log(a, fs.readFileSync('in.txt','utf8'), fs.statSync('in.txt').size)})\"]);\n await new Promise((res) => setTimeout(res, 800));\n await wfs.writeFile(\"/workspace/in.txt\", \"page v2 longer\");\n const w = p.stdin.getWriter(); await w.write(new TextEncoder().encode(\"go\")); await w.close();\n const o = await new Response(p.stdout).text();\n check(\"a running host process sees the page's change (generation)\", o === \"page v1 page v2 longer 14\\n\", o);\n // children share the tree\n r = await pod.exec(\"node\", [\"-e\", \"require('fs').writeFileSync('c.txt','parent');console.log(require('child_process').execFileSync(process.execPath,['-p',\\\"require('fs').readFileSync('c.txt','utf8')\\\"],{encoding:'utf8'}).trim())\"]);\n check(\"a child reads its parent's file\", r.stdout === \"parent\\n\", r);\n // parallel processes\n const par = await Promise.all([0, 1, 2, 3, 4, 5].map((i) => pod.exec(\"node\", [\"-e\", `const fs=require('fs');for(let k=0;k<50;k++)fs.writeFileSync('p${i}-'+k,'x'.repeat(k));console.log(fs.readdirSync('.').filter(n=>n.startsWith('p${i}-')).length)`])));\n check(\"parallel host processes\", par.every((x) => x.stdout === \"50\\n\"), par.map((x) => x.stdout + x.stderr));\n check(\"the page sees their files\", (await wfs.readdir(\"/workspace\")).filter((e) => e.name.startsWith(\"p\")).length === 300);\n // rename / unlink from the page, seen by the host\n await wfs.rename(\"/workspace/a/out.txt\", \"/workspace/a/moved.txt\");\n r = await pod.exec(\"node\", [\"-p\", \"require('fs').readdirSync('a').join()+' '+require('fs').existsSync('a/out.txt')\"]);\n check(\"page rename seen by the host\", r.stdout === \"moved.txt false\\n\", r);\n // host-exec's cases on the FS Worker\n for (const c of cases) {\n await wfs.mkdir(\"/workspace/cases/\" + c.name, { recursive: true });\n for (const [rel, text] of Object.entries(c.files ?? {})) {\n const path = \"/workspace/cases/\" + c.name + \"/\" + rel;\n await wfs.mkdir(path.slice(0, path.lastIndexOf(\"/\")), { recursive: true });\n await wfs.writeFile(path, text);\n }\n }\n const caseResults = [];\n for (const c of cases) {\n const t0 = performance.now();\n const x = await pod.exec(\"node\", c.args, { cwd: \"/workspace/cases/\" + c.name, env: c.env, stdin: c.stdin ?? \"\" });\n caseResults.push({ name: c.name,...x, ms: Math.round(performance.now() - t0) });\n }\n await pod.dispose();\n window.results = { checks, cases: caseResults, opened: opened.length };\n} catch (e) {\n window.results = { error: String(e?.stack ?? e), checks };\n}\ndocument.getElementById(\"out\").textContent = JSON.stringify(window.results, null, 1).slice(0, 4000);\n</script>";
const server = createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
  const h = { "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp", "cache-control": "no-store" };
  if (path === "/") return res.writeHead(200, { ...h, "content-type": "text/html" }).end(page);
  const root = Object.keys(roots).find((r) => path.startsWith(r));
  const file = root && normalize(join(roots[root], path.slice(root.length)));
  if (!file || !existsSync(file) || !statSync(file).isFile()) return res.writeHead(404, h).end();
  const body = readFileSync(file);
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
  if (range) { const s = +range[1], e = range[2] ? +range[2] : body.length - 1; return res.writeHead(206, { ...h, "content-type": "application/octet-stream", "content-range": `bytes ${s}-${e}/${body.length}`, "accept-ranges": "bytes" }).end(body.subarray(s, e + 1)); }
  res.writeHead(200, { ...h, "content-type": types[extname(file)] ?? "application/octet-stream", "accept-ranges": "bytes" }).end(body);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const pw = await import("@playwright/test");
const { cases } = await import(join(repo, "packages/host-exec/test/cases.js"));
let failed = 0;
for (const name of (process.env.BROWSERS ?? "chromium,webkit").split(",")) {
  const dir = mkdtempSync(join(tmpdir(), "hx-fsw-" + name + "-"));
  const ctx = await pw[name].launchPersistentContext(dir, { headless: true });
  const pg = ctx.pages()[0] ?? (await ctx.newPage());
  pg.on("console", (m) => process.env.DEBUG && console.log("[" + name + "]", m.text()));
  pg.on("pageerror", (e) => console.log("[" + name + "] page error", e.message));
  await pg.goto("http://localhost:" + server.address().port + "/");
  await pg.waitForFunction(() => window.results != null, null, { timeout: 240000 });
  const r = await pg.evaluate(() => window.results);
  if (r.error) (failed++, console.log(name, "ERROR", r.error));
  failed += r.checks.filter((c) => !c.ok).length;
  for (const c of r.checks) console.log(name, c.ok ? "ok  " : "FAIL", c.name, c.ok ? "" : JSON.stringify(c.detail).slice(0, 400));
  let bad = 0;
  for (const c of cases) {
    const x = r.cases?.find((y) => y.name === c.name);
    const okc = x && x.code === (c.code ?? 0) && (c.stdout === undefined || x.stdout === c.stdout || c.stdoutOr?.includes(x.stdout)) && (c.stderr ? c.stderr.test(x.stderr) : (c.code ?? 0) !== 0 || x.stderr === "");
    if (!okc) { bad++; console.log(name, "case FAIL", c.name, JSON.stringify(x).slice(0, 400)); }
  }
  failed += bad;
  console.log(name, "cases", (r.cases?.length ?? 0) - bad + "/" + cases.length, "sessions opened", r.opened, "case ms total", r.cases?.reduce((t, x) => t + x.ms, 0));
  await ctx.close();
}
server.close();
process.exit(failed ? 1 : 0);
