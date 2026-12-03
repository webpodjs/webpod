// wasix-lite's sockets in node, both sides on one thread: the thread's
// imports called directly on a memory of their own, its calls and doorbells answered at once by the process side, whose
// connections are a fake net client the tests drive (what the net Worker would say). Non-blocking sockets only (a
// blocking call would wait for an event this thread cannot deliver meanwhile): the rings, the doorbells, the held data
// of a paused connection, errors, addresses, resolve, the options.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createWasi } from "../src/wasi-preview1.js";
import { wasixSockets } from "../src/wasix-sock.js";
import { wasixNet } from "../src/wasix-net.js";

const E = { AGAIN: 6, ADDRINUSE: 3, CONNREFUSED: 14, CONNRESET: 15, INPROGRESS: 26, NOENT: 44, NOTCONN: 53, NOTSOCK: 57, PIPE: 64 };
const ADDR = 1024, OUT = 2048, IOV = 3072, BUF = 1 << 20;

function setup() {
  const memory = new WebAssembly.Memory({ initial: 64 });
  const hooks = {}, sigpipes = [];
  const w = createWasi({ args: [], env: {}, cwd: "/", fs: {}, hooks, stdio: { read: () => 0, write: () => {}, pipe: "socket" } });
  w.setMemory(memory);
  const conns = [], listens = [];
  const net = {
    connect(address, port, ev) {
      const c = { address, port, ev, written: [], ended: false, closed: false, paused: false };
      c.stream = { write: (b) => c.written.push(Uint8Array.prototype.slice.call(b)), end: () => (c.ended = true), close: () => (c.closed = true), pause: () => (c.paused = true), resume: () => (c.paused = false) };
      conns.push(c);
      return c.stream;
    },
    listen(address, port, onconnection) { const l = { address, port: port || 40000, onconnection, closed: false }; listens.push(l); return { port: l.port, close: () => (l.closed = true) }; },
    lookup: (host, family, cb) => cb(host === "example.com" ? ["198.18.0.7"] : []),
    bye() {},
  };
  let reply = null;
  const side = wasixNet({ net, udp: {}, unix: {}, answer: (id, r) => { reply = r; } });
  const sockets = wasixSockets(w.core, {
    call: (msg) => { reply = null; side.call({ id: 1, ...msg }); return reply; },
    post: (m) => side.message(m),
    interrupt: () => {},
    onPipe: () => sigpipes.push(13),
  });
  Object.assign(hooks, sockets.hooks);
  const p1 = w.imports.wasi_snapshot_preview1, x = sockets.imports;
  const u8 = () => new Uint8Array(memory.buffer), dv = () => new DataView(memory.buffer);
  // __wasi_addr_port_t at ADDR: IPv4 (tag 1, port at 2, bytes at 4), IPv6 (tag 2)
  const addr = (ip, port) => {
    u8().fill(0, ADDR, ADDR + 110);
    if (ip.includes(":")) { u8()[ADDR] = 2; if (ip === "::1") u8()[ADDR + 19] = 1; }
    else { u8()[ADDR] = 1; u8().set(ip.split(".").map(Number), ADDR + 4); }
    dv().setUint16(ADDR + 2, port, true);
    return ADDR;
  };
  const open = (af = 1, type = 1, nonblock = true) => {
    assert.equal(x.sock_open(af, type, 0, OUT), 0);
    const fd = dv().getUint32(OUT, true);
    if (nonblock) assert.equal(p1.fd_fdstat_set_flags(fd, 4), 0);
    return fd;
  };
  // recv into BUF (one iovec): [errno, bytes]
  const recv = (fd, n, flags = 0) => {
    dv().setUint32(IOV, BUF, true); dv().setUint32(IOV + 4, n, true);
    const e = p1.sock_recv(fd, IOV, 1, flags, OUT, OUT + 4);
    return [e, e ? 0 : dv().getUint32(OUT, true)];
  };
  const send = (fd, bytes, via = "sock") => {
    u8().set(bytes, BUF); dv().setUint32(IOV, BUF, true); dv().setUint32(IOV + 4, bytes.length, true);
    const e = via === "fd" ? p1.fd_write(fd, IOV, 1, OUT) : p1.sock_send(fd, IOV, 1, 0, OUT);
    return [e, e ? 0 : dv().getUint32(OUT, true)];
  };
  // poll_oneoff of one subscription (tag 1 read, 2 write), timeout 0: [ready, errno, nbytes, hangup]
  const poll = (fd, tag) => {
    const s = 4096, ev = 4096 + 96;
    u8().fill(0, s, s + 96);
    dv().setBigUint64(s, 7n, true); u8()[s + 8] = tag; dv().setUint32(s + 16, fd, true);
    dv().setBigUint64(s + 48, 0n, true); u8()[s + 56] = 0; dv().setBigUint64(s + 48 + 24, 0n, true);
    assert.equal(p1.poll_oneoff(s, ev, 2, OUT), 0);
    for (let i = 0, n = dv().getUint32(OUT, true); i < n; i++) {
      const e = ev + i * 32;
      if (dv().getBigUint64(e, true) === 7n) return [true, dv().getUint16(e + 8, true), Number(dv().getBigUint64(e + 16, true)), dv().getUint16(e + 24, true)];
    }
    return [false];
  };
  return { x, p1, u8, dv, addr, open, recv, send, poll, conns, listens, sigpipes, hooks };
}
const pattern = (n, k = 7) => Uint8Array.from({ length: n }, (_, i) => (i * k) % 251);

