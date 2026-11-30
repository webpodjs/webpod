# sandbox.webpod.top

Preview origins for webpod apps, one per preview: an app that sets
`relay: "https://{id}.sandbox.webpod.top/v<version>/preview-relay.html"` (`pod.net.expose`, or the
vite plugin's `previewOrigin.url`) shows each preview on `<id>.sandbox.webpod.top`, a random name
per pod and port, so the guest's pages reach neither the app nor other previews
(`docs/deploy.md`, "Previews and isolation").

The Worker (`src/worker.js`) only serves, for names of one 32-hex-digit label under the domain:

| Path | |
|---|---|
| `/v<version>/preview-relay.html`, `preview-relay.js`, `preview-serviceworker.js` | `@webpodjs/sdk`'s `dist` of that version |
| `/v<version>/webpod-preview.json` | `{ "hosts": ["*"] }`: any app may use it |

with `Cross-Origin-Embedder-Policy: require-corp` and `Cross-Origin-Resource-Policy: cross-origin`
(apps are cross-origin isolated and embed it). The files live in the R2 bucket `webpod-sandbox`,
under `v<version>/`; versions add up, so apps keep working on the SDK version they ship. Preview
content never reaches the Worker: the preview service worker answers in the browser, from the
app's pod through the relay. A preview URL opened in a tab of its own gets a 404 page explaining
that (the browser partitions the frame's service worker under the app's site).

`hosts: ["*"]` is safe here because every preview has an unguessable name of its own, and
browsers partition the service workers of embedded frames by the top-level site: another site
embedding a name gets its own, empty worker.

## Set up (once)

- **DNS**: a proxied wildcard record `*.sandbox` in the `webpod.top` zone (`AAAA 100::`, the
  Worker answers).
- **Certificate**: Universal SSL covers `webpod.top` and `*.webpod.top` only, not
  `*.sandbox.webpod.top`: order an advanced certificate for `*.sandbox.webpod.top` (Advanced
  Certificate Manager), or use a domain of its own (better isolation: another site than
  `webpod.top`; then change `routes`, `DOMAIN` and the apps' relay URL).
- **R2**: `npx wrangler r2 bucket create webpod-sandbox`.
- Optional: list `sandbox.webpod.top` on the Public Suffix List, so previews cannot share cookies
  through `Domain=sandbox.webpod.top`.

## Deploy a version

```sh
cd deploy/sandbox-webpod-top && npm install
npx wrangler login                                  # or CLOUDFLARE_API_TOKEN
sh deploy.sh 0.2.0 ../../packages/sdk/dist          # R2 v0.2.0/..., then wrangler deploy
```

The SDK build must be that version (`scripts/release/version.mjs` sets `VERSION`, which the
default relay URL will name); `deploy.sh` warns otherwise.

## Local check

```sh
npm test                                            # host names, paths, headers, 304, 404, 405
sh deploy.sh 0.0.0 ../../packages/sdk/dist --local  # the dev SDK's files into wrangler dev's R2
npx wrangler dev --var DOMAIN:localhost --port 8787 \
  --local-upstream 0123456789abcdef0123456789abcdef.localhost:8787
```

then a page of the app with `relay: "http://{id}.localhost:8787/v0.0.0/preview-relay.html"`
(Chromium resolves `*.localhost` to loopback and treats it as a secure context). `wrangler dev`
hands the Worker the upstream's host name instead of the one asked for, hence
`--local-upstream` with any valid name; the browser still sees an origin per preview. Checked
with `packages/e2e`'s pod-boot page (`&net=1&relay=...`) in headless Chromium: the guest's page
renders on `http://<id>.localhost:8787`, cannot reach the app, and the Worker only sees the four
files.
