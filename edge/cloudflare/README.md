# webpod edge on Cloudflare

One Worker with two routes:

- `/v1/connect` — the L4 relay ([relay protocol v1](../../docs/relay-protocol.md)): each WebSocket
  session gets its own Durable Object, which opens TCP streams with `cloudflare:sockets`
  `connect()`. UDP is not available on Cloudflare (`OPEN` udp → `RST` 10) and neither is inbound.
- `/v1/fetch` — the [CORS proxy](../../docs/cors-proxy-protocol.md). The Workers runtime decodes
  compressed bodies, so responses carry `X-Webpod-Body-Decoded: 1`.

Both apply the destination policy: names are resolved with DoH (`cloudflare-dns.com`), private /
reserved addresses are refused and the relay connects to the checked IP; port 25 is refused
(Cloudflare blocks it anyway, as well as Cloudflare's own IPs). Tokens are JWTs issued by your
backend (`aud` `webpod-relay` / `webpod-cors-proxy`); audit lines go to the Worker logs.

```sh
npm install
npx wrangler secret put RELAY_SECRET   # >= 32 bytes, or RELAY_ED25519_PUBLIC_KEY (hex)
npx wrangler secret put CORS_SECRET    # or CORS_ED25519_PUBLIC_KEY
npx wrangler deploy
npm test                               # runs the Worker in workerd (Miniflare) against local servers
```

Variables (`wrangler.toml`): `ALLOWED_ORIGINS`, `MAX_TOKEN_LIFETIME`, `DENIED_PORTS`, `MAX_STREAMS`.
Development only: `ALLOW_PRIVATE=1` (reach private addresses), `ALLOW_OPEN=1` (CORS proxy without
tokens). Billing: the relay keeps a Durable Object alive while streams are open; idle sessions
hibernate.
