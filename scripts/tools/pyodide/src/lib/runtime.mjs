// The Python runtime of @webpodjs/tool-pyodide: Pyodide (CPython for emscripten) as a node program, which in
// webpod's host mode is a host process (its files the pod's, its sockets the pod's ports through the net Worker).
//   run(argv, { command, exe, venv })   python's command line (CPython's options, -c, -m, a script, -, the REPL)
// Pyodide parses CPython's options itself (loadPyodide's args: -B, -O, -I, -s, -S, -u, -E, -X ...); this file finds
// what to run, mounts the files (NODEFS at their own paths), sets up the environment's site-packages and runs the code
// through lib/webpod_py/runner.py, which prints an uncaught exception as CPython does and gives the exit code.
import fs from "node:fs";
import path from "node:path";
import { isatty } from "node:tty";
import { pathToFileURL } from "node:url";

const here = path.dirname(new URL(import.meta.url).pathname);
export const PKG = path.dirname(here);
const PYODIDE = path.join(PKG, "pyodide");
const host = globalThis[Symbol.for("webpod.host")];

/**
 * Whether this engine can suspend wasm on a promise (JSPI: asyncio.run, time.sleep, the servers' loops): the current
 * API or node 22's. WEBPOD_PY_JSPI=0 says no (the tests' way to a browser without it).
 */
export const jspi = () => process.env.WEBPOD_PY_JSPI !== "0" && (typeof WebAssembly.Suspending === "function" || typeof WebAssembly.Suspender === "function");

/**
 * In webpod's host mode (a Web Worker) without JSPI (browsers before Chrome 137, Firefox 153, Safari 27): Python cannot
 * run, and it says so before anything happens, exit 126. (Not the guest: its node 22 runs Pyodide too slowly to be of
 * use, and wrongly, on the emulated CPU.)
 */
export function unsupported() {
  if (!(host || typeof globalThis.WorkerGlobalScope === "function") || jspi()) return null;
  return "this browser has no WebAssembly JavaScript Promise Integration (JSPI), which Python needs here: Chrome 137+, Firefox 153+ or Safari 27+";
}

// CPython's options that take a value (the next argument, or the rest of this one).
const WITH_VALUE = new Set(["c", "m", "W", "X", "Q"]);
/**
 * python's argv: { opts: the interpreter's options (for Pyodide's args), mode: "c" | "m" | "file" | "stdin" | "repl",
 * target, rest: the program's arguments, inspect, version, help }.
 */
export function parseArgs(argv) {
  const out = { opts: [], mode: null, target: null, rest: [], inspect: false, quiet: false, version: 0, help: false, warn: [], xopts: [] };
  let i = 0;
  for (; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { i++; break; }
    if (a === "--version") { out.version++; continue; }
    if (a === "--help" || a === "--help-env" || a === "--help-xoptions" || a === "--help-all") { out.help ||= a; continue; }
    if (a === "-" || !a.startsWith("-") || a.length === 1) break;
    for (let j = 1; j < a.length; j++) {
      const f = a[j];
      if (WITH_VALUE.has(f)) {
        const v = j + 1 < a.length ? a.slice(j + 1) : argv[++i];
        if (v === undefined) throw Object.assign(new Error("Argument expected for the -" + f + " option"), { usage: true });
        if (f === "c" || f === "m") { out.mode = f; out.target = v; out.rest = argv.slice(i + 1); return out; }
        if (f === "W") out.warn.push(v);
        else if (f === "X") out.xopts.push(v);
        break;
      }
      if (f === "V") out.version++;
      else if (f === "h" || f === "?") out.help ||= "-h";
      else if (f === "i") { out.inspect = true; out.opts.push("-i"); }
      else if (f === "q") out.quiet = true;
      else if ("bBdEIOPRsSuv".includes(f)) out.opts.push("-" + f);
      else throw Object.assign(new Error("Unknown option: -" + f), { usage: true });
    }
  }
  const t = argv[i];
  if (t === undefined) out.mode = "repl";
  else if (t === "-") { out.mode = "stdin"; out.rest = argv.slice(i + 1); }
  else { out.mode = "file"; out.target = t; out.rest = argv.slice(i + 1); }
  return out;
}

