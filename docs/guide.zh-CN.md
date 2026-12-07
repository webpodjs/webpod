# webpod 使用文档（用户指南）

[English](guide.md) | [简体中文](guide.zh-CN.md)

本文档介绍如何在 Web 应用中集成和使用 **webpod**，涵盖跨源隔离配置、启动容器、进程与终端控制、文件系统与快照、网络与实时预览、高速 Node.js 宿主执行模式以及 WebAssembly 命令行工具生态。

---

## 1. 环境要求与浏览器支持

### 跨源隔离（Cross-Origin Isolation）

`webpod` 使用 `SharedArrayBuffer` 与 WebAssembly 多线程进行 Worker 间无锁通信和 CPU 仿真，因此宿主页面必须返回以下 HTTP 响应头以开启跨源隔离：

```http
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

使用 `@webpodjs/vite-plugin` 时，插件会在 `vite dev` 和 `vite preview` 阶段自动注入上述响应头。生产环境的 CDN 与反向代理配置请参阅 [docs/deploy.md](deploy.md)。

### 浏览器兼容性

- **Chromium（Chrome / Edge）**：完整支持（OPFS 同步句柄、JSPI、高速宿主执行模式）。
- **Firefox**：完整支持（OPFS、JSPI，默认开启工作区小文件打包优化）。
- **Safari / WebKit（macOS & iOS）**：支持（自动处理 OPFS/IndexedDB 回退与工作区打包）。由于 WebKit 下纯 CPU 仿真较慢，Node.js 场景建议搭配 `node-fast` 镜像并启用 `hostExec`。

---

## 2. 安装包与静态资源

一个完整的 `webpod` 运行环境由以下三部分组成，且三者**必须使用相同版本**：

1. **npm 包**：`@webpodjs/sdk`、`@webpodjs/fs-worker`、`@webpodjs/net-worker`，以及按需安装的 `@webpodjs/vite-plugin`、`@webpodjs/react`、`@webpodjs/host-exec`。
2. **仿真引擎**：`webpod-engine-qemu-wasm-<version>.tar.zst`（GPL-2.0 协议，独立分发）。
3. **容器镜像**：内置镜像（`base`、`node`、`node-fast`、`python`）或通过 `webpod-build` 转换的自定义 OCI 镜像。

> **提示**：每个内置镜像都包含与对应版本引擎绑定的启动快照（Boot Snapshot）。保持引擎与镜像版本一致时，首次启动只需数秒即可热恢复；若版本不匹配，容器会自动回退到约 20 秒的冷启动流程。

---

## 3. 启动一个 Pod

### 通过 `@webpodjs/vite-plugin` 启动（推荐）

```js
// vite.config.js
import { defineConfig } from "vite";
import webpod from "@webpodjs/vite-plugin";

export default defineConfig({
  plugins: [
    webpod({
      engine: "/path/to/engine-dist",
      images: {
        "node-fast": "/path/to/images/node-fast",
      },
      hostExec: true,
    }),
  ],
});
```

```js
import { bootPod, preview } from "virtual:webpod";

const pod = await bootPod({
  image: "node-fast",
  id: "my-workspace",
});
```

### 直接使用 `@webpodjs/sdk`

```ts
import { Pod } from "@webpodjs/sdk";

const pod = await Pod.boot({
  id: "my-workspace",
  engine: {
    url: "/engine/engine-worker.js",
    manifestUrl: "/engine/engine-manifest.json",
  },
  image: "/images/node-fast/image-manifest.json",
  memoryMB: 1024,
  hostExec: { node: true },
});
```

在页面卸载或销毁容器时，请调用 `await pod.dispose()` 以确保未落盘的 OPFS 与工作区数据安全刷写。

---

## 4. 运行进程与交互终端

### 执行单次命令（`pod.exec`）

```ts
const res = await pod.exec("node", ["-e", "console.log(process.version)"], {
  cwd: "/workspace",
  env: { NODE_ENV: "development" },
});

console.log(res.exitCode, res.stdout, res.stderr);
```

`pod.exec` 默认对每个输出流缓存最多 `16 MiB`（`maxBuffer`）。对于输出量极大的命令，可传入 `{ truncate: "tail" }` 仅保留末尾输出。

### 流式进程与伪终端 PTY（`pod.spawn`）

```ts
const proc = pod.spawn("sh", ["-l"], {
  cwd: "/workspace",
  pty: { cols: 80, rows: 24 },
});

// 读取输出流或写入标准输入
const reader = proc.stdout.getReader();
const writer = proc.stdin.getWriter();

// 调整终端尺寸或发送信号
proc.resize?.(100, 30);
proc.kill("SIGINT");

