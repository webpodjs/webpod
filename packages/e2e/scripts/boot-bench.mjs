#!/usr/bin/env node
// A pod's boot against its store's files, in a browser with a profile of its own (each step a new browser: a page
// load's first OPFS access): a store of N generated files written with packs off, its boot timed with packs off, then
// with packs on (its small files moved into packs in the background: WebKit a page's share at a time), until they are.
//   node scripts/boot-bench.mjs [webkit|chromium|firefox] [files]   (the e2e server running: node server.mjs)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as pw from "playwright";
import { BASE } from "../tests/env.ts";

const browserName = process.argv[2] ?? "webkit", files = Number(process.argv[3] ?? 8000);
const profile = mkdtempSync(join(tmpdir(), "boot-bench-"));
const pod = "boot-bench-" + Date.now();
async function step(query) {
  const ctx = await pw[browserName].launchPersistentContext(profile, {});
  try {
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    await page.goto(BASE + "/boot-bench/index.html?pod=" + pod + "&" + query);
    const r = await page.evaluate(() => window.__bootBench);
    if (r.error) throw new Error(r.error + "\n" + (r.logs ?? []).join("\n"));
    return r;
  } finally {
    await ctx.close();
  }
}
try {
  const line = (what, r) => console.log(what + ": boot " + r.bootMs + " ms, first readdir " + r.firstReaddirMs + " ms, " + r.usageMiB + " MiB used" + (r.gen ? ", gen " + r.gen.ms + " ms " + r.gen.out : "") + (r.migrated ? ", moved " + r.migrated.files + " in " + r.migrated.ms + " ms " + JSON.stringify(r.migrated.log) : "") + "\n  " + r.init);
  line("written, packs off", await step("packs=0&gen=" + files));
  for (let i = 0; i < 2; i++) line("packs off", await step("packs=0"));
  for (let i = 0; i < 6; i++) {
    const r = await step("packs=1&migrate=1");
    line("packs on, page " + (i + 1), r);
    if (!r.migrated.log.some((l) => /in this page/.test(l)) && !r.migrated.files) break;
  }
  for (let i = 0; i < 2; i++) line("packs on, moved", await step("packs=1"));
} finally {
  rmSync(profile, { recursive: true, force: true });
}
