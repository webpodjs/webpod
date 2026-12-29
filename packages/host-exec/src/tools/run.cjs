// wpm's runner: a tool launcher ($HOME/.webpod/bin/<command>, resolve.js launcherText) calls it with its own
// path and command. On the host (a host-exec process: globalThis[Symbol.for("webpod.host")]) the command's wasm runs
// on webpod's WASI, its Module shared by the page's processes, or its node entry runs in this process; what the host
// cannot run (the manifest's needs and guest arguments) falls back to the guest before anything happened. In the
// guest (no host mode, or such a fallback) a native program of the same name further on PATH runs instead, else the
// guest's node runs the same wasm on its own WASI.
"use strict";
const fs = require("fs");
const path = require("path");
const { RECORD, resolveTool } = require("./resolve.cjs");

const fsView = {
  text: (p) => { try { return fs.readFileSync(p, "utf8"); } catch { return null; } },
  exists: (p) => fs.existsSync(p),
};
const die = (code, message) => { process.stderr.write(message + "\n"); process.exit(code); };
const WPM = path.join(__dirname, "..", "bin", "wpm.cjs");
// wpm install or repair of a package: on the pod's account where host-exec does it (a confined process's launcher,
// worker.js installTool: a package the pod registered, which the process's Landlock layers do not keep it from
// downloading), else as this process's child. -> { status, stderr }
function wpmRun(home, key, argv) {
  const host = globalThis[Symbol.for("webpod.host")];
  const pod = typeof host?.installTool === "function" ? host.installTool(path.dirname(__dirname), home, key) : null;
  if (pod) return pod;
  const r = require("child_process").spawnSync(process.execPath, [WPM, ...argv], { stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, WPM_HOME: home } });
  return { status: r.status, stderr: String(r.stderr ?? "") };
}

// What runs is as wpm installed it: a package's record (RECORD, written at its install) has each file's size and sha512.
// The program's file's size is checked at every run against this boot's check of the package (its mark: resolve.js
// plan.check); every file's size and sha512 once per boot, and when the program's file changed size since. A package
// whose files do not match (a page gone while its install was being written, before 0.4.4) is downloaded again (wpm
// repair), with a line on stderr, before it runs. A package installed before the record has none: not checked.
const sha512 = (p) => "sha512-" + require("crypto").createHash("sha512").update(fs.readFileSync(p)).digest("base64");
const sizeOf = (p) => { try { return fs.statSync(p).size; } catch { return null; } };
const record = (dir) => { try { return JSON.parse(fs.readFileSync(path.join(dir, RECORD), "utf8")); } catch { return null; } };
// The first file of the package that does not match its record (the record itself when unreadable), or null.
function damaged(dir, rec) {
  if (!rec || typeof rec.files !== "object" || !rec.files) return RECORD;
  for (const [f, v] of Object.entries(rec.files)) {
    const p = path.join(dir, f);
    try { if (!Array.isArray(v) || fs.statSync(p).size !== v[0] || sha512(p) !== v[1]) return f; } catch { return f; }
  }
  return null;
}
function checkFiles(plan, command, home) {
  if (!plan.check || plan.check.size === sizeOf(plan.file)) return;
  const dir = plan.pkg.dir, key = plan.pkg.name + "@" + plan.pkg.version, rel = path.relative(dir, plan.file);
  let rec = record(dir);
  const bad = damaged(dir, rec);
  if (bad) {
    process.stderr.write("wpm: " + key + ": " + bad + " is not as installed: downloading the package again\n");
    const r = wpmRun(home, key, ["repair", "--quiet", key]);
    if (r.status === 0) rec = record(dir);
    const why = r.status !== 0 ? String(r.stderr ?? "").trim().replace(/^wpm: /, "") || "exit " + r.status : damaged(dir, rec) ? "its files are not as recorded either" : null;
    if (why) die(69, command + ": " + key + "'s " + bad + " is not as installed, and downloading the package again failed: " + why);
  }
  const sizes = {};
  if (rec) for (const f of Object.keys(rec.files)) sizes[f] = sizeOf(path.join(dir, f));
  sizes[rel] = sizeOf(plan.file);
  try {
    fs.mkdirSync(path.dirname(plan.check.mark), { recursive: true });
    fs.writeFileSync(plan.check.mark, JSON.stringify(sizes));
  } catch {}
}

