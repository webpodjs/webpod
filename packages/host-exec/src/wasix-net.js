// wasix-lite's sockets, the process side (stage 3, docs/design/wasix-lite.md §2.3, §4.1): a WASIX program's
// sockets (wasix-sock.js, on its wasm thread) as a host node process has them, on the light Worker that is its process
// (wasi-worker.js): a connection is the net Worker's host connection (net-client.js: the pod's routes, egress mode, CORS
// proxy, relay and deny rules), a listen the controller's (it asks the agent to hold the port in the guest), a datagram
// socket udp-socket.js's (the pod's loopback, between host processes), a unix socket unix-socket.js's (between host
// processes). The thread's calls are answered at once; what comes later goes into the socket's rings and
// its status word (SEQ bumped, notified: the thread waits on it). What arrives is written into rx as it has room, the
// rest held (the connection paused meanwhile: net-client.js then holds it unacknowledged and the net Worker's window
// throttles the sender) until the thread's doorbell says it read some; tx is taken at each doorbell and written out.
import { PipeReader, PipeWriter } from "./pipe.js";
import { SEQ, STATE, ERR, ACCEPTQ, BELL, WANT, ST, DGRAM_HEADER } from "./wasix-sock.js";

// Linux's errnos (negative, libuv's: net-client.js, udp-socket.js, unix-socket.js) as WASI's.
const ERRNO = { [-1]: 63, [-2]: 44, [-13]: 2, [-22]: 28, [-95]: 58, [-98]: 3, [-99]: 4, [-101]: 40, [-104]: 15, [-110]: 73, [-111]: 14, [-113]: 23, [-125]: 11 };
const wasiErrno = (e) => (typeof e === "number" && e < 0 ? ERRNO[e] ?? 29 : 29);
const E = { AGAIN: 6, INVAL: 28, NETUNREACH: 40, NOTSUP: 58 };
const END = null;
const TX_CHUNK = 64 << 10;
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/**
 * @param o.net netClient(...) (null without the net Worker: no TCP), o.udp udpClient(...), o.unix unixClient(...),
 *   o.answer(id, reply) a call's answer (wasi-worker.js), o.iface the guest's NIC's address (a connection's local one),
 * o.onEvent() after a socket's state or rings changed
 * @returns {{ handles(op): boolean, call(x), message(x), onController(m), bye() }}
 */
