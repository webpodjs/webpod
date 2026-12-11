// wasix-lite's sockets (stage 3, docs/design/wasix-lite.md §2.3, §4.1): wasix_32v1's sock_* and resolve, and
// preview 1's sock_accept, sock_recv, sock_send and sock_shutdown, on a WASIX program's wasm thread. A socket is an open
// file description of kind "socket" (createWasi's hooks.kinds): fd_read and fd_write are its recv and send, dup shares
// it, poll_oneoff waits for it. Its bytes are in two rings of its own (pipe.js's), which this thread reads and writes
// itself: rx what arrived (the process side writes it from its connection's events; a datagram as a record, its sender
// in a header of DGRAM_HEADER bytes), tx what goes out (the process side takes it at a doorbell, a sock-bell message this
// thread posts after a write: WebKit loses cross-Worker waitAsync wake-ups, a message it does not). Its state is a word
// of the process side's (st: SEQ bumped at each event, STATE, ERR the pending error, ACCEPTQ the connections a listening
// socket has waiting; BELL: a doorbell is on its way; WANT: the process side holds bytes rx had no room for, a doorbell
// once some are read), which this thread waits on in slices, its signals looked at between them (proc.interrupt: EINTR,
// or the wait goes on). The rest is a call (proc.call's channel) the process side (wasix-net.js) answers at once:
// connect, bind, listen, accept, resolve. This thread makes each socket's SharedArrayBuffers, sent with its first call (a
// thread that waits cannot take messages); a connection accepted gets the ones its accept sent.
// Its connections are the net Worker's host connections (net-client.js: the pod's routes and deny rules), its listens the
// controller's and the agent's, its datagrams udp-socket.js's (the pod's loopback between host processes), its unix
// sockets unix-socket.js's (between host processes): what a host node process has.
import { PipeReader, PipeWriter, waitGC } from "./pipe.js";
import { loopback } from "./udp-socket.js";

/** The status word's slots (Int32), and STATE's values. */
export const SEQ = 0, STATE = 1, ERR = 2, ACCEPTQ = 3, BELL = 4, WANT = 5, STATUS_BYTES = 32;
export const ST = { NONE: 0, CONNECTING: 1, CONNECTED: 2, FAILED: 3, LISTENING: 4, CLOSED: 5 };
/** A datagram's record in rx: u32 its length, u8 the sender's family (4, 6), u8 0, u16 its port, 16 bytes its address. */
export const DGRAM_HEADER = 24;
/** A connection's rings: what arrives (Linux's default receive buffer is 128 KiB), what goes out. */
export const RX_BYTES = 256 << 10, TX_BYTES = 64 << 10;
// WASI's errnos (wasi-preview1.js has some; these are the sockets').
const E = { SUCCESS: 0, ACCES: 2, ADDRINUSE: 3, ADDRNOTAVAIL: 4, AFNOSUPPORT: 5, AGAIN: 6, ALREADY: 7, BADF: 8, CONNREFUSED: 14, CONNRESET: 15, DESTADDRREQ: 17, INPROGRESS: 26, INTR: 27, INVAL: 28, IO: 29, ISCONN: 30, MSGSIZE: 35, NETUNREACH: 40, NOENT: 44, NOPROTOOPT: 50, NOTCONN: 53, NOTSOCK: 57, NOTSUP: 58, PIPE: 64, PROTONOSUPPORT: 66 };
// __wasi_sock_option_t's.
const OPT = { REUSE_PORT: 1, REUSE_ADDR: 2, NO_DELAY: 3, ONLY_V6: 5, BROADCAST: 6, LISTENING: 10, LAST_ERROR: 11, KEEP_ALIVE: 12, LINGER: 13, RECV_BUF_SIZE: 15, SEND_BUF_SIZE: 16, RECV_TIMEOUT: 19, SEND_TIMEOUT: 20, CONNECT_TIMEOUT: 21, ACCEPT_TIMEOUT: 22, TTL: 23, TYPE: 25, PROTO: 26 };
const FLAGS = { [OPT.REUSE_PORT]: "reuseport", [OPT.REUSE_ADDR]: "reuseaddr", [OPT.NO_DELAY]: "nodelay", [OPT.ONLY_V6]: "v6only", [OPT.KEEP_ALIVE]: "keepalive" };
const SIZES = { [OPT.RECV_BUF_SIZE]: "rcvbuf", [OPT.SEND_BUF_SIZE]: "sndbuf", [OPT.TTL]: "ttl" };
const TIMES = new Set([OPT.LINGER, OPT.RECV_TIMEOUT, OPT.SEND_TIMEOUT, OPT.CONNECT_TIMEOUT, OPT.ACCEPT_TIMEOUT]);
// sock_recv's ri_flags, ro_flags; sock_send's si_flags; sock_shutdown's.
const RECV_PEEK = 1, RECV_WAITALL = 2, RECV_TRUNC = 4, RECV_DONTWAIT = 8, RO_TRUNCATED = 1, SEND_DONTWAIT = 1, SHUT_RD = 1, SHUT_WR = 2;
const STREAM = 1, DGRAM = 2;
const FAMILY = { 1: "inet4", 2: "inet6", 3: "unix" };
/** Its waits' slices: a signal is seen within one. */
const SLICE_MS = 50;
/** A datagram's largest payload (IPv4's). */
const DGRAM_MAX = 65507;

