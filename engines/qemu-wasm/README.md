# QEMU-Wasm engine

GPL-licensed emulation engine, built and distributed separately from the Apache-2.0 webpod host.
It talks to the host only through the ABI defined in `crates/webpod-abi` (see `docs/abi.md`).

The engine is [ktock/qemu-wasm](https://github.com/ktock/qemu-wasm) (QEMU 8.2 with a TCG backend
that compiles hot translation blocks to Wasm modules, plus MTTCG), built with emscripten 3.1.50,
pinned to commit `0ef7b4e2`.

## Build

Requires Docker with BuildKit.

```sh
engines/qemu-wasm/build.sh            # outputs to engines/qemu-wasm/dist/
```

Behind a TLS-intercepting proxy, put the proxy's root CA (one PEM certificate per `*.crt` file) in
a directory and pass it with `EXTRA_CA_DIR=/path/to/dir`. It is only trusted inside the build
containers.

Steps:

1. `guest/Dockerfile`: Linux 6.1 `bzImage` (`guest/linux-x86_64.config`, virtio PCI/blk/net/console,
   initramfs) and a static busybox `initramfs.cpio.gz` whose `/init` (`guest/init`) mounts the
   basics and runs a shell on the console.
2. `Dockerfile`: emscripten builds of zlib, libffi, glib and pixman, then `qemu-system-x86_64`;
   finally `file_packager.py` packs the BIOS files and the guest into `webpod-guest.data`.

Outputs (`dist/`):

| File | Size | |
|---|---|---|
| `qemu-system-x86_64.js` / `.wasm` / `.worker.js` | 11.7 MB wasm | ES module factory, pthread worker |
| `webpod-guest.data` + `webpod-guest-load.js` | 5.0 MB | emscripten preload package mounted at `/pack` |
| `guest/bzImage`, `guest/initramfs.cpio.gz` | | guest artifacts |

A full build from scratch takes a while (glib dominates); the dependency stages are cached by
BuildKit, so rebuilding QEMU only reruns its own stages.

## Demo

```sh
node engines/qemu-wasm/demo/serve.mjs engines/qemu-wasm/demo engines/qemu-wasm/dist
# open http://localhost:8088/   (?mem=1G&smp=2&console=serial|virtio)
```

`serve.mjs` sends `COOP: same-origin` and `COEP: require-corp` (`SharedArrayBuffer` needs cross-origin
isolation). The page loads xterm.js and xterm-pty from unpkg.

`demo/boot-test.mjs` (Playwright) boots the page headless, waits for the shell, runs
`uname -a; echo sum=$((40+2))` and checks the output:

```sh
npm i playwright && npx playwright install chromium
node engines/qemu-wasm/demo/boot-test.mjs http://localhost:8088/
```

## Measurements

Cold start (page load to shell prompt), headless Chromium 159, 4-core x86_64 sandbox, 512 MiB, 1 vCPU,
console on ttyS0:

| Milestone | Time |
|---|---|
| guest `/init` reached (guest uptime) | 5.9-6.6 s |
| `webpod: init ready` visible in the page | 9.1-9.9 s |
| shell prompt | 9.3-10.1 s |

The gap between guest uptime and page time is wasm download/compile plus BIOS and kernel
decompression before the guest clock starts.

## Known issues

- With `console=virtio` the guest's output reaches the page but input does not: QEMU's stdio
  chardev does not resume reading for virtconsole under emscripten. The webpod ring chardev
  (channel mode, next increment) replaces stdio for both console and agent ports.
