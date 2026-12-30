# webpod User Guide

[English](guide.md) | [简体中文](guide.zh-CN.md)

This guide covers how to embed and use **webpod** in web applications—from booting your first Linux container in a Vite app to managing files, networking, previews, fast Node.js host execution, and WebAssembly CLI tools.

---

## 1. Prerequisites & Browser Requirements

### Cross-Origin Isolation

`webpod` uses `SharedArrayBuffer` and WebAssembly threads for lock-free Worker communication and CPU emulation. Your application origin must be cross-origin isolated with the following HTTP response headers:

```http
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

If you use `@webpodjs/vite-plugin`, these headers are added automatically during `vite dev` and `vite preview`. For production deployments (CDNs, reverse proxies, static hosting), see [docs/deploy.md](deploy.md). Without isolation `Pod.boot` rejects with code `NOT_ISOLATED`, saying what would isolate the page; an app embedded in another site's page that is not isolated can open itself in a window of its own with `openIsolated()` (Firefox and Safari: [docs/deploy.md](deploy.md), "Without cross-origin isolation").

### Supported Browsers

- **Chromium** (Chrome / Edge): Full support (OPFS sync access handles, JSPI, host execution; workspace packs enabled by default from 0.5).
- **Firefox**: Full support (OPFS; JSPI from Firefox 153; workspace packs enabled by default).
- **Safari / WebKit (macOS & iOS)**: Supported, with workspace packs enabled by default on Safari and iOS. The guest's emulation runs noticeably slower on WebKit; use host execution (`node-fast` with `hostExec`) for Node.js workloads. WebKit's storage quotas behave differently: see [docs/deploy.md](deploy.md), "Storage".

Pods keep their disks and caches in the origin's OPFS (IndexedDB where OPFS does not work).

---

## 2. Installing Packages & Assets

A `webpod` deployment consists of three parts that must share the **same release version**:

1. **npm packages**: `@webpodjs/sdk`, `@webpodjs/fs-worker`, `@webpodjs/net-worker`, and optionally `@webpodjs/vite-plugin`, `@webpodjs/react`, `@webpodjs/host-exec`.
2. **Emulation engine**: `webpod-engine-qemu-wasm-<version>.tar.zst` (GPL-2.0, distributed separately).
3. **Container images**: Built-in images (`base`, `node`, `node-fast`, `python`, released by [webpod-images](https://github.com/webpodjs/webpod-images) with the same version) or custom images created with `webpod-build`.

> **Tip**: Keep the engine and images on the same release version. A released image includes a boot snapshot bound to that release's engine build, so a pod's boots resume in a few seconds instead of a ~20 s cold Linux boot; with another engine build it boots cold.
>
> On phones and tablets the pod takes the image's boot snapshot of less guest RAM when the image has one (webpod-images' `node-fast` and `node`: `boot-384m/`, 384 MiB instead of 1 GiB; the guest's memory is most of a pod's, and a page there has little): the SDK chooses among `bootSnapshot`'s URLs, the one of `memory` when the app gives it.
>
> Every boot resumes it (from 0.5 the snapshot is taken before the pod's data disk is mounted): the first on the snapshot's data disk, later ones on the pod's own, as it was left, once the snapshot is in the pod's storage. A pod that does not have it there yet (its first boot after an update of the image) boots cold from the image it has cached, and fetches the snapshot in the background for its next boot. The data disk must have the snapshot's size (2 GiB, `bootPod`'s default); with another size the pod boots cold. The snapshots of 0.4's images and earlier were taken with the data disk mounted: only a pod's first boot resumes them. With `bootSnapshotResume: "always"` (`bootPod`'s, or `engine.bootSnapshotResume`) every boot resumes on the snapshot's data disk again: **what the guest changed in its root file system outside the shares (`/workspace`, `$HOME`, `/tmp`) is discarded at each boot** (`apk add`, `npm i -g`, files elsewhere). It needs a workspace without `localPaths` (as host processes have it); with some, a 0.5 snapshot resumes on the pod's data disk as it is, an older one boots cold.

Where to download them: [docs/quickstart.md](quickstart.md) and [docs/deploy.md](deploy.md), "Release assets".

---

## 3. Booting a Pod

### With `@webpodjs/vite-plugin`

```js
// vite.config.js
import { defineConfig } from "vite";
import webpod from "@webpodjs/vite-plugin";

