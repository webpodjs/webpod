// End-to-end test of the FS Worker in real browsers (Playwright), the page acting as the engine.
//   node test/browser.mjs [chromium|firefox|webkit]      (ONLY=packs: the packs part alone; ONLY=lastpack
// LASTPACK=<a>,<b>: with a and b files of 40000 bytes; ONLY=prefetchram: the warm read back of a boot snapshot's
// RAM, timed, with BOOT_DIR a published one and PROFILE=1; PACK=0: without its RAM pack, chunk by chunk; ONLY=crashnpm
// ROUNDS=<n>: a page gone in npm's work n times, with objects and with packs; STOP_BOOT_DIR=<a published boot
// snapshot>: the check of a RAM stored at stop with it, which takes longer to store)
// Needs: ./build.sh, the SDK built (npm run build -w @webpodjs/sdk), playwright installed.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
// A small boot snapshot made here as webpod-build snapshot makes one: 16 MiB of RAM, an 8 MiB data disk (an ext4
// superblock's magic), their manifests and packs, a device state, boot.json (with each volume's chunkSize, for the
// test page). seed shifts its bytes: another seed's chunks are others.
function makeBoot(boot, seed) {
  mkdirSync(boot);
  const ram = Buffer.alloc(16 << 20);
  for (let i = 0; i < 2 << 20; i++) ram[i] = ((i + seed) * 2246822519) >>> 25;
  for (let i = 4 << 20; i < 5 << 20; i++) ram[i] = text[(i + seed) % text.length];
  const data = Buffer.alloc(8 << 20);
  for (let i = 0; i < 1 << 20; i++) data[i] = ((i + seed) * 3266489917) >>> 26;
  data[1080] = 0x53;
  data[1081] = 0xef;
  const devstate = Buffer.from(Array.from({ length: 50000 }, (_, i) => ((i + seed) * 40503) >>> 8));
  const vols = { ram: [ram, 65536], data: [data, 262144] };
  const hdr = { binding: { cmdline: "console=hvc0", cpu: "qemu64", cpus: "1", devices: "e2e", engine: "e2e", image: "0".repeat(64), kernel: "e2e", machine: "pc", ram: String(ram.length) } };
  for (const [name, [blob, chunkSize]] of Object.entries(vols)) {
    const file = join(boot, `${name}.img`);
    writeFileSync(file, blob);
    build("manifest", file, "--chunk-size", String(chunkSize));
    build("pack", file);
    hdr[name] = { file: `${name}.img`, manifest: createHash("sha256").update(readFileSync(`${file}.wpim`)).digest("hex"), packed: `${name}.img.wpz`, size: blob.length, chunkSize };
  }
  writeFileSync(join(boot, "devstate.bin"), devstate);
  hdr.devstate = { file: "devstate.bin", sha256: createHash("sha256").update(devstate).digest("hex"), size: devstate.length };
  writeFileSync(join(boot, "boot.json"), JSON.stringify(hdr));
}
// A published boot snapshot directory (webpod-build snapshot <image>/boot), or else a small one made here. Another
// small one for the background fetch's check (boot-bg: nothing of it in the store before it).
if (process.env.BOOT_DIR) execFileSync("cp", ["-r", process.env.BOOT_DIR, join(fixture, "boot")]);
else makeBoot(join(fixture, "boot"), 0);
makeBoot(join(fixture, "boot-bg"), 1);
// One for the store of a RAM at stop (boot-stop: nothing of it in the store before it either; STOP_BOOT_DIR: a published
// one, whose RAM takes longer to store).
if (process.env.STOP_BOOT_DIR) execFileSync("cp", ["-r", process.env.STOP_BOOT_DIR, join(fixture, "boot-stop")]);
else makeBoot(join(fixture, "boot-stop"), 2);
// A boot snapshot for a lazy RAM restore (boot.json's ram.hot): 4 MiB of RAM in 64 chunks of 64 KiB, some zero, one
// repeated. lazy-slow/ serves its RAM pack's ranges after LAZY_DELAY_MS, lazy-fail/ fails them (all but its index).
// lazy2/ (lazy2-slow/) is another such snapshot, its chunks none of lazy/'s (the origin's store has those).
// lazy3/ (lazy3-down/) another, for the network gone (page.js: its chunks must come from the server).
for (const [name, seed] of [["lazy", 0x9e3779b9], ["lazy2", 0x7f4a7c15], ["lazy3", 0x2545f491]]) {
  const lazy = join(fixture, name);
  mkdirSync(lazy);
  const ram = Buffer.alloc(4 << 20);
  const cs = 65536;
  // (xorshift32: bytes that do not deflate, so that the pack takes several requests)
  let x = seed;
  const rnd = () => ((x ^= x << 13), (x ^= x >>> 17), (x ^= x << 5), x >>> 24);
  for (let i = 0; i < 32 * cs; i++) ram[i] = rnd();
  for (let i = 40 * cs; i < 48 * cs; i++) ram[i] = text[i % text.length];
  for (let i = 48 * cs; i < 64 * cs; i++) ram[i] = rnd();
  ram.copy(ram, 62 * cs, 61 * cs, 62 * cs);
  const data = Buffer.alloc(1 << 20);
  data[1080] = 0x53;
  data[1081] = 0xef;
  const devstate = Buffer.from(Array.from({ length: 1000 }, (_, i) => (i * 7919) >>> 4));
  const hdr = { binding: { cmdline: "console=hvc0", cpu: "qemu64", cpus: "1", devices: "e2e", engine: "e2e", image: "0".repeat(64), kernel: "e2e", machine: "pc", ram: String(ram.length) } };
  for (const [name, blob, chunkSize] of [["ram", ram, cs], ["data", data, 262144]]) {
    const file = join(lazy, `${name}.img`);
    writeFileSync(file, blob);
    build("manifest", file, "--chunk-size", String(chunkSize));
    build("pack", file);
    hdr[name] = { file: `${name}.img`, manifest: createHash("sha256").update(readFileSync(`${file}.wpim`)).digest("hex"), packed: `${name}.img.wpz`, size: blob.length, chunkSize };
  }
  hdr.ram.hot = { chunks: 8, packedBytes: 8 * cs };
  writeFileSync(join(lazy, "devstate.bin"), devstate);
  hdr.devstate = { file: "devstate.bin", sha256: createHash("sha256").update(devstate).digest("hex"), size: devstate.length };
  writeFileSync(join(lazy, "boot.json"), JSON.stringify(hdr));
  symlinkSync(lazy, join(fixture, `${name}-slow`));
  symlinkSync(lazy, join(fixture, `${name}-fail`));
  symlinkSync(lazy, join(fixture, `${name}-down`));
}
const lazyDelay = Number(process.env.LAZY_DELAY_MS ?? 1000);
// lazy-down/: its RAM's ranges (but the index) get their connection cut, as a network that is gone, for LAZY_DOWN_MS
// from the first one on (longer than the FS Worker's 30 s of no progress), then come as lazy/'s.
const lazyDownMs = Number(process.env.LAZY_DOWN_MS ?? 35000);
let lazyDownFrom = 0;
// An image that declares host shares (build.json's "shares", as webpod-images' node-fast): shares/ is the fixture's
// image with one; shares-slow/ serves it after SHARES_DELAY_MS, longer than the FS Worker waits for it.
{
  const dir = join(fixture, "shares");
  mkdirSync(dir);
  for (const f of ["root.img", "root.img.wpim", "root.img.wpz"]) symlinkSync(join(fixture, f), join(dir, f));
  writeFileSync(join(dir, "build.json"), JSON.stringify({ shares: ["webpod-home", "webpod-tmp", "webpod-trees"] }));
  symlinkSync(dir, join(fixture, "shares-slow"));
}
const sharesDelay = Number(process.env.SHARES_DELAY_MS ?? 5000);

