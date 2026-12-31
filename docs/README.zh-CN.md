# webpod 文档

[English](README.md) | [简体中文](README.zh-CN.md)

## 用户文档

面向在应用中集成 webpod 的开发者。

| 文档 | |
|---|---|
| [快速入门](quickstart.zh-CN.md) | [English](quickstart.md) |
| [使用指南](guide.zh-CN.md) | [English](guide.md) |
| [部署与安全隔离](deploy.zh-CN.md) | [English](deploy.md) |
| [宿主进程（快速 Node.js）](host-exec.zh-CN.md) | [English](host-exec.md) |
| [WebAssembly 命令行工具（`wpm`）](tools.zh-CN.md) | [English](tools.md) |
| [升级到 0.9](upgrade-0.9.zh-CN.md) | [English](upgrade-0.9.md) |
| [升级到 0.8](upgrade-0.8.zh-CN.md) | [English](upgrade-0.8.md) |
| [升级到 0.7](upgrade-0.7.zh-CN.md) | [English](upgrade-0.7.md) |
| [升级到 0.6](upgrade-0.6.zh-CN.md) | [English](upgrade-0.6.md) |
| [升级到 0.5](upgrade-0.5.zh-CN.md) | [English](upgrade-0.5.md) |
| [升级到 0.4](upgrade-0.4.zh-CN.md) | [English](upgrade-0.4.md) |
| [升级到 0.3](upgrade-0.3.zh-CN.md) | [English](upgrade-0.3.md) |

发布说明：[0.9.0](release-notes/0.9.0.zh-CN.md)、[0.8.2](release-notes/0.8.2.zh-CN.md)、[0.8.1](release-notes/0.8.1.zh-CN.md)、[0.8.0](release-notes/0.8.0.zh-CN.md)、[0.7.2](release-notes/0.7.2.zh-CN.md)、[0.7.1](release-notes/0.7.1.zh-CN.md)、[0.7.0](release-notes/0.7.0.zh-CN.md)、[0.6.1](release-notes/0.6.1.zh-CN.md)、[0.6.0](release-notes/0.6.0.zh-CN.md)、[0.5.1](release-notes/0.5.1.zh-CN.md)、[0.5.0](release-notes/0.5.0.zh-CN.md)、[0.4.4](release-notes/0.4.4.zh-CN.md)、[0.4.3](release-notes/0.4.3.zh-CN.md)、[0.4.2](release-notes/0.4.2.zh-CN.md)、[0.4.1](release-notes/0.4.1.zh-CN.md)、[0.4.0](release-notes/0.4.0.zh-CN.md)、[0.3.4](release-notes/0.3.4.zh-CN.md)、[0.3.3](release-notes/0.3.3.zh-CN.md)、[0.3.2](release-notes/0.3.2.zh-CN.md)、[0.3.1](release-notes/0.3.1.zh-CN.md)、[0.3.0](release-notes/0.3.0.zh-CN.md)。

## 参与贡献

| 文档 | |
|---|---|
| [开发文档](contributing/development.zh-CN.md)：架构、从源码构建、测试 | [English](contributing/development.md) |
| [发布流程](contributing/release.zh-CN.md)：分支模型与发布步骤 | [English](contributing/release.md) |

另见 [CONTRIBUTING.md](../CONTRIBUTING.md)。

## 设计文档

webpod 的内部实现及各组件之间的协议，仅提供英文版。

- [引擎 ↔ 宿主 ABI（环形队列、块请求）](design/abi.md)
- [引擎 Worker 接口与宿主拓扑](design/host-engine.md)
- [分阶段启动：guest 之前先就绪的 host 侧](design/staged-boot.md)
- [Guest Agent 协议](design/agent-protocol.md)
- [存储：磁盘、OPFS 布局、镜像与快照](design/storage.md)
- [共享 /workspace：传输与存储](design/workspace-fs.md)
- [工作区打包（packs）](design/workspace-packs.md)
- [OPFS 与源配额](design/opfs-quota.md)
- [间接块请求](design/blk-indirect.md)
- [内存与启动快照](design/snapshot.md)
- [纯宿主 pod：没有客户机的宿主进程](design/host-only.md)
- [宿主 inspector：就地调试宿主进程](design/host-inspector.md)
- [noiso：没有 SharedArrayBuffer 的 pod（第 0 阶段；其余搁置）](design/noiso.md)
- [纯宿主 pod 的宿主终端与宿主 shell](design/host-terminal.md)
- [工具存储：wpm 的包在每个源只存一份](design/tool-store.md)
- [L4 中继协议](design/relay-protocol.md)
- [CORS 代理协议](design/cors-proxy-protocol.md)
- [wasix-lite：WASI 程序的进程、管道、套接字与线程](design/wasix-lite.md)
- [监听端口（pod.net.on("listen")）](design/listen-events.md)
- [把 Pod 共享给另一个页面（pod.share、Pod.attach）](design/pod-share.md)
- [按嵌入方划分的执行源](design/exec-namespace.md)
