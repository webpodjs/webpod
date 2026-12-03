// Child processes for Python's subprocess (lib/webpod_py/procs.py): node's child_process.spawn, the children kept
// here by number with their pipes' data buffered, so that Python reads what is there at once and waits for more
// (and for the exit) through JSPI. A node script (a launcher of ours, bin/python.mjs) runs on this node.
import { spawn } from "node:child_process";
import fs from "node:fs";

const procs = new Map();
let next = 1;
const wake = (p) => { const all = [...p.waiters]; p.waiters.clear(); for (const w of all) w(); };
const stream = () => ({ chunks: [], size: 0, eof: false });

// (a script whose first line runs node: on this node, executable or not)
function nodeScript(file) {
  if (/\.(mjs|cjs|js)$/.test(file)) return true;
  try {
    const fd = fs.openSync(file, "r"), b = Buffer.alloc(64), n = fs.readSync(fd, b, 0, 64, 0);
    fs.closeSync(fd);
    return /^#!\s*\S*(\/env\s+(-S\s+)?)?node\b/.test(b.subarray(0, n).toString("latin1"));
  } catch { return false; }
}

export const procsApi = {
  // stdio: [stdin, stdout, stderr], each "pipe", "inherit" or "ignore"; stderr "stdout": into stdout's pipe
  spawn: (file, args, cwd, env, stdio) => new Promise((ok) => {
    const io = [...stdio];
    const merge = io[2] === "stdout";
    if (merge) io[2] = "pipe";
    // (with this node's flags: a python of ours then needs no second node for JSPI, which a kill would leave behind)
    const [cmd, argv] = file.includes("/") && nodeScript(file) ? [process.execPath, [...process.execArgv, file, ...args]] : [file, args];
    let c;
    try { c = spawn(cmd, argv, { cwd, env: Object.fromEntries(env), stdio: io, argv0: file }); } catch (e) { return ok({ error: { code: e.code ?? "EIO", message: e.message } }); }
    const p = { id: next++, c, out: stream(), err: stream(), code: null, signal: null, exited: false, waiters: new Set() };
    const pump = (s, into) => { s?.on("data", (b) => { into.chunks.push(b); into.size += b.length; wake(p); }); s?.on("end", () => { into.eof = true; wake(p); }); };
    pump(c.stdout, p.out);
    pump(c.stderr, merge ? p.out : p.err);
    if (merge) { let ends = 0; p.out.eof = false; const one = () => { if (++ends === 2) { p.out.eof = true; wake(p); } }; c.stdout?.removeAllListeners("end"); c.stdout?.on("end", one); c.stderr?.on("end", one); }
    c.stdin?.on("error", () => {});
    c.once("spawn", () => { procs.set(p.id, p); ok({ id: p.id, pid: c.pid }); });
    c.once("error", (e) => { if (!procs.has(p.id)) ok({ error: { code: e.code ?? "EIO", message: e.message } }); });
    // (its exit is the process's, as wait() is on CPython; its pipes end when whoever holds them ends)
    c.once("exit", (code, signal) => { p.code = code; p.signal = signal; p.exited = true; wake(p); });
  }),
  // a pipe's data: up to n bytes, 0 at its end, -1 when nothing yet
  read: (id, which, n) => {
    const p = procs.get(id), s = which === 2 ? p.err : p.out;
    if (s.size === 0) return s.eof ? 0 : -1;
    const out = [];
    let k = 0;
    while (k < n && s.chunks.length) {
      const c = s.chunks[0];
      if (k + c.length <= n) { out.push(c); k += c.length; s.chunks.shift(); } else { out.push(c.subarray(0, n - k)); s.chunks[0] = c.subarray(n - k); k = n; }
    }
    s.size -= k;
    const b = Buffer.concat(out);
    return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  },
  write: (id, bytes) => { const p = procs.get(id); return p.c.stdin?.write(Buffer.from(bytes)) ?? false; },
  closeStdin: (id) => { procs.get(id)?.c.stdin?.end(); },
  // the exit: [code, signal name], or null while it runs
  status: (id) => { const p = procs.get(id); return p?.exited ? [p.code, p.signal] : null; },
  // until what (r: stdout's data, e: stderr's, x: the exit) is there, or timeoutMs (< 0: none); true if it is
  wait: (id, what, timeoutMs) => new Promise((ok) => {
    const p = procs.get(id);
    const there = () => (what === "x" ? p.exited : what === "e" ? p.err.size > 0 || p.err.eof : p.out.size > 0 || p.out.eof);
    if (there()) return ok(true);
    let t = null;
    const check = () => { if (there()) { clearTimeout(t); ok(true); } else p.waiters.add(check); };
    p.waiters.add(check);
    if (timeoutMs >= 0) t = setTimeout(() => { p.waiters.delete(check); ok(false); }, timeoutMs);
  }),
  // until there is data or an end on a pipe that is wanted (stdout, stderr), or the exit, or timeoutMs (< 0: none)
  waitPipes: (id, out, err, timeoutMs) => new Promise((ok) => {
    const p = procs.get(id);
    const there = () => (out && (p.out.size > 0 || p.out.eof)) || (err && (p.err.size > 0 || p.err.eof));
    if (there()) return ok(true);
    let t = null;
    const check = () => { if (there()) { clearTimeout(t); ok(true); } else p.waiters.add(check); };
    p.waiters.add(check);
    if (timeoutMs >= 0) t = setTimeout(() => { p.waiters.delete(check); ok(false); }, timeoutMs);
  }),
  kill: (id, sig) => { const p = procs.get(id); if (p && !p.exited) p.c.kill(sig); },
  release: (id) => { procs.delete(id); },
};
