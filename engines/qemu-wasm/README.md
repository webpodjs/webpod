# QEMU-Wasm engine

GPL-licensed emulation engine, built and distributed separately from the Apache-2.0 webpod host. It talks to the host only through the ABI defined in `crates/webpod-abi` (see `docs/design/abi.md`).

The engine is [ktock/qemu-wasm](https://github.com/ktock/qemu-wasm) (QEMU 8.2 with a TCG backend that compiles hot translation blocks to Wasm modules, plus MTTCG), built with emscripten 3.1.50, pinned to commit `0ef7b4e2`.

## Layout

| Path | |
|---|---|
| `Dockerfile`, `build.sh`, `cross.meson`, `emcc-meson-wrap.sh` | engine build |
| `patches/`, `src/` | changes to qemu-wasm: `patches/*.patch` are applied, `src/` is copied over the tree |
| `src/chardev/char-webpod.c`, `src/chardev/webpod-ring.h` | `webpod` chardev backend on a pair of webpod rings (docs/design/abi.md) |
| `src/block/webpod.c` | `webpod` block protocol driver: virtio-blk requests over a ring pair |
| `src/net/webpod.c` | `webpod` netdev: Ethernet frames over a ring pair |
| `src/system/webpod-ram.c`, `src/include/qemu/webpod-lazy-ram.h` | announces shared guest RAM (host reads/fills it in place for snapshots), with its lazy restore state: a resumed guest's accesses wait for the chunks of RAM the host has not written yet (docs/design/snapshot.md, "Lazy RAM restore"; the manifest's `features: ["lazy-ram"]`, its 64 KiB chunks `lazyRamChunk`) |
| `src/hw/9pfs/webpod-9p.c` | `virtio-9p-webpod-pci`: virtio-9p transport, 9P2000.L messages forwarded over a ring pair |
| `host/qemu-args.js` | QEMU argv for a boot message; shared by the engine Worker and native tools |
| `host/engine-worker.js` | engine Worker implementing docs/design/host-engine.md |
| `tb-regions.js`, `patches/0003-tb-regions.patch`, `test/` | TB regions: several TBs compiled into one wasm function (see "TB regions") |
| `patches/0004-tci-direct-calls.patch` | TCI (TBs below the JIT threshold) calls helpers through typed function pointers instead of libffi, which emscripten implements in JavaScript |
| `patches/0005-jmp-cache-pcrel.patch` | invalidating a TB drops only its own entries from the CPUs' jump caches, not the whole caches (x86 TBs are PC-relative) |
| `patches/0006-jit-evict-clock.patch` | JIT eviction: an eighth at a time with a second chance for entries that ran (CLOCK); evicted TBs warm up in TCI again (see "TB regions") |
| `patches/0007-ctpop.patch` | `ctpop` (x86 POPCNT): the backend took the wrong operands, and the 32-bit wasm left an i32 in an i64 register (see "Guest boot") |
| `patches/0008-jsc-gc-pressure.patch` | each TB module instantiation calls `Module.webpodJitAllocated` (`webpod-pre.js`: on JavaScriptCore, GC pressure so that evicted modules are collected; see "Browser notes") |
| `patches/0009-mul2-i32.patch` | `mulu2_i32` / `muls2_i32` (x86's one-operand MUL / IMUL r32, EDX:EAX = EAX * r/m32) in TB modules: the backend multiplied whole registers, whose high halves are not the i32's (see "Guest boot") |
| `patches/0010-tci-direct-i128.patch` | TCI calls the Int128 helpers (`helper_ld_i128` / `helper_st_i128`: every 128-bit guest access; cmpxchg16b's) directly too: libffi's JavaScript made garbage that JavaScriptCore does not collect in a vCPU thread (see "Browser notes") |
| `patches/0011-lazy-ram.patch` | the lazy RAM restore's waits where a host pointer to guest RAM is taken: a TLB fill (`tlb_set_page_full`) and the accesses that bypass the TLB (`qemu_map_ram_ptr`, `qemu_ram_ptr_length`) |
| `guest/` | kernel config and patches (`guest/patches/`), initramfs `/init`, guest Dockerfile |
| `demo/` | demo page, static server, Playwright boot test |

## Build

Requires Docker with BuildKit, and `cargo` with the `x86_64-unknown-linux-musl` target to include `webpod-agent` in the initramfs (`rustup target add x86_64-unknown-linux-musl`; without it the guest is built without the agent).

```sh
engines/qemu-wasm/build.sh # outputs to engines/qemu-wasm/dist/
```

Behind a TLS-intercepting proxy, put the proxy's root CA (one PEM certificate per `*.crt` file) in a directory and pass it with `EXTRA_CA_DIR=/path/to/dir`. It is only trusted inside the build containers.

`EXTRA_LDFLAGS` is added to the engine's link, e.g. `EXTRA_LDFLAGS=--profiling-funcs` keeps function names for CPU profiles; the code is unchanged.

Steps:

1. `cargo build -p webpod-agent --target x86_64-unknown-linux-musl` (static).
2. `guest/Dockerfile`: Linux 6.6 LTS (tarball pinned by sha256) as an uncompressed, stripped ELF `vmlinux` (`guest/linux-x86_64.config`: PVH, MSI, virtio PCI/blk/net/console/rng/9p, initramfs, EROFS, ext4, overlayfs, FUSE/virtio-fs, vsock, Landlock; notes at the end of the file; `guest/patches/*.patch` applied in order: `0001` makes 9p without a cache use an inode again for the same qid, so that inotify works on the shared `/workspace`, docs/design/workspace-fs.md §3; `0002` adds `/proc/fs/fsnotify_watched`, the file systems something watches, which the agent reads before it replays the page's changes) and an uncompressed `initramfs.cpio` (2.7 MB) with busybox and `mke2fs`, both static musl builds on Alpine, and the stripped `webpod-agent`. Both are reproducible (no build time/user/host in the kernel, initramfs mtimes 0 and sorted). See "Guest boot" below.
3. `Dockerfile`: emscripten builds of zlib, libffi, glib and pixman, then `qemu-system-x86_64` with `patches/` and `src/` applied; finally `file_packager.py` packs the firmware (qboot, plus SeaBIOS and option ROMs) alone into `webpod-guest-roms.data`, then with the guest into `webpod-guest.data`, and `engine-manifest.json` lists the assets. The wasm memory starts at 128 MiB and may grow to 4032 MiB; the engine Worker sizes it per pod (see "Engine Worker").

Outputs (`dist/`):

| File | Size | |
|---|---|---|
| `qemu-system-x86_64.js` / `.wasm` / `.worker.js` | 11.7 MB wasm | ES module factory, pthread worker |
| `webpod-guest.data` + `webpod-guest-load.js` | 24 MB (6.7 MB gzip) | emscripten preload package mounted at `/pack`; serve it with HTTP compression |
| `webpod-guest.data.gz` | 5.9 MB | its gzip copy (`gzip-data.sh`, gzip with the package's size in its header), which the engine Worker fetches instead where the browser has `DecompressionStream` (CDNs do not compress `application/octet-stream`); serve it as it is, without `Content-Encoding` |
| `webpod-guest-load.mjs` | | the same loader as an ES module (`guest-load-module.sh`): the engine Worker imports it, so the CSP needs no `'unsafe-eval'`, only `'wasm-unsafe-eval'` |
| `webpod-guest-roms.data` (+ `-load.js`, `-load.mjs`, `.data.gz`) | 340 KB (121 KB gzip) | the firmware and option ROMs alone (`romsData`): what an incoming boot loads, which runs no kernel (`qemu-args.js` `resumeOnly`; see "Engine Worker") |
| `engine-manifest.json` | | asset names, keys as in the boot message (`js`, `wasm`, `worker`, `data`, `dataGzip`, `dataLoader`, `dataLoaderModule`, `romsData`, `romsDataGzip`, `romsDataLoader`, `romsDataLoaderModule`, `qemuArgs`); `build` (`commit`, wasm sha256) and `kernel` (`vmlinux`, `initramfs` sha256) bind snapshots to this build. String values are asset paths, objects are metadata |
| `engine-worker.js` | | the engine Worker |
| `guest/vmlinux`, `guest/initramfs.cpio`, `agent/webpod-agent` | | guest artifacts |

## Guest boot

QEMU starts qboot (a minimal firmware) instead of SeaBIOS and enters the uncompressed `vmlinux` through PVH: no in-guest decompression and no real-mode setup, which under TCG cost about 3 s (the guest inflates at ~7 MB/s). qboot's MP table has no PCI interrupt routing, so virtio devices use MSI-X. The initramfs is not compressed either. The default kernel command line (`qemu-args.js`) adds `noreplace-smp` (with one vCPU Linux otherwise rewrites every `lock` prefix in its text, about 1.5 s under TCG because each write invalidates translated code; with more vCPUs it does not do that anyway) and `lpj=` (no delay-loop calibration). The kernel is built without CPU mitigations (no retpoline/return-thunk sites to patch at boot). The init scripts use shell builtins where they can, and busybox is built with `FEATURE_SH_STANDALONE`, `PREFER_APPLETS` and `SH_NOFORK`, so applets run in the shell or a fork instead of an exec (each exec costs about 50 ms under TCG; busybox has no `mke2fs` applet, so `mke2fs` is e2fsprogs'). No VT (`CONFIG_VT=n`) and `rodata=off` on the command line (no page-table rewrite to protect rodata, ~0.2 s). Each stage prints `webpod: t=<uptime> <stage>` on the console (the SDK records these lines in the boot timeline).

The guest clock is the TSC (`tsc_early_khz=1000000 tsc=reliable` on the command line): Linux cannot calibrate it under TCG (the PIT loops are too slow; without ACPI there is no HPET or PM timer), and on the jiffies clocksource it left before, the guest clock lagged under load and the tick stayed periodic. The engine's TSC counts nanoseconds (`cpu_get_host_ticks()` is `get_clock()` on wasm32); under a native QEMU's TCG it runs at the host rate, so guest time runs fast while `webpod-build snapshot` boots natively and is right again once the snapshot resumes here (QEMU carries the tick count across). With a TSC clocksource the kernel's `NO_HZ_IDLE` works: an idle guest takes ~7 timer interrupts a second instead of 100.

The CPU model is `qemu64,+ssse3,+sse4.1,+sse4.2,+popcnt` (x86-64-v2; `CPU_MODEL` in `qemu-args.js`, so `webpod-build snapshot` boots the same one natively and snapshot bindings record it as `cpu`). Plain `qemu64` has none of the four: V8 then has no Wasm SIMD, which guest tools need (`es-module-lexer` in vite 8 and vitest 5). No AVX: TCG emulates it in helpers. With the new model V8's own code is faster too (Chromium, same engine: a node workload 79-100 s -> 72-86 s, `npm install --offline express` 204/157 s -> 175/154 s, a `node -e` loop -25 %). POPCNT needed `patches/0007-ctpop.patch`: the wasm32 backend emitted `ctpop` with the wrong operands (a guest whose kernel patches its `hweight` to POPCNT hung at boot, in TCI as in wasm), and its 32-bit form left an i32 where the module expects an i64 (the module failed validation). `patches/0009-mul2-i32.patch`: the wasm32 backend multiplied the whole 64-bit registers for `mulu2_i32` and `muls2_i32`, where an i32 is only the low half (a 64-bit register truncated to it is the same register, `TCG_TARGET_HAS_extr_i64_i32` 0): MUL r32's EDX was a signed product's high half when the source register's high half was ones, IMUL r32's an unsigned one's for a negative i32 (and zero-extended registers, the usual case). TCI had them right, so only hot TBs computed them wrong: the divisions by constants V8's optimized code makes multiplies (`(x / 7) | 0`, wasm `i32.div_s`), and Pyodide in the guest's node then failed ("memory access out of bounds", an `OverflowError` in zipimport). QEMU's `tests/tcg/i386/test-i386.c` built for x86-64 had MUL r32 as its only difference from native QEMU 8.2's TCG with every TB compiled (`jitThreshold` 1).

`guest/init` (initramfs PID 1):

1. Finds disks by virtio-blk serial (`/sys/block/vd*/serial`; no udev).
2. With `webpod-root` (EROFS) it builds the pod root as in `docs/design/storage.md`: EROFS lower, `webpod-data` ext4 on `/data` (formatted with `mke2fs -t ext4` on first boot; a tmpfs when there is no data disk), overlay root with `/data/upper` and `/data/work`, `/data` bind-mounted into the new root, and a tmpfs `/.webpod` holding `bin/busybox`, `bin/webpod-agent` and `init` (nothing of webpod is written into the image or the upper dir). `/dev`, `/proc` and `/sys` are moved into the new root, the initramfs is deleted in the background at lowest priority (`switch_root` would delete it first, ~0.45 s under TCG), and `/init` moves the new root onto `/` and `chroot`s to `/.webpod/init`.
3. Without a root disk it stays in the initramfs and runs the same pod init from there.

`guest/pod-init` (PID 1 of the pod): mounts proc/sys/devtmpfs/devpts and tmpfs `/tmp` `/run`, creates `/dev/virtio-ports/<name>` links, keeps `webpod-agent` running (restarted when it exits), runs a shell on the console (the image's `/bin/sh`, else busybox) and reaps orphans.

## Engine Worker

`engine-worker.js` is a module Worker speaking the protocol in `docs/design/host-engine.md`: `boot` with memory, cpus, extra kernel command line, the device table and absolute asset URLs; it answers `channels` (the wasm memory plus `toEngine`/`fromEngine` ring offsets per device), `started`, and `exit`/`error`. The wasm memory is created per boot with guest RAM + the TCG buffer (`boot.tbSize` MiB, default 256) + 256 MiB (`initialMemory` in `qemu-args.js`; 1 GiB for a 512 MiB pod instead of a fixed 2300 MiB), so booting does not grow it and RAM offsets stay valid in the `channels` buffer. Guest RAM and the TCG buffer are taken from above the sbrk break (`util/mmap-alloc.c`, `tcg/region.c`): that memory was never used and wasm memory is zero-filled, so they are not memset (emscripten's anonymous mmap did, ~0.45 ms/MiB at every boot and resume) and only the pages the guest touches get committed; `{ type: "ram" }` also carries the current `memory` buffer. Device classes `console` (virtconsole, hvc0) and `agent` (virtserialport, name from the device, default `org.webpod.agent`) and `blk` (virtio-blk-pci with the device's `serial`, `sizeBytes`, `readOnly`; requests in the format of docs/design/abi.md "Block requests", e.g. served by `webpod_fs::BlkServer`) and `net` (virtio-net-pci on a `webpod` netdev, MAC from the device or `52:54:00:12:34:xx`, `vnet_hdr` must be false; frames for webpod-net's NetStack) are implemented. `jitThreshold` in the boot message (demo: `?jit=N`) sets how many TCI executions a TB needs before it is compiled to a wasm module (default 4000, set by `engine-worker.js`; the engine alone uses 1500, which makes long varied workloads churn the JIT cache; `2147483647` = TCI only); `jitMaxModules` how many TB modules are kept alive at most (default 15000, Firefox 5000, see Browser notes); `tbRegions` (demo: `?regions=N`) how many TBs are compiled together into one region at most (default 16, `0` = one module per TB; see "TB regions"). The engine announces its statistics as `{ type: "stats", offset }` (also `{ type: "jit" }` for older hosts): a struct in `memory`, layout v6 in `src/include/qemu/webpod-stats.h` (JIT: TCI/wasm executions, instantiations, rejects, failures, live modules and their limit, instantiate time, TB regions, evictions; main loop iterations, phase, last poll timeout and sleeps; contended BQL acquisitions and wait time; ring-full events for chardev, net, block and 9p; 9p requests in flight; mailbox watchdog runs). The host reads it at any time, even when the main loop is starved; `boot.statsIntervalMs` (demo `?statsms=N`) also posts `stats-sample` and a log line periodically, and `window.__stats()` in the demo reads it.

`{ type: "prepare", assets }` initialises the runtime ahead of boot (compile, instantiate, load the guest package, start the pthread pool, without running QEMU's main) and answers `prepared`; the following `boot` only calls main. With `guest: "later"` (the host may resume a snapshot) it compiles the wasm and fetches the ROM package only: an incoming `boot` then instantiates with the ROMs and starts QEMU without `-kernel`, `-initrd` and `-append` (`-option-rom pvh.bin` instead, which gives the machine the same RAM blocks; the RAM and the device state come from the snapshot), any other one fetches the whole package first. A `boot` without `prepare` does the same by itself: the ROMs only when it is incoming. Either fetches the wasm (compiled as it streams in) and the guest package itself and reports their download as `{ type: "progress", loaded, total, done }`, by which the host times the boot (`docs/design/host-engine.md`). Hot restores into a prepared Worker skip that work; most of the remaining engine start variance is allocating the initial wasm memory. Boot to shell, headless Chromium: threshold 1500: 12.3 s, 2 794 modules, 0.46 s compiling; 100: 14.4 s, 12 075 modules, 1.85 s; TCI only: 18.1 s.

`qmp` puts a QMP monitor (JSON lines) on a `webpod` chardev. `9p` (`id` = mount tag, `msize`, `mountPoint` default `/workspace`) adds `virtio-9p-webpod-pci`; its raw 9P2000.L messages are served by the host (`webpod-fs` WorkspaceFs in `packages/fs-worker`). The guest does not mount it at boot: the host has the agent mount it after Hello or Resume (`trans=virtio,version=9p2000.L,msize=<msize>,` `cache=none,access=client,posixacl`), so that boot snapshots hold no 9P state. After the guest's kick the vCPU waits for the reply and completes it before it returns to the guest, holding the BQL meanwhile: through the main loop a request took 0.85 to 1.6 ms from the guest. How long it waits follows the replies of the request's 9P type: 4 times their average latency, from `spin-us` (a device property, default 200 µs, 0: not at all) to `spin-max-us` (default 500 µs, 0: `spin-us` always), spinning for `spin-us` at most and asleep on the reply ring after that; a type whose replies average less than half of `spin-us` is waited for `spin-us`, and one whose waits of `spin-max-us` mostly miss once in 16 kicks. Firefox's FS Worker answers in 200 to 700 µs, where a wait of 200 µs missed lcreate's and unlinkat's replies nearly all (with these waits the guest made and removed a tree of files 6 to 7 % faster, dd bs=1 24 %; with waits of 1 ms its network lost 9 % while its 9P was busy); Chromium and WebKit answer most in 50 to 150 µs and wait as before (with 4 times that, Chromium's network lost 4 to 8 % while its 9P was busy). `spin-stats=1` logs the waits by 9P type every 5 s; the stats count them (`p9_spin_*`). The boot message's 9p device takes them as `spinUs`, `spinMaxUs`, `spinStats` (`host/qemu-args.js`). Its vmstate is that of QEMU's `virtio-9p` (same name), which `webpod-build snapshot` uses natively in its place. Requests in flight cannot be saved: while the VM is stopped the device takes no new request from the virtqueue but completes those in flight, counted in the stats as `p9_inflight`; after `stop` a host waits for 0 before saving (saving earlier fails with "requests in flight"). Block devices take `blockSize` (default 4096, the BlkServer block size) as logical/physical block size, and `indirect: true` (when the host supports it, e.g. the FS Worker's `volumes`; `indirectMin`, default 64 KiB) to send large reads and writes as segment lists pointing into guest RAM (`docs/design/blk-indirect.md`; `max_transfer` 1 MiB, inline pieces of 256 KiB otherwise). Measured with the FS Worker: reading the 8 MiB root disk raw after drop_caches takes 1.45 s indirect vs 1.93 s inline.

`channels` is sent as soon as the device rings exist, before machine init completes: QEMU touches disks while realizing virtio-blk, so block servers must attach on `channels` (the argv also pins the CHS geometry so realize does no I/O, and orders block devices last). Guest RAM follows in `{ type: "ram" }`.

`host/qemu-args.js` fixes frontend ids (`dev-wp<slot>`) and PCI addresses on `pci.0` so device state is portable between this engine and a native QEMU started with `buildArgs(boot, { native: { dir } })` (UNIX socket chardevs, file disks, user net, memory-backend-file RAM with the same block id `webpod.ram`); `node host/qemu-args.js boot.json --native DIR` prints that argv. `engine-manifest.json` lists it as `qemuArgs`. Unknown classes are reported in `skipped`. Every pod also gets `virtio-rng-pci`.

Guest RAM is `memory-backend-ram,share=on`: it lives in the wasm memory and `{ type: "ram" }` gives `[{ id, offset, size }]` so the host can read or fill it in place. Snapshots (route (c) of `docs/design/snapshot.md`): QMP `migrate-set-capabilities x-ignore-shared`, `stop`, `migrate file:/tmp/...` (device and CPU state only; RAM is skipped, patched in `migration/ram.c` to accept shared anonymous RAM), then `{ type: "fs", op: "read" }` fetches the state file from the engine's emscripten FS and the host copies the non-zero RAM pages. Restore: `boot` with `incoming: true` (`-incoming defer`), fill the RAM block, `fs write` the state file, `migrate-incoming file:...`. Stop the VM over QMP before `migrate`: block-layer coroutines cannot run on the migration thread under emscripten, so the patched completion path only updates the run state of a paused VM and skips disk inactivation (the host owns the disks).

A full build from scratch takes a while (glib dominates); the dependency stages are cached by BuildKit, so rebuilding QEMU only reruns its own stages.

## TB regions

qemu-wasm compiles each hot TB to its own wasm module, and every TB-to-TB transition returns to `tcg_qemu_tb_exec()`, which looks the next TB's module up and calls it through the function table. With regions (`patches/0003-tb-regions.patch`, `tb-regions.js`), a TB that becomes hot is compiled together with the TBs reachable from it through chained jumps (`tb->jmp_dest`, breadth first, at most 16) into one module with one function:

- member bodies are inlined into a dispatch loop; their returns become branches out of the member;
- a chained `goto_tb` whose target is a member branches to it directly (forward: into the member; backward: to the loop, then a chain of compares); about 70 % of the `goto_tb` sites in regions;
- other exits (`exit_tb`, `goto_ptr`, `goto_tb` out of the region, and in the fiber build a helper that unwinds for a coroutine switch) go back to the dispatch loop, which continues if the next TB is a member still registered for this region (its export slot points to an `instance_info` of this region) and returns to `tcg_qemu_tb_exec()` otherwise.

In the thread-coroutine build (no Asyncify: a TB never returns half-way to be resumed), the TCG registers R0-R13, module globals in a TB module, also become locals of the region function, which the engine keeps in machine registers. TCG syncs its globals to env before every `goto_tb` and `exit_tb`, so the registers are dead when a TB starts; each member entry zeroes them so that they are not live around the dispatch loop. Helpers cannot reach the function's locals, so R2-R13 keep their values across calls as the backend requires. The fiber build keeps them in globals.

TB code generation is unchanged: the merge rewrites the per-TB modules that tcg/wasm32 already emits. All members get an `instance_running[]` entry for the region's function and share a reference-counted region slot, so the module leaves the function table with its last entry. A region is one module for `jitMaxModules` and `jitLiveModules`; the table of running instances has four entries per module allowed, and a region only takes TBs that are already warm (run at least 1/16 of the JIT threshold). Direct branches need no extra checks: an invalidated TB is unchained (`tb_reset_jump` zeroes the jump slot, so the `goto_tb` leaves the region), and a region cannot run across a `tb_flush` (it is only entered from `tcg_qemu_tb_exec()`, which finds new TBs' export slots empty).

Code that keeps changing (V8's JIT in the guest, e.g. `npm install`) makes the JIT evict modules and recompile the TBs that are still hot. Regions used to make that much worse: `npm install --offline express` took 681 s with regions against 188 s without (Chromium, threads build), 716k module instantiations against 116k, because every region took entries for cold successors and the table filled 29 times as often. With the larger table and warm members only it takes 146 s (18k instantiations), CoreMark unchanged.

Eviction (`patches/0006-jit-evict-clock.patch`): when the table or `jitMaxModules` is full, a sweep evicts about an eighth of the entries and modules, oldest first, and gives an entry that was entered since the last sweep a second chance (CLOCK: it moves to the end of the table). An evicted TB that runs again warms up in TCI for half the threshold before it is compiled again. qemu-wasm evicted the oldest half, hot or not, and compiled an evicted TB again at once, so a working set larger than the limit was recompiled over and over: busybox loops with `jitmax=500` (Chromium) did not finish a round in 14 minutes, against about 50 s per round now. Without that pressure it changes nothing measurable: with V8 in the guest the evicted TBs are dead code that never runs again (`jitRewarms` 0). Statistics (v6): `jitEvicted`, `jitRewarms`, `jitSecondChances`.

Limits: 16 TBs by default (64 at most): regions average about 5 TBs, and larger limits gain little (see the sizes below) while each region costs compile time and repeats the code of members that already have a module of their own. 60 KB per function, below JavaScriptCore's ~85 KB limit for its optimizing tiers; members that do not fit are left out. One function per region also avoids Firefox's lazy tiering, which keeps many small per-TB functions in the baseline tier.

Measured on the same build with `?regions=0` and the default 16 (fiber build; Playwright, 4-core x86_64 sandbox, 512 MiB, 1 vCPU; busybox in the initramfs guest, CoreMark 3000 iterations from an Alpine EROFS root, 2 runs each):

| | Chromium | Firefox | WebKit |
|---|---|---|---|
| `sh` loop, 100 000 iterations | 39.0-41.6 -> 27.0-27.8 s | 79.1-84.1 -> 41.9-46.2 s | 41.2-41.6 -> 30.2-36.0 s |
| `gzip` 32 MiB of zeros | 5.5-6.1 -> 4.3-4.5 s | 7.3-7.5 -> 4.7 s | 6.5-6.9 -> 4.3 s |
| CoreMark (median it/s) | 702 -> 967 (+38 %) | 403 -> 928 (+130 %) | 510 -> 1120 (+120 %) |
| shell prompt | 4.9-5.2 -> 4.8-5.0 s | 6.2-6.3 -> 5.5-6.2 s | 7.2-7.3 -> 6.8-7.2 s |

Thread-coroutine build (the default), one run each, `?regions=0` -> 16: `sh` loop Chromium 37.6 -> 25.6 s, Firefox 82.5 -> 43.6 s, WebKit 35.2 -> 26.1 s; CoreMark Chromium 670-804 -> 1119-1149, Firefox 422-441 -> 1068-1095, WebKit 824-880 -> 1119-1282. Registers in locals on top (regions 16, globals -> locals): CoreMark Chromium 968-1186 -> 1235-1523 (2 runs), Firefox 1010-1158 -> 1103-1235, WebKit 1071-1266 -> 1271-1442; `sh` loop Chromium 25.6-28.0 -> 25.0-25.4 s, Firefox 48.9 -> 43.4 s, WebKit 25.6 -> 22.6 s; boot to the shell 0.1 s slower in Chromium (larger functions to compile).

Real devices (earlier prototype without direct branches): the `sh` loop is 35 % faster in Safari 27.2 and 34 % in iOS 18.6. Boot to the shell in Chromium builds about 440 regions of 4.9 TBs on average (72 % of their `goto_tb` sites branch directly), instantiates 581 modules instead of 1 434 and calls into wasm 2.4 M times instead of 9.8 M; merging adds about 0.2 s of instantiation time. Region size, Chromium, one run: 4 TBs: loop 29.4 s, CoreMark 860-1003; 8: 27.4 s, 984-1119; 16: 27.0-27.8 s, 893-1145; 32: 25.6 s, 1071-1205.

Settings: `TB_REGIONS=N engines/qemu-wasm/build.sh` sets the default (16; 0 builds without regions), `boot.tbRegions` / `WEBPOD_TB_REGIONS` overrides it per boot. Statistics (webpod-stats.h v5+): `regionMax`, `regions`, `regionTbs`, `regionGotoTb`, `regionDirect`, `regionFails`. Unit tests on synthetic TB modules: `node --test 'engines/qemu-wasm/test/*.test.mjs'`.

## Demo

```sh
(cd packages/abi && npx tsc -p .)
node engines/qemu-wasm/demo/serve.mjs engines/qemu-wasm/demo engines/qemu-wasm/dist \
  --mount /abi=packages/abi/dist
# open http://localhost:8088/ (?mem=1G&smp=2&agent=1&disk=64M&net=1&root=URL)
```

The page starts `engine-worker.js`, boots with a console device (and the agent port with `agent=1`) and connects the console rings to xterm.js with `@webpodjs/abi`. `serve.mjs` sends `COOP: same-origin` and `COEP: require-corp` (`SharedArrayBuffer` needs cross-origin isolation). The page loads xterm.js from unpkg.

`demo/boot-test.mjs` (Playwright) boots the page headless, waits for the shell, runs `uname -a; echo sum=$((40+2))` and checks the output; with `--agent` it also checks that the agent port is linked, the agent runs, and its first bytes reach the host ring; with `--disk` (and `disk=64M`, an in-memory disk served by `demo/blk-mem.js`) it checks the serial, makes an ext filesystem, writes 2 MiB of random data, remounts and verifies it:

```sh
npm i playwright && npx playwright install chromium
node engines/qemu-wasm/demo/boot-test.mjs 'http://localhost:8088/?agent=1&disk=64M' --agent --disk
```

`?qmp=1` adds the QMP device; `--snapshot` writes a marker in the guest, snapshots, restores into a fresh engine Worker and checks that the guest continues (marker still there, shell responsive).

`?net=1` adds a NIC answered by `demo/net-echo.js` (ARP and ICMP echo for 10.0.2.2); `--net` configures `eth0` and pings it.

`?fs=1&root=URL` uses the real FS Worker (`packages/fs-worker`, built with its `build.sh` and mounted at `/fs-worker/`) for the root image (lazy, HTTP Range), the data disk and the 9p `/workspace`; `--workspace` checks the 9p mount, files, a symlink and a 2 MiB round trip.

`?root=URL` serves an EROFS image (for example the base image from `webpod-build`) as the read-only `webpod-root` disk; `--pod` then checks the switch to the overlay root, that writes land in `/data/upper`, and that the agent runs inside the pod root:

```sh
node engines/qemu-wasm/demo/serve.mjs ... --mount /images=path/to/images
node engines/qemu-wasm/demo/boot-test.mjs 'http://localhost:8088/?agent=1&disk=64M&root=/images/base/root.erofs' --pod
```

## Measurements

Cold start, headless Chromium / Firefox 159 and WebKit 27.2 (Playwright), 4-core x86_64 sandbox, 512 MiB, 1 vCPU, initramfs root, `?agent=1`; page time from the demo script:

| Milestone | Chromium | Firefox | WebKit |
|---|---|---|---|
| rings announced (`channels`) | 0.25 s | 0.4 s | 0.8 s |
| `webpod: init ready` in the page | 3.6-3.9 s | 4.7 s | 4.7 s |
| shell prompt | 3.7-4.0 s | 4.9 s | 4.9 s |

Thread coroutines, idle main loop and fresh memory. Against thread coroutines alone, same machine: init ready Chromium 4.2-4.4 s, Firefox 4.8-5.3 s, WebKit 5.3 s; `channels` to `ram` (machine init, RAM and TCG buffer allocation) 0.4-0.65 s, now 0.05-0.12 s; an idle pod used 104 % of a core, 10 % with the idle main loop (main loop 19.5k to 200 iterations a second) and 4 % with the TSC clocksource, `NO_HZ_IDLE` and 50 ms main loop sleeps (3 % with the VM stopped, mostly the page); QD1 4 KiB reads and writes over 9p and virtio-blk unchanged (2.1-2.3 ms per request). Guest time over 30 s with a busy guest: 30.32 s for 30.33 s of page time (jiffies: 30.07 s for 30.34 s).

Before (bzImage gzip, SeaBIOS, Linux 6.1, gzip initramfs; same machine): init ready 11.7-12.1 s in Chromium and 16.3-17.1 s in Firefox; WebKit did not boot then (waitAsync, see below). Where the time went, Chromium, guest uptime:

| Change | Saved |
|---|---|
| PVH: uncompressed `vmlinux` loaded by QEMU (no in-guest inflate of 20 MB, no real mode) | ~2.5 s |
| `noreplace-smp` (no rewrite of every `lock` prefix on a 1-vCPU boot) | ~1.5 s |
| qboot instead of SeaBIOS | ~0.5 s |
| uncompressed initramfs | ~0.5 s |
| no CPU mitigations, `lpj=`, builtins instead of execs in init/pod-init | ~0.5 s |
| initramfs 5.2 -> 2.7 MB (musl busybox/mke2fs, stripped agent), busybox standalone shell, no VT, `rodata=off` | ~0.9 s |

Remaining guest time (uptime): ~0.3 s until the delay loop, ~1.2 s of initcalls and the initramfs unpack (2.7 MB, overlapping with device initcalls), then /init and pod-init (~0.5 s). Firmware, ELF load and the first kernel steps before the guest clock starts take about 2 s of page time. The wasm memory of a 512 MiB pod is 1024 MiB with the default `tbSize` (256) and does not grow during boot; after boot the TCG buffer holds ~80 MB.

Pod root (base image, Alpine 3.24, 8.4 MiB EROFS, fresh 64 MiB data disk, Chromium): init ready 6.9-7.1 s (15.2 s before); stages: initramfs 3.5 s, root-mounted 3.8 s, data-mounted 4.9 s (mkfs), switch-root 5.4 s, pod-init 5.8 s, mounts-done 6.1 s.

Snapshot / restore (initramfs guest, 512 MiB, idle shell, with a 64 MiB data disk): device state 297 KB, non-zero RAM 39 MB (9 612 of 131 072 pages); snapshot 0.30 s; restore into a new engine Worker 1.12 s (engine start to rings 1.02 s, RAM fill 10 ms), guest continues and the disk works.

Block path (in-memory disk, same setup): `mke2fs` on 64 MiB, 2 MiB random write, umount, mount, `md5sum -c`: 16 s including the shell round trips, 580 read and 37 write requests, 4.3 MB each way.

## Browser notes

- Lost wake-ups: some kernels drop futex wake-ups (the agent sandboxes' Linux 6.18), and emscripten's mailbox notifications to the main runtime thread can be lost. Both used to hang a pod now and then: every thread asleep, or QEMU's main loop stuck in a proxied `poll()` while the vCPU spins. `emsdk-futex-cap.patch` makes `emscripten_futex_wait` sleep at most 100 ms at a time (the pthread libc is rebuilt with it), and the engine Worker processes the mailbox every 20 ms. Stress test (two engines booting in parallel, agent + disk, Chromium): 3 hangs in 88 boots before (with or without the futex cap alone), 0 in 100 after (Chromium 80, Firefox 20).

- Idle main loop: emscripten's `poll()` is proxied to the engine Worker and ignores its timeout, so QEMU's main loop spun on it, ~19k proxied calls a second and a core busy with an idle guest (taken from the vCPU on small machines). `qemu_poll_ns` now checks readiness without waiting and otherwise sleeps on a futex that `event_notifier_set` wakes (bottom halves from the ring threads and vCPUs, `aio_notify`, timer changes), at most 50 ms at a time. Woken by a notifier it returns at once (bottom halves and timers need no fd readiness), and the notifier wakes it before its own proxied pipe write, so request latency stays that of the spinning loop.
- Firefox keeps at most about 16k wasm modules per content process (1 GiB of executable memory, 64 KiB at least per module), shared by every Worker of the page; past it any compilation fails, including the instantiation in a new pthread Worker ("out of memory"). The JIT keeps at most `jitMaxModules` TB modules alive (Firefox default 5000 per engine, evicting the oldest), and when an instantiation fails anyway it lowers the limit and runs the TB in TCI. The thread pool holds 4 Workers (`-Dc_thread_count`; meson overrides a `-sPTHREAD_POOL_SIZE` in the ldflags), the others are created on demand.
- JavaScriptCore keeps about 0.5 MB per live TB module and does not count their code toward its garbage collection: the modules the JIT evicted were not collected (about 0.7 MB each) until WebKit ended the Web process at its memory limit (Playwright WebKit: `npm install` killed at 8 GiB after about 10k instantiations). `webpod-pre.js` therefore has each instantiation (`patches/0008`) allocate about 1 MiB of short-lived memory on JavaScriptCore (a 32 MiB `ArrayBuffer` every 32, never written, so not committed; 8 MiB every 32 was not enough), and `jitMaxModules` defaults to 3000 there (1000 on iPhone and iPad). Playwright WebKit, `npm install --offline express`: 1000 modules 191 s / peak 5.1 GB, 3000 177-187 s / 5.5 GB, 5000 184 s / 7.2 GB (Chromium 155 s / 2.8 GB). Much of that memory was not the modules but the garbage a vCPU thread made around each instantiation and in TCI, which JavaScriptCore collects late in an engine thread (it counts the shared wasm memory in the thread's heap size): with it gone the engine's Workers hold about 0.56 GB after three `npm ci` with some 2800 live modules.
- JavaScriptCore keeps a thread's heap access while it waits in `memory.atomic.wait` (and `Atomics.wait`), so a garbage collection of that thread's heap cannot end until the thread runs JavaScript that allocates, and the page's GC helper threads (one fewer than the cores, shared by every Worker) stay with that collection meanwhile. Engine threads waiting in a futex in the middle of a collection (a vCPU halted after the JIT's GC pressure above, coroutine threads) held every helper, and a host process that then waited for its own collection never got it back: vite dev in host mode never listened, and the WebContent process grew to 11 GB ( reproduces it without webpod). `emsdk-futex-gc.patch` makes a futex wait that timed out call `webpod_futex_timed_out` (`webpod-lib.js`, linked with `--js-library`), and on JavaScriptCore `webpod-pre.js` has it allocate a 4 KiB `ArrayBuffer` (at most every 50 ms per thread): its extra memory report is where JSC lets the thread take its collection to the end. With the 100 ms cap above, an idle thread does so at least every 100 ms.
- A call proxied synchronously to another thread (`emscripten_proxy_sync`: the engine's syscalls proxied to the engine Worker, and calls between QEMU's threads) keeps its context, with the mutex and condition variable the caller waits on, on the caller's stack. emscripten 3.1.50 marked the call done and released the mutex before signalling: a caller that took the mutex in between saw it done and returned, and the signal then walked a condition variable that was gone. In WebKit, under a full CPU, the engine then stopped at boot with `RuntimeError: Out of bounds memory access` (`__private_cond_signal` ← `call_then_finish_task` ← `_emscripten_check_mailbox`; elsewhere it may silently write another thread's stack). `emsdk-proxy-finish.patch` signals before the unlock, as emscripten does since PR.
- Engine threads do not use `Atomics.waitAsync` (`webpod-pre.js`, linked with `--pre-js`): emscripten's pthread mailbox prefers it, and in JavaScriptCore its wake-ups between Workers are lost or delayed up to a 30 s timeout, which starved QEMU's main loop (boot took minutes in Safari, never finished in Playwright WebKit). Found by.
- No Asyncify: QEMU coroutines are threads (`ENGINE_COROUTINES=threads`, `src/util/coroutine-fiber.c`). A coroutine's pthread runs with the identity of the thread that entered it (its `__tls_base` and emscripten thread pointer: BQL flag, AioContext, RCU, coroutine pool, errno, mutex owners), so coroutine code sees the same thread state as with fibers; a switch is a futex handoff. Released coroutines are reused at once (`patches/0002`: coroutine pool batch 0), so a pod has a few coroutine threads, not one per request. `setjmp`/`longjmp` use wasm exception handling (`-sSUPPORT_LONGJMP=wasm`); vCPU threads never return to their event loop, so TB instances count as collected once out of the function table (`patches/0002`, `tcg/wasm32.c`). The wasm module is 6.6 MB instead of 11.7 MB. Measurements: (Safari/iOS: boot -7 to -31 %, fork+exec -17 to -40 %, 9p small files up to 2x faster).
- `ENGINE_COROUTINES=fiber` builds the previous variant: emscripten fibers on Asyncify, with guest code translation left uninstrumented (`asyncify-remove.json`) so its large functions stay below JSC's optimisation limit; execution-side code stays instrumented, and virtio-blk kicks from a vCPU run on the main loop (as with ioeventfd): block coroutines must never switch on a vCPU stack.

Boot to shell with a 64 MiB disk (headless, Linux, 4 cores; measured before the guest changes): Chromium 11.1 s, Firefox 15.5-16.0 s, WebKit 15.3-16.6 s.

## Known issues

- QEMU's own stdio chardev does not resume reading for virtconsole under emscripten (output works, input does not); the engine uses the `webpod` chardev instead and is built without xterm-pty.
