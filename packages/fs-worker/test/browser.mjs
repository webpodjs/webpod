// End-to-end test of the FS Worker in real browsers (Playwright), the page acting as the engine.
//   node test/browser.mjs [chromium|firefox|webkit]
// Needs: ./build.sh, the SDK built (npm run build -w @webpodjs/sdk), playwright installed.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import * as pw from "playwright";

const browserName = process.argv[2] ?? "chromium";
const here = fileURLToPath(new URL(".", import.meta.url));
const pkg = join(here, "..");
const repo = join(pkg, "..", "..");

// Fixture: 4 MiB pseudo-random image and its manifest.
const fixture = mkdtempSync(join(tmpdir(), "fsw-"));
mkdirSync(fixture, { recursive: true });
const img = Buffer.alloc(4 << 20);
for (let i = 0; i < img.length; i++) img[i] = (i * 2654435761) >>> 24;
// The second half is text, so the packed image (.wpz) has deflated chunks there.
const text = Buffer.from("webpod fs-worker e2e: packed image chunks deflate well. ");
for (let i = img.length / 2; i < img.length; i++) img[i] = text[i % text.length];
writeFileSync(join(fixture, "root.img"), img);
const build = (...args) => execFileSync("cargo", ["run", "-q", "-p", "webpod-build", "--", ...args], { cwd: repo, stdio: "ignore" });
build("manifest", join(fixture, "root.img"), "--chunk-size", "65536");
build("pack", join(fixture, "root.img"));
// A boot profile for the image: the manifest id is the SHA-256 of the .wpim file.
const { readFileSync } = await import("node:fs");
const manifestId = createHash("sha256").update(readFileSync(join(fixture, "root.img.wpim"))).digest("hex");
writeFileSync(join(fixture, "root.img.prefetch.json"), JSON.stringify({ manifest: manifestId, chunks: [60, 61] }));
// Optional: a real guest RAM image (e.g. from bench/snapshot/native_route_c.py) for memory
// snapshot timings.
if (process.env.RAM_IMAGE) writeFileSync(join(fixture, "ram.img"), readFileSync(process.env.RAM_IMAGE));
// Optional: a published boot snapshot directory (webpod-build snapshot <image>/boot).
if (process.env.BOOT_DIR) execFileSync("cp", ["-r", process.env.BOOT_DIR, join(fixture, "boot")]);

const roots = { "/dist/": join(pkg, "dist"), "/sdk/": join(repo, "packages/sdk/dist"), "/fixture/": fixture, "/test/": here };
const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm" };
// LATENCY_MS: added to every request for the boot snapshot (a CDN's round trip).
const latency = Number(process.env.LATENCY_MS ?? 0);
let bootRequests = 0;
const server = createServer(async (req, res) => {
  const url = normalize(new URL(req.url, "http://x").pathname);
  if (url.startsWith("/fixture/boot/")) {
    bootRequests++;
    if (latency) await new Promise((r) => setTimeout(r, latency));
  }
  const base = Object.keys(roots).find((p) => url.startsWith(p));
  const headers = { "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp", "accept-ranges": "bytes" };
  if (!base) return res.writeHead(404, headers).end();
  const file = join(roots[base], url.slice(base.length));
  if (!file.startsWith(roots[base])) return res.writeHead(403, headers).end();
  try {
    headers["content-type"] = types[extname(file)] ?? "application/octet-stream";
    const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
    if (m) {
      // Read only the requested range: fixtures include 256 MiB sparse RAM/disk images.
      const fh = await open(file);
      try {
        const size = (await fh.stat()).size;
        if (+m[2] < size) {
          const body = Buffer.alloc(+m[2] + 1 - +m[1]);
          await fh.read(body, 0, body.length, +m[1]);
          headers["content-range"] = `bytes ${m[1]}-${m[2]}/${size}`;
          return res.writeHead(206, headers).end(body);
        }
      } finally {
        await fh.close();
      }
    }
    const body = await readFile(file);
    res.writeHead(200, headers).end(body);
  } catch {
    res.writeHead(404, headers).end();
  }
}).listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));

// PROFILE=1: a persistent profile. Playwright's default context is ephemeral: Chromium then keeps
// OPFS in memory (every sync access handle call is an IPC to the browser process) and WebKit has no
// sync access handles at all (the workspace falls back to memory).
const browser = process.env.PROFILE
  ? await pw[browserName].launchPersistentContext(mkdtempSync(join(tmpdir(), `fsw-${browserName}-`)))
  : await pw[browserName].launch();
try {
  const page = await browser.newPage();
  page.on("console", (m) => console.error("[page]", m.text()));
  page.on("pageerror", (e) => console.error("[pageerror]", e.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/test/page.html`);
  const result = await page.evaluate(() => window.result);
  for (const c of result.checks) console.log(`${c.ok ? "ok  " : "FAIL"} ${c.name}${c.ok || c.detail === undefined ? "" : " " + JSON.stringify(c.detail)}`);
  if (result.error) console.log("ERROR", result.error);
  if (result.timings && Object.keys(result.timings).length) console.log("timings", JSON.stringify(result.timings));
  if (bootRequests) console.log(`boot snapshot requests: ${bootRequests}${latency ? ` (${latency} ms each)` : ""}`);
  console.log(result.ok ? "all passed" : "FAILED");
  process.exitCode = result.ok ? 0 : 1;
} finally {
  await browser.close();
  server.close();
}
