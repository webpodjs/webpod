# webpod

Linux containers in the browser, written in Rust. An open-source, high-compatibility alternative to
container2wasm and WebContainers.

Start with [docs/quickstart.md](docs/quickstart.md) (a pod in a Vite app) and
[docs/deploy.md](docs/deploy.md); [docs/host-exec.md](docs/host-exec.md) runs node and npm on the
browser's own engine (experimental), and [docs/tools.md](docs/tools.md) installs command-line tools
built for WebAssembly (git, ripgrep, jq, SQLite, Python, PostgreSQL,...). See
[] for the background and architecture, and
[CONTRIBUTING.md](CONTRIBUTING.md) for the workflow.

## Layout

| Path | Content |
|---|---|
| `crates/webpod-abi` | Engine <-> host ABI |
| `crates/webpod-virtio` | virtio device backends |
| `crates/webpod-net` | Browser network stack and egress routing |
| `crates/webpod-fs` | OPFS / IndexedDB storage, lazy images, snapshots |
| `crates/webpod-host` | wasm-bindgen entry, Worker orchestration |
| `crates/webpod-agent` | In-guest agent |
| `crates/webpod-relay-proto`, `crates/webpod-relay` | Relay protocol and self-hosted relay |
| `crates/webpod-cors-proxy` | Reference CORS proxy |
| `crates/webpod-build` | OCI -> webpod image CLI |
| `engines/qemu-wasm` | GPL emulation engine, distributed separately |
| `packages/` | TypeScript packages: `@webpodjs/sdk`, `@webpodjs/vite-plugin`, `@webpodjs/react`, the FS and net Workers |
| `examples/` | Example apps (mini IDE, agent sandbox) |
| `images/` | Built-in image definitions |
| `bench/` | Benchmarks |

## License

Apache-2.0, except `engines/qemu-wasm` (GPL-2.0, distributed separately).
