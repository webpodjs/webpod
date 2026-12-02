//: the SDK's hostExec controller with @webpodjs/host-exec's real node Worker. The FS Worker's host sessions
// stand in as host-exec's in-memory 9P server (test/p9-mem.js); the guest is the SDK's memory backend.
// Runs host-exec's cases (test/cases.js) through pod.exec and times host process starts.
// window.__hostExec: { status, results: [{ name, code, signal, stdout, stderr, runner, ms }], timing, ... }.
import { Pod, initRing } from "/sdk/index.js";
import { createMemoryBackend } from "/sdk/testing/index.js";
import { cases } from "/host-exec/test/cases.js";

const CAP = 2 << 20, REQ = 0, REP = 256 + CAP, GEN = 2 * (256 + CAP);
const workerUrl = "/host-exec/dist/worker.js";

/** host-exec's 9P server, seeded with every case's files (its root is the mount's, /workspace). */
async function memoryServer(list) {
  const fsw = new Worker("/host-exec/test/p9-mem.js", { type: "module" });
  const reply = (type) =>
    new Promise((resolve, reject) => {
      const h = ({ data }) => {
        if (data.type !== type && data.type !== "error") return;
        fsw.removeEventListener("message", h);
        data.type === "error" ? reject(new Error(data.message)) : resolve(data);
      };
      fsw.addEventListener("message", h);
    });
  const files = {}, dirs = [];
  for (const c of list) {
    dirs.push("/" + c.name);
    for (const [p, text] of Object.entries(c.files ?? {})) files["/" + c.name + "/" + p] = text;
  }
  const seeded = reply("seeded");
  fsw.postMessage({ type: "seed", files, dirs });
  await seeded;
  let chain = Promise.resolve();
  const opened = [];
  const sessions = {
    workspace: "/workspace",
    open(client, identity) {
      opened.push({ client, identity });
      const p = chain.then(async () => {
        const memory = new SharedArrayBuffer(GEN + 64);
        initRing(memory, REQ, CAP);
        initRing(memory, REP, CAP);
        const done = reply("attached");
        // The change events (fs.watch), as the FS Worker's host sessions have them.
        const events = new MessageChannel();
        fsw.postMessage({ type: "attach", memory, req: REQ, rep: REP, gen: GEN, events: events.port1, eventSeq: GEN + 4 }, [events.port1]);
        await done;
        // p9-mem has no detach: the session stays until the page goes.
        return { client, memory, req: REQ, rep: REP, gen: GEN, eventSeq: GEN + 4, events: events.port2, close() {} };
      });
      chain = p.then(() => {}, () => {});
      return p;
    },
  };
  return { sessions, opened, close: () => fsw.terminate() };
}

async function boot(server, hostExec) {
  const mem = createMemoryBackend();
  await mem.fs.mkdir("/workspace", { recursive: true });
  // The guest's shell, which a host process's spawn of a program it has not got looks for there first (guest-which):
  // the memory backend runs it as any command it has no builtin of (127, "not found"), a shell's answer to one.
  await mem.fs.mkdir("/bin", { recursive: true });
  await mem.fs.writeFile("/bin/sh", "", { mode: 0o755 });
  // ... and the cases' directories, a guest child's cwd.
  for (const c of list) await mem.fs.mkdir("/workspace/" + c.name, { recursive: true });
  const backend = { fs: mem.fs, spawn: (r) => mem.spawn(r), dispose: () => mem.dispose(), hostSessions: server.sessions };
  const sources = new URLSearchParams(location.search).get("sources") === "0" ? { sources: false } : {};
  return Pod.boot({ backend, hostExec: { node: true, workerUrl, ...sources, ...hostExec } });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = document.getElementById("out");
const only = new URLSearchParams(location.search).get("only")?.split(",");
// The guest shim's cases (shim: tty, control messages) and the runtime fallbacks are the Worker's, not pod.spawn's.
const sdkCases = cases.filter((c) => !c.shim && !c.fallback);
const list = (only ? sdkCases.filter((c) => only.includes(c.name)) : sdkCases);

async function main() {
  if (!crossOriginIsolated) throw new Error("the page is not cross-origin isolated");
  const server = await memoryServer(list);
  // maxThreads 6: processes report min(cores, maxProcesses - 2, maxThreads / 2) CPUs, here min(cores, 3), host-exec's
  // harness's 3 (case os-cpus). No case runs more than two threads at once.
  const pod = await boot(server, { maxThreads: 6 });
  const status = pod.hostExec.status;
  const events = [];
  pod.hostExec.on("fallback", (e) => events.push(e));
  const results = [];
  for (const c of list) {
    const t0 = performance.now();
    const p = pod.spawn("node", c.args, { cwd: "/workspace/" + c.name, env: c.env, stdin: c.stdin ?? "" });
    const [stdout, stderr, st] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exit]);
    results.push({ name: c.name, ...st, stdout, stderr, runner: p.runner, ms: Math.round(performance.now() - t0) });
    out.textContent = results.map((x) => x.name + " " + x.code + " " + x.ms + " ms").join("\n");
  }
  // Starts: node -e 0, from the warm pool (after it refilled) and cold (pool 0).
  const timeOne = async (p) => {
    const t0 = performance.now();
    const r = await p.exec("node", ["-e", "0"]);
    if (r.code !== 0) throw new Error("node -e 0: " + r.code + " " + r.stderr);
    return Math.round(performance.now() - t0);
  };
  const warm = [];
  for (let i = 0; i < 5; i++) {
    await sleep(1500);
    warm.push(await timeOne(pod));
  }
  const npm = await pod.exec("npm", ["--version"]);
  const routed = pod.spawn("node", ["--inspect", "-e", "0"]).runner;
  await pod.dispose();
  const coldPod = await boot(server, { pool: 0 });
  const cold = [];
  for (let i = 0; i < 5; i++) cold.push(await timeOne(coldPod));
  // Processes past maxProcesses wait for a slot.
  const limited = await boot(server, { pool: 0, maxProcesses: 1 });
  const t0 = performance.now();
  const both = await Promise.all([limited.exec("node", ["-e", "setTimeout(() => console.log('a'), 300)"]), limited.exec("node", ["-p", "'b'"])]);
  const limitMs = Math.round(performance.now() - t0);
  await coldPod.dispose();
  await limited.dispose();
  server.close();
  return { status, cores: navigator.hardwareConcurrency, results, events, timing: { warm, cold }, npm: { code: npm.code, stderr: npm.stderr.slice(0, 300) }, routed, limit: { out: both.map((r) => r.stdout), ms: limitMs }, opened: server.opened.length };
}

window.__hostExec = main().catch((e) => ({ error: String(e?.stack ?? e) }));
