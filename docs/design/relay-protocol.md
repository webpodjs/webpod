# webpod relay protocol v1

Status: **v1**, implemented by `crates/webpod-relay-proto` (codec, no I/O), `crates/webpod-relay` (self-hosted, tokio) and the Cloudflare relay (Worker + Durable Object, [webpod-edge](https://github.com/webpodjs/webpod-edge)). The browser side is a `Relay` route in webpod-net (`crates/webpod-net/src/web/relay.rs`): the gateway terminates the guest's TCP and UDP and carries the byte streams, not IP packets, over one WebSocket.

Why L4 and not L2 (c2w-net style Ethernet over WebSocket): the relay needs no TCP/IP stack (cheap on Cloudflare, where CPU time is billed), the browser already terminates TCP in smoltcp, overhead per byte is a few header bytes instead of Ethernet+IP+TCP, and destination policy (SSRF) is enforced on names and ports the relay understands.

## 1. Transport

- One WebSocket per pod: `wss://<relay>/v1/connect`, subprotocol `webpod-relay.v1`. Binary messages only; each message carries exactly one frame (§2). Text messages are a protocol error.
- WebSocket is the only transport. WebTransport could carry the same frames as an alternative, but WebSocket stays mandatory (iOS has no WebTransport).
- The browser cannot set headers on a WebSocket, so authentication happens in the first frame (`HELLO`), not in the URL (URLs end up in logs).
- Keepalive: either side sends `PING` every 20 s when idle; a side that hears nothing for 60 s closes the connection. WebSocket ping/pong may be used in addition.
- When the WebSocket closes, every stream on it is gone (equivalent to `RST`). The client reconnects with backoff and a fresh token; open guest connections are reset.

## 2. Frames

All integers are big-endian.

```
+--------+--------+-----------------------------------+------------------+
| type u8| flags u8| stream u32 | payload... |
+--------+--------+-----------------------------------+------------------+
```

`flags` is reserved (send 0, ignore on receipt). `stream` is 0 for session frames. Streams are opened by the client with odd ids (1, 3, 5,...), never reused within a session; even ids are reserved for relay-initiated streams (inbound port forwarding, not implemented).

| type | name | dir | stream | payload |
|---|---|---|---|---|
| 0x01 | `HELLO` | C→R | 0 | `version u16`, `token_len u16`, `token` (UTF-8 JWT) |
| 0x02 | `WELCOME` | R→C | 0 | `version u16`, `window u32` (initial per-stream window, both directions), `max_streams u16`, `features u32` (bit 0: UDP, bit 1: inbound, reserved) |
| 0x03 | `GOAWAY` | R→C | 0 | `code u16`, `reason` UTF-8. No new `OPEN`; existing streams continue. Also sent before closing on auth failure. |
| 0x08 | `PING` | both | 0 | `nonce u64` |
| 0x09 | `PONG` | both | 0 | the same `nonce u64` |
| 0x10 | `OPEN` | C→R | id | `proto u8` (1 = TCP, 2 = UDP), `port u16`, `host_len u8`, `host` (DNS name or IP literal, ASCII) |
| 0x11 | `OPENED` | R→C | id | `family u8` (4 or 6), address (4 or 16 bytes): the address actually connected, for diagnostics |
| 0x12 | `RST` | both | id | `code u16`, `reason` UTF-8. Ends the stream in both directions; also the answer to a failed `OPEN`. |
| 0x20 | `DATA` | both | id | bytes. TCP: part of the stream (≤ 65536 bytes per frame). UDP: exactly one datagram. |
| 0x21 | `FIN` | both | id | none. TCP half-close: the sender will send no more `DATA`. A stream is done when both sides sent `FIN` (or on `RST`). |
| 0x22 | `WINDOW` | both | id | `increment u32` |

A client may send `DATA` right after `OPEN` (before `OPENED`) within the initial window; the relay buffers it until connected or discards it with `RST`.

### Versions and features

`HELLO.version` is the highest version the client speaks; the relay answers `WELCOME` with the version it will use (≤ the client's) or `GOAWAY` 7 if it supports none of them. Optional capabilities are announced in `WELCOME.features` (bit 0 UDP, bit 1 inbound; other bits reserved and ignored by clients that do not know them). A peer only sends frame types of the negotiated version, plus types belonging to features the other side announced, so a conforming peer never receives an unknown type. Unknown frame types are therefore a protocol error: the receiver sends `GOAWAY` (code 7) and closes.

### Flow control

Credit-based, per stream and per direction. Each side may have at most `window` (from `WELCOME`, default 256 KiB) unacknowledged `DATA` payload bytes in flight on a stream; the receiver returns credit with `WINDOW` as it consumes data (the browser: when the guest's TCP socket accepted it; the relay: when the upstream socket accepted it). A sender with no credit stops reading its source, which propagates backpressure end to end. Exceeding the window is a protocol error (`RST` code 7).

UDP streams use the same credit for datagrams; when credit is exhausted the sender drops datagrams (UDP semantics) instead of buffering.

## 3. Error codes

| code | meaning |
|---|---|
| 1 | connection refused |
| 2 | host or network unreachable |
| 3 | timed out (connect or idle) |
| 4 | denied by destination policy (private, loopback, link-local, metadata, blocked port, not in the token's allow list) |
| 5 | DNS resolution failed |
| 6 | quota exceeded (streams, rate or byte budget) |
| 7 | protocol error |
| 8 | reset by the remote peer |
| 9 | too many streams |
| 10 | unsupported (e.g. UDP on Cloudflare) |
| 11 | authentication failed (missing, invalid or expired token) — `GOAWAY` only |
| 12 | relay shutting down — `GOAWAY` only |

The browser maps codes 1/2/3/5/8 to TCP resets of the guest connection (after a refused `OPEN` the guest sees a reset as if the server had refused), 4/6/9/10 likewise, with a diagnostic log line naming the reason.

## 4. Authentication

`HELLO.token` is a JWT (RFC 7519) issued by the application's backend, never embedded in a public page as a long-lived secret.

- Algorithms: `HS256` (shared secret) or `EdDSA` (Ed25519 public key configured on the relay).
- Required claims: `aud` = `"webpod-relay"`, `exp` (the relay rejects tokens valid for more than its configured maximum, default 1 h), `sub` (tenant id, used for quotas and logs).
- Optional claims: `nbf`; `allow`: list of destination patterns (`"*.github.com:22"`, `"10.0.0.0/8:*"` is still subject to the private-range policy unless the operator enables it); `streams`: max concurrent streams; `bps`: rate limit in bytes per second (each direction); `bytes`: total byte budget for the session; `udp`: `false` to forbid UDP.
- The relay answers `WELCOME` or `GOAWAY` (code 11) and closes. No frame other than `HELLO` is accepted before `WELCOME`; `HELLO` must arrive within 10 s.

### Issuing tokens

Neither the relay nor the CORS proxy issues tokens: the application's backend does, for a user it has authenticated, and hands the token to the page. Recommended: `exp` at most 15 minutes ahead (the relay's `max_token_lifetime` caps it, default 1 h), `sub` = the end user or workspace you want quotas and audit lines for (not one shared value for everyone), `allow` as narrow as the use case permits. Example (Node.js, HS256 with the relay's shared secret):

```js
import { createHmac } from "node:crypto";
const b64url = (b) => Buffer.from(b).toString("base64url");
export function relayToken(userId, secret, { ttl = 600, allow } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ sub: userId, aud: "webpod-relay", iat: now, exp: now + ttl,...(allow && { allow }) }));
  const sig = createHmac("sha256", secret).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${sig}`;
}
// GET /api/relay-token -> { token: relayToken(session.userId, process.env.WEBPOD_RELAY_SECRET) }
```

For EdDSA the backend signs with an Ed25519 private key and the relay only holds the public key (`--ed25519-public-key`), which is preferable when the relay runs outside your trust boundary. `webpod-relay token` issues HS256 tokens for development.

The SDK's `network.relay` takes either a fixed `token` or a `getToken()` callback, which is called for every (re)connection, including after `GOAWAY` 11 (an expired token). The CORS proxy (`network.corsProxy`) takes a fixed `token`.

## 5. Destination policy (SSRF)

Applied by every relay implementation, after DNS resolution, to every address it would connect to (the relay connects to the address it checked, so DNS rebinding cannot bypass it):

- Always denied unless the operator explicitly allows them: `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16` (incl. cloud metadata `169.254.169.254`), `172.16.0.0/12`, `192.0.0.0/24`, `192.168.0.0/16`, `198.18.0.0/15`, `224.0.0.0/4`, `240.0.0.0/4`, `255.255.255.255`; IPv6 `::/128`, `::1`, `fc00::/7`, `fe80::/10`, `ff00::/8`, IPv4-mapped/compatible forms of the IPv4 ranges, `64:ff9b::/96` translations of them; the relay's own addresses.
- Port 25 (SMTP) denied by default; operators can configure port allow/deny lists.
- The token's `allow` list, if present, further restricts destinations.

### Host names from the gateway

The guest resolves names through webpod's DNS, which hands out fake IPs (`198.18.0.0/16`). The gateway maps a fake IP back to the name the guest asked for, and `OPEN.host` carries that **name**; the relay resolves it and applies this policy to the result. Consequences:

- A connection to a fake IP the gateway has no name for (stale, or a guest that invented one) is reset locally and never reaches the relay.
- A connection to an IP literal (the guest skipped DNS, or used another resolver) sends the literal as `OPEN.host`; the same policy applies to it, so private literals are refused.
- TLS connections routed to a relay keep the SNI name as host when there is one.

### The pod's DNS resolver

With a relay the gateway resolves the DNS records other than A and AAAA (SRV, TXT, MX,...) through it (`network.dns`): one TCP stream to the upstream resolver, `9.9.9.9:53` (Quad9) unless `network.dns.upstream` names another, carrying DNS over TCP (RFC 7766: 2-byte length prefixes, queries pipelined), opened at the first query and closed after 30 s without one. An upstream given as a name is resolved by the relay, as every `OPEN.host`. What operators must allow: that host:port, in the relay's port policy and in the `allow` list of tokens that have one. A refused `OPEN` (`RST` 4) is not retried: the pod's queries fail at once (SERVFAIL) for 30 s and host processes get the reason. A deployment that must not see the names (or must not reach a public resolver) issues tokens whose `allow` leaves it out, or the app sets `network.dns: false` (or a route that denies the upstream: the pod forwards only while its routes send that TCP to the relay).

## 6. Limits and audit

Per tenant (`sub`) and per session: max concurrent streams, token-bucket rate limit, total byte budget, connect timeout (default 10 s), idle timeout per stream (default 5 min TCP, 60 s UDP).

Audit log: one JSON line per stream when it ends: time, tenant, session, stream id, proto, host, port, connected address, bytes up/down, duration, result code. Payloads are never logged.

## 7. Implementations

| | self-hosted (`webpod-relay`) | Cloudflare (Worker + Durable Object) |
|---|---|---|
| TCP | yes | yes (`cloudflare:sockets` `connect()`; port 25 and Cloudflare IPs blocked by the platform) |
| UDP | yes | no (`OPEN` proto 2 → `RST` 10) |
| DNS | system resolver | DoH (`cloudflare-dns.com`) |
| inbound | not implemented (feature bit 1 reserved) | no |
| scaling | one process | one Durable Object per session (`newUniqueId`), so sessions spread over the network; WebSocket Hibernation API (auth state in the socket attachment) lets idle sessions without open streams be evicted |
| code | `crates/webpod-relay` | [webpod-edge](https://github.com/webpodjs/webpod-edge) (JavaScript, tested in workerd via Miniflare) |
