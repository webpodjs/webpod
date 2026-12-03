// A tool's tests (<tool>/test.json): each case run by the package's wasm and by the native build of the same source,
// exit codes and output compared (common/case.mjs runs one).
//   node scripts/tools/common/test.mjs <tool> <out>                 the wasm on this node's own WASI
//   node scripts/tools/common/test.mjs <tool> <out> --project <dir>  <dir> made for host mode's harness:
//     node packages/host-exec/test/run.mjs --project <dir> <dir>/cmds.json  (PROJECT_SKIP='^/(native|work-)')
// <out> is scripts/tools/build.sh's, with --native (<out>/pkg/<tool>, <out>/native/<tool>). Cases that read stdin are
// left out of the project while host mode's WASI has none (TOOLS_STDIN=1 keeps them), and so are those that start a
// shell ("shell": true) or the guest's programs (guest: true: sh, cat): the harness has no guest to run them; and those
// whose wasm does TLS with the case's own server (hostTlsServer: true): in host mode a host node's https server takes
// plaintext alone (TLS ends at the page or the relay), so the wasm's own handshake with it fails.
// hostOnly ones (what only host mode does as natively: its host processes with the wasm) are only the project's.
// A tool of abi wasix-lite (git: its processes, docs/design/wasix-lite.md) runs on host mode's runner only, node's WASI
// has no wasix_32v1: here each case runs on the native build alone (its exit code as the case says), and --project
// compares the wasm with it, the cases' verify commands too (case.mjs --verify: run by each mode's own build).
// TOOLS_ONLY=<case>,<case>: those. A case of "threads": true is a threads build's (its wasm imports wasi-threads'
// thread-spawn: docs/design/wasix-lite.md §2.4), left out for a build without.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const tools = resolve(new URL("..", import.meta.url).pathname);
const [tool, outArg, flag, projectArg] = process.argv.slice(2);
if (!tool || !outArg) { console.error("usage: node test.mjs <tool> <out> [--project <dir>]"); process.exit(2); }
const out = resolve(outArg);
const spec = JSON.parse(readFileSync(join(tools, tool, "test.json"), "utf8"));
// TOOLS_ONLY=a,b: only these cases.
if (process.env.TOOLS_ONLY) spec.cases = spec.cases.filter((c) => process.env.TOOLS_ONLY.split(",").includes(c.name));
const project = flag === "--project";
const dir = project ? resolve(projectArg) : mkdtempSync(join(tmpdir(), "tool-test-"));
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
cpSync(join(tools, "common/case.mjs"), join(dir, "case.mjs"));
writeFileSync(join(dir, "cases.json"), JSON.stringify(spec, null, 1));
// The package as it is published: its tarball, unpacked (what is not in package.json's files is not there).
const meta = JSON.parse(readFileSync(join(tools, tool, "tool.json"), "utf8"));
const wasix = Object.values(meta.webpod.commands).some((c) => (c.abi ?? meta.webpod.abi) === "wasix-lite");
const tgz = join(out, "webpodjs-tool-" + meta.name + "-" + meta.version + "-wp." + meta.revision + ".tgz");
mkdirSync(join(dir, "pkg"));
const untar = spawnSync("tar", ["-xzf", tgz, "-C", join(dir, "pkg"), "--strip-components=1"], { encoding: "utf8" });
if (untar.status !== 0) { console.error("test " + tool + ": " + tgz + ": " + untar.stderr); process.exit(2); }
cpSync(join(out, "native", tool), join(dir, "native"), { recursive: true, verbatimSymlinks: true });
// (the import's entry: its module "wasi" and name "thread-spawn", a function)
const spawnImport = Buffer.concat([Buffer.from([4]), Buffer.from("wasi"), Buffer.from([12]), Buffer.from("thread-spawn"), Buffer.from([0])]);
const threads = Object.values(meta.webpod.commands).some((c) => c.wasm && readFileSync(join(dir, "pkg", c.wasm)).includes(spawnImport));
if (!threads && spec.cases.some((c) => c.threads)) {
  spec.cases = spec.cases.filter((c) => !c.threads);
  writeFileSync(join(dir, "cases.json"), JSON.stringify(spec, null, 1));
}

if (project) {
  // (shell, guest: the case starts a shell or the guest's programs, which the harness has not: it has no guest;
  // hostTlsServer: the wasm's TLS with the case's host node https server, which takes plaintext alone in host mode)
  // (a wasix-lite tool's: with --verify, its verify commands by each mode's build, which node mode cannot check)
  const v = wasix ? ["--verify"] : [];
  const cmds = spec.cases.filter((c) => (!c.stdin || process.env.TOOLS_STDIN) && !c.shell && !c.guest && !c.hostTlsServer).map((c) => ({ name: c.name, args: ["case.mjs", "wasm", c.name, ...v], nativeArgs: ["case.mjs", "native", c.name, ...v], ...(c.compare ? { compare: c.compare } : {}) }));
  writeFileSync(join(dir, "cmds.json"), JSON.stringify(cmds, null, 1));
  console.log(dir + ": " + cmds.length + " cases; node packages/host-exec/test/run.mjs --project " + dir + " " + join(dir, "cmds.json"));
  process.exit(0);
}

