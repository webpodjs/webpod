# 宿主进程（实验性）

[English](host-exec.md) | [简体中文](host-exec.zh-CN.md)

`node`、`npm` 和 `npx` 可以在浏览器自身的 JavaScript 引擎中运行，而不是在 pod 仿真的 Linux 中运行：一次 154 个包的 `npm install` 只需 4 到 8 秒（Firefox：8 秒），而不是 2 到 10 分钟；`vite dev` 在 2 秒内开始响应，更新只需 50 到 100 毫秒（数据见下文）。pod 本身不变：宿主进程使用 pod 的文件、网络和端口，其他所有程序（shell、`git`、编译器）仍在客户机（guest，pod 中仿真的 Linux）中运行。该功能默认关闭；不设置 `hostExec` 时一切照旧。

这是一个实验性功能（`hostExec`，自 0.2.0 起）。它的 API 可能会变化，node 的部分功能尚未实现（见“已知不足”）。

## 什么在哪里运行

一个**宿主进程**就是一个专用的 Worker，在 webpod 的绑定（`@webpodjs/host-exec`）之上运行 Node 自己的 JavaScript 库，版本与镜像中的 node 相同（v24.24.0）：

| | 宿主进程 |
|---|---|
| 文件 | 客户机的 `/workspace`，经由 FS Worker 实时访问：客户机在那里写入的内容立即可见，反之亦然。镜像声明了宿主共享时（`node-fast`，见下文），`$HOME`（`/root`）和 `/tmp` 与客户机共享，否则为只读。`/` 的其余部分是一棵只读树，包含 npm、corepack 和 yarn 1 的文件以及镜像的平台文件（`/etc/alpine-release`、`/etc/os-release` 以及 `/usr/lib` 中 OpenSSL 的名称：见下文）（`/` 中也列出各个挂载点：`workspace`、`root`、`tmp`、`dev`、`proc`），`/dev` 中有 `null`、`zero`、`random`、`urandom` 和 `tty`（进程的终端，没有时为 ENXIO，与没有控制终端时相同），`/proc` 是 Linux 的 `/proc` 的一个只读子集（见下文“差异”）；向那里写入的进程（`corepack enable` 在 `/usr/local/bin` 中创建链接）如果尚未产生任何可见效果（没有输出、没有在共享中写入文件、没有子进程、没有监听套接字），就改为在客户机中运行，否则得到 EROFS（npm 和 yarn 针对其全局包的命令，如 `npm i -g`，从一开始就在客户机中运行：见“已知不足”）。有共享时，只有写到 `/workspace`、`$HOME` 和 `/tmp` 之外的操作才会这样（npm 的缓存、vite 的缓存、`tsc --incremental` 和 jest 的缓存都留在宿主上）；没有共享的镜像（`node`）中，首先写入 `$HOME` 或 `/tmp` 的进程也会在客户机中运行 |
| 网络 | 套接字经过 pod 的 net Worker：客户机的路由、拒绝规则、CORS 代理和中继 |
| 端口 | 客户机的端口空间：在 5173 上监听的宿主进程在客户机中也占用该端口（在那里 `curl localhost:5173` 能访问到它），预览和 `pod.fetch` 也能访问它；宿主进程的 `localhost:<port>` 能访问客户机的服务器 |
| 子进程 | node 子进程（shebang 为 node 的脚本、只运行这样一个简单命令或 `exec "$@"` 的 `sh -c`、只用其 `"$@"` `exec` 这样一个命令的 `#!/bin/sh` 脚本：yarn berry 的 `PATH` 包装脚本）是另一个宿主进程（环境中有 `WEBPOD_NODE=guest` 时则是客户机进程，与 shim 相同），`fork()` 出的子进程也是，并带有 IPC 通道，`worker_threads` 线程则是一个独立的 Worker；由 `&&`、`||` 和 `;` 连接的命令脚本的 `sh -c`，可以包含赋值、`$VAR`、`cd`、`export`、`echo` 以及重定向到文件（`packages/host-exec/src/host-sh.js` 支持的子集：例如 `tsc -b && vite build`、`NODE_ENV=production webpack`、`echo "Error: no test specified" && exit 1` 这样的 npm 脚本），也是一个宿主进程，它像客户机的 sh（busybox ash）那样把每个命令作为宿主进程的子进程启动（其单词、退出码、消息和信号：见下文“与客户机中 node 的差异”），除非它的命令中在客户机中运行的多于在宿主上运行的，或者其环境中有 `WEBPOD_HOST_SH=0`；esbuild、rollup、lightningcss 以及 napi-rs 插件（rolldown、@tailwindcss/oxide、oxc-*、unrs-resolver、@rspack/binding 等）以其 wasm 构建运行，TypeScript 7 的 tsc 以 @typescript/typescript-wasip1-wasm（7.1）或 @webpodjs/typescript-wasip1（7.0）运行；wasm 程序（可执行的 WASI 模块，或其命令为 WASI 模块的工具启动器：见下文 WASI）是一个 wasi 进程，即没有 node lib 的 Worker；其他任何东西（shell 脚本、`git`、原生程序）都在客户机中运行，其 stdio、退出码和信号会被转发；哪里都没有的程序（不在宿主上，其 `PATH` 中的路径在客户机中也都不存在）报 ENOENT，与 node 的 spawn 报告的一样 |
| 退出 | 退出码和信号与 node 相同；遇到宿主模式无法完成的操作的进程，如果尚未产生可见效果，就在客户机中重新运行，否则以退出码 70 退出（见下文） |

宿主进程有两种启动方式：

- **从应用启动**：对 `node`、`npm` 或 `npx` 调用 `pod.spawn` 和 `pod.exec`，cwd 位于 `/workspace` 之下（默认）或某个宿主共享中。进程的 `runner` 为 `"host"` 或 `"guest"`。工具的命令（`docs/tools.md`）也是如此：若 `PATH`（该次 spawn 的 `env` 中的，否则 `hostExec.env` 中的，否则镜像的）在找到客户机中同名程序之前先找到位于工作区或某个共享中的 wpm 启动器，则该启动器的程序运行在轻量 WASI Worker 上，与宿主进程的子进程相同（项目的 `.webpod/tools.json`、清单的 `argv0`、`args`、`env`、`cwd` 与内存）；启动器的运行器原本会做的其他事情（先下载用 `pod.tools.register` 登记的包、node 程序、清单要求交给客户机的参数）则以宿主 node 进程运行该启动器；SDK 不了解的 `PATH` 目录（相对路径；客户机就绪前，镜像的清单 `hostExec.guestPath` 中没有的客户机目录）会让该命令交给客户机。SDK 预先读取 `PATH` 上的启动器（启动时，在 `Pod.boot` resolve 之前：第一次 spawn 就能用上；以及每当有宿主进程结束时再次读取：已退出的 `wpm install`，包括 `pod.tools.install` 的，会被下一次 spawn 看到）。
- **从客户机启动**，使用带宿主模式的镜像（`node-fast`，见下文）：在那里启动的 `node`（终端、npm 脚本、`#!/usr/bin/env node` 的可执行文件）通过镜像的 node shim 在宿主上运行，其终端、stdin、信号和退出码都会被转发。如果 node 要运行的是 SDK 工具索引中的工具启动器（见上文“从应用启动”：终端或脚本中的工具命令，且 `node` 没有自己的选项），则启动器的程序会立即在 WASI Worker 上启动，与应用对它的 spawn 相同，不再为启动器起一个宿主 node 进程（客户机 shell 中的 `git --version`：Chromium 上由约 315 毫秒降到 215 毫秒）；启动器的运行器原本会做的其他事情仍像以前一样由宿主 node 运行启动器。

只读树中还有少量镜像自己的文件，即那些告诉程序它运行在什么平台上的文件，使程序做出与在客户机中相同的选择：`/etc/alpine-release`、`/etc/os-release`（指向 `/usr/lib/os-release` 的链接，与镜像中相同）以及 `/usr/lib` 中镜像 OpenSSL 库的名称（`libssl.so.3`、`libcrypto.so.3`）。node-gyp-build 4.x 通过 `/etc/alpine-release` 判断预构建针对哪个 libc（没有它时宿主进程会选 glibc 的），prisma 通过 `/etc/os-release` 和这些名称确定其二进制目标（它曾选择 Debian 的 `debian-openssl-1.1.x`，并警告找不到 OpenSSL）。这些库属于客户机：它们的名称是指向 `/.webpod/guest-only/...` 的链接，而该路径并不存在，因此打开其中任何一个都会以 ENOENT 失败（宿主进程用不到它们）。在客户机中它们是普通文件：列出 `/usr/lib` 后对每个名称执行 stat 或 open、且不接受 ENOENT 的程序（自己实现的扫描、`fs.cpSync("/usr/lib",...)`）在宿主上会抛出异常，而在客户机中不会。这些文件由镜像生成（由 `scripts/guest-files.mjs` 生成 `packages/host-exec/src/guest-files.js`），当 `node-version.json` 指定了另一个镜像时构建会失败（当 webpod-images 的 `node-fast/source` 或 `node/source` 不是 `node-version.json` 中的镜像时，其发布也会失败，见 `check-sources.mjs`）：新镜像需要重新生成它们。

## 组件

发布版包含这些组件，已针对其引擎和 SDK 预先构建（`docs/deploy.md` 的“发布资产”）；使用默认执行源（`webpodexec.top`，见下文）的应用一个都不需要，执行源会提供当前版本的组件。

| 发布资产 | |
|---|---|
| `webpodjs-host-exec-<version>.tgz` | `@webpodjs/host-exec`：宿主进程的 Worker（`dist/worker.js`，Node 的 lib 位于 `node-lib.json` 及其分块 `node-lib-*.json` 中），以及 wasm 程序的 Worker（`dist/wasi-worker.js`，在它旁边）。只打包，不发布到 npm：用 `npm install` 安装该文件 |
| `webpod-npm-tree-<version>.bin` | npm 只读树：宿主进程在 `/` 中看到的除共享之外的内容，包括 `node` 镜像自带的 npm 和 corepack 及其在 `/usr/local/bin` 中的链接，corepack 的 `pnpm` 和 `pnpx` shim（自 0.3.1 起），以及它的 yarn 1（`/opt/yarn-v1.22.22`，来自 node:22-alpine，带有镜像中指向其 `bin/yarn.js` 的 `yarn` 和 `yarnpkg` 链接；自 0.3.2 起：多 13 个条目、5.3 MB，以及镜像的 `/usr/local/etc/yarnrc`，即 yarn 1 的设置）（webpod-images 的 `images.json` 中的 `npmTree`，0.3.2 及以前为 `release.json` 中的；自 0.3.0 起包括 corepack：2,021 个文件、11.7 MB，0.2 为 1,964 个文件、11.1 MB）。没有它时 `node` 可以运行而 `npm` 不能；其中没有 corepack 时，corepack 及其 pnpm 在客户机中运行；没有 yarn 1 时（0.3.2 之前的只读树），镜像的 yarn 在客户机中运行。请将发布版的只读树与同一发布版的 host-exec 一起使用：0.3.0 之前的版本无法读取 0.3.0 只读树中的链接（`npm` 以 EINVAL 失败，readlink）。它的 npm 把 packument 压缩后保存在缓存中（`$HOME/.npm`，计入源的存储配额；npm 10 获取完整的 packument，nuxt 的达 576 MB）：自 0.3.2 起在所有浏览器中以 zstd 压缩（115 MB；页面无法获取 `zstd.wasm` 时使用 gzip），在 0.3.1 中只在 WebKit 上以 gzip 压缩（`docs/design/opfs-quota.md`），使用独立的缓存键，客户机中的 npm 不会读取；`WEBPOD_NPM_PACKUMENT_GZIP=0` 让它像 npm 一样原样保存（`scripts/npm-patches.mjs`，由 webpod-images 的 `release.sh` 追加到只读树中） |
| `webpod-image-node-fast-<version>.tar.zst` | `node-fast` 镜像（见下文）：用于在客户机中启动的 node，并提供可写的 `$HOME` 和 `/tmp`。使用 `node` 镜像时，对 node、npm 和 npx 的 `pod.spawn` 同样在宿主上运行 |

从源码构建：`npm run build -w @webpodjs/host-exec`（它会下载一次 Node 的源码，见 `packages/host-exec/README.md`），webpodjs/webpod-images 的 `build.sh node-fast`（`ENGINE=<engine dist>` 用于生成启动快照，见其 README），以及由 `packages/host-exec/test/npm-tree.mjs` 从镜像中 node 的 npm、corepack 和 yarn（10.9.x、0.36.x、1.22.22）打包的只读树（webpod-images 的 `release.sh` 从 `node` 镜像中获取它们；0.3.2 之后，只读树和镜像是 webpod-images 的发布资产）：

```sh
npm pack npm@10.9.9 corepack@0.36.0 yarn@1.22.22 && tar -xzf npm-10.9.9.tgz && mkdir -p cp y
tar -xzf corepack-0.36.0.tgz -C cp && tar -xzf yarn-1.22.22.tgz -C y # y: node:22-alpine's /opt/yarn-v1.22.22
ln -s ../lib/node_modules/npm/bin/npm-cli.js npm && ln -s ../lib/node_modules/npm/bin/npx-cli.js npx
ln -s ../lib/node_modules/corepack/dist/corepack.js corepack
ln -s ../lib/node_modules/corepack/dist/pnpm.js pnpm && ln -s ../lib/node_modules/corepack/dist/pnpx.js pnpx
ln -s /opt/yarn-v1.22.22/bin/yarn.js yarn && ln -s /opt/yarn-v1.22.22/bin/yarn.js yarnpkg
node packages/host-exec/test/npm-tree.mjs package /usr/local/lib/node_modules/npm cp/package /usr/local/lib/node_modules/corepack \
  y/package /opt/yarn-v1.22.22 npm /usr/local/bin/npm npx /usr/local/bin/npx corepack /usr/local/bin/corepack \
  pnpm /usr/local/bin/pnpm pnpx /usr/local/bin/pnpx yarn /usr/local/bin/yarn yarnpkg /usr/local/bin/yarnpkg \
  webpod-images/node/add/usr/local/etc/yarnrc /usr/local/etc/yarnrc npm-tree.bin
```

## 开启宿主进程

与任何 pod 一样，页面必须是跨源隔离的（`docs/deploy.md` 的“Headers”）。

### 使用 vite 插件

```js
// vite.config.js
import webpod from "@webpodjs/vite-plugin";

export default {
  plugins: [webpod({
    engine: "./webpod/engine",
    images: { "node-fast": "./webpod/images/node-fast" },
    // npm's tree; the Worker is the installed @webpodjs/host-exec's (or dir: its dist/)
    hostExec: { tree: "./webpod/webpod-npm-tree-X.Y.Z.bin" },
    // vite build: where dist-exec/ will be hosted (another site than the app's), and the app's origins
    // executionOrigin: { url: "https://exec.example-sandbox.net/", hosts: ["https://app.example.com"] },
  })],
};
```

```js
// in the app
import { bootPod } from "virtual:webpod";

const pod = await bootPod({ hostExec: { node: true } });
pod.hostExec.status; // { node: "on", runners: ["node"] }
const r = await pod.exec("npm", ["install"], { cwd: "/workspace/app" });
```

插件在引擎旁边提供 Worker 和只读树，并开启它的 `executionOrigin`：在 `vite dev` 和 `vite preview` 下，pod 运行在另一个回环名称的端口 + 2 上，`vite build` 则为独立的主机写出 `dist-exec/`（`docs/deploy.md` 的“Execution origin”）。`bootPod` 会填入 Worker 和只读树的 URL，把整个 `/workspace` 与宿主进程共享（`localPaths: []`），并把镜像的宿主共享交给 FS Worker。在插件选项或 `bootPod` 的选项中设置 `executionOrigin: false`，宿主进程就改为在应用页面中运行：仅用于你信任的代码（见下文）。`bootPod({ executionOrigin: "https://<host>/webpod/v<version>/sdk/exec-frame.html" })` 则让 pod 在运行时选定的另一份相同文件的部署中启动（例如应用提供第二个执行源）：webpodexec.top，或构建产物 `dist-exec/` 的另一份副本，两者布局相同。构建时的执行源仍是默认值。

### 使用 SDK

```js
import { Pod } from "@webpodjs/sdk";

const pod = await Pod.boot({
  // No executionOrigin: Pod.defaultExecutionOrigin. Its page resolves the URLs:
  // https://webpodexec.top/webpod/v<SDK version>/sdk/exec-frame.html serves this version's engine,
  // Workers, host-exec with npm's tree, and the built-in images.
  engine: {
    manifestUrl: "../engine/engine-manifest.json",
    fs: {
      url: "../fs-worker/worker.js",
      init: {
        podId: "app",
        imageUrl: "../images/node-fast/root.erofs",
        manifestUrl: "../images/node-fast/root.erofs.wpim",
        dataSize: 2 ** 31, // bootPod's, as the boot snapshot's
        workspace: { localPaths: [] },
        shares: ["webpod-home", "webpod-tmp", "webpod-trees"], // 即其 build.json 中的值，FS Worker 也会自行补上
      },
    },
    net: { url: "../net-worker/worker.js" },
    bootSnapshot: "../images/node-fast/boot/",
  },
  hostExec: { node: true, onLog: (level, text) => console.log(level, text) },
});
```

- **pod 在哪里运行。** 有 `hostExec.node` 而没有 `executionOrigin` 时，pod 运行在 `Pod.defaultExecutionOrigin` 中。把 `executionOrigin` 设为你自己部署的 SDK `exec-frame.html`（`docs/deploy.md`）即可使用它，设为 `false` 则让 pod 及其宿主进程在应用页面中运行。启动失败时会说明它去了哪里，以及如何选择。
- **在执行源中**，除非 `workerUrl` 和 `tree` 另有指定，Worker 是执行源的 `host-exec/worker.js`，npm 只读树是它的 `host-exec/tree.bin`（`webpodexec.top` 和 vite 插件的 `dist-exec/` 都提供这两者）。选项以数据形式传递：`workerUrl`、`tree`（iframe 页面能够获取的 URL，或一个 `ArrayBuffer`）和 `sources` 在那里解析，`onLog` 留在应用中；`createWorker`、`preflight` 和 `sources: false` 会被拒绝。在应用页面中（`executionOrigin: false`）必须提供 `workerUrl`。
- **整个工作区都是共享的**：FS Worker 的 init 中为 `workspace: { localPaths: [] }`。默认情况下 `node_modules` 留在客户机的数据磁盘上，宿主进程看不到它；这时 `status` 会说明这一点。
- **`$HOME` 和 `/tmp`**：`node-fast` 的宿主共享（`init.shares`，即其 `build.json` 中的值），没有它们时其启动快照也无法恢复。使用 `node` 镜像时，它们对宿主进程是只读的：请把 `npm_config_cache`（以及 `TMPDIR`）指向 `/workspace` 中（`hostExec.env`）。

`hostExec` 的选项（SDK 类型中的 `HostExecOptions` 列出了全部选项）：

| 选项 | |
|---|---|
| `node` | `true`：`node`、`npm` 和 `npx` 在宿主上运行（默认 false） |
| `workerUrl` | `@webpodjs/host-exec` 的 `dist/worker.js`：在应用页面中使用 `node` 时必填；在执行源中默认为其 `host-exec/worker.js` |
| `tree` | `/` 处的 npm 只读树：URL 或 `ArrayBuffer`，也可以是多棵，后面的条目覆盖前面的（默认：Worker 旁边的 `tree.bin`，如果有的话）；之后还可以用 `pod.hostExec.addTree` 添加（见下文） |
| `sources` | Node 的 lib，获取一次并由各 Worker 共享（默认：Worker 旁边的 `node-lib.json`；它的分块 `node-lib-*.json` 在它旁边） |
| `pool` | 为后续进程预先启动的 Worker 数（默认 1） |
| `wasiPool` | 为后续 wasm 程序（wasm 版 git、ripgrep）预先启动的 wasi Worker 数，在第一个 wasm 程序运行之后才开始（从不运行 wasm 程序的 Pod 不会启动任何一个）：程序的进程与 WASIX 程序的 wasm 线程各有一种，使 wasix-lite 程序两者都能取到；每个都为其程序省去一次 Worker 启动（客户机运行时每次 80 至 100 毫秒；宿主进程中的 `git --version`：Chromium 上不预启动时中位数 145 毫秒，1 个时 112 毫秒，2 个时 85 至 98 毫秒）。只有 1 个时，接连运行的命令会在已启动的 Worker 与仍在启动的 Worker 之间交替（`pod.exec("rg")` 十次：56 至 118 毫秒，每隔一次较慢）；有 2 个时，下一个到来时已启动完毕（52 至 124 毫秒，多数为 55 至 95）。每个空闲的按 8 MB 计入 `memoryBudgetMB` 的剩余量（默认 2，手机和小型设备上为 1；`pool: 0` 时为 0） |
| `poolBurst` | 进程接连启动时预先启动的 Worker 数：当一个在上一个进程启动后 5 秒内启动的进程找不到已启动的 Worker（它要等待约 200 毫秒），池会保持这么多个 Worker，直到 5 秒内不再出现这种未命中，然后结束超出 `pool` 的那些；每个空闲 Worker 按 32 MB 计入 `memoryBudgetMB` 的剩余量（默认 3，手机和小型设备上为 2；`pool: 0` 时为 0；0：只使用 `pool`） |
| `maxProcesses` | 同时运行的宿主进程数；更多的进程需要等待（默认 8，手机和小型设备上为 6） |
| `maxThreads` | 它们同时运行的 `worker_threads` 线程数；再多一个就会启动失败（默认为 `maxProcesses` 的两倍） |
| `memoryBudgetMB` | 声明了内存用量的进程（工具的 `memoryMB`）可用的内存：需要的多于剩余量的进程按先到先得的顺序等待，单独运行的进程得到它所要求的全部（默认 2048，手机和小型设备上为 768） |
| `memoryWaitMs` | 这样的进程等待多久；超时后它以 75 退出，并输出 `webpod: <command> needs <n> MB of host memory, and host processes' <budget> MB (hostExec.memoryBudgetMB) were taken for <s> s:...`（默认 120000） |
| `memoryReserveMB` | 在预算之外为声明最多 64 MB 的进程保留的内存：预算没有空间时，这样的进程从保留内存中启动（数据库服务器旁边的客户端，例如 `postgres` 的 800 MB 旁边 `psql` 的 48 MB，而前者会独占手机的预算），只有保留内存也被占满时才等待（默认 128；0：不保留） |
| `env` | 它们的环境变量，位于每次 spawn 自己的 `env` 之下（默认包含 `PATH` 和 `HOME=/root`） |
| `guestPath` | 镜像 `PATH` 各目录中有什么（其 build.json 的 `guestPath`：目录 -> 名称；Vite 插件的 `bootPod` 会传入）：客户机就绪之前 spawn 的工具命令按它决定去向（见“客户机就绪之前”） |
| `uid`、`gid` | 应用启动的宿主进程的身份（默认 0:0） |
| `execPath`、`commands` | node 在镜像中的路径（`/usr/local/bin/node`），以及作为宿主 node 运行的命令（`node`、`npm`、`npx`） |
| `onLog` | `(level, text)`：控制器报告的信息（回退、失败的 Worker） |

### `pod.hostExec`

```js
pod.hostExec.status; // { node: "on" | "off" | "unavailable", reason?, runners }
pod.hostExec.on("fallback", ({ pid, argv, reason, rerun }) => console.warn(argv.join(" "), reason));
const p = pod.spawn("node", ["--cpu-prof", "server.js"], { cwd: "/workspace/app" });
p.runner; // "guest": --cpu-prof needs regular node (a fallback, pid null)
pod.hostExec.enabled = false; // processes started from now on run in the guest; running ones go on
```

当页面不是跨源隔离的（或缺少 `SharedArrayBuffer` 或 Worker）、pod 没有工作区，或工作区保留了 `localPaths` 时，`status.node` 为 `"unavailable"` 并附带原因；此时一切都在客户机中运行。如果某个 pod 的工作区由另一个标签页持有（`shareTabs`：由那个标签页提供工作区，宿主会话也由它提供，不提供给其他标签页），在这个标签页中也是如此，直到那个标签页关闭、这个标签页接管工作区：这时 `status.node` 变为 `"on"`（`enabled` 恢复为之前设置的值），此后启动的进程在宿主上运行。`fallback` 事件表示一个本应在宿主上运行的进程改在客户机中运行：

- **在启动时**（`pid: null`、`rerun: false`）：命令行或 `NODE_OPTIONS` 中有宿主模式不支持的 node 选项（`--prof`、`--cpu-prof`、`--jitless` 等；inspector 的选项在宿主上运行：见下文“调试”）、`pty`、`user`、cwd 位于 `/workspace` 和共享之外，或者其 `env` 中有 `WEBPOD_NODE: "guest"`。每一种也会记录到日志（`hostExec.onLog`，警告：`host-exec: node runs in the guest: <原因>`；主动要求的 `WEBPOD_NODE=guest` 记为 info）。其中 cwd 最容易被忽略：`pod.spawn("node", args, { cwd: "/" })` 运行的是客户机中的 node，其文件系统调用要慢几十倍（一个解压扩展 2383 个文件的脚本：在宿主上 1.2 秒，在客户机中 82 秒）。请把 cwd 设在 `/workspace` 或共享目录（`$HOME`、`/tmp`）中，并检查进程的 `runner`。
- **在运行时**，当它做了宿主模式无法完成的事（没有 wasm 构建的原生插件、尚未实现的 API）：如果尚未产生任何可见效果（没有输出、文件修改、子进程或套接字），它就在客户机中从头重新运行，并重放 stdin（`rerun: true`）；否则它以退出码 70 结束，并在 stderr 上输出 `webpod: <reason>; this program needs regular node (WEBPOD_NODE=guest)`（`rerun: false`）。

**更多只读树**（应用自己给宿主进程用的文件，例如不在工作区中的服务端包）：`pod.hostExec.addTree(tree, { roots? })`，树的格式与 `tree.bin` 相同（`packages/host-exec/src/ro-tree.js`；可以用 `packages/host-exec/test/npm-tree.mjs` 生成）。树可以是 `ArrayBuffer`、`SharedArrayBuffer`，或者一个 URL，在 pod 运行的地方获取（使用执行源时在执行源中获取）。