// Addresses: IPv4 dotted, IPv6 as RFC 5952 writes it (an IPv4-mapped one ::ffff:a.b.c.d).
const parse4 = (a) => { const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(a ?? ""); const b = m?.slice(1).map(Number); return b && b.every((x) => x < 256) ? b : null; };
const parse6 = (a) => {
  if (typeof a !== "string" || !a.includes(":")) return null;
  let s = a.replace(/%.*$/, "");
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(s), tail = v4 ? parse4(v4[1]) : null;
  if (v4 && !tail) return null;
  if (tail) s = s.slice(0, -v4[1].length) + ((tail[0] << 8) | tail[1]).toString(16) + ":" + ((tail[2] << 8) | tail[3]).toString(16);
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const part = (h) => (h ? h.split(":") : []);
  const head = part(halves[0]), rest = halves.length === 2 ? part(halves[1]) : [];
  const fill = 8 - head.length - rest.length;
  if (halves.length === 1 ? head.length !== 8 : fill < 1) return null;
  const groups = [...head, ...Array(halves.length === 2 ? fill : 0).fill("0"), ...rest];
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return null;
  return groups.flatMap((g) => { const n = parseInt(g, 16); return [n >> 8, n & 255]; });
};
const show6 = (b) => {
  if (b.slice(0, 10).every((x) => !x) && b[10] === 255 && b[11] === 255) return "::ffff:" + b.slice(12).join(".");
  const g = Array.from({ length: 8 }, (_, i) => (b[2 * i] << 8) | b[2 * i + 1]);
  let at = -1, len = 0;
  for (let i = 0; i < 8; ) { let j = i; while (j < 8 && !g[j]) j++; if (j - i > len && j - i > 1) { at = i; len = j - i; } i = j > i ? j : i + 1; }
  const hex = (x) => x.map((n) => n.toString(16)).join(":");
  return at < 0 ? hex(g) : hex(g.slice(0, at)) + "::" + hex(g.slice(at + len));
};
/** Where a connection of this family goes on the net Worker (IPv4): a v4 address, ::1's loopback, a mapped one's. */
const v4of = (a) => (parse4(a) ? a : a === "::1" ? "127.0.0.1" : /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(a)?.[1] ?? null);
/** A port of Linux's ephemeral range (ip_local_port_range: 32768 to 60999). */
const anyPort = () => 32768 + Math.floor(Math.random() * 28232);
const wildcard = (a) => a === "0.0.0.0" || a === "::";

/**
 * @param core createWasi(...).core
 * @param proc { call(msg, interruptible) -> reply (the process side's, wasi-worker.js), post(msg, transfer) to the
 *   process side, interrupt() (a wait's signals: throws EINTR's { wasi }), onPipe() (SIGPIPE) }; or, on the process side
 * of a program with threads (core.async), post() alone: its calls and waits are yielded (createWasi's o.async)
 * @returns {{ imports: object, hooks: object, gens: object }} wasix_32v1's socket imports (wasixLite's proc.imports),
 *   createWasi's hooks: kinds.socket and preview 1's sock_*, and the calls that can wait as generators (core.async's)
 */
