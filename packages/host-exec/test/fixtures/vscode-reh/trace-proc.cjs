// A preload (NODE_OPTIONS=--require) that records what a process reads of /proc and runs with child_process.exec:
// one JSON line each in $TRACE_PROC_FILE (the extension host's port finder, for the REH case).
const fs = require('fs'), cp = require('child_process');
const file = process.env.TRACE_PROC_FILE;
if (file) {
  const rec = (x) => { try { fs.appendFileSync(file, JSON.stringify({ pid: process.pid, at: Date.now(), ...x }) + '\n'); } catch {} };
  const sum = (v) => (typeof v === 'string' ? v.slice(0, 400) : Buffer.isBuffer(v) ? v.toString('utf8').slice(0, 400) : Array.isArray(v) ? v.slice(0, 40) : v);
  const isProc = (p) => typeof p === 'string' && p.startsWith('/proc');
  for (const name of ['readFile', 'readdir', 'readlink', 'stat']) {
    const orig = fs.promises[name];
    fs.promises[name] = async function (p, ...rest) {
      if (!isProc(p)) return orig.call(this, p, ...rest);
      try { const v = await orig.call(this, p, ...rest); rec({ op: name, p, ok: name === 'stat' ? (v.isDirectory() ? 'dir' : 'file') : /^\/proc\/net\//.test(p) ? String(v) : sum(v) }); return v; } catch (e) { rec({ op: name, p, err: e.code }); throw e; }
    };
  }
  const exec = cp.exec;
  cp.exec = function (cmd, ...rest) {
    const cb = typeof rest[rest.length - 1] === 'function' ? rest.pop() : null;
    const t = Date.now();
    return exec.call(this, cmd, ...rest, (err, stdout, stderr) => { rec({ op: 'exec', cmd, ms: Date.now() - t, err: err ? (err.code ?? String(err)) : null, stdout: sum(String(stdout)), stderr: sum(String(stderr)) }); cb?.(err, stdout, stderr); });
  };
}
