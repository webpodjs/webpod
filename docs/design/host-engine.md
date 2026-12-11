# webpod-host: engine Worker interface and host topology

Status: **v1**, implemented. Complements [abi.md](abi.md) (ring layout, payloads). Host side in `packages/sdk/src/host/` (`PodHost`, `createEngineBackend`), exercised by a mock engine in `packages/sdk/test/fixtures/mock-engine.mjs`; engine side in `engines/qemu-wasm/host/engine-worker.js`.

## 1. Topology

```
page (SDK) Pod.boot({ engine }) -> createEngineBackend -> PodHost
 ├─ engine Worker QEMU-Wasm; owns the rings, in its own wasm memory
 ├─ net Worker webpod-net + egress + inbound bridge device: net
 ├─ fs Worker webpod-fs PodVolumes + BlkServer devices: blk x2, 9p (workspace)
 └─ pump Worker byte channels: agent -> createAgentBackend, console -> pod.console, qmp
```

QEMU (emscripten C) can only address its own linear memory, so **the engine allocates and formats every ring inside its wasm memory** (a `SharedArrayBuffer` in the pthreads build) and reports byte offsets. The host and the device Workers attach to the same buffer at those offsets (`new RingProducer(memory, offset)` / `new RingConsumer(memory, offset)`). Rust backends do not address that memory: their TS pump pops a message and copies it into Rust (one copy per message). The byte channels (console, agent, QMP) are pumped by a module Worker of their own (`packages/sdk/src/host/pump-worker.ts`), not the page's main thread, whose timers are throttled while the page is hidden.

## 2. Engine manifest

Published next to the engine build; URLs relative to the manifest:

```json
{ "abi": 1, "engine": "qemu-wasm", "arch": "x86_64",
  "worker": "qemu-worker.js", "workerType": "classic",
  "threads": true, "maxCpus": 4, "maxMemoryBytes": 3221225472,
  "defaultCmdline": "console=hvc0 quiet",
  "assets": { "wasm": "qemu-system-x86_64.wasm", "kernel": "bzImage", "initrd": "initramfs.cpio.zst" } }
```

The host resolves `assets` to absolute URLs and passes them through untouched. Optional `build` and `kernel` objects identify the engine build and guest kernel; memory snapshots are bound to them. Optional `features` lists what the engine does beyond this protocol: `lazy-ram`, a guest resumed from a memory snapshot runs before all of its RAM is in ([snapshot.md](snapshot.md), "Lazy RAM restore"); `hold`, its initramfs holds before the data disk for a go line on the agent's port ([agent-protocol.md](agent-protocol.md), "Before the agent"), which the host sends once `pre-root` is on the console (QEMU-Wasm's from 0.5, both). With `lazy-ram`, optional `lazyRamChunk` is its lazy state's chunk in bytes (QEMU-Wasm's from 0.5.1: 65536; without it, 256 KiB): `webpod-build snapshot` gives a boot snapshot's RAM manifest chunks of that size, the only one the FS Worker restores lazily. The QEMU-Wasm build emits a flat asset map instead (`{ js, wasm, worker, data, dataLoader, romsData, romsDataLoader, qemuArgs, build, kernel }`), which the host normalizes to the form above with `engine-worker.js` as the Worker. `data` is the guest package (firmware, option ROMs, kernel, initramfs), `romsData` (from 0.5) the firmware and option ROMs alone (340 KB, 121 KB gzipped, against 22.2 MB and 5.8 MB): an incoming boot runs no kernel, and the engine Worker gives such a boot only the ROMs where it has them (`buildArgs`'s `resumeOnly`: the PVH option ROM given as `-option-rom`, so the machine's RAM blocks are the same; snapshot.md §5). `qemuArgs` names a module exporting `buildArgs(boot)`, which turns the boot message into QEMU arguments.

## 3. Messages

Host -> engine:

