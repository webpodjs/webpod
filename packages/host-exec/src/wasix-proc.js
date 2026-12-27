// A WASIX program's children (wasix-lite's stage 2, docs/design/wasix-lite.md §2.2, §4.3): its process side's
// (wasi-worker.js, the light Worker that takes the process's events while its thread runs the wasm) answers to the
// thread's proc_spawn, proc_join and proc_signal calls. A child starts as a host process's does (worker.js host.spawn):
// spawn-route picks node, wasi (another light Worker), guest or answer; the controller starts it on a port of this
// Worker's, where its output and its end come. Its fds 0 to 2 are what the thread's table made of them (wasix-lite.js
// specOf): the process's own (its output goes on to the owner as this process's), a pipe's end (a host child reads the
// pipe itself; what any child writes is put into the pipe here, its credit given back once it is in, so a parent
// that does not read holds it; a guest child's stdin is pumped from the pipe), a file (opened again by path, at the
// offset it had; a host child's stdin pumped from it), or nothing. Its end is kept until a join takes it, SIGCHLD goes to
// the thread, and the pipe ends it held are let go once what it wrote is in (holders: the last holder's end is EOF, or
// EPIPE).
import { listedIn, probedOnly, route, vfsRouteFs, which } from "./spawn-route.js";
import { PipeReader, PipeWriter } from "./pipe.js";
import { SIGNAL_NAMES } from "./wasix-lite.js";

const te = new TextEncoder();
const realmSetTimeout = globalThis.setTimeout;
const sleep = (ms) => new Promise((r) => realmSetTimeout(r, ms));
// WASI's errnos (wasi-preview1.js's E): ENOENT, ECHILD, ESRCH, EPERM, EINVAL; a VFS error's code, as createWasi maps it.
const E = { NOENT: 44, CHILD: 12, SRCH: 71, PERM: 63, INVAL: 28, ACCES: 2, NOTDIR: 54, IO: 29 };
const ERRNO_OF = { ENOENT: E.NOENT, EACCES: E.ACCES, ENOTDIR: E.NOTDIR, EINVAL: E.INVAL };
// kill-pid's answer (Linux's errnos) as WASI's.
const KILL_ERRNO = { 1: E.PERM, 3: E.SRCH, 22: E.INVAL };
const SIGCHLD = 17;
const STDIN_CHUNK = 1 << 16;

// Waits until the pipe's word at index changes or a short time passes (WebKit loses cross-Worker waitAsync wake-ups:
// PipeWriter.write's race).
const changed = async (i, index) => {
  const x = Atomics.waitAsync(i, index, Atomics.load(i, index), 50);
  if (x.async) await Promise.race([x.value, sleep(20)]);
};

/**
 * @param o.vfs the process side's VFS (MountVfs), o.post its messages to the controller, o.ctlCall its synchronous ones,
 *   o.sink the owner's (its output), o.raise(sig) a signal to the thread, o.answer(id, reply) a call's answer,
 *   o.newPid(), o.pid, o.env, o.stdin (the process's stdin pipe), o.guest (the fallback tables' patterns), o.noGuest (a
 *   pod without a guest: its shell is the host shell, spawn-route.js), o.execPath,
 * o.onEvent() after what a child did here (its output into a pipe, its end: waits look again),
 * o.stopped(pid) -> a promise of a killed wasm child's Workers no longer running it (proc-lock.js), o.stdinDemand
 * (the process's stdin comes on demand: a child that inherits it asks for it too, its stdin-want to the owner),
 * o.bell(sid) a socket's doorbell (wasix-net.js's: what is in its tx goes out, what it held for rx comes in), for a
 * child's stdio of a socket
 */
