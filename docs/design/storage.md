# webpod storage

Status: implemented in `crates/webpod-fs`. Browser parts live in `webpod_fs::web` and run in the FS Worker.

## Disks seen by the guest

Each pod gets two virtio-blk disks:

| Disk | virtio-blk serial | Content | Host backend |
|---|---|---|---|
| root | `webpod-root` | base image, **EROFS**, read-only | `LazyImage`: HTTP Range + OPFS chunk cache |
| data | `webpod-data` | **ext4**, read-write, persistent | `OpfsBlockDevice` (IndexedDB fallback) |

Guest init (initramfs) contract:

1. Find the disks by serial (`/dev/disk/by-id/virtio-webpod-root`, `...-webpod-data`), not by probe order.
2. `mount -t erofs -o ro <root> /lower`.
3. If `<data>` has no ext4 superblock (fresh pod: the device reads as zeros), run `mkfs.ext4 -q -E nodiscard,lazy_itable_init=1,lazy_journal_init=1 <data>`. The data disk is sparse on the host; untouched blocks cost nothing.
4. `mount -t ext4 -o noatime,discard <data> /data`; `mkdir -p /data/upper /data/work`.
5. `mount -t overlay overlay -o lowerdir=/lower,upperdir=/data/upper,workdir=/data/work /newroot` and switch root. Writes anywhere in the root filesystem now persist and do not use guest RAM.

`discard` on the data disk lets the host truncate the OPFS file after deletions at its tail. WRITE_ZEROES and DISCARD are supported by `BlkServer`.

## Host side

```text
engine ring ──blk requests──► BlkServer::handle_batch ──► BlockDevice::submit (merging, barriers)
                                                           ├─ LazyImage (root)
                                                           └─ DataDevice (data)
```

- Channel-mode request format: [abi.md](abi.md), "Block requests"; codec `webpod_abi::blk`. Large reads and writes may pass their data by descriptor: [blk-indirect.md](blk-indirect.md).
- `BlockDevice::submit` merges contiguous requests into one backend call. On OPFS this matters: each `FileSystemSyncAccessHandle` call costs ~0.5 ms in Chromium (1024 x 4 KiB writes: 494 ms one by one, 14.5 ms merged).
- `web::PodVolumes::open(&VolumeSpec)` opens both disks for a pod id.

### OPFS layout (per origin)

| Path | Content |
|---|---|
| `webpod-pods/<pod_id>/data/<i>` | data disk: chunk `i` (4 MiB), created when first written |
| `webpod-pods/<pod_id>/data.img` | data disk of pods created before chunked disks (one sparse file; kept as is) |
| `webpod-chunks/<hh>/<sha256>` | base image chunks, shared by all images and pods |
| `webpod-snapshots/<pod_id>/` | the pod's snapshots: `index`, `manifests/<id>` (and `chunks/<sha256>` of pods from before) |
| `webpod-snapshot-chunks/<hh>/<sha256>` | snapshot chunks (data disk, workspace, RAM, device state), shared by all pods |
| `webpod-pods/<pod_id>/boot-snapshot.key` | the key (the published `boot.json`) of the boot snapshot complete in the pod's snapshot store; `boot-snapshot.hot`: of the one whose hot set is (0.5.1, [snapshot.md](snapshot.md)). Where OPFS cannot hold them, in the snapshot store's `values/` |
| `webpod-tools/<hex>/` | wpm's tool packages, one entry per tarball (the hex of its sha512), shared by all pods ([tool-store.md](tool-store.md)) |
| `webpod-ws/<pod_id>/` (`webpod-home/<pod_id>/`: a host share) | the workspace: its metadata log `meta.a`, `meta.b`, and `blobs/<ino>`, one object per file past the inline limit; with packs (`workspace.packs`, [workspace-packs.md](workspace-packs.md)) the log in `meta2.a`, `meta2.b`, the guard in `meta.*` and small files in `packs/<n>` |