export default defineConfig({
  plugins: [
    webpod({
      engine: "/path/to/engine-dist",
      images: {
        "node-fast": "/path/to/images/node-fast",
      },
      hostExec: true,
    }),
  ],
});
```

```js
import { bootPod, preview } from "virtual:webpod";

const pod = await bootPod({
  image: "node-fast",
  id: "my-workspace", // the pod's persistent storage: the same id after a reload is the same pod
  hostExec: { node: true },
});
```

`bootPod` wires the engine, the FS and net Workers, the image and (with `hostExec`) the execution origin for you.

### With `@webpodjs/sdk` Directly

A built-in image by name (`base`, `node`, `node-fast`, `python`) needs nothing served by the app (0.8.2 on): the pod runs in the SDK's execution origin (`Pod.defaultExecutionOrigin`, webpodexec.top), which has the engine, the Workers and the images of the SDK's version, and boots the image there with its boot snapshot, as `bootPod` does:

```ts
import { Pod } from "@webpodjs/sdk";

const pod = await Pod.boot({ image: "node-fast", persist: "my-workspace" });
await pod.exec("git", ["--version"]);
```

Options the app gives win over the image's (`memory`, `engine.bootSnapshot`, `engine.fs`'s `init` fields, `tools`, ...), and `executionOrigin` names an execution origin of your own ([deploy.md](deploy.md), "Execution origin").

To run the pod in the app's page, serve the engine, the Workers and the image yourself and pass them to `Pod.boot`:

```ts
import { Pod, fsWorker, netWorker } from "@webpodjs/sdk";

