// The components in a real browser (Playwright Chromium) on the SDK's in-memory backend. Skipped
// when no Playwright browser is installed.
import assert from "node:assert/strict";
import { createReadStream, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const here = fileURLToPath(new URL(".", import.meta.url));
const out = join(here, `.out-${process.pid}`);
let browser;
let server;
let base;

before(async () => {
  try {
    const pw = await import("playwright");
    browser = await pw.chromium.launch();
  } catch {
    return; // no browser here (e.g. the js CI job): the test is skipped
  }
  // Development React: StrictMode double-invokes effects only there.
  await build({ configFile: false, root: join(here, "page"), logLevel: "silent", mode: "development", define: { "process.env.NODE_ENV": JSON.stringify("development") }, build: { outDir: out, emptyOutDir: true, minify: false } });
  server = createServer((req, res) => {
    const file = join(out, new URL(req.url, "http://x").pathname.replace(/\/$/, "/index.html"));
    try {
      statSync(file);
    } catch {
      return res.writeHead(404).end();
    }
    res.writeHead(200, { "content-type": { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" }[extname(file)] ?? "application/octet-stream" });
    createReadStream(file).pipe(res);
  }).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}/`;
});

after(async () => {
  await browser?.close();
  server?.close();
  rmSync(out, { recursive: true, force: true });
});

test("PodProvider, PodFileTree, useProcess, PodTerminal", async (t) => {
  if (!browser) return t.skip("no Playwright browser");
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(base);
  await page.waitForSelector("#status:text('ready')");
  assert.equal(await page.evaluate(() => window.__boots), 1, "one boot under StrictMode");
  assert.equal(await page.evaluate(() => window.__pod.disposed), false);
  // File tree: lazy, dirs first, follows the file system.
  await page.waitForSelector("[data-path='/w/a.txt']");
  assert.deepEqual(await page.$$eval("[data-path]", (b) => b.map((x) => x.dataset.path)), ["/w/sub", "/w/a.txt"]);
  await page.click("[data-path='/w/sub']");
  await page.waitForSelector("[data-path='/w/sub/b.txt']");
  await page.click("[data-path='/w/sub/b.txt']");
  assert.equal(await page.textContent("#selected"), "/w/sub/b.txt");
  await page.evaluate(() => window.__pod.fs.writeFile("/w/c.txt", "c"));
  await page.waitForSelector("[data-path='/w/c.txt']");
  // useProcess collects output and the exit status.
  await page.waitForSelector("#proc:text('exit 0')");
  assert.match(await page.textContent("#proc"), /hello from useProcess/);
  // The terminal shows the PTY's output.
  await page.waitForFunction(() => document.querySelector("#term .xterm-rows")?.textContent.includes("terminal works"));
  // Output past outputBuffer (1 MiB) that they read comes whole, nothing dropped.
  await page.waitForSelector("#big:text('exit')");
  assert.equal(await page.textContent("#big"), 'xxxxxxxxxxxxthe end\nexit {"code":0,"signal":null}');
  await page.waitForFunction(() => window.__bigTermExit && document.querySelector("#bigterm .xterm-rows")?.textContent.includes("the end"));
  assert.deepEqual(await page.evaluate(() => window.__bigTermExit), { code: 0, signal: null });
  assert.deepEqual(errors, []);
});

test("PodPreview: a failure says why, Retry waits for the port again", async (t) => {
  if (!browser) return t.skip("no Playwright browser");
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(base);
  await page.waitForSelector("#preview button:text('Retry')");
  assert.match(await page.textContent("#preview"), /^Preview of port 3000 failed: .*no inbound networking/);
  // Something listens now: the retry finds the port and shows the preview.
  await page.evaluate(() => {
    window.__pod.net.connect = async () => ({ abort() {} });
    window.__pod.net.expose = async (port) => "/preview-" + port + "/";
  });
  await page.click("#preview button");
  await page.waitForSelector("#preview iframe");
  assert.equal(await page.getAttribute("#preview iframe", "src"), "/preview-3000/");
  assert.deepEqual(errors, []);
});
