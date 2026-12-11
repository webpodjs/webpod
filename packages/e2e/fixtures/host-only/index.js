//: a host-only pod (docs/design/host-only.md): Pod.boot({ guest: false }) with the real FS Worker (no disks), net Worker
// (no guest) and host-exec's node Worker; no engine, no image. window.__hostOnly: what it did, and how long it took.
import { Pod, fsWorker, netWorker } from "/sdk/index.js";

const params = new URLSearchParams(location.search);
const podId = params.get("pod") ?? "host-only-" + Date.now();
const t0 = performance.now();
const ms = () => Math.round(performance.now() - t0);
const timing = {};
const logs = [];
const onLog = (level, text) => logs.push(level + " " + text);

async function run() {
  const pod = await Pod.boot({
    guest: false,
    executionOrigin: false,
    engine: {
      fs: () => fsWorker("/pkg/fs-worker/dist/worker.js", { podId, workspace: { localPaths: [] }, shares: ["webpod-home", "webpod-tmp"] }, { onLog }),
      net: netWorker("/pkg/net-worker/dist/worker.js", { onLog }),
      onLog,
    },
    hostExec: { node: true, workerUrl: "/host-exec/dist/worker.js", onLog },
  });
  timing.boot = ms();
  const out = { guestState: pod.guestState, status: pod.hostExec.status };
  const needs = [];
  pod.hostExec.on("needsguest", (e) => needs.push({ host: e.pid !== null, argv: e.argv, reason: e.reason }));
  try {
    await pod.fs.writeFile("/workspace/hello.js", "console.log('hello', process.version, require('os').platform())");
    const first = await pod.exec("node", ["hello.js"]);
    timing.firstOutput = ms();
    out.hello = { code: first.code, stdout: first.stdout, stderr: first.stderr };
    // A server on the pod's localhost, reached by the page (no guest to forward it).
    await pod.fs.writeFile("/workspace/server.js", "require('http').createServer((q, s) => s.end('from host ' + q.url)).listen(3000, () => console.log('up'))");
    const server = pod.spawn("node", ["server.js"]);
    const reader = server.stdout.getReader();
    await reader.read();
    out.fetch = await (await pod.fetch("http://localhost:3000/x")).text();
    // Its port's process as VS Code finds it: the inode of /proc/net/tcp's (or tcp6's) row, the pid whose fd links to the socket.
    const mres = (await pod.exec("node", ["-e", "const fs = require('fs'); const port = (3000).toString(16).toUpperCase().padStart(4, '0'); const row = (fs.readFileSync('/proc/net/tcp', 'utf8') + fs.readFileSync('/proc/net/tcp6', 'utf8')).split('\\n').find((l) => l.includes(':' + port + ' ')); const inode = row.trim().split(/\\s+/)[9]; const pids = fs.readdirSync('/proc').filter((n) => /^\\d+$/.test(n)); const owner = pids.find((p) => { try { return fs.readdirSync('/proc/' + p + '/fd').some((fd) => fs.readlinkSync('/proc/' + p + '/fd/' + fd) === 'socket:[' + inode + ']'); } catch { return false; } }); const self = fs.readdirSync('/proc/self/fd').map((fd) => fd + ' ' + fs.readlinkSync('/proc/self/fd/' + fd)); console.log(JSON.stringify({ owner: Number(owner), self }))"], { cwd: "/workspace" })); const mapped = JSON.parse(mres.stdout);
    out.portOwner = mapped.owner === (await server.pid);
    // VS Code's own scan, a pipeline host mode answers from its /proc
    out.scan = (await pod.exec("node", ["-e", "process.stdout.write(require('child_process').execSync('ls -l /proc/[0-9]*/fd/[0-9]* | grep socket:').toString())"])).stdout;
    out.selfFds = mapped.self;
    out.refused = await pod.fetch("http://localhost:3001/").then(() => "answered", (e) => e.code ?? String(e));
    await server.kill("SIGTERM");
    await server.exit.catch(() => {});
    // sh -c: the host shell; a command that is no host program is not found.
    const sh = await pod.exec("sh", ["-c", "echo a && node -e 'console.log(1+1)' && cd /tmp && echo $PWD"]);
    out.sh = { code: sh.code, stdout: sh.stdout };
    const missing = await pod.exec("sh", ["-c", "nosuchprogram /workspace"]);
    out.missing = { code: missing.code, stderr: missing.stderr };
    // A child that would run in the guest: ENOENT, as node reports a missing program.
    const child = await pod.exec("node", ["-e", "require('child_process').spawn('git', ['status']).on('error', (e) => console.log(e.code))"]);
    out.child = child.stdout.trim();
    out.git = await pod.exec("git", ["status"]).then(() => "ran", (e) => e.code + ": " + e.message);
    // (each told to needsguest listeners: the shell's, the node child's, the page's own)
    out.needs = needs.slice();
    // A node child that needs regular node: its spawn fails (ENOENT), the parent goes on.
    const n0 = needs.length;
    const opt = await pod.exec("node", ["-e", "const cp = require('child_process'); console.log(cp.spawnSync(process.execPath, ['--cpu-prof', 'x.js']).error?.code); cp.spawn(process.execPath, ['--cpu-prof', 'x.js']).on('error', (e) => console.log(e.code)); setTimeout(() => console.log('alive'), 200)"]);
    out.childOption = { code: opt.code, stdout: opt.stdout, stderr: opt.stderr, needs: needs.slice(n0).map((e) => e.reason) };
    // A tool's command, its launcher in $HOME/.webpod/bin as wpm writes it (wprobe, a WASI preview1 test program): its
    // program on the WASI runner. Written by the page: the launchers are read again once a process ended (wpm's).
    const { wprobeTool } = await import("/host-exec/test/fixtures/wprobe/wprobe.js");
    for (const [p, data] of Object.entries(wprobeTool())) {
      await pod.fs.mkdir("/root/" + p.slice(0, p.lastIndexOf("/")), { recursive: true });
      await pod.fs.writeFile("/root/" + p, data, { mode: 0o755 });
    }
    await pod.exec("node", ["-e", ""]);
    const probe = pod.spawn("probe", ["args", "a", "b c"]);
    out.tool = { runner: probe.runner, stdout: await new Response(probe.stdout).text(), code: (await probe.exit).code };
    out.toolPwd = (await pod.exec("probe", ["pwd"], { cwd: "/tmp" })).stdout;
    // (PWD: the WASI runner's plan sets it; the launcher as a node script would not)
    out.toolEnv = (await pod.exec("probe", ["env", "PWD"])).stdout;
    // WEBPOD_HOST_STATS: a node process's and a WASI program's stats traces, with the FS Worker's time on their requests.
    const from = logs.length, env = { WEBPOD_HOST_STATS: "1" };
    await pod.exec("node", ["-e", "const fs = require('fs'); fs.writeFileSync('/workspace/s.txt', 'x'); fs.readFileSync('/workspace/s.txt'); fs.writeFileSync('/root/.s', 'y')"], { env });
    await pod.exec("probe", ["cat", "/workspace/s.txt"], { env });
    out.stats = logs.slice(from).filter((l) => l.includes(" stats {")).map((l) => JSON.parse(l.slice(l.indexOf(" stats {") + 7)));
    // node-pty's binding (host-exec's impl-node-pty.js): a terminal's program runs in the guest, and there is none.
    await pod.fs.mkdir("/workspace/node_modules/node-pty/build/Release", { recursive: true });
    await pod.fs.writeFile("/workspace/node_modules/node-pty/build/Release/pty.node", "");
    out.pty = (await pod.exec("node", ["-e", "try { require('node-pty/build/Release/pty.node').fork('sh', [], [], '/workspace', 80, 24, -1, -1, true, '', () => {}); console.log('forked') } catch (e) { console.log(e.message) }"], { cwd: "/workspace" })).stdout.trim();
    out.etc = await pod.fs.readFile("/etc/hosts").then(() => "read", (e) => e.code);
    out.home = (await pod.exec("node", ["-e", "require('fs').writeFileSync(require('os').homedir() + '/.x', 'h'); console.log(require('fs').readFileSync('/root/.x', 'utf8'))"])).stdout.trim();
    out.homeFromPage = await pod.fs.readFile("/root/.x", "utf8").catch((e) => e.code);
    out.ready = await pod.ready.guest.then(() => "resolved", (e) => e.code);
    // pod.fs.watch: a host process's changes come in batches (the workspace's and a share's); exclude leaves
    // node_modules out.
    const watchFlood = async (dir, n, exclude) => {
      const r = { created: 0, calls: 0, events: 0, excluded: 0 };
      const seen = new Set();
      await pod.fs.mkdir(dir, { recursive: true });
      const w = await pod.fs.watch(dir, (evs) => {
        r.calls++;
        r.events += evs.length;
        for (const e of evs) {
          if (e.path.includes("/node_modules/")) r.excluded++;
          else if (e.type === "create") seen.add(e.path);
        }
      }, { recursive: true, ...(exclude ? { exclude } : {}) });
      const name = exclude ? "(i % 2 ? '/node_modules/x/f' : '/f')" : "'/f'";
      const files = "const fs = require('fs'); const d = " + JSON.stringify(dir) + "; " + (exclude ? "fs.mkdirSync(d + '/node_modules/x', { recursive: true }); " : "") + "for (let i = 0; i < " + n + "; i++) fs.writeFileSync(d + " + name + " + i, 'x');";
      const ran = await pod.exec("node", ["-e", files]);
      if (ran.code !== 0) throw new Error("watch: " + ran.stderr);
      const want = exclude ? n / 2 : n;
      for (let i = 0; i < 100 && seen.size < want; i++) await new Promise((res) => setTimeout(res, 50));
      await w.close();
      return { ...r, created: seen.size };
    };
    out.watch = await watchFlood("/workspace/w", 2000, ["**/node_modules/**"]);
    out.watchHome = await watchFlood("/root/w", 400);
  } finally {
    await pod.dispose();
  }
  return { ...out, timing, resources: performance.getEntriesByType("resource").map((e) => ({ name: e.name.replace(location.origin, ""), bytes: e.transferSize || e.encodedBodySize })) };
}

window.__hostOnly = run().catch((e) => ({ error: String(e?.stack ?? e), logs }));
window.__hostOnly.then((r) => (document.getElementById("out").textContent = JSON.stringify(r, null, 2)));
