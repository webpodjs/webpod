# webpod documentation

[English](README.md) | [简体中文](README.zh-CN.md)

## User documentation

For app authors embedding webpod.

| Page | |
|---|---|
| [Quick Start](quickstart.md) | [简体中文](quickstart.zh-CN.md) |
| [User Guide](guide.md) | [简体中文](guide.zh-CN.md) |
| [Deployment & Isolation](deploy.md) | [简体中文](deploy.zh-CN.md) |
| [Host Processes (Fast Node.js)](host-exec.md) | [简体中文](host-exec.zh-CN.md) |
| [WebAssembly CLI Tools (`wpm`)](tools.md) | [简体中文](tools.zh-CN.md) |
| [Upgrading to 0.9](upgrade-0.9.md) | [简体中文](upgrade-0.9.zh-CN.md) |
| [Upgrading to 0.8](upgrade-0.8.md) | [简体中文](upgrade-0.8.zh-CN.md) |
| [Upgrading to 0.7](upgrade-0.7.md) | [简体中文](upgrade-0.7.zh-CN.md) |
| [Upgrading to 0.6](upgrade-0.6.md) | [简体中文](upgrade-0.6.zh-CN.md) |
| [Upgrading to 0.5](upgrade-0.5.md) | [简体中文](upgrade-0.5.zh-CN.md) |
| [Upgrading to 0.4](upgrade-0.4.md) | [简体中文](upgrade-0.4.zh-CN.md) |
| [Upgrading to 0.3](upgrade-0.3.md) | [简体中文](upgrade-0.3.zh-CN.md) |

Release notes: [0.9.0](release-notes/0.9.0.md), [0.8.2](release-notes/0.8.2.md), [0.8.1](release-notes/0.8.1.md), [0.8.0](release-notes/0.8.0.md), [0.7.2](release-notes/0.7.2.md), [0.7.1](release-notes/0.7.1.md), [0.7.0](release-notes/0.7.0.md), [0.6.1](release-notes/0.6.1.md), [0.6.0](release-notes/0.6.0.md), [0.5.1](release-notes/0.5.1.md), [0.5.0](release-notes/0.5.0.md), [0.4.4](release-notes/0.4.4.md), [0.4.3](release-notes/0.4.3.md), [0.4.2](release-notes/0.4.2.md), [0.4.1](release-notes/0.4.1.md), [0.4.0](release-notes/0.4.0.md), [0.3.4](release-notes/0.3.4.md), [0.3.3](release-notes/0.3.3.md), [0.3.2](release-notes/0.3.2.md), [0.3.1](release-notes/0.3.1.md), [0.3.0](release-notes/0.3.0.md).

## Contributing

| Page | |
|---|---|
| [Developer Guide](contributing/development.md): architecture, building from source, tests | [简体中文](contributing/development.zh-CN.md) |
| [Making a release](contributing/release.md): branches, release steps | [简体中文](contributing/release.zh-CN.md) |

See also [CONTRIBUTING.md](../CONTRIBUTING.md).

## Design documents

How webpod works inside, and the protocols between its parts. English only.

- [Engine ↔ host ABI (rings, block requests)](design/abi.md)
- [Engine Worker interface and host topology](design/host-engine.md)
- [Staged boot: the host side before the guest](design/staged-boot.md)
- [Guest agent protocol](design/agent-protocol.md)
- [Storage: disks, OPFS layout, images, snapshots](design/storage.md)
- [Shared /workspace: transport and storage](design/workspace-fs.md)
- [Workspace packs](design/workspace-packs.md)
- [OPFS and the origin's quota](design/opfs-quota.md)
- [Indirect block requests](design/blk-indirect.md)
- [Memory and boot snapshots](design/snapshot.md)
- [Host-only pods: host processes without a guest](design/host-only.md)
- [Host inspector: debugging host processes in place](design/host-inspector.md)
- [noiso: pods without SharedArrayBuffer (phase 0; the rest on hold)](design/noiso.md)
- [Host terminals and a host shell for host-only pods](design/host-terminal.md)
- [The tool store: wpm's packages once per origin](design/tool-store.md)
- [L4 relay protocol](design/relay-protocol.md)
- [CORS proxy protocol](design/cors-proxy-protocol.md)
- [wasix-lite: processes, pipes, sockets and threads for WASI programs](design/wasix-lite.md)
- [Listening ports (pod.net.on("listen"))](design/listen-events.md)
- [Sharing a pod with another page (pod.share, Pod.attach)](design/pod-share.md)
- [An execution origin per embedder](design/exec-namespace.md)
