// SDK <-> real webpod-agent over --stdio. Needs `cargo build -p webpod-agent` (or WEBPOD_AGENT_BIN).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Pod, WebPodError, createAgentBackend, createFsRouter } from "../dist/index.js";
import { createMemoryBackend } from "../dist/testing/index.js";
import { FrameDecoder, decodeGuestMsg, encodeHostMsg } from "../dist/agent/protocol.js";
import { replayParts } from "../dist/agent/backend.js";

const bin = process.env.WEBPOD_AGENT_BIN ?? fileURLToPath(new URL("../../../target/debug/webpod-agent", import.meta.url));
const skip = existsSync(bin) ? false : `agent binary not built: ${bin}`;

async function bootAgentPod(mounts, env) {
  const child = spawn(bin, ["--stdio"], { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, ...env } });
  const backend = await createAgentBackend({
    transport: { readable: Readable.toWeb(child.stdout), writable: Writable.toWeb(child.stdin) },
    mounts,
  });
  const pod = await Pod.boot({ backend });
  return { pod, backend, child };
}

async function withPod(fn, mounts) {
  const { pod, backend, child } = await bootAgentPod(mounts);
  try {
    await fn(pod, backend);
  } finally {
    await pod.dispose();
    child.kill();
  }
}

test("hello and exec", { skip }, () =>
  withPod(async (pod, backend) => {
    assert.match(backend.agent, /^webpod-agent /);
    const r = await pod.exec("sh", ["-c", "echo out; echo err >&2; exit 3"]);
    assert.deepEqual(r, { code: 3, signal: null, stdout: "out\n", stderr: "err\n" });
  }));

test("an agent that starts a new session: what waits for the old one fails with AGENT_RESTARTED", async () => {
  // A fake agent: its hello, a spawn it starts (Spawned), then another hello (a new session: it restarted).
  const te = new TextEncoder();
  const frame = (bytes) => { const f = new Uint8Array(4 + bytes.length); new DataView(f.buffer).setUint32(0, bytes.length, true); f.set(bytes, 4); return f; };
  const hello = () => { const name = te.encode("webpod-agent 0.0.0 test"); const b = new Uint8Array(1 + 2 + 4 + name.length); const v = new DataView(b.buffer); v.setUint8(0, 0x81); v.setUint16(1, 1, true); v.setUint32(3, name.length, true); b.set(name, 7); return frame(b); };
  const spawned = (id, pid) => { const b = new Uint8Array(9); const v = new DataView(b.buffer); v.setUint8(0, 0x82); v.setUint32(1, id, true); v.setUint32(5, pid, true); return frame(b); };
  let toSdk;
  const readable = new ReadableStream({ start: (c) => void (toSdk = c) });
  const sent = [];
  const decoder = new FrameDecoder();
  const writable = new WritableStream({ write: (chunk) => { decoder.push(chunk); for (let b = decoder.next(); b; b = decoder.next()) sent.push(b[0]); } });
  toSdk.enqueue(hello());
  const backend = await createAgentBackend({ transport: { readable, writable } });
  const pod = await Pod.boot({ backend });
  const running = pod.exec("sleep", ["60"]);
  while (!sent.includes(0x02)) await new Promise((r) => setTimeout(r, 5));
  toSdk.enqueue(spawned(1, 42));
  toSdk.enqueue(hello());
  await assert.rejects(running, (e) => e instanceof WebPodError && e.code === "AGENT_RESTARTED");
  await assert.rejects(pod.exec("true"), (e) => e.code === "AGENT_RESTARTED");
  await pod.dispose();
});

