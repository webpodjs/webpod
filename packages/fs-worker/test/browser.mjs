// End-to-end test of the FS Worker in real browsers (Playwright), the page acting as the engine.
//   node test/browser.mjs [chromium|firefox|webkit]
// Needs: ./build.sh, the SDK built (npm run build -w @webpod/sdk), playwright installed.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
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
writeFileSync(join(fixture, "root.img"), img);
execFileSync("cargo", ["run", "-q", "-p", "webpod-build", "--", "manifest", join(fixture, "root.img"), "--chunk-size", "65536"], { cwd: repo, stdio: "ignore" });
// A boot profile for the image: the manifest id is the SHA-256 of the .wpim file.
const { readFileSync } = await import("node:fs");
const manifestId = createHash("sha256").update(readFileSync(join(fixture, "root.img.wpim"))).digest("hex");
writeFileSync(join(fixture, "root.img.prefetch.json"), JSON.stringify({ manifest: manifestId, chunks: [60, 61] }));
// Optional: a real guest RAM image (e.g. from bench/snapshot/native_route_c.py) for memory
// snapshot timings.
if (process.env.RAM_IMAGE) writeFileSync(join(fixture, "ram.img"), readFileSync(process.env.RAM_IMAGE));

const roots = { "/dist/": join(pkg, "dist"), "/sdk/": join(repo, "packages/sdk/dist"), "/fixture/": fixture, "/test/": here };
const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm" };
const server = createServer(async (req, res) => {
  const url = normalize(new URL(req.url, "http://x").pathname);
  const base = Object.keys(roots).find((p) => url.startsWith(p));
  const headers = { "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp", "accept-ranges": "bytes" };
  if (!base) return res.writeHead(404, headers).end();
  const file = join(roots[base], url.slice(base.length));
  if (!file.startsWith(roots[base])) return res.writeHead(403, headers).end();
  try {
    const body = await readFile(file);
    headers["content-type"] = types[extname(file)] ?? "application/octet-stream";
    const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
    if (m && +m[2] < body.length) {
      headers["content-range"] = `bytes ${m[1]}-${m[2]}/${body.length}`;
      return res.writeHead(206, headers).end(body.subarray(+m[1], +m[2] + 1));
    }
    res.writeHead(200, headers).end(body);
  } catch {
    res.writeHead(404, headers).end();
  }
}).listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));

const browser = await pw[browserName].launch();
try {
  const page = await browser.newPage();
  page.on("console", (m) => console.error("[page]", m.text()));
  page.on("pageerror", (e) => console.error("[pageerror]", e.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/test/page.html`);
  const result = await page.evaluate(() => window.result);
  for (const c of result.checks) console.log(`${c.ok ? "ok  " : "FAIL"} ${c.name}${c.ok || c.detail === undefined ? "" : " " + JSON.stringify(c.detail)}`);
  if (result.error) console.log("ERROR", result.error);
  if (result.timings && Object.keys(result.timings).length) console.log("timings", JSON.stringify(result.timings));
  console.log(result.ok ? "all passed" : "FAILED");
  process.exitCode = result.ok ? 0 : 1;
} finally {
  await browser.close();
  server.close();
}
