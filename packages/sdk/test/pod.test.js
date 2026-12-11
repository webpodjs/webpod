import assert from "node:assert/strict";
import { test } from "node:test";
import { Pod, WebPodError, createFsRouter, detectFeatures, parseSize } from "../dist/index.js";
import { constrainedDevice } from "../dist/features.js";
import { createMemoryBackend } from "../dist/testing/index.js";
import { withRelease } from "../dist/pod.js";

const boot = (options = {}) => Pod.boot({ backend: createMemoryBackend(), ...options });

async function text(stream) {
  return new Response(stream).text();
}

test("boot without a backend reports ENGINE_UNAVAILABLE", async () => {
  await assert.rejects(Pod.boot(), (e) => e instanceof WebPodError && e.code === "ENGINE_UNAVAILABLE");
});

test("boot resolves config and mode", async () => {
  const pod = await boot({ memory: "1GiB", image: "webpod/node" });
  assert.deepEqual(pod.config, { image: "webpod/node", memoryBytes: 1024 ** 3, cpus: 1, persist: null, mode: "noiso", defaults: { memory: false, cpus: true } });
  assert.equal(pod.mode, "noiso");
  await assert.rejects(boot({ cpus: 2 }), (e) => e.code === "UNSUPPORTED");
  await assert.rejects(boot({ isolation: "require" }), (e) => e.code === "NOT_ISOLATED");
});

test("backend factory receives the config", async () => {
  let seen;
  await Pod.boot({ memory: "256MiB", backend: (config) => ((seen = config), createMemoryBackend()) });
  assert.equal(seen.memoryBytes, 256 * 1024 ** 2);
});

test("parseSize", () => {
  assert.equal(parseSize("256MiB"), 268435456);
  assert.equal(parseSize("1g"), 1073741824);
  assert.equal(parseSize(4096), 4096);
  assert.throws(() => parseSize("lots"), WebPodError);
});

test("spawn: exit code, stdout/stderr separation, env, cwd (RT-013)", async () => {
  const pod = await boot();
  await pod.fs.mkdir("/workspace");
  assert.deepEqual(await pod.exec("echo", ["hi", "there"]), { code: 0, signal: null, stdout: "hi there\n", stderr: "" });
  assert.equal((await pod.exec("exit", ["3"])).code, 3);
  const missing = await pod.exec("nope");
  assert.equal(missing.code, 127);
  assert.equal(missing.stdout, "");
  assert.match(missing.stderr, /not found/);
  assert.match((await pod.exec("env", [], { env: { FOO: "bar" } })).stdout, /^FOO=bar$/m);
  assert.equal((await pod.exec("pwd", [], { cwd: "/workspace" })).stdout, "/workspace\n");
});

test("spawn: kill delivers a signal", async () => {
  const pod = await boot();
  const p = pod.spawn("sleep", ["100"]);
  await p.kill("SIGINT");
  assert.deepEqual(await p.exit, { code: null, signal: "SIGINT" });
});

test("spawn: piped stdin is not closed early (RT-011)", async () => {
  const pod = await boot();
  const size = 10 * 1024 * 1024;
  const chunk = new Uint8Array(64 * 1024);
  let sent = 0;
  const stdin = new ReadableStream({
    pull(c) {
      if (sent >= size) return c.close();
      c.enqueue(chunk);
      sent += chunk.length;
    },
  });
  const r = await pod.exec("wc", ["-c"], { stdin });
  assert.equal(r.stdout, "10485760\n");
});

test("spawn: interactive stdin and pty", async () => {
  const pod = await boot();
  const p = pod.spawn("cat", [], { pty: { cols: 100, rows: 30 } });
  const out = text(p.stdout);
  const w = p.stdin.getWriter();
  await w.write(new TextEncoder().encode("abc"));
  await w.close();
  await p.resize({ cols: 120, rows: 40 });
  assert.equal((await p.exit).code, 0);
  assert.equal(await out, "abc");
  assert.equal(await text(p.stderr), "");
});

test("spawn: a pty's TERM, unless env has one", async () => {
  const pod = await boot();
  const env = (o) => text(pod.spawn("env", [], o).stdout);
  assert.match(await env({ pty: true }), /^TERM=xterm-256color$/m);
  assert.match(await env({ pty: { cols: 100, rows: 30 }, env: { A: "1" } }), /^TERM=xterm-256color$/m);
  assert.match(await env({ pty: true, env: { TERM: "dumb" } }), /^TERM=dumb$/m);
  assert.doesNotMatch(await env({}), /^TERM=/m);
});

