# @webpodjs/sdk

High-level JS API for WebPod: `Pod.boot()`, `pod.spawn()`, `pod.fs`, feature detection and the cross-origin isolation fallback.

`Pod.boot({ engine: { manifestUrl, fs, net } })` boots a real pod on the QEMU-Wasm engine ("Engine" below); in a Vite app, `bootPod()` from `@webpodjs/vite-plugin` wires the engine, the FS and net Workers and the image for you (`docs/quickstart.md`). `Pod.boot({ image: "node-fast" })`, a built-in image by name without an engine of the app's, boots the image in the SDK's execution origin (`Pod.defaultExecutionOrigin`), with that origin's engine, Workers and copy of the image (from 0.8.2; `docs/deploy.md`, "Execution origin"). Otherwise, without `engine` or `backend`, `Pod.boot()` rejects with `WebPodError` code `ENGINE_UNAVAILABLE`. `createMemoryBackend()` from `@webpodjs/sdk/testing` runs the API without an engine, for tests.

## Build artifacts (contract for E2E)

`npm run build` (from the repo root or `packages/sdk`) emits plain ES modules with no runtime dependencies, loadable directly with `<script type="module">`:

| Path | Purpose |
|---|---|
| `packages/sdk/dist/index.js` | Main entry (`@webpodjs/sdk`) |
| `packages/sdk/dist/testing/index.js` | `createMemoryBackend()` (`@webpodjs/sdk/testing`) |
| `packages/sdk/dist/coi-serviceworker.js` | Classic service worker for mode `coi-sw`; serve it from the page's origin (`?preview` also loads the preview worker) |
| `packages/sdk/dist/preview-serviceworker.js` | Classic service worker serving `pod.net.expose()` previews; serve it next to the page (or load it from `coi-serviceworker.js?preview`) |
| `packages/sdk/dist/exec-frame.html` | The execution origin's page (`Pod.boot({ executionOrigin })`): serve the whole `dist/` on a site of its own (`docs/deploy.md`, "Execution origin") |

```html
<script type="module">
  import { Pod, detectFeatures, ensureCrossOriginIsolation } from "/sdk/dist/index.js";
  import { createMemoryBackend } from "/sdk/dist/testing/index.js";

  console.log(await detectFeatures());
  const pod = await Pod.boot({ backend: createMemoryBackend() });
  console.log(pod.mode, await pod.exec("echo", ["hi"])); // "iso" | "noiso", { code: 0, stdout: "hi\n",... }
</script>
```

## Streams on iOS

iOS Safari (18.6, 26.0) cannot `for await` a `ReadableStream`. The SDK adds async iteration to the streams it returns (`stdout`, `stderr`, `console.readable`, `fs.createReadStream`, `net.connect` sockets), so `for await (const c of p.stdout)` works everywhere. For any other stream use `for await (const c of iterate(stream))` (exported by the SDK).

## API

```ts
const pod = await Pod.boot({ image: "webpod/node", memory: "1GiB", cpus: 2, persist: "my-project" });
pod.mode; // "iso" (cross-origin isolated) or "noiso"

const p = pod.spawn("node", ["index.js"], { cwd: "/workspace", env: { FOO: "1" }, pty: { cols: 80, rows: 24 } });
p.stdout.pipeTo(terminal.writable); // ReadableStream<Uint8Array>; stderr separate unless pty
const w = p.stdin.getWriter(); // WritableStream<Uint8Array>, or pass { stdin: stream | bytes | string }
await p.resize({ cols: 120, rows: 40 });
await p.kill("SIGINT");
await p.exit; // { code: number | null, signal: Signal | null }, dropped when some output was ("Output")

await pod.exec("ls", ["-l"]); // { code, signal, stdout, stderr } as text, 16 MiB of each at most
const h = pod.spawn("node", ["server.js"], { ipc: true }); // a host node process (hostExec) with node's IPC channel
h.ipc.on("message", (m) => console.log(m)); // its process.send(m); h.ipc.send({ hi: 1 }) -> its process.on("message")
await pod.fs.writeFile("/workspace/a.txt", "hi");
await pod.fs.readFile("/workspace/a.txt", "utf8");
await pod.fs.readdir("/"); await pod.fs.mkdir("/x", { recursive: true }); await pod.fs.stat("/x"); await pod.fs.rm("/x", { recursive: true });
await pod.dispose(); // further calls fail with DISPOSED
```

