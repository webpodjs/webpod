# webpod 开发文档

[English](development.md) | [简体中文](development.zh-CN.md)

本文档面向希望从源码构建 `webpod`、参与 Rust 运行时或 TypeScript SDK 开发、构建自定义容器镜像或打包 WebAssembly CLI 工具的开发者。

---

## 1. 系统架构概览

`webpod` 通过精简的共享内存 ABI（`crates/webpod-abi`）将 GPL 许可的 CPU 仿真引擎与 Apache-2.0 许可的宿主运行时解耦。所有重负载 I/O 均在独立 Web Worker 中执行，Worker 之间通过 `SharedArrayBuffer` 上的无锁 SPSC 环形队列通信：

```
主线程（@webpodjs/sdk、@webpodjs/react）
  ├── Engine Worker（engines/qemu-wasm，GPL-2.0）
  │     └── x86-64 Linux Guest + 容器内 webpod-agent（virtio-serial / vsock）
  ├── FS Worker（crates/webpod-fs-wasm + packages/fs-worker）
  │     └── EROFS 按块懒加载缓存、OPFS/IDB 数据盘、9P /workspace 服务、快照
  ├── Net Worker（crates/webpod-net-wasm + packages/net-worker）
  │     └── smoltcp TCP/IP 协议栈、Fake-IP DNS、TLS 拦截、fetch/CORS/中继路由
  ├── Host Exec Workers（packages/host-exec，可选独立执行源）
  │     └── 在浏览器原生 JS/Wasm 引擎上直接执行 Node.js 与 WASI/WASIX 工具
  └── Preview Service Worker
        └── 将预览 iframe 的 HTTP 请求路由至容器或宿主进程监听的 TCP 端口
```

更多底层协议与设计文档位于 `docs/design/`：
- [共享内存 ABI 与环形队列](../design/abi.md)
- [宿主 ↔ 引擎通信协议](../design/host-engine.md)
- [容器内 Agent 协议](../design/agent-protocol.md)
- [存储与快照机制](../design/storage.md)（以及 `docs/design/` 下的工作区文件系统、打包、快照与 OPFS 配额设计）
- [宿主进程（Host Exec）](../host-exec.md) 与 [WASIX-lite 设计](../design/wasix-lite.md)
- [L4 中继协议](../design/relay-protocol.md) 与 [CORS 代理协议](../design/cors-proxy-protocol.md)

---

## 2. 仓库目录说明

### Rust Workspace（`crates/`）

- `webpod-abi`：引擎与宿主之间的共享内存环形队列和设备通道 ABI。
- `webpod-virtio`：virtio-blk、virtio-net、virtio-9p、virtio-console 后端实现。
- `webpod-fs` / `webpod-fs-wasm`：EROFS 分块读取、OPFS/IDB 块存储、9P 工作区服务、快照管理及其 `wasm-bindgen` 封装。
- `webpod-net` / `webpod-net-wasm`：基于 `smoltcp` 的 TCP/IP 栈、DNS 转发与 Fake-IP、TLS 拦截、HTTP/WebSocket 出口及其 `wasm-bindgen` 封装。
- `webpod-host`：宿主侧编排库。
- `webpod-agent` / `webpod-agent-proto`：静态 musl 编译的容器内 Agent（进程管理、PTY、文件同步、inotify 重放、host-exec shim）及其帧协议。
- `webpod-relay` / `webpod-relay-proto`：自托管 L4 TCP/UDP 中继服务端与协议定义。
- `webpod-cors-proxy`：参考 HTTP CORS 代理二进制程序。
- `webpod-build`：将 OCI 容器镜像转换为分块 EROFS webpod 镜像的命令行工具。

### TypeScript Monorepo（`packages/`）