const VERSION = () => JSON.parse(fs.readFileSync(path.join(PYODIDE, "pyodide-lock.json"), "utf8")).info.python;

// The directories Python sees as they are: the workspace, home, /tmp, this package and the working directory, and the
// system's (/etc: CA bundles; /usr/share: zoneinfo; /usr/bin and /bin: shutil.which's programs; /opt, /srv, /mnt, /var,
// /usr/local) that there are, not
// the ones Pyodide's own file system has (/lib: its standard library, /usr/lib: its shared libraries, /dev, /proc).
const SYSTEM = ["/etc", "/opt", "/srv", "/mnt", "/var", "/media", "/usr/share", "/usr/local", "/bin", "/sbin", "/usr/bin", "/usr/sbin"];
const mounts = (cwd, env) => {
  const out = new Set();
  for (const d of SYSTEM) { try { if (fs.statSync(d).isDirectory()) out.add(d); } catch {} }
  for (const d of ["/workspace", process.env.HOME, "/tmp", PKG, cwd, env]) {
    // (one that is not there yet: its nearest directory that is, so that what Python makes there is a real file)
    for (let x = path.resolve(d ?? "/"); x !== "/"; x = path.dirname(x)) {
      try { if (fs.statSync(x).isDirectory()) { out.add(fs.realpathSync(x)); break; } } catch {}
    }
  }
  // Inner ones are seen through the outer ones' mounts.
  return [...out].sort().filter((d, i, all) => !all.slice(0, i).some((o) => d === o || d.startsWith(o === "/" ? o : o + "/")));
};

/**
 * The command's path: wpm's launcher of it on PATH (its first line "#!/usr/bin/env node", then "// webpod:tool <this
 * package's directory> <command>"), which stays when the package is updated; else this package's bin/python.mjs.
 */
function launcherOf(command) {
  for (const dir of (process.env.PATH ?? "").split(":")) {
    if (!dir) continue;
    const p = path.join(dir, command);
    try {
      const head = fs.readFileSync(p, "utf8").slice(0, 4096);
      if (head.includes("// webpod:tool " + PKG + " ") || head.includes("// webpod:tool " + fs.realpathSync(PKG) + " ")) return p;
    } catch {}
  }
  return path.join(PKG, "bin", "python.mjs");
}

/**
 * The environment this run belongs to: the venv whose launcher ran it (bin/python, bin/pip: activate puts them first
 * on PATH), else none (the user's site). Not VIRTUAL_ENV, which CPython does not read either.
 */
const envOf = (venv) => (venv && fs.existsSync(path.join(venv, "pyvenv.cfg")) ? path.resolve(venv) : null);

// pyodide.asm.wasm compiled once for the page (host mode: the processes' shared Modules), else here.
async function withSharedModule(f) {
  if (!host?.wasmModule) return f();
  const W = WebAssembly, instantiate = W.instantiate;
  const file = path.join(PYODIDE, "pyodide.asm.wasm"), st = fs.statSync(file);
  W.instantiate = function (bytes, imports) {
    if (bytes instanceof WebAssembly.Module || !(bytes?.byteLength === st.size)) return instantiate.call(W, bytes, imports);
    const mod = host.wasmModule(file + ":" + st.size + ":" + st.mtimeMs, () => new WebAssembly.Module(bytes));
    return instantiate.call(W, mod, imports).then((instance) => ({ module: mod, instance }));
  };
  try { return await f(); } finally { W.instantiate = instantiate; }
}

// python -m of a module whose main block calls what lib/webpod_py/hooks.py replaces (webpod_py/runmain.py)
const HOOKED_MAIN = new Set(["http.server"]);

