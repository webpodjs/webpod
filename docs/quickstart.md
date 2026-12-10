# Quick start

[English](quickstart.md) | [简体中文](quickstart.zh-CN.md)

A Linux pod in a Vite app: boot it, run commands, show a terminal and a web server running in it. Everything runs in the browser tab; the server only serves static files.

## 1. Get the pieces (once)

From a release (`docs/deploy.md`, "Release assets"): the engine, the node image and the npm packages, all prebuilt for each other (the images are webpodjs/webpod-images' release of the same version; up to 0.3.2 they were in webpodjs/webpod's own).

```sh
v=X.Y.Z   # a release's version: https://github.com/webpodjs/webpod/releases
base=https://github.com/webpodjs/webpod/releases/download/v$v
images=https://github.com/webpodjs/webpod-images/releases/download/v$v   # up to 0.3.2: images=$base
mkdir -p webpod/engine webpod/images/node && cd webpod
curl -L "$base/webpod-engine-qemu-wasm-$v.tar.zst" | tar --zstd -x -C engine
curl -L "$images/webpod-image-node-$v.tar.zst" | tar --zstd -x -C images/node
for p in abi sdk vite-plugin react fs-worker net-worker; do curl -LO "$base/webpodjs-$p-$v.tgz"; done
```

Then, in step 2, install the tarballs (`npm install /path/to/webpod/webpodjs-*-$v.tgz @xterm/xterm`) and use `engine: "/path/to/webpod/engine"`, `images: { node: "/path/to/webpod/images/node" }`. The image's boot snapshot makes the first boot warm (a few seconds instead of about 20).

Or build everything from source:

```sh
git clone https://github.com/webpodjs/webpod && cd webpod
npm install && npm run build                   # SDK, Vite plugin, React components
sh packages/fs-worker/build.sh                 # FS Worker (Rust -> wasm; needs wasm-bindgen-cli)
sh packages/net-worker/build.sh                # net Worker (also needs clang for wasm32)
sh engines/qemu-wasm/build.sh                  # the engine, into engines/qemu-wasm/dist (needs Docker)
git clone https://github.com/webpodjs/webpod-images ../webpod-images
(cd ../webpod-images && ENGINE=../webpod/engines/qemu-wasm/dist sh build.sh node)   # dist/images/node, with a boot snapshot (needs mkfs.erofs >= 1.7)
```

The engine (QEMU-Wasm, GPL-2.0, distributed separately from the Apache-2.0 packages) is a dist directory with `engine-manifest.json`. In step 2, install the packages from `/path/to/webpod/packages/{sdk,vite-plugin,react,fs-worker,net-worker}` and use `engine: "/path/to/webpod/engines/qemu-wasm/dist"`, `images: { node: "/path/to/webpod-images/dist/images/node" }`. Without `ENGINE` the image has no boot snapshot and the first boot is a cold one (about 20 s).

## 2. An app

```sh
npm create vite@latest my-pod -- --template react && cd my-pod
npm install /path/to/webpod/webpodjs-*-$v.tgz @xterm/xterm   # $v as in step 1, or the packages you built
```

```js
// vite.config.js
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import webpod from "@webpodjs/vite-plugin";

export default defineConfig({
  plugins: [
    react(),
    webpod({ engine: "/path/to/webpod/engine", images: { node: "/path/to/webpod/images/node" } }),
  ],
});
```

```jsx
// src/App.jsx
import "@xterm/xterm/css/xterm.css";
import { bootPod, preview } from "virtual:webpod";
import { PodPreview, PodProvider, PodTerminal } from "@webpodjs/react";

const server = "require('http').createServer((q, s) => s.end('hello from the pod')).listen(3000)";

export default function App() {
  return (
    <PodProvider
      boot={async () => {
        const pod = await bootPod({ image: "node", id: "quickstart" });
        pod.spawn("node", ["-e", server]);
        return pod;
      }}
      preview={preview}
      fallback={<p>Booting…</p>}
    >
      <div style={{ height: 300 }}><PodTerminal /></div>
      <div style={{ height: 200 }}><PodPreview port={3000} /></div>
    </PodProvider>
  );
}
```

`npx vite`, open the page: the pod boots (with the release's node image, its boot snapshot brings the pod up in a few seconds; an image without one boots Linux, about 20 s; the image downloads lazily and is cached), the terminal is a shell in the pod and the frame shows the server's page.

Without React, `bootPod()` gives you the SDK's `Pod`:

```js
import { bootPod, preview } from "virtual:webpod";

const pod = await bootPod({ image: "node" });
console.log((await pod.exec("node", ["-e", "console.log(6 * 7)"])).stdout);   // "42\n"
await pod.fs.writeFile("/root/hello.txt", "hi");
const url = await pod.net.expose(3000, preview);                              // for an iframe
```

## 3. Next

- [webpod-examples](https://github.com/webpodjs/webpod-examples)' `mini-ide`: file tree, editor, terminal and live preview (`node test/e2e.mjs`).
- [webpod-examples](https://github.com/webpodjs/webpod-examples)' `agent-sandbox`: an execution sandbox for AI agents (timeouts, network allowlist).
- [User guide](guide.md) and `packages/sdk/README.md`: the full API (`spawn` with a PTY, `fs`, `net`, snapshots, networking).
- [Deploying](deploy.md): headers, hosting images on a CDN, CORS proxy and relay.
- [Host processes](host-exec.md) (experimental): `node`, `npm` and `npx` on the browser's own engine, `npm install` in seconds instead of minutes.

## Known gaps

- Use the engine and the images of the same release: a boot snapshot only resumes on the engine build it was made with (otherwise the first boot is a cold one).
- Safari / WebKit run the guest much slower than Chromium and Firefox.
- The images have no `git`: what needs it fails as natively without git (npm, pnpm and yarn's git dependencies such as `github:user/repo`; changesets, husky, lint-staged; turbo's and nx's cache inputs, which they hash with git by default). A WebAssembly build of git is a tool package (`wpm install git`, [Tools](tools.md)).
- More in each release's known issues: the GitHub release notes, and `docs/release-notes/`.
