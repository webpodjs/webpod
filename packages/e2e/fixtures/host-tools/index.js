// A host-only pod's tools (docs/design/host-terminal.md, section 5): the host shell's builtins as programs (/usr/bin),
// wpm (pod.tools) on the host, a tool installed from a tarball and run, the default tools registered at boot.
// window.__hostTools: what each step gave.
import { Pod, fsWorker, netWorker } from "/sdk/index.js";

const params = new URLSearchParams(location.search);
const podId = params.get("pod") ?? "host-tools-" + Date.now();
const logs = [];
const onLog = (level, text) => logs.push(level + " " + text);

// A package's tarball (ustar, gzipped), made in the page: package/<path> -> bytes.
async function tgz(files) {
  const te = new TextEncoder(), blocks = [];
  const field = (b, o, s, n) => { const x = te.encode(s); b.set(x.subarray(0, n), o); };
  const oct = (v, n) => v.toString(8).padStart(n - 1, "0") + "\0";
  for (const [name, data] of Object.entries(files)) {
    const body = typeof data === "string" ? te.encode(data) : data;
    const h = new Uint8Array(512);
    field(h, 0, "package/" + name, 100); field(h, 100, oct(0o644, 8), 8); field(h, 108, oct(0, 8), 8); field(h, 116, oct(0, 8), 8);
    field(h, 124, oct(body.length, 12), 12); field(h, 136, oct(0, 12), 12); h.fill(32, 148, 156); h[156] = 48; field(h, 257, "ustar", 6); field(h, 263, "00", 2);
    let sum = 0; for (const b of h) sum += b;
    field(h, 148, oct(sum, 7), 7);
    blocks.push(h, body, new Uint8Array((512 - (body.length % 512)) % 512));
  }
  blocks.push(new Uint8Array(1024));
  const stream = new Blob(blocks).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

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
  const out = {};
  try {
    // the builtins as programs: a node program's spawn of one, and the shell's PATH lookup
    out.builtin = (await pod.exec("node", ["-e", "const r = require('child_process').spawnSync('basename', ['/a/b/c.txt', '.txt'], { encoding: 'utf8' }); console.log(r.status + ' ' + r.stdout.trim())"])).stdout.trim();
    out.which = (await pod.exec("sh", ["-c", "command -v wpm; which cat; [ -e /bin/sh ] && echo sh-there"])).stdout;
    // the page's own start of one (pod.exec, by its name or its /usr/bin path): the host shell runs it, no needsguest
    const needs = [];
    const off = pod.hostExec.on("needsguest", (e) => needs.push(e.argv.join(" ")));
    const env0 = await pod.exec("env", ["-0"], { env: { WP_PROBE: "a b" } });
    out.env0 = { code: env0.code, probe: env0.stdout.split("\0").includes("WP_PROBE=a b"), nul: env0.stdout.endsWith("\0") && !env0.stdout.includes("\n") };
    const base = await pod.exec("/usr/bin/basename", ["/a/b/c.txt", ".txt"]);
    out.pageBuiltin = base.code + " " + base.stdout.trim();
    // a sandbox runner a program only probes for (bwrap): not found at once, no needsguest (a page would boot its guest)
    out.bwrap = (await pod.exec("node", ["-e", "const r = require('child_process').spawnSync('bwrap', ['--ro-bind', '/', '/', 'true']); console.log(r.error && r.error.code, r.status)"])).stdout.trim();
    off();
    out.needsguest = needs;
    // sync: the host's (the FS Worker's stores), a file system's, a file's
    out.sync = (await pod.exec("sh", ["-c", "echo x > /workspace/s.txt && sync && sync -f /workspace/s.txt && sync -d /workspace/s.txt && sync /workspace/none 2>/dev/null; echo $?"])).stdout;
    // wpm on the host: a tool from a tarball
    const { wprobe } = await import("/host-exec/test/fixtures/wprobe/wprobe.js");
    const pkg = await tgz({ "package.json": JSON.stringify({ name: "wprobe", version: "0.1.0", webpod: { abi: "wasip1", commands: { probe: { wasm: "bin/wprobe.wasm", cwd: "chdir" } } } }), "bin/wprobe.wasm": wprobe });
    await pod.fs.writeFile("/workspace/wprobe.tgz", pkg);
    const installed = await pod.tools.install(["./wprobe.tgz"], { cwd: "/workspace" });
    out.installed = installed.map((p) => p.name + "@" + p.version + " " + p.commands.join(","));
    const probe = await pod.exec("probe", ["args", "x", "y z"]);
    out.probe = { code: probe.code, stdout: probe.stdout };
    out.probeFromShell = (await pod.exec("sh", ["-c", "probe args from-sh | cat"])).stdout;
    // the default tools: coreutils, busybox, ripgrep and jq registered (not downloaded) once the boot's registration is done
    const DEFAULTS = ["@webpodjs/tool-busybox", "@webpodjs/tool-coreutils", "@webpodjs/tool-jq", "@webpodjs/tool-ripgrep"];
    let list = [];
    for (let i = 0; i < 100 && !DEFAULTS.every((n) => list.some((p) => p.name === n)); i++) {
      list = await pod.tools.list();
      if (!DEFAULTS.every((n) => list.some((p) => p.name === n))) await new Promise((r) => setTimeout(r, 200));
    }
    out.lazyDefaults = list.filter((p) => DEFAULTS.includes(p.name) && p.lazy).map((p) => p.name).sort();
    const cu = list.find((p) => p.name === "@webpodjs/tool-coreutils");
    out.defaults = cu ? { lazy: !!cu.lazy, ls: cu.commands.includes("ls"), low: (cu.low ?? []).includes("ls") } : null;
    out.lsLauncher = (await pod.exec("sh", ["-c", "command -v ls"])).stdout.trim();
    out.launchers = (await pod.exec("sh", ["-c", "command -v grep sed awk find xargs tar rg jq"])).stdout;
    // the shell's system information and file utilities, from the shell and as /usr/bin's programs
    out.sysinfo = (await pod.exec("sh", ["-c", "uname -s; id -u; nproc > /dev/null && echo nproc; stat -c %s /workspace/s.txt; file /workspace/s.txt; timeout 5 true && echo timeout; command -v uname"])).stdout;
    out.unameNode = (await pod.exec("node", ["-e", "console.log(require('child_process').execFileSync('uname', ['-m'], { encoding: 'utf8' }).trim())"])).stdout.trim();
  } finally {
    await pod.dispose();
  }
  return out;
}

window.__hostTools = run().catch((e) => ({ error: String(e) + "\n" + (e?.stack ?? ""), logs: logs.slice(-40) }));
window.__hostTools.then((r) => (document.getElementById("out").textContent = JSON.stringify(r, null, 2)));