Errors are `WebPodError` with a `code` (`ENOENT`, `EEXIST`, `ENOTDIR`, `EISDIR`, `ENOTEMPTY`, `EINVAL`, `ENOSPC` (storage full), `ENOBUFS` (`pod.exec` past `maxBuffer`), `ENGINE_UNAVAILABLE`, `UNSUPPORTED`, `NOT_ISOLATED` (no cross-origin isolation where the pod would run: `isolationStatus()`, `openIsolated()`, docs/deploy.md "Without cross-origin isolation"), `DISPOSED`, `AGENT_RESTARTED`: the guest agent started a new session, below).

**The guest agent restarting.** When the agent in the guest is killed or runs out of memory (pod-init starts it again a second later), or its stream breaks, it starts a new session. What it ran has ended: a process's `exit` rejects with `AGENT_RESTARTED` (its output streams error with it), and so do the `pod.fs` calls and the other requests that waited for it. Retry what you need: the pod goes on with the new session, which gets the pod CA, host mode and the ports host processes hold in the guest again; a `pod.fs.watch` of a guest path goes on after an `overflow` event (rescan). The shared workspace (`/workspace`, the FS Worker) is not affected.

```js
pod.on("agent-restart", ({ session, ended, final, reason }) => {
  // session: 2 at the first restart; ended: processes that ended with the last session.
  if (final) console.warn(`pod lost: ${reason}`); // every later call fails with AGENT_RESTARTED: boot it again
});
```

`final` is true when the pod does not go on: the agent restarted more than `engine.agentRestarts` times within a minute (default 3; 0 ends the pod at the first restart), came back as another agent, or is from before 0.3 (without `rejoin`). A host process's guest child ends as killed by SIGKILL; host processes started by the guest's `node` shim end as by SIGHUP. A disk snapshot (`pod.snapshot`) the restart came in the middle of fails with `AGENT_RESTARTED` and is not kept. A restart while `Pod.boot` runs fails the boot.

**The page in the back/forward cache.** When the page goes into the browser's back/forward cache (`pagehide` with `persisted`), the pod lets go of what another page of it needs: its host processes end, and its FS Worker closes the pod's storage (its Web Locks, its OPFS handles) and is terminated. iOS Safari keeps such a page frozen with its Workers, and the next page of the pod could not boot until Safari was ended. The pod then refuses calls (`DISPOSED`). In an execution origin, its frame does the same at its own `pagehide`. When the page is back (`pageshow` with `persisted`), the pod is disposed and emits `released`, and the page reloads unless a listener calls `preventDefault()`:

```js
pod.on("released", (event) => {
  // event.reason: "back-forward-cache"
  event.preventDefault(); // keep the page, and boot the pod again
});
```

Isolation: `isolation: "auto"` (default) picks `iso` when `crossOriginIsolated` and `noiso` otherwise (`cpus > 1` requires `iso`); `"require"` fails without isolation. For hosts that cannot send COOP/COEP, call `ensureCrossOriginIsolation({ serviceWorkerUrl: "/coi-serviceworker.js" })` before booting: it registers the worker, reloads once, and resolves `{ isolated, via | reason }`.

## Output

A process's `stdout` and `stderr` are byte streams. While nothing reads one (no `getReader()`, `for await`, `pipeTo` or `new Response(...)` on it, or after its reader's `releaseLock()`), it does not hold the process up: the pod takes what the process writes and keeps the last `outputBuffer` bytes of it, 1 MiB per stream by default (`SpawnOptions.outputBuffer`, or `Pod.boot({ outputBuffer })` for the pod's processes); older bytes are dropped, and a reader that comes later starts with those kept. From a stream something reads nothing is dropped: the process waits while `outputBuffer` bytes of it are not read, as a pipe's writer waits for its reader, so a reader that holds the stream and does not read holds the process. After `cancel()` the rest goes nowhere and the process goes on. Guest and host processes alike, and in an execution origin.

`p.dropped` (`{ stdout, stderr }`) counts the bytes dropped so far; `exit` carries it when it is not zero (`{ code: 0, signal: null, dropped: { stdout: 2097152, stderr: 0 } }`), and a process's first drop logs a warning. An app that waits for `exit` before it reads the output gets the last `outputBuffer` bytes of it: use `pod.exec`, which reads both streams as they come, or a larger `outputBuffer` (`Infinity` keeps everything).

`pod.exec` collects `maxBuffer` bytes of each stream at most, 16 MiB by default. Past it the process is killed (SIGKILL) and `exec` rejects with `ENOBUFS`, as node's `child_process.exec` does; `truncate: "tail"` keeps the last `maxBuffer` bytes instead and lets the process run on (the result's `dropped` says how many went).