The image chunk cache only saves downloads, and gives way to the pods' files: an `ENOSPC` anywhere in the FS Worker stops new chunks for five minutes (another one starts it again) and removes cached ones, least recently cached first, other images' (an older release's) before the current one's, never the 128 the FS Worker read last nor its image's boot profile (an offline boot needs them), and the write that hit it (the data disk's, a workspace object's or the metadata log's) is tried again once. Where `estimate()` tells what the disk holds (Chromium, Firefox, WebKit with a small quota and `createWritable`) no chunk is cached while less than a tenth of the quota (32 to 256 MiB) is free. One tab removes at a time (Web Lock `webpod:chunks:evict`), another tab's write waiting for it (10 s at most) before it tries again; a chunk removed is downloaded again when next read, so not offline.

Browsers count an OPFS file at its full length against the quota, whatever was written into it, and mkfs.ext4 writes up to the end of the disk: a disk in one sparse file costs its whole size as soon as it is formatted (Chromium even refuses writes past about 1 GiB in some profiles). So the data disk is one file per 4 MiB chunk (`web::OpfsChunkedDevice`): chunks never written do not exist and read as zeros, a discard or write-zeroes covering a chunk deletes its file, one reaching a chunk file's end truncates it, and the quota used follows what the guest wrote (a freshly formatted 2 GiB ext4 disk: about 20 MiB for the whole origin). Up to 64 sync access handles stay open, least recently used closed first.

Without OPFS sync handles (`web::opfs_sync_supported()` false) the data disk goes to IndexedDB database `webpod-pod-<pod_id>` (64 KiB sparse chunks) and base image chunks are not cached persistently (in-memory LRU only). A pod whose disk is in OPFS (a chunk in `webpod-pods/<pod>/data/`, or `data.img`: a listing, no sync access handle) does not: when the OPFS probe or the disk's open fails, each is tried again every 250 ms for 5 s (Safari refuses sync access handles now and then, under load or while the page that held them goes), then init fails (`pod "<id>": its data disk is in OPFS, which refused its sync access handles for 5 s: not opened, and nothing in it changed`). Before 0.4.3 the disk then went to IndexedDB, blank: the boot snapshot was restored into it and the pod's own disk was left unused. The workspace's and the host shares' stores (`meta.a` there) are probed again the same way before they open in memory. The other way round, with OPFS working, a pod without a disk in OPFS whose disk IndexedDB holds (`webpod-pod-<id>`, made at a boot where OPFS failed, with chunks in it) opens that one, not a blank disk in OPFS that the boot snapshot would be restored into. It stays there: a move to OPFS would copy the whole disk at a boot, with room for both meanwhile. IndexedDB's databases are known by `indexedDB.databases()`, which makes none: where it is missing (Firefox before 126) such a disk cannot be found, and the disk is a new one in OPFS, as before 0.4.4. The snapshot store goes by the same rules: OPFS refusing while it holds the pod's snapshots (`webpod-snapshots/<pod>/index`) is probed again, then the call fails, and with OPFS working, the snapshots IndexedDB holds (`webpod-snapshots-<pod>` with an index) while OPFS has none are opened there. The workspace and the shares never go to IndexedDB: in memory, they keep nothing to be found later.

### Multiple tabs

`PodVolumes::open` takes the Web Lock `webpod:pod:<pod_id>` (exclusive, `ifAvailable`). If another tab or worker holds it, `OnConflict::Fail` returns an error and `OnConflict::Ephemeral` opens the pod with an in-memory data disk (`PodVolumes::ephemeral == true`); the SDK should say that changes will not be saved. OPFS sync handles are exclusive anyway, so a second writer can never corrupt the volume. The shared `/workspace` is different: the tab holding it serves it to the pod's other tabs ([workspace-fs.md](workspace-fs.md) §4).

### Listing and deleting a pod's storage

`Pod.listStorage` and `Pod.deleteStorage` (`packages/sdk/src/storage.ts`) work on this layout from the page, by pod id, without an FS Worker:

