# Upgrading to 0.5

[English](upgrade-0.5.md) | [简体中文](upgrade-0.5.zh-CN.md)

This page covers what an app built on 0.4.x needs to change, or should know, when it moves to 0.5.0. The release notes list everything; this page is only the part that asks something of the app.

## The Vite plugin's paths

- **The assets are under the SDK's version**, as on webpodexec.top. They were at `<base>webpod/<name>/` and are now at `<base>webpod/v0.5.0/engine/`, `fs-worker/`, `net-worker/`, `host-exec/` and `images/<name>/`; a build has them under `dist/webpod/v0.5.0/`.
  - `virtual:webpod`'s `base`, `urls` and `images` carry the new paths. If your code wrote paths itself (such as `"/webpod/fs-worker/worker.js"`), take them from `base` or `urls` instead.
  - If you set the plugin's `path` to `"webpod/v<version>"` to get this layout, set it back to `"webpod"` or drop it.
- **The execution origin's files are under `webpod/v0.5.0/` too**, in `dist-exec/` and under `vite dev` and `vite preview`. The frame is `webpod/v0.5.0/sdk/exec-frame.html`; it was `sdk/exec-frame.html` at the root.
  - `executionOrigin.url` is still the place where `dist-exec/` is hosted.
  - If you pointed `url` at webpodexec.top's version directory (`https://webpodexec.top/webpod/v0.4.2/`), give `https://webpodexec.top/` instead.
  - `bootPod({ executionOrigin: "<URL of an exec-frame.html>" })` takes a copy of `dist-exec/` and webpodexec.top alike: both have the same layout.
- **Header rules** written for the old paths (`/webpod/fs-worker/*`, and in the execution origin `/sdk/*`, `/host-exec/*` and so on) must include the version's directory now. `dist-exec/_headers` already has the new rules.
  - A release's `fs-worker/`, `net-worker/` and `host-exec/` can be cached for good (`Cache-Control: public, max-age=31536000, immutable`), and so can the execution origin's `sdk/`. `vite preview` sends this header, and `dist-exec/_headers` has it.
  - Keep `engine/` and `images/` revalidated: they are your own directories ([Deploying](deploy.md), "What `vite build` produces").

## Smaller first downloads

- **Two gzip copies to serve** (about 29 MB less on a first open): the engine's guest package, `engine/webpod-guest.data.gz` (in 0.5's engine dist, listed in its `engine-manifest.json`), and npm's tree for host processes, `host-exec/tree.bin.gz` (`vite build` writes it next to `hostExec.tree`; otherwise `gzip -9 -k tree.bin`). Serve them as they are, without `Content-Encoding` ([Deploying](deploy.md), "Headers"). Without them the files themselves are fetched, as in 0.4. The engine dist also has a ROM package, `engine/webpod-guest-roms.data` (with `webpod-guest-roms.data.gz`, `webpod-guest-roms-load.js` and `webpod-guest-roms-load.mjs`), which a resume from a snapshot loads instead of the guest package: a deployment that lists its files serves them too. Without it a resume loads the whole guest package, as in 0.4.
- **Node's lib in parts**: host-exec's `node-lib.json` has what processes commonly compile (4.5 MB, 1.0 MB gzipped, against 8.6 and 2.4 MB in 0.4), and the rest of Node's lib is in files next to it, `node-lib-*.json` (TypeScript's type stripping, acorn, the REPL, the test runner, QUIC), which the page fetches when a process first needs one and once it is idle. A deployment that copies host-exec's `dist/` whole, as the Vite plugin and webpodexec.top do, has them. One that lists its files must add them: without one, a process that needs it falls back to the guest ([Host processes](host-exec.md)).

## Booting

- **`waitFor: "workspace"`** is new (`docs/guide.md`, "Before the guest is up"), and nothing changes without it. Two things in the types widen for it:
  - `HostExecStatus.node` may be `"starting"`, but only with it. A `switch` over `node` that TypeScript checks for exhaustiveness needs that case.
  - `pod.ready` gains `workspace`.
