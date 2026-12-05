# Mini IDE

Editor, terminal and live preview on a webpod pod, in two modes:

- **Fast mode** (the default): the `node-fast` image with host processes (`hostExec`,
  `docs/host-exec.md`): `node`, `npm` and `npx` run in the browser's own JavaScript engine, in the
  SDK's execution origin. The project is a small Vite app in `/workspace/app`: on the first visit the
  IDE runs `npm install` (its requests show in the preview pane), then `npm run dev` on port 3000;
  saving a file updates the preview through Vite's HMR.
- **Regular mode** (`?mode=guest`): the `node` image, node in the pod's emulated Linux, in this page.
  The project is a dependency-free Node server (`/app/server.js`) on port 3000; saving a file
  reloads the preview. (`npm install` of the Vite app takes minutes there.)

The terminal is a login shell on a PTY in the pod (`<PodTerminal>`); when it ends (`exit`, Ctrl-D) a line says how,
and Enter or its button starts another.

Each mode has its own pod (`mini-ide-fast`, `mini-ide`); the bar at the top shows the mode, host mode's
status (`pod.hostExec.status`) and the commands that ran in the guest instead of the host, with why
(its `fallback` events), and switches between them.

```sh
# from the repo root: SDK, Workers, host-exec, the images and npm's tree
npm install && npm run build
sh packages/fs-worker/build.sh && sh packages/net-worker/build.sh
ENGINE=/path/to/engine-dist images/build.sh node node-fast   # dist/images/{node,node-fast}, with boot snapshots
cd examples/mini-ide
WEBPOD_ENGINE=/path/to/engine-dist WEBPOD_NPM_TREE=/path/to/npm-tree.bin npx vite   # http://localhost:5173
```

With a release: `WEBPOD_ENGINE` its unpacked engine, `WEBPOD_IMAGES` a directory holding its
`node` and `node-fast` images unpacked as `node/` and `node-fast/` (default `dist/images`),
`WEBPOD_NPM_TREE` its `webpod-npm-tree-<version>.bin` (default `dist/npm-tree.bin`; without one, npm
does not run on the host). The boot snapshots bring a new pod up in a few seconds instead of 15 to 20.

Under `vite dev` and `vite preview` the fast mode's pod runs in the plugin's execution origin
(`http://127.0.0.1:5175`, another site than the IDE on `localhost:5173`), and previews run on an
origin of their own (`http://localhost:5174`), so neither the project's pages nor the code `npm
install` brings can reach the IDE's storage or pods. A build (`vite build`) boots the fast mode in
`WEBPOD_EXEC_URL`, by default the SDK's own execution origin (`https://webpodexec.top/webpod/v<SDK
version>/`, `deploy/webpodexec-top`), which serves the engine, the Workers, host-exec, npm's tree and
the images; the `dist-exec/` it also writes is a copy of that site (with `WEBPOD_EXEC_HOSTS`, the IDE's
origins), for a local check. Previews: `WEBPOD_PREVIEW_URL` and `WEBPOD_PREVIEW_HOSTS` (where
`dist-preview/` is hosted, and the IDE's origins), or the SDK's default (`Pod.defaultPreviewRelay`).
`WEBPOD_COPY_IMAGES=1` copies the images into the build (`docs/deploy.md` for hosting).
`WEBPOD_EXEC_ORIGIN=0` runs the fast mode's host processes in the IDE's page instead: for local checks
in Playwright's WebKit only, which gives a cross-site frame 100 MB of storage (Safari: GBs), less than a
booted pod and `npm install` take.

What it uses: `@webpodjs/vite-plugin` (isolation headers, assets, `bootPod`, `hostExec`,
`executionOrigin`, `previewOrigin`), `@webpodjs/react` (`PodProvider`, `PodFileTree`, `PodTerminal`,
`PodPreview`, `useProcess`), `pod.fs` for the editor. Each project lives on its pod's persistent
storage: it survives reloads.

## Test

`test/e2e.mjs` boots the IDE, waits for the preview, edits the page (the preview reloads), in the
fast mode edits the CSS (Vite's HMR, no reload), runs a command in the terminal and ends its shell twice
(`exit 3`, then Enter; Ctrl-D, then the button), a new one answering each time:

```sh
node test/e2e.mjs http://localhost:5173/ chromium               # vite dev; webkit too
node test/e2e.mjs "http://localhost:5173/?mode=guest" webkit
# a build as deployed: dist/ on localhost:4173, its dist-exec/ as the execution origin on 127.0.0.1:4175
WEBPOD_EXEC_URL=http://127.0.0.1:4175/ WEBPOD_EXEC_HOSTS=http://localhost:4173 WEBPOD_COPY_IMAGES=1 npx vite build
node test/serve-build.mjs &
node test/e2e.mjs http://localhost:4173/ chromium
```

`PW_IGNORE_HTTPS_ERRORS=1` behind a TLS-inspecting egress gateway (npm's registry). Playwright cannot
read the preview's frame in Firefox.
