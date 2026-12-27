// The guest's node shim end to end: the real webpod-agent (--stdio, its multi-call `node` shim) and the SDK's
// HostSpawn bridge with mock host node Workers. Needs `cargo build -p webpod-agent` (or WEBPOD_AGENT_BIN).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { Pod, createAgentBackend } from "../dist/index.js";
import { treeRoots } from "../dist/host-exec/shim.js";
import { FrameDecoder, decodeGuestMsg, encodeHostMsg } from "../dist/agent/protocol.js";

const bin = process.env.WEBPOD_AGENT_BIN ?? fileURLToPath(new URL("../../../target/debug/webpod-agent", import.meta.url));
const skip = existsSync(bin) ? false : `agent binary not built: ${bin}`;
const ok = async () => null;
const js = (...actions) => ["-e", JSON.stringify(actions)];
const until = async (f, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 5))) if (f()) return;
  throw new Error("timed out");
};

function hostWorkers() {
  const made = [];
  const create = () => {
    const w = new Worker(new URL("./fixtures/mock-host-node.mjs", import.meta.url));
    const adapter = { onmessage: null, onerror: null, started: null, postMessage: (m, t) => (m.type === "start" && (adapter.started = m), w.postMessage(m, t)), terminate: () => ((adapter.terminated = true), void w.terminate()) };
    w.on("message", (data) => adapter.onmessage?.({ data }));
    w.on("error", (e) => adapter.onerror?.({ message: e.message }));
    made.push(adapter);
    return adapter;
  };
  return { create, made };
}

/**
 * An agent with host mode (its socket in a temporary directory), a pod on it with hostExec on, and in the guest
 * dir/bin/node: the agent binary as the shim; the guest's node is a script that says so, echoes its stdin and
 * exits 3. The workspace is dir/ws.
 */
async function setup({ hostExec = {}, tree, landlock = true } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "webpod-hostspawn-")));
  chmodSync(dir, 0o755);
  for (const d of ["bin", "ws", "home"]) mkdirSync(join(dir, d));
  symlinkSync(bin, join(dir, "bin/node"));
  writeFileSync(join(dir, "guest-node"), '#!/bin/sh\necho "guest node: $*"\ncat\nexit 3\n');
  chmodSync(join(dir, "guest-node"), 0o755);
  writeFileSync(join(dir, "ws/app.js"), "");
  const env = { WEBPOD_HOSTEXEC_SOCK: join(dir, "hx.sock"), WEBPOD_GUEST_NODE: join(dir, "guest-node"), PATH: `${join(dir, "bin")}:/usr/bin:/bin`, HOME: join(dir, "home") };
  const child = spawn(bin, ["--stdio"], { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, ...env } });
  const agent = await createAgentBackend({ transport: { readable: Readable.toWeb(child.stdout), writable: Writable.toWeb(child.stdin) } });
  assert.ok(agent.hostMode, agent.agent);
  const ws = join(dir, "ws");
  const sessions = [];
  const info = [];
  const backend = {
    fs: agent.fs,
    spawn: (req) => agent.spawn(req),
    landlock: landlock && agent.landlock,
    hostMode: { ...agent.hostMode, send: (m) => (m.type === "hostExecInfo" && info.push(m), agent.hostMode.send(m)), listen: agent.hostMode.listen, closed: agent.hostMode.closed },
    hostSessions: {
      workspace: ws,
      open: async (client, identity) => (sessions.push({ client, identity }), { client, memory: new SharedArrayBuffer(64), req: 0, rep: 0, close() {} }),
    },
    dispose: () => agent.dispose(),
  };
  const workers = hostWorkers();
  const pod = await Pod.boot({ backend, hostExec: { node: true, workerUrl: "mock", createWorker: workers.create, preflight: ok, ...(tree ? { tree } : {}), ...(typeof hostExec === "function" ? hostExec({ ws, dir }) : hostExec) } });
  const fallbacks = [];
  pod.hostExec.on("fallback", (e) => fallbacks.push(e));
  // HostExecInfo with node goes out once the pooled Worker booted.
  await until(() => info.at(-1)?.runners.includes("node"));
  // The agent has taken it once a later request is answered (one session reader, in order).
  await agent.fs.stat("/");
  const sh = (script, opts = {}) => pod.exec("sh", ["-c", script], { cwd: ws, env, ...opts });
  const close = async () => {
    await pod.dispose();
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, ws, env, pod, workers, sessions, fallbacks, info, sh, close };
}

const q = (actions) => `'${JSON.stringify(actions)}'`;

test("node in the guest runs on the host: argv, cwd, identity, output, exit code", { skip }, async () => {
  const t = await setup();
  try {
    const r = await t.sh(`node -e ${q([["start"], ["out", 2, "err"], ["exit", 3]])} a1`);
    assert.equal(r.code, 3, r.stderr);
    assert.equal(r.stderr, "err");
    const s = JSON.parse(r.stdout);
    assert.deepEqual(s.argv, ["/usr/local/bin/node", "-e", JSON.stringify([["start"], ["out", 2, "err"], ["exit", 3]]), "a1"]);
    assert.equal(s.cwd, t.ws);
    assert.equal(s.uid, process.getuid());
    assert.equal(s.gid, process.getgid());
    assert.deepEqual(s.tty, [false, false, false]);
    assert.equal(s.stdinDemand, true);
    assert.equal(s.env.HOME, t.env.HOME);
    assert.ok(s.pid > 0 && s.ppid > 0);
    assert.equal(t.fallbacks.length, 0);
  } finally {
    await t.close();
  }
});

