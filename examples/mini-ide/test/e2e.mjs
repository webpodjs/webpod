// End to end on a real pod: boots the IDE, checks the preview, edits a file (live reload), runs a
// command in the terminal and starts its shell again once it exits. The fast mode (the default) also
// edits the CSS: Vite's HMR updates the preview without a reload. ?mode=guest in the URL: the regular mode.
//   node test/e2e.mjs <url of the running app> [chromium|firefox|webkit]
// PW_IGNORE_HTTPS_ERRORS=1 behind a TLS-inspecting egress gateway (npm's registry).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as pw from "playwright";

const url = process.argv[2] ?? "http://localhost:5173/";
const name = process.argv[3] ?? "chromium";
const fast = new URL(url).searchParams.get("mode") !== "guest";
// A persistent profile: WebKit's ephemeral one has no OPFS sync access handles.
const context = await pw[name].launchPersistentContext(mkdtempSync(join(tmpdir(), `mini-ide-${name}-`)), { headless: true, ignoreHTTPSErrors: !!process.env.PW_IGNORE_HTTPS_ERRORS });
const page = await context.newPage();
context.on("page", (p) => console.log("new page", p.url()));
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("crash", () => step("the page crashed"));
page.on("close", () => step("the page closed"));
context.browser()?.on("disconnected", () => step("the browser went away"));
let viteConnected = false;
page.on("console", (m) => {
  // The preview's vite client (under vite dev the IDE's own says so too): its HMR socket is up, a save reloads it.
  if (m.text().includes("[vite] connected.") && new URL(m.location().url || url, url).origin !== new URL(url).origin) viteConnected = true;
  if (process.env.VERBOSE) console.log("[page]", m.text().slice(0, 200));
});
const t0 = Date.now();
function step(s) { console.log(`${((Date.now() - t0) / 1000).toFixed(1)}s ${s}`); }
const save = async (from, to) => {
  const editor = page.locator(".editor textarea");
  await page.waitForFunction((t) => document.querySelector(".editor textarea").value.includes(t), from);
  await editor.fill((await editor.inputValue()).replace(from, to));
  await editor.press("Control+s");
};
let ok = false;
try {
  await page.goto(url);
  await page.waitForSelector(".editor textarea", { timeout: 180_000 });
  step(`booted: ${(await page.locator(".mode").innerText()).replace(/\s+/g, " ")}`);
  const frame = page.frameLocator(".preview iframe");
  await frame.locator("h1").waitFor({ timeout: 300_000 });
  step(`preview: ${await frame.locator("h1").textContent()} (${await page.locator(".preview .bar").innerText()})`);
  // Vite's client in the preview takes its updates once connected.
  if (fast) for (let i = 0; i < 300 && !viteConnected; i++) await new Promise((r) => setTimeout(r, 100));
  // Edit the page in the editor and save: the preview reloads (the server's watcher, or Vite).
  await save("Hello from the pod", "Edited in the browser");
  await frame.locator("h1:text('Edited in the browser')").waitFor({ timeout: 60_000 });
  step("reload after save");
  if (fast) {
    // CSS through Vite's HMR: the h1 changes colour in the same document (no reload: a mark set on its
    // window stays).
    await frame.locator("body").evaluate(() => (window.__mark = true));
    await page.locator('aside button[data-path$="/src"]').click();
    await page.locator('aside button[data-path$="/src/style.css"]').click();
    await save("#3a6ea5", "#c0392b");
    await frame.locator("h1").evaluate((h) => new Promise((res) => {
      const check = () => (getComputedStyle(h).color === "rgb(192, 57, 43)" ? res() : setTimeout(check, 50));
      check();
    }));
    if (!(await frame.locator("body").evaluate(() => window.__mark === true))) throw new Error("the CSS change reloaded the preview");
    step("HMR: the h1's colour changed, no reload");
    const fallbacks = await page.evaluate(() => window.__fallbacks.map((f) => `${f.argv.join(" ")}: ${f.reason}`));
    if (fallbacks.length) console.log("fallbacks:", fallbacks);
  }
  // The terminal is a real shell on a PTY (in the guest; node there runs on the host in the fast mode).
  await page.locator(".shell .xterm").click();
  await page.keyboard.type(`echo answer=$((6*7)) ${fast ? "$(node -p process.versions.node)" : ""}\n`);
  await page.waitForFunction(() => /answer=42/.test(document.querySelector(".shell .xterm-rows")?.textContent ?? ""), null, { timeout: 60_000 });
  step("terminal");
  // Its shell's end shows, and another starts: Enter after `exit 3`, the button after Ctrl-D (it looked stuck).
  const rows = (re) => page.waitForFunction((s) => new RegExp(s).test(document.querySelector(".shell .xterm-rows")?.textContent ?? ""), re, { timeout: 60_000 });
  const ended = page.locator(".shell .term-exit");
  await page.keyboard.type("exit 3\n");
  await ended.filter({ hasText: "[process exited with code 3]" }).waitFor({ timeout: 30_000 });
  await page.keyboard.press("Enter");
  await ended.waitFor({ state: "detached", timeout: 10_000 });
  await page.keyboard.type("echo again=$((5*5))\n");
  await rows("again=25");
  await page.keyboard.press("Control+d");
  await ended.filter({ hasText: "[process exited with code 0]" }).waitFor({ timeout: 30_000 });
  await ended.locator("button").click();
  await ended.waitFor({ state: "detached", timeout: 10_000 });
  await page.keyboard.type("echo third=$((2*4))\n");
  await rows("third=8");
  step("terminal: a shell again after exit 3 (Enter) and Ctrl-D (the button)");
  ok = errors.length === 0;
} catch (e) {
  console.log("FAIL", e.message.split("\n")[0]);
  console.log("mode bar:", await page.locator(".mode").innerText().catch(() => ""));
  console.log("preview pane:", (await page.locator(".preview").innerText().catch(() => "")).slice(0, 500));
  console.log("editor bar:", await page.locator(".editor .bar").innerText().catch(() => ""));
  console.log("preview h1:", await page.frameLocator(".preview iframe").locator("h1").textContent({ timeout: 2000 }).catch((e) => e.message.split("\n")[0]));
}
if (errors.length) console.log("page errors:", errors);
await context.close();
console.log(ok ? "e2e OK" : "e2e FAILED");
process.exit(ok ? 0 : 1);
