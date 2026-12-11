import { Pod, fsWorker, netWorker } from "/sdk/index.js";
// The boot benchmark (scripts/boot-bench.mjs): a host-only pod on the real FS Worker of ?pod=<id>, its boot timed (the
// FS Worker's init log). ?gen=<n>: then a generated tree of n files (../read-bench/gen.js) written into it. ?packs=0|1:
// the workspace's packs (else the browser's default). ?migrate=1: then wait until the FS Worker says it moved what it
// moves of the store's small files into packs in this page (or 120 s).
const q = new URLSearchParams(location.search);
const podId = q.get("pod"), gen = Number(q.get("gen") ?? 0), packs = q.get("packs"), migrate = q.get("migrate") === "1";
const logs = [];
const onLog = (level, text) => logs.push(level + " " + text);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function main() {
  let fsa;
  const workspace = { localPaths: [], ...(packs !== null ? { packs: packs === "1" } : {}) };
  const t0 = performance.now();
  const pod = await Pod.boot({
    guest: false,
    executionOrigin: false,
    engine: {
      fs: async () => (fsa = await fsWorker("/pkg/fs-worker/dist/worker.js", { podId, workspace, shares: ["webpod-home", "webpod-tmp"] }, { onLog })),
      net: netWorker("/pkg/net-worker/dist/worker.js", { onLog }),
      onLog,
    },
    hostExec: { node: true, workerUrl: "/host-exec/dist/worker.js", onLog },
    waitFor: "workspace",
  });
  const out = { bootMs: Math.round(performance.now() - t0), init: logs.find((l) => / init \d/.test(l) || /^info init/.test(l)) };
  const t1 = performance.now();
  await pod.fs.readdir("/workspace");
  out.firstReaddirMs = Math.round(performance.now() - t1);
  const stats = async () => fsa.worker.request({ type: "stats" }, (m) => m.type === "stats");
  try {
    if (gen) {
      await pod.fs.writeFile("/workspace/gen.js", await (await fetch("../read-bench/gen.js")).text());
      const t = performance.now();
      const g = await pod.exec("node", ["gen.js", "tree", String(gen)], { cwd: "/workspace" });
      out.gen = { ms: Math.round(performance.now() - t), code: g.code, out: g.stdout.trim(), err: g.stderr.slice(-300) };
      await sleep(3000);
    }
    if (migrate) {
      const t = performance.now();
      // (until it says so, or nothing moved for 5 s)
      for (let last = -1, same = 0; performance.now() - t < 300000 && !logs.some((l) => /small files moved into packs|no room to move/.test(l)) && same < 10; await sleep(500)) {
        const n = (await stats()).migrated?.workspace ?? 0;
        same = n === last ? same + 1 : 0;
        last = n;
      }
      await sleep(2500);
      out.migrated = { ms: Math.round(performance.now() - t), files: (await stats()).migrated?.workspace ?? 0, log: logs.filter((l) => /into packs/.test(l)) };
    }
    const est = await navigator.storage.estimate();
    out.usageMiB = Math.round(est.usage / 2 ** 20);
  } finally {
    await pod.dispose();
  }
  return out;
}
window.__bootBench = main().catch((e) => ({ error: String(e?.stack ?? e), logs: logs.slice(-20) }));
