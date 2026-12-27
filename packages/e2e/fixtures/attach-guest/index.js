//: Pod.boot({ guest: "on-demand" }) (docs/design/attach-guest.md): a host-only pod on the staged images/base, engine,
// FS Worker and net Worker, then pod.attachGuest() boots its guest into it while a host server runs; in this page or in
// the fixture's execution origin (?exec=1). window.__attach: what worked before the attach, and after.
import { Pod } from "/sdk/index.js";

const q = new URLSearchParams(location.search);
const exec = q.get("exec") === "1" ? `http://127.0.0.1:${Number(location.port) + 5}/sdk/exec-frame.html` : false;
const logs = [];
const onLog = (level, text) => logs.push(level + " " + text);
const err = (e) => ({ code: e?.code ?? null, message: String(e?.message ?? e) });
const out = document.getElementById("out");

window.__attach = (async () => {
  const podId = q.get("pod") ?? "attach-" + Date.now();
  const init = { podId, imageUrl: "/images/base/root.erofs", manifestUrl: "/images/base/root.erofs.wpim", dataSize: 2 ** 31, workspace: { localPaths: [] }, shares: ["webpod-home", "webpod-tmp"] };
  const r = { logs };
  let pod;
  try {
    const t0 = performance.now();
    pod = await Pod.boot({
      guest: "on-demand",
      executionOrigin: exec,
      engine: { manifestUrl: "/engine/engine-manifest.json", fs: { url: "/fs-worker/worker.js", init }, net: { url: "/net-worker/worker.js" }, onLog },
      hostExec: { node: true, workerUrl: "/host-exec/dist/worker.js", onLog, defaultTools: false },
    });
    r.bootMs = Math.round(performance.now() - t0);
  } catch (e) {
    r.boot = err(e);
    return r;
  }
  try {
    r.atBoot = { guestState: pod.guestState, guest: pod.config.guest };
    const needs = [];
    pod.hostExec.on("needsguest", (e) => needs.push(e.argv[0] + ": " + e.reason));
    // A host server, running before and after the attach.
    await pod.fs.writeFile("/workspace/server.js", "require('http').createServer((q, s) => s.end('from host ' + q.url)).listen(3000, () => console.log('up'))");
    const server = pod.spawn("node", ["server.js"], { cwd: "/workspace" });
    await server.stdout.getReader().read();
    r.before = {
      // (a program only the guest has: uname, a host shell's builtin from 0.7.0, runs on the host)
      apk: await pod.exec("apk", ["--version"]).then((x) => x.stdout, err),
      fetch: await (await pod.fetch("http://localhost:3000/a")).text(),
      needs: needs.slice(),
    };
    const states = [];
    pod.on("guest-state", (s) => states.push(s));
    const t1 = performance.now();
    await pod.attachGuest();
    r.attachMs = Math.round(performance.now() - t1);
    r.states = states;
    r.after = {
      guestState: pod.guestState,
      uname: (await pod.exec("uname", [])).stdout,
      sh: (await pod.exec("sh", ["-c", "echo $((1+2)) $(cat /etc/alpine-release | cut -c1-2)"])).stdout,
      // the host server, still there: from the page and from the guest
      fetch: await (await pod.fetch("http://localhost:3000/b")).text(),
      guestToHost: (await pod.exec("wget", ["-qO-", "http://localhost:3000/c"])).stdout,
      // a host process started now: its child that only the guest runs is the guest's
      hostChild: (await pod.exec("node", ["-e", "console.log(require('child_process').execSync('uname').toString().trim())"], { cwd: "/workspace" })).stdout,
    };
    await server.kill("SIGTERM");
  } catch (e) {
    r.error = err(e);
  }
  await pod.dispose();
  out.textContent = JSON.stringify(r, null, 2);
  return r;
})();
