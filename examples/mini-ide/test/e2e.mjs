// End to end on a real pod: boots the IDE, checks the preview, edits a file (live reload) and
// runs a command in the terminal.
//   node test/e2e.mjs <url of the running app> [chromium|firefox|webkit]
import * as pw from "playwright";

const url = process.argv[2] ?? "http://localhost:5173/";
const browser = await pw[process.argv[3] ?? "chromium"].launch();
const page = await browser.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("console", (m) => process.env.VERBOSE && console.log("[page]", m.text().slice(0, 200)));
const t0 = Date.now();
const step = (s) => console.log(`${((Date.now() - t0) / 1000).toFixed(1)}s ${s}`);
let ok = false;
try {
  await page.goto(url);
  await page.waitForSelector(".editor textarea", { timeout: 180_000 });
  step("booted");
  const frame = page.frameLocator(".preview iframe");
  await frame.locator("h1").waitFor({ timeout: 180_000 });
  step(`preview: ${await frame.locator("h1").textContent()}`);
  // Edit index.html in the editor and save: the server's watcher reloads the preview.
  const editor = page.locator(".editor textarea");
  await page.waitForFunction(() => document.querySelector(".editor textarea").value.includes("Hello from the pod"));
  const text = await editor.inputValue();
  await editor.fill(text.replace("Hello from the pod", "Edited in the browser"));
  await editor.press("Control+s");
  await frame.locator("h1:text('Edited in the browser')").waitFor({ timeout: 60_000 });
  step("live reload after save");
  // The terminal is a real shell on a PTY.
  await page.locator(".terminal .xterm").click();
  await page.keyboard.type("echo answer=$((6*7))\n");
  await page.waitForFunction(() => /answer=42/.test(document.querySelector(".terminal .xterm-rows")?.textContent ?? ""), null, { timeout: 60_000 });
  step("terminal");
  ok = errors.length === 0;
} catch (e) {
  console.log("FAIL", e.message.split("\n")[0]);
  console.log("preview pane:", (await page.locator(".preview").innerText().catch(() => "")).slice(0, 500));
  console.log("editor bar:", await page.locator(".editor .bar").innerText().catch(() => ""));
  console.log("index.html in the pod:", await page.evaluate(() => window.__pod?.fs.readFile("/app/public/index.html", "utf8")).catch((e) => String(e)));
}
if (errors.length) console.log("page errors:", errors);
await browser.close();
console.log(ok ? "e2e OK" : "e2e FAILED");
process.exit(ok ? 0 : 1);
