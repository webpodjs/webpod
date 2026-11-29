import { chromium, firefox } from "playwright";
const kind = { chromium, firefox }[process.argv[2] ?? "chromium"];
const ctx = await kind.launchPersistentContext("/tmp/pw-snap-" + (process.argv[2] ?? "chromium"), { headless: true });
const page = ctx.pages()[0] ?? (await ctx.newPage());
const pod = process.argv[4] ?? "snap-" + Date.now();
for (const phase of (process.argv[5] ?? "take,resume").split(",")) {
  await page.goto(`http://localhost:4173/pod-snapshot/index.html?pod=${pod}&phase=${phase}&noblk=${process.argv[3] ?? 0}`);
  const r = await page.evaluate(() => window.__podSnapshot);
  const { log, console: con, ...rest } = r;
  console.log(JSON.stringify(rest, null, 1).slice(0, 5000));
  if (!r.ok) console.log("LOG", log, "\nCONSOLE", con);
}
await ctx.close();
