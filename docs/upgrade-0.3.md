# Upgrading to 0.3

[English](upgrade-0.3.md) | [简体中文](upgrade-0.3.zh-CN.md)

What an app built on 0.2.x changes, or should know, when it moves to 0.3.0. The release notes ([0.3.0](release-notes/0.3.0.md), and the [GitHub release](https://github.com/webpodjs/webpod/releases/tag/v0.3.0)) have everything; this page is the part that asks something of the app.

## Before you start

- **One version for everything**, as before: `@webpodjs/sdk`, `fs-worker`, `net-worker`, `host-exec`, `abi`, `react`, `vite-plugin`, the engine and the images of a release go together (`docs/contributing/release.md`).
- **Existing pods keep their files**: the workspace, the data disk and the host shares (`$HOME`) are 0.2.x's on 0.3.0. Such a pod boots cold, as every boot of a pod after its first did on 0.2.x (an image's boot snapshot is for a pod's first boot only). The `node` and `node-fast` images' new `PATH` (`/root/.webpod/bin` first, `bin-low` last: "Tools" below) comes with the image, not the data disk: it holds for an existing pod too, and `wpm` works there.
- **Disk snapshots** (`pod.snapshots`, `init.restore`) are bound to the image they were taken on. 0.3.0's `node` and `node-fast` are other images than 0.2.x's (their `PATH`), so a snapshot of a pod of theirs is refused: `Pod.boot` rejects with `EIO: init: snapshot <name> was taken on another image`, without booting cold. Catch it and boot without `init.restore`, or restore it with the release that took it. `base` and `python` are the same images in both, and their snapshots restore either way.
- **Memory snapshots** (`pod.backend.snapshotMemory`) are bound to the engine's build, as from one release to the next: 0.2.x's do not resume on 0.3.0, nor 0.3.0's on 0.2.x. The pod boots cold instead, its disks as the snapshot had them (`init.restore`), with a warning (`snapshot <name> not resumed (EIO: restore-memory: snapshot <name> does not match this machine: engine: ... != ...)`); with `snapshotFallback: false` the boot fails instead.
- **The preview origin** (webpodjs/webpod-sandbox) serves each SDK version under `/v<version>/`; the default relay (`Pod.defaultPreviewRelay`) follows the SDK. A preview origin of your own needs 0.3.0's `preview-relay.html`, `preview-relay.js` and `preview-serviceworker.js` (below).
- **`/workspace/.webpod/`** holds host mode's caches (`cache/acf`, `cache/npm-wasm`) and a project's `tools.json`: leave the caches out of what you export or commit (`exportTar` copies them like any directory), and commit `tools.json`. The tools themselves are in `$HOME/.webpod` (`docs/tools.md`).

## Previews

- **An origin per preview is the preview's root**. With `{id}` in the relay's host name, as in the default `https://{id}.webpodsandbox.top/v<version>/preview-relay.html`, `pod.net.expose(port)` returns `https://<id>.webpodsandbox.top/` instead of `.../v<version>/__webpod/<podId>/<port>/`, and the guest's pages see the paths the guest serves. Code that built preview URLs itself, or matched the `__webpod/` prefix in them, should take the URL `expose` returns. A preview origin of your own whose files are not at its root must send `Service-Worker-Allowed: /` on `preview-serviceworker.js`, else its previews keep the prefix (`docs/deploy.md`, "Paths in a preview").
- **A preview waits for a server that is starting**: a navigation of the preview that its server answers with 502, 503 or 504 within 20 s of the port's first answer is retried (after 0.5, 1, 2, then every 4 s), the preview saying that the server is starting meanwhile; then the server's own response is shown. Only GET navigations: subresources, POSTs and `pod.fetch` are as before. An app that shows its own "starting" state, or tests a 503 page, turns it off or changes the seconds:
  ```ts
  await pod.net.expose(3000, { startRetry: false }); // or { startRetry: 60 }
  <PodPreview port={3000} options={{ startRetry: false }} />
  <PodProvider boot={bootPod} preview={{ ...preview, startRetry: 30 }}>
  ```

## Process output

- **A stream nothing reads keeps its last `outputBuffer` bytes** (1 MiB by default) and drops the older ones (`p.dropped`, and `exit` says how many). In 0.2.x a guest process whose output the app did not read stopped once 256 KB waited, and a host process's output piled up in the page. An app that waits for `p.exit` before it reads `p.stdout` gets only the last 1 MiB now: read while it runs, use `pod.exec`, or pass `outputBuffer` (`pod.spawn(cmd, args, { outputBuffer: Infinity })`, `Pod.boot({ outputBuffer })`).
- **`pod.exec` stops at 16 MiB of a stream** (`maxBuffer`): past it the process is killed and `exec` rejects with `ENOBUFS`, as node's; `truncate: "tail"` keeps the last bytes instead.
- **Writers wait for their readers**: a host process's stdout to its parent, a parent's writes to a child's stdin and the app's reads of `pod.spawn` streams have a window of 1 MB, as a full pipe. An app that holds a reader without reading stalls the process, as it would a guest one.

## Host mode (`hostExec`)

- **More of a project runs on the host.** `node-fast`'s fallback table no longer sends next, jest (`jest-worker`) or nx to the guest, and a standalone next server (`.next/standalone`) stays on the host. Host mode starts some of them a little differently (`docs/host-exec.md`, "Package adjustments"; `WEBPOD_COMPAT=0` turns them off): `next dev` and `next build` get `--webpack` (Turbopack has no WebAssembly build: `WEBPOD_NODE=guest` runs next in the guest with it), and next loads SWC's wasm build when `@next/swc-wasm-nodejs` is installed: add it to the project's devDependencies, else next downloads it in the guest on its first start.
- **`AsyncLocalStorage` follows `await`** in host processes, by a rewrite of their sources as they load: an async function's `toString()` shows the rewrite and a frame on a line with an `await` can have another column. `WEBPOD_ACF=0` turns it off (package managers and tsc run without it already).
- **New options**: `hostExec.memoryBudgetMB` (2048, 768 on phones) and `hostExec.memoryWaitMs` (120 s): a tool whose manifest declares `memoryMB` waits for room, and exits 75 past the wait; one that declares 64 MB or less (a database's client) starts in `hostExec.memoryReserveMB` (128, besides the budget) when the budget has none. Node processes declare none: `maxProcesses` limits them as before. `hostExec.poolBurst` (3, 2 on phones): while processes start one after another the pool keeps that many booted Workers, as far as the memory budget has room (32 MB each), and goes back to `pool` 5 s after.
- **host-exec's `dist/` has more files to serve**: a third of `host-node.js` is now in `host-node-<name>.js` chunks (listed in `host-node-chunks.json`), loaded when a process first needs one. A deployment that serves host-exec's Worker (the vite plugin, an execution origin) must serve them next to `worker.js`: copying the package's `dist/` whole does. Without one a warning names its URL and the process that needed it runs in the guest (`packages/host-exec/README.md`, "Chunks").
- **DNS records other than A and AAAA**: with a relay, the pod resolves SRV, TXT, MX and the others through it, asking `network.dns.upstream` (Quad9, `9.9.9.9:53`, by default): the relay's destination policy must allow that upstream, and the names go to the relay's operator and the upstream (`network.dns: false` keeps them in the pod). Without one they fail with `ENODATA`, in host processes as in the guest (0.2.x threw `ERR_WEBPOD_HOST_UNSUPPORTED` on the host).
- **Programs that need JSPI** (`WebAssembly.Suspending`: Pyodide's tool package) run where the browser has it; elsewhere such a tool exits 126 and says what it needs.

## Tools (wpm, `pod.tools`)

New in 0.3.0: command-line tools built for WebAssembly as npm packages (`@webpodjs/tool-<name>`: git, ripgrep, jq, sqlite, coreutils, CPython, PostgreSQL, PHP, DuckDB, ...), installed with `wpm install <name>` in the pod, `pod.tools.install()`, `Pod.boot({ tools })` or a project's `.webpod/tools.json`.

- The `node` and `node-fast` images' `PATH` (and host processes' default) has `/root/.webpod/bin` before the image's programs: an installed tool of the same name as one of the image's (`git`, `sqlite3`) is the one that runs. A manifest's `"shadow": false` commands go to `/root/.webpod/bin-low`, after them.
- A tool runs on the host when host mode can give it what its manifest `needs`, else in the guest.
- On 0.3.0 a login shell (`sh -l`, as webpod-examples' `mini-ide` terminal) has neither directory on `PATH` (Alpine's `/etc/profile` sets it anew) and no `HOME`: `export HOME=/root PATH="/root/.webpod/bin:$PATH:/root/.webpod/bin-low"` in it, or `<PodTerminal command="sh" env={{ HOME: "/root" }} />` for an app's terminal (`docs/tools.md`, "Files and PATH").
- The GPL tools' (git, PHP) sources are offered as releases of `webpodjs/webpod-tools` (their `SOURCES.md`).
- The guide, with every package's commands and limits: `docs/tools.md`.

## Agent restarts

- A pod goes on when its guest agent restarts: `pod.on("agent-restart", ...)` tells the app, the commands that were running end with `AGENT_RESTARTED` (as calls that waited for the agent), and later calls work again. An app that treated any agent error as the end of the pod can retry those commands instead; `final` in the event says the pod does not go on (4 restarts within a minute).

## Nothing to change, but worth knowing

- `exportTar` piped into an OPFS file's `createWritable` is right on WebKit; the SDK's streams give chunks that are buffers of their own (WebKit's `write(view)` writes a view's whole buffer).
- From 0.2.3: a 1 GiB pod no longer has all of its guest RAM resident from the boot (0.2.4), about 0.9 GB less per page.
- WebKit pages hold less memory during and after a host `npm install`.
- Tabs of two versions share a pod (`shareTabs`): a tab still open on 0.2.x and one on 0.3.0 read and write the same workspace, either holding it, and when the holder closes the other takes it over.
- An in-memory data disk of exactly 2 GiB (the vite plugin's default `dataSize`, 2^31, with `dataBackend: "memory"` or a second tab's `onConflict: "ephemeral"`; an image's 2 GiB data disk of its boot snapshot so too) made the FS Worker of 0.2.5 and earlier fail with `RuntimeError: unreachable`; 0.2.6's and 0.3.0's take it. A tab still on 0.2.5 or earlier does not: when an app that sets `onConflict: "ephemeral"` is deployed as 0.3.0 and a 0.3.0 tab holds a pod, such a tab opened on it next (one left open from before) fails so. Reloading the old tabs after the deployment avoids it.
- The host processes of 0.2.6 and earlier have a race on their stdin: a child that reads its stdin synchronously (`fs.readSync(0)`, `node:wasi`, a WASI program) and whose stdin ends right after its last write (`child.stdin.end(data)`) can, rarely, wait for good; the pipes of 0.2.7 and 0.3.0 see that end within 100 ms. And a host process reading its stdin, or a pipe at fd 3 and up from its parent, could get EOF before the writer's last bytes when they came in just as it looked; 0.2.7 and 0.3.0 read them first.
- The host processes of 0.2.6 and earlier could get a file operation wrong while another process changed the same tree: a `rename()` from one directory to another then failed with `ENOENT` or `EBADF`, or, where the target directory had a file of the source's name, reported success having renamed that file, not the source; an `open()` with `O_CREAT` but not `O_EXCL` could fail with `EEXIST`. Two npm installs at once in one pod failed so (`EEXIST` and `ENOENT` renaming in `~/.npm/_cacache`). Those of 0.2.7 and 0.3.0 do them right.

## Workspace packs (opt-in in 0.3.1, by default in Safari, iOS and Firefox from 0.3.2)

`workspace: { packs }` ([0.3.1](release-notes/0.3.1.md) and [0.3.2](release-notes/0.3.2.md)'s release notes, `docs/design/workspace-packs.md`): a small file (past the inline limit, at most 256 KiB) a guest or host process closes goes into a pack, which costs the origin's quota its bytes, not the 1 MiB WebKit charges each object without `createWritable` (iOS 18), and which Firefox makes faster than a file of its own. 0.3.1 packed with `packs: true` and in WebKit only. From 0.3.2, unset means packs in Firefox and in WebKit where new files go through sync access handles (Safari, iOS: a quota of 2 GiB or more, or no `createWritable`), and none in WebKit with a smaller quota (Linux) or in Chromium; `true` packs in every browser, `false` in none. From 0.5, Chromium packs by default too.

- **A pod with a packed file has a new format** that 0.3.0 and earlier refuse: `Pod.boot` rejects with `EIO: init: EIO: <pod>`, and nothing in the pod's OPFS changes; 0.3.1 and later open it as it is.
- **To go back to 0.3.0, ship `workspace: { packs: false }` first**, also when the app never set `packs` (Safari, iOS and Firefox pack by default, Chromium from 0.5): at a pod's next open it writes the packed files back into files of their own and the store back to the format 0.3.0 reads (on iOS 18 each costs its 1 MiB again). When it cannot (a full origin), the FS Worker warns and the pod still needs a release with packs. Where packs are off by default no new pack is made, but files already packed stay so. `exportTar` and snapshots are the same in both formats.
- **Tabs of two releases**: a 0.3.0 tab left open on a pod that a tab with packs holds is served by it; when the holder closes, the old tab cannot take the pod over and its requests get no answer (nothing is lost). Reload old tabs after the deployment.

## Going back to 0.2.6 or 0.2.7

What 0.3.0 wrote opens on 0.2.6 and 0.2.7 (their FS Worker is the same): the workspace, the data disk and `$HOME` (checked in Chromium, Firefox and WebKit, from 0.2.6 to 0.3.0 and back, and from 0.2.4 to 0.3.0). The tools `wpm` installed stay in `$HOME/.webpod`, off 0.2.x's `PATH`; `/workspace/.webpod/cache` stays too, which 0.2.x does not use. 0.3.0's memory snapshots, and its disk snapshots of `node` and `node-fast` pods, are refused there as above.

## Checklist

1. Bump every `@webpodjs/*` package and the engine and images together; serve host-exec's whole `dist/`. Catch a refused `init.restore` of a `node` or `node-fast` pod's 0.2.x snapshot and boot without it.
2. Take preview URLs from `pod.net.expose`; on a preview origin of your own, update its three files and send `Service-Worker-Allowed: /` if they are not at its root.
3. Decide on `startRetry` for previews (on, 20 s, by default).
4. Read a process's output while it runs, or use `pod.exec` / `outputBuffer`.
5. Add `@next/swc-wasm-nodejs` to a next project that runs in fast mode.
6. Keep `/workspace/.webpod/cache/` out of exports and repositories; commit a project's `.webpod/tools.json`.
7. Before any return to 0.3.0, ship `workspace: { packs: false }` (Safari, iOS and Firefox pack by default from 0.3.2, Chromium from 0.5).
