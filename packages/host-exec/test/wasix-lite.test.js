// wasix-lite's step 1 on createWasi in node: xprobe's subcommands (fixtures/xprobe) with an
// in-memory file system, the outputs and the ends (exit codes, signals) checked against what POSIX gives.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setWaitHook } from "../src/pipe.js";
import { createWasi } from "../src/wasi-preview1.js";
import { memoryImport, wasixLite } from "../src/wasix-lite.js";
import { xprobe } from "./fixtures/xprobe/xprobe.js";
import { wxprobeThreads } from "./fixtures/wxprobe/wxprobe-threads.js";
import { wxprobe } from "./fixtures/wxprobe/wxprobe.js";

const mod = new WebAssembly.Module(xprobe);
const td = new TextDecoder();
// /x (the cwd), /x/sub, /x/file
const fs = {
  stat: (p) => {
    if (["/", "/x", "/x/sub"].includes(p)) return { type: "dir" };
    if (p === "/x/file") return { type: "file", size: 0 };
    throw { code: "ENOENT" };
  },
  // (no links: crt-cwd's realpath of the cwd)
  readlink: () => { throw { code: "EINVAL" }; },
};

function run(args, { proc = {}, tty = [false, false, false], module = mod } = {}) {
  const out = { 1: "", 2: "" };
  const hooks = {};
  // As a WASIX thread's (wasi-worker.js): sleeps and pipes' waits in slices, its signals looked at between them.
  const tick = new Int32Array(new SharedArrayBuffer(4));
  const w = createWasi({
    args: ["xprobe", ...args], env: {}, cwd: "/x", fs, hooks,
    stdio: { read: () => 0, write: (fd, b) => { out[fd] += td.decode(b); }, tty, pipe: "socket" },
    sleep: (ns) => { for (let end = performance.now() + Number(ns) / 1e6, left; (left = end - performance.now()) > 0; ) { Atomics.wait(tick, 0, 0, Math.min(left, 20)); hooks.interrupt(); } },
  });
  const wx = wasixLite(w.core, proc);
  Object.assign(hooks, wx.hooks);
  const instance = new WebAssembly.Instance(module, { ...w.imports, wasix_32v1: wx.imports });
  const r = { code: null, signal: null, stdout: "", stderr: "" };
  setWaitHook(wx.hooks.interrupt);
  try { r.code = w.start(instance); } catch (e) { if (e?.signal) r.signal = e.signal; else r.error = e; } finally { setWaitHook(null); }
  r.stdout = out[1];
  r.stderr = out[2];
  return r;
}

// wxprobe's epoll and eventfd (libwebpod-wasix's webpod-wasix-epoll.c), as the native build prints them.
test("epoll: the interest list, level-triggered, EPOLLONESHOT, a hang-up, a timeout, a closed fd gone; eventfd's counter", () => {
  const m = new WebAssembly.Module(wxprobe);
  assert.deepEqual(run(["epoll"], { module: m }), { code: 0, signal: null, stdout: "create 1 cloexec 1\nadd 0\nadd again -1 1\nempty 0\nreadable 1 in 1 data 1\nstill 1\ndrained 0\nwritable 1 out 1 fd 1\ndel 0\nmod 0\noneshot 1 then 0\nhangup 1 hup 1\ntimeout 0 waited 1\nclosed 0\ndel absent -1 1\nbad op -1 1\nnot an epoll -1 1\n", stderr: "" });
  assert.deepEqual(run(["eventfd"], { module: m }), { code: 0, signal: null, stdout: "read 8 3\nempty -1 1\nsummed 7\nsemaphore 1 1 then -1 1\nepoll idle 0 woken 1 fd 1\npoll 1 in 1 out 1\nshort read -1 1\n", stderr: "" });
});

test("fd_dup and fd_dup2: one open file description, FD_CLOEXEC per fd, the lowest free fd", () => {
  assert.deepEqual(run(["dup"]), { code: 0, signal: null, stdout: "a;dup 0 via-dup;dup2 0 10 cloexec 1 0 1 close 0 write-closed -8 dup-bad 8\n", stderr: "" });
});

test("fd 1 replaced by a pipe's write end: what the program writes there comes out of the read end", () => {
  assert.deepEqual(run(["dup2-stdout"]), { code: 0, signal: null, stdout: "", stderr: "fd 1 read 13 [into the pipe] then 0\n" });
});

