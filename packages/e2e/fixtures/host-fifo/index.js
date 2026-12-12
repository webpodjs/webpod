//: FIFOs (named pipes) between host processes (host-exec's src/fifo.js) in a host-only pod: the host shell's mkfifo,
// its redirections and builtins, node's fs, open(2)'s waits and O_NONBLOCK as Linux's. window.__hostFifo: what each did.
import { Pod, fsWorker, netWorker } from "/sdk/index.js";

const params = new URLSearchParams(location.search);
const podId = params.get("pod") ?? "host-fifo-" + Date.now();
const logs = [];
const onLog = (level, text) => logs.push(level + " " + text);
const node = (js) => ["-e", js];

async function run() {
  const pod = await Pod.boot({
    guest: false,
    executionOrigin: false,
    engine: {
      fs: () => fsWorker("/pkg/fs-worker/dist/worker.js", { podId, workspace: { localPaths: [] }, shares: ["webpod-home", "webpod-tmp"] }, { onLog }),
      net: netWorker("/pkg/net-worker/dist/worker.js", { onLog }),
      onLog,
    },
    hostExec: { node: true, workerUrl: "/host-exec/dist/worker.js", onLog, defaultTools: false },
  });
  const out = {};
  const sh = async (script) => { const r = await pod.exec("sh", ["-c", script], { cwd: "/workspace" }); return { code: r.code, stdout: r.stdout, stderr: r.stderr }; };
  try {
    out.make = await sh("mkfifo f && test -p f && echo fifo; mkfifo f; mkfifo -m 600 g && node -e 'console.log((require(\"fs\").statSync(\"g\").mode & 0o777).toString(8))'");
    // The shell's own: a background job writes, a builtin reads (one process: neither waits holding it).
    out.builtins = await sh("echo hello > f & cat f; wait");
    // Another process writes (node), the shell's cat reads; the other way round; a node reader of a node writer.
    out.nodeWrites = await sh("node -e 'require(\"fs\").writeFileSync(\"f\", \"from node\\n\")' & cat f; wait");
    out.nodeReads = await sh("node -e 'process.stdout.write(require(\"fs\").readFileSync(\"f\", \"utf8\"))' & echo to node > f; wait");
    // The same two, again and again: a reader's open that comes while a writer waits for it lets the writer go on, which
    // can open, write and close before the reader's open is done; the reader then reads what was written, and EOF. (A
    // reader's open that looked for a writer after counting itself waited for good.)
    out.race = { reads: 0, writes: 0 };
    for (const [k, script, want] of [["reads", "node -e 'process.stdout.write(require(\"fs\").readFileSync(\"f\", \"utf8\"))' & echo to node > f; wait", "to node\n"], ["writes", "node -e 'require(\"fs\").writeFileSync(\"f\", \"from node\\n\")' & cat f; wait", "from node\n"]]) {
      for (let i = 0; i < 25; i++) {
        const r = await Promise.race([sh(script), new Promise((res) => setTimeout(() => res(null), 20000))]);
        if (!r) { out.race[k] = "hung after " + out.race[k]; break; }
        if (r.code === 0 && r.stdout === want) out.race[k]++;
      }
    }
    const reader = pod.exec("node", node("const fs = require('fs'); let s = ''; const fd = fs.openSync('f', 'r'); const b = Buffer.alloc(4); for (let n; (n = fs.readSync(fd, b, 0, 4, null)) > 0; ) s += b.toString('utf8', 0, n); console.log(JSON.stringify(s))"), { cwd: "/workspace" });
    const writer = await pod.exec("node", node("const fs = require('fs'); const fd = fs.openSync('f', 'w'); for (let i = 0; i < 3; i++) fs.writeSync(fd, 'line ' + i + '\\n'); fs.closeSync(fd)"), { cwd: "/workspace" });
    out.nodeToNode = { writer: writer.code, reader: (await reader).stdout.trim() };
    // A program's stdin of a FIFO (the shell feeds it), its stdout into one.
    out.stdin = await sh("echo piped > f & node -e 'process.stdin.pipe(process.stdout)' < f; wait");
    out.stdout = await sh("node -e 'console.log(\"out of node\")' > f & cat f; wait");
    // O_NONBLOCK: write-only without a reader is ENXIO, read-only does not wait (and reads the end: no writer);
    // read-write never waits; the last reader gone, a write is EPIPE.
    out.nonblock = (await pod.exec("node", node([

      "const fs = require('fs'), { O_WRONLY, O_RDONLY, O_RDWR, O_NONBLOCK } = fs.constants, r = {};",
      "try { fs.openSync('f', O_WRONLY | O_NONBLOCK); r.w = 'opened'; } catch (e) { r.w = e.code; }",
      "const rd = fs.openSync('f', O_RDONLY | O_NONBLOCK); r.read = fs.readSync(rd, Buffer.alloc(8), 0, 8, null); fs.closeSync(rd);",
      "const both = fs.openSync('f', O_RDWR), w = fs.openSync('f', O_WRONLY);",
      "fs.writeSync(w, 'x'); r.self = fs.readSync(both, Buffer.alloc(8), 0, 8, null);",
      "fs.closeSync(both);",
      "try { fs.writeSync(w, 'y'); r.epipe = 'written'; } catch (e) { r.epipe = e.code; }",
      "r.stat = fs.fstatSync(w).isFIFO();",
      "console.log(JSON.stringify(r));",
    ].join("\n")), { cwd: "/workspace" })).stdout.trim();
    // What is in a FIFO no end has open is gone; its node stays (a file of the workspace).
    out.after = await sh("test -p f && echo still; cat f & echo again > f; wait");
  } finally {
    await pod.dispose();
  }
  return out;
}

window.__hostFifo = run().catch((e) => ({ error: String(e?.stack ?? e), logs }));
window.__hostFifo.then((r) => { document.getElementById("out").textContent = JSON.stringify(r, null, 2); });
