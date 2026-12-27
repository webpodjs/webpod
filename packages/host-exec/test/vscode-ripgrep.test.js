// substitutes.js's EXEC entry for @vscode/ripgrep (its rg -> @webpodjs/tool-ripgrep's rg.wasm) as spawn-route.js routes it:
// the platform package's binary (1.18 on) and the placeholder of the postinstall's (up to 1.17), on the light WASI runner
// or node:wasi (RUNNERS.WASIP1, run here natively on a WASI program that prints its argv and PWD), and the postinstall
// as a host node script that writes the placeholder (run here natively in a work directory).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { route } from "../src/spawn-route.js";
import { RUNNERS, execSubstitute, isPlaceholder } from "../src/substitutes.js";

// (test/cases.js TOOLS_LIB's: prints its argv, one per line, then its W_* and PWD variables)
const ECHO = Buffer.from("AGFzbQEAAAABIAZgAn9/AX9gBH9/f38Bf2ABfwBgAX8Bf2ACf38AYAAAAuABBhZ3YXNpX3NuYXBzaG90X3ByZXZpZXcxDmFyZ3Nfc2l6ZXNfZ2V0AAAWd2FzaV9zbmFwc2hvdF9wcmV2aWV3MQhhcmdzX2dldAAAFndhc2lfc25hcHNob3RfcHJldmlldzERZW52aXJvbl9zaXplc19nZXQAABZ3YXNpX3NuYXBzaG90X3ByZXZpZXcxC2Vudmlyb25fZ2V0AAAWd2FzaV9zbmFwc2hvdF9wcmV2aWV3MQhmZF93cml0ZQABFndhc2lfc25hcHNob3RfcHJldmlldzEJcHJvY19leGl0AAIDBAMDBAUFAwEAAgcTAgZtZW1vcnkCAAZfc3RhcnQACAq/AgMgAQF/AkADQCAAIAFqLQAARQ0BIAFBAWohAQwACwsgAQs9AEEQIAA2AgBBFCAAEAY2AgBBAUEQQQFBGBAEGkEoIAE6AABBEEEoNgIAQRRBATYCAEEBQRBBAUEYEAQaC90BAQN/QQBBBBAAGkHAAEGAwAAQARoCQANAIABBACgCAE8NAUHAACAAQQJ0aigCACEBIAFBChAHIAEtAABBIUYEQCABQQFqLQAAQTBrIQILIABBAWohAAwACwtBCEEMEAIaQYAgQYCAAhADGkEAIQACQANAIABBCCgCAE8NAUGAICAAQQJ0aigCACEBIAEtAABB1wBGIAEtAAFB3wBGcSABLQAAQdAARiABLQABQdcARnEgAS0AAkHEAEYgAS0AA0E9RnFxcgRAIAFBChAHCyAAQQFqIQAMAAsLIAIQBQs=", "base64");

const execPath = "/usr/local/bin/node";
const te = new TextEncoder();
const PLATFORM = "/w/node_modules/@vscode/ripgrep-linux-x64/bin/rg", OLD = "/w/node_modules/@vscode/ripgrep/bin/rg";
function routeFs(files) {
  return {
    kind: (p) => (files[p] !== undefined ? "file" : null),
    head: (p, n) => (files[p] !== undefined ? te.encode(files[p]).slice(0, n) : null),
    text: (p) => files[p] ?? null,
    realpath: (p) => (files[p] !== undefined ? p : null),
  };
}
const env = { PATH: "/root/.webpod/bin:/usr/local/bin:/usr/bin:/bin", HOME: "/root" };

test("@vscode/ripgrep's rg is @webpodjs/tool-ripgrep's rg.wasm, pinned, whatever @vscode/ripgrep's version", () => {
  const files = { [execPath]: "\x7fELF", [PLATFORM]: "\x7fELF\x02\x01", "/w/node_modules/@vscode/ripgrep-linux-x64/package.json": '{ "version": "1.18.0" }' };
  const fs = routeFs(files), asked = [];
  const substitute = (s) => (asked.push(s), { dir: "/c/" + s.pkg + "@" + s.version });
  const r = (file, args, o = {}, e = env) => route({ file, args: [file, ...args], env: e, cwd: "/w/src" }, { fs, execPath, wasm: { has: () => false }, substitute, wasi: true, ...o });
  const light = r(PLATFORM, ["--json", "x", "."]);
  assert.equal(light.kind, "wasi");
  assert.equal(light.module, "/c/@webpodjs/tool-ripgrep@16.0.0-wp.1/bin/rg.wasm");
  assert.deepEqual(light.argv, [PLATFORM, "--json", "x", "."]);
  assert.equal(light.env.PWD, "/w/src");
  assert.equal(light.memoryMB, 112);
  assert.equal(asked[0].pkg, "@webpodjs/tool-ripgrep");
  assert.equal(asked[0].version, "16.0.0-wp.1");
  assert.match(asked[0].pins["@webpodjs/tool-ripgrep"][1], /^sha512-/);
  // --version is ripgrep's, not @vscode/ripgrep's: run, not answered
  assert.equal(r(PLATFORM, ["--version"]).kind, "wasi");
  // no light WASI runner (or WEBPOD_WASI=0): node:wasi
  for (const o of [{ wasi: false }, {}]) {
    const n = o.wasi === false ? r(PLATFORM, ["x"], o) : r(PLATFORM, ["x"], {}, { ...env, WEBPOD_WASI: "0" });
    assert.equal(n.kind, "node");
    assert.deepEqual(n.argv, [execPath, "-e", RUNNERS.WASIP1, "/c/@webpodjs/tool-ripgrep@16.0.0-wp.1/bin/rg.wasm", "x"]);
  }
  // a package the cache and the registry have not got: the guest's
  const none = route({ file: PLATFORM, args: [PLATFORM, "x"], env, cwd: "/w" }, { fs, execPath, wasm: { has: () => false }, substitute: () => ({ reason: "offline" }), wasi: true });
  assert.deepEqual([none.kind, none.reason], ["guest", "offline"]);
  // (another package's rg: none)
  assert.equal(execSubstitute("/w/node_modules/x/bin/rg", "/w/node_modules/x/bin/rg", fs), null);
});