- 它 resolve 之后启动的进程能看到它的文件，叠加在之前的树之上：先是 `hostExec.tree` 的，再是之前添加的。两棵树有相同路径时以后加的为准，目录取并集。已在运行的进程看不到它。
- `roots` 是客户机中启动的 `node` 会交给宿主运行的那些树内路径（`HostExecInfo`）。默认是树中各个包的目录以及各文件所在的目录，与 npm 树相同。
- 每棵树只保存一份，放在所有 Worker 共享的 `SharedArrayBuffer` 上。`ArrayBuffer` 会被复制一次到这样的缓冲区上（使用执行源时先转移到执行源，不复制）。带 `Content-Length` 的 URL 会边下载边写入。
- `hostExec.tree` 也可以是多棵树（`[npmTree, serverTree]`），页面无需先把它们拼接起来；`addTree` 同样可以：`addTree([url1, url2, ...], { roots })`，即分成几部分的一棵树，每部分本身都是一棵合法的树（按条目切分，而不是按字节）。它们在 Pod 运行的地方并行下载（在执行源中由其 frame 下载：页面从不持有它们），全部到齐后按顺序作为一次变更添加；其中任何一个失败，则一个也不添加。
- **延迟加载**（一棵大树，希望进程在它全部下载完之前就启动）：`addTree({ size, entries, parts, load }, { roots?, fill? })`，即 `DeferredHostTree`。`entries` 是树中按顺序排列的条目（`[path, mode, offset, size, target?]`：每个条目的数据在树中的位置，链接的目标），`parts` 是在条目边界处切分的、连续的树的字节范围，`load(i)` 给出第 `i` 部分的字节（来自 Cache API、fetch：由应用决定）。`addTree` 立即 resolve：此后启动的进程能看到每个条目（`stat`、`readdir`、链接），读取所在部分尚未到达的文件会等待它（每 5 秒再请求一次，2 分钟后返回 `EIO`）。某部分加载失败、超过一分钟未完成，或其字节在条目头和链接目标处与 `entries` 不一致时，会在 1、2、4 秒后重试，读取在此期间继续等待；最后一次仍失败时，读取以 `EIO` 失败（并记录日志），之后的读取会重新加载该部分（距上次失败至少一秒）。`fill: "background"`（默认）在添加后依次加载所有部分，进程正在等待的部分优先；`"demand"` 只加载进程等待的部分。在执行源中，`load` 在页面中运行，frame 通过专用的端口向它请求各部分。客户机（`webpod-trees`，见下文）在所有部分到齐后才得到这棵树，有部分失败时不会得到。销毁 Pod 时，尚未到达的部分被标记为失败，正在等待它们的读取随之返回。这种形式的树从一开始就是一个与其大小相同的 `SharedArrayBuffer`，与 ArrayBuffer 的树一样。
- **客户机中也有**：镜像的启动快照带有 `webpod-trees` 共享时（`webpod-build build --share webpod-trees`，build.json 的 `shares`），除 npm 的树之外（`hostExec.tree` 的第一棵，或默认的 `tree.bin`：客户机有自己的 npm），每棵树都会从它的 `SharedArrayBuffer` 以只读方式提供给客户机（FS Worker 的 `webpod-trees`，挂载在 `/run/webpod/trees`），并在 `addTree` resolve 之前绑定到客户机中不存在或为空的各个 `roots` 上。回退到客户机的进程，或宿主进程在客户机中的子进程，会在相同路径看到相同的文件（js-debug 的 bootloader、服务端包运行的脚本）；在那里写入会以 `EROFS` 失败。客户机中已有文件的根目录仍归客户机所有（日志会说明）。没有这个共享时（其他镜像），这些树只有宿主进程能看到。

```js
const pod = await bootPod({ hostExec: { node: true } });
// IDE 的服务端，与 pod 和页面并行下载
await pod.hostExec.addTree("https://cdn.example.com/webcode/server-1.0.0.tree.bin", { roots: ["/opt/webcode"] });
const server = pod.spawn("node", ["/opt/webcode/out/server-main.js"]);
```

### 客户机就绪之前

使用 `Pod.boot({ waitFor: "host" })`（`docs/guide.zh-CN.md` 的“客户机就绪之前”）时，宿主进程可以在客户机启动完成之前就开始运行：`Pod.boot` 返回时 `status.node` 已经是 `"on"`，`pod.spawn` 的 `node`、`npm` 和 `npx` 立即在宿主上运行，可以使用工作区、宿主共享、net Worker 和端口。使用 `waitFor: "workspace"` 时，它们晚一个阶段才可用：在 `pod.ready.host` 之前 `status.node` 为 `"starting"`，在此期间调用的 `pod.spawn` 会在宿主阶段完成后才开始运行。在客户机就绪之前：

- 它们在客户机中运行的子进程（shell 脚本、`git`、原生程序），以及回退到客户机的进程，会等待客户机就绪后在其中运行；
- 它们只按内置规则决定 node 子进程的去向：回退表（镜像的 `/etc/webpod/host-exec.json`，以及 `$HOME` 中学到的那张）要等客户机就绪后才从客户机读取，并作用于此后启动的进程。镜像回退表本应送往客户机的子进程会先在宿主上启动，如果它做了宿主模式无法完成的事，会自行回退；
- 它们的 TLS 只信任 pod CA（`/etc/webpod/pod-ca.pem`，`SSL_CERT_FILE`），即 net Worker 的 CA；客户机安装好 CA 之后启动的进程会拿到客户机中的那些文件；
- listen 会立即在 net Worker 上占用端口（页面和其他宿主进程可以连接），客户机就绪后再在客户机中占用（供客户机自己的连接使用）；连接客户机服务器的 `localhost:<port>` 会被拒绝，因为那里还没有程序在监听；
- kill 客户机的 pid 返回 `ESRCH`；
- 工具的命令（`pod.spawn("git")`）按镜像对其 `PATH` 目录的清单决定去向（build.json 的 `guestPath`，由 `webpod-build build` 写入；即 `hostExec.guestPath`，Vite 插件的 `bootPod` 会传入）：若 `PATH` 中位于它之前的客户机目录都没有同名程序，wpm 启动器会立即在宿主上运行，与客户机就绪后相同。没有这份清单时（在它之前构建的镜像、未传入它的 `Pod.boot`），这样的命令会等待客户机并在其中运行。客户机就绪后照旧读取它的目录（镜像构建之后在其中安装的程序也算在内）。

### 纯宿主 pod

纯宿主 pod 不加载引擎，也不启动客户机：只运行宿主进程，使用 FS Worker 的工作区和宿主共享，以及 net Worker（`docs/design/host-only.md`）。它只需下载几 MB，而不是引擎和镜像（见下表），不到一秒即可就绪，适合只需要 JavaScript 工具链的页面：Agent 的 artifact 或 canvas、在线演练场、编辑器的扩展宿主。

```js
const pod = await Pod.boot({
  guest: false,
  engine: {
    fs: { url: "../fs-worker/worker.js", init: { podId: "canvas", workspace: { localPaths: [] }, shares: ["webpod-home", "webpod-tmp"] } },
    net: { url: "../net-worker/worker.js" },
  },
  hostExec: { node: true },
});
await pod.fs.writeFile("/workspace/index.js", "console.log(process.version)");
(await pod.exec("node", ["index.js"])).stdout; // "v24.24.0\n"
```

使用 vite 插件时：`bootPod({ guest: false })`（此时插件不需要 `engine` 或 `images`，只需要 `hostExec`）。它和其他带宿主进程的 pod 一样运行在执行源中，并且需要跨源隔离。