export async function run(argv, { command = "python3", exe = null, venv = null, script = null } = {}) {
  let a;
  try { a = parseArgs(argv); } catch (e) {
    if (!e.usage) throw e;
    process.stderr.write(e.message + "\nusage: " + command + " [option] ... [-c cmd | -m mod | file | -] [arg] ...\nTry `python -h' for more information.\n");
    return 2;
  }
  // (CPython 3.14.2's own help texts, lib/help/)
  if (a.help) { process.stdout.write(fs.readFileSync(path.join(PKG, "lib", "help", (a.help === "-h" || a.help === "--help" ? "h" : a.help.slice(2)) + ".txt"), "utf8").replaceAll("${argv0}", command)); return 0; }
  if (a.version === 1) { process.stdout.write("Python " + VERSION() + "\n"); return 0; }
  const cwd = process.cwd();
  const env = envOf(venv);
  // python -m pip and -m venv are this package's (lib/webpod_py/pip.py, venv.py): CPython's main does not run them.
  const own = a.mode === "m" && { pip: "pip", pip3: "pip", venv: "venv" }[a.target];
  const pyArgs = a.version ? ["-VV"] : [...a.opts, ...a.xopts.flatMap((x) => ["-X", x]), ...(a.mode === "c" ? ["-c", a.target] : a.mode === "m" ? ["-m", ...(own ? ["webpod_py." + own] : HOOKED_MAIN.has(a.target) ? ["webpod_py.runmain", a.target] : [a.target])] : a.mode === "file" ? [a.target] : a.mode === "stdin" ? ["-"] : []), ...a.rest];
  const { loadPyodide } = await import(pathToFileURL(path.join(PYODIDE, "pyodide.mjs")).href);
  // (a terminal is one to Python too: CPython's REPL when there is no script, sys.stdin.isatty(); node:fs has no isatty)
  const write = (fd) => ({ write: (b) => { fs.writeSync(fd, b); return b.length; }, isatty: isatty(fd) });
  let py;
  try {
    py = await withSharedModule(() => loadPyodide({
      indexURL: PYODIDE + "/",
      packageCacheDir: cacheDir("pyodide-" + VERSION()),
      args: pyArgs,
      // PYTHONINSPECT empty: SystemExit ends the process as CPython's (Pyodide's default keeps the interpreter);
      // CPython's line REPL, PyREPL needs a terminal of its own. The warnings' options (-W, PYTHONWARNINGS) come after
      // Pyodide's bootstrap, which "error" would break (setup.py).
      env: { PYTHONINSPECT: "", PYTHON_BASIC_REPL: "1", ...process.env, PYTHONWARNINGS: "", HOME: process.env.HOME ?? "/root" },
      _sysExecutable: exe ?? launcherOf(command),
      stdout: (s) => process.stdout.write(s + "\n"),
      stderr: (s) => process.stderr.write(s + "\n"),
      // The directories at their own paths, and the working directory before the interpreter starts (PYTHONPATH's
      // relative entries, sys.path[0]).
      fsInit: async (FS) => { for (const d of mounts(cwd, env)) { FS.mkdirTree(d); FS.mount(FS.filesystems.NODEFS, { root: d }, d); } FS.chdir(cwd); },
    }));
  } catch (e) {
    if (e?.constructor?.name === "ExitStatus") return e.status;
    throw e;
  }
  py.setStdout(write(1));
  py.setStderr(write(2));
  // Python's signals (signals() below): Pyodide's interrupt buffer. In host mode the process's signal word
  // (webpod.host.useSignals()), which the controller writes as it delivers a signal: Python takes it as it computes
  // and as it reads stdin, whose read then ends with EINTR; else one of this runtime's, process.on's handler writes it.
  // interactive (the REPL, -i, PYTHONINSPECT): a KeyboardInterrupt does not end the process.
  const word = host?.useSignals?.() ?? null;
  const sig = { interrupt: word ?? new Int32Array(new SharedArrayBuffer(4)), word: !!word, handled: () => 1, interactive: a.inspect || !!process.env.PYTHONINSPECT || (a.mode === "repl" && isatty(0)) };
  py.setInterruptBuffer(sig.interrupt);
  // Without the signal word (0.3.1's host mode, node) a ^C while Python reads a line of the terminal (at >>>, in
  // input()) reaches process.on only once Python next waits, in the statement it read: one queued before Python first
  // waits after the read came at the prompt (whose line the terminal dropped) or as the statement computed, which
  // nothing interrupts there, and does not interrupt the statement's waits (sig.stale, signals() below: what comes in
  // the first 30 ms of that first wait; 0.3.2's EINTR has the prompt's at the prompt).
  const prompt = !word && sig.interactive && isatty(0);
  let fence = false, armed = false;
  sig.stale = () => fence;
  // (EAGAIN, a terminal or pipe some other process made non-blocking: Pyodide waits and reads again. EINTR, a signal
  // while it waited, in the interrupt buffer already: CPython runs its handler then, a KeyboardInterrupt in the REPL's
  // or input()'s read, as on Linux; one it ignores, a read again; one of the default action: the end of the process)
  py.setStdin({ read: (buf) => {
    try {
      const n = fs.readSync(0, buf, 0, buf.length, null);
      if (prompt && n > 0 && !armed) {
        armed = true;
        // (when Python first waits: node's tasks run then, the queued signal's among them)
        queueMicrotask(() => { armed = false; fence = true; setTimeout(() => { fence = false; }, 30); });
      }
      return n;
    } catch (e) {
      if (e.code === "EOF") return 0;
      // (CPython reads with the GIL released: taken again to ask Python)
      if (e.code === "EINTR" && SIGNALS[e.signal] && withGil(py, () => sig.handled(SIGNALS[e.signal])) < 0) { process.removeAllListeners(e.signal); process.kill(process.pid, e.signal); }
      throw e;
    }
  }, isatty: isatty(0) });
  // reload.py's request: once Python has ended, this process is its reload supervisor (lib/reload.mjs).
  let reload = null;
  py.registerJsModule("webpod_js", { host: !!host, jspi: jspi(), pkg: PKG, cwd, pyodide_version: py.version, pid: process.pid, ppid: process.ppid, supervise: (req) => { reload = JSON.parse(req); }, report: (line) => process.send?.(String(line)) });
  // asyncio's sockets (lib/webpod_py/nodeloop.py) on node:net and node's resolver; the WSGI servers' (wsgi.py) on its
  // http server: each request, its body whole, to the app's handler, which answers with respond().
  // blocking sockets (lib/webpod_py/sockets.py, tls.py) on node:net and node:tls
  py.registerJsModule("webpod_sock", (await import("./sockets.mjs")).sockets);
  // subprocess (lib/webpod_py/procs.py) on node's child_process
  py.registerJsModule("webpod_procs", (await import("./procs.mjs")).procsApi);
  const wakers = new Set();
  const [net, dns, http] = await Promise.all([import("node:net"), import("node:dns"), import("node:http")]);
  py.registerJsModule("webpod_node", {
    onData: (sock, cb) => sock.on("data", (b) => cb(new Uint8Array(b.buffer, b.byteOffset, b.byteLength))),
    createServer: (listener) => net.createServer({ allowHalfOpen: true }, listener),
    connect: (port, host) => net.connect({ port, host, allowHalfOpen: true }),
    lookup: (host, family, cb) => dns.lookup(host, { all: true, family }, (err, addrs) => cb(err, addrs)),
    httpListen: (host, port, handler) => new Promise((ok) => {
      const srv = http.createServer((req, res) => {
        const parts = [];
        req.on("data", (d) => parts.push(d)).on("end", () => {
          const b = Buffer.concat(parts);
          handler(req.method, req.url, req.httpVersion, req.rawHeaders, new Uint8Array(b.buffer, b.byteOffset, b.byteLength), req.socket.remoteAddress ?? "127.0.0.1", req.socket.remotePort ?? 0,
            (code, reason, headers, body) => { res.writeHead(code, reason, headers); res.end(body); });
        });
      });
      srv.once("error", (error) => ok({ error }));
      srv.listen(port, host, () => ok({ server: srv, port: srv.address().port }));
    }),
    // socketserver's handlers (wsgi.py's RawServer): a connection's request whole (its head, and its body by its
    // Content-Length), the handler's answer written back and the connection ended.
    rawListen: (host, port, handler) => new Promise((ok) => {
      const srv = net.createServer((sock) => {
        let buf = Buffer.alloc(0), done = false;
        sock.on("data", (d) => {
          if (done) return;
          buf = Buffer.concat([buf, d]);
          const end = buf.indexOf("\r\n\r\n");
          if (end < 0) return;
          const len = Number(/\r\ncontent-length:\s*(\d+)/i.exec(buf.subarray(0, end).toString("latin1"))?.[1] ?? 0);
          if (buf.length < end + 4 + len) return;
          done = true;
          handler(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), sock.remoteAddress ?? "127.0.0.1", sock.remotePort ?? 0, (out) => sock.end(out));
        });
        sock.on("error", () => {});
      });
      srv.once("error", (error) => ok({ error }));
      srv.listen(port, host, () => ok({ server: srv, port: srv.address().port }));
    }),
    closed: (srv) => new Promise((ok) => srv.once("close", () => ok())),
    sleep: (ms) => new Promise((ok) => setTimeout(ok, ms)),
    // A wait of Python's (signals.py's wait: time.sleep, a socket's, a child's, a server's) that a signal Python
    // handles ends (signals() below): [1, the signal's number], whose handler Python runs there; else [0, p's value].
    interruptible: (p) => new Promise((ok, no) => {
      const w = (num) => ok([1, num]);
      wakers.add(w);
      Promise.resolve(p).then((v) => { wakers.delete(w); ok([0, v ?? null]); }, (e) => { wakers.delete(w); no(e); });
    }),
  });
  // This package's setup (lib/webpod_py/setup.py: the environment's site-packages, what Pyodide lacks), then CPython's
  // main: -c, -m, the script, stdin, the REPL, as CPython runs them (Pyodide's run_main).
  const quiet = { messageCallback: () => {}, errorCallback: (m) => process.stderr.write(m + "\n") };
  // pip's micropip (pyodide/ has its wheel), into Pyodide's own site-packages: before setup makes sys.prefix the venv's.
  if (own === "pip") {
    // (Pyodide's own site-packages, in memory: not the environment's, which CPython took from pyvenv.cfg)
    const mem = "/lib/python" + VERSION().split(".").slice(0, 2).join(".") + "/site-packages";
    py.FS.mkdirTree(mem);
    py.runPython("from pathlib import Path\nimport pyodide._package_loader as L\nL.SITE_PACKAGES = L.TARGETS['site'] = Path(" + JSON.stringify(mem) + ")");
    // (its wheel from this package into Pyodide's package cache, where loadPackage looks first)
    const whl = JSON.parse(fs.readFileSync(path.join(PYODIDE, "pyodide-lock.json"), "utf8")).packages.micropip.file_name;
    const cached = path.join(cacheDir("pyodide-" + VERSION()), whl);
    if (!fs.existsSync(cached)) fs.copyFileSync(path.join(PYODIDE, whl), cached);
    await py.loadPackage("micropip", quiet);
    py.runPython("import sys\nif " + JSON.stringify(mem) + " not in sys.path:\n    sys.path.append(" + JSON.stringify(mem) + ")");
  }
  const lib = path.join(PKG, "lib");
  py.runPython("import sys\nsys.path.insert(0, " + JSON.stringify(lib) + ")\nimport webpod_py.setup\nsys.path.remove(" + JSON.stringify(lib) + ")");
  const dynlibs = py.pyimport("webpod_py.setup").main(py.toPy({ env, bytecode: !a.opts.includes("-B") && !process.env.PYTHONDONTWRITEBYTECODE, nosite: a.opts.includes("-S"), nousersite: a.opts.includes("-s") || a.opts.includes("-I") || !!process.env.PYTHONNOUSERSITE, environ: Object.fromEntries(["PYTHONINSPECT", "PYTHON_BASIC_REPL", "PYTHONWARNINGS"].map((k) => [k, process.env[k] ?? null])), warn: [...(a.opts.includes("-E") || a.opts.includes("-I") ? [] : (process.env.PYTHONWARNINGS ?? "").split(",").filter(Boolean)), ...a.warn], own: !!own, script, unbuffered: a.opts.includes("-u") || (!a.opts.includes("-E") && !a.opts.includes("-I") && !!process.env.PYTHONUNBUFFERED) })).toJs();
  // Pyodide's shared libraries the installed packages need (scipy's libopenblas: pip.py notes them).
  if (dynlibs.length) await py.loadPackage(dynlibs, quiet);
  const offSignals = signals(py, wakers, sig);
  // sys.exit or signal.raise_signal in a callback of node's (a server's handler, after the main program's stack
  // switched away): emscripten's exit() thrown there ends the process with its code (128 + n: by signal n, as CPython).
  const onUncaught = (e) => {
    // (a KeyboardInterrupt in a callback of node's, a loop's drain, while the REPL waited: as CPython's REPL says it)
    if (sig.interactive && e?.type === "KeyboardInterrupt") { process.stderr.write("\nKeyboardInterrupt\n"); return; }
    const st = e?.status ?? (e?.constructor?.name === "ExitStatus" ? e.status : undefined);
    if (typeof st !== "number") { process.stderr.write(String(e?.stack ?? e) + "\n"); process.exit(1); }
    const by = { 129: "SIGHUP", 130: "SIGINT", 143: "SIGTERM" }[st];
    if (by) { process.removeAllListeners(by); process.kill(process.pid, by); }
    process.exit(st);
  };
  process.on("uncaughtException", onUncaught);
  // (a program that waits on nothing of node's, an asyncio.Event, waits as CPython's does: node would end it)
  const alive = setInterval(() => {}, 1 << 30);
  let code, exited = false;
  try {
    code = jspi() ? await py._module.promisingRunMain() : py._module._run_main();
  } catch (e) {
    // (sys.exit: CPython's Py_Exit, which finalizes and exits)
    if (e?.constructor?.name !== "ExitStatus") throw e;
    code = e.status;
    exited = true;
  } finally {
    offSignals();
    clearInterval(alive);
    process.removeListener("uncaughtException", onUncaught);
  }
  if (reload) {
    const { supervise } = await import("./reload.mjs");
    const [c, sig] = await supervise(reload, { file: path.join(PKG, "bin", "python.mjs"), args: process.argv.slice(2) });
    if (sig) { process.removeAllListeners(sig); process.kill(process.pid, sig); }
    return c ?? 1;
  }
  if (exited) return code;
  // An uncaught KeyboardInterrupt ends the process by SIGINT, as CPython's main does.
  if (code && py.runPython("import sys\nisinstance(getattr(sys, 'last_exc', None), KeyboardInterrupt)")) { process.kill(process.pid, "SIGINT"); return 130; }
  // What CPython's finalization does that a program sees: atexit's functions, the streams flushed. (Not
  // Py_FinalizeEx: after a stack switch it ends in a fatal error.)
  try { py.runPython("import atexit, sys\nimport webpod_py.setup\nwebpod_py.setup.manual.append(1)\natexit._run_exitfuncs()\nfor s in (sys.stdout, sys.stderr):\n    try:\n        s.flush()\n    except Exception:\n        pass"); } catch {}
  return Number(code ?? 0);
}

