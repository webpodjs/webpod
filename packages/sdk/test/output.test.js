// What pod.spawn's output streams do when the app does not read them, reads them slowly or stops, on backends
// whose processes wait for their reader as a pipe's writer (the guest agent's, host processes) and on the memory one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Pod, WebPodError } from "../dist/index.js";
import { createMemoryBackend } from "../dist/testing/index.js";
import { readableFromPort, readableToPort } from "../dist/exec/wire.js";

const MiB = 1 << 20;
const CHUNK = 65536;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const deadline = (p, ms = 3000) => {
  let timer;
  return Promise.race([p, new Promise((r) => (timer = setTimeout(() => r("waits"), ms)))]).finally(() => clearTimeout(timer));
};
async function count(stream) {
  let n = 0;
  for await (const c of stream) n += c.length;
  return n;
}

/**
 * A backend whose process "prod <stdout bytes> <stderr bytes>" writes as a pipe's writer: a chunk only once the last
 * was read (a pull stream). It exits once it wrote both; produced says how far it got.
 */
function producer({ bridge = false } = {}) {
  const procs = [];
  const mem = createMemoryBackend();
  const backend = {
    fs: mem.fs,
    spawn(req) {
      const sizes = req.args.map(Number);
      const produced = [0, 0];
      let left = 2;
      let resolve;
      const exit = new Promise((r) => (resolve = r));
      const ended = () => --left === 0 && resolve({ code: 0, signal: null });
      const out = (i) =>
        new ReadableStream(
          {
            pull(c) {
              if (produced[i] >= sizes[i]) return c.close(), ended();
              const k = Math.min(CHUNK, sizes[i] - produced[i]);
              produced[i] += k;
              c.enqueue(new Uint8Array(k).fill(i + 1));
            },
          },
          { highWaterMark: 0 },
        );
      const proc = { pid: Promise.resolve(procs.length + 1), stdin: new WritableStream(), stdout: out(0), stderr: out(1), exit, produced, killed: null };
      proc.kill = async (signal) => {
        proc.killed = signal;
        resolve({ code: null, signal });
      };
      proc.resize = async () => {};
      procs.push(proc);
      if (!bridge) return proc;
      // As in an execution origin: the frame reads the process's streams as the app's side asks (exec/frame.ts,
      // exec/client.ts).
      const port = (s) => {
        const { port1, port2 } = new MessageChannel();
        readableToPort(s, port1);
        return readableFromPort(port2);
      };
      return { ...proc, stdout: port(proc.stdout), stderr: port(proc.stderr) };
    },
    dispose: async () => {},
  };
  return { procs, backend };
}