test("a host process's guest child on a terminal (node-pty's substitute): its size, a resize, its input, its exit", { skip }, async () => {
  const t = await setup();
  try {
    const child = { runner: "guest", file: "sh", argv: ["sh", "-c", "stty size; sleep 0.6; stty size; read x; echo got $x; exit 3"], pty: { cols: 100, rows: 30 }, resize: { after: 200, cols: 120, rows: 40 }, input: "hi\n", inputAfter: 900 };
    const r = await t.pod.exec("node", js(["spawn", child]), { cwd: t.ws });
    assert.equal(r.code, 0, r.stderr);
    const s = JSON.parse(r.stdout);
    assert.equal(s.code, 3, JSON.stringify(s));
    // (a terminal's output: CR LF, its input echoed; nothing on stderr)
    assert.match(s.stdout, /^30 100\r\n40 120\r\n/, JSON.stringify(s.stdout));
    assert.match(s.stdout, /got hi\r\n$/, JSON.stringify(s.stdout));
    assert.equal(s.stderr, "");
  } finally {
    await t.close();
  }
});

test("landlock-run's layers: a host child's start has its parent's and its own, a guest child runs under the launcher with each", { skip }, async () => {
  // (an agent without landlock: the guest's launcher)
  const t = await setup({ landlock: false });
  try {
    // (a launcher that says how it was run, then runs the command after --)
    const ll = join(t.dir, "ll");
    writeFileSync(ll, '#!/bin/sh\necho "launcher $WEBPOD_NODE $*"\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n');
    chmodSync(ll, 0o755);
    const layer = (rw) => ({ rules: [{ path: "/", dir: true, rw: false, rights: 13 }, { path: rw, dir: true, rw: true, rights: 65535 }], launcher: ll });
    const grand = { runner: "guest", file: "sh", argv: ["sh", "-c", "echo in the guest"] };
    const inner = { runner: "node", argv: ["/usr/local/bin/node", ...js(["start"], ["spawn", grand])], landlock: [layer("/b")] };
    const child = { runner: "node", argv: ["/usr/local/bin/node", ...js(["start"], ["spawn", inner])], landlock: [layer("/a")] };
    const r = await t.pod.exec("node", js(["spawn", child]), { cwd: t.ws });
    assert.equal(r.code, 0, r.stderr);
    const [cStart, cSpawn] = JSON.parse(r.stdout).stdout.trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(cStart.landlock, [layer("/a")]);
    assert.equal(cStart.landlockNotice, 1);
    const [iStart, iSpawn] = cSpawn.stdout.trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(iStart.landlock, [layer("/a"), layer("/b")]);
    assert.equal(iStart.landlockNotice, 1);
    assert.equal(iSpawn.code, 0, JSON.stringify(iSpawn));
    assert.equal(iSpawn.stdout, "launcher guest --ro / --rw /a -- " + ll + " --ro / --rw /b -- sh -c echo in the guest\nlauncher guest --ro / --rw /b -- sh -c echo in the guest\nin the guest\n");
  } finally {
    await t.close();
  }
});

test("an agent with landlock: a confined host process's guest child under its layers, and that child's node on the host with them", { skip: skip || (process.getuid() !== 0 && "needs root (the agent's cgroup)") }, async () => {
  const t = await setup();
  try {
    if (!t.pod.hostExec) throw new Error("no hostExec");
    const rw = join(t.ws, "rw");
    mkdirSync(rw);
    const layer = { rules: [{ path: "/", dir: true, rw: false, rights: 13 }, { path: rw, dir: true, rw: true, rights: 65535 }, { path: "/dev/null", dir: false, rw: true, rights: 49159 }], launcher: "/nonexistent/landlock-run" };
    const script = `(echo a > ${t.ws}/x) 2>/dev/null || echo denied; echo b > ${rw}/y && echo rw; node -e '${JSON.stringify([["start"]])}'`;
    const grand = { runner: "guest", file: "sh", argv: ["sh", "-c", script], env: t.env };
    const child = { runner: "node", argv: ["/usr/local/bin/node", ...js(["spawn", grand])], landlock: [layer] };
    const r = await t.pod.exec("node", js(["spawn", child]), { cwd: t.ws });
    assert.equal(r.code, 0, r.stderr);
    const [gSpawn] = JSON.parse(r.stdout).stdout.trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(gSpawn.code, 0, JSON.stringify(gSpawn));
    const lines = gSpawn.stdout.trim().split("\n");
    // (the agent's Landlock: no launcher, which is not there; its node on the host, confined to the same rules)
    assert.deepEqual(lines.slice(0, 2), ["denied", "rw"], gSpawn.stdout + gSpawn.stderr);
    assert.ok(!existsSync(join(t.ws, "x")));
    const start = JSON.parse(lines[2]);
    assert.deepEqual(start.landlock, [{ rules: layer.rules.map(({ path, rw, dir, rights }) => ({ path, rw, dir, rights })), launcher: "" }]);
    assert.equal(start.landlockNotice, undefined);
  } finally {
    await t.close();
  }
});