- **选项**：`guest: false` 需要 `hostExec.node` 和 `engine.fs`，后者的 `init` 不带 `imageUrl`（没有磁盘）并且 `workspace.localPaths: []`；`engine.net` 可选（没有它就没有网络，也没有 `pod.fetch`）。引擎自身的选项（`manifestUrl`、`bootSnapshot`、`snapshot`、`cmdline` 等）、`image`、`memory`、`cpus`、`network.lan` 和 `backend` 会被拒绝（`EINVAL`）。
- **工具**（0.6.0 起）：wpm 与 `node` 镜像中一样位于 `/usr/local/bin/wpm`（来自 Worker 旁的 host-exec `wpm-files.json`），因此 `pod.tools`、`BootOptions.tools` 和 shell 中的 `wpm` 都可以使用，安装到 `$HOME/.webpod`（需要 home 共享，否则失败）。`hostExec.defaultTools`（此处默认 `true`）在启动后、pod 使用期间注册 uutils coreutils（`ls`、`sort`、`tr` 等：首次使用时下载；在 `PATH` 上位于 shell 内建之后）；`false` 则不注册。宿主 shell 中兼作程序的内建（`cat`、`mkdir`、`test`、`echo`、`which`、`sync` 等）在 `/usr/bin` 中各有一个运行该内建的脚本，因此 node 程序的 `spawn("cat")` 也能找到；`/bin/sh` 也在。
- **文件**：工作区和宿主共享（`/root`、`/tmp`）与同一 `podId` 的完整 pod 使用相同的存储，完整 pod 之后可以打开它们。`pod.fs` 提供这些挂载点；其他路径为 `ENOENT`（写入为 `EROFS`）。新工作区用 `pod.fs` 或 `importTar` 填充。`pod.snapshot()` 保存工作区和 `$HOME`（带磁盘的 pod 默认拒绝恢复这种快照，除非强制）；内存快照为 `UNSUPPORTED`。
- **进程**：`node`、`npm`、`npx`、工具包的命令和 `sh` 在宿主上运行。`sh` 是宿主 shell（0.6.0 起；`docs/design/host-terminal.md` 第 4 节）：用 JavaScript 实现、行为与 busybox ash 一致的 POSIX sh，作为宿主进程运行：任意脚本的 `sh -c`、脚本文件、宿主进程启动的 `#!/bin/sh` 脚本和 `sh -c`（npm 的 scripts、`execSync`），以及终端上的交互式 shell（提示符、`PS1`、行编辑、`$HOME/.ash_history` 中的历史、命令与路径补全、`^C` 发给其前台作业、`&` 后台作业及 `jobs`、`wait`、`fg`）。内建命令为 POSIX 的内建命令，另有 `cat`、`head`、`tail`、`wc`、`mkdir`、`rm`、`cp`、`mv`、`touch`、`ln`、`chmod`、`basename`、`dirname`、`env`、`which`、`sleep`、`seq`、`mkfifo`、`clear`（常用选项；其他选项改为运行同名程序，如果有的话），以及 `xdg-user-dir`（与 xdg-user-dirs 的脚本一致：取 `$XDG_CONFIG_HOME/user-dirs.dirs` 中的 `XDG_<NAME>_DIR`，否则为 `$HOME`，`DESKTOP` 为 `$HOME/Desktop`）。不是宿主程序的命令以 127 退出（`sh: ls: not found`）。完整 pod 会放到客户机中运行的东西会立即以 `UNSUPPORTED` 失败并给出原因：其他程序（没有工具包的 `git`）、`user`、挂载点之外的 cwd、宿主模式不支持的 node 选项（`--inspect` 及 inspector 的其他选项在宿主上运行）。宿主进程中本应在客户机运行的子进程为 `ENOENT`，与 node 报告程序不存在一致（带只有常规 node 才能运行的选项的 node 子进程也是如此：父进程继续运行）；运行中发生回退的进程以退出码 70 结束（不会重跑）。以上每一种情况也会产生一个 `needsguest` 事件（0.6.0 起），供页面提示改用完整 pod：`pod.hostExec.on("needsguest", ({ pid, argv, reason }) => ...)`，`pid` 是发起该 spawn 的宿主进程（null：页面自己的 `pod.spawn`），`reason` 是原因（pod 中任何地方都没有的程序为 `"not found on the host"`，页面启动的非宿主程序为 `"not a host program"`，其余为路由给出的原因：`"native executable"`、`"interpreter /usr/bin/python3"`、某个 node 选项、需要常规 node 的回退原因）。`hostExec.enabled = false` 会被拒绝。
- **终端**（0.6.0 起）：带 `pty` 的 `pod.spawn`（`node`、`npm`、`npx` 或工具包的命令）在页面上的终端里运行它（`docs/design/host-terminal.md`）：`isTTY`、窗口大小和 `resize`（`SIGWINCH`）、raw 模式（`setRawMode`，或 WASI 程序的），以及 cooked 模式下进程读取之前在终端里编辑并回显的一行（退格、`^U`、`^W`）；`^C` 和 `^\` 作为 `SIGINT` 和 `SIGQUIT` 发给该进程及其启动的子进程，`^D` 为一次文件结束。stdout 就是屏幕（合并 stderr，`\n` 输出为 `\r\n`）。不带脚本的 `node` 在终端上是它的 REPL。node-pty 的终端（扩展打开的）也是这种终端，`pod.spawn("sh", [], { pty })` 也是：交互式的宿主 shell。在纯宿主 Pod 中 `bash` 也是宿主 shell，接受 bash 的启动选项（`--noprofile`、`--norc`、`--rcfile <file>`，按 `ENV` 文件的方式读取）并支持 `PROMPT_COMMAND`：每次提示符之前运行，保持 `$?`（终端工具的命令结束标记，如 DSH 的 bash 终端所打印的）；进程的 `/proc/<pid>/stat` 带有其终端的进程组、会话、`tty_nr` 和前台进程组（`tpgid`，即 `tcgetpgrp` 的结果），监视终端前台作业的工具会读取它们。
- **网络**：`pod.fetch`、`pod.net.connect` 和预览可以访问宿主进程的服务器；没有程序监听的端口会立即被拒绝（`ECONNREFUSED`）。宿主进程的 socket 与完整 pod 一样经 net Worker 的路由、CORS 代理和 relay 出站。
- **状态**：`pod.guestState` 为 `"none"`，`pod.ready.guest` 以 `UNSUPPORTED` reject，`pod.console` 为 `UNSUPPORTED`。
- **之后再挂上客户机**（0.6.0 起；`docs/design/attach-guest.md`）：`Pod.boot({ guest: "on-demand", ... })` 启动一个纯宿主 pod，它接受完整 pod 的选项（`engine.manifestUrl`、`image`、`bootSnapshot`、`memory` 等；`engine.fs` 带镜像，其 FS Worker 之后才打开镜像：以数据形式给出时 SDK 会在 init 中加上 `volumes: "later"`），启动时不下载引擎和镜像。`pod.attachGuest()` 把客户机启动进这个 pod：FS Worker 打开镜像的卷，引擎阶段与分阶段启动的相同（包括启动快照），宿主进程继续运行，客户机也能访问它们的服务器。期间（`guestState` 为 `"booting"`）需要客户机的调用会等待它，与分阶段启动中客户机就绪前一样；就绪后（`"ready"`）pod 即完整 pod：`sh` 是客户机的，其他程序以及宿主进程的客户机子进程都在那里运行。挂接前已在运行的进程保持启动时的模式（宿主 shell 的终端仍是宿主 shell）。`pod.on("guest-state")` 报告每次变化；挂接失败（`"failed"`）可以重试；`pod.ready.guest` 即挂接的结果。在 e2e 测试中，base 镜像冷启动挂接约 5 秒。页面可以在收到 `needsguest` 时提供这一选项。

纯宿主 pod 与完整 `node-fast` pod 首次启动的下载量对比（本版本的执行源，按实际传输的压缩大小）：

| | 完整 pod | 纯宿主 pod |
|---|---|---|
| 引擎（`qemu-system-x86_64.wasm`、`webpod-guest.data`：内核与 initramfs） | 2.3 MB + 5.9 MB（其 gzip 副本；0.5 之前为 22.2 MB） | 无 |
| 镜像的启动快照（`ram.img.wpz`）及其读取的镜像分块 | 26.8 MB + 这些分块 | 无 |
| FS Worker 与 net Worker（wasm） | 0.5 MB + 0.5 MB | 0.5 MB + 0.5 MB |
| host-exec（`node-lib.json`、`host-node.js`、`worker.js`） | 1.4 MB（0.5 之前为 2.8 MB） | 1.4 MB |
| 很少有进程编译的那部分 Node lib（`node-lib-*.json`：TypeScript 的类型剥离、REPL、测试运行器；在页面空闲时获取，或在某个进程首次需要时获取） | 1.4 MB | 1.4 MB |
| npm 的树（`tree.bin`，只有 npm 等包管理器需要） | 4.0 MB（`tree.bin.gz`；0.5 之前为 17.1 MB） | 4.0 MB |

在 Playwright（Linux，冷缓存，未使用 npm 的树）中，纯宿主 pod 的 `Pod.boot` 在 Chromium、WebKit、Firefox 中分别耗时 0.13 s、0.43 s 和 1.3 s，第一个 `node` 进程的输出分别在页面请求 pod 之后 0.8、1.5 和 1.9 s 到达。

### 纯宿主 pod 中的命令

在纯宿主 pod 中，智能体或脚本的 shell 命令能找到的（自 0.7.0 起），除 `node`、`npm`、`npx` 及应用添加的工具外：

| 命令 | 来源 |
|---|---|
| `cd`、`echo`、`printf`、`test`、`env`、`which`、`kill`、`cat`、`head`、`tail`、`wc`、`mkdir`、`rm`、`cp`、`mv`、`touch`、`ln`、`chmod`、`basename`、`dirname`、`sleep`、`seq` 等 | 宿主 shell 的内建命令 |
| `uname`、`hostname`、`whoami`、`id`、`nproc`、`stat`、`timeout`、`ps`、`du`、`df`、`free`、`uptime`、`file`、`tree`、`rev`、`column` | 同为宿主 shell 的内建命令（自 0.7.0 起）：给出宿主所知道的（`uname` 和 `hostname` 与 node 的 `os` 一致，`ps` 为 `/proc` 中的宿主进程，`df` 为挂载点、不含容量），支持常用选项（`stat -c`、`ps aux`、`ps -ef`、`ps -o`、`du -sh`、`timeout -s -k`、`file -b -i --mime-type`、`tree -a -L -d -I`、`column -t -s`）；其他选项在有同名程序时运行该程序 |
| `ls`、`sort`、`uniq`、`cut`、`tr`、`date`、`mktemp`、`realpath`、`readlink`、`tee`、`od`、`base64`、`sha256sum` 等 | `@webpodjs/tool-coreutils`（uutils） |
| `grep`、`egrep`、`fgrep`、`sed`、`awk`、`find`、`xargs`、`diff`、`patch`、`cmp`、`tar`、`gzip`、`gunzip`、`zcat`、`bzip2`、`unzip`、`xxd`、`hexdump`、`strings`、`less`、`vi` | `@webpodjs/tool-busybox`（自 0.7.0 起） |
| `rg`、`jq` | `@webpodjs/tool-ripgrep`、`@webpodjs/tool-jq`（自 0.7.0 起） |

这些内建命令在 `/usr/bin` 中也有脚本，因此 node 程序的 `spawn("uname")` 也能找到。这些包即 `hostExec.defaultTools`（默认 `true`）：启动时以固定的版本和完整性校验登记，各自在首次使用其某个命令时下载（经 pod 的网络）。不包含：`git`、`python3`、`curl` 等大型工具（由应用的 `tools` 添加）、`bc`、`zip`、`top`、`lsof`。

## 调试

宿主进程有自己的 inspector（自 0.6.0 起）：带 `--inspect[=[host:]port]`、`--inspect-brk` 或 `--inspect-wait`（在命令行或 `NODE_OPTIONS` 中）启动的 node，或调用 `inspector.open()` 的 node，仍在宿主上运行，并像 node 一样在 inspector 端口上提供 Chrome DevTools Protocol。Pod 中的调试器（宿主进程中的 VS Code JavaScript 调试器、客户机程序发出的 Chrome DevTools 协议、通过 `pod.net.connect` 的应用）在程序运行的地方以宿主速度调试它。

```js
const p = pod.spawn("node", ["--inspect-brk=0", "server.js"], { cwd: "/workspace/app" });
p.runner; // "host"
// stderr: Debugger listening on ws://127.0.0.1:<port>/<uuid>，与 node 相同
(await pod.net.listening()).find((l) => l.inspector); // { port, address: "127.0.0.1", runner: "host", pid, inspector: true }
```

- **与 node 相同**：选项及其默认值（`127.0.0.1:9229`；端口 0 表示任意空闲端口；`--inspect-port`、`process.debugPort`），`inspector.open(port, host, wait)`、`url()`、`waitForDebugger()` 和 `close()`，stderr 上的消息（`Debugger listening on ...`；`Starting inspector on <host>:<port> failed: address already in use`，程序继续运行；`Debugger attached.`；结束时若有调试器连接，`Waiting for the debugger to disconnect...`），`GET /json/list`、`/json/version` 以及每个会话一个 WebSocket。`--inspect-brk` 在主脚本的第一条语句处暂停（CommonJS 或 ES 模块），`--inspect-wait` 等待调试器发来 `Runtime.runIfWaitingForDebugger`。
- **调试器能做的**：断点（按 URL 或脚本、条件断点、logpoint，可在脚本加载之前设置），单步（越过、进入、跳出，跨 `await`；与 V8 一样，循环的条件和更新也是可停之处），调用栈，每一帧的作用域（块、局部、闭包、模块、全局）及其变量，在帧中求值（对变量的赋值会保留）和全局求值（可用 `require`），`Debugger.setVariableValue`，在已捕获和未捕获的异常处暂停（在程序自己的 `throw` 处），`debugger;`，`Debugger.pause`（忙循环在下一次迭代时停下），程序 console 的 `Runtime.consoleAPICalled`，对象预览和属性（Map 和 Set 的条目），脚本源码及其 `sourceMappingURL`（source map 由调试器处理）。
- **VS Code 的 JavaScript 调试器**：它的默认 launch 与 VS Code 按 F5 时一样可用：`NODE_OPTIONS` 中的 bootloader 在程序内部打开 inspector，它的 watchdog（一个分离的子进程）也是宿主进程，能连到程序的 inspector 端口和调试器的 Unix 套接字。被调试程序启动的程序也会被调试。`packages/host-exec/test/js-debug.mjs` 以这种方式运行 js-debug 1.140 的 DAP 服务器：在 Chromium 中，从 js-debug 启动到一个小程序停在第一个断点用时 1.4 s。
- **谁能连到端口**：与宿主进程的 listen 一样，能进入 Pod 端口空间的都能：其他宿主进程、客户机中的程序（`curl localhost:9229/json/list`）以及应用（`pod.fetch`、`pod.net.connect`）；`pod.net.on("listen")` 以 `inspector: true` 报告它。调试器能在程序中运行代码：对 inspector 端口的 `pod.net.expose` 会以 `EACCES` 失败，所以任何预览都不会携带它。端点与 node 一样检查 `Host` 头（IP 地址或 `localhost`），并拒绝来自页面的 WebSocket（`Origin` 不是 DevTools 的）。
- **实现方式**：inspector 打开期间宿主模式编译的代码会被插入可停之处，由调试器启用；暂停的进程在其中之一等待，并在那里为调试器服务；端点是一个独立的 Worker（`inspector-worker.js`，与 `worker.js` 同目录）。细节见 [design/host-inspector.md](design/host-inspector.md)。
- **代价**：没有 inspector 的进程没有任何开销。打开 inspector 后，它运行的代码会变慢：`vite dev` 就绪用时 1.4 到 1.7 s（不开为 0.5 到 0.7 s），前两个请求的响应用时 0.12 到 0.27 s（不开为 0.05 到 0.15 s）（Chromium、Firefox、WebKit）。在客户机中（0.5 在那里运行它），同样的 `vite dev` 在调试器下需要 16 到 25 s 才就绪（同一台 Mac 上宿主只需 0.6 s）。程序自己的代码（`node_modules` 之外）完整插桩：栈上每一帧都有作用域；`node_modules` 下轻量插桩：只有暂停所在的帧有作用域。
- **尚不支持**：live edit（`Debugger.setScriptSource`）、`restartFrame`、CPU 和堆分析器、异步调用栈、调试 `worker_threads` 线程（`NodeWorker`）、node 自身的库（js-debug 本来也会跳过）、JavaScript 看不到的内容（promise 的状态、proxy 的目标）。在 `inspector.open()` 之前编译的代码没有可停之处：那里的断点不会绑定。精确覆盖率（`Profiler`、`NODE_V8_COVERAGE`）和 inspector 不能同时开启：inspector 打开期间，代码是为它插桩的。在 WebKit 上，`node_modules` 下代码的帧没有位置，所以暂停时的调用栈中没有它们（暂停所在的帧除外）。
- **改为在客户机中**：进程环境中的 `WEBPOD_INSPECT=guest` 让带 inspector 选项的 node 像 0.5 及以前一样在客户机中运行（`WEBPOD_NODE=guest` 让任何 node 在那里运行）。在客户机中启动的 node（镜像的 shim）带 inspector 选项时，只有宿主声明它运行 `node --inspect` 时（0.6.0 或更新的 SDK 和镜像 agent）才会到宿主上运行，否则留在客户机中。`WEBPOD_INSPECT_TRACE=1` 把协议消息打印到进程的 stderr（`=<file>`：追加到该文件）。

## `node-fast` 镜像

`node-fast` 是带宿主模式的 `node` 镜像（同样是 `node:22-alpine`）：当 pod 有 `hostExec: { node: true }` 时，在客户机中任何地方启动的 `node` 都在宿主上运行，否则在客户机中运行。没有 `hostExec` 时，它的行为与 `node` 相同（`webpod-images/README.md`）。

| 路径 | |
|---|---|
| `/usr/local/sbin/node` | node shim，位于 `PATH` 最前面：把进程交给宿主（`docs/design/agent-protocol.md` 的“Host mode”） |
| `/usr/libexec/webpod/node` | 客户机的 node，shim 用它运行留在客户机中的进程 |
| `/usr/local/bin/node` | node 的二进制文件：直接指定它的脚本在客户机中运行 |
| `/usr/local/bin/yarn`、`yarnpkg` | 指向 yarn 1 的 `bin/yarn.js` 的链接（`/opt/yarn-v1.22.22`，宿主的只读树中也有），与 npm 和 corepack 链接包管理器可执行文件的方式相同：node:22-alpine 把 `yarn` 链接到 yarn 的 sh 启动脚本，它在客户机中要 fork 五次才启动 node（对于在宿主上只需 0.6 秒的 `yarn --version`，要多 0.5 到 2.7 秒）；`node` 镜像中也有这些链接 |
| `/usr/local/etc/yarnrc` | yarn 1 的设置（`disable-self-update-check true`）：在终端上不检查最新版本，这项检查曾经抛出异常（yarnpkg.com 不发送 CORS 头），宿主的只读树中也有它；yarn 2 及更高版本不读取它，而环境中 yarn 1 的 `YARN_` 变量曾使它们失败（项目的 `yarnPath`，yarn 1 会把命令交给它）；`node` 镜像中也有它 |
| `/etc/webpod/host-exec.json` | 镜像的回退表 |

在以下情况下，shim 用客户机的 node 代替自己运行：设置了 `WEBPOD_NODE=guest`（`WEBPOD_NODE=guest npm test`）；进程有 IPC 通道（由客户机的 node fork 出来）或 fd 2 以上的套接字（客户机父进程 spawn 时 fd 2 以上的 stdio 管道，宿主进程得不到这些）；有宿主模式不认识的 node 选项（在命令行或 `NODE_OPTIONS` 中）；没有脚本（REPL、来自 stdin 的脚本；`--version`、`--help` 和 `--completion-bash` 与 node 一样在宿主上打印；`node --test` 在那里运行 node:test 的运行器，其测试文件作为宿主子进程运行）；cwd 或脚本位于宿主进程看不到的地方（只读树中作为链接存在的脚本，如 `/usr/local/bin/yarn`，按客户机中该链接指向的目标处理：`corepack enable` 之后是 corepack 的 shim）；脚本被某个回退表列出；npm 和 yarn 针对其全局包的命令（见“已知不足”）；以及 pod 没有宿主模式时。`WEBPOD_NODE_TRACE=1` 会打印原因。

**宿主共享。** `node-fast` 声明了 `webpod-home` 和 `webpod-tmp`（`webpod-images/node-fast/shares`，即其 `build.json` 中的 `shares`）：有 `hostExec` 时，客户机和宿主进程把它们挂载到 `/root` 和 `/tmp`，因此双方在那里看到相同的文件（npm 在 `~/.npm` 中的缓存）。`/root` 保存在 OPFS 中（每个 pod 一份）；`/tmp` 在内存中，最多 512 MiB，随页面一起消失；这时客户机的 `/tmp` 也是这个共享，对于创建大量临时文件的程序，它比 tmpfs 慢。没有 `hostExec` 时，客户机的 `/root` 和 `/tmp` 与 `node` 中相同（`packages/fs-worker/README.md` 的“Host shares”）。

### 回退表

宿主模式运行不正确的 node 程序，可以按名称发送到客户机运行，这由三张表决定，每张表的格式都是 `{ "guest": [pattern,...] }`。shim 对在客户机中启动的 node 读取它们，宿主进程对它们启动的 node 子进程（`npm test`、`npx vitest`）读取它们：

| 表 | 写入者 |
|---|---|
| `/etc/webpod/host-exec.json` | 镜像：`**/node-gyp/**`（原生构建）、客户机中 next 的 turbopack 启动的 node worker（`**/.next/build/chunks/**`、`**/.next/dev/build/chunks/**`）以及宿主模式尚不能运行的程序，各条的原因见 `webpod-images/README.md` |
| `/workspace/.webpod/host-exec.json` | 项目 |
| `$HOME/.cache/webpod/host-exec-fallback.json` | SDK：由 shim 启动、在运行时回退的程序会被加入（按其脚本真实路径所在的包，因此 `node_modules/.bin/<name>` 按其包记录，否则记录该路径），此后它在客户机中运行；但安装脚本（`npm_lifecycle_event`）不会被加入，因为它运行的是许多包共用的辅助程序（node-gyp-build 的测试、prebuild-install），只为了某一个包的插件；corepack 也不会，它的 `enable` 会回退（它写入镜像的 `/usr/local/bin`），而它运行的包管理器，即它的 pnpm 和 yarn shim，在宿主上运行 |

包名（`next`、`@scope/name`）匹配该包中的脚本（`node_modules/<name>/`），不含 `/` 的名称还匹配不带扩展名的脚本文件名（`tools/build.mjs` 对应 `build`），其他含 `/` 的模式是对脚本真实路径的 glob（`*` 匹配路径的一段之内，`**` 跨越多段）。例如：

```json
{ "guest": ["prisma", "@my-org/codegen", "/workspace/scripts/**"] }
```

对 node 本身的 `pod.spawn` 不读取这些表：请在它的 `env` 中设置 `WEBPOD_NODE: "guest"`（它的子进程会继承）。

### 包重定向

如果一个包的工作由宿主模式无法运行的原生可执行文件完成，而它有一个版本相同、API 相同的 JavaScript 孪生包，就会以那个孪生包加载。该表是 `packages/host-exec/src/substitutes.js` 中的 `REDIRECT`，条目为 `{ name, use }`：

| 包 | 加载为 | 原因 |
|---|---|---|
| `sass-embedded` | `sass` | 它的编译器是运行在 Dart VM 上的 Dart Sass，一个通过 stdio 与之通信的原生程序（在客户机中要几分钟）；`sass` 是编译成 JavaScript 的同一个 Dart Sass，JS API 和版本号都相同 |

对裸名称（`sass-embedded`）的 `require` 或 `import`，以及其他解析器解析到它某个入口点的路径（它的 `main` 和 `"."` 导出目标：vite 会自己解析预处理器），都改为解析到孪生包自己的入口（它的 `exports`，按 node 的条件）。孪生包必须与已安装的包版本相同：使用 npm 安装在 node 从该包目录能找到的位置的那个（sass-embedded 的锁文件中通常有它），否则从 npm 注册表获取同一版本及其依赖到 `/workspace/.webpod/cache/npm-wasm` 中。两者都没有时，包按原样加载（这时 sass-embedded 在客户机中运行它的编译器）。其他子路径（`sass-embedded/package.json`）不重定向；注册了模块钩子时（tsx），只重定向裸名称。

只有当孪生包在每个版本上都能直接替代程序对该包的使用（相同的导出和行为，版本同时发布），并且该包无法以其他方式在宿主上运行时，才应在这里加入条目。添加时，请在 `packages/host-exec/test/cases.js` 中加入类似 `redirect-package` 的用例，并在 `test/fixtures/redirect/` 中加入一个项目，将其输出与原生输出比较。

### 包调整

有少数包需要以稍有不同的方式启动才能留在宿主上。当进程的主脚本（按其真实路径）属于该包时（因此 `npm run dev`、`npx next` 和 `node_modules/.bin/next` 也算），宿主模式会这样做，并在 stderr 上说明；在进程环境中设置 `WEBPOD_COMPAT=0` 可以关闭它。该表是 `packages/host-exec/src/compat.js` 中的 `PACKAGE_COMPAT`：

| 包 | 宿主模式的做法 |
|---|---|
| `next` 16 及更高版本 | `next dev` 和 `next build`（以及单独的 `next` 或带目录的 `next`，即 dev）会加上 `--webpack`，除非已经选择了打包器（`--turbopack`、`--turbo`、`--webpack`、`TURBOPACK`、`NEXT_RSPACK`）：16 默认使用的 Turbopack 没有 WebAssembly 构建。要使用 Turbopack，请在客户机中运行 next（`WEBPOD_NODE=guest`） |
| `next` | 安装了 `@next/swc-wasm-nodejs` 时（在 next 的 `node_modules` 或项目中），由 `NEXT_TEST_WASM_DIR` 指向它：next 自己回退到 SWC 的 wasm 构建时，会相对于 cwd 查找它，找不到就在客户机中用 npm 下载 |
| `next` | 没有 `--experimental-https-key` 和 `-cert` 的 `next dev --experimental-https` 会得到一个为 `localhost`、`127.0.0.1` 和 `::1` 签发的自签名证书（EC P-256，有效期 825 天），在 mkcert 证书所在的位置生成一次（`certificates/localhost-key.pem`、`localhost.pem`；已有的一对会被沿用）：next 自己使用 mkcert 的证书，它会从 GitHub 下载 mkcert（只能经由 CORS 代理）并在客户机中运行，否则以 http 提供服务。预览像访问任何宿主 TLS 服务器一样访问它；pod 中的客户端通过 `ca` 或 `NODE_EXTRA_CA_CERTS` 信任它，与 mkcert 的证书相同 |
| `next` 16 及更高版本 | 如果项目的 `next.config` 给 Turbopack 配置了加载器（`turbopack.rules`、`experimental.turbo.rules`；create-next-app 16 的 tailwind），用 webpack 构建时就会缺少这些加载器，CSS 按原样输出且不报错。宿主模式把它们作为 webpack 自己的规则交给 webpack：`NODE_OPTIONS` 中的一个预加载脚本（`/workspace/.webpod/cache/npm-wasm/next-turbopack-rules.cjs`，在 next 及其构建 worker 中）给 next 规范化后的配置一个 `webpack` 函数，它先运行项目自己的函数，再把每个 glob 的加载器放在最前面，`enforce: "pre"`（它们拿到的是原样的文件，在 next 的 css-loader 和 postcss-loader 之前；Turbopack 加载器就是 webpack 加载器），按 `resource` 匹配（`test` 或 `include` 匹配 `.css` 的规则会让 next 关闭自己的 CSS 处理）。不含 `/` 的 glob 匹配文件名，含 `/` 的匹配路径。带 `condition` 的规则，或者其 `as` 是另一种文件类型的规则（`@svgr/webpack` 把 `*.svg` 作为 `*.js`），无法这样转换：这时 next dev 和 next build 作为宿主进程的子进程在客户机中以 Turbopack 运行（`/workspace/.webpod/cache/npm-wasm/guest-run.cjs`，`WEBPOD_NODE=guest`），并由 `webpod:` 在 stderr 上说明，除非 webpack 已经具备它们的功能：带 PostCSS 配置的 tailwind 加载器（含 `@tailwindcss/postcss` 的 `postcss.config.mjs`；这时也不会把它交给 webpack），或者 next.config 自己的 `webpack` 中的其他加载器（这时也不交给 webpack）。没有规则也没有 PostCSS 配置的 `@tailwindcss/turbopack` 同样会让 next 去客户机中运行。这些检查读取的是 next.config 的文本（不会运行它）：被误判的项目会在客户机中运行，速度较慢；`--webpack`（或选择了其他打包器）会让 next 留在宿主上，不带这些规则，与原生行为相同 |
| `expo`（CLI） | 没有 `EXPO_UNSTABLE_BONJOUR` 或 `CI` 的 `expo start`（以及单独的 `expo`）会得到 `EXPO_UNSTABLE_BONJOUR=0`：它的开发服务器通过 mDNS（Bonjour，`dnssd-advertise`）在局域网上宣告自己，使用一个 UDP 组播套接字，而宿主进程没有这种套接字（它们的 UDP 只在 pod 的回环上：进程会失败） |
| `prisma`（CLI）和 `@prisma/engines` 的 postinstall | 没有 `PRISMA_SCHEMA_ENGINE_BINARY`（或已弃用的 `PRISMA_MIGRATION_ENGINE_BINARY`）时，该变量指向 webpod 的 schema 引擎，即 `/workspace/.webpod/cache/npm-wasm` 中的一个 node 脚本，不使用安装在 `@prisma/engines` 中的二进制文件：在执行 `generate`、`validate`、`format`、`db`、`migrate`、`version` 和 `init` 之前，prisma 会确认该二进制文件存在，否则从 binaries.prisma.sh 下载（没有 CORS 头：会失败），postinstall 也是如此（这时它什么也不下载）。prisma 把 pod 视为与客户机相同的环境，即带 OpenSSL 3 的 Alpine（`linux-musl-openssl-3.0.x`：来自镜像的 `/etc/os-release` 及其 OpenSSL 库的名称，见“什么在哪里运行”），与在客户机中相同。该脚本在引擎的官方 wasm 构建（`@prisma/schema-engine-wasm`，引擎的版本）和 prisma 的 SQLite 驱动适配器（`@prisma/adapter-better-sqlite3`，CLI 的版本）之上实现该二进制文件的命令行和 JSON-RPC，其中 better-sqlite3 的部分基于 `node:sqlite`，两者都在首次使用时获取到缓存中：在 SQLite 上，`db push`、`db pull`、`db execute` 和 `migrate`（`dev`、`deploy`、`reset`、`status`、`diff`、`resolve`）的行为与使用二进制文件时相同，只是引擎运行期间不会一直锁住数据库。其他数据库提供方会得到一个说明这一点的错误（这里没有它们的驱动）。运行时的客户端使用应用的驱动适配器：`@prisma/adapter-better-sqlite3` 的 better-sqlite3 运行在宿主模式的 SQLite 上（见下文“原生插件”） |
| `yarn` 1（classic） | 没有 `YARN_CACHE_FOLDER`、`YARN_PREFERRED_CACHE_FOLDER`、`XDG_CACHE_HOME` 或 `--cache-folder` 时，`YARN_PREFERRED_CACHE_FOLDER` 被（静默地）设为 `$HOME/.cache/yarn`：yarn 为 root 使用的缓存是 `/usr/local/share/.cache/yarn`，宿主进程无法写入它（只读树），所以 yarn 曾跳过它并警告改用 `/tmp/.yarn-cache-0`；`.yarnrc` 中的 `cache-folder` 仍然优先。在客户机中 yarn 使用它自己的缓存。当 yarn 1 把命令交给 `yarnPath` 时（`.yarnrc.yml` 的 `yarnPath`、`.yarnrc` 的 `yarn-path`，位于 cwd 的各级目录或 `$HOME` 中；未设置 `YARN_IGNORE_PATH`）不这样做：那个 yarn 拿到的是 yarn 1 的环境，而 yarn 2 及更高版本遇到不属于其设置的 `YARN_` 变量会失败（`Usage Error: Unrecognized or legacy configuration settings found`）。如果 `yarnPath` 本身就是 yarn 1，即项目保存的、文件名带版本号的发布版（`yarn policies set-version` 生成的 `.yarn/releases/yarn-1.22.19.cjs`），它会自己得到这项设置：yarn 1 用 `YARN_IGNORE_PATH=1` 启动它（0.3.2 之后）。在终端上安装时，yarn 会向 yarnpkg.com 查询最新版本，而后者不发送 CORS 头（net Worker 返回 502），yarn 曾在四次尝试后抛出异常，大约 12 秒后以 1 退出：这不是 compat 处理的，`node` 和 `node-fast` 镜像在 yarn 1 自己的设置 `/usr/local/etc/yarnrc` 中关闭了这项检查，只读树中也有该文件（yarn 1 读取 `<prefix>/etc/yarnrc`，prefix 是 node 的：默认 `execPath` 下为 `/usr/local`；yarn 2 及更高版本不读取它）。没有放在环境变量中，像某个 0.3.2 候选版本的镜像那样（`YARN_DISABLE_SELF_UPDATE_CHECK=true`）：yarn 2 及更高版本会因它而失败 |

其中一项针对子进程。npm 10 和 11 从锁文件安装时，会为 package.json 中写着 `"gypfile": false` 的 node-gyp 包运行 npm 默认的安装脚本 `node-gyp rebuild`，因为锁文件的条目不保留该字段（没有锁文件时 npm 会跳过它；https://github.com/npm/cli/issues/9837）：better-sqlite3 13 就是这样的包，它的构建产物已包含在包中。node-gyp 需要 Python 和 make，而客户机中没有。宿主进程在这类包的目录中（有 `binding.gyp`，没有 install 或 preinstall 脚本）为 npm 的安装事件（`npm_lifecycle_event`、`npm_lifecycle_script`）运行的 `sh -c "node-gyp rebuild"` 会改为立即以 0 退出（`packages/host-exec/src/spawn-route.js` 中的 `route`；其环境中有 `WEBPOD_COMPAT=0` 时则不会）。

另一项针对安装测试。node-gyp-build 的 `node-gyp-build-test` 和 node-gyp-build-optional-packages 的 `node-gyp-build-optional-packages-test`（bufferutil、utf-8-validate、msgpackr-extract 等的安装脚本）只是加载其包为当前平台选中的预构建，看它能否加载：这是一个没有替代品的插件，曾让测试转到客户机中运行，一次安装中每个这样的包都要启动一个客户机 node。当客户机的 node 会选中的预构建（node-gyp-build 自己针对客户机 libc，即 musl 的选择：node-gyp-build 4.x 会读取 `/etc/alpine-release`，而宿主进程中没有它）是一个它能加载的文件时，如文件内容所示（一个 x86-64 N-API 共享对象，不需要客户机中没有的库或符号：`packages/host-exec/src/guest-elf.js`），测试就在宿主上基于插件导出的替身通过，与在客户机中相同；否则，以及对于包自己的测试（`prebuild.test`），它照旧在客户机中运行。客户机中有什么，由一张从镜像文件生成的表给出（由 `scripts/guest-abi.mjs` 生成 `src/guest-abi.js`：musl 的导出、node 的 N-API、libstdc++ 和 libgcc_s 的导出，以 32 位哈希表示）。它与它所指明的镜像绑定：当 `node-version.json` 指定了另一个镜像时构建会失败（当 webpod-images 的 `node-fast/source` 或 `node/source` 不是 `node-version.json` 中的镜像时，其发布也会失败），因此另一个镜像（如 node 24 的镜像）需要重新生成它。比镜像旧的表会更常给出否定回答（镜像新增的内容不在其中），但永远不会错误地给出肯定回答，除非镜像删除了表中有的内容：比表中更旧的 musl 或 libstdc++，或者 musl 删除了某些名称（1.2.4 中删除的 LFS64 名称，不过其加载器仍会映射它们）。

## 工具（wpm）

用法以及每个包的命令和限制见 `docs/tools.md`。本节介绍它们的工作原理。

为 WebAssembly 构建的命令行工具（git、ripgrep、jq、sqlite3、pandoc 等）以**工具包**形式安装：`package.json` 中带有 `webpod` 字段（即清单）的 npm 包。`wpm` 从 npm 注册表把它们安装到 `$HOME/.webpod` 中，并在 `$HOME/.webpod/bin` 中为每个命令创建一个启动器。启动器是一个 node 脚本：客户机的 shell 通过 node shim 运行它，因此工具的 wasm 在宿主上运行（基于 webpod 的 WASI，编译好的 Module 由页面中的各进程共享），宿主进程的子进程也能在 `PATH` 上找到它。没有宿主模式时，客户机的 node 基于它自己的 WASI 运行同一个启动器，除非 `PATH` 中排在后面的位置有一个同名的原生程序（镜像自己的 `git`）：这时改为运行那个程序。wpm 是 `@webpodjs/host-exec` 的 `dist/wpm/`（`src/tools/`）；`node` 和 `node-fast` 镜像把它放在 `/usr/local/lib/node_modules/@webpodjs/wpm`（`/usr/local/bin/wpm`），npm 只读树中也有，它们的 `PATH` 中 `/root/.webpod/bin` 位于 node shim 之后、镜像自己的程序之前，`/root/.webpod/bin-low` 位于镜像程序之后（`webpod-images/<name>/env`），宿主进程的默认 `PATH` 也是如此。没有 node 的镜像（`base`、`python`）没有工具。在宿主上，wasix-lite 工具的 wasm 不在其启动器的进程中运行（node 的 WASI 是 preview 1 的）：启动器把它作为子进程启动，路由会把它交给轻量 WASI 运行器，并带上它的终端（见上文“终端”），把它收到的信号（SIGINT、SIGTERM、SIGHUP、SIGQUIT、SIGUSR1、SIGUSR2：对 python3.15 的 REPL 按 Ctrl-C）转发给它，并以与它相同的方式结束。

```sh
wpm install git # @webpodjs/tool-git: what .webpod/tools.json pins, else its latest version
wpm install git@2.52.0-wp.1 rg # a version (or a dist-tag); @scope/name and npm:<name> as they are
wpm install ./tool.tgz # a tarball
wpm install # what the nearest .webpod/tools.json pins
wpm install --save jq # and pin it there
wpm install coreutils --commands sha256sum,sort # only these commands get launchers
wpm list | wpm which git | wpm remove git # --json: machine-readable output
```

`git` 代表 `@webpodjs/tool-git`，即 webpod 自己的构建（`rg` 代表 `@webpodjs/tool-ripgrep`，`sqlite3` 代表 `@webpodjs/tool-sqlite`）；少数没有清单的包（`pandoc-wasm`、`@yowasp/clang`）通过配方为 wpm 所知。一个包可以安装多个版本；最后安装的版本是其各命令的默认版本。

### 清单

```json
{
  "name": "@webpodjs/tool-coreutils", "version": "0.13.0-wp.1", "license": "MIT",
  "webpod": {
    "abi": "wasip1",
    "commands": {
      "ls": { "wasm": "bin/coreutils.wasm", "argv0": "ls" },
      "git": { "wasm": "bin/git.wasm", "env": { "GIT_EXEC_PATH": "${pkg}/libexec" } },
      "pandoc": { "wasm": "bin/pandoc.wasm", "cwd": "argv" },
      "psql": { "abi": "node", "main": "bin/psql.cjs", "needs": { "stdin": true } }
    },
    "needs": { "stdin": false, "net": false, "spawn": false, "threads": false },
    "guest": ["--paginate"],
    "source": "https://example.org/coreutils-0.13.0.tar.gz"
  }
}
```

命令的字段覆盖包的字段：

| 字段 | |
|---|---|
| `abi` | `wasip1`：`wasm` 运行在 WASI preview 1 上；`node`：`main` 作为 node 程序运行；`wasix-lite`：宿主模式支持的 WASIX 子集（`docs/design/wasix-lite.md`：文件描述符、管道、信号；进程：`posix_spawn`、`waitpid`），在轻量 WASI 运行器上运行，`needs` 最多可以包括 `stdin`、`spawn` 和 `net`（套接字）；为此，由客户机 shell 启动的进程会把启动器作为自己的子进程再运行一次；在客户机中这样的命令以 126 退出 |
| `wasm`、`main` | 包中的一个文件 |
| `args` | 放在用户参数之前的参数 |
| `argv0` | 程序的 `argv[0]`（多调用二进制文件；对通过它查找自身文件的程序使用 `${pkg}/bin/git`）；默认为命令名 |
| `env` | 添加的变量；其中的 `${pkg}`（包的目录）、`${cwd}` 和 `${home}` 会被替换（在 `args` 和 `argv0` 中也会） |
| `cwd` | WASI preview 1 没有工作目录：`chdir`（默认）为链接了 webpod 的 `crt-cwd.o` 的构建设置 `PWD`（它在 `main` 之前切换到 `$PWD`）；`argv` 把指向已存在文件的参数变为绝对路径（第三方构建）；`none` |
| `needs` | 程序需要宿主提供的能力：`stdin`、`net`、`spawn`、`threads`（对 wasm 程序而言：宿主的 WASI 是否提供它们；`node` 程序有 node 自己的），`jspi`（JS Promise Integration：Pyodide）；宿主无法提供其中某一项时，命令从一开始就在客户机中运行（`jspi`：它以 126 退出，客户机的 node 没有 JSPI） |
| `guest` | 命令何时在客户机中运行：一个参数列表（以 `=` 结尾的参数按前缀匹配），或 `{ args, subcommands, options }`：`subcommands` 匹配跳过 `options` 的值之后第一个不是选项的参数（`{ "subcommands": ["clone", "push"], "options": ["-C", "-c"] }`：`git -C x push` 在客户机中运行，`git log push` 则不会），`subcommandArgs` 只针对某个子命令的参数（`{ "commit": ["-S", "--gpg-sign="] }`：匹配 `git commit -S`，不匹配 `git log -S`） |
| `guestRun` | 在客户机中用什么运行它：`wasm`（默认：客户机的 node 运行同一个 wasm，除非 `PATH` 中排在后面的位置有同名程序），`path`：只用这样的程序（镜像的或 apk 安装的 `git`），否则以 127 退出，适用于客户机的 WASI 运行其 wasm 并不比宿主更好的程序；`none`：只用这样的程序，否则以 126 退出（CPython：客户机 node 的 WASI 运行它会崩溃） |
| `memoryMB` | 程序占用的内存，单位 MB（Pyodide：220）：在宿主上，它要等 `hostExec.memoryBudgetMB` 有足够空间才启动，最多 64 MB 的程序则可以使用 `hostExec.memoryReserveMB`（见下文）；不设置：按 node 进程处理，只受 `maxProcesses` 限制 |
| `shadow` | `false`：命令在 `PATH` 中排在镜像自己的程序之后（`$HOME/.webpod/bin-low`），用于系统已经具备的命令（coreutils 的 `ls`、`cat`：客户机中的版本能看到客户机的 `/proc` 和 `/etc`）；`wpm install --shadow` 无论如何都把它放在前面 |
| `source` | 程序的源码（GPL 许可的程序：必填）；`wpm list` 会显示它 |

wasm 程序能看到 `/`（进程的文件：宿主的或客户机的），别无其他。命令名的格式为 `[a-z0-9][a-z0-9._+-]*`；`node`、`npm`、`npx`、`corepack`、`pnpm`、`yarn`、`wpm` 和各个 shell 不能属于工具，另一个包已有的命令只有加 `--force` 才会被占用。

### 文件

| 路径 | |
|---|---|
| `$HOME/.webpod/pkgs/<name>@<version>/` | 一个已安装的包（`webpod.json`：配方的清单） |
| `$HOME/.webpod/bin/<command>` | 它的启动器：`#!/usr/bin/env node`，然后是 `// webpod:tool <package dir> <command>`（spawn-route 会读取它） |
| `$HOME/.webpod/bin-low/<command>` | `"shadow": false` 命令的启动器 |
| `$HOME/.webpod/state.json` | 安装了什么，以及每个命令的默认版本 |
| `.webpod/tools.json` | 项目的版本锁定（见下文） |

`WPM_HOME` 可以替代 `$HOME/.webpod`。使用 `node-fast` 且有 `hostExec` 时，`$HOME` 是保存在 OPFS 中、每个 pod 一份的宿主共享：客户机和宿主进程看到相同的工具，不带 `hostExec` 启动的 pod 有另一个 `/root`（它的数据磁盘），看不到这些工具，每个新 pod 都要下载自己的工具，源的工具存储为所有 pod 保存一份的包除外（[tools.zh-CN.md](tools.zh-CN.md)“文件与 PATH”）。`node` 镜像没有宿主共享：它的 `$HOME` 对宿主进程是只读的，因此 wpm 在客户机中运行，那里存放着它的包（宿主进程中的 wpm 也是如此：`pod.tools`、客户机 shell 中的 `wpm`），它安装的工具也像没有宿主模式时那样在那里运行。

### 项目的工具

`.webpod/tools.json` 为其所在目录及以下的目录锁定版本：

```json
{ "tools": { "git": { "version": "2.52.0-wp.1", "integrity": "sha512-..." } } }
```

在这里锁定的包中的命令运行锁定的版本；未安装时，命令以 127 退出并提示 `wpm install`（它会安装文件中锁定的内容，并对照 `integrity` 检查每个 tarball）。在那里执行 `wpm install git` 也会安装锁定的版本，`git@latest` 则安装注册表中的最新版本。锁定只能在拥有该命令的包的各个版本之间选择：它不能让 `git` 变成另一个包的命令。

### 从应用中使用

`pod.tools` 在 pod 中运行 wpm（有 `hostExec` 时在宿主上，否则由客户机的 node 运行），除非 `cwd` 另有指定，否则在 `/workspace` 中运行：

```js
await pod.tools.install(["git", "rg"]); // ToolPackage[]: name, version, integrity, abi, commands
await pod.tools.install([], { cwd: "/workspace/app" }); // what its .webpod/tools.json pins
await pod.tools.which("git"); // { command, launcher, package, version, abi, file, installed, pinnedBy? }
await pod.tools.list();
await pod.tools.remove("rg");
```

### 镜像的工具

镜像可以按版本和完整性校验值指定其 pod 获得的工具包：`webpod-images/<name>/tools`，一个由 `{ name, version, integrity, commands }` 组成的 JSON 列表（`wpm install --json` 会打印它们），会成为其 build.json 中的 `tools`（`webpod-build build --tools`）。Vite 插件的 `bootPod` 把它们作为 `Pod.boot` 的 `tools` 传入，后者只写入它们的启动器（`pod.tools.register`、`wpm install --lazy`）：工具在第一次运行时才下载，并对照其完整性校验值检查。没有网络时，第一次运行会以 69 退出，并输出 `<command>: <package> is not downloaded yet, and downloading it failed (it needs the network)`；必须离线工作的应用在启动后用 `pod.tools.install(tools)` 下载它们。

### 安全

wpm 在 pod 中运行：它的请求是宿主进程的请求（经过 net Worker，受 pod 的路由和拒绝规则约束）或客户机的请求，发往 `npm_config_registry`（默认为 npm 的注册表）。tarball 的 sha512 `integrity` 会对照注册表给出的值检查，有锁定时还会对照锁定的值检查；不运行任何包脚本（第三方包的依赖在安装时也不运行它们的脚本）；包只会解压为其自身目录下的文件和目录，最多 `WPM_MAX_SIZE` 字节（1 GiB，其 gzip 流也受此限制）。包的名称和版本（tarball 的、锁定的、延迟工具的）必须符合 npm 和 semver 的规则，否则 wpm 拒绝它：任何名称都不能指向 `pkgs/` 之外的目录。工具的 wasm 只拥有其进程的文件和 stdio，别无其他。

## 安全

宿主进程运行的是 `npm install` 带来的代码，包括安装脚本：任意的 JavaScript，运行在托管它们的那个源的 Worker 中。如果在应用页面中运行，它们会拥有应用的权限：应用的 OPFS 和 IndexedDB，以及带应用 cookie 的同源请求。因此：

- **带宿主进程的 pod 默认运行在执行源中**：一个跨源、跨源隔离、位于独立站点上的 iframe（`docs/deploy.md` 的“Execution origin”）。那里的任何东西都无法读取应用的存储、cookie 或 DOM，客户机和宿主进程的请求也不能访问应用的源。它的存储按嵌入站点分区（WebKit 只给它十分之一的配额）。
- **宿主进程的 Worker 不能发送任何请求**：它们的脚本以 `Content-Security-Policy: default-src 'self'; script-src 'self' blob: data: 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'none'` 提供，因此无论 npm 的代码做什么，`fetch`、`WebSocket`、`XMLHttpRequest` 和 `EventSource` 都会被阻止；它们的套接字经过 net Worker，受其路由和拒绝规则约束。它们的 ES 模块从 blob: URL 加载，宿主模式为它们生成的小模块（每个模块的包装、内置模块和 CommonJS 模块的门面）从 data: URL 加载（自 0.7.0 起；`host-exec/*` 的 CSP 中没有 `data:` 的执行源，即更早版本的部署，也会像以前一样把这些做成 blob：模块多的启动会更慢，DeepSeek Harness 的慢 0.35 秒）。
- **`executionOrigin: false`** 让它们以应用的权限在应用页面中运行：仅用于你信任的代码（你自己的脚本、锁定的一组依赖）。
- **在宿主模式不做 TLS 的地方，明文留在浏览器内部。** 宿主进程自己不做 TLS。它们发往网络的 HTTPS 通过浏览器的 `fetch()` 发出，由浏览器检查证书；而字节必须原样穿越网络的 TLS（中继路由、STARTTLS、不承载 HTTP 的 TLS）会被拒绝。它们的 TLS 服务器接收的是明文：宿主进程的监听器收到的每个连接都来自浏览器内部（经由 MessagePort 的页面预览和 `pod.fetch`、客户机及其 LAN 上的 pod、其他宿主进程），从不来自网络，因此保护它的是页面自己的通道（到应用或预览源的 HTTPS）。宿主客户端到 pod 的 localhost 的 TLS 只有在对端是宿主进程的 TLS 服务器（即该 TLS 的终点）时才是明文；对那里的其他任何服务器（会把它转发到网络的代理、端口转发器），它都会被拒绝。
- **先部署执行源。** `webpodexec.top` 在各自的路径下提供每个 SDK 版本；你自己的执行源要在引用它的 SDK 或构建的应用之前部署（`docs/deploy.md` 的“Hosting it”；`docs/contributing/release.md`）：在此之前，它的 pod 会以 `ENGINE_UNAVAILABLE` 启动失败。

## 与客户机中 node 的差异

| | 宿主进程 |
|---|---|
| 进程树 | 由应用或另一个宿主进程启动的进程，其 pid 为 32768 或更大，客户机进程不会有这样的 pid（`ps` 不会列出它）；由 shim 启动的进程使用 shim 的 pid；宿主进程结束时，它的子进程随之结束，但分离的子进程（`detached: true`）除外，它们会继续运行，直到退出、被杀死或 pod 结束；客户机子进程的信号（kill、其父进程结束）会到达它的进程组，包括它启动的进程 |
| 信号 | 由 shim 启动的进程会收到它的信号（Ctrl-C、客户机中的 `kill`）：它的处理函数会运行；宿主进程收到它设置了处理函数的信号时也是如此，无论信号来自应用（`p.kill()`）、它的父进程（`child.kill()`）还是另一个进程（`process.kill`）（node 的 `process.on`：watch 模式的 SIGTERM、服务器的优雅停止；WASIX 程序的信号回调：git 清理它未完成的克隆留下的内容）。处理函数不结束进程时，进程会继续运行，与原生相同：必须让它结束的应用应在超时后发送 SIGKILL（先 `p.kill()`，若 `p.exit` 仍未完成再 `p.kill("SIGKILL")`）。没有为该信号设置处理函数的宿主进程会立即结束，如同信号的默认动作，但 node 忽略的 SIGPIPE 除外（为它设置的处理函数会收到它）；SIGKILL 总会结束它；SIGSTOP 会让宿主子进程停止，没有处理函数的 SIGTSTP、SIGTTIN 和 SIGTTOU 也会，除非它的进程组是孤儿进程组（终端自己的进程不会被停止），SIGCONT 让它继续（node 进程在下一轮事件循环、wasm 进程在下一次调用时停住：[docs/design/host-terminal.md](design/host-terminal.md) 第 3.5 节；宿主 shell 的 `^Z`、`fg` 和 `bg`）；对其他 pid 的 `process.kill` 按 kill(2) 应答（不存在时为 ESRCH，`kill(pid, 0)` 用于检查），并以进程的 uid 到达客户机的进程。处理函数在事件循环中运行，因此正在等待的 stdin 读取会继续，与 node 相同（libuv 会重新发起它）；请求了信号字（见下文）的进程，这样的读取会改为以 `EINTR` 结束（Pyodide 的 `input()` 和 `>>>` 就是这样接收 Ctrl-C 的）。wasix-lite 工具的启动器会把它收到的信号转发给它的命令（wpm 的，见下文：对 python3.15 的 REPL 按 Ctrl-C 就是它的 KeyboardInterrupt） |
| 终端 | 由 shim 在终端上启动的进程，其 fd 0 到 2 就是该终端（`isTTY`、尺寸及其变化、原始模式）；它的子进程，无论是 node 还是 wasm 子进程，在继承的 fd 上也是如此（`stdio: "inherit"`，或指向终端的 `{ fd }`：node 子进程的 `isTTY`、python3.15 的 REPL），它们的原始模式就是终端的原始模式（shim 的进程结束时由代理程序恢复），但在它们拿到的是管道或什么都没有的地方则不是；客户机子进程拿到的是管道。应用的宿主进程没有 TTY（`pty` 在客户机中运行）：请从客户机中的终端启动交互式 CLI（`npm init`） |
| 环境 | 应用的宿主进程得到 `PATH`、`HOME`、`hostExec.env` 和 spawn 的 `env`，而不是镜像的环境 |
| `NODE_OPTIONS` | 按 node 的方式读取（带空格的双引号值是一个单词；遇到不是选项的单词时结束，其余部分被忽略）：它的 `--require` 和 `--import` 预加载在命令行的预加载之前运行，其他选项在命令行没有设置时生效，node 不允许出现在那里的选项（`-e`、`-p` 等）会以 9 退出并输出 node 的消息。宿主模式不支持的选项（`--inspect` 等）会让进程在客户机中运行，与在命令行上相同。客户机 node 的预加载（`--require=/usr/libexec/webpod/node-flags.cjs`，即镜像的 V8 分层设置），工具会从客户机 node 的 `process.execArgv` 中传递它，在宿主上无论出现在这里还是命令行上都不会加载 |
| `/proc`、`os` | 宿主模式自己的只读 `/proc`（`packages/host-exec/src/proc-vfs.js`）：`/proc/self`（指向进程 pid 的链接），以及每个宿主 node 进程（由应用、shim 或另一个宿主进程启动的，fork 的也算；不含 wasm 程序和线程）的 `/proc/<pid>`，其中有 `cmdline`、`environ`（进程启动时的环境，与 Linux 相同）、`stat`、`status`、`mounts`、链接 `cwd` 和 `exe`，以及 `fd`（0.6.0 起）：其标准输入输出（`pipe:[…]`）和每个监听套接字（`socket:[inode]`，inode 与 `/proc/net/tcp` 中的相同：VS Code 的扩展宿主据此把端口映射到进程）各有一个链接，进程自己的 `/proc/self/fd` 中还有它打开的文件（其路径）；wasm 程序也有这个 `/proc`（0.6.0 起），它自己的条目就是它的 `/proc/self`；`/proc/net/tcp` 和 `tcp6` 列出宿主进程正在监听的套接字（状态 `0A`，各有自己的 inode；VS Code 的扩展宿主读取它们来查找要转发的端口）；`cpuinfo`、`meminfo`、`stat`、`uptime`、`loadavg`、`version` 和 `mounts` 与 `os.*` 报告的一致（`os.uptime()` 和 `/proc/uptime` 从 pod 的宿主模式启动时算起）。客户机的进程和套接字不在其中（它们在客户机的 `/proc` 中），Linux 的其他项也没有（`/proc/sys`、`/proc/net/udp`、其他进程打开的文件：ENOENT），其中的文件都不能写入（EACCES）；文件的大小为 0（与 Linux 相同），内容在打开时生成。`os.networkInterfaces()` 是客户机的：回环（IPv4），以及 pod 有网络时的 `eth0`，其地址是 net Worker 的 DHCP 分配给客户机的地址（192.168.127.2/24，在页面 LAN 上为其链路的 .2），因此工具的“是否在线”检查能看到一个接口（yarn 1 的）；`os.cpus()` 和 `os.availableParallelism()` 是设备的核心数，最多为 `maxProcesses` − 2 和 `maxThreads` 的一半（按它们确定大小的 worker 池，如 jest-worker 或 piscina 的，能放进限制之内）；内存数字是估计值 |
| 文件系统 | 相同的文件；`fs.watch` 报告 FS Worker 的变更事件（包括客户机、页面和其他进程的变更），与 inotify 相同，被另一个文件重命名覆盖的被监视文件（`sed -i`）报告为已消失；这之后 node 在 Linux 上的递归监视（每个文件一个监视）就看不到它后来的变化了，与 node 相同；每个挂载点（`/workspace`、`/root`、`/tmp`）都有自己的 `st_dev`，与客户机中一样，但不是客户机中的那个编号（按挂载顺序为 0x9f9、0x9fa 等；inode 编号与客户机相同） |
| 锁 | `flock` 在客户机进程之间互斥，但不在客户机与宿主进程之间互斥；SQLite 的锁（node:sqlite、better-sqlite3）在宿主上是指向其持有者的 `<db>.lock` 符号链接，持有者不在时会被接管（见“已知不足”），客户机的 SQLite（fcntl 锁）既不获取也看不到它们：同时被客户机和宿主进程写入的数据库得不到保护。lmdb 的写锁是指向其持有者（pid、线程、页面会话）的符号链接 `data.webpod.mdb.lock`，持有者不在时（属于另一个会话、属于未在运行的进程、属于已结束的线程）由某个等待中的写入者接管；客户机中的原生 lmdb 有它自己的文件（`data.mdb`、`lock.mdb`）：宿主进程和客户机进程看不到彼此的数据。@deepseek-ai/node-addon-system 的 flock（见“原生插件”）是指向其持有者的符号链接 `/workspace/.webpod/locks/flock/<dev>.<ino>`（每个文件一个，与路径无关），像 flock 由打开的文件描述持有那样由打开的文件持有：对其打开的文件已持有它的 fd 再次 `tryLock` 会再次成功，对该文件另一个打开的文件（同一进程或另一个宿主进程中）的 `tryLock` 会被拒绝（`EWOULDBLOCK`）；打开的文件的最后一个 fd 关闭或进程结束时释放（没有经过退出就消失的进程，被杀死或其 Worker 已结束，由下一个获取者接管）；客户机的 `flock` 既不获取也看不到它，`worker_threads` 线程的锁属于线程自己（原生属于其进程） |
| IPC | 宿主进程之间的 `fork()` 和 `stdio: "ipc"`，支持 `json` 和 `advanced` 序列化；已连接的套接字可以用 `send(message, socket)` 交给另一个进程（TCP，无论是 pod 的还是页面的连接，以及宿主进程之间的 unix 套接字；也包括原始的 TCP 或 Pipe 句柄，cluster 的轮询调度就是这样把连接交给工作进程的），尚未读取的数据随之转交，此后它归接收的进程所有（例如服务器把连接交给 fork 出的子进程，就像 IDE 的服务器把客户端的连接交给扩展宿主）；服务器（`send(message, server)`）以及发送后仍保持打开的套接字（`keepOpen`）会抛出 `ERR_WEBPOD_HOST_UNSUPPORTED`；带通道的子进程如果要在客户机中运行，会让其父进程回退 |
| 管道 | 进程之间的管道可容纳 1 MB，之后写入者才会等待，就像 Linux 上写满管道的写入者会等待一样（node 在那里同步写入管道）：子进程的 stdout 和 stderr（直到其父进程的流取走它们：暂停的流不会取走）、它的 stdin 和 fd 3 及以上，以及客户机子进程给宿主父进程的输出；Linux 管道只能容纳 64 KB，因此在这里，先等待子进程退出再读取的父进程最多能得到 1 MB 的输出。客户机 shim 的进程像管道写入者一样等待客户机的读取者；应用启动的进程（`pod.spawn`、`pod.exec`）像客户机进程一样等待应用的读取者，但在没有任何东西读取流时从不等待（保留最后 `outputBuffer` 字节：见 SDK README 的“Output”） |
| fd 2 以上的 stdio | 宿主进程之间 `spawn` 的 `stdio` 在 fd 3 及以上：`'pipe'`（双向，与 libuv 的 socketpair 相同：子进程用 fs、`fs.createReadStream(null, { fd })` 或 `net.Socket({ fd })` 读写它，父进程用 `child.stdio[n]`；thread-loader 的 worker、vue-cli 的构建）、`'ignore'`，以及 `'inherit'`、一个 fd 编号，或进程自己的 stdio 或其父进程给它的此类 fd 上的流（也可以在 fd 1 或 2 上，在 `spawnSync` 中也可以：`["ignore", "inherit", 1]`，即 2>&1，子进程写到那里的内容按顺序从父进程的 fd 1 输出）；那里的其他 fd（文件的 fd）不受支持，对要在客户机中运行的子进程或在 `spawnSync` 中使用上述任何一种也不受支持：父进程会回退 |
| 文件作为 stdio | `spawn` 和 `spawnSync` 的 `stdio` 在 fd 0 到 2 上使用文件的 fd（fd 编号或其上的流：`fs.openSync("out.log", "a")`）：父进程把子进程写到那里的内容写入文件中该 fd 的偏移处，O_APPEND 与该 fd 一致（父进程在此前后自己的写入以及其他子进程在同一 fd 上的写入轮流进行，都在该偏移处；父进程关闭其 fd 后也是如此），并从该 fd 的偏移开始用文件内容供给子进程的 stdin（这时不使用 `spawnSync` 的 `input`，与 node 相同），之后偏移停在宿主子进程停止读取的位置（它留在管道中的内容不算读取），对客户机子进程则停在供给到达的位置（子进程读完全部内容时为文件末尾，最多比它读取的位置多出管道的 1 MB）；子进程在那里看到的是管道，而不是文件（`fs.fstatSync(1).isFile()` 为 false），在客户机中运行的子进程通过两个管道写它的 stdout 和 stderr（每个 fd 内部保持顺序，两者之间不保持顺序）。分离的子进程（`detached: true`，node 文档中使用 `["ignore", out, err]` 的长期运行进程）会自己重新打开这些文件，使用父进程的偏移和与该 fd 一致的 O_APPEND，因此父进程退出后它仍能继续写入（这时它的 fd 0 到 2 就是这些文件，`process.stdout` 是 SyncWriteStream），但它写入的内容不再移动父进程的偏移（这期间不带 O_APPEND 写同一 fd 的父进程会覆盖它）；要在客户机中或以 wasm 运行的分离子进程会让父进程回退。`/dev/null` 的 fd 等同于 `"ignore"`；其他 fd（目录的、其他设备的）不受支持：父进程会回退 |
| 服务器 | 在 node 的地址（`127.0.0.1`、`0.0.0.0`、`::`、`::1`、主机名；不指定：`::`）和端口 0（一个空闲端口，`server.address()` 中有它）上 `listen`，对另一个宿主进程、同一进程和客户机的程序都会像 node 一样报 `EADDRINUSE`；客户机、其他宿主进程、`pod.fetch`、`pod.net.connect` 和预览都能访问 pod localhost 上的服务器（它在 `0.0.0.0` 或 `::` 上监听时，客户机也能通过自己的地址访问），半开连接（`allowHalfOpen`）与 node 相同。客户机的内核没有 IPv6：`::` 和 `::1` 在那里作为 `0.0.0.0` 和 `127.0.0.1` 占用，客户机的程序可以访问；宿主进程把 `localhost` 解析为 `127.0.0.1`。连接的本地端是它到达的地址（未指定地址时为回环地址，在 `::` 上为 `::ffff:127.0.0.1`），对端是该地址族的回环地址加上临时端口范围中的一个端口，无论连接是谁发起的（见“已知不足”） |
| TLS 服务器 | `https`、`tls` 以及 `http2` 的安全服务器（带 `allowHTTP1`，与 vite 的相同）按连接到来时的样子接收它们，即明文，作为已完成握手的 TLS 套接字（`encrypted`，服务器提供 ALPN `http/1.1` 时使用它）：来自页面的连接（预览、pod.fetch，保护它们的是页面的通道），以及来自 pod localhost 的宿主客户端的连接，后者的 TLS 也是明文，并且只会发往这样的服务器（见“安全”）。这样的客户端像 node 一样检查服务器的证书：对于服务器拿到的证书链，`authorized`、`rejectUnauthorized` 和 `getPeerCertificate()` 与原生 node 相同（见“已知不足”）。不支持 HTTP/2（仅支持 h2 的服务器会像 node 一样以 HTTP/1.1 应答），不支持 SNI；客户端没有证书，因此请求客户端证书的服务器看不到证书（`authorized` 为 false，`UNABLE_TO_GET_ISSUER_CERT`），要求客户端证书的服务器每次握手都会失败（`tlsClientError`）；自己做 TLS 的客户机客户端也会握手失败，宿主进程也无法对客户机 localhost 上的服务器做 TLS |
| `sh -c` | 在宿主上运行的 host-sh.js 子集脚本（见上文“子进程”）的运行方式与客户机的 sh 相同，但有以下不同：重定向到文件的命令输出经由管道到达文件（命令在那里看到的是管道，而不是文件；`> f 2>&1`：两个管道，各自保持顺序）；脚本在其命令运行期间占用一个宿主进程（node 的 lib：约 48 MB，见“性能”）；发给它的信号（SIGINT、SIGTERM、SIGHUP：npm 对 Ctrl-C 发出的信号）会发给正在运行的命令，脚本在该命令结束后以该信号结束，而客户机的 sh 会立即结束并让命令继续运行。其他任何内容（管道、`$()`、通配符、`if`、`test` 等）照旧在客户机的 sh 中运行 |
| Unix 套接字 | 在宿主进程之间，可以在任意路径上。代理程序支持 `host-unix` 时（`docs/design/agent-protocol.md`），宿主进程在与客户机共享的路径（工作区、`$HOME`、`/tmp`）或抽象名称上的监听器也会以该进程的用户身份在客户机中绑定（客户机的程序可以连接它：js-debug 下的被调试程序连接扩展宿主的套接字，客户机终端里的 `code` 也是如此），宿主进程也能连接客户机程序的套接字；在这类连接上发送的 fd 或凭据（`SCM_RIGHTS`）不会传递。没有它时（较旧的代理程序），客户机的套接字文件对宿主进程为 ECONNREFUSED，反之亦然。宿主进程之间的连接同样只传字节：node 没有在 unix 套接字上发送 fd 或凭据的 API，WASIX 的套接字调用也不带辅助数据（`sendmsg` 的 `SCM_RIGHTS`、`SCM_CREDENTIALS` 以及 `SO_PEERCRED` 都没有）；node 的 IPC 句柄（`child.send(message, socket)`、`cluster` 的）原生是用 `SCM_RIGHTS` 传的，在宿主上可以传递 |
| FIFO | 工作区和共享上的命名管道（宿主 shell 的 `mkfifo`，或客户机程序创建的），在宿主进程之间（0.6.0 起）：一次打开在 controller 处与其他进程的打开会合，只要 FIFO 还有任一端打开，controller 就为它保留一个 64 KiB 的管道；`open(2)` 与 Linux 一致（只读等待写端，只写等待读端，读写都不等；带 `O_NONBLOCK` 时只读不等待、没有写端时读到结束，没有读端时只写为 `ENXIO`），最后一个写端关闭后读到结束，最后一个读端关闭后写入为 `EPIPE`，不同端的一次写入不会交错；最后一端关闭时其中剩余的数据丢弃。宿主 shell 的重定向和内建命令等待 FIFO 时不会占住 shell（`echo x > fifo & cat fifo`），也能从 FIFO 为程序的 stdin 供数据。一个 pod 中同时有端打开的 FIFO 最多 32 个（`ENFILE`）。宿主进程与客户机程序之间不通（客户机内核为同一个 FIFO 维护自己的管道）；node 进程的打开、或读取空的 FIFO 会占住它的线程直到另一端出现，异步的 `fs.open`、`fs.read` 也是如此（node 本身会在线程池中等待） |
| UDP | 宿主进程之间在 pod 回环（127.0.0.0/8、`::1`）上的 `dgram`：`bind`（绑定到通配地址或回环地址；端口 0 为临时端口，32768 到 60999；`EADDRINUSE`、`reuseAddr`）、`send`、`connect`，从 IPv4 映射地址发往双栈套接字的 IPv4 数据报，缓冲区大小与 Linux 一样加倍；其他地方为 `ENETUNREACH`（见“已知不足”） |
| 线程 | `worker_threads`：每个线程是一个独立的 Worker（启动约需 170 毫秒），支持 `workerData`、端口、`receiveMessageOnPort`、`SHARE_ENV` 和共享内存（`workerData` 以及父线程在启动前发送的内容经由线程的环境端口传递，不经过页面：其中的 `SharedArrayBuffer`，例如 wasm Memory 的视图，在线程结束后不会保留在那里；在 Firefox 上它们随启动消息一起经过页面传递，由页面的垃圾回收释放）；`resourceLimits` 被忽略，不支持堆快照；`@pnpm/wasm` 的 wasm 线程（其依赖图为浏览器 ESM、只使用 node 的 `parentPort` 和 `workerData` 的脚本，按其包名和版本识别）是轻量线程：进程的一个模块 Web Worker，不带 node 的 lib，每个只需几 MB 和几毫秒，不计入 `hostExec.maxThreads`（`WEBPOD_LIGHT_THREADS=0`：不使用）；emscripten 的 pthread 也是如此（emscripten 的 node 构建在每个线程中再启动一次：`@img/sharp-wasm32` 的 libvips 线程，每个 sharp 进程 4 到 7 个，宿主模式下的 sharp 0.32 及 0.33 起的版本），前提是进程加载这类构建时预先启动的四个轻量 Worker 之一已经就绪（Chromium 和 WebKit 只在 Worker 运行其事件循环时才启动它自己的 Worker，而 emscripten 的主线程可能会立即等待新线程），否则作为一个独立的线程。在 WebKit 上，`Atomics.wait`（包括程序自己的，以及 napi-rs 替代品的 Web Worker 线程中的）以 100 毫秒为片段等待，以便 JavaScriptCore 对被阻塞线程的堆的垃圾回收能够结束（`src/pipe.js`，`waitGC`），napi-rs 替代品的 wasm 等待（`memory.atomic.wait32` / `wait64`，rolldown 和 oxc 空闲线程中 Rust 的 futex：其模块在编译时被重写，每次等待分成 100 毫秒的片段，片段之间调用 `sched_yield`，让回收得以结束；`src/wasm-gc.js`；`WEBPOD_WASM_GC=0`：保持原样）以及 emscripten pthread 构建的等待（sharp 的 libvips 线程在其 futex 中空闲，这些等待没有超时：由其胶水代码编译的模块，或 sharp 0.32 绑定的模块，在两个片段之间调用胶水代码中空的 `_emscripten_check_blocking_allowed`）也是如此；在两个片段之间发生、且没有改变值的 notify 会被错过（等待在下一次 notify 或超时时结束），常见的库不会这样做（它们先存储，再 notify）。带 Web Worker 线程的 napi-rs 替代品在所有引擎上都这样进行 wasm 等待，其 `sched_yield` 会让线程完成它所请求的线程创建（emnapi 的 `spawn-thread` 消息，由进程的主线程在请求线程等待期间应答）：在插件的 wasm 中主线程不读取任何消息，而如果在此期间有一个线程请求创建线程，而主线程的等待又在等这个线程，两者就会永远互相等待；在 Chromium 和 WebKit 上，这时创建的 Worker 要等主线程回到事件循环才会启动（见上文），池中的线程则立即启动（`WEBPOD_WASM_GC=0` 在所有引擎上也会关闭这一机制）。 |
| JSPI | `WebAssembly.Suspending` 和 `WebAssembly.promising`（JavaScript Promise Integration）来自浏览器：宿主进程在其 Worker 支持它们的地方就有它们（node 24 也有，即客户机的 node）。在 Chromium 159、Firefox 159 和 WebKit 27.2（Playwright）中，挂起在 Suspending 导入的 promise 上的 wasm 栈允许进程的其他回调运行，而这些回调在此期间可以阻塞（同步 fs、`spawnSync`、`Atomics.wait`，在 WebKit 上按 waitGC 的 100 毫秒片段）或挂起第二个栈；被拒绝的 promise 在 wasm 中表现为异常，从 promising 导出抛出。较早的 Safari 和 iOS 版本可能没有它 |
| `vm` | 上下文没有自己的 realm（`packages/host-exec/README.md` 的“vm contexts”）：内置对象是进程的，因此跨上下文的 `instanceof` 以及对内置对象原型的修改不会彼此隔离；未定义的名称读取为 undefined，严格模式脚本可以给它赋值；`timeout` 和 `microtaskMode: 'afterEvaluate'` 会回退到客户机。vm 模块（`--experimental-vm-modules`：`vm.SourceTextModule`、`vm.SyntheticModule`，上下文中也可用）在主机上运行（`packages/host-exec/README.md` 的“vm modules”），不支持 `timeout`、cached data、source phase 导入和顶层 `for await` |
| ES 模块 | 含有循环的依赖图（浏览器的模块加载器无法链接）由宿主模式自己的加载器链接并运行，即 ES 模块的 `require()` 所用的那个加载器：执行顺序和活绑定相同，顶层 await 像 node 一样被等待；含有顶层 `for await` 的依赖图会回退到客户机。ES 模块的 `require()` 与 node 24 相同（顶层 await：`ERR_REQUIRE_ASYNC_MODULE`）；`module.syncBuiltinESMExports()` 像 node 一样，把内置模块导出对象的值重新赋给其命名导出。加载钩子：`module.registerHooks`（在进程自己的线程中）、`module.register` 与 `--experimental-loader`（在 node 的钩子线程上；`initialize` 得到 register 的 `data`，其 `transferList` 中的 MessagePort 也一并传递）：依赖图中的每个模块都经过它们；`import()` 像 node 一样异步询问 `module.register` 的钩子，因此钩子可以等待进程的主线程（VS Code 的扩展宿主就是这样经 MessagePort 解析 `import 'vscode'` 的）；ES 模块的 `require()` 与 `import.meta.resolve` 会像 node 一样阻塞等待钩子。支持 `data:` URL 的模块（JavaScript，以及带 `with { type: 'json' }` 的 JSON；钩子模块本身也可以是），以及钩子解析到并提供源码的任何 URL 的模块（与 node 相同，这类模块没有 `import.meta.filename` 和 `dirname`）。`import.meta.main` 只在进程的入口模块中为 true（它的 import、模块语法的 eval、对 ES 主模块的 `require()`），与 node 22.18 相同。程序替换了 cascaded loader 的 `resolveSync`（`internal/modules/esm/loader`；DeepSeek Harness 的 profile 解析就是这样）时，每个模块都经它解析，与 node 相同。node 的模块缓存：cascaded loader 的 `loadCache`（`internal/modules/esm/loader`，可经 `--expose-internals` 或 node-addon-require-builtin 取得）为进程求值的每个 ES 模块存有一个 job，与 node 的 ModuleJob 一样有 `url`、`module.getStatus()` 和 `module.getNamespace()`、`linked`（它所导入模块的 job）；从中驱逐的模块（用 `Map.prototype.delete`，cordis 和 DeepSeek Harness 的 HMR 就是这样做的）会在下一个到达它的 `import()` 中从文件重新求值，留在缓存里的导入方仍保留它的旧实例，与 node 相同。import 加载的 CommonJS 和 JSON 模块、以及循环中的模块不在其中 |
| `AsyncLocalStorage` | 像 node 24 一样跟随 `await`、`then()`、定时器、`nextTick`、`queueMicrotask` 以及 fs、net、dns 和子进程的回调（`--async-context-frame`，node 24 的默认值），但主脚本（按其真实路径）属于 npm、npx、yarn、pnpm、corepack 或 TypeScript 的 `tsc` / `tsserver` 的进程除外（`packages/host-exec/src/acf-frame.js` 中的 `ACF_SKIP`：它们不需要跨 `await` 的存储，而且代价最大；它们的子进程自行决定；`WEBPOD_ACF=1` 在那里也开启它）；为此，源码在加载时会被重写（`packages/host-exec/README.md` 的“AsyncLocalStorage”），因此 async 函数的 `toString()` 会显示重写后的结果（`__wp_acf`：它的源码在别处运行时，如客户机进程或页面中，会抛出 ReferenceError），位于含 `await` 的行上的栈帧与 node 中的列号不同（行号相同），而字符串 `eval` 得到的、并非字面量的 async 函数会在其 await 之后丢失存储；`WEBPOD_ACF=0` 关闭它（使用 node 基于 async_hooks 的 AsyncLocalStorage，在这里它不跟随 `await`） |
| 日期 | 由引擎决定：在 WebKit 和 Firefox 上，`Date.parse` 和 `new Date(string)` 能读取 V8 能读取的字符串，并像 V8 一样拒绝（NaN）带 UTC 标识的 ISO 日期（`2019-05-28Z`、`2019-05-28 GMT`：docusaurus 的博客文章日期）、小写的 `t` 和 `z`、首尾有空白的字符串（这时 ISO 日期取本地午夜，ISO 日期时间为 NaN，与 V8 的旧版解析器相同），以及带年份的月份（`May 2019`）；V8 的其他宽松格式由引擎决定（JavaScriptCore：`2019-02-30` 为 NaN，V8 为 3 月 2 日） |
| `Intl` | 引擎的 ICU（或引擎自己的实现）：`Intl.Segmenter`、`Collator`、`DateTimeFormat` 等服务遵循浏览器的数据，而不是 node 的 ICU：Chromium 对某些文本的分段与 node 不同（docusaurus 的阅读时间在那里是 0.6 分钟，在 node 中是 0.56，并且它有三个分块相差一个字节），在这种情况下 WebKit 和 Firefox 与 node 相同 |
| 时序 | tick 队列和微任务在每个回调之后运行，也在一轮中的两个定时器或两个 immediate 之间运行，与 node 的 `runNextTicks` 相同：本轮的其余部分在一个独立的任务中继续，即一条 MessageChannel 消息（setTimeout 会被钳制到 4 毫秒），带有本轮的时间（每个回调约 5 微秒：同时到期的 10,000 个定时器需要 40 到 60 毫秒，node 为 6 到 8 毫秒），因此在此期间到来的宿主回调（fs 或套接字的完成）可能在本轮之中运行，而 node 会在本轮之后运行它。在这样一轮之外由微任务排入的 `process.nextTick` 在该微任务结束后立即运行，而在 node 中要等所有微任务都结束 |
| 调用栈 | 所有引擎上都是 V8 的 API：`Error.prepareStackTrace` 得到 CallSite（匿名函数的 `getFunctionName()` 为 null，与 V8 相同）、`Error.captureStackTrace(obj, fn)`、`Error.stackTraceLimit`（10）、`util.getCallSites()`；在 JavaScriptCore（Safari）和 SpiderMonkey（Firefox）上，CallSite 来自引擎的调用栈，因此不知道接收者（`getTypeName()` 为 null，方法打印为 `fn (file:line:col)`）；在 JavaScriptCore 上，`node_modules` 下的代码和 node 的 lib 的栈帧没有文件和行号（但 `bindings` 包及引用它的模块除外，它们通过自己的文件查找原生插件），引擎自己抛出的错误（`null.x`）保留 JSC 的 `Error.stack`（未捕获时按 V8 的格式打印） |
| 原生插件 | rollup 和 lightningcss 使用它们的 wasm 包，esbuild 的二进制文件使用 esbuild-wasm，@swc/core 使用同版本的 @swc/wasm（它的 `.swcrc` 和 `configFile` 按 @swc/core 的绑定的方式读取；`bundle`、`experimental_analyze`、wasm 插件、`jsc.baseUrl` 和 `jsc.paths` 会回退；minify 的 `mangleNameCache` 在两次调用之间不保留），@swc/html 使用同版本的 @swc/html-wasm（输出相同；诊断的 `span` 为 `{}`），@parcel/watcher（其预编译的平台包，或从源码构建的 `build/Release/watcher.node`，VS Code 自带的就是这种）基于挂载点的变更事件，与其 inotify 后端的报告方式相同（被重命名覆盖另一个文件的文件，如 `sed -i` 所做的，报告为其名称的创建；`writeSnapshot` 的快照使用它自己的格式：客户机原生 watcher 写的快照不会被读取），better-sqlite3（node-gyp，11.x 到 13.x）使用基于宿主模式 SQLite 的绑定，即 node:sqlite 所用的 wasm 构建（`@webpodjs/sqlite-wasm`，带有 better-sqlite3 的 FTS3、FTS4、GEOPOLY、STAT4、SOUNDEX 以及 `UPDATE` / `DELETE ... LIMIT`），在 drizzle-orm 和 prisma 的 `@prisma/adapter-better-sqlite3` 之下也是如此（用户函数、聚合函数、窗口函数、虚拟表、`backup`、`serialize`；`loadExtension` 和 13.x 从文件描述符打开的数据库会回退；WAL 和锁：见“已知不足”），sqlite3（node-sqlite3 5.x 和 6.x）使用基于同一 SQLite 的绑定（它的队列、事件和错误；语句在一个独立的任务中运行，而不是在线程池上，因此 `interrupt()` 没有正在执行的东西可以停止；`Backup` 和 `loadExtension` 会回退；它的安装脚本，即 prebuild-install 或 node-pre-gyp 从 GitHub 下载，否则用 node-gyp 构建，作为一个宿主 node 脚本运行，在包的加载器查找插件的位置写入一个占位文件，宿主进程把它作为绑定加载，而常规 node 不能：`npm rebuild sqlite3` 会在客户机中构建插件，npm 环境中的 `WEBPOD_COMPAT=0` 会运行原脚本），@vscode/sqlite3（VS Code 的 sqlite3 5.1 分支，从源码构建：`build/Release/vscode-sqlite3.node`）使用同一个绑定，并带有该分支的扩展结果码（错误的 `errno` 和 `code`：`SQLITE_CONSTRAINT_UNIQUE` 等），@electron-internal/extract-zip（electron 43 及更高版本用它解压下载内容：electron-vite 的 `postinstall` 中的 `install-electron`）使用基于进程的 fs 和 zlib 的绑定，与原生版本一样解压（权限模式、MS-DOS 时间、符号链接、它的拒绝和错误；不支持 zip64），node-pty（0.10 到 1.x 及其 prebuilt-multiarch 分支：`build/Release/pty.node`，VS Code 以这种方式附带它、其扩展也这样加载它；或者发布版的 `prebuilds/<platform>-<arch>/pty.node`）使用基于客户机终端的绑定：`spawn` 在客户机中、在 agent 的 pty 上启动程序（即 `pod.spawn` 的 `pty`），由 node-pty 自己的 lib 像原生一样驱动它（`onData`、`write`、`resize`、`kill`、`pause` 和 `resume`、`handleFlowControl`、读完输出后的 `onExit`）；流暂停时它的输出会等待，就像读取端停下的终端一样，其程序的写入也随之等待；`process` 是它启动的程序（不知道其前台进程）；不支持 `open()`（没有进程的终端）；在纯宿主 Pod 中它的程序是页面终端上的宿主进程（见上文“终端”），@deepseek-ai/node-addon-system 的 flock（DeepSeek Harness 的会话日志用它：其平台包的 `bin/glibc/system.node` 或 `bin/musl/system.node`）使用基于宿主进程锁的绑定（`tryLock`，由打开的文件持有的排他、非阻塞 flock：见下文“锁”），lmdb 2.5.x、2.8.x 以及 3.0 到 3.5（gatsby 5 的数据存储、@parcel/cache 2.12 的、Angular 的持久构建缓存；它们的预构建，以及按字节识别出的预构建副本：gatsby 引擎的 `assets/node.abi83.glibc.node`）使用基于宿主模式自有存储的绑定，即 `data.mdb` 旁边的 `data.webpod.mdb`（见“已知不足”；其他 lmdb 版本，如 2.6、2.7 或 2.9，会回退），sharp 0.32（node-gyp，gatsby-plugin-sharp 使用的）使用 `@img/sharp-wasm32` 0.33.5 的绑定并采用 0.32 的选项，与 `@emnapi/runtime` 1.2.0 一起获取到缓存中（它的图像是 libvips 8.15 的：见“已知不足”），node-addon-require-builtin 和 node-addon-internal-loader（DeepSeek Harness 的加载器和 HMR 通过前者读取 node 的模块加载器；它们的预构建、其加载器在缓存中做的拷贝、源码构建）使用宿主模式自己 lib 的 node 内部 require（node-addon-internal-loader 只允许那两个加载器模块），错误与原插件相同，parcel 2 的 `@parcel/fs-search` 和 `@parcel/hash` 基于宿主模式的 JS 实现，`@parcel/source-map` 使用其包自己的 wasm 构建（gatsby 用 parcel 2.8 编译它的配置），bcrypt（5.x、6.x）使用基于 bcryptjs 的绑定，argon2（0.40 及以上）使用基于 @node-rs/argon2 的 wasm32-wasi 构建的绑定，两者都按下文方式获取，所获取的每个包都锁定到某个版本及其 sha512（`packages/host-exec/src/substitutes.js` 中的 `PASSWORD_HASH`）：它们的哈希、校验和错误，与原生代码读取参数的方式一致（salt 或哈希是 C 字符串，密码中落单的代理项变为 U+FFFD，轮数为 4 到 30，`$2a$` 的密钥长度在 255 字节处回绕）；bcrypt 的异步哈希在 Web Worker 上运行，数量为 `UV_THREADPOOL_SIZE`（4），与原生版本在 libuv 线程池上运行相同，同步哈希在进程的线程上运行；以下情况会回退：不是 UTF-8 的 bcrypt 密码 Buffer、长度为 255 字节或更多且回绕后的长度截断了一个字符的 `$2a$` 或 `$2$` 密码、含有 bcrypt base64 之外字符的 salt（原生实现对它的哈希会读取未初始化的内存）、argon2 的 `associatedData` 以及 0x10 和 0x13 之外的版本（在程序第一次产生副作用之前，无论什么捕获了该错误，它都会在客户机中重新运行；之后该调用抛出 `ERR_WEBPOD_HOST_UNSUPPORTED`），任何 napi-rs 平台包（`<name>-linux-x64-gnu` 等）使用同版本的 `<name>-wasm32-wasi`（oxlint 和 oxfmt 的绑定 `@oxlint/binding-*` 和 `@oxfmt/binding-*`，oxc 没有发布这样的包，因此使用我们的：`@webpodjs/oxlint-binding-wasm32-wasi` 和 `@webpodjs/oxfmt-binding-wasm32-wasi`，从 oxc 的标签加上针对 WASI 的补丁构建，见 webpod-tools 的 `scripts/oxc-wasip1`；不支持 JS 插件，不跟随符号链接）：npm 安装了它时从 node_modules 中取，否则从 npm 注册表获取它及其依赖到 `/workspace/.webpod/cache/npm-wasm` 中；nx 的平台包（`@nx/nx-<platform>`，它没有这样的包）使用 nx 自己包中的 wasm32-wasi 构建，即 nx 的加载器会回退到的那个构建，并带有两处修复（nx 24 的加载器注册的是较旧构建的类，而该构建的 `std::process::id` 在 WASI 上会 panic：`packages/host-exec/src/impl-napi.js` 中的 `NX_WASI`；两者都适用于 nx 23.3 到 24.1，这些版本的包中有加载器的 `__napi_rs_initialize_modules` 和调试构建的 name 段；任一修复找不到要修复的内容时，nx 在宿主上以 1 退出，并输出“Missing Platform Dependency”或该构建在 `new WorkspaceContext()` 中的 panic（“unsupported”），而不会去客户机中运行：nx 在加载插件之前会把它复制到自己的原生文件缓存中，这次写入之后进程就无法在客户机中重新运行了；`WEBPOD_NODE=guest` 让它在客户机中运行）；这时 nx 以其 WebAssembly 模式运行：没有守护进程（除非设置了 `NX_DAEMON=false`，否则它会在 stderr 上说明这一点），没有伪终端或 TUI，使用文件缓存而不是 SQLite 数据库，运行后没有性能摘要（该构建没有 `formatDuration`；在客户机中，nx 的原生绑定把数据库保存在 `.nx/workspace-data` 中，其 WAL 需要共享内存映射，而 9P 挂载会拒绝，报 `SQLITE_IOERR_SHMMAP`：在那里请设置 `NX_WORKSPACE_DATA_DIRECTORY=/dev/shm/nx-data`）；其他插件（node-gyp 构建、没有 wasm 构建的 napi-rs 包）会回退。napi-rs 替代品在进程的当前目录中启动：在 WASI preview 1 下，它的 wasi-libc 自己维护一个当前目录（`std::env::current_dir()` 返回的、相对路径据以变为绝对路径的那个），初始为 `/`；插件的 `_initialize` 运行后它被设为进程的当前目录（`src/wasi-cwd.js`，依据编译模块时找到的、其 getcwd 读取的地址；找不到该地址的模块保持 `/`）。napi-rs 替代品的 wasm 线程是 Web Worker，但以下情况使用 `worker_threads` 线程：`@tailwindcss/oxide` 和 nx，它们的同步调用会等待读取文件的线程；oxlint 和 oxfmt，它们的线程遍历项目并写出输出（并且是一个接一个启动的：它们随插件一起加载，`NAPI_THREADS_AHEAD`）；以及 `@rspack/binding`，它的线程列出目录（它的 WASI 的 readdir 每次调用都会对每个条目重新 stat：Web Worker 要经由主线程发出 N²/4 次文件系统调用）（`WEBPOD_NAPI_THREADS=web` 或 `node`：对所有插件使用其中一种）；在 WebKit 中，napi-rs 插件的共享内存最大值为 2 GiB，而不是其加载器的 4 GiB（初始大小更大时取初始大小），这样可以同时运行更多带这类插件的进程（见“已知不足”）；`WEBPOD_NAPI_MEMORY_MAX=<MiB>` 在所有引擎上设置这个最大值，`0` 保留加载器的值；rspack 的绑定（`@rspack/binding-wasm32-wasi`，它自己找不到 browserslist 配置）会得到项目的配置，按 browserslist 查找它的方式（从上下文目录向上查找 `BROWSERSLIST`、`BROWSERSLIST_CONFIG`、`browserslist`、`.browserslistrc` 或 package.json 的 `browserslist`，以及其 `BROWSERSLIST_ENV` / `NODE_ENV` 小节）；Web Worker 线程的 WASI（@tybys/wasm-util 的）为其 `fd_readdir` 调用只列出一次目录，并且只对每个条目 stat 一次，其文件系统调用经由进程的线程进行；sass-embedded 以 sass 加载（见“包重定向”） |
| 原生可执行文件 | esbuild 和 TypeScript 7 的可执行文件以同版本的 wasm 构建运行，首次使用时获取到那里：TypeScript 自己的 `@typescript/typescript-wasip1-wasm`（7.1 起），否则使用我们的 `@webpodjs/typescript-wasip1`（7.0 的各个版本：从它们的标签原样构建，见 webpod-tools 的 `scripts/typescript-wasip1`），否则在客户机中运行；它的 `--watch`、`--lsp` 和 `--api` 在客户机中运行（Go 的 wasip1 没有文件监视器，并且只有一个线程）。pnpm 12（由其 npm 包包装的原生可执行文件）在宿主上以同版本的 wasm 构建 `@pnpm/wasm` 运行，首次使用时获取到那里：一次安装中它的 40 到 60 个 `worker_threads` 线程是轻量线程（见上文“线程”），它会保留所有 libc 的平台包（它分辨不出自己的，并且不接受 `--libc`），它拿不到指向 pod CA 的 `NODE_EXTRA_CA_CERTS`（它拒绝自定义 TLS 信任根；它的请求是宿主模式的请求，即浏览器的 TLS），它启动的进程（它的脚本、`pnpm exec`）也拿不到，这些进程到互联网的 TLS 同样是浏览器的：只有宿主进程连接的 pod 自己的 TLS 服务器会受影响；这时 pnpm 的安装脚本在宿主上什么也不做，因此它的可执行文件仍是运行其 node 入口的占位文件；corepack 的 pnpm 12（它的 `bin/pnpm.mjs`，corepack 把它作为自己的主模块运行）也是如此，该入口在没有原生可执行文件时下载的那个原生可执行文件也是如此。`WEBPOD_HOST_PNPM_WASM=0`（或 `WEBPOD_LIGHT_THREADS=0`，没有轻量线程时它的线程放不进 `hostExec.maxThreads`）让 pnpm 12 的原生可执行文件在客户机中运行，即 0.3.0 的默认行为：在那里 `pnpm --version` 约需 15 秒，在宿主上为 1 秒。`@vscode/ripgrep` 的 `rg`（VS Code 的搜索、智能体的 grep 工具）以 `@webpodjs/tool-ripgrep` 的 rg 运行，即 wasm32-wasip1 的 ripgrep（固定版本，与 `@vscode/ripgrep` 的版本无关：它的 `--version` 是 ripgrep 的），首次使用时获取到那里，在轻量 WASI 运行器上运行；1.17 及以前，它的 postinstall 会从 GitHub 的 release 下载 ripgrep（没有 CORS），在宿主上改为在它的 `bin/rg` 写一个占位文件：一个 shell 脚本，对宿主进程是该替身，在客户机中运行 `PATH` 上的 `rg`（`WEBPOD_COMPAT=0` 或 `WEBPOD_NODE=guest`：postinstall 照常运行） |
| WASI | `node:wasi`（preview1 以及 `wasi_unstable`）基于进程的文件和 `/dev`：它的 stdin 就是进程的 stdin（读取会等待数据或结束，与管道相同；`poll_oneoff` 会等待它），stdout 和 stderr 也是如此，或者是为它们指定的文件（`stdout: fs.openSync(...)`，在其位置读写），fd 0 到 2 的类型与 node 的 uvwasi 给出的相同（终端是不可 seek 的字符设备，即 wasi-libc 的 `isatty`；管道是套接字，文件是文件；打开的 `/dev/tty` 是终端，`/dev/null` 是可 seek 的字符设备，没有 stdin（spawn 的 `"ignore"`）时也是如此：这时 ripgrep 搜索 cwd，而不是它的 stdin）；预打开目录由程序指定。preview1 没有当前目录（wasi-libc 从 `/` 开始）：运行器只预打开 `/`，并把 cwd 作为 `$PWD` 传入，链接了一个 `chdir` 到它的构造函数的构建会从那里开始（webpod-tools 的 `scripts/tools/common/crt-cwd.c`）；如果同时预打开了 `.`，wasi-libc 会把 `.` 之下的绝对路径交给它。套接字和 `proc_raise` 为 ENOSYS。它的环境中有 `WEBPOD_LOCK_OWNER`，即 `<pid>.<tid>.<session>`：宿主进程为锁的持有者命名的方式（`host-lock.js`）所表示的该进程（及其线程），无论环境中原来是什么，就像 `getpid()` 返回进程自己的 pid 一样；以这种形式创建锁文件的程序（指向 `<pid>.<tid>.<session>.<time>.<random>` 的符号链接，如 @webpodjs/tool-sqlite 的 `sqlite3` 创建它的 `<db>.lock` 那样）像宿主进程一样持有它们，宿主进程在它运行期间不会接管这些锁；工具的 node 程序可以从 `globalThis[Symbol.for("webpod.host")].lockOwner()` 得到同样的值。作为 wasm 程序的宿主进程子进程在轻量 WASI 运行器上运行（`dist/wasi-worker.js`）：一个不带 node lib 的独立 Worker，具有相同的文件、`/dev`、stdin 管道、stdout 和 stderr，fd 0 到 2 的类型与 node:wasi 相同（管道是套接字，终端是字符设备，没有 stdin 时为 `/dev/null` 的类型），预打开 `/` 并把 cwd 作为 `$PWD`（父进程传入的 `PWD` 会被替换），`WEBPOD_LOCK_OWNER` 是它自己的（`<pid>.<thread id>.<session>`，host-lock.js 为该进程起的名字，tool 包的 sqlite3 这类 WASI 程序的点文件锁会使用它；继承来的会被替换），约占 4 MB，而宿主 node 进程约占 48 MB（见“性能”）。哪些子进程会这样运行：wasm 模块形式的可执行文件（argv 与 exec 时相同），以及 node 会在宿主上运行的工具启动器（wpm 的，见“工具（wpm）”），条件是按 wpm 运行器的方式制定的运行计划（`resolveTool`：项目在 `.webpod/tools.json` 中的锁定、清单中的命令）是一个 `abi: "wasip1"` 且除 `stdin` 外别无所需的命令：使用它的 `wasm`、`argv0`、`args`、`env`（`${pkg}`、`${cwd}`、`${home}`）、`cwd` 以及 `memoryMB`，后者像运行器那样在程序启动前预留（超过 `memoryWaitMs` 时以 75 退出，并说明原因）。否则（版本未安装、清单要求送往客户机的参数、其他需求、node abi、没有指明包的启动器），启动器作为它本来的 node 脚本运行，由其运行器按计划行事。子进程环境中的 `WEBPOD_WASI=0`：由 node 运行它，与以前相同。它的退出码就是程序的退出码；kill 会结束它的 Worker（没有处理函数：执行信号的默认动作），trap 表现为 `SIGABRT`（stderr 上输出 `<argv0>: wasm trap:...`），向没有读取者的管道写入表现为 `SIGPIPE`。WebKit 不会结束被终止 Worker 中不发出任何调用的 wasm 循环（Safari、iOS），因此在 WebKit 上会轮询其模块中的循环（`src/wasm-stop.js`：每个页面在编译时重写一次，热循环会慢 2% 到 10%），使被杀死的计算型程序也能停止（其环境中的 `WEBPOD_WASM_STOP=0`：不重写，它会一直运行到页面关闭；`=1`：在所有浏览器上重写）。WASIX 程序（导入 `wasix_32v1` 的程序，如 libwebpod-wasix 的构建）也在那里运行，其 wasm 运行在进程的一个线程上：第二个这样的 Worker，由控制器作为进程的线程启动，并随进程结束（wasix-lite 的第一步，`docs/design/wasix-lite.md`）：在打开的文件描述上支持 `dup`、`dup2` 和 `FD_CLOEXEC`（fd 0 到 2 可以被替换），64 KB 的单向管道（套接字类型、`O_NONBLOCK`、带 `SIGPIPE` 的 `EPIPE`），`poll` 可以等待它们，`getcwd` 和 `chdir`，它自己和父进程的 pid，以及采用 Linux 编号的信号：一旦程序设置了信号回调，它的持有者就会把除 `SIGKILL` 和 `SIGSTOP` 之外的每个信号发给它（没有回调时 kill 会结束它，如上所述），定时器的 `SIGALRM` 也是如此；回调在信号到来时所在的调用之后得到它，或者在信号到来时所在的等待中得到它（读取管道或 stdin、sleep、`poll`），这时该等待以 `EINTR` 失败，或按回调的设置继续（`SA_RESTART`）；不发出调用的计算会在下一次调用时看到信号。它的子进程（`proc_spawn3`、`proc_spawn2`：libwebpod-wasix 的 `posix_spawn`、`system`、`popen`；wasix-lite 的第二步）像宿主进程的子进程一样启动（node、wasi、客户机的，由路由决定），使用它给出的 cwd 和环境，fd 0 到 2 是其 fd 表在执行文件操作之后的结果（它自己的某个 fd、管道的一端、按路径在原偏移处重新打开的文件、什么都没有；node 子进程保留 fd 3 及以上的管道端），不读取子进程管道的父进程会像在 Linux 上一样阻滞它们，信号处置方式也按它给出的设置（被忽略的信号保持被忽略）；`proc_join`（`waitpid`：阻塞、`WNOHANG`、任意子进程、退出码和信号；等待期间到来一个由其回调接收的信号时为 `EINTR`）、`proc_signal`（`kill`：它的子进程，其他任何进程则像 node 进程一样经由控制器）、子进程结束时的 SIGCHLD。它的套接字（wasix-lite 的第三步；libwebpod-wasix 的 `socket`、`connect`、`listen`、`getaddrinfo` 等）与宿主 node 进程的相同：TCP 经过 net Worker（pod 的路由、出口模式、CORS 代理、中继和拒绝规则；非阻塞 `connect` 返回 `EINPROGRESS`，然后用 `poll` 和 `SO_ERROR`），监听由代理程序在客户机中占用（预览、`pod.fetch` 和客户机都能访问它），UDP 在 pod 的回环上，Unix 套接字在宿主进程之间（代理程序支持 `host-unix` 时也可与客户机的程序相连），名称通过 net Worker 的查询解析（A 记录：客户机的假 IP）；`poll` 和 `select` 可以等待它们，阻塞调用像读取管道一样接收信号（`EINTR` 或 `SA_RESTART`），`MSG_PEEK`、`MSG_WAITALL`、`SO_RCVTIMEO` 和 `SO_SNDTIMEO` 有效，`SO_REUSEADDR`、`TCP_NODELAY`、`SO_KEEPALIVE` 和缓冲区大小可以设置并读回；连接到它自己的监听器时，两端都使用 Linux 的端口，一端关闭后，另一端在发送时会被重置。它的 TLS（curl 的 OpenSSL）信任客户机所信任的：pod 的 CA 文件、系统证书包和代理程序的哈希目录都位于只读树中与客户机相同的路径（在代理程序安装 CA 后从客户机读取一次），CA 相关的变量（`SSL_CERT_FILE`、`SSL_CERT_DIR`、`CURL_CA_BUNDLE` 等）与客户机相同，也会传给 `pod.spawn` 的宿主进程。已连接的流套接字（TCP、unix）可以作为子进程的 stdin、stdout 或 stderr（对它做 `posix_spawn_file_actions_adddup2`：inetd 式服务器的子进程直接读写这条连接）；监听套接字或数据报套接字在那里什么也不给子进程。它的 `epoll` 和 `eventfd`（wasix-lite 的第五步：libwebpod-wasix 的 `epoll_create1`、`epoll_ctl`、`epoll_wait`、`epoll_pwait`、`eventfd`）像 `poll` 一样等待管道、套接字、stdin、eventfd 和其他 epoll，水平触发（`EPOLLET` 按水平触发处理，`EPOLLONESHOT` 与 Linux 相同），等待中来了信号则为 `EINTR`；有线程时，一个线程对 eventfd 的写入会唤醒另一个线程的 `epoll_wait`。它的线程（wasix-lite 的第四步：针对 wasm32-wasip1-threads 的构建，libwebpod-wasix 的线程构建，wasi-threads 的 `thread-spawn`；以及 WASIX 的 `thread_spawn_v2`、`futex_*`、`thread_join`、`thread_signal`）各是一个运行在进程共享内存上的线程 Worker，同时最多 64 个（pthread 的线程、互斥锁、条件变量、线程局部存储，`errno` 属于各线程；`pthread_create` 在线程开始运行后返回，需要几十毫秒）；它们的 fd、cwd、子进程、套接字和定时器都属于进程，线程对它们的每次调用都要到进程一侧往返一次（阻塞调用在那里等待而不阻塞进程：由线程的处理函数接收的信号会中断它，`EINTR` 或 `SA_RESTART`）。进程的信号（其持有者的 kill、其他进程的 kill、`SIGALRM`、`SIGCHLD`）在主线程上运行，线程自己的信号（其写入引起的 `SIGPIPE`）在该线程上运行；任何线程上的 `exit`、trap 或信号的默认动作都会结束进程，与 `main` 返回相同；`pthread_exit`（返回值交给 join 它的线程，执行清理处理函数和键的析构函数；主线程调用时进程继续运行，直到最后一个线程结束再以 0 退出）和 `pthread_kill`（发给那个线程，受它自己的信号掩码约束）由 libwebpod-wasix 提供。在 WebKit 上，它们的 `memory.atomic.wait32` 和 `wait64` 按片段等待（`src/wasm-gc.js`，与 napi-rs 替代品相同）。另一个进程对设置了该信号处理函数的宿主子进程的 kill 会到达该处理函数。`fork` 和 `exec` 会 trap。文件的权限位（WASI 没有）放在 `__wasi_filestat_t` 的填充字节中（`fd_filestat_get`、`path_filestat_get`），这是我们的运行器的扩展：在偏移 20 处有一个 u32，值为 `0x80000000 | (st_mode & 07777)`，不知道时为 0，填充的其他字节为 0（libwebpod-wasix 的 `access`、`faccessat` 和 `stat` 在其最高位置位时读取它：git 会跳过不可执行的钩子；在其他运行器上没有这些位，与 WASI 相同）。`abi: "wasix-lite"` 的工具包在那里运行（见“工具”：它的 `needs` 最多可以包括 `stdin`、`spawn`、`net` 和 `threads`）；`webpod.host.caps` 中有 `wasixLite`、`spawn`、`net` 和 `threads`。只用 wasi-threads 的程序（导入 `env.memory` 和 `wasi.thread-spawn`、不导入 WASIX 的 wasm32-wasip1-threads 构建：Rust 程序的 `std::thread`、wasi-sdk 的 pthreads）也在那里运行，它的线程同样是线程 Worker。导入其他函数（WASIX 的其余部分）的模块改为在客户机中运行，就像回退的 node 进程一样。由客户机（shim）和 `pod.spawn` 启动的进程是 node：那里的启动器由 node 运行 |
| 同步调用 | 处于 `execSync` / `spawnSync` 中的进程在此期间不处理任何连接（与 node 相同） |
| 持久化 | `fs.fsync` 和 `fs.fdatasync` 会立即让文件持久化，对目录则让其中的新条目持久化，与客户机中相同；WASI 程序的 `fd_sync` 和 `fd_datasync` 也是如此，对目录同样有效（0.6.0 之前对目录不起作用）。node 没有 `sync(2)` 和 `syncfs(2)`：`globalThis[Symbol.for("webpod.host")].sync()` 让所有挂载的存储持久化，`.syncfs(path)` 让 `path` 所在的那个持久化，与客户机的 `sync` 和 `syncfs` 相同（docs/design/workspace-fs.md）。二者都会阻塞，并像 fs 的调用一样抛出错误（源的存储已满时为 `ENOSPC`）。 |
| 覆盖率 | V8 的精确覆盖率，用于 `node:inspector` 的 `Session`（`Profiler.enable`、`startPreciseCoverage`、`takePreciseCoverage`、`stopPreciseCoverage`、`disable`；`Debugger.enable` / `disable`：`@vitest/coverage-v8`、jest 的 v8 提供程序），以及通过 `NODE_V8_COVERAGE` 从一开始就收集（c8：退出时写出 `coverage-<pid>-<ms>-<threadId>.json`，每个线程和子进程一个，并附带 source map 缓存；`--enable-source-maps` 也会映射调用栈）。在它开启期间，从 `node_modules` 之外的 `file:` URL 编译的代码（CommonJS、ES 模块、ES 模块的 `require()`、`vm.Script`、`vm.compileFunction`、vm 上下文）会被插桩，以统计 V8 所统计的内容，使用 V8 的范围和 V8 的函数名；其调用栈位置和 `Function.prototype.toString` 都对应原文件，经过之后的重写（`import()`、`AsyncLocalStorage` 的、直接 `eval` 的）也是如此。插桩后的代码运行得更慢（在 unjs 的测试上运行 vitest：带覆盖率 13.4 秒，不带 10.9 秒，Chromium）。其他任何 inspector 方法都会让进程回退；不支持 `Session.connectToMainThread`（线程有它自己的会话） |

### 信号字

宿主 node 进程的信号处理函数在其事件循环中运行，与 node 相同，因此在同步读取 stdin 时等待的程序（Pyodide 的 `input()` 和 REPL 用 `fs.readSync(0)` 读取）或正在计算的程序（一个 Python 循环）在返回之前看不到 Ctrl-C。`globalThis[Symbol.for("webpod.host")].useSignals()` 给它所在进程的**信号字**，每次调用返回的都是同一个基于 `SharedArrayBuffer` 的 `Int32Array(2)`：

- `[0]`：最后一个投递给进程自己处理函数的信号，按其编号（SIGINT 为 2）。投递者在信号发出之前写入它（客户机 shim 中处理 Ctrl-C 和客户机 `kill` 的桥接、处理 `child.kill()` 的父进程、处理其他进程 `process.kill` 的控制器、处理自身信号的进程），程序取走它之后将其清零：Pyodide 的中断缓冲区（`pyodide.setInterruptBuffer(word)`：Python 在下一次检查时抛出 KeyboardInterrupt，在计算中也是如此，并把它重置为 0）。
- `[1]`：这类投递发生了多少次（会回绕），每次都会对它执行一次 `Atomics.notify`。
- 从第一次调用起，每次这样的投递都会让正在等待的 stdin 读取（`fs.readSync(0,...)`、`/dev/tty` 的读取）以 `code` 为 `"EINTR"` 的错误结束（`errno` -4，`syscall` `"read"`，`signal` 为信号名）：信号到来时正在等待的读取（50 毫秒内），否则是下一个会等待的读取（程序还没有机会取走它）；在一次读取之前到来的多个信号只产生一个 `EINTR`，能读到数据的读取会返回数据。处理函数随后在事件循环中运行（与 node 相同，如果那时事件循环已没有其他事情要做则不运行）。程序在此期间已经取走的信号（Python 在计算中）仍会结束下一次这样的读取：程序在一个没有留下任何需要处理之事的 `EINTR` 之后会再次读取，与 CPython 相同（PEP 475）。
- 进程没有处理函数的信号照旧执行其默认动作，不会被写入；窗口大小变化（SIGWINCH）也不会。不调用它时一切照旧：正在等待的读取会继续，与 node 相同。

进程的持有者和控制器会随它有处理函数的信号一起得到这个信号字（它的 `signals` 消息，`packages/sdk/src/host-exec/protocol.ts`）。WASI 程序遵循 POSIX：当 wasix-lite 程序的信号回调接收一个信号时，它正在等待的读取以 `EINTR` 结束（见上文 WASI 一行）。

### landlock-run

`@deepseek-ai/node-addon-system` 的启动器（`landlock-run [--ro <path>]... [--rw <path>]... -- <command>...`，一个用 Landlock 限制命令文件系统访问的静态 Linux 可执行文件；DeepSeek Harness 在它下面运行沙箱命令）由宿主进程启动时，不成为一个单独的进程（`packages/host-exec/src/landlock.js`）：

- `landlock-run --probe` 立即回答 `landlock: partially enforced (older ABI)`，退出码 0：这是客户机内核所具备的（Landlock ABI 3，Linux 6.6）。用法错误、或授权的路径不存在时，与启动器一样以 125 退出，并在 stderr 输出一行 `landlock-run: `。
- 它的命令在没有它时会运行的地方运行，多一层规则。受其约束的宿主进程（node、wasm 程序、宿主上的 `sh -c`）及其子进程、线程，对每次文件系统访问按每一层检查，与 Landlock 一致：路径的权限是该路径及其上级目录上规则的权限（`--ro`：读、列目录、执行；`--rw`：全部；对文件的授权只有文件的权限，如 `--rw /dev/null`），路径按访问时的解析结果计算（跟随符号链接）；创建或删除条目是其所在目录的权限；拒绝即 `EACCES`。已打开的文件（stdio、继承的 fd）保留其访问权，`stat`、`chmod`、`chown`、`utimes` 不受限制，与 Landlock 相同。每次运行在 stderr 输出启动器的 `landlock-run: partial enforcement (older Landlock ABI)`。
- 尚未下载、或需要重新下载的工具包（wpm 的启动器：工具文档“首次使用时下载”）以 pod 自身的身份下载，不受这些层约束：工具代替的是镜像里的程序，而沙箱对这些程序只读（纯宿主 pod 中默认工具的 `ls`，在 DeepSeek Harness 的 `workspace-write` 下曾以 `EACCES: permission denied, mkdir '/root/.webpod/pkgs'` 失败）。进程所在的 Worker 只是提出请求（只给出包名）：由 controller 以它自己的进程执行下载，使用 pod 的 wpm（`/usr/local/lib/node_modules/@webpodjs/wpm`）、pod 的工具目录（`pod.tools.register` 登记的位置：`$WPM_HOME`，否则为 `$HOME/.webpod`，取自启动该进程树的应用 `pod.spawn` 的环境，没有则取 pod 的环境；其他目录下的启动器得不到任何东西），所用的层取自 controller 进程表中请求方的记录，而不管请求里其余写了什么。这只限该目录 `state.json` 中登记的包，使用 state 中的完整性校验值，并且要求这些层既不能修改该 state，也不能修改 wpm 的文件；进程本身仍然不能写 `$HOME/.webpod`。只由项目的 `.webpod/tools.json` 锁定的包仍在这些层下下载，与之前相同；wasm 替代品下载到 `/workspace/.webpod/cache`（原生插件、原生可执行文件）也是如此。由启动器在客户机中约束的命令暂未覆盖：那里的下载仍属于受约束的进程。
- 受约束宿主进程的客户机子进程在客户机中按每一层的规则运行，即客户机内核的 Landlock（`engines/qemu-wasm/README.md`，“Landlock”），由 agent 自己施加（`docs/design/agent-protocol.md`，“Landlock”）：它及其后代的 `node` 照常在宿主上运行，并受同样的层约束。没有 Landlock 的客户机（0.7.0 之前的引擎）上它会失败。在客户机中运行的命令、或较旧 agent 下的客户机子进程，在客户机中由启动器本身运行，环境带 `WEBPOD_NODE=guest`：否则 node shim 会把它的 `node` 作为不受约束的宿主进程启动。

宿主侧的检查是宿主模式自身在进程文件系统调用中的检查：它让程序守在授权之内，但对蓄意绕过它的代码并不构成边界（执行源才是：见上文“安全”）。由启动器本身（而非 agent）约束的客户机进程若清除 `WEBPOD_NODE` 再启动 `node`，得到的宿主进程不受约束（见“已知不足”）。

## 已知不足

- 由领域引擎加载的 ES 模块有两个命名空间对象：另一个模块中的 `import * as` 得到的是其导入方加载的包装模块（`webpod-esm:`，它记录模块的命名空间，供之后的 `require()` 使用）的命名空间，`import()` 和 `require()` 得到的是模块自己的。在 node 中它们是同一个（`import * as ns` 和 `await import()` 得到同一个对象）。

- 处于循环中的 ES 模块（导入图中的循环，blob: URL 无法加载：其中的模块在 require() 的链接器上运行，每个模块从替代它的桩开始）各有两个命名空间对象：循环自己的，由其模块的 `import * as` 和 `require()` 得到；以及它的桩的，由图中其他模块和 `import()` 得到。在 node 中它们是同一个。这样的模块从循环之外的模块导入一个对方并未导出的名称时，会在该模块即将运行时（而不是在整个图运行之前）得到 node 的 SyntaxError（图中排在它之前的模块已经运行）。当引擎最先到达的循环模块含有顶层 await 时，导入该循环中另一个模块的循环外模块不会等待它（node 会等待循环的根，即其 CycleRoot），与之前在整个图的同步链接器上相同。引擎在循环的第一个模块运行之后、最后一个模块运行之前求值的模块（它们也从桩运行）共享其错误：其中一个抛出时，对图尚未执行到的另一个模块的 `require()` 会抛出该错误，而 node 会对它求值（对它的 `import()` 也会求值）。
- AsyncLocalStorage：`import()` 的图中的每个模块都从导入时的上下文开始（`als.run(store, () => import(url))`）：在顶层调用 `als.enterWith(other)` 的模块，该存储只对它自己及其调用的内容有效，而对在它之后求值的图中模块无效，后者看到的是导入时的存储，而在 node 中看到的是 `other`。

- 工具（wpm）：有源的工具存储时（0.6 的 `node-fast` 起，[design/tool-store.md](design/tool-store.md)），一个包只为所有 pod 保存一份；没有该存储的镜像上的 pod 仍把自己的工具下载到它的 `$HOME` 中，存储不收的包（wpm 的 recipe、有依赖的包）也是如此。
- npm 和 yarn 1 针对其全局包的命令从一开始就在客户机中运行：npm 带全局开关的命令（`-g`、`--global`、`--location=global`；环境中的 `npm_config_global` 或 `npm_config_location`），但打印路径或设置的命令除外（`npm root -g`、`npm prefix -g`、`npm config get prefix -g`；`npm config set -g` 写入全局 npmrc，即 `/usr/local/etc/npmrc`），以及 `npm link`；yarn 1 的 `yarn global`（但 `yarn global bin` 和 `dir` 除外）、`yarn link` 和 `yarn unlink`，以及 corepack 的 yarn 的 `yarn global`；无论由客户机（shim）还是 `pod.spawn` 启动。它们的包位于客户机的 `/usr/local` 中，即 npm 的 prefix（`lib/node_modules`，其可执行文件链接在 `bin` 中；yarn 的在 `share/.config/yarn` 中），在客户机的根磁盘上（它在 pod 数据磁盘上的叠加层），页面并不共享它：宿主进程在那里看到的是镜像的内容，即其 npm、corepack 和 yarn 1 的只读副本。在宿主上，这样的安装曾在 npm 把缓存写入 `$HOME` 之后以 EROFS 失败，这时再去客户机中重新运行已经太晚（`npm i -g cowsay`：4.4 秒后以 226 退出），而 `npm ls -g` 列出的是镜像的包，而不是客户机安装的包。在客户机中它要花客户机 node 的时间（Chromium：`npm i -g cowsay`，41 个包，3 分 51 秒），它安装的可执行文件也是如此，宿主进程看不到它们的脚本（`cowsay hi` 需要 12.8 秒）。宿主进程自己发起的这类命令（npm 脚本中的 `npm i -g`）仍会得到 EROFS。替代做法：`npx <package>`（从 `$HOME` 中 npm 的缓存，在宿主上运行）、项目自己的安装（`npm i -D <package>`，然后用 `npx <bin>` 或脚本），或者工具包（见上文“工具（wpm）”）。
- 在客户机中执行 `corepack enable` 后，它会把 `/usr/local/bin` 中的 `yarn` 和 `yarnpkg` 链接到 corepack 的 shim，这时客户机的 `yarn`（终端的、其脚本的）在宿主上也是 corepack 的（shim 会跟随客户机的链接），但从 `PATH` 启动 `yarn` 或 `yarnpkg` 的宿主进程（npm 脚本中的 `yarn build`、宿主 `sh -c` 中的）仍然运行 yarn 1：它的 `/usr/local/bin` 是镜像的，即只读树。yarn 自己的子进程（`yarn run` 的脚本）通过 yarn 的 `PATH` 包装脚本启动 yarn，即同一个 yarn；`corepack yarn` 在任何地方都是 corepack 的。
- yarn 1 会把一次安装中的所有可选包都保存在缓存中，包括所有平台的（只有在链接 node_modules 时才会排除其他平台的）：一个使用 vite 8 的 SvelteKit 应用的缓存（rolldown 的 16 个绑定，每个约 32 MB）为 607 MB，一个 Nuxt 应用的为 1.3 GB，与原生环境相同；npm 和 pnpm 只获取当前平台的包。宿主进程的缓存是 `$HOME/.cache/yarn`，位于源的存储中：在 Linux WebKit 中（配额为 1 GB，Playwright 的和 GNOME Web 的），该 SvelteKit 应用的冷安装会以 ENOSPC 失败，它留下的写了一半的条目会让下一次安装也失败（`There should only be one folder in a package cache`：执行 `yarn cache clean`）；Chromium 和 Firefox 的配额是磁盘的一部分，空间足够。
- 客户机 shell 启动的、stdin 来自文件（`rg x < in.txt`）或 `/dev/null` 之外的字符设备的程序，在宿主上是通过管道得到它的，因此它的 fd 0 是一个管道（套接字），而不是该文件或设备：它读到的字节相同，但获取普通文件大小或对其 seek 的操作会表现得像对管道一样（`< /dev/null` 在那里等同于没有 stdin，与原生相同；更早的代理程序不会告知这一点，宿主会得到一个空管道）。
- 精确覆盖率（见上文）：在 `startPreciseCoverage` 之前编译的脚本不会被报告，`NODE_V8_COVERAGE` 的文件只包含程序在 `node_modules` 之外的 `file:` 脚本（node 的还会列出 `node:` 模块和 `node_modules`，而 c8、jest 和 vitest 会排除它们）。带剩余参数或重复参数、`"use strict"` 函数体或 `arguments` 的生成器，会在其第一次 `next()` 时统计调用。依赖于引擎的计数会有差异（排序比较函数的调用次数：Chromium 为 17，node 为 18）。
- `node --test`：在这里，报告器的流在一个测试文件的各个测试之间推进，而在 node 中要等它们全部运行完，因此测试或钩子自己写出的内容（`console.log`）以及测试文件的警告（ExperimentalWarning）在报告器输出行中出现的位置可能不同（tap 报告器的 `#` 行，以及使用 `--experimental-test-isolation=none` 时）；各行本身与 node 相同。
- A 和 AAAA 以外的 DNS 记录（`dns.resolveSrv`、`resolveTxt`、`resolveMx` 等，`dns.reverse`）来自 pod 的解析器，即客户机的：有中继时，经由它查询上游解析器（`network.dns`，见 docs/deploy.md；查询的名称会发给中继的运营方和上游），结果与 node 相同。A 和 AAAA 记录从不来自那里（`resolveAny` 中没有它们，`resolve4` 给出的是与 `dns.lookup` 相同的假 IP）。没有中继、设置了 `network.dns: false`，或路由拒绝了上游时，就没有这些记录：`ENODATA`（反向查询为 `ENOTFOUND`），因此 `mongodb+srv://` 连接字符串无法解析。`dns.setServers` 不会改变任何东西。当原因在 pod 一侧时（没有解析器、路由拒绝了上游、中继拒绝了它、5 秒内没有应答），`WEBPOD_NODE_TRACE=1` 会说明查询失败的原因。
- 服务器（见上文）：一个端口属于一个宿主进程，与地址无关。另一个进程在同一端口的另一个地址上的服务器（客户机地址旁边的 `127.0.0.1`、`127.0.0.1` 旁边的 `::1`、`0.0.0.0` 旁边设置了 `ipv6Only` 的 `::`）会得到 `EADDRINUSE`，而 node 两者都能监听，同一进程在 `127.0.0.1` 旁边的 `::1` 上的服务器也是如此（客户机把两者当作同一个）；一个进程在同一端口、客户机能区分的地址（`127.0.0.1` 和客户机地址）上的多个服务器，其所有连接都会到达第一个。`ipv6Only` 不会保留：这样的服务器在 `::` 上也会接受 IPv4 连接。每个连接的对端都是 pod 的回环地址，无论来自页面、客户机还是其 LAN 上的 pod：按地址检查本地客户端的做法无法区分它们。
- electron 的下载（`install-electron`，42 之前为 electron 的 `postinstall`）经过浏览器的 `fetch()`，而 GitHub 的发布 URL 重定向不带 CORS 头（它的 302 没有 `Access-Control-Allow-Origin`），因此它在客户机中和在宿主上一样会失败，除非由一个响应带有这些头的镜像站提供（`ELECTRON_MIRROR=https://cdn.npmmirror.com/binaries/electron/` 加上 `ELECTRON_CUSTOM_DIR={{ version }}`），或者由 CORS 代理或中继路由承载 github.com 和 release-assets.githubusercontent.com。
- 使用 HTTP/1.1 的注册表（或任何服务器）最多只能从浏览器的 `fetch()` 同时得到 6 个连接，宿主进程和客户机对它的请求都要经过 `fetch()`（这是浏览器对 HTTP/1.1 每个主机的限制，Chromium、Firefox 和 WebKit 都一样），而 npm 最多会打开 15 个、pnpm 16 个：一次安装从它下载的内容会在浏览器中排队。原样运行的 Verdaccio、位于不支持 HTTP/2 的服务器之后的私有注册表、任何 `http://` 注册表（浏览器只在 TLS 上使用 HTTP/2）都属于这种情况；公共 npm 注册表使用 HTTP/2，请求在其上共享一个连接。如果这类注册表的安装速度很重要，请通过 HTTPS 以 HTTP/2 提供它（在它前面加一个反向代理：nginx 的 `http2`、Caddy）。网络路径本身会给每个请求增加几毫秒（从 40 毫秒外的注册表经 HTTP/2 安装 nuxt：Chromium 37.6 秒，WebKit 47.5 秒，原生 32 到 34 秒；三者中每个响应头都需要 44 到 52 毫秒）。
- IPC 句柄：已连接的套接字可以交给另一个进程（`send(message, socket)`，见“差异”中的“IPC”），服务器则不行：node 借助 `send(message, server)` 让两个进程在同一个监听套接字上接受连接，它会抛出 `ERR_WEBPOD_HOST_UNSUPPORTED`；带 `keepOpen` 发送的套接字也是如此（它会同时属于两个进程）。cluster 的默认调度（轮询）不需要它：由主进程接受每个连接并发送出去；`cluster.schedulingPolicy = cluster.SCHED_NONE` 则会把服务器发给工作进程。
- UDP：宿主进程的 `dgram` 套接字只能在 pod 的回环上互相通信（见“差异”中的“UDP”）。发往其他任何地址的数据报会以 `ENETUNREACH` 失败（浏览器不发送 UDP；第一次会在 stderr 上说明），组播（`addMembership`）以 `ENOSYS` 失败，客户机的 UDP 套接字也无法访问，反之亦然：客户机的回环是它自己的。需要其中任何一种的程序请用 `WEBPOD_NODE=guest` 在客户机中运行（有中继时客户机的 UDP 经由它发出）。
- VS Code 的扩展宿主用 `ls -l /proc/[0-9]*/fd/[0-9]* | grep socket:` 把 `/proc/net/tcp` 中的端口映射到进程：从 0.6.0 起，这个管道是一个宿主进程，输出宿主模式 `/proc/<pid>/fd` 中的套接字链接（有无客户机都如此；环境中有 `WEBPOD_COMPAT=0` 时则是客户机的 sh，它既看不到宿主进程也看不到它们的套接字），因此扩展宿主能找到每个端口所属的进程，并像原生环境一样排除它自己服务器的端口，扫描也不再在客户机中启动 shell。0.6.0 之前需要设置 `remote.autoForwardPortsSource: "output"`（或 `remote.autoForwardPorts: false`）来停止在客户机中的扫描。其他基于 `/proc` 的管道在 shell 所在之处运行（完整 pod 中是客户机的 sh），`ps` 是客户机的（没有客户机的 pod 中没有）。
- 在不是套接字的流上的 TLS（`new tls.TLSSocket(duplex)`、`tls.connect({ socket: duplex })`）会以不受支持失败：宿主模式的 TLS 是 net Worker 的，在它的套接字上进行。这样的流本身可以正常工作（`JSStreamSocket`：http2-wrapper、got 11 及更高版本）。
- Firefox 在 Worker 之间通过 `MessagePort` 传递 `SharedArrayBuffer` 时只是有时成功：因此在那里，带有 `SharedArrayBuffer`（或端口）的 worker_threads 消息改为经由页面的主线程传递（控制器的转发），多一跳。Firefox 和 WebKit 在 `MessagePort` 被转发到另一个线程时会丢失发往它的途中消息：因此在那里，所有不在端口邮箱中的 worker_threads 消息（带有 `SharedArrayBuffer`、端口或大于 16 MiB 的消息）都走这条路，页面主线程繁忙时会变慢。这类消息会在消息到来时端口一端所在线程的 Worker 中等待：转发了端口、然后在取走这些消息之前就停止的线程（它调用了 `process.exit()`、被 `terminate()` 停止，或其进程结束）会丢失它们，端口之后的消息会等待它们。自行结束的线程（最后一个回调已完成）会先把它们传递出去；Chromium 不会让任何消息走这条路。
- 当最大值为 4 GiB 时（65,536 页，napi-rs wasm 插件的设置：每个加载它的进程中每个插件一个，由其线程共享），WebKit 在一个页面中同时只能保持约 15 个共享 WebAssembly Memory，最大值较小时可以更多：3 GiB 时 17 个，2 GiB 时 22 个，1 GiB 时 36 个，512 MiB 时 64 个，256 MiB 时 125 个（初始大小不计入；Chromium：4 GiB 时 125 个，Firefox：200 多个；Linux 上的 Playwright 浏览器）。再多一个就会以 `RangeError: Out of memory` 失败，napi-rs 的加载器会把它报告为“Cannot find native binding”。因此在 WebKit 中，napi-rs 插件的内存最大值为 2 GiB（`WEBPOD_NAPI_MEMORY_MAX`，见上文“原生插件”），初始大小更大时取初始大小：同时约可保留 22 个。在 Playwright 的 WebKit 中，同时运行 8 个带 `@tailwindcss/vite` 的 vite 8 构建（每个都有 rolldown、oxide 和 lightningcss）全部通过，而使用加载器的 4 GiB 时 8 个中有 3 个失败；同时 12 个仍会失败。1 GiB 对 rolldown 不够（它的内存初始就是 1 GiB）：构建会以 `memory allocation of 64 bytes failed` 失败。需要增长到超过最大值的插件都会这样在分配时失败。进程的 Memory 随进程及其线程一起释放：限制的是同时运行的带这类插件的进程数，而不是之前运行过多少。它们实际使用的远低于其最大值：oxlint 和 oxfmt 的绑定初始为 250 MiB，在 TypeScript 的 lib（15 MB 的 JavaScript）上增长到 298 和 367 MiB，rolldown 和 tailwind 的 oxide 初始为 1 GiB，在构建 400 个 React 模块的 vite build 中一直保持在这个水平。iOS 上的 Safari 地址空间更少：未测量。
- stdin 是来自父进程的管道的分离子进程（`detached: true`）在父进程结束时读不到 EOF：它会等待永远不会到来的输入（在原生环境中，内核会关闭父进程一端的管道，把 stdin 读到结尾的子进程，如 esbuild 的服务，就会随之退出）。请为这样的子进程的 stdin 指定 `stdio: "ignore"`，或在父进程退出之前结束 `child.stdin`。未分离的子进程会随父进程一起结束。
- 宿主进程之间的 TLS（对 pod localhost 上宿主 TLS 服务器的 `https.get`）：客户端对照其 `ca`（否则对照 `NODE_EXTRA_CA_CERTS`），按名称和日期检查服务器拿到的证书链（`cert`），但不检查其签名；宿主模式没有公共根证书（`tls.rootCertificates` 为空），因此由公共 CA 签发的服务器证书只能通过 `ca` 被信任。它的服务器使用的证书是默认证书（不会询问 `addContext` 和 `SNICallback`），`pfx` 中的证书对其客户端未知（`UNABLE_TO_VERIFY_LEAF_SIGNATURE`），它们也得不到客户端证书：双向 TLS 不可用（发送了客户端证书的客户端会被视为没有发送；要求客户端证书的服务器会拒绝所有客户端，就像 node 拒绝没有证书的客户端一样，客户端看到的是连接被重置，而不是 OpenSSL 的告警）。
- SQLite（node:sqlite、better-sqlite3）是同一个 wasm 构建，3.54.1（`sqlite_version()`，与 node 24 的相同）：`@webpodjs/sqlite-wasm`，即 SQLite 自己的 wasm 构建再加上 better-sqlite3 的功能（FTS3 和 FTS4、GEOPOLY、STAT4、SOUNDEX、`DELETE` / `UPDATE ... LIMIT`；见 webpod-tools 的 `scripts/sqlite-wasm`）。node:sqlite 也有这些功能，而 node 自己的 SQLite 有 FTS3、FTS4 和 GEOPOLY，没有其余几项；better-sqlite3 的其他编译选项属于行为，由它的连接各自设置（外键开启、`SQLITE_DQS=0`、它的缓存和页大小）。`journal_mode=WAL` 仍然是回滚日志：WAL 的索引是每个连接都要映射的共享内存（它的 `-shm` 文件），而 pod 的进程各自是独立的 Worker，没有这样的共享映射，所以数据库保持回滚日志，`PRAGMA journal_mode=WAL` 返回 `delete`。锁是指向其持有者的 `<db>.lock` 符号链接（unix-dotfile 锁，每个宿主进程都能看到），任何锁都是如此，包括读锁：当一个连接在读取（正在运行的语句、迭代器）或写入（事务）时，其他连接即使只是读取也要等待（`timeout`、`busy_timeout`），在同一进程中也是如此。进程结束时（退出、未捕获的错误、回退）会移除它的锁；持有者已不在的锁（被杀死的进程、被终止的 `worker_threads` 线程、页面重新加载之前的锁）会被下一个需要它的连接接管，并像崩溃之后一样回滚被杀死的写入者未完成的内容。作为目录的 `<db>.lock`（SQLite 自己的 unix-dotfile 锁：没有从 `WEBPOD_LOCK_OWNER` 获取持有者名称的 WASI 构建的 `sqlite3`，见上文 WASI，或客户机中的 sqlite3；0.3.0 之前的宿主模式）不指明持有者：超过 10 秒的会被视为已不在（SQLite 只在进一步加锁时才会更新它），因此持有事务超过这个时间的此类程序的锁可能会被接管。在同一进程同一线程中，对同一数据库同时使用在调用之间保持锁的 WASI 实例（reactor）和 node:sqlite：host-lock.js 会把该实例的锁当作本线程遗留的锁并接管它（sqlite3 shell 是一个独立的进程，不受影响）。对于在多个标签页中打开的 pod（`shareTabs`），只有持有工作区的那个标签页会在其上运行宿主进程，因此两个标签页的宿主进程永远不会同时使用一个数据库；那个标签页关闭时，下一个标签页的进程会接管它的进程遗留的锁（它们的会话已不在，与重新加载之后相同），并回滚它们未完成的内容。
- better-sqlite3 11.x 和 12.x 从它们的安装脚本获取插件（prebuild-install 从 GitHub 下载，在客户机的 shell 中）：没有它时（`--ignore-scripts`、未批准构建的 pnpm），`bindings` 找不到插件，与原生相同；13.x 自带预构建。一个连接的语句中，超过 2048 个之后最近最少使用的那些会在使用时重新准备：如果它的表在此期间被删除，它会在 `verbose` 日志记录器看到它之前抛出（原生环境中是在之后）。
- lmdb（2.5.x、2.8.x、3.0 到 3.5）把数据库保存在 `<dir>/data.webpod.mdb` 中（使用 `noSubdir` 时为 `<file>.webpod-lmdb`；旧名称 `<dir>/.webpod-lmdb` 的数据库会在打开时移到那里：它是一个点文件，清理目录中的文件但保留点文件的操作，例如 gatsby 删除其缓存，会把它留下），这是一个只追加的事务记录文件，当它达到实时数据的两倍时会被重写：不是 `data.mdb`，后者由客户机的原生 lmdb 写入，宿主进程不读取它。值按给定的样子存储（不应用 lmdb 的压缩）。读事务不是快照：在它被更新之前（lmdb 的 JS 在事件循环一轮之后的第一次读取时更新它），它能看到其他进程提交的内容，以及它自己的写事务的操作。每个进程和线程都把键保存在内存中（每个条目连同其键约 115 字节：200,000 个条目为 23 MB），并以 64 KB 的块从文件中读取值（缓存其中的 16 MB）；打开数据库会读取整个文件（60 MB：Chromium 中 0.5 秒，原生 4 毫秒）。一个写事务约需与文件服务器往返六次（单独一次 `putSync`：Chromium 中 0.35 毫秒，原生 0.02 毫秒）；`get` 和 `getRange` 约需 node 两倍的时间。在事务中被杀死的写入者，或在事务中被终止的 `worker_threads` 线程，会把锁留给下一个写入者之一（在原生环境中，该线程所在的进程在下一次写入时会以 EINVAL 失败）。对于在多个标签页中打开的 pod（`shareTabs`），只有持有工作区的标签页会在其上运行宿主进程（与上文 SQLite 相同）：它关闭时其进程遗留的锁归下一个持有者的进程所有。3.x 的锁（`attemptLock`、`unlock`）和用户共享缓冲区（`getUserSharedBuffer`、`committed` 事件）属于线程自己（在原生环境中属于进程，跨其线程共享），不支持它的 `instructedWrite`（时间戳）；`getAsync` 在线程的后续一轮中读取（在原生环境中在 lmdb 的线程中读取），它的值是一份独立的副本（在原生环境中是一个 256 KB 缓冲区的视图，每读取 256 KB 的值就新建一个，保留到进程结束：内存随读取增长）。对不存在的键调用 `getAsync` 会抛出一个未捕获的 MDB_NOTFOUND（在原生环境中是段错误：lmdb 的 JS 没有处理它的分支，其回调的 `lmdbError` 会抛出）；对于可能不存在的键，请使用 `get` 或 `getMany`。
- 比较函数不一致的排序按引擎自己的排序方式排列：gatsby 的 `reorderHeadComponents`（只有第一个是 `<meta>` 时返回 -1，否则返回 0）在 Firefox 中会把页面的 `<meta>` 标签留在其内联样式之后（Chromium 和 WebKit 会把它们移到最前面，与 node 相同）。
- sharp 0.32 运行在 `@img/sharp-wasm32` 0.33.5 上，即 libvips 8.15（0.32 使用 8.14）：它输出的 PNG、WebP、AVIF 和 JPEG 与原生构建的字节不同（gatsby build 的图标、gatsby-plugin-image 的图像和占位图，以及嵌入它们的分块和页面；在原生环境中用 wasm 版 sharp 进行同样的构建，得到的文件与宿主模式的相同）。当包中没有当前平台的 `vendor/` 时，`sharp.versions` 只有 `vips` 和 `sharp`；`tint` 是亮度为 50、采用 0.32 的 Lab 色度的颜色。
- SolidStart 2 的 `vite dev`：编辑之后，页面有时会显示旧模块，直到再次编辑或重新加载。这是 vite 模块运行器的竞争条件（上游问题）：完整重新加载到来时尚未完成的 SSR 请求会让运行器保留旧模块，当文件监视器延迟 8 到 12 毫秒时，原生 node 也会出现这种情况。在 WebKit 上，宿主进程的 `fs.watch` 及其 SSR 更慢，会让更多的编辑落入这个时间窗口。
- `landlock-run`（见上文）：由启动器本身约束的客户机进程（在客户机中运行的命令，或 agent 没有 `landlock` 时的任何此类进程）若在环境中没有 `WEBPOD_NODE=guest`（被它清除）时启动 `node`，会经 node shim 得到一个不受约束的宿主进程，因为客户机的 Landlock 不管 shim 的套接字；由 agent 约束的则不会（其 cgroup 给出它的层）。受约束进程下首次使用时获取的 wasm 替代品（esbuild-wasm、`@pnpm/wasm`）也在其规则下获取：没有对 `/workspace/.webpod/cache` 的授权时获取失败，程序在客户机中运行。

## 诊断

**版本。** host-exec 的 Worker 与 net Worker 会向 SDK 报告其构建的版本（host-exec 的 `booted`、net Worker 的 `ready`）：发布版的版本号，或从仓库构建时的 `0.0.0`。SDK 不会让宿主进程使用其他发布版的 Worker，因为它们之间传递的内容（经 IPC 传递的句柄、宿主套接字）在不同发布版之间可能不同：`Pod.boot` 时发现其他发布版的 net Worker，或第一个 host-exec Worker 启动后发现它属于其他发布版（或是不报告版本的旧版本，或协议不同）。此时 `pod.hostExec.status` 为 `{ node: "unavailable", reason }`，原因中给出两边的版本与 `workerUrl`（`host-exec is 0.3.4, not the SDK's 0.3.3: serve host-exec of the same release (hostExec.workerUrl …)`），同样的内容也会作为警告写入日志，原本会在宿主上运行的进程改在客户机中运行（纯宿主 Pod 则什么也不运行）。请随 SDK 提供同一发布版的 `host-exec/` 与 net Worker（Vite 插件与 SDK 的执行源都是这样做的）；任一方为 `0.0.0` 的构建不做比较。

