# Indirect block requests: data by descriptor

Status: implemented. Host side: `webpod_abi::blk::decode_request_indirect`, `BlkServer::handle_batch_in` with an `EngineMemory`, FS Worker `setEngineMemory` and `indirect: true` in its `volumes` reply (enabled for the root and data disks). Engine side: `file.indirect` / `file.indirect-min` in `engines/qemu-wasm/src/block/webpod.c`. PodHost forwards the FS Worker's `indirect` / `indirectMin` into the blk device spec. Extends "Block requests (channel mode)" of [abi.md](abi.md) compatibly: nothing changes unless both sides opt in.

## Why

Block data travels inline in ring messages today, so every byte is copied several times and the ring capacity bounds the request size (`max_transfer` 256 KiB with the 1 MiB ring):

| | engine | host (FS Worker) |
|---|---|---|
| write | guest buffers -> `s->buf` -> ring | ring -> JS -> wasm (`BlkServer`) -> OPFS |
| read | ring -> guest buffers | OPFS / cache -> wasm -> JS -> ring |

In browser benchmarks, passing a descriptor into shared memory instead of copying through the ring is 1.4-5x faster at 64 KiB and 2.6-7x at 1 MiB; at 1.5 KiB inline is as good or better. The ring is not the bottleneck at QD >= 8 against OPFS, so the gain is CPU per byte on large sequential I/O (cold `node -e 1` reads ~50 MB of root image) and larger requests (fewer round trips), not IOPS.

Guest RAM is already in the engine's `SharedArrayBuffer` (route (c), [snapshot.md](snapshot.md)) and the FS Worker already holds that buffer (the rings live in it), so the host can read and write the guest's buffers in place:

| | engine | host |
|---|---|---|
| write | segment list -> ring | guest buffers (SAB) -> wasm -> OPFS |
| read | nothing | OPFS / cache -> wasm -> guest buffers (SAB) |

## Wire format

Request `flags` (offset 5) bit 0 = `INDIRECT`. Valid with `op` IN and OUT only. The 24-byte header is unchanged (`len` = total data bytes, a multiple of 512); instead of inline data it is followed by a segment list:

| Offset | Field |
|---|---|
| 24 | u32 `nseg`, 1..= 1024 |
| 28 | u32 reserved, 0 |
| 32 + 16 i | u64 `addr`: byte offset of segment i in the engine memory |
| 40 + 16 i | u32 `seg_len`: bytes, > 0 |
| 44 + 16 i | u32 reserved, 0 |

The segments, in order, hold the request's data: `sum(seg_len) == len`. Message size `32 + 16 nseg` (at most 16 KiB): independent of `len`.

Completion: unchanged header. For an indirect IN that succeeds, `len` is **0** and no data follows: the host has written the data into the segments before publishing the completion. The engine accepts `len == 0` exactly for indirect requests (and still rejects short inline reads).

## Rules

Engine (`block/webpod.c`):

- Uses `INDIRECT` only when the host enabled it for the device (`indirect: true` in the device spec, passed by `buildArgs` as `file.indirect=on`), only for IN/OUT longer than the threshold (`file.indirect-min`, default 64 KiB), and only when every `qiov` element lies inside an announced shared RAM block (`channels.ram` / `ram` message). Guest RAM is allocated once and never moves, so the addresses stay valid whatever the wasm memory does later. Anything else (QEMU-internal buffers, bounce buffers) goes inline as today.
- Merges adjacent `qiov` elements that are contiguous in memory before building the list.
- Keeps the segments untouched (no reuse, no free) until the completion arrives; the request coroutine already waits for it.
- With indirect enabled, raises `max_transfer` to 1 MiB; a request that cannot go indirect and is larger than the inline limit is split into inline pieces of at most 256 KiB.

Host (FS Worker, `webpod_fs` bindings; `BlkServer` is unchanged):

- Validates the header and list (`len` at most 4 MiB, `nseg` range, reserved fields 0, `seg_len > 0`, the sum, every segment inside the engine memory without overflow); any violation -> IOERR, never a panic.
- OUT: gathers the segments from the engine `SharedArrayBuffer` into one buffer (the only copy), then hands `BlkServer` an ordinary write.
- IN: lets `BlkServer` produce the data, copies it into the segments, then pushes the short completion. The ring push is a release store of the ring head after the data writes, and the engine pops with an acquire load, so the engine sees the data when it sees the completion.
- Never touches the segments after the completion is published.

Both: the guest may race with its own DMA buffers as with real hardware; that only affects its own data. The host writes only where the engine pointed, and the engine points only into guest RAM.

## Negotiation and compatibility

- Host -> engine: the device spec ([host-engine.md](host-engine.md)) gets `indirect?: boolean` for `blk`; PodHost sets it when the FS Worker supports it (an FS Worker capability in its `volumes` reply, e.g. `{ serial, sizeBytes, readOnly, indirect: true }`).
- Engine -> host: `buildArgs` ignores the field on engines without support, so the flag is never sent; hosts that do not enable it never see it. ABI v1 messages are unchanged.
- The binding of memory snapshots does not change: device state does not depend on the transport.

## Implementation

- Host: `webpod_abi::blk` codec for the segment list (fuzzed decode, a test per validation rule), `BlkServer::handle_batch_in` gathering OUT data and scattering IN data through an `EngineMemory`, FS Worker `setEngineMemory` (from `attach`) and `indirect: true` in the `volumes` reply. The fs-worker e2e test page covers 1 MiB written from three uneven pieces of "guest RAM" and read back into two others, a root image read, and a segment past the memory being refused, in Chromium, Firefox and WebKit.
- Engine: `file.indirect` / `file.indirect-min`, RAM-range check and list building in `wp_blk_submit`, `len == 0` completions, `max_transfer` 1 MiB; `buildArgs` (`engines/qemu-wasm/host/qemu-args.js`) passes the option.
- PodHost: forwards the FS Worker's `indirect` / `indirectMin` into the device spec.
- Not yet measured end to end: sequential 1 MiB reads of a cached root image inline vs indirect (Chromium, Firefox, WebKit), and a cold `node -e 1` boot.