test("another user: a Worker and a 9P session of its own, checked as that user with its groups", { skip: skip || (process.getuid() !== 0 && "needs root") }, async () => {
  const t = await setup();
  try {
    const pooled = t.sessions.length;
    const r = await t.sh(`node -e ${q([["start"]])}`, { user: "1234:1234" });
    assert.equal(r.code, 0, r.stderr);
    const s = JSON.parse(r.stdout);
    assert.deepEqual([s.uid, s.gid], [1234, 1234]);
    const own = t.sessions.slice(pooled).find((x) => x.identity.uid === 1234);
    assert.ok(own, JSON.stringify(t.sessions));
    assert.equal(own.identity.gid, 1234);
    assert.ok(Array.isArray(own.identity.groups));
    // root shares the pool's sessions.
    const before = t.sessions.length;
    await t.sh(`node -e ${q([["out", 1, "x"]])}`);
    await until(() => t.sessions.length >= before);
    assert.ok(t.sessions.slice(before).every((x) => x.identity.uid === 0));
  } finally {
    await t.close();
  }
});

test("stdin is handed over only as the host process reads it", { skip }, async () => {
  const t = await setup();
  try {
    assert.equal((await t.sh(`node -e ${q([["catd"]])}`, { stdin: "hello host" })).stdout, "hello host");
    // A process that never reads stdin leaves it for the next reader.
    const r = await t.sh(`node -e ${q([["out", 1, "first;"]])}; cat`, { stdin: "left for cat" });
    assert.equal(r.stdout, "first;left for cat");
    // One read: the rest stays.
    assert.equal((await t.sh(`{ node -e ${q([["catd", "once"]])}; echo; cat; }`, { stdin: "abc" })).stdout, "abc\n");
  } finally {
    await t.close();
  }
});

test("a guest's < /dev/null is no stdin on the host; a pipe's and a file's come through", { skip }, async () => {
  const t = await setup();
  try {
    writeFileSync(join(t.ws, "in.txt"), "from a file");
    const has = async (redirect, opts) => JSON.parse((await t.sh(`node -e ${q([["stdin"]])} ${redirect}`, opts)).stdout).stdin;
    assert.equal(await has("< /dev/null"), false);
    assert.equal(await has("", { stdin: "x" }), true);
    assert.equal(await has("< in.txt"), true);
    assert.equal((await t.sh(`node -e ${q([["catd"]])} < in.txt`)).stdout, "from a file");
    assert.equal(t.fallbacks.length, 0);
  } finally {
    await t.close();
  }
});

test("off, disabled or a script outside the host's files: the guest's node runs it, stdin untouched", { skip }, async () => {
  const t = await setup();
  try {
    t.pod.hostExec.enabled = false;
    await until(() => t.info.at(-1).runners.length === 0);
    await t.pod.fs.stat("/");
    let r = await t.sh(`node -e 1 x`, { stdin: "in" });
    assert.deepEqual([r.stdout, r.code], ["guest node: -e 1 x\nin", 3]);
    t.pod.hostExec.enabled = true;
    await until(() => t.info.at(-1).runners.includes("node"));
    await t.pod.fs.stat("/");
    r = await t.sh(`node -e ${q([["out", 1, "host"]])}`);
    assert.equal(r.stdout, "host");
    // Outside the workspace, not in the read-only tree: the host would not find it.
    writeFileSync(join(t.dir, "outside.js"), "");
    r = await t.sh(`cd .. && node outside.js`, { stdin: "x" });
    assert.deepEqual([r.stdout, r.code], [`guest node: outside.js\nx`, 3]);
  } finally {
    await t.close();
  }
});

test("runtime fallback: rerun in the guest before any effect (learned), exit 70 after one", { skip }, async () => {
  const t = await setup();
  try {
    let r = await t.sh("node app.js arg", { stdin: "replayed", env: { ...t.env, MOCK_ACTIONS: JSON.stringify([["fallback", "no addon", true]]) } });
    assert.deepEqual([r.stdout, r.code], ["guest node: app.js arg\nreplayed", 3]);
    assert.equal(t.fallbacks.at(-1).rerun, true);
    await until(() => existsSync(join(t.env.HOME, ".cache/webpod/host-exec-fallback.json")));
    assert.deepEqual(JSON.parse(readFileSync(join(t.env.HOME, ".cache/webpod/host-exec-fallback.json"), "utf8")), { guest: [join(t.ws, "app.js")] });
    // Learned: the shim's preflight sends it to the guest from now on, without asking the host.
    const before = t.workers.made.length;
    r = await t.sh("node app.js again");
    assert.deepEqual([r.stdout, r.code], ["guest node: app.js again\n", 3]);
    assert.equal(t.workers.made.length, before);
    r = await t.sh(`node -e ${q([["out", 1, "hi"], ["fallback", "no addon", false]])}`);
    assert.equal(r.code, 70);
    assert.equal(r.stdout, "hi");
    assert.match(r.stderr, /^webpod: no addon; this program needs regular node/);
  } finally {
    await t.close();
  }
});

