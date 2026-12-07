/** Where a class of guest traffic goes (webpod-net routes). */
export type NetworkVia = "fetch" | "websocket" | "cors-proxy" | "relay" | "deny";

export interface NetworkRoute {
  /** `example.com`, `*.pypi.org`, `10.0.0.0/8` or `*` (default). */
  host?: string;
  /** One port or an inclusive range. */
  ports?: number | [number, number];
  protocol?: "http" | "tls" | "websocket" | "tcp" | "udp";
  via: NetworkVia;
  /**
   * With `via: "fetch"`: `"non-safelisted"` sends only CORS-safelisted request headers (Accept,
   * Accept-Language, Content-Language, simple Content-Type and Range values), so GET, HEAD and
   * simple POST requests need no preflight. For origins that send CORS headers but refuse
   * preflights, like registry.npmjs.org (npm's `npm-session` and similar headers would trigger
   * one). Every other header is dropped, `Authorization` too: not for private registries.
   */
  stripHeaders?: "non-safelisted";
}

/** Guest networking (the net Worker's configuration). */
export interface NetworkOptions {
  /** `"browser"` (default): HTTP(S) through `fetch()`, WebSocket through the browser. `"none"`: no egress. */
  mode?: "browser" | "none";
  /** A webpod CORS proxy (docs/design/cors-proxy-protocol.md) for `via: "cors-proxy"` routes. */
  corsProxy?: string | { url: string; token?: string };
  /**
   * An L4 relay (docs/design/relay-protocol.md). Raw TCP goes through it by default when set. Pass a
   * fixed `token` or `getToken()` (called for each connection and after the relay rejects an
   * expired token), issued by your backend.
   */
  relay?: { url: string; token?: string; getToken?: () => string | Promise<string> };
  /**
   * DNS records other than A and AAAA (SRV, TXT, MX, CAA, ...: `mongodb+srv://`, `dig`, `dns.resolveSrv`), for the
   * guest and host processes alike. With a `relay` the gateway asks `upstream` for them, over DNS over TCP through
   * the relay, and caches the answers: `"host:port"` (default `"9.9.9.9:53"`, Quad9), `"[ipv6]:port"`, or a name,
   * which the relay resolves. A and AAAA records stay the gateway's (fake IPs, so connections go by name through the
   * routes): they are taken out of the answers. The relay's operator and the upstream see the names asked, the
   * upstream the relay's address (not the user's); the relay's destination policy must allow `upstream`
   * (docs/design/relay-protocol.md). `false`, or no relay: there are none (ENODATA, as for a name without such records);
   * none either while the `routes` do not send TCP to `upstream` through the relay (a deny rule for it, `mode:
   * "none"` without a route).
   */
  dns?: { upstream?: string } | false;
  /**
   * First match wins; then the public npm and PyPI registries -> fetch with `stripHeaders:
   * "non-safelisted"` (route them through the CORS proxy for private packages), HTTP/TLS -> fetch,
   * WebSocket -> websocket, TCP and UDP -> relay or deny (DNS stays local unless a rule routes
   * port 53).
   */
  routes?: NetworkRoute[];
  /** Link MTU; must match the engine's virtio-net host_mtu. Default 65520 (the QEMU-Wasm engine's). */
  mtu?: number;
  /**
   * Join a LAN with the other pods of this page that use the same name (NET-506): their guests
   * reach each other by host name over any protocol (`curl http://pod-b:8000`). `allow` limits
   * the peers and ports this guest may open connections to (`["pod-b:8000", "db:5432-5433",
   * "*:22", "cache"]`; `[]`: none); replies always pass. Default: every peer.
   */
  lan?: string | { name: string; allow?: string[] };
  /**
   * This pod's name on the LAN (a DNS label). It also picks the pod's link (one /26 per name in
   * 198.19.0.0/16), so addresses survive reboots and snapshot restores. Default: the persistent
   * volume name, else `pod-<n>`.
   */
  hostname?: string;
}

/** The structured-clone-safe part of the options, for the net Worker. */
export function workerNetworkConfig(n: NetworkOptions): Record<string, unknown> {
  const routes = n.routes?.map((r) => ({ ...r, ports: typeof r.ports === "number" ? [r.ports, r.ports] : r.ports }));
  const relay = n.relay ? { url: n.relay.url, ...(n.relay.token ? { token: n.relay.token } : {}) } : undefined;
  const corsProxy = typeof n.corsProxy === "string" ? { url: n.corsProxy } : n.corsProxy;
  return { mode: n.mode, corsProxy, relay, routes, mtu: n.mtu, dns: n.dns };
}
