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

test("pod.net.on: the guest's listeners from the agent (listen-watch): listen, then close when the process ends; listening() once", { skip }, () =>
  withPod(async (pod, backend) => {
    assert.match(backend.agent, /(^|\s)listen-watch(\s|$)/);
    const p = pod.spawn("node", ["-e", "require('net').createServer().listen(0, '127.0.0.1', function () { console.log(this.address().port) })"]);
    const reader = p.stdout.getReader();
    const port = Number(new TextDecoder().decode((await reader.read()).value).trim());
    const pid = await p.pid;
    // asked once, without a watch
    const once = await pod.net.listening();
    assert.deepEqual(once.find((e) => e.port === port), { port, address: "127.0.0.1", runner: "guest", pid, command: once.find((e) => e.port === port)?.command });
    assert.match(once.find((e) => e.port === port).command, /^\S*node -e /);
    const seen = [];
    const offs = ["listen", "close"].map((type) => pod.net.on(type, (e) => e.port === port && seen.push([type, e.runner, e.pid])));
    const until = async (f) => { for (const end = Date.now() + 10000; !f() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 20)); };
    await until(() => seen.length === 1);
    assert.deepEqual(seen, [["listen", "guest", pid]]);
    p.kill("SIGTERM");
    await p.exit;
    await until(() => seen.length === 2);
    assert.deepEqual(seen[1], ["close", "guest", pid]);
    offs.forEach((off) => off());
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
    if (process.getuid?.() === 0) {
      assert.equal((await pod.exec("id", ["-u"], { user: "nobody" })).stdout.trim() !== "0", true);
    } else {
      await assert.rejects(pod.exec("id", ["-u"], { user: "nobody" }), (e) => e instanceof WebPodError && e.code === "EPERM");
    }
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

test("output nothing reads does not hold a guest process; a reader that does not read does", { skip }, () =>
  withPod(async (pod) => {
    const MiB = 1 << 20;
    const deadline = (p, ms) => {
      let timer;
      return Promise.race([p, new Promise((r) => (timer = setTimeout(() => r("waits"), ms)))]).finally(() => clearTimeout(timer));
    };
    const warn = console.warn;
    console.warn = () => {};
    try {
      const p = pod.spawn("head", ["-c", "5000000", "/dev/zero"]);
      assert.deepEqual(await deadline(p.exit, 10000), { code: 0, signal: null, dropped: { stdout: 5000000 - MiB, stderr: 0 } });
      let n = 0;
      for await (const c of p.stdout) n += c.length;
      assert.equal(n, MiB);
      // stdout read, stderr not: stderr does not hold it.
      const q = pod.spawn("sh", ["-c", "head -c 3000000 /dev/zero >&2; echo out"]);
      assert.equal(await new Response(q.stdout).text(), "out\n");
      assert.deepEqual(await deadline(q.exit, 10000), { code: 0, signal: null, dropped: { stdout: 0, stderr: 3000000 - MiB } });
    } finally {
      console.warn = warn;
    }
    // A reader that does not read: the process waits (outputBuffer, then the agent's window and the pipe), then goes on.
    const r = pod.spawn("sh", ["-c", "head -c 3000000 /dev/zero; echo done >&2"]);
    const reader = r.stdout.getReader();
    const err = new Response(r.stderr).text();
    assert.equal(await deadline(r.exit, 500), "waits");
    let n = 0;
    for (let x = await reader.read(); !x.done; x = await reader.read()) n += x.value.length;
    assert.equal(n, 3000000);
    assert.equal(await err, "done\n");
    assert.deepEqual(await r.exit, { code: 0, signal: null });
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

test("hostUnix: a guest program reaches a host listener's path, a host connect a guest program's socket (host-unix)", { skip }, async () => {
  const net = await import("node:net");
  const { mkdtempSync, statSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "webpod-hu-"));
  const { pod, backend, child } = await bootAgentPod();
  const events = (conn) => {
    const got = [];
    conn.onmessage = (m) => got.push(m.type === "data" ? ["data", new TextDecoder().decode(m.data)] : m.type === "ack" ? ["ack", m.bytes] : [m.type]);
    return got;
  };
  const until = async (pred) => { for (let i = 0; i < 400 && !pred(); i++) await new Promise((r) => setTimeout(r, 5)); assert.ok(pred(), "timed out"); };
  try {
    assert.ok(backend.hostUnix, backend.agent);
    const path = join(dir, "ipc.sock");
    const conns = [];
    const l = await backend.hostUnix.listen(path, 0, 0, 0o077, (c) => conns.push(c));
    assert.ok(l.req > 0, JSON.stringify(l));
    assert.equal(statSync(path).mode & 0o777, 0o700);
    // A guest program (a client here) connects: its bytes, its end; the host's back.
    const client = net.connect(path);
    await until(() => conns.length === 1);
    const got = events(conns[0]);
    client.write("ping");
    await until(() => got.length >= 1);
    assert.deepEqual(got[0], ["data", "ping"]);
    conns[0].ack(4);
    const back = new Promise((resolve) => { let s = ""; client.on("data", (d) => (s += d)).on("end", () => resolve(s)); });
    conns[0].write(new TextEncoder().encode("pong"));
    conns[0].end();
    assert.equal(await back, "pong");
    await until(() => got.some((e) => e[0] === "ack"));
    client.end();
    await until(() => got.some((e) => e[0] === "end"));
    // The same path again: a guest program holds it now.
    assert.deepEqual(await backend.hostUnix.listen(path, 0, 0, 0, () => {}), { errno: 98 });
    backend.hostUnix.unlisten(l.req);
    await until(() => { try { statSync(path); return false; } catch { return true; } });
    // A host process connects to a guest program's socket.
    const server = net.createServer((s) => s.on("data", (d) => s.end("echo " + d)));
    const spath = join(dir, "app.sock");
    await new Promise((r) => server.listen(spath, r));
    const r = await backend.hostUnix.connect(spath, 0, 0);
    assert.ok(r.conn, JSON.stringify(r));
    const out = events(r.conn);
    r.conn.write(new TextEncoder().encode("hi"));
    await until(() => out.some((e) => e[0] === "end"));
    assert.deepEqual(out.filter((e) => e[0] !== "ack"), [["data", "echo hi"], ["end"]]);
    r.conn.close();
    server.close();
    assert.deepEqual(await backend.hostUnix.connect(join(dir, "none.sock"), 0, 0), { errno: 2 });
  } finally {
    await pod.dispose();
    child.kill();
  }
});

//: a fake agent with `rejoin`: its frames, and what the SDK sends it (by tag, with the body).
function fakeAgent(features = "rejoin resync resume-hello host-exec host-listen fs-replay") {
  const te = new TextEncoder();
  const frame = (bytes) => { const f = new Uint8Array(4 + bytes.length); new DataView(f.buffer).setUint32(0, bytes.length, true); f.set(bytes, 4); return f; };
  const hello = (session, extra = "") => { const name = te.encode(`webpod-agent 0.0.0 ${features} session=${session}${extra}`); const b = new Uint8Array(7 + name.length); const v = new DataView(b.buffer); v.setUint8(0, 0x81); v.setUint16(1, 1, true); v.setUint32(3, name.length, true); b.set(name, 7); return frame(b); };
  const spawned = (id, pid) => { const b = new Uint8Array(9); const v = new DataView(b.buffer); v.setUint8(0, 0x82); v.setUint32(1, id, true); v.setUint32(5, pid, true); return frame(b); };
  const caInstalled = (req) => { const bundle = te.encode("/etc/ssl/certs/ca-certificates.crt"); const b = new Uint8Array(1 + 4 + 1 + 4 + bundle.length + 4); const v = new DataView(b.buffer); v.setUint8(0, 0x8a); v.setUint32(1, req, true); v.setUint8(5, 1); v.setUint32(6, bundle.length, true); b.set(bundle, 10); v.setUint32(10 + bundle.length, 0, true); return frame(b); };
  const listening = (req, port) => { const b = new Uint8Array(11); const v = new DataView(b.buffer); v.setUint8(0, 0x95); v.setUint32(1, req, true); v.setInt32(5, 0, true); v.setUint16(9, port, true); return frame(b); };
  const fsUnit = (req) => { const b = new Uint8Array(6); const v = new DataView(b.buffer); v.setUint8(0, 0x88); v.setUint32(1, req, true); v.setUint8(5, 1); return frame(b); };
  let toSdk;
  const readable = new ReadableStream({ start: (c) => void (toSdk = c) });
  const sent = [];
  const decoder = new FrameDecoder();
  const writable = new WritableStream({ write: (chunk) => { decoder.push(chunk); for (let b = decoder.next(); b; b = decoder.next()) sent.push(b.slice()); } });
  const u32 = (b, at) => new DataView(b.buffer, b.byteOffset).getUint32(at, true);
  const until = async (pred) => { for (let i = 0; i < 400 && !pred(); i++) await new Promise((r) => setTimeout(r, 5)); assert.ok(pred(), "timed out"); };
  return { hello, spawned, caInstalled, listening, fsUnit, frame, sent, u32, until, transport: { readable, writable }, push: (f) => toSdk.enqueue(f) };
}

test("host-unix: a guest connection's bytes before its listener's onmessage wait for it; the agent's next session binds the listeners again and ends the connections", async () => {
  const a = fakeAgent("rejoin host-unix");
  a.push(a.hello("00000000000000a1"));
  const backend = await createAgentBackend({ transport: a.transport, onLog: () => {} });
  const msg = (tag, ...u32s) => { const b = new Uint8Array(1 + 4 * u32s.length); const v = new DataView(b.buffer); v.setUint8(0, tag); u32s.forEach((n, i) => v.setUint32(1 + 4 * i, n, true)); return a.frame(b); };
  const data = (conn, text) => { const t = new TextEncoder().encode(text); const b = new Uint8Array(9 + t.length); const v = new DataView(b.buffer); v.setUint8(0, 0x9c); v.setUint32(1, conn, true); v.setUint32(5, t.length, true); b.set(t, 9); return a.frame(b); };
  const conns = [];
  const listen = backend.hostUnix.listen("/tmp/x.sock", 1000, 1000, 0o22, (c) => conns.push(c));
  await a.until(() => a.sent.some((b) => b[0] === 0x23));
  const req = a.u32(a.sent.find((b) => b[0] === 0x23), 1);
  // Its answer, a connection and its first bytes in one read: none lost.
  const both = [msg(0x99, req, 0), msg(0x9a, req, 7), data(7, "early")];
  const chunk = new Uint8Array(both.reduce((n, f) => n + f.length, 0));
  both.reduce((at, f) => (chunk.set(f, at), at + f.length), 0);
  a.push(chunk);
  assert.deepEqual(await listen, { req });
  await a.until(() => conns.length === 1);
  const got = [];
  conns[0].onmessage = (m) => got.push(m.type === "data" ? new TextDecoder().decode(m.data) : m.type);
  assert.deepEqual(got, ["early"]);
  // A connection to a listener the host does not know: closed.
  a.push(msg(0x9a, 999, 8));
  await a.until(() => a.sent.some((b) => b[0] === 0x29 && a.u32(b, 1) === 8));
  // The agent restarts: the connection ends, the listener is bound again under its request.
  const before = a.sent.length;
  a.push(a.hello("00000000000000b2"));
  await a.until(() => got.includes("close"));
  await a.until(() => a.sent.slice(before).some((b) => b[0] === 0x23));
  const again = a.sent.slice(before).find((b) => b[0] === 0x23);
  assert.equal(a.u32(again, 1), req);
  // (its writes after the close go nowhere)
  conns[0].write(new Uint8Array(3));
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(!a.sent.slice(before).some((b) => b[0] === 0x26));
  await backend.dispose();
});

test("the agent's next session gets the pod CA, HostExecInfo, the held ports and the watches again", async () => {
  const a = fakeAgent();
  a.push(a.hello("00000000000000a1"));
  const logs = [];
  const booting = createAgentBackend({ transport: a.transport, caCertificate: "-----BEGIN CERTIFICATE-----\nX\n", onLog: (l, t) => logs.push(t) });
  await a.until(() => a.sent.some((b) => b[0] === 0x09));
  // The first answer is a Rejoin naming the session, then the CA.
  const rejoin1 = a.sent.find((b) => b[0] === 0x21);
  assert.equal(Buffer.from(rejoin1.subarray(3, 11)).readBigUInt64LE(0).toString(16), "a1");
  a.push(a.caInstalled(a.u32(a.sent.find((b) => b[0] === 0x09), 1)));
  const backend = await booting;
  const events = [];
  backend.onAgentRestart((e) => events.push(e));
  let sessions = 0;
  backend.hostMode.onSession(() => sessions++);
  // A held port, host mode's info, a watch, and a process.
  const listen = backend.hostListen.listen("0.0.0.0", 0, 1000);
  await a.until(() => a.sent.some((b) => b[0] === 0x18));
  const listenReq = a.u32(a.sent.find((b) => b[0] === 0x18), 1);
  a.push(a.listening(listenReq, 5173));
  assert.deepEqual(await listen, { req: listenReq, port: 5173 });
  await backend.hostMode.send({ type: "hostExecInfo", runners: ["node"], mounts: ["/workspace"], excludes: [] });
  const seen = [];
  const watching = backend.fs.watch("/srv", (evs) => seen.push(...evs));
  await a.until(() => a.sent.some((b) => b[0] === 0x08));
  a.push(a.fsUnit(a.u32(a.sent.find((b) => b[0] === 0x08), 1)));
  await watching;
  const p = backend.spawn({ command: "sleep", args: ["60"] });
  await a.until(() => a.sent.some((b) => b[0] === 0x02));
  a.push(a.spawned(1, 42));
  assert.equal(await p.pid, 42);
  // The agent restarts.
  const before = a.sent.length;
  a.push(a.hello("00000000000000b2"));
  await assert.rejects(p.exit, (e) => e instanceof WebPodError && e.code === "AGENT_RESTARTED");
  await a.until(() => a.sent.length >= before + 5);
  const again = a.sent.slice(before);
  assert.deepEqual(again.map((b) => b[0]), [0x21, 0x09, 0x11, 0x18, 0x08]);
  assert.equal(Buffer.from(again[0].subarray(3, 11)).readBigUInt64LE(0).toString(16), "b2");
  // The port under its request, as held (5173, not 0).
  assert.equal(a.u32(again[3], 1), listenReq);
  assert.equal(new DataView(again[3].buffer, again[3].byteOffset).getUint16(again[3].length - 6, true), 5173);
  assert.deepEqual(seen, [{ type: "overflow", path: "/srv" }]);
  assert.deepEqual(events, [{ session: 2, ended: 1, final: false, reason: "the guest agent restarted: the processes it ran have ended" }]);
  assert.equal(sessions, 1);
  assert.equal(backend.session, 2);
  assert.ok(logs.some((t) => /new session \(2\): 1 process/.test(t)), logs.join("\n"));
  // The pod goes on: a spawn after it is sent.
  backend.spawn({ command: "true", args: [] });
  await a.until(() => a.sent.slice(before).some((b) => b[0] === 0x02));
  await backend.dispose();
});

test("an agent that restarts 4 times within a minute, or as another agent, ends the connection", async () => {
  for (const last of ["storm", "other"]) {
    const a = fakeAgent();
    a.push(a.hello("0000000000000001"));
    const backend = await createAgentBackend({ transport: a.transport, onLog: () => {} });
    const events = [];
    backend.onAgentRestart((e) => events.push(e));
    if (last === "storm") for (const s of ["2", "3", "4", "5"]) a.push(a.hello(`000000000000000${s}`));
    else a.push(fakeAgent("rejoin other").hello("0000000000000002"));
    await a.until(() => events.some((e) => e.final));
    assert.equal(events.filter((e) => !e.final).length, last === "storm" ? 3 : 0);
    assert.match(events.at(-1).reason, last === "storm" ? /keeps restarting \(4 times within a minute\)/ : /as another agent/);
    await assert.rejects(backend.spawn({ command: "true", args: [] }).exit, (e) => e.code === "AGENT_RESTARTED");
    await backend.dispose();
  }
});

test("the agent's Hello answering a Resume says so: no restart, whenever it comes", async () => {
  const a = fakeAgent();
  // The agent's own new session first, output of the snapshot's session, then the answer to the Resume.
  a.push(a.hello("0000000000000001"));
  const backend = await createAgentBackend({ transport: a.transport, resume: true, onLog: () => {} });
  const events = [];
  backend.onAgentRestart((e) => events.push(e));
  a.push(a.spawned(7, 70));
  a.push(a.hello("0000000000000001", " resumed"));
  a.push(a.hello("0000000000000002"));
  await a.until(() => events.length > 0);
  assert.deepEqual(events.map((e) => [e.session, e.final]), [[2, false]]);
  await backend.dispose();
});

test("a zero-length frame is a broken stream unless it is the preamble of an agent after a dead one", async () => {
  const zeros = (n) => new Uint8Array(n);
  // Without `resync`, or zeros not up to a Hello: PROTOCOL, as before.
  for (const [features, tail] of [["rejoin", (a) => a.hello("0000000000000002")], ["rejoin resync", () => new Uint8Array([9, 9, 9, 9, 9, 9])]]) {
    const a = fakeAgent(features);
    a.push(a.hello("0000000000000001"));
    const backend = await createAgentBackend({ transport: a.transport, onLog: () => {} });
    const p = backend.spawn({ command: "sleep", args: ["1"] });
    a.push(zeros(8));
    a.push(tail(a));
    await assert.rejects(p.exit, (e) => e.code === "PROTOCOL");
    await backend.dispose();
  }
  // The preamble after a frame cut short (its header and a few bytes), then the Hello: a new session.
  const a = fakeAgent();
  a.push(a.hello("0000000000000001"));
  const logs = [];
  const backend = await createAgentBackend({ transport: a.transport, onLog: (l, t) => logs.push(t) });
  const events = [];
  backend.onAgentRestart((e) => events.push(e));
  a.push(new Uint8Array([0x10, 0x00, 0x01, 0x00, 0x84, 1, 0, 0]));
  a.push(zeros((1 << 20) + 8));
  a.push(a.hello("0000000000000002"));
  await a.until(() => events.length > 0);
  assert.deepEqual(events.map((e) => [e.session, e.final]), [[2, false]]);
  // 65552 bytes of body, 4 there: 65548 zeros completed it.
  assert.ok(logs.some((t) => t === "the agent's stream resynced: a frame the last agent process cut short (65548 zero bytes completed it; it did not decode), then the preamble of the next agent process (983036 zero bytes) skipped"), logs.join("\n"));
  // One that decodes once completed (an Output of the last session's process), and none cut: the preamble alone.
  for (const [cut, want] of [[[12, 0, 0, 0, 0x84, 1, 0, 0, 0, 1, 2, 0], /cut short \(4 zero bytes completed it; what it carried went to the last session\), then the preamble of the next agent process \(1048580 zero bytes\)/], [[], /resynced: the preamble of the next agent process \(1048584 zero bytes\) skipped/]]) {
    const before = events.length;
    a.push(new Uint8Array(cut));
    a.push(zeros((1 << 20) + 8));
    a.push(a.hello(`000000000000000${3 + before}`));
    await a.until(() => events.length > before);
    assert.ok(logs.some((t) => want.test(t)), logs.join("\n"));
  }
  await backend.dispose();
});

test("the pod goes on with the agent's next session after the agent is killed", { skip }, async () => {
  const { mkdirSync, writeFileSync, readFileSync, rmSync } = await import("node:fs");
  const state = scratch("restart");
  mkdirSync(`${state}/w`, { recursive: true });
  const env = { ...process.env, WEBPOD_AGENT_STATE: state };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // pod-init's loop over one port: the next agent process gets the same streams.
  let toSdk;
  const readable = new ReadableStream({ start: (c) => void (toSdk = c) });
  let child;
  const start = () => {
    const c = spawn(bin, ["--stdio"], { stdio: ["pipe", "pipe", "inherit"], env });
    c.stdin.on("error", () => {});
    c.stdout.on("data", (d) => c === child && toSdk.enqueue(new Uint8Array(d)));
    child = c;
  };
  start();
  const writable = new WritableStream({ write: (chunk) => new Promise((res) => child.stdin.write(chunk, () => res())) });
  const logs = [];
  const backend = await createAgentBackend({ transport: { readable, writable }, onLog: (l, t) => logs.push(t) });
  const pod = await Pod.boot({ backend });
  const events = [];
  pod.on("agent-restart", (e) => events.push(e));
  const seen = [];
  const watcher = await pod.fs.watch(`${state}/w`, (evs) => seen.push(...evs));
  const running = pod.exec("sh", ["-c", `sleep 100 & echo $! > ${state}/bg; wait`]);
  let bg = 0;
  while (!(bg = Number(readFileSync(`${state}/bg`, { encoding: "utf8", flag: "a+" }).trim()))) await sleep(10);
  const a = child;
  a.kill("SIGKILL");
  await new Promise((r) => a.once("exit", r));
  // What a dying agent may leave: a frame cut short.
  toSdk.enqueue(new Uint8Array([0x10, 0x00, 0x01, 0x00, 0x84, 1, 0, 0]));
  start();
  await assert.rejects(running, (e) => e instanceof WebPodError && e.code === "AGENT_RESTARTED");
  while (!events.length) await sleep(10);
  assert.deepEqual(events.map((e) => [e.session, e.ended, e.final]), [[2, 1, false]]);
  assert.equal((await pod.exec("echo", ["again"])).stdout, "again\n");
  // The last agent's sh and its sleep: ended by the next agent process.
  let gone = false;
  for (let i = 0; i < 100 && !gone; i++) {
    let stat = "";
    try {
      stat = readFileSync(`/proc/${bg}/stat`, "utf8");
    } catch (e) {
      if (e.code !== "ENOENT" && e.code !== "ESRCH") throw e;
    }
    gone = !/^\d+ \([^)]*\) [^Z]/.test(stat);
    if (!gone) await sleep(20);
  }
  assert.ok(gone, "the last session's sleep still runs");
  // The watch goes on in the new session, after an overflow.
  assert.deepEqual(seen, [{ type: "overflow", path: `${state}/w` }]);
  writeFileSync(`${state}/w/f`, "x");
  while (!seen.some((e) => e.path === `${state}/w/f`)) await sleep(10);
  assert.ok(logs.some((t) => /resynced: a frame the last agent process cut short/.test(t)), logs.join("\n"));
  await watcher.close();
  await pod.dispose();
  child.kill();
  rmSync(state, { recursive: true, force: true });
});

test("fs-watched: the agent's answer that nothing watches holds for a second, the page's changes still sent; an older agent's does not count", async () => {
  for (const features of ["rejoin fs-replay fs-watched", "rejoin fs-replay"]) {
    const a = fakeAgent(features);
    a.push(a.hello("00000000000000a1"));
    const backend = await createAgentBackend({ transport: a.transport, onLog: () => {} });
    const result = (req, message) => {
      const m = new TextEncoder().encode(message);
      const b = new Uint8Array(13 + m.length);
      const v = new DataView(b.buffer);
      v.setUint8(0, 0x8c);
      v.setUint32(1, req, true);
      v.setInt32(5, 0, true);
      v.setUint32(9, m.length, true);
      b.set(m, 13);
      return a.frame(b);
    };
    const replays = () => a.sent.filter((b) => b[0] === 0x10);
    const answer = async (n, message) => {
      await a.until(() => replays().length === n);
      a.push(result(a.u32(replays()[n - 1], 1), message));
    };
    const known = features.includes("fs-watched");
    const first = backend.notifyChanges([{ type: "create", path: "/workspace/a" }]);
    await answer(1, "unwatched");
    assert.equal(await first, true);
    assert.equal(backend.unwatched(), known, features);
    // Sent all the same: a watcher that started since gets it.
    const second = backend.notifyChanges([{ type: "create", path: "/workspace/b" }]);
    await answer(2, "");
    assert.equal(await second, true);
    assert.equal(backend.unwatched(), false, "an ordinary answer: something watches");
    if (known) {
      const third = backend.notifyChanges([{ type: "create", path: "/workspace/c" }]);
      await answer(3, "unwatched");
      await third;
      assert.equal(backend.unwatched(), true);
      await new Promise((r) => setTimeout(r, 1100));
      assert.equal(backend.unwatched(), false, "a second later: unknown again");
    }
    await backend.dispose();
  }
});
