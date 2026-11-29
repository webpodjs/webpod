/** Where a class of guest traffic goes (webpod-net routes). */
export type NetworkVia = "fetch" | "websocket" | "cors-proxy" | "relay" | "deny";

export interface NetworkRoute {
  /** `example.com`, `*.pypi.org`, `10.0.0.0/8` or `*` (default). */
  host?: string;
  /** One port or an inclusive range. */
  ports?: number | [number, number];
  protocol?: "http" | "tls" | "websocket" | "tcp" | "udp";
  via: NetworkVia;
}

/** Guest networking (the net Worker's configuration). */
export interface NetworkOptions {
  /** `"browser"` (default): HTTP(S) through `fetch()`, WebSocket through the browser. `"none"`: no egress. */
  mode?: "browser" | "none";
  /** A webpod CORS proxy (docs/cors-proxy-protocol.md) for `via: "cors-proxy"` routes. */
  corsProxy?: string | { url: string; token?: string };
  /**
   * An L4 relay (docs/relay-protocol.md). Raw TCP goes through it by default when set. Pass a
   * fixed `token` or `getToken()` (called for each connection and after the relay rejects an
   * expired token), issued by your backend.
   */
  relay?: { url: string; token?: string; getToken?: () => string | Promise<string> };
  /** First match wins; then HTTP/TLS -> fetch, WebSocket -> websocket, TCP and UDP -> relay or deny (DNS stays local unless a rule routes port 53). */
  routes?: NetworkRoute[];
  /** Link MTU; must match the engine's virtio-net host_mtu. Default 65520 (the QEMU-Wasm engine's). */
  mtu?: number;
}

/** The structured-clone-safe part of the options, for the net Worker. */
export function workerNetworkConfig(n: NetworkOptions): Record<string, unknown> {
  const routes = n.routes?.map((r) => ({ ...r, ports: typeof r.ports === "number" ? [r.ports, r.ports] : r.ports }));
  const relay = n.relay ? { url: n.relay.url, ...(n.relay.token ? { token: n.relay.token } : {}) } : undefined;
  const corsProxy = typeof n.corsProxy === "string" ? { url: n.corsProxy } : n.corsProxy;
  return { mode: n.mode, corsProxy, relay, routes, mtu: n.mtu };
}
