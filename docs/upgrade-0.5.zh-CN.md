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

- **需要提供两个 gzip 副本**（首次打开约少下载 29 MB）：引擎的客户机包 `engine/webpod-guest.data.gz`（在 0.5 的引擎 dist 中，并列在其 `engine-manifest.json` 里），以及宿主进程使用的 npm 只读树 `host-exec/tree.bin.gz`（`vite build` 会把它写在 `hostExec.tree` 旁边；否则用 `gzip -9 -k tree.bin` 生成）。请按原样提供，不要带 `Content-Encoding`（[部署](deploy.zh-CN.md)，“响应头”）。没有它们时会直接获取文件本身，与 0.4 相同。引擎 dist 中还有一个 ROM 包 `engine/webpod-guest-roms.data`（以及 `webpod-guest-roms.data.gz`、`webpod-guest-roms-load.js` 和 `webpod-guest-roms-load.mjs`），从快照恢复时会改为加载它而不是客户机包：逐个列出文件的部署也要提供它们。没有它时，恢复会像 0.4 一样加载完整的客户机包。
- **Node 的 lib 分为多个文件**：host-exec 的 `node-lib.json` 包含进程常用的部分（4.5 MB，gzip 后 1.0 MB；0.4 中为 8.6 MB 和 2.4 MB），Node 的 lib 的其余部分放在它旁边的 `node-lib-*.json` 文件中（TypeScript 的类型剥离、acorn、REPL、测试运行器、QUIC），页面在某个进程首次需要其中一个时获取它，并在空闲时获取全部。像 Vite 插件和 webpodexec.top 那样完整复制 host-exec 的 `dist/` 的部署已经包含它们。逐个列出文件的部署必须加上它们：缺少某个文件时，需要它的进程会回退到客户机中运行（[宿主进程](host-exec.zh-CN.md)）。

## 启动

- **`waitFor: "workspace"`** 是新增的（`docs/guide.zh-CN.md` 的“客户机就绪之前”），不使用它时没有任何变化。类型为此有两处放宽：
  - `HostExecStatus.node` 可能为 `"starting"`，但仅在使用它时出现。由 TypeScript 检查穷尽性的、针对 `node` 的 `switch` 需要加上这一分支。
  - `pod.ready` 新增了 `workspace`。
- **自定义的 net Worker**（使用其他脚本的 `netWorker(url)`）：SDK 发送 `start` 的时间可能晚于启动开始时。0.5 的 net Worker 在收到第一条这类消息时才获取其 wasm，而不是在加载时获取。
- **pod 之后的启动也会从镜像的启动快照恢复**，使用 pod 自己的数据盘，而不再冷启动：0.5 的快照在挂载数据盘之前拍摄。pod 在 0.5 上的第一次启动仍是冷启动（使用已缓存的镜像），并在后台获取新快照；之后的启动都会从快照恢复。它们要求数据盘与快照的大小相同：`dataSize` 不是 2 GiB（`bootPod` 的默认值，即 `webpod-build snapshot` 的 `--data`）时，pod 冷启动（首次启动也是如此），日志会说明原因。请将 0.5 的 SDK 与 0.5 的引擎一起使用：旧版 SDK 不会发送其 initramfs 等待的 go，因此每次启动都会多花 3 秒，之后的启动也仍是冷启动。
- **首次启动的客户机在其 RAM 全部到达之前就开始运行**（0.5 的引擎、FS Worker 和镜像）：RAM 在它运行时陆续到达。如果在其余部分到达之前网络中断 30 s，该引擎会以说明原因的错误结束（`guest RAM: ...`）。客户机尚未就绪时（`pod.backend.timeline` 中的 `guest ready`，紧接着就是 `pod.ready.guest`），Pod 随后会冷启动，与 0.4 导入整个快照失败时相同：警告和时间线会说明原因（`boot snapshot not resumed (... guest RAM: ...), cold boot`），`pod.backend.bootedFrom` 为 `"cold"`。客户机已经就绪时，Pod 的客户机则以该错误失败，而 0.4 在恢复之前就已拿到全部 RAM。RAM 全部到达之后（时间线中的 `ram loaded`），它就不再依赖网络。

## 执行源

