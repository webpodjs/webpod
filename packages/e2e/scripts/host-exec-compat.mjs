#!/usr/bin/env node
// acceptance, the part without network: tsc, prettier and eslint of
// compat fixtures (bench/webcontainers/fixture) as host processes through the SDK's hostExec, against the same
// commands on this machine's node (it must be the image's node version, 22.23.5). The fixtures' node_modules are
// installed natively (npm ci --ignore-scripts, needs the registry once) and seeded into host-exec's in-memory 9P
// server (test/p9-mem.js) as the workspace; exit codes, outputs (paths normalized) and artifact hashes must match.
//   node scripts/host-exec-compat.mjs            Chromium and WebKit (BROWSERS=chromium,webkit,firefox)
// Needs packages/sdk/dist, packages/host-exec/dist and Playwright's browsers.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, normalize, relative } from "node:path";
import { fileURLToPath } from "node:url";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const repo = here("../../../");
const fixtures = join(repo, "bench/webcontainers/fixture");
const work = join(process.env.WEBPOD_CACHE_DIR ?? join(tmpdir(), "webpod-host-exec-compat"), "fixtures");
const want = JSON.parse(readFileSync(join(repo, "packages/host-exec/node-version.json"), "utf8")).version;
if (process.version !== "v" + want) {
  console.error(`node ${process.version} here, the image's is v${want}: the native results would not be comparable`);
  process.exit(2);
}

// The cases: [id, fixture, argv after node, artifact dir to hash]
const CASES = [
  ["tools-tsc-check", "tools", ["node_modules/typescript/bin/tsc", "--noEmit", "-p", "."]],
  ["tools-tsc-build", "tools", ["node_modules/typescript/bin/tsc", "-p", "."], "build"],
  ["tools-tsc-error", "tools", ["node_modules/typescript/bin/tsc", "--noEmit", "--strict", "--noImplicitAny", "bad.ts"]],
  ["tools-prettier-check", "tools", ["node_modules/prettier/bin/prettier.cjs", "--check", "src/**/*.ts", "test/**/*.ts"]],
  ["tools-prettier-format", "tools", ["node_modules/prettier/bin/prettier.cjs", "--print-width", "60", "src/math.ts"]],
  ["tools-prettier-write", "tools", ["node_modules/prettier/bin/prettier.cjs", "--print-width", "40", "--write", "src"], "src"],
  ["vr-eslint", "vr", ["node_modules/eslint/bin/eslint.js", "src"]],
  ["vr-eslint-all", "vr", ["node_modules/eslint/bin/eslint.js", "."]],
  ["vr-eslint-error", "vr", ["node_modules/eslint/bin/eslint.js", "--format", "json", "bad.jsx"]],
];
// Extra files: a type error and a lint error, so failures are compared too.
const EXTRA = { tools: { "bad.ts": "export const n: number = 'x';\nfunction f(a) { return a }\n" }, vr: { "bad.jsx": "export function A() { const unused = 1; return <div>{undefinedName}</div> }\n" } };
// Packages the cases do not load (big or binary): left out of the seeded workspace.
const SKIP = /^node_modules\/(?:@esbuild|esbuild|@rollup|rollup|vite|vitest|@vitest|@vitejs|lightningcss.*|@babel|react|react-dom|tinypool|tinyspy|chai|jsdom|happy-dom)(?:\/|$)/;

// The hash of an artifact dir: the same script natively and on the host.
const HASH = "const fs=require('fs'),c=require('crypto'),out=[];const w=(d)=>{for(const n of fs.readdirSync(d).sort()){const p=d+'/'+n;fs.statSync(p).isDirectory()?w(p):out.push(c.createHash('sha256').update(fs.readFileSync(p)).digest('hex')+'  '+p)}};w(process.argv[1]);console.log(out.join('\\n'))";