test("fd_pipe: a socket's type, non-blocking reads and writes (64 KB), EOF once the write end is closed", () => {
  assert.equal(run(["pipe"]).stdout, "pipe 0 write 5 read 5 hello type 6 empty -6 full 0 65536 again 6 drained 65536 -6 eof 0\n");
});

test("a pipe without a reader: SIGPIPE to the callback and EPIPE, or the end by SIGPIPE", () => {
  assert.equal(run(["epipe"]).stdout, "write -64 got 1 13\n");
  assert.deepEqual(run(["epipe-default"]), { code: null, signal: 13, stdout: "", stderr: "" });
});

test("poll_oneoff on pipes: readable, writable, a timeout, a hang-up", () => {
  const t0 = performance.now();
  assert.equal(run(["poll"]).stdout, "empty 0 writable 1 1 readable 1 1 timeout 0 hangup 1 1\n");
  assert.ok(performance.now() - t0 >= 25);
});

test("getcwd and chdir: the process's cwd, relative paths, errors as chdir(2)'s", () => {
  assert.equal(run(["cwd"]).stdout, "0 /x chdir 0 /x/sub 6 up 0 /x missing 44 file 54 small 68 2\n");
});

test("proc_id, proc_parent, thread_id, thread_parallelism", () => {
  assert.equal(run(["ids"], { proc: { pid: 4242, ppid: 4200, cpus: 4 } }).stdout, "pid 0 4242 ppid 0 4200 other 71 tid 0 0 cpus yes\n");
});

test("tty_get and tty_set: the terminal's size and flags, raw mode to the process", () => {
  assert.equal(run(["tty"]).stdout, "tty 58\n");
  const raw = [];
  assert.equal(run(["tty"], { tty: [true, true, false], proc: { tty: () => ({ cols: 100, rows: 30 }), setRaw: (r) => raw.push(r) } }).stdout, "tty 100 30 110 echo 1 line 1 set 0 echo 0 line 0\n");
  assert.deepEqual(raw, [true]);
});

test("signals: the parent's dispositions, the callback, a default action asked for from it, default actions", () => {
  assert.deepEqual(run(["signals"], { proc: { signals: [{ sig: 2, disp: 1 }] } }), { code: null, signal: 15, stdout: "dispositions 1 2:1 got 2: 10 17\n", stderr: "" });
  assert.deepEqual(run(["raise-default"]), { code: null, signal: 15, stdout: "after SIGCHLD\n", stderr: "" });
  // The callback's answer (libwebpod-wasix's): 0 and 2 handled, 1 the default action.
  assert.deepEqual(run(["returns"]), { code: null, signal: 1, stdout: "got 3: 10 12 17\n", stderr: "" });
});

test("proc_raise_interval: SIGALRM once, every interval, cancelled", () => {
  assert.equal(run(["alarm"]).stdout, "alarm 14 in time repeat yes stopped yes\n");
});

test("a signal in a wait: the read fails with EINTR (0), goes on (2), or the default action ends the process (1)", () => {
  // SIGALRM after 100 ms (proc_raise_interval) while the read waits on an empty pipe: the callback's answer decides.
  assert.deepEqual(run(["wait", "eintr", "pipe", "14"]), { code: 0, signal: null, stdout: "ready\nread -27 got 1 14\n", stderr: "sig 14\n" });
  // (the callback put a byte into the pipe: the read that went on returns it)
  assert.deepEqual(run(["wait", "restart", "pipe", "14"]), { code: 0, signal: null, stdout: "ready\nread 1 got 1 14\n", stderr: "sig 14\n" });
  assert.deepEqual(run(["wait", "default", "pipe", "14"]), { code: null, signal: 14, stdout: "ready\n", stderr: "sig 14\n" });
  // a signal from the process side (proc.pending): the same
  const t0 = performance.now();
  let sent = false;
  const pending = () => (!sent && performance.now() - t0 > 100 ? ((sent = true), [15]) : []);
  assert.deepEqual(run(["wait", "eintr", "pipe"], { proc: { pending } }), { code: 0, signal: null, stdout: "ready\nread -27 got 1 15\n", stderr: "sig 15\n" });
});

