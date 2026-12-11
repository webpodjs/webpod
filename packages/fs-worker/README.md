# @webpodjs/fs-worker

The pod's FS Worker (`docs/design/host-engine.md` §4, `docs/design/storage.md`, `docs/design/workspace-fs.md`). One dedicated module Worker serves:

| Device | Engine class | Backend |
|---|---|---|
| `webpod-root` | blk, read-only | lazy base image over HTTP Range + OPFS chunk cache |
| `webpod-data` | blk | persistent disk: OPFS, IndexedDB fallback |
| `webpod-ws` | 9p | shared `/workspace` (inode store on OPFS, memory fallback) |
| `webpod-home` | 9p | host processes' `$HOME`, `/root` (`init.shares`; OPFS `webpod-home/<podId>`, memory fallback) |
| `webpod-tmp` | 9p | host processes' `/tmp` (`init.shares`; in memory, root directory 1777) |
| `webpod-trees` | 9p | host processes' read-only trees for the guest (`init.shares`; served from the trees `tree-add` hands over, `src/trees.js`) |
| `webpod-tools` | 9p | the origin's store of wpm's tool packages at `/run/webpod/tools` (`init.shares`; `src/tools.js`, docs/design/tool-store.md) |

and the page side of `/workspace` over a MessagePort (`createWorkspaceFs` in `@webpodjs/sdk`).

## Build

```sh
./build.sh # dist/worker.js, dist/rpc.js, dist/pkg (wasm), dist/abi (copy of @webpodjs/abi)
```

Serve `dist/` and pass `dist/worker.js` to `fsWorker(url, spec)`.

## Messages