const pod = await Pod.boot({
  persist: "my-workspace",
  memory: "1GiB",
  engine: {
    manifestUrl: "/webpod/engine/engine-manifest.json",
    fs: () =>
      fsWorker("/webpod/fs-worker/worker.js", {
        podId: "my-workspace",
        imageUrl: "/webpod/images/node/root.erofs",
        manifestUrl: "/webpod/images/node/root.erofs.wpim",
        workspace: {},
      }),
    net: netWorker("/webpod/net-worker/worker.js"),
  },
});
```

The engine options (boot snapshots, logs, timeouts), host execution and execution origins are described in [packages/sdk/README.md](../packages/sdk/README.md) and [docs/deploy.md](deploy.md).

### Before the guest is up (`waitFor: "host"`)

`Pod.boot` resolves once the guest is up. With `waitFor: "host"` it resolves as soon as the pod's own side is ready (the FS Worker with the workspace, the net Worker, host processes), while the engine boots on, so an editor can show the file tree and start host processes (`node`, `npm`, a Node extension host) before Linux has booted:

```js
const pod = await bootPod({ image: "node-fast", hostExec: { node: true }, waitFor: "host" });
pod.guestState; // "booting"
await pod.fs.readdir("/workspace"); // now: the FS Worker's
const server = pod.spawn("node", ["server.js"], { cwd: "/workspace/app" }); // now: a host process
const git = pod.exec("git", ["status"]); // waits for the guest, then runs there
await pod.ready.guest; // the guest is up: pod.guestState is "ready"
```

Until the guest is up, what needs it waits for it: `pod.fs` outside the workspace, processes that run in the guest (any command but node, npm and npx, and a wpm tool's, which the image's listing of its `PATH` routes to the host: [host-exec.md](host-exec.md), "Before the guest is up"; a `pty`), snapshots. A connection to a port only the guest could serve is refused (`ECONNREFUSED`). If the guest does not come up, `pod.ready.guest` rejects with the error `Pod.boot` would have rejected with, `pod.guestState` is `"failed"`, every call that needs the guest rejects with the same error, and the workspace and host processes go on until `pod.dispose()`. A waiting call has no timeout of its own: race `pod.ready.guest` against one if you need it. Details: [design/staged-boot.md](design/staged-boot.md).

**The workspace first** (`waitFor: "workspace"`): `Pod.boot` resolves once the FS Worker serves the workspace (and `$HOME` and `/tmp`, when it serves them), before the net Worker and host processes. On a slow network the editor's file tree then shows up sooner, because the net Worker's download no longer shares the link with the FS Worker's: about 1.4 s sooner at 10 Mbit/s and 6 s sooner at 2 Mbit/s, while host processes come about as late as with `"host"`. `pod.fs` on the workspace works at once, `watch` included. Processes, `pod.net` and `pod.tools` wait for `pod.ready.host`, and `pod.hostExec.status.node` is `"starting"` until then. A process spawned meanwhile starts once the host stage is done; its `runner` is `undefined` until then.

```js
const pod = await bootPod({ image: "node-fast", hostExec: { node: true }, waitFor: "workspace" });
await pod.fs.readdir("/workspace"); // now
pod.hostExec.status.node; // "starting"
await pod.ready.host; // host processes, pod.net: as after waitFor "host"
```

If the host stage fails (the net Worker does not start), `pod.ready.host` rejects with its error. So do the processes and connections waiting for it, and `pod.ready.guest`. The workspace goes on, so an app can say "terminal unavailable" and keep its editor. An execution origin from before 0.5 cannot boot this way: `Pod.boot` rejects at once with `UNSUPPORTED` (its message starts `UNSUPPORTED: waitFor "workspace":`), and `waitFor: "host"` boots there.

### Sharing a Pod with Another Page (`pod.share`)

A page can let another page drive the pod it booted: the same processes, guest, workspace and ports, not a second pod. An editor in an iframe of the page, or in a window the page opens, then works on the page's pod. `pod.share({ allow })` returns a share whose `port` you hand to that page with `window.postMessage`; there `Pod.attach(port)` gives a `Pod` like any other. The attaching page boots nothing, holds none of the pod's storage and needs no cross-origin isolation.

`allow` lists what the other page may do; nothing else is shared, and anything else fails with `EACCES`. This is checked where the pod runs:

| `allow` | |
|---|---|
| `fs` | `true`: `pod.fs`; `"read"`: only its reads and `watch` |
| `spawn` | `pod.spawn` and `pod.exec` (host processes, terminals, `ipc`); `kill` and `resize` only of the processes that page started |
| `net` | `pod.fetch`, `pod.net.connect`, `expose`, `webSocket` |
| `console`, `hostExec`, `attachGuest`, `snapshots` | the guest's console; `hostExec.enabled` and `addTree`; `attachGuest()`; snapshots |

The pod's config and state, `hostExec.status` and its events, and its listening ports are always seen. Disposing the pod and deleting its storage are never shared: an attached pod's `dispose()` detaches. The port is the capability. Post it to the window you mean, with that page's origin as `targetOrigin`.

One share is for one page; share again for each other page. When that page goes away (it disposes its pod, closes, navigates, crashes, or goes into the back/forward cache), the processes it started get `SIGHUP`, as when a terminal closes (`onDetach: "kill"` sends `SIGKILL`, `"keep"` leaves them running). `share.revoke()` ends a share, and disposing the pod ends all of its shares. The attached pod's calls then fail with `DISPOSED`.

An iframe of this page:

```ts
const share = pod.share({ allow: { fs: true, spawn: true, net: true } });
share.on("detach", () => console.log("the editor went"));
iframe.contentWindow!.postMessage({ type: "webpod-pod" }, "https://code.example.com", [share.port]);

// in the iframe (https://code.example.com):
addEventListener("message", async (e) => {
  if (e.source !== parent || e.origin !== "https://app.example.com" || e.data?.type !== "webpod-pod") return;
  const pod = await Pod.attach(e.ports[0]);
  await pod.exec("npm", ["test"], { cwd: "/workspace/app" });
});
```

A window this page opens (WebDSH's "Open in WebCode"): a port posted to a window before it has loaded is lost, so the window says hello first, then gets the port:

```ts
// the page that shares (https://app.example.com)
const editor = "https://code.example.com";
const win = window.open(`${editor}/?attach=1`, "_blank");
addEventListener("message", function onHello(e) {
  if (e.source !== win || e.origin !== editor || e.data?.type !== "webpod-hello") return;
  removeEventListener("message", onHello);
  const share = pod.share({ allow: { fs: true, spawn: true, net: true } });
  win!.postMessage({ type: "webpod-pod" }, editor, [share.port]);
});

