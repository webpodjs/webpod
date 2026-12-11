// src/host-sh.js: sh -c of a script of its subset on the host. Which scripts it takes (the others run in the
// guest), spawn-route.js's route of sh -c with it, and its runner natively: each script's stdout, stderr and exit code
// (or signal) are the guest's sh's (busybox ash, as the pod's sh-host-diff of bench/webcontainers has them), recorded in
// fixtures/host-sh/cases.json, in a work directory ($DIR) with HOME=$DIR/home; a case's guest: it runs in the guest.
// With busybox (BUSYBOX=<its path>, else busybox on PATH) its sh is checked against them too (a case's busybox: what
// busybox 1.36.1 of Ubuntu does where it differs from the guest's).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SHELL_EVAL, SHELL_RUNNER, shellCommands, shellPlan } from "../src/host-sh.js";
import { WSH_EVAL } from "../src/wsh.js";
import { route } from "../src/spawn-route.js";

const ENV = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/root" };
const plan = (s, env = ENV) => shellPlan(s, env, "/w");

test("the scripts of the subset", () => {
  for (const s of ["tsc -b && vite build", "rimraf dist && tsc", "NODE_ENV=production webpack --mode production", "node a.js; node b.js", "prebuild-install || node-gyp rebuild",
    'echo "Error: no test specified" && exit 1', "cd packages/x && npm run build", "next build > build.log 2>&1", "export A=1 B=$HOME/x && node x", "echo ~/x ~", "a\nb\n",
    "A=1", "true", "", "# a comment", "node -e 'x' 2>/dev/null || echo no", 'FOO="a b" node x', 'cd "$INIT_CWD" && node x', "echo $HOME", "a >> log.txt < in.txt 1>&2",
    "echo -n x; echo -- -n", "cd - && cd && cd ..", "exit $?", "a 'it''s' \"q\\\"\" \\$x", "a #c\n\n  b && \\\n c"]) assert.ok(plan(s), s);
  for (const s of ["a | b", "a &", "(a)", "{ a; }", "a $(b)", "a \x60b\x60", "a *.js", "a [x]", "a ?", "if true; then a; fi", "for x in a; do b; done", "f() { a; }", "a <<EOF\nx\nEOF",
    "a 3>x", "a >&3", "a <&0", "a >| x", "a &> x", "a <> x", "test -f x && a", "[ -f x ] && a", "set -e; a", "exec a", "eval a", ". ./x", "echo $1", "echo $@", "echo $#", "echo $$",
    "echo $0", "echo \${A:-x}", "echo \${#A}", "a > $F", "a > x$F", "echo -e x", "echo -nE x; echo -e y", "cd -P x", "cd -- x", "pwd -P", "export", "export -p", "export 1a=2",
    "A=~ a", "A=x:~/y a", "IFS=: a", "echo x > /dev/stderr", "a < /dev/stdin", "a > /dev/tty", "echo $RANDOM", "echo $LINENO", "echo \"$PPID\"", "PWD=/x a", "echo $'x'", "a \\", "a 'b", 'a "b', "a && ", "; a", "a ;; b", "!a", "! a",
    "a}", "~user/x", "a\n&& b", "A=1 cd x", "A=1 echo x", ": > x", "exit 1 > x", "> x", "A=1 > x", "A=1; echo $A", "A=1; echo \"$A\" x", "a{b,c}", "time a"]) assert.equal(plan(s), null, s);
  // unquoted expansions: no glob characters in what they may be (the environment's, an earlier assignment's)
  assert.equal(plan("node $X", { ...ENV, X: "a*" }), null);
  assert.ok(plan("node \"$X\"", { ...ENV, X: "a*" }));
  assert.ok(plan("node $X", { ...ENV, X: "a b" }));
  assert.equal(plan("X='a*'; node $X"), null);
  assert.ok(plan("X='a b'; node $X"));
  assert.equal(plan("cd 'x*'; node $PWD"), null);
  assert.ok(plan("cd 'x*'; node \"$PWD\""));
  assert.ok(plan("cd x; node $PWD"));
  assert.equal(shellPlan("node $PWD", ENV, "/w/[x]"), null);
  // a builtin's options: none but echo's -n (-E), for words whose value is known
  assert.ok(plan("echo $X", { ...ENV, X: "-n" }));
  assert.equal(plan("echo $X", { ...ENV, X: "-e" }), null);
  assert.equal(plan("cd $X", { ...ENV, X: "-P" }), null);
  assert.equal(plan("cd x", { ...ENV, CDPATH: "/a" }), null);
  assert.equal(plan("a", { HOME: "/root" }), null); // (no PATH: ash's own)
  assert.equal(plan("a", { PATH: "/bin" }), null); // (no HOME: the guest's processes get /root)
  // the last command is ash's exec (no newline after it)
  const tails = (p) => p.list.flatMap((a) => a.cmds).map((c) => !!c.tail);
  assert.deepEqual(tails(plan("a && b; c")), [false, false, true]);
  assert.deepEqual(tails(plan("a && b\n")), [false, false]);
  assert.deepEqual(tails(plan("a || b; # c")), [false, true]);
  assert.deepEqual(shellCommands(plan("cd x && A=1 node a.js \"$B\" && echo y || rm -rf z")), [["node", "a.js", ""], ["rm", "-rf", "z"]]);
});

