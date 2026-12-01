// ctx.host.net for a host process (src/impl-net.js): its sockets are host connections of the pod's net Worker,
// over one MessagePort (packages/net-worker/README.md "Host sockets"). The net Worker routes them as it routes the
// guest's connections (routes, mode, CORS proxy, relay, deny rules) and resolves names in the guest's fake-IP
// table. TLS is not done here (design e4-host-node.md §7.1): after startTLS the connection carries plaintext,
// which the net Worker treats as intercepted HTTPS; the browser checks the certificate.
const UV = { ECONNREFUSED: -111, ECONNRESET: -104 };
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

export function netClient(port, { warn = () => {} } = {}) {
  let next = 1;
  const conns = new Map(), lookups = new Map();
  const post = (m, transfer) => port.postMessage(m, transfer);
  port.onmessage = ({ data: m }) => {
    if (m.type === "lookup") {
      const cb = lookups.get(m.id);
      lookups.delete(m.id);
      cb?.(m.address ? [m.address] : []);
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
      cb?.(m.error ? { code: "ERR_WEBPOD_HOST_UNSUPPORTED", message: "webpod: " + m.error } : null, { alpn: c.alpn });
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
    /** A connection: events onconnect(status), ondata(bytes), onend(), onerror(errno). */
    connect(address, portNo, ev) {
      const id = next++;
      const c = {
        address, port: portNo, ev, connected: false, paused: false, queue: [], tlsCb: null, alpn: false,
        // Delivers what arrived while not paused, acknowledging data as the process takes it (the net Worker
        // holds back what does not fit its window, so a paused reader throttles the download).
        flush() {
          while (!c.paused && c.queue.length && conns.get(id) === c) {
            const m = c.queue.shift();
            if (m.type === "end") { ev.onend(); continue; }
            ev.ondata(m.data);
            post({ type: "ack", id, bytes: m.data.length });
          }
        },
      };
      conns.set(id, c);
      post({ type: "connect", id, address, port: portNo });
      return {
        write: (bytes) => { const data = Uint8Array.prototype.slice.call(bytes); post({ type: "data", id, data }, [data.buffer]); },
        end: () => post({ type: "end", id }),
        close: () => { if (conns.delete(id)) post({ type: "close", id }); },
        pause: () => { c.paused = true; },
        resume: () => { c.paused = false; c.flush(); },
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
    },
  };
}
