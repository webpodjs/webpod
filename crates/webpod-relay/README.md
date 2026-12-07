# webpod-relay

Self-hosted relay for webpod's `Relay` egress route: raw TCP and UDP for pods (ssh, databases,
git over ssh, DNS), speaking [relay protocol v1](../../docs/design/relay-protocol.md) over WebSocket.

```sh
export WEBPOD_RELAY_SECRET=$(openssl rand -hex 32)
cargo run --release -p webpod-relay -- serve --listen 127.0.0.1:8790 --secret-env WEBPOD_RELAY_SECRET
# a short-lived token for tenant "dev" (normally issued by your backend, HS256 or EdDSA JWT):
cargo run -p webpod-relay -- token --secret-env WEBPOD_RELAY_SECRET --sub dev --ttl 600
```

Clients connect to `ws(s)://<host>/v1/connect` with subprotocol `webpod-relay.v1` and send the
token in the first frame. Put a TLS terminator (Caddy, nginx, a load balancer) in front for `wss://`.

Security defaults (docs/design/relay-protocol.md §4–6):

- every session needs a valid JWT (`aud: "webpod-relay"`, lifetime ≤ `--max-token-lifetime`,
  default 1 h); token claims can restrict destinations (`allow`), streams, rate (`bps`), total
  bytes and UDP;
- destinations are checked after DNS resolution and the checked address is the one connected:
  private, loopback, link-local, metadata (169.254.169.254), CGNAT, reserved and multicast ranges
  (and their IPv6 forms) are refused; port 25 is refused (`--deny-port`);
  `--allow-private` disables the range check for development relays on trusted networks only;
- per-stream credit flow control, per-session and per-tenant stream limits, connect / idle timeouts;
- one JSON audit line per stream on stdout (tenant, destination, connected address, bytes, duration,
  result); payloads are never logged.

Docker: `docker build -f crates/webpod-relay/Dockerfile -t webpod-relay .` (from the repository root).
