// ctx.host.net for a host process (src/impl-net.js): its sockets are host connections of the pod's net Worker,
// over one MessagePort (packages/net-worker/README.md "Host sockets"). The net Worker routes them as it routes the
// guest's connections (routes, mode, CORS proxy, relay, deny rules) and resolves names in the guest's fake-IP
// table. TLS is not done here (design e4-host-node.md §7.1): after startTLS the connection carries plaintext,
// which the net Worker treats as intercepted HTTPS; the browser checks the certificate.
// Servers: listen goes through the controller (it asks the guest's agent about the port, then the net Worker,
// README.md "Listening"): `listen(address, port)` -> { port, req } | { error: errno }, synchronous as in libuv.
// The net Worker hands each connection to the port over as { type: "accept", id, port } (negative ids).
const UV = { ECONNREFUSED: -111, ECONNRESET: -104 };
// The realm's: node replaces globalThis.queueMicrotask with its own (and its timers).
const hostQueueMicrotask = globalThis.queueMicrotask;
const hostSetTimeout = globalThis.setTimeout, hostClearTimeout = globalThis.clearTimeout;
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
// A query the net Worker never answers (one older than) fails after this.
const QUERY_GIVE_UP_MS = 15000;

export function netClient(port, { warn = () => {}, listen = null, unlisten = () => {} } = {}) {
  let next = 1;
  const conns = new Map(), lookups = new Map(), queries = new Map();
  /** port -> [onconnection, ...] (a process may listen on one port at several addresses) */
  const servers = new Map();
  const post = (m, transfer) => port.postMessage(m, transfer);
  //: per connection, connect -> first byte -> end; the most open at once.
  const st = { conns: 0, open: 0, maxOpen: 0, bytesIn: 0, bytesOut: 0, ttfb: [], total: [] };
  const now = () => performance.now();
  const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? Math.round(s[Math.min(s.length - 1, Math.floor((s.length * p) / 100))]) : null; };
  port.onmessage = ({ data: m }) => {
    if (m.type === "lookup") {
      const cb = lookups.get(m.id);
      lookups.delete(m.id);
      cb?.(m.address ? [m.address] : []);
      return;
    }
    if (m.type === "query") {
      queries.get(m.id)?.(m);
      return;
    }
    if (m.type === "accept") {
      const onconnection = servers.get(m.port)?.[0];
      if (!onconnection) return post({ type: "close", id: m.id });
      // The peer's port: one of the ephemeral range's, its own for each connection (the page's have none; the guest's
      // come through the agent's socket, which is not the client's).
      onconnection({ address: "127.0.0.1", port: 32768 + (Math.abs(m.id) % 28232), family: "IPv4" }, (ev) => {
        const c = conn(m.id, "127.0.0.1", m.port, ev);
        c.connected = true;
        return c.stream;
      });
      return;
    }
    const c = conns.get(m.id);
    if (!c) return;
    if (m.type === "connected") {
      c.connected = true;
      c.ev.onconnect(0);
    } else if (m.type === "tls") {
      const cb = c.tlsCb;
      c.tlsCb = null;
      if (m.error) warn(m.error);
      cb?.(m.error ? { code: "ERR_WEBPOD_HOST_UNSUPPORTED", message: "webpod: " + m.error } : null, { alpn: c.alpn, local: !!m.local, certs: m.certs ?? null });
    } else if (m.type === "data" || m.type === "end") {
      c.queue.push(m);
      c.flush();
    } else if (m.type === "reset") {
      conns.delete(m.id);
      // What host mode cannot carry says so; the process sees a reset as with a policy refusal.
      if (/^unsupported/.test(m.reason)) warn(m.reason + " (" + c.address + ":" + c.port + ")");
      c.ev.onerror(c.connected ? UV.ECONNRESET : UV.ECONNREFUSED);
    }
  };
  return {
    //: each connection's state (WEBPOD_HOST_DIAG).
    diag: () => [...conns].map(([id, c]) => ({ id, address: c.address + ":" + c.port, connected: c.connected, paused: c.paused, queued: c.queue.length })),
    stats: () => ({ conns: st.conns, maxOpen: st.maxOpen, bytesIn: st.bytesIn, bytesOut: st.bytesOut, ttfbMs: { p50: pct(st.ttfb, 50), p90: pct(st.ttfb, 90) }, connMs: { p50: pct(st.total, 50), p90: pct(st.total, 90), sum: Math.round(st.total.reduce((t, x) => t + x, 0)) } }),
    /** The process ends: its last messages are on the way (the net Worker closes its connections after this). */
    bye: () => post({ type: "bye" }),
    /** dns.lookup: IPv4 only; localhost is loopback. cb(addresses) */
    lookup(hostname, family, cb) {
      const name = String(hostname).toLowerCase().replace(/\.$/, "");
      if (family === 6) return cb([]);
      if (IPV4.test(name)) return cb([name]);
      if (name === "localhost" || name.endsWith(".localhost")) return cb(["127.0.0.1"]);
      const id = next++;
      lookups.set(id, cb);
      post({ type: "lookup", id, host: name });
    },
    /**
     * DNS records other than A and AAAA, from the pod's upstream resolver through its relay: qtype is the DNS
     * type (33: SRV, ...). cb({ result }) with node's result (resolveSrv's list, ...) or cb({ code, reason? }), c-ares's
     * code (ENODATA without a resolver).
     */
    query(name, qtype, cb) {
      const id = next++;
      const t = hostSetTimeout(() => done({ code: "ETIMEOUT", reason: "no answer from the net Worker" }), QUERY_GIVE_UP_MS);
      const done = (m) => { if (!queries.delete(id)) return; hostClearTimeout(t); cb(m); };
      queries.set(id, done);
      post({ type: "query", id, name: String(name), qtype });
    },
    /** A connection: events onconnect(status), ondata(bytes), onend(), onerror(errno). */
    connect(address, portNo, ev) {
      const id = next++;
      const c = conn(id, address, portNo, ev);
      post({ type: "connect", id, address, port: portNo });
      return c.stream;
    },
    /**
     * A server on address:port (0: any free port). onconnection(peer, attach): attach(events) gives the
     * connection's stream, events as connect's but onconnect. Returns { port, close() } or { error: errno }.
     * tls: { certs } of a TLS server (https, tls, http2's secure one), whose connections are plaintext: the net
     * Worker lets a host client's TLS through to it, and to no other server of the pod's localhost, and gives the
     * client its certificate chain (DER) to check.
     */
    listen(address, portNo, onconnection, { tls = null } = {}) {
      if (!listen) return null;
      const r = listen(address, portNo);
      if (r.error) return { error: r.error };
      if (tls) post({ type: "tls-listen", port: r.port, certs: tls.certs ?? null });
      const list = servers.get(r.port) ?? [];
      list.push(onconnection);
      servers.set(r.port, list);
      let open = true;
      return {
        port: r.port,
        close: () => {
          if (!open) return;
          open = false;
          const l = servers.get(r.port) ?? [];
          l.splice(l.indexOf(onconnection), 1);
          if (!l.length) servers.delete(r.port);
          unlisten(r.req);
        },
      };
    },
  };

  function conn(id, address, portNo, ev) {
    st.conns++; st.open++; st.maxOpen = Math.max(st.maxOpen, st.open);
    const t0 = now();
    let first = false, done = false;
    const finish = () => { if (done) return; done = true; st.open--; st.total.push(now() - t0); };
    const c = {
      address, port: portNo, ev, connected: false, paused: false, queue: [], tlsCb: null, alpn: false,
      // Delivers what arrived while not paused, acknowledging data as the process takes it (the net Worker
      // holds back what does not fit its window, so a paused reader throttles the download).
      flush() {
        while (!c.paused && c.queue.length && conns.get(id) === c) {
          const m = c.queue.shift();
          if (m.type === "end") { finish(); ev.onend(); continue; }
          if (!first) { first = true; st.ttfb.push(now() - t0); }
          st.bytesIn += m.data.length;
          ev.ondata(m.data);
          post({ type: "ack", id, bytes: m.data.length });
        }
      },
    };
    conns.set(id, c);
    c.stream = {
      write: (bytes) => { const data = Uint8Array.prototype.slice.call(bytes); st.bytesOut += data.length; post({ type: "data", id, data }, [data.buffer]); },
      end: () => post({ type: "end", id }),
      // As close(2): what was written still goes out, then FIN; a reset when data arrived that the process never read.
      close: () => {
        finish();
        if (!conns.delete(id)) return;
        if (!c.queue.some((m) => m.type === "data")) post({ type: "end", id });
        post({ type: "close", id });
      },
      pause: () => { c.paused = true; },
      // As uv_read_start, nothing is read before resume() returns: what was held goes to the process from a microtask
      // of its own. Handed over at once, it reached JS in the middle of the read() that resumed the socket, and the
      // tick queue ran there too when that JS was a microtask's (outside any callback:, undici's parser re-entered).
      resume: () => { c.paused = false; if (c.queue.length) hostQueueMicrotask(() => c.flush()); },
      // ALPN: the net Worker speaks HTTP/1.1 to the process.
      startTLS: ({ servername, alpn = [] }, cb) => {
        if (alpn.length && !alpn.includes("http/1.1")) {
          const why = "unsupported: TLS with ALPN " + alpn.join(",") + " (no http/1.1) needs regular node";
          warn(why);
          return cb({ code: "ERR_WEBPOD_HOST_UNSUPPORTED", message: "webpod: " + why });
        }
        c.alpn = alpn.length ? "http/1.1" : false;
        c.tlsCb = cb;
        post({ type: "tls", id, servername: servername ?? null });
      },
    };
    return c;
  }
}