test("spawn-route.js: sh -c of the subset is its runner, a host node process", () => {
  const execPath = "/usr/local/bin/node";
  const files = { [execPath]: "\x7fELF", "/w/node_modules/.bin/vite": "#!/usr/bin/env node\n", "/w/node_modules/.bin/tsc": "#!/usr/bin/env node\n" };
  const te = new TextEncoder();
  const fs = { kind: (p) => (files[p] !== undefined ? "file" : null), head: (p, n) => (files[p] !== undefined ? te.encode(files[p]).slice(0, n) : null), text: (p) => files[p] ?? null, realpath: (p) => (files[p] !== undefined ? p : null) };
  const env = { PATH: "/w/node_modules/.bin:/usr/local/bin:/usr/bin:/bin", HOME: "/root", NODE_OPTIONS: "--no-warnings" };
  const r = (script, o = {}, e = env, file = "/bin/sh") => route({ file, args: [file, "-c", script], env: e, cwd: "/w" }, { fs, execPath, wasm: { has: () => false }, shell: true, ...o });
  const x = r("tsc -b && vite build");
  assert.equal(x.kind, "node");
  assert.deepEqual(x.argv, [execPath, "-e", SHELL_EVAL, "--", "tsc -b && vite build"]);
  // (node's own variables not the runner's: its commands get them back)
  assert.deepEqual(x.env, { PATH: env.PATH, HOME: env.HOME, WEBPOD_SH_NODE_OPTIONS: "--no-warnings" });
  assert.equal(r("echo hi").kind, "node"); // a builtin: the runner's
  assert.equal(r("echo \"Error: no test specified\" && exit 1").kind, "node");
  assert.equal(r("rm -rf dist && vite build").kind, "node"); // one in the guest, one on the host
  assert.equal(r("rm -rf dist && mkdir dist").kind, "guest"); // more in the guest: its sh
  assert.equal(r("rm -rf dist").kind, "guest");
  // without a guest: the host shell (wsh.js), whatever the script and however many of its commands are no host programs
  assert.deepEqual(r("rm -rf dist && mkdir dist", { noGuest: true }).argv, [execPath, "-e", WSH_EVAL, "--", "-c", "rm -rf dist && mkdir dist"]);
  assert.equal(r("tsc | vite build", { noGuest: true }).kind, "node");
  assert.deepEqual(route({ file: "sh", args: ["sh", "/w/build.sh", "a"], env, cwd: "/w" }, { fs, execPath, wasm: { has: () => false }, shell: true, noGuest: true }).argv, [execPath, "-e", WSH_EVAL, "--", "/w/build.sh", "a"]);
  assert.deepEqual(r("vite build").argv, [execPath, "/w/node_modules/.bin/vite", "build"]); // one simple command: itself
  assert.equal(r("tsc && vite build", { shell: false }).kind, "guest"); // (a child with an IPC channel, fds above 2)
  assert.equal(r("tsc && vite build", {}, env, "/bin/bash").kind, "guest");
  assert.equal(r("tsc && vite build", {}, { ...env, WEBPOD_HOST_SH: "0" }).kind, "guest");
  assert.equal(r("tsc && vite build", {}, { ...env, WEBPOD_NODE: "guest" }).kind, "guest");
  assert.equal(r("tsc | vite build").kind, "guest");
  // VS Code's port scan: host mode's /proc, with a guest or without
  for (const o of [{}, { noGuest: true }]) assert.equal(r("ls -l /proc/[0-9]*/fd/[0-9]* | grep socket:", o).via, "VS Code's port scan, of host mode's /proc");
  assert.equal(r("ls -l /proc/[0-9]*/fd/[0-9]* | grep socket:", {}, { ...env, WEBPOD_COMPAT: "0" }).kind, "guest");
});

