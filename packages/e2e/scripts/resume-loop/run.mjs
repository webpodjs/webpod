#!/usr/bin/env node
// Resume loop: one pod booted from its image's boot snapshot again and again (a pre-root snapshot resumes on every
// boot), in a browser's persistent profile: each boot's time, how it booted, and whether its engine had to be started
// again. Firefox with its Remote Agent attached (moz-firefox, WebDriver BiDi) leaves up to one engine start in two stuck,
// a Worker's new Worker() blocking (the SDK then starts a fresh engine); without automation, and in Playwright's own
// Firefox (Juggler), it does not. README.md says how to stage a release (the upgrade check's stage.sh).
//   node run.mjs --rel <staged dir> [--boots 10] [--browsers chromium,moz-firefox] [--firefox <firefox binary>]
//                [--image base] [--strict] [--out <file.json>]
import { chromium, firefox, webkit } from "@playwright/test";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createStaticHandler } from "../../lib/static.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf("--" + name); return i < 0 ? dflt : args[i + 1]; };
const REL = opt("rel");
if (!REL) { console.error("usage: node run.mjs --rel <staged dir> [--boots 10] [--browsers chromium,moz-firefox] [--firefox <binary>] [--image base] [--strict] [--out <file.json>]"); process.exit(2); }
const BOOTS = Number(opt("boots", 10));
const BROWSERS = opt("browsers", "chromium,moz-firefox").split(",");
const FIREFOX = opt("firefox", process.env.FIREFOX_BIN);
const IMAGE = opt("image", "base");
const STRICT = args.includes("--strict");
const PORT = Number(process.env.PORT ?? 4174);
// A boot slower than this counts as stuck (a cold boot after a stuck engine takes a minute more).
const SLOW_MS = Number(opt("slow-ms", 30000));
// After a first (or cold) boot, how long the pod stays up once its snapshot's RAM is in: the FS Worker stores it when
// the pod is quiet.
const QUIET_MS = Number(opt("quiet-ms", 20000));
if (!existsSync(join(resolve(REL), `images/${IMAGE}/boot/boot.json`))) { console.error(`no boot snapshot in ${REL}/images/${IMAGE}/boot/`); process.exit(2); }
if (BROWSERS.includes("moz-firefox") && !FIREFOX) { console.error("moz-firefox needs --firefox <stock Firefox binary> (or FIREFOX_BIN)"); process.exit(2); }

// The upgrade check's page, the staged release as its "new" one.
const prefixes = Object.fromEntries(["sdk", "engine", "fs-worker", "net-worker", "host-exec", "images"].map((p) => [`/new/${p}`, join(resolve(REL), p)]));
const handler = createStaticHandler({ roots: [join(here, "../upgrade-check/fixtures")], sdkDist: join(resolve(REL), "sdk"), prefixes });
const server = createServer(handler);
await new Promise((res, rej) => server.once("error", rej).listen(PORT, "127.0.0.1", res));

const launch = (b, dir) =>
  b === "moz-firefox"
    ? firefox.launchPersistentContext(dir, { channel: "moz-firefox", executablePath: FIREFOX, headless: true })
    : { chromium, firefox, webkit }[b].launchPersistentContext(dir, { headless: true });
const results = {};
for (const b of BROWSERS) {
  const dir = mkdtempSync(join(tmpdir(), `resume-loop-${b}-`));
  const ctx = await launch(b, dir);
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  const boots = (results[b] = []);
  for (let i = 1; i <= BOOTS; i++) {
    const t0 = Date.now();
    await page.goto(`http://localhost:${PORT}/upgrade.html?rel=new&pod=loop&image=${IMAGE}&boot=1&net=1`);
    const ready = await page.evaluate(() => window.__ready);
    const ms = Date.now() - t0;
    const log = await page.evaluate(() => window.__log()).catch(() => "");
    const restarts = log.split("\n").filter((l) => /starting a fresh one/.test(l)).map((l) => l.replace(/^\[engine \w+\] /, ""));
    const fallback = log.split("\n").find((l) => /boot snapshot not resumed/.test(l))?.replace(/^\[engine \w+\] /, "") ?? null;
    // Before the pod goes: its snapshot complete in the store, for the next boot to resume (a first boot stores the RAM
    // once all of it is in and the pod is quiet; a cold one fetches the snapshot in the background).
    if (i < BOOTS && !ready.error) {
      const want = ready.bootedFrom === "cold" ? /fetched for the next boot|not fetched for the next boot/ : /boot: ram loaded|boot: ram restored$/m;
      for (let t = 0; t < 120 && !want.test(await page.evaluate(() => window.__log()).catch(() => "")); t++) await page.waitForTimeout(1000);
      if (i === 1 || ready.bootedFrom === "cold") await page.waitForTimeout(QUIET_MS);
    }
    await page.evaluate(() => window.__pod?.dispose()).catch(() => {});
    boots.push({ boot: i, ms, bootedFrom: ready.bootedFrom ?? null, error: ready.error ?? null, restarts, fallback });
    console.log(`${b} boot ${i}: ${ready.error ? "error " + ready.error : ready.bootedFrom} in ${(ms / 1000).toFixed(1)} s${restarts.length ? ", engine started again: " + restarts.join("; ") : ""}${fallback ? ", " + fallback : ""}`);
  }
  await ctx.close();
  rmSync(dir, { recursive: true, force: true });
}
server.close();

const out = opt("out");
if (out) writeFileSync(resolve(out), JSON.stringify(results, null, 1));
let failed = 0;
console.log("");
for (const b of BROWSERS) {
  const r = results[b];
  const sorted = r.map((x) => x.ms).sort((x, y) => x - y);
  const bad = r.filter((x) => x.error || x.bootedFrom !== "snapshot" || x.fallback || x.ms > SLOW_MS || (STRICT && x.restarts.length));
  failed += bad.length;
  console.log(`${b}: ${r.length} boots, ${r.filter((x) => x.bootedFrom === "snapshot").length} resumed, ${r.filter((x) => x.restarts.length).length} with the engine started again, ${r.filter((x) => x.fallback).length} cold after all; median ${(sorted[Math.floor(sorted.length / 2)] / 1000).toFixed(1)} s, max ${(sorted.at(-1) / 1000).toFixed(1)} s${bad.length ? ` — ${bad.length} failed` : ""}`);
}
process.exit(failed ? 1 : 0);