// the window it opened (https://code.example.com/?attach=1)
const app = "https://app.example.com";
addEventListener("message", async function onPod(e) {
  if (e.source !== window.opener || e.origin !== app || e.data?.type !== "webpod-pod") return;
  removeEventListener("message", onPod);
  const pod = await Pod.attach(e.ports[0]);
  // ...
});
window.opener?.postMessage({ type: "webpod-hello" }, app);
```

`window.opener` takes `Cross-Origin-Opener-Policy` into account. If the two pages are of different origins, neither may send `same-origin`, or the opened window gets `opener === null`. The page that shares can send `same-origin-allow-popups` or none. The window it opens does not need cross-origin isolation to attach, so it can go without `same-origin`. Chromium can isolate either page with `Document-Isolation-Policy` instead, which keeps the opener. A share's port cannot go over a `BroadcastChannel`.

A pod in an execution origin is shared by its frame, and the attached page then talks to that frame directly. A share lasts as long as the page that shares, because that frame is an iframe of it. Execution origins before 0.8.0 cannot share (`UNSUPPORTED`). Details, including the back/forward cache and `shareTabs`: [design/pod-share.md](design/pod-share.md).

Always call `await pod.dispose()` when tearing down a pod so pending OPFS/workspace writes are flushed cleanly.

Soon after a pod's first boot from its image's boot snapshot, a dispose can take up to about 20 s. It stores the snapshot's RAM so that the pod's next boot resumes instead of booting cold. The pod also stores it by itself once it is quiet, 10–20 s after the boot, and a dispose after that is quick. If you don't want to wait, leave the dispose to finish in the background (`void pod.dispose()`). A boot of the same pod meanwhile, in the page or another tab, doesn't wait for the store: the dispose stops storing within a second and lets go of the pod, and that boot may be cold. `pod.dispose({ deleteStorage: true })` doesn't store it.

---

## 4. Running Processes & Terminals

### One-shot Commands (`pod.exec`)

```ts
const res = await pod.exec("node", ["-e", "console.log(process.version)"], {
  cwd: "/workspace",
  env: { NODE_ENV: "development" },
});

console.log(res.code, res.stdout, res.stderr);
```

`pod.exec` buffers up to `maxBuffer` (default 16 MiB) per stream; past it the process is killed and `exec` rejects with `ENOBUFS`. Pass `{ truncate: "tail" }` if you only want the trailing output of verbose commands.

### Streaming Processes & PTY (`pod.spawn`)

```ts
const proc = pod.spawn("sh", ["-l"], {
  cwd: "/workspace",
  pty: { cols: 80, rows: 24 },
});

// Pipe stdout to xterm.js or read chunks
const reader = proc.stdout.getReader();
const writer = proc.stdin.getWriter();

// Resize terminal or send signals
await proc.resize({ cols: 100, rows: 30 });
await proc.kill("SIGINT");

const { code, signal } = await proc.exit;
```

A stream nothing reads keeps only its last `outputBuffer` bytes (1 MiB by default); read the output while the process runs, or use `pod.exec`.

---

## 5. Filesystem, Persistence & Snapshots

A pod provides three storage layers:

| Mount | Backing Store | Behavior |
|---|---|---|
| `/` (root image) | Read-only EROFS image, with the data disk as its overlay's upper layer | The image is fetched lazily in chunks (HTTP Range) and cached in OPFS; writes anywhere in `/` go to the data disk |
| `/data` (data disk) | ext4 block disk in OPFS chunks | Persistent across reloads; one per pod `id` |
| `/workspace` | Shared 9P volume (OPFS) | Directly readable/writable from both the page (`pod.fs`) and guest/host processes, with live change notifications and multi-tab sharing |

### File Operations

```ts
await pod.fs.mkdir("/workspace/src", { recursive: true });
await pod.fs.writeFile("/workspace/src/index.js", "console.log('hi');\n");
const content = await pod.fs.readFile("/workspace/src/index.js", "utf8");
const entries = await pod.fs.readdir("/workspace/src");
```

For bulk writes (e.g., importing a template), pass `{ durable: false }` and call `await pod.fs.sync()` once at the end, or use the SDK's `importTar` / `exportTar`:

```ts
import { exportTar, importTar } from "@webpodjs/sdk";

