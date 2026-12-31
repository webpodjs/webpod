# @webpodjs/vite-plugin

Runs webpod pods in a Vite app: cross-origin isolation, the engine and Worker builds, pod images and the preview service worker, and a ready-made `bootPod()`.

```js
// vite.config.js
import { defineConfig } from "vite";
import webpod from "@webpodjs/vite-plugin";

export default defineConfig({
  plugins: [
    webpod({
      engine: "../webpod/engines/qemu-wasm/dist",           // engine build (engine-manifest.json, ...)
      images: { node: "../webpod/dist/images/node" },     // webpod-build output, by name
    }),
  ],
});
```

```js
// main.js
import { bootPod, preview } from "virtual:webpod";       // types: /// <reference types="@webpodjs/vite-plugin/client" />

const pod = await bootPod({ image: "node", id: "my-project" });
console.log(await pod.exec("node", ["-e", "console.log(process.version)"]));
const url = await pod.net.expose(3000, preview);          // iframe.src = url
```

## What it does

| | |
|---|---|
| Isolation | `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` on the dev and preview servers (`isolation: false` to opt out). `require-corp` because Safari has no `credentialless`. |
| Assets | Served under `<base>webpod/v<version>/`, the installed SDK's version, in webpodexec.top's layout: `engine/`, `fs-worker/`, `net-worker/`, `images/<name>/`. They come with Range requests (images load lazily, chunk by chunk), correct MIME types (`application/wasm`) and `Cross-Origin-Resource-Policy`. A release's packages are cached for good under `vite preview` (below). The SDK's preview service worker is served at `<base>webpod-sw.js`. |
| Build | `vite build` copies them into `<outDir>/webpod/v<version>/` (`copy: { images: false }` to host the images elsewhere, `copy: false` for none). |
| `virtual:webpod` | `urls`, `images`, `preview` (options for `pod.net.expose`) and `bootPod(options)`: FS Worker on the image, net Worker, `Pod.boot` with the engine, all through `@webpodjs/sdk`'s public API. |
| Preview origin | With `previewOrigin`, previews run on an origin of their own (below): on the next port under `vite dev` and `vite preview`, in `dist-preview/` for a build. |
| Execution origin | With `executionOrigin`, `bootPod` boots pods in an origin of their own (below): port + 2 of the other loopback name under `vite dev` and `vite preview`, in `dist-exec/` for a build. |
| Dependency optimizer | On Vite before 8, `@webpodjs/sdk` is left out of `optimizeDeps` (added to the app's own `exclude`): Vite 5–7 bundle it into `node_modules/.vite/deps/` under `vite dev`, where the Worker it loads next to its module is not. |
| Host processes | With `hostExec` (experimental), @webpodjs/host-exec's node Worker and npm's tree are served too, and `bootPod({ hostExec: { node: true } })` runs node, npm and npx on the host, in the execution origin (below). |

`bootPod` options: `image` (name, default the first), `id` (persistent pod id, default `"webpod"`), `memory` and `cpus` (default: the boot snapshot's, else `"1GiB"` and 1), `dataSize` (default 2 GiB; quota follows what the guest writes), `cmdline` (extra kernel arguments; default: the boot snapshot's), `boot` (boot snapshot URL, default the image's; `false` for none), `bootSnapshotResume` (`"always"`: resume it on every boot, below), `workspace` (the shared `/workspace`, default true; `false` for none), `network` (`NetworkOptions`, or `false`), `fs` (extra FS Worker init fields, e.g. `restore`), `onLog` (the engine's, the FS and net Workers' and host-exec's logs; `hostExec.onLog` takes host-exec's instead), `onConsole`, `executionOrigin` (`false`: in this page although the plugin has one), `hostExec` (`HostExecOptions`; the plugin's Worker and tree by default, and the whole `/workspace` shared), `waitFor` (`"host"`: resolves once the workspace and host processes are ready, the guest booting on, `pod.ready.guest`; `"workspace"`: once the workspace is, host processes starting on, `pod.ready.host`; default `"guest"`), `ephemeral` (`Pod.boot`'s: nothing of the pod kept, `id` then names no storage).

**Boot snapshots**: an image directory with `boot/boot.json` (`webpod-build snapshot <image> --engine <engine dist>`, made with bootPod's defaults: 1 GiB, 2 GiB data disk, `/workspace`, guest networking) is served with it, and a *new* pod (its data disk never written) of that image resumes the snapshot instead of booting Linux (`Pod.boot({ engine: { bootSnapshot } })`: the FS Worker imports it, only the chunks it lacks and packed, restores its data disk, and the engine resumes from it; node image: pod ready in a few seconds instead of about 20). Its later boots resume it too, on the pod's own data disk, when the snapshot is of 0.5's `webpod-build` (taken before the data disk; `dataSize` must then be the snapshot's), an older one on the first boot only. If it does not match the engine or the pod's configuration (memory, cmdline, devices, image), the pod boots cold. Builds copy `boot/` without the raw `ram.img` / `data.img` (sparse, only a fallback for their `.wpz`). Variants of other guest RAMs next to it (`boot-<ram>/`, webpod-images' `boot-384m/`) are served and copied the same way, and `bootPod` passes them all (`images[name].bootVariants`): the SDK takes the one of `memory`, else on a phone or tablet the one of the least memory.

**Caching**: a new version changes the path of a release's files (`v<version>/`). The plugin caches a package's files for good only when the installed package is at the SDK's version and that version is a release, not the repository's `0.0.0`. For those files, `vite preview` sends `Cache-Control: public, max-age=31536000, immutable`:
- `fs-worker/`, `net-worker/` and `host-exec/`;
- in the execution origin, `sdk/` too;
- npm's tree (`host-exec/tree.bin`), whose URL in `urls.hostExecTree` carries its content hash (`?<hash>`).

The rest is revalidated (`no-cache` with an `ETag`): `engine/` and `images/` (your own directories, which can change while the version stays the same), and everything under `vite dev`. For a deployed build, give your host the same rules (`docs/deploy.md`, "What `vite build` produces"). `dist-exec/`'s `_headers` already has them.

Plugin options: `engine` (required), `images`, `path` (default `"webpod"`; the assets are in its `v<version>/`), `fsWorker` / `netWorker` (build directories; default the installed `@webpodjs/fs-worker` / `@webpodjs/net-worker`, `netWorker: false` for no guest networking), `isolation`, `copy`, `devRelay`, `previewOrigin`, `executionOrigin` and `hostExec` (below).

## Guest networking

`bootPod({ network })` takes the SDK's `NetworkOptions`: CORS proxy, relay (`token` or `getToken()`), routes, `mode: "none"`, page LAN (`lan`, `hostname`); see `docs/deploy.md` and `packages/net-worker/README.md`. For raw TCP / UDP during development, `devRelay` signs tokens for a local relay so the app needs no backend yet:

```js
webpod({ engine, images, devRelay: { allow: ["github.com:22"] } })   // url, secretEnv, sub, ttl too
```

```sh
export WEBPOD_RELAY_SECRET=$(openssl rand -hex 32)
cargo run -p webpod-relay -- serve --listen 127.0.0.1:8790 --secret-env WEBPOD_RELAY_SECRET &
npx vite
```

```js
import { bootPod, devRelay } from "virtual:webpod";
const pod = await bootPod({ network: { relay: devRelay } });   // devRelay: { url, getToken }
```

`devRelay` exists only under `vite dev` (`<base>webpod/relay-token`, HS256, 10 minutes); in a build and in `vite preview` it is `null` and your backend issues the tokens.

## Previews

Without `previewOrigin`, previews go where the SDK puts them by default (`Pod.defaultPreviewRelay`): from 0.2.0 on, its own preview origins, one per preview on `webpodsandbox.top` (`docs/deploy.md`, "Previews and isolation"). With `previewOrigin: false` (and with an unreleased SDK, whose default it is), `preview` points `pod.net.expose` at the preview service worker on the app's origin (`<base>webpod-sw.js`, scope `<base>`): previews live at `<base>__webpod/<pod>/<port>/` and run with the app's privileges, so only preview code you trust; their pages see that prefix in `location` (client-side routers need it as their base, `docs/deploy.md`, "Paths in a preview"). So do previews on the plugin's `previewOrigin` under `vite dev`, one origin for all previews; the SDK's default ones are each the root of an origin of its own.

`previewOrigin` puts them on an origin of their own, where the guest's pages cannot reach the app's DOM, storage or tokens (`docs/deploy.md`, "Previews and isolation"); `preview` then holds the relay URL (`{ relay }`) and `PodPreview` / `pod.net.expose(port, preview)` need no change:

```js
webpod({ engine, images, previewOrigin: true })                  // vite dev / vite preview
webpod({ engine, images, previewOrigin: {                        // vite build
  url: "https://preview.example-usercontent.com/",               // where dist-preview/ is hosted
  hosts: ["https://app.example.com"],                            // the app's origins
} })
```

- `vite dev` and `vite preview` serve it on the next port of the same host (`port` to choose), for the app on that host and port only: another origin, the same site.
- `vite build` writes `outDir` (default `dist-preview/`): the SDK's relay page and preview worker, `webpod-preview.json` listing `hosts`, and `_headers` (Netlify, Cloudflare Pages) with `Cross-Origin-Embedder-Policy`, `Cross-Origin-Resource-Policy: cross-origin` and `frame-ancestors`; other hosts need these headers too. Host it on another site than the app, at `url`; without `url`, the build expects it on the port after the app's, as `vite preview` does.

## Execution origin

`executionOrigin` makes `bootPod` boot pods in a cross-origin iframe on a site of their own (`Pod.boot({ executionOrigin })`, `docs/deploy.md`, "Execution origin"): the engine, the Workers and the guest then cannot reach the app's storage, cookies or DOM. `virtual:webpod` exports its page's URL as `executionOrigin`.

```js
webpod({ engine, images, executionOrigin: true })                // vite dev / vite preview
webpod({ engine, images, executionOrigin: {                      // vite build
  url: "https://exec.example-sandbox.net/",                      // where dist-exec/ is hosted
  hosts: ["https://app.example.com"],                            // the app's origins
} })
```

Its files are under `webpod/v<version>/`, as on `webpodexec.top`, so a build of yours and webpodexec.top can stand in for each other:
- `url: "https://webpodexec.top/"` boots there;
- `bootPod({ executionOrigin: "https://<host>/webpod/v<version>/sdk/exec-frame.html" })` boots in either kind of deploy, chosen at run time.

- `vite dev` and `vite preview` serve it on port + 2 (`port` to choose) of the other loopback name, `127.0.0.1` for an app on `localhost` and the other way round: another site, as it must be. Only on this machine (it listens on 127.0.0.1).
- `vite build` writes `outDir` (default `dist-exec/`):
  - under `webpod/v<version>/`: the SDK's `dist` as `sdk/` (with `exec-frame.html` and `webpod-exec.json` listing `hosts`), and its own copy of the engine, Workers and images;
  - at its root, `_headers` (Netlify, Cloudflare Pages) with the headers of the table in `docs/deploy.md` and the caching above. Other hosts need them too.

  Host it on another site than the app, at `url`: the frame is then `<url>webpod/v<version>/sdk/exec-frame.html`.
- An execution origin per embedder (`docs/deploy.md`, "An execution origin per embedder"): `executionOrigin: { namespace: true }` serves it on `<key>.localhost` under `vite dev` and `vite preview` (`virtual:webpod`'s `executionOrigin` has `{key}`, which `bootPod` fills in with the page's key), its pages only to the embedder of that key; for a build, `{key}` in `url` (`"https://{key}.exec.example-sandbox.net/"`), on a host that does the same (webpodjs/webpod-exec's Worker).

## Host processes

`hostExec` (experimental) serves @webpodjs/host-exec's node Worker under `<base>webpod/v<version>/host-exec/` and, in the execution origin, under its `webpod/v<version>/host-exec/` with its CSP (`connect-src 'none'`: no request leaves it; `docs/deploy.md`, "Execution origin"). `tree` is npm's read-only tree, a file (host-exec's `test/npm-tree.mjs` packs one), served as `host-exec/tree.bin` (its URL with its content hash); a build writes its gzip copy next to it, `host-exec/tree.bin.gz` (`gzipCopy(data)`, exported: gzip with the tree's size in its header), which the SDK fetches first (`docs/deploy.md`, "Headers"). With it the plugin turns `executionOrigin` on unless it is `false`: the code npm installs then runs apart from the app.

```js
webpod({ engine, images, hostExec: { tree: "./npm-tree.bin" } })  // + executionOrigin: { url, hosts } for a build
// in the app
const pod = await bootPod({ hostExec: { node: true } });
await pod.exec("npm", ["install"], { cwd: "/workspace/app" });   // pod.hostExec.status, runner "host"
```

`executionOrigin: false` (in the plugin's options or `bootPod`'s) runs host processes in the app's page: only for code you trust.

## Production hosting

The built app needs the same two headers on its pages, and the assets need Range support (any static host or CDN has it). See `docs/deploy.md`.

## Test

```sh
npm run build && npm test     # node --test: a real Vite dev server and build
```
