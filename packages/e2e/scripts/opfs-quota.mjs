#!/usr/bin/env node
// OPFS quota probe: fixtures/opfs-quota in each browser's persistent profile (Playwright's ephemeral WebKit has
// no OPFS), top-level and in a frame of another site: what estimate() charges for OPFS files by size and by how they
// were written, and what removing them gives back. The same page runs anywhere it is served (Safari, the iOS
// Simulators: open /opfs-quota/index.html and /opfs-quota/index.html?frame on a static server of packages/e2e/fixtures).
//   node scripts/opfs-quota.mjs [--browsers chromium,firefox,webkit] [--out <file.json>]
import { chromium, firefox, webkit } from "@playwright/test";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createStaticHandler } from "../lib/static.mjs";

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf("--" + name); return i < 0 ? dflt : args[i + 1]; };
const browsers = opt("browsers", "chromium,firefox,webkit").split(",");
const PORT = Number(process.env.PORT ?? 4181);
const fixtures = fileURLToPath(new URL("../fixtures", import.meta.url));
const handler = createStaticHandler({ roots: [fixtures], sdkDist: fixtures, prefixes: {} });
const server = createServer(handler);
await new Promise((r) => server.listen(PORT, "127.0.0.1", r));
const types = { chromium, firefox, webkit };
const results = {};
const mb = (n) => (n / 1048576).toFixed(2);
// the page's result, or { error } after ms
const answer = (page, ms) => Promise.race([page.evaluate(() => window.__opfsQuota), new Promise((r) => setTimeout(() => r({ error: `no answer in ${ms / 1000} s` }), ms))]);
for (const name of browsers) {
  for (const where of ["top", "frame"]) {
    const dir = mkdtempSync(join(tmpdir(), "opfs-quota-"));
    const ctx = await types[name].launchPersistentContext(dir, { headless: true });
    try {
      const page = ctx.pages()[0] ?? (await ctx.newPage());
      // the top page on 127.0.0.1, its frame on localhost: another site
      await page.goto(`http://127.0.0.1:${PORT}/opfs-quota/index.html${where === "frame" ? "?frame&e2e" : ""}`, { waitUntil: "domcontentloaded" });
      const r = await answer(page, 240000);
      // what the origin's usage is 10 s on in a new page, and in the browser started again (the same profile)
      const usageQs = where === "frame" ? "?usage-frame&e2e" : "?usage";
      // (a page of its own: Firefox did not leave the probe's page for another URL)
      const again = await ctx.newPage();
      await page.close();
      await new Promise((res) => setTimeout(res, 10000));
      await again.goto(`http://127.0.0.1:${PORT}/opfs-quota/index.html${usageQs}`, { waitUntil: "domcontentloaded" });
      r.reloaded = await answer(again, 30000);
      await ctx.close();
      const ctx2 = await types[name].launchPersistentContext(dir, { headless: true });
      const page2 = ctx2.pages()[0] ?? (await ctx2.newPage());
      await page2.goto(`http://127.0.0.1:${PORT}/opfs-quota/index.html${usageQs}`, { waitUntil: "domcontentloaded" });
      r.restarted = await answer(page2, 30000);
      await ctx2.close();
      results[name + " " + where] = r;
      console.log(`== ${name} ${where}: ${r.error ?? "quota " + mb(r.quota) + " MiB"}`);
      console.log(`  usage after the probe ${mb(r.usage ?? 0)} MiB, 10 s on in a new page ${mb(r.reloaded?.usage ?? 0)} MiB, the browser started again ${mb(r.restarted?.usage ?? 0)} MiB`);
      for (const c of r.cases ?? []) if (c.error) console.log(`  ${c.name.padEnd(32)} ${c.error}`); else console.log(`  ${c.name.padEnd(32)} n=${String(c.n).padStart(2)}  bytes ${mb(c.bytes).padStart(6)} MiB  charged ${mb(c.charged).padStart(7)} MiB  per file ${(c.perFile / 1024).toFixed(1).padStart(7)} KiB  given back ${mb(c.givenBack).padStart(7)} MiB`);
    } finally {
      await ctx.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
server.close();
const out = opt("out");
if (out) writeFileSync(out, JSON.stringify(results, null, 1));