test("after a Resume, the agent's answer to it is no restart", async () => {
  const te = new TextEncoder();
  const frame = (bytes) => { const f = new Uint8Array(4 + bytes.length); new DataView(f.buffer).setUint32(0, bytes.length, true); f.set(bytes, 4); return f; };
  const hello = () => { const name = te.encode("webpod-agent 0.0.0 test"); const b = new Uint8Array(7 + name.length); const v = new DataView(b.buffer); v.setUint8(0, 0x81); v.setUint16(1, 1, true); v.setUint32(3, name.length, true); b.set(name, 7); return frame(b); };
  const spawned = (id, pid) => { const b = new Uint8Array(9); const v = new DataView(b.buffer); v.setUint8(0, 0x82); v.setUint32(1, id, true); v.setUint32(5, pid, true); return frame(b); };
  const exited = (id, code) => { const b = new Uint8Array(10); const v = new DataView(b.buffer); v.setUint8(0, 0x86); v.setUint32(1, id, true); v.setUint8(5, 0); v.setInt32(6, code, true); return frame(b); };
  let toSdk;
  const readable = new ReadableStream({ start: (c) => void (toSdk = c) });
  const sent = [];
  const decoder = new FrameDecoder();
  const writable = new WritableStream({ write: (chunk) => { decoder.push(chunk); for (let b = decoder.next(); b; b = decoder.next()) sent.push(b[0]); } });
  // The agent's own new session says hello, then answers the Resume with another.
  toSdk.enqueue(hello());
  const backend = await createAgentBackend({ transport: { readable, writable }, resume: true });
  toSdk.enqueue(hello());
  const pod = await Pod.boot({ backend });
  const r = pod.exec("true");
  while (!sent.includes(0x02)) await new Promise((res) => setTimeout(res, 5));
  toSdk.enqueue(spawned(1, 42));
  toSdk.enqueue(exited(1, 0));
  assert.equal((await r).code, 0);
  await pod.dispose();
});

test("env, cwd and pid (RT-013)", { skip }, () =>
  withPod(async (pod) => {
    const r = await pod.exec("sh", ["-c", 'echo "$FOO"; pwd'], { env: { FOO: "a b" }, cwd: "/tmp" });
    assert.equal(r.stdout, "a b\n/tmp\n");
    const p = pod.spawn("true");
    assert.ok((await p.pid) > 0);
    await p.exit;
  }));

test("beforeSpawn holds a spawn and what it is sent meanwhile", { skip }, async () => {
  const child = spawn(bin, ["--stdio"], { stdio: ["pipe", "pipe", "inherit"] });
  let open;
  let calls = 0;
  const backend = await createAgentBackend({
    transport: { readable: Readable.toWeb(child.stdout), writable: Writable.toWeb(child.stdin) },
    beforeSpawn: () => (calls++ === 0 ? new Promise((r) => (open = r)) : Promise.reject(new Error("ignored"))),
  });
  const pod = await Pod.boot({ backend });
  try {
    const p = pod.spawn("cat");
    let started = false;
    void p.pid.then(() => (started = true));
    const w = p.stdin.getWriter();
    const wrote = w.write(new TextEncoder().encode("held")).then(() => w.close());
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(started, false, "not spawned before the gate opens");
    open();
    await wrote;
    const chunks = [];
    for await (const c of p.stdout) chunks.push(...c);
    assert.equal(new TextDecoder().decode(new Uint8Array(chunks)), "held");
    assert.equal((await p.exit).code, 0);
    // A failed gate does not stop the spawn.
    assert.equal((await pod.exec("echo", ["ok"])).stdout, "ok\n");
  } finally {
    await pod.dispose();
    child.kill();
  }
});

test("spawn as another user", { skip }, () =>
  withPod(async (pod) => {
    assert.equal((await pod.exec("id", ["-u"], { user: "nobody" })).stdout.trim() !== "0", true);
    await assert.rejects(pod.spawn("true", [], { user: "no-such-user" }).exit, (e) => e.code === "EINVAL");
  }));

test("spawn failure rejects with ENOENT", { skip }, () =>
  withPod(async (pod) => {
    const p = pod.spawn("/nonexistent/bin");
    await assert.rejects(p.exit, (e) => e instanceof WebPodError && e.code === "ENOENT");
    assert.equal((await pod.exec("true")).code, 0);
  }));

