import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { Pod } from "../dist/index.js";
import { CookieJar } from "../dist/net/cookies.js";
import { createMemoryBackend } from "../dist/testing/index.js";

const boot = (net) => Pod.boot({ backend: createMemoryBackend({ net }) });

// A net Worker with an HTTP service that sets and echoes cookies (port 8000), and a WebSocket server (port 8080).
function mockNet() {
  const seen = [];
  const sockets = [];
  const sink = {
    openPort(port) {
      const reply = (m, t) => port.postMessage(m, t ?? []);
      const bytes = (b) => { const c = Uint8Array.from(b).buffer; reply({ t: "data", chunk: c }, [c]); };
      let req = null;
      let ws = null;
      port.onmessage = ({ data: m }) => {
        if (m.t === "http") req = m;
        else if (m.t === "end" && req) {
          seen.push(req);
          const headers = [["content-type", "text/plain"]];
          if (req.target.startsWith("/login")) headers.push(["set-cookie", "sid=abc; Path=/; HttpOnly; SameSite=Lax"], ["set-cookie", "scoped=1; Path=/api"], ["set-cookie", "gone=1; Max-Age=0"], ["set-cookie", "sec=1; Secure"]);
          if (req.target.startsWith("/logout")) headers.push(["set-cookie", "sid=; Max-Age=0; Path=/"]);
          reply({ t: "head", status: req.target.startsWith("/login") ? 303 : 200, statusText: "OK", headers });
          bytes(Buffer.from(req.headers.find(([n]) => n === "cookie")?.[1] ?? ""));
          reply({ t: "end" });
        } else if (m.t === "connect") {
          if (m.port !== 8080) return reply({ t: "reset" });
          ws = { buf: Buffer.alloc(0), open: false, frames: [], port };
          sockets.push(ws);
          reply({ t: "connected" });
        } else if (m.t === "data" && ws) {
          ws.buf = Buffer.concat([ws.buf, Buffer.from(m.chunk)]);
          serve(ws, bytes, reply);
        } else if ((m.t === "close" || m.t === "abort") && ws) {
          ws.ended = m.t;
        }
      };
      port.start();
    },
  };
  return { sink, seen, sockets };
}

const frame = (op, payload, fin = true) => {
  const p = Buffer.from(payload);
  const b0 = (fin ? 0x80 : 0) | op;
  let head;
  if (p.length < 126) head = Buffer.from([b0, p.length]);
  else if (p.length < 65536) head = Buffer.from([b0, 126, p.length >> 8, p.length & 0xff]);
  else { head = Buffer.alloc(10); head[0] = b0; head[1] = 127; head.writeBigUInt64BE(BigInt(p.length), 2); }
  return Buffer.concat([head, p]);
};

