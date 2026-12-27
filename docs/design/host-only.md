# Host-only pods: host processes without a guest

Status: **implemented** (SDK `Pod.boot({ guest: false })`, FS Worker `init` without an image, net Worker `start` with `guest: false`, host-exec's `guest: false`, the vite plugin's `bootPod({ guest: false })`; e2e `packages/e2e/tests/host-only.spec.ts`). Builds on [host-engine.md](host-engine.md) (topology), [workspace-fs.md](workspace-fs.md) (the workspace store) and the user guide's host processes page ([../host-exec.md](../host-exec.md)). Shares the boot path split (section 3) with [staged-boot.md](staged-boot.md), which makes `pod.fs` and host processes usable before the guest is ready.

## 1. Goal

A pod that loads no engine and boots no guest: `node`, `npm`, `npx`, the host shell subset and wasm programs run as host processes, on the same workspace store, net Worker and host-exec Workers as a full pod's. This is the WebContainers shape: a few megabytes to download instead of the engine and an image, ready in well under a second on a warm cache, for embeddings that only need JavaScript tooling (an agent's artifact or canvas, a docs playground, an editor's extension host).

Non-goals: emulating what only the guest has (a POSIX shell beyond the host subset, native programs, terminals with a PTY, `--inspect`). A host-only pod says clearly that such a process needs the guest; it does not run it slowly somewhere else.

A host-only pod and a full pod with the same `podId` use the same workspace and host shares in OPFS (same store, same format), so an app can start host-only and later boot a full pod on the same files.

## 2. Topology

```
page or execution origin  Pod.boot({ guest: false, engine: { fs, net }, hostExec: { node: true } })
 ├─ fs Worker    webpod-fs: workspace store (+ webpod-home, webpod-tmp); no block volumes
 ├─ net Worker   webpod-net: egress, inbound, host sockets and listeners; no guest NIC
 └─ HostExecController -> host Workers (node, wasi), pooled as with a guest
```

Not started: the engine Worker, the pump Worker, the guest agent, QMP. Not downloaded: the engine (`qemu-system-x86_64.wasm`, its data package), the kernel and initrd, the image (`root.erofs` and its chunks, `.wpz`, `.prefetch.json`) and its boot snapshot.

The backend is the staged engine backend's devices stage alone (`startEngineBackend` with `guest: false`, `packages/sdk/src/host/backend.ts`): `fs` is the workspace's and the host shares' `PodFs` behind a router (section 4), `net` the net Worker's `openPort`, `hostSessions` and `hostNet` as for a full pod; `guestState` is `"none"` and `guest` rejects with `UNSUPPORTED`; `hostListen`, `hostUnix`, `hostTrees`, `hostMode`, `killPid` and `console` are absent, and `spawn` rejects (section 6).

## 3. Boot path: devices first, engine second

`createEngineBackend` today opens the FS Worker, starts the engine, attaches the devices, waits for the agent's hello, and only then builds `hostSessions` and `hostNet` and returns. Both host-only pods and early host readiness need the device half on its own, so the boot is split in two steps:

1. **Devices** (`openDevices(config, options)`): FS Worker `init` and its `volumes` reply, the page's `fs-port` and `createWorkspaceFs`, the net Worker (configured, `start`ed: section 5), and from them `hostSessions`, `hostNet` and the workspace `PodFs`. Its result is a backend whose guest parts (the agent's `fs` outside the workspace, `spawn`, `hostListen`, `hostUnix`, `hostTrees`, `hostMode`, `killPid`, the CA) arrive later, and everything `HostExecController.create` needs; the controller takes the guest parts when they arrive.
2. **Engine** (`bootEngine(devices, ...)`): `PodHost.start` with the devices' blocks and shares, the agent, the shares' mounts, `hostListen`, `hostUnix`, `hostMode`, `killPid`, snapshots, as today.