```js
const dev = pod.spawn("npm", ["run", "dev"]); // logs nobody reads: the last 1 MiB of each stream is kept
const test = await pod.exec("npm", ["test"], { maxBuffer: 64 << 20 });
const build = await pod.exec("make", [], { maxBuffer: 1 << 20, truncate: "tail" }); // build.dropped?.stdout
```

## Execution origin

`Pod.boot({ executionOrigin: "<url of dist/exec-frame.html on another site>", engine })` boots the pod in a hidden cross-origin iframe there: the engine, the FS and net Workers and the agent run apart from the app's origin, which they can no longer reach (storage, cookies, DOM), and the app's `Pod` forwards over one MessagePort, with the same API. `engine.fs` / `engine.net` are passed as data (`{ url, init, options }` / `{ url, options }`); only the log and console callbacks and `network.relay.getToken` may be functions. `pod.backend` is then a `RemoteBackend` (no `PodHost`; `host` is a copy of the boot message and devices). Hosting, headers and storage partitioning: `docs/deploy.md`, "Execution origin". `{key}` as the first label of its host name (`NAMESPACED_EXECUTION_ORIGIN`, `https://{key}.webpodexec.top/webpod/v<version>/sdk/exec-frame.html`) is the booting page's key (`executionKey(location.origin)`): an execution origin of that page's own, whose frame answers only it, for pages that share a top-level site (`docs/deploy.md`, "An execution origin per embedder").

`pod.share({ allow, onDetach? })` shares a running pod with another page: its `port` goes to that page with `window.postMessage`, where `Pod.attach(port, { timeoutMs? })` gives a `Pod` driven over it (`pod.attached`; its `backend` a `RemoteBackend` with `attached: true`). `allow` lists what that page may do (`fs: true | "read"`, `spawn`, `net`, `console`, `hostExec`, `attachGuest`, `snapshots`; the rest `EACCES`, checked where the pod runs); one share per page, its processes SIGHUP'd when it goes (`onDetach: "hangup" | "kill" | "keep"`); `share.revoke()`, `share.state`, `share.on("attach" | "detach")`. A pod in an execution origin is shared by its frame. `docs/guide.md`, "Sharing a Pod with Another Page"; `docs/design/pod-share.md`.

## Inbound networking (previews, `pod.fetch`, `pod.net.connect`)