// The server side of RFC 6455: the handshake, then each client frame (masked) is checked and answered.
function serve(ws, bytes, reply) {
  if (!ws.open) {
    const end = ws.buf.indexOf("\r\n\r\n");
    if (end < 0) return;
    const lines = ws.buf.subarray(0, end).toString().split("\r\n");
    ws.buf = ws.buf.subarray(end + 4);
    ws.request = lines;
    const get = (n) => lines.find((l) => l.toLowerCase().startsWith(n + ":"))?.slice(n.length + 1).trim();
    const key = get("sec-websocket-key");
    const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    const path = lines[0].split(" ")[1];
    if (path === "/refuse") { bytes(Buffer.from("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n")); return; }
    const proto = get("sec-websocket-protocol")?.split(",")[0].trim();
    bytes(Buffer.from("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + (path === "/badaccept" ? "x" : accept) + "\r\n" + (proto ? "Sec-WebSocket-Protocol: " + proto + "\r\n" : "") + "Set-Cookie: ws=1\r\n\r\n"));
    ws.open = true;
    // A greeting in two fragments, then a ping.
    bytes(Buffer.concat([frame(1, "cookie=", false), frame(0, get("cookie") ?? "")]));
    bytes(frame(9, "p"));
  }
  for (;;) {
    const b = ws.buf;
    if (b.length < 2) return;
    assert.equal(b[1] & 0x80, 0x80, "client frames are masked");
    let len = b[1] & 0x7f, at = 2;
    if (len === 126) { len = b.readUInt16BE(2); at = 4; } else if (len === 127) { len = Number(b.readBigUInt64BE(2)); at = 10; }
    if (b.length < at + 4 + len) return;
    const mask = b.subarray(at, at + 4);
    const payload = Buffer.from(b.subarray(at + 4, at + 4 + len)).map((x, i) => x ^ mask[i & 3]);
    ws.buf = b.subarray(at + 4 + len);
    const op = b[0] & 0x0f;
    ws.frames.push({ op, payload: Buffer.from(payload) });
    if (op === 1 || op === 2) bytes(frame(op, payload));
    else if (op === 8) { bytes(frame(8, payload)); reply({ t: "closed" }); }
  }
}

const next = (ws, type) => new Promise((resolve) => ws.addEventListener(type, resolve, { once: true }));

test("cookie jar: host and port, path, expiry, Secure (RFC 6265)", () => {
  let now = 1_000_000;
  const jar = new CookieJar(() => now);
  jar.store("http://127.0.0.1:7860/", ["a=1; Path=/", "b=2; Path=/api", "c=3; Max-Age=10", "d=4; Secure", "e=5; Max-Age=0", "bad", "=x"]);
  jar.store("http://127.0.0.1:7860/api/x/y", ["f=6"]);
  assert.equal(jar.header("http://127.0.0.1:7860/"), "a=1; c=3");
  assert.equal(jar.header("http://127.0.0.1:7860/api/remote.mux"), "b=2; a=1; c=3");
  assert.equal(jar.header("http://127.0.0.1:7860/apis"), "a=1; c=3");
  assert.equal(jar.header("http://127.0.0.1:7860/api/x/z"), "f=6; b=2; a=1; c=3");
  assert.equal(jar.header("https://127.0.0.1:7860/"), "a=1; c=3", "d was set over http: dropped");
  assert.equal(jar.header("http://127.0.0.1:7861/"), undefined, "another port");
  assert.equal(jar.header("http://localhost:7860/"), undefined, "another host");
  now += 11_000;
  assert.equal(jar.header("http://127.0.0.1:7860/"), "a=1");
  jar.store("http://127.0.0.1:7860/", ["a=; Max-Age=0; Path=/"]);
  assert.equal(jar.header("http://127.0.0.1:7860/"), undefined);
  jar.store("https://127.0.0.1:7860/", ["s=1; Secure"]);
  assert.equal(jar.header("https://127.0.0.1:7860/"), "s=1");
  assert.equal(jar.header("http://127.0.0.1:7860/x"), undefined, "a Secure cookie goes to https only");
  jar.clear();
  assert.equal(jar.header("https://127.0.0.1:7860/"), undefined);
});

test("pod.fetch keeps the cookies the pod's servers set and sends them back", async () => {
  const { sink, seen } = mockNet();
  const pod = await boot(sink);
  const login = await pod.fetch("http://127.0.0.1:8000/login?token=t", { redirect: "manual" });
  assert.equal(login.status, 303);
  assert.equal(login.headers.get("set-cookie"), null, "not on the Response");
  assert.equal(await login.text(), "");
  assert.equal(await (await pod.fetch("http://127.0.0.1:8000/x")).text(), "sid=abc");
  assert.equal(await (await pod.fetch("http://127.0.0.1:8000/api/y", { method: "POST", body: "{}" })).text(), "scoped=1; sid=abc");
  assert.equal(await (await pod.fetch("http://localhost:8000/x")).text(), "", "another host");
  assert.equal(pod.net.cookies.header("http://127.0.0.1:8000/"), "sid=abc");
  await (await pod.fetch("http://127.0.0.1:8000/logout")).text();
  assert.equal(await (await pod.fetch("http://127.0.0.1:8000/x")).text(), "");
  assert.equal(seen.filter((r) => r.headers.filter(([n]) => n === "cookie").length > 1).length, 0, "one Cookie header");
  await pod.dispose();
});

test("pod.net.webSocket: handshake with the pod's cookies, messages, fragments, ping, close (RFC 6455)", async () => {
  const { sink, sockets } = mockNet();
  const pod = await boot(sink);
  // The cookies of the WebSocket server's host and port (its HTTP routes').
  await (await pod.fetch("http://127.0.0.1:8080/login", { redirect: "manual" })).text();
  const ws = pod.net.webSocket("ws://127.0.0.1:8080/api/remote.mux?x=1", ["mux", "other"], { headers: { Origin: "http://127.0.0.1:8080" } });
  assert.equal(ws.readyState, WebSocket.CONNECTING);
  assert.throws(() => ws.send("early"), { name: "InvalidStateError" });
  const opened = next(ws, "open");
  const greeting = next(ws, "message");
  await opened;
  assert.equal(ws.readyState, WebSocket.OPEN);
  assert.equal(ws.protocol, "mux");
  const s = sockets[0];
  assert.match(s.request[0], /^GET \/api\/remote\.mux\?x=1 HTTP\/1\.1$/);
  // (as pod.fetch's requests say, the net Worker's: a server sees one authority, however the page names the loopback)
  assert.ok(s.request.includes("Host: localhost:8080"));
  assert.ok(s.request.includes("Origin: http://127.0.0.1:8080"));
  assert.equal((await greeting).data, "cookie=scoped=1; sid=abc");
  assert.equal(pod.net.cookies.header("http://127.0.0.1:8080/api/remote.mux"), "scoped=1; ws=1; sid=abc", "the handshake's Set-Cookie is kept (for /api: its URL's directory)");
  // The ping is answered.
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(s.frames.find((f) => f.op === 10)?.payload.toString(), "p");
  // Text, binary (ArrayBuffer and Blob), in order.
  ws.binaryType = "arraybuffer";
  const got = [];
  ws.onmessage = (e) => got.push(typeof e.data === "string" ? e.data : Buffer.from(e.data).toString("hex"));
  ws.send("héllo");
  ws.send(new Blob([new Uint8Array([1, 2])]));
  ws.send(new Uint8Array([3, 4]));
  ws.send("x".repeat(70_000));
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(got.slice(0, 3), ["héllo", "0102", "0304"]);
  assert.equal(got[3].length, 70_000);
  // Close: the client's frame, the server's answer, a clean close.
  const closed = next(ws, "close");
  ws.close(4000, "bye");
  assert.equal(ws.readyState, WebSocket.CLOSING);
  const e = await closed;
  assert.equal(e.code, 4000);
  assert.equal(e.reason, "bye");
  assert.equal(e.wasClean, true);
  assert.equal(ws.readyState, WebSocket.CLOSED);
  const close = s.frames.find((f) => f.op === 8);
  assert.equal(close.payload.readUInt16BE(0), 4000);
  assert.throws(() => ws.close(1001), { name: "InvalidAccessError" });
  await pod.dispose();
});

test("pod.net.webSocket fails as a WebSocket does: refused, a bad answer, nothing listening, another URL", async () => {
  const { sink } = mockNet();
  const pod = await boot(sink);
  for (const url of ["ws://127.0.0.1:8080/refuse", "ws://127.0.0.1:8080/badaccept", "ws://127.0.0.1:9/"]) {
    const ws = pod.net.webSocket(url);
    const errored = next(ws, "error");
    const e = await next(ws, "close");
    await errored;
    assert.equal(e.code, 1006, url);
    assert.equal(e.wasClean, false, url);
    assert.equal(ws.readyState, WebSocket.CLOSED, url);
  }
  assert.throws(() => pod.net.webSocket("wss://127.0.0.1:8080/"), { code: "EINVAL" });
  assert.throws(() => pod.net.webSocket("ws://example.com/"), { code: "EINVAL" });
  assert.throws(() => pod.net.webSocket("ws://127.0.0.1:8080/", ["a", "a"]), { code: "EINVAL" });
  assert.throws(() => pod.net.webSocket("ws://127.0.0.1:8080/", [], { headers: { Cookie: "x" } }), { code: "EINVAL" });
  await pod.dispose();
});
