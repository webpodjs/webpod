# Built-in images

| Name | Source | Contents |
|---|---|---|
| `base` | `alpine:3.20` | busybox, apk, musl |
| `node` | `node:22-alpine` | Node.js 22 LTS, npm, npx, yarn 1, `pnpm`/`pnpx` via corepack (downloaded on first use) |
| `python` | `python:3.12-alpine` | Python 3.12, pip, venv |

Each `<name>/source` pins an OCI image by digest; an optional `<name>/add/` tree is layered on
top (root-owned), e.g. the `pnpm`/`pnpx` corepack shims in `node`. Build with:

```sh
images/build.sh # all, into dist/images/<name>/
images/build.sh base # one
```

`webpod-build build` (`crates/webpod-build`) pulls the image, merges its layers (whiteouts,
opaque directories, hard links), adds the webpod conventions and makes the EROFS root disk:

| Path in the image | Purpose |
|---|---|
| `/.webpod/` (empty) | mount point for the initramfs' tmpfs with `webpod-agent` and busybox |
| `/etc/webpod/image.json` | OCI config for the agent: `{ env, workingDir, user, entrypoint, cmd }` |
| `/usr/local/share/ca-certificates/` | anchor directory for the pod CA (agent) |

Output per image: `root.erofs` (whole 4 KiB blocks), `root.erofs.wpim` (chunk manifest for lazy
loading, see `docs/storage.md`), `image.json`, `build.json` (digest, sizes, tool versions).
Builds are reproducible: `SOURCE_DATE_EPOCH` defaults to the image's `created` time and the
filesystem UUID derives from the config digest. Host `root.erofs` and `root.erofs.wpim` together
on any static server with Range support and CORS.
