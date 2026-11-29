# Mini IDE

Editor, terminal and live preview on a webpod pod: the node image runs a dependency-free Node
server (`/app/server.js`) on port 3000; saving a file in the editor reloads the preview.

```sh
# from the repo root: SDK, Workers and the node image
npm install && npm run build
sh packages/fs-worker/build.sh && sh packages/net-worker/build.sh
images/build.sh node                         # dist/images/node
cd examples/mini-ide
WEBPOD_ENGINE=/path/to/engine-dist npx vite  # http://localhost:5173
```

`WEBPOD_ENGINE` defaults to `engines/qemu-wasm/dist`, `WEBPOD_IMAGES` to `dist/images`.
`vite build` writes a static site; `WEBPOD_COPY_IMAGES=1` also copies the image into it
(see `docs/deploy.md` for hosting).

What it uses: `@webpod/vite-plugin` (isolation headers, assets, `bootPod`), `@webpod/react`
(`PodProvider`, `PodFileTree`, `PodTerminal`, `PodPreview`, `useProcess`), `pod.fs` for the
editor. The project lives on the pod's persistent data disk: it survives reloads.
