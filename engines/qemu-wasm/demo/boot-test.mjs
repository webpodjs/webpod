// Boots the demo in headless Chromium and checks that an interactive shell comes up.
//   node boot-test.mjs [url] [--timeout-s 300] [--browser chromium|firefox|webkit] [--agent]
// With --agent (and ?agent=1 in the url) also checks that the guest agent's port is linked and
// that the agent sent data on its channel. With --disk (and ?disk=64M) formats, mounts, writes,
// remounts and reads back the virtio-blk disk. With --pod (and ?root=<erofs>&disk=64M&agent=1)
// checks that the guest switched to the overlay pod root, that writes land in the data disk's
// upper dir, and that the agent runs there. With --net (and ?net=1) pings the gateway answered by
// net-echo.js through the webpod netdev. With --snapshot (and ?qmp=1) writes a marker in the
// guest, snapshots, restores into a fresh engine and checks the guest continues where it was. With
// --lazy too, restores it once more with its RAM coming in as the guest runs, the chunks not in yet
// poisoned (main.js restoreLazily): the guest's files in RAM check out, its accesses waited for the
// chunks they touched, and none wrote a chunk before it was in.
import * as playwright from "playwright";

const url = process.argv[2] ?? "http://localhost:8088/";
const ti = process.argv.indexOf("--timeout-s");
const timeoutMs = (ti >= 0 ? Number(process.argv[ti + 1]) : 300) * 1000;

const bi = process.argv.indexOf("--browser");
const browserName = bi >= 0 ? process.argv[bi + 1] : "chromium";
const browser = await playwright[browserName].launch();
console.log("browser:", browserName, browser.version());
const page = await browser.newPage({ ignoreHTTPSErrors: true });
page.on("console", (m) => console.log("[console]", m.text()));
page.on("pageerror", (e) => console.log("[pageerror]", e.message));
await page.goto(url);
const isolated = await page.evaluate(() => crossOriginIsolated);
console.log("crossOriginIsolated:", isolated);
const t = Date.now();
await page.waitForFunction(() => window.__webpod?.shellMs != null || window.__webpod?.error, null, {
  timeout: timeoutMs, polling: 500 });
