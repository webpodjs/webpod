# webpod

[English](README.md) | [简体中文](README.zh-CN.md)

**使用 Rust 与 TypeScript 构建的浏览器内开源 Linux 容器运行时。**

`webpod` 可以在浏览器标签页中直接运行未修改的 x86-64 Linux 容器镜像。它由可插拔的 WebAssembly CPU 仿真引擎与 Rust 编写的宿主运行时（网络栈、OPFS/IndexedDB 持久化存储、EROFS 懒加载镜像、内存/磁盘快照、共享工作区 `/workspace`）组成，并提供可选的高速宿主执行层，用于在浏览器原生 JS/Wasm 引擎上运行 Node.js 与常见 WebAssembly 命令行工具。

## 核心特性

- **浏览器内完整 Linux 容器**：开箱运行 Alpine、Node.js、Python 或任意通过 `webpod-build` 转换的 OCI 镜像，通过容器内 Rust Agent 提供完整的进程、伪终端（PTY）、信号与文件系统语义。
- **高速 Node.js 与 Wasm 工具生态（`hostExec` 与 `wpm`）**：可在浏览器原生 JS/Wasm 引擎上运行 `node`、`npm`、`pnpm`、`yarn` 以及 `git`、`ripgrep`、`jq`、`sqlite3`、Python (Pyodide/CPython)、PostgreSQL、Valkey、PHP、DuckDB、`pandoc` 等命令行工具，同时共享容器文件系统、网络与端口空间。
- **持久化存储与快速启动**：只读根镜像基于 EROFS 按块懒加载（HTTP Range），可写数据盘持久化在 OPFS/IndexedDB，`/workspace` 支持宿主与容器实时双向同步及多标签页共享，配合启动快照实现秒级热启动。
- **完整浏览器网络栈与实时预览**：基于 Rust `smoltcp` 在 Web Worker 中实现透明 HTTP(S) 代理（`fetch()`）、WebSocket、独立 Pod CA 证书、可选 CORS 代理与 L4 中继（支持自托管及 Cloudflare Workers），并通过独立预览源（`pod.net.expose`）安全预览容器内 Web 服务。
- **开箱即用的前端工具链**：提供 `@webpodjs/sdk`、`@webpodjs/vite-plugin` 与 `@webpodjs/react`（`PodProvider`、`PodTerminal`、`PodPreview`、`PodFileTree`）。

## 快速开始

### 1. 安装依赖与资源

从发布页面下载对应版本的引擎与镜像（如 `node` 或 `node-fast`），或参考 [开发者文档](docs/contributing/development.zh-CN.md) 从源码构建：

```sh
npm install @webpodjs/sdk @webpodjs/vite-plugin @webpodjs/react @webpodjs/fs-worker @webpodjs/net-worker @xterm/xterm
```

### 2. 配置 Vite 插件

`webpod` 依赖跨源隔离响应头（`COOP`/`COEP`）以启用 `SharedArrayBuffer`。`@webpodjs/vite-plugin` 会自动配置所需响应头并托管引擎与镜像静态资源：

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

### 3. 启动容器并预览服务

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
      fallback={<p>正在启动容器…</p>}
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

也可以不依赖 React，直接使用 SDK：

```js
import { bootPod, preview } from "virtual:webpod";

const pod = await bootPod({ image: "node" });
const { stdout } = await pod.exec("node", ["-e", "console.log(6 * 7)"]);
console.log(stdout); // "42\n"

await pod.fs.writeFile("/workspace/hello.txt", "Hello, webpod!");
const previewUrl = await pod.net.expose(3000, preview);
```

## 文档导航