- **A net Worker of your own** (`netWorker(url)` with another script): the SDK may send `start` later than at the boot's start. 0.5's net Worker fetches its wasm at that first message rather than as it loads.
- **A pod's later boots resume its image's boot snapshot too**, on the pod's own data disk, instead of booting cold: 0.5's snapshots are taken before the data disk is mounted. A pod's first boot on 0.5 is still cold, from its cached image, and fetches the new snapshot in the background; the boots after it resume. They need a data disk of the snapshot's size: with a `dataSize` other than 2 GiB (`bootPod`'s default, `webpod-build snapshot`'s `--data`) the pod boots cold, first boot included, and the log says why. Use 0.5's SDK with 0.5's engine: an older SDK does not send the go its initramfs waits for, so each of its boots takes 3 s longer, and its later boots stay cold.
- **A first boot's guest runs before all of its RAM is in** (0.5's engine, FS Worker and images): its RAM comes in while it runs. If the network goes away for 30 s before the rest of it has come in, that engine ends with an error that says so (`guest RAM: ...`). Before the guest is up (`guest ready` on `pod.backend.timeline`, just before `pod.ready.guest`), the pod then boots cold, as 0.4 did when its import of the whole snapshot failed: a warning and the timeline say why (`boot snapshot not resumed (... guest RAM: ...), cold boot`), and `pod.backend.bootedFrom` is `"cold"`. Once the guest is up, the pod's guest fails with that error instead, where 0.4 had the whole RAM before the resume. Once the RAM is in (`ram loaded` on the timeline), nothing of it depends on the network.

## The execution origin

- **One you deploy yourself** (a copy of `dist-exec/`, a host of your own) must be 0.5's, as for any release. One from before 0.5 refuses `waitFor: "workspace"` (`UNSUPPORTED`, its message starting `UNSUPPORTED: waitFor "workspace":`) and answers `Pod.listStorage({ executionOrigin })` and `Pod.deleteStorage(id, { executionOrigin })` with `UNSUPPORTED`.
- **Send `Document-Isolation-Policy: isolate-and-require-corp`** with every file, next to COEP and CORP (`dist-exec/_headers` and `vite dev`/`vite preview` do). Without it, Chromium does not isolate the frame under a page isolated with DIP instead of COOP/COEP, or not isolated, and host processes do not run there ([Deploying](deploy.md), "Execution origin").
- **webpodexec.top serves the 0.4 and 0.5 lines only**: from 0.5.0 on, it serves the latest minor line and the one before it ([webpod-exec's README](https://github.com/webpodjs/webpod-exec#versions-served), "Versions served"), so 0.6.0 drops 0.4.x. An app still on SDK 0.3.4 or older whose pods use the default execution origin (`hostExec.node` and no `executionOrigin`) stops booting there (`ENGINE_UNAVAILABLE`: the frame does not answer). It can upgrade, host an execution origin of its own, or run its pods in its own page with `executionOrigin: false`, for code it trusts.

## Storage

- **Chromium's workspaces become packed** (version 2) as their small files move into packs in the background. 0.4.x opens them as they are. To keep a store unpacked (version 1), boot with `workspace.packs: false`, which also takes a packed one back.
- **A file created just before a crash is not there after it**, rather than there empty: a new file's creation is logged with its bytes, 0.1 s after a burst of changes stops, or after 5 s for a file still open, and at once at its `fsync`, a sync (`pod.fs.sync()`, a `durable` `writeFile`, the default) and a page's hide. An app that must find a file after a crash, empty or not, writes it with `durable` or calls `pod.fs.sync()`, as it would to find its contents.

## Watching files

- **`pod.fs.watch`'s listeners get batches**, about one every 30 ms, rather than one call per host process request. Code that expected a change to arrive at once (a test that writes then checks right away) waits for the next batch. Host processes' own `fs.watch` gets each change at once, as before.

## Images and host processes

- **Images of your own** get 0.5's agent for host processes' unix sockets to reach the guest: with an older one, a unix socket connects host processes only, as in 0.4. Read-only trees reach the guest only from an image built with the `webpod-trees` share (`webpod-build build --share webpod-trees`), whose boot snapshot has it. Make their boot snapshots again with 0.5's `webpod-build snapshot` and 0.5's engine (it refuses an older one), with `--data` the size your pods' data disks have. On Linux, run it as root or with `sysctl vm.unprivileged_userfaultfd=1`: it then records the order in which a resume touches the RAM and packs the RAM in that order, which a first boot's lazy restore needs. Without userfaultfd (other systems, a container that forbids it) it warns and packs the RAM in chunk order, and a first boot restores the RAM whole before the guest runs, as in 0.4.
- **The FS Worker adds the host shares an image's build.json declares** to `init.shares`, first and in that order, as its boot snapshot's devices are. An app that passes 0.4's `["webpod-home", "webpod-tmp"]` for `node-fast` gets 0.5's `webpod-trees` too, and its pods resume. A pod booted with no `shares` gets the image's now: `node-fast`'s `/root` and `/tmp` for host processes, which the guest mounts with `hostExec`. Without `hostExec`, the guest's `/root` and `/tmp` stay its own, in `pod.fs` too.
- **A host process's synchronous file call spins up to 50 µs** for its reply before it sleeps, which keeps a core busy meanwhile. `hostExec: { workerOptions: { clientSpinUs: 0 } }` sleeps at once, as in 0.4.
