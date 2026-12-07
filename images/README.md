# Built-in images

| Name | Source | Contents |
|---|---|---|
| `base` | `alpine:3.24` | busybox, apk, musl (the Alpine of `node` and `python`) |
| `node` | `node:22-alpine` | Node.js 22 LTS, npm, npx, yarn 1, `pnpm`/`pnpx` via corepack (downloaded on first use) |
| `node-fast` | `node:22-alpine` | `node` with host mode (experimental): node runs in the page when the pod has `hostExec` |
| `python` | `python:3.12-alpine` | Python 3.12, pip, venv |

Each `<name>/source` pins an OCI image by digest; an optional `<name>/add/` tree is layered on
top (root-owned), e.g. the `pnpm`/`pnpx` corepack shims in `node` and `node-fast`, and their `yarn` and
`yarnpkg`: links to yarn 1's `bin/yarn.js` (`/opt/yarn-v1.22.22`), as npm and corepack link a package manager's
bin, where node:22-alpine links `yarn` to yarn's sh launcher, five forks in the guest before its node starts (the link names the image's `YARN_VERSION`: a new digest may need another, and `scripts/release/build-assets.sh`
fails when it leads nowhere), and `/usr/local/etc/yarnrc`: yarn 1's own settings, no check of its latest version
on a terminal (it threw, yarnpkg.com sending no CORS headers; not `YARN_DISABLE_SELF_UPDATE_CHECK` in `env`,
which yarn 2 and later, a project's `yarnPath`, fail on). Optional files
beside it: `<name>/env` (`KEY=VALUE` lines over the image's environment, `webpod-build build --env`:
`node` and `node-fast` put wpm's `/root/.webpod/bin` and `bin-low` in `PATH`, and their
`add/etc/profile.d/webpod.sh` in a login shell's, which `/etc/profile` sets anew), `<name>/wpm`
(the image carries wpm: `packages/host-exec/dist/wpm` at
`/usr/local/lib/node_modules/@webpodjs/wpm`, built first with `npm run build -w @webpodjs/host-exec`)
and `<name>/tools` (tool packages its pods get launchers for, build.json `tools`; `docs/host-exec.md`,
"Tools (wpm)"). Build with:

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
6.8 → 1.6 s, CPU-bound code unchanged). npm, npx and scripts reach it through `PATH`. The flags
are on node's command line, and a preload (`add/usr/libexec/webpod/node-flags.cjs`) takes them out of
`process.execArgv`: tools pass execArgv on in their children's `NODE_OPTIONS` (`next build`'s workers,
`next dev`'s server), where node refuses V8 flags (exit 9). `process.execArgv` keeps the preload, and
a child of `process.execPath` that preloads it (`fork()` passes execArgv on, or such a `NODE_OPTIONS`)
gets the flags from it (`v8.setFlagsFromString`, once node has started). `WEBPOD_NODE_FLAGS` replaces
the flags, set and empty it turns them off (`pod.spawn("node", args, { env: { WEBPOD_NODE_FLAGS: "" } })`).

`node-fast` is `node` (the same digest) with host mode (
§1.1, §2.6): `node` started anywhere in the guest (a terminal, an npm script, a `#!/usr/bin/env node`
bin) runs in the page as a host node process when the pod has `hostExec: { node: true }`, and in
the guest otherwise. With a default pod it behaves as `node`.

| Path | What |
|---|---|
| `/usr/local/sbin/node` | the node shim: a symlink to the agent (`/.webpod/bin/webpod-agent`, its `node` entry, docs/agent-protocol.md "Host mode"), first in `PATH` where `node` has wrapper |
| `/usr/libexec/webpod/node` | the guest's node, which the shim runs for what stays in the guest (`WEBPOD_NODE=guest`, fallbacks, no host): wrapper, with the same flags, preload and `WEBPOD_NODE_FLAGS` |
| `/usr/local/bin/node` | the binary, where it is in `node`: `process.execPath` of the guest's node, so its `fork()` stays there |
| `/usr/local/bin/yarn`, `yarnpkg` | yarn 1's `bin/yarn.js`, as in `node`: the guest's `yarn` is a node script the shim hands to the host, which runs it from the read-only tree |
| `/etc/webpod/host-exec.json` | the image's fallback table (`{ "guest": [pattern] }`, also for the node children of host processes, `npx vitest`, `npm test`): `**/.next/build/chunks/**` and `**/.next/dev/build/chunks/**` (the node workers a guest next's turbopack starts from `PATH` for its loaders, `pool_entry-*.js` there for `next build` and `next dev`: with `WEBPOD_NODE=guest` they stay in the guest by it, but not when a table sent next there, the project's or the one learned after a fallback; the rest of `.next`, a standalone build's `server.js` too, runs on the host) and `**/node-gyp/**` (native builds). next (with `--webpack` and SWC's wasm build: `docs/host-exec.md`, "Package adjustments"), vitest (both pools: `fork()`'s IPC, and `worker_threads`), jest (its test files in `vm` contexts), nx (the wasm32-wasi build in its own package, with two fixes: `docs/host-exec.md`, "Native addons"), gatsby (lmdb and sharp 0.32 on bindings of host mode's: `docs/host-exec.md`, "Native addons"), pnpm and yarn (a writable `$HOME` and `/tmp`; pnpm's worker pool), oxlint and oxfmt (our wasm32-wasi builds of their bindings, webpod-tools' `scripts/oxc-wasip1`) run on the host |

`images/node-fast/shares` declares the host shares `webpod-home` and `webpod-tmp` (`webpod-build build --share`,
build.json `shares`): host processes' `$HOME` and `/tmp`, 9P shares of the FS Worker that the SDK mounts at `/root`
and `/tmp` in the guest and in host processes when the pod has `hostExec` (packages/fs-worker/README.md "Host
shares"). Their devices are attached either way, so the boot snapshot (made with them in its device table) resumes
with `hostExec` on and off; without `hostExec` the guest's `/root` (data disk) and `/tmp` (tmpfs) are as in `node`.
With it, `/root` is the share: the image's own `/root` is empty in `node:22-alpine`, and what a pod wrote to its
`/root` without `hostExec` stays on its data disk, hidden while the share is mounted. The guest's `/tmp` is then
the share too (in memory, 512 MiB at most), slower than tmpfs for programs that make many temporary files.

The binary stays at `/usr/local/bin/node` rather than moving to `/usr/libexec/webpod/node` because an
`add/` tree can only add paths, and in `node` too it is `PATH`'s second `node` behind the wrapper: a
script that names `/usr/local/bin/node` itself runs the guest's node in both images.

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