/**
 * f() with Python's GIL held (CPython releases it around a blocking read, whose callbacks are JS here): CPython's
 * PyGILState_Ensure and _Release as Pyodide exports them (its module's, pinned with its version: see them on an update).
 */
function withGil(py, f) {
  const m = py._module, st = m._PyGILState_Ensure();
  try { return f(); } finally { m._PyGILState_Release(st); }
}

/**
 * node's SIGINT, SIGTERM and SIGHUP for the program: to its handler (signal.signal, a loop's add_signal_handler;
 * SIGINT's default one raises KeyboardInterrupt) where Python is: waiting (time.sleep, a socket's, a child's, a
 * server's: webpod_py/signals.py's wait) it runs it there; running it reads Pyodide's interrupt buffer itself; waiting
 * for asyncio.run's loop, the handler runs in the loop (signals.py's later); else it runs here. A signal it ignores
 * (SIG_IGN) is nothing; one of the default action ends the process, as CPython's. Returns what removes the listeners.
 */
const SIGNALS = { SIGINT: 2, SIGTERM: 15, SIGHUP: 1 };
function signals(py, wakers, sig) {
  const interrupt = sig.interrupt;
  const S = py.pyimport("webpod_py.signals");
  const handled = sig.handled = S.handled, later = S.later;
  const off = () => { for (const [name, fn] of on) process.off(name, fn); };
  const die = (name) => { off(); process.kill(process.pid, name); };
  const on = Object.entries(SIGNALS).map(([name, num]) => [name, () => {
    // (one the program ignores, SIG_IGN: nothing, as CPython's)
    const how = handled(num);
    if (how < 0) return die(name);
    if (!how) return;
    if (name === "SIGINT" && sig.stale?.()) return;
    // (host mode's signal word, which the controller wrote as it delivered this signal: 0, Python took it already as
    // it ran or read stdin)
    if (sig.word && !Atomics.load(interrupt, 0)) return;
    if (wakers.size) {
      const all = [...wakers];
      wakers.clear();
      // (not taken again by Python)
      Atomics.store(interrupt, 0, 0);
      for (const w of all) w(num);
      return;
    }
    if (!sig.word) interrupt[0] = num;
    setTimeout(() => {
      if (!interrupt[0]) return;
      // (Python runs from here on with it taken)
      Atomics.store(interrupt, 0, 0);
      if (later(num)) return;
      try { S.run(num); } catch (e) {
        if (e?.type !== "KeyboardInterrupt") throw e;
        process.stderr.write("\nKeyboardInterrupt\n");
        // (the REPL goes on: its prompt once what it waits for ends, as CPython's after a KeyboardInterrupt)
        if (!sig.interactive) die("SIGINT");
      }
    }, 20);
  }]);
  for (const [name, fn] of on) process.on(name, fn);
  return off;
}