test("a non-blocking connect: EINPROGRESS, poll's FD_WRITE once connected, SO_ERROR 0, its status", () => {
  const t = setup(), fd = t.open();
  assert.equal(t.x.sock_connect(fd, t.addr("198.18.0.7", 80)), E.INPROGRESS);
  assert.deepEqual([t.conns[0].address, t.conns[0].port], ["198.18.0.7", 80]);
  assert.equal(t.poll(fd, 2)[0], false);
  assert.equal(t.x.sock_connect(fd, t.addr("198.18.0.7", 80)), 7); // EALREADY
  t.conns[0].ev.onconnect(0);
  assert.deepEqual(t.poll(fd, 2).slice(0, 2), [true, 0]);
  assert.equal(t.x.sock_get_opt_size(fd, 11, OUT), 0);
  assert.equal(t.dv().getBigUint64(OUT, true), 0n);
  assert.equal(t.x.sock_status(fd, OUT), 0);
  assert.equal(t.u8()[OUT], 1);
  assert.equal(t.x.sock_connect(fd, t.addr("198.18.0.7", 80)), 30); // EISCONN
});

test("poll_oneoff: a socket ready between its first look and the wait is not slept through to the clock's timeout", () => {
  const t = setup(), fd = t.open();
  assert.equal(t.x.sock_connect(fd, t.addr("198.18.0.7", 80)), E.INPROGRESS);
  // the connect ends right after poll's first look at the socket
  const kind = t.hooks.kinds.socket;
  let looks = 0;
  t.hooks.kinds.socket = { ...kind, waiter: (d, tag) => { const w = kind.waiter(d, tag); if (++looks === 1) t.conns[0].ev.onconnect(0); return w; } };
  // FD_WRITE, and a clock of 3 s
  const s = 4096, ev = 4096 + 96;
  t.u8().fill(0, s, s + 96);
  t.dv().setBigUint64(s, 7n, true); t.u8()[s + 8] = 2; t.dv().setUint32(s + 16, fd, true);
  t.dv().setBigUint64(s + 48, 8n, true); t.u8()[s + 56] = 0; t.dv().setBigUint64(s + 48 + 24, 3_000_000_000n, true);
  const t0 = performance.now();
  assert.equal(t.p1.poll_oneoff(s, ev, 2, OUT), 0);
  assert.ok(performance.now() - t0 < 1000, "waited " + Math.round(performance.now() - t0) + " ms");
  assert.equal(t.dv().getUint32(OUT, true), 1);
  assert.equal(t.dv().getBigUint64(ev, true), 7n);
  assert.equal(t.dv().getUint16(ev + 8, true), 0);
  t.hooks.kinds.socket = kind;
});

