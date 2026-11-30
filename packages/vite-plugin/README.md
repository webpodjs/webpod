# @webpodjs/vite-plugin

Runs webpod pods in a Vite app: cross-origin isolation, the engine and Worker builds, pod images
and the preview service worker, and a ready-made `bootPod()`.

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
| Assets | Served under `<base>webpod/`: `engine/`, `fs-worker/`, `net-worker/`, `images/<name>/`, `sw.js` (the SDK's preview service worker), with Range requests (images load lazily, chunk by chunk), correct MIME types (`application/wasm`) and `Cross-Origin-Resource-Policy`. |
| Build | `vite build` copies them into `<outDir>/webpod/` (`copy: { images: false }` to host the images elsewhere, `copy: false` for none). |
| `virtual:webpod` | `urls`, `images`, `preview` (options for `pod.net.expose`) and `bootPod(options)`: FS Worker on the image, net Worker, `Pod.boot` with the engine, all through `@webpodjs/sdk`'s public API. |

`bootPod` options: `image` (name, default the first), `id` (persistent pod id, default `"webpod"`),
`memory` and `cpus` (default: the boot snapshot's, else `"1GiB"` and 1), `dataSize` (default 2 GiB;
quota follows what the guest writes), `cmdline` (extra kernel arguments; default: the boot
snapshot's), `boot` (boot snapshot URL, default the image's; `false` for none), `workspace` (the
shared `/workspace`, default true; `false` for none), `network` (`NetworkOptions`, or `false`),
`fs` (extra FS Worker init fields, e.g. `restore`), `onLog`, `onConsole`.

**Boot snapshots**: an image directory with `boot/boot.json` (`webpod-build snapshot <image>
--engine <engine dist>`, made with bootPod's defaults: 1 GiB, 2 GiB data disk, `/workspace`,
guest networking) is served with it, and a *new* pod (its data disk never written) of that image
resumes the snapshot instead of booting Linux (`Pod.boot({ engine: { bootSnapshot } })`: the FS
Worker imports it, only the chunks it lacks and packed, restores its data disk, and the engine
resumes from it; node image: pod ready in a few seconds instead of about 20). If it does not match the
engine or the pod's configuration (memory, cmdline, devices, image), the pod boots cold. Builds
copy `boot/` without the raw `ram.img` / `data.img` (sparse, only a fallback for their `.wpz`).

Plugin options: `engine` (required), `images`, `path` (default `"webpod"`), `fsWorker` / `netWorker`
(build directories; default the installed `@webpodjs/fs-worker` / `@webpodjs/net-worker`, `netWorker: false`
for no guest networking), `isolation`, `copy`, `devRelay` (below).

## Guest networking

`bootPod({ network })` takes the SDK's `NetworkOptions`: CORS proxy, relay (`token` or
`getToken()`), routes, `mode: "none"`, page LAN (`lan`, `hostname`); see `docs/deploy.md` and
`packages/net-worker/README.md`. For raw TCP / UDP during development, `devRelay` signs tokens for a
local relay so the app needs no backend yet:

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

`devRelay` exists only under `vite dev` (`<base>webpod/relay-token`, HS256, 10 minutes); in a build
and in `vite preview` it is `null` and your backend issues the tokens.

The preview service worker's scope is `<base>webpod/`, so it never controls the app's own pages;
previews live at `<base>webpod/__webpod/<pod>/<port>/`.

## Production hosting

The built app needs the same two headers on its pages, and the assets need Range support (any
static host or CDN has it). See `docs/deploy.md`.

## Test

```sh
npm run build && npm test     # node --test: a real Vite dev server and build
```
