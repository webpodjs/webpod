# QEMU-Wasm engine

GPL-licensed emulation engine, built and distributed separately from the Apache-2.0 webpod host.
It talks to the host only through the ABI defined in `crates/webpod-abi` (see `docs/abi.md`).

The engine is [ktock/qemu-wasm](https://github.com/ktock/qemu-wasm) (QEMU 8.2 with a TCG backend
that compiles hot translation blocks to Wasm modules, plus MTTCG), built with emscripten 3.1.50,
pinned to commit `0ef7b4e2`.

## Layout

| Path | |
|---|---|
| `Dockerfile`, `build.sh`, `cross.meson`, `emcc-meson-wrap.sh` | engine build |
| `patches/`, `src/` | changes to qemu-wasm: `patches/*.patch` are applied, `src/` is copied over the tree |
| `src/chardev/char-webpod.c`, `src/chardev/webpod-ring.h` | `webpod` chardev backend on a pair of webpod rings (docs/abi.md) |
| `src/block/webpod.c` | `webpod` block protocol driver: virtio-blk requests over a ring pair |
| `host/engine-worker.js` | engine Worker implementing docs/host-engine.md |
| `guest/` | kernel config, initramfs `/init`, guest Dockerfile |
| `demo/` | demo page, static server, Playwright boot test |

## Build

Requires Docker with BuildKit, and `cargo` with the `x86_64-unknown-linux-musl` target to include
`webpod-agent` in the initramfs (`rustup target add x86_64-unknown-linux-musl`; without it the guest
is built without the agent).

```sh
engines/qemu-wasm/build.sh            # outputs to engines/qemu-wasm/dist/
```

Behind a TLS-intercepting proxy, put the proxy's root CA (one PEM certificate per `*.crt` file) in
a directory and pass it with `EXTRA_CA_DIR=/path/to/dir`. It is only trusted inside the build
containers.

Steps:

1. `cargo build -p webpod-agent --target x86_64-unknown-linux-musl` (static).
2. `guest/Dockerfile`: Linux 6.1 `bzImage` (`guest/linux-x86_64.config`: virtio PCI/blk/net/console,
   initramfs, EROFS, ext4, overlayfs, FUSE/virtio-fs, vsock) and a static busybox
   `initramfs.cpio.gz`. Its `/init` (`guest/init`) mounts the basics, creates
   `/dev/virtio-ports/<name>` links (there is no udev), starts `/sbin/webpod-agent` when the
   `org.webpod.agent` port exists, and runs a shell on the console (hvc0).
3. `Dockerfile`: emscripten builds of zlib, libffi, glib and pixman, then `qemu-system-x86_64` with
   `patches/` and `src/` applied; finally `file_packager.py` packs the BIOS files and the guest into
   `webpod-guest.data` and `engine-manifest.json` lists the assets.

Outputs (`dist/`):

| File | Size | |
|---|---|---|
| `qemu-system-x86_64.js` / `.wasm` / `.worker.js` | 11.7 MB wasm | ES module factory, pthread worker |
| `webpod-guest.data` + `webpod-guest-load.js` | 5.5 MB | emscripten preload package mounted at `/pack` |
| `engine-manifest.json` | | asset names, keys as in the boot message (`js`, `wasm`, `worker`, `data`, `dataLoader`) |
| `engine-worker.js` | | the engine Worker |
| `guest/bzImage`, `guest/initramfs.cpio.gz`, `agent/webpod-agent` | | guest artifacts |

## Engine Worker

`engine-worker.js` is a module Worker speaking the protocol in `docs/host-engine.md`: `boot` with
memory, cpus, extra kernel command line, the device table and absolute asset URLs; it answers
`channels` (the wasm memory plus `toEngine`/`fromEngine` ring offsets per device), `started`, and
`exit`/`error`. Device classes `console` (virtconsole, hvc0) and `agent` (virtserialport, name
from the device, default `org.webpod.agent`) and `blk` (virtio-blk-pci with the device's `serial`,
`sizeBytes`, `readOnly`; requests in the format of docs/abi.md "Block requests", e.g. served by
`webpod_fs::BlkServer`) are implemented; `net` slots are reported in `skipped` until its QEMU
backend lands.

A full build from scratch takes a while (glib dominates); the dependency stages are cached by
BuildKit, so rebuilding QEMU only reruns its own stages.

## Demo

```sh
(cd packages/abi && npx tsc -p .)
node engines/qemu-wasm/demo/serve.mjs engines/qemu-wasm/demo engines/qemu-wasm/dist \
  --mount /abi=packages/abi/dist
# open http://localhost:8088/   (?mem=1G&smp=2&agent=1&disk=64M)
```

The page starts `engine-worker.js`, boots with a console device (and the agent port with
`agent=1`) and connects the console rings to xterm.js with `@webpod/abi`. `serve.mjs` sends
`COOP: same-origin` and `COEP: require-corp` (`SharedArrayBuffer` needs cross-origin isolation). The
page loads xterm.js from unpkg.

`demo/boot-test.mjs` (Playwright) boots the page headless, waits for the shell, runs
`uname -a; echo sum=$((40+2))` and checks the output; with `--agent` it also checks that the
agent port is linked, the agent runs, and its first bytes reach the host ring; with `--disk` (and
`disk=64M`, an in-memory disk served by `demo/blk-mem.js`) it checks the serial, makes an ext
filesystem, writes 2 MiB of random data, remounts and verifies it:

```sh
npm i playwright && npx playwright install chromium
node engines/qemu-wasm/demo/boot-test.mjs 'http://localhost:8088/?agent=1&disk=64M' --agent --disk
```

## Measurements

Cold start (page load to shell prompt), headless Chromium 159, 4-core x86_64 sandbox, 512 MiB, 1 vCPU,
console on hvc0 through the webpod rings:

| Milestone | Time |
|---|---|
| rings announced (`channels`) | 0.3 s |
| guest `/init` reached (guest uptime) | 6.4 s |
| `webpod: init ready` visible in the page | 9.6 s |
| first agent bytes on the host | 9.7 s |
| shell prompt | 9.7-9.8 s |

Block path (in-memory disk, same setup): `mke2fs` on 64 MiB, 2 MiB random write, umount, mount,
`md5sum -c`: 16 s including the shell round trips, 580 read and 37 write requests, 4.3 MB each way.

The gap between guest uptime and page time is wasm download/compile plus BIOS and kernel
decompression before the guest clock starts.

## Known issues

- QEMU's own stdio chardev does not resume reading for virtconsole under emscripten (output works,
  input does not); the engine uses the `webpod` chardev instead and is built without xterm-pty.