test("kill(signal)", { skip }, () =>
  withPod(async (pod) => {
    const p = pod.spawn("sleep", ["100"]);
    await p.pid;
    await p.kill("SIGTERM");
    assert.deepEqual(await p.exit, { code: null, signal: "SIGTERM" });
  }));

test("killPid: kill(2) in the guest, a spawn's process group, another user's permission (kill)", { skip }, () =>
  withPod(async (pod, backend) => {
    assert.ok(backend.killPid);
    // A shell and the child it waits for: one group, the spawn's.
    const p = pod.spawn("sh", ["-c", "sleep 100 & echo $!; wait"]);
    const reader = p.stdout.getReader();
    let out = "";
    while (!out.endsWith("\n")) out += new TextDecoder().decode((await reader.read()).value);
    const [pid, child] = [await p.pid, Number(out.trim())];
    assert.equal(await backend.killPid(pid, 0, 65534), 1); // EPERM
    assert.equal(await backend.killPid(2147483647, 0, 0), 3); // ESRCH
    assert.equal(await backend.killPid(child, 0, 0), 0);
    assert.equal(await backend.killPid(-pid, 15, 0), 0);
    assert.deepEqual(await p.exit, { code: null, signal: "SIGTERM" });
    for (let i = 0; i < 100 && (await backend.killPid(child, 0, 0)) === 0; i++) await new Promise((r) => setTimeout(r, 20));
    // Gone, or a zombie no one reaps here (kill(2) still finds those): its state says.
    const st = await pod.exec("sh", ["-c", "cat /proc/" + child + "/stat 2>/dev/null | cut -d' ' -f3"]);
    assert.ok(st.stdout.trim() === "" || st.stdout.trim() === "Z", st.stdout);
  }));

test("10 MiB piped stdin (RT-011)", { skip }, () =>
  withPod(async (pod) => {
    const size = 10 * 1024 * 1024;
    const chunk = new Uint8Array(100_000).fill(97);
    let sent = 0;
    const stdin = new ReadableStream({
      pull(c) {
        if (sent >= size) return c.close();
        const n = Math.min(chunk.length, size - sent);
        c.enqueue(chunk.subarray(0, n));
        sent += n;
      },
    });
    const r = await pod.exec("wc", ["-c"], { stdin });
    assert.equal(r.stdout.trim(), String(size));
  }));

test("large output is streamed with backpressure", { skip }, () =>
  withPod(async (pod) => {
    const p = pod.spawn("head", ["-c", "5000000", "/dev/zero"]);
    let n = 0;
    for await (const c of p.stdout) n += c.length;
    assert.equal(n, 5_000_000);
    assert.equal((await p.exit).code, 0);
  }));

test("pty: size, resize, interactive stdin (RT-012)", { skip }, () =>
  withPod(async (pod) => {
    const p = pod.spawn("sh", ["-c", "stty size; read x; stty size; echo got $x"], { pty: { cols: 100, rows: 30 } });
    const reader = p.stdout.getReader();
    let out = "";
    const until = async (s) => {
      const dec = new TextDecoder();
      while (!out.includes(s)) {
        const { done, value } = await reader.read();
        if (done) throw new Error(`EOF before ${s}: ${out}`);
        out += dec.decode(value);
      }
    };
    await until("30 100");
    await p.resize({ cols: 120, rows: 40 });
    const w = p.stdin.getWriter();
    await w.write(new TextEncoder().encode("hey\n"));
    await until("got hey");
    assert.match(out, /40 120/);
    assert.equal((await p.exit).code, 0);
  }));

const scratch = (tag) => `/tmp/webpod-sdk-test-${tag}-${process.pid}-${Math.random().toString(36).slice(2)}`;