```ts
// host -> worker
{ type: "init", podId, imageUrl, manifestUrl?, dataSize, dataBackend?: "auto"|"opfs"|"idb"|"memory",
                                    // memory (and onConflict's ephemeral): sparse, memory for what is written
                                    // imageUrl null: no disks (a host-only pod): the workspace and the shares only;
                                    // manifestUrl, dataSize, dataBackend, packedUrl and prefetch are not used
  volumes?: "later",                // with an imageUrl: the image's volumes open at open-volumes, not now (a pod
                                    // whose guest is attached later, docs/design/attach-guest.md): the reply lists
                                    // the 9P devices only (in the layout the image's build.json says); not with restore
  ephemeral?: true | { maxBytes?, cache? }, // an ephemeral pod: data disk, workspace, shares and snapshots'
                                    // index in memory, no lock, no tabs; chunks in the shared caches unless cache:
                                    // false (docs/design/storage.md "Ephemeral pods"); ephemeral.pod in the reply
  onConflict?: "fail"|"ephemeral", // fail: the pod's lock held by another page is waited for 3 s first (one going
                                    // into the back/forward cache lets go of it at its pagehide); after that, EIO, saying
                                    // whether its holder answered (a frozen page's does not)
  workspace?: false | { mountPoint?: "/workspace", uid?, gid?, msize?,
  localPaths?: ["node_modules"], // kept on the guest's data disk: hidden from the page (bind mounts)
  shareTabs?: true, // another tab holds the workspace: served by it (src/tabs.js), else
                                    // in memory here (false; ephemeral.workspace "locked")
  packs?: true | false }, // small files closed through 9P go into packs (the workspace and
                                    // webpod-home; docs/design/workspace-packs.md; releases before 0.3.1
                                    // then refuse the pod, EIO): unset, in Chromium, Firefox and in WebKit
                                    // where new files go through sync access handles (Safari, iOS; not a
                                    // quota under 2 GiB, Linux), and outside WebKit small files a pod has
                                    // as files of their own move into packs in the background; true: in
                                    // every browser; false: none, and a pod with packs back to the format
                                    // they read
  prefetch?: false | url, // default <imageUrl>.prefetch.json, fetched in the background if present
  packedUrl?: false | url, // default <imageUrl>.wpz: the packed image, read instead of the blob if present
  restore?: name, force?, // restore a snapshot before serving (refused if taken on another image)
  sweepChunksMs?: 60000, // then the origin's snapshot chunks no pod refers to are swept, when quiet
  storageTimeoutMs?: 10000, // the site's storage not answering, below
  shares?: ["webpod-home", "webpod-tmp" | { id: "webpod-tmp", maxBytes }] } // host shares, below
{ type: "attach", serial: "webpod-root"|"webpod-data" | id: "webpod-ws"|<share>, memory?, toEngine, fromEngine }
                                         // memory: the engine's, with the first message that needs it
                                         // (this, snapshot-memory, restore-memory): the next ones
                                         // leave it out and the Worker uses the last one it got (// each is another SharedArrayBuffer object in this Worker,
                                         // which WebKit counts at its whole size in its heap)
{ type: "attach", id: "webpod-ws"|<share>, client, memory, fromEngine, toEngine, gen?, eventSeq?, events?,
  uid?, gid?, groups?, spinUs? } // a host process's 9P session (src/worker.js) -> ready { id, client }
{ type: "detach", client, id? } // ends it -> detached { client, id? }
{ type: "fs-port", port: MessagePort } // transferred; page PodFs RPC (src/rpc.js); an op on a
                                         // path being replayed waits for that replay first
                                         // (src/replays.js); the "settle" op is answered once
                                         // the ops before it are done and the guest replayed
                                         // the creates and deletes so far
{ type: "fs-port", port: MessagePort, share: id } // a share's page side (pod.fs on its mount point): the same RPC, no replays
{ type: "open-volumes" } // init's volumes "later": opens the image's volumes (its prefetch then) -> volumes again,
                         // the disks first as init would have listed them; again once open: the same reply
{ type: "tree-add", req, share: "webpod-trees", tree: SharedArrayBuffer } // -> { type: "tree-added", req, error? }:
                                         // a tree (host-exec's format) for the guest, over the ones before
{ type: "stats" } // -> { type: "stats", root: { fetchedBytes, transferredBytes,
                                         // packed, packFallback?, fetchRequests, cacheHits, memoryHits },
                                         // workspace: content stats, wasmBytes: the wasm memory's size }
{ type: "trace" } // -> { type: "trace", manifest, chunks }: boot profile
{ type: "snapshot", name, meta? } // -> { type: "snapshot", info }: data disk + workspace
{ type: "restore", name, force? } // -> { type: "restored", info }: only before attach
{ type: "snapshots" } // -> { type: "snapshots", list: info[] }
{ type: "delete-snapshot", name } // -> { type: "snapshot-deleted", name, deleted }; then a sweep
{ type: "sweep-snapshot-chunks" } // -> { type: "snapshot-chunks-swept", result: { pods, kept, deleted,
                                         // stopped } | null }: deletes the shared chunks no pod's
                                         // snapshot refers to now (null without OPFS or Web Locks)
{ type: "export-snapshot", name } // -> { type: "exported", name, file: Blob } (one tar; a File with OPFS)
{ type: "import-snapshot", file, name? } // -> { type: "imported", info }
{ type: "snapshot-memory", name, memory?, ramOffset, ramSize, deviceState, meta }
                                         // -> { type: "snapshot-memory", info }: guest stopped; RAM read
                                         // from the engine memory + device state + data + workspace
                                         // with its 9P session (fids, open files, readdir positions)
{ type: "memory-snapshot-check", name, meta } // -> { ok, mismatches[] } against the binding keys
{ type: "prefetch-memory", name } // -> { type: "memory-prefetched", name, bytes }: reads the RAM
                                         // (decompressed) and device state ahead, so the next
                                         // restore-memory of name only copies; send it while the
                                         // engine starts, before it announces its RAM
{ type: "restore-memory", name, memory?, ramOffset, ramSize, meta, fresh?, force? }
                                         // -> { type: "memory-restored", bytes, deviceState, workspaceSession }
                                         // (fills RAM; data/workspace come from init.restore = name;
                                         // workspaceSession: the guest's 9P session came back with
                                         // them, so /workspace stays mounted as it was, else the
                                         // host mounts it again)
{ type: "boot-snapshot-ready", name, key } // -> { type: "boot-snapshot-ready", ready }: whether the boot
                                         // snapshot of key (the host's: its boot.json) is complete in the
                                         // store, so that a later boot restores it without importing it
                                         // again (which reads its whole RAM back): an import of it that
                                         // downloaded nothing, or whose RAM was stored since, said so
                                         // (webpod-pods/<pod>/boot-snapshot.key; cleared when an import
                                         // starts, a restore of it fails, or it is deleted)
{ type: "fetch-boot-snapshot", url, name, key?, background? } // -> { type: "boot-snapshot", info, fetchedBytes }:
                                         // imports a published boot snapshot (`webpod-build snapshot` output
                                         // at url) as snapshot name; downloads only the chunks the store lacks
                                         // (its RAM, downloaded or read back from the store, stays in
                                         // memory for prefetch-memory; what was downloaded is stored
                                         // 3 s after restore-memory, or on stop; from 5 s into the
                                         // import as it arrives, which a later import does not
                                         // download again). background: for a later boot (the SDK's after a
                                         // cold boot), no restore after it: it starts once the devices are
                                         // quiet, stores every range as it arrives (none of the RAM kept in
                                         // memory), reads back the chunks the store had, keeps key once it
                                         // is in, and writes the RAM's pack. Snapshot calls wait for it
// info = { name, created (ms), volumes: { data, workspace?, p9?, ram?, devstate? } (manifest ids),
//          meta: { image, kind?, engine, machine, cpus, ram, devices, kernel, cmdline, ... } }
{ type: "flush" } // -> { type: "flushed" }: workspace and data disk to storage
                                         // (the SDK sends it on pagehide / hidden)
{ type: "stop", quick?, done? } // -> { type: "stopped" }; quick: the RAM of a boot snapshot it resumed from is not
                                         // stored: a pod whose storage is deleted next, or the page going into the
                                         // back/forward cache, which spins on done (two Int32s: [0] 1 once the ring waits
                                         // are settled, when the SDK may terminate this Worker; [1] 1 once stopped, 2 if
                                         // that failed; DeviceWorker.stopNow)
// worker -> host
{ type: "volumes", devices: [{ serial, sizeBytes, readOnly, indirect },..., { class: "9p", id, msize, localPaths },
...{ class: "9p", id: <share>, msize, mountPoint }, { class: "9p", id: "webpod-trees", msize, trees: true }],
  ephemeral: { data: ""|"locked"|"memory"|"stalled", workspace: ""|"locked"|"no-opfs"|"shared"|"stalled" }, dataFresh,
  sharePorts: true } // fs-port takes share: id (the shares' page sides)
{ type: "ready", serial } | { type: "ready", id } | { type: "stopped" } | { type: "log", level, text } | { type: "error", message }
{ type: "workspace-held" } // a "shared" workspace taken over: this tab holds it, serves host sessions
{ type: "step", text } // init's step ("init: volumes",...): what a "no reply to init" names
{ type: "storing", what } // at stop, as it stores a boot snapshot's RAM that is all in (the snapshot complete for
                                         // the next boot): the SDK waits for stopped up to 20 s from then, not 2 s.
                                         // Once another FS Worker waits for the pod's lock (a boot of the pod), 1 s
                                         // more at most: then it stops storing and lets go of the pod
{ type: "storage-stalled", what, ms, advice } // a storage call pending long after init, below
{ type: "download", bytes } // all this Worker's fetches downloaded so far (image chunks, a boot
                                         // snapshot's import, manifests), at most every 250 ms while it
                                         // grows: the SDK waits on a boot snapshot's import and the agent's
                                         // hello while it does
```

