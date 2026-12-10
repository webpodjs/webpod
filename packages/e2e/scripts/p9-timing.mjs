#!/usr/bin/env node
// The guest's 9P round trips: a pod
// of each of two staged releases (upgrade-check's stage.sh layout), base with its boot snapshot, runs the same
// commands on /workspace in a fresh browser profile; their times side by side, a line per browser.
// node scripts/p9-timing.mjs --old <staged dir> --new <staged dir> [--browsers chromium,firefox,webkit]
//        [--rounds 1] [--max-ratio 1.05] [--out <json>]
// Exits 1 when, in a browser, the new release's metadata steps (touch, find, ls -l and rm -rf of 1000 files) take
// more than --max-ratio of the old one's (both releases' medians over the rounds). PORT (4179) serves both.
// The bound is a regression check: the steps may not get slower than 1.05 of the old release's. It was 0.85 for the
// release that sped them up, which every later one then failed by staying as fast (0.5.0-rc.1 against 0.4.4, one
// round: 0.91, 1.03 and 1.09 in Chromium, Firefox and WebKit). A single round varies by several percent, WebKit's
// most: 5 rounds by turns of rc.2 against 0.4.4 gave 1.01 (Firefox) and 0.99 (WebKit), so give it 3 or more.
import { chromium, firefox, webkit } from "@playwright/test";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createStaticHandler } from "../lib/static.mjs";

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf("--" + name); return i < 0 ? dflt : args[i + 1]; };
const REL = { old: opt("old"), new: opt("new") };
if (!REL.old || !REL.new) { console.error("usage: node p9-timing.mjs --old <staged dir> --new <staged dir> [--browsers ...] [--rounds N] [--max-ratio R] [--out <json>]"); process.exit(2); }
for (const k of Object.keys(REL)) REL[k] = resolve(REL[k]);
const BROWSERS = opt("browsers", "chromium,firefox,webkit").split(",");
const ROUNDS = Number(opt("rounds", "1"));
const MAX_RATIO = Number(opt("max-ratio", "1.05"));
const PORT = Number(process.env.PORT ?? 4179);

// (setup first: what the pod does right after its boot is not timed)
const STEPS = [
  { label: "setup", cmd: "mkdir -p /workspace/p9 && head -c 65536 /dev/zero > /workspace/p9.bin && echo ok" },
  { label: "touch 1000", cmd: "cd /workspace/p9 && seq 0 999 | xargs touch && ls | wc -l", meta: true },
  { label: "find x5", cmd: "for i in 1 2 3 4 5; do find /workspace/p9 > /dev/null; done; echo ok", meta: true },
  { label: "ls -l", cmd: "ls -l /workspace/p9 | wc -l", meta: true },
  { label: "rm -rf", cmd: "rm -rf /workspace/p9 && echo ok", meta: true },
  { label: "dd bs=1 x20000", cmd: "dd if=/workspace/p9.bin of=/dev/null bs=1 count=20000 2>&1 | tail -1" },
];

const here = fileURLToPath(new URL(".", import.meta.url));
const prefixes = {};
for (const [r, d] of Object.entries(REL)) for (const p of ["sdk", "engine", "fs-worker", "net-worker", "host-exec", "images"]) prefixes[`/${r}/${p}`] = join(d, p);
const server = createServer(createStaticHandler({ roots: [join(here, "upgrade-check/fixtures")], sdkDist: join(REL.new, "sdk"), prefixes }));
await new Promise((r) => server.listen(PORT, "127.0.0.1", r));
const types = { chromium, firefox, webkit };
const median = (v) => { const s = [...v].sort((a, b) => a - b); return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };

async function run(name, rel, round) {
  const dir = mkdtempSync(join(tmpdir(), `p9-${name}-`));
  const ctx = await types[name].launchPersistentContext(dir, { headless: true, ignoreHTTPSErrors: true });
  const r = { browser: name, rel, round, steps: {} };
  try {
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    const t0 = Date.now();
    // (with the net Worker: base's boot snapshot has the network device, a pod without it boots cold)
    await page.goto(`http://127.0.0.1:${PORT}/upgrade.html?rel=${rel}&pod=p9-${rel}&boot=1&net=1`);
    const ready = await page.evaluate(() => window.__ready);
    if (ready.error) throw new Error(ready.error + "\n" + (ready.log ?? "").slice(-1500));
    r.bootMs = Date.now() - t0;
    r.bootedFrom = ready.bootedFrom;
    for (const s of STEPS) {
      const t = Date.now();
      const out = await page.evaluate((c) => window.__sh(c + "; echo exit=$?"), s.cmd);
      r.steps[s.label] = Date.now() - t;
      if (!/exit=0\s*$/.test(out)) throw new Error(`${s.label}: ${out.slice(-300)}`);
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
let bad = 0;
for (const name of BROWSERS) {
  const runs = { old: [], new: [] };
  for (let i = 0; i < ROUNDS; i++) {
    // (the two releases by turns, the first one alternating)
    for (const rel of i % 2 ? ["new", "old"] : ["old", "new"]) {
      const r = await run(name, rel, i);
      all.push(r);
      runs[rel].push(r);
      console.log(`  ${name} ${rel} ${i}: ${r.error ? "error: " + r.error.split("\n")[0] : `boot ${r.bootMs} ms (${r.bootedFrom}), ` + STEPS.filter((s) => s.label !== "setup").map((s) => `${s.label} ${(r.steps[s.label] / 1000).toFixed(1)} s`).join(", ")}`);
    }
  }
  const ok = (rel) => runs[rel].filter((r) => !r.error);
  if (!ok("old").length || !ok("new").length) { bad++; console.log(`${name}: FAIL, a release's runs all failed`); continue; }
  const meta = (r) => STEPS.filter((s) => s.meta).reduce((a, s) => a + r.steps[s.label], 0);
  const m = { old: median(ok("old").map(meta)), new: median(ok("new").map(meta)) };
  const dd = { old: median(ok("old").map((r) => r.steps["dd bs=1 x20000"])), new: median(ok("new").map((r) => r.steps["dd bs=1 x20000"])) };
  const ratio = m.new / m.old;
  const pass = ratio <= MAX_RATIO && ok("old").length === ROUNDS && ok("new").length === ROUNDS;
  if (!pass) bad++;
  console.log(`${name}: ${pass ? "ok" : "FAIL"}, metadata steps ${(m.new / 1000).toFixed(1)} s against ${(m.old / 1000).toFixed(1)} (${ratio.toFixed(2)}, at most ${MAX_RATIO}), dd bs=1 ${(dd.new / 1000).toFixed(1)} s against ${(dd.old / 1000).toFixed(1)}`);
}
server.close();
if (opt("out")) writeFileSync(opt("out"), JSON.stringify(all, null, 1));
process.exit(bad ? 1 : 0);
