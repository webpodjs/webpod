# webpod Developer Guide

[English](development.md) | [简体中文](development.zh-CN.md)

This guide is for contributors and developers building `webpod` from source, extending its Rust runtime or TypeScript SDK, creating custom images, or packaging WebAssembly CLI tools.

---

## 1. Architecture Overview

`webpod` separates the GPL CPU emulation engine from the Apache-2.0 host runtime behind a minimal shared-memory ABI (`crates/webpod-abi`). Heavy I/O runs off the main thread in dedicated Web Workers communicating over lock-free SPSC ring buffers in `SharedArrayBuffer`:

```
Main Thread (@webpodjs/sdk, @webpodjs/react)
  ├── Engine Worker (engines/qemu-wasm, GPL-2.0)
  │     └── x86-64 Linux guest + webpod-agent (virtio-serial / vsock)
  ├── FS Worker (crates/webpod-fs-wasm + packages/fs-worker)
  │     └── EROFS lazy chunk cache, OPFS/IDB data disk, 9P /workspace, snapshots
  ├── Net Worker (crates/webpod-net-wasm + packages/net-worker)
  │     └── smoltcp TCP/IP stack, fake-IP DNS, TLS MITM, fetch/CORS/relay router
  ├── Host Exec Workers (packages/host-exec, optional execution origin)
  │     └── Native browser JS/Wasm execution for Node.js & WASI/WASIX tools
  └── Preview Service Worker
        └── Routes preview iframe HTTP requests into guest/host TCP ports
```

Key design documents in `docs/design/`:
- [ABI & Ring Buffers](../design/abi.md)
- [Host ↔ Engine Protocol](../design/host-engine.md)
- [Guest Agent Protocol](../design/agent-protocol.md)
- [Storage & Snapshots](../design/storage.md) (plus `docs/design/workspace-fs.md`, `docs/design/workspace-packs.md`, `docs/design/snapshot.md`, `docs/design/opfs-quota.md`)
- [Host Processes](../host-exec.md) & [WASIX-lite Design](../design/wasix-lite.md)
- [Relay Protocol](../design/relay-protocol.md) & [CORS Proxy Protocol](../design/cors-proxy-protocol.md)

---

## 2. Repository Structure

### Rust Workspace (`crates/`)

- `webpod-abi`: Shared-memory ring buffer & virtio/channel ABI definitions.
- `webpod-virtio`: virtio-blk, virtio-net, virtio-9p, virtio-console backends.
- `webpod-fs` / `webpod-fs-wasm`: Chunked EROFS reader, OPFS/IDB block store, 9P workspace server, snapshot manager, and its `wasm-bindgen` wrapper.
- `webpod-net` / `webpod-net-wasm`: `smoltcp` TCP/IP stack, DNS forwarder/fake-IP, TLS interception, HTTP/WS egress, and its `wasm-bindgen` wrapper.
- `webpod-host`: Host-side orchestration crate.
- `webpod-agent` / `webpod-agent-proto`: Static musl in-guest agent (process spawning, PTY, file sync, inotify replay, host-exec shim) and its framed wire protocol.
- `webpod-relay` / `webpod-relay-proto`: Self-hosted L4 TCP/UDP relay server and protocol.
- `webpod-cors-proxy`: Reference HTTP CORS proxy binary.
- `webpod-build`: CLI for converting OCI container images into chunked EROFS webpod images.

### TypeScript Monorepo (`packages/`)

- `@webpodjs/abi`: TypeScript implementation of the shared-memory ring buffer.
- `@webpodjs/sdk`: Core `Pod` API, execution origin bridge, preview worker, `wpm` client.
- `@webpodjs/fs-worker` / `@webpodjs/net-worker`: Web Worker entrypoints wrapping the Rust Wasm builds.
- `@webpodjs/host-exec`: Host Node.js runtime, WASI/WASIX runner, and compatibility layer.
- `@webpodjs/vite-plugin`: Vite dev/preview middleware (COOP/COEP headers, asset serving, `virtual:webpod`).
- `@webpodjs/react`: React components (`PodProvider`, `PodTerminal`, `PodPreview`, `PodFileTree`).
- `packages/e2e`: Playwright end-to-end test suite.

### Other Directories