- A pod has storage when `webpod-pods`, `webpod-snapshots`, `webpod-ws` or `webpod-home` has a directory of its id, or IndexedDB a database `webpod-pod-<id>` or `webpod-snapshots-<id>` (where the browser lists them: `indexedDB.databases()`). It is in use while a tab or worker holds or waits for one of its locks (`navigator.locks.query()`). Its size adds up the sizes of its files in those directories, a `getFile()` each.
- A deletion takes the pod's locks first, exclusively and in the order its FS Worker takes them: `webpod:pod:<id>` (data disk), `webpod:ws:<id>` (workspace), `webpod:home:<id>` (home share). One that is held, or that another tab waits for (a tab of the pod queued to take its workspace over), is `EBUSY`, unless the caller waits. Holding them, it removes the four directories of the id, `webpod-net/<caKey>.ca.pem` (the pod CA, keyed by `BootOptions.persist`: the pod id by default) and the two databases. A boot of the pod meanwhile, in another tab, finds them taken, as when another tab has the pod ("Multiple tabs", above). An FS Worker releases its locks as it stops (`pod.dispose()`), before it answers `stopped`, so a deletion right after a dispose finds them free.
- The origin's shared stores stay: `webpod-snapshot-chunks` (snapshot chunks and RAM packs), `webpod-chunks` (the image cache) and `webpod-tools` (wpm's packages: `Pod.listSharedStorage` and `Pod.deleteSharedStorage`, [tool-store.md](tool-store.md)). The sweep (`gcShared`, below) removes the chunks no pod's snapshot refers to any more; a sweep that reads the pod's index while it is being removed fails to read it and deletes nothing that time.
- In an execution origin the pods' storage is the frame's partition ([deploy.md](../deploy.md), "Storage in an execution origin"): the app's `Pod` asks the frame (`storage.list`, `storage.delete` on its control port; a frame opened for the call is removed after it, and an abort of the wait goes over a port). A frame from before these ops answers `UNSUPPORTED`.

### Ephemeral pods

An FS Worker whose init has `ephemeral` (`true`, or `{ maxBytes?, cache? }`; `BootOptions.ephemeral`) keeps nothing of its pod:

- The data disk is the sparse memory device (`dataBackend: "memory"`, no `webpod:pod:<id>` lock).
- The workspace is `WorkspaceFs.openMemory`: the same server in memory, with no `webpod:ws:<id>` lock and no other tabs (no `BroadcastChannel` holder or client).
- The host shares (`webpod-home` too) are in memory. `maxBytes` caps the workspace's and `$HOME`'s file contents (`ENOSPC` past it).
- The snapshot store is `SnapshotStore.openEphemeral`, an `AnyBlobStore` registered for the pod id, which the volumes' and the workspace's own snapshot and restore calls get too. Its index and manifests are in memory. Its chunks go to the origin's shared store (`webpod-snapshot-chunks`), or with `cache: false` into memory as well.
- The boot snapshot's import goes there, its RAM is copied from the import's memory at `restore-memory` and then dropped (no `persistRam`, no RAM pack), and no `boot-snapshot.key` is written.
- Holding chunks the sweep cannot see (it reads the pods' indexes in OPFS), the FS Worker holds `webpod:snapshot-chunks` shared while it lives and does not sweep itself. Sweeps run once it is gone.
- With `cache: false` the image's chunks skip the chunk cache as well (`BlockVolumes.open`'s `chunkCache`): the pod writes nothing to the origin's storage, and downloads the image's chunks and the boot snapshot again at each boot.
- The init's reply says so (`ephemeral.pod: true`, `data` and `workspace` `"memory"`), which the SDK checks.

The SDK adds no persist name (the pod CA is the boot's) and keeps the pod's preview ids for the page's life only.

### Storage that does not answer

WebKit's storage of a site left inconsistent (its website data deleted in part, as Safari's settings can do for one site) may never settle some calls: OPFS, IndexedDB, Web Locks. The FS Worker tracks its calls (`packages/fs-worker/src/storage-watch.js`). In its init, the OPFS probe and the pod's lock give up after `storageTimeoutMs` (10 s; `web::storage_stalled()` then says what did not answer), any other call of an init step after 15 s; what the step opens then is in memory, and so is what opens after it: the data disk (`SparseMemoryDevice`: only what is written, a 2 GiB disk too), the workspace and the host shares (`ephemeral` `"stalled"`), without snapshots. A warning names the call and says to clear the site's data. A call that stops answering after init is reported at 20 s (a warning, `storage-stalled`: the SDK fails a boot in progress with it). The net Worker gives the pod CA's load from OPFS 10 s too, then makes one for this boot.

