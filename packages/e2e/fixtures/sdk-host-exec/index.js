//: the SDK's hostExec controller with @webpodjs/host-exec's real node Worker. The FS Worker's host sessions
// stand in as host-exec's in-memory 9P server (test/p9-mem.js); the guest is the SDK's memory backend.
// Runs host-exec's cases (test/cases.js) through pod.exec and times host process starts.
// window.__hostExec: { status, results: [{ name, code, signal, stdout, stderr, runner, ms }], timing, ... }.
import { Pod, initRing } from "/sdk/index.js";
import { createMemoryBackend } from "/sdk/testing/index.js";
import { cases } from "/host-exec/test/cases.js";

const CAP = 2 << 20, REQ = 0, REP = 256 + CAP, GEN = 2 * (256 + CAP);
const workerUrl = "/host-exec/dist/worker.js";

/** One of host-exec's in-memory 9P servers (test/p9-mem.js), seeded with files and dirs: { open(client), close }. */
async function p9mem(files, dirs) {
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
  const seeded = reply("seeded");
  fsw.postMessage({ type: "seed", files, dirs });
  await seeded;
  let chain = Promise.resolve(), n = 0;
  const open = (client) => {
    const p = chain.then(async () => {
      const memory = new SharedArrayBuffer(GEN + 64);
      initRing(memory, REQ, CAP);
      initRing(memory, REP, CAP);
      const done = reply("attached");
      // The change events (fs.watch), as the FS Worker's host sessions have them.
      const events = new MessageChannel();
      const id = "s" + ++n;
      fsw.postMessage({ type: "attach", memory, req: REQ, rep: REP, gen: GEN, client: id, events: events.port1, eventSeq: GEN + 4 }, [events.port1]);
      await done;
      // Its end with its process's: every session the page ever opened would otherwise get each
      // change's generation bump and events, a write of a later case the slower the more processes ran before it.
      return { client, memory, req: REQ, rep: REP, gen: GEN, eventSeq: GEN + 4, events: events.port2, close: () => fsw.postMessage({ type: "detach", client: id }) };
    });
    chain = p.then(() => {}, () => {});
    return p;
  };
  return { open, close: () => fsw.terminate() };
}

/**
 * The FS Worker's host sessions: /workspace, a server seeded with every case's files (its root is the mount's), and a
 * /tmp share of its own (node-fast's webpod-tmp: the cases copy between the two, fs-cp-mounts).
 */
async function memoryServer(list) {
  const files = {}, dirs = [];
  for (const c of list) {
    dirs.push("/" + c.name);
    for (const [p, text] of Object.entries(c.files ?? {})) files["/" + c.name + "/" + p] = text;
  }
  const [workspace, tmp] = await Promise.all([p9mem(files, dirs), p9mem({}, [])]);
  const opened = [];
  const sessions = {
    workspace: "/workspace",
    open(client, identity) {
      opened.push({ client, identity });
      return workspace.open(client);
    },
    shares: [{ prefix: "/tmp", open: (client) => tmp.open(client) }],
  };
  return { sessions, opened, close: () => (workspace.close(), tmp.close()) };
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

/** host-exec's dist/wpm-files.json as a read-only tree at the npm tree's path (host-exec's test/page.js wpmTree). */
async function wpmTree() {
  const files = await (await fetch("/host-exec/dist/wpm-files.json")).json(), enc = new TextEncoder(), parts = [];
  const u32 = (n) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };
  for (const [f, text] of Object.entries(files)) {
    const p = enc.encode("/usr/local/lib/node_modules/@webpodjs/wpm/" + f), data = enc.encode(text);
    parts.push(u32(p.length), p, u32(f.startsWith("bin/") ? 0o100755 : 0o100644), u32(data.length), data);
  }
  const out = new Uint8Array(parts.reduce((n, b) => n + b.length, 0));
  let o = 0;
  for (const b of parts) { out.set(b, o); o += b.length; }
  return out.buffer;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = document.getElementById("out");
const only = new URLSearchParams(location.search).get("only")?.split(",");
// &loops=1: the cases of a thousand processes (loop), which run without the others (tests/host-exec-loops.spec.ts).
const loops = new URLSearchParams(location.search).get("loops") === "1";
// The guest shim's cases (shim: tty, control messages) and the runtime fallbacks are the Worker's, not pod.spawn's; the
// files a page has not got (missingAssets), host-exec's harness's; a podCa case's CA file is the harness's (the SDK's
// controller reads the pod's from the guest: packages/sdk's tests); a case's trees (addTree's) want a pod of their own,
// as the harness gives them (pod.hostExec.addTree has its own: packages/sdk's tests, tests/exec-origin.spec.ts); a
// guest's terminal (guestPty: node-pty's) is the harness's stand-in, which the memory backend has not (a real one's:
// tests/host-pty.spec.ts). A case with --expose-internals (internals) is the harness's too: pod.spawn's routes run such a
// node in the guest.
const sdkCases = cases.filter((c) => !c.shim && !c.fallback && !c.missingAssets && !c.podCa && !c.trees && !c.guestPty && !c.internals && !!c.loop === loops);
const list = (only ? sdkCases.filter((c) => only.includes(c.name)) : sdkCases);

async function main() {
  if (!crossOriginIsolated) throw new Error("the page is not cross-origin isolated");
  const server = await memoryServer(list);
  // maxThreads 6: processes report min(cores, maxProcesses - 2, maxThreads / 2) CPUs, here min(cores, 3), host-exec's
  // harness's 3 (case os-cpus). No case runs more than two threads at once. The tools-* cases' wpm in the tree and
  // memory budget, as host-exec's harness has them (test/page.js, test/harness.js).
  const pod = await boot(server, { maxThreads: 6, tree: await wpmTree(), memoryBudgetMB: 300, memoryWaitMs: 1500 });
  const status = pod.hostExec.status;
  const events = [];
  pod.hostExec.on("fallback", (e) => events.push(e));
  const results = [];
  for (const c of list) {
    const t0 = performance.now();
    // A case's ipc: messages sent on the process's IPC channel (pod.spawn's ipc), what it sends back collected, and
    // "end" once the channel ended.
    const p = pod.spawn("node", c.args, { cwd: "/workspace/" + c.name, env: c.env, stdin: c.stdin ?? "", ...(c.ipc ? { ipc: true } : {}) });
    const got = [];
    if (c.ipc && p.ipc) {
      p.ipc.on("message", (m) => got.push(m));
      p.ipc.on("disconnect", () => got.push("end"));
      for (const m of c.ipc) p.ipc.send(m);
    }
    const [stdout, stderr, st] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exit]);
    results.push({ name: c.name, ...st, stdout, stderr, runner: p.runner, ms: Math.round(performance.now() - t0), ...(c.ipc ? { ipc: got } : {}) });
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
  const routed = pod.spawn("node", ["--cpu-prof", "-e", "0"]).runner;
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