- `@webpodjs/abi`：TypeScript 版共享内存环形队列实现。
- `@webpodjs/sdk`：核心 `Pod` API、执行源桥接、预览 Service Worker、`wpm` 客户端。
- `@webpodjs/fs-worker` / `@webpodjs/net-worker`：封装 Rust Wasm 产物的 Web Worker 入口。
- `@webpodjs/host-exec`：宿主 Node.js 运行时、WASI/WASIX 执行器及生态兼容层。
- `@webpodjs/vite-plugin`：Vite 开发/预览中间件（COOP/COEP 响应头、静态资源托管、`virtual:webpod`）。
- `@webpodjs/react`：React 组件套件（`PodProvider`、`PodTerminal`、`PodPreview`、`PodFileTree`）。
- `packages/e2e`：基于 Playwright 的端到端测试套件。

### 其他目录

- `engines/qemu-wasm`：QEMU-Wasm 构建脚本、补丁与引擎 Worker（GPL-2.0）。
- `scripts/`：发布打包脚本（`scripts/release/`）。Wasm 工具构建配方及编译器构建脚本位于 [webpod-tools](https://github.com/webpodjs/webpod-tools) 仓库。

其他仓库：内置镜像（`base`、`node`、`node-fast`、`python`）在 [webpod-images](https://github.com/webpodjs/webpod-images)；示例应用（`mini-ide`、`agent-sandbox`）与 webpod.top 在 [webpod-examples](https://github.com/webpodjs/webpod-examples)；webpodexec.top 与 webpodsandbox.top 站点在 [webpod-exec](https://github.com/webpodjs/webpod-exec) 与 [webpod-sandbox](https://github.com/webpodjs/webpod-sandbox)；Cloudflare 上的中继与 CORS 代理（Worker + Durable Objects）在 [webpod-edge](https://github.com/webpodjs/webpod-edge)。

---

## 3. 开发环境依赖

| 工具 | 用途 |
|---|---|
| Rust（`1.85+`，edition 2024，见 `rust-toolchain.toml`） | 编译 `crates/` 下所有 Rust 项目 |
| `wasm32-unknown-unknown` 目标 + `wasm-bindgen-cli` | 构建 `fs-worker` 与 `net-worker` 的 Wasm 产物 |
| 支持 `wasm32` 目标的 `clang` | 编译 `net-worker` 及可选的 `host-exec` Wasm 编解码器 |
| Node.js `22+` 与 npm | 构建 TypeScript 工作区与运行单元测试/E2E 测试 |
| `mkfs.erofs >= 1.7` | 构建容器镜像（webpod-images 的 `build.sh`） |
| Emscripten SDK（emsdk） | 仅在需要从源码重新编译 `engines/qemu-wasm` 时需要 |

---

## 4. 从源码构建

### 构建 Rust Crates 与 Wasm Workers

```sh
# 运行所有 Rust 单元测试
cargo test --workspace

# 构建 FS Worker 与 Net Worker 的 Wasm 包
sh packages/fs-worker/build.sh
sh packages/net-worker/build.sh
```

### 构建 TypeScript 包

```sh
npm install
npm run build
```

> **关于 `@webpodjs/host-exec`**：构建该包需要下载固定版本的 Node.js 源码压缩包（约 50 MB，带 SHA-256 校验，仅首次下载并缓存至 `~/.cache/webpod/node-src/`）。离线环境下可通过环境变量 `NODE_SRC=/path/to/node-src` 手动指定，或允许构建跳过该包。详见 `packages/host-exec/README.md`。

### 构建内置镜像

内置镜像位于 [webpod-images](https://github.com/webpodjs/webpod-images) 仓库，使用本仓库的 `webpod-build` 构建（本仓库的检出放在其旁边，或用 `WEBPOD` 指定）：

```sh
git clone https://github.com/webpodjs/webpod-images ../webpod-images && cd ../webpod-images
sh build.sh base        # 或 node、node-fast（需先在本仓库 npm run build -w @webpodjs/host-exec 构建 wpm）、python
```

镜像产物会输出到其 `dist/images/<name>/`。使用 `webpod-build` 转换任意自定义 OCI 镜像的方法请参阅该仓库的 README。

### 构建 QEMU-Wasm 引擎（可选）

日常开发可直接解压对应版本的预编译引擎压缩包 `webpod-engine-qemu-wasm-<version>.tar.zst`。如需从源码编译引擎（包含精简 Linux 内核、内置 `webpod-agent` 的 initramfs 及 QEMU-Wasm 补丁），请参考 `engines/qemu-wasm/README.md`。

---

## 5. 测试与代码检查

### 格式检查、静态分析与单元测试

```sh
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
npm test
```

### Host-Exec 与端到端测试

- **Host-Exec 测试**：`packages/host-exec` 包含覆盖 Node.js API、网络及 WASI/WASIX 行为的单元测试与浏览器测试，详见 `packages/host-exec/README.md`。
- **浏览器 E2E 测试**：`packages/e2e` 使用 Playwright 在 Chromium、Firefox 和 WebKit 上运行端到端测试（`npm run e2e -w packages/e2e`，或 `e2e:chromium`、`e2e:firefox`、`e2e:webkit`；配置见 `packages/e2e/playwright.config.ts`）。

### 在 TLS 拦截代理之后测量性能

Chromium 不会把带证书错误的响应存入 HTTP 缓存，即使该错误被忽略（Playwright 的 `ignoreHTTPSErrors`、`--ignore-certificate-errors`）。如果出网网关用浏览器不信任的 CA 重新签发 TLS 证书，对远程源（`webpodexec.top`、CDN）的每个请求都会重新下载：每个宿主进程的 Worker 都会重新下载 host-exec 的脚本（在这种环境中，wasm 版 `git --version` 需要 610 至 820 毫秒，缓存生效时约 100 毫秒；`node -e ''` 为 100 至 625 毫秒，对比 20 至 290 毫秒），启动时间也会失真。这样测得的耗时不能代表用户实际看到的情况。

测量时，应让 Chromium 信任网关的 CA，而不是忽略证书错误：在启动参数中加入 `--ignore-certificate-errors-spki-list=<SPKI 哈希>`（`chromium.launch({ args })`，不设 `ignoreHTTPSErrors`），即网关各证书公钥的 SHA-256 的 base64（`openssl s_client -connect <host>:443 -showcerts`，然后对每个证书执行 `openssl x509 -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64`），或者把该 CA 加入 Chromium 的 NSS 数据库（`certutil -d sql:$HOME/.pki/nssdb -A -t C,, -n gateway -i ca.pem`）。`localhost` 上的页面不受影响。功能测试仍可使用 `ignoreHTTPSErrors`（`packages/e2e/playwright.config.ts`，host-exec 的联网用例用 `PW_IGNORE_HTTPS_ERRORS=1`）。

---

## 6. 构建 Wasm 命令行工具包

[webpod-tools](https://github.com/webpodjs/webpod-tools) 仓库的 `scripts/tools/` 目录维护了 `@webpodjs/tool-*` 系列工具包（`git`、`ripgrep`、`jq`、`sqlite`、`coreutils`、`curl`、`cpython`、`pyodide`、`postgres`、`valkey`、`php`、`duckdb`、`pandoc`）的可复现构建配方。每个配方均从上游源码编译至 `wasm32-wasip1` 或 `wasix-lite`，附带开源许可与源码清单，并与原生二进制进行一致性验证；每个版本的完整源码以该仓库的 Release 发布。详见其 `scripts/tools/README.md`。本仓库中用到它们的脚本（`scripts/release/gate-linux.sh`、`packages/host-exec/test/fixtures/wxprobe/build.sh`）通过 `WEBPOD_TOOLS` 指定其检出目录（默认为与本仓库同级的 `../webpod-tools`）。

---

## 7. 版本发布

所有 npm 包、仿真引擎与内置镜像共享统一版本号，发布与打包流程由 `scripts/release/` 管理，分支模型、发布清单与资产打包步骤详见 [release.zh-CN.md](release.zh-CN.md)。