```ts
{ type: "boot",
  memory: "512M", // MiB granularity
  cpus: number,
  kernelCmdline: string, // manifest default + SDK additions
  devices: DeviceSpec[],
  assets: Record<string, string>,
  incoming?: true, // start paused (-incoming defer): memory snapshot restore
  tbSize?: number, // QEMU-Wasm: TCG buffer in MiB (default 256; 32..2048). It
                                        // is committed whole: the engine's memory is RAM + tbSize
                                        // + 256 MiB. SDK: 256, 128 on mobile / deviceMemory <= 4
  constrained?: true } // a phone or tablet (SDK: constrainedDevice()), which a
                                        // Worker cannot always tell (an iPad asking for desktop
                                        // pages has a Mac's user agent). QEMU-Wasm: WebKit keeps
                                        // 1000 JIT modules instead of 3000
{ type: "prepare", assets, memory?, tbSize?, guest? } // optional, before boot: initialise the runtime
                                        // (compile, instantiate, guest package, threads); boot may
                                        // follow at once and then only runs main. Engines without it
                                        // ignore the message. SDK: sent while the FS Worker opens.
                                        // guest: "later": the boot may resume a snapshot (SDK: a boot
                                        // snapshot was chosen, or a memory snapshot given), which its
                                        // message says (incoming). QEMU-Wasm then compiles the wasm and
                                        // fetches the ROMs only; an incoming boot instantiates with them,
                                        // any other one fetches the whole package first
{ type: "stop" } // engine answers "exit"; host terminates after a grace period
{ type: "fs", id, op: "read" | "write" | "unlink", path, data? } // engine's emscripten FS (state files)

type DeviceSpec = {
  slot: number, // guest enumeration order
  class: "console" | "agent" | "net" | "blk" | "9p" | "qmp", // qmp: QMP monitor (-mon mode=control)
  id: string, // "console0", "agent0", "blk0", "net0",...
  capacity: number, // ring data bytes, each direction (abi.md defaults)
  name?: "org.webpod.agent", // agent: virtserialport name
  serial?: "webpod-root" | "webpod-data", sizeBytes?: number, readOnly?: boolean, // blk
  blockSize?: number, // blk: guest logical/physical block size (default 4096); the
                                        // FS Worker rejects requests not aligned to it
  indirect?: boolean, // blk: large IN/OUT may pass data by descriptor into guest
                                        // RAM (blk-indirect.md); PodHost sets it when the
                                        // FS Worker's volumes reply says so
  indirectMin?: number, // blk: smallest indirect request in bytes (engine default 64 KiB)
  vnet_hdr?: false, mac?: string, // net
  msize?: number, // 9p: virtio-9p, mount tag = id ("webpod-ws"), PDUs passed through
  spinUs?: number, spinMaxUs?: number, // 9p: the vCPU's wait for a reply after a kick, from spinUs to spinMaxUs
                                        // by the replies of the request's 9P type (QEMU-Wasm's spin-us, default
                                        // 200, 0: none; spin-max-us, default 500, 0: spinUs always)
  spinStats?: boolean, // 9p: the waits by 9P type in the engine's log every 5 s
}
```

Engine -> host:

```ts
{ type: "channels", memory: SharedArrayBuffer,
  devices: { slot, class, id, toEngine: number, fromEngine: number, capacity }[],
  skipped?: number[], // slots the engine cannot provide (their device Workers are released)
  ram: { id, offset, size }[] } // guest RAM in `memory`; may be empty, see "ram"
{ type: "ram", memory: SharedArrayBuffer, ram: { id, offset, size, lazy? }[] }
                                        // RAM announced after channels (machine init); memory is
                                        // the current buffer (differs only if the memory grew);
                                        // lazy (engines with lazy-ram): the offset in memory of the
                                        // block's lazy restore state (snapshot.md, "Lazy RAM restore")
{ type: "prepared" } // after prepare (before any boot output)
{ type: "progress", loaded: number, total: number, done: boolean }
                                        // optional: the download of the engine's assets (wasm and guest
                                        // package; prepare's or boot's), bytes so far and in all (total 0
                                        // while a size is unknown), at most every 250 ms, done once all are in
{ type: "phase", name: "main" } // optional: QEMU's main called (runtime up, threads loaded); the
                                        // host's timeline has it as "engine main"
{ type: "stats", offset: number } // optional: where the engine's statistics are in `memory`
                                        // (QEMU-Wasm: src/include/qemu/webpod-stats.h)
{ type: "started" } // guest running
{ type: "exit", code: number }
{ type: "error", message: string } // also: a chunk of a lazily restored RAM that did not come in
                                        // (the engine stopped meanwhile)
{ type: "log", level: string, text: string } // optional (QEMU stdout/stderr)
{ type: "fs-result", id, data?, error? } // answer to "fs"
```

