#!/usr/bin/env node
// The engine's 9P waits: pods of staged releases (upgrade-check's stage.sh layout: sdk, engine, fs-worker,
// net-worker, images/base), each booted cold in a fresh browser profile, run the same commands on /workspace (p9-timing's,
// and a tree of --dirs directories of 22 files, 9 of them 6 KB, made, listed and removed); their times, a line per
// browser and release, and per step the waits the engine logged (its 9p device's spin-stats: an SDK that passes
// spinStats on the workspace's device, a log line per 9P type every 5 s; none: no waits counted).
// node scripts/p9-spin.mjs --rel name=<staged dir> [--rel...] [--browsers chromium,firefox,webkit] [--rounds 1]
//        [--dirs 200] [--out <json>]
// The releases by turns, the first alternating. PORT (4180) serves them.
import { chromium, firefox, webkit } from "@playwright/test";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createStaticHandler } from "../lib/static.mjs";

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf("--" + name); return i < 0 ? dflt : args[i + 1]; };
const REL = {};
args.forEach((a, i) => { if (a === "--rel") { const [k, v] = args[i + 1].split("="); REL[k] = resolve(v); } });
const BROWSERS = opt("browsers", "chromium,firefox,webkit").split(",");
const ROUNDS = Number(opt("rounds", "1"));
const DIRS = Number(opt("dirs", "200"));
const PORT = Number(process.env.PORT ?? 4180);
const REPORT = "; sleep 5.3; stat /workspace > /dev/null";
const tree = (dirs) => "mkdir -p /workspace/nm && cd /workspace/nm && awk 'BEGIN{for(d=1;d<=" + dirs + ";d++) print \"d\" d}' | xargs mkdir && x=$(head -c 6000 /dev/zero | tr '\\0' a) && awk 'BEGIN{for(d=1;d<=" + dirs + ";d++) for(f=1;f<=22;f++) print \"d\" d \"/f\" f}' | while read p; do case $p in *f1?|*f2?) : > $p;; *) printf '%s' \"$x\" > $p;; esac; done && echo ok";
const STEPS = [
  { label: "setup", cmd: "mkdir -p /workspace/p9 && head -c 65536 /dev/zero > /workspace/p9.bin && echo ok" },
  { label: "touch 1000", cmd: "cd /workspace/p9 && seq 0 999 | xargs touch && ls | wc -l" },
  { label: "find x5", cmd: "for i in 1 2 3 4 5; do find /workspace/p9 > /dev/null; done; echo ok" },
  { label: "ls -l", cmd: "ls -l /workspace/p9 | wc -l" },
  { label: "rm -rf 1000", cmd: "rm -rf /workspace/p9 && echo ok" },
  { label: "tree create", cmd: tree(DIRS) },
  { label: "tree find", cmd: "find /workspace/nm | wc -l" },
  { label: "tree rm -rf", cmd: "rm -rf /workspace/nm && echo ok" },
  { label: "dd bs=1 x20000", cmd: "dd if=/workspace/p9.bin of=/dev/null bs=1 count=20000 2>&1 | tail -1" },
];
const prefixes = {};
for (const [r, d] of Object.entries(REL)) for (const p of ["sdk", "engine", "fs-worker", "net-worker", "host-exec", "images"]) prefixes["/" + r + "/" + p] = join(d, p);
const here = fileURLToPath(new URL(".", import.meta.url));
const server = createServer(createStaticHandler({ roots: [join(here, "upgrade-check/fixtures")], sdkDist: join(Object.values(REL)[0], "sdk"), prefixes }));
await new Promise((r) => server.listen(PORT, "127.0.0.1", r));
const types = { chromium, firefox, webkit };
const spinLines = (log) => log.split("\n").filter((l) => l.includes("webpod 9p spin"));
// The waits of a step: the difference of the reports' totals (cumulative, by type) after it and after the one before.
const RE = /type (\d+) estimate (\d+) us hits (\d+) \(([\d.]+) ms\) misses (\d+) \(([\d.]+) ms spun, ([\d.]+) ms more to the reply; .*\) skips (\d+)/;
const totals = (lines) => { const m = {}; for (const l of lines) { const x = RE.exec(l); if (x) m[x[1]] = { hits: +x[3], hitMs: +x[4], misses: +x[5], missMs: +x[6], skips: +x[8] }; } return m; };
const waits = (lines, before) => {
  const now = totals(lines), d = { hits: 0, hitMs: 0, misses: 0, missMs: 0, skips: 0 };
  for (const [t, x] of Object.entries(now)) for (const k of Object.keys(d)) d[k] += x[k] - (before[t]?.[k] ?? 0);
  return [d, now];
};

async function run(name, rel, round) {
  const dir = mkdtempSync(join(tmpdir(), "p9m-" + name + "-"));
  const ctx = await types[name].launchPersistentContext(dir, { headless: true, ignoreHTTPSErrors: true });
  const r = { browser: name, rel, round, steps: {}, spin: {}, waits: {} };
  try {
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    const t0 = Date.now();
    await page.goto("http://127.0.0.1:" + PORT + "/upgrade.html?rel=" + rel + "&pod=p9m-" + rel + "&net=1");
    const ready = await page.evaluate(() => window.__ready);
    if (ready.error) throw new Error(ready.error + "\n" + (ready.log ?? "").slice(-1500));
    r.bootMs = Date.now() - t0;
    r.bootedFrom = ready.bootedFrom;
    let before = {};
    for (const s of STEPS) {
      const t = Date.now();
      const out = await page.evaluate((c) => window.__sh(c + "; echo exit=$?"), s.cmd);
      r.steps[s.label] = Date.now() - t;
      if (!/exit=0\s*$/.test(out)) throw new Error(s.label + ": " + out.slice(-300));
      await page.evaluate((c) => window.__sh(c), REPORT.slice(2));
      r.spin[s.label] = spinLines(await page.evaluate(() => window.__log()));
      [r.waits[s.label], before] = waits(r.spin[s.label], before);
    }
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
      console.log("  " + name + " " + rel + " " + i + ": " + (r.error ? "error: " + r.error.split("\n")[0] : "boot " + r.bootMs + " ms (" + r.bootedFrom + "), " + STEPS.filter((s) => s.label !== "setup").map((s) => s.label + " " + (r.steps[s.label] / 1000).toFixed(1) + " s").join(", ")));
      for (const s of STEPS) { const w = r.waits[s.label]; if (w && (w.hits || w.misses || w.skips)) console.log("      " + s.label + ": waits " + w.hits + " got their reply (" + Math.round(w.hitMs) + " ms), " + w.misses + " missed (" + Math.round(w.missMs) + " ms), " + w.skips + " not made"); }
      if (opt("out")) writeFileSync(opt("out"), JSON.stringify(all, null, 1));
    }
  }
}
server.close();