test("@vscode/ripgrep's postinstall (up to 1.17) writes a placeholder, which is the substitute on the host", () => {
  const dir = "/w/node_modules/@vscode/ripgrep";
  const pj = JSON.stringify({ name: "@vscode/ripgrep", version: "1.17.1", scripts: { postinstall: "node ./lib/postinstall.js" } });
  const files = { [execPath]: "\x7fELF", [dir + "/package.json"]: pj, "/usr/bin/rg": "\x7fELF\x02\x01" };
  const fs = routeFs(files);
  const o = { fs, execPath, wasm: { has: () => false }, shell: true, wasi: true, substitute: (s) => ({ dir: "/c/" + s.pkg + "@" + s.version }) };
  const npm = { ...env, npm_lifecycle_event: "postinstall" };
  const sh = (e, cwd = dir, script = "node ./lib/postinstall.js") => route({ file: "sh", args: ["sh", "-c", script], env: e, cwd }, o);
  const install = sh(npm);
  assert.equal(install.kind, "node");
  assert.equal(install.argv[1], "-e");
  assert.match(install.via, /@vscode\/ripgrep's postinstall/);
  // not: WEBPOD_COMPAT=0, WEBPOD_NODE=guest, another lifecycle event, another package, another script
  assert.notEqual(sh({ ...npm, WEBPOD_COMPAT: "0" }).argv?.[1], "-e");
  assert.equal(sh({ ...npm, WEBPOD_NODE: "guest" }).kind, "guest");
  assert.notEqual(sh(env).argv?.[1], "-e");
  assert.notEqual(sh(npm, "/w").argv?.[1], "-e");
  assert.notEqual(sh(npm, dir, "node ./lib/postinstall.js --force").argv?.[1], "-e");

  // the script, natively: bin/rg, executable, the placeholder
  const work = mkdtempSync(join(tmpdir(), "vscode-ripgrep-"));
  try {
    const p = spawnSync(process.execPath, install.argv.slice(1), { cwd: work, encoding: "utf8" });
    assert.equal(p.status, 0, p.stderr);
    const rg = readFileSync(join(work, "bin/rg"));
    assert.equal(statSync(join(work, "bin/rg")).mode & 0o777, 0o755);
    assert.ok(isPlaceholder(rg.subarray(0, 256)));
    files[OLD] = rg.toString();
    // on the host: the substitute
    const host = route({ file: OLD, args: [OLD, "-n", "x"], env, cwd: "/w" }, o);
    assert.deepEqual([host.kind, host.module], ["wasi", "/c/@webpodjs/tool-ripgrep@16.0.0-wp.1/bin/rg.wasm"]);
    // without it: the script it is, which execs rg from PATH (here the image's, the guest's)
    const off = route({ file: OLD, args: [OLD, "x"], env, cwd: "/w" }, { ...o, substitute: () => ({ reason: "offline" }) });
    assert.equal(off.kind, "guest");
    // natively it runs rg from PATH: a stand-in that prints its arguments
    mkdirSync(join(work, "path"));
    writeFileSync(join(work, "path/rg"), "#!/bin/sh\necho rg \"$@\"\n", { mode: 0o755 });
    const run = spawnSync(join(work, "bin/rg"), ["-n", "a b"], { encoding: "utf8", env: { PATH: join(work, "path") + ":/usr/bin:/bin" } });
    assert.equal(run.stdout, "rg -n a b\n");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("RUNNERS.WASIP1: a wasm32-wasip1 program on node:wasi, / preopened, its cwd as PWD, argv[0] the file's name", () => {
  const work = mkdtempSync(join(tmpdir(), "wasip1-"));
  try {
    writeFileSync(join(work, "rg.wasm"), ECHO);
    const r = spawnSync(process.execPath, ["-e", RUNNERS.WASIP1, join(work, "rg.wasm"), "a b", "-n"], { cwd: work, encoding: "utf8", env: { PATH: process.env.PATH, W_X: "1" } });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.stdout.split("\n").filter(Boolean), ["rg", "a b", "-n", "W_X=1", "PWD=" + work]);
    // its exit code
    assert.equal(spawnSync(process.execPath, ["-e", RUNNERS.WASIP1, join(work, "rg.wasm"), "!3"], { cwd: work }).status, 3);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
