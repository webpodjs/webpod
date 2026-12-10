//: Pod.boot({ waitFor: "workspace" }) (docs/design/staged-boot.md): a host-only pod on the real FS Worker, net Worker and
// host-exec's node Worker, in this page or in the fixture's execution origin (?exec=1). window.__stage(options): what
// worked before the host stage was done, and after.
import { Pod } from "/sdk/index.js";

const params = new URLSearchParams(location.search);
const exec = params.get("exec") === "1" ? `http://127.0.0.1:${Number(location.port) + 5}/sdk/exec-frame.html` : undefined;
const logs = [];
const onLog = (level, text) => logs.push(level + " " + text);
const err = (e) => ({ code: e?.code ?? null, message: String(e?.message ?? e) });

window.__stage = async ({ waitFor = "workspace", netUrl = "/pkg/net-worker/dist/worker.js" } = {}) => {
  const podId = "ws-stage-" + Date.now();
  const out = {};
  let pod;
  try {
    pod = await Pod.boot({
      guest: false,
      executionOrigin: exec ?? false,
      waitFor,
      engine: {
        fs: { url: "/pkg/fs-worker/dist/worker.js", init: { podId, workspace: { localPaths: [] }, shares: ["webpod-home", "webpod-tmp"] }, options: { onLog } },
        net: { url: netUrl, options: { onLog } },
        onLog,
      },
      hostExec: { node: true, workerUrl: "/host-exec/dist/worker.js", onLog },
    });
  } catch (e) {
    return { boot: err(e), logs: logs.slice(-5) };
  }
  try {
    out.status = pod.hostExec.status.node;
    // The workspace, at once: a recursive watch, a write, a read.
    const seen = [];
    const watcher = await pod.fs.watch("/workspace", (events) => seen.push(...events.map((e) => e.path)), { recursive: true });
    await pod.fs.mkdir("/workspace/sub", { recursive: true });
    await pod.fs.writeFile("/workspace/sub/page.txt", "from the page");
    out.read = await pod.fs.readFile("/workspace/sub/page.txt", "utf8");
    // A host process asked for now: it starts once the host stage is done.
    const node = pod.spawn("node", ["-e", "require('fs').writeFileSync('/workspace/sub/host.txt', 'from node'); console.log(process.version)"]);
    out.runnerAtSpawn = node.runner ?? null;
    const host = await pod.ready.host.then(() => "ready", err);
    out.host = host;
    out.statusAfter = pod.hostExec.status.node;
    out.node = { code: (await node.exit).code, stdout: await new Response(node.stdout).text(), runner: node.runner };
    out.hostFile = await pod.fs.readFile("/workspace/sub/host.txt", "utf8");
    for (let i = 0; i < 50 && !seen.includes("/workspace/sub/host.txt"); i++) await new Promise((r) => setTimeout(r, 50));
    out.seen = [...new Set(seen)].filter((p) => p.startsWith("/workspace/sub")).sort();
    await watcher.close();
    out.timeline = exec ? null : (pod.backend.timeline ?? []).map((e) => e.event).filter((e) => /ready/.test(e));
  } catch (e) {
    out.error = err(e);
  }
  out.after = await pod.fs.readFile("/workspace/sub/page.txt", "utf8").catch((e) => e.code);
  await pod.dispose();
  return out;
};