- `engines/qemu-wasm`: QEMU-Wasm build scripts, patches, and engine Worker (GPL-2.0).
- `scripts/`: Release packaging (`scripts/release/`). The Wasm CLI tool recipes and compiler builds are in [webpod-tools](https://github.com/webpodjs/webpod-tools).

In other repositories: the built-in images (`base`, `node`, `node-fast`, `python`) in [webpod-images](https://github.com/webpodjs/webpod-images); the example apps (`mini-ide`, `agent-sandbox`) and webpod.top in [webpod-examples](https://github.com/webpodjs/webpod-examples); the sites webpodexec.top and webpodsandbox.top in [webpod-exec](https://github.com/webpodjs/webpod-exec) and [webpod-sandbox](https://github.com/webpodjs/webpod-sandbox); the Cloudflare relay and CORS proxy (Worker + Durable Objects) in [webpod-edge](https://github.com/webpodjs/webpod-edge).

---

## 3. Toolchain Prerequisites

| Tool | Purpose |
|---|---|
| Rust (`1.85+`, edition 2024; see `rust-toolchain.toml`) | Building all crates in `crates/` |
| `wasm32-unknown-unknown` target + `wasm-bindgen-cli` | Building `fs-worker` and `net-worker` Wasm modules |
| `clang` with `wasm32` target support | Building `net-worker` (C/ring/TLS) and optional `host-exec` Wasm codecs |
| Node.js `22+` & npm | Building TypeScript workspaces and running unit/E2E tests |
| `mkfs.erofs >= 1.7` | Building container images (webpod-images' `build.sh`) |
| Emscripten SDK (emsdk) | Only needed when rebuilding `engines/qemu-wasm` |

---

## 4. Building from Source

### Rust Crates & Wasm Workers

```sh
# Check and test all Rust crates
cargo test --workspace

# Build the FS and Net Worker Wasm bundles
sh packages/fs-worker/build.sh
sh packages/net-worker/build.sh
```

### TypeScript Packages

```sh
npm install
npm run build
```

> **Note on `@webpodjs/host-exec`**: Building `host-exec` requires the pinned Node.js source archive (downloaded once into `~/.cache/webpod/node-src/`, ~50 MB, SHA-256 verified). In offline environments, set `NODE_SRC=/path/to/node-src` or allow the build to skip `@webpodjs/host-exec` with a warning. See `packages/host-exec/README.md` for details.

### Building Images

The images are in [webpod-images](https://github.com/webpodjs/webpod-images), built with this repository's `webpod-build` (a checkout of it next to this one, `WEBPOD`):

```sh
git clone https://github.com/webpodjs/webpod-images ../webpod-images && cd ../webpod-images
sh build.sh base        # or node, node-fast (wpm: npm run build -w @webpodjs/host-exec here first), python
```

Output artifacts are placed under its `dist/images/<name>/`. See its README for custom OCI image builds using `webpod-build`.

### Building the QEMU-Wasm Engine (Optional)

Most contributors can unpack a prebuilt `webpod-engine-qemu-wasm-<version>.tar.zst` release asset. To build the engine from source (including the Linux kernel, initramfs with `webpod-agent`, and QEMU-Wasm patches), follow `engines/qemu-wasm/README.md`.

---

## 5. Testing & Quality Checks

### Formatting, Linting & Unit Tests

```sh
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
npm test
```

### Running Host-Exec & End-to-End Tests

- **Host-exec suite**: `packages/host-exec` includes unit and browser tests covering Node.js APIs, networking, and WASI/WASIX execution. See `packages/host-exec/README.md`.
- **Browser E2E suite**: `packages/e2e` runs Playwright tests across Chromium, Firefox, and WebKit against built engine/image assets (`npm run e2e -w packages/e2e`, or `e2e:chromium`, `e2e:firefox`, `e2e:webkit`; configuration in `packages/e2e/playwright.config.ts`).

### Measuring Performance Behind a TLS-Inspecting Proxy

Chromium does not keep a response with a certificate error in its HTTP cache, even when the error is ignored (Playwright's `ignoreHTTPSErrors`, `--ignore-certificate-errors`). Behind an egress gateway that re-signs TLS with a CA the browser does not trust, every request to a remote origin (`webpodexec.top`, a CDN) is then fetched again: each host process's Worker downloads host-exec's scripts anew (a wasm `git --version` took 610 to 820 ms there, about 100 ms with the cache working; `node -e ''` 100 to 625 ms against 20 to 290), and boot times are off as well. Timings taken that way do not say what users see.

For measurements, have Chromium trust the gateway's CA instead of ignoring the error: `--ignore-certificate-errors-spki-list=<SPKI hashes>` among its launch arguments (`chromium.launch({ args })`, no `ignoreHTTPSErrors`), the base64 SHA-256 of the gateway's certificates' public keys (`openssl s_client -connect <host>:443 -showcerts`, then for each certificate `openssl x509 -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64`), or add the CA to Chromium's NSS database (`certutil -d sql:$HOME/.pki/nssdb -A -t C,, -n gateway -i ca.pem`). Pages on `localhost` are not affected. The functional suites can keep `ignoreHTTPSErrors` (`packages/e2e/playwright.config.ts`, `PW_IGNORE_HTTPS_ERRORS=1` for host-exec's internet cases).

---

## 6. Building Wasm CLI Tool Packages

The [webpod-tools](https://github.com/webpodjs/webpod-tools) repository's `scripts/tools/` directory contains reproducible build recipes for `@webpodjs/tool-*` packages (`git`, `ripgrep`, `jq`, `sqlite`, `coreutils`, `curl`, `cpython`, `pyodide`, `postgres`, `valkey`, `php`, `duckdb`, `pandoc`). Each recipe compiles upstream sources to `wasm32-wasip1` or `wasix-lite`, packages licenses and source manifests, and verifies behavior against a native build; each version's complete source is a release of that repository. See its `scripts/tools/README.md`. The scripts here that build or test with them (`scripts/release/gate-linux.sh`, `packages/host-exec/test/fixtures/wxprobe/build.sh`) take a checkout of it from `WEBPOD_TOOLS` (default `../webpod-tools`, beside this checkout).

---

## 7. Releases

All packages, the engine, and built-in images share a single version number managed by the scripts in `scripts/release/`. See [release.md](release.md) for the branch model, the release checklist and asset packaging steps.