在宿主进程的环境中设置 `WEBPOD_HOST_DIAG=1`（`hostExec.env`、spawn 的 `env`，或在客户机中 export），会让进程发出跟踪信息，SDK 把它们记录为警告（`host-exec [pid] diag...`）：每 2 秒一次它的状态（最近的文件系统操作、事件循环、挂载点、套接字和子进程），每次超过 5 秒的阻塞等待（9P 应答、`spawnSync`、控制器、stdin），以及每次 wasm 编译和实例化的前后。在它的 Worker 中，`self.__webpodDiag()` 会在事件循环空闲时返回该状态。`WEBPOD_NAPI_DEBUG=1` 打印 napi-rs 替代品与其 Web Worker 线程之间的消息。

`WEBPOD_HOST_STATS=1` 在进程退出时发出一条跟踪信息（`host-exec [pid] stats {...}`）：它的墙钟时间和忙碌时间、9P 请求（`p9`：阻塞调用和投递、发送的字节数，也按 9P 消息类型统计，如 `Twalk`、`Tread` 等；等待回复的次数及毫秒数）、FS Worker 处理这些请求所用的时间（`server`：按挂载点和类型统计，`[次数, 毫秒]`；立即得到应答的请求计其调用的时间，等待存储或等待之前请求的请求从那时计到其应答）、挂载点的缓存（`vfs`：stat 命中和未命中、读取的目录列表、由它们应答的查找）、AsyncLocalStorage 重写的工作量（`acf`）、启动的各个阶段（`marks`：从其 Worker 创建，即 `timeOrigin` 起，到 host-node.js 加载完成、boot 消息、node 的 lib、node 的引导、start 消息、主模块、退出的毫秒数），以及它编译的内容（`lib`：node 自己的模块，`cjs`，`esm`：数量、长度、毫秒数；对于 ES 模块还有 acorn 所占部分、读取次数，以及重写缓存的命中和存储）。WASI 运行器上的 wasm 程序（包括 WASIX 程序）的统计：从其启动起的墙钟时间、结束时的 wasm 内存（`wasm.memoryMB`；线程构建的最大值 `maxMemoryMB`）、WASIX 程序同时拥有的最多线程数（`threadsMax`），以及启动时间花在了哪里（`marks`，毫秒：等待进程名额 `queued`；工具的执行计划 `plan`，用于 `pod.spawn` 工具的命令；等待已启动的 wasi Worker `worker`；该 Worker 的启动 `boot`；其模块的读取 `read`、重写 `rewrite`（WebKit 的循环轮询，`src/wasm-stop.js`）与编译 `compile`，页面已有编译好的 Module 时这三项都没有；实例化 `instantiate`），它的调用（`calls`：按名称统计，`[次数, 毫秒]`，调用中的 9P 等待计入其毫秒数；带线程的 WASIX 程序：其主线程的调用），以及与 node 进程相同的 9P 请求和 FS Worker 处理时间（`p9`、`server`）。不设置 `WEBPOD_HOST_STATS` 时以上内容都不会被计数或计时：只有进程要求时，FS Worker 才会为会话的请求计时，WASI 程序的调用也只有这时才会被包装。`WEBPOD_HOST_PROFILE=1` 让进程从启动到退出执行 `console.profile`，供附加到其 Worker 的 DevTools 客户端使用。

