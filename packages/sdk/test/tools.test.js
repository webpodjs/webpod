import assert from "node:assert/strict";
import { test } from "node:test";
import { Pod, WPM, WebPodError } from "../dist/index.js";
import { createMemoryBackend } from "../dist/testing/index.js";

// A backend whose node runs a fake wpm: each call's argv and cwd recorded, its reply what answer() gives.
function wpmBackend(answer) {
  const backend = createMemoryBackend(), calls = [], spawn = backend.spawn.bind(backend);
  backend.spawn = (req) => {
    if (req.command !== "node" || req.args[0] !== WPM) return spawn(req);
    calls.push({ args: req.args.slice(1), cwd: req.cwd });
    const { code = 0, stdout = "", stderr = "" } = answer(req.args.slice(1));
    const stream = (s) => new ReadableStream({ start(c) { if (s) c.enqueue(new TextEncoder().encode(s)); c.close(); } });
    return { pid: 7, stdin: new WritableStream(), stdout: stream(stdout), stderr: stream(stderr), exit: Promise.resolve({ code, signal: null }), kill: async () => {}, resize: async () => {} };
  };
  return { backend, calls };
}
const pkg = { name: "@webpodjs/tool-git", version: "2.52.0-wp.1", integrity: "sha512-x", abi: "wasip1", commands: ["git"], default: true, size: 4 };

test("pod.tools runs wpm in the pod, --json", async () => {
  const { backend, calls } = wpmBackend(([op]) => ({ stdout: JSON.stringify({ [op]: op === "which" ? { command: "git", package: pkg.name } : op === "remove" ? [pkg.name + "@" + pkg.version] : [pkg] }) + "\n" }));
  const pod = await Pod.boot({ backend });
  assert.deepEqual(await pod.tools.install("git", { save: true }), [pkg]);
  assert.deepEqual(await pod.tools.install([{ name: pkg.name, version: pkg.version, integrity: "sha512-x", commands: ["git"] }], { cwd: "/workspace/app" }), [pkg]);
  assert.deepEqual(await pod.tools.list(), [pkg]);
  assert.deepEqual(await pod.tools.which("git"), { command: "git", package: pkg.name });
  assert.deepEqual(await pod.tools.remove("git"), ["@webpodjs/tool-git@2.52.0-wp.1"]);
  assert.deepEqual(calls, [
    { args: ["install", "--save", "git", "--json"], cwd: "/workspace" },
    { args: ["install", "--integrity", "sha512-x", "@webpodjs/tool-git@2.52.0-wp.1", "--json"], cwd: "/workspace/app" },
    { args: ["list", "--json"], cwd: "/workspace" },
    { args: ["which", "git", "--json"], cwd: "/workspace" },
    { args: ["remove", "git", "--json"], cwd: "/workspace" },
  ]);
});

test("pod.tools: wpm's errors, which of no tool, an image without wpm", async () => {
  const { backend } = wpmBackend(([op, a]) =>
    op === "which" ? { code: 1, stdout: JSON.stringify({ error: { message: a + ": no tool command" } }), stderr: "wpm: " + a + ": no tool command\n" }
    : op === "list" ? { code: 1, stderr: "Error: Cannot find module '" + WPM + "'\n" }
    : { code: 1, stdout: JSON.stringify({ error: { message: "command git is @x/git's; wpm install --force y takes it" } }) });
  const pod = await Pod.boot({ backend });
  assert.equal(await pod.tools.which("nope"), null);
  await assert.rejects(pod.tools.install("y"), (e) => e instanceof WebPodError && e.code === "EINVAL" && /wpm install: command git is @x\/git's/.test(e.message));
  await assert.rejects(pod.tools.list(), (e) => e instanceof WebPodError && e.code === "UNSUPPORTED");
});

test("BootOptions.tools: launchers registered at boot (wpm install --lazy), their low commands too", async () => {
  const locks = [{ name: pkg.name, version: pkg.version, integrity: "sha512-x", commands: ["git"] }, { name: "@webpodjs/tool-coreutils", version: "0.13.0-wp.1", integrity: "sha512-y", commands: ["ls", "sha256sum"], low: ["ls"] }];
  const { backend, calls } = wpmBackend(([op]) => ({ stdout: JSON.stringify({ [op]: [{ ...pkg, lazy: "sha512-x" }] }) }));
  await Pod.boot({ backend, tools: locks });
  assert.deepEqual(calls, [{ args: ["install", "--lazy", JSON.stringify(locks), "--json"], cwd: "/workspace" }]);
  const failing = wpmBackend(() => ({ code: 1, stdout: JSON.stringify({ error: { message: "--lazy: bad" } }) }));
  await assert.rejects(Pod.boot({ backend: failing.backend, tools: locks }), (e) => e.code === "EINVAL");
});
