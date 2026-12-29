import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { DeviceWorker, Pod, WebPodError } from "../dist/index.js";
import { versionMismatch } from "../dist/host-exec/controller.js";
import { globalCommand, routeTopLevel, toolLauncher } from "../dist/host-exec/route.js";
import { HOST_ASSETS, HOST_CHUNKS } from "../dist/host-exec/protocol.js";
import { PipeReader, PipeWriter, createPipe } from "../dist/host-exec/pipe.js";
import { createMemoryBackend } from "../dist/testing/index.js";

const WORKER = "mock-host-node.mjs";

/** createWorker for the mock host node; `made` counts the Workers. */
function hostWorkers(workerData) {
  const made = [];
  const create = () => {
    const w = new Worker(new URL(`./fixtures/${WORKER}`, import.meta.url), { workerData });
    // sent: the types of the messages the controller posted to it
    // (boot: its boot message)
    const adapter = { onmessage: null, onerror: null, sent: [], postMessage: (m, t) => (adapter.sent.push(m?.type), m?.type === "boot" && (adapter.boot = m), w.postMessage(m, t)), terminate: () => ((adapter.terminated = true), (adapter.terminatedAt ??= Date.now()), void w.terminate()) };
    w.on("message", (data) => adapter.onmessage?.({ data }));
    w.on("error", (e) => adapter.onerror?.({ message: e.message }));
    made.push(adapter);
    return adapter;
  };
  return { create, made };
}

/** A memory backend with host sessions; `node` in the guest is `cat` (for reruns). */
function backend({ sessions = true } = {}) {
  const b = createMemoryBackend();
  const opened = [];
  const closed = [];
  const spawned = [];
  const list = [];
  return {
    list,
    opened,
    closed,
    spawned,
    fs: b.fs,
    spawn: (req) => {
      spawned.push(req);
      return b.spawn(req.command === "node" ? { ...req, command: "cat", args: [] } : req);
    },
    dispose: () => b.dispose(),
    hostSessions: sessions
      ? {
          workspace: "/workspace",
          open: async (client, identity) => {
            opened.push({ client, identity });
            const s = { client, memory: new SharedArrayBuffer(64), req: 0, rep: 0, gen: 16, close: () => closed.push(client) };
            list.push(s);
            return s;
          },
        }
      : null,
  };
}

const ok = async () => null;
async function boot(hostExec = {}, opts = {}) {
  const be = backend(opts);
  const workers = hostWorkers(opts.workerData);
  await be.fs.mkdir("/workspace", { recursive: true });
  const pod = await Pod.boot({ backend: be, hostExec: { node: true, workerUrl: "mock", createWorker: workers.create, preflight: ok, ...hostExec } });
  return { pod, be, workers };
}
const js = (...actions) => ["-e", JSON.stringify(actions)];
const until = async (f, ms = 3000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 5))) if (f()) return;
  throw new Error("timed out");
};

test("hostExec is off by default: everything runs in the guest as before", async () => {
  const pod = await Pod.boot({ backend: backend() });
  assert.deepEqual(pod.hostExec.status, { node: "off", runners: [] });
  assert.equal(pod.hostExec.enabled, false);
  pod.hostExec.enabled = true;
  assert.equal(pod.hostExec.enabled, false);
  const p = pod.spawn("echo", ["hi"]);
  assert.equal(p.runner, "guest");
  assert.deepEqual(await pod.exec("echo", ["hi"]), { code: 0, signal: null, stdout: "hi\n", stderr: "" });
  await pod.dispose();
});

test("hostExec.node needs a workerUrl", async () => {
  await assert.rejects(Pod.boot({ backend: backend(), hostExec: { node: true } }), (e) => e instanceof WebPodError && e.code === "EINVAL");
});

test("preflight or a backend without host sessions: unavailable, commands run in the guest", async () => {
  const { pod, workers } = await boot({ preflight: async () => "not cross-origin isolated" });
  assert.deepEqual(pod.hostExec.status, { node: "unavailable", reason: "not cross-origin isolated", runners: [] });
  const r = await pod.exec("node", ["-e", "1"], { stdin: "via guest" });
  assert.equal(r.stdout, "via guest");
  assert.equal(pod.spawn("node", []).runner, "guest");
  assert.equal(workers.made.length, 0);
  await pod.dispose();
  const lp = backend();
  lp.hostSessions.localPaths = ["node_modules"];
  const withLocal = await Pod.boot({ backend: lp, hostExec: { node: true, workerUrl: "mock", preflight: ok } });
  assert.equal(withLocal.hostExec.status.node, "unavailable");
  assert.match(withLocal.hostExec.status.reason, /node_modules.*localPaths: \[\]/);
  await withLocal.dispose();
  const b = await boot({}, { sessions: false });
  assert.equal(b.pod.hostExec.status.node, "unavailable");
  assert.match(b.pod.hostExec.status.reason, /workspace/);
  await b.pod.dispose();
});

test("another tab holds the workspace (shareTabs): unavailable, node runs in the guest, then on the host once this tab holds it", async () => {
  const be = backend();
  let held = false;
  const waiting = new Set();
  be.hostSessions.held = () => held;
  be.hostSessions.onHeld = (l) => {
    waiting.add(l);
    return () => waiting.delete(l);
  };
  await be.fs.mkdir("/workspace", { recursive: true });
  const workers = hostWorkers();
  const logs = [];
  const pod = await Pod.boot({ backend: be, hostExec: { node: true, workerUrl: "mock", createWorker: workers.create, preflight: ok, onLog: (_l, t) => logs.push(t) } });
  assert.equal(pod.hostExec.status.node, "unavailable");
  assert.match(pod.hostExec.status.reason, /another tab of this pod holds its workspace/);
  assert.equal(pod.hostExec.enabled, false);
  // In the guest at once: no host Worker tried.
  const r = await pod.exec("node", ["-e", "1"], { stdin: "via guest" });
  assert.equal(r.stdout, "via guest");
  assert.equal(pod.spawn("node", []).runner, "guest");
  assert.equal(workers.made.length, 0);
  assert.ok(logs.some((t) => /node runs in the guest until this tab takes it over/.test(t)), logs.join("\n"));
  // This tab takes the workspace over: host processes from now on.
  held = true;
  for (const l of [...waiting]) l();
  await until(() => pod.hostExec.status.node === "on");
  assert.deepEqual(pod.hostExec.status, { node: "on", runners: ["node"] });
  assert.equal(pod.hostExec.enabled, true);
  assert.equal(waiting.size, 0);
  const info = await pod.exec("node", js(["info"]));
  assert.equal(JSON.parse(info.stdout.trim()).argv[0], "/usr/local/bin/node");
  assert.equal(pod.spawn("node", js(["exit", 0])).runner, "host");
  await pod.dispose();
});

test("another tab holds the workspace: enabled = false meanwhile is kept once this tab holds it", async () => {
  const be = backend();
  const waiting = new Set();
  be.hostSessions.held = () => false;
  be.hostSessions.onHeld = (l) => {
    waiting.add(l);
    return () => waiting.delete(l);
  };
  await be.fs.mkdir("/workspace", { recursive: true });
  const pod = await Pod.boot({ backend: be, hostExec: { node: true, workerUrl: "mock", createWorker: hostWorkers().create, preflight: ok } });
  pod.hostExec.enabled = false;
  for (const l of [...waiting]) l();
  await until(() => pod.hostExec.status.node === "on");
  assert.equal(pod.hostExec.enabled, false);
  assert.equal(pod.spawn("node", []).runner, "guest");
  pod.hostExec.enabled = true;
  assert.equal(pod.hostExec.enabled, true);
  await pod.dispose();
});

test("host pids start above the guest's: at 32768, or past the pid_max its agent names", async () => {
  const first = async (agent) => {
    const be = backend();
    if (agent) be.agent = agent;
    await be.fs.mkdir("/workspace", { recursive: true });
    const logs = [];
    const pod = await Pod.boot({ backend: be, hostExec: { node: true, workerUrl: "mock", createWorker: hostWorkers().create, preflight: ok, onLog: (level, text) => logs.push(level + " " + text) } });
    const p = pod.spawn("node", js(["exit", 0]));
    await p.exit;
    const pid = await p.pid;
    await pod.dispose();
    return [pid, logs.filter((l) => /pid_max/.test(l))];
  };
  assert.deepEqual(await first(null), [32768, []]);
  assert.deepEqual(await first("webpod-agent 0.2.0 host-exec host-listen pid-max=4096"), [32768, []]);
  assert.deepEqual(await first("webpod-agent 0.2.0 host-exec pid-max=40000 host-listen"), [40000, ["warn host-exec: the guest's pid_max is 40000, above 32768: host pids start at 40000"]]);
});

test("node runs on the host: output, exit code, env, cwd, pid, a session per process", async () => {
  const { pod, be } = await boot({ env: { BASE: "1" }, uid: 1000, gid: 1000 });
  assert.deepEqual(pod.hostExec.status, { node: "on", runners: ["node"] });
  const p = pod.spawn("node", js(["out", 1, "a"], ["out", 2, "b"], ["exit", 3]));
  assert.equal(p.runner, "host");
  const [stdout, stderr, st] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exit]);
  assert.deepEqual([stdout, stderr, st], ["a", "b", { code: 3, signal: null }]);
  // Above every pid of the guest (its kernel's PID_MAX_LIMIT): never one of the guest's processes.
  assert.ok((await p.pid) >= 32768);
  const info = JSON.parse((await pod.exec("node", js(["info"]), { env: { FOO: "bar" }, cwd: "/workspace/app" })).stdout);
  assert.equal(info.cwd, "/workspace/app");
  assert.equal(info.env.FOO, "bar");
  assert.equal(info.env.BASE, "1");
  assert.match(info.env.PATH, /\/usr\/local\/bin/);
  assert.equal(info.uid, 1000);
  assert.deepEqual(info.mounts, ["/workspace"]);
  assert.equal(info.gen, 16);
  assert.equal(info.argv[0], "/usr/local/bin/node");
  assert.deepEqual(be.opened[0].identity, { uid: 1000, gid: 1000 });
  // the default cwd is the workspace
  assert.equal(JSON.parse((await pod.exec("node", js(["info"]))).stdout).cwd, "/workspace");
  await until(() => be.closed.length >= 2);
  await pod.dispose();
});

test("worker_threads: a thread is a Worker booted as one, with the process's pid; it ends with thread-end or the process", async () => {
  const { pod, be, workers } = await boot({ pool: 0, uid: 1000, gid: 1000 });
  const r = await pod.exec("node", js(["thread", "hello"]), { cwd: "/workspace/app" });
  assert.equal(r.code, 0, r.stderr);
  const [answer, exit] = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(answer.got, "hello");
  assert.deepEqual([answer.tid, answer.name, answer.cwd, answer.bcPrefix, answer.env], [1, "T", "/workspace/app", "p:", { A: "1" }]);
  assert.deepEqual(answer.argv, ["/usr/local/bin/node", "--x"]);
  assert.deepEqual(answer.mounts, ["/workspace"]);
  assert.equal(exit.code, 3);
  // The process's Worker and the thread's, each with its own session of the same identity.
  assert.equal(workers.made.length, 2);
  assert.deepEqual(be.opened.map((o) => o.identity), [{ uid: 1000, gid: 1000 }, { uid: 1000, gid: 1000 }]);
  await until(() => workers.made.every((w) => w.terminated));
  // A thread still running when its process ends is retired with it.
  const p = pod.spawn("node", js(["thread", "hang"]));
  await new Promise((res) => setTimeout(res, 300));
  assert.equal((await p.exit).code, 0);
  await until(() => workers.made.length === 4 && workers.made.every((w) => w.terminated));
  await pod.dispose();
});

test("relay: a port's message goes to another thread of the process, SharedArrayBuffers and ports too; back once that thread is gone", async () => {
  const { pod } = await boot({ pool: 0 });
  const r = await pod.exec("node", js(["relay"]));
  assert.equal(r.code, 0, r.stderr);
  const [to, back] = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
  // Started with relay: true (the process and its thread), to thread 1 and back to 0, the port a port still.
  assert.deepEqual(to, { type: "relay", relayFlag: true, echo: "hi", from: 1, threadRelay: true, shared: true, port: "through" });
  // Thread 1 ended: the message comes back to its sender as it was.
  assert.deepEqual(back, { type: "relay-bounced", relayFlag: true, shared: true, port: "through" });
  await pod.dispose();
});

test("relay: one for a port's end on its way waits for its claim; one for a thread that ended goes where the end's inbox says, after that thread drained", async () => {
  const { pod, workers } = await boot({ pool: 0 });
  const r = await pod.exec("node", js(["relay-follow"]));
  assert.equal(r.code, 0, r.stderr);
  const [to, rest] = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
  // Nothing before the claim, then to the thread it names (which echoes it to thread 0).
  assert.deepEqual(to, { early: 0, type: "relay", echo: "on its way", from: 1 });
  // Thread 1 ended: what it sent before its drained comes; a relay to it goes to thread 0, as the header says now; one
  // whose end closed comes back to its sender.
  assert.deepEqual(rest, { drained: "drain", after: ["relay", "after"], closed: ["relay-bounced", "closed"], early2: 0, backed: ["relay-bounced", "back on its way"] });
  await until(() => workers.made.length === 2 && workers.made[1].terminated);
  await pod.dispose();
});

test("thread-end: a thread that ended by itself is retired once it drained (a second at most); one terminate() ended at once", async () => {
  for (const terminated of [true, false]) {
    const { pod, workers } = await boot({ pool: 0 });
    const r = await pod.exec("node", js(["thread-end-busy", terminated]));
    assert.equal(r.code, 0, r.stderr);
    const { at } = JSON.parse(r.stdout.trim());
    // (thread 1 never answers drain: busy)
    const ms = workers.made[1].terminatedAt - at;
    if (terminated) assert.ok(ms < 500, ms + " ms");
    else assert.ok(ms >= 900 && ms < 1500, ms + " ms");
    await pod.dispose();
  }
});

test("maxThreads: a thread past it is refused as node reports one that could not start", async () => {
  const { pod, workers } = await boot({ pool: 0, maxThreads: 1 });
  // One thread that stays (its process waits), then a second one: refused, its Worker never made.
  const first = pod.spawn("node", js(["thread", "hang"], ["sleep", 400]));
  await until(() => workers.made.length === 2);
  const r = await pod.exec("node", js(["thread", "x"]));
  const { refused, envClosed } = JSON.parse(r.stdout.trim().split("\n")[0]);
  assert.deepEqual([refused.type, refused.code, refused.error], ["exit", 1, "ERR_WORKER_INIT_FAILED"]);
  assert.match(refused.reason, /at most 1 worker threads/);
  // Its environment port is closed: what the parent sent on it (workerData) is not kept by the page.
  assert.equal(envClosed, true);
  assert.equal(workers.made.length, 3);
  await first.exit;
  // Its slot is free again once the first thread went with its process.
  await until(() => workers.made.every((w) => w.terminated));
  const again = await pod.exec("node", js(["thread", "y"]));
  assert.equal(JSON.parse(again.stdout.trim().split("\n")[0]).got, "y");
  await pod.dispose();
});

test("worker_threads: a thread whose end comes while its Worker boots is retired then, never started", async () => {
  const { pod, workers } = await boot({ pool: 0, maxThreads: 1 });
  // terminate() right after new Worker(): thread-end before the thread's Worker booted; its process goes on
  const p = pod.spawn("node", js(["threadEnd"], ["sleep", 1500]));
  await until(() => workers.made.length === 2 && workers.made[1].terminated, 1200);
  assert.ok(workers.made[1].sent.includes("boot"));
  assert.ok(!workers.made[1].sent.includes("start"));
  assert.equal(workers.made[0].terminated, undefined);
  // Its maxThreads slot is free while the process still runs.
  const again = await pod.exec("node", js(["thread", "y"]));
  assert.equal(JSON.parse(again.stdout.trim().split("\n")[0]).got, "y");
  assert.equal((await p.exit).code, 0);
  await pod.dispose();
});

test("cpus (M5): the device's cores, at most maxProcesses - 2 and half of maxThreads (pools sized by them fit)", async () => {
  const cores = navigator.hardwareConcurrency;
  for (const [o, want] of [[{}, Math.min(cores, 6)], [{ maxProcesses: 12, maxThreads: 6 }, Math.min(cores, 3)], [{ maxProcesses: 3 }, 1], [{ maxProcesses: 64 }, cores]]) {
    const { pod } = await boot({ pool: 0, ...o });
    assert.equal((await pod.exec("node", js(["cpus"]))).stdout, want + "\n", JSON.stringify(o));
    await pod.dispose();
  }
});

test("host shares: a session of each per process, mounted at its prefix; cwd there runs on the host", async () => {
  const be = backend();
  const shareOpened = [];
  const shareClosed = [];
  const share = (prefix, id) => ({
    prefix,
    open: async (client, identity) => {
      shareOpened.push(`${client}@${id}`);
      return { client: `${client}@${id}`, memory: new SharedArrayBuffer(64), req: 0, rep: 0, events: new MessageChannel().port1, close: () => shareClosed.push(`${client}@${id}`) };
    },
  });
  be.hostSessions.shares = [share("/root", "webpod-home"), share("/tmp", "webpod-tmp")];
  await be.fs.mkdir("/workspace", { recursive: true });
  const workers = hostWorkers();
  const logs = [];
  const pod = await Pod.boot({ backend: be, hostExec: { node: true, workerUrl: "mock", createWorker: workers.create, preflight: ok, pool: 0, onLog: (_l, t) => logs.push(t) } });
  const info = JSON.parse((await pod.exec("node", js(["info"]), { cwd: "/tmp" })).stdout);
  assert.equal(info.cwd, "/tmp");
  assert.deepEqual(info.mounts, ["/workspace", "/root", "/tmp"]);
  assert.equal(info.env.HOME, "/root");
  assert.deepEqual(shareOpened, ["h1@webpod-home", "h1@webpod-tmp"]);
  await until(() => shareClosed.length === 2);
  assert.deepEqual(be.closed, ["h1"]);
  assert.equal(pod.spawn("node", [], { cwd: "/root/app" }).runner, "host");
  assert.equal(pod.spawn("node", [], { cwd: "/etc" }).runner, "guest");
  assert.ok(!logs.some((l) => /declares no host shares/.test(l)), JSON.stringify(logs));
  await pod.dispose();
  // Without them (an image that declares none): said once, HOME and /tmp are the read-only tree's.
  const plain = await boot({ onLog: (_l, t) => logs.push(t) });
  assert.deepEqual(JSON.parse((await plain.pod.exec("node", js(["info"]))).stdout).mounts, ["/workspace"]);
  assert.ok(logs.some((l) => /declares no host shares/.test(l)), JSON.stringify(logs));
  await plain.pod.dispose();
});