`await pod.hostExec._memReport({ timeoutMs })`（调试辅助功能；不是稳定的 API）询问每个宿主 Worker 的内存情况（`src/mem-report.js`）并汇总应答：每个 Worker 的 pid、argv（线程的 id 和名称）、存活的 `WebAssembly.Memory` 对象（由 `new WebAssembly.Memory` 创建、模块自己的，或从另一个 Worker 导入的：它们的限制、当前字节数、是否共享，以及创建者：从调用栈得到的包，否则为脚本，否则为模块的；在 WebKit 上，包的代码在调用栈中没有位置信息）、它的 napi-rs 和轻量线程 Web Worker，以及页面为它分配的 SharedArrayBuffer（它的 `ctl`、其 9P 会话的环形缓冲区）。忙于长任务或被阻塞的 Worker 不会在 `timeoutMs`（1 秒）内应答：它会带着上一次的应答被列出，并标记为 `stuck`。没有引擎在那里报告 Worker 的 JS 堆（`heap` 为 null；Chromium 的 DevTools 协议按 Worker 提供它，即 `Runtime.getHeapUsage`）。它会经由执行源的 iframe 到达那里的控制器。

## 性能

wasm 子进程的启动：在轻量 WASI 运行器上，以及使用 `WEBPOD_WASI=0` 时（由 node 运行启动器，启动器通过 `node:wasi` 运行程序）；作为对比，还有原生 node 运行启动器的结果。内存：8 个这样的子进程休眠时渲染进程的常驻内存，按每个子进程计。

