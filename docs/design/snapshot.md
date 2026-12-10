# Memory and boot snapshots

Status: implemented with route (c) (section 1): engine side (QMP channel, shared guest RAM, the ignore-shared patch), host side (`webpod_fs::snapshot`, FS Worker), PodHost orchestration (`Pod.boot({ engine: { snapshot } })`, `pod.snapshot({ memory: true })`), build-time boot snapshots (`webpod-build snapshot`) and their import. Disk snapshots: [storage.md](storage.md), "Snapshots". This note covers RAM + device state, which is what turns the ~10 s cold boot into a resume.

## Goal

`Pod.boot()` resumes a machine that was saved "booted, agent ready" instead of booting Linux. Target: < 1 s from `boot()` to a usable agent on a warm cache, a few seconds on a cold one. The same mechanism gives `pod.snapshot({ memory: true })` for user snapshots of a running pod.

## 1. Chosen route (c): shared guest RAM read and written by the host

Guest RAM is one contiguous region of the engine's wasm memory (the `pc.ram` RAMBlock in the SharedArrayBuffer). With `-object memory-backend-ram,share=on` and the `x-ignore-shared` migration capability the migration stream skips RAM (a ~3 line engine patch relaxes 8.2's named-file check under emscripten), so:

- **Save**: QMP `stop` -> the host reads RAM straight from the SAB in fixed-size chunks, skips zero chunks, stores the rest in the content-addressed store (manifest as for disks) -> QMP `migrate file:/tmp/dev.state` (device + CPU state only) -> the host reads that file from MEMFS -> `cont`.
- **Restore**: engine started with `-incoming defer` -> the host writes every non-zero chunk into the RAM region of the SAB (no stream) -> device state into MEMFS -> QMP `migrate-incoming file:...` -> run. Chunks may arrive while others download, but all must be in place before `migrate-incoming` (no userfault).
- Engine side: a `qmp` device class (ring chardev + `-mon mode=control`), the guest RAM block (`ram` in the `channels` message or a later `ram` message, [host-engine.md](host-engine.md)), the ignore-shared patch. Host side: RAM capture and fill, binding checks. Agent/SDK: section 3, `Pod.boot({ snapshot })`.
- Validated with native QEMU 8.2: boot with the `webpod-root` EROFS image and an ext4 data disk, `drop_caches`, save, resume in a fresh QEMU in 0.47 s with guest and disk state intact. Device + CPU state is 461 KB (127 KB zstd). Non-zero RAM is 40 MB of 256 MB, 24 MB with `init_on_free=1` (6.4 MB zstd -3), so boot snapshots use `init_on_free=1` and `drop_caches` before saving.

- Host side implemented (`webpod_fs::snapshot::{snapshot_ram, restore_ram, check_binding}`, FS Worker `snapshot-memory` / `memory-snapshot-check` / `restore-memory`): chunks are stored lz4-compressed (2.6x on guest RAM; `ruzstd` was as large and 6-8x slower). With the real 256 MiB RAM image of the native run (29.8 MB non-zero in 256 KiB chunks), filling RAM from the local snapshot store takes 325 ms (Chromium, OPFS), 483 ms (Firefox, OPFS), 413 ms (WebKit, IndexedDB); saving 0.8 / 1.9 / 0.75 s.

Section 1b and the QEMU-version options in section 6 are kept as the record of the alternatives that were not taken.

## 1b. Alternative: QEMU migration to a file, `mapped-ram` layout

- Use QEMU's file migration (`migrate file:/snap`, `-incoming file:/snap`, QEMU >= 8.2) with the `mapped-ram` capability (QEMU >= 9.0): every RAM page lives at a fixed offset of the file (RAM block offset + page offset), zero pages are not written (the file is sparse), device state follows the RAM. That layout is exactly what the chunk store wants: chunks of the file are stable across saves (a page always lands in the same chunk), zero regions cost nothing, and the same `Manifest` + `LazyImage` machinery distributes it from a CDN.
- Under emscripten the file is a file of the engine's virtual FS. Saving: QEMU writes it (MEMFS or a custom FS node), then the engine Worker hands its bytes to the host (transfer or ring), which chunks it. Restoring: the engine reads the file through a custom emscripten FS node whose reads are served by the host from the chunk store (no second full copy), or, first version, the host materialises the file in MEMFS before `-incoming`.
- No postcopy: it needs userfaultfd, which does not exist here. Restore is a precopy-style full load, but only of the pages that were non-zero when saved (tens of MB for "agent ready", out of a 512 MiB guest), streamed while QEMU reads.
- Compression: RAM compresses 3-4x. Chunks are stored zstd-compressed (in OPFS and on the CDN); the manifest hashes the uncompressed chunk. Decompression in the FS/engine Worker.