function prepare(name, from) {
  const dir = join(work, name);
  if (!existsSync(join(dir, "node_modules/.package-lock.json"))) {
    mkdirSync(dir, { recursive: true });
    cpSync(join(fixtures, from), dir, { recursive: true, filter: (s) => !s.includes("node_modules") });
    const r = spawnSync("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: dir, stdio: "inherit" });
    if (r.status !== 0) throw new Error("npm ci failed in " + dir);
  }
  return dir;
}

const dec = new TextDecoder("utf-8", { fatal: true });
function files(dir) {
  const out = {};
  const walk = (d) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      const rel = relative(dir, p);
      if (SKIP.test(rel) || rel === "build" || rel === "dist") continue;
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.size < 8 << 20) {
        try {
          out[rel] = dec.decode(readFileSync(p));
        } catch {
          // binary: no case reads it
        }
      }
    }
  };
  walk(dir);
  return out;
}

const dirs = { tools: prepare("tools", "tools"), vr: prepare("vr", "vite-react") };
const seed = {};
for (const [name, dir] of Object.entries(dirs)) {
  const f = { ...files(dir), ...EXTRA[name] };
  for (const [rel, text] of Object.entries(f)) seed["/" + name + "/" + rel] = text;
}
console.log("seed:", Object.keys(seed).length, "files,", Math.round(Object.values(seed).reduce((t, s) => t + s.length, 0) / 1e6), "MB");

// Native: each case on a fresh copy (prettier --write and tsc's build change the tree).
const norm = (s, cwd) => s.split(cwd).join("<cwd>").replace(/\d+(\.\d+)?\s?m?s\b/g, "<t>");
const native = {};
for (const [id, fx, argv, artifact] of CASES) {
  const dir = join(work, "native-" + id);
  cpSync(dirs[fx], dir, { recursive: true });
  for (const [rel, text] of Object.entries(EXTRA[fx])) writeFileSync(join(dir, rel), text);
  const t0 = performance.now();
  const r = spawnSync(process.execPath, argv, { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH, HOME: "/root" } });
  const ms = Math.round(performance.now() - t0);
  const art = artifact ? spawnSync(process.execPath, ["-e", HASH, artifact], { cwd: dir, encoding: "utf8" }).stdout : undefined;
  native[id] = { code: r.status, out: norm(r.stdout + r.stderr, dir), artifacts: art, ms };
  spawnSync("rm", ["-rf", dir]);
}

