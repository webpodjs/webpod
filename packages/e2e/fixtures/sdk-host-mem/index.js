//: pod.hostExec._memReport() with host-exec's real node Worker (as sdk-host-exec: its in-memory 9P server, the
// SDK's memory backend): a host process's wasm Memories (one it makes, one a package of its makes, a module's own),
// its JS heap where the engine tells it, the pre-warmed Worker's report. window.__hostMem: { report, pid, stdout }.
import { Pod, initRing } from "/sdk/index.js";
import { createMemoryBackend } from "/sdk/testing/index.js";

const CAP = 2 << 20, REQ = 0, REP = 256 + CAP, GEN = 2 * (256 + CAP);

const SCRIPT = [
  "const lib = require('memlib');",
  "const a = new WebAssembly.Memory({ initial: 16, maximum: 256, shared: true });",
  "const b = new WebAssembly.Memory({ initial: 4 });",
  "b.grow(2);",
  "// (module (memory (export \"m\") 3 5))",
  "const inst = new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 5, 4, 1, 1, 3, 5, 7, 5, 1, 1, 109, 2, 0])), {});",
  "console.log('ready');",
  "setTimeout(() => console.log(a.buffer.byteLength, b.buffer.byteLength, inst.exports.m.buffer.byteLength, lib.memory.buffer.byteLength), 4000);",
  "",
].join("\n");
const FILES = {
  "/m/mem.js": SCRIPT,
  "/m/node_modules/memlib/package.json": JSON.stringify({ name: "memlib", version: "1.0.0", main: "index.js" }),
  "/m/node_modules/memlib/index.js": "exports.memory = new WebAssembly.Memory({ initial: 8, maximum: 8 });\n",
};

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
  let chain = Promise.resolve();
  const open = (client) => {
    const p = chain.then(async () => {
      const memory = new SharedArrayBuffer(GEN + 64);
      initRing(memory, REQ, CAP);
      initRing(memory, REP, CAP);
      const done = reply("attached");
      const events = new MessageChannel();
      fsw.postMessage({ type: "attach", memory, req: REQ, rep: REP, gen: GEN, events: events.port1, eventSeq: GEN + 4 }, [events.port1]);
      await done;
      return { client, memory, req: REQ, rep: REP, gen: GEN, eventSeq: GEN + 4, events: events.port2, close() {} };
    });
    chain = p.then(() => {}, () => {});
    return p;
  };
  return { open, close: () => fsw.terminate() };
}

async function main() {
  if (!crossOriginIsolated) throw new Error("the page is not cross-origin isolated");
  const [workspace, tmp] = await Promise.all([p9mem(FILES, ["/m", "/m/node_modules", "/m/node_modules/memlib"]), p9mem({}, [])]);
  const mem = createMemoryBackend();
  await mem.fs.mkdir("/workspace/m", { recursive: true });
  const sessions = { workspace: "/workspace", open: (client) => workspace.open(client), shares: [{ prefix: "/tmp", open: (client) => tmp.open(client) }] };
  const backend = { fs: mem.fs, spawn: (r) => mem.spawn(r), dispose: () => mem.dispose(), hostSessions: sessions };
  const pod = await Pod.boot({ backend, hostExec: { node: true, workerUrl: "/host-exec/dist/worker.js" } });
  const p = pod.spawn("node", ["mem.js"], { cwd: "/workspace/m" });
  const reader = p.stdout.getReader();
  let stdout = "";
  while (!stdout.includes("ready")) {
    const { value, done } = await reader.read();
    if (done) throw new Error("the process ended: " + stdout + (await new Response(p.stderr).text()));
    stdout += new TextDecoder().decode(value);
  }
  const report = await pod.hostExec._memReport({ timeoutMs: 2000 });
  const pid = await p.pid;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    stdout += new TextDecoder().decode(value);
  }
  await p.exit;
  await pod.dispose();
  workspace.close();
  tmp.close();
  return { report, pid, stdout };
}

window.__hostMem = main().catch((e) => ({ error: String(e?.stack ?? e) }));