// WebKit's temporary directory (TMPDIR), where each createWritable stream leaves a copy of its file:
// page.js's bigQuota checks count them (/tmp-copies), and they go with it at the end.
const browserTmp = mkdtempSync(join(tmpdir(), `fsw-tmp-${browserName}-`));
const copiesLeft = () => readdirSync(browserTmp).filter((n) => n.startsWith("FileSystemWritableStream")).length;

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
  // (the body late, not the headers: the browser's cache holds a URL's other requests until a response's headers)
  let late = false;
  if (/^\/fixture\/lazy[23]?-down\/ram\.img\.wpz$/.test(url) && !/^bytes=0-/.test(req.headers.range ?? "")) {
    lazyDownFrom ||= Date.now();
    if (Date.now() - lazyDownFrom < lazyDownMs) return req.socket.destroy();
  }
  if (/^\/fixture\/lazy2?-(slow|fail)\/ram\.img\.wpz$/.test(url) && !/^bytes=0-/.test(req.headers.range ?? "")) {
    if (url.startsWith("/fixture/lazy-fail/")) return res.writeHead(500, headers).end();
    late = true;
  }
  if (url === "/fixture/shares-slow/build.json") await new Promise((r) => setTimeout(r, sharesDelay));
  if (url === "/tmp-copies") return res.writeHead(200, { ...headers, "content-type": "application/json" }).end(JSON.stringify({ n: copiesLeft() }));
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
          res.writeHead(206, headers);
          if (late) {
            res.flushHeaders();
            await new Promise((r) => setTimeout(r, lazyDelay));
          }
          return res.end(body);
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
const env = { ...process.env, TMPDIR: browserTmp };
const browser = process.env.PROFILE
  ? await pw[browserName].launchPersistentContext(mkdtempSync(join(tmpdir(), `fsw-${browserName}-`)), { env })
  : await pw[browserName].launch({ env });
try {
  const page = await browser.newPage();
  page.on("console", (m) => console.error("[page]", m.text()));
  page.on("pageerror", (e) => console.error("[pageerror]", e.message));
  // ONLY=packs: that part alone (page.js)
  const [la, lb] = (process.env.LASTPACK ?? "").split(",");
  await page.goto(`http://127.0.0.1:${server.address().port}/test/page.html${process.env.ONLY ? "?only=" + process.env.ONLY : ""}${lb ? "&a=" + la + "&b=" + lb : ""}${process.env.PACK ? "&pack=" + process.env.PACK : ""}${process.env.ROUNDS ? "&rounds=" + process.env.ROUNDS : ""}${process.env.AFTER ? "&after=" + process.env.AFTER : ""}`);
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
  rmSync(browserTmp, { recursive: true, force: true });
}
