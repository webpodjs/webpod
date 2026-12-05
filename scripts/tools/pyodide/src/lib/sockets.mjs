// Blocking sockets for Python (lib/webpod_py/sockets.py): node:net connections and servers kept here by number, their
// data buffered as it comes, so that Python reads what is there at once (read) and waits for more through JSPI
// (wait: a promise its run_sync suspends on). TLS is node's (startTLS: tls.connect over the connection).
import dns from "node:dns";
import fs from "node:fs";
import net from "node:net";

const socks = new Map();
let next = 1;

const wake = (st) => { const all = [...st.waiters]; st.waiters.clear(); for (const w of all) w(); };
function attach(st, sock) {
  sock.on("data", (b) => { st.chunks.push(b); st.size += b.length; wake(st); });
  sock.on("end", () => { st.eof = true; wake(st); });
  sock.on("error", (e) => { st.error = e; wake(st); });
  sock.on("close", () => { st.closed = true; st.eof = true; wake(st); });
  sock.on("drain", () => wake(st));
}
function track(sock, server = null) {
  const st = { id: next++, sock, server, chunks: [], size: 0, eof: false, error: null, closed: false, waiters: new Set(), pending: [], written: false };
  if (sock) attach(st, sock);
  socks.set(st.id, st);
  return st;
}
const get = (id) => { const st = socks.get(id); if (!st) throw Object.assign(new Error("bad file descriptor"), { code: "EBADF" }); return st; };
const err = (e) => ({ error: { code: e?.code ?? "EIO", message: String(e?.message ?? e) } });
const ready = (st, mode) => (mode === "r" ? st.size > 0 || st.eof || !!st.error : mode === "a" ? st.pending.length > 0 || !!st.error : (!st.connecting && !st.sock?.writableNeedDrain) || !!st.error || st.closed);

