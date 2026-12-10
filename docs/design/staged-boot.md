# Staged boot: the host side before the guest

Status: implemented (0.4; the workspace stage first, `waitFor: "workspace"`, 0.5). Shares its boot split with host-only pods (no engine at all), which are the same workspace and host stages without an engine stage.

A pod's boot today resolves once the guest is up: the FS Worker opens its volumes, the engine starts (or resumes a snapshot), the guest agent says hello, the CA is installed and the shares are mounted, and only then does `Pod.boot` start the host-exec controller and return. But host processes and the page's view of `/workspace` need none of the guest: they run on the FS Worker's 9P sessions and the net Worker's host sockets. An app that only needs those first (an editor's file tree, a Node extension host, a dev server under `hostExec`) waits for the guest for nothing.

An editor's file tree needs even less: the FS Worker alone. The net Worker and host-exec's controller can come after it, and on a slow network they otherwise share the link with it (section 1, "The workspace first").

This page splits the boot in three stages, lets an app take the pod after the first or the second, and says what each API does before the others are done.

## 1. Stages

| Stage | What | Ends with (`timeline` mark) |
|---|---|---|
| workspace | the FS Worker opens (or restores) its volumes: data disk, workspace, host shares; the page's workspace `PodFs` (and the host shares' ones) are opened on the FS Worker's port | `workspace ready` |
| host | the net Worker starts its stack without a NIC (with `waitFor: "workspace"`, once the FS Worker is open); the host-exec controller starts (its Worker pool boots, npm's tree and node's lib are fetched) | `host ready` |
| engine | the engine is prepared (meanwhile, as now) and started; devices attach to it (the net Worker gets its rings, the FS Worker's volumes their virtqueues); the guest boots cold or resumes a snapshot; the agent says hello; the pod CA is installed, the shares are mounted, the agent's host-mode channels are handed to the controller | `agent hello` (as now), then `guest ready` |

The workspace and host stages are 0.4's devices stage, split. Unless the boot asks for the workspace first they go together, and their two marks come at once. The engine is still prepared while the FS Worker opens, and nothing in the engine stage waits for more of the other two than it waits for now (the FS Worker's attachment; the net Worker's start, for its attach). The devices cost nothing the boot did not already do, except the net Worker's stack being made before the engine's channels exist rather than at its attach.

What the split saves is the engine stage after the FS Worker is open: the engine's download and compile when not cached, the resume or cold boot of the guest, the agent's hello, the CA install and the mounts. Host-only work starts that much earlier.

Measured with `packages/e2e/tests/staged-boot.spec.ts` (headless Chromium 159 on a shared 4-vCPU Linux machine, 0.3.3's engine and `node-fast`, the pod in the page, a new pod each run, 4 runs; the guest's boot varied a lot there): `Pod.boot` resolved in 0.18–0.61 s with `waitFor: "host"` against 6.2–13.7 s for a cold boot and 3.3–10.7 s from the boot snapshot, and a host `node` process (the first, its Worker booting meanwhile) printed its output 1.2–4.1 s (cold) and 2.2–2.5 s (boot snapshot) after the page called it, against 6.3–13.8 s and 3.4–10.8 s. The agent's hello came as late as without it (cold: 6.0–17.2 s against 6.1–13.6 s): the host processes' start competes with the guest's boot for the CPU, which the runs' spread hides.

**Downloads by stage.** On a slow network the two stages' downloads shared it: the engine (its wasm and guest package), the image's chunks and the boot snapshot's import against the FS Worker's own start, node's lib (`node-lib.json`), npm's tree and a node Worker's scripts. The engine stage's go at low priority (`fetch`'s `priority`: `engine-worker.js`, the FS Worker's range requests, `HttpRangeFetcher`), node's lib and npm's tree at high priority (the controller's `fetchShared`), and while the guest boots the controller fetches a node Worker's own files once at high priority too (host-exec's `dist/boot-files.json`: `worker.js`, what it imports), which then wait in the HTTP cache: the browser loads a Worker's scripts at low priority, after the guest's downloads that began before them. Over HTTP/2 and HTTP/3 a server that schedules by priority (Cloudflare does) sends the high priority's bytes first; nothing waits, so the link stays busy and a fast network loses nothing. Measured with nghttpx (nghttp2's scheduling) behind one 10 Mbit/s budget, a pod with `hostExec` and `waitFor: "host"` booting the base image cold (its boot snapshot's import first), Chromium: `Pod.boot` resolved in 1.9 s instead of 20–25 s (the FS Worker's start, the image manifest, had waited behind the engine), the first host process ran at 11 s instead of 37–41 s (its Worker's boot had timed out once, 30 s, behind the engine), and the guest was up at 71.5 s as before; at 200 Mbit/s 0.2 s instead of 1.1–1.4 s, the rest unchanged within the runs' spread. Firefox (10 Mbit/s): 3.4 s instead of 4.8 s, the first host process at 26 s instead of 36 s (it holds a low priority request back while a high one is in flight). WebKit: no change (it gives the server no priority). Over HTTP/1.1 the priorities change little.

**Fewer bytes** (0.5). The two largest files CDNs leave as they are (`application/octet-stream`) have gzip copies that the engine Worker and the controller fetch first where the browser has `DecompressionStream`, decoding them as they come: the guest package (`webpod-guest.data.gz`, 5.9 MB of 22.2; engine-manifest.json's `dataGzip`, `engines/qemu-wasm/gzip-data.sh`) and npm's tree (`tree.bin.gz`, 4.0 MB of 17.1; the vite plugin's `gzipCopy`, straight into the tree's SharedArrayBuffer: the gzip header carries its size, subfield `WP`). A copy that is missing, not gzip or broken leaves the file itself to be fetched. Measured through one 10 Mbit/s budget over HTTP/1.1 (a TCP proxy), the `node-fast` image's boot snapshot with `hostExec` and `waitFor: "host"`, a cold profile each run: Chromium fetched 64.2 MB instead of 93.5, `Pod.boot` resolved at 5.2–5.4 s as before (5.5–5.6), the first host process ran at 49 s instead of 71 s and the guest was up at 53 s instead of 76 s.


**The engine's small scripts and a boot snapshot's import** (0.5). Once its wasm and guest package were in, the engine Worker imported the guest package's loader (`webpod-guest-load.mjs`) and emscripten's module (`qemu-system-x86_64.js`), and its pthreads then loaded their script. A Worker's module imports go at a lower priority than the FS Worker's range requests, so on a slow network they waited behind a boot snapshot's whole RAM: at 2 Mbit/s the loader alone took 28 s, the engine missed its deadline (`engine did not report its channels (its last step: downloaded)`) and the pod booted cold, its 27 MB snapshot downloaded for nothing. The engine Worker now asks for the three along with its downloads (`loadAssets`); the boot's deadline waits on past its end while the FS Worker's downloads make progress (host-engine.md), which takes an engine dist from before this through as well; and PodHost makes the rings' pump Worker along with the engine's (its script waited the same way: QMP's greeting came two minutes after the engine's channels). Measured with nghttpx behind one budget, the release's assets cached for good as the vite plugin serves them, `TCP_NOTSENT_LOWAT` 16 KiB (nghttpx's one-minute stream write timeout off: it reset the streams that priority starved), Chromium, a cold profile each run, the `node-fast` image's boot snapshot (27.6 MB), `hostExec` and `waitFor: "workspace"`:

| | 10 Mbit/s | 2 Mbit/s |
|---|---|---|
| before: the engine's channels, the guest up | 33.7 s, 36.1 s | none (deadline), booted cold: 175 s |
| the SDK alone (an engine dist from before) | | 160.7 s, 167.5 s (resumed) |
| after: the engine's channels, the guest up | 9.2–9.4 s, 35.1–35.4 s | 42.6–43.1 s, 167.4–168.0 s (resumed) |

The guest is up no sooner: it needs the whole RAM first (snapshot.md), and the link carries the same bytes.

**Lazy RAM, and a cold boot on a slow link** (0.5). With lazy RAM (snapshot.md, "Lazy RAM restore") the guest resumes once the data disk and the device state are in, and its RAM comes in while it runs, in the order in which the snapshot's resume touched it. Measured as above, with the harness's TCP receive buffers at most 256 KB (with Linux's default of 32 MB, the throttling proxy's socket held megabytes ahead of any request of a higher priority, which no real link holds), `hostExec` and `waitFor: "workspace"`; `pod.ready.guest` / the first `pod.exec` from the page's load:

| | unthrottled | 10 Mbit/s | 2 Mbit/s |
|---|---|---|---|
| resumed, its RAM restored whole first | 4.2 / 5.0 s | 35.4 / 36.2 s | 168.5 / 169.3 s |
| resumed, its RAM restored lazily | 4.0 / 4.8 s | 22.8–27.4 / 28.6 s | 121.7 / 130.6 s |
| ... and the engine's ROMs only, not its kernel and initramfs | 4.6 / 5.3 s | 18.0 / 24.6–25.1 s | 84.9 / 106.8 s |
| 0.5's snapshot (before the data disk; its hot set with the SDK's work after the hello) | 6.3 / 7.0 s | 17.5–17.6 / 18.0–18.6 s | 81.1 / 86.1 s |
| booted cold (no boot snapshot) | 8.1–8.3 / 9.0–9.3 s | 16.6–16.7 / 17.7–17.9 s | 58.6 / 62.3 s |
| booted cold, 0.5's engine (its hold, the go at once) | 7.6 / 8.3 s | 16.7 / 17.8 s | 58.7 / 62.4 s |

At 10 Mbit/s a resume and a cold boot are now even (up at 17.5 and 16.7 s, the first exec at 18.0–18.6 and 17.8 s), and node's first run comes sooner resumed (33.8 s, cold 42.3 s: its binary is in the snapshot's page cache); at 2 Mbit/s a cold first boot is still up sooner. Before its guest is up, a resume downloads the engine (2.5 MB without the kernel and initramfs, which it does not run: snapshot.md §5; 8.3 MB with them), the data disk and the device state (0.8 MB), and the part of the RAM the guest touches until then: the hot set (15.5 MB of 0.5's, with the SDK's work after the agent's hello, which is in it now; 8.2 MB at the hello). A cold boot has read a few MB of the image by then, and boots in about 6 s of TCG. What would change that: a smaller hot set (0.5.1, below), or a first boot that goes cold on a slow link while the boot snapshot comes in at low priority for the next boots (measured below, and not done).

**RAM chunks of 64 KiB** (0.5.1). A chunk the resume touches comes in whole, and the pages it touches are spread over the RAM. One touch log of `node-fast`'s resume, to the SDK's work after the hello, gives a hot set of 15.5 MB in 256 KiB chunks, 12.2 MB in 128, 8.9 MB in 64, 6.8 MB in 32, 5.5 MB in 16 and 3.7 MB in 4 KiB pages. Below 64 KiB, the RAM's manifest and its pack's index, which a first boot downloads, grow more than the hot set shrinks: 524 and 262 KB at 64 KiB, 131 and 66 KB at 256 KiB. So the engine's lazy state has 64 KiB chunks (its manifest's `lazyRamChunk`), and `webpod-build snapshot` gives the RAM's manifest that size; the data disk keeps 256 KiB. `node-fast`'s 0.5.0 snapshot was rebuilt both ways and measured as above, with only the lazy state's chunk changed in the engine. Guest up / first exec / node's first run, s; one run each at 5 and 2 Mbit/s:

| | 256 KiB | 64 KiB | booted cold |
|---|---|---|---|
| unthrottled | 6.1–6.5 / 6.7–7.2 / 15.3–16.4 | 6.6–7.0 / 7.3–7.6 / 16.0–16.8 | 7.7 / 8.5 / 20.9 |
| 10 Mbit/s | 18.0–18.5 / 18.8–19.5 / 35.0–35.3 | 14.9–15.8 / 15.7–21.1 / 35.8–37.6 | 17.0 / 18.1 / 43.1 |
| 5 Mbit/s | 33.7 / 36.1 / 64.9 | 29.1 / 30.4 / 65.7 | 26.7 / 28.7 / 71.6 |
| 2 Mbit/s | 87.3 / 96.3 / 152.3 | 72.5 / 75.0 / 156.1 | 59.5 / 63.3 / 161.1 |

The hot set is 8.4 MB instead of 15.8: 477 chunks of 1,470, in a pack of 27.3 MB instead of 26.8. Unthrottled, the guest resumed once all of its RAM was in, and with four times the chunks that took 2.0–2.2 s instead of 1.6–1.7 s. That was the load's start: the FS Worker asked the store, one chunk at a time, which of the RAM's chunks it had before its first request (0.45 s for 1,470 chunks, 0.12 s for 386). The store now looks up 256 at a time, OPFS all of them at once. The first request then goes out 0.1 s into the load at either size, the RAM is in 1.41 s into it at 64 KiB (1.46 s at 256 KiB), and the guest is up at 6.1 s (6.2 s); the table's unthrottled row is from before this. Node's first run gains nothing. With it the resume touches 23.8 MB of the pack in 64 KiB chunks (25.6 of 26.8 MB in 256 KiB ones, 12.9 MB in 4 KiB pages), so it ends once nearly all of the RAM is in, either way. In the store, the imported RAM's chunks take longer to write (25.7–26.3 s instead of 19.7–20.7 s, while the devices are quiet), and so does their pack (1.65–1.94 s instead of 0.48–0.60 s). A later boot reads the RAM from its pack as fast: 0.86–0.96 s, the guest up at 3.8–4.1 s either way.

**A first boot that goes cold on a slow link** (measured for 0.5.1, not done). This was measured on 0.5.1's boot snapshot: these chunks, the pack in the warmup's order (below), and the hot set's marker (snapshot.md, "A page gone before the RAM is all in"). A new pod's first boot resumed is compared with one that the SDK decides to boot cold from the start, its engine prepared whole, while it fetches the snapshot in the background for the next boot, as a later boot does. With `hostExec` and `waitFor: "workspace"`, each cell gives guest up / first exec / node's first run in the guest (s), then when a next boot can resume: the hot set's marker, then the store complete.

| | Chromium resumed | Chromium cold | WebKit resumed | WebKit cold |
|---|---|---|---|---|
| unthrottled | 6.6 / 7.2 / 16.7; 9.1, 29.2 | 8.6 / 9.5 / 22.2; 29.4 | 6.5 / 7.3 / 17.3; 8.6, 13.3 | 9.3 / 10.1 / 24.0; 26.2 |
| 10 Mbit/s | 15.9 / 17.3 / 34.1; 20.4, 35.5 | 18.1 / 19.5 / 68.2; 54.8 | 15.5 / 17.1 / 31.8; 20.2, 31.6 | 19.0 / 20.5 / 71.6; 59.3 |
| 2 Mbit/s | 74.4 / 75.8 / 144.4; 81.7, 153.8 | 59.6 / 63.6 / 278.4; 194.4 | 74.9 / 81.0 / 146.3; 83.8, 153.8 | 65.4 / 69.1 / 298.4; 213.3 |

Host processes come up as soon either way: 0.6–0.9 s unthrottled, 2.1–3.8 s at 10 Mbit/s, 7.7–14.5 s at 2 Mbit/s. They do not wait for the guest.

A cold first boot wins only at 2 Mbit/s, and only for the guest's first minute: the guest is up 9.5–15 s sooner. At 10 Mbit/s and above it loses 2–4 s. Node's first run in the guest takes about twice as long, because its 21 MB of image chunks share the link with the snapshot's background fetch. The next boot can resume only once that fetch is in (55–60 s at 10 Mbit/s, 194–213 s at 2), where after a resumed first boot it can a few seconds after the guest is up.

Nor is there a rate to decide by early enough:
- Network Information is Chromium's alone, and its `downlink` is capped at 10 Mbit/s and comes from earlier traffic.
- The import's first 1.5 MB share the link with the engine and the page's scripts, so they read about a fifth of it.
- A decision that late leaves a cold boot to fetch its guest package only then.

So every first boot resumes.

**The RAM pack in the order of node's first run** (0.5.1). After the resume's chunks the pack had the rest of the RAM in chunk order, and node's first run asked for most of it chunk by chunk, against that stream. `webpod-build snapshot`'s self-check now runs the image's warmup once more after the resume (`node -e 0` for `node-fast`), and what that run touches comes next in the pack, in its order: 675 chunks and 14.8 MB after the resume's 517 and 8.9 MB (64 KiB chunks), the image build 2–3 s longer. The guest is up as soon as before (the pack's start is the same). Node's first run, measured as above (s; before in brackets):

| | 256 KiB | 64 KiB |
|---|---|---|
| 10 Mbit/s | 33.1–33.2 (35.0–35.3) | 34.3–35.0 (35.8–37.6) |
| 5 Mbit/s | 63.2 (64.9) | 62.9 (65.7) |
| 2 Mbit/s | 152.0 (152.3) | 147.2 (156.1) |

The engine leaves its kernel and initramfs to a cold boot only when a boot may resume: the SDK prepares it with `guest: "later"` when a boot snapshot was chosen (or a memory snapshot given), and its boot message says then which package it needs; a cold boot's engine otherwise fetches the whole package at once. A cold boot after all (a pod that is not fresh) fetches it at its boot message, right after the FS Worker's open, while the wasm's download still takes the link. Measured as above: a cold boot without a boot snapshot 16.7 s at 10 Mbit/s and 8.1 s unthrottled, as before (16.7, 8.2); a pod booted cold once and then again with the boot snapshot configured, the HTTP cache cleared in between (a new release's engine), 16.5 s and 7.7 s, as before (16.6, 7.6).

**Node's lib in parts** (0.5). host-exec's `node-lib.json` was all of Node's lib, 8.6 MB (2.4 MB gzipped), and every node Worker waits for it before it boots. Now it holds what processes commonly compile. Everything a first `node -e 0`, `npm --version` and `npm install`, and a Vite dev server (a React app and its first transforms) compiled in host mode is in it: 223 modules, 3.8 MB of sources. With the rest of node's lib that is not in a chunk, that makes 4.5 MB (1.0 MB gzipped). TypeScript's type stripping (amaro, 3.4 MB), acorn, the REPL, the test runner and QUIC are chunks of their own (`node-lib-<name>.json`, 1.4 MB gzipped together). The controller fetches a chunk when a process first compiles one of its modules, and fetches all of them once the page is idle (packages/host-exec/README.md, "Node's lib in chunks"). Measured through a proxy that gzips JSON, JavaScript and wasm as a CDN does, on one link: a host-only pod with npm's tree (its gzip copy), Chromium, a cold profile each run, two or three runs per variant.

| | before | after |
|---|---|---|
| node's lib fetched before the first `node -e 0` ended | 2.38 MB | 0.99 MB |
| first `node -e 0` ended, unthrottled | 1.07–1.33 s | 0.83–1.03 s |
| first `node -e 0` ended, 10 Mbit/s | 6.27–6.30 s | 5.19–5.20 s |
| the same without npm's tree, 10 Mbit/s | 4.26–4.28 s | 3.10–3.12 s |
| `npm install` of a Vite React app, then `vite` ready | 20.0–24.9 s, 2.96–3.24 s | 22.2–22.6 s, 2.93–3.14 s |

npm's times vary with the registry. The first process that needs a chunk before the page has fetched it waits for it: unthrottled, the TypeScript chunk added 0.1–0.15 s to the first `node a.ts`, and the REPL's chunk 30 ms to a `require('repl')`. Once the chunks are fetched, a process that needs one takes as long as before.

**The workspace first** (0.5, `waitFor: "workspace"`). The FS Worker's files (its script and its 1.7 MB wasm) and the net Worker's (1.6 MB) used to download together, and `Pod.boot` resolved once both were in. With the workspace first, the net Worker's `start` is sent once the FS Worker is open. The net Worker fetches its wasm at its first message that needs it (`start`, `attach`, `ca`); its script still loads when it is made. The FS Worker then has the link to itself. Measured with nghttpx as above (TCP_NOTSENT_LOWAT 16 KiB, as a CDN that schedules by priority), Chromium, the pod in the page with a net Worker and `hostExec`, the base image's boot snapshot:

| | 10 Mbit/s | 2 Mbit/s |
|---|---|---|
| `waitFor: "host"`: `Pod.boot` (the workspace and host processes) | 3.5 s | 14.8 s |
| `waitFor: "workspace"`: `Pod.boot` (the workspace) | 2.1 s | 8.4 s |
| `waitFor: "workspace"`: `ready.host` | 3.7 s | 16.2 s |

Host processes come about as late as with `"host"` (the same bytes, one after the other). Making the net Worker itself later instead would not do: a Worker's script is loaded at low priority, behind the guest's downloads that began meanwhile (`ready.host` came at 28–30 s at 10 Mbit/s, and timed out at 2 Mbit/s).

**Devices belong to the pod, not to the engine.** Today the engine's exit detaches every device Worker (`PodHost`'s `detachAll`). With staged boot the engine's end detaches only its rings: the FS Worker and the net Worker keep serving the page and the host processes until `pod.dispose()`. A guest that crashes (or never boots) leaves a pod whose host side still works (section 5).

## 2. API

```ts
const pod = await Pod.boot({ ...options, waitFor: "host" });
// pod.fs on /workspace, host processes (pod.spawn("node", ...)), pod.net to host listeners: now
await pod.ready.guest; // the guest is up: everything else

const pod = await Pod.boot({ ...options, waitFor: "workspace" });
// pod.fs on /workspace (and $HOME, /tmp when the FS Worker serves them): now
await pod.ready.host; // host processes, pod.net
```

- **`BootOptions.waitFor`**: `"guest"` (default: `Pod.boot` resolves once every stage is done, as in 0.3), `"host"` (it resolves at `host ready`; the engine stage goes on) or `"workspace"` (0.5: it resolves at `workspace ready`; the host and engine stages go on, section 3, "Before the host stage"). Rejections of `Pod.boot` are the stages' it waited for only; the host stage's then go to `pod.ready.host`, the engine stage's to `pod.ready.guest`.
- **`pod.ready`**: `{ workspace: Promise<void>; host: Promise<void>; guest: Promise<void> }`, all resolved already after a `"guest"` boot (`workspace` always is once `Pod.boot` resolved). `ready.host` rejects with the host stage's error (the net Worker's start, or the controller's), with the same handler of the SDK's as `ready.guest`. `ready.guest` rejects with the engine stage's error (the `WebPodError` a `"guest"` boot would have rejected with, its last step included). The SDK attaches a handler of its own, so an app that never awaits it gets no unhandled rejection.
- **`pod.guestState`**: `"booting" | "ready" | "failed"` (`"none"` for a host-only pod), synchronously.
- A backend that has no stages (`options.backend`, an agent backend) resolves both at once: `waitFor` makes no difference there.
- **Execution origin**: the frame boots with the same `waitFor`, its boot reply comes at `host ready` (`"workspace"`: at `workspace ready`, with `hostState: "starting"` and `pod.hostExec`'s status `"starting"`), and a `guest` event (ready, or failed with the error) brings what the reply could not have yet (`agent`, `bootedFrom`, the timeline, `console` and `snapshots`). `EXEC_PROTOCOL` went up by one in 0.4 (app and frame are the same SDK version). With `"workspace"` a `host` event (ready, or failed with the error) settles the app's `ready.host`, after the `hostExecState` event of the controller's status; events that come before the boot's reply are kept for it. A frame of 0.5 or later lists `waitFor:workspace` in its ready message's `features`. The app refuses `"workspace"` with one that does not, before it boots: `UNSUPPORTED: waitFor "workspace": the execution origin <url> is of an SDK before 0.5, which boots to "host" at the earliest` (the app may boot with `"host"` instead).
- `bootPod` of `virtual:webpod` and `<PodProvider>` pass `waitFor` through.

## 3. What works when

| API | devices stage | needs the guest: before it is up |
|---|---|---|
| `pod.fs` under the workspace mount (`/workspace`), `watch` there included | yes: the FS Worker's `PodFs` (section 4) | |
| `pod.fs` elsewhere (`/`, `/root`, `/tmp`, a workspace's `localPaths`) | | waits (the agent serves it) |
| `pod.fs.sync()` | flushes the FS Worker | the guest's part waits; nothing to sync in a guest that is not up |
| `pod.spawn` / `pod.exec` routed to the host (`node`, `npm`, `npx`; their children; wasm programs; `pod.tools`) | yes | |
| `pod.spawn` / `pod.exec` routed to the guest (any other command, a `pty`, a `user`, a fallback at start) | | waits: the process is returned at once, its `pid`, output and `exit` come once it started in the guest; what is written to its `stdin` meanwhile waits (backpressure) |
| A host process's guest children (a shell script, a native program), and reruns of fallbacks while running | | wait, as above (the rerun's stdin is replayed as now) |
| `pod.hostExec` (`status`, `enabled`, `fallback` events) | yes: `status.node` is `"on"` | |
| node started in the guest through the node shim | | (there is no guest yet) |
| `pod.net.expose`, `pod.net.connect`, `pod.fetch` to a host process's port | yes | |
| the same to a port only the guest could serve | | refused (`ECONNREFUSED`), as a port nothing listens on: no queue |
| A host process connecting to the guest's `localhost:<port>` | | refused, as above |
| A host process's listen | yes (the net Worker) | its hold in the guest's port space is made at `agent hello` (section 5) |
| `pod.console` | the stream, at once | bytes from the engine's start |
| `pod.snapshot`, `pod.snapshots.take` | | wait (the data disk is frozen by the agent) |
| `pod.snapshots.list` / `delete` / `export` / `import` | yes (the FS Worker) | |
| `pod.backend.snapshotMemory` | | waits |
| `pod.on("agent-restart")` | subscribes | events once the agent is up |

**Before the host stage** (`waitFor: "workspace"`), what the table's "devices stage" column says works needs the host stage too, but for the FS Worker's part:
- `pod.fs` on the workspace and on the host shares the FS Worker serves, `watch` included, works at once. `pod.snapshots.list`, `delete`, `export` and `import` work too.
- `pod.spawn` and `pod.exec` return the process at once. It starts once the host stage is done, routed then as above (a host process, or the guest's, which waits for it). Its `runner` is `undefined` until then. What is written to its `stdin` meanwhile waits.
- `pod.hostExec.status.node` is `"starting"` (with `hostExec.node`), then the controller's. `enabled` set meanwhile is applied to it, `addTree` waits for it, and `on("fallback")` subscribes at once.
- `pod.net.expose`, `connect` and `fetch` wait for the net Worker: a connection opened meanwhile is handed to it once it started. `pod.net.on("listen")` gets the host processes' listens from then on.
- `pod.tools` waits (it runs commands).

If the host stage fails, all of these reject with its error, and so does `ready.guest` (the engine needs the net Worker). The workspace goes on.

**Waiting rather than failing**: a call that needs the guest gets the result it would have got after a `"guest"` boot, only later; an app that would rather not wait reads `pod.guestState`, or races `pod.ready.guest` against a timeout of its own. A waiting call keeps no timeout of its own: the engine stage has its timeouts (`engineTimeoutMs`, `bootTimeoutMs`, `downloadStallMs`), and when it fails every waiting call rejects with its error.

## 4. The workspace before the guest

- `pod.fs` is the same router as now (`createAgentBackend`'s `mounts`): the workspace mount is the FS Worker's `PodFs` from the start; the rest of the tree is a deferred `AgentFs` whose calls wait for the agent.
- **Replays.** Page changes are replayed in the guest so that its inotify watchers see them (`workspace-fs.md` §3). The FS Worker tracks a replay only once the guest speaks 9P to the workspace, so nothing (the first guest spawn's `settle()`) waits for the replay of a change made before. The SDK holds the batches made before the agent is connected:
  - after a cold boot or a boot snapshot's resume nothing in the guest can watch yet (the shares are mounted after the hello): they are dropped;
  - after a memory snapshot's resume with its 9P session (`workspaceSession`), the guest's watchers are those of the snapshot: they are sent after the hello. At most 10,000 changes are held; past that they are dropped, with a warning (a watcher's rescan finds them).
- Host processes write the workspace through their own 9P sessions, as now; the guest sees their changes through 9P (`cache=none`), its watchers through the FS Worker's events once it mounts the share.

## 5. Host processes before the guest

The controller starts in the devices stage with what it needs from there (`hostSessions`, `hostNet`); what comes from the agent is handed to it at `agent hello` (`attachGuest`): `hostListen`, `hostUnix`, `hostTrees`, `hostMode` (the node shim), `killPid`, the agent's `pid-max`. Host processes' unix listeners from before then are bound in the guest at that point (`hostUnix`, agent-protocol.md "Host unix sockets"), and the read-only trees handed to it (`hostTrees`, "Read-only trees in the guest").

- **Host shares in `pod.fs`.** When the FS Worker serves page ports for the host shares (`openSharePort`), the devices stage mounts them in `pod.fs` too (`$HOME`, `/tmp`), and they stay so after the guest is up; otherwise those paths wait for the guest.
- **Fallback tables.** The image's `/etc/webpod/host-exec.json` and the learned `$HOME/.cache/webpod/host-exec-fallback.json` are read through `pod.fs`, which serves them from the guest: before it, host processes route their node children with no table, and the tables are read at `agent hello`. A child the image's table sends to the guest starts on the host then, and falls back by itself if it does what host mode cannot (a rerun when nothing visible happened yet, else exit code 70), as an unknown package does. Follow-up: the image's table published next to the image (its `build.json`), so that the devices stage has it.
- **The pod CA.** Host processes' root files (`/etc/webpod/pod-ca.pem`, the system bundle, the hash directory) and variables are read from the guest once the agent installed them. Before that the controller takes the CA certificate from the net Worker (`caCertificate()`, available once its stack is started) and gives host processes `/etc/webpod/pod-ca.pem` alone, with `SSL_CERT_FILE` and `CURL_CA_BUNDLE` pointing to it: every TLS connection of theirs that leaves through the net Worker's interception is signed by it. Processes started after the guest's install get its files as now.
- **Ports.** A host process's listen holds the port on the net Worker at once (the page and other host processes reach it); its hold in the guest (the agent's HostListen, for the guest's own `curl localhost:<port>`) is made at `agent hello` for every listen still open. After a cold boot or a boot snapshot nothing in the guest can hold the port first; after a memory snapshot's resume a guest server of the snapshot may: then the guest hold fails, the host listen stays, and the controller warns.
- **pids**: host pids start at 32768 (`HOST_PID_BASE`), above the guest kernel's `pid_max`. An agent that names a larger `pid-max` in its hello moves the base for later processes and warns that earlier ones are below it.
- **`kill`** of a pid below the base before the guest: `ESRCH` (no such process).
- **Tools' routes.** `pod.spawn` of a wpm tool's command walks `PATH` (host-exec/route.ts `toolLauncher`): a directory of the guest's comes from the image's listing before the guest is up (build.json `guestPath`, which `webpod-build build` writes from the image's file tree: each directory of its `PATH` and the names in it; `hostExec.guestPath`, which the Vite plugin passes), and from the guest's own directories once it is up (read once, at `agent hello`). A directory neither has is not known: the command waits for the guest as before. The controller's start waits for its first tool index (at most 2 s: a share served from the guest would wait for it), so that the first spawn after `Pod.boot` (`ready.host`) is routed with it.

## 6. Tabs (`shareTabs`)

- The tab that holds the workspace: as above.
- Another tab: its FS Worker forwards to the holder, so `pod.fs` on the workspace works in its workspace stage too (the most an editor's second tab needs first). Host processes are unavailable there until it takes the workspace over, as now; a takeover during its workspace or host stage starts them as now (the controller, when it starts, sees which tab holds the workspace).

## 7. Snapshots and fallbacks

- A boot snapshot is imported, and a memory snapshot restored, by the FS Worker in the engine stage, on the data disk; the workspace and the host shares are other volumes, served meanwhile.
- **A failed resume boots cold.** Today that stops the FS Worker and opens a new one (`openFs` again). With staged boot the FS Worker serves the page and host processes already, so it is kept: the engine's volumes are detached from it and attached to the new engine. The data disk is what the failed attempt left, as the new Worker gets now (a boot snapshot's import is finished first; a memory snapshot's FS Worker was opened with `restore`, which a new one would be too). The FS Worker is held by the pod (`hold()`): when the failed engine's volumes are detached it ends that engine's pumps (`detach-engine`) instead of stopping, and the next engine attaches them again; `release()` at `pod.dispose()` stops it. The net Worker likewise (`detach` takes its rings, `attach` gives it the next engine's). A restore that fails halfway leaves the data disk as it left it, as a new Worker would find it in storage.
- `waitFor: "guest"` boots behave as now.

## 8. Errors

- The workspace stage fails (the FS Worker cannot open its volumes): `Pod.boot` rejects, whatever `waitFor`.
- The host stage fails (the net Worker does not start: its Worker does not load, or its `start` gets no reply in 30 s, the device Worker's timeout): `Pod.boot` rejects with `"host"` and `"guest"`; with `"workspace"` `pod.ready.host` rejects (`pod.hostExec.status.node` `"unavailable"`, its reason the error's), the calls that waited for it reject with the same error, and so does `pod.ready.guest`. `pod.fs` on the workspace goes on. `pod.dispose()` during the host stage disposes the controller once it comes; what waits rejects with `DISPOSED`.
- The engine stage fails (download, engine, the agent's hello, the mounts), or the engine exits later: `pod.ready.guest` rejects (`pod.guestState` `"failed"`), every waiting and later call that needs the guest rejects with the same code and message, and the host side goes on: host processes keep running, `pod.fs` on the workspace keeps working. The app decides whether to `dispose()`. With `waitFor: "guest"` the boot rejects as now and the pod is disposed.
- `pod.dispose()` during the engine stage stops it (an engine start in progress is stopped once it has started); waiting calls reject with `DISPOSED`.
- The follow-up for the image's fallback table (section 5) is outside this change: it needs the image build to publish it.

## 9. Host-only pods

A host-only pod (no engine) is the workspace and host stages alone (`waitFor: "workspace"` splits them as for any pod): the calls that need the guest reject at once with `UNSUPPORTED` instead of waiting (`pod.guestState` is `"none"`, `pod.ready.guest` rejects with `UNSUPPORTED`). The split (the workspace and host stages, deferred agent, `attachGuest`, the net Worker's start without a NIC) is shared code.

## 10. Implementation

- `packages/net-worker/src/worker.js`: `start` (`network`, `caKey`, `guest`) makes the stack and runs the pump without rings; `attach` gives it the engine's rings (starting it first if it was not); `detach` takes them. Its wasm is fetched by the first message that needs it (`start`, `attach`, `ca`). `netWorker()` in `packages/sdk/src/host/devices.ts`: `start()` (the Worker is the pod's from then on: an engine's `detach` takes its rings only) and `release()`.
- `packages/fs-worker/src/worker.js`: `detach-engine` ends the engine's pumps. `fsWorker()`: `hold()` (the engine's detach of the last volume sends `detach-engine` instead of stopping the Worker) and `release()`.
- `packages/sdk/src/host/backend.ts`: `startEngineBackend` runs the workspace and host stages (`workspaceFirst`: it resolves at `workspace ready`, the net Worker's start sent then, `hostStage` its end; the backend's `net` sink hands connections over once it is done) and returns a `StagedEngineBackend` (`guest`, `guestState`, `onGuest`, `podCa`, `hostStage`) whose agent-backed members wait for the guest (a deferred `PodFs` under the router, deferred processes) and whose engine stage (`bootEngine`, its fallbacks) goes on in the background; `createEngineBackend` is `startEngineBackend` and its `guest`.
- `packages/sdk/src/host/controller.ts` (`PodHost`): `PodHostOptions.timeline`, so that the engine's marks follow the devices stage's.
- `packages/sdk/src/host-exec/controller.ts`: the controller starts without the guest's members and takes them in `onGuest` (pid_max, tables, CA, the listens' guest holds, the shim).
- `packages/sdk/src/host-exec/pending.ts`: `PendingHostExec`, `pod.hostExec` until the controller is up (`waitFor: "workspace"`): status `"starting"`, what is set or subscribed handed to the controller, processes that wait for it (`deferredProcess`) and are routed by it.
- `packages/sdk/src/pod.ts`, `types.ts`: `waitFor`, `pod.ready`, `pod.guestState`; `PodBackend`'s optional `guestState`, `onGuest`, `guest`, `podCa`, `hostStage`. A process's `runner` is a getter (routed later, before the host stage). `exec/client.ts`, `exec/frame.ts`: the boot reply's `guestState` and the `guest` event (`EXEC_PROTOCOL` 2); the boot reply's `hostState`, the `host` event, the frame's `features` (`exec/protocol.ts`). `vite-plugin`'s `bootPod` passes `waitFor`.
- Tests: `packages/sdk/test/staged.test.js` (the mock engine with its channels held back, a real agent: the workspace at once, a guest spawn and `pod.fs` that wait, a failed engine stage, a dispose while the guest boots; with `"workspace"` and the mock net Worker's start held back: the net Worker started once the FS Worker opened, a recursive watch at once, a process and a connection that wait, a net Worker that does not start, a dispose during the host stage), `packages/e2e/tests/pod-workspace-stage.spec.ts` (the real FS Worker, net Worker and host-exec, in the page and in an execution origin, three browsers), `host-exec-staged.test.js` (host processes before the guest: no tables, the net Worker's CA, `ESRCH`, the guest hold of an earlier listen), and `host.test.js`' fallbacks on the kept Workers.
- Docs: `guide.md` ("Before the guest is up"), `host-exec.md` (the same), `packages/sdk/README.md`, with their `zh-CN` pages.
