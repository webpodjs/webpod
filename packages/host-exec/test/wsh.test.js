// The host shell (src/wsh.js, docs/design/host-terminal.md section 4) in node: each case's output and exit status as
// busybox ash gave them (fixtures/wsh-cases.json, made with busybox 1.36's ash -c, each case in an empty directory of
// its own, as here). With busybox on PATH (WSH_ASH=1), each case runs in its ash too.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WSH_SOURCE } from "../src/wsh.js";

const cases = JSON.parse(readFileSync(new URL("./fixtures/wsh-cases.json", import.meta.url), "utf8"));
const env = { PATH: process.env.PATH, HOME: "/root" };
// (its source from a file: it is more than an argument can be, MAX_ARG_STRLEN's 128 KiB)
const source = join(mkdtempSync(join(tmpdir(), "wsh-src-")), "wsh.js");
writeFileSync(source, WSH_SOURCE);
const WSH_RUN = "eval(require('fs').readFileSync(" + JSON.stringify(source) + ", 'utf8'))";
const wsh = (args, opts = {}) => spawnSync(process.execPath, ["-e", WSH_RUN, "--", ...args], { encoding: "utf8", env, timeout: 20000, ...opts });

test("wsh: sh -c as busybox ash runs it", () => {
  const failed = [];
  for (const c of cases) {
    // (an empty directory: a glob of the cwd finds nothing; some cases write under /tmp, as when they were made)
    const dir = mkdtempSync(join(tmpdir(), "wsh-case-"));
    try {
      const r = wsh(["-c", c.sh], { cwd: dir });
      if (r.stdout !== c.out || r.status !== c.code || (r.stderr !== "") !== c.err) failed.push({ sh: c.sh, want: { out: c.out, code: c.code, err: c.err }, got: { out: r.stdout, code: r.status, err: r.stderr } });
      if (process.env.WSH_ASH === "1") {
        const a = spawnSync("busybox", ["ash", "-c", c.sh], { encoding: "utf8", env, cwd: dir });
        assert.equal(a.stdout, c.out, "ash: " + c.sh);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  assert.deepEqual(failed, []);
});

test("wsh: env and printenv with -0 (--null): each variable ended by a NUL", () => {
  assert.equal(wsh(["-c", "env -i -0 A=1 B='x y'"]).stdout, "A=1\0B=x y\0");
  assert.equal(wsh(["-c", "env -i --null A=1"]).stdout, "A=1\0");
  assert.equal(wsh(["-c", "env -i A=1 B=2"]).stdout, "A=1\nB=2\n");
  assert.equal(wsh(["-c", "A=1 B=2 printenv -0 A B"]).stdout, "1\u00002\0");
  // (not with a command: as coreutils' env)
  const r = wsh(["-c", "env -0 true"]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /--null/);
});

test("wsh: a script file, its arguments, stdin, set -e, syntax errors", () => {
  const dir = mkdtempSync(join(tmpdir(), "wsh-"));
  try {
    const f = join(dir, "s.sh");
    require_write(f, "#!/bin/sh\necho \"$0 $# $2\"\nshift\necho \"$@\"\n");
    const r = wsh([f, "a", "b c"]);
    assert.equal(r.stdout, f + " 2 b c\nb c\n");
    assert.equal(wsh([], { input: "echo from stdin; exit 6" }).status, 6);
    assert.equal(wsh(["-s", "x", "y"], { input: "echo $1$2" }).stdout, "xy\n");
    const e = wsh(["-e", "-c", "echo a; false; echo b"]);
    assert.deepEqual([e.stdout, e.status], ["a\n", 1]);
    const s = wsh(["-c", "if true; then echo x"]);
    assert.equal(s.status, 2);
    assert.match(s.stderr, /syntax error|expecting/);
    assert.equal(wsh(["-c", "nosuch_cmd_x"]).status, 127);
    // node's own variables: WEBPOD_SH_NODE_<x> for the shell, NODE_<x> for its commands
    const n = spawnSync(process.execPath, ["-e", WSH_RUN, "--", "-c", "echo $NODE_ENV; node -e 'console.log(process.env.NODE_ENV)'"], { encoding: "utf8", env: { ...env, WEBPOD_SH_NODE_ENV: "production" } });
    assert.equal(n.stdout, "production\nproduction\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("wsh: bash's long options: --noprofile, --norc, --rcfile, --verbose (-v's); another is an error", () => {
  const dir = mkdtempSync(join(tmpdir(), "wsh-"));
  try {
    assert.equal(wsh(["--noprofile", "--norc", "-c", "echo $0 ok", "bash"]).stdout, "bash ok\n");
    // (-i on no terminal: the commands from stdin, after --rcfile's)
    const rc = join(dir, "rc");
    require_write(rc, "X=from-rc\n");
    assert.equal(wsh(["--noprofile", "--rcfile", rc, "-i"], { input: "echo $X\n" }).stdout, "from-rc\n");
    assert.equal(wsh(["--verbose", "-c", "true"]).status, 0);
    const bad = wsh(["--nosuch", "-c", "true"]);
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /--nosuch: invalid option/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function require_write(p, text) {
  spawnSync(process.execPath, ["-e", "require('fs').writeFileSync(process.argv[1], process.argv[2], { mode: 0o755 })", p, text]);
}
