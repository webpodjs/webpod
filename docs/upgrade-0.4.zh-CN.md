# 升级到 0.4

[English](upgrade-0.4.md) | [简体中文](upgrade-0.4.zh-CN.md)

基于 0.3.x 的应用迁移到 0.4.0 时需要改动或了解的内容。完整内容见发布说明（[0.4.0](release-notes/0.4.0.zh-CN.md) 以及 [GitHub release](https://github.com/webpodjs/webpod/releases/tag/v0.4.0)）；本页只列出需要应用配合的部分。像以前一样用 `bootPod` 或 `Pod.boot` 启动 Pod、并提供同一版本文件的应用无需任何改动。

## 开始之前

- **“所有组件使用同一版本”现在会被检查**：与 SDK 不同版本的 host-exec Worker 或 net Worker 会使宿主进程不可用（`pod.hostExec.status.node` 为 `"unavailable"`，其 `reason` 写明双方版本，并给出警告）：本应在宿主上运行的进程会在容器中运行。请提供与 SDK 同一版本的 `@webpodjs/host-exec` 的 `dist/` 与 net Worker（vite 插件与 `webpodexec.top` 都是如此）。仓库本身的构建（`0.0.0`）不参与比较。
- **自建的执行源** 需要提供 0.4.0 的 `exec-frame.html` 及其文件：应用与 frame 之间的控制通道升级为版本 2，0.3.x 的 frame 会拒绝 0.4 的应用（`protocol 2 (this execution origin speaks 1)`）。默认的 `webpodexec.top` 为每个 SDK 版本提供独立路径。
- **已有的 Pod 保留其文件**：工作区、数据盘与宿主共享在 0.3.x 与 0.4.0 之间可以互相打开。
- **Cloudflare 上的 relay 与 CORS 代理** 现在从 [webpodjs/webpod-edge](https://github.com/webpodjs/webpod-edge) 部署（本仓库已移除 `edge/cloudflare`）；协议不变。

## 启动

- **`Pod.boot` 仍在容器就绪后返回**，除非设置了 `waitFor: "host"`。设置后，在引擎启动之前 `pod.backend.host` 会抛出 `UNSUPPORTED`，在容器就绪之前 `pod.backend.bootedFrom` 与 `agent` 为空，需要容器的操作会等待它：读取这些值的代码之前请先 `await pod.ready.guest`（[用户指南](guide.zh-CN.md) 的“guest 就绪之前”）。
- **设备 Worker 归 Pod 所有**：`engine.fs` 或 `engine.net` 的 attachment 一直服务到 `pod.dispose()` 为止（由它停止），不受引擎状态影响。启动快照或内存快照恢复失败时，会在同一个 FS Worker 上冷启动：每次启动只调用一次 `engine.fs` 工厂函数（以前冷启动回退时会再调用一次）。统计回退时创建的 Worker 数、或期望 FS Worker 随引擎一起停止的代码需要相应调整。
- **镜像的启动快照可以在每次启动时恢复**（`engine.bootSnapshotResume: "always"`、`bootPod({ bootSnapshotResume })`），需要显式开启：它会在每次启动时丢弃容器在 `/workspace`、`$HOME`、`/tmp` 之外对根文件系统的改动。

## 自定义后端与 Worker

- **`PodBackend`** 新增了若干可选成员（`guestState`、`guest`、`onGuest`、`podCa`、`listens`）：自定义后端无需实现。
- **自定义的 net Worker**（`netWorker(url)` 使用其他脚本）会在引擎的 `attach` 之前收到 `{ type: "start" }`，需要以 `{ type: "started" }` 应答；收到 `{ type: "detach" }` 时以 `{ type: "detached" }` 应答（`packages/net-worker/README.md` 的“Messages”）。**自定义的 FS Worker** 在一个不是 Pod 最后一个的引擎结束时会收到 `{ type: "detach-engine" }`，需要以 `{ type: "engine-detached" }` 应答。
- **TypeScript**：`EngineOptions.manifestUrl` 改为可选（纯宿主 Pod 没有它；带容器的 Pod 仍然需要，缺少时报 `ENGINE_UNAVAILABLE`），引擎 Pod 的 `pod.backend` 为 `StagedEngineBackend`（`bootedFrom` 可能为 `null`）。

## 从 0.4.0 到 0.4.1

- **处理信号的宿主进程不再仅凭 `p.kill()` 就会结束**：信号会交给它的处理函数（node 的 `process.on`、WASIX 程序的信号回调：git 清理它未完成的克隆），处理函数可能让它继续运行，与原生相同。必须让它结束时，应在超时后发送 SIGKILL（先 `p.kill()`，若 `p.exit` 仍未完成再 `p.kill("SIGKILL")`）：见 [0.4.1 的发布说明](release-notes/0.4.1.zh-CN.md#从-040-升级)。
- **0.4.1 的镜像** 带有客户机 agent 对进入客户机的空闲宿主连接的修复，以及面向手机和平板的 384 MiB 启动快照（`boot-384m/`，与 `boot/` 一起传入）。

## 从 0.4.1 到 0.4.2

- **0.4.2 的镜像** 列出了其 `PATH` 的目录（build.json 和 `images.json` 中的 `guestPath`）：Vite 插件会传入它，因此客户机就绪之前启动的 wpm 工具会立即在宿主上运行。不使用插件启动的应用，可从 `images.json` 取得并传入 `hostExec: { guestPath }`；不传时，工具的路由与 0.4.1 相同（[0.4.2 的发布说明](release-notes/0.4.2.zh-CN.md#从-041-升级)）。

## 从 0.4.2 到 0.4.3

- **0.4.3 的引擎重新构建**（客户机的下载使用低优先级）：把它和 0.4.3 的 SDK 一起部署。执行源或自行托管的 host-exec 应完整提供 host-exec 的 `dist/`，包括 SDK 在客户机启动期间预先获取的 `boot-files.json`（[0.4.3 的发布说明](release-notes/0.4.3.zh-CN.md#从-042-升级)）。