const tar = await new Response(exportTar(pod.fs, "/workspace")).blob();
await importTar(other.fs, tar, "/workspace");
```

To follow changes (an editor's file tree, a build), `pod.fs.watch` calls a listener with batches of changes. `/workspace` and the host shares (`/root`, `/tmp`) deliver one batch every 30 ms or so at most, whoever made the changes (the page, guest or host processes, other tabs). `exclude` leaves out paths you don't need, such as dependency trees. Its globs are relative to the watched path, as in VS Code's `files.watcherExclude`:

```ts
const watcher = await pod.fs.watch("/workspace", (events) => {
  for (const { type, path } of events) console.log(type, path); // "create" | "modify" | "delete" | "overflow"
}, { recursive: true, exclude: ["**/node_modules/*/**", "**/.git/objects/**"] });
await watcher.close();
```

### Snapshots

```ts
// Snapshot the data disk and /workspace
await pod.snapshot("after-install");
await pod.snapshots.list(); // also delete(name), export(name), import(file, name?)

// Restore: boot the pod again with it
const restored = await bootPod({ image: "node-fast", id: "my-workspace", fs: { restore: "after-install" } });
```

A snapshot is bound to the image it was taken on: a restore on another image is refused.

### Listing and Deleting Pods

A pod's storage stays in the browser until it is deleted. `Pod.listStorage` lists the pods that have storage (their ids, whether a tab has them now, and, with `sizes: true`, about how many bytes they hold). `Pod.deleteStorage` deletes one pod's storage: its data disk, workspace, home directory, snapshots and pod CA. The next boot with that id starts empty. It refuses (`EBUSY`) while the pod is in use, in this page or another tab, unless you pass `wait: true`. Dispose the pod first. For a pod that ran in an execution origin (`hostExec`), pass the same `executionOrigin` it was booted with:

```ts
import { Pod } from "@webpodjs/sdk";

const pods = await Pod.listStorage({ sizes: true }); // [{ id: "my-workspace", inUse: false, bytes: 52428800 }, ...]
await pod.dispose();
await Pod.deleteStorage("my-workspace"); // { removed: ["webpod-pods/my-workspace", "webpod-ws/my-workspace", ...] }
```

`pod.dispose({ deleteStorage: true })` does both in one call: it disposes the pod, then deletes its storage where it ran.

What the origin's pods share is not any pod's, and `Pod.deleteStorage` leaves it: the image and snapshot caches, and wpm's tool packages, kept once for every pod ([tools.md](tools.md), "Files and PATH"). `Pod.listSharedStorage` lists the tool packages (`{ name, version, integrity, bytes, lastUsed, inUse }`), and with `sizes: true` the caches' bytes; `Pod.deleteSharedStorage` deletes tool packages (`tools: true`, or their integrities), but those a tab uses now. A pod whose package went downloads it again the next time it runs one of its commands. Both take `executionOrigin` as above:

```ts
const shared = await Pod.listSharedStorage({ sizes: true }); // { tools: [{ name: "@webpodjs/tool-cpython", bytes: 22300000, inUse: false, ... }], imageChunks, snapshotChunks }
await Pod.deleteSharedStorage({ tools: true }); // { removed: ["sha512-..."], inUse: [] }
```

### Storage the Browser Cleared

A browser may clear a pod's storage without the app asking. Safari's tracking prevention deletes a cross-site execution origin's storage, every pod in it, at most once an hour (see [docs/deploy.md](deploy.md), "Storage in an execution origin"), and a user may clear a site's data. The pod then boots empty, as a new one. In Safari and on iOS, a pod booted in an execution origin of another site than the app's (the default, `webpodexec.top`, is one) warns of it once per page; one on a subdomain of the app's (`Pod.allowSameSiteExecutionOrigin`) is kept. To tell that apart from a first boot, the app's page notes in its own localStorage where each pod it boots has storage: the execution origin, or the page's own origin.

A later boot that finds every store of the pod new sets `pod.backend.storage.lost` to `{ since, seen }`: when that storage was first seen, and when a boot last found it (ms since the epoch). It also logs a warning through `engine.onLog`, or `console.warn` without one. Tell the user, rather than showing an empty project:

```ts
import type { FsEphemeral } from "@webpodjs/sdk";