test("what arrives: past the ring the rest is held, the connection paused, and given at the doorbell a read rings", () => {
  const t = setup(), fd = t.open();
  t.x.sock_connect(fd, t.addr("198.18.0.7", 80));
  const c = t.conns[0];
  c.ev.onconnect(0);
  const data = pattern(600 << 10);
  c.ev.ondata(data);
  assert.equal(c.paused, true);
  assert.equal(t.poll(fd, 1)[2], 256 << 10);
  const got = [];
  for (let e, n; ([e, n] = t.recv(fd, 100000)), !e; ) got.push(t.u8().slice(1 << 20, (1 << 20) + n));
  const all = new Uint8Array(got.reduce((s, b) => s + b.length, 0));
  got.reduce((o, b) => (all.set(b, o), o + b.length), 0);
  assert.equal(all.length, data.length);
  assert.deepEqual(all, data);
  assert.equal(c.paused, false);
  assert.deepEqual(t.recv(fd, 10), [E.AGAIN, 0]);
  // MSG_PEEK leaves it there; EOF after the bytes
  c.ev.ondata(Uint8Array.of(1, 2, 3));
  c.ev.onend();
  assert.deepEqual(t.recv(fd, 10, 1), [0, 3]);
  assert.deepEqual(t.recv(fd, 10), [0, 3]);
  assert.deepEqual(t.poll(fd, 1), [true, 0, 0, 1]);
  assert.deepEqual(t.recv(fd, 10), [0, 0]);
});

test("what goes out: through the 64 KB ring at each doorbell, all of a send; shutdown's FIN; EPIPE after it", () => {
  const t = setup(), fd = t.open();
  t.x.sock_connect(fd, t.addr("198.18.0.7", 80));
  const c = t.conns[0];
  c.ev.onconnect(0);
  const data = pattern(200 << 10, 13);
  assert.deepEqual(t.send(fd, data), [0, data.length]);
  const out = new Uint8Array(c.written.reduce((s, b) => s + b.length, 0));
  c.written.reduce((o, b) => (out.set(b, o), o + b.length), 0);
  assert.deepEqual(out, data);
  assert.equal(t.p1.sock_shutdown(fd, 2), 0);
  assert.equal(c.ended, true);
  assert.deepEqual(t.send(fd, Uint8Array.of(1)), [E.PIPE, 0]);
  assert.deepEqual(t.sigpipes, []);
  assert.deepEqual(t.send(fd, Uint8Array.of(1), "fd"), [E.PIPE, 0]);
  assert.deepEqual(t.sigpipes, [13]);
  assert.equal(t.p1.fd_close(fd), 0);
  assert.equal(c.closed, true);
});

test("a reset: ECONNRESET at the next recv, then EPIPE; a refused connect: poll's error, SO_ERROR once", () => {
  const t = setup(), fd = t.open();
  t.x.sock_connect(fd, t.addr("198.18.0.7", 80));
  t.conns[0].ev.onconnect(0);
  t.conns[0].ev.onerror(-104);
  assert.deepEqual(t.recv(fd, 10), [E.CONNRESET, 0]);
  assert.deepEqual(t.send(fd, Uint8Array.of(1)), [E.PIPE, 0]);
  const r = t.open();
  assert.equal(t.x.sock_connect(r, t.addr("127.0.0.1", 9)), E.INPROGRESS);
  t.conns[1].ev.onerror(-111);
  assert.deepEqual(t.poll(r, 2).slice(0, 2), [true, E.CONNREFUSED]);
  t.x.sock_get_opt_size(r, 11, OUT);
  assert.equal(t.dv().getBigUint64(OUT, true), BigInt(E.CONNREFUSED));
  t.x.sock_get_opt_size(r, 11, OUT);
  assert.equal(t.dv().getBigUint64(OUT, true), 0n);
});

