# 快速开始

[English](quickstart.md) | [简体中文](quickstart.zh-CN.md)

在 Vite 应用中运行一个 Linux pod：启动它、运行命令、显示终端，以及显示在其中运行的 Web 服务器。一切都在浏览器标签页中运行；服务器只提供静态文件。

## 1. 获取组件（一次即可）

从发布版获取（`docs/deploy.md` 的“发布资产”一节）：引擎、node 镜像和 npm 包，它们都已预先构建并相互匹配（镜像来自 webpodjs/webpod-images 同一版本的发布；0.3.2 及以前，镜像位于 webpodjs/webpod 自己的发布中）。

```sh
v=X.Y.Z   # 某个发布版的版本号：https://github.com/webpodjs/webpod/releases
base=https://github.com/webpodjs/webpod/releases/download/v$v
images=https://github.com/webpodjs/webpod-images/releases/download/v$v   # 0.3.2 及以前：images=$base
mkdir -p webpod/engine webpod/images/node && cd webpod
curl -L "$base/webpod-engine-qemu-wasm-$v.tar.zst" | tar --zstd -x -C engine
curl -L "$images/webpod-image-node-$v.tar.zst" | tar --zstd -x -C images/node
for p in abi sdk vite-plugin react fs-worker net-worker; do curl -LO "$base/webpodjs-$p-$v.tgz"; done
```

然后在第 2 步中安装这些 tarball（`npm install /path/to/webpod/webpodjs-*-$v.tgz @xterm/xterm`），并使用 `engine: "/path/to/webpod/engine"`、`images: { node: "/path/to/webpod/images/node" }`。镜像自带的启动快照让首次启动成为热启动（几秒钟，而不是大约 20 秒）。

或者从源码构建全部组件：

```sh
git clone https://github.com/webpodjs/webpod && cd webpod
npm install && npm run build                   # SDK、Vite 插件、React 组件
sh packages/fs-worker/build.sh                 # FS Worker（Rust -> wasm；需要 wasm-bindgen-cli）
sh packages/net-worker/build.sh                # net Worker（还需要支持 wasm32 的 clang）
sh engines/qemu-wasm/build.sh                  # 引擎，输出到 engines/qemu-wasm/dist（需要 Docker）
git clone https://github.com/webpodjs/webpod-images ../webpod-images
(cd ../webpod-images && ENGINE=../webpod/engines/qemu-wasm/dist sh build.sh node)   # dist/images/node，带启动快照（需要 mkfs.erofs >= 1.7）
```

引擎（QEMU-Wasm，GPL-2.0 许可，与 Apache-2.0 许可的各个包分开分发）是一个带有 `engine-manifest.json` 的 dist 目录。在第 2 步中，从 `/path/to/webpod/packages/{sdk,vite-plugin,react,fs-worker,net-worker}` 安装各个包，并使用 `engine: "/path/to/webpod/engines/qemu-wasm/dist"`、`images: { node: "/path/to/webpod-images/dist/images/node" }`。不设置 `ENGINE` 时镜像没有启动快照，首次启动是冷启动（大约 20 秒）。

## 2. 一个应用

```sh
npm create vite@latest my-pod -- --template react && cd my-pod
npm install /path/to/webpod/webpodjs-*-$v.tgz @xterm/xterm   # $v 与第 1 步相同，或者使用你自己构建的包
```

```js
// vite.config.js
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import webpod from "@webpodjs/vite-plugin";

export default defineConfig({
  plugins: [
    react(),
    webpod({ engine: "/path/to/webpod/engine", images: { node: "/path/to/webpod/images/node" } }),
  ],
});
```

```jsx
// src/App.jsx
import "@xterm/xterm/css/xterm.css";
import { bootPod, preview } from "virtual:webpod";
import { PodPreview, PodProvider, PodTerminal } from "@webpodjs/react";

const server = "require('http').createServer((q, s) => s.end('hello from the pod')).listen(3000)";

export default function App() {
  return (
    <PodProvider
      boot={async () => {
        const pod = await bootPod({ image: "node", id: "quickstart" });
        pod.spawn("node", ["-e", server]);
        return pod;
      }}
      preview={preview}
      fallback={<p>Booting…</p>}
    >
      <div style={{ height: 300 }}><PodTerminal /></div>
      <div style={{ height: 200 }}><PodPreview port={3000} /></div>
    </PodProvider>
  );
}
```

运行 `npx vite` 并打开页面：pod 开始启动（使用发布版的 node 镜像时，其启动快照让 pod 在几秒内就绪；没有启动快照的镜像要启动 Linux，大约 20 秒；镜像按需下载并缓存），终端是 pod 中的一个 shell，框架里显示服务器的页面。

不使用 React 时，`bootPod()` 返回 SDK 的 `Pod`：

```js
import { bootPod, preview } from "virtual:webpod";

const pod = await bootPod({ image: "node" });
console.log((await pod.exec("node", ["-e", "console.log(6 * 7)"])).stdout);   // "42\n"
await pod.fs.writeFile("/root/hello.txt", "hi");
const url = await pod.net.expose(3000, preview);                              // 用于 iframe
```

## 3. 下一步

- [webpod-examples](https://github.com/webpodjs/webpod-examples) 的 `mini-ide`：文件树、编辑器、终端和实时预览（`node test/e2e.mjs`）。
- [webpod-examples](https://github.com/webpodjs/webpod-examples) 的 `agent-sandbox`：面向 AI 代理的执行沙箱（超时、网络允许列表）。
- [用户指南](guide.zh-CN.md) 和 `packages/sdk/README.md`：完整 API（带 PTY 的 `spawn`、`fs`、`net`、快照、网络）。
- [部署](deploy.zh-CN.md)：响应头、在 CDN 上托管镜像、CORS 代理和中继。
- [宿主进程](host-exec.zh-CN.md)（实验性）：在浏览器自身的 JavaScript 引擎上运行 `node`、`npm` 和 `npx`，`npm install` 只需几秒而不是几分钟。

## 已知不足

- 请使用同一发布版的引擎和镜像：启动快照只能在制作它的那个引擎构建上恢复（否则首次启动是冷启动）。
- Safari / WebKit 运行客户机比 Chromium 和 Firefox 慢得多。
- 镜像中没有 `git`：需要它的操作会像在没有 git 的原生环境中一样失败（npm、pnpm 和 yarn 的 git 依赖，如 `github:user/repo`；changesets、husky、lint-staged；turbo 和 nx 的缓存输入，它们默认用 git 计算哈希）。git 的 WebAssembly 构建以工具包形式提供（`wpm install git`，见[工具](tools.zh-CN.md)）。
- 更多内容见各发布版的已知问题：GitHub 发布说明，以及 `docs/release-notes/`。
