# Upgrading to 0.4

[English](upgrade-0.4.md) | [简体中文](upgrade-0.4.zh-CN.md)

What an app built on 0.3.x changes, or should know, when it moves to 0.4.0. The release notes ([0.4.0](release-notes/0.4.0.md), and the [GitHub release](https://github.com/webpodjs/webpod/releases/tag/v0.4.0)) have everything; this page is the part that asks something of the app. Nothing is required of an app that boots pods with `bootPod` or `Pod.boot` as before and serves one release's files.

## Before you start

- **One version for everything is now checked**: a host-exec Worker or a net Worker of another release than the SDK's makes host processes unavailable (`pod.hostExec.status.node` `"unavailable"`, its `reason` naming both versions, and a warning): what would run on the host runs in the guest. Serve `@webpodjs/host-exec`'s `dist/` and the net Worker of the same release as the SDK (the vite plugin and `webpodexec.top` do). Builds of the repository (`0.0.0`) are not compared.
- **An execution origin of your own** must serve 0.4.0's `exec-frame.html` and its files: the control channel between the app and the frame is version 2, and a 0.3.x frame refuses a 0.4 app (`protocol 2 (this execution origin speaks 1)`). The default, `webpodexec.top`, serves each SDK version under its own path.
- **Existing pods keep their files**: the workspace, the data disk and the host shares are 0.3.x's on 0.4.0, and the other way round.
- **The Cloudflare relay and CORS proxy** are deployed from [webpodjs/webpod-edge](https://github.com/webpodjs/webpod-edge) now (`edge/cloudflare` is gone from this repository); their protocols are unchanged.

## Booting

- **`Pod.boot` resolves as before** (once the guest is up) unless `waitFor: "host"` says otherwise. With it, `pod.backend.host` throws `UNSUPPORTED` until the engine has started, `pod.backend.bootedFrom` and `agent` are empty until the guest is up, and what needs the guest waits for it: `await pod.ready.guest` before code that reads them ([User Guide](guide.md), "Before the guest is up").
- **The device Workers are the pod's**: an `engine.fs` or `engine.net` attachment serves until `pod.dispose()`, which stops it, whatever the engine does. A boot snapshot or memory snapshot that does not resume boots cold on the same FS Worker: an `engine.fs` factory is called once per boot (it was called again for the cold boot). Code that counted the Workers a fallback made, or expected the FS Worker to stop with the engine, changes accordingly.
- **An image's boot snapshot can resume on every boot** (`engine.bootSnapshotResume: "always"`, `bootPod({ bootSnapshotResume })`), opt-in: it discards what the guest changed in its root file system outside `/workspace`, `$HOME` and `/tmp` at each boot.

## Custom backends and Workers

- **`PodBackend`** has more optional members (`guestState`, `guest`, `onGuest`, `podCa`, `listens`): a backend of your own needs none of them.
- **A net Worker of your own** (`netWorker(url)` with another script) gets `{ type: "start" }` before the engine's `attach` and must answer it with `{ type: "started" }`, and `{ type: "detach" }` with `{ type: "detached" }` (`packages/net-worker/README.md`, "Messages"). **An FS Worker of your own** gets `{ type: "detach-engine" }` when an engine that is not the pod's last goes, answered with `{ type: "engine-detached" }`.
- **TypeScript**: `EngineOptions.manifestUrl` is optional (a host-only pod has none; a pod with a guest still needs it, `ENGINE_UNAVAILABLE` without), and `pod.backend` of an engine pod is a `StagedEngineBackend` (`bootedFrom` may be `null`).

## From 0.4.0 to 0.4.1

- **A host process that handles a signal is no longer ended by `p.kill()` alone**: the signal goes to its handler (node's `process.on`, a WASIX program's signal callback: git's cleanup of a clone it did not finish), which may leave it running, as natively. Where it must end, send SIGKILL after a timeout (`p.kill()`, then `p.kill("SIGKILL")` if `p.exit` has not settled): [0.4.1's release notes](release-notes/0.4.1.md#upgrading-from-040).
- **0.4.1's images** have the guest agent's fix of idle host connections into the guest and the 384 MiB boot snapshots for phones and tablets (`boot-384m/`, passed with `boot/`).

## From 0.4.1 to 0.4.2

- **0.4.2's images** list their `PATH` directories (build.json and `images.json` `guestPath`): the Vite plugin passes it, so a wpm tool spawned before the guest is up runs on the host at once. An app that boots without the plugin passes `hostExec: { guestPath }` from `images.json` for that; without it, tools are routed as in 0.4.1 ([0.4.2's release notes](release-notes/0.4.2.md#upgrading-from-041)).

## From 0.4.2 to 0.4.3

- **0.4.3's engine is rebuilt** (the guest's downloads go at low priority): deploy it with 0.4.3's SDK. An execution origin, or a self-hosted host-exec, serves host-exec's `dist/` as a whole, `boot-files.json` with it, which the SDK fetches ahead while the guest boots ([0.4.3's release notes](release-notes/0.4.3.md#upgrading-from-042)).
