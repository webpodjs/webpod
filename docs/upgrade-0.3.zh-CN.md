# 升级到 0.3

[English](upgrade-0.3.md) | [简体中文](upgrade-0.3.zh-CN.md)

基于 0.2.x 构建的应用在迁移到 0.3.0 时需要修改或需要了解的内容。发布说明（[0.3.0](release-notes/0.3.0.zh-CN.md)，以及 [GitHub release](https://github.com/webpodjs/webpod/releases/tag/v0.3.0)）包含全部内容；本页只列出需要应用做出改动的部分。

## 开始之前

- **所有组件同一版本**，与以前一样：一个版本的 `@webpodjs/sdk`、`fs-worker`、`net-worker`、`host-exec`、`abi`、`react`、`vite-plugin`、引擎与镜像需要配套使用（`docs/contributing/release.md`）。
- **已有 Pod 保留其文件**：工作区、数据盘与宿主共享目录（`$HOME`）在 0.3.0 上仍是 0.2.x 时的内容。这样的 Pod 会冷启动，就像 0.2.x 上 Pod 首次启动之后的每次启动一样（镜像的启动快照只用于 Pod 的首次启动）。`node` 与 `node-fast` 镜像新的 `PATH`（`/root/.webpod/bin` 在最前，`bin-low` 在最后：见下文“工具”）随镜像而来，而不是数据盘：它对已有 Pod 同样生效，`wpm` 在那里也能使用。
- **磁盘快照**（`pod.snapshots`、`init.restore`）与拍摄时的镜像绑定。0.3.0 的 `node` 与 `node-fast` 与 0.2.x 的是不同的镜像（其 `PATH` 不同），因此在它们的 Pod 上拍摄的快照会被拒绝：`Pod.boot` 以 `EIO: init: snapshot <name> was taken on another image` 拒绝，而不会冷启动。请捕获该错误并在不带 `init.restore` 的情况下启动，或用拍摄快照的那个版本来恢复。`base` 与 `python` 在两个版本中是相同的镜像，其快照两边都能恢复。
- **内存快照**（`pod.backend.snapshotMemory`）与引擎的构建绑定，与历次版本升级一样：0.2.x 的内存快照不能在 0.3.0 上恢复，0.3.0 的也不能在 0.2.x 上恢复。此时 Pod 会冷启动，其磁盘保持快照时的状态（`init.restore`），并给出警告（`snapshot <name> not resumed (EIO: restore-memory: snapshot <name> does not match this machine: engine: ... != ...)`）；设置 `snapshotFallback: false` 时启动会直接失败。
- **预览源**（webpodjs/webpod-sandbox）在 `/v<version>/` 下为每个 SDK 版本提供服务；默认中继（`Pod.defaultPreviewRelay`）跟随 SDK 版本。自建的预览源需要 0.3.0 的 `preview-relay.html`、`preview-relay.js` 与 `preview-serviceworker.js`（见下文）。
- **`/workspace/.webpod/`** 存放宿主模式的缓存（`cache/acf`、`cache/npm-wasm`）以及项目的 `tools.json`：导出或提交时请排除这些缓存（`exportTar` 会像普通目录一样复制它们），并提交 `tools.json`。工具本身位于 `$HOME/.webpod`（[docs/tools.zh-CN.md](tools.zh-CN.md)）。

## 预览

- **每个预览拥有独立的源，并且是该源的根**。当中继的主机名中包含 `{id}` 时（如默认的 `https://{id}.webpodsandbox.top/v<version>/preview-relay.html`），`pod.net.expose(port)` 返回 `https://<id>.webpodsandbox.top/`，而不是 `.../v<version>/__webpod/<podId>/<port>/`，容器内的页面看到的是容器服务的原始路径。自行拼接预览 URL、或在其中匹配 `__webpod/` 前缀的代码，应改为使用 `expose` 返回的 URL。如果自建预览源的文件不在其根路径下，它必须在 `preview-serviceworker.js` 上发送 `Service-Worker-Allowed: /`，否则其预览仍会带有前缀（`docs/deploy.md`，“Paths in a preview”）。
- **预览会等待正在启动的服务器**：在端口首次应答后 20 秒内，若服务器对预览的导航返回 502、503 或 504，会重试（间隔 0.5、1、2 秒，之后每 4 秒），期间预览显示服务器正在启动；之后显示服务器自己的响应。仅针对 GET 导航：子资源、POST 与 `pod.fetch` 保持原样。自行显示“启动中”状态、或需要测试 503 页面的应用，可以关闭它或修改秒数：
  ```ts
  await pod.net.expose(3000, { startRetry: false }); // 或 { startRetry: 60 }
  <PodPreview port={3000} options={{ startRetry: false }} />
  <PodProvider boot={bootPod} preview={{ ...preview, startRetry: 30 }}>
  ```

## 进程输出

- **无人读取的流只保留最后 `outputBuffer` 字节**（默认 1 MiB），更早的会被丢弃（`p.dropped`，`exit` 也会给出丢弃的字节数）。在 0.2.x 中，应用不读取输出的容器进程会在积压 256 KB 时停住，而宿主进程的输出会在页面中堆积。先等待 `p.exit` 再读取 `p.stdout` 的应用现在只能拿到最后 1 MiB：请在进程运行期间读取、使用 `pod.exec`，或传入 `outputBuffer`（`pod.spawn(cmd, args, { outputBuffer: Infinity })`、`Pod.boot({ outputBuffer })`）。
- **`pod.exec` 在单个流达到 16 MiB 时停止**（`maxBuffer`）：超出时进程被终止，`exec` 以 `ENOBUFS` 拒绝，与 node 一致；`truncate: "tail"` 则改为保留最后的字节。
- **写入方会等待读取方**：宿主进程写给父进程的 stdout、父进程写给子进程 stdin 的数据，以及应用对 `pod.spawn` 流的读取，都有 1 MB 的窗口，如同一个写满的管道。持有读取器却不读取的应用会让进程停住，与容器进程的情况相同。

## 宿主模式（`hostExec`）

- **项目的更多部分在宿主上运行。** `node-fast` 的回退表不再把 next、jest（`jest-worker`）或 nx 交给容器，next 的 standalone 服务器（`.next/standalone`）也留在宿主上。宿主模式启动其中一些工具的方式略有不同（`docs/host-exec.md`，“Package adjustments”；`WEBPOD_COMPAT=0` 可关闭这些调整）：`next dev` 与 `next build` 会加上 `--webpack`（Turbopack 没有 WebAssembly 构建：`WEBPOD_NODE=guest` 会让 next 带着 Turbopack 在容器中运行），并且在安装了 `@next/swc-wasm-nodejs` 时，next 会加载 SWC 的 wasm 构建：请把它加入项目的 devDependencies，否则 next 会在首次启动时于容器中下载它。
- **`AsyncLocalStorage` 跟随 `await`**：在宿主进程中，通过在加载时改写源码实现：async 函数的 `toString()` 会显示改写后的代码，包含 `await` 的行上的栈帧列号可能不同。`WEBPOD_ACF=0` 可关闭（包管理器与 tsc 本来就不使用它）。
- **新选项**：`hostExec.memoryBudgetMB`（2048，手机上为 768）与 `hostExec.memoryWaitMs`（120 秒）：清单中声明了 `memoryMB` 的工具会等待空间，超过等待时间则以 75 退出；声明 64 MB 或更少的工具（数据库客户端）在预算没有空间时会在 `hostExec.memoryReserveMB`（128，独立于预算之外）中启动。Node 进程不做声明：与以前一样只受 `maxProcesses` 限制。`hostExec.poolBurst`（3，手机上为 2）：当进程接连启动时，进程池会在内存预算允许的范围内（每个 32 MB）保持这么多已启动的 Worker，并在 5 秒后回到 `pool`。
- **host-exec 的 `dist/` 中有更多需要托管的文件**：`host-node.js` 的三分之一现在位于 `host-node-<name>.js` 分块中（列在 `host-node-chunks.json` 里），在进程首次需要时加载。托管 host-exec Worker 的部署（vite 插件、执行源）必须把它们放在 `worker.js` 旁边：整体复制该包的 `dist/` 即可。缺少某个分块时，会有一条警告给出其 URL，需要它的进程会在容器中运行（`packages/host-exec/README.md`，“Chunks”）。
- **A 与 AAAA 以外的 DNS 记录**：使用中继时，Pod 通过中继解析 SRV、TXT、MX 等记录，向 `network.dns.upstream`（默认 Quad9，`9.9.9.9:53`）查询：中继的目的地策略必须允许该上游，且这些域名会被中继运营方与上游看到（`network.dns: false` 将其保留在 Pod 内）。没有中继时，它们以 `ENODATA` 失败，宿主进程与容器中都是如此（0.2.x 在宿主上抛出 `ERR_WEBPOD_HOST_UNSUPPORTED`）。
- **需要 JSPI 的程序**（`WebAssembly.Suspending`：Pyodide 的工具包）在浏览器支持时运行；否则这类工具以 126 退出并说明它需要什么。

## 工具（wpm、`pod.tools`）

0.3.0 新增：以 npm 包形式提供的 WebAssembly 命令行工具（`@webpodjs/tool-<name>`：git、ripgrep、jq、sqlite、coreutils、CPython、PostgreSQL、PHP、DuckDB 等），可在 Pod 中用 `wpm install <name>`、`pod.tools.install()`、`Pod.boot({ tools })` 或项目的 `.webpod/tools.json` 安装。

- `node` 与 `node-fast` 镜像的 `PATH`（以及宿主进程的默认值）中，`/root/.webpod/bin` 位于镜像自带程序之前：与镜像中某个程序同名的已安装工具（`git`、`sqlite3`）会优先运行。清单中 `"shadow": false` 的命令放在 `/root/.webpod/bin-low`，位于镜像程序之后。
- 当宿主模式能提供工具清单所 `needs` 的能力时，工具在宿主上运行，否则在容器中运行。
- 在 0.3.0 上，登录 shell（`sh -l`，如 webpod-examples 的 `mini-ide` 终端）的 `PATH` 中没有这两个目录（Alpine 的 `/etc/profile` 会重设它），也没有 `HOME`：请在其中执行 `export HOME=/root PATH="/root/.webpod/bin:$PATH:/root/.webpod/bin-low"`，或者对应用的终端使用 `<PodTerminal command="sh" env={{ HOME: "/root" }} />`（[docs/tools.zh-CN.md](tools.zh-CN.md)，“文件与 PATH”）。
- GPL 工具（git、PHP）的源码作为 `webpodjs/webpod-tools` 的 release 提供（见各自的 `SOURCES.md`）。
- 指南，包含每个包的命令与限制：[docs/tools.zh-CN.md](tools.zh-CN.md)。

## 代理重启

- 容器代理重启时 Pod 会继续运行：`pod.on("agent-restart", ...)` 会通知应用，正在运行的命令以 `AGENT_RESTARTED` 结束（等待代理的调用也是如此），之后的调用可以正常进行。曾把任何代理错误都视为 Pod 终止的应用，现在可以改为重试这些命令；事件中的 `final` 表示 Pod 不会继续运行（一分钟内重启 4 次）。

## 无需修改，但值得了解

- 通过管道把 `exportTar` 写入 OPFS 文件的 `createWritable` 在 WebKit 上结果正确；SDK 的流给出的每个块都拥有独立的缓冲区（WebKit 的 `write(view)` 会写入视图所在的整个缓冲区）。
- 自 0.2.3 起：1 GiB 的 Pod 不再从启动起就让全部客户机内存常驻（0.2.4），每个页面约少 0.9 GB。
- WebKit 页面在宿主 `npm install` 期间及之后占用的内存更少。
- 两个版本的标签页可以共享同一个 Pod（`shareTabs`）：仍停留在 0.2.x 的标签页与 0.3.0 的标签页读写同一个工作区，任一方都可以持有它，持有方关闭时另一方接管。
- 恰好 2 GiB 的内存数据盘（vite 插件默认的 `dataSize` 为 2^31，配合 `dataBackend: "memory"` 或第二个标签页的 `onConflict: "ephemeral"`；镜像启动快照中 2 GiB 的数据盘亦然）会让 0.2.5 及更早版本的 FS Worker 以 `RuntimeError: unreachable` 失败；0.2.6 与 0.3.0 能处理。仍停留在 0.2.5 或更早版本的标签页则不能：当设置了 `onConflict: "ephemeral"` 的应用部署为 0.3.0，且某个 0.3.0 标签页持有 Pod 时，之后在其上打开的这类旧标签页（部署前就开着的）会这样失败。部署后重新加载旧标签页即可避免。
- 0.2.6 及更早版本的宿主进程在 stdin 上有一个竞态：同步读取 stdin 的子进程（`fs.readSync(0)`、`node:wasi`、WASI 程序），如果其 stdin 在最后一次写入后立即结束（`child.stdin.end(data)`），极少数情况下会永远等待；0.2.7 与 0.3.0 的管道会在 100 ms 内察觉到结束。此外，读取 stdin（或来自父进程的 fd 3 及以上的管道）的宿主进程，可能在写入方最后的字节恰好到达时先收到 EOF；0.2.7 与 0.3.0 会先读取这些字节。
- 0.2.6 及更早版本的宿主进程在另一个进程修改同一目录树时，可能把文件操作做错：跨目录的 `rename()` 会以 `ENOENT` 或 `EBADF` 失败，或者在目标目录中已有与源同名的文件时报告成功，但重命名的是那个文件而不是源文件；带 `O_CREAT` 但不带 `O_EXCL` 的 `open()` 可能以 `EEXIST` 失败。在一个 Pod 中同时执行两个 npm install 就会这样失败（在 `~/.npm/_cacache` 中重命名时出现 `EEXIST` 与 `ENOENT`）。0.2.7 与 0.3.0 能正确处理。

## 工作区打包（0.3.1 中需主动开启，自 0.3.2 起在 Safari、iOS 与 Firefox 上默认开启）

`workspace: { packs }`（[0.3.1](release-notes/0.3.1.zh-CN.md) 与 [0.3.2](release-notes/0.3.2.zh-CN.md) 的发布说明，`docs/design/workspace-packs.md`）：容器或宿主进程关闭的小文件（超过内联上限，最大 256 KiB）会放进一个打包文件，它只按实际字节占用源的配额，而不是 WebKit 对未使用 `createWritable` 写入的每个对象收取的 1 MiB（iOS 18），并且 Firefox 中处理打包文件比处理独立文件更快。0.3.1 只在设置 `packs: true` 时、且只在 WebKit 中打包。自 0.3.2 起，未设置时在 Firefox 中打包，在新文件通过同步访问句柄写入的 WebKit 中打包（Safari、iOS：配额为 2 GiB 或以上，或没有 `createWritable`），而在配额较小的 WebKit（Linux）与 Chromium 中不打包；`true` 在所有浏览器中打包，`false` 在所有浏览器中都不打包。自 0.5 起，Chromium 也默认打包。

- **含有打包文件的 Pod 使用 0.3.0 及更早版本无法识别的新格式**：`Pod.boot` 以 `EIO: init: EIO: <pod>` 拒绝，Pod 的 OPFS 内容不会被改动；0.3.1 及以后版本可原样打开。
- **如需回退到 0.3.0，请先发布 `workspace: { packs: false }`**，即使应用从未设置过 `packs`（Safari、iOS 与 Firefox 默认打包，Chromium 自 0.5 起）：在 Pod 下次打开时，它会把打包的文件写回独立文件，并把存储转回 0.3.0 可读的格式（在 iOS 18 上每个文件会再次占用 1 MiB）。无法完成时（源已满），FS Worker 会发出警告，该 Pod 仍需要支持打包的版本。在默认不打包的地方不会生成新的打包文件，但已打包的文件保持不变。`exportTar` 与快照在两种格式下相同。
- **两个版本的标签页**：仍开着的 0.3.0 标签页连接到由启用打包的标签页持有的 Pod 时，由持有方为其提供服务；持有方关闭后，旧标签页无法接管该 Pod，其请求得不到应答（不会丢失任何数据）。部署后请重新加载旧标签页。

## 回退到 0.2.6 或 0.2.7

0.3.0 写入的内容可以在 0.2.6 与 0.2.7 上打开（它们的 FS Worker 相同）：工作区、数据盘与 `$HOME`（已在 Chromium、Firefox 与 WebKit 中验证：从 0.2.6 升级到 0.3.0 再回退，以及从 0.2.4 升级到 0.3.0）。`wpm` 安装的工具保留在 `$HOME/.webpod` 中，但不在 0.2.x 的 `PATH` 上；`/workspace/.webpod/cache` 也会保留，0.2.x 不会使用它。0.3.0 的内存快照，以及其 `node` 与 `node-fast` Pod 的磁盘快照，在那里会像上文所述那样被拒绝。

## 检查清单

1. 同时升级所有 `@webpodjs/*` 包以及引擎与镜像；托管 host-exec 的整个 `dist/`。捕获 `node` 或 `node-fast` Pod 的 0.2.x 快照在 `init.restore` 时被拒绝的错误，并在不带快照的情况下启动。
2. 从 `pod.net.expose` 获取预览 URL；如果使用自建预览源，更新其三个文件，并在它们不在根路径时发送 `Service-Worker-Allowed: /`。
3. 决定预览的 `startRetry`（默认开启，20 秒）。
4. 在进程运行期间读取其输出，或使用 `pod.exec` / `outputBuffer`。
5. 为以快速模式运行的 next 项目添加 `@next/swc-wasm-nodejs`。
6. 将 `/workspace/.webpod/cache/` 排除在导出与仓库之外；提交项目的 `.webpod/tools.json`。
7. 任何回退到 0.3.0 之前，先发布 `workspace: { packs: false }`（自 0.3.2 起 Safari、iOS 与 Firefox 默认打包，自 0.5 起 Chromium 也默认打包）。