| | Chromium 159 | Firefox 159 | WebKit（Playwright） | `WEBPOD_WASI=0`，Chromium / Firefox / WebKit | 原生 node |
|---|---|---|---|---|---|
| `git --version`（git 2.52，4.2 MB） | 25 ms | 48 ms | 33 ms | 256 / 320 / 255 ms | 54 ms |
| `rg --version`（ripgrep 16，3 MB） | 29 ms | 44 ms | 33 ms | 368 / 381 / 298 ms | 73 ms |
| 管道上的 `jq.a`（jq 1.6，`wasi_unstable`） | 57 ms | 73 ms | 63 ms | 290 / 306 / 260 ms | 91 ms |
| 12 个 git 子进程（init、add 50 个文件、commit、status 等） | 0.75 s | 1.19 s | 1.08 s | 3.31 / 4.23 / 3.45 s | 0.9 s |
| 每个子进程的内存（Chromium） | 约 4 MB | | | 约 48 MB | |

每个工具第一次启动时要编译它的模块（多 60 到 150 毫秒）；之后页面中的各进程共享它。

对测试项目（vite 6 + react 19 + eslint，154 个包，带锁文件）执行 `npm install`，npm 缓存为空，每次运行一个新 pod，冷阶段。每一行是某一天在一台机器上的结果：请只在同一行内比较。

