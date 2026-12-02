// The reload supervisor (lib/webpod_py/reload.py asks for it): runs the program again as its child, and again when a
// watched file changes, as werkzeug's, Django's and uvicorn's reloaders do with a subprocess. The ports the first child
// listened on (WEBPOD_PY_REPORT: "<asked> <got>" lines) are this process's from the first restart on: it listens on
// them and forwards each connection to the port the current child got (WEBPOD_PY_PORTS: the child listens on port 0
// for those), holding connections that come while a child starts, so a preview or a client waits instead of being
// refused. SIGINT, SIGTERM and SIGHUP go to the child; the supervisor ends as it does.
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

// fnmatch's * and ? on a name (or a path relative to a watched directory)
const glob = (p) => new RegExp("^" + p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$");
const SKIP = /(^|\/)(__pycache__|\.git|\.hg|\.venv|venv|node_modules|site-packages|\.mypy_cache|\.pytest_cache)(\/|$)/;

const say = {
  werkzeug: (f) => process.stderr.write(" * Detected change in '" + f + "', reloading\n * Restarting with stat\n"),
  django: (f) => process.stderr.write(f + " changed, reloading.\n"),
  uvicorn: (f, dir) => process.stderr.write("WARNING:  StatReloader detected changes in '" + path.relative(dir, f) + "'. Reloading...\n"),
};

export function supervise(req, { file, args, execArgv = process.execArgv }) {
  const report = path.join(os.tmpdir(), "webpod-py-reload-" + process.pid + ".ports");
  const include = req.include.map(glob), exclude = req.exclude.map(glob);
  const known = new Set(); // the ports the program listens on
  const held = new Map(); // port: our server
  const target = new Map(); // port: the current child's
  let pending = [], child = null, gen = 0, restarting = false, stopping = false, seen = 0, timer = null;
  let done;
  const finished = new Promise((ok) => { done = ok; });

  const forward = (sock, port) => {
    const to = target.get(port);
    if (to === undefined || !child) { sock.pause(); pending.push([sock, port]); return; }
    const out = net.connect(to, "127.0.0.1");
    sock.pipe(out).pipe(sock);
    const end = () => { sock.destroy(); out.destroy(); };
    sock.on("error", end); out.on("error", end);
  };
  const hold = (port) => new Promise((ok) => {
    if (held.has(port)) return ok();
    const srv = net.createServer({ allowHalfOpen: true, pauseOnConnect: true }, (s) => forward(s, port));
    srv.on("error", (e) => { process.stderr.write("webpod reload: port " + port + ": " + e.message + "\n"); ok(); });
    srv.listen(port, () => { held.set(port, srv); ok(); });
  });
  const readReport = () => {
    let text = "";
    try { text = fs.readFileSync(report, "utf8"); } catch { return; }
    const lines = text.split("\n").filter(Boolean);
    for (const line of lines.slice(seen)) {
      const [asked, got] = line.split(" ").map(Number);
      known.add(asked);
      if (held.has(asked)) target.set(asked, got);
    }
    seen = lines.length;
    const ready = pending.filter(([, p]) => target.has(p));
    pending = pending.filter(([, p]) => !target.has(p));
    for (const [s, p] of ready) { forward(s, p); s.resume(); }
  };
  const poll = setInterval(readReport, 50);

  const start = () => {
    fs.writeFileSync(report, "");
    seen = 0;
    target.clear();
    gen++;
    const env = { ...process.env, ...req.env, WEBPOD_PY_SUPERVISED: "1", WEBPOD_PY_RESTART: String(gen - 1), WEBPOD_PY_REPORT: report, WEBPOD_PY_PORTS: [...held.keys()].join(",") };
    const c = spawn(process.execPath, [...execArgv, file, ...args], { stdio: "inherit", env });
    child = c;
    c.on("exit", (code, signal) => {
      if (child === c) child = null;
      if (restarting) return;
      // An end of its own: by a signal of ours or with 0, the supervisor's too; an error (an edit that does not
      // import) waits for the next change.
      if (stopping || code === 0 || signal) finish(code, signal);
    });
  };
  const finish = (code, signal) => {
    clearInterval(poll);
    for (const s of held.values()) s.close();
    for (const [s] of pending) s.destroy();
    try { fs.unlinkSync(report); } catch {}
    for (const w of watchers) w.close();
    done([code, signal]);
  };
  let again = null;
  const restart = async (changed) => {
    if (stopping) return;
    // (a change while a child starts: once more after it)
    if (restarting) { again = changed; return; }
    restarting = true;
    (say[req.style] ?? say.werkzeug)(changed, req.watch[0]);
    readReport();
    const old = child;
    if (old) {
      const gone = new Promise((ok) => old.once("exit", ok));
      old.kill("SIGTERM");
      const t = setTimeout(() => old.kill("SIGKILL"), 5000);
      await gone;
      clearTimeout(t);
    }
    for (const p of known) await hold(p);
    restarting = false;
    start();
    if (again) { const f = again; again = null; restart(f); }
  };

  // Each directory watched by itself (a recursive watch follows a file's inode, which an editor's or sed -i's replace
  // leaves), its subdirectories as they come.
  const watchers = [];
  const watched = new Set();
  const changed = (root, file) => {
    const rel = path.relative(root, file);
    if (SKIP.test(rel)) return;
    const base = path.basename(file);
    if (!include.some((r) => r.test(base) || r.test(rel)) || exclude.some((r) => r.test(base) || r.test(rel))) return;
    clearTimeout(timer);
    timer = setTimeout(() => restart(file), 150);
  };
  const watchDir = (root, dir, depth = 0) => {
    if (watched.has(dir) || depth > 12 || SKIP.test(path.relative(root, dir))) return;
    watched.add(dir);
    try {
      watchers.push(fs.watch(dir, (ev, name) => {
        if (!name) return;
        const file = path.join(dir, String(name));
        if (process.env.WEBPOD_PY_RELOAD_DEBUG) process.stderr.write("[reload] " + ev + " " + file + "\n");
        try { if (fs.statSync(file).isDirectory()) return watchDir(root, file, depth + 1); } catch {}
        changed(root, file);
      }));
    } catch (e) {
      if (depth === 0) process.stderr.write("webpod reload: cannot watch " + dir + ": " + e.message + "\n");
      return;
    }
    try { for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) watchDir(root, path.join(dir, e.name), depth + 1); } catch {}
  };
  for (const dir of req.watch) watchDir(dir, dir);
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => {
    stopping = true;
    if (child) child.kill(sig); else finish(null, sig);
  });
  start();
  return finished;
}