test("routeTopLevel: cwd in a share's prefix is a host route", () => {
  const ctx = { execPath: "/usr/local/bin/node", commands: { node: [] }, workspace: "/workspace", shares: ["/root", "/tmp"] };
  assert.equal(routeTopLevel({ command: "node", args: [], cwd: "/tmp/x" }, ctx).runner, "host");
  assert.equal(routeTopLevel({ command: "node", args: [], cwd: "/tmpx" }, ctx).runner, "guest");
  assert.equal(routeTopLevel({ command: "node", args: [], cwd: "/tmp" }, { ...ctx, shares: undefined }).runner, "guest");
});

test("each host process gets a host socket port of the net Worker, closed when it goes", async () => {
  const be = backend();
  const net = { opened: [], closed: [] };
  be.hostNet = { open: (id, port) => (net.opened.push(id), port.close()), close: (id) => net.closed.push(id) };
  await be.fs.mkdir("/workspace", { recursive: true });
  const workers = hostWorkers();
  const pod = await Pod.boot({ backend: be, hostExec: { node: true, workerUrl: "mock", createWorker: workers.create, preflight: ok, pool: 0 } });
  assert.equal(JSON.parse((await pod.exec("node", js(["info"]))).stdout).net, true);
  assert.deepEqual(net.opened, ["h1"]);
  await until(() => net.closed.length === 1);
  assert.deepEqual(net.closed, ["h1"]);
  await pod.dispose();
});

test("host processes report the guest's NIC besides loopback: the net Worker's guestInterface, none without one", async () => {
  const be = backend();
  const eth0 = { name: "eth0", address: "192.168.127.2", netmask: "255.255.255.0", mac: "52:54:00:12:34:56" };
  be.hostNet = { open: (id, port) => port.close(), close: () => {}, guestInterface: () => eth0 };
  await be.fs.mkdir("/workspace", { recursive: true });
  const workers = hostWorkers();
  const pod = await Pod.boot({ backend: be, hostExec: { node: true, workerUrl: "mock", createWorker: workers.create, preflight: ok, pool: 0 } });
  assert.deepEqual(JSON.parse((await pod.exec("node", js(["info"]))).stdout).ifaces, [eth0]);
  await pod.dispose();
  const plain = await boot();
  assert.equal(JSON.parse((await plain.pod.exec("node", js(["info"]))).stdout).ifaces, null);
  await plain.pod.dispose();
});

test("listen: the net Worker takes the port, the agent holds it in the guest; unlisten and the process's end release both", async () => {
  const be = backend();
  const log = [];
  const netPorts = new Map();
  be.hostNet = {
    open: (id, port) => port.close(),
    close: (id) => log.push(["net-close", id]),
    listen: async (id, port) => {
      if (port === 0) port = 40000;
      if (netPorts.has(port) && netPorts.get(port) !== id) throw new Error("EADDRINUSE");
      netPorts.set(port, id);
      log.push(["net-listen", id, port]);
      return port;
    },
    unlisten: (id, port) => (netPorts.delete(port), log.push(["net-unlisten", id, port])),
  };
  let nextReq = 0;
  const guestTaken = new Set([8080]);
  be.hostListen = {
    listen: async (addr, port, uid) => {
      log.push(["guest-listen", addr, port, uid]);
      if (guestTaken.has(port)) return { errno: 98 };
      if (port === 81 && uid !== 0) return { errno: 13 };
      return { req: ++nextReq, port: port || 45000 };
    },
    unlisten: (req) => log.push(["guest-unlisten", req]),
  };
  await be.fs.mkdir("/workspace", { recursive: true });
  const workers = hostWorkers();
  const pod = await Pod.boot({ backend: be, hostExec: { node: true, workerUrl: "mock", createWorker: workers.create, preflight: ok, pool: 0, uid: 1000 } });
  const r = await pod.exec("node", js(["listen", "127.0.0.1", 5173], ["unlisten", 1], ["listen", "127.0.0.1", 5173], ["listen", "0.0.0.0", 8080], ["listen", "::", 0], ["listen", "::", 81], ["exit", 0]));
  const res = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(res, [{ port: 5173, req: 1 }, { port: 5173, req: 2 }, { error: -98 }, { port: 45000, req: 3 }, { error: -13 }]);
  await until(() => log.some((e) => e[0] === "net-close"));
  await until(() => log.filter((e) => e[0] === "guest-unlisten").length === 3);
  assert.deepEqual(log, [
    // A fixed port: the net Worker first, then the guest.
    ["net-listen", "h1", 5173],
    ["guest-listen", "127.0.0.1", 5173, 1000],
    ["net-unlisten", "h1", 5173],
    ["guest-unlisten", 1],
    ["net-listen", "h1", 5173],
    ["guest-listen", "127.0.0.1", 5173, 1000],
    // Taken in the guest: released on the net Worker again.
    ["net-listen", "h1", 8080],
    ["guest-listen", "0.0.0.0", 8080, 1000],
    ["net-unlisten", "h1", 8080],
    // Port 0: the guest picks, then the net Worker.
    ["guest-listen", "::", 0, 1000],
    ["net-listen", "h1", 45000],
    ["net-listen", "h1", 81],
    ["guest-listen", "::", 81, 1000],
    ["net-unlisten", "h1", 81],
    // The process is gone: its listens end at once on the net Worker (the port free for the next process), its host
    // socket closes, the guest's are released.
    ["net-unlisten", "h1", 5173],
    ["net-unlisten", "h1", 45000],
    ["net-close", "h1"],
    ["guest-unlisten", 2],
    ["guest-unlisten", 3],
  ]);
  await pod.dispose();
});

test("proc: the host processes that posted their proc-info, one of them, and their listening sockets (host-exec's /proc)", async () => {
  const be = backend();
  be.hostNet = { open: (id, port) => port.close(), close: () => {}, listen: async (id, port) => port, unlisten: () => {} };
  await be.fs.mkdir("/workspace/app", { recursive: true });
  const workers = hostWorkers();
  const pod = await Pod.boot({ backend: be, hostExec: { node: true, workerUrl: "mock", createWorker: workers.create, preflight: ok, pool: 0, uid: 1000, gid: 100 } });
  const r = await pod.exec("node", js(["proc", { op: "pids" }], ["procInfo"], ["listen", "::", 5173], ["listen", "127.0.0.1", 3999], ["unlisten", 2], ["proc", { op: "pids" }], ["proc", { op: "get", pid: "self" }], ["proc", { op: "get", pid: 1 }], ["procInfo", "/workspace"], ["proc", { op: "get", pid: "self" }], ["proc", { op: "tcp" }]), { cwd: "/workspace/app", env: { A: "1" } });
  const [none, , , pids, me, other, moved, tcp] = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
  // (a process that has not posted its proc-info is not there yet)
  assert.deepEqual(none, { pids: [] });
  const pid = pids.pids[0];
  assert.equal(pids.pids.length, 1);
  assert.deepEqual({ ...me.proc, argv: me.proc.argv.slice(0, 2), env: me.proc.env.A }, { pid, ppid: 1, uid: 1000, gid: 100, argv: ["/usr/local/bin/node", "-e"], env: "1", cwd: "/workspace/app", start: 1000 });
  assert.deepEqual(other, {});
  assert.equal(moved.proc.cwd, "/workspace");
  assert.deepEqual(tcp, { sockets: [{ address: "::", port: 5173, pid, uid: 1000, inode: tcp.sockets[0].inode }] });
  assert.ok(tcp.sockets[0].inode > 0);
  const b = workers.made.find((w) => w.boot).boot;
  assert.equal(b.proc, true);
  assert.ok(Math.abs(b.boot - Date.now()) < 60_000);
  await pod.dispose();
});

test("pod.net.on: host processes' listens and closes, a process's end closing its own; listening(); late listeners get the open ones", async () => {
  const be = backend();
  be.hostNet = { open: (id, port) => port.close(), close: () => {}, listen: async (id, port) => port || 40000, unlisten: () => {} };
  await be.fs.mkdir("/workspace", { recursive: true });
  const pod = await Pod.boot({ backend: be, hostExec: { node: true, workerUrl: "mock", createWorker: hostWorkers().create, preflight: ok, pool: 0 } });
  const seen = [];
  const offListen = pod.net.on("listen", (e) => seen.push(["listen", e]));
  const offClose = pod.net.on("close", (e) => seen.push(["close", e]));
  const p = pod.spawn("node", js(["procInfo"], ["listen", "127.0.0.1", 5173], ["listen", "::", 0], ["unlisten", 1], ["out", 1, "up\n"], ["hang"]));
  const reader = p.stdout.getReader();
  await reader.read();
  const pid = await p.pid;
  await until(() => seen.length === 3);
  const command = "/usr/local/bin/node " + js(["procInfo"], ["listen", "127.0.0.1", 5173], ["listen", "::", 0], ["unlisten", 1], ["out", 1, "up\n"], ["hang"]).join(" ");
  assert.deepEqual(seen, [
    ["listen", { port: 5173, address: "127.0.0.1", runner: "host", pid, command }],
    ["listen", { port: 40000, address: "::", runner: "host", pid, command }],
    ["close", { port: 5173, address: "127.0.0.1", runner: "host", pid, command }],
  ]);
  assert.deepEqual(await pod.net.listening(), [{ port: 40000, address: "::", runner: "host", pid, command }]);
  // A listener that comes later gets the open ones first.
  const late = [];
  const offLate = pod.net.on("listen", (e) => late.push(e.port));
  await until(() => late.length === 1);
  assert.deepEqual(late, [40000]);
  // The process's end closes its listens.
  p.kill("SIGKILL");
  await p.exit;
  await until(() => seen.length === 4);
  assert.deepEqual(seen[3], ["close", { port: 40000, address: "::", runner: "host", pid, command }]);
  assert.deepEqual(await pod.net.listening(), []);
  offListen(); offClose(); offLate();
  assert.throws(() => pod.net.on("open", () => {}), (e) => e instanceof WebPodError && e.code === "EINVAL");
  await pod.dispose();
  await assert.rejects(pod.net.listening(), (e) => e instanceof WebPodError && e.code === "DISPOSED");
});

test("pod.net.on: the backend's listens (the guest's) merged with the host processes', each change once, watched only while listened to", async () => {
  const be = backend();
  const watchers = new Set();
  let watches = 0;
  const guest = [{ port: 8000, address: "0.0.0.0", runner: "guest", pid: 120, command: "python3 -m http.server" }];
  be.listens = {
    watch(f) {
      watches++;
      watchers.add(f);
      queueMicrotask(() => guest.forEach((e) => f({ type: "listen", ...e })));
      return () => watchers.delete(f);
    },
    snapshot: async () => guest,
  };
  const emit = (c) => watchers.forEach((f) => f(c));
  await be.fs.mkdir("/workspace", { recursive: true });
  const pod = await Pod.boot({ backend: be, hostExec: { node: true, workerUrl: "mock", createWorker: hostWorkers().create, preflight: ok, pool: 0 } });
  // listening() asks once, without watching
  assert.deepEqual(await pod.net.listening(), guest);
  assert.equal(watches, 0);
  const seen = [];
  const off = pod.net.on("listen", (e) => seen.push(["listen", e.port, e.runner]));
  const offClose = pod.net.on("close", (e) => seen.push(["close", e.port, e.runner]));
  assert.equal(watches, 1);
  await until(() => seen.length === 1);
  // the same listen twice (a full snapshot again) is one; a close of what is not open is none
  emit({ type: "listen", ...guest[0] });
  emit({ type: "close", port: 9, address: "0.0.0.0", runner: "guest", pid: null });
  emit({ type: "listen", port: 3000, address: "127.0.0.1", runner: "guest", pid: null });
  emit({ type: "close", port: 3000, address: "127.0.0.1", runner: "guest", pid: null });
  assert.deepEqual(seen, [["listen", 8000, "guest"], ["listen", 3000, "guest"], ["close", 3000, "guest"]]);
  off();
  assert.equal(watchers.size, 1);
  offClose();
  // the last listener gone: the watch ends
  assert.equal(watchers.size, 0);
  await pod.dispose();
});

test("listen without a net Worker that listens: ENOTSUP; without an agent that does: only the net Worker", async () => {
  const { pod } = await boot({ pool: 0 });
  assert.equal((await pod.exec("node", js(["listen", "0.0.0.0", 3000]))).stdout, JSON.stringify({ error: -95 }) + "\n");
  await pod.dispose();
  const be = backend();
  be.hostNet = { open: (id, port) => port.close(), close: () => {}, listen: async (id, port) => port, unlisten: () => {} };
  await be.fs.mkdir("/workspace", { recursive: true });
  const workers = hostWorkers();
  const p2 = await Pod.boot({ backend: be, hostExec: { node: true, workerUrl: "mock", createWorker: workers.create, preflight: ok, pool: 0 } });
  assert.equal((await p2.exec("node", js(["listen", "0.0.0.0", 3000]))).stdout, JSON.stringify({ port: 3000, req: 1 }) + "\n");
  await p2.dispose();
});

test("crypto: a process's WebCrypto calls run in order on the page, a call's result by ref; only SubtleCrypto's key operations", async () => {
  const { pod } = await boot({ pool: 0 });
  const key = { hex: "6b6579" }, data = { hex: "616263" }, hmac = { name: "HMAC", hash: "SHA-256" }, ec = { name: "ECDSA", hash: "SHA-256" };
  const r = await pod.exec("node", js(
    ["crypto", [{ op: "importKey", args: ["raw", key, hmac, false, ["sign"]] }, { op: "sign", args: ["HMAC", { ref: 0 }, data] }]],
    ["crypto", [{ op: "generateKey", args: [{ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]] }, { op: "sign", args: [ec, { ref: 0, part: "privateKey" }, data] }, { op: "verify", args: [ec, { ref: 0, part: "publicKey" }, { ref: 1 }, data] }, { op: "exportKey", args: ["jwk", { ref: 0, part: "publicKey" }] }]],
    // The same key for verify only: imported keys are kept by their parameters too.
    ["crypto", [{ op: "importKey", args: ["raw", key, hmac, false, ["verify"]] }, { op: "sign", args: ["HMAC", { ref: 0 }, data] }]],
    ["crypto", [{ op: "digest", args: ["SHA-256", data] }]],
    ["crypto", [{ op: "generateKey", args: [{ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]] }, { op: "exportKey", args: ["jwk", { ref: 0, part: "constructor" }] }]],
  ));
  const [a, b, c, d, e] = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(a, { results: [null, { b64: createHmac("sha256", "key").update("abc").digest("base64") }] });
  const [pair, sig, verified, jwk] = b.results;
  assert.deepEqual([pair, Buffer.from(sig.b64, "base64").length, verified, jwk.kty, jwk.crv, "d" in jwk], [null, 64, true, "EC", "P-256", false]);
  assert.equal(c.error.name, "InvalidAccessError");
  assert.deepEqual(d, { error: { name: "TypeError", message: "not a WebCrypto call: digest" } });
  assert.deepEqual(e, { error: { name: "TypeError", message: "not a key pair's half: constructor" } });
  await pod.dispose();
  // A result larger than ctl: NotSupportedError (the process falls back), not a process waiting for good.
  const small = await boot({ pool: 0, syncBufferBytes: 128 });
  const aes = { name: "AES-GCM", iv: { hex: "00".repeat(12) } };
  const big = await small.pod.exec("node", js(["crypto", [{ op: "importKey", args: ["raw", { hex: "00".repeat(16) }, "AES-GCM", false, ["encrypt"]] }, { op: "encrypt", args: [aes, { ref: 0 }, { hex: "00".repeat(200) }] }]]));
  assert.deepEqual(JSON.parse(big.stdout), { error: { name: "NotSupportedError", message: "a WebCrypto result larger than hostExec.syncBufferBytes" } });
  await small.pod.dispose();
});

test("assets: host-exec's wasm files next to the Worker, fetched by the page once; no other name, no URL of the process's", async (t) => {
  const real = globalThis.fetch;
  const asked = [];
  let fail = true;
  globalThis.fetch = async (url) => (asked.push(String(url)), fail ? new Response("", { status: 503 }) : new Response(String(url).includes("/big/") ? new Uint8Array(100) : new Uint8Array([0, 0x61, 0x73, 0x6d])));
  t.after(() => (globalThis.fetch = real));
  const logs = [];
  const { pod } = await boot({ workerUrl: "https://x.example/hx/worker.js", sources: false, pool: 0, onLog: (level, text) => logs.push([level, text]) });
  const run = async (...names) => (await pod.exec("node", js(...names.map((n) => ["asset", n])))).stdout.trim().split("\n");
  // A failed request: an error with its URL (the binding falls back), asked again next time.
  assert.deepEqual(await run("sqlite3.wasm"), [JSON.stringify({ error: "https://x.example/hx/sqlite3.wasm: HTTP 503" })]);
  assert.ok(logs.some(([level, text]) => level === "warn" && text === "host-exec: sqlite3.wasm: https://x.example/hx/sqlite3.wasm: HTTP 503"), JSON.stringify(logs));
  fail = false;
  assert.deepEqual(await run("sqlite3.wasm", "sqlite3.wasm", "../sdk/index.js", "https://evil.example/x"), [
    JSON.stringify({ size: 4 }) + " 0061736d",
    JSON.stringify({ size: 4 }) + " 0061736d",
    JSON.stringify({ error: "not an asset of host-exec's" }),
    JSON.stringify({ error: "not an asset of host-exec's" }),
  ]);
  // The failed request and the one after it (npm's tree is asked for too).
  assert.deepEqual(asked.filter((u) => u.endsWith(".wasm")), ["https://x.example/hx/sqlite3.wasm", "https://x.example/hx/sqlite3.wasm"]);
  await pod.dispose();
  // Bytes that do not fit in ctl: an error, not a process waiting for good.
  const small = await boot({ workerUrl: "https://x.example/big/worker.js", sources: false, pool: 0, syncBufferBytes: 96 });
  assert.deepEqual((await small.pod.exec("node", js(["asset", "sqlite3.wasm"]))).stdout, JSON.stringify({ error: "sqlite3.wasm is larger than hostExec.syncBufferBytes" }) + "\n");
  await small.pod.dispose();
});

test("host-node.js's chunks: assets, fetched ahead once a Worker booted (not before, nor after dispose), then from the page", async (t) => {
  const real = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => (asked.push(String(url)), new Response("(function () {})"));
  t.after(() => (globalThis.fetch = real));
  const chunk = (n) => "https://x.example/hx/" + n;
  const { pod } = await boot({ workerUrl: "https://x.example/hx/worker.js", sources: false, pool: 0, chunksAheadMs: 50 });
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(asked.filter((u) => u.endsWith(".js")), []);
  await pod.exec("node", js(["exit", 0]));
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(asked.filter((u) => u.endsWith(".js")).sort(), HOST_CHUNKS.map(chunk).sort());
  // a process's ask is answered from the page
  assert.deepEqual((await pod.exec("node", js(["asset", "host-node-lmdb.js"]))).stdout.split(" ")[0], JSON.stringify({ size: 16 }));
  assert.equal(asked.filter((u) => u === chunk("host-node-lmdb.js")).length, 1);
  await pod.dispose();
  // disposed before the timer: nothing fetched
  asked.length = 0;
  const other = await boot({ workerUrl: "https://x.example/hx/worker.js", sources: false, pool: 0, chunksAheadMs: 50 });
  await other.pod.exec("node", js(["exit", 0]));
  await other.pod.dispose();
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(asked.filter((u) => u.endsWith(".js")), []);
});

