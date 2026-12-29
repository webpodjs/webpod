// Host-only pods (docs/design/host-only.md): Pod.boot({ guest: false }) on the mock FS and net Workers, host processes
// on the mock host node; no engine.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { Pod, WebPodError, fsWorker, netWorker } from "../dist/index.js";
import { createMemoryBackend } from "../dist/testing/index.js";

const adapt = (w) => {
  const adapter = { onmessage: null, onerror: null, postMessage: (m, t) => w.postMessage(m, t), terminate: () => void w.terminate() };
  w.on("message", (data) => adapter.onmessage?.({ data }));
  w.on("error", (e) => adapter.onerror?.({ message: e.message }));
  return adapter;
};
const deviceWorker = (file, workerData) => () => adapt(new Worker(new URL(`./fixtures/${file}`, import.meta.url), { workerData }));
const hostNode = () => adapt(new Worker(new URL("./fixtures/mock-host-node.mjs", import.meta.url)));
const js = (...actions) => ["-e", JSON.stringify(actions)];
const ok = async () => null;
const hostExec = { node: true, workerUrl: "mock", createWorker: hostNode, preflight: ok, pool: 0 };

async function bootHostOnly(extra = {}, netData = undefined) {
  const logs = [];
  const onLog = (_l, text) => logs.push(text);
  const pod = await Pod.boot({
    guest: false,
    executionOrigin: false,
    engine: {
      fs: () => fsWorker("mock-fs-worker.mjs", { podId: "ho", imageUrl: null, workspace: { localPaths: [] } }, { createWorker: deviceWorker("mock-fs-worker.mjs"), onLog }),
      net: netWorker("mock-net-worker.mjs", { createWorker: deviceWorker("mock-net-worker.mjs", netData), onLog }),
      onLog,
    },
    hostExec,
    ...extra,
  });
  return { pod, logs };
}

test("guest: false: options a host-only pod has no use for are refused", async () => {
  const fs = { url: "x" };
  const refused = async (options, re) => assert.rejects(Pod.boot({ guest: false, executionOrigin: false, hostExec, engine: { fs }, ...options }), (e) => e instanceof WebPodError && re.test(e.message));
  await refused({ hostExec: undefined }, /needs hostExec: \{ node: true \}/);
  await refused({ engine: {} }, /needs engine\.fs/);
  await refused({ engine: { fs, manifestUrl: "m.json", bootSnapshot: "b/" } }, /engine\.manifestUrl, engine\.bootSnapshot not allowed/);
  await refused({ memory: "1GiB", cpus: 2 }, /memory, cpus not allowed/);
  await refused({ network: { lan: "l" } }, /network\.lan/);
  await refused({ backend: createMemoryBackend() }, /custom backend/);
  await assert.rejects(Pod.boot({ guest: "no", backend: createMemoryBackend() }), /guest: true, false or "on-demand"/);
  // "on-demand": a full pod's options, a host-only pod's needs until its guest
  await assert.rejects(Pod.boot({ guest: "on-demand", executionOrigin: false, engine: { fs } }), (e) => e.code === "EINVAL" && /on-demand.*needs hostExec/.test(e.message));
  await assert.rejects(Pod.boot({ guest: "on-demand", executionOrigin: false, hostExec, engine: { fs }, backend: createMemoryBackend() }), /custom backend/);
});