`toEngine`: host produces, engine consumes. `fromEngine`: engine produces, host consumes. The host attaches device Workers once `channels` arrives; `exit`/`error` before that is a boot failure. It waits for `channels` `bootTimeoutMs` (`engine.engineTimeoutMs`, default 60 s) of visible time from the boot message, or, from an engine that reports `progress`, from the end of its download: the download itself fails only when it makes no progress for `downloadStallMs` (`engine.downloadStallMs`, default 30 s), as `downloading the engine (12.3 / 28.8 MB) made no progress for 30 s`. Past `bootTimeoutMs` it waits on while the FS Worker's downloads make progress (`PodHost.start`'s `downloads`: a boot snapshot's import shares the network, and the engine's scripts can wait behind it), and fails once they have made none for `downloadStallMs`, so a stuck engine still fails. Its error says the boot's last step (`(its last step: engine main, at 4.2 s)`: stuck in QEMU before its chardevs; `downloaded`: in the runtime's start, its threads). An incoming boot whose engine said `prepared` and has reported no `channels` 8 s after the boot message (visible time) is booted again, once, in a fresh Worker (unprepared: it fetches what it needs from the HTTP cache), whose `channels` the same deadline waits for. In Firefox with its Remote Agent attached (WebDriver BiDi automation: Puppeteer, Playwright's `moz-firefox` channel) up to one engine start in two stops there, in the runtime's start or in QEMU before its chardevs: a Worker's `new Worker()` sometimes blocks, and the runtime makes its thread pool and QEMU's threads that way. Without automation, and in Playwright's own Firefox, it does not. A fresh engine started then has come up every time. The SDK logs `the engine reported no channels 8 s after it was ready (its last step: ...): starting a fresh one`, and the timeline has `engine started again`. A cold boot's engine is booted again the same way when it has reported no `channels` 15 s after its downloads are done (its last `progress`; an engine that reports none, after the boot message): an engine prepared at once makes its thread pool in `prepare`, so a stuck one stops before `prepared` (`its last step: downloaded`), and one prepared with the ROMs only fetches its guest package after the boot message, which the watch waits for. Longer, as the wasm may still be compiling at the end of its download: a cold boot's engine reported its channels 0.5–1.4 s after its downloads in Chromium, Firefox and WebKit on a 4-vCPU Linux machine, 0.9–2.6 s with the browser held to one CPU. The SDK logs `... 15 s after it was downloaded ...`. Over BiDi (Firefox 162, Puppeteer, the quick start's pod booted cold, a fresh profile each time) 3 of 10 such boots failed after 60 s before, 2 of them stuck before `prepared`; with the watch, 50 of 50 were up, 8 of them after a fresh engine (23.7–25.1 s; one of the 8 had stopped before `prepared`). The FS Worker's downloads (`download`, §4) time the same way what waits on them: a boot snapshot's import (`fetch-boot-snapshot`) fails when they make no progress for `downloadStallMs`, and the agent's hello (`engine.bootTimeoutMs`, default 120 s: a cold boot reads the image as it goes) waits on past its deadline until they do. `channels` never waits for RAM: block devices issue requests before machine init (which announces RAM) completes, so the host must attach first. Wait for RAM (in `channels.ram` or a later `ram` message) only before taking or filling a memory snapshot.

## 3b. Memory snapshots (route (c), [snapshot.md](snapshot.md))

Guest RAM is a shared block in the engine's memory and migration runs with `x-ignore-shared`, so the QEMU migration stream carries device/CPU state only. `EngineBackend.snapshotMemory(name)`: drop the guest's page cache (agent) → QMP `migrate-set-capabilities` x-ignore-shared, `stop`, `migrate file:/tmp/webpod-snapshot.state`, poll `query-migrate` → engine `fs` read of the state file → FS Worker `snapshot-memory` (RAM straight from `memory` + device state + disks + binding) → `cont`.