// A tool whose tool.json says testRunner "wasmtime" runs its wasm natively on the toolchain's wasmtime
// (common/toolchain.sh's, in $TOOLS_CACHE): node's own WASI crashes on some of CPython's work.
const env = { ...process.env };
if (meta.testRunner === "wasmtime") {
  const cache = process.env.TOOLS_CACHE ?? join(process.env.XDG_CACHE_HOME ?? join(process.env.HOME, ".cache"), "webpod-tools");
  const v = readFileSync(join(tools, "common/toolchain.sh"), "utf8").match(/^WASMTIME_VERSION=(\S+)/m)[1];
  const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
  env.CASE_WASMTIME = join(cache, "wasmtime-v" + v + "-" + arch + "-linux", "wasmtime");
}
let failed = 0;
const cases = spec.cases.filter((c) => !c.hostOnly);
for (const c of cases) {
  const run = (mode) => {
    const t0 = Date.now();
    const r = spawnSync(process.execPath, ["case.mjs", mode, c.name], { cwd: dir, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 28 });
    return { code: r.status, out: r.stdout, err: r.stderr, ms: Date.now() - t0 };
  };
  const n = run("native"), w = wasix ? null : run("wasm");
  // verify: commands of the native build run afterwards in each mode's work directory (git fsck of the repository the
  // wasm wrote); they must succeed and print the same in both.
  const verify = (mode) => (c.verify ?? []).map(([cmd, ...args]) => {
    const wd = join(dir, "work-" + mode, c.name);
    const venv = Object.fromEntries(Object.entries({ ...spec.env, ...c.env }).map(([k, v]) => [k, String(v).replaceAll("${dir}", wd)]));
    const r = spawnSync(join(dir, "native", cmd), args, { argv0: cmd, cwd: join(wd, c.cwd ?? ""), env: { ...process.env, ...venv }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 28 });
    return { code: r.status, out: (r.stdout + r.stderr).split(wd).join("<dir>") };
  });
  const nv = verify("native");
  if (wasix) {
    const ok = n.code === (c.code ?? 0) && nv.every((v) => v.code === 0);
    if (!ok) failed++;
    console.log((ok ? "ok   " : "FAIL ") + tool + " " + c.name + ": native exit " + n.code + ", " + n.ms + " ms"
      + (ok ? "" : "\n  the case says " + (c.code ?? 0) + ": " + JSON.stringify((n.out + n.err).slice(0, 1500)) + "\n  verify " + JSON.stringify(nv).slice(0, 1500)));
    continue;
  }
  const wv = verify("wasm");
  const vok = wv.every((v, i) => v.code === 0 && v.code === nv[i].code && v.out === nv[i].out);
  // The native build must exit as the case says (0 unless its code says otherwise: a case that fails natively tests
  // nothing), the wasm as the native build.
  const ok = n.code === (c.code ?? 0) && n.code === w.code && (c.compare === "code" || n.out === w.out) && vok;
  if (!ok) failed++;
  console.log((ok ? "ok   " : "FAIL ") + tool + " " + c.name + ": exit " + w.code + " (native " + n.code + "), " + w.ms + " ms (native " + n.ms + " ms)"
    + (ok ? "" : (n.code !== (c.code ?? 0) ? "\n  native exit " + n.code + ", the case says " + (c.code ?? 0) + ": " + n.err.slice(0, 800) : "") + "\n  wasm   " + JSON.stringify(w.out.slice(0, 1500)) + "\n  native " + JSON.stringify(n.out.slice(0, 1500)) + (w.err ? "\n  wasm stderr " + JSON.stringify(w.err.slice(0, 800)) : ""))
    + (vok ? "" : "\n  verify " + JSON.stringify(wv).slice(0, 1500) + "\n  native " + JSON.stringify(nv).slice(0, 1500)));
}
rmSync(dir, { recursive: true, force: true });
console.log(tool + ": " + (cases.length - failed) + "/" + cases.length + (wasix ? " cases as they say on the native build (abi wasix-lite: the wasm on host mode's runner only, --project)" : " cases as native") + (cases.length < spec.cases.length ? " (" + (spec.cases.length - cases.length) + " host-only left out)" : ""));
process.exitCode = failed ? 1 : 0;