export const sockets = {
  connect: (host, port, timeoutMs) => new Promise((ok) => {
    const s = net.connect({ host, port, allowHalfOpen: true });
    const t = timeoutMs >= 0 ? setTimeout(() => { s.destroy(); ok({ error: { code: "ETIMEDOUT", message: "timed out" } }); }, timeoutMs) : null;
    s.once("connect", () => { clearTimeout(t); s.removeAllListeners("error"); ok({ id: track(s).id }); });
    s.once("error", (e) => { clearTimeout(t); ok(err(e)); });
  }),
  // a non-blocking socket's connect: under way (writable once it is done; soError says how it went)
  connectStart: (host, port) => {
    const s = net.connect({ host, port, allowHalfOpen: true });
    const st = track(s);
    st.connecting = true;
    s.once("connect", () => { st.connecting = false; wake(st); });
    return st.id;
  },
  soError: (id) => { const st = get(id); return st.error && !st.errorTaken ? (st.errorTaken = true, st.error.code ?? "EIO") : ""; },
  listen: (host, port, backlog) => new Promise((ok) => {
    const st = track(null);
    // (a connection's data and end as they come, before Python accepts it: a peer that closes at once, a probe)
    const srv = net.createServer({ allowHalfOpen: true }, (c) => { st.pending.push(track(c)); wake(st); });
    st.server = srv;
    srv.once("error", (e) => { socks.delete(st.id); ok(err(e)); });
    srv.listen({ host, port, backlog }, () => ok({ id: st.id, port: srv.address().port, address: srv.address().address }));
  }),
  // what is there: up to n bytes, 0 at the end, -1 when nothing yet (an error throws)
  read: (id, n) => {
    const st = get(id);
    if (st.size === 0) { if (st.error && !st.eof) throw err(st.error).error; return st.eof || st.error ? 0 : -1; }
    const out = [];
    let k = 0;
    while (k < n && st.chunks.length) {
      const c = st.chunks[0];
      if (k + c.length <= n) { out.push(c); k += c.length; st.chunks.shift(); } else { out.push(c.subarray(0, n - k)); st.chunks[0] = c.subarray(n - k); k = n; }
    }
    st.size -= k;
    const b = out.length === 1 ? out[0] : Buffer.concat(out);
    return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  },
  // written whole (node buffers it); false: its buffer is full, wait("w") before more
  write: (id, bytes) => {
    const st = get(id);
    if (st.error) throw err(st.error).error;
    if (st.closed || st.sock.writableEnded) throw { code: "EPIPE", message: "Broken pipe" };
    st.written = true;
    return st.sock.write(Buffer.from(bytes));
  },
  accept: (id) => {
    const st = get(id);
    const c = st.pending.shift();
    if (!c) return undefined;
    return { id: c.id, address: c.sock.remoteAddress ?? "127.0.0.1", port: c.sock.remotePort ?? 0 };
  },
  // ready (true) or not before timeoutMs (false; < 0: no timeout); mode r, w or a (accept). waitAny: [[id, mode]...]
  wait: (id, mode, timeoutMs) => sockets.waitAny([[id, mode]], timeoutMs).then((r) => r.length > 0),
  waitAny: (list, timeoutMs) => new Promise((ok) => {
    const sts = list.map(([id, mode]) => [socks.get(id), mode, id]).filter(([st]) => st);
    const now = () => sts.filter(([st, mode]) => ready(st, mode)).map(([, mode, id]) => [id, mode]);
    let r = now();
    if (r.length || timeoutMs === 0 || !sts.length && timeoutMs < 0) return ok(r);
    let t = null;
    const done = () => { r = now(); if (!r.length) { for (const [st] of sts) st.waiters.add(done); return; } clearTimeout(t); for (const [st] of sts) st.waiters.delete(done); ok(r); };
    for (const [st] of sts) st.waiters.add(done);
    if (timeoutMs >= 0) t = setTimeout(() => { for (const [st] of sts) st.waiters.delete(done); ok([]); }, timeoutMs);
  }),
  lookup: (host, family) => new Promise((ok) => dns.lookup(host, { all: true, family }, (e, addresses) => ok(e ? err(e) : { addresses }))),
  info: (id) => {
    const st = get(id);
    if (st.server) { const a = st.server.address(); return { local: [a?.address, a?.port], peer: null, family: a?.family }; }
    const s = st.sock;
    return { local: [s.localAddress, s.localPort], peer: [s.remoteAddress, s.remotePort], family: s.remoteFamily };
  },
  noDelay: (id, on) => { get(id).sock?.setNoDelay?.(!!on); },
  shutdown: (id, how) => { const st = get(id); if (how !== 0 && st.sock && !st.sock.writableEnded) st.sock.end(); if (how !== 1) st.chunks.length = st.size = 0; },
  close: (id) => { const st = socks.get(id); if (!st) return; socks.delete(id); st.sock?.destroy(); st.server?.close(); for (const c of st.pending) { socks.delete(c.id); c.sock.destroy(); } },
  // TLS over the connection (a client's): what the handshake agreed, or its error
  startTLS: (id, o) => new Promise(async (ok) => {
    const st = get(id);
    const tls = await import("node:tls");
    const raw = st.sock;
    for (const ev of ["data", "end", "error", "close", "drain"]) raw.removeAllListeners(ev);
    // (the name checked is Python's server_hostname, an IP address too, which SNI is not sent for; the CAs trusted are
    // those the context loaded and only those, node's roots when its defaults are none of the system's)
    const extra = o.nodeRoots && process.env.NODE_EXTRA_CA_CERTS ? (() => { try { return [fs.readFileSync(process.env.NODE_EXTRA_CA_CERTS, "latin1")]; } catch { return []; } })() : [];
    const opts = { servername: o.servername || undefined, rejectUnauthorized: !!o.verify, checkServerIdentity: o.checkHostname ? (_, cert) => tls.checkServerIdentity(o.hostname, cert) : () => undefined, ALPNProtocols: o.alpn?.length ? o.alpn : undefined, ca: [...(o.nodeRoots ? tls.rootCertificates : []), ...extra, ...(o.ca ?? [])], cert: o.cert || undefined, key: o.key || undefined, passphrase: o.passphrase || undefined };
    let t;
    try { t = tls.connect({ ...opts, socket: raw }); } catch (e) { return ok(err(e)); }
    st.sock = t;
    attach(st, t);
    t.once("secureConnect", () => {
      const c = t.getPeerCertificate?.(false) ?? {};
      ok({ alpn: t.alpnProtocol || null, protocol: t.getProtocol?.() ?? null, cipher: t.getCipher?.() ?? null, authorized: t.authorized, authorizationError: t.authorizationError ? String(t.authorizationError) : null,
        cert: c && c.subject ? { subject: c.subject, issuer: c.issuer, valid_from: c.valid_from, valid_to: c.valid_to, serialNumber: c.serialNumber, subjectaltname: c.subjectaltname ?? null, raw: c.raw ? new Uint8Array(c.raw) : null } : null });
    });
    t.once("error", (e) => ok(err(e)));
  }),
};