export function wasixProcess(o) {
  const routeFs = vfsRouteFs(o.vfs);
  const children = new Map(); // pid -> a running child
  const ended = new Map(); // pid -> { code, signal }: ended, not joined yet
  const joins = []; // { id, pid }: joins waiting
  let lastJoin = null; // { id, pid, end }: the last join answered (a cancelled call's is put back)

  const abs = (p, cwd) => {
    const out = [];
    for (const c of (p.startsWith("/") ? p : cwd + "/" + p).split("/")) { if (c === "..") out.pop(); else if (c && c !== ".") out.push(c); }
    return "/" + out.join("/");
  };
  // The fallback tables (worker.js's): start's, and the project's.
  const projectTable = () => { try { const t = JSON.parse(new TextDecoder().decode(routeFs.head("/workspace/.webpod/host-exec.json", 1 << 16) ?? new Uint8Array())); return Array.isArray(t?.guest) ? t.guest : []; } catch { return []; } };
  const listed = (script) => { const p = listedIn(o.guest ?? [], script) ?? listedIn(projectTable(), script); return p && "listed in a fallback table (" + p + ")"; };
  // A program the host has not got: whether the guest has one (the controller's lookup there), else ENOENT.
  const inGuest = (file, env, cwd) => {
    const dirs = file.includes("/") ? [null] : (env.PATH ?? "/usr/local/bin:/usr/bin:/bin").split(":");
    return !!o.ctlCall({ type: "guest-which", candidates: dirs.map((d) => abs(d === null ? file : (d || ".") + "/" + file, cwd)) }).found;
  };

  // ---- a child's output, into what its fd is ----
  const readerGone = (c, fd) => c.port?.postMessage({ type: "fd-closed", fd });
  // Into a pipe, as it has room; nothing once its reader is gone (the child is told: EPIPE there).
  const intoPipe = async (c, fd, spec, data) => {
    const w = new PipeWriter(spec.sab);
    for (let off = 0; off < data.length; ) {
      const n = w.writeSync(data.subarray(off), true);
      if (n === -2) return readerGone(c, fd);
      if (n > 0) { off += n; o.onEvent?.(); if (spec.socket !== undefined) o.bell?.(spec.socket); }
      else await changed(w.i, 1);
    }
  };
  const intoFile = (spec, data) => {
    try {
      spec.vfd ??= o.vfs.open(spec.path, 1 | (spec.append ? 0o2000 : 0), 0o666);
      const n = o.vfs.write(spec.vfd, data, 0, data.length, spec.append ? -1 : spec.pos);
      if (!spec.append) spec.pos += n;
    } catch {}
  };
  const deliver = (c, fd, data) => {
    const n = data.length, spec = fd <= 2 ? c.stdio[fd] : c.extra.get(fd);
    if (!spec || spec.kind === "read" || (spec.kind === "inherit" && spec.n === 0)) return c.took(n);
    if (spec.kind === "inherit") { o.sink({ type: "out", fd: spec.n, data }, [data.buffer]); return c.took(n); }
    if (spec.kind === "file") { intoFile(spec, data); return c.took(n); }
    c.writes = c.writes.then(() => intoPipe(c, fd, spec, data)).then(() => c.took(n));
  };
  // ---- its stdin from a pipe of the process's, a file, or the process's own ----
  const readFile = (spec, each) => {
    let fd;
    try {
      fd = o.vfs.open(spec.path, 0, 0);
      const buf = new Uint8Array(STDIN_CHUNK);
      for (let pos = spec.pos, n; (n = o.vfs.read(fd, buf, 0, buf.length, pos)) > 0; pos += n) each(buf.slice(0, n));
    } catch {} finally { if (fd !== undefined) try { o.vfs.close(fd); } catch {} }
  };
  // A host child's stdin pipe filled from a file.
  const fileToPipe = (spec) => {
    const sab = PipeWriter.create(), w = new PipeWriter(sab), chunks = [];
    readFile(spec, (b) => chunks.push(b));
    (async () => { for (const b of chunks) await w.write(b); w.close(); })();
    return sab;
  };
  // A guest child's stdin: stdin messages (acknowledged, when the controller says so, before the next), its end.
  const toGuest = async (c, next) => {
    for (;;) {
      if (c.exited) return;
      const b = await next();
      if (b === null) return c.port.postMessage({ type: "stdin-end" });
      c.port.postMessage({ type: "stdin", data: b, ...(c.acks ? { ack: true } : {}) }, [b.buffer]);
      if (c.acks) await new Promise((r) => c.stdinWaits.push(r));
    }
  };
  const fromPipe = (sab) => {
    const r = new PipeReader(sab), buf = new Uint8Array(STDIN_CHUNK);
    return async () => { for (;;) { const n = r.read(buf, true); if (n > 0) return buf.slice(0, n); if (n === 0) return null; await changed(r.i, 0); } };
  };
  const guestStdin = (c, spec) => {
    if (!spec) return;
    if (spec.kind === "read") toGuest(c, fromPipe(spec.sab));
    else if (spec.kind === "inherit" && spec.n === 0 && o.stdin) toGuest(c, fromPipe(o.stdin));
    else if (spec.kind === "file") { const chunks = []; readFile(spec, (b) => chunks.push(b)); toGuest(c, async () => chunks.shift() ?? null); }
    else c.port.postMessage({ type: "stdin-end" });
  };

  // ---- start, end ----
  const start = (c) => {
    const ch = new MessageChannel();
    c.port = ch.port1;
    c.port.onmessage = ({ data: m }) => onChild(c, m);
    const s0 = c.stdio[0];
    let stdin = null;
    if (!c.guest && s0) stdin = s0.kind === "read" ? s0.sab : s0.kind === "inherit" && s0.n === 0 ? o.stdin ?? null : s0.kind === "file" ? fileToPipe(s0) : null;
    // What this process took of its output: a host child's outCredit, a guest child's out-ack.
    c.credit = c.guest ? null : new SharedArrayBuffer(8);
    c.took = (n) => {
      if (!n) return;
      if (c.guest) return c.port.postMessage({ type: "out-ack", bytes: n });
      const i = new Int32Array(c.credit);
      Atomics.add(i, 0, n);
      Atomics.notify(i, 0);
    };
    const r = c.route;
    o.post({
      type: "spawn", pid: c.pid, ppid: o.pid, runner: r.kind, argv: r.argv, file: c.file, env: c.env, cwd: c.cwd,
      ...(r.kind === "wasi" ? { wasm: r.module, ...(r.memoryMB ? { memoryMB: r.memoryMB, what: r.what } : {}) } : {}),
      stdio: c.stdio.map((x) => (x ? "pipe" : "ignore")), ...(r.reason ? { reason: r.reason } : {}),
      ...(c.credit ? { outCredit: c.credit } : { outAcks: true }), stdin, port: ch.port2,
      ...(!c.guest && c.extra.size ? { fds: [...c.extra].map(([fd, x]) => ({ fd, sab: x.kind === "read" ? x.sab : closedPipe() })) } : {}),
      ...(c.signals.length ? { signals: c.signals } : {}),
      ...(o.stdinDemand && stdin && stdin === o.stdin ? { stdinDemand: true } : {}),
      ...(r.landlock ? { landlock: r.landlock } : {}),
      ...(o.vfs.landlock ? { landlockInherited: o.vfs.landlock.layers } : {}),
    }, [ch.port2]);
    if (c.guest) guestStdin(c, s0);
    // A socket's rx as its stdin: the socket's doorbell as the child takes from it (the process side holds what rx had
    // no room for until then)
    if (s0?.kind === "read" && s0.socket !== undefined) void (async () => { const i = new Int32Array(s0.sab, 0, 4); while (!c.exited) { await changed(i, 1); o.bell?.(s0.socket); } })();
  };
  const closedPipe = () => { const sab = PipeWriter.create(16); new PipeWriter(sab).close(); return sab; };
  const finish = (c, code, signal) => {
    if (c.exited) return;
    c.exited = true;
    children.delete(c.pid);
    for (const r of c.stdinWaits.splice(0)) r();
    c.port?.close();
    if (c.port) o.post({ type: "reap", pid: c.pid });
    for (const spec of c.stdio) if (spec?.vfd !== undefined) try { o.vfs.close(spec.vfd); } catch {}
    // the pipe ends it held, once what it wrote is in
    c.writes.then(() => {
      for (const [sab, [h, side]] of c.held) {
        if (Atomics.sub(new Int32Array(h), side, 1) !== 1) continue;
        if (side === 0) new PipeWriter(sab).close(); else new PipeReader(sab).close();
      }
      o.onEvent?.();
    });
    ended.set(c.pid, { code, signal });
    o.raise(SIGCHLD);
    serve();
  };
  // A host child that falls back (worker.js's fellBack): again in the guest when nothing visible happened yet, else 70.
  const fellBack = (c, m) => {
    o.post({ type: "reap", pid: c.pid });
    if (c.killed) return finish(c, null, c.killed);
    if (m.rerun) {
      c.port.close();
      c.guest = true;
      c.route = { kind: "guest", argv: c.args, reason: m.reason };
      return start(c);
    }
    deliver(c, 2, te.encode("webpod: " + m.reason + "; this program needs regular node (WEBPOD_NODE=guest)\n"));
    finish(c, 70, null);
  };
  const onChild = (c, m) => {
    if (m.type === "out") { if (c.exited) c.took(m.data.length); else deliver(c, m.fd, m.data); }
    else if (m.type === "exit") finish(c, m.code ?? null, m.signal ?? null);
    else if (m.type === "fallback") fellBack(c, m);
    else if (m.type === "signals") c.handled = m.signals;
    else if (m.type === "acks") c.acks = true;
    else if (m.type === "stdin-ack") c.stdinWaits.shift()?.();
    else if (m.type === "stdin-want") o.sink(m);
  };

  const spawn = (x) => {
    // execvp's search of path when it asks, else a path (relative to its cwd)
    const file = x.search || x.file.includes("/") ? x.file : "./" + x.file;
    const env = x.env ?? o.env ?? {}, routeEnv = x.search ? { ...env, PATH: x.path } : env;
    let r;
    try { r = route({ file, args: x.args, env: routeEnv, cwd: x.cwd }, { fs: routeFs, execPath: o.execPath, wasm: { has: () => false }, wasi: true, listed, shell: !x.fds?.length, noGuest: o.noGuest }); }
    catch (e) { return { errno: ERRNO_OF[e?.code] ?? E.IO }; }
    // (and a guest child the route did not look for, sh -c's shell as named: of a path neither the host nor the guest
    // has, ENOENT, as execve's; CPython's subprocess tries PATH's directories in turn)
    // (a pod without a guest: ENOENT, the page told of it)
    if (o.noGuest && r.kind === "guest" && probedOnly(file, r.reason)) return { errno: E.NOENT };
    if (o.noGuest && r.kind === "guest") { o.post({ type: "needs-guest", argv: x.args?.length ? [...x.args] : [file], reason: r.reason ?? "" }); return { errno: E.NOENT }; }
    // (a confined process's: the program's file needs its execute right, and a landlock-run's command too: landlock.js)
    if (o.vfs.landlock) {
      const p = which(file, routeEnv, x.cwd, routeFs);
      if ([p, r.landlockExec].some((q) => q && !o.vfs.landlock.executable(q))) return { errno: E.ACCES };
    }
    const unseen = r.reason === "not found on the host" || (file.includes("/") && routeFs.kind(abs(file, x.cwd)) === null);
    if (r.kind === "guest" && unseen && !inGuest(file, routeEnv, x.cwd)) return { errno: E.NOENT };
    // its environment its own (the route's adds PWD, a launcher's own variables), its PATH as given
    const childEnv = r.env ? { ...r.env } : { ...env };
    if (x.search) { if ("PATH" in env) childEnv.PATH = env.PATH; else delete childEnv.PATH; }
    const ignored = new Set();
    for (const s of x.signals ?? []) { if (s.disp === 1) ignored.add(s.sig); else ignored.delete(s.sig); }
    const c = {
      pid: o.newPid(), file, args: x.args, env: childEnv, cwd: x.cwd, route: r, guest: r.kind === "guest",
      stdio: x.stdio, extra: new Map((x.fds ?? []).map((f) => [f.fd, f])), signals: [...ignored].map((sig) => ({ sig, disp: 1 })), ignored,
      held: new Map([...x.stdio, ...(x.fds ?? [])].filter((s) => s?.holders).map((s) => [s.sab, [s.holders, s.kind === "write" ? 0 : 1]])),
      exited: false, killed: null, handled: [], acks: false, stdinWaits: [], writes: Promise.resolve(), port: null, took: () => {},
    };
    if (r.kind === "answer") {
      // nothing to run: its output, its end (on a turn of its own, as a child's events come)
      realmSetTimeout(() => { if (r.stdout) deliver(c, 1, te.encode(r.stdout)); finish(c, 0, null); }, 0);
    } else start(c);
    children.set(c.pid, c);
    return { pid: c.pid };
  };

  // ---- join ----
  const answerJoin = (id, pid) => {
    const end = ended.get(pid);
    ended.delete(pid);
    lastJoin = { id, pid, end };
    o.answer(id, { pid, code: end.code, signal: end.signal ? SIGNAL_NAMES.indexOf(end.signal) : 0 });
  };
  const readyFor = (pid) => (pid === null ? ended.keys().next().value : ended.has(pid) ? pid : undefined);
  const serve = () => {
    for (let k = 0; k < joins.length; ) {
      const pid = readyFor(joins[k].pid);
      if (pid === undefined) { k++; continue; }
      answerJoin(joins.splice(k, 1)[0].id, pid);
    }
  };
  const join = (id, pid, nonblock) => {
    const ready = readyFor(pid);
    if (ready !== undefined) return answerJoin(id, ready);
    if (!(pid === null ? children.size : children.has(pid))) return o.answer(id, { errno: E.CHILD });
    if (nonblock) return o.answer(id, { nothing: true, pid: pid ?? 0 });
    joins.push({ id, pid });
  };

  // ---- signals to others: its children's kill (worker.js's: a host child with a handler for it gets it, else its Worker
  // ends), anyone else's the controller's kill-pid ----
  const kill = (c, sig) => {
    const name = SIGNAL_NAMES[sig];
    if (!c.guest && c.handled.includes(sig)) return c.port.postMessage({ type: "signal", signal: sig });
    // (node ignores SIGPIPE: a node child without a handler for it goes on)
    if (!c.guest && c.route.kind === "node" && sig === 13) return;
    // one it ignores (its parent's disposition) and has no handler for: nothing
    if (c.ignored.has(sig)) return;
    if (!c.port) return;
    c.killed ??= name;
    if (c.guest) c.port.postMessage({ type: "kill", signal: name });
    else { o.post({ type: "kill", pid: c.pid, signal: name }); stoppedThen(c, () => finish(c, null, name)); }
  };
  // A killed host child's end: a wasm one's once nothing of it runs any more (worker.js's), else on a turn of its own.
  const stoppedThen = (c, end) => (c.route.kind === "wasi" && o.stopped ? o.stopped(c.pid).then(end) : realmSetTimeout(end, 0));
  const signal = (pid, sig) => {
    const c = children.get(pid);
    if (c) { if (sig) kill(c, sig); return {}; }
    if (ended.has(pid)) return {};
    const r = o.ctlCall({ type: "kill-pid", pid, signal: sig ? SIGNAL_NAMES[sig] ?? null : null, signum: sig });
    return r.errno ? { errno: KILL_ERRNO[r.errno] ?? E.INVAL } : {};
  };

  return {
    /** A call of the thread's (wasi-worker.js): its answer now, or later (a join that waits). */
    call(x) {
      if (x.op === "spawn") return o.answer(x.id, spawn(x));
      if (x.op === "join") return join(x.id, x.pid, x.nonblock);
      if (x.op === "signal") return o.answer(x.id, signal(x.pid, x.sig));
      o.answer(x.id, { errno: E.INVAL });
    },
    /** A call the thread gave up (a signal ended its wait): a join waiting goes, one answered is put back. */
    cancel(id) {
      const k = joins.findIndex((j) => j.id === id);
      if (k >= 0) joins.splice(k, 1);
      else if (lastJoin?.id === id) { ended.set(lastJoin.pid, lastJoin.end); lastJoin = null; }
    },
    /** The controller's: a child another process killed (kill-pid). */
    childExit(pid, signal) { const c = children.get(pid); if (c && c.route.kind === "wasi" && o.stopped) o.stopped(pid).then(() => finish(c, null, signal)); else if (c) finish(c, null, signal); },
    /** Its process's end: the children go with it, as the controller ends a process's tree. */
    children: () => [...children.keys()],
  };
}
