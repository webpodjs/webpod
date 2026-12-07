// Opens the smoke app and checks the pod: booted (from the node image's boot snapshot on a new
// profile), node runs, and the preview frame shows the server's page.
import { chromium } from "playwright";

const url = process.argv[2] ?? "http://localhost:4180/";
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  page.on("console", (m) => m.type() === "error" && console.log("[page]", m.text()));
  await page.goto(url);
  const r = await page.evaluate(async () => {
    const { pod, bootMs } = await window.__smoke;
    const node = await pod.exec("node", ["-e", "console.log(6 * 7)"]);
    return { bootMs, bootedFrom: pod.backend.bootedFrom, node: node.stdout, code: node.code };
  });
  console.log(JSON.stringify(r));
  if (r.node !== "42\n") throw new Error(`node printed ${JSON.stringify(r.node)}`);
  if (r.bootedFrom !== "snapshot") throw new Error(`booted ${r.bootedFrom}, expected the boot snapshot`);
  // The preview's frame; with the relay (SMOKE_PREVIEW=relay) the page also has the relay's hidden one.
  const frame = page.frameLocator("iframe:not([hidden])");
  await frame.locator("body").getByText("hello from the pod").waitFor({ timeout: 120_000 });
  console.log("smoke test passed");
} finally {
  await browser.close();
}
