# Sharing a pod: `pod.share()` and `Pod.attach()`

A page that booted a pod shares it with another page, which then drives the same running pod: its host processes, guest, workspace and ports, not a second boot of it. WebDSH's editor (WebCode's `/embed/` in an iframe, or WebCode in a window WebDSH opens) runs on the pod WebDSH booted.

```ts
const share = pod.share({ allow: { fs: true, spawn: true, net: true } }); // a PodShare
iframe.contentWindow.postMessage({ type: "pod" }, "https://code.example", [share.port]);
// in that page:
const pod = await Pod.attach(port); // a Pod: fs, spawn, exec, net, hostExec, on(...)
```

## 1. The channel

A share is one more control channel of the kind an execution origin's frame already serves its app (`exec/frame.ts`, `exec/client.ts`): one `MessagePort`, the request and reply layer of `exec/wire.ts` (`Rpc`), and the ops of one pod (`exec/pod-ops.ts`: `fs.*`, `spawn` and `proc.*`, `net.*`, `hostExec.*`, `console.open`, `snapshots.*`, `attachGuest`, `timeline`), each with the pod's key first (`"shared"` on a share). `Pod.attach` builds the same remote backend an execution origin's pod has (`RemoteBackend`, `attached: true`) over it. Nothing new carries data: a process's stdio, a file's stream, a preview's or `pod.fetch`'s connection each go over a port of their own, transferred, as in execution-origin mode.

Handshake: the attaching page posts `{ type: "webpod-share-attach", version }` on the port; the share answers `ready` (the protocol's version, the SDK's features, the allow, and what a boot reply says of the pod: config, storage, its devices, hostExec's state, guestState, the host stage) or `refused` (another protocol version, a revoked share, a disposed pod). Then the channel is the pod's ops and its events (`fallback`, `needsguest`, `hostExecState`, `agentRestart`, `guest`, `host`, `exited`, `netListen`), with `revoked` from the share and `visibility` both ways.

## 2. What is shared (`allow`)

- Checked where the pod runs (`exec/share.ts`): the channel serves every op, but an op of a capability the share does not give throws `EACCES` there, and the ports it was given (a stream's, a connection's) are told so and closed. Nothing is filtered in the attaching page.
- Nothing by default; the app lists what it gives: `fs` (`true`, or `"read"`: readFile, createReadStream, readdir, stat, lstat, readlink, watch), `spawn` (spawn and exec, host processes, terminals, IPC), `net` (fetch, connect, expose, webSocket, the pod CA), `console`, `hostExec` (enabled, addTree), `attachGuest`, `snapshots`. Always seen: the pod's config and state, hostExec's status and events, its listening ports.
- Never shared: dispose, deleting storage, the storage ops, boot options, the app's callbacks (onLog, onConsole, getToken). An attached pod's `dispose()` detaches; `deleteStorage` is `EINVAL`; it cannot share the pod again (`UNSUPPORTED`).
- Processes are the share's: `proc.*` take the share's own ids, so the attached page reaches only the processes it started.
- The port is the capability. A `MessagePort` carries no origin: post it with the `targetOrigin` of the page you mean, to the window you mean.
- Not in this version: per-path file system permissions.

## 3. Lifetime

- One share, one attaching page. More pages: one share each, each with its own allow, processes and lifetime. The pod's events go to every share.
- The attaching page goes (`dispose()`, its `pagehide`, its iframe removed): it says `detach`. A page that goes without (a crash): Chromium's `close` event of its port, else its pings. Each end pings the other every 2 s; 20 s of time when both ends are visible without an answer ends the share. A hidden page is throttled or frozen, and a long task holds the answers: that time does not count, and each end tells the other when it is hidden. (A document being unloaded is hidden first: its `pagehide` detaches.)
- Then its processes end as `onDetach` says: `"hangup"` (default, SIGHUP, as a terminal closing), `"kill"` (SIGKILL), `"keep"`. Its file watchers and its watch of the listening ports end.
- The sharing page ends a share with `revoke()`; all of a pod's shares end when it is disposed or released (the back/forward cache). The attached pod's calls then fail with `DISPOSED` (`ENGINE_UNAVAILABLE` when the sharing page stopped answering), and its exit says why.
- A pod in an execution origin is shared by that frame, an iframe of the sharing page: a share lasts as long as the sharing page.

## 4. Execution origin

`pod.share()` of a pod in an execution origin makes the channel in the app's page and transfers one end to the frame (op `share`, with an id of the app's); the frame serves the share with the same code as a local one, and tells the app of its state (`shareState` events by that id; `share.revoke`). The attached page then talks to the frame directly, not through the sharing page. A frame before 0.8.0 has no `share` feature: `UNSUPPORTED`. A pod in this page is served by this page.

An attached page boots nothing and holds none of the pod's storage or locks: it needs no cross-origin isolation, nor an execution origin of its own. `pod.net.expose()` there makes its preview relay in that page, its connections over `net.open` to the pod's net Worker, as in execution-origin mode.

## 5. The back/forward cache

- The attached page going in (`pagehide` with `persisted`): it detaches (a frozen page answers no ping), so its processes end as `onDetach` says; coming back, its pod is disposed and emits `released` (the page reloads unless a listener prevents it: then attach again).
- The sharing page going in: its pods let go (`bfcache.ts`), their shares with them (revoked).
- An iframe and its page go in and out of the cache together.

## 6. Tabs (`shareTabs`)

`shareTabs` shares a pod's workspace: each tab of the pod boots a pod of its own (its guest, its host processes) on one `/workspace`, served by the tab that holds it. A share shares one running pod: the attached page boots nothing, takes no part in the workspace's lock and never takes it over; it sees what the sharing pod sees (a pod of a tab that does not hold the workspace forwards it to the holder). They go together: two tabs of WebDSH on one workspace, each sharing its own pod with its editor.

## 7. Moving the port

`MessagePort`s cross with `window.postMessage` (an iframe, a window this page opened or that opened it) and over other message channels; not over a `BroadcastChannel`. A window the page opens has to be loaded before the port is posted to it (a port posted to a window that then navigates is lost): it says hello first. The guide has the example ("Sharing a pod"). For `window.opener`, neither page may have `Cross-Origin-Opener-Policy: same-origin` unless they are of one origin: the attaching window needs no isolation to attach; in Chromium, Document-Isolation-Policy isolates a page and keeps its opener.

## 8. Code

- `packages/sdk/src/exec/pod-ops.ts`: the ops of one pod over a channel (the frame's for its app, a share's).
- `packages/sdk/src/exec/share.ts`: `servePodShare` (handshake, allow, processes, pings, events, revoke), `shareOptions`, `podShare`, `watchPeer`.
- `packages/sdk/src/exec/client.ts`: `attachRemote` (Pod.attach's backend), `shareRemote` (a frame's pod's share).
- `packages/sdk/src/pod.ts`: `pod.share()`, `Pod.attach()`, `pod.attached`.
- Tests: `packages/sdk/test/share.test.js` (memory backend), `packages/e2e/tests/pod-share.spec.ts` (an iframe, a window, a removed iframe, a revoke, the back/forward cache; in the page and in an execution origin).
