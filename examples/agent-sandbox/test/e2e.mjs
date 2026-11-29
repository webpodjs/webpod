// End to end on a real pod: runs code, checks files, the timeout and the network allowlist
// (OFFLINE=1 skips the allowed host, which needs internet access). RELAY=1 also reads GitHub's
// SSH banner over raw TCP through the dev relay (vite dev with WEBPOD_RELAY_SECRET set and
// webpod-relay running, see the README).
//   node test/e2e.mjs <url of the running app> [chromium|firefox|webkit]
import * as pw from "playwright";

const relay = process.env.RELAY === "1";
// Any SSH server reachable from the relay (RELAY_TCP=host:port, default github.com:22).
const sshTarget = process.env.RELAY_TCP ?? "github.com:22";
const url = (process.argv[2] ?? "http://localhost:5173/") + (relay ? `?tcp=${sshTarget}` : "");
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
    window.__step = "tcp";
    const target = new URL(location.href).searchParams.get("tcp");
    const [tcpHost, tcpPort] = target ? [target.slice(0, target.lastIndexOf(":")), Number(target.slice(target.lastIndexOf(":") + 1))] : [];
    const tcp = target
      ? await s.run({
          code: `import net from 'node:net'; const c = net.connect(${tcpPort}, '${tcpHost}'); c.once('data', (d) => { console.log(d.toString().split('\\r\\n')[0]); c.destroy(); }); c.on('error', (e) => console.log('error', e.code));`,
          timeoutMs: 60000,
        })
      : null;
    return { basic, file, loop, files, allowed, net, tcp };
  });
  step(`runs: ${JSON.stringify({ basic: [r.basic.exitCode, r.basic.stdout, r.basic.stderr, r.basic.durationMs], file: r.file, loop: [r.loop.timedOut, r.loop.signal], files: r.files.stdout, allowed: r.allowed.stdout || r.allowed.stderr, net: r.net.stdout, tcp: r.tcp && (r.tcp.stdout || r.tcp.stderr) })}`);
  ok = r.basic.exitCode === 3 && r.basic.stdout === "hi\n" && r.basic.stderr === "err\n" && r.file === "42" &&
    r.loop.timedOut && r.loop.signal === "SIGKILL" && r.files.stdout === "given\n" && r.net.stdout === "blocked\n" &&
    // The allowlisted host answers through the browser (any HTTP status; needs internet access).
    (process.env.OFFLINE === "1" || /^status \d{3}\n$/.test(r.allowed.stdout)) &&
    // Raw TCP through the relay: the server's banner.
    (!relay || /^SSH-2\.0-/.test(r.tcp?.stdout ?? ""));
} catch (e) {
  console.log("FAIL", e.message.split("\n")[0]);
  console.log("step:", await page.evaluate(() => window.__step).catch(() => "?"));
  console.log("page log:\n" + logs.slice(-20).join("\n"));
  console.log("guest console:", (await page.evaluate(() => window.__console ?? "").catch(() => "")).slice(-1500));
}
await browser.close();
console.log(ok ? "e2e OK" : "e2e FAILED");
process.exit(ok ? 0 : 1);
