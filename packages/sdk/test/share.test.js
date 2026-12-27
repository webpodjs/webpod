// pod.share() and Pod.attach() (docs/design/pod-share.md): another page drives a running pod over a port, with what the
// share's allow gives. Both ends in this process, on a memory backend; the e2e suite runs them across pages and with an
// execution origin (packages/e2e/tests/pod-share.spec.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { Pod, WebPodError } from "../dist/index.js";
import { createMemoryBackend } from "../dist/testing/index.js";

/** A pod on a memory backend, and the processes its backend started. */
async function shared() {
  const backend = createMemoryBackend();
  const started = [];
  const spawn = backend.spawn.bind(backend);
  backend.spawn = (req) => {
    const p = spawn(req);
    started.push({ req, p });
    return p;
  };
  const pod = await Pod.boot({ backend });
  await pod.fs.mkdir("/workspace");
  return { pod, started };
}

const all = { fs: true, spawn: true, net: true, console: true, hostExec: true, attachGuest: true, snapshots: true };

test("an attached pod reads and writes the shared pod's files and runs its processes", async () => {
  const { pod } = await shared();
  await pod.fs.writeFile("/workspace/a.txt", "from the sharer");
  const share = pod.share({ allow: { fs: true, spawn: true } });
  assert.equal(share.state, "waiting");
  const attached = [];
  share.on("attach", () => attached.push("attach"));
  const other = await Pod.attach(share.port);
  assert.equal(other.attached, true);
  assert.equal(pod.attached, false);
  assert.equal(share.state, "attached");
  assert.deepEqual(attached, ["attach"]);
  assert.deepEqual(other.config, pod.config);
  assert.equal(await other.fs.readFile("/workspace/a.txt", "utf8"), "from the sharer");
  await other.fs.writeFile("/workspace/b.txt", "from the attached page");
  assert.equal(await pod.fs.readFile("/workspace/b.txt", "utf8"), "from the attached page");
  assert.deepEqual((await other.fs.readdir("/workspace")).map((e) => e.name).sort(), ["a.txt", "b.txt"]);
  const r = await other.exec("echo", ["hi", "there"]);
  assert.deepEqual([r.code, r.stdout], [0, "hi there\n"]);
  const cat = await other.exec("cat", [], { stdin: "piped" });
  assert.equal(cat.stdout, "piped");
  await other.dispose();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(share.state, "detached");
  await pod.dispose();
});

test("what allow does not give is refused where the pod runs (EACCES)", async () => {
  const { pod } = await shared();
  await pod.fs.writeFile("/workspace/a.txt", "x");
  const other = await Pod.attach(pod.share({ allow: { fs: "read" } }).port);
  assert.equal(await other.fs.readFile("/workspace/a.txt", "utf8"), "x");
  assert.equal((await other.fs.stat("/workspace/a.txt")).size, 1);
  await assert.rejects(other.fs.writeFile("/workspace/a.txt", "y"), (e) => e instanceof WebPodError && e.code === "EACCES");
  await assert.rejects(other.fs.rm("/workspace/a.txt"), (e) => e.code === "EACCES");
  await assert.rejects(other.exec("echo", ["no"]), (e) => e.code === "EACCES");
  assert.equal(await pod.fs.readFile("/workspace/a.txt", "utf8"), "x");
  // (the pod's listening ports are always seen)
  assert.deepEqual(await other.net.listening(), []);
  await other.dispose();
  await pod.dispose();
});

test("the attached page's processes end as onDetach says when it detaches; the sharer's own are not its", async () => {
  for (const [onDetach, signal] of [[undefined, "SIGHUP"], ["kill", "SIGKILL"], ["keep", null]]) {
    const { pod, started } = await shared();
    const mine = pod.spawn("sleep", ["100"]);
    const other = await Pod.attach(pod.share({ allow: { spawn: true }, ...(onDetach ? { onDetach } : {}) }).port);
    const theirs = other.spawn("sleep", ["100"]);
    await theirs.pid;
    assert.equal(started.length, 2);
    await other.dispose();
    const status = started[1].p.exit;
    if (signal) assert.equal((await status).signal, signal, String(onDetach));
    else {
      const raced = await Promise.race([status, new Promise((r) => setTimeout(() => r("running"), 50))]);
      assert.equal(raced, "running");
      await started[1].p.kill("SIGKILL");
    }
    // the sharer's process runs on
    const raced = await Promise.race([mine.exit, new Promise((r) => setTimeout(() => r("running"), 50))]);
    assert.equal(raced, "running");
    await pod.dispose();
  }
});

