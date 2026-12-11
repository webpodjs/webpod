# noiso: pods without SharedArrayBuffer

Status: **accepted for phase 0** (section 8), implemented: `NOT_ISOLATED`, `isolationStatus()`, `openIsolated()` (`packages/sdk/src/isolation.ts`; `docs/deploy.md`, "Without cross-origin isolation"). Phases 1 to 5 are **on hold until an embedder needs them**: nothing of them is implemented. Builds on [host-engine.md](host-engine.md) (topology, rings; its section 6 names noiso), [abi.md](abi.md) (the rings), [host-only.md](host-only.md) and the host processes page ([../host-exec.md](../host-exec.md)). The aim of this draft is a judgement: how far a pod can go without cross-origin isolation, and at what cost, so that the work can be decided on.

## 1. Who needs it

A page gets `SharedArrayBuffer` (and wasm threads, `Atomics.wait` between threads, fine timers) only when it is cross-origin isolated. Where WebPod runs today:

| Embedding | Chromium (Chrome, Edge 137+) | Firefox, Safari |
|---|---|---|
| App page with COOP/COEP (or `coi-serviceworker.js`) | isolated | isolated |
| App page without them, pod in the execution origin (the default with host processes) | isolated: the frame's own `Document-Isolation-Policy` (`docs/deploy.md`, "Execution origin") | **not isolated** |
| App embedded in another site's page that sends no COOP (a docs widget, a CMS, an LMS, a chat client's canvas) | isolated through DIP, as above | **not isolated**: an iframe is isolated only under an isolated top-level page |

So noiso is a Firefox and Safari problem (desktop and iOS, where every browser is WebKit): an app that cannot make its top-level page isolated. Neither implements DIP as far as this draft knows (to check again before deciding); if one does, noiso stops mattering there. `COEP: credentialless` does not help (it still needs COOP on the top-level page), nor does a popup: a window opened with COOP `same-origin` has no opener to talk to, and its storage is not the embedded frame's (partitioned by the top-level site).

Before phase 0 such a pod failed with `UNSUPPORTED` ("the engine needs SharedArrayBuffer (cross-origin isolation); noiso engine not available yet", `packages/sdk/src/host/controller.ts`), in an execution origin only once the frame booted; now it fails at once with `NOT_ISOLATED` (section 8). The API already had the words: `BootOptions.isolation` (`"auto"` / `"require"`), `PodConfig.mode` and `pod.mode` (`"iso"` / `"noiso"`), `cpus > 1` refused in noiso.

## 2. What needs SharedArrayBuffer today

| Part | What is shared | Why |
|---|---|---|
| Engine (QEMU-Wasm) | its wasm memory: a pthreads build (`-pthread`, `PROXY_TO_PTHREAD`) | QEMU's threads: the main loop, a vCPU thread each (MTTCG), the RCU thread, coroutine threads (the default build), the ring threads of the `webpod` chardev, block, net and 9P backends, the migration thread (snapshots) |
| Rings (abi.md) | the engine's memory, attached by the FS, net and pump Workers | every device: virtio-blk, virtio-9p, virtio-net, console, agent, QMP; waits and wake-ups with `Atomics.wait` / `waitAsync` / `notify` |
| 9P from the vCPU | the reply ring | the vCPU waits for the FS Worker's reply in the kick (spins up to `spin-max-us`) |
| Lazy RAM restore | guest RAM and its lazy state | a vCPU that touches a chunk not in yet waits for it (`patches/0011-lazy-ram.patch`) |
| Snapshots | guest RAM | the FS Worker fills and reads RAM in place |
| Host processes (host-exec) | per Worker: 9P rings (1 MiB each way per mount), `ctl` (synchronous answers: `spawnSync`, assets, WebCrypto), `pids`, pipes, FIFOs, the signal word, `stop` words; per page or pod: node's lib (`node-lib.json` and chunks), the read-only trees (`tree.bin`, 17 MB) | node's synchronous API (`readFileSync`, `require`, `execSync`, `readSync(0)`) blocks in `Atomics.wait` on another Worker's answer (`Atomics.wait` and `pipe.js`'s `waitGC` around it, in 17 files of `packages/host-exec/src`) |
| Programs in host processes | the program's own | `worker_threads` with shared memory, napi-rs addons built for `wasm32-wasip1-threads` (rolldown, so vite 8; oxc, @tailwindcss/oxide, @rspack/binding), wasix-lite threads, any `SharedArrayBuffer` / `Atomics.wait` in npm's code |
| Guest trees (`webpod-trees`) | the trees' buffers | the FS Worker serves them to the guest without a copy |

