// End to end on a real pod: runs code, checks files, the timeout and the network allowlist
// (OFFLINE=1 skips the allowed host, which needs internet access).
//   node test/e2e.mjs <url of the running app> [chromium|firefox|webkit]
import * as pw from "playwright";

const url = process.argv[2] ?? "http://localhost:5173/";
const browser = await pw[process.argv[3] ?? "chromium"].launch();
// The sandbox's network may intercept TLS; the pod's own egress goes through the browser.
const page = await browser.newPage({ ignoreHTTPSErrors: true });
const logs = [];
page.on("console", (m) => !m.text().includes("[qemu]") && logs.push(`[${m.type()}] ${m.text().slice(0, 300)}`));
page.on("pageerror", (e) => logs.push(`[pageerror] ${e.message}`));
const t0 = Date.now();
const step = (s) => console.log(`${((Date.now() - t0) / 1000).toFixed(1)}s ${s}`);
let ok = false;
try {
  await page.goto(url);
  await page.waitForFunction(() => window.sandbox, null, { timeout: 180_000 });
  step("pod ready");
  const r = await page.evaluate(async () => {
    const s = window.sandbox;
    window.__step = "basic";
    const basic = await s.run({ code: "import { writeFileSync } from 'node:fs'; writeFileSync('out.txt', String(6 * 7)); console.log('hi'); console.error('err'); process.exit(3);" });
    const file = await s.readFile(basic.dir + "/out.txt");
    window.__step = "loop";
    const loop = await s.run({ code: "while (true) {}", timeoutMs: 3000 });
    window.__step = "files";
    const files = await s.run({ code: "console.log(require('fs').readFileSync('data.txt', 'utf8'))".replace("require('fs')", "(await import('node:fs'))"), files: { "data.txt": "given" } });
    window.__step = "allowed";
    const allowed = await s.run({ code: "const r = await fetch('https://api.github.com/zen'); console.log('status', r.status);", timeoutMs: 90000 });
    window.__step = "net";
    const net = await s.run({ code: "try { await fetch('https://example.org/'); console.log('open'); } catch (e) { console.log('blocked'); }", timeoutMs: 60000 });
    return { basic, file, loop, files, allowed, net };
  });
  step(`runs: ${JSON.stringify({ basic: [r.basic.exitCode, r.basic.stdout, r.basic.stderr, r.basic.durationMs], file: r.file, loop: [r.loop.timedOut, r.loop.signal], files: r.files.stdout, allowed: r.allowed.stdout || r.allowed.stderr, net: r.net.stdout })}`);
  ok = r.basic.exitCode === 3 && r.basic.stdout === "hi\n" && r.basic.stderr === "err\n" && r.file === "42" &&
    r.loop.timedOut && r.loop.signal === "SIGKILL" && r.files.stdout === "given\n" && r.net.stdout === "blocked\n" &&
    // The allowlisted host answers through the browser (any HTTP status; needs internet access).
    (process.env.OFFLINE === "1" || /^status \d{3}\n$/.test(r.allowed.stdout));
} catch (e) {
  console.log("FAIL", e.message.split("\n")[0]);
  console.log("step:", await page.evaluate(() => window.__step).catch(() => "?"));
  console.log("page log:\n" + logs.slice(-20).join("\n"));
  console.log("guest console:", (await page.evaluate(() => window.__console ?? "").catch(() => "")).slice(-1500));
}
await browser.close();
console.log(ok ? "e2e OK" : "e2e FAILED");
process.exit(ok ? 0 : 1);