| | 客户机的 node | 宿主，在页面中 | 宿主，在执行源中 | WebContainers 1.6.4 |
|---|---|---|---|---|
| Chromium 159，Linux，4 vCPU | 290 s (272–308) | 6.9 s (6.7–8.4) | | 2.9 s (2.7–3.0) |
| Chromium 159，Linux，4 vCPU | | 6.1 s | 6.4 s | |
| WebKit 27.2（Playwright），Linux | | 8.1 s (7.8–8.5) | | |
| Firefox 159，Linux | 608, 612 s | 20.2, 20.1 s | 17.5, 16.7 s | |
| Firefox 159，Linux，4 vCPU | | 8.7 s (8.5–10.1) | 7.7 s (6.8–9.7) | |
| Firefox 159，Linux，4 vCPU | | 8.0 s (7.4–9.3) | 7.9 s (7.0–9.3) | |
| Chromium 159，Linux，4 vCPU | | 3.7, 3.8 s | 3.9 s | |
| Safari 27.2，Mac | 123.5 s | 7.8, 4.0 s | 6.3, 3.9 s | |
| iOS 26.0 模拟器 | 171.3 s | 7.0, 6.7 s | 6.3, 6.9 s | |
| iOS 18.6 模拟器 | 172.3 s | 7.1, 6.7 s | 6.5, 6.6 s | |
| Safari 27.2，Mac（0.2.0-rc.0） | 117.1 s | 4.3, 2.8 s | 2.9, 3.6 s | |
| iOS 26.0 模拟器（0.2.0-rc.0） | 162.8 s | 6.6, 5.8 s | 6.2, 6.1 s | |
| iOS 18.6 模拟器（0.2.0-rc.0） | 170.3 s | 6.8, 5.9 s | 6.2, 5.9 s | |

Safari 和 iOS 的各行使用 0.1.3 的引擎和 `node` 镜像，0.2.0-rc.0 的各行使用其引擎、`node` 和 `node-fast`；Safari 的第二次运行时，tarball 已在浏览器的 HTTP 缓存中。宿主 npm 生成的 `node_modules` 与原生 npm 的相同：类型、权限模式、链接、每个文件的 sha1 以及锁文件（`packages/host-exec/test/run.mjs --npm`、`--ignore-scripts`）。

更大的冷安装的时间花在哪里（nuxt 的，469 个包，一个 40 毫秒外、经 HTTP/2 访问的注册表副本，其 packument 像注册表那样经过 gzip 压缩，使用测试工具的内存 9P 服务器；浏览器各线程的 CPU 时间取自 `/proc`）：原生 npm 27.3 秒（26.2 秒 CPU）；Chromium 33.0 秒（32.9 秒 CPU，其中 23.7 秒属于 Worker）；WebKit 41.0 秒（52.7 秒：Worker 26.3 秒，其主线程、IPC 和网络进程 17.8 秒）；Firefox 47.1 秒（58.8 秒：Worker 42.5 秒）。同一棵依赖树从完整的 npm 缓存安装：14.8、15.8 和 22.3 秒。WebKit 的宿主进程完成 npm 工作的时间与 Chromium 的相同；它多出来的是 fetch，在 webpod 的代码之外：响应的每个分块（约 14 KB，一个 HTTP/2 帧，无论是否压缩）从网络进程经 IPC 到达页面主线程，再转给读取它的 Worker，638 MB 的响应要花 12 到 16 秒 CPU，而 Chromium 只需 4 秒，无论以何种方式读取正文（流、`arrayBuffer()`，或在页面主线程上）；npm 10 获取每个包完整的 packument（nuxt 为 580 MB 的 JSON），与原生环境中相同。Firefox 运行 npm 的 JavaScript 大约需要 Chromium 1.6 倍的时间。

同一应用的 `vite dev`（上面那台 Linux 机器；2 次运行的中位数，Chromium 中的宿主为 4 次；HMR 是每次运行 3 次编辑的中位数）：

| | 客户机的 node | 宿主，Chromium | WebContainers | 宿主，WebKit |
|---|---|---|---|---|
| spawn → 端口应答 | 47.2 s | 1.97 s | 2.29 s | 2.04 s |
| 预览 → 首次 React 渲染 | 54.0 s | 1.55 s | 1.65 s | 1.66 s |
| HMR：写入 `App.jsx` → 重新渲染 | 1.19 s | 44 ms | 50 ms | 71 ms |

宿主进程的启动（在上面那台 Linux 机器上运行 Playwright，使用测试工具的进程：每次一个新 Worker，node 的 lib 按 SDK 传入的方式提供；毫秒）：

| | Chromium | Firefox | WebKit | 原生 node |
|---|---|---|---|---|
| `node -e ""`：一个新 Worker | 126–130 | 165–175 | 102–118 | 23–31 |
| ……其中 host-node.js（`importScripts`）、绑定和 node 的引导 | 55–60, 33–36 | 54–73, 44–60 | 22–31, 43 | |
| ……从 start 消息算起，使用 SDK 的池已启动好的 Worker（`hostExec.pool`，1） | 10–15 | 10–15 | 12–15 | |
| `npm --version` | 207–240 | 287–321 | 267–296 | 65 |
| pnpm 11 `--version`（一个 16 MB 的 ES 模块；按顺序的改动：之前、单遍 blob URL、pnpm 不使用 AsyncLocalStorage、acorn 的作用域） | 3864, 2878, 2620, 2112 | 5710, 3787, 3273, 3109 | 4945, 3629, 3597, 2423 | 421 |
| ……从缓存中取重写结果（后续运行） | 1047 | 1373 | 1128 | |

