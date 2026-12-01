// Mock host node Worker (@webpodjs/host-exec protocol 1, src/host-exec/protocol.ts) for the
// controller's tests. argv: [execPath, "-e", JSON list of actions] (see run()), or npm's cli.
import { parentPort, workerData } from "node:worker_threads";
import { PipeReader, PipeWriter, createPipe } from "../../dist/host-exec/pipe.js";

const te = new TextEncoder();
const td = new TextDecoder();
let boot = null;

parentPort.on("message", (m) => {
  if (m.type === "boot") {
    if (workerData?.failBoot) return parentPort.postMessage({ type: "error", message: "boot failed (mock)" });
    boot = m;
    parentPort.postMessage({ type: "booted", mounts: m.mounts.map((x) => x.prefix), tree: !!m.tree });
  } else if (m.type === "start") {
    void run(m).catch((e) => parentPort.postMessage({ type: "error", message: String(e?.stack ?? e) }));
  }
});

async function run(m) {
  const report = (x, t) => (m.port ? m.port.postMessage(x, t) : parentPort.postMessage(x, t));
  const out = (fd, s) => report({ type: "out", fd, data: te.encode(s) });
  const exit = (code) => report({ type: "exit", code, signal: null });
  if (m.argv[1]?.endsWith("npm-cli.js")) {
    out(1, "npm " + m.argv.slice(2).join(" ") + "\n");
    return exit(0);
  }
  if (m.argv[1] !== "-e") {
    out(2, "mock: unknown argv " + JSON.stringify(m.argv) + "\n");
    return exit(9);
  }
  const pids = new Int32Array(boot.pids);
  for (const a of JSON.parse(m.argv[2])) {
    const [op, ...x] = a;
    if (op === "out") out(x[0], x[1]);
    else if (op === "exit") return exit(x[0]);
    else if (op === "info") out(1, JSON.stringify({ pid: m.pid, ppid: m.ppid, cwd: m.cwd, uid: m.uid, env: m.env, argv: m.argv, mounts: boot.mounts.map((b) => b.prefix), gen: boot.mounts[0].session.gen, net: !!boot.net, events: !!boot.mounts[0].events, wasm: Object.keys(boot.wasmModules ?? {}) }) + "\n");
    else if (op === "cat") {
      const r = m.stdin ? new PipeReader(m.stdin) : null;
      const buf = new Uint8Array(4096);
      for (let n; r && (n = r.read(buf)) > 0; ) report({ type: "out", fd: 1, data: buf.slice(0, n) });
    } else if (op === "wasm") parentPort.postMessage({ type: "wasm-module", key: x[0], module: new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])) });
    else if (op === "fallback") return report({ type: "fallback", reason: x[0], rerun: x[1] });
    else if (op === "hang") return;
    else if (op === "listen") {
      // tcp_wrap's listen: blocks on ctl for the controller's answer.
      const ctl = new Int32Array(boot.ctl, 0, 2);
      Atomics.store(ctl, 0, 0);
      parentPort.postMessage({ type: "listen", address: x[0], port: x[1], uid: m.uid ?? 0 });
      while (Atomics.load(ctl, 0) === 0) Atomics.wait(ctl, 0, 0);
      const n = new DataView(boot.ctl).getUint32(8, true);
      out(1, td.decode(new Uint8Array(boot.ctl, 12, n).slice()) + "\n");
    } else if (op === "unlisten") parentPort.postMessage({ type: "unlisten", req: x[0] });
    else if (op === "sleep") await new Promise((r) => setTimeout(r, x[0]));
    else if (op === "crash") return parentPort.postMessage({ type: "error", message: x[0] });
    else if (op === "spawn") {
      const c = x[0], pid = Atomics.add(pids, 0, 1), ch = new MessageChannel();
      const stdin = c.runner === "node" ? createPipe(1 << 12) : null;
      parentPort.postMessage({ type: "spawn", pid, ppid: m.pid, runner: c.runner, file: c.file ?? "node", argv: c.argv, env: c.env ?? {}, cwd: c.cwd ?? m.cwd, stdio: c.stdio ?? ["pipe", "pipe", "pipe"], stdin, port: ch.port2 }, [ch.port2]);
      if (c.input !== undefined) {
        if (stdin) { const w = new PipeWriter(stdin); await w.write(te.encode(c.input)); w.close(); }
        else { ch.port1.postMessage({ type: "stdin", data: te.encode(c.input) }); ch.port1.postMessage({ type: "stdin-end" }); }
      } else if (stdin) new PipeWriter(stdin).close();
      else ch.port1.postMessage({ type: "stdin-end" });
      if (c.kill) setTimeout(() => (c.runner === "node" ? parentPort.postMessage({ type: "kill", pid, signal: "SIGTERM" }) : ch.port1.postMessage({ type: "kill", signal: "SIGTERM" })), c.kill);
      const got = { 1: "", 2: "" };
      const st = await new Promise((resolve) => {
        ch.port1.on("message", (r) => { if (r.type === "out") got[r.fd] += td.decode(r.data); else if (r.type === "exit") resolve(r); });
        if (c.kill && c.runner === "node") setTimeout(() => resolve({ code: null, signal: "SIGTERM" }), c.kill + 50);
      });
      ch.port1.close();
      parentPort.postMessage({ type: "reap", pid });
      out(1, JSON.stringify({ pid, code: st.code, signal: st.signal, stdout: got[1], stderr: got[2] }) + "\n");
    } else if (op === "spawnSync") {
      const c = x[0], pid = Atomics.add(pids, 0, 1), ctl = new Int32Array(boot.ctl, 0, 2);
      Atomics.store(ctl, 0, 0);
      parentPort.postMessage({ type: "spawnSync", pid, ppid: m.pid, runner: c.runner, file: c.file ?? "node", argv: c.argv, env: c.env ?? {}, cwd: m.cwd, stdio: c.stdio ?? ["pipe", "pipe", "pipe"], stdin: null, input: c.input === undefined ? null : te.encode(c.input), timeout: c.timeout, maxBuffer: c.maxBuffer });
      while (Atomics.load(ctl, 0) === 0) Atomics.wait(ctl, 0, 0);
      const dv = new DataView(boot.ctl), u8 = new Uint8Array(boot.ctl, 8);
      const jl = dv.getUint32(8, true), res = JSON.parse(td.decode(u8.slice(4, 4 + jl)));
      const got = { 1: "", 2: "" }, inh = [];
      let o = 4 + jl;
      for (const [k, n] of res.segs) { const s = td.decode(u8.slice(o, o + n)); o += n; if (k > 0) got[k] += s; else inh.push([-k, s]); }
      for (const [fd, s] of inh) out(fd, s);
      out(1, JSON.stringify({ status: res.status, signal: res.signal, error: res.error ?? null, stdout: got[1], stderr: got[2] }) + "\n");
    }
  }
  exit(0);
}
