// The initramfs' hold point (guest/init: hold_lines): the host's lines on the agent's port until go, as a boot
// snapshot's build and PodHost send them. Run under busybox's sh where it is installed (the guest's), else bash.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const init = readFileSync(new URL("../guest/init", import.meta.url), "utf8");
// hold_lines and what it calls (stubs for the rest: stage, log, warmup, date record what they were asked)
const fn = (name) => {
  const m = new RegExp("^" + name + "\\(\\) \\{\\n[\\s\\S]*?^\\}\\n", "m").exec(init);
  if (!m) throw new Error("no " + name + "() in guest/init");
  return m[0];
};
const shell = (() => {
  for (const [cmd, args] of [["busybox", ["sh"]], ["bash", []]]) {
    try { execFileSync(cmd, [...args, "-c", "read -t 1 x </dev/null; true"], { stdio: "ignore" }); return [cmd, args]; } catch {}
  }
  throw new Error("no busybox or bash");
})();

/**
 * Runs hold_lines with what (bytes) on its fd 3, written at once and the port kept open (a port has no end) until
 * holdS + 1 s; resolves to { out, ms }: ms until it held no more.
 */
function hold(what, holdS = 1) {
  const dir = mkdtempSync(join(tmpdir(), "init-hold-"));
  const script = join(dir, "t.sh");
  writeFileSync(script, [
    "hold_s=" + holdS + " drop_caches=/dev/null",
    "sync() { :; }",
    'stage() { echo "stage $*"; }',
    'log() { echo "log $*"; }',
    'warmup() { echo "warmup [$1]"; }',
    // (its output goes to /dev/null: what it was asked, after the hold)
    'date() { echo "date $*" >>"$0.date"; }',
    fn("hold_lines"),
    "hold_lines",
    "echo held",
    'cat "$0.date" 2>/dev/null',
    // what is left on the port after the hold: the agent's (it starts next)
    "cat <&3 | od -An -tx1 | tr -d ' \\n'; echo",
  ].join("\n"));
  return new Promise((resolve) => {
    const t0 = Date.now();
    const p = spawn(shell[0], [...shell[1], script], { stdio: ["ignore", "pipe", "inherit", "pipe"] });
    let out = "", ms = null;
    p.stdout.on("data", (d) => {
      out += d;
      if (ms === null && /^held$/m.test(out)) ms = Date.now() - t0;
    });
    p.stdio[3].write(Buffer.from(what, "latin1"));
    setTimeout(() => p.stdio[3].end(), holdS * 1000 + 1000);
    p.on("close", () => resolve({ out, ms }));
  });
}

test("go: the clock set, the boot goes on at once, nothing of it left for the agent", async () => {
  const { out, ms } = await hold("go 1700000000123 00ff00ff\n\x01\x00\x00\x00\x81", 5);
  assert.match(out, /^stage pre-root\nheld\ndate -s @1700000000\n0100000081\n$/);
  assert.ok(ms < 3000, ms + " ms");
});

test("warmup and drop lines (a snapshot's build): run, then the hold again until go", async () => {
  const { out } = await hold("warmup node -e 0 >/dev/null\ndrop\ngo 1000\n", 5);
  assert.match(out, /^stage pre-root\nwarmup \[node -e 0 >\/dev\/null\]\nstage pre-root\nstage pre-root\nheld\ndate -s @1\n\n$/);
});

test("an older host's Resume frame (no newline): taken whole within the wait, then the boot goes on", async () => {
  const { out, ms } = await hold("\x01\x00\x00\x00\x0f", 1);
  assert.match(out, /^stage pre-root\nheld\n\n$/);
  assert.ok(ms >= 900, ms + " ms");
});

test("nothing from the host (an older one): the boot goes on after the wait", async () => {
  const { out } = await hold("", 1);
  assert.match(out, /^stage pre-root\nheld\n\n$/);
});
