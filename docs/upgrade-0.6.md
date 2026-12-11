# Upgrading to 0.6

[English](upgrade-0.6.md) | [简体中文](upgrade-0.6.zh-CN.md)

This page covers what an app built on 0.5.x needs to change, or should know, when it moves to 0.6.0. The [release notes](release-notes/0.6.0.md) list everything; this page is only the part that asks something of the app.

## Deploying

- **Deploy 0.6's engine, FS and net Workers, host-exec and SDK together**, as for any release, and an execution origin of your own with them (webpodexec.top serves `webpod/v0.6.0/`). The Vite plugin copies them all.
- **host-exec has five new files**: `wsh.js` (the host shell), `fifo.js`, `wasi-cwd.js`, `inspector-worker.js` and `host-node-inspector.js` (the host inspector, loaded when a process opens it). A deployment that lists its files adds them, with the same headers as host-exec's other files.
- **An execution origin from before 0.6** refuses `guest: "on-demand"` before booting (`UNSUPPORTED`: its frame lists no `attachGuest` in its features), and answers `Pod.listSharedStorage` and `Pod.deleteSharedStorage` with `UNSUPPORTED`.
- **webpodexec.top serves the 0.5 and 0.6 lines only**: 0.6.0 drops 0.4.x ([webpod-exec's README](https://github.com/webpodjs/webpod-exec#versions-served), "Versions served"). An app on SDK 0.4.x whose pods use the default execution origin (`hostExec.node` and no `executionOrigin`) stops booting there (`ENGINE_UNAVAILABLE`): upgrade it, give it an execution origin of its own, or set `executionOrigin: false`.

## Without cross-origin isolation

- **`NOT_ISOLATED` replaces `UNSUPPORTED`** for a pod that needs cross-origin isolation where there is none: `Pod.boot` of an engine or host-only pod in a page without `SharedArrayBuffer`, a pod in an execution origin whose frame is not isolated, and `isolation: "require"`. It comes at once, before anything is downloaded; a pod in a non-isolated execution origin used to fail later, in the frame. Code that matched `UNSUPPORTED` for this matches `NOT_ISOLATED` now. The message says what would isolate the page in this browser: COOP and COEP (or `ensureCrossOriginIsolation()`) for a top-level page, `Document-Isolation-Policy` in Chromium for a page in a frame, or a window of its own.
- **`isolationStatus()`** says it before booting: `{ isolated, engine, version, embedded, frameIsolation, reason }`, `reason` being that message (null when isolated). **`openIsolated(url?)`**, called from a click, opens the app in a window of its own, for an app embedded in a page that is not isolated, where Firefox and Safari cannot isolate it whatever it sends; it returns false when the browser blocked the window. That window's storage is not the frame's (browsers partition a frame's by the top-level site), so a pod there does not see the frame's files ([Deploying](deploy.md), "Without cross-origin isolation").

```js
import { Pod, isolationStatus, openIsolated } from "@webpodjs/sdk";

const s = isolationStatus();
if (!s.isolated && s.embedded) offerButton("Open in a new window", () => openIsolated());
try {
  await Pod.boot(options);
} catch (e) {
  if (e.code === "NOT_ISOLATED") explain(e.message);
  else throw e;
}
```

## Images

- **The images are rebuilt with 0.6's engine**, and their boot snapshots made again with 0.6's `webpod-build`: a snapshot is bound to the engine's build, and one of 0.5's boots cold on 0.6's engine. 0.6's images have them.
- **What needs 0.6's engine and agent**: the guest's `sync(2)` and `syncfs(2)` reaching the FS Worker and the listen events (`pod.net.on("listen")` as ports open) are the guest kernel's, in 0.6's engine; with an older engine, or a boot snapshot taken by one, the agent polls the ports every second as before. A node started in the guest with an inspector option comes to the host with 0.6's agent (the image's node shim); with an older one it stays in the guest.
- **The tool store** ([tools.md](tools.md), "Files and PATH"): 0.6's `node-fast` declares the `webpod-tools` share. For an image of your own, add it to the build (`webpod-build build --share webpod-tools`, or `shares` in its `build.json`), next to `webpod-home` and `webpod-tmp`; the boot snapshot is then made with its device. Without it the image works as in 0.5: wpm installs into each pod's `$HOME/.webpod/pkgs/`.

## Debugging host processes

- **`node --inspect` runs on the host now**, and so do `--inspect-brk`, `--inspect-wait`, the same options in `NODE_OPTIONS`, and a program that calls `inspector.open()` (VS Code's JavaScript debugger). In 0.5 such a node ran in the guest. The inspector port is in the pod's port space as before: a debugger in a host process, a guest program or the app (`pod.net.connect`) reaches it, and `pod.net.on("listen")` reports it with `inspector: true`.
- **What the host inspector does not do** (live edit, profilers, async stack traces, `worker_threads`; [host-exec.md](host-exec.md#debugging)): to debug such a case in the guest, put `WEBPOD_INSPECT=guest` in the process's environment, as 0.5 ran it (`WEBPOD_NODE=guest` still runs any node there).
- **`pod.net.expose` of an inspector port fails with `EACCES`**: whoever reaches an inspector runs code in that process. If your app exposed a debugger's port for a preview, connect to it with `pod.net.connect` instead.

## Host-only pods

- **`sh` is the host shell**: `sh -c` runs any script, where 0.5 ran a small subset and refused the rest with `UNSUPPORTED`. If your app checked for that error to tell the user to switch to a full pod, the scripts it was about now run, and `needsguest` (below) tells what still needs the guest.
- **coreutils are registered at boot** (`hostExec.defaultTools`, default `true` in a host-only pod): `ls`, `sort`, `tr` and the rest are on `PATH`, downloaded on first use through the pod's network (into the origin's tool store, or `$HOME` without one). `hostExec.defaultTools: false` registers none, as in 0.5.
- **A host process's child that needs regular node fails to spawn** with `ENOENT` (a node with `--cpu-prof`, `WEBPOD_NODE=guest`, ...), and the parent goes on; in 0.5 the parent exited with code 70.
- **Host processes trust the net Worker's CA**: they start with `/etc/webpod/pod-ca.pem` and `SSL_CERT_FILE` and `CURL_CA_BUNDLE` pointing at it, so a wasm program's HTTPS (CPython's pip, curl, git) works. A process given its own `SSL_CERT_FILE` in its `env` keeps it.

## Attaching a guest later

Nothing changes for an app that does not ask for it. To boot fast without Linux and offer it when a command needs it:

```js
const pod = await Pod.boot({ ...fullPodOptions, guest: "on-demand", hostExec: { node: true } });
pod.hostExec.on("needsguest", ({ argv, reason }) => offerLinux(argv, reason));
pod.on("guest-state", (state) => render(state)); // "none" -> "booting" -> "ready" or "failed"
await pod.attachGuest();
```

- `guest: "on-demand"` takes a full pod's options (`engine.manifestUrl`, `image`, `bootSnapshot`, `memory`, ...), checks them at boot, and downloads none of the engine or the image until `attachGuest()` ([design/attach-guest.md](design/attach-guest.md)).
- With the Vite plugin, `bootPod({ guest: "on-demand" })` needs the plugin's `engine` and `images`, as a full pod does. With `@webpodjs/react`, `<PodProvider>`'s `boot` boots such a pod as any other, and `usePod()`'s `pod` has `attachGuest()`.
- `needsguest` is there in `guest: false` pods too: an app that boots host-only pods can listen for it to offer a full pod.

## Storage

- **`Pod.deleteStorage` and `pod.dispose({ deleteStorage: true })` leave the tool store**, as they leave the image cache: a pod's tool packages that are in the store stay for other pods. To give that space back, list them with `Pod.listSharedStorage({ sizes: true })` and delete them with `Pod.deleteSharedStorage({ tools: true })` (or their integrities); those a tab uses stay ([User Guide](guide.md), "Listing and Deleting Pods").
- **`Pod.listStorage`'s bytes no longer count a pod's packages that are in the store**: they are not in its `$HOME`.
- **In a pod with the store, `$HOME/.webpod/pkgs/<name>@<version>` is a symbolic link** to `/run/webpod/tools/<hex>`. Code that reads a package's files through that path works as before; code that copies `$HOME` elsewhere (a snapshot of it, a tar) gets the link, not the files. A package the store gave back under storage pressure is installed again at its command's next run (exit 69 without the network).

## TypeScript

- **`PodConfig.guest`** is `false | "on-demand"` (it was `false`), and `BootOptions.guest` takes `"on-demand"`. Code that tested `pod.config.guest === false` for "no guest" should also handle `"on-demand"`, or use `pod.guestState`.