Needs a backend with `net` (a `NetPortSink` that hands MessagePorts to the net Worker, where webpod-net's `InboundBridge` serves them).

```ts
const url = await pod.net.expose(5173); // https://<id>.webpodsandbox.top/ (Pod.defaultPreviewRelay)
iframe.src = url; // served by the preview service worker
// On a preview origin of your own, one per preview: https://<id>.preview.example-usercontent.com/
const own = await pod.net.expose(5173, { relay: "https://{id}.preview.example-usercontent.com/preview-relay.html" });
// On the app's origin: https://app.example/__webpod/<pod.id>/5173/ (only preview code you trust)
const here = await pod.net.expose(5173, { relay: false });
pod.net.unexpose(5173); // withdraws that port's preview (the pod's other previews stay); expose() serves it again
const r = await pod.fetch("http://localhost:8000/api", { method: "POST", body: "{}" });
const sock = await pod.net.connect(6379); // { readable, writable, abort() }; ECONNREFUSED if closed
```

**Listening ports.** `pod.net.on("listen" | "close", listener)` reports each TCP listener of the pod: `{ port, address, runner: "host" | "guest", pid, command? }` (`command`: its command line, best effort). A new `listen` listener first gets one for each port already open. `pod.net.listening()` returns the open ones now. Host processes' listeners come from the host-exec controller. The guest's come from an agent that watches them (`listen-watch`, `docs/design/listen-events.md`), and only while something listens to the events; with an older agent the guest's are not reported. A host process's port that the agent holds in the guest is reported once, as the host's. In an execution origin the events cross the control port.

```ts
const off = pod.net.on("listen", ({ port, runner }) => console.log("listening", port, runner));
pod.net.on("close", ({ port }) => console.log("closed", port));
const open = await pod.net.listening(); // [{ port: 5173, address: "::", runner: "host", pid: 32770, command: "node ..." }]
```

`pod.fetch("https://localhost:PORT/...")` sends the same request, plaintext as all the page's connections are: a host process's TLS server takes it (host mode, `docs/host-exec.md` "TLS servers"), a TLS server in the guest does not.

Preview worker behaviour: absolute-path subresources and links of a preview document are routed to the same pod/port (by client id, then Referer); `Location` headers pointing at the guest are rewritten; requests ask the guest for identity encoding (synthetic responses are not decoded); `Set-Cookie` cannot be set on synthetic responses and is dropped; responses carry `Cross-Origin-Embedder-Policy` (`?coep=require-corp|credentialless|none`) so they load inside isolated pages. When the page that owns the pod is gone, previews answer 503 `Pod not running` (`x-webpod-error: pod-not-running`); so do a port's previews once `pod.net.unexpose(port)` withdrew it, open ones too (`Preview not exposed`; a WebSocket to that port from a preview fails), until `expose` serves it again at the same URL. Calling it again, or for a port not exposed, does nothing more; `pod.dispose()` withdraws them all. A navigation (a GET of a page) that the server answers with 502, 503 or 504 within 20 s of its port's first answer (a dev server that is starting) is retried after 0.5, 1, 2 and then every 4 s, the preview showing that the server is starting meanwhile; then the server's own response is shown. Subresources, other methods and `pod.fetch` are not retried; `expose(port, { startRetry: false })` turns it off, a number sets the seconds. With `relay: false` previews run on the app's origin, with the app's privileges: only preview code you trust there. With a `relay` (by default the SDK's own, `Pod.defaultPreviewRelay`) they run on a preview origin, which serves `preview-relay.html`, `preview-relay.js` and `preview-serviceworker.js` from this package's `dist` and a `webpod-preview.json` listing the app's origins (`{ "hosts": [...] }`); the SDK embeds the relay in a hidden iframe and serves the previews' requests through it. `{id}` in the relay's host name gives each preview (pod and port) an origin of its own, whose root it is: the guest's pages see the paths the guest serves, as client-side routers need. Otherwise previews are under `__webpod/<podId>/<port>/` and their pages see that prefix in `location` (`docs/deploy.md`, "Previews and isolation", "Paths in a preview"). Only one service worker can control a scope: with `coi-sw`, register `coi-serviceworker.js?preview` instead of two workers, e.g. `navigator.serviceWorker.register("/coi-serviceworker.js?preview&coep=require-corp")`.