test("HOST_CHUNKS: host-exec's chunks, as its build lists them", { skip: !existsSync(new URL("../../host-exec/dist/host-node-chunks.json", import.meta.url)) && "host-exec's dist is not built" }, () => {
  const built = JSON.parse(readFileSync(new URL("../../host-exec/dist/host-node-chunks.json", import.meta.url), "utf8")).map((c) => c.file);
  assert.deepEqual([...HOST_CHUNKS].sort(), built.sort());
  for (const f of built) assert.ok(HOST_ASSETS.includes(f), f);
});

test("wasm Modules a process compiled go to the Workers booted later; a session's events port goes to its Worker", async () => {
  const be = backend();
  const open = be.hostSessions.open;
  be.hostSessions.open = async (client, id) => ({ ...(await open(client, id)), events: new MessageChannel().port1 });
  await be.fs.mkdir("/workspace", { recursive: true });
  const workers = hostWorkers();
  const pod = await Pod.boot({ backend: be, hostExec: { node: true, workerUrl: "mock", createWorker: workers.create, preflight: ok, pool: 0 } });
  const first = JSON.parse((await pod.exec("node", js(["info"], ["wasm", "rollup@4"]))).stdout);
  assert.deepEqual(first.wasm, []);
  assert.equal(first.events, true);
  const second = JSON.parse((await pod.exec("node", js(["info"]))).stdout);
  assert.deepEqual(second.wasm, ["rollup@4"]);
  await pod.dispose();
});

test("wasm Modules compiled after a Worker of the pool booted go to it with its start", async () => {
  const be = backend();
  await be.fs.mkdir("/workspace", { recursive: true });
  const workers = hostWorkers();
  const pod = await Pod.boot({ backend: be, hostExec: { node: true, workerUrl: "mock", createWorker: workers.create, preflight: ok, pool: 1 } });
  try {
    // (the first takes the Worker booted ahead, and the pool boots the next one meanwhile, before rollup@4 is compiled)
    const first = JSON.parse((await pod.exec("node", js(["info"], ["wait", 300], ["wasm", "rollup@4"]))).stdout);
    assert.deepEqual(first.wasm, []);
    const second = JSON.parse((await pod.exec("node", js(["info"]))).stdout);
    assert.deepEqual([second.wasm, second.startWasm], [["rollup@4"], ["rollup@4"]]);
    // A Worker booted after it: from its boot, its start without it.
    const third = JSON.parse((await pod.exec("node", js(["info"]))).stdout);
    assert.deepEqual([third.wasm, third.startWasm], [["rollup@4"], []]);
  } finally {
    await pod.dispose();
  }
});

test("ctl: 1 MiB to start with, grown for a spawnSync answer that needs more, up to syncBufferBytes", async () => {
  const { pod } = await boot({ pool: 0 });
  const p = pod.spawn("node", js(["spawnSync", { runner: "node", argv: ["node", ...js(["big", 3 << 20])], maxBuffer: 8 << 20 }], ["hang"]));
  const pid = await p.pid;
  let out = "";
  const reader = p.stdout.getReader();
  while (!out.endsWith("\n")) out += new TextDecoder().decode((await reader.read()).value);
  const r = JSON.parse(out);
  assert.deepEqual([r.status, r.error, r.stdout.length, r.stdout === "x".repeat(3 << 20)], [0, null, 3 << 20, true]);
  // (its ctl grew to the answer's MiBs, and stays so)
  const mem = await pod.hostExec._memReport({ timeoutMs: 1000 });
  assert.equal(mem.workers.find((w) => w.pid === pid).buffers.ctl, 4 << 20);
  p.kill("SIGKILL");
  await p.exit;
  await pod.dispose();
  // Past syncBufferBytes: ENOBUFS, as before.
  const small = await boot({ pool: 0, syncBufferBytes: 2 << 20 });
  const big = await small.pod.exec("node", js(["spawnSync", { runner: "node", argv: ["node", ...js(["big", 3 << 20])], maxBuffer: 8 << 20 }]));
  assert.equal(JSON.parse(big.stdout).error, -105);
  await small.pod.dispose();
});

test("_memReport: each Worker's memory, summed; one that does not answer in time is stuck, with its last answer", async () => {
  const { pod } = await boot({ pool: 1 });
  const p = pod.spawn("node", js(["out", 1, "up\n"], ["block", 800], ["out", 1, "done\n"], ["wait", 700], ["out", 1, "blocking\n"], ["block", 800], ["hang"]));
  const pid = await p.pid;
  let out = "";
  const reader = p.stdout.getReader();
  const read = async (s) => {
    while (!out.includes(s)) {
      const { value, done } = await reader.read();
      assert.ok(!done, "the process ended before " + s);
      out += new TextDecoder().decode(value);
    }
  };
  await read("up\n");
  // blocked, never answered: only its pid
  let r = await pod.hostExec._memReport({ timeoutMs: 300 });
  const mine = () => r.workers.find((w) => w.pid === pid);
  assert.deepEqual(mine(), { pid, uptimeMs: 0, heap: null, memories: [], webWorkers: 0, buffers: { ctl: 8 + (1 << 20), sessions: 64 }, stuck: true });
  await read("done\n");
  r = await pod.hostExec._memReport({ timeoutMs: 300 });
  assert.equal(mine().stuck, undefined);
  assert.deepEqual(mine().argv.slice(1, 2), ["-e"]);
  assert.equal(mine().memories.length, 2);
  // the process and the pre-warmed Worker: their own memories (the imported ones are their makers')
  assert.equal(r.workers.length, 2);
  assert.equal(r.workers.filter((w) => w.warm).length, 1);
  assert.deepEqual(r.totals.wasm, { count: 2, bytes: 262144, maximum: 2 << 20, shared: { count: 2, bytes: 262144, maximum: 2 << 20 }, byLabel: { mock: { count: 2, bytes: 262144, maximum: 2 << 20 } } });
  assert.equal(r.totals.stuck, 0);
  assert.equal(r.totals.buffers, 2 * (8 + (1 << 20) + 64));
  assert.equal(typeof r.at, "number");
  // blocked again: its last answer, stuck
  await read("blocking\n");
  r = await pod.hostExec._memReport({ timeoutMs: 300 });
  assert.equal(mine().stuck, true);
  assert.equal(typeof mine().lastAt, "number");
  assert.equal(mine().memories.length, 2);
  assert.equal(r.totals.stuck, 1);
  p.kill("SIGKILL");
  await p.exit;
  await pod.dispose();
});

test("wasm children: runner wasi is a Worker of wasi-worker.js next to workerUrl, started with its module", async () => {
  const be = backend();
  await be.fs.mkdir("/workspace", { recursive: true });
  const workers = hostWorkers(), urls = [];
  const pod = await Pod.boot({ backend: be, hostExec: { node: true, workerUrl: "https://hx.test/host-exec/worker.js", createWorker: (u) => (urls.push(u), workers.create()), preflight: ok, pool: 0 } });
  const r = await pod.exec("node", js(["wasiInfo"], ["spawn", { runner: "wasi", wasm: "/workspace/t.wasm", argv: ["node", ...js(["wasiInfo"], ["exit", 3])] }]));
  const [top, child] = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
  // The node Worker is told it may route children there; the wasi one gets no node lib nor socket.
  assert.equal(top.wasi, true);
  assert.equal(child.code, 3);
  assert.deepEqual(JSON.parse(child.stdout), { wasm: "/workspace/t.wasm", wasi: null, sources: false, net: false });
  assert.deepEqual(urls, ["https://hx.test/host-exec/worker.js", "https://hx.test/host-exec/wasi-worker.js"]);
  // Its stop, set before it is terminated; a node Worker has none.
  assert.equal(workers.made[0].boot.stop, undefined);
  assert.ok(workers.made[1].boot.stop instanceof SharedArrayBuffer);
  await until(() => workers.made[1].terminated);
  assert.equal(new Int32Array(workers.made[1].boot.stop)[0], 1);
  await pod.dispose();
});

test("a WASIX program's sockets: a wasi child's process side has a host socket of the net Worker, its wasm thread none", async () => {
  const be = backend();
  const net = { opened: [] };
  be.hostNet = { open: (id, port) => (net.opened.push(id), port.close()), close: () => {} };
  await be.fs.mkdir("/workspace", { recursive: true });
  const workers = hostWorkers();
  const pod = await Pod.boot({ backend: be, hostExec: { node: true, workerUrl: "https://hx.test/host-exec/worker.js", createWorker: () => workers.create(), preflight: ok, pool: 0 } });
  const r = await pod.exec("node", js(["spawn", { runner: "wasi", wasm: "/workspace/t.wasm", argv: ["node", ...js(["wasiInfo"])] }]));
  assert.equal(JSON.parse(JSON.parse(r.stdout.trim()).stdout).net, true);
  const t = await pod.exec("node", js(["wasixThread"]));
  assert.equal(JSON.parse(t.stdout).thread.net, false);
  // the top-level node process, the wasi child, the second node process (its thread: none)
  assert.equal(net.opened.length, 3);
  await pod.dispose();
});

test("the pod's CA: its files from the guest go to every start as rootFiles (one SharedArrayBuffer), its variables to a top-level process's environment", async () => {
  const be = backend();
  const fs = be.fs;
  await fs.mkdir("/workspace", { recursive: true });
  for (const d of ["/etc/profile.d", "/etc/webpod/certs", "/etc/ssl/certs"]) await fs.mkdir(d, { recursive: true });
  // as the agent's ca.rs writes them once it indexed the bundle
  await fs.writeFile("/etc/profile.d/webpod-ca.sh", "# Written by webpod-agent: trust the Pod CA.\nexport SSL_CERT_FILE=/etc/webpod/pod-ca.pem\nexport CURL_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt\nexport SSL_CERT_DIR=/etc/webpod/certs\nexport NODE_EXTRA_CA_CERTS=/etc/webpod/pod-ca.pem\n");
  await fs.writeFile("/etc/webpod/pod-ca.pem", "POD CA\n");
  await fs.writeFile("/etc/ssl/certs/ca-certificates.crt", "SYSTEM\nPOD CA\n");
  // OpenSSL's default file, Alpine's link to the bundle
  await fs.symlink("certs/ca-certificates.crt", "/etc/ssl/cert.pem");
  await fs.writeFile("/etc/webpod/certs/0123abcd.0", "ONE\n");
  await fs.writeFile("/etc/webpod/certs/.source", "fingerprint\n");
  const workers = hostWorkers();
  const pod = await Pod.boot({ backend: be, hostExec: { node: true, workerUrl: "https://hx.test/host-exec/worker.js", createWorker: () => workers.create(), preflight: ok, pool: 0 } });
  // (read from the guest as host mode starts: the processes from then on have them)
  let got;
  for (let i = 0; i < 100 && !got?.files.length; i++) {
    if (i) await new Promise((r) => setTimeout(r, 20));
    got = JSON.parse((await pod.exec("node", js(["rootFiles"]))).stdout);
  }
  const files = got.files.sort((a, b) => a[0].localeCompare(b[0]));
  assert.deepEqual(files, [["/etc/ssl/cert.pem", "120777", "certs/ca-certificates.crt", true], ["/etc/ssl/certs/ca-certificates.crt", "100644", "SYSTEM\nPOD CA\n", true], ["/etc/webpod/certs/0123abcd.0", "100644", "ONE\n", true], ["/etc/webpod/pod-ca.pem", "100644", "POD CA\n", true]]);
  assert.deepEqual([got.SSL_CERT_FILE, got.SSL_CERT_DIR, got.CURL_CA_BUNDLE], ["/etc/webpod/pod-ca.pem", "/etc/webpod/certs", "/etc/ssl/certs/ca-certificates.crt"]);
  // the spawn's own wins; a child, a wasi child and a WASIX program's thread get the files too
  const own = JSON.parse((await pod.exec("node", js(["rootFiles"]), { env: { SSL_CERT_FILE: "/mine.pem" } })).stdout);
  assert.equal(own.SSL_CERT_FILE, "/mine.pem");
  const kids = await pod.exec("node", js(["spawn", { runner: "node", argv: ["node", ...js(["rootFiles"])] }], ["spawn", { runner: "wasi", wasm: "/workspace/t.wasm", argv: ["node", ...js(["wasiInfo"])] }]));
  const [child, wasi] = kids.stdout.trim().split("\n").map((l) => JSON.parse(JSON.parse(l).stdout));
  assert.equal(child.files.length, 4);
  assert.equal(wasi.rootFiles.length, 4);
  const t = JSON.parse((await pod.exec("node", js(["wasixThread"]))).stdout).thread;
  assert.equal(t.rootFiles.length, 4);
  await pod.dispose();
});

test("no CA in the guest: no rootFiles, no variables", async () => {
  const { pod } = await boot();
  const got = JSON.parse((await pod.exec("node", js(["rootFiles"]))).stdout);
  assert.deepEqual(got, { files: [], SSL_CERT_FILE: null, SSL_CERT_DIR: null, CURL_CA_BUNDLE: null });
  await pod.dispose();
});

test("a WASIX parent's dispositions: a child's spawn signals go to its start", async () => {
  const be = backend();
  await be.fs.mkdir("/workspace", { recursive: true });
  const workers = hostWorkers();
  const pod = await Pod.boot({ backend: be, hostExec: { node: true, workerUrl: "https://hx.test/host-exec/worker.js", createWorker: () => workers.create(), preflight: ok, pool: 0 } });
  const r = await pod.exec("node", js(["spawn", { runner: "wasi", wasm: "/workspace/t.wasm", signals: [{ sig: 2, disp: 1 }], argv: ["node", ...js(["wasiInfo"])] }]));
  const [child] = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(JSON.parse(child.stdout).signals, [{ sig: 2, disp: 1 }]);
  await pod.dispose();
});

test("a WASIX program's wasm thread: wasix-thread boots a wasi Worker of the process, retired at thread-end or with it", async () => {
  const be = backend();
  await be.fs.mkdir("/workspace", { recursive: true });
  const workers = hostWorkers(), urls = [];
  const pod = await Pod.boot({ backend: be, hostExec: { node: true, workerUrl: "https://hx.test/host-exec/worker.js", createWorker: (u) => (urls.push(u), workers.create()), preflight: ok, pool: 0 } });
  const r = await pod.exec("node", js(["wasixThread"]));
  const { self, thread } = JSON.parse(r.stdout);
  // the process's pid, its own sessions (no node lib, no socket), its program to come on the port (no argv)
  assert.deepEqual(thread, { pid: self, ppid: thread.ppid, uid: 0, argv: [], mounts: ["/workspace"], wasi: null, net: false, sources: false });
  assert.deepEqual(urls, ["https://hx.test/host-exec/worker.js", "https://hx.test/host-exec/wasi-worker.js"]);
  await until(() => workers.made[1].terminated);
  // one it does not end ends with its process
  const r2 = await pod.exec("node", js(["wasixThread", false]));
  assert.equal(JSON.parse(r2.stdout).thread.mounts.length, 1);
  await until(() => workers.made.length === 4 && workers.made[3].terminated);
  await pod.dispose();
});

test("npm and npx run node with their cli", async () => {
  const { pod } = await boot();
  assert.equal((await pod.exec("npm", ["install", "--no-audit"])).stdout, "npm install --no-audit\n");
  await pod.dispose();
});

test("stdin is a pipe: written data arrives, close is EOF", async () => {
  const { pod } = await boot({ stdinBytes: 64 });
  const big = "x".repeat(10000);
  const r = await pod.exec("node", js(["cat"]), { stdin: big });
  assert.equal(r.stdout, big);
  const p = pod.spawn("node", js(["cat"]));
  const w = p.stdin.getWriter();
  await w.write(new TextEncoder().encode("one "));
  await w.write(new TextEncoder().encode("two"));
  await w.close();
  assert.equal(await new Response(p.stdout).text(), "one two");
  assert.equal((await p.exit).code, 0);
  await pod.dispose();
});

test("routing: what the host cannot run goes to the guest with a fallback event", async () => {
  const logs = [];
  const { pod } = await boot({ onLog: (level, text) => logs.push([level, text]) });
  const events = [];
  pod.hostExec.on("fallback", (e) => events.push(e));
  assert.equal(pod.spawn("node", ["--cpu-prof", "x.js"]).runner, "guest");
  assert.equal(pod.spawn("node", [], { pty: true }).runner, "guest");
  assert.equal(pod.spawn("node", [], { cwd: "/tmp" }).runner, "guest");
  assert.equal(pod.spawn("node", [], { env: { WEBPOD_NODE: "guest" } }).runner, "guest");
  assert.equal(pod.spawn("node", [], { user: "1000" }).runner, "guest");
  assert.equal(pod.spawn("echo", ["x"]).runner, "guest");
  assert.deepEqual(events.map((e) => e.reason), ["node option --cpu-prof", "pty", "cwd outside /workspace", "WEBPOD_NODE=guest", "user"]);
  assert.ok(events.every((e) => e.pid === null && e.rerun === false));
  // ... and in the log, with the reason (WEBPOD_NODE=guest, asked for, as info)
  const said = logs.filter(([, t]) => / runs in the guest: /.test(t));
  assert.deepEqual(said, [["warn", "host-exec: node runs in the guest: node option --cpu-prof"], ["warn", "host-exec: node runs in the guest: pty"], ["warn", "host-exec: node runs in the guest: cwd outside /workspace"], ["info", "host-exec: node runs in the guest: WEBPOD_NODE=guest"], ["warn", "host-exec: node runs in the guest: user"]]);
  // runtime switch
  pod.hostExec.enabled = false;
  assert.equal(pod.spawn("node", js(["exit", 0])).runner, "guest");
  pod.hostExec.enabled = true;
  assert.equal(pod.spawn("node", js(["exit", 0])).runner, "host");
  await pod.dispose();
});

test("docs/host-exec.md: the pod.hostExec example", async () => {
  const { pod } = await boot();
  const events = [];
  assert.deepEqual(pod.hostExec.status, { node: "on", runners: ["node"] });
  pod.hostExec.on("fallback", (e) => events.push(e));
  const p = pod.spawn("node", ["--cpu-prof", "server.js"], { cwd: "/workspace/app" });
  assert.equal(p.runner, "guest");
  assert.deepEqual(events, [{ pid: null, argv: ["node", "--cpu-prof", "server.js"], reason: "node option --cpu-prof", rerun: false }]);
  pod.hostExec.enabled = false;
  assert.equal(pod.spawn("node", ["server.js"], { cwd: "/workspace/app" }).runner, "guest");
  assert.equal(events.length, 1);
  await pod.dispose();
});

