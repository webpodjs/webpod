#!/usr/bin/env node
// The engine's 9P waits and the rest of the guest: pods of staged
// releases (as p9-spin.mjs), booted cold: the CPU of the browser's processes while the pod is idle for 20 s, then a
// pod.fetch of 32 MiB from a node server in the guest, 5 times alone and 5 times while the guest makes and removes 2200
// files on /workspace.
// node scripts/p9-net.mjs --rel name=<staged dir> [--rel...] [--browsers chromium,firefox,webkit] [--rounds 1]
//        [--out <json>]
// PORT (4181) serves them.
import { chromium, firefox, webkit } from "@playwright/test";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createStaticHandler } from "../lib/static.mjs";

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf("--" + name); return i < 0 ? dflt : args[i + 1]; };
const REL = {};
args.forEach((a, i) => { if (a === "--rel") { const [k, v] = args[i + 1].split("="); REL[k] = resolve(v); } });
const BROWSERS = opt("browsers", "chromium,firefox,webkit").split(",");
const ROUNDS = Number(opt("rounds", "1"));
const PORT = Number(process.env.PORT ?? 4181);
const SERVER = "setsid sh -c \"node -e \\\"const b = Buffer.alloc(32 << 20, 97); require('http').createServer((q, s) => s.end(b)).listen(8099)\\\" > /tmp/srv.log 2>&1\" < /dev/null > /dev/null 2>&1 & for i in $(seq 1 90); do netstat -ltn 2>/dev/null | grep -q ':8099 ' && break; sleep 1; done; echo ok";
const TREE = "mkdir -p /workspace/nm && cd /workspace/nm && awk 'BEGIN{for(d=1;d<=100;d++) print \"d\" d}' | xargs mkdir && x=$(head -c 6000 /dev/zero | tr '\\0' a) && awk 'BEGIN{for(d=1;d<=100;d++) for(f=1;f<=22;f++) print \"d\" d \"/f\" f}' | while read p; do printf '%s' \"$x\" > $p; done; rm -rf /workspace/nm; echo done > /tmp/tree.done";
const prefixes = {};
for (const [r, d] of Object.entries(REL)) for (const p of ["sdk", "engine", "fs-worker", "net-worker", "host-exec", "images"]) prefixes["/" + r + "/" + p] = join(d, p);
const here = fileURLToPath(new URL(".", import.meta.url));
const server = createServer(createStaticHandler({ roots: [join(here, "upgrade-check/fixtures")], sdkDist: join(Object.values(REL)[0], "sdk"), prefixes }));
await new Promise((r) => server.listen(PORT, "127.0.0.1", r));
const types = { chromium, firefox, webkit };
// CPU seconds of the browser's processes (utime + stime of every process whose command line has the profile dir)
const cpuOf = (dir) => { let t = 0; for (const pid of execSync("pgrep -f " + JSON.stringify(dir) + " || true").toString().split("\n").filter(Boolean)) { try { const f = readFileSync("/proc/" + pid + "/stat", "utf8").split(") ")[1].split(" "); t += (Number(f[11]) + Number(f[12])) / 100; } catch {} } return t; };

async function run(name, rel, round) {
  const dir = mkdtempSync(join(tmpdir(), "p9net-" + name + "-"));
  const ctx = await types[name].launchPersistentContext(dir, { headless: true, ignoreHTTPSErrors: true });
  const r = { browser: name, rel, round };
  try {
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    await page.goto("http://127.0.0.1:" + PORT + "/upgrade.html?rel=" + rel + "&pod=p9net-" + rel + "&net=1");
    const ready = await page.evaluate(() => window.__ready);
    if (ready.error) throw new Error(ready.error + "\n" + (ready.log ?? "").slice(-1500));
    // idle: 20 s with nothing to do (the CPU of all the browser's processes; Linux counts children by command line)
    await page.waitForTimeout(3000);
    const c0 = cpuOf(dir);
    await page.waitForTimeout(20000);
    r.idleCpuPct = Math.round(((cpuOf(dir) - c0) / 20) * 1000) / 10;
    await page.evaluate((c) => window.__sh(c), SERVER);
    const fetchMs = () => page.evaluate(async () => { const t = performance.now(); const res = await window.__pod.fetch("http://localhost:8099/"); const n = (await res.arrayBuffer()).byteLength; return [performance.now() - t, n]; });
    const alone = [];
    for (let i = 0; i < 5; i++) alone.push((await fetchMs())[0]);
    r.aloneMs = alone.map(Math.round);
    // the same while the guest's 9P is busy
    page.evaluate((c) => window.__sh(c), TREE).catch(() => {});
    await page.waitForTimeout(1500);
    const busy = [];
    for (let i = 0; i < 5; i++) busy.push((await fetchMs())[0]);
    r.busyMs = busy.map(Math.round);
    for (let i = 0; i < 300 && !(await page.evaluate(() => window.__sh("cat /tmp/tree.done 2>/dev/null")).then((o) => o.includes("done"))); i++) await page.waitForTimeout(1000);
    await page.evaluate(() => window.__pod.dispose());
  } catch (e) {
    r.error = String(e?.message ?? e).slice(0, 2000);
  } finally {
    await ctx.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
  return r;
}

const all = [];
for (const name of BROWSERS) {
  for (let i = 0; i < ROUNDS; i++) {
    const rels = Object.keys(REL);
    for (const rel of i % 2 ? [...rels].reverse() : rels) {
      const r = await run(name, rel, i);
      all.push(r);
      console.log("  " + name + " " + rel + " " + i + ": " + (r.error ? "error: " + r.error.split("\n")[0] : "idle CPU " + r.idleCpuPct + " %, fetch 32 MiB alone " + r.aloneMs.join("/") + " ms, with 9P busy " + r.busyMs.join("/") + " ms"));
      if (opt("out")) writeFileSync(opt("out"), JSON.stringify(all, null, 1));
    }
  }
}
server.close();