test("learned: a script started through a symlink (node_modules/.bin) by its package; an install script's not at all", { skip }, async () => {
  const t = await setup();
  try {
    const table = join(t.env.HOME, ".cache/webpod/host-exec-fallback.json");
    const fallback = { ...t.env, MOCK_ACTIONS: JSON.stringify([["fallback", "no addon", true]]) };
    mkdirSync(join(t.ws, "node_modules/.bin"), { recursive: true });
    mkdirSync(join(t.ws, "node_modules/node-gyp-build"));
    writeFileSync(join(t.ws, "node_modules/node-gyp-build/build-test.js"), "");
    symlinkSync("../node-gyp-build/build-test.js", join(t.ws, "node_modules/.bin/node-gyp-build-test"));
    // An install script (a helper of many packages): it reruns in the guest, nothing learned.
    let r = await t.sh("node node_modules/.bin/node-gyp-build-test", { env: { ...fallback, npm_lifecycle_event: "install" } });
    assert.deepEqual([r.stdout, r.code], ["guest node: node_modules/.bin/node-gyp-build-test\n", 3]);
    mkdirSync(join(t.ws, "node_modules/@s/tool"), { recursive: true });
    writeFileSync(join(t.ws, "node_modules/@s/tool/cli.js"), "");
    symlinkSync("../@s/tool/cli.js", join(t.ws, "node_modules/.bin/tool"));
    r = await t.sh("node node_modules/.bin/tool", { env: fallback });
    assert.deepEqual([r.stdout, r.code], ["guest node: node_modules/.bin/tool\n", 3]);
    await until(() => existsSync(table));
    assert.deepEqual(JSON.parse(readFileSync(table, "utf8")), { guest: ["@s/tool"] });
  } finally {
    await t.close();
  }
});

test("learned: not corepack, whose enable writes the image's bin while its package managers run on the host", { skip }, async () => {
  const t = await setup();
  try {
    const table = join(t.env.HOME, ".cache/webpod/host-exec-fallback.json");
    mkdirSync(join(t.ws, "node_modules/corepack/dist"), { recursive: true });
    writeFileSync(join(t.ws, "node_modules/corepack/dist/corepack.js"), "");
    const fallback = { ...t.env, MOCK_ACTIONS: JSON.stringify([["fallback", "writing /usr/local/bin/pnpm, outside the host's shares, is not supported in host mode", true]]) };
    let r = await t.sh("node node_modules/corepack/dist/corepack.js enable", { env: fallback });
    assert.deepEqual([r.stdout, r.code], ["guest node: node_modules/corepack/dist/corepack.js enable\n", 3]);
    // Not learned: the next one asks the host again.
    const before = t.workers.made.length;
    r = await t.sh("node node_modules/corepack/dist/corepack.js pnpm --version", { env: { ...t.env, MOCK_ACTIONS: JSON.stringify([["out", 1, "on the host"]]) } });
    assert.deepEqual([r.stdout, r.code], ["on the host", 0]);
    assert.ok(t.workers.made.length > before);
    assert.equal(existsSync(table), false);
    // One a pod learned before is not read (the shim's preflight, the SDK's table): on the host still.
    mkdirSync(join(t.env.HOME, ".cache/webpod"), { recursive: true });
    writeFileSync(table, JSON.stringify({ guest: ["corepack"] }));
    const again = t.workers.made.length;
    r = await t.sh("node node_modules/corepack/dist/corepack.js pnpm --version", { env: { ...t.env, MOCK_ACTIONS: JSON.stringify([["out", 1, "on the host"]]) } });
    assert.deepEqual([r.stdout, r.code], ["on the host", 0]);
    assert.ok(t.workers.made.length > again);
  } finally {
    await t.close();
  }
});

