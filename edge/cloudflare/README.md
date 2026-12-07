# webpod edge on Cloudflare

One Worker with two routes:

- `/v1/connect` — the L4 relay ([relay protocol v1](../../docs/design/relay-protocol.md)): each WebSocket
  session gets its own Durable Object, which opens TCP streams with `cloudflare:sockets`
  `connect()`. UDP is not available on Cloudflare (`OPEN` udp → `RST` 10) and neither is inbound.
- `/v1/fetch` — the [CORS proxy](../../docs/design/cors-proxy-protocol.md). The Workers runtime decodes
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

Variables (`wrangler.toml`): `ALLOWED_ORIGINS`, `MAX_TOKEN_LIFETIME`, `DENIED_PORTS`, `MAX_STREAMS`,
`RELAY_REGION` (see Placement).
Development only: `ALLOW_PRIVATE=1` (reach private addresses), `ALLOW_OPEN=1` (CORS proxy without
tokens). Billing: the relay keeps a Durable Object alive while streams are open; idle sessions
hibernate.

## Placement

Each relay session runs in its own Durable Object. Without a hint Cloudflare creates it near the
data center that took the client's WebSocket. That is usually best: a relayed round trip goes
client → that data center → the object → the target, so an object far from the data center adds
a hop. A location hint asks for a region instead:

- `wss://<worker>/v1/connect?region=<hint>`, one of `wnam`, `enam`, `sam`, `weur`, `eeur`,
  `apac`, `oc`, `afr`, `me`. `auto` picks the client's region from `request.cf` (Middle East →
  `me`, the rest of Asia → `apac`, Europe east of 20°E → `eeur`, North America west of 100°W →
  `wnam`, and so on); `none` keeps Cloudflare's placement. Anything else is refused with 400. In
  the SDK this is just the relay URL (`network.relay.url`).
- `RELAY_REGION` sets the default for connections without `?region=` (unset: `none`).
- Hints are best effort and only apply when an object is created, which is every session here.

Hints help clients whose traffic is served by data centers far from them, which can happen from
networks with poor peering to Cloudflare (from mainland China, traffic is often served outside
the mainland, sometimes from the US). If that data center is far from the client, `auto` puts the
object near the client but adds a long hop between the data center and the object, so measure
before choosing: every session logs a `welcome` audit line with the data center (`colo`), the
client's `country` and the `hint`; compare relay PING round trips with `?region=` set and unset
from the clients' networks.
