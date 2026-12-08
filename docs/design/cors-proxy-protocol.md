# webpod CORS proxy protocol v1

Status: **v1**, implemented by `crates/webpod-cors-proxy` (self-hosted Rust binary) and the Cloudflare Worker of [webpod-edge](https://github.com/webpodjs/webpod-edge) (`src/cors.js`), and used by webpod-net's `CorsProxy` route (the net Worker's `corsProxy` option and `via: "cors-proxy"` routes, [net-worker README](../../packages/net-worker/README.md)).

The CORS proxy lets the browser egress reach HTTP(S) servers that do not send CORS headers (apt, pip and npm registries, most APIs) and restores what `fetch()` hides: forbidden request headers (`Cookie`, `User-Agent`, `Referer`, `Origin`...), `Set-Cookie` and every other response header, and 3xx responses with their `Location`. It is still HTTP: it does not replace the L4 relay for raw TCP.

## 1. Request

The guest's request becomes one `fetch()` to the proxy:

```
<METHOD> <base>/v1/fetch
X-Webpod-Url: https://pypi.org/simple/requests/
X-Webpod-Request-Headers: [["user-agent","pip/24.0"],["accept","*/*"],["cookie","a=1"]]
X-Webpod-Redirect: manual
Authorization: Bearer <token> (if the proxy requires it)
Content-Type: <the request's content type, if any>

<request body, as is>
```

- The method is the guest's method; the body is forwarded unchanged.
- `X-Webpod-Url` (required): the absolute target URL (`http:` or `https:`).
- `X-Webpod-Request-Headers` (required, may be `[]`): JSON array of `[name, value]` pairs, in order, duplicates allowed. It carries **all** end-to-end request headers, including those the browser will not let the page set. Hop-by-hop headers (`Connection`, `Keep-Alive`, `TE`, `Transfer-Encoding`, `Upgrade`, `Proxy-*`) and `Host` are ignored by the proxy (`Host` comes from the URL). Names and values are JSON strings; the header itself stays ASCII (non-ASCII characters are \u-escaped).
- `X-Webpod-Redirect` (optional): `manual` (default: the proxy returns 3xx responses as they are) or `follow`.
- Headers on the request to the proxy other than these and `Authorization` / `Content-Type` are ignored (they are the browser's, not the guest's).

## 2. Response

The proxy always answers `200` for a completed exchange, whatever the target's status, so that the browser never follows or hides a redirect and every status is readable:

```
HTTP/1.1 200 OK
Access-Control-Allow-Origin: <origin or *>
Access-Control-Expose-Headers: X-Webpod-Status, X-Webpod-Status-Text, X-Webpod-Response-Headers, X-Webpod-Final-Url, X-Webpod-Proxy-Error, X-Webpod-Body-Decoded
X-Webpod-Status: 302
X-Webpod-Status-Text: Found
X-Webpod-Response-Headers: [["location","/next"],["set-cookie","a=1; Path=/"],["set-cookie","b=2"],["content-encoding","gzip"],["content-length","443"]]
X-Webpod-Final-Url: <url after redirects, only with follow>

<target response body, byte for byte (still compressed if the target compressed it)>
```

- `X-Webpod-Response-Headers`: every response header line from the target, in order, separate lines kept (several `Set-Cookie`), including `Content-Encoding` and `Content-Length`. Its encoded size is limited to **32 KiB** (the smallest common limit along the way: Cloudflare and many reverse proxies reject larger response headers). A target whose headers exceed it gets `502` with `X-Webpod-Proxy-Error: response-headers-too-large` instead of a partial header list. The same 32 KiB limit applies to `X-Webpod-Request-Headers` (`431`, `request-headers-too-large`).
- The proxy does **not** set `Content-Encoding` on its own response, so the browser does not decode: the guest receives the target's bytes and headers exactly, like through a normal HTTP proxy (webpod-net passes such responses with `body_decoded = false`).
- `X-Webpod-Body-Decoded: 1`: a proxy whose HTTP client always decodes bodies (the Cloudflare Worker: the Workers runtime decodes gzip/br/deflate) says so; the header list still carries the target's `Content-Encoding` / `Content-Length`, and the client must drop them and re-frame the body (webpod-net: `body_decoded = true`). Exposed like the other `X-Webpod-*` headers.
- The proxy requests the target with the guest's `Accept-Encoding` (from the JSON headers).
- Bodies are streamed in both directions; the proxy does not buffer whole bodies.

### Proxy errors

When the exchange could not be completed the proxy answers a non-200 status with a JSON body and `X-Webpod-Proxy-Error`:

| status | `X-Webpod-Proxy-Error` | meaning |
|---|---|---|
| 400 | `bad-request` | missing/invalid `X-Webpod-Url` or `X-Webpod-Request-Headers` |
| 431 | `request-headers-too-large` | `X-Webpod-Request-Headers` over 32 KiB |
| 401 | `unauthorized` | token missing, invalid or expired |
| 403 | `denied` | destination policy (private ranges, blocked ports, not allowed) |
| 413 | `too-large` | request body over the configured limit (reserved: the current proxies end the upstream request instead) |
| 429 | `rate-limited` | quota exceeded (reserved: not sent by the current proxies) |
| 502 | `upstream` | DNS failure, connection refused or reset, TLS failure |
| 502 | `response-headers-too-large` | the target's response headers exceed 32 KiB once encoded |
| 504 | `timeout` | upstream timed out |

webpod-net turns these into the same 502/504 + `X-Webpod-Error` responses as direct fetch failures, with the proxy's message.

## 3. CORS of the proxy itself

- `OPTIONS <base>/v1/fetch` (preflight) answers `204` with `Access-Control-Allow-Origin` (configured origins, or `*`), `Access-Control-Allow-Methods: *`, `Access-Control-Allow-Headers: X-Webpod-Url, X-Webpod-Request-Headers, X-Webpod-Redirect, Authorization, Content-Type`, `Access-Control-Max-Age: 86400`.
- The proxy never forwards the browser's own cookies (`credentials: "omit"` on the egress side; the proxy ignores incoming `Cookie`).

## 4. Security

Same rules as the relay ([relay-protocol.md](relay-protocol.md) §4–6, including token issuance by the application backend): optional bearer token (JWT, `aud` = `"webpod-cors-proxy"`), destination policy applied after DNS resolution to the address actually connected (private, loopback, link-local and metadata ranges denied), redirects followed only to allowed destinations, request body size limit (`--max-body`, default 256 MiB), audit log without payloads. Per-tenant rate limits are left to the deployment. An open proxy without a token is only acceptable on localhost for development.

## 5. Degraded mode: cors-anywhere style proxies

A `CorsProxy` route whose base URL does not speak this protocol (listed in webpod-net's `WebEgressConfig::prefix_proxies`; the net Worker does not expose this) is used as `<base><target url>`: only CORS is solved; forbidden headers, `Set-Cookie`, 3xx and encodings behave as with direct `fetch()`.