test("the tree's links: the host runs what the guest's link leads to, the image's or another", { skip }, async () => {
  // The guest's files (this machine's) and the read-only tree at the same paths: yarn 1 and corepack's yarn, and bin/yarn
  // and bin/yarnpkg, the images' links to yarn 1.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "webpod-tree-")));
  const yarn1 = join(root, "opt/yarn-v1.22.22/bin/yarn.js"), corepack = join(root, "lib/node_modules/corepack/dist/yarn.js");
  for (const f of [yarn1, corepack]) {
    mkdirSync(join(f, ".."), { recursive: true });
    writeFileSync(f, "#!/usr/bin/env node\n");
    chmodSync(f, 0o755);
  }
  mkdirSync(join(root, "bin"));
  for (const n of ["yarn", "yarnpkg"]) symlinkSync(yarn1, join(root, "bin", n));
  const tree = treeBin({ [yarn1]: "", [corepack]: "", [join(root, "bin/yarn")]: { link: yarn1 }, [join(root, "bin/yarnpkg")]: { link: yarn1 } });
  const t = await setup({ tree });
  const env = { ...t.env, MOCK_ACTIONS: JSON.stringify([["start"]]) };
  const argv = async (cmd) => {
    const r = await t.sh(cmd, { env });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    return JSON.parse(r.stdout).argv;
  };
  try {
    // The image's: as it is (process.argv[1] the link, as natively).
    assert.deepEqual(await argv(`${root}/bin/yarn --version`), ["/usr/local/bin/node", join(root, "bin/yarn"), "--version"]);
    assert.deepEqual(await argv(`${root}/bin/yarnpkg --version`), ["/usr/local/bin/node", join(root, "bin/yarnpkg"), "--version"]);
    // corepack enable's: the file it leads to, which the tree has too.
    rmSync(join(root, "bin/yarn"));
    symlinkSync("../lib/node_modules/corepack/dist/yarn.js", join(root, "bin/yarn"));
    assert.deepEqual(await argv(`${root}/bin/yarn --version`), ["/usr/local/bin/node", corepack, "--version"]);
    // One into the workspace: that file, which the host sees live.
    writeFileSync(join(t.ws, "yarn.js"), "#!/usr/bin/env node\n");
    chmodSync(join(t.ws, "yarn.js"), 0o755);
    rmSync(join(root, "bin/yarn"));
    symlinkSync(join(t.ws, "yarn.js"), join(root, "bin/yarn"));
    assert.deepEqual(await argv(`${root}/bin/yarn x`), ["/usr/local/bin/node", join(t.ws, "yarn.js"), "x"]);
    // A file of the guest's own where the tree has a link: the guest's node runs it.
    rmSync(join(root, "bin/yarn"));
    writeFileSync(join(root, "bin/yarn"), "#!/usr/bin/env node\n");
    chmodSync(join(root, "bin/yarn"), 0o755);
    const r = await t.sh(`${root}/bin/yarn --version`, { env });
    assert.deepEqual([r.stdout, r.code], [`guest node: ${root}/bin/yarn --version\n`, 3]);
    assert.equal(t.fallbacks.at(-1).reason, `${root}/bin/yarn leads to ${root}/bin/yarn, which is not on the host`);
  } finally {
    await t.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a command of the image's bin directory the tree has not got: what the guest's link leads to", { skip }, async () => {
  // An older tree (no yarn, no bin links) with corepack's yarn, and hostExec.execPath's directory as the image's bin
  // (bin/x.js a file the tree has not got, where the agent lets it through: a directory of the tree's).
  const root = realpathSync(mkdtempSync(join(tmpdir(), "webpod-tree-")));
  const corepack = join(root, "lib/node_modules/corepack/dist/yarn.js"), other = join(root, "bin/x.js");
  for (const f of [corepack, other]) {
    mkdirSync(join(f, ".."), { recursive: true });
    writeFileSync(f, "#!/usr/bin/env node\n");
    chmodSync(f, 0o755);
  }
  symlinkSync("../lib/node_modules/corepack/dist/yarn.js", join(root, "bin/yarn"));
  symlinkSync("x.js", join(root, "bin/yarnpkg"));
  const exec = join(root, "bin/node");
  const t = await setup({ tree: treeBin({ [corepack]: "", [join(root, "bin/.keep")]: "" }), hostExec: { execPath: exec } });
  const env = { ...t.env, MOCK_ACTIONS: JSON.stringify([["start"]]) };
  try {
    let r = await t.sh(`${root}/bin/yarn --version`, { env });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(JSON.parse(r.stdout).argv, [exec, corepack, "--version"]);
    // One that leads to what the tree has not got: the guest's node.
    r = await t.sh(`${root}/bin/yarnpkg --version`, { env });
    assert.deepEqual([r.stdout, r.code], [`guest node: ${root}/bin/yarnpkg --version\n`, 3]);
    assert.equal(t.fallbacks.at(-1).reason, `${root}/bin/yarnpkg is not on the host`);
  } finally {
    await t.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("npm's and yarn 1's commands on their global packages run in the guest from the start", { skip }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "webpod-tree-")));
  const npm = join(root, "lib/node_modules/npm/bin/npm-cli.js"), yarn = join(root, "opt/yarn-v1.22.22/bin/yarn.js");
  for (const f of [npm, yarn]) {
    mkdirSync(join(f, ".."), { recursive: true });
    writeFileSync(f, "#!/usr/bin/env node\n");
    chmodSync(f, 0o755);
  }
  mkdirSync(join(root, "bin"));
  symlinkSync("../lib/node_modules/npm/bin/npm-cli.js", join(root, "bin/npm"));
  symlinkSync(yarn, join(root, "bin/yarn"));
  const t = await setup({ tree: treeBin({ [npm]: "", [yarn]: "", [join(root, "bin/npm")]: { link: "../lib/node_modules/npm/bin/npm-cli.js" }, [join(root, "bin/yarn")]: { link: yarn } }) });
  const host = { ...t.env, MOCK_ACTIONS: JSON.stringify([["out", 1, "host"]]) };
  try {
    for (const [cmd, env, reason] of [
      ["npm i -g cowsay", t.env, "npm -g: the global packages are the guest's (/usr/local)"],
      ["npm --location=global uninstall cowsay", t.env, "npm -g: the global packages are the guest's (/usr/local)"],
      ["npm ls", { ...t.env, npm_config_global: "true" }, "npm -g: the global packages are the guest's (/usr/local)"],
      ["npm link", t.env, "npm link: the global packages are the guest's (/usr/local)"],
      ["yarn global add cowsay", t.env, "yarn global: the global packages are the guest's (/usr/local)"],
      ["yarn link", t.env, "yarn link: the links are the guest's (/usr/local/share/.config/yarn/link)"],
    ]) {
      const r = await t.sh(`${root}/bin/${cmd}`, { env });
      assert.deepEqual([r.stdout, r.code], [`guest node: ${root}/bin/${cmd}\n`, 3], cmd);
      assert.equal(t.fallbacks.at(-1).reason, reason, cmd);
    }
    // The rest on the host: local ones, a path printed, -g taken back.
    for (const cmd of ["npm i cowsay", "npm root -g", "npm i -g --no-global cowsay", "npm i --location=project cowsay", "yarn add cowsay", "yarn global dir"]) {
      const r = await t.sh(`${root}/bin/${cmd}`, { env: host });
      assert.deepEqual([r.stdout, r.code], ["host", 0], cmd);
    }
  } finally {
    await t.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("signals: a handler gets them, else the default action kills the process", { skip }, async () => {
  const t = await setup();
  try {
    // pod.spawn("node") with hostExec would be the SDK's own entry: the shim is dir/bin/node.
    const viaShim = (actions) => t.pod.spawn(join(t.dir, "bin/node"), ["-e", JSON.stringify(actions)], { cwd: t.ws, env: t.env });
    let p = viaShim([["out", 1, "ready\n"], ["hang"]]);
    let out = "";
    const reader = p.stdout.getReader();
    const read = async (want) => { while (!out.includes(want)) out += new TextDecoder().decode((await reader.read()).value); };
    await read("ready");
    await p.kill("SIGTERM");
    assert.deepEqual(await p.exit, { code: null, signal: "SIGTERM" });
    await until(() => t.workers.made.some((w) => w.started?.argv?.[2]?.includes("hang") && w.terminated));
    p = viaShim([["signals", [2]], ["out", 1, "ready\n"], ["await"], ["exit", 4]]);
    out = "";
    const r2 = p.stdout.getReader();
    while (!out.includes("ready")) out += new TextDecoder().decode((await r2.read()).value);
    await p.kill("SIGINT");
    for (let c; !(c = await r2.read()).done; ) out += new TextDecoder().decode(c.value);
    assert.equal(out, 'ready\n{"type":"signal","signal":2}\n');
    assert.deepEqual(await p.exit, { code: 4, signal: null });
  } finally {
    await t.close();
  }
});

test("a terminal: tty fds and size, resize, raw mode", { skip }, async () => {
  const t = await setup();
  try {
    const p = t.pod.spawn(join(t.dir, "bin/node"), ["-e", JSON.stringify([["start"], ["tty", 0, true], ["out", 1, "ready\n"], ["await"], ["tty", 0, false]])], { cwd: t.ws, env: t.env, pty: { cols: 90, rows: 30 } });
    let out = "";
    const reader = p.stdout.getReader();
    // (argv has "ready" too)
    while (!/\nready/.test(out)) out += new TextDecoder().decode((await reader.read()).value);
    const s = JSON.parse(out.slice(0, out.indexOf("\n")));
    assert.deepEqual(s.tty, [true, true, true]);
    assert.deepEqual(s.size, { cols: 90, rows: 30 });
    await p.resize({ cols: 120, rows: 40 });
    for (let c; !(c = await reader.read()).done; ) out += new TextDecoder().decode(c.value);
    assert.match(out, /\{"type":"resize","cols":120,"rows":40\}/);
    assert.deepEqual(await p.exit, { code: 0, signal: null });
  } finally {
    await t.close();
  }
});

test("a reader that goes away: the host process's later writes fail (EPIPE)", { skip }, async () => {
  const t = await setup();
  try {
    const r = await t.sh(`node -e ${q([["spam", 1]])} | head -c 3; echo; echo done`);
    assert.equal(r.stdout, "xxx\ndone\n");
    assert.equal(r.stderr, "closed\n");
  } finally {
    await t.close();
  }
});

test("the shim's host process waits for the guest's reader: 1 MB ahead at most, then all of it", { skip }, async () => {
  const t = await setup();
  try {
    const r = await t.sh(`node -e ${q([["bigw", 3 << 20]])} | (sleep 1; wc -c)`);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim(), String(3 << 20));
    const s = JSON.parse(r.stderr);
    assert.equal(s.credit, true);
    assert.ok(s.maxAhead > 0 && s.maxAhead <= 1 << 20, "maxAhead " + s.maxAhead);
  } finally {
    await t.close();
  }
});

test("the shim killed: its host process goes too", { skip }, async () => {
  const t = await setup();
  try {
    const r = await t.sh(`node -e ${q([["out", 1, "up"], ["hang"]])} & pid=$!; sleep 0.3; kill -9 $pid; wait $pid; echo " $?"`);
    assert.equal(r.stdout, "up 137\n");
    await until(() => t.workers.made.some((w) => w.started?.argv?.[2]?.includes("hang") && w.terminated));
  } finally {
    await t.close();
  }
});

test("HostExecInfo: runners while host processes can start, mounts with the read-only tree's packages", { skip }, async () => {
  const child = spawn(bin, ["--stdio"], { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, WEBPOD_HOSTEXEC_SOCK: join(tmpdir(), `hx-none-${process.pid}.sock`) } });
  const agent = await createAgentBackend({ transport: { readable: Readable.toWeb(child.stdout), writable: Writable.toWeb(child.stdin) } });
  const sent = [];
  const hostMode = { send: (m) => (sent.push(m), agent.hostMode.send(m)), listen: (l) => agent.hostMode.listen(l), closed: agent.hostMode.closed };
  let failOpen = true;
  const backend = {
    fs: agent.fs,
    spawn: (r) => agent.spawn(r),
    hostMode,
    hostSessions: {
      workspace: "/workspace",
      localPaths: [],
      open: async () => { if (failOpen) throw new Error("the workspace is another tab's"); return { client: "x", memory: new SharedArrayBuffer(64), req: 0, rep: 0, close() {} }; },
      // The image's host shares: their mount points are fast paths too.
      shares: ["/root", "/tmp"].map((prefix) => ({ prefix, open: async () => ({ client: "y", memory: new SharedArrayBuffer(64), req: 0, rep: 0, close() {} }) })),
    },
    dispose: () => agent.dispose(),
  };
  const workers = hostWorkers();
  const tree = treeBin({ "/usr/local/lib/node_modules/npm/bin/npm-cli.js": "", "/usr/local/lib/node_modules/npm/node_modules/abbrev/lib/index.js": "", "/opt/tools/x.js": "" });
  const pod = await Pod.boot({ backend, hostExec: { node: true, workerUrl: "mock", createWorker: workers.create, preflight: ok, pool: 0, tree } });
  try {
    await until(() => sent.length === 1);
    assert.deepEqual(sent[0], { type: "hostExecInfo", runners: [], mounts: ["/workspace", "/root", "/tmp"], excludes: [] });
    failOpen = false;
    // A host process that starts (the SDK's own entry here) shows the workspace is ours after all.
    await pod.exec("node", js(["out", 1, "x"]), { cwd: "/workspace" });
    await until(() => sent.length === 2);
    assert.deepEqual(sent[1], { type: "hostExecInfo", runners: ["node", "node --test", "node --watch", "node --inspect", "stdio", "landlock"], mounts: ["/workspace", "/root", "/tmp", "/opt/tools", "/usr/local/lib/node_modules/npm"], excludes: [] });
    pod.hostExec.enabled = false;
    await until(() => sent.length === 3);
    assert.deepEqual(sent[2].runners, []);
    // A tree added: its roots (given, or its packages' and files' directories) are the host's paths too.
    pod.hostExec.enabled = true;
    await until(() => sent.length === 4);
    await pod.hostExec.addTree(treeBin({ "/opt/server/out/main.js": "", "/opt/server/package.json": "" }));
    assert.deepEqual(sent[4].mounts, ["/workspace", "/root", "/tmp", "/opt/server", "/opt/tools", "/usr/local/lib/node_modules/npm"]);
    await pod.hostExec.addTree(treeBin({ "/srv/a/b/c.js": "" }), { roots: ["/srv"] });
    assert.deepEqual(sent[5].mounts, ["/workspace", "/root", "/tmp", "/opt/server", "/opt/tools", "/srv", "/usr/local/lib/node_modules/npm"]);
  } finally {
    await pod.dispose();
    child.kill();
  }
  assert.deepEqual(treeRoots(undefined, "/usr/local/bin/node"), []);
});

test("without hostExec nothing is sent to an agent with host-exec", { skip }, async () => {
  const child = spawn(bin, ["--stdio"], { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, WEBPOD_HOSTEXEC_SOCK: join(tmpdir(), `hx-off-${process.pid}.sock`) } });
  const agent = await createAgentBackend({ transport: { readable: Readable.toWeb(child.stdout), writable: Writable.toWeb(child.stdin) } });
  const sent = [];
  const backend = { fs: agent.fs, spawn: (r) => agent.spawn(r), hostMode: { send: (m) => (sent.push(m), agent.hostMode.send(m)), listen: () => {}, closed: agent.hostMode.closed }, dispose: () => agent.dispose() };
  const pod = await Pod.boot({ backend });
  assert.equal(pod.hostExec.status.node, "off");
  assert.equal((await pod.exec("echo", ["hi"])).stdout, "hi\n");
  await pod.dispose();
  child.kill();
  assert.deepEqual(sent, []);
});