test("fs over the agent: files, dirs, links, streaming", { skip }, () =>
  withPod(async (pod) => {
    const root = scratch("fs");
    await pod.fs.mkdir(`${root}/a/b`, { recursive: true });
    await pod.fs.writeFile(`${root}/a/hello.txt`, "hello");
    assert.equal(await pod.fs.readFile(`${root}/a/hello.txt`, "utf8"), "hello");
    // Shared with processes in the guest.
    assert.equal((await pod.exec("cat", [`${root}/a/hello.txt`])).stdout, "hello");

    const big = new Uint8Array(1_500_000).map((_, i) => i % 253);
    const parts = [big.subarray(0, 700_000), big.subarray(700_000)];
    await pod.fs.writeFile(`${root}/big`, new ReadableStream({ pull: (c) => (parts.length ? c.enqueue(parts.shift()) : c.close()) }), { mode: 0o600 });
    assert.deepEqual(await pod.fs.readFile(`${root}/big`), big);
    let streamed = 0;
    for await (const c of pod.fs.createReadStream(`${root}/big`)) streamed += c.length;
    assert.equal(streamed, big.length);
    const st = await pod.fs.stat(`${root}/big`);
    assert.deepEqual([st.type, st.size, st.mode], ["file", big.length, 0o600]);
    assert.equal((await pod.exec("wc", ["-c", `${root}/big`])).stdout.split(" ")[0], String(big.length));

    await pod.fs.chmod(`${root}/big`, 0o640);
    await pod.fs.rename(`${root}/big`, `${root}/a/big`);
    await pod.fs.symlink("big", `${root}/a/link`);
    assert.equal(await pod.fs.readlink(`${root}/a/link`), "big");
    assert.equal((await pod.fs.lstat(`${root}/a/link`)).type, "symlink");
    assert.equal((await pod.fs.stat(`${root}/a/link`)).mode, 0o640);
    assert.deepEqual(await pod.fs.readdir(`${root}/a`), [
      { name: "b", type: "dir" },
      { name: "big", type: "file" },
      { name: "hello.txt", type: "file" },
      { name: "link", type: "symlink" },
    ]);
    await pod.fs.writeFile(`${root}/empty`, new Uint8Array(0));
    assert.equal((await pod.fs.stat(`${root}/empty`)).size, 0);

    await assert.rejects(pod.fs.rm(`${root}/a`), (e) => e.code === "ENOTEMPTY");
    await assert.rejects(pod.fs.readFile(`${root}/nope`), (e) => e instanceof WebPodError && e.code === "ENOENT");
    await pod.fs.rm(`${root}/nope`, { force: true });
    await pod.fs.rm(root, { recursive: true });
    await assert.rejects(pod.fs.stat(root), (e) => e.code === "ENOENT");
  }));

test("fs.watch sees guest-side changes (F7)", { skip }, () =>
  withPod(async (pod) => {
    const root = scratch("watch");
    await pod.fs.mkdir(root);
    const seen = [];
    let wake;
    const watcher = await pod.fs.watch(root, (events) => {
      seen.push(...events);
      wake?.();
    });
    await pod.exec("sh", ["-c", `echo 1 > ${root}/a; mkdir ${root}/sub; sleep 0.1; echo 2 > ${root}/sub/b; rm ${root}/a`]);
    const want = [
      { type: "create", path: `${root}/a` },
      { type: "create", path: `${root}/sub` },
      { type: "create", path: `${root}/sub/b` },
      { type: "delete", path: `${root}/a` },
    ];
    const has = () => want.every((w) => seen.some((s) => s.type === w.type && s.path === w.path));
    const deadline = Date.now() + 5000;
    while (!has() && Date.now() < deadline) await new Promise((r) => (wake = r) && setTimeout(r, 200));
    assert.ok(has(), JSON.stringify(seen));
    await watcher.close();
    await pod.fs.rm(root, { recursive: true });
  }));

test("fs router sends a subtree to its mount", { skip }, async () => {
  const mem = createMemoryBackend().fs;
  await mem.mkdir("/workspace");
  await withPod(async (pod) => {
    await pod.fs.writeFile("/workspace/x.txt", "page side");
    assert.equal(await mem.readFile("/workspace/x.txt", "utf8"), "page side");
    // Outside the mount the agent serves the guest.
    assert.equal((await pod.fs.stat("/tmp")).type, "dir");
    await assert.rejects(pod.fs.rename("/workspace/x.txt", "/tmp/x.txt"), (e) => e.code === "EXDEV");
  }, { "/workspace": mem });
});