test("routeTopLevel: npm's commands on its global packages go to the guest", () => {
  const ctx = { execPath: "/usr/local/bin/node", commands: { node: [], npm: ["/usr/local/lib/node_modules/npm/bin/npm-cli.js"] }, workspace: "/workspace" };
  const reason = "npm -g: the global packages are the guest's (/usr/local)";
  for (const args of [["i", "-g", "x"], ["install", "--global", "x"], ["--location=global", "rm", "x"], ["--location", "global", "update"], ["ls", "--global=true"]]) assert.deepEqual(routeTopLevel({ command: "npm", args }, ctx), { runner: "guest", reason }, args.join(" "));
  assert.equal(routeTopLevel({ command: "npm", args: ["i", "x"], env: { NPM_CONFIG_GLOBAL: "true" } }, ctx).reason, reason);
  assert.equal(routeTopLevel({ command: "npm", args: ["i", "x"], env: { npm_config_location: "global" } }, ctx).reason, reason);
  assert.equal(routeTopLevel({ command: "npm", args: ["link"] }, ctx).reason, "npm link: the global packages are the guest's (/usr/local)");
  // A global setting written: the global npmrc, /usr/local/etc/npmrc.
  for (const args of [["config", "set", "-g", "k=v"], ["set", "-g", "k=v"], ["config", "delete", "k", "--global"], ["c", "edit", "-g"]]) assert.equal(routeTopLevel({ command: "npm", args }, ctx).reason, reason, args.join(" "));
  // Local ones, what prints a path or a setting, -g taken back, an argument of a script's.
  for (const args of [["i", "x"], ["root", "-g"], ["prefix", "-g"], ["config", "get", "prefix", "-g"], ["config", "list", "-g"], ["get", "prefix", "-g"], ["config", "set", "k=v"], ["i", "-g", "--no-global", "x"], ["i", "--location=user", "x"], ["run", "build", "--", "-g"]]) assert.equal(routeTopLevel({ command: "npm", args }, ctx).runner, "host", args.join(" "));
  assert.equal(routeTopLevel({ command: "npm", args: ["i", "x"], env: { npm_config_global: "false" } }, ctx).runner, "host");
  assert.equal(routeTopLevel({ command: "node", args: ["a.js", "-g"] }, ctx).runner, "host");
});

test("globalCommand: yarn 1's global (but bin and dir), link and unlink, corepack's yarn's global", () => {
  const yarn = "/opt/yarn-v1.22.22/bin/yarn.js";
  for (const s of [yarn, "/opt/yarn-v1.22.22/bin/yarnpkg", "/usr/local/lib/node_modules/yarn/bin/yarn.js"]) assert.equal(globalCommand(s, ["global", "add", "x"], {}), "yarn global: the global packages are the guest's (/usr/local)", s);
  assert.equal(globalCommand(yarn, ["--silent", "global", "upgrade"], {}), "yarn global: the global packages are the guest's (/usr/local)");
  for (const args of [["link"], ["unlink", "x"]]) assert.equal(globalCommand(yarn, args, {}), "yarn link: the links are the guest's (/usr/local/share/.config/yarn/link)");
  for (const args of [["global", "bin"], ["global", "dir"], ["install"], ["add", "x"], ["run", "global"]]) assert.equal(globalCommand(yarn, args, {}), null, args.join(" "));
  // corepack's yarn: its global (yarn 1's when corepack picks one, berry has none), not link (berry's is the project's).
  for (const s of ["/usr/local/lib/node_modules/corepack/dist/yarn.js", "/usr/local/lib/node_modules/corepack/dist/yarnpkg.js"]) {
    assert.equal(globalCommand(s, ["global", "add", "x"], {}), "yarn global: the global packages are the guest's (/usr/local)", s);
    assert.equal(globalCommand(s, ["link", "../x"], {}), null, s);
  }
  assert.equal(globalCommand("/workspace/a.js", ["i", "-g", "x"], {}), null);
});

test("routeTopLevel", () => {
  const ctx = { execPath: "/usr/local/bin/node", commands: { node: [], npm: ["/npm-cli.js"] }, workspace: "/workspace" };
  assert.deepEqual(routeTopLevel({ command: "node", args: ["-e", "--inspect"] }, ctx), { runner: "host", argv: ["/usr/local/bin/node", "-e", "--inspect"], cwd: "/workspace" });
  assert.deepEqual(routeTopLevel({ command: "/usr/local/bin/node", args: ["a.js", "--prof"], cwd: "/workspace/x" }, ctx), { runner: "host", argv: ["/usr/local/bin/node", "a.js", "--prof"], cwd: "/workspace/x" });
  assert.deepEqual(routeTopLevel({ command: "npm", args: ["--inspect"] }, ctx).runner, "host");
  assert.equal(routeTopLevel({ command: "/usr/bin/node", args: [] }, ctx), null);
  assert.equal(routeTopLevel({ command: "node", args: [], cwd: "/workspacex" }, ctx).runner, "guest");
  assert.equal(routeTopLevel({ command: "node", args: ["--cpu-prof", "a.js"] }, ctx).runner, "guest");
  // The shim's allowlist (M4): an option host mode does not run with goes to the guest, not ignored on the host.
  for (const args of [["--check", "a.js"], ["--max-old-space-size", "4096", "a.js"], ["-i"]]) assert.equal(routeTopLevel({ command: "node", args }, ctx).reason, `node option ${args[0]}`);
  // node:test's runner and watch mode, with the options the runner passes on to its children.
  for (const args of [["--test"], ["--test", "--test-reporter", "spec", "--test-name-pattern=x", "test/"], ["--experimental-test-coverage", "--test", "--test-concurrency=2"], ["--test-only", "--test-force-exit", "t.js"], ["--watch", "a.js"], ["--watch", "--watch-path=src", "--watch-preserve-output", "a.js"]]) assert.equal(routeTopLevel({ command: "node", args }, ctx).runner, "host", args.join(" "));
  for (const args of [["--env-file=.env", "a.js"], ["--env-file", ".env", "-r", "x", "--max-old-space-size=4096", "a.js", "--watch"], ["--no-warnings", "--import", "tsx", "-e", "1"], ["--loader", "ts-node/esm", "a.js"], ["--experimental-loader=./l.mjs", "a.js"]]) assert.equal(routeTopLevel({ command: "node", args }, ctx).runner, "host", args.join(" "));
  // yarn berry's PnP, for the node processes it runs.
  assert.equal(routeTopLevel({ command: "node", args: ["a.js"], env: { NODE_OPTIONS: "--require /workspace/.pnp.cjs --experimental-loader /workspace/.pnp.loader.mjs" } }, ctx).runner, "host");
  assert.equal(routeTopLevel({ command: "node", args: ["a.js"], env: { NODE_OPTIONS: "--max-old-space-size=4096 --cpu-prof" } }, ctx).reason, "node option --cpu-prof (NODE_OPTIONS)");
  // The inspector's options: the host inspector, unless WEBPOD_INSPECT=guest.
  assert.equal(routeTopLevel({ command: "node", args: ["--inspect-brk=0", "a.js"] }, ctx).runner, "host");
  assert.equal(routeTopLevel({ command: "node", args: ["--inspect-port", "0", "--inspect-wait", "a.js"] }, ctx).runner, "host");
  assert.equal(routeTopLevel({ command: "node", args: ["a.js"], env: { NODE_OPTIONS: "--require /x/bootloader.js --experimental-network-inspection" } }, ctx).runner, "host");
  assert.equal(routeTopLevel({ command: "node", args: ["--inspect", "a.js"], env: { WEBPOD_INSPECT: "guest" } }, ctx).reason, "node option --inspect");
  assert.equal(routeTopLevel({ command: "npm", args: ["test"], env: { NODE_OPTIONS: "--cpu-prof" } }, ctx).reason, "node option --cpu-prof (NODE_OPTIONS)");
  assert.equal(routeTopLevel({ command: "npm", args: ["test"], env: { NODE_OPTIONS: "--watch" } }, ctx).runner, "host");
  // vm.SourceTextModule (jest's ESM mode)
  assert.equal(routeTopLevel({ command: "node", args: ["--experimental-vm-modules", "a.js"] }, ctx).runner, "host");
  assert.equal(routeTopLevel({ command: "npm", args: ["test"], env: { NODE_OPTIONS: "--experimental-vm-modules" } }, ctx).runner, "host");
  assert.equal(routeTopLevel({ command: "node", args: ["a.js"], env: { NODE_OPTIONS: "-r ./x --enable-source-maps" } }, ctx).runner, "host");
  // NODE_OPTIONS' words as node splits them (a quoted value is one), a word that is no option passed over.
  assert.equal(routeTopLevel({ command: "node", args: ["a.js"], env: { NODE_OPTIONS: '--require "a b.js" --jitless' } }, ctx).reason, "node option --jitless (NODE_OPTIONS)");
  assert.equal(routeTopLevel({ command: "node", args: ["a.js"], env: { NODE_OPTIONS: "word --jitless" } }, ctx).reason, "node option --jitless (NODE_OPTIONS)");
  assert.equal(routeTopLevel({ command: "node", args: ["a.js"], env: { NODE_OPTIONS: '--require "a b.js" --no-warnings' } }, ctx).runner, "host");
  // Options that print and exit: the host prints them (boot.js), on the command line; NODE_OPTIONS may not have them.
  for (const args of [["--version"], ["-v"], ["--help"], ["-h", "a.js"], ["--completion-bash"]]) assert.equal(routeTopLevel({ command: "node", args }, ctx).runner, "host", args.join(" "));
  assert.equal(routeTopLevel({ command: "node", args: ["--v8-options"] }, ctx).reason, "node option --v8-options");
  assert.equal(routeTopLevel({ command: "node", args: ["a.js"], env: { NODE_OPTIONS: "--version" } }, ctx).reason, "node option --version (NODE_OPTIONS)");
});

test("the pool boots a Worker ahead; each process takes one and the pool refills", async () => {
  const { pod, workers } = await boot({ pool: 1 });
  await until(() => workers.made.length === 1);
  await pod.exec("node", js(["exit", 0]));
  await until(() => workers.made.length === 2);
  assert.equal(workers.made[0].terminated, true);
  pod.hostExec.enabled = false;
  await until(() => workers.made[1].terminated === true);
  await pod.dispose();
  const none = await boot({ pool: 0 });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(none.workers.made.length, 0);
  await none.pod.exec("node", js(["exit", 0]));
  assert.equal(none.workers.made.length, 1);
  await none.pod.dispose();
});

test("maxProcesses: more processes wait for one to exit, a wait of more than 2 s told once", async () => {
  const logs = [];
  const { pod } = await boot({ maxProcesses: 1, pool: 0, onLog: (level, t) => logs.push(level + " " + t) });
  const a = pod.spawn("node", js(["hang"]));
  const b = pod.spawn("node", js(["out", 1, "b"]));
  const c = pod.spawn("node", js(["out", 1, "c"]));
  let bDone = false;
  void b.exit.then(() => (bDone = true));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(bDone, false);
  assert.deepEqual(logs.filter((l) => l.includes("waits for a slot")), []);
  await new Promise((r) => setTimeout(r, 2100));
  assert.equal(bDone, false);
  assert.deepEqual(logs.filter((l) => l.includes("waits for a slot")), ["warn host-exec: a process waits for a slot: all 1 (hostExec.maxProcesses) are taken; it starts once a process ends"]);
  await a.kill("SIGTERM");
  assert.deepEqual(await a.exit, { code: null, signal: "SIGTERM" });
  assert.equal(await new Response(b.stdout).text(), "b");
  assert.equal((await b.exit).code, 0);
  assert.equal(await new Response(c.stdout).text(), "c");
  assert.equal((await c.exit).code, 0);
  await pod.dispose();
});

test("the guest's fallback tables (image's, learned) go to every host process for its node children", async () => {
  const be = backend();
  await be.fs.mkdir("/etc/webpod", { recursive: true });
  await be.fs.writeFile("/etc/webpod/host-exec.json", JSON.stringify({ guest: ["next", "**/node-gyp/**"] }));
  await be.fs.mkdir("/root/.cache/webpod", { recursive: true });
  // (the learned corepack does not count: its package managers run on the host)
  await be.fs.writeFile("/root/.cache/webpod/host-exec-fallback.json", JSON.stringify({ guest: ["vitest", "next", "corepack"] }));
  await be.fs.mkdir("/workspace", { recursive: true });
  const workers = hostWorkers();
  const pod = await Pod.boot({ backend: be, hostExec: { node: true, workerUrl: "mock", createWorker: workers.create, preflight: ok, pool: 0 } });
  assert.deepEqual(JSON.parse((await pod.exec("node", js(["info"]))).stdout).guest, ["next", "**/node-gyp/**", "vitest"]);
  const child = { runner: "node", argv: ["node", "-e", JSON.stringify([["info"]])] };
  const r = JSON.parse((await pod.exec("node", js(["spawn", child]))).stdout.trim());
  assert.deepEqual(JSON.parse(r.stdout).guest, ["next", "**/node-gyp/**", "vitest"]);
  await pod.dispose();
});

test("a child's children end with it: an orphan would hold its Worker and slot for good", async () => {
  const { pod, workers } = await boot({ pool: 0, sources: false });
  // top -> mid -> a grandchild that waits for stdin; mid exits once the grandchild runs, then top.
  const mid = { runner: "node", argv: ["node", "-e", JSON.stringify([["spawnNoWait", ["node", "-e", JSON.stringify([["cat"]])]], ["sleep", 1500], ["exit", 0]])] };
  const r = await pod.exec("node", js(["spawn", mid]));
  assert.equal(JSON.parse(r.stdout.trim()).code, 0);
  await until(() => workers.made.length === 3 && workers.made.every((w) => w.terminated));
  await pod.dispose();
});

test("a detached child does not end with its parent; it is reaped when it exits", async () => {
  const { pod, workers } = await boot({ pool: 0, sources: false });
  // top -> mid -> a detached child that exits after a while, and one that waits for stdin; mid exits once both run.
  const detached = ["spawnNoWait", ["node", "-e", JSON.stringify([["sleep", 1000], ["exit", 0]])], { detached: true }];
  const mid = { runner: "node", argv: ["node", "-e", JSON.stringify([detached, ["spawnNoWait", ["node", "-e", JSON.stringify([["cat"]])]], ["sleep", 400], ["exit", 0]])] };
  const r = await pod.exec("node", js(["spawn", mid]));
  assert.equal(JSON.parse(r.stdout.trim()).code, 0);
  // top, mid and the waiting child end; the detached one goes on, then its exit ends its Worker.
  await until(() => workers.made.length === 4 && workers.made.filter((w) => w.terminated).length === 3);
  assert.ok(!workers.made[2].terminated);
  await until(() => workers.made.every((w) => w.terminated));
  await pod.dispose();
});

test("a detached child that ended before its parent reaped it is reaped when its parent ends", async () => {
  const { pod, workers } = await boot({ pool: 0, sources: false });
  // mid starts a detached child that exits at once and does not reap it (spawnNoWait), then exits itself.
  const detached = ["spawnNoWait", ["node", "-e", JSON.stringify([["exit", 0]])], { detached: true }];
  const mid = { runner: "node", argv: ["node", "-e", JSON.stringify([detached, ["sleep", 400], ["exit", 0]])] };
  const r = await pod.exec("node", js(["spawn", mid]));
  assert.equal(JSON.parse(r.stdout.trim()).code, 0);
  await until(() => workers.made.length === 3 && workers.made.every((w) => w.terminated));
  await pod.dispose();
});

test("kill ends the process and its children, and frees its Worker and session", async () => {
  const { pod, be, workers } = await boot({ pool: 0 });
  const p = pod.spawn("node", js(["spawn", { runner: "node", argv: ["node", ...js(["hang"])] }]));
  await until(() => workers.made.length === 2);
  await p.kill("SIGINT");
  assert.deepEqual(await p.exit, { code: null, signal: "SIGINT" });
  await until(() => workers.made.every((w) => w.terminated));
  await until(() => be.closed.length === 2);
  await pod.dispose();
});

test("process.kill of another pid: the table's processes, none above the host pids, the guest's below (kill)", async () => {
  const be = backend();
  const calls = [];
  be.killPid = async (pid, signal, uid) => {
    calls.push([pid, signal, uid]);
    return pid === 100 ? 0 : 1;
  };
  await be.fs.mkdir("/workspace", { recursive: true });
  const pod = await Pod.boot({ backend: be, hostExec: { node: true, workerUrl: "mock", createWorker: hostWorkers().create, preflight: ok, uid: 1000 } });
  const p = pod.spawn("node", js(["hang"]));
  const other = await p.pid;
  // another host process (checked, then signalled), a pid above the host ones nobody has, guest pids (kill(2) there
  // with the caller's uid: 0, EPERM), -1 (EPERM: it would reach the agent).
  const r = await pod.exec("node", js(["killPid", other, 0], ["killPid", 40000, 0], ["killPid", 100, 15], ["killPid", 200, 0], ["killPid", -1, 9], ["killPid", other, 15]));
  assert.deepEqual(r.stdout.trim().split("\n").map((l) => JSON.parse(l).errno), [0, 3, 0, 1, 1, 0]);
  assert.deepEqual(calls, [[100, 15, 1000], [200, 0, 1000]]);
  assert.deepEqual(await p.exit, { code: null, signal: "SIGTERM" });
  await pod.dispose();
});

test("SIGPIPE to a node host process does nothing, as node ignores it", async () => {
  const { pod } = await boot({ pool: 0 });
  // a pod.spawn's process, and a host child (its own pid's kill as another process's would be)
  const p = pod.spawn("node", js(["hang"]));
  const other = await p.pid;
  const r = await Promise.race([
    pod.exec("node", js(["killPid", other, 13], ["sleep", 50], ["killPid", other, 0], ["spawn", { runner: "node", argv: ["node", ...js(["killPid", "pid", 13], ["exit", 0])] }])),
    new Promise((_, reject) => setTimeout(() => reject(new Error("the SIGPIPE ended a process")), 5000)),
  ]);
  const [pipe, alive, child] = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual([pipe.errno, alive.errno, child.code, child.signal], [0, 0, 0, null]);
  // the app's kill of it too
  await p.kill("SIGPIPE");
  const still = await pod.exec("node", js(["killPid", other, 0]));
  assert.equal(JSON.parse(still.stdout.trim()).errno, 0);
  await p.kill();
  assert.deepEqual(await p.exit, { code: null, signal: "SIGTERM" });
  await pod.dispose();
});

test("the app's host process gets the signals it has handlers for (p.kill(), another process's kill); any other, and SIGKILL, end it", async () => {
  const { pod } = await boot({ pool: 0 });
  try {
    // Its handlers are known once the output it wrote after them came (a Worker's messages come in order).
    const p = pod.spawn("node", js(["signals", [2, 15]], ["out", 1, "ready\n"], ["await"], ["await"], ["exit", 7]));
    const lines = await outputLines(p, 1);
    assert.deepEqual(lines.got, ["ready"]);
    await p.kill("SIGINT");
    await pod.exec("node", js(["killPid", await p.pid, 15]));
    // Each to its handler; it exits when it likes, as natively.
    assert.deepEqual((await lines.rest()).map((l) => JSON.parse(l)), [{ type: "signal", signal: 2 }, { type: "signal", signal: 15 }]);
    assert.deepEqual(await p.exit, { code: 7, signal: null });
    for (const sig of ["SIGINT", "SIGKILL"]) {
      const q = pod.spawn("node", js(["signals", [15, 9]], ["out", 1, "ready\n"], ["hang"]));
      await outputLines(q, 1);
      await q.kill(sig);
      assert.deepEqual(await q.exit, { code: null, signal: sig });
    }
  } finally {
    await pod.dispose();
  }
});