test("fs round trip", async () => {
  const pod = await boot();
  await pod.fs.mkdir("/a/b", { recursive: true });
  await pod.fs.writeFile("/a/b/f.txt", "hello");
  assert.equal(await pod.fs.readFile("/a/b/f.txt", "utf8"), "hello");
  assert.deepEqual(await pod.fs.readFile("/a/b/f.txt"), new TextEncoder().encode("hello"));
  assert.equal((await pod.fs.stat("/a/b/f.txt")).size, 5);
  assert.deepEqual(await pod.fs.readdir("/a"), [{ name: "b", type: "dir" }]);
  assert.equal((await pod.exec("cat", ["b/f.txt"], { cwd: "/a" })).stdout, "hello");
  await assert.rejects(pod.fs.rm("/a"), (e) => e.code === "ENOTEMPTY");
  await pod.fs.rm("/a", { recursive: true });
  await assert.rejects(pod.fs.stat("/a"), (e) => e.code === "ENOENT");
  await pod.fs.rm("/a", { force: true });
});

test("dispose releases the backend and blocks further use (RT-022)", async () => {
  const backend = createMemoryBackend();
  const pod = await Pod.boot({ backend });
  const p = pod.spawn("sleep", ["100"]);
  await pod.dispose();
  assert.equal(backend.disposed, true);
  assert.equal((await p.exit).signal, "SIGKILL");
  assert.throws(() => pod.spawn("true"), (e) => e.code === "DISPOSED");
  await assert.rejects(pod.fs.stat("/"), (e) => e.code === "DISPOSED");
  await boot();
});

test("ephemeral: rejected with a persist name, a custom backend or a bad maxBytes; dispose({ deleteStorage }) needs FS Worker storage", async () => {
  await assert.rejects(Pod.boot({ backend: createMemoryBackend(), ephemeral: true, persist: "p" }), (e) => e.code === "EINVAL");
  await assert.rejects(Pod.boot({ backend: createMemoryBackend(), ephemeral: true }), (e) => e.code === "EINVAL");
  await assert.rejects(Pod.boot({ backend: createMemoryBackend(), ephemeral: { maxBytes: 0 } }), (e) => e.code === "EINVAL");
  await assert.rejects(Pod.boot({ backend: createMemoryBackend(), ephemeral: "yes" }), (e) => e.code === "EINVAL");
  const pod = await Pod.boot({ backend: createMemoryBackend(), ephemeral: false });
  assert.equal(pod.config.ephemeral, undefined);
  await assert.rejects(pod.dispose({ deleteStorage: true }), (e) => e.code === "EINVAL");
  assert.throws(() => pod.spawn("true"), (e) => e.code === "DISPOSED");
});

test("detectFeatures returns booleans outside a browser", async () => {
  const f = await detectFeatures();
  for (const [k, v] of Object.entries(f)) assert.equal(typeof v, "boolean", k);
  assert.equal(f.sharedArrayBuffer, true);
  assert.equal(f.wasmThreads, true);
});