export function wasixSockets(core, proc) {
  const { u8, dv, str, get, install, lowest, run } = core;
  const async = !!core.async, now = core.now ?? (() => performance.now());
  const te = new TextEncoder();
  const u32 = (p, v) => dv().setUint32(p, v >>> 0, true);
  const fail = (e) => { throw { wasi: e }; };
  let nextSid = 0;
  // This process's stream sockets bound to a port (bind, listen): a bind to one of theirs is EADDRINUSE, as Linux's
  // (but with SO_REUSEADDR on both, neither listening; SO_REUSEPORT on both). Another process's: its listen says so.
  const bound = new Set();
  const taken = (s, address, port) => [...bound].some((o) => o !== s && o.local.port === port && (o.local.address === address || wildcard(o.local.address) || wildcard(address)) && !(s.opts.reuseport && o.opts.reuseport) && (o.listening || !(s.opts.reuseaddr && o.opts.reuseaddr)));
  const ephemeral = (s, address) => { let p; do p = anyPort(); while (taken(s, address, p)); return p; };

  // ---- a socket ----
  const make = (af, type) => {
    const stSab = new SharedArrayBuffer(STATUS_BYTES), rxSab = PipeWriter.create(RX_BYTES), txSab = PipeWriter.create(TX_BYTES);
    return {
      sid: ++nextSid, af, type, st: new Int32Array(stSab), rx: new PipeReader(rxSab), tx: new PipeWriter(txSab), sabs: { st: stSab, rx: rxSab, tx: txSab },
      reg: false, local: null, peer: null, connecting: false, connected: false, failed: false, listening: false, rdShut: false, wrShut: false,
      opts: { reuseaddr: false, reuseport: false, nodelay: false, keepalive: false, v6only: false, rcvbuf: RX_BYTES, sndbuf: TX_BYTES, ttl: 64, times: {} },
    };
  };
  // A call about s: its buffers go with the first (the process side keeps them).
  function* call(s, msg, interruptible = false) {
    const m = { sid: s.sid, ...msg };
    if (!s.reg) Object.assign(m, s.sabs, { kind: s.type === DGRAM ? "dgram" : "stream", af: s.af });
    const r = async ? yield { call: m, interruptible } : proc.call(m, interruptible);
    s.reg = true;
    return r;
  }
  const sockOf = (fd) => { const d = get(fd); if (!d) fail(E.BADF); if (d.kind !== "socket") fail(E.NOTSOCK); return d; };
  const bell = (s) => { if (s.reg && !Atomics.exchange(s.st, BELL, 1)) proc.post({ type: "sock-bell", sid: s.sid }); };
  // After a read: the process side holds more for rx.
  const took = (s) => { if (Atomics.load(s.st, WANT) && Atomics.exchange(s.st, WANT, 0)) proc.post({ type: "sock-bell", sid: s.sid }); };
  // What the process side said since (a connect's end), into the socket's flags; the error stays for SO_ERROR. (One that
  // was reset since is connected: its error comes with the next recv or send.)
  const refresh = (s) => {
    if (!s.connecting) return;
    const state = Atomics.load(s.st, STATE);
    if (state === ST.CONNECTING) return;
    s.connecting = false;
    if (state === ST.FAILED) s.failed = true; else s.connected = true;
  };
  // Its reading side shut (sock_shutdown's SHUT_RD): by this thread, or by another of the program's (each thread has
  // its own s; the rx ring's reader end, closed, is theirs in common).
  const rdShut = (s) => s.rdShut || (s.rdShut = s.rx.gone());
  const deadline = (s, opt) => { const t = s.opts.times[opt]; return t ? now() + Number(t) / 1e6 : Infinity; };
  // Waits until ready() (true), or the deadline (false); a signal the program handled ends it with EINTR (async: the
  // wait yielded, EINTR thrown in).
  function* wait(s, ready, end = Infinity) {
    for (;;) {
      const q = Atomics.load(s.st, SEQ);
      if (ready()) return true;
      const left = end - now();
      if (left <= 0) return false;
      if (async) { yield { ready, end }; continue; }
      waitGC(s.st, SEQ, q, Math.min(left, SLICE_MS));
      proc.interrupt();
    }
  }
  // The bytes of iovs ([ptr, len]) into one buffer, and out of one.
  const gather = (list) => {
    const out = new Uint8Array(list.reduce((n, [, l]) => n + l, 0)), m = u8();
    let o = 0;
    for (const [b, l] of list) { out.set(m.subarray(b, b + l), o); o += l; }
    return out;
  };
  const room = (list) => list.reduce((n, [, l]) => n + l, 0);

  // ---- addresses ----
  // __wasi_addr_port_t (110 bytes): tag (1 inet4, 2 inet6, 3 unix), its union at 2: port (u16, the host's order) and
  // the address (network order) after it, a unix path from 2 on (NUL-terminated; an abstract name after a NUL).
  const readAddr = (p) => {
    const m = u8(), d = dv(), tag = m[p];
    if (tag === 1) return { family: 4, address: m.slice(p + 4, p + 8).join("."), port: d.getUint16(p + 2, true) };
    if (tag === 2) return { family: 6, address: show6([...m.slice(p + 4, p + 20)]), port: d.getUint16(p + 2, true) };
    if (tag === 3) {
      const abs = m[p + 2] === 0 && m[p + 3] !== 0, from = p + 2 + (abs ? 1 : 0);
      let e = from;
      while (e < p + 110 && m[e]) e++;
      return { family: "unix", path: (abs ? "\0" : "") + str(from, e - from) };
    }
    return { family: 0 };
  };
  // An address as the socket's family has it: an IPv6 socket's peers are IPv4-mapped.
  const addrOf = (s, a) => (!a ? null : s.af === "unix" ? { family: "unix", path: a.path ?? "" } : s.af === "inet6" && parse4(a.address) ? { family: 6, address: "::ffff:" + a.address, port: a.port } : { family: s.af === "inet6" ? 6 : 4, address: a.address, port: a.port });
  const writeAddr = (p, a) => {
    const m = u8(), d = dv();
    m.fill(0, p, p + 110);
    if (!a) return;
    if (a.family === "unix") { m[p] = 3; const b = te.encode(a.path); m.set(b.subarray(0, 107), p + 2); return; }
    const v4 = parse4(a.address);
    if (a.family === 4 && v4) { m[p] = 1; d.setUint16(p + 2, a.port, true); m.set(v4, p + 4); return; }
    m[p] = 2;
    d.setUint16(p + 2, a.port, true);
    const v6 = parse6(a.address) ?? (v4 ? [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 255, 255, ...v4] : null);
    if (v6) m.set(v6, p + 4);
  };
  const famOk = (s, a) => (s.af === "unix" ? a.family === "unix" : s.af === "inet4" ? a.family === 4 : a.family === 6);
  const abs = (p) => (p.startsWith("\0") || p.startsWith("/") ? p : core.join(core.cwd(), p));

  // ---- data ----
  // Up to n bytes of rx into list from its byte at (the bytes before it filled already), taken or (peek) left there.
  const fill = (s, list, at, n, peek) => {
    const m = u8();
    let got = 0, skip = at;
    for (const [b, l] of list) {
      if (got >= n) break;
      if (skip >= l) { skip -= l; continue; }
      const len = Math.min(l - skip, n - got), dst = m.subarray(b + skip, b + skip + len);
      const k = peek ? s.rx.peek(dst, got) : s.rx.read(dst, true);
      skip = 0;
      if (k <= 0) break;
      got += k;
    }
    return got;
  };
  /** recv of a stream: bytes into list (with WAITALL all it takes, unless EOF, an error or a signal comes first); 0 at EOF. */
  function* recvStream(s, list, flags, nb) {
    refresh(s);
    if (!s.connected) { if (s.connecting && !nb && !(flags & RECV_DONTWAIT)) yield* wait(s, () => (refresh(s), !s.connecting), deadline(s, OPT.RECV_TIMEOUT)); refresh(s); }
    if (!s.connected) fail(s.connecting ? E.AGAIN : s.failed ? Atomics.exchange(s.st, ERR, 0) || E.NOTCONN : E.NOTCONN);
    if (rdShut(s)) return 0;
    const want = room(list), end = deadline(s, OPT.RECV_TIMEOUT), peek = !!(flags & RECV_PEEK), all = !!(flags & RECV_WAITALL) && !peek;
    let got = 0;
    try {
      for (;;) {
        if (rdShut(s)) return got;
        const n = s.rx.available();
        if (n > 0) {
          got += fill(s, list, got, Math.min(n, want - got), peek);
          if (!peek) took(s);
          if (!all || got >= want) return got;
          continue;
        }
        if (got > 0 && (s.rx.closed() || Atomics.load(s.st, ERR))) return got;
        const err = Atomics.load(s.st, ERR);
        if (err) return fail(Atomics.exchange(s.st, ERR, 0) || err);
        if (s.rx.closed()) return 0;
        if (nb || flags & RECV_DONTWAIT) { if (got > 0) return got; fail(E.AGAIN); }
        if (!(yield* wait(s, () => s.rx.available() > 0 || s.rx.closed() || rdShut(s) || Atomics.load(s.st, ERR) !== 0, end))) { if (got > 0) return got; fail(E.AGAIN); }
      }
    } catch (e) { if (e?.wasi === E.INTR && got > 0) return got; throw e; }
  }
  /** recv of a datagram socket: one datagram into list (cut to it: ro_flags' truncated), its sender. */
  function* recvDgram(s, list, flags, nb) {
    const end = deadline(s, OPT.RECV_TIMEOUT), head = new Uint8Array(DGRAM_HEADER), hv = new DataView(head.buffer);
    for (;;) {
      if (s.rx.available() >= DGRAM_HEADER) {
        s.rx.peek(head);
        const len = hv.getUint32(0, true), fam = head[4], port = hv.getUint16(6, true);
        const address = fam === 6 ? show6([...head.slice(8, 24)]) : head.slice(8, 12).join(".");
        const from = { address, port };
        // a connected one takes its peer's only
        if (s.peer && !(s.peer.port === port && (s.peer.address === address || v4of(s.peer.address) === v4of(address)))) { s.rx.skip(DGRAM_HEADER + len); took(s); continue; }
        const m = u8();
        let got = 0;
        for (const [b, l] of list) {
          if (got >= len) break;
          const k = s.rx.peek(m.subarray(b, b + Math.min(l, len - got)), DGRAM_HEADER + got);
          got += k;
        }
        if (!(flags & RECV_PEEK)) { s.rx.skip(DGRAM_HEADER + len); took(s); }
        return { n: flags & RECV_TRUNC ? len : got, truncated: len > got, from };
      }
      if (nb || flags & RECV_DONTWAIT) fail(E.AGAIN);
      if (!(yield* wait(s, () => s.rx.available() >= DGRAM_HEADER, end))) fail(E.AGAIN);
    }
  }
  /**
   * send of a stream: what fits, or (blocking) all of it; a signal after some went: those. One the peer ended is EPIPE,
   * with SIGPIPE when sigpipe (fd_write's, as a pipe's; sock_send's has none: libwebpod-wasix raises it without
   * MSG_NOSIGNAL, which si_flags have not got).
   */
  function* sendStream(s, list, flags, nb, sigpipe) {
    refresh(s);
    if (!s.connected && s.connecting && !nb && !(flags & SEND_DONTWAIT)) { yield* wait(s, () => (refresh(s), !s.connecting), deadline(s, OPT.SEND_TIMEOUT)); refresh(s); }
    // (one never connected, or whose connect failed and was told: EPIPE, as Linux's)
    if (!s.connected) { if (s.connecting) fail(E.AGAIN); const err = s.failed ? Atomics.exchange(s.st, ERR, 0) : 0; if (err) fail(err); if (sigpipe) proc.onPipe(); fail(E.PIPE); }
    const broken = () => s.wrShut || Atomics.load(s.st, STATE) === ST.CLOSED || Atomics.load(s.st, ERR) !== 0 || s.tx.readerClosed();
    const end = deadline(s, OPT.SEND_TIMEOUT), m = u8();
    let total = 0;
    try {
      for (const [b, l] of list) {
        for (let off = 0; off < l; ) {
          if (broken()) {
            if (total > 0) return total;
            const err = Atomics.exchange(s.st, ERR, 0);
            if (err && err !== E.PIPE) fail(err);
            if (sigpipe) proc.onPipe();
            fail(E.PIPE);
          }
          const n = s.tx.writeSync(m.subarray(b + off, b + l), true);
          if (n > 0) { off += n; total += n; bell(s); continue; }
          if (nb || flags & SEND_DONTWAIT) { if (total > 0) return total; fail(E.AGAIN); }
          if (!(yield* wait(s, () => s.tx.free() > 0 || broken(), end))) { if (total > 0) return total; fail(E.AGAIN); }
        }
      }
    } catch (e) { if (e?.wasi === E.INTR && total > 0) return total; throw e; }
    return total;
  }
  /** A datagram to a: its socket bound first (an ephemeral port, as Linux's autobind). */
  function* sendDgram(s, list, a) {
    if (!a) fail(E.DESTADDRREQ);
    const data = gather(list), n = data.length;
    if (n > DGRAM_MAX) fail(E.MSGSIZE);
    yield* bindDgram(s, { address: s.af === "inet6" ? "::" : "0.0.0.0", port: 0 }, true);
    proc.post({ type: "sock-send-to", sid: s.sid, address: a.address, port: a.port, family: a.family === 6 ? 6 : 4, data }, [data.buffer]);
    // (the process side says it on stderr once, as for a host node process)
    if (!loopback(a.address)) fail(E.NETUNREACH);
    return n;
  }
  function* bindDgram(s, a, implicit = false) {
    if (s.local) { if (implicit) return; fail(E.INVAL); }
    const r = yield* call(s, { op: "sock-bind", family: s.af === "inet6" ? 6 : 4, address: a.address, port: a.port, reuse: s.opts.reuseaddr || s.opts.reuseport, v6only: s.opts.v6only });
    if (r.errno) fail(r.errno);
    s.local = { address: a.address, port: r.port };
  }
  // The size of the next datagram in rx (0: none).
  const nextDgram = (s) => { if (s.rx.available() < DGRAM_HEADER) return 0; const h = new Uint8Array(4); s.rx.peek(h); return new DataView(h.buffer).getUint32(0, true); };
  function* recv(d, list, flags) {
    const s = d.s, nb = !!d.nonblock;
    if (s.type === DGRAM) return yield* recvDgram(s, list, flags, nb);
    return { n: yield* recvStream(s, list, flags, nb), truncated: false, from: s.peer };
  }
  function* send(d, list, flags, to = null, sigpipe = false) {
    const s = d.s;
    if (s.type === DGRAM) return yield* sendDgram(s, list, to ?? s.peer);
    return yield* sendStream(s, list, flags, !!d.nonblock, sigpipe);
  }

  // ---- the description's hooks (createWasi's kinds) ----
  const readable = (s) => {
    refresh(s);
    if (s.listening) return Atomics.load(s.st, ACCEPTQ) > 0;
    if (s.type === DGRAM) return s.rx.available() >= DGRAM_HEADER;
    if (s.connecting) return false;
    return !s.connected || rdShut(s) || s.rx.available() > 0 || s.rx.closed() || Atomics.load(s.st, ERR) !== 0;
  };
  const writable = (s) => {
    refresh(s);
    if (s.type === DGRAM) return true;
    if (s.connecting || s.listening) return false;
    return !s.connected || s.wrShut || s.tx.free() > 0 || Atomics.load(s.st, STATE) === ST.CLOSED || Atomics.load(s.st, ERR) !== 0;
  };
  const kind = {
    // (a generator: createWasi's rw)
    *rw(d, list, write, pos) {
      if (pos !== undefined) fail(70); // ESPIPE
      return write ? yield* send(d, list, 0, null, true) : (yield* recv(d, list, 0)).n;
    },
    close(d) {
      const s = d.s;
      bound.delete(s);
      s.rx.close();
      if (s.reg) proc.post({ type: "sock-close", sid: s.sid });
    },
    stat: (d) => ({ type: d.s.type === DGRAM ? "socket_dgram" : "socket_stream" }),
    waiter(d, tag) {
      const s = d.s, ready = tag === 1 ? () => readable(s) : () => writable(s);
      if (ready()) return null;
      return (ms) => { const q = Atomics.load(s.st, SEQ); if (ready()) return true; waitGC(s.st, SEQ, q, Math.min(ms, SLICE_MS)); proc.interrupt(); return ready(); };
    },
    event(d, tag) {
      const s = d.s;
      refresh(s);
      // a failed connect, a reset: its error (the program asks SO_ERROR); EOF: hang-up
      const err = s.failed || (s.connected && Atomics.load(s.st, ERR)) ? Atomics.load(s.st, ERR) || E.CONNREFUSED : 0;
      if (tag === 1) {
        const n = s.listening ? Atomics.load(s.st, ACCEPTQ) : s.type === DGRAM ? nextDgram(s) : s.rx.available();
        return { n, hangup: s.type === STREAM && !s.listening && (rdShut(s) || s.rx.closed() || Atomics.load(s.st, STATE) === ST.CLOSED), error: s.type === STREAM && s.rx.available() === 0 ? err : 0 };
      }
      return { n: s.type === DGRAM ? DGRAM_MAX : s.tx.free(), hangup: s.type === STREAM && (s.wrShut || Atomics.load(s.st, STATE) === ST.CLOSED), error: err };
    },
  };

  // ---- the imports ----
  const wrap = (fn) => (...a) => { try { return fn(...a) ?? E.SUCCESS; } catch (e) { return core.errno(e); } };
  const iovs = (p, n) => { const d = dv(), out = []; for (let i = 0; i < n; i++) out.push([d.getUint32(p + i * 8, true), d.getUint32(p + i * 8 + 4, true)]); return out; };
  function* accept(fd, flags) {
    const d = sockOf(fd), s = d.s;
    if (!s.listening) fail(E.INVAL);
    for (;;) {
      if (Atomics.load(s.st, ACCEPTQ) <= 0) {
        if (d.nonblock) fail(E.AGAIN);
        if (!(yield* wait(s, () => Atomics.load(s.st, ACCEPTQ) > 0, deadline(s, OPT.ACCEPT_TIMEOUT)))) fail(E.AGAIN);
      }
      const n = make(s.af, STREAM), m = { op: "sock-accept", sid: s.sid, accepted: { sid: n.sid, ...n.sabs } };
      const r = async ? yield { call: m } : proc.call(m);
      if (r.errno === E.AGAIN && !d.nonblock) continue;
      if (r.errno) fail(r.errno);
      Object.assign(n, { reg: true, connected: true, local: addrOf(s, r.local ?? s.local), peer: addrOf(s, r.peer) });
      return { fd: install(lowest(0), { kind: "socket", s: n, nonblock: !!(flags & 4) }), peer: n.peer };
    }
  }
  const imports = {
    sock_open: wrap((af, type, proto, out) => {
      const family = FAMILY[af];
      if (!family) return E.AFNOSUPPORT;
      const t = type === 1 || type === 6 ? STREAM : type === 2 || type === 5 ? DGRAM : 0;
      if (!t) return type >= 3 && type <= 9 ? E.NOTSUP : E.INVAL;
      if (family === "unix" ? proto !== 0 || t === DGRAM : proto !== 0 && proto !== (t === STREAM ? 6 : 17)) return family === "unix" && t === DGRAM ? E.NOTSUP : E.PROTONOSUPPORT;
      u32(out, install(lowest(0), { kind: "socket", s: make(family, t) }));
    }),
    sock_pair: () => E.NOTSUP,
  };
  // The calls that can wait or ask the process side (generators: core.async's; run in place otherwise).
  const wrapGen = core.wrapGen;
  const gens = {
    sock_bind: wrapGen(function* (fd, p) {
      const s = sockOf(fd).s, a = readAddr(p);
      if (!famOk(s, a)) return E.AFNOSUPPORT;
      if (s.af === "unix") {
        if (s.local) return E.INVAL;
        const r = yield* call(s, { op: "sock-bind", path: abs(a.path) });
        if (r.errno) return r.errno;
        s.local = { family: "unix", path: a.path };
      } else if (s.type === DGRAM) yield* bindDgram(s, a);
      else {
        // a stream's: kept for its listen (a client's local port is the net Worker's); port 0 an ephemeral one now (its
        // getsockname says it, as Linux's), another at the listen if that one is taken
        if (s.local || s.connected || s.connecting) return E.INVAL;
        if (a.port && taken(s, a.address, a.port)) return E.ADDRINUSE;
        s.local = { family: a.family, address: a.address, port: a.port || ephemeral(s, a.address) };
        s.anyPort = !a.port;
        bound.add(s);
      }
    }),
    sock_listen: wrapGen(function* (fd, backlog) {
      const s = sockOf(fd).s;
      if (s.type === DGRAM) return E.NOTSUP;
      if (s.connected || s.connecting) return E.INVAL;
      if (s.listening) return;
      if (s.af === "unix") {
        if (!s.local) return E.INVAL;
        const r = yield* call(s, { op: "sock-listen", backlog });
        if (r.errno) return r.errno;
      } else {
        const a = s.local ?? { address: s.af === "inet6" ? "::" : "0.0.0.0", port: 0 };
        let r = yield* call(s, { op: "sock-listen", address: a.address, port: a.port, backlog });
        for (let i = 0; r.errno === E.ADDRINUSE && s.anyPort && i < 16; i++) r = yield* call(s, { op: "sock-listen", address: a.address, port: ephemeral(s, a.address), backlog });
        if (r.errno) return r.errno;
        s.local = { family: s.af === "inet6" ? 6 : 4, address: a.address, port: r.port };
        bound.add(s);
      }
      s.listening = true;
    }),
    sock_accept_v2: wrapGen(function* (fd, flags, out, addr) {
      const r = yield* accept(fd, flags);
      u32(out, r.fd);
      writeAddr(addr, r.peer);
    }),
    sock_connect: wrapGen(function* (fd, p) {
      const d = sockOf(fd), s = d.s, a = readAddr(p);
      refresh(s);
      if (s.type === DGRAM) {
        // a default peer (AF_UNSPEC: none)
        if (a.family === 0) { s.peer = null; return; }
        if (!famOk(s, a)) return E.AFNOSUPPORT;
        s.peer = a;
        return;
      }
      if (s.listening) return E.INVAL;
      if (s.connected) return E.ISCONN;
      if (s.connecting) return E.ALREADY;
      if (s.failed) return E.INVAL;
      if (!famOk(s, a)) return E.AFNOSUPPORT;
      let r;
      if (s.af === "unix") r = yield* call(s, { op: "sock-connect", path: abs(a.path) });
      else {
        const to = v4of(a.address);
        if (to === null) return E.NETUNREACH;
        r = yield* call(s, { op: "sock-connect", address: to, port: a.port });
      }
      if (r.errno) return r.errno;
      s.connecting = true;
      s.peer = s.af === "unix" ? { family: "unix", path: a.path } : a;
      if (!s.local && s.af !== "unix" && r.local) s.local = r.local;
      if (d.nonblock) return E.INPROGRESS;
      // (a signal meanwhile: EINTR, the connection goes on as Linux's)
      if (!(yield* wait(s, () => Atomics.load(s.st, STATE) !== ST.CONNECTING, deadline(s, OPT.CONNECT_TIMEOUT)))) return E.INPROGRESS;
      refresh(s);
      if (s.failed) return Atomics.exchange(s.st, ERR, 0) || E.CONNREFUSED;
    }),
  };
  Object.assign(imports, {
    sock_status: wrap((fd, out) => {
      const s = sockOf(fd).s;
      refresh(s);
      const state = Atomics.load(s.st, STATE);
      dv().setUint8(out, s.failed ? 3 : state === ST.CLOSED || (rdShut(s) && s.wrShut) ? 2 : s.connected || s.listening || (s.type === DGRAM && s.local) ? 1 : 0);
    }),
    sock_addr_local: wrap((fd, out) => {
      const s = sockOf(fd).s;
      writeAddr(out, s.local ? addrOf(s, s.local) : s.af === "unix" ? { family: "unix", path: "" } : { family: s.af === "inet6" ? 6 : 4, address: s.af === "inet6" ? "::" : "0.0.0.0", port: 0 });
    }),
    sock_addr_peer: wrap((fd, out) => {
      const s = sockOf(fd).s;
      refresh(s);
      if (!s.peer || (s.type === STREAM && !s.connected)) return E.NOTCONN;
      writeAddr(out, addrOf(s, s.peer));
    }),
    sock_set_opt_flag: wrap((fd, opt, flag) => {
      const s = sockOf(fd).s, k = FLAGS[opt];
      if (!k || (opt === OPT.ONLY_V6 && s.af !== "inet6")) return opt === OPT.ONLY_V6 ? E.NOPROTOOPT : E.NOTSUP;
      s.opts[k] = !!flag;
    }),
    sock_get_opt_flag: wrap((fd, opt, out) => {
      const s = sockOf(fd).s;
      if (opt === OPT.LISTENING) { dv().setUint8(out, s.listening ? 1 : 0); return; }
      const k = FLAGS[opt];
      if (!k || (opt === OPT.ONLY_V6 && s.af !== "inet6")) return opt === OPT.ONLY_V6 ? E.NOPROTOOPT : E.NOTSUP;
      dv().setUint8(out, s.opts[k] ? 1 : 0);
    }),
    sock_set_opt_size: wrap((fd, opt, size) => {
      const s = sockOf(fd).s, k = SIZES[opt];
      if (!k) return E.NOTSUP;
      s.opts[k] = Number(BigInt.asUintN(64, BigInt(size)));
    }),
    sock_get_opt_size: wrap((fd, opt, out) => {
      const s = sockOf(fd).s, d = dv();
      let v;
      // SO_ERROR: the pending error, taken (a non-blocking connect's end, once poll said so)
      if (opt === OPT.LAST_ERROR) { refresh(s); v = s.failed || s.connected ? Atomics.exchange(s.st, ERR, 0) : 0; }
      else if (opt === OPT.TYPE) v = s.type;
      else if (opt === OPT.PROTO) v = s.af === "unix" ? 0 : s.type === STREAM ? 6 : 17;
      else if (SIZES[opt]) v = s.opts[SIZES[opt]];
      else return E.NOTSUP;
      d.setBigUint64(out, BigInt(v), true);
    }),
    // __wasi_option_timestamp_t: tag (1 some), the nanoseconds at 8.
    sock_set_opt_time: wrap((fd, opt, p) => {
      const s = sockOf(fd).s;
      if (!TIMES.has(opt)) return E.NOTSUP;
      s.opts.times[opt] = dv().getUint8(p) === 1 ? dv().getBigUint64(p + 8, true) : null;
    }),
    sock_get_opt_time: wrap((fd, opt, out) => {
      const s = sockOf(fd).s, d = dv();
      if (!TIMES.has(opt)) return E.NOTSUP;
      const t = s.opts.times[opt];
      u8().fill(0, out, out + 16);
      if (t) { d.setUint8(out, 1); d.setBigUint64(out + 8, t, true); }
    }),
    sock_join_multicast_v4: () => E.NOTSUP, sock_leave_multicast_v4: () => E.NOTSUP, sock_join_multicast_v6: () => E.NOTSUP, sock_leave_multicast_v6: () => E.NOTSUP,
    sock_send_file: () => E.NOTSUP,
  });
  Object.assign(gens, {
    // (ri_data, ri_len, ri_flags, *ro_datalen, *ro_flags, *addr)
    sock_recv_from: wrapGen(function* (fd, iov, n, flags, outLen, outFlags, addr) {
      const d = sockOf(fd), r = yield* recv(d, iovs(iov, n), flags);
      u32(outLen, r.n);
      dv().setUint16(outFlags, r.truncated ? RO_TRUNCATED : 0, true);
      writeAddr(addr, addrOf(d.s, r.from));
    }),
    // (si_data, si_len, si_flags, *addr, *so_datalen)
    sock_send_to: wrapGen(function* (fd, iov, n, flags, addr, out) {
      const d = sockOf(fd), s = d.s;
      if (s.type === DGRAM) { const a = readAddr(addr); if (!famOk(s, a)) return E.AFNOSUPPORT; u32(out, yield* send(d, iovs(iov, n), flags, a)); return; }
      // (a stream's: the address does not count, as Linux's)
      u32(out, yield* send(d, iovs(iov, n), flags));
    }),
    // (host, host_len, port, *addrs, naddrs, *n): __wasi_addr_ip_t's, 18 bytes each (tag, the address at 2)
    resolve: wrapGen(function* (hp, hn, port, addrs, max, out) {
      const host = str(hp, hn).replace(/\0.*$/, "");
      if (!host) return E.INVAL;
      let list;
      if (parse6(host)) list = [host];
      else {
        const m = { op: "resolve", host };
        const r = async ? yield { call: m } : proc.call(m);
        if (r.errno) return r.errno;
        list = r.addresses ?? [];
      }
      const m = u8();
      let k = 0;
      for (const a of list) {
        if (k >= max) break;
        const p = addrs + k * 18, v4 = parse4(a), v6 = v4 ? null : parse6(a);
        if (!v4 && !v6) continue;
        m.fill(0, p, p + 18);
        m[p] = v4 ? 1 : 2;
        m.set(v4 ?? v6, p + 2);
        k++;
      }
      if (!list.length) return E.NOENT;
      u32(out, k);
    }),
    // preview 1's (createWasi's hooks below)
    sock_accept: wrapGen(function* (fd, flags, out) { u32(out, (yield* accept(fd, flags)).fd); }),
    // (ri_data, ri_len, ri_flags, *ro_datalen, *ro_flags)
    sock_recv: wrapGen(function* (fd, iov, n, flags, outLen, outFlags) {
      const r = yield* recv(sockOf(fd), iovs(iov, n), flags);
      u32(outLen, r.n);
      dv().setUint16(outFlags, r.truncated ? RO_TRUNCATED : 0, true);
    }),
    sock_send: wrapGen(function* (fd, iov, n, flags, out) { u32(out, yield* send(sockOf(fd), iovs(iov, n), flags)); }),
  });
  const runs = (name) => (...a) => run(gens[name](...a));
  for (const name of ["sock_bind", "sock_listen", "sock_accept_v2", "sock_connect", "sock_recv_from", "sock_send_to", "resolve"]) imports[name] = runs(name);
  const hooks = {
    kinds: { socket: kind },
    sock_accept: runs("sock_accept"),
    sock_recv: runs("sock_recv"),
    sock_send: runs("sock_send"),
    sock_shutdown: wrap((fd, how) => {
      const s = sockOf(fd).s;
      if (!(how & 3)) return E.INVAL;
      refresh(s);
      if (s.type === DGRAM || !s.connected) return E.NOTCONN;
      // (a recv of another thread that waits wakes: its rdShut sees the ring's reader end closed)
      if (how & SHUT_RD && !s.rdShut) { s.rdShut = true; s.rx.close(); Atomics.add(s.st, SEQ, 1); Atomics.notify(s.st, SEQ); }
      if (how & SHUT_WR && !s.wrShut) { s.wrShut = true; s.tx.close(); bell(s); }
    }),
  };
  return { imports, hooks, gens };
}
