# webpod-cors-proxy

Reference implementation of the [webpod CORS proxy protocol](../../docs/design/cors-proxy-protocol.md)
for webpod's `CorsProxy` egress route: reaches HTTP(S) servers without CORS headers (package
registries, APIs) and restores what `fetch()` hides (forbidden request headers, `Set-Cookie`,
3xx with `Location`, the original encoding).

```sh
export WEBPOD_CORS_SECRET=$(openssl rand -hex 32)
cargo run --release -p webpod-cors-proxy -- --listen 0.0.0.0:8791 --secret-env WEBPOD_CORS_SECRET \
    --allow-origin https://app.example.com
# development only (loopback, no tokens):
cargo run -p webpod-cors-proxy -- --no-auth
```

- Tokens: JWT (`aud: "webpod-cors-proxy"`, HS256 with a ≥ 32-byte secret or EdDSA) issued by your
  backend, sent as `Authorization: Bearer`. Without a verifier the proxy only binds loopback.
- Destination policy as for the relay: private, loopback, link-local/metadata, CGNAT, reserved and
  multicast addresses are refused after resolution (the resolver hands hyper only checked
  addresses) and for IP literals; port 25 refused; redirects (with `X-Webpod-Redirect: follow`)
  are checked hop by hop.
- Bodies are streamed both ways, request bodies limited by `--max-body` (default 256 MiB); one
  JSON audit line per request on stdout (tenant, peer, method, URL, result, duration), no payloads.
- Put a TLS terminator in front, or a CDN: the proxy speaks HTTP/1.1 and HTTP/2 (h2c).

## Behind a TLS-intercepting gateway

Upstream TLS is verified against the web PKI roots. Where egress goes through a gateway that
re-signs TLS with its own CA (corporate networks, some sandboxes), every HTTPS target fails with
`invalid peer certificate: UnknownIssuer`; `--extra-ca <pem file>` adds that CA (or a private
one) to the trusted roots: `webpod-cors-proxy --no-auth --extra-ca /usr/local/share/ca-certificates/gateway.crt`.