const { exitCode, signal } = await proc.exit;
```

---

## 5. 文件系统、持久化与快照

每个 Pod 包含三层存储结构：

| 挂载点 | 底层存储 | 行为说明 |
|---|---|---|
| `/`（根镜像） | 只读 EROFS 分块镜像 | 按需通过 HTTP Range 懒加载，并在 OPFS 中按块缓存 |
| `/data`（可写叠加层） | OPFS / IndexedDB 块设备 | 跨刷新持久化，按 Pod `id` 隔离 |
| `/workspace`（共享工作区） | 基于 9P 的共享卷（OPFS） | 页面（`pod.fs`）与容器/宿主进程实时互通，支持变更监听与多标签页共享 |

### 文件读写示例

```ts
await pod.fs.mkdir("/workspace/src", { recursive: true });
await pod.fs.writeFile("/workspace/src/index.js", "console.log('hi');\n");
const content = await pod.fs.readFile("/workspace/src/index.js", "utf8");
const entries = await pod.fs.readdir("/workspace/src");
```

批量写入大量文件时，建议传入 `{ durable: false }` 并在写入完成后调用一次 `await pod.fs.sync()`，或者直接使用 `pod.fs.importTar()` / `pod.fs.exportTar()`。

### 快照保存与恢复

```ts
// 保存当前内存与磁盘状态快照
const snap = await pod.snapshot("after-install");

// 后续随时恢复
await pod.restore(snap.id);
```

更多关于配额管理、工作区小文件打包与 IndexedDB 回退的细节，请参阅 [docs/design/storage.md](design/storage.md)。

---

## 6. 网络与服务实时预览

### 出站网络（Egress）

默认情况下，容器及宿主进程的 HTTP(S) 与 WebSocket 流量会通过浏览器原生 `fetch()` / `WebSocket` 透明发出，并由每 Pod 独立的 CA 证书完成 TLS 信任。对于已开放 CORS 的源（如 npm、PyPI）可开箱即用。

如需访问未开放 CORS 的站点或使用原始 TCP/UDP 协议，可配置 CORS 代理或 L4 中继：

```ts
const pod = await bootPod({
  image: "node-fast",
  network: {
    corsProxy: "https://cors.example.com",
    relay: {
      url: "wss://relay.example.com",
      token: "<jwt>",
    },
  },
});
```

若运行不可信代码，建议设置 `mode: "none"` 并配置显式白名单路由（详见 [docs/deploy.md](deploy.md)）。

### 入站预览（`pod.net.expose` 与 `pod.fetch`）

可将容器内或宿主执行进程监听的任意端口直接暴露为可嵌入 `<iframe>` 的预览地址，或在页面中直接发起请求：

```ts
// 在独立预览源上暴露 5173 端口，供 iframe 加载
const url = await pod.net.expose(5173, preview);

// 直接从宿主页面调用容器内 HTTP 接口
const resp = await pod.fetch("http://localhost:5173/api/health");
```

默认情况下预览运行在独立的预览源（Preview Origin），容器内页面无法访问宿主应用的 DOM、Cookie 或 OPFS 存储。

---

## 7. 高速 Node.js（`hostExec`）与 Wasm 工具（`wpm`）

### 宿主执行模式（Host Exec）

纯 x86-64 CPU 仿真具备极高的兼容性，而 Node.js 依赖安装与构建工具在浏览器原生 JS 引擎上运行则快一个数量级以上。使用 `node-fast` 镜像并开启 `hostExec: { node: true }` 后：

- `node`、`npm`、`npx`、`pnpm`、`yarn`、`corepack` 以及常见前端框架与工具链（Vite、Next.js、Angular、Astro、Nuxt、SvelteKit、Gatsby、Jest、Vitest、Prisma、TypeScript）会在独立执行源（Execution Origin）的 Web Worker 中高速运行。
- 常见原生插件会自动加载对应的 WebAssembly 替代实现（如 `esbuild`、`rollup`、`rolldown`、`lightningcss`、`@swc/core`、`better-sqlite3`、`sqlite3`、`sharp`、`oxlint`、`oxfmt` 等）。
- 遇到不支持的系统特性时，会自动透明回退到 Linux 容器内执行。

完整选项与行为说明请参阅 [docs/host-exec.md](host-exec.md)。

### 安装 WebAssembly 命令行工具（`wpm`）

内置 Node 镜像预装了 `wpm`，可一键安装运行在宿主 Wasm 引擎上的常用开发工具：

```sh
# 在容器终端中执行：
wpm install git ripgrep jq sqlite
wpm install pyodide     # Python 3.14 + pip + uvicorn/FastAPI/Flask/Django
wpm install cpython     # 高速启动的 CPython 3.15 脚本解释器
wpm install postgres    # PostgreSQL (PGlite) 服务与 psql 客户端
wpm install valkey      # Valkey/Redis 服务与 CLI
wpm install php duckdb curl pandoc
```

也可以通过 SDK 的 `pod.tools.install("git")` 以编程方式安装，或在项目 `.webpod/tools.json` 中锁定工具版本。详见 [docs/tools.md](tools.md)。

---

## 8. React 组件套件（`@webpodjs/react`）

`@webpodjs/react` 提供开箱即用的 UI 组件与 Hooks：

- `<PodProvider boot={...} preview={...}>`：管理容器生命周期并提供上下文。
- `<PodTerminal />`：基于 xterm.js 的交互式容器终端。
- `<PodPreview port={3000} />`：带加载与重试状态的沙箱预览 iframe。
- `<PodFileTree />`：实时同步 `/workspace` 的文件树组件。
- `usePod()` / `useProcess()`：用于操作当前容器与进程状态的 Hooks。

完整应用范例可参考 [webpod-examples](https://github.com/webpodjs/webpod-examples) 仓库中的 `mini-ide`（迷你在线 IDE）与 `agent-sandbox`（AI Agent 代码执行沙箱）。
