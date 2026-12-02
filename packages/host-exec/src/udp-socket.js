// UDP between the host processes of a pod: dgram's sockets on udp_wrap handles (src/impl-udp.js). A socket is
// bound with the controller, which keeps the pod's host UDP ports (an ephemeral one for port 0, EADDRINUSE for one
// taken); a datagram goes to the controller, which hands it to the socket bound where it is sent: the pod's loopback
// only (127.0.0.0/8, ::1). Elsewhere (another host, the guest's addresses) there is no UDP from a browser: the send
// fails with ENETUNREACH, said once on stderr. The guest's UDP sockets are not reached either (its loopback is its own).
//   <- udp-bind { family, address, port, reuse, v6only } (blocks on ctl for { sid, port } | { error }), udp-close { sid },
//      udp-send { sid, family, address, port, data }
//   -> udp-message { sid, data, from: { address, family, port } }
const UV_ENETUNREACH = -101;

/** Whether address is the pod's loopback (where host processes' UDP goes). */
export const loopback = (address) => /^127\.\d+\.\d+\.\d+$/.test(address) || address === "::1" || /^::ffff:127\.\d+\.\d+\.\d+$/i.test(address);

export function udpClient({ post, call, warn }) {
  /** sid -> ondatagram(data, from) */
  const sockets = new Map();
  let warned = false;
  return {
    /** { sid, port } or { error } (an errno). */
    bind({ family, address, port, reuse, v6only }, ondatagram) {
      const r = call({ type: "udp-bind", family, address, port, reuse: !!reuse, v6only: !!v6only });
      if (r.error) return { error: r.error };
      sockets.set(r.sid, ondatagram);
      return { sid: r.sid, port: r.port };
    },
    close(sid) {
      if (!sockets.delete(sid)) return;
      post({ type: "udp-close", sid });
    },
    /** 0, or an errno: not a destination host processes reach. */
    send(sid, family, address, port, data) {
      if (!loopback(address)) {
        if (!warned) { warned = true; warn?.("UDP to " + address + ":" + port + " is not possible from a host process (a browser has no UDP: only the pod's loopback, between host processes)"); }
        return UV_ENETUNREACH;
      }
      post({ type: "udp-send", sid, family, address, port, data }, [data.buffer]);
      return 0;
    },
    /** The controller's messages for this process's sockets. */
    onMessage(m) {
      if (m.type === "udp-message") sockets.get(m.sid)?.(m.data, m.from);
    },
    /** This process ends: its sockets close. */
    bye() {
      for (const sid of sockets.keys()) post({ type: "udp-close", sid });
      sockets.clear();
    },
  };
}

/**
 * The pod's host UDP ports, as its controller keeps them (the SDK's controller has the same in TypeScript; the test
 * harness uses this): bind(owner, m) -> { sid, port } | { error }, close(owner, sid), gone(owner) (its sockets), and
 * route(owner, m) -> [owner, udp-message] | null for a udp-send: the socket bound where it goes (one bound to that
 * address before one bound to the wildcard; of several with SO_REUSEADDR, the last bound, as Linux has it for unicast).
 * A sid is its owner's only (another process's close or send of it does nothing), and only the loopback is delivered
 * to, whatever a process sends (its Worker fails the rest itself).
 * A dual-stack socket (:: without IPV6ONLY) takes IPv4 too, its senders' addresses as IPv4-mapped ones.
 */
export function udpPorts({ random = Math.random } = {}) {
  const EADDRINUSE = -98, EADDRNOTAVAIL = -99;
  const sockets = new Map();
  let next = 0;
  const v4 = (a) => !a.includes(":");
  const wildcard = (a) => a === "0.0.0.0" || a === "::";
  // Where a socket may be bound: the wildcard or the loopback of its family (nothing else reaches host processes).
  const bindable = (family, a) => (family === 4 ? a === "0.0.0.0" || /^127\.\d+\.\d+\.\d+$/.test(a) : a === "::" || a === "::1");
  // Whether two sockets' addresses overlap on one port.
  const overlap = (s, family, address, v6only) => {
    if (s.family === family) return s.address === address || wildcard(s.address) || wildcard(address);
    const [six, four] = s.family === 6 ? [s, { address }] : [{ address, v6only }, s];
    return six.address === "::" && !six.v6only && !!four;
  };
  const taken = (family, address, port, v6only, reuse) => [...sockets.values()].some((s) => s.port === port && overlap(s, family, address, v6only) && !(reuse && s.reuse));
  // A destination's v4 part (127.0.0.1 of ::ffff:127.0.0.1), or null for IPv6.
  const four = (a) => (v4(a) ? a : /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(a)?.[1] ?? null);
  const takes = (s, dest) => {
    const d4 = four(dest);
    if (s.family === 4) return d4 !== null && (s.address === d4 || s.address === "0.0.0.0");
    if (d4 !== null && v4(dest)) return s.address === "::" && !s.v6only;
    return s.address === dest || s.address === "::";
  };
  return {
    bind(owner, { family, address, port, reuse, v6only }) {
      if (!bindable(family, address)) return { error: EADDRNOTAVAIL };
      if (port === 0) {
        // An ephemeral port, as Linux's ip_local_port_range: 32768 to 60999.
        for (let i = 0; i < 1000 && (port === 0 || taken(family, address, port, v6only, false)); i++) port = 32768 + Math.floor(random() * 28232);
        if (taken(family, address, port, v6only, false)) return { error: EADDRINUSE };
      } else if (taken(family, address, port, v6only, reuse)) return { error: EADDRINUSE };
      const sid = ++next;
      sockets.set(sid, { sid, owner, family, address, port, reuse: !!reuse, v6only: !!v6only });
      return { sid, port };
    },
    close(owner, sid) { if (sockets.get(sid)?.owner === owner) sockets.delete(sid); },
    gone(owner) { for (const [sid, s] of sockets) if (s.owner === owner) sockets.delete(sid); },
    route(owner, { sid, address, port, data }) {
      const from = sockets.get(sid);
      if (from?.owner !== owner || !loopback(address)) return null;
      const all = [...sockets.values()].filter((s) => s.port === port && takes(s, address));
      const to = all.filter((s) => !wildcard(s.address)).at(-1) ?? all.at(-1);
      if (!to) return null;
      // The sender's address: its own, else the loopback of the family it sent on; IPv4-mapped to a dual-stack socket.
      let src = wildcard(from.address) ? (v4(address) ? "127.0.0.1" : four(address) ? "::ffff:127.0.0.1" : "::1") : from.address;
      if (to.family === 6 && v4(src)) src = "::ffff:" + src;
      return [to.owner, { type: "udp-message", sid: to.sid, data, from: { address: src, family: to.family === 6 ? 6 : 4, port: from.port } }];
    },
  };
}