test("constrainedDevice: phones, tablets (iPadOS too) and devices with <= 4 GB", () => {
  const desktop = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Safari/605.1.15";
  assert.equal(constrainedDevice({ userAgent: desktop, maxTouchPoints: 0 }), false);
  assert.equal(constrainedDevice({ userAgent: desktop, maxTouchPoints: 5 }), true);
  assert.equal(constrainedDevice({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) Mobile/15E148" }), true);
  assert.equal(constrainedDevice({ userAgent: "Mozilla/5.0 (Linux; Android 14) Chrome/131.0 Mobile Safari/537.36" }), true);
  assert.equal(constrainedDevice({ userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0", deviceMemory: 8 }), false);
  assert.equal(constrainedDevice({ userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0", deviceMemory: 4 }), true);
  assert.equal(constrainedDevice({ userAgentData: { mobile: true } }), true);
  assert.equal(constrainedDevice(undefined), false);
});

test("memory fs: links, rename, chmod, watch", async () => {
  const pod = await boot();
  await pod.fs.mkdir("/w");
  const events = [];
  const watcher = await pod.fs.watch("/w", (e) => events.push(...e));
  await pod.fs.writeFile("/w/a", "1");
  await pod.fs.writeFile("/w/a", "2");
  await pod.fs.symlink("a", "/w/l");
  assert.equal(await pod.fs.readFile("/w/l", "utf8"), "2");
  assert.equal((await pod.fs.lstat("/w/l")).type, "symlink");
  assert.equal(await pod.fs.readlink("/w/l"), "a");
  await pod.fs.chmod("/w/a", 0o600);
  assert.equal((await pod.fs.stat("/w/a")).mode, 0o600);
  await pod.fs.rename("/w/a", "/w/b");
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(
    events.map((e) => `${e.type} ${e.path}`),
    ["create /w/a", "modify /w/a", "create /w/l", "modify /w/a", "delete /w/a", "create /w/b"],
  );
  await watcher.close();
  let n = 0;
  for await (const c of pod.fs.createReadStream("/w/b")) n += c.length;
  assert.equal(n, 1);
});

test("pod.fs.watch: exclude leaves those changes out, and calls with nothing left", async () => {
  const pod = await boot();
  await pod.fs.mkdir("/w/node_modules/x", { recursive: true });
  const calls = [];
  const watcher = await pod.fs.watch("/w", (e) => calls.push(e.map((x) => `${x.type} ${x.path}`)), { recursive: true, exclude: ["**/node_modules/*/**"] });
  await pod.fs.writeFile("/w/node_modules/x/index.js", "1");
  await pod.fs.mkdir("/w/node_modules/y");
  await pod.fs.writeFile("/w/a.js", "1");
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(calls, [["create /w/a.js"]]);
  await watcher.close();
  await assert.rejects(pod.fs.watch("/w", () => {}, { exclude: "**/node_modules" }), { code: "EINVAL" });
  await assert.rejects(pod.fs.watch("/w", () => {}, { exclude: [1] }), { code: "EINVAL" });
});

test("fs router: longest prefix wins, EXDEV across mounts", async () => {
  const [root, ws, deep] = [createMemoryBackend().fs, createMemoryBackend().fs, createMemoryBackend().fs];
  for (const fs of [root, ws, deep]) await fs.mkdir("/workspace/deep", { recursive: true });
  const fs = createFsRouter(root, { "/workspace/": ws, "/workspace/deep": deep });
  await fs.writeFile("/etc-file", "r");
  await fs.writeFile("/workspace/a", "w");
  await fs.writeFile("/workspace/deep/b", "d");
  await fs.writeFile("/workspaces", "not a mount");
  assert.equal(await root.readFile("/etc-file", "utf8"), "r");
  assert.equal(await root.readFile("/workspaces", "utf8"), "not a mount");
  assert.equal(await ws.readFile("/workspace/a", "utf8"), "w");
  assert.equal(await deep.readFile("/workspace/deep/b", "utf8"), "d");
  await assert.rejects(fs.rename("/workspace/a", "/workspace/deep/a"), (e) => e.code === "EXDEV");
  await fs.rename("/workspace/a", "/workspace/c");
  assert.equal(await ws.readFile("/workspace/c", "utf8"), "w");
  // A null mount gives a subtree back to the root (a guest directory inside the workspace).
  const local = createFsRouter(root, { "/workspace": ws, "/workspace/node_modules": null });
  await local.mkdir("/workspace/node_modules/x", { recursive: true });
  await local.writeFile("/workspace/node_modules/x/i.js", "1");
  assert.equal(await root.readFile("/workspace/node_modules/x/i.js", "utf8"), "1");
  await assert.rejects(ws.stat("/workspace/node_modules"), (e) => e.code === "ENOENT");
  await local.writeFile("/workspace/node_modulesX", "w");
  assert.equal(await ws.readFile("/workspace/node_modulesX", "utf8"), "w");
  // sync reaches every file system once (the root through a null mount too).
  const synced = [];
  const counting = (fs, name) => Object.create(fs, { sync: { value: async () => void synced.push(name) } });
  await createFsRouter(counting(root, "root"), { "/workspace": counting(ws, "ws"), "/workspace/deep": counting(deep, "deep"), "/workspace/nm": null }).sync();
  assert.deepEqual(synced.sort(), ["deep", "root", "ws"]);
});

test("a pod on a LAN: its backend's dispose gets the options (an execution origin's pod deletes its storage), then the LAN is released", async () => {
  // (Pod.boot wraps the backend of a pod with network.lan so that its dispose releases the LAN: a remote pod's
  // dispose({ deleteStorage: true }) went through it without the option, and nothing was deleted)
  const events = [];
  const backend = { dispose: async (options) => void events.push(["dispose", options]) };
  const wrapped = withRelease(backend, () => events.push(["release"]));
  assert.equal(wrapped, backend);
  await wrapped.dispose({ deleteStorage: true });
  assert.deepEqual(events, [["dispose", { deleteStorage: true }], ["release"]]);
  // Without a LAN: the backend as it is.
  const plain = { dispose: async () => {} };
  assert.equal(withRelease(plain, null).dispose, plain.dispose);
});
