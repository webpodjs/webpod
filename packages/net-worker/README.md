# @webpodjs/net-worker

The guest NIC's gateway, as a dedicated module Worker (docs/design/host-engine.md §4): it consumes the guest's Ethernet frames from the engine's `fromEngine` ring, runs webpod-net's `NetStack` and produces frames into `toEngine`.

- **Gateway** 192.168.127.1/24: DHCP (the guest gets 192.168.127.2, router and DNS = gateway, MTU option 26), DNS answering fake IPs (198.18.0.0/16, stable per name for the pod's lifetime; AAAA gets an empty answer); with a relay, the other record types (SRV, TXT, MX,...) from an upstream resolver through it ("DNS" below).
- **Egress** (no proxy variables needed): HTTP/1.1 is proxied transparently through `fetch()`, HTTPS too after TLS interception with the pod CA, WebSocket upgrades through the browser's `WebSocket`; optionally a CORS proxy (docs/design/cors-proxy-protocol.md) and an L4 relay for raw TCP (docs/design/relay-protocol.md). A body `fetch()` decoded (gzip, br, deflate) reaches the guest decoded, without `Content-Encoding` and `Content-Length`, chunked (`X-Webpod-Content-Encoding` says the coding). A target that exposes none of its response headers to the page shows its `Content-Length` but not its coding: its responses lose `Content-Length` too, coded or not, so a direct download of such a target shows no total size (curl's or npm's progress); a CORS proxy route keeps the length.
- **Inbound**: page connections (`pod.fetch`, `pod.net.connect`, `pod.net.expose` previews) arrive as `inbound` MessagePorts and become TCP connections to the guest.
- **Header bytes**: header values and reason phrases cross between the guest's bytes and the page's ByteStrings one char per byte, as a browser's `fetch()` and `Headers` have them, both ways: a guest server's raw UTF-8 or latin1 value reaches `pod.fetch` and previews as `fetch()` would show it, a page's value reaches the guest as its bytes, and so between the guest's HTTP clients and `fetch()` (a value from 0x80 was decoded as UTF-8: no ByteString, which `Headers` refused, and the other way its chars' UTF-8). A char above U+00FF (no ByteString) goes as its UTF-8. A CORS proxy's JSON envelope carries text: a value's bytes read as UTF-8, as before.

`crates/webpod-net-wasm` is the wasm module (`NetPod`); `src/worker.js` moves frames and runs it.

## Build

```sh
sh build.sh # dist/: worker.js, pkg/ (wasm-bindgen), abi/ (ring)
PROFILE=dev sh build.sh
```

Needs the `wasm32-unknown-unknown` target, clang with the wasm32 target (ring) and wasm-bindgen-cli matching Cargo.lock. `npm run build` at the repository root does not run it (no Rust toolchain assumed), so after changing `crates/webpod-net*` or `src/worker.js` run `sh build.sh` again, or `dist/` keeps the old Worker. Serve `dist/` next to the page. The rings live in the engine's `SharedArrayBuffer`, so the page must be cross-origin isolated, and the Worker script must be served with `Cross-Origin-Embedder-Policy: require-corp` too (or through the SDK's `coi-serviceworker.js`).

## Use

```js
import { Pod, netWorker } from "@webpodjs/sdk";

const pod = await Pod.boot({
  persist: "my-pod", // also keys the pod CA in OPFS
  engine: { manifestUrl, net: netWorker("/net-worker/worker.js"), fs },
  network: {
    corsProxy: { url: "https://cors.example/", token },
    relay: { url: "wss://relay.example/v1/connect", getToken: () => fetch("/api/relay-token").then((r) => r.text()) },
    routes: [
      { host: "*.pypi.org", via: "cors-proxy" },
      { host: "db.internal", ports: 5432, via: "relay" },
      { host: "10.0.0.0/8", via: "deny" },
    ],
  },
});
```

The SDK passes `network` to the Worker before the engine attaches the NIC, and installs the pod CA in the guest (the agent's `caCertificate`), so `curl https://...`, pip, npm and git trust TLS interception without flags.

### Network options (`NetworkOptions`)

| Field | Meaning |
|---|---|
| `mode` | `"browser"` (default) or `"none"`: HTTP, HTTPS and WebSocket are denied unless a route allows them; no relay default |
| `corsProxy` | URL or `{ url, token? }` of a webpod CORS proxy, for `via: "cors-proxy"` routes |
| `relay` | `{ url, token?, getToken? }`: an L4 relay; raw TCP goes through it by default. `getToken()` runs in the page and is called for each relay connection (also after the relay rejects an expired token) |
| `dns` | `{ upstream? }` or `false`: with a relay, the upstream resolver of the records other than A and AAAA ("DNS" below); `upstream`: `"host:port"` (default `"9.9.9.9:53"`), `"[ipv6]:port"`, or a name the relay resolves. `false`: none; none either while the routes do not send TCP to the upstream through the relay (a deny rule for it, `mode: "none"` without a route) |
| `routes` | `[{ host?, ports?, protocol?, via, stripHeaders? }]`, first match wins. `host`: `example.com`, `*.example.com`, `10.0.0.0/8` or `*`; `ports`: one port or `[lo, hi]`; `protocol`: `http`, `tls`, `websocket`, `tcp`, `udp`; `via`: `fetch`, `websocket`, `cors-proxy`, `relay`, `deny`. `stripHeaders: "non-safelisted"` (with `via: "fetch"`): only CORS-safelisted request headers, so no preflight (registry.npmjs.org refuses preflights); all others, `Authorization` too, are dropped |
| `lan`, `hostname` | join the page LAN of that name (see below); `lan: { name, allow }` limits what this guest may open connections to |
| `mtu` | link MTU, default 65520 like the QEMU-Wasm engine's virtio-net `host_mtu` (both must match; large frames are about 3x faster than 1500 under TCG) |

Defaults after the routes: the public npm and PyPI registries (`registry.npmjs.org`, `registry.yarnpkg.com`, `pypi.org`, `files.pythonhosted.org`) through `fetch()` with `stripHeaders: "non-safelisted"` (they send CORS headers but refuse the preflights that npm's and pip's own headers trigger, so public packages install without a CORS proxy; for private packages or `npm publish`, which need `Authorization`, route the registry through the CORS proxy), HTTP and intercepted HTTPS through `fetch()`, WebSocket through the browser, raw TCP and UDP through the relay if one is configured (otherwise TCP is reset and UDP answered with ICMP port unreachable). `mode: "none"` drops all of these. DHCP and DNS are answered by the gateway itself: queries to any server on port 53 get fake IPs unless a rule routes them (`{ host: "8.8.8.8", ports: 53, protocol: "udp", via: "relay" }`). Relayed UDP is one relay stream per guest 4-tuple, one DATA frame per datagram, closed after 60 s idle; the Cloudflare relay refuses UDP. A `tls` route to the relay tunnels HTTPS end to end instead of intercepting it.

### DNS

The gateway answers A queries with fake IPs and AAAA with no data, whatever the name. With a relay (and `dns` not `false`, and routes that send TCP to the upstream through the relay, as by default in `mode: "browser"`: a deny rule for it, or `mode: "none"` without a route, turns it off), the other record types (SRV, TXT, MX, NS, CNAME, CAA, NAPTR, SOA, TLSA, ANY, and PTR of addresses it did not give) come from `dns.upstream` (default `9.9.9.9:53`, Quad9: Cloudflare's resolvers are out of reach of a relay on Cloudflare Workers) over DNS over TCP (RFC 7766): one relay stream, opened at the first query and closed after 30 s without one, its queries pipelined; a query without an answer after 5 s fails (SERVFAIL), one whose stream ends goes once more on a new one (1 s later when it failed: the relay reconnects first). HTTPS and SVCB records stay without data (their address hints and ECH keys would take clients past the fake IPs and the TLS interception). At most 64 queries are in flight and 1024 questions wait; the guest has at most 16 DNS over TCP connections to the gateway. A and AAAA records are taken out of every answer (CNAMEs stay): the program asks the gateway for the A of a name next and gets its fake IP, so its connections go by name through the routes and deny rules. Answers are cached by name and type for their TTL (at most 300 s; NXDOMAIN and no data for the SOA's minimum, at most 60 s; 512 answers or 256 KiB in all) and shared with host processes (`query` below). A guest's UDP answer fits the size its query offers (EDNS0, at most 4096; else 512 bytes), truncated with TC otherwise; the gateway answers DNS over TCP too (c-ares asks again there). The gateway's own names (`host.webpod.internal`, LAN peers, `localhost`) never go upstream. When the relay refuses the upstream (its destination policy, a token's `allow`: RST 4), queries fail at once for 30 s (SERVFAIL; ESERVFAIL with the reason for host processes) instead of timing out. Without a relay, or with `dns: false`, they have no data, as before.

Privacy: the names go to the relay's operator and to the upstream resolver, which sees the relay's address, not the user's. `dns: false` keeps them in the pod.

## Messages

Host -> Worker (its wasm is fetched by the first of `start`, `attach` and `ca`: the SDK sends `start` once the FS Worker is open when the boot asks for the workspace first):

```ts
{ type: "start", network?: object /* workerNetworkConfig(NetworkOptions): no functions */, caKey?: string | null,
  logLevel?: "error" | "warn" | "info" | "debug" | "trace" /* default warn */, guest?: false /* none attached (yet) */ }
{ type: "attach", memory: SharedArrayBuffer, toEngine: number, fromEngine: number, mac?: string,
  /* and start's fields, when it was not started */ } // after a start with guest: false: a guest joins (a host-only
  // pod's attached later, docs/design/attach-guest.md): the stack's other ports and localhost are its from then on
{ type: "detach" } // the engine is gone: its rings are not read again; the stack goes on
{ type: "inbound", port: MessagePort } // transferred; docs: packages/sdk/src/net/protocol.ts
{ type: "ca" }
{ type: "relay-token", id: number, token?: string, error?: string }
{ type: "peer", id: number, hostname: string, index: number, port: MessagePort } // transferred
{ type: "peer-gone", id: number }
{ type: "stats" }
{ type: "stop" }
```

Worker -> host:

```ts
{ type: "started", version } // after start: this build's version (src/worker.js VERSION, the package's for a release, 0.0.0 in the repository), which host-exec's controller compares with the SDK's
{ type: "ready", version } // after attach
{ type: "detached" }
{ type: "ca", pem: string } // the CA certificate only ("" before start)
{ type: "relay-token-request", id: number } // answered by the SDK with network.relay.getToken()
{ type: "peer-added", id: number } // the route to that peer is in place
{ type: "stats", stats: Stats | null } // null before start
{ type: "stopped" }
{ type: "log", level: string, text: string } | { type: "error", message: string }
```

`start` makes the stack (and loads or makes the CA) without a NIC: host processes' sockets and the page's connections to their ports work from then on, and what the stack would send the guest is dropped until `attach` gives it the engine's rings; an `attach` without a `start` does both. The SDK starts it with the pod's devices, before the engine (`docs/design/staged-boot.md`), and a pod keeps it across engines: `detach` when one goes, `attach` again for the next.

`netWorker()` in the SDK implements the host side, including the token round trip (a function cannot be sent to a Worker). Without an `onLog` it prints warnings and errors with `console.warn`: a failed `fetch()` is logged with the request's method and origin (the guest only gets a 502 whose status line and body carry the reason, and browsers do not say why a fetch failed).

### Stats

`stats` (`netWorker().stats()` in the SDK) returns the Worker's gauges, for soak tests, leak hunting and diagnostics panels. Connection gauges drop back to 0 when traffic stops:

| Field | Meaning |
|---|---|
| `tcpFlows` | guest TCP connections the gateway terminates (all kinds) |
| `httpExchanges`, `websockets`, `streams`, `udpFlows` | HTTP exchanges in flight, proxied WebSockets, raw relay streams, guest UDP flows through relays |
| `inbound`, `pageConnections` | page connections to the guest (`pod.fetch`, previews, `pod.net.connect`) in the stack, and their MessagePorts |
| `sockets`, `orphans` | smoltcp sockets (listeners and the DNS / DHCP sockets included), aborted ones waiting for their RST |
| `buffered` | bytes held in connection buffers (both directions) |
| `queuedFrames` | frames queued in the gateway and the Worker (from and to the guest, for peers) |
| `fetches`, `egressWebsockets`, `queuedCompletions` | `fetch()` calls in flight, browser WebSockets, egress results not yet applied |
| `queuedBytes`, `heldBytes`, `heldPeak` | response body bytes among those results; read from `fetch()` and not copied into wasm memory yet (a chunk is copied as the stack makes room), now and at most |
| `relayConnections`, `relayStreams` | WebSockets to relays, streams on them |
| `fakeIps`, `peers`, `peerPorts`, `pendingInbound` | names holding a fake IP, LAN peers in the stack and their ports, inbound ports waiting for attach |
| `wasmMemory` | bytes of wasm memory (it never shrinks) |
| `at` | when the Worker handled the request (`performance.timeOrigin + performance.now()`) |

## Page LAN

Pods of one page with the same `network.lan` name form a LAN: `curl http://pod-b:8000` from one guest reaches another, over any protocol (TCP, UDP, ICMP), with real source addresses.

- **Addresses**: each member's link is a /26 in 198.19.0.0/16 (the upper half of the benchmarking range, unused by real networks; fake IPs come from 198.18.0.0/16), picked by a hash of its `hostname` (`lanIndex()` in the SDK; the next free one on a collision), so it is the same after a reboot or a snapshot restore. The guest gets it by DHCP (gateway.1, guest.2). Pods without `lan` keep 192.168.127.0/24.
- **Names**: every member's DNS answers the other members' host names with their real addresses.
- **Forwarding**: the gateway routes frames for another member's link at L3 (MAC rewrite, TTL - 1) instead of terminating them, and hands them to that member's net Worker over a `MessageChannel`: the SDK connects every pair of members' Workers when they attach (`peer`) and disconnects them on dispose (`peer-gone`). Frames never pass through the page's main thread.
- **Allow list**: `lan: { name, allow: ["pod-b:8000", "db:5432-5433", "*:22", "cache"] }` limits the connections this guest may open (TCP SYNs get a RST, other packets are dropped); `[]` allows none. Replies within connections other members opened always pass, so isolating an untrusted pod only needs its own list.

## Host sockets

Host mode runs node on the page; its sockets come here. The controller gives each host process a MessagePort: `{ type: "host-socket", id, port }` (transferred), and `{ type: "host-socket-close", id }` when the process is gone (its connections are dropped). A host connection is routed exactly as a guest connection to the same address: the same router (routes, `mode`, CORS proxy, relay, deny), sniffing, HTTP proxy and egress, and names resolve in the guest's DNS (fake IPs). Loopback is refused (localhost is not the browser's).

On the port, the process sends `{ type: "lookup", id, host }` (answered `{ type: "lookup", id, address }`, IPv4), `{ type: "query", id, name, qtype }` (a record type other than A and AAAA, the DNS type's number; "DNS" above: answered `{ type: "query", id, result }`, `result` what node's `dns.resolve*` gives, or `{ type: "query", id, code, reason? }`, c-ares's code, `reason` when the pod is the cause: no resolver, the relay refused, no answer), `{ type: "connect", id, address, port }` (answered `connected`, or `reset` with a reason), `{ type: "tls", id, servername }` before any data (answered `{ type: "tls", id, error? }`, below), `{ type: "data", id, data }`, `{ type: "end", id }` (FIN) and `{ type: "close", id }` (destroy); it acknowledges what it took with `{ type: "ack", id, bytes }` (at most 1 MiB is unacknowledged). This Worker sends `{ type: "data", id, data }`, `{ type: "end", id }` and `{ type: "reset", id, reason }`.

**Listening.** The host (not the process: its listen is synchronous and goes through the controller, which also asks the guest's agent, docs/design/agent-protocol.md "Host listen") sends `{ type: "host-listen", req, id, port }` (port 0: any free one), answered `{ type: "host-listen", req, port }` or `{ type: "host-listen", req, error: "EADDRINUSE" }` when another process listens on it (the same process may listen on it again, at another address: counted), and `{ type: "host-unlisten", id, port }`. While the port is listened, the page's connections to it (`inbound`: pod.fetch, previews, pod.net.connect, a preview's WebSocket) and the guest's TCP connections to the gateway's address on it (the agent's forwarder) go to the process instead of the guest: `{ type: "accept", id, port }` on its port, with an id this Worker picks (negative), then the same `data` / `end` / `reset` and `ack` / `close` as a connection of its own. Registrations are by the current listener: after an unlisten, new connections go to the guest again (vite 8 listens, closes and listens again on its port); accepted ones go on. The gateway serves only UDP itself (DNS 53, DHCP 67), and TCP 53 when it forwards DNS, which a host listener on 53 takes over. `host-socket-close` ends the process's listens too.

**Passing a connection.** A process that sends a connection to another over IPC (node's `send(message, socket)`) detaches it with `{ type: "pass", id }`: from then on this Worker holds the stack's events for it, and answers `{ type: "passed", id, token }` (`token` null when the connection was gone), the last message of that connection to the process. The other process adopts it with `{ type: "adopt", id, token }`, its own id: what was held goes to it, then the connection is its own (a reset when the token is unknown). One not adopted within 30 s is aborted. An adopted connection that the first process accepted closes as accepted ones do when its new process ends.

**The pod's localhost.** A process's `connect` to `127.0.0.1` or `::1`: where a host process listens on that port, the two connections are joined here (the listener gets `accept`); otherwise this Worker asks the host for the guest's localhost with `{ type: "host-connect-guest", req, port }`, answered `{ type: "host-connect-guest", req, port }` (the agent's one-time port, docs/design/agent-protocol.md HostConnect) or `{..., error }`, and dials that port on the guest's address from the gateway (a refusal is `reset`). Other loopback addresses stay refused.

**The end of a process.** A process's `close` of a connection it ended (`end` first) is close(2) after shutdown: what it sent is still delivered, nothing more is reported; without the `end` it is a reset. When it exits it sends `{ type: "bye" }` last: `host-socket-close` (which comes on another channel) ends its listens at once, as an exit closes a listening socket (a killed process sends no `bye`, and a dev server restarted at the old one's exit listens on the same port right away: nest start --watch), then waits for the `bye` (at most a second), so the response a server wrote just before exiting is not lost; then the connections it accepted close that way and the ones it opened are reset.

TLS is not done in the process (design §7.1): after `tls`, the connection carries the plaintext of TLS, which is handled as intercepted HTTPS (the browser checks the certificate). TLS that does not carry HTTP, TLS whose route is a relay (which needs the TLS bytes) and STARTTLS are refused, the reason starting with `unsupported`. On a connection to the pod's localhost joined to a host listener, `tls` is answered at once when that listener is a TLS server (https, tls, http2's secure server), whose process sent `{ type: "tls-listen", port, certs }` after its listen: both ends carry plaintext (that server takes it as TLS, M3), and the answer is `{ type: "tls", id, local: true, certs }`, the server's certificate chain (DER, or null) for the client to check as node would. To any other listener (a proxy or a port forwarder, which would pass the plaintext on, to the network too) and to the guest's localhost it is refused.

## The pod CA

Generated on the first start (P-256, valid 10 years) and kept **inside the Worker**: with a `caKey` it is saved as `webpod-net/<caKey>.ca.pem` in the Worker's OPFS and reloaded next boot, so the fingerprint, and every trust store the guest already wrote, survive reboots. The page only ever receives the certificate (`ca` message). Without OPFS (e.g. WebKit with a temporary profile) a new CA is generated each boot and a warning is logged.

## Scheduling

While frames or egress data move, the Worker polls again immediately, yielding through one reused `MessageChannel` every 16 rounds (timers are clamped to 4 ms; a new channel per yield piles up in WebKit, which then slows down every MessagePort, `pod.fetch` included). When idle it sleeps until a guest frame arrives (`Atomics.waitAsync` on the ring, 50 ms watchdog; 4 ms without `waitAsync`), an egress completion or page command notifies it, or the stack's next TCP timer is due.

## Tests

 attaches this Worker with the SDK's `netWorker()` to a simulated guest over real rings: DHCP, DNS, every egress case, CA persistence, pod.fetch / pod.net.connect / previews, and the relay token flow. `node <browser> networker`.