WebSockets: HTML documents served through the preview get a small shim (`__webpod/__shim.js`) that sends WebSockets aimed at the preview origin (absolute paths such as Vite's HMR endpoint) or `localhost:PORT` to the guest; other URLs use the browser's WebSocket.

## Agent backend

`createAgentBackend({ transport: { readable, writable }, mounts? })` speaks the guest agent protocol (docs/design/agent-protocol.md) over any byte stream, e.g. the `org.webpod.agent` channel webpod-host exposes, and returns a `PodBackend` for `Pod.boot({ backend })`. Output is acknowledged only as it is read, so a slow consumer backpressures the guest process (`pod.spawn`'s streams read it as "Output" says); stdin writes wait for agent credit. Spawn failures reject `exit`/`pid` with `ENOENT`, `EACCES`,... or `SPAWN_FAILED`.

Pass `caCertificate` (the Pod CA PEM from webpod-net, never the key) to have the agent append it to every guest trust store and CA env var before the backend resolves (fast path, milliseconds); `backend.caSettled` resolves once the background tools (update-ca-certificates, JDK keytool) are done, before which Java may not trust it. `backend.installCa(pem)` does the same later and returns `{ bundle, warnings, settled }`.

`pod.fs` then covers the whole guest file system through the agent. `mounts` routes subtrees to other `PodFs` implementations (longest prefix wins, paths passed through unchanged), e.g. `{ "/workspace": opfsWorkspaceFs }` for the OPFS-backed shared workspace; `createFsRouter(root, mounts)` is exported for custom setups (a `null` mount gives a subtree back to the agent). Renames across mounts fail with `EXDEV`. The workspace's local paths (FS Worker `workspace.localPaths`, default `["node_modules"]`) stay on the guest's data disk, bind mounted over the share after it is mounted, and `pod.fs` reaches them through the agent (`docs/design/workspace-fs.md` §5).

`writeFile` resolves once the file is on storage (`durable`, default true): the guest fsyncs it and its directory, the workspace syncs, so a reload right after keeps it; `{ durable: false }` leaves it to the guest's writeback (a few seconds). On the guest's data disk a durable write costs about 37 ms more per file under emulation, so write many files with `{ durable: false }` and call `pod.fs.sync()` once at the end (1000 files of 1 KiB: 48 s durable, 14 s this way); `importTar` does so. `/workspace` writes are cheap either way. The pod also flushes the guest and the FS Worker when the page is hidden or goes away (`pagehide`), and `pod.dispose()` resolves once the FS Worker has flushed. Soon after a first boot from the image's boot snapshot it also waits, up to 20 s, for the FS Worker to store the snapshot's RAM, so that the next boot resumes; not with `deleteStorage: true`, and 1 s more at most once another boot of the pod waits for its storage (that boot may be cold).

```ts
for (const [path, text] of files) await pod.fs.writeFile(path, text, { durable: false });
await pod.fs.sync(); // all of them on storage
```

```ts
await pod.fs.writeFile("/workspace/big.bin", readableStream); // chunked, any size
for await (const chunk of pod.fs.createReadStream("/var/log/x")) { /*... */ }
await pod.fs.lstat("/l"); await pod.fs.symlink("t", "/l"); await pod.fs.readlink("/l");
await pod.fs.rename("/a", "/b"); await pod.fs.chmod("/b", 0o755);
const w = await pod.fs.watch("/workspace", (events) => { // [{ type: "create" | "modify" | "delete" | "overflow", path }]
}, { recursive: true, exclude: ["**/node_modules/*/**", "**/.git/objects/**"] });
await w.close();
```

`pod.fs.watch` calls its listener with batches of changes. The shared workspace and the host shares deliver one every 30 ms or so at most, whoever made the changes. `exclude` takes globs. A change is left out when its path relative to the watched one matches a glob, or one of the path's directories does; a glob that starts with `/` is matched against the absolute path. `*` and `?` match within a segment, names starting with `.` included. A `**` segment matches any number of segments, `[abc]` and `[!abc]` match one character, and `{a,b}` matches either alternative (not nested). VS Code's `files.watcherExclude` globs work as they are. A batch with nothing left calls nobody. The SDK filters before the listener, in the execution origin when there is one, so excluded changes never cross to the embedding page.

Tar archives of any `PodFs` tree (POSIX ustar with pax headers: modes, mtimes, symlinks, long and UTF-8 names; tar's GNU and POSIX formats read back), e.g. a project download or a copy into another pod:

```ts
import { exportTar, importTar } from "@webpodjs/sdk";
const tar = await new Response(exportTar(pod.fs, "/workspace")).blob(); // files read as it streams
await importTar(other.fs, tar, "/workspace"); // -> { files, dirs, symlinks, skipped }; skips ".."
await exportTar(pod.fs, "/workspace").pipeTo(await handle.createWritable()); // an OPFS file, Safari too
```

Each chunk `exportTar` gives is a buffer of its own (a view of a larger one is copied): WebKit's `FileSystemWritableFileStream.write(view)` writes a view's whole buffer, not the view. The chunks of `fs.createReadStream` and of a process's `stdout` and `stderr` are buffers of their own too (the agent's protocol and host processes copy them); a stream of views of your own needs `chunk.slice()` before such a write.

## Engine (webpod-host)

`Pod.boot({ engine: { manifestUrl } })` starts the engine Worker named by the manifest, attaches the console and agent rings it allocates in its own memory (docs/design/host-engine.md), and connects to the guest agent; `pod.console` exposes the guest console as byte streams. Requires cross-origin isolation (`SharedArrayBuffer`). `engine.net` / `engine.blocks` attach device Workers; the lower-level `PodHost` and the ring classes (`RingProducer`, `RingConsumer`, `waitReadable`,...) are exported for those Workers.

With a shared workspace (`fsWorker(url, { workspace: { mountPoint } })`), the guest mounts it when the agent first answers (after a cold boot or a resume), not from its init, so build-time boot snapshots are taken before any 9p attach; `Pod.boot` resolves once it is mounted.

`Pod.boot({ waitFor: "host" })` resolves before the engine has booted the guest, once the FS Worker, the net Worker, the workspace and host processes are ready (`timeline` mark `host ready`); the guest boots on (`guest ready`). `pod.ready.guest` resolves then, or rejects with why the guest did not come up, and `pod.guestState` says where it is (`"booting"`, `"ready"`, `"failed"`). Until then what needs the guest waits for it (`pod.fs` outside the workspace, guest processes, snapshots) and `pod.backend.host` throws `UNSUPPORTED`. The device Workers are the pod's: an engine that ends (a resume that fails, before the cold boot) takes only its rings, `pod.dispose()` stops them. `docs/guide.md`, "Before the guest is up"; `docs/design/staged-boot.md`.

`Pod.boot({ waitFor: "workspace" })` resolves sooner still, once the FS Worker serves the workspace (`timeline` mark `workspace ready`). The net Worker's `start` is sent only then, so its download does not share a slow network with the FS Worker's. `pod.ready.host` resolves once the net Worker and host processes are ready, or rejects with why not (`pod.ready.guest` then too). Until then:
- processes, `pod.net` and `pod.tools` wait;
- `pod.hostExec.status.node` is `"starting"`;
- a process's `runner` is `undefined` until it is routed.

In an execution origin, a frame from before 0.5 cannot do it: `UNSUPPORTED`, its message starting `UNSUPPORTED: waitFor "workspace":`.

The engine Worker starts while the FS Worker opens its volumes (`engine.prepare`, default true): engines that support `prepare` compile and instantiate the engine and start its threads meanwhile, so the boot itself only runs QEMU's main (about 0.1–0.3 s off a warm resume). To start it earlier, e.g. on page load, pass `engine.prepared: PodHost.prepare({ manifestUrl, memoryBytes })`; a prepared engine serves one boot.

## Hidden pages

Browsers throttle hidden pages. Chromium and Firefox run a hidden page's main-thread timers at about 1 Hz, so the host pumps the console, agent and QMP rings in a Worker (`engine.pumps`, default `"worker"`) and the guest keeps its speed. Safari freezes a background tab's JavaScript entirely after about 7 s (a covered window is only throttled): the pod, the agent connection and pending commands stop until the tab is visible again. That is WebKit platform behaviour; nothing in the page can keep running.

Boot and command timeouts (`engine.engineTimeoutMs`, `engine.bootTimeoutMs`, agent, QMP and device Worker requests) count only the time the page is visible and its main thread free (`src/timers.ts`), so a pod booted or used in a background tab, or while the app's page runs a long task (a large app's startup, which holds back the answers they wait for), does not fail for time it never got. A timeout that fires after the page was hidden or busy during the wait says so: `guest agent did not say hello (page hidden for 37 s meanwhile, not counted)`, `... (main thread busy for 12 s meanwhile, not counted)`.

Downloads are not timed: on a slow network a first boot takes as long as it takes. The engine's (its wasm and guest package, about 29 MB): `engine.engineTimeoutMs` counts from its end, and the download fails only when it makes no progress for `engine.downloadStallMs` (default 30 s), as `downloading the engine (12.3 / 28.8 MB) made no progress for 30 s`. The same goes for a boot snapshot's import (27 MB for the node image; one cut short leaves what it stored to the next visit) and for the image's chunks a cold boot reads before the agent says hello (`engine.bootTimeoutMs` waits on while the FS Worker downloads).

A boot that fails says how far it got: `engine did not report its channels (its last step: engine main, at 4.2 s)`, `guest agent did not say hello (its last step: console: webpod: formatting /dev/vdb, at 12.3 s)`; the FS Worker's `no reply to init` names its step (`init: workspace`). Once the agent said hello, the last steps (the pod CA, the shares' mounts) have 60 s.