const lost = (pod.backend as { storage?: FsEphemeral | null }).storage?.lost;
if (lost) showNotice(`The browser cleared this project's files (last opened ${new Date(lost.seen).toLocaleString()}).`);
```

- `pod.backend.storage.fresh` is true at every boot that finds the pod's stores all new, its first boot included. Only the boot that finds the storage gone reports `lost`; the boots after it are normal ones.
- The note is kept under the pod's `persist` name, or else its id. `Pod.deleteStorage` and `pod.dispose({ deleteStorage: true })` remove it, so the next boot is a first one. For a pod whose `persist` name is not its id, pass that name to `Pod.deleteStorage` as `caKey`.
- An ephemeral pod is never noted.
- Clearing the app's own site data clears the notes with it, so a pod that runs in the page is not reported then.

### Pages in the Back/Forward Cache

A browser may keep a page the user left in its back/forward cache, frozen, to show it again at once on Back. iOS Safari freezes the page's Workers with it, together with the pod storage they hold open (its Web Locks and OPFS handles), and another page of the same pod could not boot (`pod "..." is already open in another tab or worker`) until Safari was ended. So when the page goes into that cache (`pagehide` with `persisted`), the pod lets go:

- its host processes end;
- its FS Worker closes the pod's storage and is terminated;
- the pod refuses further calls (`DISPOSED`).

This also happens in an execution origin's frame, which gets its own `pagehide`. When the page comes back (`pageshow` with `persisted`), the pod is disposed and emits `released`. Then the page reloads, which boots the pod again, unless a listener calls `preventDefault()`:

```ts
pod.on("released", (event) => {
  event.preventDefault(); // keep the page as it is: boot the pod again yourself
  void bootAgain();
});
```

A page that boots while another page holds the pod's storage first waits up to 3 s for it, in case that page is still letting go. If the storage is still held after that, the boot fails with `EIO`. When the holder does not answer either, the message says why: a page in the back/forward cache from an older SDK, or a frozen tab. Close that tab, or end the browser, then reload. A host-only pod gets its workspace in memory instead, with a warning that says the same.

### Ephemeral Pods

A pod booted with `ephemeral: true` keeps nothing. Its data disk, workspace and home directory are in memory, so they are gone when the pod is disposed or the page closes. It takes no locks, so each tab gets a pod of its own even with the same id, and `Pod.listStorage` never shows it. Use it for embeds and throwaway sandboxes. The image and boot snapshot downloads still go to the origin's shared caches, so the next pod of that image starts faster; `ephemeral: { cache: false }` keeps those in memory too, so nothing is written to the browser's storage at all. `maxBytes` caps what the workspace and the home directory may each hold; past it, writes fail with `ENOSPC`:

```ts
const pod = await bootPod({ image: "node-fast", ephemeral: { maxBytes: 512 << 20 } });
```

See [docs/design/storage.md](design/storage.md) for quota management, workspace packs, and IndexedDB fallback behavior.

---

## 6. Networking & Live Previews

### Outbound Networking (Egress)

By default, guest and host processes route HTTP(S) and WebSocket traffic through the browser's `fetch()` and `WebSocket` APIs via a transparent per-pod CA. This works out of the box for CORS-enabled endpoints (including npm and PyPI).

For endpoints without CORS headers or raw TCP/UDP protocols, configure a CORS proxy or L4 relay:

```ts
const pod = await bootPod({
  image: "node-fast",
  network: {
    corsProxy: "https://cors.example.com",
    relay: {
      url: "wss://relay.example.com/v1/connect",
      getToken: () => myBackend.relayToken(), // or a fixed token
    },
  },
});
```

For untrusted workloads, restrict egress with `mode: "none"` and explicit allowlist routes (see [docs/deploy.md](deploy.md), "Guest networking").

### Inbound Previews (`pod.net.expose` & `pod.fetch`)

Expose any TCP port listening inside the pod (either a guest process or a host-exec server):

```ts
// Expose port 5173 on an isolated preview origin for an <iframe>
const url = await pod.net.expose(5173, preview);

// Or call the pod's HTTP server directly from your app
const resp = await pod.fetch("http://localhost:5173/api/health");

