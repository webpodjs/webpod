# 升级到 0.9

[English](upgrade-0.9.md) | [简体中文](upgrade-0.9.zh-CN.md)

本页说明基于 0.8.x 构建的应用迁移到 0.9.0 时需要修改或了解的内容。[发布说明](release-notes/0.9.0.zh-CN.md)列出了全部变化；本页只包括需要应用做些什么的部分。

## 部署

- **一起部署 0.9 的引擎、FS 和 net Worker、host-exec 与 SDK**，与每次发布相同；自建执行源也随之更新（webpodexec.top 提供 `webpod/v0.9.0/`）。Vite 插件会复制全部文件。
- **新增文件**：SDK 的 `exec/namespace.js`（iframe 对其嵌入方 key 的检查）。若部署时逐一列出文件，需要加上它，响应头与同目录其他文件相同。
- **webpodexec.top 只提供 0.8 和 0.9 两条版本线**：0.9.0 不再提供 0.7.x（[webpod-exec 的 README](https://github.com/webpodjs/webpod-exec#versions-served)“Versions served”）。使用 SDK 0.7.x 且 pod 用默认执行源（`hostExec.node` 且未设 `executionOrigin`）的应用将无法在那里启动（`ENGINE_UNAVAILABLE`）：请升级，或使用自建执行源，或设置 `executionOrigin: false`。

## 执行源

- **按嵌入方划分的执行源是新功能，需要显式启用**（[deploy.zh-CN.md](deploy.zh-CN.md)“按嵌入方划分的执行源”）：继续使用 `Pod.defaultExecutionOrigin` 或自己的 `executionOrigin` 的应用无需改动。若应用的页面与其他嵌入方的页面共用一个顶层站点（同一域名的各个子域上的页面），就设置 `Pod.defaultExecutionOrigin = NAMESPACED_EXECUTION_ORIGIN`（或作为 `executionOrigin` 传入），并把同一个值传给 `Pod.listStorage`、`Pod.deleteStorage`、`Pod.listSharedStorage` 和 `Pod.deleteSharedStorage`。
- **它的存储是新的**：在共享执行源中运行过的 pod 留在那里，在按嵌入方划分的执行源中则从空开始启动；不会迁移任何内容。切换后若要保留用户的 pod，应用需要自行复制其文件（例如对工作区使用 `exportTar` 和 `importTar`），或继续在原处启动旧的 pod。
- **key 取自嵌入页面的源**：同一个应用换到另一个源（另一个子域、端口或协议）就会得到另一个执行源，其中是另一批 pod。
- **SDK 创建的 iframe 现在总是把本页面的源作为 referrer 发送**（`referrerPolicy="origin"`），对所有执行源都如此：自建执行源会在 `Referer` 中看到应用的源，与默认策略下相同。
- **在 `<key>.<domain>` 上自建执行源时**，那里只提供 0.9（及以后）的 iframe，并对其页面检查 `Referer`：更早的 iframe 会接纳其 `webpod-exec.json` 列出的任何应用。webpodjs/webpod-exec 的 Worker 为 webpodexec.top 做了这些。
