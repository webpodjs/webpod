# 发布流程

[English](release.md) | [简体中文](release.zh-CN.md)

本文面向维护者。贡献者只需阅读 [CONTRIBUTING.md](../../CONTRIBUTING.md)。

## 版本与仓库

所有包共用一个版本号（同步发布）：标签 `vX.Y.Z` 发布 `@webpodjs/*@X.Y.Z` 和引擎（本仓库的 GitHub release）。内置镜像及其启动快照与该版本的引擎绑定（`docs/design/snapshot.md` §2），由 [webpodjs/webpod-images](https://github.com/webpodjs/webpod-images) 基于本仓库的发布构建为其 `vX.Y.Z` release。

发布所需的站点各有独立仓库，由 Cloudflare Workers Builds 部署：

| 仓库 | 站点 |
|---|---|
| [webpodjs/webpod-exec](https://github.com/webpodjs/webpod-exec) | webpodexec.top，执行源（execution origin） |
| [webpodjs/webpod-sandbox](https://github.com/webpodjs/webpod-sandbox) | webpodsandbox.top，预览源 |
| [webpodjs/webpod-examples](https://github.com/webpodjs/webpod-examples) | webpod.top，演示站点 |

## 分支

日常工作汇集在 `develop`：所有改动都从主题分支（`feat/...`、`fix/...`、`docs/...`，见 CONTRIBUTING.md）以 Pull Request 合入 `develop`。发布时把 `develop` 合并到 `main`（一个 `develop` -> `main` 的 Pull Request），并在 `main` 上打标签；`main` 只在发布时前进。

当 `develop` 已进入下一个次版本、需要为旧版本线发布补丁时，从该版本线的最新标签切出 `release/X.Y` 分支：修复先合入 `develop`，再 cherry-pick 到 `release/X.Y`，然后按下述步骤在该分支上打标签。

webpod-images 也按同样的版本线分支。它的 `main` 存放下一个次版本的镜像，其 CI 用本仓库的 `develop` 构建。它的 `release/X.Y` 存放旧版本线的镜像，用本仓库的 `release/X.Y` 构建；`release/0.4` 从 `v0.4.4` 切出。一个版本的镜像是该仓库中对应版本线分支上的标签（第 6 步）；对两条版本线都适用的改动先合入它的 `main`，再 cherry-pick（见 webpod-images 的 README 中的 “Branches”）。

## 步骤

1. **发布说明。** `docs/release-notes/X.Y.Z.md` 和 `docs/release-notes/X.Y.Z.zh-CN.md` 随开发工作逐步补充：每个包含用户可见改动的、合入 `develop` 的 Pull Request 都会添加自己的条目（[CONTRIBUTING.md](../../CONTRIBUTING.md)）。发布之前，提交一个 Pull Request 将其补全：相对上一版本的亮点、应用需要做的改动（有升级指南时附链接）以及已知问题。合入 `develop`，再把 `develop` 合并到 `main`。在 `release/X.Y` 上编写的补丁版本发布说明也会复制到 `develop`，供下一个次版本的发布说明链接。
2. **候选版本（可选）。** 涉及引擎或存储改动的版本，先在 `main` 上打 `vX.Y.Z-rc.N` 标签（即下面第 3 步加上 `-rc.N` 后缀：GitHub 预发布、npm dist-tag `next`），并为 webpod-images 打同名标签。用两个仓库发布的资产运行发布门禁：`scripts/release/gate-linux.sh <资产目录> <输出目录>`（校验和、站点版本列表、仓库自身的测试、三种浏览器下的浏览器测试与端到端测试；具体项目见脚本开头的说明）。各项目也可以分开在多台机器上运行：每次运行若干项目、限定一两种浏览器（`GATE_BROWSERS`），或只运行某个端到端项目的一部分（`GATE_E2E_SHARD=i/n`），各自写入自己的输出目录，再由 `scripts/release/gate-linux.sh --summary <资产目录> <输出目录> <各输出目录>...` 汇总为一份 `summary.md`。Actions 上的 Gate 工作流（`.github/workflows/gate.yml`）就是这样用两个发布的资产和该标签的代码并行运行这些项目：每个项目在每种浏览器下各占一个 job，耗时最长的端到端项目再分片运行。推送 rc 标签即自动启动，它会先等待两个发布都出来（webpod-images 的标签在本仓库发布之后才打）。工作流进入 `main` 之后，可以在 Actions → Gate → Run workflow 中填入版本 `X.Y.Z-rc.N` 重新运行。`summary` job 把所有 job 的结果汇总成一张表，放在其 job summary 和 `gate-summary` 制品中，各 job 的输出目录在 `gate-<job>` 制品里。`upgrade` 默认与上一个正式版比较（`old` 输入）。不在 Actions 上运行的项目由团队的 Mac 用同一批资产运行：`gate-linux.sh <资产目录> <输出目录> toolbuild p9`（新构建的工具包与已审核的构建对比；性能计时，共享 runner 上噪声太大），以及真实的 Safari 和 iOS 模拟器。修复照常合入 `develop`（及 `main`）后再出新的 rc；任何引擎改动（包括 `engine-worker.js`）也需要新的 rc，因为启动快照与引擎绑定。
3. **打标签。** `git tag -a vX.Y.Z -m vX.Y.Z <commit> && git push origin vX.Y.Z`。
4. **本仓库的发布。** 标签触发 `.github/workflows/release.yml`（Actions 无法运行时，可在本地运行同样的脚本，见下文）：`scripts/release/build-assets.sh <version> dist/release`（用 Docker 构建引擎、构建 FS 与 net Worker 的 wasm、用 `scripts/release/version.mjs` 写入版本号及包之间的引用、对每个包 `npm pack`、生成 `release.json` 与 `SHA256SUMS`），`scripts/release/changelog.mjs <tag>`（发布说明：取该标签下的 `docs/release-notes/X.Y.Z.md`，并把其中的相对链接改为绝对链接；没有该文件时，列出上一个标签以来 `feat`、`fix`、`perf` 提交的标题；最后附上资产列表），`npm publish --dry-run`，最后创建带资产与上述说明的 GitHub release。
5. **预览源。** 把 `X.Y.Z` 加入 webpod-sandbox 的 `versions` 并推送到其 `main`（通过 Pull Request）；Workers Builds 会用每个列出版本在 webpodjs/webpod release 中的 SDK 文件（`webpodjs-sdk-X.Y.Z.tgz`，按该 release 的 `SHA256SUMS` 校验）重新构建 *.webpodsandbox.top，因此这一步在 npm 之前。确认 `https://<任意>.webpodsandbox.top/vX.Y.Z/preview-relay.html` 返回 200：下面镜像的冒烟测试会在其上打开预览。
6. **镜像。** 预览源提供该版本之后，在 webpod-images 的 `main` 上打 `vX.Y.Z` 标签（旧版本线的补丁版本则在它的 `release/X.Y` 上）（在该仓库中 `git tag vX.Y.Z && git push origin vX.Y.Z`）。其 `release.yml` 会检出本仓库的同名标签，为本版本的引擎构建带启动快照的镜像和宿主进程用的 npm 只读树，对两个仓库的发布运行 `scripts/release/smoke.sh`，然后创建它的 release。冒烟测试按 `docs/quickstart.md` 新建一个 Vite + React 应用，安装发布的 tarball，构建并预览；无头 Chromium 从启动快照启动 node pod，运行 node 并打开预览：正式版本使用 SDK 默认的预览源 `https://{id}.webpodsandbox.top/vX.Y.Z/`（第 5 步部署；在它部署前失败的运行可重跑：`gh run rerun <id> --failed`），候选版本的预览源不会部署，因此使用应用自身的源（可用 `SMOKE_PREVIEW=relay` 或 `app` 指定）。
7. **执行源。** 把 `X.Y.Z` 加入 webpod-exec 的 `versions` 并推送到其 `main`（通过 Pull Request）；Workers Builds 会根据各版本的发布重新构建 webpodexec.top，并把新版本的镜像上传到 R2（见 webpod-exec 的 README）。站点只提供最新的次版本线和它之前的一条（见其 README 的“Versions served”），因此同一个 Pull Request 要从 `versions` 中移除该版本的候选版本。在次版本发布 X.Y.0 时，它还要移除 X.(Y-2) 版本线，并把 `R2_VERSIONS` 设为 `>=X.(Y-1).0`（`[vars]` 和 `[env.production.vars]` 中都要改）。使用被移除版本线 SDK 的应用会失去默认的执行源（`Pod.defaultExecutionOrigin`），发布说明中要写明这一点。站点提供 X.Y.Z 之后（见下面的检查），用 `prune.sh <移除的版本>` 列出它们在 R2 中的镜像，再用 `prune.sh --yes <移除的版本>` 删除。其余版本都要保留在列表中：若列表缺少已发布的版本，其 `deploy.sh` 会拒绝部署（`check-versions.mjs`：从列表中最旧的版本起，npm 上的每个 SDK 版本），否则站点将不再提供该版本。进入下一步之前**同时检查镜像**，而不只是 iframe：`https://webpodexec.top/webpod/vX.Y.Z/sdk/exec-frame.html`、`.../host-exec/worker.js` 和 `.../images/node-fast/boot/boot.json`（R2 上传的哨兵对象）都应返回 200。若镜像缺失，按 `deploy.sh` 的做法上传（对哨兵不在 bucket 中的版本执行的那段循环，使用 `npx wrangler r2 object put ... --remote`），再检查一遍。
8. **npm。** 手动运行 `.github/workflows/publish.yml`（填写版本并勾选 publish）发布该版本的 tarball，且必须在这一步才发布：如果 SDK 在其执行源 `https://webpodexec.top/webpod/vX.Y.Z/` 上线之前发布，所有使用 `hostExec.node` 且未设置 `executionOrigin` 的 pod 都会启动失败（`ENGINE_UNAVAILABLE`：iframe 没有响应）。该工作流通过 npm trusted publishing（OIDC，npm 11.5.1 或更高版本，附带 provenance）发布，不需要 token：每个发布的包（`@webpodjs/abi`、`sdk`、`fs-worker`、`net-worker`、`react`、`vite-plugin`）都要在 npmjs.com 的包设置中添加一个 GitHub Actions 类型的 trusted publisher：组织 `webpodjs`、仓库 `webpod`、工作流 `publish.yml`（不设 environment）。包的 `repository.url` 必须保持为 `github.com/webpodjs/webpod`。
9. **演示站点。** 把 webpod-examples 中的 `@webpodjs/*` 依赖升级到 `X.Y.Z` 并推送；Workers Builds 会重新构建 webpod.top（见其 `site/README.md`）。

## 不打标签构建，以及本地构建

release.yml 和 webpod-images 的 release.yml 都可以通过 `workflow_dispatch`（填写版本）在不打标签、不创建 GitHub release 的情况下完成同样的构建与测试，资产保存为工作流 artifact。

本地构建：`scripts/release/build-assets.sh 0.1.0-rc.0 /tmp/assets`（需要工作流中安装的工具：Docker、带 wasm32 与 musl 目标的 Rust、wasm-bindgen-cli、clang、node 22、zstd），然后在 webpod-images 中运行 `ENGINE_DIST=<解包后的引擎> WEBPOD=<本仓库检出目录> sh release.sh 0.1.0-rc.0 /tmp/images`（需要 erofs-utils、qemu-system-x86 8.2；见 webpod-images 的 README），最后在包含两者的目录上运行 `scripts/release/smoke.sh`（需要 Playwright 的 Chromium）。`STEPS` 和 `ENGINE_DIST` 可用于单独重跑某些步骤。`version.mjs` 会改写各包的 `package.json`，以及 SDK（`packages/sdk/src/version.ts`）、host-exec 的 Worker（`packages/host-exec/src/worker.js`、`wasi-worker.js`）和 net Worker（`packages/net-worker/src/worker.js`）的 `VERSION` 常量，SDK 会在它们启动时与自己的版本比较：不要提交这些改动（仓库中的版本始终为 `0.0.0`）。`index.mjs` 和 `SHA256SUMS` 只会从 OUT 中取指定版本的文件。