### Storage the browser cleared

A browser may clear a pod's storage without the app asking: Safari's tracking prevention (ITP) deletes a cross-site execution origin's script-written storage in every partition, as a site the user never interacts with as a first party ([deploy.md](../deploy.md), "Storage in an execution origin"), and a user may clear a site's data. The pod then boots empty, and inside its FS Worker that cannot be told from its first boot: nothing is left to see. The app's page can tell, since its own storage stays:

- **The FS Worker's word.** Its init reply's `ephemeral.fresh` (`pod.backend.storage.fresh`) is true when every store of the pod it opened from the origin's storage was new: the data disk never written and not restored (`dataFresh`), the workspace without a log (`WorkspaceFs.fresh`: its open made a new root). It is false when one of them held data or another tab held it (the data disk `"locked"`, the workspace `"shared"` or `"locked"`), and unset when none was opened from storage (an ephemeral pod, everything in memory). All of them new, not one: an app that adds a data disk or a workspace to a pod that has storage gets no alarm.
- **The app's note.** After each boot, `Pod.boot` in the app's page (`packages/sdk/src/storage-registry.ts`) notes in its own localStorage where the pod has storage: the key `webpod-storage:<origin>/<name>`, its value `{ "since": <ms>, "seen": <ms> }` (when that storage was first seen, when a boot last found it). `<origin>` is where the pod's storage is: the execution origin's (its versioned paths share it; another execution origin is another storage, noted apart), or the page's own. `<name>` is the pod's persist name (`BootOptions.persist`), or else its pod id (the FS Worker's `init.podId`). One key per pod: tabs that boot different pods never write over each other's.
- **Lost.** A boot with `fresh` true while the pod's entry is there sets `pod.backend.storage.lost` to that entry (`{ since, seen }`), logs a warning (`engine.onLog`, else `console.warn`) and notes the pod again from that boot on, so the next boot is a normal one. `fresh` true without an entry is a first boot, noted; `fresh` false updates `seen` (and notes a pod from before the note).
- **Tabs.** A second tab of the pod finds its stores there (opened, or held by the first tab): `fresh` false. Of two tabs that open a lost pod, only the first reports it. A takeover opens the stores as they are.
- **What keeps no note.** The execution origin's frame (`exec/frame.ts` turns it off: its storage is the one that goes), an ephemeral pod, a pod whose stores are all in memory, an FS Worker from before 0.4.4 (no `fresh`), a context without localStorage (or one that refuses it: nothing noted, nothing reported).
- **Deleting.** `Pod.deleteStorage(id, { executionOrigin })` removes the entries of the id and of `caKey` once it has deleted the storage, and so does `pod.dispose({ deleteStorage: true })` with the pod's own; the next boot is a first one. Storage deleted without the SDK (devtools, the site's data cleared) is reported lost, as it is. Clearing the app's own site data clears the notes with it: a pod in the page is not reported then.
- **A warning first.** In WebKit (`AppleWebKit` without `Chrome`, `Chromium` or `Edg` in the user agent: Safari, and every browser on iOS and iPadOS), `bootRemote` (`exec/client.ts`) warns, once per page and execution origin, when a pod that keeps its storage (not `ephemeral`) boots in an execution origin that is not the app's site (`checkSite`: `other` or `unsure`), and names the ways out: an execution origin on the app's site, or `executionOrigin: false`.

**The Storage Access API** (evaluated, not done). A cross-site frame's `document.requestStorageAccess()` asks for its unpartitioned storage. It does not answer the deletion:

- **A gesture in the frame.** The call needs a user's activation in the frame itself. The execution origin's frame is hidden (0 by 0, `aria-hidden`) and runs no UI: it would have to show a button over the app's page, or the app would hand it a click, which a frame cannot take from its parent.
- **A first-party visit first.** WebKit grants it only to a site the user has interacted with as a first party (otherwise the promise rejects without a prompt): the user would first have to open the execution origin in a tab of its own and act there. That visit is what keeps its storage from the deletion anyway.
- **Cookies, not the rest.** WebKit's grant is for cookies; the other storage the pods use (OPFS, IndexedDB, Web Locks) stays the frame's partitioned storage. Chromium's `requestStorageAccess({ all: true })` gives a handle to more of it (IndexedDB, locks, `getDirectory`), Chromium only, and Chromium does not delete a frame's storage that way.
- **The deletion's clock.** Whether a grant counts as the interaction that WebKit's deletion asks for was not measured.

A same-site execution origin (`Pod.allowSameSiteExecutionOrigin`) is a site the user interacts with whenever they use the app, with no prompt: the deployment docs recommend it for pods that must persist in Safari.

### Persistence and quota

`web::persist()` (window only: call it from the page), `web::persisted()`, `web::storage_estimate()` -> `(usage, quota)`. How each browser charges OPFS files against the quota, and the layout that follows from it: [opfs-quota.md](opfs-quota.md).

### Export / import

`copy_device(src, dst, chunk)` copies a volume sparsely (all-zero chunks are skipped), e.g. data disk -> in-memory image -> blob download, and back into a fresh pod. File-level export (tar) needs the guest and belongs to the agent.

## Base images

An image is a block image blob plus a manifest (`<blob>.wpim`, format in `crates/webpod-fs/src/image/manifest.rs`): a SHA-256 per fixed-size chunk, zero chunks marked. Build the manifest with:

```sh
cargo run -p webpod-build -- manifest rootfs.erofs --chunk-size 262144
```

Host both files on any static server or CDN with Range support and CORS. A first boot downloads only the chunks the guest reads, in runs of up to 4 MiB; each chunk is verified before use and cached by hash, so a second boot downloads nothing and images that share chunks share cache entries. The cache only saves downloads: a chunk it cannot read or keep (a full origin, or a full disk, where OPFS refuses a new directory or file with NotFoundError) is fetched and served all the same (`rootStats().cacheFailures` counts them). What has to be kept fails instead when there is no room: a data disk write (EIO to the guest's block device), a workspace file or a snapshot (ENOSPC when the origin's estimate says it is full, else EIO).

### Packed images (transport compression)

`webpod-build build` (and `snapshot`, `pack`) also writes `<blob>.wpz`: the blob's distinct non-zero chunks, each raw-deflate compressed on its own (stored as is when that saves less than 1/8), behind an index (format in `crates/webpod-fs/src/image/packed.rs`: per chunk its offset, stored length and codec; repeated chunks share one copy). The manifest, the image id and the chunk cache are those of the uncompressed image: the FS Worker reads `<blob>.wpz` when it is published (`init.packedUrl`, default `<imageUrl>.wpz`; `false` to never), fetching the index with the first read and runs of consecutive stored chunks in one range request, inflates the chunks (`miniz_oxide`) and `LazyImage` verifies their hashes as before. Without a pack, or with one that does not match the manifest, it reads the blob (`stats`: `packed`, `packFallback`, `transferredBytes` next to `fetchedBytes`). EROFS itself stays uncompressed: decompression in the guest costs CPU on every boot (+2.2-3.0 s for a cold `node -e 1`), the transport compression costs it once in the FS Worker, natively fast, before the chunk is cached.

| image | blob (unique chunks) | `.wpz` (deflate level 6) |
|---|---|---|
| base | 8.1 MB | 3.5 MB (43%) |
| python | 54.1 MB | 17.7 MB (33%) |
| node | 174.7 MB | 60.5 MB (35%), packed in 7.8 s |
| boot snapshot RAM (base, 256 MiB) | 27.5 MB | 6.3 MB (23%) |
| boot snapshot data disk | 3.9 MB | 33 KB |

### Snapshots

`webpod_fs::snapshot`. A pod snapshot is a named set of volume manifests in the pod's snapshot store, OPFS `webpod-snapshots/<pod>/` (`index`, `manifests/<id>`) with the chunks in `webpod-snapshot-chunks/<hh>/<sha256>`, or IndexedDB database `webpod-snapshots-<pod>` (`index`, `manifests/<id>`, `chunks/<sha256>`, and the boot snapshot's keys in `values/`, 0.5.1) where OPFS does not work:

