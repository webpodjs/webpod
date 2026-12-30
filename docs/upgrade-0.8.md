# Upgrading to 0.8

[English](upgrade-0.8.md) | [简体中文](upgrade-0.8.zh-CN.md)

This page covers what an app built on 0.7.x needs to change, or should know, when it moves to 0.8.0. The [release notes](release-notes/0.8.0.md) list everything; this page is only the part that asks something of the app.

## Deploying

- **Deploy 0.8's engine, FS and net Workers, host-exec and SDK together**, as for any release, and an execution origin of your own with them (webpodexec.top serves `webpod/v0.8.0/`). The Vite plugin copies them all.
- **New files**: host-exec's `node-lib-stream-iter.json` (Node 24's `stream/iter`, a chunk of Node's lib), and the SDK's `exec/share.js` and `exec/pod-ops.js` (`pod.share()` of a pod in an execution origin). A deployment that lists its files adds them, with the same headers as their directories' other files. The headers themselves are 0.7's.
- **webpodexec.top serves the 0.7 and 0.8 lines only**: 0.8.0 drops 0.6.x ([webpod-exec's README](https://github.com/webpodjs/webpod-exec#versions-served), "Versions served"). An app on SDK 0.6.x whose pods use the default execution origin (`hostExec.node` and no `executionOrigin`) stops booting there (`ENGINE_UNAVAILABLE`): upgrade it, give it an execution origin of its own, or set `executionOrigin: false`.

## Node 24

- **Host processes run Node 24.24.0 LTS, and so does the images' `node`** (`node:24-alpine3.24`): `process.version` is v24, and what Node 24 changed applies on both sides: its removed and deprecated APIs, its defaults (`require()` of ES modules, type stripping of `.ts` files), and its ES module loader, which is synchronous on the main thread. A loader registered with `module.register` blocks every import on its hooks thread, as in Node 24: a hook that waits for the main thread's event loop waits forever. Check a project's `engines` and its dependencies' against Node 24.
- **Native addons built in the guest for Node 22 are built again** there (`npm rebuild`): Node 24 has another ABI (`NODE_MODULE_VERSION` 137, 127 before). Host processes load addons through host mode's substitutes, as before.
- **A host process's name stays `node`**: Node 24 names its main thread `MainThread`, which is what `ps`, `pgrep` and `/proc/<pid>/stat` show for a node process in the guest; host processes keep `node` there (`ps` in a host-only pod, `/proc` of host processes). A script that finds node processes by name matches `node` on the host and `MainThread` in the guest; by their command line (`pgrep -f node`), both.
- **Node 24's newer crypto** (Ed448 and X448, ML-DSA and ML-KEM, Argon2, KMAC, AES-OCB, ChaCha20-Poly1305) runs on regular node, in the guest: a host-only pod has none for it.

## Host processes

- **A process with `--experimental-vm-modules` runs on the host** (in its arguments or `NODE_OPTIONS`: jest's ESM mode, DeepSeek Harness 0.4's PTC runtime), where it ran on regular node. `WEBPOD_NODE=guest` in its environment keeps it in the guest.
- **`import()` in a `vm.Script` or a `vm.compileFunction` function goes to its `importModuleDynamically`**, as in node. Without one it rejects with `ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING` (`_FLAG` without `--experimental-vm-modules`), where host processes sent it to node's loader. Code that relied on that passes `importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER`.

## Sharing a pod

- **`pod.share()` and `Pod.attach()` are new**: nothing changes for an app that does not use them. The page that attaches uses 0.8's SDK too, and a pod in an execution origin needs that origin at 0.8.0 (an older one refuses with `UNSUPPORTED`). A page that shares with a window of another origin it opens sends no `Cross-Origin-Opener-Policy: same-origin` (`same-origin-allow-popups`, or none), or the window gets `opener === null` ([guide.md](guide.md), "Sharing a Pod with Another Page").

## Images

- **0.8.2: a built-in image by name is the image** (`Pod.boot({ image: "node-fast" })`). A pod in an execution origin whose options name a built-in image (`base`, `node`, `node-fast`, `python`, `webpod/<name>`) and no `engine.fs` (or one as data without `init.imageUrl`) boots that origin's copy of the image, with its boot snapshot, host shares, net Worker, `hostExec.guestPath` and `tools`. Before, `image` was a label there: such a pod booted the engine's own minimal guest (busybox), where `node` and `git` were not found. An app that wants that guest leaves `image` out. Without an engine of the app's (no `engine.manifestUrl`, no `engine.fs`), a pod of a built-in image now runs in `Pod.defaultExecutionOrigin`, where it failed with `ENGINE_UNAVAILABLE`. Pods with an `engine.fs` of their own (the Vite plugin's `bootPod`), and pods in the app's page, are unchanged.
- **An app that names its execution origin** (`executionOrigin`) and gives `image` by name without `engine.fs` (webcode-sdk's `podOptions()` shape) needs that origin at 0.8.2 *with its `images/<name>/`*, or passes `engine.fs` itself. Where such a pod booted the minimal guest, it now fails: `UNSUPPORTED` with an execution origin of an SDK before 0.8.2, `ENOENT` with one of 0.8.2 that does not serve the image (a deployment of `sdk/`, the Workers and the engine only), `EIO` when its build.json does not load (offline, a 5xx). To keep the minimal guest, leave `image` out.
- **An app on SDK 0.8.1 with an execution origin of 0.8.2** gets the image too when its options give an engine without `fs` (`engine: { onLog }`, `engine: { manifestUrl }`): the frame resolves it, without the app changing anything. Without any `engine`, an SDK before 0.8.2 still fails in the app's page with `ENGINE_UNAVAILABLE`.
- **The images are rebuilt**, as for any release, with boot snapshots made for 0.8's engine. `node` and `node-fast` are Node 24 and have bash, git and ripgrep: their root disk is 18 MiB larger (downloaded on demand), their boot snapshots the same size. Images of your own are built again with 0.8's `webpod-build` for their boot snapshots to resume.