A full pod runs both (the second may finish after `Pod.boot` resolves, which is the early-readiness work's design); a host-only pod runs the first only, and its guest parts never arrive: what would wait for them fails at once (section 6). What differs between the two in step 1 is small: the FS Worker's `init` has no image (section 4), and the net Worker attaches without a guest (section 5).

## 4. Files

**Workspace.** The FS Worker's `init` without an `imageUrl` (null or none; no `manifestUrl`, `dataSize`, `packedUrl`, `prefetch` either): it opens no `BlockVolumes`, its `volumes` reply lists the 9P devices only, and `ephemeral.data` is `""`. The workspace store is opened as for a full pod (`webpod-ws/<podId>` in OPFS, memory when storage is unavailable), with packs, periodic sync, `shareTabs` and the quota handling unchanged. `workspace.localPaths` must be `[]`: there is no data disk to keep `node_modules` on (`EINVAL` otherwise; `bootPod` already passes `[]` with host processes). Page changes are not replayed anywhere (no agent): `onPageChanges` is dropped, and host processes see them through their 9P sessions' events as today.

**Host shares.** `init.shares` (`webpod-home`, `webpod-tmp`) work as with `node-fast`: `$HOME` (`/root`, in OPFS) and `/tmp` (in memory) are writable for host processes. Without them both are read-only, as with the `node` image. The vite plugin's `bootPod` passes both for a host-only pod.

**Initial files.** A new pod's workspace is empty. The app fills it with `pod.fs` or `importTar(pod.fs, ...)` before it starts processes, as it would with a full pod; nothing new is needed. A persistent pod (`podId` reused) finds its files again.

**Read-only tree.** Host processes see npm's tree (`hostExec.tree`) at `/` besides the mounts, unchanged. The image's platform files (`/etc/alpine-release`, `/etc/os-release`, the OpenSSL names) are part of host-exec's generated files, not of the image, so they are there too. The image's fallback table (`/etc/webpod/host-exec.json`) is not: host-only pods route by the built-in rules, and by the learned table under `$HOME` when there is a home share.

**`pod.fs`.** Paths under the workspace and the host shares' mount points go to the FS Worker (each share through a page side of its own: the FS Worker's `fs-port` with `share: <id>`, the same RPC as the workspace's without replays; a full pod mounts them in its devices step too). Any other path is `ENOENT` for reads and `EROFS` for writes: there is no guest root file system. (Serving the read-only tree to `pod.fs` is possible later; nothing needs it now.)

**Snapshots.** `pod.snapshot(name)` takes the workspace (and the home share) only; the FS Worker's `snapshot` and `restore` skip the data disk when there are no volumes, and the snapshot's metadata has `image: "none"`, which a full pod refuses to restore unless forced (its data disk would not match) and a host-only pod accepts. Memory snapshots are `UNSUPPORTED`.

## 5. Network

The net Worker's `NetPod` is created at `attach`, which today also starts the frame pump on the engine's rings. The devices step splits that in two: `{ type: "start", network, caKey?, guest? }` creates the `NetPod` (and loads the CA) and runs the same loop without a ring (`poll`, the host events, DNS, the stack's timers, woken by `wake()`); a later `attach` only adds the rings. A host-only pod sends `start` with `guest: false` and never attaches. With `guest: false` the stack:

- **Inbound** (`pod.fetch`, `pod.net.connect`, `pod.net.expose`'s previews): a port a host process listens on is joined to it, as now (`inbound_connect` already checks `host_listeners` first). Any other port is refused at once (`Reset`: `ECONNREFUSED` in `pod.net.connect`, a 502 in a preview), instead of a SYN to a guest that never answers.
- **Host processes' sockets**: egress through the routes, deny rules, CORS proxy and relay, unchanged. `localhost:<port>` reaches another host process's listener; without one it is `ECONNREFUSED` at once (the net Worker does not ask the page for the guest's localhost after a `start` with `guest: false`). Listening takes the net Worker's port only (no guest side: `hostListen` is absent, which the controller already handles).
- **Interfaces**: host processes report the net Worker's `guestInterface()` (`eth0`, `192.168.127.2/24`) besides loopback, as in a full pod, so that a tool's "am I online" check (yarn 1's) sees one.
- **TLS**: node's HTTPS is the browser's `fetch()`, but a wasm program does its own TLS (CPython's `ssl`, curl, git), which the net Worker intercepts: host processes start with the net Worker's certificate at `/etc/webpod/pod-ca.pem` and `SSL_CERT_FILE`/`CURL_CA_BUNDLE` pointing there, as before a staged boot's guest is up. The net Worker keeps it under `caKey`, so a full pod that later reopens the storage trusts the same CA.
- **LAN**: `network.lan` is refused (`EINVAL`) with `guest: false` for now: a LAN links guests' NICs.

## 6. Processes that need the guest

Routing at the start (`routeTopLevel` and host-exec's `spawn-route.js`) is unchanged; what changes is what happens to a process routed to the guest.

| Case | Full pod | Host-only pod |
|---|---|---|
| `pod.spawn` of `node`, `npm`, `npx` | host | host |
| `pod.spawn("sh", ["-c", script])` | guest | host shell subset (`host-sh.js`'s runner, a host node process, as a host process's `sh -c` child is now), however many of its commands are not host programs (the "more in the guest than on the host" rule is off); such a command exits 127 (`sh: <cmd>: not found`); a script outside the subset is `UNSUPPORTED` (next rows) |
| `pod.spawn` of a tool's command (a wpm launcher on `PATH`) | host: its program on the WASI runner, else its launcher as host node (`docs/host-exec.md`, "From the app"); guest without host mode | host, the same; a host process's wasm children run as wasi processes |
| `pod.spawn` of anything else (`git` without a wasm build, `ls`, `/bin/sh` interactive) | guest | `exit` rejects with `UNSUPPORTED`: `<cmd> needs the guest; this pod has no guest (guest: false)` (an on-demand pod before its attach: `this pod has no guest yet (guest "on-demand": pod.attachGuest() boots one)`) |
| Start-time fallbacks: `pty`, `user`, a cwd outside the mounts, `--inspect*` and the other node options host mode does not run, `WEBPOD_NODE=guest`, `npm -g` | guest (`fallback` event) | `exit` rejects with `UNSUPPORTED` and the same reason; no `fallback` event |
| Run-time fallback (a native addon without a wasm build, an API not there) | rerun in the guest if nothing visible happened, else exit 70 | always exit 70 with `webpod: <reason>; this program needs regular node, in the guest; this pod has no guest (guest: false)` (or `... no guest yet ...`, as above) |
| A host process's child that would run in the guest | guest child | `ENOENT` at its spawn, as node reports a missing program (the shell subset: 127) |
| `process.kill` of a pid below the host pid base | the guest's `kill(2)` | `ESRCH` |

`HostExecController` tells a host-only pod by its backend's `guestState` (`"none"`) and applies the right column: its Workers boot with `guest: false` (`packages/host-exec/README.md`), it answers their `guest-which` with not found and never reruns a fallback; `sh -c` is `hostShellRoute` (`packages/sdk/src/host-exec/route.ts`), the host shell's runner. What it does not start goes to `backend.spawn`, which rejects with `UNSUPPORTED`. `pod.console` is `UNSUPPORTED`, `pod.on("agent-restart")` never fires. `hostExec.enabled = false` is refused (`EINVAL`): nothing else could run the processes.

Terminals: a host-only pod has no PTY. An app that wants a terminal there runs its own line editor over `pod.spawn("sh", ["-c", line])` for now; a host-side interactive shell is future work.

## 7. Assets and first load

| | Full pod (node-fast) | Host-only pod |
|---|---|---|
| Engine wasm (`qemu-system-x86_64.wasm`) | 2.3 MB (6.7 MB unpacked) | not loaded |
| Guest package (`webpod-guest.data`: kernel, initramfs) | 22.2 MB | not loaded |
| node-fast's boot snapshot RAM (`ram.img.wpz`) and the image chunks the boot reads | 26.8 MB + chunks | not loaded |
| FS Worker (`webpod-fs` wasm) | 0.5 MB (1.5 MB) | the same |
| net Worker (`webpod-net` wasm) | 0.5 MB (1.6 MB) | the same |
| host-exec: `node-lib.json`, `host-node.js`, `worker.js` | 2.8 MB (9.8 MB) | the same |
| npm's tree (`tree.bin`) | 17.1 MB | the same, for npm and the other package managers |

Sizes as `webpodexec.top` served 0.3.3 (compressed transfer; unpacked in parentheses).

Measured by the e2e spec in Playwright on Linux (a cold cache, no npm): `Pod.boot` resolved after 0.13 s in Chromium, 0.43 s in WebKit and 1.3 s in Firefox, and the first `node` process's output came 0.8, 1.5 and 1.9 s after the page asked for the pod (host-exec's Worker boot and `node-lib.json`).

The execution origin serves the same files; nothing is added there. An app that only ever boots host-only pods does not need to host an engine or images at all.

## 8. API

```js
const pod = await Pod.boot({
  guest: false,
  engine: {
    fs: { url: "../fs-worker/worker.js", init: { podId: "canvas", workspace: { localPaths: [] }, shares: ["webpod-home", "webpod-tmp"] } },
    net: { url: "../net-worker/worker.js" },
  },
  hostExec: { node: true },
});
await pod.fs.writeFile("/workspace/index.js", "console.log(process.version)");
(await pod.exec("node", ["index.js"])).stdout; // "v22.23.5\n"
```

- `BootOptions.guest` (default `true`): `false` boots a host-only pod. It needs `hostExec.node: true` and `engine.fs` (`EINVAL` otherwise). `engine.net` is optional (without it there is no egress and no inbound: `pod.fetch` is `UNSUPPORTED`, as for a full pod without a net Worker). The engine's own options (`manifestUrl`, `snapshot`, `bootSnapshot`, `cmdline`, ...), `image`, `memory`, `cpus`, `network.lan` and a custom `backend` are refused (`EINVAL`), `tools` too (`UNSUPPORTED`), so a pod is never silently not what the caller configured. `PodConfig.guest` is `false`, `pod.guestState` `"none"`, `pod.ready.guest` rejects with `UNSUPPORTED`.
- **Where it runs**: as with `hostExec.node`, in `Pod.defaultExecutionOrigin` unless `executionOrigin` says otherwise; `guest` crosses to the frame as data, and the frame's reply says `guestState: "none"`.
- **Vite plugin**: `bootPod({ guest: false, hostExec: { node: true } })` fills in the Workers', host-exec's and the tree's URLs and the shares, and needs no `engine` or `images` in the plugin's options (an app that sets neither gets no engine or image assets copied into its build).
- **Why a flag and not a separate entry point**: what a host-only pod saves is the engine and image assets, which are never bundled; the SDK code for the engine is a few tens of kilobytes and, in an execution origin, lives in the frame anyway. One `Pod` keeps one API (`pod.fs`, `pod.exec`, `pod.net`, `pod.hostExec`) for both.
- `engine` naming: `engine.fs` and `engine.net` stay where they are (the same specs as a full pod's, so a config can switch with one flag), although no engine runs.

## 9. Open questions

- **wpm tools**: tool launchers and `wpm` itself are in the images (`/usr/local/lib/node_modules/@webpodjs/wpm`), not in npm's tree, so `pod.tools` and `BootOptions.tools` are `UNSUPPORTED` in a host-only pod until wpm is added to the tree. A wasm program written into the workspace runs.
- **Attaching a guest later**: the devices step leaves the FS and net Workers ready for an engine; booting one on demand into a running host-only pod (`pod.attachGuest()`) is a natural follow-up of the boot path split, not part of this work (design: [attach-guest.md](attach-guest.md)).
- **noiso**: host processes need `SharedArrayBuffer`, so a host-only pod needs cross-origin isolation like any pod with host processes (what it would take: [noiso.md](noiso.md), section 6).

## 10. Implementation and tests

- `crates/webpod-net`: `NetConfig.guest` (`tests/host_listen.rs`). net Worker: `start` with `guest: false` (shared with staged boot).
- FS Worker: `init` without an image, `fs-port` with `share`, snapshots without a data disk (`packages/fs-worker/test/page.js`, "host-only").
- host-exec: boot's `guest: false` (`test/host-sh.test.js` for the shell route).
- SDK: `checkHostOnly` and `startEngineBackend`'s `guest: false` (`packages/sdk/test/host-only.test.js`), the controller's host-only routing.
- vite plugin: `engine` optional, `bootPod({ guest: false })` (`test/plugin.test.js`).
- e2e: `packages/e2e/tests/host-only.spec.ts` in Chromium, Firefox and WebKit: a node process, a server reached by `pod.fetch`, a refused port, the host shell, a missing program, `$HOME` from host processes and the page, nothing of an engine fetched.
- User docs: `docs/host-exec.md` ("Host-only pods") and its `zh-CN` page.