// [script or { s, env, unset, guest, busybox, pod }, [status, signal, stdout, stderr]] (pod: why the pod's runs differ:
// host-exec's, not the runner's)
const CASES = JSON.parse(readFileSync(new URL("./fixtures/host-sh/cases.json", import.meta.url), "utf8"));

const busybox = process.env.BUSYBOX ?? (spawnSync("busybox", ["true"]).status === 0 ? "busybox" : null);
const run = (file, args, cwd, env) => new Promise((resolve) => {
  const c = spawn(file, args, { cwd, env });
  let stdout = "", stderr = "";
  c.stdout.on("data", (d) => (stdout += d));
  c.stderr.on("data", (d) => (stderr += d));
  c.on("close", (status, signal) => resolve([status, signal, stdout, stderr]));
});
const each = async (shell) => {
  const out = [];
  for (let i = 0; i < CASES.length; i += 8) {
    out.push(...(await Promise.all(CASES.slice(i, i + 8).map(async ([c]) => {
      const dir = mkdtempSync(join(tmpdir(), "host-sh-"));
      try {
        mkdirSync(dir + "/sub");
        mkdirSync(dir + "/home");
        writeFileSync(dir + "/ne.sh", "#!/bin/sh\necho no\n");
        writeFileSync(dir + "/in.txt", "hello\n");
        writeFileSync(dir + "/f1", "x");
        const script = typeof c === "string" ? c : c.s;
        const env = { PATH: dirname(process.execPath) + ":/usr/bin:/bin", HOME: dir + "/home", PWD: dir, SHLVL: "1", T375_V: "v a", ...c.env };
        for (const k of c.unset ?? []) delete env[k];
        const r = await shell(script, dir, env, c);
        return r && r.map((x) => (typeof x === "string" ? x.split(dir).join("$DIR") : x));
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }))));
  }
  return out;
};

test("the runner: what busybox ash does", async () => {
  const got = await each((script, dir, env, c) => {
    const p = shellPlan(script, env, dir);
    if (c.guest) return assert.equal(p, null, script);
    return p && run(process.execPath, ["-e", SHELL_RUNNER, "--", script], dir, env);
  });
  CASES.forEach(([c, want], i) => { if (!c.guest) assert.deepEqual(got[i], want, JSON.stringify(c)); });
});

test("the runner: node's variables its commands', a script it has no plan for the guest's sh", async () => {
  const dir = mkdtempSync(join(tmpdir(), "host-sh-"));
  try {
    writeFileSync(dir + "/pre.js", "console.log('preloaded');\n");
    const env = { PATH: dirname(process.execPath) + ":/usr/bin:/bin", HOME: dir, WEBPOD_SH_NODE_OPTIONS: "--require " + dir + "/pre.js", WEBPOD_SH_NODE_ENV: "production", NODE_DEBUG: "x" };
    const sh = (script) => run(process.execPath, ["-e", SHELL_RUNNER, "--", script], dir, env);
    // (the runner without them: no preload of its own, no NODE_DEBUG output)
    assert.deepEqual(await sh("node -p process.env.NODE_ENV && node -p 'process.env.NODE_DEBUG + \" \" + process.env.WEBPOD_SH_NODE_ENV'"), [0, null, "preloaded\nproduction\npreloaded\nundefined undefined\n", ""]);
    // (as a host process's runner never is: its route had a plan)
    assert.deepEqual(await sh("echo a | tr a b"), [0, null, "b\n", ""]);
    // the route's node -e in a node that is no host process (the controller's rerun in the guest): the guest's sh
    const ev = (script) => run(process.execPath, ["-e", SHELL_EVAL, "--", script], dir, env);
    assert.deepEqual(await ev("echo $NODE_ENV; exit 3"), [3, null, "production\n", ""]);
    assert.deepEqual(await ev("kill -TERM $$"), [null, "SIGTERM", "", ""]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("busybox ash: the expectations", { skip: !busybox && "no busybox (BUSYBOX=<path>)" }, async () => {
  const got = await each((script, dir, env) => run(busybox, ["sh", "-c", script], dir, env));
  CASES.forEach(([c, want], i) => assert.deepEqual(got[i], c.busybox ?? want, JSON.stringify(c)));
});
