// CPU profiles of host processes, in Playwright's Chromium: of every host process Worker from its first line to its
// exit, its self time by kind of code (node's lib, host-node.js, the Worker's and 9P's, the program's) and by function.
//   node test/run.mjs --serve 8124 --project <dir> <cmds.json> [--with-npm]     (commands with WEBPOD_HOST_PROFILE=1)
//   node test/profile.mjs 'http://localhost:8124/test/project.html?sources=indexed' out.json [title-match] [top]
// The harness keeps a profiled process's Worker 3 s after its exit (WEBPOD_HOST_PROFILE): the profile is taken then.
import fs from "node:fs";
import * as pw from "@playwright/test";
const [url, out, match = "", topN = "30"] = process.argv.slice(2);
const browser = await pw.chromium.launch();
const page = await (await browser.newContext()).newPage();
const cdp = await page.context().newCDPSession(page);
const profiles = [], sessions = new Map(), waiting = new Map();
let next = 1;
const sendTo = (sessionId, method, params = {}) => new Promise((resolve) => { const id = next++; waiting.set(id, resolve); cdp.send("Target.sendMessageToTarget", { sessionId, message: JSON.stringify({ id, method, params }) }).catch(() => resolve(null)); });
// Every Worker waits for the debugger: its profiler is on before its first line.
cdp.on("Target.attachedToTarget", async (e) => {
  sessions.set(e.sessionId, { url: e.targetInfo.url, live: true });
  await sendTo(e.sessionId, "Profiler.enable");
  await sendTo(e.sessionId, "Profiler.setSamplingInterval", { interval: 100 });
  await sendTo(e.sessionId, "Profiler.start");
  await sendTo(e.sessionId, "Runtime.runIfWaitingForDebugger");
});
cdp.on("Target.detachedFromTarget", (e) => { const s = sessions.get(e.sessionId); if (s) s.live = false; });
cdp.on("Target.receivedMessageFromTarget", (e) => { const m = JSON.parse(e.message); if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m.result ?? null); waiting.delete(m.id); } });
await cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: false });
// harness.js logs "[profile] exit <pid>" when a profiled process exits: the host process Workers still running stop.
page.on("console", async (m) => {
  const t = m.text();
  if (!t.startsWith("[profile] exit")) return;
  for (const [sid, s] of sessions) {
    if (!s.live || s.done || !s.url.includes("/dist/worker.js")) continue;
    s.done = true;
    const r = await sendTo(sid, "Profiler.stop");
    if (r?.profile) profiles.push({ title: t.slice(10), profile: r.profile });
  }
});
await page.goto(url);
await page.waitForFunction(() => window.results !== null && window.results !== undefined, null, { timeout: 30 * 60 * 1000 });
await new Promise((r) => setTimeout(r, 1000));
fs.writeFileSync(out, JSON.stringify({ results: await page.evaluate(() => window.results), profiles }));
await browser.close();

for (const { title, profile } of profiles.filter((p) => p.title.includes(match))) {
  const { nodes, samples, timeDeltas, startTime, endTime } = profile;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const self = new Map();
  for (let i = 0; i < samples.length; i++) self.set(samples[i], (self.get(samples[i]) ?? 0) + (timeDeltas[i + 1] ?? 0) / 1000);
  const kind = (n) => {
    const { url: u, functionName } = n.callFrame;
    if (!u) return functionName.startsWith("(") ? functionName : "(native)";
    if (u.startsWith("node:")) return "node lib";
    if (u.includes("/dist/host-node.js")) return "host-node.js";
    if (/\/dist\/(?:worker|p9-vfs|pipe|ro-tree|spawn-route|net-client|unix-socket|substitutes)\.js$/.test(u) || u.includes("/dist/abi/")) return "worker, 9P";
    return "program";
  };
  const kinds = new Map(), fns = new Map();
  for (const [id, ms] of self) {
    const n = byId.get(id), k = (n.callFrame.functionName || "(anon)") + " " + (n.callFrame.url.split("/").pop() || "") + ":" + n.callFrame.lineNumber;
    kinds.set(kind(n), (kinds.get(kind(n)) ?? 0) + ms);
    fns.set(k, (fns.get(k) ?? 0) + ms);
  }
  const fmt = (m, n) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => "  " + v.toFixed(0).padStart(6) + " ms  " + k).join("\n");
  console.log("== " + title + ": " + ((endTime - startTime) / 1000).toFixed(0) + " ms\n" + fmt(kinds, 20) + "\n-- self time\n" + fmt(fns, Number(topN)));
}
