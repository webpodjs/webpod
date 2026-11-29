# webpod engine <-> host ABI (draft v1)

Status: **draft for review**. Implemented in `crates/webpod-abi`.

## Goals

- The emulation engine (QEMU-Wasm first, a Rust JIT later) and the Rust device backends
  (`webpod-virtio`, `webpod-net`, `webpod-fs`) are separate Wasm modules, usually in separate
  Workers, built from separate source trees (GPL engine, Apache-2.0 host). They share nothing but
  `SharedArrayBuffer` regions and this specification.
- The data plane never goes through `postMessage`: payloads move through lock-free rings in shared
  memory and peers are woken with `Atomics.notify` only when they actually sleep. `postMessage` is
  used for setup (handing over the `SharedArrayBuffer`s and the device table) and lifecycle only.
- Every layout is specified in bytes, little-endian, so the C (QEMU) and TypeScript sides can be
  written without Rust.

## Two integration modes

| | Channel mode | Virtqueue mode |
|---|---|---|
| Who runs the virtio transport and queues | the engine (e.g. QEMU's own `virtio-net-pci`, `virtio-serial`) | the host (`webpod_abi::virtqueue::SplitQueue`) |
| What crosses the boundary | device payloads: Ethernet frames, console bytes, block requests | guest RAM access, queue configuration, doorbells, interrupts |
| Engine work | a small backend per device class (QEMU netdev / chardev / block driver) that reads and writes rings | expose RAM + forward MMIO/PCI queue registers and kicks |
| Used by | **QEMU-Wasm, phase 1** | Rust JIT engine; QEMU later if vhost-style offload pays off |

Device backends are written against payload-level interfaces (a frame source/sink, a byte stream,
a block request queue). In channel mode those are fed directly by rings; in virtqueue mode a
generic adapter in `webpod-virtio` pops chains from `SplitQueue` and feeds the same interfaces.
So `webpod-net` only ever sees Ethernet frames and never depends on which mode the engine uses.

## SPSC message ring

One ring carries messages in one direction between exactly one producer and one consumer. A
bidirectional channel is two rings. Region layout (64-byte aligned; offsets in bytes):

| Offset | Field | Written by |
|---|---|---|
| 0 | `magic` = `0x47525057` (`"WPRG"`) | creator |
| 4 | `version` = 1 | creator |
| 8 | `capacity`: data area size, power of two, 64 B.. 1 GiB | creator |
| 64 | `head`: total bytes ever written, wrapping u32 | producer |
| 128 | `tail`: total bytes ever read, wrapping u32 | consumer |
| 192 | `consumer_waiting` flag | both |
| 196 | `producer_waiting` flag | both |
| 256 | data area (`capacity` bytes) | |

`head`, `tail` and the flags are 32-bit words accessed with atomics (`Atomics.load/store` on an
`Int32Array`, `__atomic_*` in C). They sit on separate 64-byte lines to avoid false sharing.

**Records.** `u32 len` followed by `len` payload bytes, padded to a multiple of 4. Records never
wrap. If a record does not fit between the write position and the end of the data area, the
producer writes `len = 0xFFFFFFFF` (PAD) there and places the record at offset 0. The largest
payload is `capacity / 2 - 4`, which guarantees it fits in an empty ring.

**Producer.** `free = capacity - (head - tail)`. If the record (plus any padding skip) fits, write
the payload and length, then store `head` (release / SeqCst). Then atomically exchange
`consumer_waiting` with 0; if it was 1, `Atomics.notify(head)`.

**Consumer.** Load `head` (acquire). If it differs from `tail`, read the length at `tail`; on PAD
skip to the start of the data area. Process the payload in place, then store
`tail += 4 + pad4(len)`. Exchange `producer_waiting` with 0; if it was 1, `Atomics.notify(tail)`.

**Sleeping.** A consumer that finds the ring empty stores `consumer_waiting = 1`, re-checks
`head`, and only if still empty waits on the `head` word (`Atomics.waitAsync` in a
Worker that must stay responsive, `Atomics.wait` in a dedicated thread). A producer that finds the
ring full does the same with `producer_waiting` and `tail`. The flag-then-recheck order (all
SeqCst) makes a lost wake-up impossible; peers that are busy polling never pay for `notify`.

In Rust: `Ring::init` / `Ring::attach`, `Producer::try_push` / `try_reserve` + `Grant::commit`
(zero-copy), `Consumer::try_pop` + `Message::release`, and `prepare_wait` on both halves. The
functions return whether a notify is needed; the caller performs it (the crate is `no_std` and
does not assume a threading model).

## Payloads in channel mode

| Device class | Ring direction | Message payload |
|---|---|---|
| net | engine -> host, host -> engine | one Ethernet frame, no virtio-net header |
| console | engine -> host, host -> engine | a chunk of bytes; messages carry no framing meaning |
| block | engine -> host requests, host -> engine completions | to be specified with (request id, op, sector, length; data in a separate shared buffer) |
| vsock | engine -> host, host -> engine | to be specified with |

## Virtqueue mode

- **Guest memory**: `webpod_abi::GuestMemory` (`read`, `write`, `fence`). `SliceMemory` covers RAM
  in the backend's own address space; a JS-backed implementation covers RAM in the engine's
  `SharedArrayBuffer`.
- **Queues**: the engine forwards each queue's `size/desc/avail/used` as `QueueConfig` when the
  driver sets `queue_enable`. `SplitQueue` implements virtio 1.x split queues: chain walking with
  indirect tables, `VIRTIO_F_EVENT_IDX`, `NO_INTERRUPT`/`NO_NOTIFY`, and full validation of
  guest-controlled data (loops, bad indices, readable-after-writable, overruns are errors, never
  panics or unbounded loops).
- **Doorbells and interrupts**: 16-byte `webpod_abi::msg::Msg` records over a ring pair (`kind`,
  `device`, `queue`, `value`): `QueueNotify`, `DeviceStatus`, `DeviceReset` engine -> host;
  `QueueInterrupt`, `ConfigInterrupt` host -> engine.

## Setup (control plane)

At boot the host creates one `SharedArrayBuffer` per ring (or one buffer with several 64-byte
aligned regions), formats it, and sends the engine Worker a device table over `postMessage`:
`[{ slot, class: "net" | "console" |..., mode: "channel" | "virtqueue", rx, tx }]`. The exact
message shape belongs to `webpod-host` and will be fixed with the first end-to-end boot.

## Open questions for review

1. Block devices in channel mode: data in a second shared buffer (zero copy, needs an allocator)
   or inline in ring messages (simpler, one copy)? Proposal: inline for MVP, measured by.
2. Should net frames keep the 12-byte virtio-net header (checksum/GSO offload metadata)? Dropping
   it is simpler; keeping it enables TSO with smoltcp later.
3. Ring capacity defaults: proposal 1 MiB for net and block, 64 KiB for console and doorbells.
