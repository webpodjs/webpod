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
(apps are cross-origin isolated and embed it), from `_headers`. From 0.3.0 the relay registers its
worker for the whole origin, and the preview is the origin's root (`https://<id>.webpodsandbox.top/`):
the `preview-serviceworker.js` of each version from 0.3.0 on also gets `Service-Worker-Allowed: /`, one
rule a version, which `build.sh` adds to `_headers` (`headers.mjs`). Older versions' relays register
it in their directory, with previews under `/v<version>/__webpod/<podId>/<port>/`, and their files keep
the headers they were deployed with. Static assets are answered before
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
npx wrangler login # or CLOUDFLARE_API_TOKEN
sh deploy.sh 0.1.3 ../../packages/sdk/dist          # build.sh, then wrangler deploy
```

A deploy replaces the whole set of static assets, so `build.sh` rebuilds every version listed in
`versions` from its `@webpodjs/sdk` package on npm, adds the new one from the given `dist` and
appends it to `versions`: commit that file afterwards. The SDK build must be that version
(`scripts/release/version.mjs` sets `VERSION`); `build.sh` warns otherwise. `deploy.sh` with
no version redeploys the listed ones.

Up to 0.1.2 the files lived in the R2 bucket `webpod-sandbox`. Nothing reads it any more: delete
it after the first deploy of this layout.

## Deploying 0.3.0

0.3.0 is the first version whose relay serves the preview at the origin's root: its worker needs
`Service-Worker-Allowed: /`, which `headers.mjs` gives `/v0.3.0/preview-serviceworker.js` (and every
later version's) and no older one's: a rule for `/*/preview-serviceworker.js` would have added the
header to 0.1.1–0.2.5's workers too, harmless (they ask for their directory) but a change to what they
were deployed with.

- Deploy from a tree whose `versions` lists 0.2.5 (`release/0.3.0` after 0.2.5's merge back into
  `develop`): `deploy.sh` refuses one that lacks a published version (`../check-versions.mjs`), and
  would otherwise stop serving it. Pre-releases are not required, and the version deployed is left out
  of the check, so `sh deploy.sh 0.3.0../../packages/sdk/dist` passes before 0.3.0 is on npm too.
- What changes: `/v0.3.0/` and its rule. Checked with 0.3.0-dev.5: the 40 files of 0.1.1–0.2.5
  that `build.sh` takes from npm are byte for byte the site's, and `wrangler dev` answers them with the
  same headers as the `_headers` deployed with 0.2.5; only the new version's worker has
  `Service-Worker-Allowed`.
- After the deploy: `curl -sI https://<32 hex digits>.webpodsandbox.top/v0.3.0/preview-serviceworker.js`
  has `service-worker-allowed: /`, `.../v0.2.5/preview-serviceworker.js` has not; and
  `packages/e2e`'s `preview-sandbox.spec.ts` against the site (below, with
  `WEBPOD_E2E_SANDBOX=https://{id}.webpodsandbox.top`), then `scripts/release/smoke.sh` on the
  default relay (`docs/release.md`).

## Local check

```sh
npm test # host names, paths, 404, 405, _headers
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

`packages/e2e/tests/preview-sandbox.spec.ts` checks every version's relay this way, each with its own SDK
(the preview under its prefix before 0.3.0, at the origin's root with that version's worker from 0.3.0
on; vite's HMR socket, a reload after `pushState`), and a vite dev server's preview and HMR in a
node-fast pod through the newest one (with `WEBPOD_E2E_POD=1` and a root staged by
`scripts/stage-pod.sh`, its `images/node-fast` and `tools/tree.bin`):

```sh
for v in $(grep -v '^#' versions); do # each version's SDK at /sdks/<version>/ of a root
  mkdir -p /tmp/roots/sdks/$v && npm pack -s --pack-destination /tmp @webpodjs/sdk@$v > /dev/null
  tar -xzf /tmp/webpodjs-sdk-$v.tgz -C /tmp/roots/sdks/$v --strip-components=2 package/dist
done
cp -r <the dist given to deploy.sh> /tmp/roots/sdks/0.3.0-dev.5
cd../../packages/e2e && WEBPOD_E2E_SANDBOX='http://{id}.localhost:8787' WEBPOD_E2E_ROOTS=/tmp/roots \
  WEBPOD_E2E_SDKS=$(grep -v '^#'../../deploy/webpodsandbox-top/versions | tr '\n')0.3.0-dev.5 \
  npx playwright test tests/preview-sandbox.spec.ts
```
