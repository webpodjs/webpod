# webpod.top

The public demo: `examples/mini-ide` (editor, terminal and live preview on a node pod) on a
Cloudflare Worker. Workers static assets serve the page, without running the Worker; an R2 bucket
serves the pod image, through the Worker. Every response has the cross-origin isolation headers.

| What | Where | Why |
|---|---|---|
| `index.html`, `webpod-sw.js` (preview service worker) | static assets | revalidated with the ETag (the static assets' default `Cache-Control`) |
| `assets/*` (Vite, hashed names) | static assets | cached for a year |
| `webpod/v<version>/engine/`, `fs-worker/`, `net-worker/` | static assets | every file is under 25 MiB (largest: `webpod-guest.data`, 21 MB); cached for a year |
| `webpod/v<version>/images/node/` (`root.erofs`, `.wpim`, `.wpz`, `boot/`) | R2 `webpod-demo`, key = URL path | the FS Worker reads them with Range requests; `root.erofs` is 175 MB; cached for a year |
| any other file over 25 MiB | R2 | the static assets limit (`build.sh` moves it there) |

The webpod assets live under `webpod/v<version>/` (the Vite plugin's `path`, `WEBPOD_PATH` in
`examples/mini-ide/vite.config.js`), so a new engine or image gets new URLs and the year-long cache
is safe. Deploy them as a whole with a new version: a boot snapshot only resumes on the engine
it was made with.

Static assets are answered before the Worker runs, so they cost no Worker request; their headers
come from `_headers` (`build.sh` copies it into `dist/public`): `Cross-Origin-Opener-Policy:
same-origin`, `Cross-Origin-Embedder-Policy: require-corp` and `Cross-Origin-Resource-Policy:
same-origin` on every file, a year of cache under `assets/` and `webpod/`. The Worker
(`src/worker.js`) only sees the paths that are not a file there: it handles GET and HEAD, serves
them from R2 with the same headers, and answers 404 otherwise. R2 objects are served with single
`bytes=` ranges (206 with `Content-Range`, or 416), `Accept-Ranges`, `ETag` and `Last-Modified`,
conditional requests (304), and a `Content-Type` taken from the file extension. No relay or CORS proxy is configured: guest HTTP(S) goes through the browser's
`fetch()` and reaches only servers that allow the page's origin (npm and PyPI do).

## Build

From the repository root, after `npm install && npm run build`, `sh packages/fs-worker/build.sh`
and `sh packages/net-worker/build.sh`. Use an engine and a node image with its boot snapshot from
the same release (or `ENGINE=<engine> images/build.sh node`):

```sh
deploy/webpod-top/build.sh /path/to/engine /path/to/images/node 0.1.0
# dist/public: 31 files, 55 MB; dist/r2: 11 objects, 263 MB
```

## Deploy

```sh
cd deploy/webpod-top && npm install
npx wrangler login                          # or CLOUDFLARE_API_TOKEN
npx wrangler r2 bucket create webpod-demo   # once
sh deploy.sh                                # uploads dist/r2, then wrangler deploy (custom domain webpod.top)
```

`deploy.sh` uploads every object in `dist/r2`, then deploys the Worker with `dist/public` as its
static assets (`wrangler.toml`: route `webpod.top` as a custom domain, which needs the zone in the
same account; bucket `webpod-demo`).
`wrangler r2 object put` takes files up to 300 MiB, enough for `root.erofs`.

## Local check

```sh
sh deploy.sh --local                        # the R2 objects into wrangler dev's local bucket
npx wrangler dev                            # http://localhost:8787
npm test                                    # the Worker's ranges, headers and errors
```

Checked with `wrangler dev` 4.169.1 and Playwright, headless. Chromium 159: pod up from the boot
snapshot in 4.5 s, preview at 15.9 s, `node` in the terminal at 20.6 s. Firefox 159: 6.1 s, 20.7 s
and 27.0 s.
