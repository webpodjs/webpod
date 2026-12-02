// One case of a tool's test.json, run by the tool's wasm or by its native build (common/test.mjs; host mode's
// packages/host-exec/test/run.mjs --project):
//   node case.mjs <wasm|native> <case>
// next to cases.json, pkg/ (the package) and native/ (the native build's commands). The case's files are made afresh in
// work-<mode>/<case>/, which is the program's working directory; its output is printed (stdout, then stderr after a
// line "--- stderr" when the case compares it) with that directory's path as <dir>, and its exit code is this one's.
// The wasm runs in this process on node:wasi (webpod's WASI in host mode), as the package's manifest says: this is
// only the tests' runner (webpod's own runner, wpm's launchers, comes with the manifest).
import { spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const here = dirname(new URL(import.meta.url).pathname);
const [mode, name] = process.argv.slice(2);
const { files = {}, cases } = JSON.parse(readFileSync(join(here, "cases.json"), "utf8"));
const c = cases.find((x) => x.name === name);
if (!c || (mode !== "wasm" && mode !== "native")) { console.error("usage: node case.mjs <wasm|native> <case>"); process.exit(2); }

const dir = join(here, "work-" + mode, name);
rmSync(dir, { recursive: true, force: true });
const put = (all) => {
  for (const [p, v] of Object.entries(all)) {
    const f = join(dir, p);
    mkdirSync(dirname(f), { recursive: true });
    if (p.endsWith("/")) continue; // a directory
    if (typeof v === "string") writeFileSync(f, v);
    else if (v.symlink !== undefined) symlinkSync(v.symlink, f);
    else if (v.lines !== undefined) writeFileSync(f, Array.from({ length: v.lines }, (_, i) => (v.text ?? "line") + " " + (i + 1) + "\n").join(""));
  }
};
mkdirSync(dir, { recursive: true });
put(c.files === false ? {} : files);
put(c.extra ?? {});
// many: { dir, count }: count files dir/f<i>.txt (a directory too big to list by hand).
if (c.many) for (let i = 0; i < c.many.count; i++) put({ [c.many.dir + "/f" + i + ".txt"]: "file " + i + (i % 7 ? "" : " seven") + "\n" });
const cwd = join(dir, c.cwd ?? "");
const stdinFile = c.stdin !== undefined ? join(here, "work-" + mode, name + ".stdin") : null;
if (stdinFile) writeFileSync(stdinFile, c.stdin);

let wasmApi = null;
// One command of the case ([cmd, ...args]), its input from the file stdin (or none): { code, out, err }.
async function run([cmd, ...args], stdin) {
  if (mode === "native") {
    const r = spawnSync(join(here, "native", cmd), args, { argv0: cmd, cwd, env: { ...process.env, PWD: cwd, ...c.env }, input: stdin ? readFileSync(stdin) : undefined, stdio: [stdin ? "pipe" : "ignore", "pipe", "pipe"], maxBuffer: 1 << 28 });
    if (r.error) throw r.error;
    return { code: r.status ?? 128 + 9, out: r.stdout.toString(), err: r.stderr.toString() };
  }
  const pkg = join(here, "pkg");
  const m = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).webpod;
  const def = m.commands[cmd];
  const sub = (s) => String(s).replaceAll("${pkg}", pkg).replaceAll("${cwd}", cwd);
  const env = { ...process.env, PWD: cwd, ...c.env };
  for (const [k, v] of Object.entries(def.env ?? {})) env[k] = sub(v);
  if (!wasmApi) {
    const emit = process.emitWarning;
    process.emitWarning = () => {};
    wasmApi = await import("node:wasi");
    process.emitWarning = emit;
  }
  process.chdir(cwd);
  const o = join(here, "work-" + mode, name + ".out"), e = join(here, "work-" + mode, name + ".err");
  const fds = [stdin ? openSync(stdin, "r") : 0, openSync(o, "w"), openSync(e, "w")];
  const wasi = new wasmApi.WASI({ version: "preview1", args: [def.argv0 ?? cmd, ...(def.args ?? []).map(sub), ...args], env, preopens: { "/": "/" }, returnOnExit: true, stdin: fds[0], stdout: fds[1], stderr: fds[2] });
  const file = join(pkg, def.wasm);
  const mod = globalThis[Symbol.for("webpod.wasm.module")]?.(file) ?? new WebAssembly.Module(readFileSync(file));
  const code = wasi.start(new WebAssembly.Instance(mod, wasi.getImportObject()));
  // (a program may close them itself: jq closes stdout to see its write errors)
  for (const fd of fds) if (fd) try { closeSync(fd); } catch {}
  return { code, out: readFileSync(o, "utf8"), err: readFileSync(e, "utf8") };
}

// before: commands run first (a database written by one process, read by the next), each to succeed.
for (const b of c.before ?? []) {
  const r = await run(b, null);
  if (r.code !== 0) { console.error("before " + JSON.stringify(b) + ": exit " + r.code + "\n" + r.err); process.exit(100); }
}
const { code, out, err } = await run(c.cmd, stdinFile);
const norm = (s) => s.split(dir).join("<dir>");
let text = norm(out);
if (c.sort) text = text.split("\n").filter(Boolean).sort().map((l) => l + "\n").join("");
if (c.stderr) text += "--- stderr\n" + norm(err);
process.stdout.write(text);
if (!c.stderr && process.env.CASE_STDERR) process.stderr.write(err);
process.exitCode = code;