for (const bridge of [false, true]) {
  const via = bridge ? " (execution origin)" : "";

  test("output nothing reads: the process is not held, the last outputBuffer bytes stay, dropped counts the rest" + via, async () => {
    const { procs, backend } = producer({ bridge });
    const pod = await Pod.boot({ backend });
    const warn = console.warn;
    const warnings = [];
    console.warn = (...a) => warnings.push(a.join(" "));
    try {
      const p = pod.spawn("prod", [String(3 * MiB), String(MiB / 2)]);
      assert.deepEqual(await deadline(p.exit), { code: 0, signal: null, dropped: { stdout: 2 * MiB, stderr: 0 } });
      assert.deepEqual(procs[0].produced, [3 * MiB, MiB / 2]);
      assert.deepEqual(p.dropped, { stdout: 2 * MiB, stderr: 0 });
      // A reader that comes later gets the last 1 MiB.
      assert.equal(await count(p.stdout), MiB);
      assert.equal(await count(p.stderr), MiB / 2);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /^webpod: prod: output nothing read was dropped past outputBuffer/);
    } finally {
      console.warn = warn;
    }
    await pod.dispose();
  });

  test("a reader holds the process once outputBuffer is not read, and gets everything" + via, async () => {
    const { procs, backend } = producer({ bridge });
    const pod = await Pod.boot({ backend });
    const p = pod.spawn("prod", [String(6 * MiB), "0"]);
    const reader = p.stdout.getReader();
    assert.equal(await deadline(p.exit, 200), "waits");
    // outputBuffer, the chunk the pod waits to take, and the execution origin's window of 16 chunks.
    assert.ok(procs[0].produced[0] <= MiB + CHUNK * (bridge ? 18 : 1), "produced " + procs[0].produced[0]);
    let n = 0;
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      n += r.value.length;
      if (n % MiB === 0) await sleep(5);
    }
    assert.equal(n, 6 * MiB);
    assert.deepEqual(await p.exit, { code: 0, signal: null });
    assert.deepEqual(p.dropped, { stdout: 0, stderr: 0 });
    await pod.dispose();
  });

  test("reading one stream: the other one, unread, does not hold the process" + via, async () => {
    const { backend } = producer({ bridge });
    const pod = await Pod.boot({ backend });
    const p = pod.spawn("prod", [String(2 * MiB), String(3 * MiB)]);
    assert.equal(await count(p.stdout), 2 * MiB);
    assert.deepEqual(await deadline(p.exit), { code: 0, signal: null, dropped: { stdout: 0, stderr: 2 * MiB } });
    await pod.dispose();
  });

  test("a reader that cancels or releases its lock: the process goes on, the rest dropped" + via, async () => {
    const { backend } = producer({ bridge });
    const pod = await Pod.boot({ backend });
    const p = pod.spawn("prod", [String(3 * MiB), "0"]);
    const reader = p.stdout.getReader();
    const first = (await reader.read()).value.length;
    await reader.cancel();
    assert.deepEqual(await deadline(p.exit), { code: 0, signal: null, dropped: { stdout: 3 * MiB - first, stderr: 0 } });
    // Released: held at first, then not (the stream looks again for its reader).
    const q = pod.spawn("prod", [String(3 * MiB), "0"]);
    const r2 = q.stdout.getReader();
    assert.equal(await deadline(q.exit, 200), "waits");
    r2.releaseLock();
    const st = await deadline(q.exit);
    assert.equal(st.code, 0);
    assert.equal(st.dropped.stdout, 2 * MiB);
    assert.equal(await count(q.stdout), MiB);
    await pod.dispose();
  });
}

test("exit does not wait for output its reader has still to read (it is in the agent's window when it exits)", async () => {
  const mem = createMemoryBackend();
  const queued = (n) =>
    new ReadableStream({
      start(c) {
        for (let k = 0; k < n; k += CHUNK) c.enqueue(new Uint8Array(CHUNK));
        c.close();
      },
    });
  const backend = { fs: mem.fs, spawn: () => ({ pid: Promise.resolve(1), stdin: new WritableStream(), stdout: queued(3 * MiB), stderr: queued(0), exit: Promise.resolve({ code: 0, signal: null }), kill: async () => {}, resize: async () => {} }), dispose: async () => {} };
  const pod = await Pod.boot({ backend });
  const p = pod.spawn("x");
  const reader = p.stdout.getReader();
  assert.deepEqual(await deadline(p.exit, 500), { code: 0, signal: null });
  let n = 0;
  for (let r = await reader.read(); !r.done; r = await reader.read()) n += r.value.length;
  assert.equal(n, 3 * MiB);
  await pod.dispose();
});