## 2. What a snapshot is bound to

A memory snapshot is only valid on exactly the same virtual machine. Its metadata records, and `memory-snapshot-check` / `restore-memory` compare against what the host is about to boot, these binding keys (`webpod_fs::snapshot::BINDING_KEYS`). **This section is the specification**: PodHost (`snapshotBinding()` in `packages/sdk/src/host/binding.ts`) and `webpod-build snapshot` (`crates/webpod-build/src/binding.rs`) both implement it and are tested against the shared vectors in [snapshot-binding-vectors.json](snapshot-binding-vectors.json) (inputs: engine manifest, the host's boot message, the engine's QEMU arguments for it; outputs: the layout and every value below).

Inputs: `manifest` is `engine-manifest.json`, `boot` the boot message the host sends the engine ([host-engine.md](host-engine.md): `memory`, `cpus`, `kernelCmdline`, `devices`), `args` the QEMU arguments the engine builds for it (`buildArgs(boot)` of the engine's `qemu-args.js`; the host can import that module, it has no side effects in a page).

| key | value | why |
|---|---|---|
| `engine` | `<manifest.engine or "qemu-wasm">@<build.commit>+<build.wasm>` (`manifest.build` = `{ commit, wasm }`, wasm = sha256 of the module); a string `build` is used as is; tools only, without `build`: `sha256:` + the first 16 hex digits of the wasm module's sha256 | vmstate formats and `qemu-args.js` change between builds |
| `machine` | the `-machine` value of `args` (today `pc,memory-backend=webpod.ram`) | machine type, RAM backend |
| `cpus` | `boot.cpus` (default 1), decimal | |
| `ram` | guest RAM in bytes, decimal, from `boot.memory` as `qemu-args.js` reads it (`"512M"`, `"1G"`, or a number of MiB) | |
| `devices` | sha256 (hex) of the device layout, below | virtio device state refers to the PCI layout |
| `kernel` | `<kernel.vmlinux>+<kernel.initramfs>` (`manifest.kernel`, sha256 hex of each); a string `kernel` is used as is; tools only, without it: the sha256 of the `-kernel` and `-initrd` files of `args`, joined by `+` | the code in RAM |
| `cmdline` | the `-append` value of `args` (the engine's default command line and `kernelCmdline`), spaces replaced by `+` | |
| `cpu` | the `-cpu` value of `args` (today `qemu64,+ssse3,+sse4.1,+sse4.2,+popcnt`); only when `args` has `-cpu`: engines before 0.1.2 have neither, and a key both sides lack matches | the CPUID the guest kernel and programs chose their code paths by |
| `image` | root image manifest id (added by the FS Worker) | the guest page cache holds root disk blocks |

All values are printable ASCII without spaces, at most 256 bytes. The FS Worker normalizes what it is given the same way (any other character becomes `+`), both when it saves a snapshot and when it compares, so a caller passing a raw command line still matches.

The device layout is one line per device of the host's device table (`boot.devices`), in table order, joined by `\n` (no trailing newline): `console`; `agent name=<name>`; `blk serial=<serial> ro=<0|1> bs=<blockSize, default 4096>`; `9p tag=<id>`; `net mac=<mac> mtu=<mtu, default 65520>`. QMP devices, slots, ids, sizes and ring capacities are left out (the root image is bound by `image`; the data disk only has to be at least as large as the snapshot's). PodHost's default table (console, agent, qmp, `webpod-root`, `webpod-data`, then the workspace share and the NIC when present) gives:

```
console
agent name=org.webpod.agent
blk serial=webpod-root ro=1 bs=4096
blk serial=webpod-data ro=0 bs=4096
9p tag=webpod-ws
net mac=52:54:00:12:34:56 mtu=65520
```

Any mismatch, or any failure while loading, falls back to a cold boot (and the SDK reports why). The data disk snapshot taken with a memory snapshot is restored with it; for boot snapshots it is the ext4 the initramfs formatted during the snapshot boot.

## 3. State outside QEMU

| Piece | Handling after resume |
|---|---|
| 9P `/workspace` | fids live in the FS Worker, not in the guest RAM: boot snapshots are taken before `/workspace` is mounted, and the host has the agent mount it after the resume. Memory snapshots save the 9P session (`P9Server::save_session`: msize, every fid with its inode, owner, open state, the listing `Treaddir` continues from and xattr transfers in progress) as their `p9` volume, taken with the workspace dump in one step; the dump keeps files unlinked while open. `init.restore` restores the dump with the session's open inodes pinned and the session itself, so the resumed guest's fids, open files and directory listings go on as they were (`memory-restored.workspaceSession: true`; the host does not mount again). Snapshots without a `p9` volume (older ones) get a fresh session: the host mounts `/workspace` again. |
| 9P requests in flight | none may be saved: a request lives in the FS Worker and the engine's 9p device, not in guest RAM, so one answered after the save would be lost with the old engine and the resumed guest would wait for it forever (`fsfreeze` does not cover 9P). While the VM is stopped the device takes no new request from the virtqueue (those stay in guest memory, saved with the RAM, and are taken when the VM runs again, after a restore too) and completes the ones in flight, counted as `p9_inflight` in the engine stats (v4, offset 136). After `stop` the host waits for 0 (with a timeout) before saving the device state and the 9P session; saving earlier fails (`pre-save failed: virtio-9p`) and leaves the VM paused for a retry. |
| agent channel | virtio-serial port state is restored; the host side is new: the host sends `Resume`, the agent drops the old session and says `Hello` again, and the host skips bytes up to that `Hello` ([agent-protocol.md](agent-protocol.md)). |
| network | host NetStack starts fresh; the guest keeps its address. Use a fixed address/MAC for boot snapshots (or answer the DHCP renew with the same lease). No TCP connections exist at the snapshot point. |
| clock | guest wall time is stale: after the agent's `Hello` the host sends `Reseed`, and the agent sets the clock from it (`clock_settime`). |
| entropy | every pod resumed from one snapshot starts with the same RNG state: `Reseed` also carries fresh random bytes, which the agent mixes in (`RNDADDENTROPY`), and virtio-rng is attached. Mandatory for security. |
| CA, env | unaffected (installed at runtime after `Hello`, as today). |

## 4. Boot snapshots at build time

`webpod-build snapshot <image> --engine <engine dist>` (`crates/webpod-build/src/snapshot.rs`) makes the snapshot with native QEMU 8.2 on **the engine's own command line**: it runs the engine's `buildArgs` (`qemu-args.js`, else `engine-args.js` or `engine-worker.js` with a `self` shim) under node for the pod's default device table (section 2, plus a `qmp` device and, unless `--no-net`, the NIC), then swaps only the backends:

| engine argument | native |
|---|---|
| `-object memory-backend-ram,id=webpod.ram,...,share=on` | `memory-backend-file`, same id and options, `mem-path=` a file in `/dev/shm` |
| `-chardev webpod,id=wpN,...` | `-chardev socket,id=wpN,path=...,server=on,wait=off` (console, agent, QMP) |
| `-drive...,file.driver=webpod,file.channel=wpN,...` | same options, `file.driver=file,file.filename=` root.erofs or data.img |
| `-L /pack/`, `-kernel`, `-initrd` | the engine's packaged files (`webpod-guest.data`), extracted (qboot, `vmlinux`, `initramfs.cpio`; `-bios qboot.rom` is resolved in that directory) |
| `-device virtio-9p-webpod-pci,...` | `-fsdev local` on an empty read-only directory + `-device virtio-9p-pci` with the same id, bus, addr and `mount_tag` (identical vmstate: the wasm device's vmsd is named `virtio-9p`) |
| `-netdev webpod,id=N,...` | `-netdev hubport,hubid=0,id=N`: a port on an otherwise empty hub. Not the user network, whose `slirp` vmstate section the wasm engine cannot load; the guest has no DHCP lease when the snapshot is taken (udhcpc keeps asking), and gets one from the net Worker within about a second of the resume |

The guest does not mount the 9p share at boot: the host has the agent mount it after `Hello` (cold boot) or `Resume` (snapshot), so the snapshot holds no 9P state (and QEMU's virtio-9p, which blocks migration while its export is mounted, can take it).

Everything else (device order, `virtio-rng-pci`, ids, `-append`) is kept, so the PCI layout and the RAM block names match the wasm engine, and the firmware and option ROMs (migrated as RAM blocks) are the engine's own files. It then waits for "agent ready" (the agent's `Hello`), runs `sync` and `drop_caches` on the console (or, with `--warmup CMD`, runs CMD and keeps the page cache it filled: each image's `warmup` in [webpod-images](https://github.com/webpodjs/webpod-images)), copies up and reads the CA bundles the agent appends the pod CA to right after a resume (in the snapshot: the CA install after a resume takes ~0.3 s instead of ~0.5 s), stops, saves the device/CPU state with `x-ignore-shared`, copies the RAM file sparsely and checks the snapshot by resuming it once in a fresh native QEMU, where it also sends the agent a `Resume` and waits for its new `Hello`, then has it mount the 9P shares, as PodHost does (the workspace, `webpod-home`, `webpod-tmp`), and looks at the overlay root on the console. On Linux that resume runs with its RAM under userfaultfd (`crates/webpod-build/src/touch.c`, preloaded into QEMU): QEMU's RAM is an empty shmem file whose pages are read from `ram.img` as the guest first touches them, and logged in that order. The RAM's pack (`ram.img.wpz`) then holds those chunks' bytes first, in the order of their first touch (`webpod_fs::image::pack_in_order`; the format is the same, and older FS Workers read it as before). An import, which reads a pack in its order, gets what a resume needs first: for `node-fast` that is 129 of 396 chunks, 8.2 MB of its 26.8 MB pack. `boot.json`'s `ram.hot` gives the count and the bytes. userfaultfd needs root or `vm.unprivileged_userfaultfd=1`. touch.c does not use `UFFD_USER_MODE_ONLY`, which works without them, because it would leave QEMU's own reads into guest RAM (its `preadv` of disk and 9P data) to fault in pages of zeros. Without userfaultfd, or without a C compiler for touch.c (macOS), webpod-build warns and keeps the pack in chunk order (`ram.hot` 0), and a self-check that fails with touch.c is run again without it: the order never fails an image build. The agent's port stays connected from boot to save (and from start to check): the guest must see the host side open, as the browser engine's ring always is. A snapshot taken after the host side closed resumes with an agent that never answers. Output in `<image>/boot/`:

| file | content |
|---|---|
| `boot.json` | binding (section 2), the `boot` message used, the device layout, file names, sizes, manifest ids, the device state's sha256, timings |
| `ram.img` + `ram.img.wpim` | guest RAM (sparse) and its chunk manifest |
| `data.img` + `data.img.wpim` | the data disk as left by the snapshot boot (ext4 formatted by the initramfs) |
| `devstate.bin` | device + CPU state (the migration stream without RAM) |

Base image, 256 MiB, `init_on_free=1`: agent ready after 2.7 s, 9 s for the whole command; 25.7 MB of non-zero RAM, 3.9 MB of data disk, 507 KB of device state.

**Resumes in the wasm engine** (QEMU 8.2.0; native is 8.2.2): with the engine's demo page (`engines/qemu-wasm/demo`) as the host (`-incoming defer`, fill RAM, device state into MEMFS, `migrate-incoming`), the guest continues where it was saved: files written before the snapshot are there, the overlay root is mounted, the shell answers and the agent sends its `Hello` again. Restore took 0.92 s in Chromium (engine start 0.24 s, RAM fill 0.57 s) and 1.6 s in Firefox (engine start 1.05 s). In WebKit the migration completes and the tty echoes, but the guest is too slow to answer within 30 s (the WebKit engine speed issue). The previous native layout did not resume: it lacked `virtio-rng-pci`, put the disks before `virtio-serial-pci` (different PCI addresses), named the RAM backend `ram0` and used the host's firmware.

## 5. Distribution and resume path

`<image>/boot/` is published next to the image. On a pod's first boot:

1. FS Worker `fetch-boot-snapshot { url, name }` imports it into the pod's snapshot store (`SnapshotStore.importBoot`): it fetches `boot.json` and the two manifests, downloads only the distinct non-zero chunks the store lacks over HTTP Range, verifies each chunk against its manifest hash and the device state against `boot.json`'s sha256, and records the binding as the snapshot's metadata (`kind: "boot"`). From the packed files (`ram.img.wpz` / `data.img.wpz`, [storage.md](storage.md); `webpod_fs::snapshot::import_packed`) the missing chunks are read as their pack ranges, which are back to back for a fresh import (zero chunks take no room in a pack): requests of up to 1 MiB, 4 at a time, the next one asked for as each comes in. Without a pack, from the raw files (`import_volume`: index-consecutive chunks per request). The RAM's chunks stay in memory for `prefetch-memory` and are stored only after the resume (`persistRam`, a few at a time, from 3 s after `restore-memory`, or before anything reads RAM chunks from the store): writing ~100 MB of chunks to OPFS was most of an import. An import that has taken 5 s (a slow network: the writes wait for nothing there) stores each range's RAM chunks as it arrives instead, so that one cut short (the page closed, a stalled download) leaves them to the next one, which downloads only the rest. A second import downloads only `boot.json`, the manifests and the device state. The SDK's request is a download: it fails when the FS Worker's downloads make no progress for `engine.downloadStallMs` (default 30 s), not after a request's 30 s (27 MB at 0.45 MB/s took 60 s, and the pod booted cold).
   With an engine that restores RAM lazily (its manifest's `features` has `lazy-ram`; the SDK then sends `lazy: true`) and a pack in the order a resume touches it (`ram.hot`), the import leaves the RAM out: it downloads the data disk and the device state, and the RAM comes in as the guest runs ("Lazy RAM restore" below).
2. `memory-snapshot-check` against the engine's actual binding; any mismatch -> cold boot.
3. FS Worker `restore { name }` (or `init.restore`) before the engine attaches: the data disk gets the snapshot's ext4 (the pod's data disk must be at least as large).
4. Engine started with `-incoming defer`; the host attaches the devices first (QEMU reads the disks before machine init is done, and announces the RAM only then); `restore-memory` fills the RAM (or, for a RAM left out of the import, gives the FS Worker its place and the engine's lazy state) and returns the device state; the host writes it into the engine's MEMFS and runs `migrate-incoming`, then `cont`.
5. The agent reconnects; the host sends `Reseed` (clock + entropy) and `Mount` (`/workspace`).
6. On any error: cold boot, `pod.bootMode = "cold"` with the reason.

Variants of an image's boot snapshot of other guest RAMs (`boot-<ram>/` next to `boot/`, `webpod-build snapshot --ram`; webpod-images builds `boot-384m/` for `node-fast` and `node`) are snapshots of their own, each with its binding; `bootSnapshot` as an array lists them, and the SDK reads each one's `boot.json` and takes one: the one of `memory` when the app gives it, else on a constrained device the one of the least memory, else the first. The pod's snapshot store keeps the one taken as `boot`: a device takes the same each time.

SDK: `Pod.boot({ engine: { bootSnapshot: "<image>/boot/", fs: factory } })` does 1-5 when the FS Worker's `volumes` reply says `dataFresh` (the data disk was never written): the pod's first boot; with `bootSnapshotResume: "always"`, every boot. A later boot whose snapshot is complete in the store (`boot-snapshot-ready`: an import of the same `boot.json` downloaded nothing, or its RAM was stored since) skips step 1, which reads the whole RAM back before the devices attach: `restore` only, and `prefetch-memory` reads the RAM while the devices attach (headless Chromium, `node-fast`: attached 1.65 -> 0.5-0.7 s, resumed 1.8 -> 1.2-1.45 s; WebKit: attached 2.3 -> 0.6-1.0 s, resumed 2.5 -> 1.8-2.4 s). It reads `boot.json` first and takes memory, vCPUs and `kernelCmdline` from its `boot` message when the caller left them to their defaults (on every boot, so the machine keeps matching); the binding check is restore-memory's. A failure anywhere cold boots with a fresh FS Worker.

That read back of the RAM (`prefetch-memory`, `LoadedRam::load`) keeps 64 chunk reads going ahead of the one it decodes (`BlobStore::get_each`: the browser reads while the FS Worker decodes), decodes each with lz4 as it comes and has the browser compute its SHA-256 (WebCrypto's `digest`, off the wasm thread), compared with the manifest's once all are read; a corrupt chunk is discarded and the read fails, as before. `node-fast` 0.3.4's RAM (390 chunks, 39 MB stored, 99 MB decoded; fs-worker e2e `ONLY=prefetchram`, persistent profiles, headless): Chromium 0.8 -> 0.4-0.47 s, WebKit 1.4 -> 0.85-0.88 s, Firefox 0.85-0.95 -> 0.53-0.57 s. Before, the reads went 16 at a time with the decoding between them, and the SHA-256 in wasm was about half of it (0.37 s in Chromium, 0.51 s in WebKit). What was left was the reads (each file's bytes come to the FS Worker's own thread) and lz4, hence RAM packs (below).

**RAM packs.** `prefetch-memory` reads a RAM from its pack where the store has one: one file of its distinct non-zero chunks' stored bytes, `webpod-snapshot-chunks/packs/<manifest id>` in OPFS (beside the chunks' shards, shared by the origin's pods as they are; key `packs/<id>`, `webpod_fs::snapshot`'s `ram_pack`). It is read whole as the browser's ArrayBuffer and each chunk copied out of it in turn (nothing of it all in wasm memory), decoded and its SHA-256 checked as above: `node-fast`'s RAM in Chromium 0.28-0.30 s, WebKit 0.33-0.36 s, Firefox 0.38-0.40 s (same benchmark, the same runs with `PACK=0`, chunk by chunk: 0.39-0.41, 0.74-0.78, 0.49-0.54 s). A pack is a cache of the chunks, which stay the store's own: a RAM read chunk by chunk (`prefetchRam`), or one `importBoot` imported, gets its pack once the pod is up, after `persistRam` (`packRam`, when the devices are quiet), written from the chunks' files as they are (one Blob of them after the header and index, which the browser copies: a stream's writes where chunks are written so, else one sync access handle's with the header last), unless the origin has no room for it (`room_for`) or a chunk is not stored. One that is missing, cut short (no header: it is written last) or not this RAM's is read past: the chunks are read one by one. One whole but wrong (a chunk that does not decode, or whose hash differs) is deleted as well, for one to be written again. An import (`LoadedRam::assemble`) reads the chunks the store has one by one, not the pack: it finds a chunk cut short (iOS 18) and downloads it again. The shared sweep (`gc_shared_chunks`) deletes the packs whose RAM no pod's snapshot has, with the chunks. IndexedDB stores keep none. Storage: the pack's bytes once per RAM per origin (39 MB for `node-fast`'s); on WebKit a stream's file costs its bytes (its few writes counted at most 2.5 times until WebKit measures again), a sync access handle's the next power of two above them (64 MiB), where the chunks' 390 files cost 1 MiB each when sync access handles write them.

| Offset | Field |
|---|---|
| 0 | magic `"WPRP"` |
| 4 | u32 version = 1 |
| 8 | u32 chunk count `n` (the manifest's distinct non-zero chunks, in the order of their first index) |
| 12 | u32 reserved, 0 |
| 16 | 32-byte manifest id (the SHA-256 of the manifest's encoding) |
| 48 | per chunk, 48 bytes: its 32-byte hash, u64 offset in the pack, u32 stored length, u32 reserved |
| 48 + 48 n | the chunks' stored bytes, each as its chunk file has it (a codec byte, raw or lz4, then the data) |

The node image's warmed boot snapshot (26 MB packed, 89 MB of RAM), fs-worker e2e (`BOOT_DIR=...`): import 3.0 / 6.8 s (Chromium / Firefox) before the pack ranges and deferred RAM storage, 1.3 / 1.7 s after (WebKit 1.7 s); with 50 ms per request (`LATENCY_MS=50`), 57 -> 21 requests to the server, 5.4 -> 3.8 s before the deferral. restore-memory without a separate prefetch: 1.3 s -> 0.07 s. A new pod of webpod-examples' mini-ide is ready 3.2-3.5 s after the page loads in Chromium (was 6.8-7.5 s) and 4.3-4.4 s in Firefox.

**Lazy RAM restore.** An engine whose manifest lists `lazy-ram` in `features` (QEMU-Wasm from 0.5: `src/system/webpod-ram.c`, `src/include/qemu/webpod-lazy-ram.h`, `patches/0011-lazy-ram.patch`) runs a resumed guest before all of its RAM is in. A first boot from a boot snapshot then waits, before the resume, only for the data disk and the device state (0.8 MB for `node-fast`, against its 26.8 MB RAM pack); the RAM comes in while the guest runs, in the pack's order (what a resume touches first: section 4's touch order), a chunk the guest waits for ahead.

- **Both ways negotiated.** The SDK asks for it (`fetch-boot-snapshot`'s `lazy`) only of an engine whose manifest has `lazy-ram`. The FS Worker leaves the RAM out of the import only for a snapshot whose pack is in touch order (`boot.json`'s `ram.hot.chunks` > 0); it imports the others whole, and so does an FS Worker without it. The engine announces its lazy state with the RAM (the `ram` message's `lazy`, its offset in the engine's memory; host-engine.md). `restore-memory` with `lazyOffset` restores lazily where that state's chunk size and count fit the snapshot; else, and without `lazyOffset`, the RAM is imported then and restored whole. An engine whose RAM is restored whole never waits: its state is never armed.
- **The engine's waits.** The lazy state has a bit per 256 KiB chunk of the guest's RAM, which the FS Worker sets once it has written the chunk in place (from its own thread: no thread of the engine takes part, so a waiting vCPU or main loop holds nothing it needs), and a bit per chunk the engine waits for. QEMU waits for a chunk at the two places a host pointer to guest RAM is taken: a TLB fill (`tlb_set_page_full`: every access of guest code, and the code that is translated) and the accesses that bypass the TLB (`qemu_map_ram_ptr`, `qemu_ram_ptr_length`: page table walks, device DMA, virtio's ring caches, the device state's load). A chunk stays in once it is in, so an entry made after its wait needs no check. Once the whole RAM is in the state is disarmed, and a TLB fill costs a load and a branch more. A wait posts its chunk (its bit, `demand` bumped, a futex wake), posts it again every second, and ends the engine with an error after 30 s without it, or at once once the FS Worker has given up (`failed`): the pod's engine exits with `{ reason: "error", message }` (`guest RAM chunk 183 was not loaded within 30 s`), never a silent hang.
- **The FS Worker.** From the data disk's restore on (the engine is starting), it downloads the RAM chunks the store lacks in the pack's order: one request at a time at low priority, of about a second at the rate the last one came at (256 KiB to 8 MiB, 1 MiB first), read as it comes, each chunk checked against the manifest and handed on as soon as all of its bytes are in. Requests side by side share the link, and the one holding what the guest touches next comes in last: with 4 of 512 KiB at a time, a chunk the guest waited for in one of them took up to 1.9 s at 10 Mbit/s. Until `restore-memory` gives the RAM's place the chunks are kept; there, zero chunks are in already (an engine's new RAM is zero), and the chunks the store has and those that came in are written at once. A chunk the engine waits for that no request holds yet is asked for at high priority with the chunks after it in the pack, up to 256 KiB (the guest's next touches are often there), 4 such requests at a time at most; one that the order's request holds waits for it (asked for again as well, it took 20% more bytes at 10 Mbit/s, and the guest was up no sooner). Each chunk is written once, never over what the guest may have written since. Once all are in: `ram-loaded` (the SDK's timeline `ram loaded (<ms> ms, <waits> waits, <s> s waited)`), the chunks are stored and the pack written as after a full import, and the boot snapshot is complete in the store. A load with no progress for 30 s, or a range that failed 3 times: `ram-failed` with why, and the engine's waits end. A pod stopped before its RAM is all in stores what came in, but the snapshot is not complete in the store: the next boot imports the rest. `snapshot-memory` during a load waits for its end.
- **Poison** (tests: `init.lazyRamPoison`): the chunks not in yet hold a pattern (0x9b5a3c71) until they come in, and each is checked as it comes in: one that does not hold it any more was written by an access the engine let through (`ram-loaded`'s `poisonViolations`, and a warning). A read of such a chunk gets the pattern instead of the guest's data, which the guest's own checks then see. CI: the engine's boot test (`demo/boot-test.mjs --snapshot --lazy`, Chromium) restores a snapshot lazily with poison, one chunk every 20 ms, and checks that the guest's files in RAM are intact (`md5sum -c` of 8 MB in its tmpfs), that its accesses waited and that no chunk was written before it was in; the FS Worker's e2e (`ONLY=lazyram`) covers the load, the waits' order, a failed one and the fallbacks in the three browsers.
- **Measured** (staged-boot.md has the table, against a cold boot): `node-fast`'s first boot in Chromium with `hostExec`, its guest up at 10 Mbit/s 22.8–27.4 s after the page loaded instead of 35.4 s, at 2 Mbit/s 121.7 s instead of 168.5 s; unthrottled 4.0 s as before (4.2 s). Once the RAM is in, the guest runs as fast as on an engine without it: guest-arith's e2e (a cold boot and node runs) took 57.3–57.9 s against 58.4–59.2 s, and CPU-bound work in a resumed guest (a shell loop, node's arithmetic, page touches of a 256 MB buffer, gzip of 16 MB; two runs of three each, the first round left out) was within 5% each way (27.6 / 13.1 / 3.6 / 8.4 s against 27.6 / 12.8 / 3.6 / 8.9 s).

Earlier, the base image's boot snapshot served locally (fs-worker e2e, `BOOT_DIR=...`):

| | Chromium | Firefox | WebKit (IDB) |
|---|---|---|---|
| import, packed: 6.6 MiB downloaded (31.7 MiB raw) | 0.99 s | 2.4 s | 0.83 s |
| data disk restore (worker start + 256 MiB disk) | 0.60 s | 0.45 s | 0.14 s |
| RAM fill (256 MiB, 25.6 MB non-zero) | 0.46 s | 0.54 s | 0.43 s |

Restoring a disk no longer writes its zero chunks: `BlockDevice::write_zeroes` clears the whole device first (OPFS truncates the file, IndexedDB deletes a key range, memory fills), so only the snapshot's non-zero chunks are written (data disk restore: 1.76 s -> 0.60 s in Chromium).

Boot snapshot chunks are stored once per origin (`webpod-snapshot-chunks`, [storage.md](storage.md) "Snapshots"): another pod of the same image downloads only `boot.json`, the manifests and the device state (node image: 0.4 MB instead of 27.4 MB), and its import reads the RAM back from storage (decompressed and verified, as a download is: 0.7 s in Chromium, 1.1 s in WebKit for 104 MB) while it imports the rest.

## 6. Questions settled by route (c)

Route 1b and its variants raised these questions; route (c) answered or removed them:

1. File migration with `mapped-ram` in the emscripten build: not needed. Route (c) migrates only device and CPU state (`x-ignore-shared`), into the engine's MEMFS.
2. A custom emscripten FS node for the incoming file: not needed; the device state is small enough to write into MEMFS whole.
3. Guest RAM as a single `SharedArrayBuffer` region filled directly: yes, that is route (c).
4. Snapshots made by native QEMU loaded by the wasm build: yes, for boot snapshots (section 4).

**QEMU version**: the pinned ktock/qemu-wasm is QEMU 8.2; `mapped-ram` arrived in 9.0. Options:
- (a) Backport the `mapped-ram` series (migration/ram.c, file channel, savevm; about 30 patches, a few thousand lines with conflicts in ram.c) into the engine fork. Most faithful, but a maintenance burden until the fork moves to >= 9.0.
- (b) Proposed at the time: keep 8.2's plain file migration and post-process on the host. Save with the VM stopped (stop-and-copy: every page appears once), parse the stream (header, config section, the RAM section's page records `addr|flags` with ZERO / PAGE / CONTINUE, then device sections), store RAM pages at fixed offsets per RAM block (sparse, zero pages dropped) and the device sections as one blob. On restore the host synthesises a valid incoming stream while QEMU reads: header, RAM block list, one PAGE record per non-zero page (destination RAM starts zeroed, so zero pages need not be sent), the device sections verbatim, EOF. No QEMU change; about 500 lines on the host, tied to 8.2's stream format (covered by the build id binding and a round-trip test).

Route (c) needs neither: it works with QEMU 8.2's plain file migration and a small engine patch.

## 7. Measurements

The resume and import times are in sections 1, 4 and 5. Not yet measured systematically: snapshot sizes for every image and a resume time split into download / decompress / QEMU load / device reconnect on the three browsers.