A site's storage left inconsistent (Safari's website data of the site deleted in part) may stop answering. The FS Worker gives a first call 10 s, then opens the pod in memory in this tab (the data disk and the workspace: `pod.backend.storage` is `{ data: "stalled", workspace: "stalled" }`, nothing is kept, no snapshots) with a warning that names the call and says to clear the site's data. A call that stops answering later (20 s) fails a boot in progress: `EIO: the site's storage did not answer: OPFS getFileHandle("…") pending for 20 s; …`, and is a warning after it.

A pod whose storage the browser cleared (Safari's tracking prevention deletes a cross-site execution origin's) boots empty. The app's page notes in its localStorage where each pod it boots has storage: a boot that finds every store of the pod new while an earlier boot found them sets `pod.backend.storage.lost` (`{ since, seen }`, ms since the epoch) and warns (`engine.onLog`). `pod.backend.storage.fresh` says every store was new, at a first boot too. `docs/guide.md`, "Storage the Browser Cleared".

## Guest networking (egress)

`engine.net: netWorker("/net-worker/worker.js")` attaches the net Worker (`packages/net-worker`, README there): DHCP/DNS gateway, transparent HTTP(S) through `fetch()` with TLS interception, WebSocket, and optionally a CORS proxy and an L4 relay. `Pod.boot({ network })` configures it:

```ts
const pod = await Pod.boot({
  persist: "my-project", // also keys the pod CA (stable fingerprint)
  engine: { manifestUrl, net: netWorker("/net-worker/worker.js") },
  network: {
    mode: "browser", // or "none": no egress unless a route allows it
    corsProxy: "https://cors.example/", // or { url, token } (docs/design/cors-proxy-protocol.md)
    relay: { url: "wss://relay.example/v1/connect", getToken: () => myBackend.relayToken() },
    dns: { upstream: "9.9.9.9:53" }, // the default with a relay: SRV, TXT,... through it; false: none
    routes: [{ host: "*.pypi.org", via: "cors-proxy" }, { host: "10.0.0.0/8", via: "deny" }],
  },
});
```

The pod CA (certificate only) comes from the net Worker and becomes the agent's default `caCertificate`, so guest tools trust intercepted HTTPS. `getToken` runs in the page; the Worker asks for a token per relay connection (docs/design/relay-protocol.md, "Issuing tokens").

Pods of one page on the same LAN reach each other by name:

```ts
const db = await Pod.boot({ engine: { manifestUrl, net: netWorker(url) }, network: { lan: "dev", hostname: "db" } });
const app = await Pod.boot({ engine: { manifestUrl, net: netWorker(url) }, network: { lan: { name: "dev", allow: ["db:5432"] }, hostname: "app" } });
await app.exec("sh", ["-c", "psql -h db..."]); // any protocol; app may only open db:5432
```

Each member gets a stable /26 in 198.19.0.0/16 from its host name (packages/net-worker README).

## Snapshots

With an FS Worker (`engine.fs`), `pod.snapshot(name, meta?)` freezes the guest's data file system (`engine.freezePaths`, default `["/data"]`), snapshots the data disk and `/workspace` (content addressed, incremental), and thaws. `pod.snapshots.list() / delete(name) / export(name)` (one `File`) `/ import(file, name?)`. Restore by booting with `fsWorker(url, {...spec, restore: name })`; snapshots taken on another image are refused.

A published boot snapshot (`<image>/boot/`, `webpod-build snapshot`) makes a pod's boots warm, its first too: `engine: { bootSnapshot: "/images/base/boot/", fs: () => fsWorker(url, spec) }`. The SDK imports the snapshot (only the chunks it lacks; nothing once it is complete in the pod's store), restores the data disk from it when the FS Worker reports a data disk never written, and resumes; any failure boots cold on the same FS Worker. A snapshot of 0.5's `webpod-build` (`boot.json` `"point": "pre-root"`) is held by the initramfs before the pod's data disk: a later boot resumes it on the pod's own data disk, which must have the snapshot's size (`boot.json`'s `data.size`; another size boots cold, with a warning and `boot snapshot: another data disk size, cold boot` on `pod.backend.timeline`), and only from the pod's store: one that does not have it complete there (its first boot after the image changed) boots cold (`boot snapshot not in the store, cold boot`), from the image it has cached, and once its guest is up the FS Worker fetches the snapshot in the background for the next boot (logged as `fetched for the next boot`); so does a cold boot after a resume that failed. An older snapshot (taken with the data disk mounted) resumes on the first boot only. `bootSnapshot` may list an image's variants (`["…/boot/", "…/boot-384m/"]`, other guest RAMs): their `boot.json`s are read and one is taken, the one of `memory` when the app gives it, else the one of the least memory on a constrained device (`navigator.deviceMemory` at most 4, a phone or a tablet), the first elsewhere. With `engine.bootSnapshotResume: "always"` every boot restores the snapshot's data disk again and resumes, which discards what the guest changed in its root file system outside the shares (`/workspace`, `$HOME`, `/tmp`); a workspace with `localPaths` (on the data disk) keeps its disk then, with a warning (an older snapshot boots cold). Memory, vCPUs and the kernel command line left to their defaults come from its `boot.json` on every boot of the pod; the data disk restored from it must be at least as large as the snapshot's, and the devices the same (NIC: `engine.net`; workspace share: needs a snapshot with it).

## A pod's storage

`Pod.listStorage(options?)` lists the pods that have storage in this origin: `[{ id, inUse, bytes? }]`, by the id their FS Worker was given (`init.podId`; `bootPod`'s `id`). `inUse` means a tab or worker holds one of the pod's locks: it is booted somewhere, or still closing. `sizes: true` adds `bytes`, the sizes of the pod's files added up, which reads each file's metadata (slower for a workspace of many files). `Pod.deleteStorage(id, options?)` deletes what the pod keeps: its data disk, its snapshot store (the import of its boot snapshot too), its workspace, its home share, its pod CA (`caKey`, default the id; `null` keeps it) and its IndexedDB stores. The next boot of the id is a first boot. It resolves to the stores it removed (`{ removed: ["webpod-ws/<id>", ...] }`) and fails with `EBUSY` while the pod is in use, unless `wait: true` (abort it with `signal`). It takes the pod's locks first, so nothing can open the pod while it deletes. Chunks the origin's pods share (snapshot chunks, RAM packs, the image cache) stay; the FS Worker's sweep removes those no pod refers to. A pod that ran in an execution origin keeps its storage there: pass the same `executionOrigin` as its `Pod.boot` (a pod with `hostExec.node` and no `executionOrigin` ran in `Pod.defaultExecutionOrigin`), and the frame does it. An execution origin deployed before 0.5 answers `UNSUPPORTED`.

```ts
for (const p of await Pod.listStorage({ executionOrigin, sizes: true })) console.log(p.id, p.inUse, p.bytes);
await pod.dispose();
await Pod.deleteStorage("my-project", { executionOrigin }); // { removed: [...] }
```

`pod.dispose({ deleteStorage: true })` disposes the pod, then deletes its storage where it ran: in its execution origin's frame when it has one. It fails with `EBUSY` if another tab still has the pod, and leaves the storage in place.

`Pod.boot({ ephemeral: true })` boots a pod that keeps nothing. The FS Worker gets `ephemeral` in its init: `Pod.boot` adds it when `engine.fs` is given as data (`{ url, init }`, as in an execution origin); a factory or an attachment has to put it in its own init, which `Pod.boot` checks (`EINVAL` otherwise). An ephemeral pod has:
- its data disk, workspace and host shares in memory, each capped by `maxBytes` if given (`ENOSPC` past it);
- its snapshots' index in memory, including the boot snapshot's import;
- none of the pod's Web Locks and no sharing between tabs;
- a pod CA made for this boot, and preview ids that last only as long as the page.

Its image and snapshot chunks go to the origin's shared, content-addressed caches, and it holds `webpod:snapshot-chunks` shared while it lives so the sweep leaves them. With `cache: false` they stay in memory and the pod writes nothing to the origin's storage. `ephemeral` and `persist` together are `EINVAL`. `bootPod({ ephemeral })` passes it through.

## Tests

`npm test` runs `node --test` against `dist/` (build first). `test/host.test.js` boots a mock engine Worker (node worker_threads) whose agent port is bridged to the real agent. `test/agent.test.js` drives the real agent binary over `--stdio` and is skipped unless `cargo build -p webpod-agent` has run (or `WEBPOD_AGENT_BIN` points at a binary).
