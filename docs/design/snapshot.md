# Memory and boot snapshots

Status: draft for review with lark (engine) and kite (agent/SDK). Disk snapshots are implemented
(`docs/storage.md`, "Snapshots"); this note covers RAM + device state, which is what turns the
~10 s cold boot into a resume.

## Goal

`Pod.boot()` resumes a machine that was saved "booted, agent ready" instead of booting Linux.
Target: < 1 s from `boot()` to a usable agent on a warm cache, a few seconds on a cold one. The
same mechanism gives `pod.snapshot({ memory: true })` for user snapshots of a running pod.

## 1. Chosen route (c): shared guest RAM read and written by the host

Decided with lark and delta. Guest RAM is one contiguous region of the engine's
wasm memory (the `pc.ram` RAMBlock in the SharedArrayBuffer). With
`-object memory-backend-ram,share=on` and the `x-ignore-shared` migration capability the
migration stream skips RAM (a ~3 line engine patch relaxes 8.2's named-file check under
emscripten), so:

- **Save**: QMP `stop` -> the host reads RAM straight from the SAB in fixed-size chunks, skips
  zero chunks, stores the rest in the content-addressed store (manifest as for disks) -> QMP
  `migrate file:/tmp/dev.state` (device + CPU state only) -> the host reads that file from MEMFS
  -> `cont`.
- **Restore**: engine started with `-incoming defer` -> the host writes every non-zero chunk into
  the RAM region of the SAB (no stream) -> device state into MEMFS -> QMP
  `migrate-incoming file:...` -> run. Chunks may arrive while others download, but all must be
  in place before `migrate-incoming` (no userfault).
- Engine side: a `qmp` device class (ring chardev + `-mon mode=control`), `{ramOffset,
  ramSize}` published with the channels, the ignore-shared patch. Host side (ada): RAM capture
  and fill, header binding checks. Agent/SDK (kite): section 3, `Pod.boot({ snapshot })`.
- Validated with native QEMU 8.2: boot with the
  `webpod-root` EROFS image and an ext4 data disk, `drop_caches`, save, resume in a fresh QEMU
  in 0.47 s with guest and disk state intact. Device + CPU state is 461 KB (127 KB zstd). Non-zero
  RAM is 40 MB of 256 MB, 24 MB with `init_on_free=1` (6.4 MB zstd -3), so boot snapshots use
  `init_on_free=1` and `drop_caches` before saving.

- Host side implemented (`webpod_fs::snapshot::{snapshot_ram, restore_ram, check_binding}`,
  FS Worker `snapshot-memory` / `memory-snapshot-check` / `restore-memory`): chunks are stored
  lz4-compressed (2.6x on guest RAM; `ruzstd` was as large and 6-8x slower). With the real
  256 MiB RAM image of the native run (29.8 MB non-zero in 256 KiB chunks), filling RAM from the
  local snapshot store takes 325 ms (Chromium, OPFS), 483 ms (Firefox, OPFS), 413 ms (WebKit,
  IndexedDB); saving 0.8 / 1.9 / 0.75 s.

Routes (a) and (b) below are kept as the record of the alternatives.

## 1b. Alternative: QEMU migration to a file, `mapped-ram` layout

- Use QEMU's file migration (`migrate file:/snap`, `-incoming file:/snap`, QEMU >= 8.2) with the
  `mapped-ram` capability (QEMU >= 9.0): every RAM page lives at a fixed offset of the file
  (RAM block offset + page offset), zero pages are not written (the file is sparse), device state
  follows the RAM. That layout is exactly what the chunk store wants: chunks of the file are
  stable across saves (a page always lands in the same chunk), zero regions cost nothing, and
  the same `Manifest` + `LazyImage` machinery distributes it from a CDN.
- Under emscripten the file is a file of the engine's virtual FS. Saving: QEMU writes it (MEMFS
  or a custom FS node), then the engine Worker hands its bytes to the host (transfer or ring),
  which chunks it. Restoring: the engine reads the file through a custom emscripten FS node whose
  reads are served by the host from the chunk store (no second full copy), or, first version,
  the host materialises the file in MEMFS before `-incoming`.
- No postcopy: it needs userfaultfd, which does not exist here. Restore is a precopy-style full
  load, but only of the pages that were non-zero when saved (tens of MB for "agent ready", out
  of a 512 MiB guest), streamed while QEMU reads.
- Compression: RAM compresses 3-4x. Chunks are stored zstd-compressed (in OPFS and on the CDN);
  the manifest hashes the uncompressed chunk. Decompression in the FS/engine Worker.

## 2. What a snapshot is bound to

A memory snapshot is only valid on exactly the same virtual machine. Its header records, and a
restore compares:

| Field | Why |
|---|---|
| engine build id (`engine-manifest.json`) | QEMU vmstate formats change between builds |
| machine type, CPU model, vCPUs, RAM size | part of the migration stream's assumptions |
| device table hash (classes, slots, rings, MACs, sizes) | virtio device state refers to them |
| kernel + initramfs hashes, kernel cmdline | the code in RAM |
| root image manifest id | the guest page cache holds root disk blocks |
| data disk snapshot id | the guest holds an ext4 mount of it (dirty pages, journal state) |

Any mismatch, or any failure while loading, falls back to a cold boot (and the SDK reports why).
The data disk snapshot taken with a memory snapshot is restored with it; for boot snapshots it is
the freshly formatted ext4 (a few MB with `lazy_itable_init`).

## 3. State outside QEMU

| Piece | Handling after resume |
|---|---|
| 9P `/workspace` | fids live in the FS Worker, not in the snapshot: boot snapshots are taken before `/workspace` is mounted; the agent mounts it after resume (new agent message). User memory snapshots save the P9Server fid table with the workspace dump. |
| agent channel | virtio-serial port state is restored; the host side is new: the agent sees a reconnect (it already handles host disconnects) and the host replays `Hello`. |
| network | host NetStack starts fresh; the guest keeps its address. Use a fixed address/MAC for boot snapshots (or answer the DHCP renew with the same lease). No TCP connections exist at the snapshot point. |
| clock | guest wall time is stale: the agent sets it from the host on `Hello` (`clock_settime`). |
| entropy | every pod resumed from one snapshot starts with the same RNG state: the host sends fresh random bytes on `Hello` and the agent mixes them in (`RNDADDENTROPY`), and virtio-rng is attached. Mandatory for security. |
| CA, env | unaffected (installed at runtime after `Hello`, as today). |

## 4. Boot snapshots at build time

`webpod-build snapshot <image> --engine <engine dir>` boots the image to "agent ready" and saves
the snapshot next to the image (`boot.snap` + `.wpim` + header). Generation:

- **Headless Chromium running the wasm engine** (first version): bit-identical engine, so the
  migration stream is guaranteed compatible. Slower, but CI-friendly with Playwright.
- Native QEMU (same source, same machine and devices) would be faster; TCG state depends on the
  guest architecture, not the host, so it may be compatible, but our ring backends would need
  native builds. Evaluate later.

The "ready" point: the agent sends a `Ready` notification after its `Hello`; the generator then
quiesces (guest idle, `sync`), saves, and checks the snapshot by resuming it once.

## 5. Distribution and resume path

1. `Pod.boot()` fetches the image's `boot.snap.json` header; if it matches (section 2) the FS Worker
   restores the data disk snapshot and the engine starts with `-incoming`, its snapshot file
   served by the host from `LazyImage` over `boot.snap` (prefetch list = all non-zero chunks,
   in file order, so the download streams at full speed).
2. On `resumed` the host reconnects devices and the agent; the agent resyncs clock and entropy,
   mounts `/workspace`.
3. On any error: cold boot, `pod.bootMode = "cold"` with the reason.

## 6. Open questions

1. Does file migration + `mapped-ram` work in the emscripten build (pthreads, MTTCG)? Which of
   our devices lack vmstate (ring chardev/netdev/blk, 9p transport)?
2. Can a custom emscripten FS node back the incoming file (reads served by the host), or is
   MEMFS materialisation required for a first version?
3. Is the wasm-built guest RAM a single `SharedArrayBuffer` region we could fill directly
   (zero-copy restore) instead of going through the migration stream?
4. Can the native build of the same QEMU produce snapshots the wasm build loads?
5. **QEMU version**: the pinned ktock/qemu-wasm is QEMU 8.2; `mapped-ram` arrived in 9.0. Options:
   - (a) Backport the `mapped-ram` series (migration/ram.c, file channel, savevm; about 30
     patches, a few thousand lines with conflicts in ram.c) into the engine fork. Most faithful,
     but a maintenance burden until the fork moves to >= 9.0.
   - (b) **Proposed first**: keep 8.2's plain file migration and post-process on the host. Save
     with the VM stopped (stop-and-copy: every page appears once), parse the stream (header,
     config section, the RAM section's page records `addr|flags` with ZERO / PAGE / CONTINUE,
     then device sections), store RAM pages at fixed offsets per RAM block (sparse, zero pages
     dropped) and the device sections as one blob. On restore the host synthesises a valid
     incoming stream while QEMU reads: header, RAM block list, one PAGE record per non-zero page
     (destination RAM starts zeroed, so zero pages need not be sent), the device sections
     verbatim, EOF. No QEMU change; about 500 lines on the host, tied to 8.2's stream format
     (covered by the build id binding and a round-trip test).

## 7. Measurements to take first

Size of a "agent ready" snapshot (non-zero RAM pages) for base/node/python images, compressed
size, resume time split into download / decompress / QEMU load / device reconnect, on the three
browsers.
