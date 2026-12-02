# webpodsandbox.top

Preview origins for webpod apps, one per preview: an app that sets
`relay: "https://{id}.webpodsandbox.top/v<version>/preview-relay.html"` (`pod.net.expose`, or the
vite plugin's `previewOrigin.url`) shows each preview on `<id>.webpodsandbox.top`, a random name
per pod and port, so the guest's pages reach neither the app nor other previews
(`docs/deploy.md`, "Previews and isolation"). The domain is a registrable domain of its own, so
previews are another site than `webpod.top` and any app that embeds them.

Workers static assets serve, per SDK version (`build.sh`):

| Path | |
|---|---|
| `/v<version>/preview-relay.html`, `preview-relay.js`, `preview-serviceworker.js` | `@webpodjs/sdk`'s `dist` of that version |
| `/v<version>/webpod-preview.json` | `{ "hosts": ["*"] }`: any app may use it |

with `Cross-Origin-Embedder-Policy: require-corp` and `Cross-Origin-Resource-Policy: cross-origin`
(apps are cross-origin isolated and embed it), from `_headers`; each version's
`preview-serviceworker.js` also gets `Service-Worker-Allowed: /`. From 0.3.0 the relay registers that
worker for the whole origin, and the preview is the origin's root (`https://<id>.webpodsandbox.top/`);
older versions' relays register it in their directory, with previews under
`/v<version>/__webpod/<podId>/<port>/`. Static assets are answered before
the Worker runs, so they cost no Worker request and need no R2. The Worker (`src/worker.js`)
answers only the rest: 405 for methods other than GET and HEAD, and 404 pages. Preview content
never reaches the domain: the preview service worker answers in the browser, from the app's pod
through the relay. A preview URL opened in a tab of its own gets a 404 page explaining that (the
browser partitions the frame's service worker under the app's site). The files are served on any
name under the domain, not only the SDK's 32-hex-digit ones (the Worker does not see those
requests); an app that picks a name of its own only shares its previews' origin with itself.

`hosts: ["*"]` is safe here because every preview has an unguessable name of its own, and
browsers partition the service workers of embedded frames by the top-level site: another site
embedding a name gets its own, empty worker.

## Set up (once)

- **DNS**: a proxied wildcard record `*` in the `webpodsandbox.top` zone (`AAAA 100::`, the
  Worker answers).
- **Certificate**: Universal SSL covers `webpodsandbox.top` and `*.webpodsandbox.top`, which is
  every preview name (one label).
- Optional: list `webpodsandbox.top` on the Public Suffix List, so previews cannot share cookies
  through `Domain=webpodsandbox.top` (a pull request to `publicsuffix/list` by the domain's
  owner, with its `_psl` TXT record).

## Deploy a version

```sh
cd deploy/webpodsandbox-top && npm install
npx wrangler login                                  # or CLOUDFLARE_API_TOKEN
sh deploy.sh 0.1.3 ../../packages/sdk/dist          # build.sh, then wrangler deploy
```

A deploy replaces the whole set of static assets, so `build.sh` rebuilds every version listed in
`versions` from its `@webpodjs/sdk` package on npm, adds the new one from the given `dist` and
appends it to `versions`: commit that file afterwards. The SDK build must be that version
(`scripts/release/version.mjs` sets `VERSION`); `build.sh` warns otherwise. `deploy.sh` with
no version redeploys the listed ones.

Up to 0.1.2 the files lived in the R2 bucket `webpod-sandbox`. Nothing reads it any more: delete
it after the first deploy of this layout.

## Local check

```sh
npm test                                            # host names, paths, 404, 405, _headers
sh deploy.sh 0.0.0 ../../packages/sdk/dist --local  # dist/public, with the dev SDK as v0.0.0
npx wrangler dev --var DOMAIN:localhost --port 8787 \
  --local-upstream 0123456789abcdef0123456789abcdef.localhost:8787
```

then a page of the app with `relay: "http://{id}.localhost:8787/v0.0.0/preview-relay.html"`
(Chromium resolves `*.localhost` to loopback and treats it as a secure context). `wrangler dev`
hands the Worker the upstream's host name instead of the one asked for, hence
`--local-upstream` with any valid name; the browser still sees an origin per preview. Checked
with `packages/e2e`'s pod-boot page (`&net=1&relay=...`) in headless Chromium, when the files
were in R2: the guest's page renders on `http://<id>.localhost:8787` and cannot reach the app.
With static assets, `wrangler dev` answers the four files with the headers of `_headers` (304 on
`If-None-Match`), the Worker's 404 pages and 405 for the rest, and the files `build.sh` takes
from npm are byte for byte the ones deployed for 0.1.1 and 0.1.2.
