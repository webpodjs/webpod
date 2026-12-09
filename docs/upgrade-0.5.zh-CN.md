# 升级到 0.5

[English](upgrade-0.5.md) | [简体中文](upgrade-0.5.zh-CN.md)

本页介绍基于 0.4.x 构建的应用迁移到 0.5.0 时需要修改或应当了解的内容。发布说明列出了全部变更；本页只包含需要应用做出处理的部分。

## Vite 插件的路径

- **资源位于 SDK 版本目录之下**，与 webpodexec.top 相同。它们原来位于 `<base>webpod/<name>/`，现在位于 `<base>webpod/v0.5.0/engine/`、`fs-worker/`、`net-worker/`、`host-exec/` 和 `images/<name>/`；构建产物位于 `dist/webpod/v0.5.0/` 下。
  - `virtual:webpod` 的 `base`、`urls` 和 `images` 使用新路径。如果你的代码自己拼写路径（例如 `"/webpod/fs-worker/worker.js"`），请改为从 `base` 或 `urls` 获取。
  - 如果你曾把插件的 `path` 设为 `"webpod/v<version>"` 来得到这种布局，请改回 `"webpod"` 或删除该选项。
- **执行源的文件同样位于 `webpod/v0.5.0/` 下**，在 `dist-exec/` 中以及 `vite dev` 和 `vite preview` 下都是如此。iframe 页面现在是 `webpod/v0.5.0/sdk/exec-frame.html`，原来是根路径下的 `sdk/exec-frame.html`。
  - `executionOrigin.url` 仍然是 `dist-exec/` 的托管位置。
  - 如果你曾把 `url` 指向 webpodexec.top 的版本目录（`https://webpodexec.top/webpod/v0.4.2/`），请改为 `https://webpodexec.top/`。
  - `bootPod({ executionOrigin: "<某个 exec-frame.html 的 URL>" })` 同样适用于 `dist-exec/` 的副本和 webpodexec.top：两者布局相同。
- **为旧路径编写的响应头规则**（`/webpod/fs-worker/*`，以及执行源中的 `/sdk/*`、`/host-exec/*` 等）现在必须包含版本目录。`dist-exec/_headers` 已包含新规则。
  - 发布版本的 `fs-worker/`、`net-worker/` 和 `host-exec/` 可以永久缓存（`Cache-Control: public, max-age=31536000, immutable`），执行源的 `sdk/` 也可以。`vite preview` 会发送这个响应头，`dist-exec/_headers` 中也有它。
  - `engine/` 和 `images/` 请保持重新验证：它们是你自己的目录（[部署](deploy.zh-CN.md)，“`vite build` 的产物”）。

## 更小的首次下载

- **需要提供两个 gzip 副本**（首次打开约少下载 29 MB）：引擎的客户机包 `engine/webpod-guest.data.gz`（在 0.5 的引擎 dist 中，并列在其 `engine-manifest.json` 里），以及宿主进程使用的 npm 只读树 `host-exec/tree.bin.gz`（`vite build` 会把它写在 `hostExec.tree` 旁边；否则用 `gzip -9 -k tree.bin` 生成）。请按原样提供，不要带 `Content-Encoding`（[部署](deploy.zh-CN.md)，“响应头”）。没有它们时会直接获取文件本身，与 0.4 相同。
- **Node 的 lib 分为多个文件**：host-exec 的 `node-lib.json` 包含进程常用的部分（4.5 MB，gzip 后 1.0 MB；0.4 中为 8.6 MB 和 2.4 MB），Node 的 lib 的其余部分放在它旁边的 `node-lib-*.json` 文件中（TypeScript 的类型剥离、acorn、REPL、测试运行器、QUIC），页面在某个进程首次需要其中一个时获取它，并在空闲时获取全部。像 Vite 插件和 webpodexec.top 那样完整复制 host-exec 的 `dist/` 的部署已经包含它们。逐个列出文件的部署必须加上它们：缺少某个文件时，需要它的进程会回退到客户机中运行（[宿主进程](host-exec.zh-CN.md)）。

## 启动

- **`waitFor: "workspace"`** 是新增的（`docs/guide.zh-CN.md` 的“guest 就绪之前”），不使用它时没有任何变化。类型为此有两处放宽：
  - `HostExecStatus.node` 可能为 `"starting"`，但仅在使用它时出现。由 TypeScript 检查穷尽性的、针对 `node` 的 `switch` 需要加上这一分支。
  - `pod.ready` 新增了 `workspace`。
- **自定义的 net Worker**（使用其他脚本的 `netWorker(url)`）：SDK 发送 `start` 的时间可能晚于启动开始时。0.5 的 net Worker 在收到第一条这类消息时才获取其 wasm，而不是在加载时获取。
