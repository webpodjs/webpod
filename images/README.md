# Built-in images

| Name | Source | Contents |
|---|---|---|
| `base` | `alpine:3.24` | busybox, apk, musl (the Alpine of `node` and `python`) |
| `node` | `node:22-alpine` | Node.js 22 LTS, npm, npx, yarn 1, `pnpm`/`pnpx` via corepack (downloaded on first use) |
| `python` | `python:3.12-alpine` | Python 3.12, pip, venv |

Each `<name>/source` pins an OCI image by digest; an optional `<name>/add/` tree is layered on
top (root-owned), e.g. the `pnpm`/`pnpx` corepack shims in `node`. Build with:

```sh
images/build.sh # all, into dist/images/<name>/
images/build.sh base # one
ENGINE=engines/qemu-wasm/dist images/build.sh # with boot snapshots (<name>/boot/)
```

With `ENGINE`, each image also gets a boot snapshot for that engine build (`webpod-build snapshot`,
`docs/design/snapshot.md` section 4; needs `qemu-system-x86_64` 8.2 and node): a new pod of the
image resumes it instead of booting Linux (`@webpodjs/vite-plugin` serves it with the image). It
matches only that engine build and bootPod's default machine: make it again with each engine.
`<name>/warmup` (node: `node -e 0`) is run in the guest before the snapshot, and the page cache it
fills is kept: node's first start after a resume then takes 6 s instead of 11 (Chromium, it reads
about 50 MB through the root disk otherwise), for 17 MB more snapshot RAM to download (26 MB
packed instead of 9) and about 2.5 s more until the pod is ready.

In `node`, `node` is a wrapper (`add/usr/local/sbin/node`, first in the image's `PATH`) that starts
`/usr/local/bin/node` with V8's tiers set for an emulated CPU: `--no-maglev --no-sparkplug
--invocation-count-for-turbofan=30000 --invocation-count-for-osr=8000`, so that the guest's JIT
translates far less code (`npm install` about 0.8x, vite HMR
6.8 → 1.6 s, CPU-bound code unchanged). npm, npx and scripts reach it through `PATH`, `fork()` passes
the flags on (`process.execArgv`; `process.execPath` is the binary). `WEBPOD_NODE_FLAGS` replaces
the flags, set and empty it turns them off (`pod.spawn("node", args, { env: { WEBPOD_NODE_FLAGS: "" } })`).

`webpod-build build` (`crates/webpod-build`) pulls the image, merges its layers (whiteouts,
opaque directories, hard links), adds the webpod conventions and makes the EROFS root disk:

| Path in the image | Purpose |
|---|---|
| `/.webpod/` (empty) | mount point for the initramfs' tmpfs with `webpod-agent` and busybox |
| `/etc/webpod/image.json` | OCI config for the agent: `{ env, workingDir, user, entrypoint, cmd }` |
| `/usr/local/share/ca-certificates/` | anchor directory for the pod CA (agent) |

Output per image: `root.erofs` (whole 4 KiB blocks), `root.erofs.wpim` (chunk manifest for lazy
loading, see `docs/storage.md`), `root.erofs.wpz` (the same chunks deflate-compressed for
transport, about a third of the size), `image.json`, `build.json` (digest, sizes, tool versions).
Builds are reproducible: `SOURCE_DATE_EPOCH` defaults to the image's `created` time and the
filesystem UUID derives from the config digest. Host `root.erofs`, `root.erofs.wpim` and
`root.erofs.wpz` together on any static server with Range support and CORS (the FS Worker reads
the `.wpz` when it is there).