## 3. What a page has without isolation

Measured for this draft (a probe page, not in the repository; Playwright's Chromium, Firefox 159 and WebKit 27.2 on Linux, a dedicated Worker in a cross-site iframe of a page without COOP/COEP, 1000 round trips each, two runs):

| | Chromium | Firefox | WebKit |
|---|---|---|---|
| `SharedArrayBuffer` | undefined | undefined | undefined |
| `Atomics.wait` on a non-shared `Int32Array` | throws | throws | throws |
| JSPI (`WebAssembly.Suspending`) | yes | yes | yes |
| OPFS `createSyncAccessHandle` in the Worker | yes | yes | failed in this Linux WebKit with or without isolation (not an isolation matter) |
| `performance.now()` step | 100 µs (5 µs isolated) | 1 ms (20 µs) | 1 ms (20 µs) |
| Worker ↔ Worker `postMessage` round trip | 70–82 µs | 170–201 µs | 365–391 µs |
| Synchronous XHR from the Worker, answered by the Service Worker itself | 0.92–1.01 ms | 2.09–2.51 ms | 0.62–0.71 ms |
| ... answered by another Worker through the Service Worker (100 B / 4 KiB / 64 KiB) | 0.94–1.05 / 1.03–1.09 / 1.09–1.55 ms | 2.37–2.94 / 2.50–3.02 / 3.27–3.61 ms | 1.08–1.18 / 1.17–1.40 / 1.41–1.76 ms |

For comparison, a host process's blocking 9P call today is answered within its 50 µs spin 97–98 % of the time, after 12–14 µs on average (`docs/host-exec.md`, "Performance"). In Firefox the Worker's own `fetch()` went past the Service Worker in every run (a 404 from the server), and so did its first synchronous XHRs in the first page load; the later ones were answered by it. A bridge must check that its Worker is controlled before it relies on it.

What stays: Workers, transferable `ArrayBuffer`s, OPFS (sync handles in dedicated Workers), Web Locks, Service Workers (partitioned by the top-level site, as previews already use them), `Atomics` operations other than `wait` on non-shared memory (`load`, `store`, `add`: the ring code works on an `ArrayBuffer` as long as nobody waits), JSPI, synchronous XHR in Workers.

## 4. Options

| | What | Verdict |
|---|---|---|
| A | Detect and explain; offer to open the app in a tab of its own (isolated, top-level) | cheap; the only thing that keeps every feature. Its files are not the embed's (another storage partition) |
| B | A guest-only noiso pod: a single-threaded engine build, the FS and net backends in the engine's Worker (section 5) | feasible; a second engine build to keep; the guest slower than in iso (section 7) |
| C1 | Host node processes over a synchronous bridge: sync XHR to the execution origin's Service Worker, answered by the FS Worker or the controller (section 6) | feasible; every synchronous call about 1 ms (Chromium, WebKit) or 2.5–3 ms (Firefox) instead of tens of µs; loses wasm-thread addons |
| C2 | WASI programs (tools: git, rg, Python's, jq) on JSPI instead of `Atomics.wait`: a wasm stack suspends on an async message | feasible and cheap relative to C1: a `postMessage` round trip (70–390 µs) per call; no wasi-threads |
| C3 | All host processes of a pod in one Worker, the FS in it, called directly | rejected: one process's `spawnSync` / `execSync` / `readSync(0)` would have to run another process while it blocks the only thread, and a busy process stops every other one |
| D | Another emulator that needs no threads: v86 (32-bit x86 only: the images are x86-64), Bochs (container2wasm's x86-64 without threads: an interpreter, several times slower than QEMU's wasm JIT), TinyEMU (RISC-V: every image rebuilt, an interpreter) | rejected |

## 5. B: the guest without SharedArrayBuffer

### 5.1 Engine

A third build of QEMU-Wasm next to `threads` and `fiber` (`ENGINE_COROUTINES`, `engines/qemu-wasm/Dockerfile`), `ENGINE_THREADS=none`: emscripten without `-pthread` and `-matomics`, a non-shared memory (still up to 4032 MiB), `-sASYNCIFY` as the fiber build has it (coroutines are emscripten fibers there, `--with-coroutine=fiber`, with `asyncify-remove.json`). What QEMU runs on threads has to run in the one thread:

- **vCPU**: TCG's single-threaded round-robin mode run from the main loop (as QEMU before its iothread): a slice of `cpu_exec`, then one non-blocking `main_loop_wait`, and so on. A slice must end without another thread to kick it: a budget of TB entries checked where each TB already checks `icount_decr` (a countdown in the TB prologue, a few instructions), ended early by an interrupt the main loop raises. Slices of about 2–5 ms.
- **Yielding**: the main loop yields to the Worker's event loop (messages, fetch completions, OPFS promises) when it has nothing to run or every few slices, through Asyncify (`emscripten_sleep`), woken by a `MessageChannel` post to itself rather than `setTimeout` (clamped to 4 ms once nested, and 1 ms steps without isolation).
- **RCU, thread pool, migration**: the `call_rcu` thread's callbacks run as a bottom half; nothing of the pod uses QEMU's thread pool (the `webpod` block driver has a ring thread of its own, below); an outgoing migration (`pod.snapshot`'s memory snapshot) runs as `savevm` does, in the main loop with the VM stopped. Mutexes and condition variables are no-ops, and a wait that another thread would end is a bug (an assertion in this build).
- **Ring backends** (`src/chardev`, `src/block`, `src/net`, `src/hw/9pfs`): their rings stay, in the non-shared memory; their threads go, replaced by a main-loop hook that drains the rings and runs the host side (5.2) in the same thread. A 9P kick from the vCPU calls the host side directly and has its reply when the call returns where the request needs no asynchronous step (most of WorkspaceFs's on OPFS sync handles): no wait at all, unlike today's spin.
- **Lazy RAM restore**: not in this build (a vCPU cannot wait in the middle of a TLB fill for a download in the same thread). A boot snapshot's RAM is in before the guest resumes.

The engine's manifest says `threads: false` and `features` without `lazy-ram`; the SDK picks the build by `pod.mode` (`engine.manifestUrl` for each, or a manifest with both).

### 5.2 Host side in the engine's Worker

```
page or execution origin   Pod.boot(...) in noiso
 └─ engine Worker   QEMU-Wasm (no threads) + webpod-fs (FS Worker's code) + webpod-net (net Worker's code)
                    agent, console, QMP: postMessage to the page
```

- The FS Worker's and the net Worker's scripts become modules the engine Worker imports, each behind the message protocol it has now (a `MessageChannel` inside the Worker for their control messages, so the SDK's side keeps its RPC), with one new entry each: serve this ring now (called from the main-loop hook) instead of their `Atomics.waitAsync` pumps. Their wasm (webpod-fs, webpod-net) is a module instance of its own next to QEMU's, reading the rings through the engine's `memory.buffer`.
- The pump Worker goes: console, agent and QMP bytes go to the page as messages, batched per main-loop iteration.
- `pod.fs`, packs, `shareTabs`, the quota handling, HTTP Range image chunks: unchanged code, now in the engine's Worker. A chunk the guest reads that is not cached completes its block request later, as it does now (virtio-blk is asynchronous to the guest).
- Snapshots: the RAM pages are read and written in the engine's Worker, where the memory is.
- Everything competes for one core: the FS Worker's and the net Worker's work (9P, chunk verification, inflate, TLS interception) is taken from the vCPU's time, where today it runs beside it.

### 5.3 Builds and assets

A second engine dist in the release (`webpod-engine-qemu-wasm-noiso-X.Y.Z.tar.zst`), built and tested in CI with the first. Its wasm is the fiber build's size (11.7 MB against 6.6 MB unpacked). Boot snapshots are bound to the engine build (`build` in `engine-manifest.json`): either each image gets a second `boot/` (node-fast: about 27 MB more per image and release), or the binding of the noiso build accepts the snapshots of the threads build of the same commit (the same machine and devices, so the same vmstate; to be proven, section 9).

## 6. C: host processes without SharedArrayBuffer

### 6.1 Node processes (C1)

Each place that waits in `Atomics.wait` today waits in a synchronous XHR instead: `GET /__webpod/sync/<session>/<pid>/<seq>` with the request in the URL or a header, on the execution origin, whose Service Worker passes it on a `MessagePort` to whoever answers (the FS Worker for 9P, the controller for `ctl`'s answers and pipes) and answers the XHR with the reply's bytes. What node does asynchronously (`fs.promises`, callbacks, streams, sockets, timers) goes over `postMessage` and does not need the bridge.

| Today | noiso |
|---|---|
| 9P over a ring, blocking wait | async calls: messages to the FS Worker; sync calls: the bridge |
| `ctl` (`spawnSync`, `execSync`, assets, WebCrypto) | the bridge; a `spawnSync` that outlives what a Service Worker event may take (Chromium ends one after 5 minutes) is asked again in a loop |
| stdin, pipes, FIFOs read synchronously (`readSync(0)`) | the bridge |
| `pids` (`Atomics.add`) | the controller hands pids out with each spawn |
| node's lib and the trees, one `SharedArrayBuffer` for every Worker | a copy per Worker, from the HTTP cache: about 22 MB more per process |
| the signal word, `stop` | messages, seen at the next call or turn of the event loop |
| `Atomics.wait` for sleeps (`setTimeout` of a synchronous API, `wasm-gc.js`'s slices) | a busy wait on `performance.now()` (1 ms steps) or the bridge with a delay |
| `worker_threads` with shared memory, napi-rs wasm-thread addons, wasix-lite threads, `SharedArrayBuffer` in npm's code | not available: the process falls back to the guest (B), or fails in a host-only pod |

Cost: a synchronous call is the bridge's round trip, 1–1.5 ms in Chromium and WebKit, 2.4–3.6 ms in Firefox (section 3), against 12–14 µs. A CommonJS app's start that made 2144 9P messages (`docs/host-exec.md`, "Performance") would spend 2–3 s more in Chromium and WebKit and 5–8 s more in Firefox if each were a round trip of its own; jest's first run (13,816) 14–20 s and 33–50 s. npm loads from the read-only tree (local copy, no round trips) and writes `node_modules` mostly asynchronously, so `npm install` loses less. What would bring it down (later): a per-Worker cache of stats, listings and file contents, valid while the FS Worker's generation (which every reply carries) has not moved past it, which needs every cross-process order (pipes, sockets, `spawnSync`, locks) to go through the same answers.

### 6.2 WASI programs (C2)

A WASI program's calls are wasm imports, so JSPI can suspend its stack while the answer comes as a message: no Service Worker, a `postMessage` round trip per call (70–390 µs; today's waits a few µs to tens of µs). wasi-threads and WASIX threads are not available (no shared memory): such a program needs the guest. A tool's `needs.threads` already says it (`docs/host-exec.md`, "The manifest"). Node's `node:wasi` inside a host node process is a node process's call and takes C1's path.

## 7. What a noiso pod has

| | iso | noiso, B | noiso, B + C |
|---|---|---|---|
| vCPUs | up to 4 | 1 | 1 |
| Guest CPU-bound code | as now | about the fiber build's: CoreMark 928 / 1120 against 1103–1235 / 1271–1442 (Firefox / WebKit, `engines/qemu-wasm/README.md`, "TB regions": −12 to −25 %), less what the devices take | the same |
| Guest processes and small files (fork+exec, 9P) | as now | the fiber build's (Safari and iOS: the threads build boots in 7–31 % less time, fork+exec in 17–40 % less, small-file 9P up to 2x faster), offset partly by 9P answered in the kick | the same |
| Boot from a boot snapshot | lazy RAM | the RAM in first, then resume | the same |
| Host node processes | yes | no: `node` runs in the guest | yes, each synchronous call about 1 ms (2.5–3 ms in Firefox) |
| WASI tools on the host | yes | no: in the guest | yes, without threads |
| wasm-thread addons, `worker_threads` shared memory, SAB in programs | yes | in the guest | in the guest |
| Host-only pods (`guest: false`) | yes | no | yes, with C's limits |
| Timers (`performance.now`, the guest's clock) | 5–20 µs steps | 100 µs (Chromium) or 1 ms | the same |
| Previews, `pod.fetch`, relay, CORS proxy, snapshots, `shareTabs`, execution origin | yes | yes | yes |

## 8. Phases

Each phase can stop the work; none needs the next. Sizes are the changed code's order of magnitude.

0. **Detect and explain** (option A; **done**). `Pod.boot` rejects with `NOT_ISOLATED` before any download, in the page (no `SharedArrayBuffer` for an engine or a host-only pod; `isolation: "require"`) and for an execution origin whose frame is not isolated (seen in the frame's ready message, before the boot is sent); the message names the browser and what would isolate the page: COOP and COEP (or `ensureCrossOriginIsolation()`) for a top-level page, `Document-Isolation-Policy` in Chromium 137+ (the app's page in a frame, the execution origin's files), a window of its own for Firefox and Safari in a frame of a page that is not isolated. `isolationStatus()` gives the same without booting; `openIsolated(url?, target?)` opens the app top-level from a click. Tests: `packages/sdk/test/isolation.test.js`, `packages/e2e/tests/isolation.spec.ts` (the three browsers, top-level and in a frame, the popup; an execution origin under a page that is not isolated in Firefox and WebKit).
1. **Spikes** (decide B and C on numbers): (a) the `ENGINE_THREADS=none` build boots the initramfs to a shell with the console over messages, no devices; CoreMark and the `sh` loop against the threads build in Firefox and WebKit; (b) a node `readFileSync` loop and a CommonJS app's start through a bridge prototype; (c) the release channels of Firefox and Safari (desktop, iOS) for JSPI, a Service Worker in a cross-site frame answering a Worker's synchronous XHR, and Firefox's uncontrolled first requests. Medium (engine build, a QEMU patch for the single-thread main loop, a bench page).
2. **B, guest-only noiso pods**: the engine build with all ring backends, the FS and net Workers' code co-located (5.2), the SDK's `PodHost` for a single Worker, snapshots without lazy RAM, the second engine in CI and the release, the snapshot binding question settled, the e2e suites in noiso (Firefox, WebKit). Large: QEMU patches of the size of `patches/0001` and `src/` (about 3,000 lines today), the FS and net Workers' entry points, the SDK host side (`packages/sdk/src/host/`, about 4,300 lines, of which the backend and devices parts change).
3. **C2, WASI tools on JSPI** in noiso pods (and host-only noiso pods for tools alone). Medium (`wasi-worker.js`, `wasi-preview1.js`, `p9-vfs.js`'s client side).
4. **C1, node host processes over the bridge**: the bridge Service Worker of the execution origin, every blocking wait of `packages/host-exec/src` (17 files of its 32,000 lines), per-Worker lib and trees, the controller's answers as messages. Large, and the biggest risk to the existing iso path, which must keep its `Atomics.wait` speed: the bridge is a second implementation of every synchronous answer.
5. **Later**: JSPI in the engine instead of Asyncify (emscripten's `-sJSPI`, which needs a newer emscripten than 3.1.50), host processes' caches (6.1).

## 9. Judgement and open questions

- **Value**: noiso matters for Firefox and Safari in pages that cannot be isolated. B alone gives them a full pod with the guest only, which in iso takes minutes where host processes take seconds (`npm install`: 2–10 minutes against 4–8 s): usable for shells, Python, git and small programs, slow for JavaScript tooling. C1 brings JavaScript tooling back at a cost of about 1–3 ms per synchronous call, still well ahead of the guest, but without the wasm-thread addons modern tooling uses (vite 8's rolldown, Tailwind 4's oxide).
- **Cost**: B is a third engine variant to build, test and release, with its boot snapshots, and a co-located host side to keep beside the multi-Worker one. C1 is a second path for every synchronous call in host-exec. Both are large next to option A.
- **Decision**: phase 0 is done; the rest waits for an embedder that needs Firefox or Safari without isolation. Then: run phase 1 first, and decide B and C on its numbers; prefer C2 before C1 (cheap, and the tools are what a guest-only pod lacks most after node). Watch DIP in Firefox and WebKit: it would make all of this unnecessary.
- **Open**: can the noiso build resume the threads build's boot snapshots (the same vmstate)? How short can slices be before the main loop's overhead shows (network latency in the guest is bounded by them)? Does Asyncify with the main loop instrumented keep the TB regions' functions under JavaScriptCore's optimizing limit (the fiber build keeps translation uninstrumented for that)? What does a Service Worker restart in the middle of a bridged call do (the XHR fails: the call must be retried by sequence number, idempotently)? Is OPFS's sync access handle in WebKit available in a non-isolated frame (this draft's probe failed in Linux WebKit either way)?