`Pod.boot({ engine: { snapshot: name, fs: () => fsWorker(url, {...spec, restore: name }) } })`: `boot { incoming: true }` → `channels`, `ram` → FS Worker `restore-memory` (fills RAM in place, checks the binding: engine, machine, cpus, ram, devices, kernel, cmdline, image; with the block's `lazy`, a boot snapshot's RAM may come in as the guest runs, [snapshot.md](snapshot.md) "Lazy RAM restore") → engine `fs` write of the device state → QMP `migrate-incoming`, `cont` until `running` → agent `Resume` (the guest's agent drops the old session and says hello again; the host skips bytes up to that hello) → `Reseed` (clock, RNG). Any failure stops that engine and cold boots with a fresh FS Worker from the factory (unless `snapshotFallback: false`). The boot timeline gets `ram`, `ram restored` (`ram restored (lazily: <chunks> chunks, <MB> MB to load)`, then `ram loaded (<ms> ms, <n> waits, <s> s waited)` once it is all in), `device state written`, `migrate-incoming`, `resumed`.

## 4. Device Workers

The host creates them and hands over the rings; each Worker pumps its own rings. SDK helpers: `netWorker(url, { mac, network, caKey, init })` and `await fsWorker(url, volumeSpec)` (`packages/sdk/src/host/devices.ts`), passed as `Pod.boot({ engine: { net, fs, createWorkspaceFs } })`. The net Worker is `packages/net-worker` (README there: network options, CA, relay tokens).

```ts
// host -> device Worker
{ type: "init",...spec } // fs only, before the engine boots
{ type: "attach", memory?: SharedArrayBuffer, toEngine: number, fromEngine: number,
  mac? /* net */, serial? /* blk: one attach per disk */,...init fields,
  network? /* net: structured-clone part of NetworkOptions */, caKey? /* net: OPFS name of the pod CA */ }
                                        // memory: the engine's; the SDK sends it to a Worker once
                                        // (DeviceWorker.engineMemory): the FS Worker's later attaches,
                                        // snapshot-memory and restore-memory leave it out, and the
                                        // Worker uses the last one it got
{ type: "inbound", port: MessagePort } // net only, transferred: page-initiated connections
{ type: "ca" } // net only: asks for the pod CA certificate
{ type: "relay-token", id, token?, error? } // net only: answer to relay-token-request
{ type: "fs-port", port: MessagePort } // fs only, transferred: page-side workspace RPC
{ type: "stop" }
// device Worker -> host
{ type: "volumes", // fs reply to init
  devices: ({ serial, sizeBytes, readOnly, indirect } | { class: "9p", id, msize })[],
  ephemeral?: { data: "" | "locked" | "memory" | "stalled", workspace: "" | "locked" | "no-opfs" | "shared" | "stalled" } }
{ type: "ready", serial?, id? } // attach done (blk by serial, 9p by id)
{ type: "step", text } // what the Worker is doing (fs: "init: volumes",...): a "no reply" names it
{ type: "storage-stalled", what, ms, advice } // fs: a storage call pending long (storage.md)
{ type: "ca", pem: string } // net: the CA certificate (PEM, never the key; "" if none)
{ type: "relay-token-request", id } // net: the relay needs a token (network.relay.getToken)
{ type: "storing", what } // fs, at stop: it stores what the pod's next boot needs (a boot snapshot's RAM): the host
                          // waits for stopped up to 20 s from then, not its grace (2 s); stopNow cuts it
{ type: "stopped" } // after stop (flushed); the host then terminates it
{ type: "download", bytes } // fs: all its fetches downloaded so far, at most every 250 ms while it grows
{ type: "log", level, text } | { type: "error", message }
```

Every `SharedArrayBuffer` a Worker gets in a message is another object there, of the memory's whole length: WebKit counts each one in that Worker's heap (its extra memory, 1.7 GB with a 512 MB pod), and lets the heap grow by about that much before its next collection. The FS Worker got the engine's memory with each of its attaches (the disks, the workspace, the host shares) and restore-memory, and made up to 5 GB of garbage before it collected; the pump Worker (console, agent, QMP) with each of its opens. So the engine's memory goes to each Worker once.

The device Worker consumes `fromEngine` (frames / block requests) and produces into `toEngine` (frames / completions). The FS Worker serves both disks (`webpod-root` read-only EROFS, `webpod-data` ext4); their sizes come from `volumes`, so it is initialised before `boot`. `EngineBackend.net` (`pod.backend.net.openPort(port)`) forwards page connections to the net Worker. `Pod.boot({ network })` reaches the net Worker through `net.configure(network, persist)` before it attaches (the persistent volume name keys the CA), and the agent's `caCertificate` defaults to the net Worker's `ca` answer, so the guest trusts TLS interception without extra wiring. With a 9p share the backend opens an `fs-port`, mounts `createWorkspaceFs(port)` at the workspace mount point in `pod.fs`, and forwards its page-change events to the agent's FsNotify replay. `EngineBackend.storage` carries `ephemeral`.

## 5. Pumps and wake-ups

- Engine notifies on the `fromEngine` head word; the host side notifies on the `toEngine` head word; waiting producers are woken on `tail` via the `producer_waiting` flag (abi.md).
- Every host-side pump that must stay responsive uses `Atomics.waitAsync` raced against a watchdog timer (default 50 ms) and drains the ring in one batch, because WebKit can lose waitAsync wake-ups. A dedicated thread that never needs its event loop may use `Atomics.wait`.

## 6. Modes

- **iso**: as above.
- **noiso**: no `SharedArrayBuffer` at all. Not implemented: `Pod.boot` and `PodHost.start` fail with `NOT_ISOLATED`, saying what would isolate the page. A possible design is a single-threaded engine build with the host backends co-located in the engine Worker, pumped from a QEMU main-loop hook ([noiso.md](noiso.md), on hold).