test("a child killed before its Worker was up: kill(pid, 0) is ESRCH after its parent's kill; another's kill tells its parent", async () => {
  const { pod } = await boot({ pool: 0 });
  const hang = ["node", "-e", JSON.stringify([["hang"]])];
  const own = await pod.exec("node", js(["spawnKill", hang, "own"]));
  assert.equal(JSON.parse(own.stdout.trim()).errno, 3);
  // Another process's kill of it: 0, and its parent hears of its end (child-exit), as of a running one.
  const other = await pod.exec("node", js(["spawnKill", hang, "other"], ["await"]));
  const [answer, told] = other.stdout.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(answer.errno, 0);
  assert.equal(told.type, "child-exit");
  assert.equal(told.signal, "SIGTERM");
  await pod.dispose();
});

test("guest-which: whether the guest has a program at one of its PATH's paths (else the spawn is ENOENT)", async () => {
  const be = backend();
  await be.fs.mkdir("/usr/bin", { recursive: true });
  await be.fs.writeFile("/usr/bin/tool", "#!/bin/sh\n");
  await be.fs.chmod("/usr/bin/tool", 0o755);
  await be.fs.writeFile("/usr/bin/data", "x");
  await be.fs.chmod("/usr/bin/data", 0o644);
  const stat = be.fs.stat.bind(be.fs);
  be.fs.stat = (p) => (p === "/locked/x" ? Promise.reject(Object.assign(new Error("denied"), { code: "EACCES" })) : stat(p));
  await be.fs.mkdir("/workspace", { recursive: true });
  const pod = await Pod.boot({ backend: be, hostExec: { node: true, workerUrl: "mock", createWorker: hostWorkers().create, preflight: ok } });
  const r = await pod.exec("node", js(["guestWhich", ["/usr/local/bin/tool", "/usr/bin/tool"]], ["guestWhich", ["/usr/bin/data", "/usr/bin/none", "/usr/bin/tool/x"]], ["guestWhich", ["/locked/x"]], ["guestWhich", []]));
  assert.deepEqual(r.stdout.trim().split("\n").map((l) => JSON.parse(l).found), [true, false, true, false]);
  await pod.dispose();
});

test("children: host node and guest children, stdio over their ports", async () => {
  const { pod, be } = await boot();
  const r = await pod.exec("node", js(
    ["spawn", { runner: "node", argv: ["node", ...js(["cat"], ["out", 2, "e"], ["exit", 4])], input: "to child" }],
    ["spawn", { runner: "guest", file: "echo", argv: ["echo", "from", "guest"] }],
    ["spawn", { runner: "guest", file: "cat", argv: ["cat"], input: "guest stdin" }],
  ));
  const [node, guest, cat] = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual([node.code, node.stdout, node.stderr], [4, "to child", "e"]);
  assert.deepEqual([guest.code, guest.stdout], [0, "from guest\n"]);
  assert.deepEqual([cat.code, cat.stdout], [0, "guest stdin"]);
  assert.ok(be.spawned.some((s) => s.command === "echo" && s.args.join(" ") === "from guest"));
  await pod.dispose();
});

test("output flow: host children wait for what their owner takes, guest children go OUT_WINDOW ahead", async () => {
  const { pod } = await boot();
  // A host child gets the outCredit its owner made.
  const child = JSON.parse((await pod.exec("node", js(["spawn", { runner: "node", argv: ["node", ...js(["credit"])], credit: true }]))).stdout.trim());
  assert.deepEqual(JSON.parse(child.stdout), { outCredit: true });
  // A guest child: about OUT_WINDOW (1 MB) of its 3 MB until the owner takes it, then the rest; its stdin acknowledged.
  const g = JSON.parse((await pod.exec("node", js(["guestWindow", 3 << 20]))).stdout.trim());
  assert.equal(g.acks, true);
  assert.equal(g.stdinAcked, 48);
  assert.ok(g.early >= 1 << 20 && g.early < (1 << 20) + (1 << 18), "early " + g.early);
  assert.deepEqual([g.total, g.code], [3 << 20, 0]);
  await pod.dispose();
});

test("a top-level host process's output: taken at once while nothing reads it (the last outputBuffer bytes kept), else as the app reads", async () => {
  const { pod } = await boot();
  const deadline = (p, ms = 5000) => {
    let timer;
    return Promise.race([p, new Promise((r) => (timer = setTimeout(() => r("waits"), ms)))]).finally(() => clearTimeout(timer));
  };
  // Nothing reads it: it ends, the last 1 MiB of its 3 MiB kept; it had its outCredit and did not wait for it.
  const p = pod.spawn("node", js(["bigw", 3 << 20]));
  assert.deepEqual(await deadline(p.exit), { code: 0, signal: null, dropped: { stdout: 2 << 20, stderr: 0 } });
  assert.deepEqual(p.dropped, { stdout: 2 << 20, stderr: 0 });
  assert.equal((await new Response(p.stdout).arrayBuffer()).byteLength, 1 << 20);
  assert.equal(JSON.parse(await new Response(p.stderr).text()).credit, true);
  // A reader that does not read holds it (outputBuffer, then the Worker's 1 MB); reading, it gets all of it.
  const q = pod.spawn("node", js(["bigw", 3 << 20]));
  const reader = q.stdout.getReader();
  assert.equal(await deadline(q.exit, 300), "waits");
  let n = 0;
  for (let r = await reader.read(); !r.done; r = await reader.read()) n += r.value.length;
  assert.equal(n, 3 << 20);
  assert.deepEqual(await q.exit, { code: 0, signal: null });
  assert.ok(JSON.parse(await new Response(q.stderr).text()).maxAhead <= 1 << 20);
  await pod.dispose();
});

test("a host process's output after its reader cancelled goes nowhere (no TypeError from the closed stream)", async () => {
  const { pod } = await boot();
  const errors = [];
  const onError = (e) => errors.push(e);
  process.on("uncaughtException", onError);
  try {
    const p = pod.spawn("node", js(["out", 1, "first\n"], ["sleep", 100], ["out", 1, "more\n"], ["out", 2, "err\n"], ["exit", 0]));
    const reader = p.stdout.getReader();
    assert.equal(new TextDecoder().decode((await reader.read()).value), "first\n");
    await reader.cancel();
    const err = new Response(p.stderr).text();
    assert.deepEqual(await p.exit, { code: 0, signal: null, dropped: { stdout: 5, stderr: 0 } });
    assert.equal(await err, "err\n");
    assert.deepEqual(errors, []);
  } finally {
    process.off("uncaughtException", onError);
    await pod.dispose();
  }
});

test("a guest child's signals go to its process group (agents with kill), else to it", async () => {
  const run = async (errno) => {
    const be = backend();
    const procs = [];
    const spawn = be.spawn;
    be.spawn = (req) => {
      const p = spawn(req);
      procs.push(p);
      return p;
    };
    const calls = [];
    be.killPid = async (pid, signal, uid) => {
      calls.push([pid, signal, uid]);
      if (errno === 0) for (const p of procs) if ((await p.pid) === -pid) await p.kill("SIGTERM");
      return errno;
    };
    await be.fs.mkdir("/workspace", { recursive: true });
    const pod = await Pod.boot({ backend: be, hostExec: { node: true, workerUrl: "mock", createWorker: hostWorkers().create, preflight: ok } });
    const r = JSON.parse((await pod.exec("node", js(["spawn", { runner: "guest", file: "sleep", argv: ["sleep", "10"], kill: 100 }]))).stdout.trim());
    const pid = await procs.at(-1).pid;
    await pod.dispose();
    return [r.signal, calls.map(([p, sig, uid]) => [p === -pid, sig, uid])];
  };
  assert.deepEqual(await run(0), ["SIGTERM", [[true, 15, 0]]]);
  // ESRCH (an agent that made no group): the process itself.
  assert.deepEqual(await run(3), ["SIGTERM", [[true, 15, 0]]]);
});

test("spawnSync: input, pipes and inherit, maxBuffer, timeout, guest children", async () => {
  const { pod } = await boot();
  const r = await pod.exec("node", js(
    ["spawnSync", { runner: "node", argv: ["node", ...js(["cat"], ["out", 2, "err"], ["exit", 2])], input: "in" }],
    ["spawnSync", { runner: "node", argv: ["node", ...js(["out", 1, "shown"], ["out", 2, "hidden"])], stdio: ["pipe", "inherit", "ignore"] }],
    ["spawnSync", { runner: "node", argv: ["node", ...js(["out", 1, "x".repeat(100)])], maxBuffer: 10 }],
    ["spawnSync", { runner: "node", argv: ["node", ...js(["hang"])], timeout: 100 }],
    ["spawnSync", { runner: "guest", file: "cat", argv: ["cat"], input: "sync guest" }],
  ));
  const lines = r.stdout.trim().split("\n");
  assert.equal(lines[1], "shown{\"status\":0,\"signal\":null,\"error\":null,\"stdout\":\"\",\"stderr\":\"\"}");
  const [a, , c, d, e] = lines.map((l) => (l.startsWith("{") ? JSON.parse(l) : null));
  assert.deepEqual(a, { status: 2, signal: null, error: null, stdout: "in", stderr: "err" });
  assert.equal(c.error, -105);
  assert.equal(c.signal, "SIGTERM");
  assert.deepEqual([d.error, d.signal, d.status], [-110, "SIGTERM", null]);
  assert.deepEqual([e.status, e.stdout], [0, "sync guest"]);
  await pod.dispose();
});

test("spawnSync: a child's fd 2 to its parent's fd 1, and fd 1 to fd 2 (stdio { fd })", async () => {
  const { pod } = await boot();
  const r = await pod.exec("node", js(
    ["spawnSync", { runner: "node", argv: ["node", ...js(["out", 1, "o1 "], ["out", 2, "e1 "], ["out", 1, "o2 "])], stdio: ["pipe", "inherit", { fd: 1 }] }],
    ["spawnSync", { runner: "node", argv: ["node", ...js(["out", 1, "to-err "], ["out", 2, "piped"])], stdio: ["pipe", { fd: 2 }, "pipe"] }],
  ));
  assert.equal(r.stdout, 'o1 e1 o2 {"status":0,"signal":null,"error":null,"stdout":"","stderr":""}\n{"status":0,"signal":null,"error":null,"stdout":"","stderr":"piped"}\n');
  assert.equal(r.stderr, "to-err ");
  await pod.dispose();
});

test("spawnSync: a child another process kills is the spawnSync's result, its default action's or its handler's", async () => {
  const { pod, workers } = await boot({ pool: 0 });
  try {
    // Its own child kills it (process.kill of its parent) while it hangs: 9, and 15 it has no handler for, its end
    // (status null, the signal), a node child's and a wasm one's; 15 it has a handler for, its exit.
    const killer = (sig) => ["spawnNoWait", ["node", ...js(["killPid", "ppid", sig])]];
    const r = await Promise.race([
      pod.exec("node", js(
        ["spawnSync", { runner: "node", argv: ["node", ...js(killer(9), ["hang"])] }],
        ["spawnSync", { runner: "node", argv: ["node", ...js(killer(15), ["hang"])] }],
        ["spawnSync", { runner: "wasi", argv: ["node", ...js(killer(9), ["hang"])] }],
        ["spawnSync", { runner: "node", argv: ["node", ...js(["signals", [15]], ["wait", 50], killer(15), ["await"], ["exit", 7])] }],
      )),
      new Promise((_, reject) => setTimeout(() => reject(new Error("a spawnSync never returned")), 5000)),
    ]);
    const [a, b, c, d] = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual([a.status, a.signal], [null, "SIGKILL"]);
    assert.deepEqual([b.status, b.signal], [null, "SIGTERM"]);
    assert.deepEqual([c.status, c.signal], [null, "SIGKILL"]);
    assert.deepEqual([d.status, d.signal, JSON.parse(d.stdout)], [7, null, { type: "signal", signal: 15 }]);
    // The parent, four children and their four killers: all terminated.
    await until(() => workers.made.length >= 9 && workers.made.every((w) => w.terminated)).catch((e) => {
      throw new Error(e.message + ": " + JSON.stringify(workers.made.map((w) => [w.terminated, w.url ?? null])));
    });
  } finally {
    await pod.dispose();
  }
});

test("spawnSync: a node child's Worker and process slot go when it exits", async () => {
  const { pod, workers } = await boot({ maxProcesses: 2, pool: 0 });
  try {
    // With maxProcesses 2, the parent and one child at a time: the async child only starts if the spawnSync ones'
    // slots came back.
    const r = await Promise.race([
      pod.exec("node", js(
        ["spawnSync", { runner: "node", argv: ["node", ...js(["out", 1, "a"])] }],
        ["spawnSync", { runner: "node", argv: ["node", ...js(["out", 1, "b"])] }],
        ["spawn", { runner: "node", argv: ["node", ...js(["out", 1, "c"])] }],
      )),
      new Promise((_, reject) => setTimeout(() => reject(new Error("the async child never started: a spawnSync child kept its slot")), 5000)),
    ]);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /c/);
    // Parent, two spawnSync children and the async one: all terminated once they exited.
    await until(() => workers.made.length >= 4 && workers.made.every((w) => w.terminated));
  } finally {
    await pod.dispose();
  }
});

test("runtime fallback: rerun in the guest with stdin replayed, or exit 70", async () => {
  const { pod, be } = await boot();
  const events = [];
  pod.hostExec.on("fallback", (e) => events.push(e));
  const p = pod.spawn("node", js(["fallback", "vm needs real isolation", true]));
  const w = p.stdin.getWriter();
  await w.write(new TextEncoder().encode("replayed"));
  await w.close();
  assert.equal(await new Response(p.stdout).text(), "replayed");
  assert.equal((await p.exit).code, 0);
  assert.equal(be.spawned.at(-1).command, "node");
  assert.deepEqual(events[0].reason, "vm needs real isolation");
  assert.equal(events[0].rerun, true);
  assert.equal(events[0].pid, await p.pid);
  const r = await pod.exec("node", js(["out", 1, "partial"], ["fallback", "http2 server", false]));
  assert.equal(r.code, 70);
  assert.equal(r.stdout, "partial");
  assert.match(r.stderr, /^webpod: http2 server; this program needs regular node/);
  assert.equal(events[1].rerun, false);
  await pod.dispose();
});

test("a Worker that cannot boot: the process runs in the guest; a crash exits 70", async () => {
  const { pod, be } = await boot({ pool: 0 }, { workerData: { failBoot: true } });
  const events = [];
  pod.hostExec.on("fallback", (e) => events.push(e));
  const r = await pod.exec("node", js(["exit", 0]), { stdin: "guest ran it" });
  assert.equal(r.stdout, "guest ran it");
  assert.match(events[0].reason, /boot failed \(mock\)/);
  assert.equal(be.closed.length, 1);
  await pod.dispose();
  const c = await boot();
  const r2 = await c.pod.exec("node", js(["crash", "out of memory"]));
  assert.equal(r2.code, 70);
  assert.match(r2.stderr, /host process failed: out of memory/);
  await c.pod.dispose();
});

test("pooled Workers that never boot: a spawn tries a few, then runs in the guest (no endless refill)", async () => {
  const { pod, workers } = await boot({ pool: 1 }, { workerData: { failBoot: true } });
  const r = await pod.exec("node", js(["exit", 0]), { stdin: "guest ran it" });
  assert.equal(r.stdout, "guest ran it");
  assert.ok(workers.made.length <= 6, String(workers.made.length));
  await pod.dispose();
});

test("node-lib.json: fetched once for the Workers; the default one may fail (each Worker fetches its own), a given one may not", async (t) => {
  const real = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => (asked.push(String(url)), String(url).endsWith("/ok/node-lib.json") ? new Response("{}") : new Response("", { status: 404 }));
  t.after(() => (globalThis.fetch = real));
  const info = async (pod) => {
    const p = pod.spawn("node", js(["info"]), { stdin: "" });
    const [out] = await Promise.all([new Response(p.stdout).text(), p.exit]);
    return { runner: p.runner, ...(out ? JSON.parse(out) : {}) };
  };
  const a = await boot({ workerUrl: "https://x.example/ok/worker.js", pool: 0 });
  assert.equal((await info(a.pod)).sources, true);
  assert.equal((await info(a.pod)).sources, true);
  assert.deepEqual(asked.filter((u) => u.endsWith(".json")), ["https://x.example/ok/node-lib.json"]);
  await a.pod.dispose();
  const b = await boot({ workerUrl: "https://x.example/missing/worker.js", pool: 0 });
  const without = await info(b.pod);
  assert.equal(without.runner, "host");
  assert.equal(without.sources, false);
  await b.pod.dispose();
  const c = await boot({ workerUrl: "https://x.example/ok/worker.js", sources: "https://x.example/missing/node-lib.json", pool: 0 });
  const events = [];
  c.pod.hostExec.on("fallback", (e) => events.push(e));
  // Rerun in the guest (its node is cat here: no output), no Worker made.
  assert.deepEqual(await info(c.pod), { runner: "host" });
  assert.equal(c.workers.made.length, 0);
  assert.equal(events[0].rerun, true);
  assert.match(events[0].reason, /sources https:\/\/x\.example\/missing\/node-lib\.json: HTTP 404/);
  await c.pod.dispose();
});

