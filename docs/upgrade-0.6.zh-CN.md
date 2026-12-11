# 升级到 0.6

[English](upgrade-0.6.md) | [简体中文](upgrade-0.6.zh-CN.md)

本页说明基于 0.5.x 构建的应用迁移到 0.6.0 时需要修改或了解的内容。[发布说明](release-notes/0.6.0.zh-CN.md)列出了全部变化；本页只包括对应用有要求的部分。

## 部署

- **一起部署 0.6 的引擎、FS 与 net Worker、host-exec 和 SDK**，与每次发布一样；自己的执行源也随之部署（webpodexec.top 提供 `webpod/v0.6.0/`）。Vite 插件会把它们全部复制过去。
- **host-exec 新增了五个文件**：`wsh.js`（宿主 shell）、`fifo.js`、`wasi-cwd.js`、`inspector-worker.js` 和 `host-node-inspector.js`（宿主 inspector，在进程打开它时加载）。逐个列出文件的部署需要加上它们，并使用与 host-exec 其他文件相同的响应头。
- **0.6 之前的执行源**会在启动前拒绝 `guest: "on-demand"`（`UNSUPPORTED`：它的 frame 在 features 中没有 `attachGuest`），并对 `Pod.listSharedStorage` 和 `Pod.deleteSharedStorage` 回答 `UNSUPPORTED`。
- **webpodexec.top 只提供 0.5 和 0.6 两条版本线**：0.6.0 去掉了 0.4.x（[webpod-exec 的 README](https://github.com/webpodjs/webpod-exec#versions-served)，“Versions served”）。使用 SDK 0.4.x、且 Pod 使用默认执行源（`hostExec.node` 且没有 `executionOrigin`）的应用会在那里无法启动（`ENGINE_UNAVAILABLE`）：请升级它、给它一个自己的执行源，或者设置 `executionOrigin: false`。

## 没有跨源隔离时

- **`NOT_ISOLATED` 取代 `UNSUPPORTED`**，用于需要跨源隔离而没有隔离的 pod：在没有 `SharedArrayBuffer` 的页面中 `Pod.boot` 引擎 pod 或纯宿主 pod、在 iframe 未被隔离的执行源中启动 pod，以及 `isolation: "require"`。它立即报告，在下载任何内容之前；未隔离执行源中的 pod 以前要到 iframe 中才失败。为此匹配 `UNSUPPORTED` 的代码现在应匹配 `NOT_ISOLATED`。消息会说明在当前浏览器中怎样能让页面隔离：顶层页面用 COOP 和 COEP（或 `ensureCrossOriginIsolation()`），iframe 中的页面在 Chromium 中用 `Document-Isolation-Policy`，或者打开独立窗口。
- **`isolationStatus()`** 在启动前就能给出这些信息：`{ isolated, engine, version, embedded, frameIsolation, reason }`，其中 `reason` 就是那条消息（已隔离时为 null）。**`openIsolated(url?)`** 需在点击时调用，它在独立窗口中打开应用，适用于嵌入在未隔离页面中的应用：在那里，无论应用发送什么，Firefox 和 Safari 都无法隔离它；浏览器拦截了窗口时返回 false。该窗口的存储与 iframe 的不同（浏览器按顶层站点划分 iframe 的存储），因此那里的 pod 看不到 iframe 中的文件（[部署](deploy.zh-CN.md)“没有跨源隔离时”）。

```js
import { Pod, isolationStatus, openIsolated } from "@webpodjs/sdk";

const s = isolationStatus();
if (!s.isolated && s.embedded) offerButton("在新窗口中打开", () => openIsolated());
try {
  await Pod.boot(options);
} catch (e) {
  if (e.code === "NOT_ISOLATED") explain(e.message);
  else throw e;
}
```

## 镜像

- **镜像用 0.6 的引擎重新构建**，启动快照用 0.6 的 `webpod-build` 重新制作：快照绑定到引擎的构建，0.5 的快照在 0.6 的引擎上会冷启动。0.6 的镜像已带有新快照。
- **需要 0.6 引擎和 agent 的功能**：客户机的 `sync(2)` 和 `syncfs(2)` 到达 FS Worker，以及监听事件（端口打开时即刻触发 `pod.net.on("listen")`），由 0.6 引擎中的客户机内核提供；使用旧引擎或旧引擎生成的启动快照时，agent 照旧每秒轮询一次端口。在客户机中带 inspector 选项启动的 node，需要 0.6 的 agent（镜像的 node shim）才会转到宿主；agent 较旧时它留在客户机中。
- **工具存储**（[tools.zh-CN.md](tools.zh-CN.md)，“文件与 PATH”）：0.6 的 `node-fast` 声明了 `webpod-tools` 共享。自己的镜像要在构建时加上它（`webpod-build build --share webpod-tools`，或其 `build.json` 中的 `shares`），与 `webpod-home` 和 `webpod-tmp` 并列；启动快照随之带上它的设备。没有它时镜像的行为与 0.5 相同：wpm 安装到每个 pod 的 `$HOME/.webpod/pkgs/` 中。

## 调试宿主进程

- **`node --inspect` 现在在宿主上运行**，`--inspect-brk`、`--inspect-wait`、`NODE_OPTIONS` 中的同样选项，以及调用 `inspector.open()` 的程序（VS Code 的 JavaScript 调试器）也是如此。在 0.5 中这样的 node 在客户机中运行。inspector 端口仍像以前一样位于 Pod 的端口空间：宿主进程中的调试器、客户机程序和应用（`pod.net.connect`）都能连到它，`pod.net.on("listen")` 以 `inspector: true` 报告它。
- **宿主 inspector 不支持的内容**（实时编辑、性能分析器、异步调用栈、`worker_threads`；[host-exec.zh-CN.md](host-exec.zh-CN.md#调试)）：要在客户机中调试这类情况，在进程的环境中设置 `WEBPOD_INSPECT=guest`，像 0.5 一样运行（`WEBPOD_NODE=guest` 仍会让任何 node 在客户机中运行）。
- **对 inspector 端口的 `pod.net.expose` 以 `EACCES` 失败**：能连到 inspector 的人就能在那个进程中运行代码。如果你的应用曾为预览暴露调试器的端口，请改用 `pod.net.connect` 连接它。

## 纯宿主 pod

- **`sh` 是宿主 shell**：`sh -c` 可以运行任意脚本，而 0.5 只支持一个小子集，其余以 `UNSUPPORTED` 拒绝。如果你的应用检查这个错误来提示用户换用完整 pod，那么这些脚本现在可以运行了，仍然需要客户机的情况由 `needsguest`（见下文）说明。
- **启动时注册 coreutils**（`hostExec.defaultTools`，在纯宿主 pod 中默认 `true`）：`ls`、`sort`、`tr` 等在 `PATH` 上，首次使用时经 Pod 的网络下载（存入源的工具存储，没有工具存储时存入 `$HOME`）。`hostExec.defaultTools: false` 则不注册，与 0.5 相同。
- **宿主进程启动需要常规 node 的子进程时以 `ENOENT` 失败**（带 `--cpu-prof`、`WEBPOD_NODE=guest` 等的 node），父进程继续运行；在 0.5 中父进程会以退出码 70 结束。
- **宿主进程信任 net Worker 的 CA**：它们启动时带着 `/etc/webpod/pod-ca.pem`，`SSL_CERT_FILE` 和 `CURL_CA_BUNDLE` 指向它，因此 wasm 程序的 HTTPS（CPython 的 pip、curl、git）可以使用。在 `env` 中给出了自己的 `SSL_CERT_FILE` 的进程保留它自己的值。

## 之后再挂上客户机

不使用它的应用不受影响。要不带 Linux 快速启动、并在命令需要时提供 Linux：

```js
const pod = await Pod.boot({ ...fullPodOptions, guest: "on-demand", hostExec: { node: true } });
pod.hostExec.on("needsguest", ({ argv, reason }) => offerLinux(argv, reason));
pod.on("guest-state", (state) => render(state)); // "none" -> "booting" -> "ready" 或 "failed"
await pod.attachGuest();
```

- `guest: "on-demand"` 接受完整 pod 的选项（`engine.manifestUrl`、`image`、`bootSnapshot`、`memory` 等），在启动时检查它们，并在 `attachGuest()` 之前不下载引擎和镜像的任何内容（[design/attach-guest.md](design/attach-guest.md)）。
- 使用 Vite 插件时，`bootPod({ guest: "on-demand" })` 与完整 pod 一样需要插件的 `engine` 和 `images`。使用 `@webpodjs/react` 时，`<PodProvider>` 的 `boot` 像启动其他 pod 一样启动这样的 pod，`usePod()` 的 `pod` 有 `attachGuest()`。
- `guest: false` 的 pod 中也有 `needsguest`：启动纯宿主 pod 的应用可以监听它，以便提示改用完整 pod。

## 存储

- **`Pod.deleteStorage` 和 `pod.dispose({ deleteStorage: true })` 不删除工具存储**，正如它们不删除镜像缓存：pod 放在工具存储中的工具包会留给其他 pod。要归还这些空间，用 `Pod.listSharedStorage({ sizes: true })` 列出它们，再用 `Pod.deleteSharedStorage({ tools: true })`（或它们的 integrity）删除；有标签页正在使用的会保留（[用户指南](guide.zh-CN.md)，“列出与删除 pod”）。
- **`Pod.listStorage` 的字节数不再包括 pod 放在工具存储中的包**：它们不在其 `$HOME` 中。
- **在有工具存储的 pod 中，`$HOME/.webpod/pkgs/<name>@<version>` 是符号链接**，指向 `/run/webpod/tools/<hex>`。通过这个路径读取包文件的代码照常工作；把 `$HOME` 复制到别处的代码（它的快照、tar）得到的是链接而不是文件。工具存储在存储空间紧张时归还的包，会在其命令下次运行时重新安装（没有网络时以 69 退出）。

## TypeScript

- **`PodConfig.guest`** 的类型是 `false | "on-demand"`（以前是 `false`），`BootOptions.guest` 接受 `"on-demand"`。用 `pod.config.guest === false` 判断“没有客户机”的代码，还应处理 `"on-demand"`，或者改用 `pod.guestState`。
