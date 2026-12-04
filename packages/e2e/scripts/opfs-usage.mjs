#!/usr/bin/env node
// OPFS usage of a pod's npm install: a pod of a staged release (upgrade-check's stage.sh) in each browser's
// persistent profile, host processes on, runs a command (default: npm install nuxt in /workspace/app) or steps, and says
// what estimate() charges before, after each, once the pod is disposed, after a reload and in the browser started
// again; the FS Worker's workspace stats (objects written with createWritable or a sync access handle) and what OPFS
// holds, by directory and by file size.
//   node scripts/opfs-usage.mjs --stage <staged release> [--image node-fast] [--browsers webkit] [--cmd <sh>]
//        [--steps <json file>] [--out <json>]
// --steps: [{ "label", "cmd", "offline"? }], one after the other in /workspace; "offline": registry.npmjs.org refused
// meanwhile (the browser's requests to it aborted).
import { chromium, firefox, webkit } from "@playwright/test";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createStaticHandler } from "../lib/static.mjs";

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf("--" + name); return i < 0 ? dflt : args[i + 1]; };
const stage = resolve(opt("stage", ""));
const image = opt("image", "node-fast");
const browsers = opt("browsers", "webkit").split(",");
const cmd = opt("cmd", "mkdir -p /workspace/app && cd /workspace/app && npm init -y > /dev/null && npm install --no-audit --no-fund nuxt 2>&1 | tail -3");
const steps = opt("steps") ? JSON.parse(readFileSync(opt("steps"), "utf8")) : [{ label: "command", cmd }];
const PORT = Number(process.env.PORT ?? 4183);
const fixtures = fileURLToPath(new URL("../fixtures", import.meta.url));
const handler = createStaticHandler({ roots: [fixtures, stage], sdkDist: join(stage, "sdk"), prefixes: { "/host-exec/dist": join(stage, "host-exec") } });
const server = createServer(handler);
await new Promise((r) => server.listen(PORT, "127.0.0.1", r));
const base = `http://127.0.0.1:${PORT}`;
const types = { chromium, firefox, webkit };
const mb = (n) => (n / 1048576).toFixed(1);
// In the page: OPFS by top directory, and the workspaces' content objects by size
const walk = () => (async () => {
  const KiB = 1024, MiB = 1024 * KiB;
  const out = { dirs: {}, blobs: { n: 0, bytes: 0, le4k: 0, le64k: 0, le1m: 0, gt1m: 0, gt1mBytes: 0 }, meta: 0 };
  const rec = async (d, top, path) => {
    for await (const [name, h] of d.entries()) {
      const t = top || name;
      if (h.kind === "directory") { await rec(h, t, path + "/" + name); continue; }
      const size = (await h.getFile()).size;
      const e = (out.dirs[t] ??= { files: 0, bytes: 0 });
      e.files++; e.bytes += size;
      if (t === "webpod-ws" && path.endsWith("/blobs")) {
        const b = out.blobs; b.n++; b.bytes += size;
        if (size <= 4 * KiB) b.le4k++; else if (size <= 64 * KiB) b.le64k++; else if (size <= MiB) b.le1m++; else { b.gt1m++; b.gt1mBytes += size; }
      } else if (t === "webpod-ws") out.meta += size;
    }
  };
  await rec(await navigator.storage.getDirectory(), "", "");
  return out;
})();
const usage = (page) => page.evaluate(() => navigator.storage.estimate().then((e) => e.usage));
const results = {};
for (const name of browsers) {
  const dir = mkdtempSync(join(tmpdir(), "opfs-usage-"));
  const r = {};
  let ctx = await types[name].launchPersistentContext(dir, { headless: true, ignoreHTTPSErrors: true });
  try {
    let page = ctx.pages()[0] ?? (await ctx.newPage());
    await page.goto(base + "/opfs-quota/index.html?usage");
    r.empty = await usage(page);
    await page.goto(`${base}/pod-live/index.html?image=${image}&host=1&net=1&pod=opfs-usage`);
    const ready = await page.evaluate(() => window.__ready);
    if (ready.error) throw new Error(ready.error + "\n" + ready.log);
    r.booted = await usage(page);
    r.steps = [];
    for (const st of steps) {
      if (st.offline) await ctx.route(/^https:\/\/registry\.npmjs\.org\//, (route) => route.abort("internetdisconnected"));
      const t0 = Date.now();
      const out = await page.evaluate((c) => window.__sh(c + "; echo exit=$?"), st.cmd);
      const s = { label: st.label, offline: !!st.offline, ms: Date.now() - t0, out: out.split("\n").slice(-6).join("\n"), usage: await usage(page) };
      if (st.offline) await ctx.unroute(/^https:\/\/registry\.npmjs\.org\//);
      r.steps.push(s);
      console.log(`  ${name} ${st.label}${st.offline ? " (offline)" : ""}: ${Math.round(s.ms / 1000)} s, usage ${mb(s.usage)} MiB: ${JSON.stringify(s.out.slice(-300))}`);
    }
    r.out = r.steps.at(-1).out;
    r.ms = r.steps.reduce((a, s) => a + s.ms, 0);
    r.after = await usage(page);
    r.stats = await page.evaluate(() => window.__fsStats?.().then((m) => m.workspace));
    await page.evaluate(() => window.__pod.dispose());
    await page.waitForTimeout(2000);
    r.disposed = await usage(page);
    r.opfs = await page.evaluate(walk);
    await page.waitForTimeout(10000);
    await page.goto(base + "/opfs-quota/index.html?usage");
    r.reloaded = await usage(page);
    await ctx.close();
    ctx = await types[name].launchPersistentContext(dir, { headless: true });
    page = ctx.pages()[0] ?? (await ctx.newPage());
    await page.goto(base + "/opfs-quota/index.html?usage");
    r.restarted = await usage(page);
  } catch (e) {
    r.error = String(e?.message ?? e).slice(0, 2000);
  } finally {
    await ctx.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
  results[name] = r;
  console.log(`== ${name}: ${r.error ?? `${JSON.stringify(r.out)} in ${Math.round(r.ms / 1000)} s`}`);
  console.log(`  usage MiB: empty ${mb(r.empty ?? 0)}, booted ${mb(r.booted ?? 0)}, after the command ${mb(r.after ?? 0)}, disposed ${mb(r.disposed ?? 0)}, reloaded ${mb(r.reloaded ?? 0)}, restarted ${mb(r.restarted ?? 0)}`);
  if (r.stats) console.log("  workspace stats: " + JSON.stringify(r.stats));
  if (r.opfs) {
    console.log("  OPFS: " + Object.entries(r.opfs.dirs).map(([k, v]) => `${k} ${v.files} files ${mb(v.bytes)} MiB`).join(", "));
    const b = r.opfs.blobs;
    console.log(`  content objects: ${b.n}, ${mb(b.bytes)} MiB (<= 4 KiB ${b.le4k}, <= 64 KiB ${b.le64k}, <= 1 MiB ${b.le1m}, > 1 MiB ${b.gt1m}: ${mb(b.gt1mBytes)} MiB); metadata log ${mb(r.opfs.meta)} MiB`);
  }
}
server.close();
const out = opt("out");
if (out) writeFileSync(out, JSON.stringify(results, null, 1));