test("node-lib.json's chunks: next to it, once for the page when a process asks (never another file), then given to the Workers booted or started later, and fetched ahead once a Worker booted", async (t) => {
  const real = globalThis.fetch;
  const asked = [];
  const lib = { a: "core a", b: { chunk: "node-lib-x.json" }, c: { chunk: "node-lib-y.json" } };
  const files = { "node-lib.json": lib, "node-lib-x.json": { b: "chunk b" }, "node-lib-y.json": { c: "chunk c" } };
  globalThis.fetch = async (url, init) => {
    const u = String(url), name = u.slice(u.lastIndexOf("/") + 1);
    asked.push([u, init?.priority]);
    return u.startsWith("https://x.example/lib/") && files[name] ? new Response(JSON.stringify(files[name])) : new Response("", { status: 404 });
  };
  t.after(() => (globalThis.fetch = real));
  const chunks = (u) => asked.filter(([x]) => /node-lib-/.test(x) && x.startsWith(u));
  // (sources elsewhere than the Worker: the chunks are next to node-lib.json)
  const { pod, workers } = await boot({ workerUrl: "https://x.example/hx/worker.js", sources: "https://x.example/lib/node-lib.json", pool: 1, chunksAheadMs: 60_000 });
  const run = async (...actions) => (await pod.exec("node", js(...actions))).stdout.trim().split("\n");
  assert.deepEqual(JSON.parse((await run(["libChunks"]))[0]), { boot: [], start: [], shared: true, lib: "a=core a,b@node-lib-x.json,c@node-lib-y.json" });
  assert.deepEqual(await run(["lib-chunk", "node-lib-x.json"], ["lib-chunk", "node-lib-x.json"], ["lib-chunk", "../hx/worker.js"], ["lib-chunk", "https://evil.example/node-lib-x.json"], ["lib-chunk", "node-lib-z.json"]), [
    JSON.stringify({ size: 32 }) + " b=chunk b",
    JSON.stringify({ size: 32 }) + " b=chunk b",
    JSON.stringify({ error: "../hx/worker.js: not a chunk of node-lib.json" }),
    JSON.stringify({ error: "https://evil.example/node-lib-x.json: not a chunk of node-lib.json" }),
    JSON.stringify({ error: "ENGINE_UNAVAILABLE: host-exec sources https://x.example/lib/node-lib-z.json: HTTP 404" }),
  ]);
  assert.deepEqual(chunks("https://"), [["https://x.example/lib/node-lib-x.json", "high"], ["https://x.example/lib/node-lib-z.json", "high"]]);
  // The Workers after it have it, booted with it or given it at their start (the pool's, booted before), shared.
  for (let i = 0; i < 2; i++) {
    const seen = JSON.parse((await run(["libChunks"]))[0]);
    assert.deepEqual([...seen.boot, ...seen.start], ["node-lib-x.json"]);
    assert.equal(seen.shared, true);
  }
  assert.ok(workers.made.some((w) => w.boot.libChunks?.["node-lib-x.json"] instanceof SharedArrayBuffer));
  assert.equal(chunks("https://").length, 2);
  await pod.dispose();
  // Fetched ahead (low priority) once a Worker booted, those of node-lib.json; with sources: false, none (none known).
  asked.length = 0;
  const ahead = await boot({ workerUrl: "https://x.example/lib/worker.js", pool: 0, chunksAheadMs: 50 });
  await ahead.pod.exec("node", js(["exit", 0]));
  await until(() => chunks("https://").length === 1);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(chunks("https://"), [["https://x.example/lib/node-lib-y.json", "low"]]);
  await ahead.pod.dispose();
});

test("unix sockets: listeners by key, a MessagePort between the two processes, ECONNREFUSED, the other end told when one goes", async () => {
  const { pod } = await boot({ pool: 0 });
  const td = new TextDecoder();
  const lines = (p) => {
    const reader = p.stdout.getReader();
    let buf = "";
    return async () => {
      while (!buf.includes("\n")) buf += td.decode((await reader.read()).value);
      const i = buf.indexOf("\n");
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      return line;
    };
  };
  const listener = pod.spawn("node", js(["unix-listen", "/workspace/s.sock"], ["hang"]), { stdin: "" });
  assert.match(await lines(listener)(), /^\{"req":\d+\}$/);
  const lpid = await listener.pid;
  assert.equal((await pod.exec("node", js(["unix-connect", "/workspace/s.sock"]))).stdout, `got hello from ${lpid}\n`);
  assert.equal((await pod.exec("node", js(["unix-connect", "/workspace/none.sock"]))).stdout, '{"error":"ECONNREFUSED"}\n');
  // A connection held open while its listener's process is killed: its process is told.
  const holder = pod.spawn("node", js(["unix-connect", "/workspace/s.sock", "hold"]), { stdin: "" });
  const next = lines(holder);
  assert.equal(await next(), `got hello from ${lpid}`);
  listener.kill("SIGKILL");
  assert.equal(await next(), "gone");
  assert.equal((await holder.exit).code, 0);
  // Its listener went with it.
  assert.equal((await pod.exec("node", js(["unix-connect", "/workspace/s.sock"]))).stdout, '{"error":"ECONNREFUSED"}\n');
  await pod.dispose();
});

test("unix sockets with the guest (host-unix): a listen binds the path in the guest first, a guest program's connection reaches the process, a connect reaches a guest program's socket", async () => {
  const be = backend();
  const log = [];
  const te = new TextEncoder(), td = new TextDecoder();
  // The agent's end of a connection: what the controller sends it.
  const conn = () => {
    const c = { sent: [], onmessage: null };
    c.write = (d) => c.sent.push(["data", td.decode(d)]);
    c.ack = (n) => c.sent.push(["ack", n]);
    c.end = () => c.sent.push(["end"]);
    c.close = () => c.sent.push(["close"]);
    return c;
  };
  let accept = null;
  const out = [];
  be.hostUnix = {
    listen: async (path, uid, gid, umask, onConnection) => {
      log.push(["listen", path, uid, gid, umask]);
      if (path.endsWith("taken.sock")) return { errno: 98 };
      accept = onConnection;
      return { req: 70 + log.length };
    },
    unlisten: (req) => log.push(["unlisten", req]),
    connect: async (path, uid, gid) => {
      log.push(["connect", path, uid, gid]);
      if (path.endsWith("none.sock")) return { errno: 111 };
      const c = conn();
      out.push(c);
      // The guest program answers at once.
      setTimeout(() => {
        c.onmessage({ type: "data", data: te.encode("from the guest") });
        c.onmessage({ type: "end" });
      }, 5);
      return { conn: c };
    },
  };
  const workers = hostWorkers();
  await be.fs.mkdir("/workspace", { recursive: true });
  const pod = await Pod.boot({ backend: be, hostExec: { node: true, workerUrl: "mock", createWorker: workers.create, preflight: ok, pool: 0, uid: 1000, gid: 100 } });
  const listener = pod.spawn("node", js(["unix-listen", "/workspace/s.sock", 0o27], ["unix-listen", "/workspace/taken.sock"], ["hang"]), { stdin: "" });
  const reader = listener.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let text = "";
  while (text.split("\n").length < 3) text += (await reader.read()).value;
  // Bound in the guest before the listen returned; a path the guest has taken still listens on the host.
  assert.deepEqual(log.slice(0, 2), [["listen", "/workspace/s.sock", 1000, 100, 0o27], ["listen", "/workspace/taken.sock", 1000, 100, 0o22]]);
  assert.match(text, /^\{"req":\d+\}\n\{"req":\d+\}\n$/);
  const lpid = await listener.pid;
  // A guest program connects: the process answers it (the mock: "hello from <pid>", then its end).
  const g = conn();
  accept(g);
  await until(() => g.sent.some((e) => e[0] === "end"));
  assert.deepEqual(g.sent, [["data", `hello from ${lpid}`], ["end"]]);
  g.onmessage({ type: "ack", bytes: 5 });
  // A host process's connect to a path no host process listens on: the guest program's socket, as the process.
  const r = await pod.exec("node", js(["unix-connect", "/workspace/app.sock"]));
  assert.equal(r.stdout, "got from the guest\n");
  assert.deepEqual(log[2], ["connect", "/workspace/app.sock", 1000, 100]);
  // The process's FIN and close went to the guest's end.
  await until(() => out[0].sent.some((e) => e[0] === "close"));
  assert.deepEqual(out[0].sent, [["end"], ["close"]]);
  // Nobody listens in the guest either: its errno, without host-exec's note.
  assert.equal((await pod.exec("node", js(["unix-connect", "/workspace/none.sock"]))).stdout, '{"error":"ECONNREFUSED","errno":-111,"guest":true}\n');
  // A host process's listener still takes host connections.
  assert.equal((await pod.exec("node", js(["unix-connect", "/workspace/s.sock"]))).stdout, `got hello from ${lpid}\n`);
  // The listener's process is gone: its bind in the guest is released, its guest connection closes.
  listener.kill("SIGKILL");
  await listener.exit;
  await until(() => log.some((e) => e[0] === "unlisten") && g.sent.some((e) => e[0] === "close"));
  assert.deepEqual(log.filter((e) => e[0] === "unlisten"), [["unlisten", 71]]);
  await pod.dispose();
});

test("UDP between host processes: ports, EADDRINUSE, a datagram to the socket bound there, none after its process", async () => {
  const { pod } = await boot();
  const lines = (p) => {
    const reader = p.stdout.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    return async () => {
      for (;;) {
        const i = buf.indexOf("\n");
        if (i >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); return l; }
        const { value, done } = await reader.read();
        if (done) return buf;
        buf += value;
      }
    };
  };
  const server = pod.spawn("node", js(["udp-bind", 4, "127.0.0.1", 0], ["udp-recv"], ["udp-recv"], ["hang"]), { stdin: "" });
  const next = lines(server);
  const bound = JSON.parse(await next());
  assert.ok(bound.port >= 32768 && bound.port <= 60999, JSON.stringify(bound));
  // The same port again: EADDRINUSE; an address host processes do not have: EADDRNOTAVAIL.
  assert.equal((await pod.exec("node", js(["udp-bind", 4, "0.0.0.0", bound.port]))).stdout, '{"error":-98}\n');
  assert.equal((await pod.exec("node", js(["udp-bind", 4, "192.0.2.1", 0]))).stdout, '{"error":-99}\n');
  // Another process's socket sends to it: the datagram, from its port on the loopback.
  const r = await pod.exec("node", js(["udp-bind", 4, "0.0.0.0", 0], ["udp-send", bound.sid + 1, "127.0.0.1", bound.port, "hi"]));
  const client = JSON.parse(r.stdout);
  assert.deepEqual(JSON.parse(await next()), { sid: bound.sid, data: "hi", from: { address: "127.0.0.1", family: 4, port: client.port } });
  // Another process's sid (the server's own): its send is dropped, its close does nothing; a datagram for another
  // address is not handed to a socket bound to the wildcard (any), whatever a Worker sends.
  const wild = pod.spawn("node", js(["udp-bind", 4, "0.0.0.0", 0], ["udp-recv"], ["hang"]), { stdin: "" });
  const nextWild = lines(wild);
  const any = JSON.parse(await nextWild());
  const sender = JSON.parse((await pod.exec("node", js(["udp-bind", 4, "0.0.0.0", 0], ["udp-send", bound.sid, "127.0.0.1", bound.port, "spoofed"], ["udp-close", bound.sid], ["udp-send", any.sid + 1, "10.0.0.1", any.port, "outside"]))).stdout);
  assert.equal(sender.sid, any.sid + 1);
  await pod.exec("node", js(["udp-bind", 4, "0.0.0.0", 0], ["udp-send", any.sid + 2, "127.0.0.1", bound.port, "after"], ["udp-send", any.sid + 2, "127.0.0.1", any.port, "inside"]));
  assert.equal(JSON.parse(await next()).data, "after");
  assert.equal(JSON.parse(await nextWild()).data, "inside");
  wild.kill("SIGKILL");
  // Its process killed: its port is free again.
  server.kill("SIGKILL");
  await server.exit;
  const again = JSON.parse((await pod.exec("node", js(["udp-bind", 4, "127.0.0.1", bound.port]))).stdout);
  assert.equal(again.port, bound.port);
  await pod.dispose();
});

test("npm's tree: tree.bin next to the Worker by default, if there is one, from its gzip copy if it has one; a given one", async (t) => {
  const real = globalThis.fetch;
  const asked = [];
  const bin = new Uint8Array([1, 2, 3]);
  const { gzipSync } = await import("node:zlib");
  // /ok/: the tree, no gzip copy; /gz/: the tree's gzip copy too
  globalThis.fetch = async (url) => {
    const u = String(url);
    asked.push(u);
    if (u.endsWith(".gz")) return u.includes("/gz/") ? new Response(gzipSync(bin)) : new Response("", { status: 404 });
    return u.includes("/ok/") || u.includes("/gz/") ? new Response(bin) : new Response("", { status: 404 });
  };
  t.after(() => (globalThis.fetch = real));
  const info = async (pod) => JSON.parse((await pod.exec("node", js(["info"]))).stdout);
  const a = await boot({ workerUrl: "https://x.example/ok/worker.js", sources: false, pool: 0 });
  assert.equal((await info(a.pod)).tree, true);
  assert.deepEqual(asked, ["https://x.example/ok/tree.bin.gz", "https://x.example/ok/tree.bin"]);
  await a.pod.dispose();
  asked.length = 0;
  const g = await boot({ workerUrl: "https://x.example/gz/worker.js", sources: false, pool: 0 });
  assert.equal((await info(g.pod)).tree, true);
  assert.deepEqual(asked, ["https://x.example/gz/tree.bin.gz"]);
  await g.pod.dispose();
  // None there: node still runs on the host, without a tree, and the log says so.
  const logs = [];
  const b = await boot({ workerUrl: "https://x.example/missing/worker.js", sources: false, pool: 0, onLog: (level, text) => logs.push([level, text]) });
  const without = await info(b.pod);
  assert.equal(without.tree, false);
  assert.ok(logs.some(([level, text]) => level === "warn" && /no npm tree .*missing\/tree\.bin: HTTP 404/.test(text)), JSON.stringify(logs));
  await b.pod.dispose();
  // A given one is fetched instead.
  asked.length = 0;
  const c = await boot({ workerUrl: "https://x.example/missing/worker.js", tree: "https://cdn.example/ok/npm-tree.bin", sources: false, pool: 0 });
  assert.equal((await info(c.pod)).tree, true);
  assert.deepEqual(asked, ["https://cdn.example/ok/npm-tree.bin.gz", "https://cdn.example/ok/npm-tree.bin"]);
  await c.pod.dispose();
});

test("trees: hostExec.tree's several, then addTree's: one SharedArrayBuffer each, at the boot of a Worker booted later, at the start of one booted before", async (t) => {
  const real = globalThis.fetch;
  t.after(() => (globalThis.fetch = real));
  const { createServer } = await import("node:http");
  // A tree server: /len (Content-Length: read as it comes), /chunked (no length), /missing (404).
  // (inFlight: the requests answered at once, each after 50 ms)
  const inFlight = { now: 0, max: 0 };
  const server = createServer((req, res) => {
    if (req.url === "/missing") return res.writeHead(404).end();
    inFlight.max = Math.max(inFlight.max, ++inFlight.now);
    setTimeout(() => {
      inFlight.now--;
      const body = Buffer.from([req.url === "/len" ? 7 : 8, 1, 2, 3]);
      if (req.url === "/len") res.writeHead(200, { "content-length": body.length }).end(body);
      else { res.writeHead(200); res.write(body.subarray(0, 2)); res.end(body.subarray(2)); }
    }, 50);
  }).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const ab = (first) => new Uint8Array([first, 0, 0]).buffer;
  const { pod, workers } = await boot({ tree: [ab(1), ab(2)], pool: 1 });
  const info = async () => JSON.parse((await pod.exec("node", js(["info"]))).stdout);
  const first = await info();
  assert.deepEqual(first.trees, [[true, 1], [true, 2]]);
  assert.equal(first.bootTrees, 1);
  // The pool's Worker booted before the addTree: the new tree at its start; the Worker booted after: at its boot.
  await until(() => workers.made.length >= 2 && workers.made.at(-1).boot);
  await pod.hostExec.addTree(ab(3), { roots: ["/opt/server/"] });
  const second = await info();
  assert.deepEqual(second.trees, [[true, 1], [true, 2], [true, 3]]);
  assert.equal(second.startTrees, 1);
  const third = await info();
  assert.deepEqual(third.trees, [[true, 1], [true, 2], [true, 3]]);
  assert.equal(third.bootTrees, 2);
  assert.equal(third.startTrees, 0);
  // The SharedArrayBuffers are shared: one copy of each ArrayBuffer for every Worker.
  const bufs = workers.made.filter((w) => w.boot?.tree).map((w) => w.boot.tree);
  assert.ok(bufs.length >= 2 && bufs.every((b) => b === bufs[0]));
  // A URL: fetched into a SharedArrayBuffer of its Content-Length as it comes, or whole without one; a failed one rejects with it.
  await pod.hostExec.addTree(base + "/len");
  await pod.hostExec.addTree(base + "/chunked");
  assert.deepEqual((await info()).trees.slice(3), [[true, 7], [true, 8]]);
  await assert.rejects(pod.hostExec.addTree(base + "/missing"), (e) => e instanceof WebPodError && e.message.includes(base + "/missing") && /HTTP 404/.test(e.message));
  // Several (a tree in parts): fetched at once, added in order once all are in; one that fails adds none.
  inFlight.max = 0;
  await pod.hostExec.addTree([base + "/len", ab(5), base + "/chunked"]);
  assert.deepEqual((await info()).trees.slice(5), [[true, 7], [true, 5], [true, 8]]);
  assert.equal(inFlight.max, 2);
  await assert.rejects(pod.hostExec.addTree([ab(6), base + "/missing"]), (e) => /HTTP 404/.test(e.message));
  assert.equal((await info()).trees.length, 8);
  await assert.rejects(pod.hostExec.addTree([]), (e) => e instanceof WebPodError && e.code === "EINVAL");
  await assert.rejects(pod.hostExec.addTree(ab(9), { roots: ["relative"] }), (e) => e instanceof WebPodError && e.code === "EINVAL");
  await pod.dispose();
  await assert.rejects(pod.hostExec.addTree(ab(9)), (e) => e instanceof WebPodError && e.code === "DISPOSED");
});

test("trees in the guest (hostTrees): every tree but npm's, at its roots, once the guest is up; addTree's before it resolves", async () => {
  const te = new TextEncoder();
  // host-exec's tree format: [u32 path length][path][u32 mode][u32 data length][data].
  const tree = (paths) => {
    const parts = paths.map((p) => te.encode(p));
    const buf = new ArrayBuffer(parts.reduce((n, p) => n + 13 + p.length, 0)), dv = new DataView(buf), u8 = new Uint8Array(buf);
    let o = 0;
    for (const p of parts) {
      dv.setUint32(o, p.length, true);
      u8.set(p, o + 4);
      dv.setUint32(o + 4 + p.length, 0o100644, true);
      dv.setUint32(o + 8 + p.length, 1, true);
      u8[o + 12 + p.length] = 120;
      o += 13 + p.length;
    }
    return buf;
  };
  const added = [];
  const logs = [];
  const be = backend();
  be.hostTrees = {
    add: async (buf, roots) => {
      added.push([buf, roots]);
      if (roots.includes("/broken")) throw new Error("mount failed");
      return { kept: roots.filter((r) => r === "/srv") };
    },
  };
  const workers = hostWorkers();
  await be.fs.mkdir("/workspace", { recursive: true });
  const npm = tree(["/usr/local/lib/node_modules/npm/package.json"]);
  const app = tree(["/opt/srv/out/a.js", "/opt/srv/package.json", "/opt/srv/node_modules/x/index.js"]);
  const pod = await Pod.boot({ backend: be, hostExec: { node: true, workerUrl: "mock", createWorker: workers.create, preflight: ok, pool: 0, tree: [npm, app], onLog: (l, t) => logs.push(l + " " + t) } });
  await until(() => added.length === 1);
  // (the app's tree, as host processes have it: a SharedArrayBuffer; its roots its files' directories, outermost)
  assert.ok(added[0][0] instanceof SharedArrayBuffer);
  assert.deepEqual(added[0][1], ["/opt/srv"]);
  await pod.hostExec.addTree(tree(["/srv/x"]), { roots: ["/srv/"] });
  assert.deepEqual(added.map(([, r]) => r), [["/opt/srv"], ["/srv"]]);
  assert.ok(logs.some((l) => l === "info host-exec: the guest has files of its own at /srv: a tree's files there are the host processes' only"), logs.join("\n"));
  // One that fails: logged, addTree still resolves (host processes have it).
  await pod.hostExec.addTree(tree(["/broken/y"]), { roots: ["/broken"] });
  assert.ok(logs.some((l) => /^warn host-exec: a tree is not in the guest \(mount failed\)/.test(l)), logs.join("\n"));
  assert.equal(added.length, 3);
  await pod.dispose();
});

