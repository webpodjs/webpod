# webpod engine <-> host ABI v1

Status: **v1**, implemented. Rust: `crates/webpod-abi`; TypeScript: `packages/abi`; C (QEMU-Wasm): `engines/qemu-wasm/src/chardev/webpod-ring.h`. QEMU-Wasm uses channel mode; virtqueue mode is implemented in `webpod-abi` (`SplitQueue`, `msg`) but no engine uses it yet.

## Goals

- The emulation engine (QEMU-Wasm today; the ABI leaves room for others, such as a Rust JIT) and the Rust device backends (`webpod-virtio`, `webpod-net`, `webpod-fs`) are separate Wasm modules, usually in separate Workers, built from separate source trees (GPL engine, Apache-2.0 host). They share nothing but `SharedArrayBuffer` regions and this specification.
- The data plane never goes through `postMessage`: payloads move through lock-free rings in shared memory and peers are woken with `Atomics.notify` only when they actually sleep. `postMessage` is used for setup (handing over the `SharedArrayBuffer`s and the device table) and lifecycle only.
- Every layout is specified in bytes, little-endian, so the C (QEMU) and TypeScript sides can be written without Rust.

## Two integration modes

| | Channel mode | Virtqueue mode |
|---|---|---|
| Who runs the virtio transport and queues | the engine (e.g. QEMU's own `virtio-net-pci`, `virtio-serial`) | the host (`webpod_abi::virtqueue::SplitQueue`) |
| What crosses the boundary | device payloads: Ethernet frames, console bytes, block requests | guest RAM access, queue configuration, doorbells, interrupts |
| Engine work | a small backend per device class (QEMU netdev / chardev / block driver) that reads and writes rings | expose RAM + forward MMIO/PCI queue registers and kicks |
| Used by | **QEMU-Wasm** | no engine yet (a Rust JIT engine; QEMU if vhost-style offload pays off) |

Device backends are written against payload-level interfaces (a frame source/sink, a byte stream, a block request queue). In channel mode those are fed directly by rings; in virtqueue mode a generic adapter in `webpod-virtio` pops chains from `SplitQueue` and feeds the same interfaces. So `webpod-net` only ever sees Ethernet frames and never depends on which mode the engine uses.

## SPSC message ring

One ring carries messages in one direction between exactly one producer and one consumer. A bidirectional channel is two rings. Region layout (64-byte aligned; offsets in bytes):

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

`head`, `tail` and the flags are 32-bit words accessed with atomics (`Atomics.load/store` on an `Int32Array`, `__atomic_*` in C). They sit on separate 64-byte lines to avoid false sharing.

**Records.** `u32 len` followed by `len` payload bytes, padded to a multiple of 4. Records never wrap. If a record does not fit between the write position and the end of the data area, the producer writes `len = 0xFFFFFFFF` (PAD) there and places the record at offset 0. The largest payload is `capacity / 2 - 4`, which guarantees it fits in an empty ring.

**Producer.** `free = capacity - (head - tail)`. If the record (plus any padding skip) fits, write the payload and length, then store `head` (release / SeqCst). Then atomically exchange `consumer_waiting` with 0; if it was 1, `Atomics.notify(head)`.

**Consumer.** Load `head` (acquire). If it differs from `tail`, read the length at `tail`; on PAD skip to the start of the data area. Process the payload in place, then store `tail += 4 + pad4(len)`. Exchange `producer_waiting` with 0; if it was 1, `Atomics.notify(tail)`.

**Sleeping.** A consumer that finds the ring empty stores `consumer_waiting = 1`, re-checks `head`, and only if still empty waits on the `head` word (`Atomics.waitAsync` in a Worker that must stay responsive, `Atomics.wait` in a dedicated thread). A producer that finds the ring full does the same with `producer_waiting` and `tail`. The flag-then-recheck order (all SeqCst) makes a lost wake-up impossible; peers that are busy polling never pay for `notify`.

**Untrusted peer.** Both sides validate everything the peer writes: `head - tail` must be a multiple of 4 and at most `capacity`; a PAD must not skip past `head`; `len` must be at most `capacity / 2 - 4`, and the record must end before both `head` and the end of the data area. Any violation is `RingError::Corrupt` (the ring is then dead; the host tears the device down), never a panic or an out-of-bounds access. Each side keeps its own index in a local variable and only ever writes it to shared memory, so a peer cannot move it.

**Consuming.** A popped message is consumed only by an explicit release (`Message::release` in Rust). Dropping it leaves it in the ring and the next pop returns it again; the release that frees space is the one that reports whether the producer must be notified, so no wake-up is lost.

In Rust: `Ring::init` / `Ring::attach`, `Producer::try_push` / `try_reserve` + `Grant::commit` (zero-copy), `Consumer::try_pop` (`Result<Option<Message>>`) + `Message::release`, and `prepare_wait` on both halves, which returns `Some(v)`: the word value to sleep on (read after setting the waiting flag), or `None` when the caller should retry instead of sleeping. The functions return whether a notify is needed; the caller performs it (the crate is `no_std` and does not assume a threading model).

## Payloads in channel mode

| Device class | Ring direction | Message payload |
|---|---|---|
| net | engine -> host, host -> engine | one Ethernet frame, no virtio-net header |
| console | engine -> host, host -> engine | a chunk of bytes; messages carry no framing meaning |
| block | engine -> host requests, host -> engine completions | see below (data inline) |
| agent | engine -> host, host -> engine | byte stream of the agent protocol ([agent-protocol.md](agent-protocol.md)), arbitrary chunks; framing belongs to the protocol, ring message boundaries carry no meaning. QEMU: `virtserialport name=org.webpod.agent` on a `webpod` chardev; guest path `/dev/virtio-ports/org.webpod.agent` |
| qmp | engine -> host, host -> engine | byte stream of the QEMU monitor protocol (`-mon mode=control` on a `webpod` chardev), arbitrary chunks |
| 9p | engine -> host requests, host -> engine replies | one 9P2000.L message per ring message, unchanged (`size[4] type[1] tag[2] ...`); replies are matched by tag and may come in any order. QEMU: `-device virtio-9p-webpod-pci,mount_tag=TAG,channel=ID` (`engines/qemu-wasm/src/hw/9pfs/webpod-9p.c`); the host's server is webpod-fs `WorkspaceFs` ([workspace-fs.md](workspace-fs.md)) |

### Block requests (channel mode)

Data travels inline in ring messages by default; large requests may instead pass their data by descriptor (below). Little-endian.

Request (engine -> host): 24-byte header, then data for OUT only.

| Offset | Field | Meaning |
|---|---|---|
| 0 | u32 `id` | chosen by the engine, echoed in the completion; completions may be out of order |
| 4 | u8 `op` | virtio-blk type: 0 IN (read), 1 OUT (write), 4 FLUSH, 8 GET_ID, 11 DISCARD, 13 WRITE_ZEROES |
| 5 | u8 `flags` | reserved, 0 (later: FUA, DISCARD unmap) |
| 6 | u16 | reserved, 0 |
| 8 | u64 `sector` | always 512-byte sectors, as in virtio-blk, independent of `blk_size` |
| 16 | u32 `len` | IN/OUT: data bytes (multiple of 512); DISCARD/WRITE_ZEROES: sectors; FLUSH/GET_ID: 0 |
| 20 | u32 | reserved, 0 |
| 24 | data | OUT only, `len` bytes |

Completion (host -> engine): 12-byte header, then data.

| Offset | Field | Meaning |
|---|---|---|
| 0 | u32 `id` | request id |
| 4 | u8 `status` | virtio-blk: 0 OK, 1 IOERR, 2 UNSUPP |
| 5 | 3 bytes | reserved, 0 |
| 8 | u32 `len` | data bytes that follow: request `len` for a successful IN, 20 for GET_ID, else 0 |
| 12 | data | |

A request's data must fit one message (`capacity / 2 - 4 - 24`); with the default 1 MiB ring the engine uses `max_transfer = 256 KiB`. Extension (opt-in, implemented on both sides): data by descriptor into guest RAM for large IN/OUT, [blk-indirect.md](blk-indirect.md). The host validates every header (unknown `op` -> UNSUPP; misaligned, out-of-range or oversized `len` -> IOERR) and never panics. The codec lives in `webpod_abi::blk`.

### QEMU-Wasm implementation

`engines/qemu-wasm/src/chardev/char-webpod.c` adds a `webpod` chardev backend (`-chardev webpod,id=ID,size=CAPACITY`) used for console and agent ports. On open it allocates its two rings in QEMU's linear memory (the wasm memory, a `SharedArrayBuffer` with pthreads) and announces them on the main runtime thread through `Module.onWebpodChannel({ id, rx, tx, capacity })`, where `rx` is the host -> engine ring and `tx` the engine -> host ring, both byte offsets. A dedicated thread sleeps on the rx head word and schedules a bottom half that feeds the frontend as fast as it accepts data; guest writes block while the host drains the tx ring (virtio consoles drop short writes). The C ring is `engines/qemu-wasm/src/chardev/webpod-ring.h`.

`engines/qemu-wasm/src/block/webpod.c` is a block protocol driver (`-drive format=raw,file.driver=webpod,file.channel=ID,file.size=BYTES[,file.ring-size=1M]`) behind `virtio-blk-pci,serial=...`. Each request coroutine pushes one request (ids allocated per device, up to 256 KiB of data, `max_transfer`), yields, and is woken by the completion bottom half, which matches completions by id (out of order is fine). It announces `{ kind: "blk", rx: completions, tx: requests }`. Discard and write-zeroes map to DISCARD and WRITE_ZEROES.

`engines/qemu-wasm/src/net/webpod.c` is a netdev (`-netdev webpod,id=N,channel=ID[,ring-size=1M]`, QAPI `NetdevWebpodOptions`) behind `virtio-net-pci`: one Ethernet frame per message, no virtio-net header (`vnet_hdr: false`). Guest frames are pushed as they are sent; when the ring is full the frame stays in QEMU's queue and a 1 ms timer retries. Host frames are delivered with `qemu_send_packet_async`; while the NIC cannot take more the bottom half pauses until the sent callback. It announces `{ kind: "net", rx: to the guest, tx: from the guest }`. The engine Worker (`engines/qemu-wasm/host/engine-worker.js`) maps the announcements to the device table ([host-engine.md](host-engine.md)).

## Virtqueue mode

- **Guest memory**: `webpod_abi::GuestMemory` (`read`, `write`, `fence`). `SliceMemory` covers RAM in the backend's own address space; a JS-backed implementation covers RAM in the engine's `SharedArrayBuffer`.
- **Queues**: the engine forwards each queue's `size/desc/avail/used` as `QueueConfig` when the driver sets `queue_enable`. `SplitQueue` implements virtio 1.x split queues: chain walking with indirect tables, `VIRTIO_F_EVENT_IDX`, `NO_INTERRUPT`/`NO_NOTIFY`, and full validation of guest-controlled data (loops, bad indices, readable-after-writable, overruns are errors, never panics or unbounded loops).
- **Doorbells and interrupts**: 16-byte `webpod_abi::msg::Msg` records over a ring pair (`kind`, `device`, `queue`, `value`): `QueueNotify`, `DeviceStatus`, `DeviceReset` engine -> host; `QueueInterrupt`, `ConfigInterrupt` host -> engine.

## Setup (control plane)

At boot the host sends the engine Worker a device table over `postMessage` (`{ slot, class, id, capacity, ... }` per device). An engine that can only address its own linear memory, as QEMU-Wasm, allocates and formats the rings there (a `SharedArrayBuffer` in the pthreads build) and answers with their byte offsets; the host and the device Workers attach to the same buffer at those offsets. `vnet_hdr` is reserved for net devices: v1 frames carry no virtio-net header and the field must be false; setting it later enables checksum/TSO offload metadata in front of each frame. The exact messages are specified in [host-engine.md](host-engine.md).

## Defaults

| Ring | Capacity |
|---|---|
| net (each direction), block (each direction) | 1 MiB |
| console, agent, qmp (each direction), doorbells/interrupts | 64 KiB |
| 9p (each direction) | 4 MiB (at least enough for `msize`: a message of `msize` must fit `capacity / 2 - 4`) |

## Decisions

1. Block data inline in ring messages by default; large IN/OUT may go by descriptor ([blk-indirect.md](blk-indirect.md)).
2. Net frames carry no virtio-net header in v1; `vnet_hdr` is reserved in the device table.
3. Capacity defaults as above.