test("a signal in a sleep: thread_sleep and poll_oneoff's clock end with EINTR", () => {
  const t0 = performance.now();
  assert.deepEqual(run(["nap", "thread", "14"]), { code: 0, signal: null, stdout: "ready\nthread 27 got 1 14\n", stderr: "sig 14\n" });
  assert.deepEqual(run(["nap", "poll", "14"]), { code: 0, signal: null, stdout: "ready\npoll 27 got 1 14\n", stderr: "sig 14\n" });
  assert.ok(performance.now() - t0 < 5000);
});

test("what is not in the subset: ENOSYS, a trap for fork's stack_checkpoint", () => {
  assert.equal(run(["stubs"]).stdout, "fork 52 sock 52\n");
  const r = run(["trap"]);
  assert.ok(r.error instanceof WebAssembly.RuntimeError && /stack_checkpoint/.test(r.error.message), String(r.error));
});

// ---- the process side of a program with threads: createWasi's async mode, its calls as generators ----

test("memoryImport: a threads build's shared env.memory and its limits; none for a module with its own memory", () => {
  const m = memoryImport(wxprobeThreads);
  assert.deepEqual({ module: m.module, name: m.name, shared: m.shared, maximum: m.maximum }, { module: "env", name: "memory", shared: true, maximum: 16384 });
  assert.ok(m.initial > 0 && m.initial <= m.maximum);
  assert.equal(memoryImport(xprobe), null);
});

test("async: a blocking write to a full pipe waits (yields) until a read drains it, then all of it went; EINTR thrown in", () => {
  const memory = new WebAssembly.Memory({ initial: 8, maximum: 8, shared: true });
  const w = createWasi({ args: [], env: {}, cwd: "/", fs: {}, hooks: {}, async: true, stdio: { read: () => 0, write: () => {}, pipe: "socket" } });
  w.setMemory(memory);
  const wx = wasixLite(w.core, {});
  const dv = new DataView(memory.buffer), u8 = new Uint8Array(memory.buffer);
  assert.equal(wx.imports.fd_pipe(0, 4), 0);
  const r = dv.getUint32(0, true), wfd = dv.getUint32(4, true);
  // 100 KB at 4096, one iovec at 16, the count at 24
  for (let i = 0; i < 100 * 1024; i++) u8[4096 + i] = i & 0xff;
  dv.setUint32(16, 4096, true); dv.setUint32(20, 100 * 1024, true);
  const g = w.core.gens.fd_write(wfd, 16, 1, 24);
  let step = g.next();
  assert.equal(step.done, false);
  assert.equal(step.value.ready(), false);
  // the reader takes 64 KB: room, and the write goes on to its end
  dv.setUint32(32, 200 * 1024, true); dv.setUint32(36, 64 * 1024, true);
  assert.equal(w.imports.wasi_snapshot_preview1.fd_read(r, 32, 1, 40), 0);
  assert.equal(dv.getUint32(40, true), 65536);
  assert.equal(step.value.ready(), true);
  step = g.next(true);
  assert.deepEqual([step.done, step.value, dv.getUint32(24, true)], [true, 0, 100 * 1024]);
  // a read of the rest, then of an empty pipe: it waits, and a signal's EINTR ends it
  assert.equal(w.imports.wasi_snapshot_preview1.fd_read(r, 32, 1, 40), 0);
  assert.equal(dv.getUint32(40, true), 100 * 1024 - 65536);
  const g2 = w.core.gens.fd_read(r, 32, 1, 40);
  assert.equal(g2.next().done, false);
  assert.deepEqual(g2.throw({ wasi: 27 }), { done: true, value: 27 });
  // poll_oneoff of the empty pipe and a 10 ms clock: it waits until its end, then the clock's event
  const sub = 512, d = dv;
  d.setBigUint64(sub, 1n, true); d.setUint8(sub + 8, 1); d.setUint32(sub + 16, r, true);
  d.setBigUint64(sub + 48, 2n, true); d.setUint8(sub + 56, 0); d.setBigUint64(sub + 48 + 24, 10000000n, true);
  const g3 = w.core.gens.poll_oneoff(sub, 1024, 2, 1100);
  const y = g3.next();
  assert.equal(y.done, false);
  assert.ok(Number.isFinite(y.value.end) && !y.value.ready());
  assert.deepEqual(g3.next(false), { done: true, value: 0 });
  assert.deepEqual([d.getUint32(1100, true), d.getBigUint64(1024, true), d.getUint8(1024 + 10)], [1, 2n, 0]);
});