test("a deferred tree (addTree): its entries at once, its parts as they load (background or on demand), the guest's once all are in", async () => {
  const te = new TextEncoder();
  // A tree of these files (host-exec's format), cut into parts before the entries at cuts; load records each part asked for.
  const deferred = (files, cuts, load) => {
    const entries = [], bytes = [];
    let o = 0;
    for (const [path, data] of files) {
      const p = te.encode(path), d = te.encode(data), h = new Uint8Array(12 + p.length), dv = new DataView(h.buffer);
      dv.setUint32(0, p.length, true);
      h.set(p, 4);
      dv.setUint32(4 + p.length, 0o100644, true);
      dv.setUint32(8 + p.length, d.length, true);
      entries.push([path, 0o100644, o + h.length, d.length]);
      bytes.push(h, d);
      o += h.length + d.length;
    }
    const full = new Uint8Array(o);
    let k = 0;
    for (const b of bytes) (full.set(b, k), (k += b.length));
    const starts = [0, ...cuts.map((i) => entries[i][2] - 12 - te.encode(entries[i][0]).length), o];
    const parts = starts.slice(0, -1).map((s, i) => ({ offset: s, size: starts[i + 1] - s }));
    return { tree: { size: o, entries, parts, load: (i) => load(i, full.slice(parts[i].offset, parts[i].offset + parts[i].size)) }, full, parts };
  };
  const files = [["/srv/a.js", "AAAA"], ["/srv/b.js", "BBBB"], ["/srv/c.js", "CCCC"]];
  const added = [];
  const logs = [];
  const be = backend();
  be.hostTrees = { add: async (buf, roots) => (added.push([buf, roots]), { kept: [] }) };
  const workers = hostWorkers();
  await be.fs.mkdir("/workspace", { recursive: true });
  const pod = await Pod.boot({ backend: be, hostExec: { node: true, workerUrl: "mock", createWorker: workers.create, preflight: ok, pool: 0, onLog: (l, t) => logs.push(l + " " + t) } });
  const read = async (part) => JSON.parse((await pod.exec("node", js(["treeRead", part]))).stdout);
  // "demand": only the parts a process waits for.
  const asked = [];
  const d1 = deferred(files, [1, 2], async (i, b) => (asked.push(i), b));
  await pod.hostExec.addTree(d1.tree, { roots: ["/srv"], fill: "demand" });
  const info = JSON.parse((await pod.exec("node", js(["info"]))).stdout);
  // (its entries' headers there from the start: the first path's length)
  assert.deepEqual(info.trees.at(-1), ["deferred", 1, "/srv/a.js".length]);
  assert.deepEqual(asked, []);
  assert.deepEqual(await read(1), { state: 1, bytes: [...d1.full.subarray(d1.parts[1].offset, d1.parts[1].offset + 4)] });
  assert.deepEqual(asked, [1]);
  assert.deepEqual(await read(1), { state: 1, bytes: [...d1.full.subarray(d1.parts[1].offset, d1.parts[1].offset + 4)] });
  assert.deepEqual(asked, [1]);
  // (not the guest's while parts are not in)
  assert.equal(added.length, 0);
  await read(0);
  await read(2);
  await until(() => added.length === 1);
  assert.deepEqual(added[0][1], ["/srv"]);
  assert.deepEqual(new Uint8Array(added[0][0]), d1.full);
  // "background" (the default): every part once it is added, one a process waits for first; a load that fails: tried
  // again a second later (logged), its files' reads waiting for it.
  const gates = [];
  const order = [];
  let failed = false;
  const d2 = deferred(files, [1, 2], (i, b) => (order.push(i), new Promise((r, j) => gates.push([i, () => (i === 2 && !failed ? ((failed = true), j(new Error("HTTP 500"))) : r(b))]))));
  await pod.hostExec.addTree(d2.tree, { roots: ["/srv"] });
  await until(() => order.length === 2);
  assert.deepEqual(order, [0, 1]);
  const waiting = read(2);
  await until(() => order.length === 3);
  assert.deepEqual(order, [0, 1, 2]);
  for (const [, go] of gates.splice(0)) go();
  assert.deepEqual((await read(0)).state, 1);
  await until(() => logs.some((l) => /^info host-exec: a deferred tree's part 2 could not be loaded \(HTTP 500\): tried again in 1 s$/.test(l)));
  assert.equal(added.length, 1);
  await until(() => order.length === 4);
  assert.deepEqual(order, [0, 1, 2, 2]);
  gates.splice(0)[0][1]();
  assert.deepEqual(await waiting, { state: 1, bytes: [...d2.full.subarray(d2.parts[2].offset, d2.parts[2].offset + 4)] });
  await until(() => added.length === 2);
  assert.ok(!logs.some((l) => /^warn host-exec: a deferred tree's part 2/.test(l)), logs.join("\n"));
  // A part whose loads all fail (tried again after 1, 2 and 4 s): EIO for its files' reads (state 2), logged, and the
  // tree not the guest's; a read of it a second later loads it again.
  const tries = [];
  const d4 = deferred(files, [1, 2], async (i, b) => (i === 1 ? (tries.push(i), Promise.reject(new Error("HTTP 404"))) : b));
  await pod.hostExec.addTree(d4.tree, { roots: ["/srv"], fill: "demand" });
  assert.deepEqual(await read(1), { state: 2, bytes: [...d4.full.subarray(d4.parts[1].offset, d4.parts[1].offset + 4)] });
  assert.equal(tries.length, 4);
  assert.deepEqual(logs.filter((l) => /^info host-exec: a deferred tree's part 1 could not be loaded \(HTTP 404\)/.test(l)).map((l) => l.split(" ").at(-2)), ["1", "2", "4"]);
  assert.ok(logs.some((l) => /^warn host-exec: a deferred tree's part 1 could not be loaded \(HTTP 404\)/.test(l)), logs.join("\n"));
  // (at once: still failed, not loaded again)
  assert.deepEqual((await read(1)).state, 2);
  assert.equal(tries.length, 4);
  await new Promise((r) => setTimeout(r, 1000));
  const again = read(1).catch((e) => e);
  await until(() => tries.length === 5);
  assert.equal(added.length, 2);
  // A part whose bytes are not the tree's where its entries' headers are: failed, its buffer as it was.
  const d3 = deferred(files, [1, 2], async (i, b) => (i === 1 && (b[0] ^= 1), b));
  await pod.hostExec.addTree(d3.tree, { roots: ["/srv"], fill: "demand" });
  assert.deepEqual(await read(1), { state: 2, bytes: [...d3.full.subarray(d3.parts[1].offset, d3.parts[1].offset + 4)] });
  assert.ok(logs.some((l) => /^warn host-exec: a deferred tree's part 1 could not be loaded \(its bytes at \d+ are not the tree's entries'/.test(l)), logs.join("\n"));
  // Not a tree: EINVAL.
  const bad = (change) => assert.rejects(pod.hostExec.addTree({ ...d1.tree, ...change }), (e) => e instanceof WebPodError && e.code === "EINVAL");
  await bad({ parts: [{ offset: 0, size: 3 }] });
  await bad({ parts: [] });
  await bad({ entries: d1.tree.entries.slice(1) });
  await bad({ entries: [["relative", 0o100644, 20, 0]] });
  await assert.rejects(pod.hostExec.addTree(d1.tree, { fill: "eager" }), (e) => e instanceof WebPodError && e.code === "EINVAL");
  await pod.dispose();
});

test("a session the FS Worker reports failed ends its process (exit 70) and nothing else", async () => {
  const { pod, be, workers } = await boot({ pool: 1 });
  await until(() => be.list.length === 1 && typeof be.list[0].onerror === "function");
  // The pooled Worker's session fails while it waits: it is not handed out.
  be.list[0].onerror("pump: EIO");
  await until(() => workers.made[0].terminated === true);
  const p = pod.spawn("node", js(["out", 1, "up"], ["hang"]));
  const reader = p.stdout.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), "up");
  // The running process's session: the one whose Worker is not terminated and was not refilled after it.
  const mine = be.list.find((s, i) => i > 0 && workers.made[i] && !workers.made[i].terminated);
  mine.onerror("pump: EIO");
  const [err, st] = await Promise.all([new Response(p.stderr).text(), p.exit]);
  assert.equal(st.code, 70);
  assert.match(err, /file system session failed: pump: EIO/);
  assert.equal((await pod.exec("node", js(["out", 1, "still fine"]))).stdout, "still fine");
  await pod.dispose();
});

test("DeviceWorker: an error naming a client with nothing of it waiting ends that session, not the Worker", async () => {
  let fake;
  const seen = [];
  const dw = new DeviceWorker("fake", {
    createWorker: () => (fake = { onmessage: null, onerror: null, terminate() {}, postMessage(m) { if (m.type === "ping") queueMicrotask(() => fake.onmessage({ data: { type: "pong" } })); } }),
    onClientError: (client, message) => seen.push([client, message]),
    onLog: () => {},
  });
  fake.onmessage({ data: { type: "error", client: "h3", message: "h3: pump failed" } });
  assert.deepEqual(seen, [["h3", "h3: pump failed"]]);
  assert.equal((await dw.request({ type: "ping" }, (m) => m.type === "pong")).type, "pong");
});

test("dispose ends host processes", async () => {
  const { pod, workers } = await boot();
  const p = pod.spawn("node", js(["hang"]));
  await until(() => workers.made.length >= 1);
  await pod.dispose();
  assert.deepEqual(await p.exit, { code: null, signal: "SIGKILL" });
  assert.ok(workers.made.every((w) => w.terminated));
});

test("pipe: wraps around a small ring, EOF after close", async () => {
  const sab = createPipe(8);
  const w = new PipeWriter(sab);
  const r = new PipeReader(sab);
  const got = [];
  const writing = w.write(new Uint8Array(100).map((_, i) => i)).then(() => w.close());
  const buf = new Uint8Array(5);
  for (;;) {
    const n = r.read(buf, false);
    if (n === 0) break;
    if (n < 0) await new Promise((res) => setTimeout(res, 1));
    else got.push(...buf.subarray(0, n));
  }
  await writing;
  assert.deepEqual(got, [...Array(100).keys()]);
  assert.throws(() => createPipe(100), RangeError);
});

/**
 * A host process of mock-host-node's actions: `granted`, its first line of stdout (a reserve's answer), and `done`, that
 * line once it has exited, with when (at()).
 */
function started(pod, args, at) {
  const p = pod.spawn("node", js(...args)), reader = p.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  const granted = (async () => {
    for (let i; (i = buf.indexOf("\n")) < 0; ) {
      const { value, done } = await reader.read();
      if (done) throw new Error("no line of " + JSON.stringify(args) + ": " + JSON.stringify(buf));
      buf += value;
    }
    return JSON.parse(buf.slice(0, buf.indexOf("\n")));
  })();
  const done = granted.then(async (line) => {
    while (!(await reader.read()).done);
    await p.exit;
    return { ...line, done: at() };
  });
  return { granted, done };
}

test("memory: processes that declare theirs share memoryBudgetMB, first come first served; alone, one gets what it asks; a wait past memoryWaitMs fails", async () => {
  const logs = [];
  const { pod } = await boot({ memoryBudgetMB: 300, memoryReserveMB: 0, memoryWaitMs: 400, onLog: (_l, t) => logs.push(t) });
  try {
    const t0 = Date.now(), at = () => Date.now() - t0;
    const run = (args) => started(pod, args, at).done;
    // a (200) holds for 250 ms; b (200) waits for it; c (50) fits next to a, but comes after b: it waits too.
    const a = started(pod, [["reserve", 200, "a"], ["sleep", 250]], at);
    await a.granted;
    const b = run([["reserve", 200, "b"]]);
    await new Promise((r) => setTimeout(r, 100));
    const c = run([["reserve", 50, "c"]]);
    const [ra, rb, rc] = await Promise.all([a.done, b, c]);
    assert.deepEqual([ra.granted, rb.granted, rc.granted, ra.memory], [true, true, true, true]);
    assert.ok(rb.done >= ra.done - 30 && rc.done >= ra.done - 30, JSON.stringify([ra, rb, rc]));
    // alone above the budget: granted, with a warning
    const big = await run([["reserve", 900, "big"]]);
    assert.deepEqual([big.granted, big.over], [true, true]);
    assert.ok(logs.some((l) => /big takes 900 MB, more than hostExec.memoryBudgetMB \(300\)/.test(l)), logs.join("\n"));
    // held past memoryWaitMs: the waiter's error says why
    const hold = started(pod, [["reserve", 250, "hold"], ["sleep", 900]], at);
    await hold.granted;
    const late = await run([["reserve", 100, "late"]]);
    assert.match(late.error, /^late needs 100 MB of host memory, and host processes' 300 MB \(hostExec.memoryBudgetMB\) were taken for 0 s: 250 MB by 1 other process$/);
    assert.equal((await hold.done).granted, true);
    // a reserve after one that ended is free again
    assert.equal((await run([["reserve", 300, "after"]])).granted, true);
  } finally {
    await pod.dispose();
  }
});

test("memory: one that declares at most 64 MB starts in memoryReserveMB when the budget has no room (a client next to its server, which holds it alone); more wait", async () => {
  const { pod } = await boot({ memoryBudgetMB: 300, memoryReserveMB: 100, memoryWaitMs: 3000 });
  const short = await boot({ memoryBudgetMB: 300, memoryReserveMB: 100, memoryWaitMs: 150 });
  try {
    const t0 = Date.now(), at = () => Date.now() - t0;
    // the server, more than the budget: alone
    const server = started(pod, [["reserve", 400, "server"], ["sleep", 900]], at);
    assert.deepEqual(await server.granted, { t: "server", memory: true, granted: true, over: true });
    // two clients in the reserve at once (48 + 48 of 100); a third waits for one of them to end, and 65 MB, no small
    // one, for the server
    const c1 = started(pod, [["reserve", 48, "c1"], ["sleep", 300]], at), c2 = started(pod, [["reserve", 48, "c2"], ["sleep", 300]], at);
    assert.deepEqual((await Promise.all([c1.granted, c2.granted])).map((g) => [g.granted, g.over]), [[true, undefined], [true, undefined]]);
    const both = at();
    const c3 = started(pod, [["reserve", 48, "c3"]], at), mid = started(pod, [["reserve", 65, "mid"]], at);
    const [d1, d2, d3, dm, ds] = await Promise.all([c1.done, c2.done, c3.done, mid.done, server.done]);
    const times = JSON.stringify({ both, d1, d2, d3, dm, ds });
    assert.ok(both < ds.done - 300, times);
    assert.ok(d3.granted && d3.done >= Math.min(d1.done, d2.done) - 30 && d3.done < ds.done, times);
    assert.ok(dm.granted && dm.done >= ds.done - 30, times);
    // the reserve taken past memoryWaitMs: the error says so too
    const s2 = started(short.pod, [["reserve", 400, "server"], ["sleep", 600]], at);
    await s2.granted;
    const h1 = started(short.pod, [["reserve", 60, "h1"], ["sleep", 600]], at);
    await h1.granted;
    const late = await started(short.pod, [["reserve", 48, "late"]], at).done;
    assert.match(late.error, /^late needs 48 MB of host memory, and host processes' 300 MB \(hostExec.memoryBudgetMB\) were taken for 0 s: 400 MB by 1 other process, and the 100 MB kept for small ones \(hostExec.memoryReserveMB\): 60 MB by 1$/);
    await Promise.all([s2.done, h1.done]);
  } finally {
    await pod.dispose();
    await short.pod.dispose();
  }
});

test("pipe: the bytes written right before the close are read before EOF", async () => {
  const sab = createPipe(8);
  const w = new PipeWriter(sab);
  const r = new PipeReader(sab);
  // The writer's last write and its close come between the reader's look at the data (none) and its look at the close.
  const closed = r.closed.bind(r);
  let raced = false;
  r.closed = () => {
    if (!raced) {
      raced = true;
      void w.write(new Uint8Array([98]));
      w.close();
    }
    return closed();
  };
  const buf = new Uint8Array(4);
  assert.equal(r.read(buf, false), 1);
  assert.equal(buf[0], 98);
  assert.equal(r.read(buf, false), 0);
  assert.ok(raced);
});

test("pool: a take that finds no booted Worker keeps poolBurst for a while, then the pool shrinks back and the others end", async () => {
  const workers = hostWorkers({ bootMs: 150 });
  const { pod } = await boot({ createWorker: workers.create, pool: 1, poolBurst: 3, poolBurstMs: 800 });
  const live = () => workers.made.filter((w) => !w.terminated).length;
  await new Promise((r) => setTimeout(r, 400));
  const idle0 = live();
  // back to back: the second finds the refill still booting (a miss): the pool grows to 3
  await pod.exec("node", js(["exit", 0]));
  const t0 = Date.now();
  await pod.exec("node", js(["exit", 0]));
  const missMs = Date.now() - t0;
  await new Promise((r) => setTimeout(r, 400));
  const burst = live();
  // within the burst, three back to back find booted Workers
  const t1 = Date.now();
  for (let i = 0; i < 3; i++) await pod.exec("node", js(["exit", 0]));
  const hitsMs = Date.now() - t1;
  await new Promise((r) => setTimeout(r, 1200));
  const after = live();
  await pod.dispose();
  assert.deepEqual([idle0, burst, after, live()], [1, 3, 1, 0]);
  assert.ok(missMs >= 100 && hitsMs < missMs * 2, JSON.stringify({ missMs, hitsMs }));
});

test("pool: poolBurst 0, or pool 0, keeps the pool as it is", async () => {
  for (const o of [{ pool: 1, poolBurst: 0 }, { pool: 0 }]) {
    const workers = hostWorkers({ bootMs: 150 });
    const { pod } = await boot({ createWorker: workers.create, ...o, poolBurstMs: 600 });
    for (let i = 0; i < 3; i++) await pod.exec("node", js(["exit", 0]));
    await new Promise((r) => setTimeout(r, 300));
    const idle = workers.made.filter((w) => !w.terminated).length;
    await pod.dispose();
    assert.equal(idle, o.pool, JSON.stringify(o));
  }
});

test("wasiPool: once a wasm program ran, booted wasi Workers are kept for the next ones (2 by default); none with pool: 0 or wasiPool: 0", async () => {
  const run = async (hostExec) => {
    const be = backend();
    await be.fs.mkdir("/workspace", { recursive: true });
    const workers = hostWorkers(), urls = [];
    const pod = await Pod.boot({ backend: be, hostExec: { node: true, workerUrl: "https://hx.test/host-exec/worker.js", createWorker: (u) => (urls.push(u), workers.create()), preflight: ok, ...hostExec } });
    const wasi = () => urls.filter((u) => u.endsWith("/wasi-worker.js")).length;
    const child = js(["spawn", { runner: "wasi", wasm: "/workspace/t.wasm", argv: ["node", ...js(["exit", 4])] }]);
    await pod.exec("node", js(["exit", 0]));
    const before = wasi();
    const counts = [];
    for (let i = 0; i < 3; i++) {
      assert.match((await pod.exec("node", child)).stdout, /"code":4/);
      await new Promise((r) => setTimeout(r, 50));
      counts.push(wasi());
    }
    await pod.dispose();
    const all = workers.made.filter((_, i) => urls[i].endsWith("/wasi-worker.js"));
    await until(() => all.every((w) => w.terminated));
    return { before, counts };
  };
  // A program each, plus 2 ahead (by default; wasiPool: 1, one) from the first on.
  assert.deepEqual(await run({}), { before: 0, counts: [3, 4, 5] });
  assert.deepEqual(await run({ wasiPool: 1 }), { before: 0, counts: [2, 3, 4] });
  assert.deepEqual(await run({ pool: 0 }), { before: 0, counts: [1, 2, 3] });
  assert.deepEqual(await run({ wasiPool: 0 }), { before: 0, counts: [1, 2, 3] });
});

// ---- pod.spawn of a wpm tool: its launcher's program on host-exec's WASI runner ----
const RG_DIR = "/root/.webpod/pkgs/@webpodjs/tool-ripgrep@15.1.0-wp.1";
/** The first n lines of p's stdout; rest(): the lines after them, until it ends. */
async function outputLines(p, n) {
  const reader = p.stdout.getReader(), td = new TextDecoder();
  let text = "";
  while (text.split("\n").length <= n) {
    const { value, done } = await reader.read();
    if (done) break;
    text += td.decode(value);
  }
  const all = text.split("\n");
  return {
    got: all.slice(0, n),
    async rest() {
      let more = all.slice(n).join("\n");
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        more += td.decode(value);
      }
      return more.split("\n").filter(Boolean);
    },
  };
}

const launcher = (rel, command) => "#!/usr/bin/env node\n// webpod:tool " + rel + " " + command + "\nrequire(\"/usr/local/lib/node_modules/@webpodjs/wpm/lib/run.cjs\")(__filename, " + JSON.stringify(command) + ");\n";
async function toolPod({ manifest = {}, guestFiles = [], hostExec = {} } = {}) {
  const be = backend();
  const share = (prefix, id) => ({ prefix, open: async (client) => ({ client: `${client}@${id}`, memory: new SharedArrayBuffer(64), req: 0, rep: 0, close: () => {} }) });
  be.hostSessions.shares = [share("/root", "webpod-home"), share("/tmp", "webpod-tmp")];
  const fs = be.fs;
  for (const d of ["/workspace", "/root/.webpod/bin", RG_DIR, "/usr/bin"]) await fs.mkdir(d, { recursive: true });
  await fs.writeFile("/root/.webpod/bin/rg", launcher("../pkgs/@webpodjs/tool-ripgrep@15.1.0-wp.1", "rg"), { mode: 0o755 });
  await fs.writeFile("/root/.webpod/bin/notes.txt", "not a launcher");
  const rg = { wasm: "rg.wasm", cwd: "argv", env: { MOCK_ACTIONS: JSON.stringify([["wasiInfo"], ["start"]]) }, ...manifest };
  await fs.writeFile(RG_DIR + "/package.json", JSON.stringify({ name: "@webpodjs/tool-ripgrep", version: "15.1.0-wp.1", webpod: { abi: "wasip1", commands: { rg } } }));
  await fs.writeFile("/workspace/a.txt", "x");
  for (const f of guestFiles) await fs.writeFile(f, "#!/bin/sh\n", { mode: 0o755 });
  const workers = hostWorkers(), urls = [];
  const pod = await Pod.boot({ backend: be, hostExec: { node: true, workerUrl: "https://hx.test/host-exec/worker.js", createWorker: (u) => (urls.push(u), workers.create()), preflight: ok, pool: 0, ...hostExec } });
  await pod.hostExec._indexTools();
  return { pod, be, workers, urls };
}

test("pod.spawn of a wpm tool's command: its program on the WASI runner, as its launcher's plan says (argv, cwd, env, module)", async () => {
  const { pod, urls } = await toolPod();
  const p = pod.spawn("rg", ["-n", "x", "a.txt", "missing.txt"], { cwd: "/workspace" });
  assert.equal(p.runner, "host");
  const out = [];
  for await (const c of p.stdout) out.push(new TextDecoder().decode(c));
  const [info, start] = out.join("").trim().split("\n").map((l) => JSON.parse(l));
  // (no node lib; sockets where the backend has a net Worker's, as a wasm child's)
  assert.deepEqual(info, { wasm: RG_DIR + "/rg.wasm", wasi: null, sources: false, net: false });
  // The plan's argv (cwd "argv": the paths of existing files made absolute), the spawn's cwd, PWD.
  assert.deepEqual(start.argv, ["rg", "-n", "x", "/workspace/a.txt", "missing.txt"]);
  assert.equal(start.cwd, "/workspace");
  assert.equal(start.env.PWD, "/workspace");
  assert.equal(start.env.HOME, "/root");
  assert.deepEqual(urls, ["https://hx.test/host-exec/wasi-worker.js"]);
  assert.equal((await p.exit).code, 0);
  await pod.dispose();
});

test("pod.spawn of a tool: p.kill()'s signal goes to its program when it has a handler for it (a WASIX program's callback)", async () => {
  // (as git's: its handler removes what a clone it did not finish left, then raises the signal again)
  const actions = [["signals", [1, 2, 15]], ["out", 1, "ready\n"], ["await"], ["exit", 143]];
  const { pod } = await toolPod({ manifest: { env: { MOCK_ACTIONS: JSON.stringify(actions) } } });
  try {
    const p = pod.spawn("rg", ["x"], { cwd: "/workspace" });
    const lines = await outputLines(p, 1);
    await p.kill("SIGTERM");
    assert.deepEqual((await lines.rest()).map((l) => JSON.parse(l)), [{ type: "signal", signal: 15 }]);
    assert.deepEqual(await p.exit, { code: 143, signal: null });
  } finally {
    await pod.dispose();
  }
});

test("pod.spawn of a tool: what the plan cannot run on the WASI runner runs its launcher on host node", async () => {
  const node = [["start"]];
  const argvOf = async (pod, args = ["x"], env = {}) => {
    const r = await pod.exec("rg", args, { cwd: "/workspace", env: { MOCK_ACTIONS: JSON.stringify(node), ...env } });
    return JSON.parse(r.stdout).argv;
  };
  const viaNode = ["/usr/local/bin/node", "/root/.webpod/bin/rg", "x"];
  // A need the runner has not, an argument the manifest sends to the guest, a node program, a package not installed
  // (its runner downloads it), WEBPOD_WASI=0.
  for (const manifest of [{ needs: { jspi: true } }, { guest: ["x"] }, { abi: "node", main: "main.js" }]) {
    const { pod } = await toolPod({ manifest });
    assert.deepEqual(await argvOf(pod), viaNode, JSON.stringify(manifest));
    await pod.dispose();
  }
  const { pod, be } = await toolPod();
  assert.deepEqual(await argvOf(pod, ["x"], { WEBPOD_WASI: "0" }), viaNode);
  await be.fs.rm(RG_DIR, { recursive: true });
  assert.deepEqual(await argvOf(pod), viaNode);
  await pod.dispose();
});

test("pod.spawn of a tool with wpm's record: its launcher on host node until its runner checked the package at this boot, then the WASI runner", async () => {
  const node = [["start"]];
  const { pod, be } = await toolPod();
  // (on the WASI runner the manifest's MOCK_ACTIONS: its start's line last)
  const argvOf = async () => JSON.parse((await pod.exec("rg", ["x"], { cwd: "/workspace", env: { MOCK_ACTIONS: JSON.stringify(node) } })).stdout.trim().split("\n").at(-1)).argv;
  const viaNode = ["/usr/local/bin/node", "/root/.webpod/bin/rg", "x"];
  await be.fs.writeFile(RG_DIR + "/rg.wasm", "wasm bytes");
  await be.fs.writeFile(RG_DIR + "/.wpm-files.json", JSON.stringify({ version: 1, files: {} }));
  assert.deepEqual(await argvOf(), viaNode);
  // The runner's mark of this boot's check (in the temporary directory): the program's file at its size now.
  await be.fs.mkdir("/tmp/.wpm-checked", { recursive: true });
  await be.fs.writeFile("/tmp/.wpm-checked/" + encodeURIComponent("@webpodjs/tool-ripgrep@15.1.0-wp.1"), JSON.stringify({ "rg.wasm": 10 }));
  assert.deepEqual(await argvOf(), ["rg", "x"]);
  // Its file of another size since: the launcher again, which checks the package.
  await be.fs.writeFile(RG_DIR + "/rg.wasm", "other wasm bytes");
  assert.deepEqual(await argvOf(), viaNode);
  await pod.dispose();
});

test("pod.spawn of a tool: PATH as the guest's lookup (a program before the launcher, a directory not known), pins, the index", async () => {
  const { pod, be } = await toolPod({ guestFiles: ["/usr/bin/rg"] });
  // The default PATH has /root/.webpod/bin before /usr/bin; another PATH may not.
  assert.equal(pod.spawn("rg", [], { cwd: "/workspace" }).runner, "host");
  assert.equal(pod.spawn("rg", [], { cwd: "/workspace", env: { PATH: "/usr/bin:/root/.webpod/bin" } }).runner, "guest");
  assert.equal(pod.spawn("rg", [], { cwd: "/workspace", env: { PATH: "/opt/other:/root/.webpod/bin" } }).runner, "guest");
  assert.equal(pod.spawn("/root/.webpod/bin/rg", [], { cwd: "/workspace" }).runner, "host");
  assert.equal(pod.spawn("notes.txt", [], { cwd: "/workspace" }).runner, "guest");
  // What runs a node program in the guest runs a launcher there too.
  assert.equal(pod.spawn("rg", [], { cwd: "/workspace", env: { WEBPOD_NODE: "guest" } }).runner, "guest");
  assert.equal(pod.spawn("rg", [], { cwd: "/etc" }).runner, "guest");
  assert.equal(pod.spawn("rg", [], { cwd: "/workspace", pty: true }).runner, "guest");
  // A launcher written later: once the index is read again (a process's end, pod.tools' changes).
  assert.equal(pod.spawn("jq", [], { cwd: "/workspace" }).runner, "guest");
  await be.fs.writeFile("/root/.webpod/bin/jq", launcher("../pkgs/@webpodjs/tool-jq@1.8.1-wp.1", "jq"), { mode: 0o755 });
  await pod.hostExec._indexTools();
  assert.equal(pod.spawn("jq", [], { cwd: "/workspace" }).runner, "host");
  // The project's .webpod/tools.json pins another version: that one's module.
  const other = RG_DIR.replace("15.1.0-wp.1", "14.1.1-wp.2");
  await be.fs.mkdir(other, { recursive: true });
  await be.fs.writeFile(other + "/package.json", JSON.stringify({ name: "@webpodjs/tool-ripgrep", version: "14.1.1-wp.2", webpod: { abi: "wasip1", commands: { rg: { wasm: "bin/rg.wasm", env: { MOCK_ACTIONS: JSON.stringify([["wasiInfo"]]) } } } } }));
  await be.fs.mkdir("/workspace/app", { recursive: true });
  await be.fs.mkdir("/workspace/.webpod", { recursive: true });
  await be.fs.writeFile("/workspace/.webpod/tools.json", JSON.stringify({ tools: { rg: "14.1.1-wp.2" } }));
  const r = await pod.exec("rg", [], { cwd: "/workspace/app" });
  assert.equal(JSON.parse(r.stdout).wasm, other + "/bin/rg.wasm");
  await pod.dispose();
});

test("pod.spawn of a tool: its plan reads what the program sees on the host, not the guest's root (a pin there is the guest's)", async () => {
  const { pod, be } = await toolPod();
  await be.fs.mkdir("/.webpod", { recursive: true });
  await be.fs.writeFile("/.webpod/tools.json", JSON.stringify({ tools: { rg: "14.1.1-wp.2" } }));
  const asked = [];
  for (const k of ["readFile", "stat", "lstat", "readlink"]) {
    const f = be.fs[k].bind(be.fs);
    be.fs[k] = (p, ...a) => (asked.push(p), f(p, ...a));
  }
  const r = await pod.exec("rg", [], { cwd: "/workspace" });
  assert.equal(JSON.parse(r.stdout.split("\n")[0]).wasm, RG_DIR + "/rg.wasm");
  assert.ok(asked.includes("/workspace/.webpod/tools.json"), JSON.stringify(asked));
  assert.deepEqual(asked.filter((p) => !/^\/(workspace|root|tmp)(\/|$)/.test(p)), []);
  await pod.dispose();
});

test("pod.spawn of a tool with WEBPOD_HOST_STATS: its start says where the time before it went (marks)", async () => {
  const { pod } = await toolPod();
  const start = async (env) => JSON.parse((await pod.exec("rg", [], { cwd: "/workspace", env })).stdout.trim().split("\n")[1]);
  assert.equal((await start({})).marks, undefined);
  const { marks } = await start({ WEBPOD_HOST_STATS: "1" });
  assert.deepEqual(Object.keys(marks), ["queued", "plan", "worker"]);
  assert.ok(Object.values(marks).every((v) => Number.isInteger(v) && v >= 0), JSON.stringify(marks));
  await pod.dispose();
});

test("toolLauncher: the first directory of PATH with the command, a launcher there; a guest's or an unknown one first: none", () => {
  const tools = { launchers: { "/root/.webpod/bin": ["rg"], "/root/.webpod/bin-low": ["ls", "rg2"] }, guest: { "/usr/bin": ["ls"], "/bin": [] } };
  const ctx = { execPath: "/usr/local/bin/node", commands: {}, workspace: "/workspace", shares: ["/root"], tools, path: "/root/.webpod/bin:/usr/bin:/bin:/root/.webpod/bin-low" };
  const at = (command, PATH) => toolLauncher({ command, args: [], ...(PATH ? { env: { PATH } } : {}) }, ctx);
  assert.equal(at("rg"), "/root/.webpod/bin/rg");
  assert.equal(at("rg2"), "/root/.webpod/bin-low/rg2");
  assert.equal(at("ls"), null);
  assert.equal(at("cat"), null);
  assert.equal(at("rg", "/opt:/root/.webpod/bin"), null);
  assert.equal(at("/root/.webpod/bin/rg"), "/root/.webpod/bin/rg");
  assert.equal(at("./rg"), null);
  assert.deepEqual(routeTopLevel({ command: "rg", args: ["x"], cwd: "/workspace" }, ctx), { runner: "host", argv: ["/usr/local/bin/node", "/root/.webpod/bin/rg", "x"], cwd: "/workspace", tool: "/root/.webpod/bin/rg" });
  assert.deepEqual(routeTopLevel({ command: "rg", args: [], cwd: "/workspace", user: "u" }, ctx), { runner: "guest", reason: "user" });
  assert.equal(routeTopLevel({ command: "rg", args: [] }, { ...ctx, tools: undefined }), null);
});

// ---- host-exec's Workers and the net Worker of another release than the SDK's ----
test("versionMismatch: another release, none (an older one), another protocol; an unreleased build on either side is not compared", () => {
  assert.equal(versionMismatch("host-exec", "0.3.3", 1, "0.3.3"), null);
  assert.equal(versionMismatch("host-exec", "0.0.0", 1, "0.3.3"), null);
  assert.equal(versionMismatch("host-exec", "0.3.4", 1, "0.0.0"), null);
  assert.equal(versionMismatch("host-exec", "0.3.4", 1, "0.3.3"), "host-exec is 0.3.4, not the SDK's 0.3.3");
  assert.equal(versionMismatch("host-exec", undefined, undefined, "0.3.3"), "host-exec is of a release before the SDK's (0.3.3): it says no version");
  assert.equal(versionMismatch("the net Worker", null, undefined, "0.0.0"), "the net Worker is of a release before the SDK's (0.0.0): it says no version");
  assert.equal(versionMismatch("host-exec", "0.3.3", 2, "0.3.3"), "host-exec speaks protocol 2, the SDK 0.3.3 protocol 1");
});

test("a host-exec Worker of another release: status.node unavailable once it booted, the reason naming both; node runs in the guest", async () => {
  for (const [workerData, why] of [[{ version: null }, /^host-exec is of a release before the SDK's \(0\.0\.0\): it says no version: serve host-exec of the same release \(hostExec\.workerUrl mock\)$/], [{ protocol: 9 }, /^host-exec speaks protocol 9, the SDK 0\.0\.0 protocol 1: serve host-exec/]]) {
    const logs = [];
    const { pod, be, workers } = await boot({ onLog: (level, t) => logs.push(level + " " + t) }, { workerData });
    await until(() => pod.hostExec.status.node === "unavailable");
    assert.match(pod.hostExec.status.reason, why);
    assert.equal(pod.hostExec.enabled, false);
    assert.ok(logs.some((l) => l.startsWith("warn host-exec: ") && why.test(l.slice(16).replace(/; node runs in the guest$/, ""))), JSON.stringify(logs));
    // Nothing more is booted; node runs in the guest.
    const made = workers.made.length;
    assert.equal(pod.spawn("node", ["-e", "1"], { stdin: "" }).runner, "guest");
    assert.equal((await pod.exec("node", ["-e", "1"])).code, 0);
    assert.equal(be.spawned.length, 2);
    pod.hostExec.enabled = true;
    assert.equal(pod.hostExec.enabled, false);
    assert.equal(workers.made.length, made);
    await pod.dispose();
  }
});

test("a net Worker of another release (its ready said no version): host processes unavailable from the start", async () => {
  const be = backend();
  be.hostNet = { open() {}, close() {}, version: () => null };
  await be.fs.mkdir("/workspace", { recursive: true });
  const workers = hostWorkers(), logs = [];
  const pod = await Pod.boot({ backend: be, hostExec: { node: true, workerUrl: "mock", createWorker: workers.create, preflight: ok, onLog: (_l, t) => logs.push(t) } });
  assert.equal(pod.hostExec.status.node, "unavailable");
  assert.equal(pod.hostExec.status.reason, "the net Worker is of a release before the SDK's (0.0.0): it says no version: serve the net Worker of the same release");
  assert.ok(logs.some((l) => /net Worker is of a release before/.test(l)), JSON.stringify(logs));
  assert.equal(workers.made.length, 0);
  await pod.dispose();
  // One of this release: as before.
  const be2 = backend();
  be2.hostNet = { open() {}, close() {}, version: () => "0.0.0" };
  await be2.fs.mkdir("/workspace", { recursive: true });
  const again = await Pod.boot({ backend: be2, hostExec: { node: true, workerUrl: "mock", createWorker: hostWorkers().create, preflight: ok } });
  assert.equal(again.hostExec.status.node, "on");
  await again.dispose();
});
