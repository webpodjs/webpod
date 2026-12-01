# webpodexec.top

The shared execution origin of webpod apps (`docs/deploy.md`, "Execution origin"): a pod booted with
`executionOrigin: "https://webpodexec.top/webpod/v<version>/sdk/exec-frame.html"` runs in a hidden, cross-origin
isolated frame of this site, away from the app's origin, its storage and its cookies. The site is a registrable
domain of its own, so it is another site than every app that embeds it.

Per SDK version, under `/webpod/v<version>/`:

| Path | What | Where |
|---|---|---|
| `sdk/` | `@webpodjs/sdk`'s `dist` (`exec-frame.html`, `exec/frame.js`), and `webpod-exec.json` (`{ "hosts": ["*"] }`) | static assets |
| `engine/` | the engine's runtime files (`guest/` and `agent/` are inside `webpod-guest.data`) | static assets |
| `fs-worker/`, `net-worker/`, `host-exec/` | the Workers' `dist`: Workers are same-origin with their page | static assets |
| `images/<name>/` | the built-in images with their boot snapshots (`root.erofs` is 175 MB, over the static assets' 25 MiB) | R2 `webpod-exec`, key = URL path, through the Worker (Range requests) |

Every response has `Cross-Origin-Embedder-Policy: require-corp` and `Cross-Origin-Resource-Policy: cross-origin`;
each version's frame page and Worker scripts get the Content Security Policy that version's `@webpodjs/vite-plugin`
gives an execution origin (`executionHeaders(path, ["*"])`, written into `_headers` by `headers.mjs`): so a
version's CSPs are the ones its SDK was tested with, and a later plugin never changes an older version's.

`hosts: ["*"]` (and `frame-ancestors *`) is safe here because browsers partition an embedded frame's storage by
the top-level site: every app that embeds the frame gets an empty, separate execution origin of its own.

The Worker (`src/worker.js`) only sees the paths that are not a static file: it serves `/webpod/v<version>/images/`
from R2 (single `bytes=` ranges, `ETag`, 304, 416) and answers 404 otherwise, 405 to methods other than GET and HEAD.

## Set up (once)

- **Domain**: the `webpodexec.top` zone in the same Cloudflare account (`wrangler.toml`: a custom domain route).
- **R2**: `npx wrangler r2 bucket create webpod-exec`.

## Deploy a version

From the version's release assets (`gh release download v<version> --repo mirrorange/webpod -D <dir>`, or the
directory `scripts/release/build-assets.sh` wrote):

```sh
cd deploy/webpodexec-top && npm install
npx wrangler login # or CLOUDFLARE_API_TOKEN
sh deploy.sh 0.2.0 /path/to/release-assets # build.sh, the version's images to R2, then wrangler deploy
```

A deploy replaces the whole set of static assets, so `build.sh` rebuilds every version listed in `versions` from
its GitHub release (`gh release download`, cached in `~/.cache/webpod/releases`; gh must be logged in to the
private repository), adds the new one from the given directory, and `deploy.sh` uploads the new version's images to
R2 (older versions' are there from their own deploy) and appends it to `versions`: commit that file. The release
needs `webpodjs-host-exec-<version>.tgz` for pods to run host processes there, and `webpod-npm-tree-<version>.bin`
for npm (served as `host-exec/tree.bin`, the frame's default `hostExec.tree`); releases from 0.2.0 have both.

**Deploy the execution origin before publishing the SDK** whose default it is: until its files are live, a pod that
boots there fails with `ENGINE_UNAVAILABLE` (the frame does not answer), which is safe, but every app on that SDK
fails (`docs/release.md`; the same goes for `webpodsandbox.top`'s relay).

## Local check

```sh
npm test # R2 paths, ranges, headers, _headers (headers.mjs)
sh deploy.sh <version> /path/to/release-assets --local # dist/, and the images into wrangler dev's local R2
npx wrangler dev --port 8790
```

then an app on another site (`http://127.0.0.1:<port>`, cross-origin isolated) booting
`Pod.boot({ executionOrigin: "http://localhost:8790/webpod/v<version>/sdk/exec-frame.html", engine: { manifestUrl:
"/webpod/v<version>/engine/engine-manifest.json", fs: { url: "/webpod/v<version>/fs-worker/worker.js", init: {
imageUrl: "/webpod/v<version>/images/base/root.erofs", manifestUrl: "/webpod/v<version>/images/base/root.erofs.wpim",
… } } } })`. Checked that way with develop's SDK, the 0.1.3 engine and base image (as `0.0.0-t92`): the pod boots in
the frame and runs `sh` in Chromium, Firefox and WebKit.
