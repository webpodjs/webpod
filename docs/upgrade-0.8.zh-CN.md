# 升级到 0.8

[English](upgrade-0.8.md) | [简体中文](upgrade-0.8.zh-CN.md)

本页说明基于 0.7.x 构建的应用迁移到 0.8.0 时需要修改或了解的内容。[发布说明](release-notes/0.8.0.zh-CN.md)列出了全部变化；本页只包括需要应用做些什么的部分。

## 部署

- **0.8 的引擎、FS 与 net Worker、host-exec 和 SDK 要一起部署**，与每个版本一样，自建的执行源也要随之更新（webpodexec.top 提供 `webpod/v0.8.0/`）。Vite 插件会复制全部文件。
- **新增文件**：host-exec 的 `node-lib-stream-iter.json`（Node 24 的 `stream/iter`，Node lib 的一个分块），以及 SDK 的 `exec/share.js` 与 `exec/pod-ops.js`（执行源中 Pod 的 `pod.share()`）。逐个列出文件的部署要加上它们，响应头与所在目录的其他文件相同。响应头本身与 0.7 相同。
- **webpodexec.top 只提供 0.7 与 0.8 两条版本线**：0.8.0 去掉 0.6.x（[webpod-exec 的 README](https://github.com/webpodjs/webpod-exec#versions-served)“Versions served”）。使用 SDK 0.6.x、且 Pod 使用默认执行源（`hostExec.node` 且未设 `executionOrigin`）的应用将无法在那里启动（`ENGINE_UNAVAILABLE`）：请升级，或使用自建的执行源，或设置 `executionOrigin: false`。

## Node 24

- **宿主进程运行 Node 24.24.0 LTS，镜像中的 `node` 也是**（`node:24-alpine3.24`）：`process.version` 为 v24，Node 24 的变化在两边都生效：移除与弃用的 API、新的默认值（`require()` ES 模块、`.ts` 文件的类型剥离），以及在主线程上同步运行的 ES 模块加载器。用 `module.register` 注册的加载器会让每次 import 阻塞等待其钩子线程，与 Node 24 相同：等待主线程事件循环的钩子会永远等待。请对照 Node 24 检查项目及其依赖的 `engines`。
- **在客户机中为 Node 22 构建的原生插件要在那里重新构建**（`npm rebuild`）：Node 24 的 ABI 不同（`NODE_MODULE_VERSION` 137，以前是 127）。宿主进程照旧通过宿主模式的替身加载插件。
- **宿主进程的名字仍是 `node`**：Node 24 把主线程命名为 `MainThread`，客户机中 node 进程在 `ps`、`pgrep` 和 `/proc/<pid>/stat` 里显示的就是这个名字；宿主进程在这些地方仍显示 `node`（纯宿主 Pod 中的 `ps`、宿主进程的 `/proc`）。按名字查找 node 进程的脚本，在宿主上要匹配 `node`，在客户机中要匹配 `MainThread`；按命令行查找（`pgrep -f node`）则两边都能找到。
- **Node 24 较新的加密功能**（Ed448 与 X448、ML-DSA 与 ML-KEM、Argon2、KMAC、AES-OCB、ChaCha20-Poly1305）交给常规 node，在客户机中运行：纯宿主 Pod 没有可运行它们的地方。

## 宿主进程

- **带 `--experimental-vm-modules` 的进程在宿主上运行**（参数或 `NODE_OPTIONS` 中带有它：jest 的 ESM 模式、DeepSeek Harness 0.4 的 PTC 运行时），以前它交给常规 node。在其环境中设置 `WEBPOD_NODE=guest` 可让它留在客户机中。
- **`vm.Script` 与 `vm.compileFunction` 函数中的 `import()` 交给它的 `importModuleDynamically`**，与 node 相同。没有该回调时以 `ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING` 拒绝（未带 `--experimental-vm-modules` 时为 `_FLAG`），以前宿主进程把它交给 node 的加载器。依赖旧行为的代码请传 `importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER`。

## 共享 Pod

- **`pod.share()` 与 `Pod.attach()` 是新增的**：不使用它们的应用不受影响。attach 的页面也要使用 0.8 的 SDK；执行源中的 Pod 需要该执行源为 0.8.0（更早的执行源以 `UNSUPPORTED` 拒绝）。与自己打开的其他源窗口共享时，共享的页面不能发送 `Cross-Origin-Opener-Policy: same-origin`（可用 `same-origin-allow-popups` 或不发送），否则那个窗口的 `opener` 为 `null`（[guide.zh-CN.md](guide.zh-CN.md)“把 Pod 共享给另一个页面”）。

## 镜像

- **0.8.2：按名称给出的内置镜像就是该镜像**（`Pod.boot({ image: "node-fast" })`）。在执行源中运行、选项给出内置镜像（`base`、`node`、`node-fast`、`python`、`webpod/<name>`）且没有 `engine.fs`（或以数据形式给出但没有 `init.imageUrl`）的 pod，会启动该执行源上的镜像副本，带上它的启动快照、宿主共享、net Worker、`hostExec.guestPath` 和 `tools`。此前 `image` 在这里只是标签：这样的 pod 启动的是引擎自带的最小客户机（busybox），找不到 `node` 和 `git`。需要那个客户机的应用不传 `image`。没有应用自己的引擎（无 `engine.manifestUrl`、无 `engine.fs`）时，内置镜像的 pod 现在运行在 `Pod.defaultExecutionOrigin` 中，此前会以 `ENGINE_UNAVAILABLE` 失败。自带 `engine.fs` 的 pod（Vite 插件的 `bootPod`）以及运行在应用页面中的 pod 不受影响。
- **自行指定执行源（`executionOrigin`）**、按名称给出 `image` 且没有 `engine.fs` 的应用（webcode-sdk 的 `podOptions()` 的形式）需要该执行源为 0.8.2 *且带有 `images/<name>/`*，否则自行传入 `engine.fs`。此前这样的 pod 启动最小客户机，现在会失败：执行源为 0.8.2 之前的 SDK 时 `UNSUPPORTED`，为 0.8.2 但不提供该镜像（只部署了 `sdk/`、Worker 和引擎）时 `ENOENT`，其 build.json 加载失败（离线、5xx）时 `EIO`。要保留最小客户机，不传 `image`。
- **使用 SDK 0.8.1、执行源为 0.8.2 的应用**，只要选项给出不含 `fs` 的引擎（`engine: { onLog }`、`engine: { manifestUrl }`），也会得到该镜像：由 frame 解析，应用无需任何修改。完全没有 `engine` 时，0.8.2 之前的 SDK 仍在应用页面中以 `ENGINE_UNAVAILABLE` 失败。
- **镜像重新构建**，与每个版本一样，带有为 0.8 引擎制作的启动快照。`node` 与 `node-fast` 是 Node 24，并带有 bash、git 和 ripgrep：根磁盘大 18 MiB（按需下载），启动快照大小不变。自建镜像要用 0.8 的 `webpod-build` 重新构建，其启动快照才能恢复。