test("a share revoked, or its pod disposed, ends the attached pod", async () => {
  const { pod } = await shared();
  const share = pod.share({ allow: all });
  const detached = [];
  share.on("detach", () => detached.push("detach"));
  const other = await Pod.attach(share.port);
  share.revoke();
  assert.equal(share.state, "detached");
  assert.deepEqual(detached, ["detach"]);
  await new Promise((r) => setTimeout(r, 20));
  await assert.rejects(other.fs.readdir("/"), (e) => e.code === "DISPOSED");

  const second = await Pod.attach(pod.share({ allow: all }).port);
  await pod.dispose();
  await new Promise((r) => setTimeout(r, 20));
  await assert.rejects(second.fs.readdir("/"), (e) => e.code === "DISPOSED");
  assert.throws(() => pod.share({ allow: all }), (e) => e.code === "DISPOSED");
});

test("several pages attach, each with its own share; a revoked share's port is refused", async () => {
  const { pod } = await shared();
  const a = await Pod.attach(pod.share({ allow: { fs: true } }).port);
  const b = await Pod.attach(pod.share({ allow: { fs: "read" } }).port);
  await a.fs.writeFile("/workspace/x", "a");
  assert.equal(await b.fs.readFile("/workspace/x", "utf8"), "a");
  await assert.rejects(b.fs.writeFile("/workspace/x", "b"), (e) => e.code === "EACCES");
  await a.dispose();
  assert.equal(await b.fs.readFile("/workspace/x", "utf8"), "a");
  const revoked = pod.share({ allow: all });
  revoked.revoke();
  await assert.rejects(Pod.attach(revoked.port, { timeoutMs: 500 }), (e) => e.code === "UNSUPPORTED" && /revoked/.test(e.message));
  await b.dispose();
  await pod.dispose();
});

test("attach: a port nothing shares on times out; an attached pod neither shares nor deletes storage", async () => {
  const { port1, port2 } = new MessageChannel();
  await assert.rejects(Pod.attach(port1, { timeoutMs: 50 }), (e) => e.code === "ENGINE_UNAVAILABLE");
  port2.close();
  await assert.rejects(Pod.attach({}), (e) => e.code === "EINVAL");
  const { pod } = await shared();
  const other = await Pod.attach(pod.share({ allow: all }).port);
  assert.throws(() => other.share({ allow: all }), (e) => e.code === "UNSUPPORTED");
  await assert.rejects(other.dispose({ deleteStorage: true }), (e) => e.code === "EINVAL");
  await other.dispose();
  await pod.dispose();
});

test("share options are checked", async () => {
  const { pod } = await shared();
  for (const bad of [undefined, {}, { allow: null }, { allow: { fs: "write" } }, { allow: { spawn: "yes" } }, { allow: { root: true } }, { allow: {}, onDetach: "later" }]) {
    assert.throws(() => pod.share(bad), (e) => e.code === "EINVAL", JSON.stringify(bad));
  }
  await pod.dispose();
});

test("a connection the share does not give (no net) fails with EACCES, not a wait", async () => {
  const opened = [];
  const pod = await Pod.boot({ backend: createMemoryBackend({ net: { openPort: (port) => opened.push(port) } }) });
  const other = await Pod.attach(pod.share({ allow: { fs: true } }).port);
  await assert.rejects(other.fetch("http://localhost:3000/"), (e) => e.code === "EACCES");
  await assert.rejects(other.net.connect(3000), (e) => e.code === "EACCES");
  assert.equal(opened.length, 0);
  const net = await Pod.attach(pod.share({ allow: { net: true } }).port);
  void net.fetch("http://localhost:3000/").catch(() => {});
  for (let i = 0; i < 50 && opened.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(opened.length, 1);
  opened[0].close();
  await other.dispose();
  await net.dispose();
  await pod.dispose();
});
