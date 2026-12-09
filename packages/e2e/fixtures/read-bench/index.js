import { Pod, fsWorker, netWorker } from "/sdk/index.js";
// The read benchmark (tests/read-bench.spec.ts): a host-only pod on the real FS Worker, net Worker and host-exec Worker;
// a generated tree of ?files=<n> files (gen.js), then host node reading all of it (read.js), ?runs=<n> times, with
// readFileSync and with fs.promises.readFile 16 at a time. ?packs=0|1: the workspace's packs (else the browser's
// default). ?migrate=1: the tree written with packs off, then the pod opened again with the default, its small files
// moved into packs in the background (the time it took, and how long the page's requests waited meanwhile) before
// the reads. ?stats=1: host-exec's stats of each read.
const q = new URLSearchParams(location.search);
const files = Number(q.get("files") ?? 10000), runs = Number(q.get("runs") ?? 1), packs = q.get("packs"), migrate = q.get("migrate") === "1";
const podId = "read-bench-" + Date.now();
const logs = [];
const onLog = (level, text) => logs.push(level + " " + text);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function boot(packsOption) {
  let fsa;
  const workspace = { localPaths: [], ...(packsOption !== null ? { packs: packsOption === "1" } : {}) };
  const pod = await Pod.boot({
    guest: false,
    executionOrigin: false,
    engine: {
      fs: async () => (fsa = await fsWorker("/pkg/fs-worker/dist/worker.js", { podId, workspace, shares: ["webpod-home", "webpod-tmp"] }, { onLog })),
      net: netWorker("/pkg/net-worker/dist/worker.js", { onLog }),
      onLog,
    },
    hostExec: { node: true, workerUrl: "/host-exec/dist/worker.js", onLog },
  });
  const stats = async () => fsa.worker.request({ type: "stats" }, (m) => m.type === "stats");
  return { pod, stats };
}
async function main() {
  const out = { files, packs, migrate, runs: [] };
  let { pod, stats } = await boot(migrate ? "0" : packs);
  try {
    for (const name of ["gen.js", "read.js"]) await pod.fs.writeFile("/workspace/" + name, await (await fetch("./" + name)).text());
    const t0 = performance.now();
    const g = await pod.exec("node", ["gen.js", "tree", String(files)], { cwd: "/workspace" });
    out.gen = { ms: Math.round(performance.now() - t0), code: g.code, out: g.stdout.trim(), err: g.stderr.slice(-300) };
    // (its writes synced: the FS Worker syncs every second)
    await sleep(3000);
    if (migrate) {
      await pod.dispose();
      ({ pod, stats } = await boot(packs));
      const t1 = performance.now();
      // The page's requests meanwhile, a stat every 50 ms: how long one waits for a step.
      const waits = [];
      let probing = true;
      const probe = (async () => {
        for (; probing; await sleep(50)) {
          const t = performance.now();
          await pod.fs.stat("/workspace/gen.js");
          waits.push(performance.now() - t);
        }
      })();
      let s;
      for (let last = -1, same = 0; same < 3 && performance.now() - t1 < 600000; await sleep(1000)) {
        s = await stats();
        const n = s.migrated?.workspace ?? 0;
        same = n === last && s.workspace?.removing === 0 && logs.some((l) => l.includes("small files moved into packs")) ? same + 1 : 0;
        last = n;
      }
      probing = false;
      await probe;
      waits.sort((a, b) => a - b);
      const at = (p) => Math.round(waits[Math.min(waits.length - 1, Math.floor(waits.length * p))] * 10) / 10;
      out.migrated = { files: s?.migrated?.workspace ?? 0, ms: Math.round(performance.now() - t1), statMs: { n: waits.length, p50: at(0.5), p99: at(0.99), max: at(1) }, log: logs.filter((l) => l.includes("into packs")) };
    }
    const env = q.get("stats") ? { WEBPOD_HOST_STATS: "1" } : {};
    for (let i = 0; i < runs; i++) {
      for (const how of [["sync"], ["async", "16"]]) {
        const from = logs.length;
        const r = await pod.exec("node", ["read.js", "tree", ...how], { cwd: "/workspace", env });
        const traces = logs.slice(from).filter((l) => l.includes("stats {")).map((l) => l.slice(l.indexOf("stats {") + 6));
        out.runs.push({ ...(r.code === 0 ? JSON.parse(r.stdout) : { code: r.code, err: r.stderr.slice(-300) }), ...(traces.length ? { stats: JSON.parse(traces.at(-1)) } : {}) });
      }
    }
  } finally {
    await pod.dispose();
  }
  return out;
}
window.__readBench = main().catch((e) => ({ error: String(e?.stack ?? e), logs: logs.slice(-20) }));