export function wasixNet(o) {
  const socks = new Map(); // sid -> the thread's socket
  // A connection of this process to its own listener (the loopback, one of its ports): its client, until the accept it
  // comes as (the net Worker hands them over in order). The two ends know each other's ports as Linux's do (CPython's
  // socketpair checks them), and a close of one resets the other once it sends (the peer's RST).
  const listeners = new Map(); // port -> a listening socket
  const selfConnects = new Map(); // port -> [client, ...]
  const txBuf = new Uint8Array(TX_CHUNK);
  const bump = (e) => { if (!e.st) return; Atomics.add(e.st, SEQ, 1); Atomics.notify(e.st, SEQ); o.onEvent?.(); };
  const setState = (e, v) => { if (!e.st) return; Atomics.store(e.st, STATE, v); bump(e); };
  // The buffers the thread made for a socket (its first call, or an accept's).
  const rings = (e, x) => Object.assign(e, { st: new Int32Array(x.st), rx: new PipeWriter(x.rx), tx: new PipeReader(x.tx) });
  const entry = (x) => {
    let e = socks.get(x.sid);
    if (!e && x.st) {
      e = rings({ sid: x.sid, dgram: x.kind === "dgram", unix: x.af === "unix", queue: [], paused: false, stream: null }, x);
      socks.set(x.sid, e);
    }
    return e;
  };

  // ---- what arrives: into rx as it has room, the rest held with the connection paused ----
  const pump = (e) => {
    if (!e.rx) return;
    while (e.queue.length) {
      const c = e.queue[0];
      if (c === END) { e.queue.shift(); e.rx.close(); continue; }
      Atomics.store(e.st, WANT, 1);
      const n = e.rx.writeSync(c, true);
      // (its reader gone: closed, or shut for reading: what comes is dropped)
      if (n === -2) { e.queue.length = 0; break; }
      if (n < 0) break;
      if (n < c.length) { e.queue[0] = c.subarray(n); break; }
      e.queue.shift();
    }
    if (!e.queue.length) Atomics.store(e.st, WANT, 0);
    const hold = e.queue.length > 0;
    if (hold !== e.paused && e.stream) { e.paused = hold; hold ? e.stream.pause() : e.stream.resume(); }
    bump(e);
  };
  const give = (e, chunk) => { e.queue.push(chunk); if (e.queue.length === 1) pump(e); };
  const fail = (e, uv) => {
    if (e.closed) return;
    unSelf(e);
    if (e.st) Atomics.store(e.st, ERR, wasiErrno(uv));
    const connected = !e.st || Atomics.load(e.st, STATE) === ST.CONNECTED;
    e.queue.length = 0;
    e.rx?.close();
    e.stream = null;
    e.failed = true;
    setState(e, connected ? ST.CLOSED : ST.FAILED);
  };
  // A connection's events (net-client.js's, unix-socket.js's).
  const events = (e) => ({
    onconnect: (status) => (status ? fail(e, status) : setState(e, ST.CONNECTED)),
    ondata: (bytes) => give(e, bytes),
    onend: () => give(e, END),
    onerror: (errno) => fail(e, errno),
  });
  // ---- what goes out: tx, at each doorbell (a unix connection's window: the rest once it took some) ----
  const drain = (e) => {
    if (!e.stream || e.held || !e.tx) return;
    for (;;) {
      const n = e.tx.read(txBuf, true);
      if (n > 0) {
        if (e.unix) {
          if (e.stream.write(txBuf.subarray(0, n), () => { e.held = false; drain(e); bump(e); })) { e.held = true; break; }
        } else e.stream.write(txBuf.subarray(0, n));
        // (to a peer of this process's that closed: its RST)
        if (e.peerGone) return fail(e, -104);
        continue;
      }
      // shut for writing (the thread closed tx): FIN, once
      if (n === 0 && !e.ended) { e.ended = true; e.stream.end(); }
      break;
    }
  };
  // A datagram: one record, if rx has room for it (else it is dropped, as a full socket buffer drops it).
  const datagram = (e, data, from) => {
    if (!e.rx || e.rx.readerClosed()) return;
    const rec = new Uint8Array(DGRAM_HEADER + data.length), dv = new DataView(rec.buffer);
    dv.setUint32(0, data.length, true);
    const v4 = IPV4.exec(from.address);
    rec[4] = v4 ? 4 : 6;
    dv.setUint16(6, from.port, true);
    if (v4) rec.set(v4.slice(1).map(Number), 8);
    else rec.set(ip6Bytes(from.address), 8);
    rec.set(data, DGRAM_HEADER);
    if (e.rx.free() < rec.length) return;
    e.rx.writeSync(rec, true);
    bump(e);
  };

  // ---- a listening socket: its connections attached at once (paused: held until accepted) ----
  const accepted = (l, peer, attach) => {
    const mine = l.unix ? null : selfConnects.get(l.local.port)?.shift();
    if (mine) peer = { address: mine.local.address, port: mine.local.port };
    const local = l.unix ? l.local : { address: /^(0\.0\.0\.0|::)$/.test(l.local.address) ? "127.0.0.1" : l.local.address, port: l.local.port };
    const c = { dgram: false, unix: l.unix, queue: [], paused: true, stream: null, peer, local };
    if (mine) { c.pair = mine; mine.pair = c; }
    c.stream = attach(events(c));
    c.stream.pause();
    l.backlog.push(c);
    Atomics.add(l.st, ACCEPTQ, 1);
    bump(l);
  };
  const unSelf = (e) => { for (const q of selfConnects.values()) { const i = q.indexOf(e); if (i >= 0) q.splice(i, 1); } };
  const close = (e) => {
    if (e.closed) return;
    drain(e);
    e.closed = true;
    socks.delete(e.sid);
    unSelf(e);
    if (e.pair && !e.pair.closed) e.pair.peerGone = true;
    if (e.server && listeners.get(e.local?.port) === e) listeners.delete(e.local.port);
    e.server?.close();
    for (const c of e.backlog?.splice(0) ?? []) c.stream?.close();
    e.stream?.close();
    if (e.usid !== undefined) o.udp.close(e.usid);
  };

  const ops = {
    "sock-bind"(x, e) {
      if (e.unix) {
        const r = o.unix.bind(x.path);
        if (r.error) return { errno: wasiErrno(r.error) };
        e.key = r.key;
        return {};
      }
      const r = o.udp.bind({ family: x.family, address: x.address, port: x.port, reuse: !!x.reuse, v6only: !!x.v6only }, (data, from) => datagram(e, data, from));
      if (r.error) return { errno: wasiErrno(r.error) };
      e.usid = r.sid;
      return { port: r.port };
    },
    "sock-listen"(x, e) {
      e.backlog = [];
      if (e.unix) {
        const r = o.unix.listen(e.key, (attach) => accepted(e, { family: "unix", path: "" }, attach));
        if (r.error) return { errno: wasiErrno(r.error) };
        e.server = r;
        setState(e, ST.LISTENING);
        return {};
      }
      if (!o.net) return { errno: E.NOTSUP };
      const r = o.net.listen(x.address, x.port, (peer, attach) => accepted(e, { address: peer.address, port: peer.port }, attach));
      if (!r) return { errno: E.NOTSUP };
      if (r.error) return { errno: wasiErrno(r.error) };
      e.server = r;
      e.local = { address: x.address, port: r.port };
      listeners.set(r.port, e);
      setState(e, ST.LISTENING);
      return { port: r.port };
    },
    "sock-accept"(x, l) {
      const c = l.backlog?.shift();
      if (!c) return { errno: E.AGAIN };
      Atomics.sub(l.st, ACCEPTQ, 1);
      rings(c, x.accepted);
      c.sid = x.accepted.sid;
      socks.set(c.sid, c);
      if (c.failed) { Atomics.store(c.st, ERR, 15); setState(c, ST.CLOSED); }
      else { setState(c, ST.CONNECTED); c.paused = false; c.stream.resume(); }
      return { peer: c.peer, local: c.local };
    },
    "sock-connect"(x, e) {
      setState(e, ST.CONNECTING);
      if (e.unix) {
        o.unix.connect(x.path, (status, attach) => {
          if (e.closed) return;
          if (status) return fail(e, status);
          e.stream = attach(events(e));
          e.stream.resume();
          setState(e, ST.CONNECTED);
        });
        return {};
      }
      if (!o.net) { setState(e, ST.NONE); return { errno: E.NETUNREACH }; }
      e.local = { address: /^127\./.test(x.address) ? "127.0.0.1" : o.iface ?? "0.0.0.0", port: 32768 + Math.floor(Math.random() * 28232) };
      if (/^127\./.test(x.address) && listeners.has(x.port)) { const q = selfConnects.get(x.port) ?? []; q.push(e); selfConnects.set(x.port, q); }
      e.stream = o.net.connect(x.address, x.port, events(e));
      return { local: e.local };
    },
  };

  return {
    handles: (op) => op === "resolve" || op in ops,
    /** A call of the thread's: its answer, at once (resolve's once the net Worker answered). */
    call(x) {
      if (x.op === "resolve") {
        if (!o.net) return o.answer(x.id, IPV4.test(x.host) ? { addresses: [x.host] } : x.host === "localhost" ? { addresses: ["127.0.0.1"] } : { errno: 44 });
        return o.net.lookup(x.host, 4, (addresses) => o.answer(x.id, { addresses }));
      }
      const e = entry(x);
      if (!e) return o.answer(x.id, { errno: E.INVAL });
      let r;
      try { r = ops[x.op](x, e); } catch (err) { r = { errno: wasiErrno(err?.errno) }; }
      o.answer(x.id, r);
    },
    /** The thread's messages: a doorbell, a close, a datagram. */
    message(x) {
      const e = socks.get(x.sid);
      if (!e) return;
      if (x.type === "sock-bell") {
        Atomics.store(e.st, BELL, 0);
        drain(e);
        pump(e);
      } else if (x.type === "sock-close") close(e);
      else if (x.type === "sock-send-to" && e.usid !== undefined) o.udp.send(e.usid, x.family, x.address, x.port, x.data);
    },
    /** The controller's messages for its sockets (udp-message, unix-*). */
    onController(m) {
      if (m.type === "udp-message") o.udp.onMessage(m);
      else o.unix.onMessage(m);
    },
    /** The process ends: its sockets close (what the thread wrote goes first). */
    bye() {
      for (const e of [...socks.values()]) close(e);
      o.unix.bye();
      o.udp.bye();
      o.net?.bye();
    },
  };
}

// An IPv6 address's 16 bytes (a datagram's sender).
function ip6Bytes(a) {
  const v4 = /^::ffff:(\d+)\.(\d+)\.(\d+)\.(\d+)$/i.exec(a);
  if (v4) return [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 255, 255, ...v4.slice(1).map(Number)];
  const [h, t = ""] = a.split("::"), head = h ? h.split(":") : [], tail = t ? t.split(":") : [];
  const g = a.includes("::") ? [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail] : head;
  return g.flatMap((x) => { const n = parseInt(x, 16) || 0; return [n >> 8, n & 255]; });
}
