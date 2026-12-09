# webpod

[English](README.md) | [简体中文](README.zh-CN.md)

**Open-source Linux containers in the browser, built with Rust and TypeScript.**

`webpod` runs unmodified x86-64 Linux container images directly inside a browser tab. It combines a pluggable WebAssembly CPU emulation engine with a Rust-powered host runtime (networking, OPFS/IndexedDB storage, lazy EROFS images, snapshots, and a shared `/workspace`), plus an optional high-speed host execution layer for Node.js and WebAssembly CLI tools.

## Highlights

- **Real Linux containers in the browser**: Boot Alpine, Node.js, Python, or custom OCI images (`webpod-build`) with full process, PTY, signal, and filesystem semantics via an in-guest Rust agent.
- **Fast Node.js & CLI tools (`hostExec` & `wpm`)**: Run `node`, `npm`, `pnpm`, `yarn`, and WebAssembly CLI tools (`git`, `ripgrep`, `jq`, `sqlite3`, Python/Pyodide, PostgreSQL, Valkey, PHP, DuckDB, `pandoc`) directly on the browser's JavaScript/Wasm engine while sharing the pod's filesystem, network, and ports.
- **Persistent storage & fast boots**: Lazy HTTP Range loading for EROFS root images, chunked OPFS/IndexedDB data disks, live shared `/workspace` with cross-tab coordination, and boot/memory snapshots for multi-second warm starts.
- **Complete browser networking & live previews**: Rust (`smoltcp`) TCP/IP stack in a Web Worker with transparent HTTP(S) via `fetch()`, WebSockets, per-pod CA, optional CORS proxy and L4 relay (self-hosted or Cloudflare), and isolated iframe previews (`pod.net.expose`).
- **Developer-ready SDK**: `@webpodjs/sdk`, `@webpodjs/vite-plugin`, and `@webpodjs/react` (`PodProvider`, `PodTerminal`, `PodPreview`, `PodFileTree`).

## Quick Start

### 1. Install packages and assets

Download the prebuilt engine and `node-fast` (or `node`) image from a release, or build them from source (see [Developer Guide](docs/contributing/development.md)):

```sh
npm install @webpodjs/sdk @webpodjs/vite-plugin @webpodjs/react @webpodjs/fs-worker @webpodjs/net-worker @xterm/xterm
```

### 2. Configure Vite

`webpod` requires Cross-Origin Isolation (`COOP`/`COEP`) for `SharedArrayBuffer`. `@webpodjs/vite-plugin` configures the required headers and serves the engine and image assets automatically:

```js
// vite.config.js
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import webpod from "@webpodjs/vite-plugin";

export default defineConfig({
  plugins: [
    react(),
    webpod({
      engine: "/path/to/engine-dist",
      images: { node: "/path/to/images/node" },
    }),
  ],
});
```

### 3. Boot a pod

```jsx
// src/App.jsx
import "@xterm/xterm/css/xterm.css";
import { bootPod, preview } from "virtual:webpod";
import { PodPreview, PodProvider, PodTerminal } from "@webpodjs/react";

const server =
  "require('http').createServer((req, res) => res.end('Hello from webpod!')).listen(3000)";

export default function App() {
  return (
    <PodProvider
      boot={async () => {
        const pod = await bootPod({ image: "node", id: "quickstart" });
        pod.spawn("node", ["-e", server]);
        return pod;
      }}
      preview={preview}
      fallback={<p>Booting pod…</p>}
    >
      <div style={{ height: 320 }}>
        <PodTerminal />
      </div>
      <div style={{ height: 240 }}>
        <PodPreview port={3000} />
      </div>
    </PodProvider>
  );
}
```

Or use the SDK directly without React:

```js
import { bootPod, preview } from "virtual:webpod";

const pod = await bootPod({ image: "node" });
const { stdout } = await pod.exec("node", ["-e", "console.log(6 * 7)"]);
console.log(stdout); // "42\n"

await pod.fs.writeFile("/workspace/hello.txt", "Hello, webpod!");
const previewUrl = await pod.net.expose(3000, preview);
```

## Documentation

