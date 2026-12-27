# 升级到 0.7

[English](upgrade-0.7.md) | [简体中文](upgrade-0.7.zh-CN.md)

本页介绍基于 0.6.x 构建的应用迁移到 0.7.0 时需要修改或应当了解的内容。[发布说明](release-notes/0.7.0.zh-CN.md) 列出了全部变化；本页只包含需要应用做些什么的部分。

## 部署

- **一起部署 0.7 的引擎、FS 和 net Worker、host-exec 以及 SDK**，与每次发布相同，自行部署的执行源也随之更新（webpodexec.top 提供 `webpod/v0.7.0/`）。Vite 插件会复制全部这些文件。
- **host-exec 有新文件**：`landlock.js`（宿主进程的 landlock-run）和分块 `host-node-node-addon-system.js`（@deepseek-ai/node-addon-system 的 flock，在该插件 `dlopen` 时加载；`host-node-chunks.json` 列出了所有分块）。逐个列出文件的部署需加上它们，响应头与 host-exec 的其他文件相同。
- **`host-exec/*` 的 CSP 在 `script-src` 中包含 `data:`**：`default-src 'self'; script-src 'self' blob: data: 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'none'`（Vite 插件的 `HOST_EXEC_CSP`、其 `dist-exec/_headers`，[部署](deploy.zh-CN.md)）。宿主进程在程序的 ES 模块周围生成的小模块从 data: URL 加载；在不含 `data:` 的 CSP 下（为 0.6 自行编写的响应头）会像 0.6 一样把它们做成 blob，模块多的启动会更慢（DeepSeek Harness 慢 0.35 秒）。`'unsafe-eval'` 和 `blob:` 本已存在：`data:` 不会让此前无法运行的代码得以运行。
- **webpodexec.top 只提供 0.6 和 0.7 两条线**：0.7.0 停止提供 0.5.x（[webpod-exec 的 README](https://github.com/webpodjs/webpod-exec#versions-served)，“Versions served”）。使用 0.5.x SDK 且 Pod 使用默认执行源（`hostExec.node` 且未设置 `executionOrigin`）的应用将无法在那里启动（`ENGINE_UNAVAILABLE`）：升级它、为它提供自己的执行源，或设置 `executionOrigin: false`。

## Pod 中的服务器

- **`pod.fetch` 会保存 Pod 中服务器设置的 cookie**（`pod.net.cookies`，按主机和端口、路径、过期时间和 `Secure`，与浏览器相同，在 `Pod` 对象存在期间有效）并回传，这是浏览器的 `fetch()` 借助 `Cookie` 和 `Set-Cookie` 做不到的。原先用别的方式读取 `Set-Cookie` 并自行设置 `Cookie` 的应用可以不再这样做；不能把服务器的 cookie 回传的应用需清除它们（`pod.net.cookies`，[guide.zh-CN.md](guide.zh-CN.md)）。
- **`pod.net.webSocket(url, protocols?, { headers? })`** 用同样的 cookie 向 Pod 中的服务器打开 WebSocket，**`pod.spawn("node", args, { ipc: true })`** 为宿主 node 进程提供 IPC 通道（`p.ipc`）。两者均为新增：不使用它们的应用不受影响。

## 宿主进程

- **只读树**：`pod.hostExec.addTree` 也接受延迟树（`DeferredHostTree`：条目立即可用，文件数据稍后分批到达）。以原有方式提供的树行为不变。
- **纯宿主 Pod 的默认工具**在 coreutils 之外增加了 busybox、ripgrep 和 jq，均在其命令首次使用时下载，宿主 shell 也有了更多内置命令（`uname`、`stat`、`ps`、`timeout` 等）。原先发现没有 `grep` 就改用其他办法的脚本，现在会得到 busybox 的。`hostExec.defaultTools: false` 与以前一样不注册任何工具。
- **重写缓存**（`/workspace/.webpod/cache/acf`）多了一个保存小型重写结果的 `pack/` 目录；删除缓存仍然是安全的。

## 镜像

- **镜像会重新构建**，与每次发布一样，带有为 0.7 引擎制作的启动快照，其客户机内核启用了 Landlock。自己的镜像需用 0.7 的 `webpod-build` 重新构建，其启动快照才能恢复。
