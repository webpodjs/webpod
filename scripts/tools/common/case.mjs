// One case of a tool's test.json, run by the tool's wasm or by its native build (common/test.mjs; host mode's
// packages/host-exec/test/run.mjs --project):
//   node case.mjs <wasm|native> <case>
// next to cases.json, pkg/ (the package) and native/ (the native build's commands): exit 100 when the case itself fails. The case's files are made afresh in
// work-<mode>/<case>/, which is the program's working directory; its output is printed (stdout, then stderr after a
// line "--- stderr" when the case compares it) with that directory's path as <dir>, and its exit code is this one's.
// Each command is a child process with pipes for its stdio, as a shell's would be; the wasm's is this script again
// (wasm-run), which runs it on node:wasi (webpod's WASI in host mode) as the package's manifest says, or an abi "node"
// command's main as a node program; an abi wasix-lite command's is the wasm itself, which host mode's runner runs.
// This is only the tests' runner: webpod's own (wpm's launchers) comes with the manifest. serve: { cmd, port } is a server the case's commands talk to: started first (after the case's prepare
// commands), in the background, until its port takes connections, and ended after them (and started again for the
// case's restart commands). A command with a "/" is a file the case made (a virtual environment's bin/python), run
// as it is in both modes.
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const here = dirname(new URL(import.meta.url).pathname);
const [mode, name, arg] = process.argv.slice(2);
const { files = {}, env: specEnv = {}, cases } = JSON.parse(readFileSync(join(here, "cases.json"), "utf8"));
const c = cases.find((x) => x.name === name);
if (!c || !["wasm", "native", "wasm-run"].includes(mode)) { console.error("usage: node case.mjs <wasm|native> <case>"); process.exit(2); }

// What the manifest says of a command run in cwd: its wasm (or an abi "node" command's main: node), argv (argv[0]
// first) and the variables it adds (PWD too); wasix: its abi is wasix-lite.
const plan = ([cmd, ...args], cwd) => {
  const pkg = join(here, "pkg");
  const m = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).webpod, def = m.commands[cmd];
  const sub = (s) => String(s).replaceAll("${pkg}", pkg).replaceAll("${cwd}", cwd);
  const env = { PWD: cwd };
  for (const [k, v] of Object.entries(def.env ?? {})) env[k] = sub(v);
  const abi = def.abi ?? m.abi, node = abi === "node";
  return { node, wasix: abi === "wasix-lite", file: join(pkg, node ? def.main : def.wasm), argv: [sub(def.argv0 ?? cmd), ...(def.args ?? []).map(sub), ...args], env };
};

// The package's wasix-lite commands as wpm installs them (resolve.js): wpm/pkgs/<name>@<version> (the package) and
// wpm/bin/<command>, a launcher (its runner, wpm/run.cjs, says it was not taken); wpm/bin, or null when there is none.
function wpmLaunchers() {
  const pj = JSON.parse(readFileSync(join(here, "pkg", "package.json"), "utf8")), m = pj.webpod;
  const cmds = Object.keys(m.commands).filter((k) => (m.commands[k].abi ?? m.abi) === "wasix-lite");
  if (!cmds.length) return null;
  const bin = join(here, "wpm", "bin"), key = pj.name + "@" + pj.version, runner = join(here, "wpm", "run.cjs");
  mkdirSync(bin, { recursive: true });
  mkdirSync(dirname(join(here, "wpm", "pkgs", key)), { recursive: true });
  try { symlinkSync(join(here, "pkg"), join(here, "wpm", "pkgs", key)); } catch (e) { if (e.code !== "EEXIST") throw e; }
  writeFileSync(runner, "module.exports = (f, c) => { process.stderr.write(\"case.mjs: \" + c + \"'s launcher ran as a node script, not taken by host mode\\n\"); process.exit(126); };\n");
  for (const cmd of cmds) {
    writeFileSync(join(bin, cmd), "#!/usr/bin/env node\n// webpod:tool ../pkgs/" + key + " " + cmd + "\nrequire(" + JSON.stringify(runner) + ")(__filename, " + JSON.stringify(cmd) + ");\n");
    chmodSync(join(bin, cmd), 0o755);
  }
  return bin;
}