| Document | English | 简体中文 |
|---|---|---|
| **Quick Start** | [docs/quickstart.md](docs/quickstart.md) | [docs/quickstart.zh-CN.md](docs/quickstart.zh-CN.md) |
| **User Guide** | [docs/guide.md](docs/guide.md) | [docs/guide.zh-CN.md](docs/guide.zh-CN.md) |
| **Deployment & Isolation** | [docs/deploy.md](docs/deploy.md) | [docs/deploy.zh-CN.md](docs/deploy.zh-CN.md) |
| **Host Processes (Fast Node.js)** | [docs/host-exec.md](docs/host-exec.md) | [docs/host-exec.zh-CN.md](docs/host-exec.zh-CN.md) |
| **WebAssembly CLI Tools (`wpm`)** | [docs/tools.md](docs/tools.md) | [docs/tools.zh-CN.md](docs/tools.zh-CN.md) |
| **Release notes (0.4.2)** | [docs/release-notes/0.4.2.md](docs/release-notes/0.4.2.md) | [docs/release-notes/0.4.2.zh-CN.md](docs/release-notes/0.4.2.zh-CN.md) |
| **Upgrading to 0.4** | [docs/upgrade-0.4.md](docs/upgrade-0.4.md) | [docs/upgrade-0.4.zh-CN.md](docs/upgrade-0.4.zh-CN.md) |
| **Upgrading to 0.3** | [docs/upgrade-0.3.md](docs/upgrade-0.3.md) | [docs/upgrade-0.3.zh-CN.md](docs/upgrade-0.3.zh-CN.md) |
| **Developer Guide** | [docs/contributing/development.md](docs/contributing/development.md) | [docs/contributing/development.zh-CN.md](docs/contributing/development.zh-CN.md) |
| **Contributing** | [CONTRIBUTING.md](CONTRIBUTING.md) | — |

All documents, including release notes and design documents: [docs/README.md](docs/README.md).

## Repository Layout

| Path | Description |
|---|---|
| `crates/webpod-abi` | Engine ↔ host shared-memory ABI and lock-free ring buffers |
| `crates/webpod-virtio` | virtio device backends |
| `crates/webpod-net`, `crates/webpod-net-wasm` | Browser TCP/IP stack (`smoltcp`), DNS, TLS MITM, and egress routing |
| `crates/webpod-fs`, `crates/webpod-fs-wasm` | OPFS/IndexedDB storage, lazy EROFS images, workspace 9P server, snapshots |
| `crates/webpod-host` | `wasm-bindgen` entry and Worker orchestration |
| `crates/webpod-agent`, `crates/webpod-agent-proto` | In-guest agent and framed control protocol |
| `crates/webpod-relay`, `crates/webpod-relay-proto` | Self-hosted L4 relay and multiplexing protocol |
| `crates/webpod-cors-proxy` | Reference CORS proxy implementation |
| `crates/webpod-build` | CLI to convert OCI images into chunked webpod images |
| `engines/qemu-wasm` | Pluggable QEMU-Wasm emulation engine (GPL-2.0, distributed separately) |
| `packages/` | TypeScript packages: `@webpodjs/sdk`, `@webpodjs/vite-plugin`, `@webpodjs/react`, `@webpodjs/host-exec`, `@webpodjs/abi`, FS & Net Workers |

Related repositories:

| Repository | Contents |
|---|---|
| [webpod-images](https://github.com/webpodjs/webpod-images) | Built-in container images (`base`, `node`, `node-fast`, `python`): definitions, CI builds, releases |
| [webpod-examples](https://github.com/webpodjs/webpod-examples) | Complete example apps (`mini-ide`, `agent-sandbox`) and the [webpod.top](https://webpod.top) demo |
| [webpod-exec](https://github.com/webpodjs/webpod-exec) | `webpodexec.top`, the shared execution origin (Cloudflare Worker) |
| [webpod-sandbox](https://github.com/webpodjs/webpod-sandbox) | `*.webpodsandbox.top`, the preview origins (Cloudflare Worker) |
| [webpod-edge](https://github.com/webpodjs/webpod-edge) | The L4 relay and the CORS proxy on Cloudflare (Worker + Durable Objects), with a Deploy to Cloudflare button |
| [webpod-tools](https://github.com/webpodjs/webpod-tools) | Build recipes of the Wasm tool packages (`@webpodjs/tool-*`) |

## License

- All `webpod` host runtime crates, TypeScript packages, tools, and documentation are licensed under **Apache-2.0** (see [LICENSE](LICENSE)).
- `engines/qemu-wasm` is licensed under **GPL-2.0** and distributed separately across the ABI boundary.