// The next executable named command on PATH that is not a tool launcher (a wasm build must not
// stand in for the image's native program in the guest).
function nativeOf(command, bin) {
  for (const dir of (process.env.PATH ?? "").split(":")) {
    if (!dir || path.resolve(dir) === bin) continue;
    const p = path.join(dir, command);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      if (!fs.statSync(p).isFile()) continue;
      const fd = fs.openSync(p, "r"), b = Buffer.alloc(256), n = fs.readSync(fd, b, 0, 256, 0);
      fs.closeSync(fd);
      if (b.subarray(0, n).toString("latin1").includes("\n// webpod:tool ")) continue;
      return p;
    } catch {}
  }
  return null;
}

// A package the lock (or a lazy install, wpm install --lazy) names but which is not there yet: installed now when its
// integrity is known, as wpm install would; anything else is the user's to install.
// A package of the origin's tool store whose entry the store gave back (its link there leads nowhere: the store made
// room, or the browser cleared it) is downloaded again into the store as it was installed (wpm repair).
function installMissing(plan, command, home) {
  const key = plan.missing.name + "@" + plan.missing.version;
  let integrity = plan.missing.integrity, stored = false;
  try {
    const p = JSON.parse(fs.readFileSync(path.join(home, "state.json"), "utf8")).packages?.[key];
    stored = !!p?.store && !p.lazy;
    integrity ??= p?.lazy ?? (stored ? p.integrity : undefined);
  } catch {}
  if (!integrity) die(127, plan.error.message);
  const argv = stored ? ["repair", "--quiet", key] : ["install", "--quiet", "--integrity", integrity, key];
  const r = wpmRun(home, key, argv);
  if (r.status !== 0) die(69, command + ": " + plan.missing.name + "@" + plan.missing.version + " is not downloaded yet, and downloading it failed (it needs the network): " + (String(r.stderr ?? "").trim().replace(/^wpm: /, "") || "exit " + r.status));
}