The site's storage not answering: WebKit's storage of a site left inconsistent (its website data deleted in part) may never settle some calls. The Worker tracks its calls to OPFS, IndexedDB and Web Locks (`src/storage-watch.js`; a lock request that waits for another tab's lock is not one). In `init`, the OPFS probe and a volume's lock give up after `storageTimeoutMs`, any other call of an init step after 1.5 times that: the step opens in memory then (the data disk, the workspace; `ephemeral` `"stalled"`), what comes after it too, snapshots are unavailable, and a warning names the call and says how to fix it (clear the site's data). After init, a call pending twice `storageTimeoutMs` is reported once: a warning and `storage-stalled` (the SDK fails a boot in progress with it).

Block rings carry `webpod_abi::blk` messages (`docs/design/abi.md`), the 9p rings raw 9P2000.L messages. `dataFresh`: nothing was ever written to the data disk and `init` restored no snapshot, i.e. a new pod (a boot snapshot's disk can replace it). `indirect: true`: the worker also serves indirect block requests, whose data it reads from and writes to the engine memory given in `attach` (`docs/design/blk-indirect.md`). The workspace is synced every second and on `stop`, and its closed files 100 ms after its changes stop (a burst of them: one sync); change events are pushed to every page port every 30 ms (`origin: "page"` events are what the SDK replays in the guest with `FsNotify`; the guest's replay events and `*.~wp` names are left out; `dir: true` marks a directory).

With OPFS, snapshot chunks are the origin's, shared by its pods (`webpod-snapshot-chunks`, `docs/design/storage.md` "Snapshots"): a boot snapshot another pod imported downloads only its manifests and device state. `snapshot`, `snapshot-memory`, `fetch-boot-snapshot` and `import-snapshot` hold the Web Lock `webpod:snapshot-chunks` shared, the sweep of the chunks no pod refers to holds it exclusively.

### Host shares

`init.shares` adds 9P devices after `webpod-ws`, in its order, for host processes (`hostExec`): `webpod-home` (`/root`, kept in OPFS under `webpod-home/<podId>` with the Web Lock `webpod:home:<podId>`, root directory 0700; in memory when another tab holds it) and `webpod-tmp` (`/tmp`, in memory, gone with the Worker, root directory 1777, at most 512 MiB of file contents: `{ id: "webpod-tmp", maxBytes }` in `init.shares` sets it, ENOSPC past it; small files kept inline add at most 64 MiB). An image declares the ones its boot snapshot was taken with (`webpod-build build --share`, build.json `shares`; the Vite plugin passes them): their devices are attached whether `hostExec` is on or not, so the snapshot's device layout matches, and the SDK mounts them in the guest only with `hostExec`. The Worker adds them itself: at init it reads the build.json next to `imageUrl` (waiting for it at most 1.5 s longer than for the volumes) and serves the shares it declares first, in its order, then the others `init.shares` names; a build.json that is missing or late leaves `init.shares` as it is, with an info line. A share is opened at its first 9P request or host session: a pod that never mounts it creates nothing in OPFS. Shares serve the guest and host sessions only: no page port, no inotify replay of host changes in the guest, not in disk or memory snapshots (a resumed guest mounts them again). With `hostExec` the guest's own `/tmp` is the share too: 9P is slower than tmpfs, which programs that make many temporary files (compilers and the like) notice.

`webpod-trees` (an image that declares it: its boot snapshot has the device) is the read-only trees of host processes (`hostExec.tree`, `pod.hostExec.addTree`) for the guest, docs/design/agent-protocol.md "Read-only trees in the guest": `tree-add` hands the Worker a tree's SharedArrayBuffer (not copied), each tree over the ones before (a later one's entry at a path over an earlier one's, directories merged), served by a 9P2000.L server of its own (`src/trees.js`): owner root, the trees' modes, the time of the tree's addition, every change EROFS. Its volume has no mount point (`trees: true`): the SDK mounts it in the guest with the first tree for it. No host sessions, no page port, nothing in storage or snapshots.

`webpod-tools` (an image that declares it; host-only pods of the Vite plugin) is the origin's store of wpm's tool packages, docs/design/tool-store.md: each package once, in OPFS `webpod-tools/<hex>/` (the hex of its tarball's sha512), served read-only by a 9P2000.L server of its own (`src/tools.js`) to the guest and host sessions, at `/run/webpod/tools` (`mountPoint`, `tools: true`: no page port). A process publishes a tarball by writing it into `.incoming/`: its last close answers once this Worker checked and unpacked it (Web Lock `webpod:tools:publish:<hex>`), or with the reason it did not. An entry this Worker served is held from eviction (`webpod:tools:use:<hex>`, shared) while it lives. With an ephemeral init without the origin's caches, or without OPFS, it has no store (`.webpod-store.json` says `writable: false`).

Unix sockets and FIFOs work on them in the guest as on tmpfs (bind, connect, mkfifo). A unix socket reaches the other side when the agent has `host-unix` (`docs/design/agent-protocol.md` "Host unix sockets": the agent binds a host process's listener's path in the guest, and connects a host process to a guest program's socket); without it a host process cannot connect to a guest's socket file, nor the other way. `flock` locks between guest processes; the server grants every `Tlock`, so a guest's and a host process's locks do not exclude each other.

## Test

```sh
npm run build -w @webpodjs/sdk && ./build.sh
node test/browser.mjs chromium # also firefox, webkit (needs playwright)
```

The test page plays the engine: it formats rings in a SharedArrayBuffer, drives both disks and the 9P share, uses the PodFs port, then restarts the Worker and checks persistence.