test("installCa via the SDK (sysroot)", { skip }, async () => {
  const { mkdirSync, writeFileSync, readFileSync, rmSync } = await import("node:fs");
  const root = scratch("ca");
  mkdirSync(`${root}/etc/ssl/certs`, { recursive: true });
  writeFileSync(`${root}/etc/ssl/certs/ca-certificates.crt`, "SYSTEM\n");
  const pem = "-----BEGIN CERTIFICATE-----\nU0RLVEVTVA==\n-----END CERTIFICATE-----\n";
  const { pod, backend, child } = await bootAgentPod(undefined, { WEBPOD_AGENT_SYSROOT: root });
  try {
    const installed = await backend.installCa(pem);
    assert.deepEqual([installed.bundle, installed.warnings], ["/etc/ssl/certs/ca-certificates.crt", []]);
    assert.deepEqual(await installed.settled, []);
    assert.equal(readFileSync(`${root}/etc/ssl/certs/ca-certificates.crt`, "utf8"), `SYSTEM\n${pem}`);
    assert.equal((await pod.exec("sh", ["-c", "echo $NODE_EXTRA_CA_CERTS"])).stdout, "/etc/webpod/pod-ca.pem\n");
    const refused = await backend.installCa("-----BEGIN PRIVATE KEY-----\n");
    assert.equal(refused.bundle, null);
  } finally {
    await pod.dispose();
    child.kill();
    rmSync(root, { recursive: true, force: true });
  }
});

test("notifyChanges makes guest watchers fire", { skip }, () =>
  withPod(async (pod, backend) => {
    const root = scratch("notify");
    await pod.fs.mkdir(root);
    await pod.fs.writeFile(`${root}/a`, "x");
    const seen = [];
    const watcher = await pod.fs.watch(root, (events) => seen.push(...events));
    // fs-replay: answered once replayed (the watcher above is an inotify mark there).
    assert.equal(await backend.notifyChanges([{ type: "modify", path: `${root}/a` }, { type: "delete", path: `${root}/gone` }]), true);
    const deadline = Date.now() + 5000;
    const has = (type, path) => seen.some((e) => e.type === type && e.path === path);
    while (!(has("modify", `${root}/a`) && has("delete", `${root}/gone`)) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(has("modify", `${root}/a`) && has("delete", `${root}/gone`), JSON.stringify(seen));
    await watcher.close();
    await pod.fs.rm(root, { recursive: true });
  }));

test("mount, reseed via the SDK", { skip }, () =>
  withPod(async (pod, backend) => {
    const target = scratch("mount");
    try {
      await backend.mount("webpod-sdk-test", target, "tmpfs", "size=1m");
    } catch (e) {
      if (e.code === "EPERM") return; // unprivileged sandbox
      throw e;
    }
    assert.match((await pod.exec("cat", ["/proc/mounts"])).stdout, new RegExp(`^webpod-sdk-test ${target} tmpfs`, "m"));
    await pod.exec("umount", [target]);
    await backend.reseed(Date.now()).catch((e) => assert.equal(e.code, "EPERM"));
    await assert.rejects(backend.mount("x", `${target}/y`, "no-such-fs"), (e) => e instanceof WebPodError);
  }));

test("hostListen: the agent holds the port and forwards to the gateway (host-listen)", { skip }, async () => {
  const net = await import("node:net");
  // 127.0.0.2 stands for the guest's address, the gateway is 127.0.0.1 on the same port.
  const { pod, backend, child } = await bootAgentPod(undefined, { WEBPOD_GATEWAY: "127.0.0.1" });
  const gw = net.createServer();
  await new Promise((r) => gw.listen(0, "127.0.0.1", r));
  const port = gw.address().port;
  try {
    assert.ok(backend.hostListen, backend.agent);
    const held = await backend.hostListen.listen("127.0.0.2", port, 0);
    assert.equal(held.port, port);
    assert.deepEqual(await backend.hostListen.listen("127.0.0.2", port, 0), { errno: 98 });
    const got = new Promise((resolve) => gw.once("connection", (s) => s.once("data", (d) => (s.end("pong"), resolve(String(d))))));
    const c = net.connect(port, "127.0.0.2");
    c.end("ping");
    const reply = await new Promise((resolve) => { let s = ""; c.on("data", (d) => (s += d)).on("end", () => resolve(s)); });
    assert.equal(await got, "ping");
    assert.equal(reply, "pong");
    backend.hostListen.unlisten(held.req);
    for (let i = 0; ; i++) {
      const refused = await new Promise((resolve) => net.connect(port, "127.0.0.2").on("connect", function () { this.destroy(); resolve(false); }).on("error", () => resolve(true)));
      if (refused) break;
      assert.ok(i < 100, "still listening");
      await new Promise((r) => setTimeout(r, 20));
    }
  } finally {
    gw.close();
    await pod.dispose();
    child.kill();
  }
});

test("hostListen.connect: the agent connects to the guest's localhost and offers it on a one-time port", { skip }, async () => {
  const net = await import("node:net");
  const { pod, backend, child } = await bootAgentPod(undefined, { WEBPOD_GATEWAY: "127.0.0.1" });
  const server = net.createServer((s) => s.on("data", (d) => s.end("echo " + d)));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const port = server.address().port;
    const offer = await backend.hostListen.connect(port);
    assert.ok(offer.port > 0, JSON.stringify(offer));
    const c = net.connect(offer.port, "127.0.0.1");
    c.write("hi");
    const reply = await new Promise((resolve) => { let s = ""; c.on("data", (d) => (s += d)).on("end", () => resolve(s)); });
    assert.equal(reply, "echo hi");
    server.close();
    await new Promise((r) => setTimeout(r, 50));
    // Nothing there any more: refused.
    assert.deepEqual(await backend.hostListen.connect(port), { errno: 111 });
  } finally {
    server.close();
    await pod.dispose();
    child.kill();
  }
});