pnpm 不在 npm 的只读树中：corepack 第一次运行时把项目指定的版本（或它的默认版本，corepack 0.36 为 pnpm 11.24.0）下载到 `$HOME`，pod 中的第一次运行会重写它的 `dist/pnpm.mjs`（13.7 MB）；之后的运行从缓存中取重写结果（见上；在一台较新的机器上，`--version` 第一次 1.44–1.6 s，之后 0.81 s，原生 0.47–0.5 s）。只读树不附带预先重写的结果：一份是 14 MB（gzip 后约 3 MB），只对应一个 pnpm 版本，为了让 pnpm 用户只省一次不到一秒的时间，却要所有人在首次访问时多下载它。

通过 SDK（`pod.exec`，SDK 的控制器运行在真实的 FS Worker 上，npm 只读树来自本地 node 的 npm，一台 4 核 Linux 机器；20 次的中位数，毫秒；箭头前后分别是池的突发（`hostExec.poolBurst`）和 host-node.js 分块之前与之后）。池中的 Worker 启动一个进程需要 15–35 毫秒；代价在于接连启动时找不到已启动的 Worker：

| | Chromium | Firefox | WebKit |
|---|---|---|---|
| `node -e 0`，间隔 400 毫秒（池中的 Worker） | 15 → 16 | 18 → 19 | 34 → 30 |
| `node -e 0` 接连运行 | 146 → 38 (227 → 190) | 214 → 95 (252 → 178) | 132 → 55 (160 → 139) |
| `npm run` 运行脚本 `node -e 0`，接连运行 | 365 → 230 | 451 → 361 | 424 → 291 |
| `npx` 运行本地可执行文件，接连运行 | 556 → 458 | 1086 → 1001 | 747 → 652 |
| 一个新 Worker（`pool: 0`）：`node -e 0`，其中 `importScripts` | 175 → 146, 86 → 61 | 200 → 169, 81 → 58 | 164 → 150, 49 → 36 |

间隔 400 毫秒时，`npm run`（215、283、297）和 `npx`（408、907、676）的时间是 npm 自己的 JS：它的进程都能找到已启动的 Worker。

64 KB 及以上的 ES 模块只重写一次（`src/impl-esm.js`，它的重写缓存）：当模块的头尾各 4 KB 及其导入解析到的目标与之前相同时，后续进程从 AsyncLocalStorage 重写的缓存目录中取它的重写结果（那里的 `e<fingerprint>-<size>-<hash>` 文件，哈希基于其路径、大小、mtime、ctime 和 inode）。由 `require()` 加载的模块（require(esm)，它在同一次扫描的语法上把模块变成一个独立的函数，无法判断时使用 acorn 解析；导入图中循环里的模块也是如此）也只生成一次：后续进程和线程从那里取该函数（`r<fingerprint>-<length>-<hash>` 文件，使用 ES 模块重写的指纹，哈希基于其 URL 和文本，与 AsyncLocalStorage 重写自己的文件的命名方式相同；它的导入每次都重新解析）。每个 napi-rs wasm 插件的运行时都会加载的 @emnapi/core（340 KB），曾在每个进程及其每个线程中花费 60 毫秒。更小的 ES 模块，以及只读树中任意大小的 ES 模块（`pod.hostExec.addTree`，其文件的 mtime 是所在进程的启动时间），改为保存在重写包中（见下文），按其 URL、文本以及 AsyncLocalStorage 是否开启的哈希保存；当它的导入解析到的目标与之前相同时就从那里取用（不再成立的重写会被替换）：DeepSeek Harness 启动时曾在每个进程中重写它的 767 个 ES 模块（10.6 MB），占其 2.8 秒中的 0.3 到 0.35 秒。

oxlint 和 oxfmt（测试工具的进程，`run.mjs --project`，node 的 lib 按 SDK 传入的方式提供，毫秒，一个 6 个文件的项目和一个 250 个文件的项目，每条命令都在一次预热运行之后；WebKit：3 次运行的中位数）。之前，一次运行要等待已加载的线程 1 秒（napi-rs 线程的持有），它的线程一个接一个地启动（oxlint 3 个，oxfmt 5 个，每个都要在宿主线程中启动并加载插件：300 毫秒），每个线程都要重新解析 @emnapi/core 并重新解析其运行时的模块。现在，线程只在加载完成之前持有其进程，oxlint 和 oxfmt 的线程随插件一起同时加载（`src/substitutes.js` 中的 `NAPI_THREADS_AHEAD`），线程会沿用其进程的模块解析结果和 require() 生成的函数：

| | Chromium | Firefox | WebKit | 原生 node |
|---|---|---|---|---|
| `oxlint --format unix`，6 个文件：之前、现在 | 1921, 816 | 2267, 962 | 2247, 877 | 45–66 |
| `oxfmt --check`，6 个文件 | 1672, 1170 | 2071, 1439 | 2058, 1130 | 100–108 |
| `oxlint --format unix`，250 个文件 | 2005, 1031 | 2203, 1311 | 2194, 1198 | 62–105 |
| `oxfmt --check`，250 个文件 | 1904, 1295 | 2296, 1520 | 2221, 1422 | 107–118 |
| `oxlint --version` | 674, 726 | 974, 968 | 824, 800 | 35–70 |
| 测试项目 `napi/oxc`（`run.cjs`：oxlint 两次，oxfmt 两次） | 7525, 4869 | 8809, 4828 | 8583, 4245 | 294–358 |

花时间的不是 wasm 绑定：它们的 Module 每个页面只编译一次（Chromium：oxlint 的 12.5 MB 需要 21 毫秒）并发送给各线程，而且在 wasm 上它们的 rayon 池只有一个线程（`--threads` 不会改变这一点）。（每个页面一次：由第一个需要它的进程编译；在它拿到之前启动的进程会自己编译，因为 Module 只能通过消息到达另一个 Worker，见 `packages/host-exec/README.md`。）剩下的主要是线程的启动（oxlint 同时启动 3 个，oxfmt 5 个，它们争用 CPU 核心和 9P 服务器）以及进程自身的时间。`oxlint --version` 也会预先启动它的两个线程，但从中得不到任何好处。

一个 CommonJS 应用的启动（同一台机器和测试工具，项目文件位于其 9P 挂载上：`test/run.mjs --project`；毫秒，9 次运行的中位数，jest 为 3 次；之前、之后）：

| | Chromium | Firefox | WebKit | 原生 node |
|---|---|---|---|---|
| 一个 200 个模块的应用（20 个包，每个 10 个文件） | 314, 257 | 469, 368 | 404, 331 | 48 |
| jest 29 `--version` | 348, 309 | 462, 359 | 438, 359 | 69 |
| jest 29，一个测试文件，`--runInBand`：第一次运行 | 1747, 1365 | 2515, 1889 | 2057, 1788 | 382 |
| ……第二次运行 | 1298, 1044 | 2085, 1529 | 1839, 1530 | 382 |
| `npm --version`、`npx --version`（未改变） | 246, 245 | 308, 311 | 294, 305 | 67, 68 |

模块文件在一次往返中读取（`P9Vfs.readFile`：它的 Tgetattr 和第一个 Tread 与 open 的 Twalk 和 Tlopen 一起发出），按其 stat 给出的大小读取，不再为读到末尾多读一次；CJS 加载器的查找（模块路径上每个目录中的 package.json、请求的扩展名和 index 文件：`internalModuleStat`）由目录列表应答，在该目录中的第二次查找时整体读取，并像 stat 缓存一样保留（`P9Vfs.entryType`；路径上有符号链接的目录除外）。该应用的 9P 消息从 3635 条减少到 2144 条，jest 第一次运行的从 20297 条减少到 13816 条。npm 和 npx 从发布版的只读树加载，不经过 9P：剩下的是 JavaScript，即它们 require 时编译的 node 自己的 lib（132 个模块，Chromium 中 28–34 毫秒）以及它们自己的代码。

阻塞等待 9P 应答（同步调用：`readFileSync`、WASI 程序的文件调用）时，先自旋 50 微秒再休眠（宿主 Worker 的启动选项 `clientSpinUs`，见 `packages/host-exec/README.md`；0：立即休眠，即 0.5 之前的行为）。FS Worker 在这段时间内应答了大多数请求，而从 `Atomics.wait` 唤醒一个线程所需的时间与请求本身差不多。只有在某个请求的应答尚未到达时才会自旋，与页面是否可见无关（空闲的进程在其事件循环中等待，不会在这里自旋）：下面的测量中 97–98% 的等待在自旋期间得到应答，平均用时 12–14 微秒，这期间线程保持忙碌而不是休眠，其余的等待各多花 50 微秒。在 microsoft/TypeScript 的检出（69,827 个文件，开启打包）上，宿主 node 用 `readFileSync` 读取每个文件、以及用 `rg -c` 搜索一个不在任何文件中出现的词：Chromium 中分别用时 3.5 秒（原为 5.7 秒）和 6.3 秒（原为 10.3 秒）；Linux WebKit（未开启打包）中 node 基本不变，rg 为 21 秒（原为 24 秒）；Firefox 中 node 为 19 秒（原为 20 秒），rg 两种情况下都是 32 秒。

Firefox 159：在宿主上，spawn → 首次渲染为 4.95、5.66 秒（客户机：174、186 秒），HMR 为 95、106 毫秒（客户机：2.79、2.87 秒）。在那里，宿主进程的 JavaScript 大约只有 Chromium 中一半的速度（SpiderMonkey 运行 Node 的 lib 和 webpod 的绑定；注册表请求和 9P 往返并不更慢），它的 `npm install` 也因此较慢。

Playwright 的 Firefox 是它自己的构建（Juggler 的），会为每个页面和 Worker 捕获异步调用栈，而 Mozilla 的构建（无论正式版还是 Nightly）只为 devtools 正在调试的页面捕获（`javascript.options.asyncstack_capture_debuggee_only`，两者都为 true；这里的 Firefox 161.0.1：50 个 await 组成的链运行 2,000 次需要 36–54 毫秒，关闭该选项时需要 156–168 毫秒；Playwright 的 159：192–207 毫秒，`javascript.options.asyncstack` 为 false 时 40–48 毫秒；在一个 Worker 中执行 200,000 个 await：161.0.1 中 9 毫秒，Nightly 164.0a1 中 6–7 毫秒，Playwright 的 159 中 92–101 毫秒，无论是否由 Playwright 启动）。本文中 Firefox 的数据是在开启它们的情况下测得的，此后基准测试运行 Firefox 时会关闭它们（`BENCH_FIREFOX_ASYNCSTACK=1`：开启）；host-exec 测试工具和端到端测试按原样运行 Playwright 的 Firefox，这会高估 Firefox 的开销。在宿主进程中，它们占去了 await 本身的大部分开销（一个 await 循环：开启时每毫秒 560–570 个 await，关闭时 2,400–2,600 个；Chromium 20,000–22,000 个，Playwright 的 WebKit 15,000–18,000 个，原生 node 15,000 个），也占去了工具所做工作的一部分：一个 Nuxt 应用的热 `npm install`（482 个包，从 npm 缓存安装，使用测试工具的项目页面，4 次运行）在 Firefox 161.0.1 中需要 21.3–23.2 秒，在 Playwright 的 159 中需要 26.6–28.4 秒，在 Chromium 159 中需要 15.5–17.1 秒，均不经 Playwright 启动；经由 Playwright 时，它的 Firefox 需要 26.4–29.9 秒，Chromium 需要 17.5–19.2 秒（附加了 DevTools 协议：这时 Chromium 的 `new Error` 更慢）。开启与关闭异步调用栈的同样对比：上面那台机器，Firefox 159，`vite dev` 为 4 次运行的中位数，其余为 2 次，异步调用栈开启 / 关闭；客户机的 node 两种情况下相同：

| | 宿主，在页面中 | 宿主，在执行源中 |
|---|---|---|
| `vite dev`：spawn → 端口应答 | 3.4 / 2.6 s | 2.5 / 2.6 s |
| ……→ 首次 React 渲染 | 5.3 / 4.0 s | 4.0 / 4.1 s |
| HMR（3 次编辑的中位数） | 78 / 73 ms | 74 / 79 ms |
| `npm ci`，41 个包 | | 5.6 / 6.4 s |
| `tsc --noEmit` | | 1.8 / 1.8 s |
| `pnpm install`（pnpm 9） | | 14.2 / 13.9 s |

同一会话中的 Chromium：spawn → 首次渲染 4.1–5.4 秒，HMR 43–58 毫秒，`npm ci` 3.9 秒，`tsc` 1.4 秒，`pnpm install` 9.4 秒。

内存：依次执行 npm install、npm ci、带 HMR 的 vite dev、vitest，然后同时运行 vite dev 和 vitest，使用宿主模式时峰值为 3.4–4.1 GB，使用客户机的 node 时为 8.3 GB（Chromium：2.7 和 3.7 GB）。一个空闲的宿主进程在 WebKit 上约占用 25 MB，在 Chromium 上约 20 MB（见下文“内存”）：页面中的各 Worker 共享 Node lib 的一份带索引的副本，每个 Worker 只解码其进程编译的模块。宿主进程退出时会归还其内存；在 WebKit 上，客户机的内存会随它运行的进程不断增长。

跨 `await` 的 AsyncLocalStorage（上面那台 Linux 机器上的 Chromium，0.2.0-rc.0 的引擎和 `node-fast`，宿主进程运行在执行源中，每次运行一个冷 pod，各用例依次执行；这里各次运行之间的差异最多可达 15%）。包管理器和 tsc 不使用它运行（`ACF_SKIP`），速度与 `WEBPOD_ACF=0` 时相同（5 次运行的中位数）：

| | 默认（`ACF_SKIP`） | `WEBPOD_ACF=1` | `WEBPOD_ACF=0` |
|---|---|---|---|
| `npm ci`，41 个包（本次运行的第一个 npm） | 3.60 s | 4.28 s | 3.71 s |
| 对 vite + React 测试项目执行 `npm install`，npm 缓存已预热 | 2.77 s | 3.34 s | 2.76 s |
| `tsc --noEmit` | 1.32 s | 1.53 s | 1.33 s |

在其他地方它的开销为几个百分点（3 次运行的中位数；进程自身的时间，`WEBPOD_HOST_STATS`）：重写本身在使用 jsdom 的 jest 中约 40 毫秒（65 个源文件），在 vitest 中为 60–90 毫秒（遍历其 ES 模块），其余是运行时帧的簿记开销。

| | 开启 | `WEBPOD_ACF=0` |
|---|---|---|
| jest 29，jsdom 环境：jest 进程 | 2.33 s | 2.12 s |
| vitest，jsdom 环境：vitest 进程 | 3.70 s | 3.60 s |
| vite dev：spawn → 端口应答 | 2.36 s | 2.26 s |
| vite dev：预览 → 首次 React 渲染 | 1.47 s | 1.44 s |
| vite dev：HMR | 49 ms | 45 ms |

重写后源码的缓存（`/workspace/.webpod/cache/acf/v<fingerprint>`）保存 64 KB 及以上的源码，每个一个文件：更小的源码重写只需几毫秒，比在冷 pod 中写缓存文件的开销还小（以 8 KB 为下限时，使用 jsdom 的 jest 写了 68 个文件，约 300 毫秒）。重写的每个版本一个目录，即它的指纹：基于决定其输出的内容（构建的内容）计算的哈希（`packages/host-exec/scripts/rewrite-fingerprint.mjs`；那里的 ES 模块重写文件有它们自己的指纹，`e<fingerprint>-...`），因此不改变重写逻辑的发布版会保留缓存。进程第一次在那里写入时，会删除其他版本的目录，但保留最近写入的那个（同一工作区上另一个发布版的）。64 KB 以下源码的重写（AsyncLocalStorage 重写的，按其路径与文本的哈希）以及上面那些 ES 模块的重写改为保存在它的 `pack/` 中，多个共用一个文件：进程在第一次查找时读取这些文件（每个读一次）并保留其字节（被用到时才解码）；它重写了而那里没有的内容，会在其加载平静下来后（最后一次之后 1 秒）以及退出时写成一个新文件；写第九个文件的进程会把它们全部写成一个（并删除它读过的那些），超过 64 MB 时只写它自己的。没有任何机制会删除工作区中已不存在的包版本的文件；删除缓存是安全的。

客户机自己的命令在共享工作区上经由仿真下的 9P 运行，每个文件要往返几次：在基准测试的 Angular 项目上，BusyBox 的 `find node_modules -type f` 遍历其 16,205 个文件需要 73 秒，`rm -rf node_modules` 需要 149 秒，而在同一个 shell 中执行 `node -e "fs.rmSync('node_modules', { recursive: true })"`（一个宿主进程）只需 4.9 秒，`npm ci` 会在宿主上删除它，作为其 29 秒的一部分。大型目录树最好由宿主进程删除或遍历。

目录的遍历和 WASI 程序的文件（测试工具的进程，`run.mjs --project`，上面那台 Linux 机器，一个含 40 个目录、2000 个文件的工作树；一条命令的全部时间，包括它的两个 node 进程和 wasm 的编译：各约 450 毫秒；3 次运行的中位数，git status 和 rg 为 9 次；毫秒，之前、之后）。在进程已列出过的目录中，紧接着上一次 stat（按 readdir 的顺序，往后一个或几个条目）的 stat 会在同一次往返中带回接下来若干条目的 stat，随着遍历推进从 32 个增加到最多 256 个：node 对每个条目的 `readdirSync` 和 `lstatSync`，WASI 程序的 `fd_readdir` 和 `path_filestat_get`；WASI 程序在某个目录中连续 4 次未命中之后，其 stat 会列出该目录（git 按名称顺序刷新其索引，不调用 readdir）；它的只读 `path_open` 会带回文件的属性和前 64 KB；它的 readdir 只需一次往返。在大目录中零散的 stat 不会多取任何东西（20,000 个条目，readdir 之后 3 次 lstat：每次 0.2–1 毫秒，与之前相同）：

| | Chromium | Firefox | WebKit | 原生 |
|---|---|---|---|---|
| node：对每个条目 `readdirSync` 和 `lstatSync` | 425, 371 | 567, 392 | 484, 337 | 34 |
| `git status`（git 2.52，wasm32-wasip1） | 742, 640 | 869, 711 | 822, 653 | 91 |
| `git grep -c` | 1025, 934 | 1357, 1107 | 1194, 939 | 97 |
| `git add .` | 1890, 1867 | 2822, 2600 | 2312, 1833 | 345 |
| `git commit` | 854, 911 | 1105, 1054 | 1045, 864 | 119 |
| `rg -c`（ripgrep 16，wasm32-wasip1） | 1358, 938 | 1718, 1124 | 1560, 988 | 125 |

git 和 rg 剩下的 9P 流量主要是每打开一个文件一次往返，以及 git add 写入其对象（写一个临时文件、链接到其名称、取消链接：每次三次等待）。`npm ci` 和 vite dev 的冷启动与之前相同。

同时到来的对一个目录中各条目的 stat，如 rimraf 的 `fs.promises.rm(path, { recursive: true })` 所发出的（npm ci 就是这样删除已有的 node_modules 的，每个顶层条目的 stat 同时发出），每个 stat 只获取一次：对预取已经请求过、应答仍在途中的条目的 stat，不会再预取更多内容。之前它们每个都会重新获取后续条目：每个文件约 40 个 9P 请求，对一个 Angular 应用 node_modules 中的 16k 个文件就是一百万个请求，Chromium 中需要 128 秒（WebKit 和 Firefox 发出的请求一样多：见下面的用例）；现在是 10 万个请求、3.6 秒。用例 rm-concurrent-prefetch（960 个文件）原来发出 81,422 个请求，现在是 6,755 个。

由缓存回答的 stat 不再等待途中的预取：它取走已经到达的回复就继续执行，其余回复由 FS Worker 同时处理。以前每个这样的 stat 都要等待目录预取所请求的全部回复，所以预取从不与程序自己的工作重叠。对预取已经请求过的条目的 stat，会等待那次预取，而不是自己再发一个请求。在 Chromium 中（落盘的 profile，5 次运行的中位数），对 TypeScript 的检出（69,831 个文件）执行 `git status` 用时 2.35 s，原为 2.7 s；从相差 500 个文件的分支 `git checkout` 回来用时 2.0 s，原为 2.3 s。

在进程列出过的目录中，按 readdir 的顺序紧接着上一次的只读打开，连续三次之后，后面几个文件的打开会随之一起发出，先 8 个，随着遍历继续最多 32 个：每个文件的 walk、打开、属性和前 64 KB，不等待它们的回复。程序之后对这样的文件的打开和 stat 不再需要往返：rg、`grep -r`，以及任何读取其列出内容的遍历。如果此后有其他进程改动了这棵树、本进程改动了该目录中的内容或一棵树，或者程序跳过了这个文件或转去了别处，预先发出的打开会被放弃、不使用。对同一个 TypeScript 检出执行 `rg -c` 用时 4.1 s，原为 5.9 s。

如果一次查找（stat、只读打开）的 walk 停在其路径上一个不存在的目录处，就会在它到达的那个目录上记一次未命中；在同一目录第四次未命中时，会列出该目录（一次往返），此后对其中不存在的名称下的查找无需请求即返回 ENOENT，直到有其他进程改动这棵树。git 在读取 pack 之前，会先把每个 blob 当作松散对象查找（`.git/objects/<xx>/<rest>`），即对一个目录并不存在的路径执行一次 lstat 和一次打开：对 TypeScript 执行 `git clone --depth 1`，检出 69,831 个文件用时 14.8 s，原为 16.7 s。

对由该 fd 创建或截断的文件（`O_CREAT`、`O_TRUNC`）的写入，会在最后一块数据的同一次往返中一并请求文件的属性；只要此后文件没有变化，该 fd 的下一次 `fstat` 就直接使用它们：git 检出时写完每个文件后都会为索引 `fstat` 它。在上述克隆中，git 的 69,847 次 `fstat` 用时 88 ms，原为 1,071 ms；连同上面的查找，它的阻塞 9P 请求从 148,308 个减少到 929 个。

### 内存

宿主进程在浏览器中占用的内存，供在手机和平板上设定 Pod 的上限时参考。在 iOS 和 iPadOS 上，应用页面、执行源的 frame 以及所有 Worker（引擎的、FS 与 net Worker、宿主进程）都在同一个 WebContent 进程中，共用标签页的内存上限；桌面版 Chromium 则把执行源（另一个站点）放在它自己的渲染进程中。

每多一个进程或空闲 Worker，内容进程常驻内存的增量（Linux 上的 Playwright，Chromium 159、Firefox 159、WebKit 27.2；纯宿主 Pod，使用真实的 FS 与 net Worker，已加载 npm 的树和 node 的 lib；已有 2 个在运行时再同时启动 8 个；2 到 3 次运行；MB）：

| | Chromium | Firefox | WebKit |
|---|---|---|---|
| 静止的 node 进程（带定时器的 `node -e`） | 20–21 | 9–18 | 24–26 |
|……已加载 npm 的模块（`require` npm 的 `lib/npm.js`） | 24–26 | 9–13 | 46–49 |
| 池中空闲的 Worker（`pool`、`poolBurst`） | 19 | 13–16 | 28–30 |
| WASI 运行器上等待 stdin 的 wasm 程序 | 6–7 | 1–2 | 11–12 |
| 空闲的 wasi Worker（`wasiPool`） | 6 | 2 | 10–11 |

Firefox 释放其 Worker 内存的时机比另外两者晚，因此范围较大。程序自己分配的内存另计，与原生 node 相同：开发服务器、语言服务器或编辑器的扩展宿主会占用几十到几百 MB。

除它们的 JavaScript 之外，页面还为它们持有：

- **每个页面一份**：node 的 lib（`node-lib.json`，4.5 MB，以及页面已获取的分块 `node-lib-*.json`：共 4.1 MB，其中 3.4 MB 是 TypeScript 的类型剥离），每份放在一个 SharedArrayBuffer 上，页面中所有 node Worker 都读取它（页面中使用同一 URL 的 Pod 共用它），而不是每个 Worker 一份。wasi Worker 不加载它。
- **每个 Pod 一份**：它的只读树，每棵树一个 SharedArrayBuffer，供其所有 Worker 共用：npm 的（`tree.bin`，17 MB），以及 `hostExec.tree` 和 `addTree` 的（例如 IDE 的服务端包：其大小）。每个 Pod 各有一份，即使页面中的两个 Pod 使用同一 URL 也是如此。URL 会边下载边读入其 SharedArrayBuffer；`ArrayBuffer` 会被复制一次（使用执行源时先转移到执行源）。
- **每个 Worker**（一个进程、一个 `worker_threads` 线程、池中的一个空闲 Worker）由页面为它创建的 SharedArrayBuffer：它的 9P 会话，工作区与每个宿主共享目录各有一对每个方向 1 MiB 的环形缓冲区（`node-fast` 中的 `$HOME` 与 `/tmp`：共 6 MiB），其流量在环中走过多少就常驻多少；`ctl`，用于同步应答（`spawnSync` 的输出、WebCrypto、资源文件）：1 MiB，在支持可增长 SharedArrayBuffer 的浏览器中按应答所需增长到 `syncBufferBytes`（16 MiB），否则一开始就是全部大小，应答写到多少就常驻多少（wasi Worker 的：4 KiB）；其进程的 stdin 管道 `stdinBytes`（64 KiB）。node Worker 会编译 host-node.js（1.1 MB）并运行 node 的引导过程；wasi Worker 只加载 wasi-worker.js 及其模块，其程序的 Module 在页面中只编译一次，其 wasm 内存属于程序本身。

`_memReport()`（诊断）列出每个 Worker 的缓冲区和 wasm 内存。

手机和小型设备上的默认值（`maxProcesses` 6，`pool` 1 且 `poolBurst` 2，`wasiPool` 1，`memoryBudgetMB` 768）偏向于加快下一个进程的启动。内存更重要时：

- `pool: 0` 不预先启动 node Worker（此时 `poolBurst` 和 `wasiPool` 默认为 0）：每个进程启动自己的 Worker（每次启动多 100 到 150 ms），没有空闲的 Worker。一个带服务端的 IDE 在 iOS 26 模拟器上因此少用 280 MB。
- 在 `pool: 0` 之外设置 `wasiPool: 1`，适用于经常运行 wasm 工具（git、ripgrep）的应用：一个 wasi Worker 只占几 MB。
- `maxProcesses: 4` 限制同时运行的进程数，其余的等待空位：在 WebKit 中每个静止时按 25 到 50 MB 计，另加其程序分配的内存。
- `memoryBudgetMB` 只约束声明了内存的进程（工具的 `memoryMB`）以及突发期间各池中的空闲 Worker（每个 32 MB，wasi Worker 8 MB）；node 进程本身的内存不计入其中，只有 `maxProcesses` 限制它们。
- 大的树用 URL 提供：应用页面中没有副本，执行源中除其 SharedArrayBuffer 外也没有。