test("listen and accept: the backlog, the peer, a connection to its own listener has the client's port", () => {
  const t = setup(), l = t.open();
  assert.equal(t.x.sock_bind(l, t.addr("127.0.0.1", 0)), 0);
  assert.equal(t.x.sock_addr_local(l, ADDR), 0);
  const port = t.dv().getUint16(ADDR + 2, true);
  assert.ok(port >= 32768 && port < 61000, String(port));
  assert.equal(t.x.sock_listen(l, 8), 0);
  assert.equal(t.listens[0].port, port);
  assert.equal(t.p1.sock_accept(l, 0, OUT), E.AGAIN);
  // another socket of the process on that port: EADDRINUSE
  const other = t.open();
  assert.equal(t.x.sock_bind(other, t.addr("0.0.0.0", port)), E.ADDRINUSE);
  // its own connection, then the net Worker's accept of it
  const c = t.open();
  t.x.sock_connect(c, t.addr("127.0.0.1", port));
  t.x.sock_addr_local(c, ADDR);
  const cport = t.dv().getUint16(ADDR + 2, true);
  const fake = { written: [] };
  t.listens[0].onconnection({ address: "127.0.0.1", port: 33333 }, (ev) => { fake.ev = ev; return { write: (b) => fake.written.push(b), end() {}, close() {}, pause() {}, resume() {} }; });
  assert.equal(t.poll(l, 1)[2], 1);
  assert.equal(t.x.sock_accept_v2(l, 0, OUT, ADDR), 0);
  assert.equal(t.dv().getUint16(ADDR + 2, true), cport);
  fake.ev.ondata(Uint8Array.of(9, 8, 7));
  const s = t.dv().getUint32(OUT, true);
  assert.deepEqual(t.recv(s, 10), [0, 3]);
});

test("resolve: the net Worker's lookup; nothing found is ENOENT; an IPv6 literal is its own", () => {
  const t = setup(), host = (h) => { t.u8().set(new TextEncoder().encode(h), 8192); return [8192, h.length]; };
  assert.equal(t.x.resolve(...host("example.com"), 0, 9000, 4, OUT), 0);
  assert.equal(t.dv().getUint32(OUT, true), 1);
  assert.deepEqual([...t.u8().slice(9000, 9006)], [1, 0, 198, 18, 0, 7]);
  assert.equal(t.x.resolve(...host("nosuch.test"), 0, 9000, 4, OUT), E.NOENT);
  assert.equal(t.x.resolve(...host("::1"), 0, 9000, 4, OUT), 0);
  assert.deepEqual([t.u8()[9000], t.u8()[9017]], [2, 1]);
});

test("what is not a socket, the options, an IPv6 socket's addresses", () => {
  const t = setup();
  assert.equal(t.x.sock_status(1, OUT), E.NOTSOCK);
  assert.equal(t.x.sock_status(99, OUT), 8);
  const fd = t.open(1, 1, false);
  assert.equal(t.x.sock_addr_peer(fd, ADDR), E.NOTCONN);
  for (const opt of [3, 12, 2]) {
    assert.equal(t.x.sock_get_opt_flag(fd, opt, OUT), 0);
    assert.equal(t.u8()[OUT], 0);
    assert.equal(t.x.sock_set_opt_flag(fd, opt, 1), 0);
    t.x.sock_get_opt_flag(fd, opt, OUT);
    assert.equal(t.u8()[OUT], 1);
  }
  assert.equal(t.x.sock_set_opt_flag(fd, 6, 1), 58); // SO_BROADCAST: ENOTSUP
  assert.equal(t.x.sock_set_opt_flag(fd, 5, 1), 50); // IPV6_V6ONLY on an IPv4 socket: ENOPROTOOPT
  t.x.sock_get_opt_size(fd, 25, OUT);
  assert.equal(t.dv().getBigUint64(OUT, true), 1n);
  const six = t.open(2);
  assert.equal(t.x.sock_bind(six, t.addr("::1", 0)), 0);
  t.x.sock_addr_local(six, ADDR);
  assert.equal(t.u8()[ADDR], 2);
  assert.equal(t.u8()[ADDR + 19], 1);
});