module.exports = function run(launcher, command) {
  const args = process.argv.slice(2);
  const real = fs.realpathSync(launcher);
  const host = globalThis[Symbol.for("webpod.host")];
  const resolve = () => resolveTool({ launcher: real, command, args, env: process.env, cwd: process.cwd() }, fsView);
  let plan = resolve();
  if (plan.missing) { installMissing(plan, command, path.dirname(path.dirname(real))); plan = resolve(); }
  if (plan.error) die(plan.error.code, plan.error.message);
  if (!host) {
    const native = process.env.WPM_NATIVE === "0" ? null : nativeOf(command, path.dirname(real));
    if (native) {
      const r = require("child_process").spawnSync(native, args, { stdio: "inherit", argv0: command });
      if (r.error) die(126, command + ": " + r.error.message);
      if (r.signal) process.kill(process.pid, r.signal);
      process.exit(r.status ?? 1);
    }
    // The guest's node is the image's: JSPI only behind a flag (node 22).
    if (plan.needs.jspi && (typeof WebAssembly.Suspending !== "function" || typeof WebAssembly.promising !== "function")) die(126, command + ": " + plan.pkg.name + " needs JS Promise Integration (WebAssembly.Suspending), which this node has not: it runs on webpod's host");
    // guestRun "path": the wasm is no help in the guest (git's subprocesses): the guest's own program or nothing. Why it
    // is here, when the manifest's guest fields do not say: the node shim's reason (webpod's agent, WEBPOD_GUEST_REASON:
    // a cwd outside the host's shares, what the host could not run), with the remedy of the cwd's.
    const why = plan.guest ? null : process.env.WEBPOD_GUEST_REASON || null;
    const cd = why?.startsWith("its directory ") ? "cd into a host share, or " : "";
    if (plan.guestRun === "none") die(126, command + ": " + plan.pkg.name + " runs on webpod's host only" + (plan.guest ? " (" + plan.guest + ")" : "") + ", and this is the guest (" + (why ? "it runs here because " + why + (cd ? "; cd into a host share" : "") : "no host mode, or what the host cannot give it") + ")");
    if (plan.guestRun === "path" && why) die(127, command + ": this runs in the guest because " + why + ", and the guest has no " + command + " of its own on PATH; " + cd + "install the guest's (apk add " + command + ")");
    if (plan.guestRun === "path") die(127, command + ": this runs in the guest, which has no " + command + " of its own on PATH" + (plan.guest ? " (" + plan.guest + ")" : "") + "; install the guest's (apk add " + command + ")");
  } else {
    // The caps are the WASI runner's (stdin, net, spawn, threads): a node program has node's own (process.stdin, node:net,
    // child_process, worker_threads); JSPI is the engine's, for both. net and spawn are
    // wasix-lite's: a wasip1 program, which runs here on node:wasi (preview 1), has stdin alone.
    const can = (k) => !!host.caps?.[k] && (plan.abi !== "wasip1" || k === "stdin" || k === "jspi");
    const unmet = Object.keys(plan.needs).filter((k) => plan.needs[k] && (plan.abi !== "node" || k === "jspi") && !can(k));
    // JSPI: the guest's node has none either, so no fallback.
    if (unmet.includes("jspi")) die(126, command + ": needs WebAssembly JSPI (WebAssembly.Suspending), which this browser has not");
    const why = plan.guest ?? (plan.abi === "wasix-lite" && !host.caps?.wasixLite ? "the wasix-lite abi" : unmet.length ? command + "'s needs (" + unmet.join(", ") + ")" : null);
    if (why) {
      // Nothing happened yet: the controller runs it again from the start in the guest (boot.js's fallback).
      const e = new Error("webpod: " + why + " is not supported in host mode (WEBPOD_NODE=guest runs it on regular node)");
      e.code = "ERR_WEBPOD_HOST_UNSUPPORTED";
      throw e;
    }
  }
  checkFiles(plan, command, path.dirname(path.dirname(real)));
  // Its memory (the manifest's memoryMB): it starts once the host's budget has room.
  if (host?.reserve && plan.memoryMB) {
    const r = host.reserve(plan.memoryMB, command + " (" + plan.pkg.name + "@" + plan.pkg.version + ")");
    if (r.error) die(75, "webpod: " + r.error);
  }
  // wasix-lite: not this process's to run (node:wasi is preview 1's): the launcher again, as a child the route takes
  // to the light WASI runner (a process the guest's shell started is node, a launcher there this process). One the
  // route does not take comes back here: 126, as in the guest. The child is the command, as if exec'd: the signals this
  // process gets go to it (^C to python3.15's REPL is its KeyboardInterrupt; spawn, not spawnSync, so that this
  // process's handlers run while it waits), and its end is this process's.
  if (plan.abi === "wasix-lite") {
    if (!host || process.env.WEBPOD_WASIX_RUN === "1") die(126, command + ": " + plan.pkg.name + " needs webpod's host mode (the wasix-lite abi)" + (host ? ", whose WASI runner did not take it" : ""));
    const child = require("child_process").spawn(launcher, args, { stdio: "inherit", env: { ...process.env, WEBPOD_WASIX_RUN: "1" } });
    const signals = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT", "SIGUSR1", "SIGUSR2"], forward = (s) => child.kill(s);
    for (const s of signals) process.on(s, forward);
    child.on("error", (e) => die(126, command + ": " + e.message));
    child.on("exit", (code, signal) => {
      for (const s of signals) process.off(s, forward);
      if (signal) process.kill(process.pid, signal);
      process.exit(code ?? 1);
    });
    return;
  }
  Object.assign(process.env, plan.env);
  if (plan.abi === "node") {
    process.argv = [process.argv[0], ...plan.argv];
    // Not caught: an error of its top level is the program's, as node's (and ERR_WEBPOD_HOST_UNSUPPORTED falls back to
    // the guest, boot.js).
    if (/\.mjs$/.test(plan.file)) import(require("url").pathToFileURL(plan.file).href);
    else require(plan.file);
    return;
  }
  const warn = process.emitWarning;
  process.emitWarning = () => {};
  const { WASI } = require("wasi");
  process.emitWarning = warn;
  const wasi = new WASI({ version: "preview1", args: plan.argv, env: process.env, preopens: { "/": "/" }, returnOnExit: true });
  const compile = () => new WebAssembly.Module(fs.readFileSync(plan.file));
  let mod;
  if (host?.wasmModule) { const st = fs.statSync(plan.file); mod = host.wasmModule(plan.file + ":" + st.size + ":" + st.mtimeMs, compile); }
  else mod = compile();
  let code;
  try {
    code = wasi.start(new WebAssembly.Instance(mod, wasi.getImportObject()));
  } catch (e) {
    if (!(e instanceof WebAssembly.RuntimeError)) throw e;
    die(134, command + ": wasm trap: " + e.message);
  }
  process.exitCode = code;
};