// Withdraw that preview: its URL (in open previews too) answers 503, as a pod that is not exposed; other ports' previews stay
pod.net.unexpose(5173);
```

To list the ports the pod's processes listen on, and to hear when one opens or closes (for an IDE's port forwarding), use `pod.net.listening()` and `pod.net.on("listen" | "close")`:

```ts
// A new listener first gets the ports already open, then each change
const off = pod.net.on("listen", ({ port, address, runner, pid, command }) => showPort(port, command));
pod.net.on("close", ({ port }) => hidePort(port));
const open = await pod.net.listening(); // [{ port: 5173, address: "::", runner: "host", pid: 32770, command: "node ..." }]
```

A WebSocket to a server of the pod: `pod.net.webSocket(url, protocols?, { headers }?)`, with the browser's WebSocket API (the page's own `WebSocket` cannot reach the pod's loopback):

```ts
const ws = pod.net.webSocket("ws://localhost:8000/socket");
ws.binaryType = "arraybuffer";
ws.onmessage = (e) => console.log(e.data);
ws.onopen = () => ws.send("hello");
```

`pod.fetch` and `pod.net.webSocket` share the pod's cookie jar, `pod.net.cookies`: the cookies the pod's servers set (`Set-Cookie`) are sent back to them as a browser would send them (by host and port, path and expiry; `Secure` ones to `https://localhost` only), for as long as the `Pod` object lives. A browser's `fetch()` could not: `Cookie` and `Set-Cookie` are not the page's to set or read, so they are not on the `Response` either. A server that signs its client in with a cookie (a login URL that answers with one) works through the pod as it does in a browser tab. `pod.fetch` does not follow redirects: a 3xx is its answer.

Host processes' ports are always reported. The guest's need an agent that watches its listeners (images with `listen-watch`), which it does only while something listens to these events.

By default, previews run on an isolated preview origin, one per preview, so guest-served pages cannot access your app's DOM, cookies, or OPFS storage, and client-side routers see the paths the guest serves (see [docs/deploy.md](deploy.md), "Previews and isolation").

In Firefox, each reload of a preview whose page has a streamed response open logs `Failed to load ''. A ServiceWorker intercepted the request and encountered an unexpected error.` in the console. A dev server's live reload is such a response (an `EventSource`). Firefox logs this whenever a page leaves a service worker's streamed response, and nothing fails.

---

## 7. Fast Node.js (`hostExec`) & Wasm CLI Tools (`wpm`)

### Host Execution Mode (experimental)

The guest's x86-64 emulation is great for compatibility, but Node.js package installs and bundlers are much faster on the browser's own JavaScript engine. Using the `node-fast` image with `hostExec: { node: true }`:

- `node`, `npm`, `npx`, `pnpm`, `yarn`, `corepack`, and major bundlers/frameworks (Vite, Next.js, Angular, Astro, Nuxt, SvelteKit, Gatsby, Jest, Vitest, Prisma, TypeScript) run in dedicated host Web Workers inside an isolated execution origin.
- Native addons with WebAssembly substitutes (`esbuild`, `rollup`, `rolldown`, `lightningcss`, `@swc/core`, `better-sqlite3`, `sqlite3`, `sharp`, `oxlint`, `oxfmt`, etc.) load automatically.
- Anything unsupported transparently falls back to the Linux guest.

See [docs/host-exec.md](host-exec.md) for options, security isolation, and known differences from native Node.js.

### Installing WebAssembly CLI Tools (`wpm`)

The `node` and `node-fast` images include `wpm`, a small package manager for command-line tools built for WebAssembly (`@webpodjs/tool-<name>` on npm). With host execution they run on the browser's own WebAssembly engine instead of the emulated CPU:

```sh
# Inside the pod shell:
wpm install git ripgrep jq sqlite
wpm install pyodide     # Python 3.14 + pip + uvicorn/FastAPI/Flask/Django
wpm install cpython     # Fast CPython 3.15 script runtime
wpm install postgres    # PostgreSQL (PGlite) server + psql
wpm install valkey      # Valkey/Redis server + CLI
wpm install php duckdb curl pandoc
```

You can also install tools programmatically via `pod.tools.install("git")`, register them at boot with `bootPod({ tools })` (downloaded on first use), or pin versions per project in `.webpod/tools.json`. See [docs/tools.md](tools.md).

---

## 8. React Components (`@webpodjs/react`)

`@webpodjs/react` provides ready-made UI primitives:

- `<PodProvider boot={...} preview={...}>`: Manages pod lifecycle and context.
- `<PodTerminal />`: Interactive xterm.js terminal running a command (`sh` by default) on a PTY; import `@xterm/xterm/css/xterm.css` once.
- `<PodPreview port={3000} />`: Sandboxed iframe preview that waits until the port accepts connections.
- `<PodFileTree root="/workspace" />`: Live file explorer of a directory.
- `usePod()` / `useProcess()`: Hooks for the active pod and for a process's output and exit.

Check out `mini-ide` and `agent-sandbox` in [webpod-examples](https://github.com/webpodjs/webpod-examples) for complete working applications.
