# @webpodjs/fs-worker

The pod's FS Worker (`docs/host-engine.md` §4, `docs/storage.md`, `docs/design/workspace-fs.md`).
One dedicated module Worker serves:

| Device | Engine class | Backend |
|---|---|---|
| `webpod-root` | blk, read-only | lazy base image over HTTP Range + OPFS chunk cache |
| `webpod-data` | blk | persistent disk: OPFS, IndexedDB fallback |
| `webpod-ws` | 9p | shared `/workspace` (inode store on OPFS, memory fallback) |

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
  onConflict?: "fail"|"ephemeral", workspace?: false | { mountPoint?: "/workspace", uid?, gid?, msize?,
  localPaths?: ["node_modules"], // kept on the guest's data disk: hidden from the page (bind mounts)
  shareTabs?: true }, // another tab holds the workspace: served by it (src/tabs.js), else
                                    // in memory here (false; ephemeral.workspace "locked")
  prefetch?: false | url, // default <imageUrl>.prefetch.json, fetched in the background if present
  packedUrl?: false | url, // default <imageUrl>.wpz: the packed image, read instead of the blob if present
  restore?: name, force? } // restore a snapshot before serving (refused if taken on another image)
{ type: "attach", serial: "webpod-root"|"webpod-data" | id: "webpod-ws", memory, toEngine, fromEngine }
{ type: "fs-port", port: MessagePort } // transferred; page PodFs RPC (src/rpc.js); an op on a
                                         // path being replayed waits for that replay first
                                         // (src/replays.js); the "settle" op is answered once
                                         // the ops before it are done and the guest replayed
                                         // the creates and deletes so far
{ type: "stats" } // -> { type: "stats", root: { fetchedBytes, transferredBytes,
                                         // packed, packFallback?, fetchRequests, cacheHits, memoryHits } }
{ type: "trace" } // -> { type: "trace", manifest, chunks }: boot profile
{ type: "snapshot", name, meta? } // -> { type: "snapshot", info }: data disk + workspace
{ type: "restore", name, force? } // -> { type: "restored", info }: only before attach
{ type: "snapshots" } // -> { type: "snapshots", list: info[] }
{ type: "delete-snapshot", name } // -> { type: "snapshot-deleted", name, deleted }
{ type: "export-snapshot", name } // -> { type: "exported", name, file: Blob } (one tar; a File with OPFS)
{ type: "import-snapshot", file, name? } // -> { type: "imported", info }
{ type: "snapshot-memory", name, memory, ramOffset, ramSize, deviceState, meta }
                                         // -> { type: "snapshot-memory", info }: guest stopped; RAM read
                                         // from the engine memory + device state + data + workspace
                                         // with its 9P session (fids, open files, readdir positions)
{ type: "memory-snapshot-check", name, meta } // -> { ok, mismatches[] } against the binding keys
{ type: "prefetch-memory", name } // -> { type: "memory-prefetched", name, bytes }: reads the RAM
                                         // (decompressed) and device state ahead, so the next
                                         // restore-memory of name only copies; send it while the
                                         // engine starts, before it announces its RAM
{ type: "restore-memory", name, memory, ramOffset, ramSize, meta, fresh?, force? }
                                         // -> { type: "memory-restored", bytes, deviceState, workspaceSession }
                                         // (fills RAM; data/workspace come from init.restore = name;
                                         // workspaceSession: the guest's 9P session came back with
                                         // them, so /workspace stays mounted as it was, else the
                                         // host mounts it again)
{ type: "fetch-boot-snapshot", url, name } // -> { type: "boot-snapshot", info, fetchedBytes }: imports a
                                         // published boot snapshot (`webpod-build snapshot` output at url)
                                         // as snapshot name; downloads only the chunks the store lacks
                                         // (its RAM stays in memory for prefetch-memory and is stored
                                         // 3 s after restore-memory, or on stop)
// info = { name, created (ms), volumes: { data, workspace?, p9?, ram?, devstate? } (manifest ids),
// meta: { image, kind?, engine, machine, cpus, ram, devices, kernel, cmdline,... } }
{ type: "flush" } // -> { type: "flushed" }: workspace and data disk to storage
                                         // (the SDK sends it on pagehide / hidden)
{ type: "stop" }
// worker -> host
{ type: "volumes", devices: [{ serial, sizeBytes, readOnly, indirect },..., { class: "9p", id, msize, localPaths }],
  ephemeral: { data: ""|"locked"|"memory", workspace: ""|"locked"|"no-opfs"|"shared" }, dataFresh }
{ type: "ready", serial } | { type: "ready", id } | { type: "stopped" } | { type: "log", level, text } | { type: "error", message }
```

Block rings carry `webpod_abi::blk` messages (`docs/abi.md`), the 9p rings raw 9P2000.L messages.
`dataFresh`: nothing was ever written to the data disk and `init` restored no snapshot, i.e. a
new pod (a boot snapshot's disk can replace it). `indirect: true`: the worker also serves
indirect block requests, whose data it reads from and
writes to the engine memory given in `attach` (`docs/design/blk-indirect.md`).
The workspace is synced every second and on `stop`; change events are pushed to every page port
every 30 ms (`origin: "page"` events are what the SDK replays in the guest with `FsNotify`; the
guest's replay events and `*.~wp` names are left out; `dir: true` marks a directory).

## Test

```sh
npm run build -w @webpodjs/sdk &&./build.sh
node test/browser.mjs chromium # also firefox, webkit (needs playwright)
```

The test page plays the engine: it formats rings in a SharedArrayBuffer, drives both disks and the
9P share, uses the PodFs port, then restarts the Worker and checks persistence.
