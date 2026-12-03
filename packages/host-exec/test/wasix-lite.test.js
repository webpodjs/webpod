// wasix-lite's step 1 on createWasi in node: xprobe's subcommands (fixtures/xprobe) with an
// in-memory file system, the outputs and the ends (exit codes, signals) checked against what POSIX gives.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setWaitHook } from "../src/pipe.js";
import { createWasi } from "../src/wasi-preview1.js";
import { wasixLite } from "../src/wasix-lite.js";
import { xprobe } from "./fixtures/xprobe/xprobe.js";

const mod = new WebAssembly.Module(xprobe);
const td = new TextDecoder();
// /x (the cwd), /x/sub, /x/file
const fs = {
  stat: (p) => {
    if (["/", "/x", "/x/sub"].includes(p)) return { type: "dir" };
    if (p === "/x/file") return { type: "file", size: 0 };
    throw { code: "ENOENT" };
  },
};

function run(args, { proc = {}, tty = [false, false, false] } = {}) {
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
  const instance = new WebAssembly.Instance(mod, { ...w.imports, wasix_32v1: wx.imports });
  const r = { code: null, signal: null, stdout: "", stderr: "" };
  setWaitHook(wx.hooks.interrupt);
  try { r.code = w.start(instance); } catch (e) { if (e?.signal) r.signal = e.signal; else r.error = e; } finally { setWaitHook(null); }
  r.stdout = out[1];
  r.stderr = out[2];
  return r;
}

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