- **自己部署的执行源**（`dist-exec/` 的副本、自己的主机）必须换成 0.5 的，与每个版本相同。0.5 之前的执行源会拒绝 `waitFor: "workspace"`（`UNSUPPORTED`，消息以 `UNSUPPORTED: waitFor "workspace":` 开头），并以 `UNSUPPORTED` 回答 `Pod.listStorage({ executionOrigin })` 和 `Pod.deleteStorage(id, { executionOrigin })`。
- **为每个文件发送 `Document-Isolation-Policy: isolate-and-require-corp`**，与 COEP 和 CORP 放在一起（`dist-exec/_headers` 以及 `vite dev`/`vite preview` 已经如此）。没有它时，如果上层页面是用 DIP 而非 COOP/COEP 隔离的，或者没有隔离，Chromium 不会隔离该 iframe，宿主进程也无法在其中运行（[部署](deploy.zh-CN.md)，“执行源”）。
- **webpodexec.top 只提供 0.4 和 0.5 两条版本线**：从 0.5.0 起，它只提供最新的次版本线和它之前的一条（见 [webpod-exec 的 README](https://github.com/webpodjs/webpod-exec#versions-served) 的“Versions served”），因此 0.6.0 会移除 0.4.x。仍在使用 0.3.4 或更早版本 SDK、其 pod 使用默认执行源（使用 `hostExec.node` 且未设置 `executionOrigin`）的应用将无法在那里启动（`ENGINE_UNAVAILABLE`：iframe 没有响应）。这些应用可以升级、自己部署执行源，或用 `executionOrigin: false` 让 pod 在自己的页面中运行（仅限可信代码）。

## 存储

- **Chromium 中的工作区会变成 pack 格式**（版本 2），因为其中的小文件会在后台移入 pack。0.4.x 可以照常打开它们。如果要让存储保持非 pack 格式（版本 1），请使用 `workspace.packs: false` 启动，它也会把已是 pack 格式的存储退回去。
- **崩溃前刚创建的文件在崩溃后不存在**，而不是以空文件存在：新文件的创建与其字节一起记录，时机是一批改动停止 0.1 s 后、仍打开的文件在 5 s 后，以及对它执行 `fsync`、同步（`pod.fs.sync()`、`durable` 的 `writeFile`，这是默认行为）和页面隐藏时立即记录。如果应用必须在崩溃后找到某个文件（无论是否为空），请用 `durable` 写入它，或调用 `pod.fs.sync()`，与需要保住其内容时的做法相同。

## 监视文件

- **`pod.fs.watch` 的监听器按批次接收变更**，大约每 30 ms 一批，而不是宿主进程的每个请求调用一次。原先期望变更立即到达的代码（写入后马上检查的测试）需要等待下一批。宿主进程自己的 `fs.watch` 仍会立即收到每个变更，与以前相同。

## 镜像与宿主进程

- **自己的镜像**需要 0.5 的 agent，宿主进程的 unix 套接字才能到达客户机：使用旧 agent 时，unix 套接字只在宿主进程之间连接，与 0.4 相同。只有用 `webpod-trees` 共享构建的镜像（`webpod-build build --share webpod-trees`，其启动快照中包含该共享），只读树才会进入客户机。请用 0.5 的 `webpod-build snapshot` 和 0.5 的引擎重新制作它们的启动快照（它拒绝更早的引擎），`--data` 设为你的 pod 数据盘的大小。在 Linux 上请以 root 运行，或先执行 `sysctl vm.unprivileged_userfaultfd=1`：这样它会记录恢复时访问 RAM 的顺序，并按该顺序打包 RAM，首次启动的按需加载需要这一顺序。没有 userfaultfd 时（其他系统、禁止它的容器），它会给出警告并按块的顺序打包 RAM，首次启动会像 0.4 一样在客户机运行之前整体恢复 RAM。
- **FS Worker 会把镜像 build.json 声明的宿主共享加入 `init.shares`**，放在最前面并保持其顺序，与其启动快照的设备一致。为 `node-fast` 传入 0.4 的 `["webpod-home", "webpod-tmp"]` 的应用也会得到 0.5 的 `webpod-trees`，其 Pod 可以恢复。不传 `shares` 启动的 Pod 现在也会得到镜像的共享：`node-fast` 供宿主进程使用的 `/root` 和 `/tmp`，启用 `hostExec` 时客户机会挂载它们。不启用 `hostExec` 时，客户机的 `/root` 和 `/tmp` 仍是它自己的，在 `pod.fs` 中也是如此。
- **宿主进程的同步文件调用在休眠前最多自旋 50 µs** 等待回复，这段时间会占用一个 CPU 核心。`hostExec: { workerOptions: { clientSpinUs: 0 } }` 会立即休眠，与 0.4 相同。
