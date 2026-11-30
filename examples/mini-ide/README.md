# Mini IDE

Editor, terminal and live preview on a webpod pod: the node image runs a dependency-free Node
server (`/app/server.js`) on port 3000; saving a file in the editor reloads the preview.

```sh
# from the repo root: SDK, Workers and the node image
npm install && npm run build
sh packages/fs-worker/build.sh && sh packages/net-worker/build.sh
ENGINE=/path/to/engine-dist images/build.sh node   # dist/images/node, with a boot snapshot
cd examples/mini-ide
WEBPOD_ENGINE=/path/to/engine-dist npx vite        # http://localhost:5173
```

`WEBPOD_ENGINE` defaults to `engines/qemu-wasm/dist`, `WEBPOD_IMAGES` to `dist/images`. With a release,
point them at its unpacked engine and at a directory holding the unpacked node image as `node/`
(`docs/quickstart.md`). The boot snapshot (`ENGINE=`, or the release's image) brings a new pod
up in about 5 s instead of 15 to 20; without one it boots Linux.
`vite build` writes a static site; `WEBPOD_COPY_IMAGES=1` also copies the image into it
(see `docs/deploy.md` for hosting).

Under `vite dev` the preview runs on an origin of its own (the plugin's `previewOrigin`:
`http://localhost:5174` next to the IDE on `:5173`), so the project's pages cannot reach the IDE's
storage or pods. A build does the same with `WEBPOD_PREVIEW_URL` (where `dist-preview/` is hosted,
on another site; `{id}` for an origin per preview) and `WEBPOD_PREVIEW_HOSTS` (the IDE's origins);
without them it previews on the IDE's own origin, so host it on an origin of its own
(`docs/deploy.md`, "Previews and isolation").

What it uses: `@webpodjs/vite-plugin` (isolation headers, assets, `bootPod`, `previewOrigin`), `@webpodjs/react`
(`PodProvider`, `PodFileTree`, `PodTerminal`, `PodPreview`, `useProcess`), `pod.fs` for the
editor. The project lives on the pod's persistent data disk: it survives reloads.
