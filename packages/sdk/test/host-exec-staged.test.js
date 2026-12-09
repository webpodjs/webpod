// Host processes before the guest is up (docs/design/staged-boot.md): the controller on a backend whose guest arrives
// later (onGuest), against the mock host node.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { Pod } from "../dist/index.js";
import { createMemoryBackend } from "../dist/testing/index.js";

function hostWorkers() {
  const create = () => {
    const w = new Worker(new URL("./fixtures/mock-host-node.mjs", import.meta.url));
    const adapter = { onmessage: null, onerror: null, postMessage: (m, t) => w.postMessage(m, t), terminate: () => void w.terminate() };
    w.on("message", (data) => adapter.onmessage?.({ data }));
    w.on("error", (e) => adapter.onerror?.({ message: e.message }));
    return adapter;
  };
  return { create };
}

const js = (...actions) => ["-e", JSON.stringify(actions)];
const ok = async () => null;
const until = async (f, ms = 3000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 5))) if (f()) return;
  throw new Error("timed out");
};

/** A memory backend with host sessions, a net Worker that listens, and a guest (its agent's parts) that arrives at up(). */
function stagedBackend() {
  const b = createMemoryBackend();
  const log = [];
  const reads = [];
  const listeners = new Set();
  let resolveGuest;
  const guest = new Promise((r) => (resolveGuest = r));
  let state = "booting";
  let nextReq = 0;
  const hostListen = {
    listen: async (addr, port, uid) => (log.push(["guest-listen", addr, port, uid]), { req: ++nextReq, port }),
    unlisten: (req) => log.push(["guest-unlisten", req]),
  };
  const hostUnix = {
    listen: async (path) => (log.push(["guest-unix-listen", path]), { req: ++nextReq }),
    unlisten: (req) => log.push(["guest-unix-unlisten", req]),
    connect: async () => ({ errno: 111 }),
  };
  const be = {
    log,
    reads,
    fs: { ...b.fs, readFile: (path, enc) => (reads.push([state, path]), b.fs.readFile(path, enc)), mkdir: (p, o) => b.fs.mkdir(p, o), writeFile: (p, d, o) => b.fs.writeFile(p, d, o) },
    memFs: b.fs,
    spawn: (req) => b.spawn(req),
    dispose: () => b.dispose(),
    hostSessions: {
      workspace: "/workspace",
      open: async (client) => ({ client, memory: new SharedArrayBuffer(64), req: 0, rep: 0, gen: 16, close: () => {} }),
    },
    hostNet: {
      open: (id, port) => port.close(),
      close: () => {},
      listen: async (id, port) => (log.push(["net-listen", id, port]), port),
      unlisten: (id, port) => log.push(["net-unlisten", id, port]),
    },
    get hostListen() {
      return state === "ready" ? hostListen : null;
    },
    get hostUnix() {
      return state === "ready" ? hostUnix : null;
    },
    get guestState() {
      return state;
    },
    guest,
    podCa: Promise.resolve("-----BEGIN CERTIFICATE-----\nPOD\n-----END CERTIFICATE-----\n"),
    onGuest: (l) => (listeners.add(l), () => listeners.delete(l)),
    async up() {
      state = "ready";
      await Promise.all([...listeners].map(async (l) => l()));
      resolveGuest();
    },
  };
  return be;
}

test("before the guest: host processes run, with no fallback table and the net Worker's CA; at the guest, its tables, and its holds of their ports", async () => {
  const be = stagedBackend();
  await be.memFs.mkdir("/workspace", { recursive: true });
  await be.memFs.mkdir("/etc/webpod", { recursive: true });
  await be.memFs.writeFile("/etc/webpod/host-exec.json", JSON.stringify({ guest: ["next"] }));
  const workers = hostWorkers();
  const pod = await Pod.boot({ backend: be, waitFor: "host", hostExec: { node: true, workerUrl: "mock", createWorker: workers.create, preflight: ok, pool: 0 } });
  try {
    assert.equal(pod.guestState, "booting");
    assert.equal(pod.hostExec.status.node, "on");
    // Nothing of the guest read before it is up.
    assert.deepEqual(be.reads.filter(([s]) => s === "booting"), []);
    const before = await pod.exec("node", js(["info"], ["rootFiles"], ["killPid", 300, 0]));
    const [info, roots, kill] = before.stdout.trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(before.code, 0);
    assert.deepEqual(info.guest, []);
    assert.deepEqual(roots.files.map(([p]) => p), ["/etc/webpod/pod-ca.pem"]);
    assert.equal(roots.SSL_CERT_FILE, "/etc/webpod/pod-ca.pem");
    // A guest pid before the guest: no such process.
    assert.deepEqual(kill, { errno: 3 });
    // A listen before the guest: the net Worker's port only; held in the guest once it is up. A unix listen: bound
    // there once it is up.
    const server = pod.spawn("node", js(["listen", "127.0.0.1", 5173], ["unix-listen", "/workspace/a.sock"], ["wait", 400], ["exit", 0]));
    await until(() => be.log.some((e) => e[0] === "net-listen"));
    assert.ok(!be.log.some((e) => e[0] === "guest-listen"));
    assert.ok(!be.log.some((e) => e[0] === "guest-unix-listen"));
    await be.up();
    await pod.ready.guest;
    assert.equal(pod.guestState, "ready");
    await until(() => be.log.some((e) => e[0] === "guest-listen") && be.log.some((e) => e[0] === "guest-unix-listen"));
    assert.deepEqual(be.log.find((e) => e[0] === "guest-listen"), ["guest-listen", "127.0.0.1", 5173, 0]);
    assert.deepEqual(be.log.filter((e) => e[0] === "guest-unix-listen"), [["guest-unix-listen", "/workspace/a.sock"]]);
    assert.ok(be.reads.some(([s, p]) => s === "ready" && p === "/etc/webpod/host-exec.json"));
    const after = JSON.parse((await pod.exec("node", js(["info"]))).stdout);
    assert.deepEqual(after.guest, ["next"]);
    assert.equal((await server.exit).code, 0);
    await until(() => be.log.some((e) => e[0] === "guest-unlisten") && be.log.some((e) => e[0] === "guest-unix-unlisten"));
  } finally {
    await pod.dispose();
  }
});