const st = await page.evaluate(() => window.__webpod);
console.log("state:", JSON.stringify({ ...st, log: undefined }));
if (st.log?.length) console.log("engine log:\n  " + st.log.slice(-20).join("\n  "));
if (st.error) process.exit(1);
// Inject the line as terminal input (keyboard.type mangles some shifted characters in xterm).
await page.evaluate(() => window.__term._core.coreService.triggerDataEvent("uname -a; echo sum=$((40+2))\r", true));
const screen = () => page.evaluate(() => {
  const b = window.__term.buffer.active; let s = "";
  for (let i = 0; i < b.length; i++) s += b.getLine(i).translateToString(true) + "\n";
  return s.trim();
});
let ok = false;
for (let i = 0; i < 120 && !ok; i++) {
  await page.waitForTimeout(500);
  ok = /^sum=42$/m.test(await screen());
}
console.log("---- terminal ----\n" + (await screen()).split("\n").slice(-25).join("\n"));
if (!ok) {
  console.log("FAIL: no command output");
  process.exit(1);
}
if (process.argv.includes("--agent")) {
  await page.evaluate(() =>
    window.__term._core.coreService.triggerDataEvent("ls -l /dev/virtio-ports/; pidof webpod-agent && echo agent=up\r", true));
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    await page.waitForTimeout(500);
    up = /^agent=up$/m.test(await screen()) && (await page.evaluate(() => window.__webpod.agentBytes)) > 0;
  }
  const st2 = await page.evaluate(() => window.__webpod);
  console.log("---- terminal ----\n" + (await screen()).split("\n").slice(-6).join("\n"));
  console.log("agent bytes:", st2.agentBytes, "first at", st2.agentFirstMs?.toFixed(0), "ms");
  if (!up) {
    console.log("FAIL: agent channel");
    process.exit(1);
  }
}
console.log("stats:", JSON.stringify(await page.evaluate(() => window.__stats?.())));
console.log("interactive OK after", ((Date.now() - t) / 1000).toFixed(1), "s of waiting");
const run = async (cmd, marker, timeoutS = 120) => {
  await page.evaluate((c) => window.__term._core.coreService.triggerDataEvent(c + "\r", true), cmd);
  for (let i = 0; i < timeoutS * 2; i++) {
    await page.waitForTimeout(500);
    if (new RegExp("^" + marker + "$", "m").test(await screen())) return true;
  }
  return false;
};
if (process.argv.includes("--pod")) {
  const ok = await run(
    "cat /etc/os-release | head -2; mount | grep -E ' / | /data '; echo pod > /hello.txt && sync && " +
      "ls /data/upper/ && pidof webpod-agent >/dev/null && echo pod=$((7*6))", "pod=42");
  const scr = await screen();
  console.log("---- terminal ----\n" + scr.split("\n").slice(-12).join("\n"));
  const agentBytes = await page.evaluate(() => window.__webpod.agentBytes);
  console.log("agent bytes:", agentBytes, "root reads:", JSON.stringify(await page.evaluate(() => window.__root?.stats)));
  if (!ok || !/ switch-root$/m.test(scr) || !/Alpine/.test(scr) || !/hello\.txt/.test(scr) || agentBytes <= 0) {
    console.log("FAIL: pod root");
    process.exit(1);
  }
}
if (process.argv.includes("--net")) {
  const ok = await run(
    "ip link set eth0 up && ip addr add 10.0.2.15/24 dev eth0 && ping -c 3 -W 5 10.0.2.2 && echo net=$((6*7))",
    "net=42", 60);
  console.log("---- terminal ----\n" + (await screen()).split("\n").slice(-8).join("\n"));
  console.log("net frames:", JSON.stringify(await page.evaluate(() => window.__net)));
  if (!ok) {
    console.log("FAIL: net");
    process.exit(1);
  }
}
if (process.argv.includes("--workspace")) {
  const ok = await run(
    // The guest no longer mounts 9p at boot (the SDK has the agent do it): mount it here.
    "mkdir -p /workspace && mount -t 9p -o trans=virtio,version=9p2000.L,msize=524288,cache=none,access=client,posixacl " +
      "webpod-ws /workspace; mount | grep 9p; echo from-guest > /workspace/hello.txt && mkdir -p /workspace/d && ln -s ../hello.txt /workspace/d/l && " +
      "cat /workspace/d/l && ls -la /workspace && dd if=/dev/urandom of=/workspace/big bs=64k count=32 2>/dev/null && " +
      "md5sum /workspace/big > /tmp/s && md5sum -c /tmp/s && echo ws=$((6*7))", "ws=42", 120);
  console.log("---- terminal ----\n" + (await screen()).split("\n").slice(-14).join("\n"));
  if (!ok || !/^from-guest$/m.test(await screen())) {
    console.log("FAIL: workspace");
    process.exit(1);
  }
}
if (process.argv.includes("--snapshot")) {
  // (8 MB of the guest's RAM, as files in its tmpfs, checked after each restore)
  const ok1 = await run("echo marker-$((1000+234)) > /tmp/marker; dd if=/dev/urandom of=/tmp/big bs=64k count=128 2>/dev/null; " +
    "md5sum /tmp/big > /tmp/big.md5; echo snap=ready", "snap=ready");
  const snap = await page.evaluate(async () => {
    const s = await window.__snapshot();
    window.__snap = s;
    return s.stats;
  });
  console.log("snapshot:", JSON.stringify(snap));
  // Restore into an engine Worker prepared ahead (compiled wasm, guest package fetched).
  // With --prepare the restore uses an engine Worker prepared ahead (compiled, package fetched).
  const restored = await page.evaluate(async (usePrepare) => {
    const t = performance.now();
    const worker = usePrepare ? await window.__prepare() : null;
    const prepareMs = Math.round(performance.now() - t);
    return { prepareMs, ...(await window.__restore(window.__snap, { worker })) };
  }, process.argv.includes("--prepare"));
  console.log("restore:", JSON.stringify(restored));
  const ok2 = await run("cat /tmp/marker; echo restored=$((40+2))", "restored=42", 60);
  console.log("---- terminal ----\n" + (await screen()).split("\n").slice(-6).join("\n"));
  if (!ok1 || !ok2 || !/^marker-1234$/m.test(await screen())) {
    console.log("FAIL: snapshot");
    process.exit(1);
  }
  if (process.argv.includes("--lazy")) {
    const lazy = await page.evaluate(async () => {
      const r = await window.__restore(window.__snap, { lazy: { everyMs: 20 } });
      return { ...r, chunks: window.__lazy.chunks };
    });
    console.log("lazy restore:", JSON.stringify(lazy));
    const ok3 = await run("cat /tmp/marker; md5sum -c /tmp/big.md5; echo lazy=$((40+2))", "lazy=42", 120);
    const st3 = await page.evaluate(async () => {
      await window.__lazy.promise;
      const { promise, ...s } = window.__lazy;
      return s;
    });
    console.log("lazy RAM:", JSON.stringify(st3));
    console.log("---- terminal ----\n" + (await screen()).split("\n").slice(-6).join("\n"));
    if (!ok3 || !/\/tmp\/big: OK/.test(await screen()) || !st3.done || st3.violations !== 0 || !(st3.waits > 0)) {
      console.log("FAIL: lazy restore");
      process.exit(1);
    }
  }
}
if (process.argv.includes("--disk")) {
  const t1 = Date.now();
  const ok1 = await run(
    "cat /sys/block/vda/serial; echo; mkdir -p /mnt; mke2fs /dev/vda >/dev/null && mount -t ext4 /dev/vda /mnt && " +
      "dd if=/dev/urandom of=/mnt/blob bs=1k count=2048 2>/dev/null && md5sum /mnt/blob > /tmp/sum && " +
      "echo persisted > /mnt/f && sync && umount /mnt && echo step=$((1))", "step=1");
  const ok2 = ok1 && await run(
    "mount -t ext4 /dev/vda /mnt && cat /mnt/f && md5sum -c /tmp/sum && df -h /mnt | tail -1 && echo step=$((2))", "step=2");
  const st3 = await page.evaluate(() => window.__disk?.stats);
  console.log("---- terminal ----\n" + (await screen()).split("\n").slice(-10).join("\n"));
  console.log("disk stats:", JSON.stringify(st3), "in", ((Date.now() - t1) / 1000).toFixed(1), "s");
  if (!ok2 || !/^persisted$/m.test(await screen()) || !/\/mnt\/blob: OK/.test(await screen())) {
    console.log("FAIL: disk");
    process.exit(1);
  }
}
await browser.close();