test("codec rejects malformed frames", () => {
  const d = new FrameDecoder();
  d.push(new Uint8Array([0, 0, 0, 0]));
  assert.throws(() => d.next(), /bad frame length/);
  assert.throws(() => decodeGuestMsg(new Uint8Array([0x7f])), /unknown message tag/);
  assert.throws(() => decodeGuestMsg(new Uint8Array([0x85, 1, 0])), /truncated/);
  const frame = encodeHostMsg({ type: "closeStdin", id: 7 });
  assert.deepEqual([...frame], [5, 0, 0, 0, 4, 7, 0, 0, 0]);
  // Nothing above a frame is sent: the agent would end the session.
  const many = Array.from({ length: 20000 }, (_, i) => ({ kind: 3, path: `/workspace/node_modules/package-${i}/lib/a-rather-long-module-name-${i}.js` }));
  assert.throws(() => encodeHostMsg({ type: "fsReplay", req: 1, changes: many }), /larger than a frame/);
  // Page changes go in parts well within one, in order.
  const parts = replayParts(many);
  assert.ok(parts.length > 1);
  assert.deepEqual(parts.flat(), many);
  for (const [i, part] of parts.entries()) assert.ok(encodeHostMsg({ type: "fsReplay", req: i, changes: part }).length <= 256 * 1024 + 13);
});

test("notifyChanges of more paths than a frame holds, the session going on", { skip }, () =>
  withPod(async (pod, backend) => {
    // npm ci replacing node_modules on the host: 16k paths in one batch, 1.6 MB; the agent ended the session at it.
    const root = scratch("notify-many");
    const many = Array.from({ length: 20000 }, (_, i) => ({ type: "delete", path: `${root}/node_modules/package-${i}/lib/a-rather-long-module-name-${i}.js` }));
    assert.equal(await backend.notifyChanges(many), true);
    assert.equal((await pod.exec("sh", ["-c", "echo still here"])).stdout, "still here\n");
  }));