| 文档 | 简体中文 | English |
|---|---|---|
| **快速入门** | [docs/quickstart.zh-CN.md](docs/quickstart.zh-CN.md) | [docs/quickstart.md](docs/quickstart.md) |
| **使用指南** | [docs/guide.zh-CN.md](docs/guide.zh-CN.md) | [docs/guide.md](docs/guide.md) |
| **部署与安全隔离** | [docs/deploy.zh-CN.md](docs/deploy.zh-CN.md) | [docs/deploy.md](docs/deploy.md) |
| **宿主进程（快速 Node.js）** | [docs/host-exec.zh-CN.md](docs/host-exec.zh-CN.md) | [docs/host-exec.md](docs/host-exec.md) |
| **WebAssembly 命令行工具（`wpm`）** | [docs/tools.zh-CN.md](docs/tools.zh-CN.md) | [docs/tools.md](docs/tools.md) |
| **发布说明（0.4.3）** | [docs/release-notes/0.4.3.zh-CN.md](docs/release-notes/0.4.3.zh-CN.md) | [docs/release-notes/0.4.3.md](docs/release-notes/0.4.3.md) |
| **升级到 0.4** | [docs/upgrade-0.4.zh-CN.md](docs/upgrade-0.4.zh-CN.md) | [docs/upgrade-0.4.md](docs/upgrade-0.4.md) |
| **升级到 0.3** | [docs/upgrade-0.3.zh-CN.md](docs/upgrade-0.3.zh-CN.md) | [docs/upgrade-0.3.md](docs/upgrade-0.3.md) |
| **开发文档（架构与构建）** | [docs/contributing/development.zh-CN.md](docs/contributing/development.zh-CN.md) | [docs/contributing/development.md](docs/contributing/development.md) |
| **贡献指南** | — | [CONTRIBUTING.md](CONTRIBUTING.md) |

全部文档（含发布说明与设计文档）：[docs/README.zh-CN.md](docs/README.zh-CN.md)。

## 仓库目录结构

| 路径 | 说明 |
|---|---|
| `crates/webpod-abi` | 仿真引擎与宿主之间的共享内存 ABI 及无锁环形队列 |
| `crates/webpod-virtio` | virtio 设备后端实现 |
| `crates/webpod-net`、`crates/webpod-net-wasm` | 基于 `smoltcp` 的浏览器网络栈、DNS、TLS 拦截与出口路由 |
| `crates/webpod-fs`、`crates/webpod-fs-wasm` | OPFS/IndexedDB 存储、EROFS 懒加载镜像、9P 工作区服务与快照 |
| `crates/webpod-host` | `wasm-bindgen` 入口与 Worker 编排 |
| `crates/webpod-agent`、`crates/webpod-agent-proto` | 容器内 Agent 与控制面帧协议 |
| `crates/webpod-relay`、`crates/webpod-relay-proto` | 自托管 L4 网络中继与多路复用协议 |
| `crates/webpod-cors-proxy` | 参考 CORS 代理实现 |
| `crates/webpod-build` | 将 OCI 镜像转换为分块 webpod 镜像的 CLI 工具 |
| `engines/qemu-wasm` | 可插拔 QEMU-Wasm 仿真引擎（GPL-2.0，独立分发） |
| `packages/` | TypeScript 包：`@webpodjs/sdk`、`@webpodjs/vite-plugin`、`@webpodjs/react`、`@webpodjs/host-exec`、`@webpodjs/abi`、FS 与 Net Worker |

相关仓库：

| 仓库 | 内容 |
|---|---|
| [webpod-images](https://github.com/webpodjs/webpod-images) | 内置容器镜像（`base`、`node`、`node-fast`、`python`）：定义、CI 构建与 Release |
| [webpod-examples](https://github.com/webpodjs/webpod-examples) | 完整示例应用（`mini-ide`、`agent-sandbox`）与 [webpod.top](https://webpod.top) 演示站 |
| [webpod-exec](https://github.com/webpodjs/webpod-exec) | `webpodexec.top`：共享执行源（Cloudflare Worker） |
| [webpod-sandbox](https://github.com/webpodjs/webpod-sandbox) | `*.webpodsandbox.top`：预览源（Cloudflare Worker） |
| [webpod-edge](https://github.com/webpodjs/webpod-edge) | Cloudflare 上的 L4 中继与 CORS 代理（Worker + Durable Objects），带 Deploy to Cloudflare 按钮 |
| [webpod-tools](https://github.com/webpodjs/webpod-tools) | Wasm 工具包（`@webpodjs/tool-*`）的构建配方 |

## 开源许可

- `webpod` 主体 Rust crates、TypeScript 包、工具脚本与文档均采用 **Apache-2.0** 许可（详见 [LICENSE](LICENSE)）。
- `engines/qemu-wasm` 采用 **GPL-2.0** 许可，通过稳定的 ABI 边界独立构建与分发。