/**
 * Outside host mode, a node without the current JSPI runs this program again with node 22's (--experimental-wasm-jspi:
 * WebAssembly.Suspender, which Pyodide takes too): asyncio.run and time.sleep need it. Returns its exit code, or null
 * when this node can run it itself.
 */
export async function withJspi(file) {
  if (host || jspi() || process.execArgv.includes("--experimental-wasm-jspi") || Number(process.versions.node.split(".")[0]) < 22) return null;
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, ["--experimental-wasm-jspi", ...process.execArgv, file, ...process.argv.slice(2)], { stdio: "inherit" });
  // The signals to it (a terminal's SIGINT reaches both: the process group's).
  const fwd = (sig) => () => { if (sig !== "SIGINT" || !process.stdin.isTTY) child.kill(sig); };
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, fwd(sig));
  const [code, signal] = await new Promise((ok) => child.on("exit", (c, s) => ok([c, s])));
  if (signal) { process.removeAllListeners(signal); process.kill(process.pid, signal); }
  return code ?? 1;
}

/** A cache directory of this package's under $HOME/.cache/webpod-python (wheels, Pyodide's packages). */
export function cacheDir(name) {
  const d = path.join(process.env.XDG_CACHE_HOME ?? path.join(process.env.HOME ?? "/root", ".cache"), "webpod-python", name);
  try { fs.mkdirSync(d, { recursive: true }); } catch {}
  return d;
}