test("host mode messages round-trip through the codec", () => {
  const frames = [
    encodeHostMsg({ type: "hostExecInfo", runners: ["node"], mounts: ["/workspace"], excludes: ["/workspace/node_modules"] }),
    encodeHostMsg({ type: "hostExited", id: 7, code: null, signal: 15 }),
    encodeHostMsg({ type: "hostExited", id: 8, code: -1, signal: null }),
    encodeHostMsg({ type: "hostTty", id: 9, fd: 0, raw: true }),
  ];
  assert.deepEqual([...frames[0].subarray(4, 9)], [0x11, 1, 0, 0, 0]);
  assert.deepEqual([...frames[1].subarray(4)], [0x17, 7, 0, 0, 0, 1, 15]);
  assert.deepEqual([...frames[2].subarray(4)], [0x17, 8, 0, 0, 0, 0, 255, 255, 255, 255]);
  assert.deepEqual([...frames[3].subarray(4)], [0x16, 9, 0, 0, 0, 0, 1]);
  const d = new FrameDecoder();
  d.push(new Uint8Array([6, 0, 0, 0, 0x93, 5, 0, 0, 0, 2]));
  assert.deepEqual(decodeGuestMsg(d.next()), { type: "hostOutputClosed", id: 5, stream: 2 });
  assert.throws(() => decodeGuestMsg(new Uint8Array([0x93, 5, 0, 0, 0, 3])), /output stream/);
  // HostSpawn of an older agent, and with stdio: what fds 0 to 2 are.
  const u32 = (n) => [n & 255, (n >> 8) & 255, (n >> 16) & 255, n >>> 24];
  const spawn = [0x8d, ...u32(4), 1, ...u32(1), ...u32(4), ..."node".split("").map((c) => c.charCodeAt(0)), ...u32(0), ...u32(1), 47, ...u32(0o22), ...u32(0), ...u32(0), ...u32(0), ...u32(9), ...u32(8), 0, 0, 0, 0, 0, 0, 0];
  const base = { type: "hostSpawn", id: 4, runner: 1, argv: ["node"], env: [], cwd: "/", umask: 0o22, uid: 0, gid: 0, groups: [], pid: 9, ppid: 8, tty: [false, false, false], size: { cols: 0, rows: 0 } };
  assert.deepEqual(decodeGuestMsg(new Uint8Array(spawn)), base);
  assert.deepEqual(decodeGuestMsg(new Uint8Array([...spawn, 2, 4, 6])), { ...base, stdio: [2, 4, 6] });
  assert.throws(() => decodeGuestMsg(new Uint8Array([...spawn, 2])), /truncated/);
  // and its landlock (to a host with the runner landlock): layers of rules, path and flags (1 rw, 2 dir)
  const rule = (p, f) => [...u32(p.length), ...p.split("").map((c) => c.charCodeAt(0)), f];
  const layers = [...u32(1), ...u32(2), ...rule("/", 2), ...rule("/dev/null", 1)];
  assert.deepEqual(decodeGuestMsg(new Uint8Array([...spawn, 2, 4, 6, ...layers])), { ...base, stdio: [2, 4, 6], landlock: [{ rules: [{ path: "/", rw: false, dir: true }, { path: "/dev/null", rw: true, dir: false }] }] });
  assert.throws(() => decodeGuestMsg(new Uint8Array([...spawn, 2, 4, 6, ...u32(1), ...u32(1), ...rule("/", 4)])), /landlock rule/);
  // a Spawn's landlock: after its user, none without layers
  const sp = { type: "spawn", id: 3, command: "sh", args: [], env: [], cwd: null, pty: null, user: null };
  const plain = encodeHostMsg(sp), confined = encodeHostMsg({ ...sp, landlock: [{ rules: [{ path: "/", rw: false, dir: true }, { path: "/dev/null", rw: true, dir: false }] }] });
  assert.deepEqual([...confined.subarray(4 + plain.length - 4)], layers);
});