const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json" };
const roots = { "/sdk/": join(repo, "packages/sdk/dist/"), "/host-exec/": join(repo, "packages/host-exec/") };
const page = `<!doctype html><meta charset="utf-8"><script type="module">
import { Pod, initRing } from "/sdk/index.js";
import { createMemoryBackend } from "/sdk/testing/index.js";
const { cases, seed, hash } = await (await fetch("/cases.json")).json();
const CAP = 1 << 20, REP = 256 + CAP, GEN = 2 * (256 + CAP);
window.results = null;
try {
  const results = {};
  for (const [id, fx, argv, artifact] of cases) {
    // Each case on a fresh server: the same tree as the native copy.
    const fsw = new Worker("/host-exec/test/p9-mem.js", { type: "module" });
    const reply = (type) => new Promise((res, rej) => { const h = ({ data }) => { if (data.type !== type && data.type !== "error") return; fsw.removeEventListener("message", h); data.type === "error" ? rej(new Error(data.message)) : res(data); }; fsw.addEventListener("message", h); });
    const files = {};
    for (const [p, t] of Object.entries(seed)) if (p.startsWith("/" + fx + "/")) files[p] = t;
    const s = reply("seeded"); fsw.postMessage({ type: "seed", files, dirs: [] }); await s;
    let chain = Promise.resolve();
    const hostSessions = { workspace: "/workspace", open: (client) => { const p = chain.then(async () => { const memory = new SharedArrayBuffer(GEN + 64); initRing(memory, 0, CAP); initRing(memory, REP, CAP); const d = reply("attached"); fsw.postMessage({ type: "attach", memory, req: 0, rep: REP, gen: GEN }); await d; return { client, memory, req: 0, rep: REP, gen: GEN, close() {} }; }); chain = p.then(() => {}, () => {}); return p; } };
    const mem = createMemoryBackend();
    const pod = await Pod.boot({ backend: { fs: mem.fs, spawn: (r) => mem.spawn(r), dispose: () => mem.dispose(), hostSessions }, hostExec: { node: true, workerUrl: "/host-exec/dist/worker.js" } });
    const cwd = "/workspace/" + fx;
    const t0 = performance.now();
    const p = pod.spawn("node", argv, { cwd, stdin: "" });
    const [o, e, st] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exit]);
    const ms = Math.round(performance.now() - t0);
    const art = artifact ? (await pod.exec("node", ["-e", hash, artifact], { cwd })).stdout : undefined;
    results[id] = { code: st.code, signal: st.signal, out: o + e, artifacts: art, ms, runner: p.runner };
    await pod.dispose();
    fsw.terminate();
  }
  window.results = results;
} catch (e) { window.results = { error: String(e?.stack ?? e) }; }
</script>`;
const casesJson = JSON.stringify({ cases: CASES, seed, hash: HASH });
const server = createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
  const h = { "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp", "cache-control": "no-store" };
  if (path === "/") return res.writeHead(200, { ...h, "content-type": "text/html" }).end(page);
  if (path === "/cases.json") return res.writeHead(200, { ...h, "content-type": "application/json" }).end(casesJson);
  const root = Object.keys(roots).find((r) => path.startsWith(r));
  const file = root && normalize(join(roots[root], path.slice(root.length)));
  if (!file || !file.startsWith(roots[root]) || !existsSync(file) || !statSync(file).isFile()) return res.writeHead(404).end();
  res.writeHead(200, { ...h, "content-type": types[extname(file)] ?? "application/octet-stream" }).end(readFileSync(file));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const pw = await import("@playwright/test");
let failed = 0;
for (const name of (process.env.BROWSERS ?? "chromium,webkit").split(",")) {
  const browser = await pw[name].launch();
  try {
    const pg = await browser.newPage();
    pg.on("pageerror", (e) => console.log(`[${name}] page error: ${e.message}`));
    pg.on("crash", () => console.log(`[${name}] page crashed`));
    await pg.goto(`http://localhost:${server.address().port}/`);
    await pg.waitForFunction(() => window.results != null, null, { timeout: 15 * 60_000 });
    const results = await pg.evaluate(() => window.results);
    if (!results || results.error) {
      console.log(`FAIL ${name}: ${results?.error ?? "no results (the page went away)"}`);
      failed++;
      continue;
    }
    console.log(`| ${name} | result | exit native / host | time native / host | difference |\n|---|---|---|---|---|`);
    for (const [id, fx] of CASES) {
      const a = native[id];
      const b = results[id];
      const diffs = [];
      if (b.runner !== "host") diffs.push("ran in the " + b.runner);
      if (a.code !== b.code) diffs.push(`exit ${a.code} vs ${b.code}`);
      if (a.out !== norm(b.out, "/workspace/" + fx)) diffs.push("output");
      if ((a.artifacts ?? "") !== (b.artifacts ?? "")) diffs.push("artifacts");
      if (diffs.length) failed++;
      console.log(`| ${id} | ${diffs.length ? "**differs**" : "same"} | ${a.code} / ${b.code} | ${a.ms} / ${b.ms} ms | ${diffs.join(", ")} |`);
      if (diffs.includes("output")) console.log("native:\n" + a.out.slice(0, 1500) + "\nhost:\n" + norm(b.out, "/workspace/" + fx).slice(0, 1500));
    }
  } finally {
    await browser.close();
  }
}
server.close();
process.exit(failed ? 1 : 0);
