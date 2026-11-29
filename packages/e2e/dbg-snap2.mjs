import { chromium } from "playwright";
const ctx = await chromium.launchPersistentContext("/tmp/pw-snap-chromium", { headless: true });
const page = ctx.pages()[0] ?? (await ctx.newPage());
page.on("console", (m) => console.log("console:", m.text().slice(0, 300)));
await page.goto(`http://localhost:4173/pod-snapshot/index.html?pod=${process.argv[2]}&phase=resume&noblk=1`);
const t0 = Date.now();
for (let i = 0; i < 40; i++) {
  await new Promise((r) => setTimeout(r, 5000));
  const s = await page.evaluate(() => document.getElementById("out").textContent.slice(-1500));
  console.log(`--- ${Math.round((Date.now() - t0) / 1000)} s\n` + s);
  const done = await page.evaluate(() => Promise.race([window.__podSnapshot.then((r) => JSON.stringify({ ok: r.ok, error: r.error, marker: r.marker, timeline: r.timeline })), new Promise((r) => setTimeout(() => r(null), 100))]));
  if (done) { console.log("RESULT", done); break; }
}
await ctx.close();
