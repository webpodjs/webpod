// SDK <-> real webpod-agent over --stdio. Needs `cargo build -p webpod-agent` (or WEBPOD_AGENT_BIN).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Pod, WebPodError, createAgentBackend } from "../dist/index.js";
import { FrameDecoder, decodeGuestMsg, encodeHostMsg } from "../dist/agent/protocol.js";

const bin = process.env.WEBPOD_AGENT_BIN ?? fileURLToPath(new URL("../../../target/debug/webpod-agent", import.meta.url));
const skip = existsSync(bin) ? false : `agent binary not built: ${bin}`;

async function bootAgentPod() {
  const child = spawn(bin, ["--stdio"], { stdio: ["pipe", "pipe", "inherit"] });
  const backend = await createAgentBackend({
    transport: { readable: Readable.toWeb(child.stdout), writable: Writable.toWeb(child.stdin) },
  });
  const pod = await Pod.boot({ backend });
  return { pod, backend, child };
}

async function withPod(fn) {
  const { pod, backend, child } = await bootAgentPod();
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

test("env, cwd and pid (RT-013)", { skip }, () =>
  withPod(async (pod) => {
    const r = await pod.exec("sh", ["-c", 'echo "$FOO"; pwd'], { env: { FOO: "a b" }, cwd: "/tmp" });
    assert.equal(r.stdout, "a b\n/tmp\n");
    const p = pod.spawn("true");
    assert.ok((await p.pid) > 0);
    await p.exit;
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

test("codec rejects malformed frames", () => {
  const d = new FrameDecoder();
  d.push(new Uint8Array([0, 0, 0, 0]));
  assert.throws(() => d.next(), /bad frame length/);
  assert.throws(() => decodeGuestMsg(new Uint8Array([0x7f])), /unknown message tag/);
  assert.throws(() => decodeGuestMsg(new Uint8Array([0x85, 1, 0])), /truncated/);
  const frame = encodeHostMsg({ type: "closeStdin", id: 7 });
  assert.deepEqual([...frame], [5, 0, 0, 0, 4, 7, 0, 0, 0]);
});