/** A read-only tree (host-exec's ro-tree.js format) of files (their text) and links ({ link: target }). */
function treeBin(files) {
  const parts = [];
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  for (const [p, x] of Object.entries(files)) {
    const pb = Buffer.from(p), db = Buffer.from(typeof x === "string" ? x : x.link);
    parts.push(u32(pb.length), pb, u32(typeof x === "string" ? 0o100644 : 0o120777), u32(db.length), db);
  }
  const buf = Buffer.concat(parts);
  const sab = new SharedArrayBuffer(buf.length);
  new Uint8Array(sab).set(buf);
  return sab;
}

test("a wpm launcher that node runs in the guest: its program on the WASI runner, no host node for the launcher", { skip }, async () => {
  const t = await setup({ hostExec: ({ ws }) => ({ env: { PATH: `${ws}/.webpod/bin:/usr/bin:/bin` } }) });
  try {
    const pkg = join(t.ws, ".webpod/pkgs/wprobe@0.1.0");
    mkdirSync(join(t.ws, ".webpod/bin"), { recursive: true });
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(t.ws, ".webpod/bin/probe"), "#!/usr/bin/env node\n// webpod:tool ../pkgs/wprobe@0.1.0 probe\nrequire('/nowhere/run.cjs')(__filename, 'probe');\n");
    chmodSync(join(t.ws, ".webpod/bin/probe"), 0o755);
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "wprobe", version: "0.1.0", webpod: { abi: "wasip1", commands: { probe: { wasm: "p.wasm", env: { MOCK_ACTIONS: JSON.stringify([["wasiInfo"], ["start"]]) } } } } }));
    await t.pod.hostExec._indexTools();
    const r = await t.sh(".webpod/bin/probe a 'b c'");
    assert.equal(r.code, 0, r.stderr);
    const [info, start] = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(info.wasm, join(pkg, "p.wasm"));
    assert.deepEqual(start.argv, ["probe", "a", "b c"]);
    assert.equal(start.cwd, t.ws);
    assert.equal(start.env.PWD, t.ws);
    assert.equal(start.stdinDemand, true);
    // WEBPOD_WASI=0: host node runs the launcher, as before.
    const n = await t.sh(".webpod/bin/probe x", { env: { ...t.env, WEBPOD_WASI: "0", MOCK_ACTIONS: JSON.stringify([["start"]]) } });
    assert.equal(n.code, 0, n.stderr);
    assert.deepEqual(JSON.parse(n.stdout).argv, ["/usr/local/bin/node", ".webpod/bin/probe", "x"]);
    assert.equal(t.fallbacks.length, 0);
  } finally {
    await t.close();
  }
});
