# Staged boot: the host side before the guest

Status: proposed (0.4). Shares its boot split with host-only pods (no engine at all), which are the same devices stage without an engine stage.

A pod's boot today resolves once the guest is up: the FS Worker opens its volumes, the engine starts (or resumes a snapshot), the guest agent says hello, the CA is installed and the shares are mounted, and only then does `Pod.boot` start the host-exec controller and return. But host processes and the page's view of `/workspace` need none of the guest: they run on the FS Worker's 9P sessions and the net Worker's host sockets. An app that only needs those first (an editor's file tree, a Node extension host, a dev server under `hostExec`) waits for the guest for nothing.

This page splits the boot in two stages, lets an app take the pod after the first, and says what each API does before the second is done.

## 1. Stages

| Stage | What | Ends with (`timeline` mark) |
|---|---|---|
| devices | the FS Worker opens (or restores) its volumes: data disk, workspace, host shares; the net Worker starts its stack without a NIC; the page's workspace `PodFs` is opened on the FS Worker's port; the host-exec controller starts (its Worker pool boots, npm's tree and node's lib are fetched) | `host ready` |
| engine | the engine is prepared (meanwhile, as now) and started; devices attach to it (the net Worker gets its rings, the FS Worker's volumes their virtqueues); the guest boots cold or resumes a snapshot; the agent says hello; the pod CA is installed, the shares are mounted, the agent's host-mode channels are handed to the controller | `agent hello` (as now), then `guest ready` |

Both start at once: the engine is still prepared while the FS Worker opens, and nothing in the engine stage waits for more of the devices stage than it waits for now (the FS Worker's attachment). The devices stage costs nothing the boot did not already do, except the net Worker's stack being made before the engine's channels exist rather than at its attach.

What the split saves is the engine stage after the FS Worker is open: the engine's download and compile when not cached, the resume or cold boot of the guest, the agent's hello, the CA install and the mounts. Host-only work starts that much earlier; `boot-timing` reports both marks, so each browser's gain is measured there.

**Devices belong to the pod, not to the engine.** Today the engine's exit detaches every device Worker (`PodHost`'s `detachAll`). With staged boot the engine's end detaches only its rings: the FS Worker and the net Worker keep serving the page and the host processes until `pod.dispose()`. A guest that crashes (or never boots) leaves a pod whose host side still works (section 5).

## 2. API

```ts
const pod = await Pod.boot({ ...options, waitFor: "host" });
// pod.fs on /workspace, host processes (pod.spawn("node", ...)), pod.net to host listeners: now
await pod.ready.guest; // the guest is up: everything else
```

- **`BootOptions.waitFor`**: `"guest"` (default: `Pod.boot` resolves once both stages are done, as in 0.3) or `"host"` (it resolves at `host ready`; the engine stage goes on). Rejections of `Pod.boot` are the devices stage's only with `"host"`; the engine stage's go to `pod.ready.guest`.
- **`pod.ready`**: `{ host: Promise<void>; guest: Promise<void> }`, both resolved already after a `"guest"` boot. `ready.guest` rejects with the engine stage's error (the `WebPodError` a `"guest"` boot would have rejected with, its last step included). The SDK attaches a handler of its own, so an app that never awaits it gets no unhandled rejection.
- **`pod.guestState`**: `"booting" | "ready" | "failed"` (`"none"` for a host-only pod), synchronously.
- A backend that has no stages (`options.backend`, an agent backend) resolves both at once: `waitFor` makes no difference there.
- **Execution origin**: the frame boots with the same `waitFor`, its boot reply comes at `host ready`, and a `guest` event (ready, or failed with the error) brings what the reply could not have yet (`agent`, `bootedFrom`, the timeline, `console` and `snapshots`). `EXEC_PROTOCOL` goes up by one (app and frame are the same SDK version).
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

**Waiting rather than failing**: a call that needs the guest gets the result it would have got after a `"guest"` boot, only later; an app that would rather not wait reads `pod.guestState`, or races `pod.ready.guest` against a timeout of its own. A waiting call keeps no timeout of its own: the engine stage has its timeouts (`engineTimeoutMs`, `bootTimeoutMs`, `downloadStallMs`), and when it fails every waiting call rejects with its error.

## 4. The workspace before the guest

- `pod.fs` is the same router as now (`createAgentBackend`'s `mounts`): the workspace mount is the FS Worker's `PodFs` from the start; the rest of the tree is a deferred `AgentFs` whose calls wait for the agent.
- **Replays.** Page changes are replayed in the guest so that its inotify watchers see them (`workspace-fs.md` §3). Before the agent is connected:
  - after a cold boot or a boot snapshot's resume nothing in the guest can watch yet (the shares are mounted after the hello): the batches are acknowledged as replayed at once (the FS Worker's `replayed`), so the first guest spawn's `settle()` does not wait out the 2 s the FS Worker gives a replay without progress;
  - after a memory snapshot's resume with its 9P session (`workspaceSession`), the guest's watchers are those of the snapshot: the batches wait in the workspace's queue (merged by path, as when the guest is slow to replay) and go out after the hello.
- Host processes write the workspace through their own 9P sessions, as now; the guest sees their changes through 9P (`cache=none`), its watchers through the FS Worker's events once it mounts the share.

## 5. Host processes before the guest

The controller starts in the devices stage with what it needs from there (`hostSessions`, `hostNet`); what comes from the agent is handed to it at `agent hello` (`attachGuest`): `hostListen`, `hostMode` (the node shim), `killPid`, the agent's `pid-max`.

- **Host shares in `pod.fs`.** When the FS Worker serves page ports for the host shares (`openSharePort`), the devices stage mounts them in `pod.fs` too (`$HOME`, `/tmp`), and they stay so after the guest is up; otherwise those paths wait for the guest.
- **Fallback tables.** The image's `/etc/webpod/host-exec.json` and the learned `$HOME/.cache/webpod/host-exec-fallback.json` are read through `pod.fs`, which serves them from the guest: before it, host processes route their node children with no table, and the tables are read at `agent hello`. A child the image's table sends to the guest starts on the host then, and falls back by itself if it does what host mode cannot (a rerun when nothing visible happened yet, else exit code 70), as an unknown package does. Follow-up: the image's table published next to the image (its `build.json`), so that the devices stage has it.
- **The pod CA.** Host processes' root files (`/etc/webpod/pod-ca.pem`, the system bundle, the hash directory) and variables are read from the guest once the agent installed them. Before that the controller takes the CA certificate from the net Worker (`caCertificate()`, available once its stack is started) and gives host processes `/etc/webpod/pod-ca.pem` alone, with `SSL_CERT_FILE` pointing to it: every TLS connection of theirs that leaves through the net Worker's interception is signed by it. Processes started after the guest's install get its files as now.
- **Ports.** A host process's listen holds the port on the net Worker at once (the page and other host processes reach it); its hold in the guest (the agent's HostListen, for the guest's own `curl localhost:<port>`) is made at `agent hello` for every listen still open. After a cold boot or a boot snapshot nothing in the guest can hold the port first; after a memory snapshot's resume a guest server of the snapshot may: then the guest hold fails, the host listen stays, and the controller warns.
- **pids**: host pids start at 32768 (`HOST_PID_BASE`), above the guest kernel's `pid_max`. An agent that names a larger `pid-max` in its hello moves the base for later processes and warns that earlier ones are below it.
- **`kill`** of a pid below the base before the guest: `ESRCH` (no such process).

## 6. Tabs (`shareTabs`)

- The tab that holds the workspace: as above.
- Another tab: its FS Worker forwards to the holder, so `pod.fs` on the workspace works in its devices stage too (the most an editor's second tab needs first). Host processes are unavailable there until it takes the workspace over, as now; a takeover during its devices stage starts them as now.

## 7. Snapshots and fallbacks

- A boot snapshot is imported, and a memory snapshot restored, by the FS Worker in the engine stage, on the data disk; the workspace and the host shares are other volumes, served meanwhile.
- **A failed resume boots cold.** Today that stops the FS Worker and opens a new one (`openFs` again). With staged boot the FS Worker serves the page and host processes already, so it is kept: the engine's volumes are detached from it and attached to the new engine. The data disk is what the failed attempt left, as the new Worker gets now (a boot snapshot's import is finished first; a memory snapshot's FS Worker was opened with `restore`, which a new one would be too). This needs the FS Worker to detach a volume from one engine and attach it to another without being stopped (it stops once no volume is attached, today); if that turns out not to hold for a volume, the fallback replaces the Worker as now, its host processes are ended (`exit` rejects with `EIO`) and workspace calls in flight fail with `EIO`.
- `waitFor: "guest"` boots behave as now.

## 8. Errors

- The devices stage fails (the FS Worker cannot open its volumes, the net Worker does not start): `Pod.boot` rejects, whatever `waitFor`.
- The engine stage fails (download, engine, the agent's hello, the mounts), or the engine exits later: `pod.ready.guest` rejects (`pod.guestState` `"failed"`), every waiting and later call that needs the guest rejects with the same code and message, and the host side goes on: host processes keep running, `pod.fs` on the workspace keeps working. The app decides whether to `dispose()`. With `waitFor: "guest"` the boot rejects as now and the pod is disposed.
- `pod.dispose()` during the engine stage stops it; waiting calls reject with `DISPOSED`.
- The follow-up for the image's fallback table (section 5) is outside this change: it needs the image build to publish it.

## 9. Host-only pods

A host-only pod (no engine) is the devices stage alone: the calls that need the guest reject at once with `UNSUPPORTED` instead of waiting (`pod.guestState` is `"none"`, `pod.ready.guest` rejects with `UNSUPPORTED`). The split (devices stage, deferred agent, `attachGuest`, the net Worker's start without a NIC) is shared code.

## 10. Implementation

- `packages/net-worker/src/worker.js`: a `start` message (`network`, `caKey`): makes the stack and runs the pump without rings; `attach` gives a started stack its rings (and starts it first if it was not). `detach` of the engine's side stops the frames only.
- `packages/sdk/src/host/devices.ts`: `netWorker(...).start()`; the engine's detach separated from the Worker's stop (`release()` at dispose) for both Workers.
- `packages/sdk/src/host/backend.ts`: `createEngineBackend` split into the devices stage (`openDevices`) and the engine stage (`bootGuest`), with an `EngineBackend` whose agent-backed members are deferred on `guest` (a `Promise<AgentBackend>`); the cold-boot fallbacks keep the FS Worker.
- `packages/sdk/src/host/controller.ts` (`PodHost`): its exit detaches the engine's rings, not the device Workers.
- `packages/sdk/src/host-exec/controller.ts`: `create` without the agent's members, `attachGuest` at the hello (tables, CA, listens' guest holds, the shim, `pid-max`).
- `packages/sdk/src/fs/workspace.ts`: replay batches acknowledged at once, or held, until the agent is connected.
- `packages/sdk/src/pod.ts`, `types.ts`: `waitFor`, `pod.ready`, `pod.guestState`; `exec/client.ts`, `exec/frame.ts`: the `guest` event; `vite-plugin`, `react`: pass-through.
- Tests: the SDK's unit tests with a test engine whose hello is held back (`waitFor: "host"`: a host `node -e`, workspace reads and writes, a guest spawn that waits and then runs, a failed engine stage and what rejects), the execution origin's (`exec.test.js`), and an e2e run of `boot-timing` with `waitFor: "host"`: `host ready` against `guest ready` in each browser, and the first host process's output.
- Docs: `guide.md` ("Booting a Pod"), `host-exec.md` ("Turning it on"), both with their `zh-CN` pages.