- **data**: the data disk, cut into 256 KiB chunks (the WPIM manifest format of base images). The FS Worker wraps the disk in `Tracked`, so a snapshot rereads only the chunks written since the previous snapshot or restore; chunks already stored are shared between snapshots.
- **workspace**: a dump of the `/workspace` inode store (metadata record + file contents), chunked the same way.

Each volume is crash-consistent: its request queue is paused while it is copied (ext4's journal recovers the data disk like after a power cut; the agent can additionally freeze `/data`). Restore discards and rewrites the volumes and is only allowed before the engine attaches (`init.restore` or the `restore` message). Snapshots record the root image's manifest id and a restore refuses one taken on another image unless forced, because the data disk holds the overlay's upper layer. Deleting a snapshot frees chunks no other snapshot uses. Export writes one tar (`webpod-snapshot` record, manifests, distinct chunks) and returns a `File` (OPFS) or an in-memory `Blob` (IndexedDB); import verifies every manifest id and chunk hash before indexing. Messages: [fs-worker README](../../packages/fs-worker/README.md).

With OPFS, the pods of an origin store each chunk once: a second pod booting from the same boot snapshot downloads only `boot.json`, the manifests and the device state, and reads its RAM back from the store while the rest is imported (node image: 0.4 MB instead of 27.4 MB, 40 MB more storage instead of 81 MB; with 40 ms and 100 Mbit/s per request, its boot takes 1.8 s instead of 4.5-4.9 s in Chromium, 2.4 s instead of 3.2 s in WebKit; served locally, about the same). A chunk is written whole or not at all where `createWritable` is used (an empty file reads as absent); without it (iOS 18, and Safari and iOS since 0.3.2, whose streams each leave a copy of the file in the browser's temporary directory) it is one sync access handle write, emptied if it fails, and a write cut short can leave part of one. Every read verifies the chunk and deletes a corrupt one; a boot snapshot's import reads back the chunks the store had (RAM and data disk) and downloads the corrupt ones again, and `import-snapshot` writes them again. The pod's own `chunks/` of earlier versions stay readable and move to the shared store with the pod's next snapshot.

A pod's snapshot deletion frees nothing in the shared store at once: a sweep (`SnapshotStore.gcShared`) deletes the chunks no pod's snapshot references, reading every pod's `index` and manifests (it deletes nothing if one cannot be read). It holds the Web Lock `webpod:snapshot-chunks` exclusively; whatever stores chunks and then the snapshot that refers to them holds it shared, so the sweep never sees chunks whose snapshot is not written yet. The FS Worker sweeps after `delete-snapshot`, a minute after `init` (`init.sweepChunksMs`) if no other pod holds the lock, and on `sweep-snapshot-chunks`; in the background it waits for its devices to be quiet before each pod and each 64 chunks, and stops when the pod stops or anything waits for the lock (a snapshot or import goes first; a later sweep finishes).

### Boot prefetch

A cold boot reads its chunks one guest request at a time. A *boot profile* lets the FS Worker download them ahead of the guest instead:

1. Boot once and ask the FS Worker for its trace (`{ type: "trace" }` -> `{ manifest, chunks }`): the root image's manifest id and the chunk indices guest reads first touched, in order.
2. `webpod-build prefetch root.erofs trace1.json [trace2.json...]` merges traces (order of first use across all of them) into `root.erofs.prefetch.json`, checking they were recorded against this exact image.
3. Publish it next to the image. On `init` the FS Worker fetches `<imageUrl>.prefetch.json` (or `init.prefetch`; `false` disables) and, if the manifest id matches, prefetches the chunks in the background in batches of 8, so guest reads are never queued behind a long download.

## Testing

`cargo test -p webpod-fs` runs the native tests. The FS Worker's browser test (`packages/fs-worker`, README "Test") plays the engine: it drives both disks and the 9P share through rings, uses the PodFs port, then restarts the Worker and checks persistence, in Chromium, Firefox and WebKit.