test("outputBuffer: per spawn, the pod's default, 0 and Infinity; bad values are EINVAL", async () => {
  const { backend } = producer();
  const pod = await Pod.boot({ backend, outputBuffer: 4096 });
  const small = pod.spawn("prod", [String(MiB), "0"]);
  assert.deepEqual((await small.exit).dropped, { stdout: MiB - 4096, stderr: 0 });
  assert.equal(await count(small.stdout), 4096);
  const none = pod.spawn("prod", [String(MiB), "0"], { outputBuffer: 0 });
  assert.deepEqual((await none.exit).dropped, { stdout: MiB, stderr: 0 });
  assert.equal(await count(none.stdout), 0);
  const all = pod.spawn("prod", [String(3 * MiB), "0"], { outputBuffer: Infinity });
  assert.deepEqual(await all.exit, { code: 0, signal: null });
  assert.equal(await count(all.stdout), 3 * MiB);
  for (const bad of [-1, NaN, "1MiB"]) assert.throws(() => pod.spawn("prod", ["0", "0"], { outputBuffer: bad }), (e) => e instanceof WebPodError && e.code === "EINVAL");
  await assert.rejects(Pod.boot({ backend, outputBuffer: -1 }), (e) => e.code === "EINVAL");
  await pod.dispose();
});

test("pod.exec: past maxBuffer the process is killed and exec rejects with ENOBUFS; truncate: tail keeps the last bytes", async () => {
  const { procs, backend } = producer();
  const pod = await Pod.boot({ backend });
  await assert.rejects(pod.exec("prod", [String(3 * MiB), "0"], { maxBuffer: MiB }), (e) => e instanceof WebPodError && e.code === "ENOBUFS" && /stdout past maxBuffer/.test(e.message));
  assert.equal(procs[0].killed, "SIGKILL");
  await assert.rejects(pod.exec("prod", ["0", String(2 * MiB)], { maxBuffer: MiB }), (e) => e.code === "ENOBUFS" && /stderr/.test(e.message));
  const r = await pod.exec("prod", [String(3 * MiB), "100"], { maxBuffer: MiB, truncate: "tail" });
  assert.deepEqual([r.code, r.stdout.length, r.stderr.length, r.dropped], [0, MiB, 100, { stdout: 2 * MiB, stderr: 0 }]);
  assert.equal(procs[2].killed, null);
  // The default, 16 MiB, takes more than outputBuffer; within it no dropped.
  const big = await pod.exec("prod", [String(5 * MiB), "0"]);
  assert.deepEqual([big.stdout.length, big.dropped], [5 * MiB, undefined]);
  await assert.rejects(pod.exec("prod", ["0", "0"], { truncate: "head" }), (e) => e.code === "EINVAL");
  await assert.rejects(pod.exec("prod", ["0", "0"], { maxBuffer: -1 }), (e) => e.code === "EINVAL");
  await pod.dispose();
});

test("pod.exec truncate: a cut in a character starts at the next one", async () => {
  const pod = await Pod.boot({ backend: createMemoryBackend() });
  // "ééé\n": c3 a9 c3 a9 c3 a9 0a; its last 4 bytes start in the middle of an é.
  assert.deepEqual(await pod.exec("echo", ["ééé"], { maxBuffer: 4, truncate: "tail" }), { code: 0, signal: null, stdout: "é\n", stderr: "", dropped: { stdout: 4, stderr: 0 } });
  await pod.dispose();
});

test("memory backend: a big output nothing reads is bounded; one that is read comes whole", async () => {
  const pod = await Pod.boot({ backend: createMemoryBackend() });
  const big = new Uint8Array(3 * MiB).map((_, i) => i & 255);
  await pod.fs.writeFile("/big", big);
  const warn = console.warn;
  console.warn = () => {};
  try {
    const p = pod.spawn("cat", ["/big"]);
    assert.deepEqual((await p.exit).dropped, { stdout: 2 * MiB, stderr: 0 });
    const tail = new Uint8Array(await new Response(p.stdout).arrayBuffer());
    assert.deepEqual(tail, big.subarray(2 * MiB));
  } finally {
    console.warn = warn;
  }
  const q = pod.spawn("cat", ["/big"]);
  const whole = new Response(q.stdout).arrayBuffer();
  assert.deepEqual(await q.exit, { code: 0, signal: null });
  assert.equal((await whole).byteLength, 3 * MiB);
  await pod.dispose();
});