if (mode === "wasm-run" && plan(JSON.parse(arg), process.cwd()).node) {
  // An abi "node" command: its main, as node runs a program.
  const p = plan(JSON.parse(arg), process.cwd());
  Object.assign(process.env, p.env);
  process.argv = [process.argv[0], p.file, ...p.argv.slice(1)];
  await import(pathToFileURL(p.file).href);
} else if (mode === "wasm-run") {
  // The command (JSON) in this process, on its stdio, in its working directory.
  const p = plan(JSON.parse(arg), process.cwd());
  const emit = process.emitWarning;
  process.emitWarning = () => {};
  const { WASI } = await import("node:wasi");
  process.emitWarning = emit;
  const wasi = new WASI({ version: "preview1", args: p.argv, env: { ...process.env, ...p.env }, preopens: { "/": "/" }, returnOnExit: true });
  const mod = globalThis[Symbol.for("webpod.wasm.module")]?.(p.file) ?? new WebAssembly.Module(readFileSync(p.file));
  process.exitCode = wasi.start(new WebAssembly.Instance(mod, wasi.getImportObject()));
} else {
  // The harness's own failures (a case's files, a command that cannot start, a before that fails) exit 100.
  let server = null, serverOut = "";
  process.on("uncaughtException", (e) => { console.error("case.mjs: " + (e?.stack ?? e)); server?.kill("SIGKILL"); process.exit(100); });
  const dir = join(here, "work-" + mode, name);
  rmSync(dir, { recursive: true, force: true });
  const put = (all) => {
    for (const [p, v] of Object.entries(all)) {
      const f = join(dir, p);
      mkdirSync(dirname(f), { recursive: true });
      if (p.endsWith("/")) mkdirSync(f, { recursive: true }); // a directory
      else if (typeof v === "string") writeFileSync(f, v);
      else if (v.symlink !== undefined) symlinkSync(v.symlink, f);
      else if (v.mode !== undefined) { writeFileSync(f, v.content ?? ""); chmodSync(f, v.mode); } // { content, mode }
    }
  };
  mkdirSync(dir, { recursive: true });
  put(files);
  put(c.extra ?? {});
  // many: { dir, count }: count files dir/f<i>.txt (a directory too big to list by hand).
  if (c.many) for (let i = 0; i < c.many.count; i++) put({ [c.many.dir + "/f" + i + ".txt"]: "file " + i + (i % 7 ? "" : " seven") + "\n" });
  const cwd = join(dir, c.cwd ?? "");
  // env: the spec's (every case's), then the case's; ${dir} is the case's directory, ${tests} this one's (a cache the
  // cases share).
  const caseEnv = Object.fromEntries(Object.entries({ ...specEnv, ...c.env }).map(([k, v]) => [k, String(v).replaceAll("${dir}", dir).replaceAll("${tests}", here)]));
  // One command of the case, [cmd, ...args], its stdin the given text (or none): { code, out, err }.
  // The wasm on node:wasi (this script's wasm-run), or on wasmtime when CASE_WASMTIME names it (node's own WASI crashes
  // on some programs' work: CPython's).
  const wasmtime = (c) => { const p = plan(c, cwd); return [process.env.CASE_WASMTIME, ["run", "-C", "cache=y", "-S", "inherit-env=y", "--dir", "/::/", ...Object.entries(p.env).flatMap(([k, v]) => ["--env", k + "=" + v]), "--argv0", p.argv[0], p.file, ...p.argv.slice(1)]]; };
  // ("node": a script of the case's, on this node, in both modes: a client of the tool's server; a command with a "/":
  // a file the case made. An abi wasix-lite command is its wasm itself, with the manifest's argv[0] and variables: a
  // runner of executable modules runs it (host mode's, with its processes; node's WASI has no wasix_32v1.) [file,
  // argv, argv0, the variables it adds]
  const command = ([cmd, ...args]) => {
    if (cmd === "node") return [process.execPath, args, undefined];
    if (cmd.includes("/")) return [join(cwd, cmd), args, cmd];
    if (mode === "native") return [join(here, "native", cmd), args, cmd];
    const p = plan([cmd, ...args], cwd);
    if (p.wasix) return [p.file, p.argv.slice(1), p.argv[0], p.env];
    if (process.env.CASE_WASMTIME && !p.node) return [...wasmtime([cmd, ...args]), undefined];
    return [process.execPath, [join(here, "case.mjs"), "wasm-run", name, JSON.stringify([cmd, ...args])], undefined];
  };
  // (native: the native build's commands first on PATH, as the package's are in a pod, for what a tool runs by name.
  // wasm: the package's wasix-lite commands as wpm's launchers ($HOME/.webpod/bin) have them in a pod, for what the
  // case's programs run by name, a server's git, a credential helper's (host mode's route takes a launcher's plan).)
  const launchers = mode === "wasm" ? wpmLaunchers() : null;
  const env = { ...process.env, PWD: cwd, ...caseEnv, ...(mode === "native" ? { PATH: join(here, "native") + ":" + process.env.PATH } : launchers ? { PATH: launchers + (process.env.PATH ? ":" + process.env.PATH : "") } : {}) };
  // A command's process group, what it started too (php -S of a php), ends with it (not in webpod's host: no groups).
  const group = !globalThis[Symbol.for("webpod.wasm.module")];
  const reap = (p) => { if (group) try { process.kill(-p.pid, "SIGKILL"); } catch {} };
  const run = (cmdline, input) => new Promise((ok, no) => {
    const [file, argv, argv0, own] = command(cmdline);
    const p = spawn(file, argv, { argv0, cwd, env: own ? { ...env, ...own } : env, detached: group, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    const out = [], err = [];
    p.stdout.on("data", (d) => out.push(d));
    p.stderr.on("data", (d) => err.push(d));
    if (input !== undefined) { p.stdin.on("error", () => {}); p.stdin.end(input); }
    p.on("error", no);
    p.on("exit", (code, sig) => { reap(p); p.on("close", () => ok({ code: code ?? 128 + ({ SIGKILL: 9, SIGTERM: 15, SIGINT: 2 }[sig] ?? 9), out: Buffer.concat(out).toString(), err: Buffer.concat(err).toString() })); });
  });
  // prepare: commands run before the server (its data directory's initialization), each to succeed.
  for (const b of c.prepare ?? []) {
    const r = await run(b);
    if (r.code !== 0) { console.error("prepare " + JSON.stringify(b) + ": exit " + r.code + "\n" + r.err); process.exit(100); }
  }
  // serve: the server, up once its port takes a connection (60 s at most).
  const start = async () => {
    const [file, argv, argv0, own] = command(c.serve.cmd);
    server = spawn(file, argv, { argv0, cwd, env: own ? { ...env, ...own } : env, detached: group, stdio: ["ignore", "pipe", "pipe"] });
    server.stdout.on("data", (d) => { serverOut += d; });
    server.stderr.on("data", (d) => { serverOut += d; });
    const exited = new Promise((ok) => server.on("exit", (code) => ok(code)));
    // (up once the probe is closed: a server of one connection at a time, wsgiref's, would wait for it while the
    // case's commands block this process)
    const up = () => new Promise((ok) => { const s = connect(c.serve.port, "127.0.0.1", () => { s.end(); s.on("close", () => ok(true)); }); s.on("error", () => ok(false)); });
    for (let t = 0; ; t += 100) {
      if (await up()) break;
      const gone = await Promise.race([exited, new Promise((ok) => setTimeout(() => ok(undefined), 100))]);
      if (gone !== undefined || t > 60000) { console.error("serve " + JSON.stringify(c.serve.cmd) + ": " + (gone !== undefined ? "exit " + gone : "no port " + c.serve.port) + "\n" + serverOut); process.exit(100); }
    }
  };
  if (c.serve) await start();
  const stop = async () => { if (server && server.exitCode === null) { const gone = new Promise((ok) => server.on("exit", ok)); server.kill("SIGTERM"); await gone; } if (server) reap(server); };
  // before: commands run first (a database written by one process, read by the next), each to succeed.
  for (const b of c.before ?? []) {
    const r = await run(b);
    if (r.code !== 0) { console.error("before " + JSON.stringify(b) + ": exit " + r.code + "\n" + r.err); await stop(); process.exit(100); }
  }
  let { code, out, err } = await run(c.cmd, c.stdin);
  await stop();
  // restart: commands run with the server stopped (SIGTERM) and started again: what it kept.
  if (c.restart) {
    await start();
    for (const b of c.restart) { const r = await run(b); out += "--- restart " + b.join(" ") + "\n" + r.out; err += r.err; code ||= r.code; }
    await stop();
  }
  if (process.env.CASE_STDERR && server) process.stderr.write(serverOut);
  const norm = (s) => s.split(dir).join("<dir>");
  let text = norm(out);
  if (c.sort) text = text.split("\n").filter(Boolean).sort().map((l) => l + "\n").join("");
  if (c.stderr) text += "--- stderr\n" + norm(err);
  // --verify: the case's verify commands run here too, by this mode's build, their output and stderr after the rest
  // (test.mjs --project for a tool whose wasm only host mode runs: what node mode's verify would check).
  if (arg === "--verify") for (const v of c.verify ?? []) { const r = await run(v); text += "--- verify " + v.join(" ") + "\n" + norm(r.out + r.err) + (r.code ? "--- exit " + r.code + "\n" : ""); }
  process.stdout.write(text);
  if (!c.stderr && process.env.CASE_STDERR) process.stderr.write(err);
  process.exitCode = code;
}