test("guest: false: no engine; host processes run; what needs the guest fails at once, saying why", async () => {
  const { pod, logs } = await bootHostOnly();
  try {
    assert.equal(pod.guestState, "none");
    assert.equal(pod.config.guest, false);
    assert.equal(pod.hostExec.status.node, "on");
    await assert.rejects(pod.ready.guest, (e) => e.code === "UNSUPPORTED" && /no guest/.test(e.message));
    assert.ok(logs.includes("net start guest=false"), logs.join("\n"));
    assert.ok(!logs.some((l) => /net echo|attach webpod-ws/.test(l)), "nothing attached to an engine");
    // A host process: its Worker booted with guest: false.
    const r = await pod.exec("node", js(["info"]));
    assert.equal(r.code, 0);
    assert.equal(JSON.parse(r.stdout).mounts[0], "/workspace");
    // A pid below the host ones: no guest process can be there.
    assert.deepEqual(JSON.parse((await pod.exec("node", js(["killPid", 300, 0]))).stdout), { errno: 3 });
    const needs = [];
    pod.hostExec.on("needsguest", (e) => needs.push(e));
    assert.throws(() => pod.hostExec.on("nosuchevent", () => {}), (e) => e.code === "EINVAL");
    // Routed to the guest at its start: refused, with the reason.
    await assert.rejects(pod.exec("node", ["--cpu-prof", "x.js"]), (e) => e.code === "UNSUPPORTED" && /node option --cpu-prof needs the guest/.test(e.message));
    // (a pty is a host terminal: host-terminal.test.js)
    assert.equal((await pod.exec("node", js(["exit", 0]), { pty: true })).code, 0);
    // The inspector's options run on the host (the host inspector), in a pod without a guest too.
    const inspected = pod.spawn("node", ["--inspect=0", ...js(["exit", 0])]);
    assert.equal(inspected.runner, "host");
    await inspected.exit;
    // Any other program: the guest's.
    await assert.rejects(pod.exec("git", ["status"]), (e) => e.code === "UNSUPPORTED" && /^UNSUPPORTED: git needs the guest/.test(e.message));
    // A fallback while it runs: no rerun, exit 70.
    const f = await pod.exec("node", js(["fallback", "an addon without a wasm build", true]));
    assert.equal(f.code, 70);
    assert.match(f.stderr, /an addon without a wasm build; this program needs regular node, in the guest; this pod has no guest \(guest: false\)/);
    // Each told to needsguest listeners: the page's starts (pid null), the host process that needed regular node.
    assert.deepEqual(needs.slice(0, 3), [
      { pid: null, argv: ["node", "--cpu-prof", "x.js"], reason: "node option --cpu-prof" },
      { pid: null, argv: ["git", "status"], reason: "not a host program" },
      { pid: needs[2]?.pid, argv: needs[2]?.argv, reason: "an addon without a wasm build" },
    ]);
    assert.equal(typeof needs[2].pid, "number");
    assert.equal(needs.length, 3);
    // A host process's guest child (a tool package's fallback rerun, git submodule's): 127, and told to needsguest
    // listeners too (an on-demand pod's app boots the guest then)
    const child = JSON.parse((await pod.exec("node", js(["guestChild", "git submodule's guest fallback", "git", "submodule"]))).stdout);
    assert.equal(child.code, 127);
    assert.match(child.said, /^webpod: git: .*git needs the guest/);
    assert.deepEqual(needs.slice(3), [{ pid: needs[3]?.pid, argv: ["git", "submodule"], reason: "git submodule's guest fallback" }]);
    assert.equal(typeof needs[3].pid, "number");
    // The file system outside the mounts.
    await assert.rejects(pod.fs.readFile("/etc/hosts"), (e) => e.code === "ENOENT" && /only \/workspace/.test(e.message));
    await assert.rejects(pod.fs.writeFile("/opt/x", "x"), (e) => e.code === "EROFS");
    assert.deepEqual((await pod.fs.readdir("/")).map((e) => e.name), ["workspace"]);
    assert.throws(() => pod.console, (e) => e.code === "UNSUPPORTED");
    assert.throws(() => (pod.hostExec.enabled = false), /host-only pod/);
    // Listening ports: the host processes' only, no guest to watch.
    assert.deepEqual(await pod.net.listening(), []);
  } finally {
    await pod.dispose();
  }
});

test("guest: false: host processes trust the net Worker's CA (a wasm program's TLS through its interception)", async () => {
  const pem = "-----BEGIN CERTIFICATE-----\nPOD\n-----END CERTIFICATE-----\n";
  const { pod } = await bootHostOnly({}, { pem });
  try {
    const roots = JSON.parse((await pod.exec("node", js(["rootFiles"]))).stdout);
    assert.deepEqual(roots.files, [["/etc/webpod/pod-ca.pem", "100644", pem, true]]);
    assert.equal(roots.SSL_CERT_FILE, "/etc/webpod/pod-ca.pem");
    assert.equal(roots.CURL_CA_BUNDLE, "/etc/webpod/pod-ca.pem");
  } finally {
    await pod.dispose();
  }
});

test("guest: false on a backend that says so: the controller's sh is the host shell", async () => {
  const b = createMemoryBackend();
  await b.fs.mkdir("/workspace", { recursive: true });
  const be = {
    fs: b.fs,
    spawn: (req) => b.spawn(req),
    dispose: () => b.dispose(),
    guestState: "none",
    hostSessions: { workspace: "/workspace", open: async (client) => ({ client, memory: new SharedArrayBuffer(64), req: 0, rep: 0, gen: 16, close: () => {} }) },
  };
  const starts = [];
  const createWorker = () => {
    const a = hostNode();
    const post = a.postMessage;
    a.postMessage = (m, t) => (m?.type === "start" && starts.push(m), post(m, t));
    return a;
  };
  const pod = await Pod.boot({ backend: be, hostExec: { ...hostExec, createWorker } });
  try {
    const p = pod.spawn("sh", ["-c", "tsc && vite build"], { env: { NODE_ENV: "production", A: "1" } });
    assert.equal(p.runner, "host");
    for (let i = 0; i < 200 && !starts.length; i++) await new Promise((r) => setTimeout(r, 10));
    const [m] = starts;
    assert.deepEqual(m.argv.slice(1), ["-e", 'eval(globalThis[Symbol.for("webpod.host")].wsh)', "--", "-c", "tsc && vite build"]);
    // (node's own variables are not the shell's: its commands get them back, as host-exec's route has them)
    assert.equal(m.env.WEBPOD_SH_NODE_ENV, "production");
    assert.equal(m.env.NODE_ENV, undefined);
    assert.equal(m.env.A, "1");
    await p.kill("SIGKILL");
    await p.exit.catch(() => {});
    await assert.rejects(pod.exec("sh", ["-c", "x"], { cwd: "/etc" }), /a cwd outside \/workspace needs the guest/);
  } finally {
    await pod.dispose();
  }
});
