# Attaching a guest to a host-only pod

Status: **design, for review**. Builds on [host-only.md](host-only.md) (a pod without an engine) and [staged-boot.md](staged-boot.md) (the workspace, host and engine stages, the guest's members handed to the host side at its hello). Nothing here is implemented yet.

## 1. Goal

A host-only pod is ready in a fraction of a second and runs node, npm, the host shell and wasm tools, but nothing that needs Linux (a native program, `git` without its tool, `python3`, a guest terminal). Today an app that meets such a command can only tell the user, or boot a second, full pod on the same `podId` and lose what runs in the first (an editor's extension host, a dev server, terminals).

`pod.attachGuest()` boots the engine into the running pod: the FS and net Workers that serve the workspace and the host processes stay, the engine and the guest join them, and from then on the pod is a full pod whose guest came late. Host processes keep running throughout. An app boots host-only first, listens for `needsguest` (`pod.hostExec.on("needsguest")`), and offers "open with Linux" without a reload.

Non-goals: detaching a guest again (it stays until `dispose()`), and attaching one to a pod that was not booted for it (its engine and image options are given at boot, section 2).

## 2. API

```ts
const pod = await Pod.boot({
  ...fullPodOptions,          // engine (manifestUrl, ...), image, memory, bootSnapshot: as a full pod's
  guest: "on-demand",
  hostExec: { node: true },
});
pod.guestState;               // "none": a host-only pod until attachGuest
pod.hostExec.on("needsguest", ({ argv, reason }) => offerLinux(argv, reason));

await pod.attachGuest();      // the engine stage: "booting", then "ready" (or rejects: "failed")
pod.guestState;               // "ready": a full pod
```

- **`BootOptions.guest: "on-demand"`** boots as `guest: false` does (the workspace and host stages only: no engine, image or boot snapshot downloaded, `guestState` `"none"`), but takes and checks a full pod's options: `engine.manifestUrl`, `image`, `memory`, `cpus`, `bootSnapshot`, `snapshot`, `cmdline`, `network.lan` are validated as for a full pod and kept for the engine stage. `guest: false` stays as it is (those options refused).
- **`pod.attachGuest(options?)`**: starts the engine stage and resolves when the guest is up (`guest ready`), rejecting with the engine stage's error as `pod.ready.guest` does. `options`: `{ signal?: AbortSignal }` (an abort stops the engine stage; the pod goes back to `"none"`). Calling it again while it runs returns the same promise; after `"ready"` it resolves at once; after `"failed"` it starts a new engine stage (as a failed resume boots cold, section 7). In a pod booted with `guest: true` it resolves with `pod.ready.guest`; with `guest: false` it rejects with `UNSUPPORTED` (`guest: false: boot with guest: "on-demand" to attach one later`).
- **`pod.guestState`**: `"none"` → `"booting"` → `"ready"` or `"failed"`. A `pod.on("guest-state", (state) => ...)` event says each change (the execution origin's mirror gets it from the frame, section 6).
- **`pod.ready.guest`**: in an on-demand pod, a promise that settles with the current (or next) engine stage: pending while `"none"` (it does not reject with `UNSUPPORTED` as in a `guest: false` pod), then as `attachGuest()`'s.
- **`PodConfig.guest`**: `"on-demand"`. `pod.config` does not change at the attach.
- **Preloading** (`hostExec.prefetchGuest`? see section 9): an app that expects to attach may warm the HTTP cache with the engine's wasm and guest package at low priority once the page is idle; without it the attach downloads them.

## 3. What a pod is before, during and after the attach

| | before (`"none"`) | during (`"booting"`) | after (`"ready"`) |
|---|---|---|---|
| `pod.fs` on the workspace and the host shares | FS Worker | FS Worker | FS Worker |
| `pod.fs` elsewhere | `ENOENT` / `EROFS` (host-only's `noGuestRoot`) | waits for the agent (staged boot's deferred fs) | the agent |
| `pod.spawn` of host programs (`node`, npm, tools, `sh` in a host process's children: below) | host | host | host |
| `pod.spawn` of anything else, a `pty` of a non-host program, a `user`, a fallback at start | `UNSUPPORTED` (and `needsguest`) | waits for the guest (staged boot) | guest |
| `pod.spawn("sh", ...)` | the host shell | the guest's sh (waits) | the guest's sh |
| A host process's guest child | `ENOENT` (and `needsguest`) | waits, as staged boot's | guest |
| A run-time fallback | exit 70 | rerun in the guest (it waits) or 70, as a full pod's | the same |
| `pod.console`, `pod.on("agent-restart")` | `UNSUPPORTED` / never | the console's stream from the engine's start | as a full pod |
| `pod.snapshot` | the workspace and `$HOME` (`image: "none"`) | waits | a full pod's (the data disk too) |
| `pod.net`: a port only the guest serves | refused | refused (staged boot) | the guest's |
| A host process's listen | the net Worker | held in the guest at the hello (staged boot) | both |

The "during" column is the staged boot's "before the guest is up" (staged-boot.md section 3) as it is: an on-demand pod that attaches is a staged boot whose engine stage started late. Before the attach it is a host-only pod in every way (host-only.md section 6).

**Processes that run at the attach** keep the mode they started in: a host process started before it (its Worker booted with `guest: false`) still gets `ENOENT` for a guest child and still runs `sh` as the host shell, until it exits; the host shell's interactive sessions too (a terminal opened before the attach stays the host shell's). Processes started from the attach on are a full pod's. Switching a running process's routing would change what an `execSync` in the middle of a build means; a terminal's user opens a new one for the guest's shell. (An option, if WebCode-like apps need it: a running Worker told `guest-attached`, its `noGuest` routing a variable instead of its boot's; not proposed now.)

## 4. The pieces

### 4.1 SDK backend

`startEngineBackend` (`packages/sdk/src/host/backend.ts`) runs the engine stage in the background at boot unless `noGuest`. For `"on-demand"` it keeps the stage as a function (`engineStage()`, today an immediately invoked one) and runs it at the first `attachGuest()`:

- `guestState` starts `"none"`; `withGuest()` (what deferred calls wait for) is a promise that the attach's stage settles. Until the attach, the calls that would wait reject at once with `UNSUPPORTED` as in a `guest: false` pod (`noGuest` becomes a function of the state: `guestState === "none"`).
- `pod.fs`'s router: its root is `noGuestRoot` before the attach, the agent's deferred fs from it on (the router's root is replaced; its workspace and share mounts stay).
- `prepare` (the engine's download and compile) starts at the attach, not at boot, unless preloading (section 9) did it.
- `spawn`, `console`, `listens`, `hostListen`, `hostUnix`, `killPid`, `snapshotMemory` are the staged backend's members, which already wait for the guest; before the attach they reject as host-only's.

### 4.2 FS Worker: the image's volumes later

A host-only pod's FS Worker `init` has no image: it opens no `BlockVolumes` (no data disk), and its `volumes` reply lists the 9P devices only. The attach needs the root image and the data disk. A new message, after `init`:

- `{ type: "open-volumes", imageUrl, manifestUrl?, dataSize, packedUrl?, prefetch? }` → the `volumes` reply `init` would have given with them (the block devices added), and `ephemeral.data`. The workspace store and the host shares, already open and serving, are untouched. The data disk store (`webpod-data/<podId>`) is opened then.
- Snapshots: a snapshot taken before the attach has `image: "none"`, which the attached pod restores without the data disk (as host-only's restore), or refuses unless forced when it would replace one (as a full pod refuses one now).
- A boot snapshot (`bootSnapshot`) is imported by the engine stage as at boot; its RAM's download starts at the attach.

### 4.3 net Worker: a NIC later

A host-only pod's net Worker ran `start { guest: false }`: its stack refuses every port no host process listens on, and a host process's `localhost` never asks the guest. The attach sends `attach { memory, toEngine, fromEngine, mac }` as a staged boot's engine stage does; after a `start` with `guest: false` it also turns the stack's `guest` on (`NetConfig.guest` a setting of the running stack rather than of its creation: `set_guest(true)` in `crates/webpod-net`): inbound connections to other ports go to the guest, `localhost` falls back to the guest's (`host-connect-guest`), the guest's DHCP and DNS are served. Host processes' connections and listens open at the attach go on.

### 4.4 host-exec controller

- `_noGuest()` is `backend.guestState === "none"` today, read at each spawn: the routing switches at the attach by itself (`routeTopLevel` with or without `noGuest`, `hostShellRoute`, `refusedProcess`), and `needsguest` stops at `"booting"`.
- Host Workers boot with `guest: false` in a host-only pod. At the attach the pool's idle Workers (pre-warmed, booted `guest: false`) are retired and new ones boot without it; a Worker that runs a process keeps its boot's (section 3).
- The host-only tree's guest-less parts (`#hostOnlyTree`: `/bin/sh` as the host shell, the builtins' `/usr/bin` scripts) are left out of processes started after the attach, whose `/bin` and `/usr/bin` are the image's (the read-only tree from the guest's listing). wpm stays (the images have it too).
- At the agent's hello: staged boot's `onGuest` as it is (pid_max, the fallback tables, the pod CA, the listens' guest holds, unix listeners bound in the guest, the node shim's host mode, `hostTrees`).
- `hostExec.defaultTools` (registered in host-only pods): stays registered; the image's own tools come with the guest's listing, as in a full pod.

### 4.5 Pod

- `Pod.attachGuest()` calls the backend's `attachGuest` (a `PodBackend` member, optional: backends without it reject with `UNSUPPORTED`), updates `guestState` and `ready.guest`, and emits `guest-state`.
- `pod.console` is created at the attach (its stream from the engine's start); `pod.on("agent-restart")` subscriptions made before it get the agent's.
- `pod.dispose()` during the attach stops the engine stage (as during a staged boot's); `attachGuest()` rejects with `DISPOSED`.

## 5. Tabs (`shareTabs`)

The guest runs in the tab that holds the workspace, as a full pod's. `attachGuest()` in another tab rejects with `UNSUPPORTED` (`the workspace is held by another tab`); a tab that takes the workspace over later is a host-only pod again (its own on-demand state, `"none"`). What a held pod's other tabs see of a guest attached in the holder: nothing new (they forward the workspace to it, as now).

## 6. Execution origin and the vite plugin

- The frame boots with `guest: "on-demand"` as data; `attachGuest` is an RPC call (`[key, options]`), its result the frame's `pod.attachGuest()`; the `guest` event (staged boot's: ready, or failed with the error, with `agent`, `bootedFrom`, the timeline, `console` and `snapshots`) and a `guestState` event bring the rest. A frame of an SDK before this lists no `attachGuest` in its ready message's `features`: the app refuses `guest: "on-demand"` with it before booting (`UNSUPPORTED`, as `waitFor: "workspace"` is refused with an older frame).
- `bootPod({ guest: "on-demand" })` needs the plugin's `engine` and `images` (their assets are copied into the build, as for full pods); `bootPod` passes the image's `guestPath` too.
- `<PodProvider>`: `guest: "on-demand"` passes through; the context gets `attachGuest`.

## 7. Errors

- The engine stage fails (download, engine, hello, mounts): `attachGuest()` and `pod.ready.guest` reject with its error, `guestState` is `"failed"`; the host side goes on, as a staged boot's (staged-boot.md section 8). Calls that waited for the guest reject with the same error. A later `attachGuest()` starts a new engine stage on the same FS and net Workers (the staged boot's "a failed resume boots cold": the FS Worker is held, the net Worker's rings detached).
- The engine exits later: `"failed"`, as in a full pod; `attachGuest()` can start one again.
- `open-volumes` fails (the image's manifest not fetched, storage): the engine stage's error.
- An abort (`signal`): the engine stage stops, `guestState` goes back to `"none"`, the image's volumes stay open (the next attach reuses them).

## 8. What the attach costs

The attach downloads what a full pod's first boot does after the devices: the engine (2.3 MB), the guest package (5.9 MB gzipped, or none when a boot snapshot resumes: the engine's ROMs only), the image's chunks the boot reads, and a boot snapshot's RAM (its hot set first, with lazy RAM). By staged-boot.md's measurements of a full pod's engine stage, that is a few seconds on a fast link with `node-fast`'s boot snapshot and 15–18 s at 10 Mbit/s (to be measured for the attach: section 10); host processes are unaffected but for the CPU the guest's boot takes. Nothing of it is paid by pods that never attach.

## 9. Open questions

1. **Preloading**: should `guest: "on-demand"` warm the HTTP cache with the engine and guest package at idle (low priority)? It makes the attach seconds faster but costs ~8 MB for pods that never attach. Proposal: off by default, `engine.preload: "idle"` to ask for it.
2. **Running processes**: keep their mode (proposed), or tell running Workers (`guest-attached`) so that their next spawn routes as a full pod's? The second is closer to "the pod became a full pod" but changes a running build's behaviour mid-way.
3. **The host shell's terminals**: an open host-shell terminal after the attach stays the host shell. Should `pod.spawn("sh", [], { pty })` keep the host shell when the app asks (`hostExec.shell: "host"`) for consistency between terminals?
4. **Naming**: `guest: "on-demand"` vs `guest: "later"` (the engine's boot message already has `guest: "later"` for a deferred guest package) vs a separate `attachable: true`.
5. **Snapshots taken before the attach** (`image: "none"`): restore into an attached pod without touching its data disk, or refuse? Proposed: restore the workspace and `$HOME`, keep the data disk.

## 10. Implementation plan and tests

1. net Worker: `attach` after `start { guest: false }` turns the guest on (`crates/webpod-net`: the guest setting changeable; `tests/host_listen.rs` for inbound before and after).
2. FS Worker: `open-volumes` (`packages/fs-worker/test/page.js`: a host-only init, then the volumes, a snapshot before and after).
3. SDK: `guest: "on-demand"` options and checks (`checkHostOnly` split), `startEngineBackend`'s engine stage as a function, `PodBackend.attachGuest`, `Pod.attachGuest`, `guest-state`, `ready.guest`; the controller's pool retired and the host-only tree's guest-less parts dropped at the attach (`packages/sdk/test/host-only.test.js` and `staged.test.js` with the mock engine: routing before, during and after; a failed attach and a retry; dispose during the attach).
4. Execution origin: the RPC, events and feature (`exec/client.ts`, `exec/frame.ts`); vite plugin and React.
5. e2e: `packages/e2e/tests/attach-guest.spec.ts` on the real Workers and engine: a host-only pod runs node and the host shell, `needsguest` for `git`, `attachGuest()`, then `git --version` and `sh` in the guest, a host process started before still running and reachable by `pod.fetch`, in the page and in an execution origin.
6. Docs: `host-exec.md` ("Host-only pods": attaching a guest), `guide.md`, release notes, with their `zh-CN` pages.
