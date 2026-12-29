# 工具包与 wpm

[English](tools.md) | [简体中文](tools.zh-CN.md)

自 0.3.0 起，WebPod 可以在 Pod 中运行为 WebAssembly 构建的命令行工具：ripgrep、jq、SQLite 的 shell、coreutils、git、curl、CPython、带 pip 的 Python（Pyodide）、PostgreSQL、Valkey、带 Composer 的 PHP、DuckDB，以及（自 0.3.1 起的）pandoc。每个工具都是一个 npm 包，`@webpodjs/tool-<name>`。`node` 与 `node-fast` 镜像自带的 `wpm` 负责安装它们，并把它们的命令放到 `PATH` 上；启用宿主模式时，它们运行在页面自身的 JavaScript 引擎中，而不是 Pod 的仿真 CPU 上。

本页面向应用开发者以及在 Pod 中输入命令的用户。内部工作原理见 `docs/host-exec.md`（“Tools (wpm)”）；包如何构建与发布见 webpod-tools 的 `scripts/tools/README.md`（https://github.com/webpodjs/webpod-tools）。

## 什么是工具包

- 一个 npm 包 `@webpodjs/tool-<name>`：其中包含程序本身——要么从上游源码为 `wasm32-wasip1` 构建（ripgrep、jq、sqlite3、coreutils、git、CPython），要么是上游的 WebAssembly 构建外加一个包装它的 node 程序（Pyodide、PGlite、valkey-wasm、php-wasm、duckdb-wasm）；它的许可证（`licenses/`）、`SOURCES.md`，以及 `package.json` 中的 `webpod` 字段，即清单（manifest）：它的命令及其所需能力。
- `wpm install <name>` 把它解包到 `$HOME/.webpod/pkgs/`，并为每个命令在 `$HOME/.webpod/bin/` 中写入一个启动器，镜像的 `PATH` 中该目录位于镜像自带程序之前。启动器是一个小型 node 脚本，它决定程序在哪里运行：
  - **在宿主上**（宿主模式，`hostExec: { node: true }`）：WebAssembly 程序运行在页面的轻量 WASI Worker 上（约 4 MB，启动需 25 至 50 ms，编译后的模块由页面中的进程共享），node 程序则作为宿主 node 进程运行。两者都能访问 Pod 的文件、网络与端口。
  - **在容器（guest）中**（未启用宿主模式，或宿主无法提供它所需的能力）：如果镜像自带同名程序（`apk add git`），则运行它；否则按包的清单处理：由容器的 node 运行同一个 wasm，或者命令以 127 或 126 退出（见“命令在哪里运行”）。
- 工具需要 0.3.0 的 `node` 或 `node-fast` 镜像（`/usr/local/bin/wpm`），或带 home 共享的纯宿主 pod（`guest: false`，0.6.0 起）。`base` 与 `python` 没有 wpm，0.2.x 的镜像也没有。

工具在哪里运行，取决于由谁启动它：

| | 在容器中启动：终端、shell 脚本 | 由应用启动：`pod.spawn("rg", ...)` | 由宿主进程启动：npm 脚本、`execSync` |
|---|---|---|---|
| 带 `hostExec: { node: true }` 的 `node-fast` | 宿主（node shim 把启动器交给宿主，宿主在 WASI runner 上启动其程序） | 宿主（SDK 像容器那样在 `PATH` 上找到启动器：见 `docs/host-exec.md`“从应用启动”；`runner` 为 `"host"`） | 宿主 |
| 不带 `hostExec` 的 `node-fast` | 容器 | 容器 | （不存在宿主进程） |
| `node`，无论是否带 `hostExec` | 容器 | 容器 | 容器 |
| 纯宿主 Pod（`guest: false`） | （不存在容器） | 宿主 | 宿主 |

`node` 镜像不与宿主进程共享 `$HOME`（对宿主进程而言它是只读的）：在那里，wpm（无论是 `pod.tools` 调用的还是 shell 中的）会改在容器中运行自己，其工具位于容器的 `/root/.webpod`，即使由宿主进程启动，这些工具也在容器中运行，与未启用宿主模式时一样。若要在宿主上运行工具，请使用带宿主模式的 `node-fast`。

## 快速开始

在 Pod 的终端中：

```sh
wpm install jq rg sqlite3 # @webpodjs/tool-jq、tool-ripgrep、tool-sqlite：各自的最新版本
jq -r .version package.json
rg -n TODO src
wpm list
```

在应用中，使用 Vite 插件（或以相同选项调用 `Pod.boot`）：

```js
import { bootPod } from "virtual:webpod";

const pod = await bootPod({ image: "node-fast", hostExec: { node: true } });
await pod.tools.install(["jq", "rg"]);
const r = await pod.exec("jq", ["-r", ".version", "package.json"], { cwd: "/workspace/app" });
```

在项目中锁定版本，让所有人运行相同的版本：

```sh
cd /workspace/app
wpm install --save jq git # 安装并把它们锁定在 .webpod/tools.json 中：请提交该文件
wpm install # 在另一个 Pod 中：安装 .webpod/tools.json 锁定的内容
```

## wpm

```
wpm install [<spec>...] [--save] [--force] [--shadow] [--commands a,b] [--integrity sha512-...] [--quiet]
wpm install --lazy '<json>'
wpm list
wpm remove <name | command | name@version>...
wpm which <command>
wpm repair <name@version>
```

任一命令加上 `--json` 都会输出一行 JSON：`{ "<command>": ... }`，或者 `{ "error": { "message": ... } }` 并以退出码 1 结束。

| Spec | 安装的内容 |
|---|---|
| `git`、`jq`、`postgres`, ... | `@webpodjs/tool-git`, ...：最近的 `.webpod/tools.json` 锁定的版本，否则为 `latest` dist-tag |
| `rg`、`sqlite3` | `@webpodjs/tool-ripgrep`、`@webpodjs/tool-sqlite`（以命令名指代其包） |
| `git@2.56.1-wp.1`、`git@latest` | 指定的版本或 dist-tag（即使项目锁定了其他版本） |
| `@scope/name`、`npm:name` | 其他带 `webpod` 清单的 npm 包，按原样安装 |
| `pandoc-wasm`、`@yowasp/clang` | 没有清单、但 wpm 内置了配方的包 |
| `./tool.tgz` | 一个 tarball |
| （无） | 最近的 `.webpod/tools.json` 锁定的内容 |

| 选项 | |
|---|---|
| `--save`、`-S` | 把安装的内容（版本与 integrity）锁定到最近的 `.webpod/tools.json`，没有则写入 `./.webpod/tools.json` |
| `--commands a,b` | 只为其中这些命令生成启动器 |
| `--shadow` | 让它那些本应排在镜像程序之后的命令（coreutils 的）也排到前面 |
| `--force`、`-f` | 接管属于其他包的命令（否则会被拒绝）；重新下载 |
| `--integrity sha512-...` | tarball 必须具有此 sha512（仅限一个 spec） |
| `--quiet`、`-q` | 不输出任何内容 |

- 版本号形如 `<上游版本>-wp.<n>`：`n` 是 webpod 对该构建的修订号。同一上游版本的新配方使用下一个 `-wp.<n>`；已发布的版本永远不会改变。
- 一个包可以同时安装多个版本。最后安装的版本是其命令的默认版本，项目可以锁定另一个版本（“项目的工具”）。`wpm remove git@2.56.1-wp.1` 删除一个版本，`wpm remove git`（或命令名）删除全部版本；若还有其他已安装的版本，命令会回到那个版本。
- `wpm list` 显示每个包及其命令（coreutils 的命令标记为 `(after the image's)`）、为首次使用而注册的包标记 `(not downloaded yet)`、`(not the default)`，以及其许可证与来源。`wpm which git` 说明在当前目录下 `git` 会运行什么：其启动器（`/root/.webpod/bin/git`，即要运行的东西）、包、版本、abi、启动器运行的文件（一个 `.wasm` 或 node 程序：不能直接运行它；容器的 shell 会把 `.wasm` 当作脚本），以及锁定它的 `.webpod/tools.json`。
- `node`、`npm`、`npx`、`corepack`、`pnpm`、`pnpx`、`yarn`、`wpm`、`sh`、`bash`、`dash`、`ash` 与 `env` 永远不会成为工具的命令。
- wpm 通过 Pod 的网络从 `npm_config_registry`（默认是 npm 的 registry）下载，与 `npm install` 一样；它会校验每个 tarball 的 sha512，且不运行任何包脚本。
- 运行的内容与 wpm 安装时一致。wpm 在安装一个包时记录它的每个文件的大小和 sha512（包中的 `.wpm-files.json`）。启动器每次运行时都会按记录检查它的程序文件（大小），每次启动后检查一次所有文件（大小和 sha512），程序文件大小变化时也会再次检查。文件与记录不符的包（例如安装过程中页面关闭、安装被中断的包）会在运行前重新下载，并在 stderr 上输出一行：`wpm: @webpodjs/tool-git@2.56.1-wp.2: bin/git.wasm is not as installed: downloading the package again`。没有网络时它以 69 退出并说明原因。`wpm repair <name@version>` 可手动执行同样的操作。0.4.4 之前安装的包没有记录，不会被检查；`wpm install --force` 会重新安装它并写入记录。

## 首次使用时下载

可以先注册工具再下载：只写入启动器，每个包在其某个命令首次运行时下载，并按注册时的 integrity 校验。

```js
const pod = await bootPod({
  image: "node-fast",
  hostExec: { node: true },
  tools: [
    {
      name: "@webpodjs/tool-jq",
      version: "1.8.2-wp.1",
      integrity: "sha512-fv1jyeS0H+fuMM+An6QWiz5U1j3EDKPz1VNgR7W3ZRWaMZ49DJq+TeFyxhAXJom712clKL+kKYdS1oYb2pVbKQ==",
      commands: ["jq"],
    },
  ],
});
```

- `Pod.boot({ tools })` 与 `bootPod({ tools })` 会在 Pod 启动后注册它们（`pod.tools.register`，即 `wpm install --lazy`）。镜像也可以指定工具（其 build.json 的 `tools`，见“镜像的工具”），`bootPod` 会传入这些工具，除非调用时自己的 `tools` 替换了它们。`wpm install --json <spec>` 会输出这种格式的条目；`npm view @webpodjs/tool-jq dist.integrity` 会输出 integrity。
- 首次运行会等待下载完成，且不会给出任何提示（jq 的包为 0.5 MB，DuckDB 的为 11 MB：见“包列表”）。没有网络时以 69 退出：`jq: @webpodjs/tool-jq@1.8.2-wp.1 is not downloaded yet, and downloading it failed (it needs the network): ...`。必须离线工作的应用应趁有网络时下载它们：`await pod.tools.install(tools)`。
- 受沙箱约束的进程（landlock-run 的层，例如 DeepSeek Harness 的 `workspace-write`：见 [host-exec.zh-CN.md](host-exec.zh-CN.md)“landlock-run”）同样可以运行已注册的工具：下载以 pod 的身份进行，不受其层约束，而进程本身仍然不能写 `$HOME/.webpod`。只由项目锁定的包则像该进程的任何写操作一样，在其层下下载。
- 已注册的命令排在镜像程序之前，除非其条目的 `low` 列出了它（`ToolLock.low`：coreutils 的命令排在镜像程序之后，`wpm install --json coreutils` 输出的条目中就是这样）。
- 项目连同 integrity 一起锁定的版本，同样会在首次运行时下载。
- 除此之外不会自动安装任何东西：没有任何包注册过的命令不属于任何工具（shell 报告 `not found`，或者运行镜像自带的程序）。

## 项目的工具：.webpod/tools.json

```json
{
  "tools": {
    "jq": { "version": "1.8.2-wp.1", "integrity": "sha512-fv1jyeS0H+fuMM+An6QWiz5U1j3EDKPz1VNgR7W3ZRWaMZ49DJq+TeFyxhAXJom712clKL+kKYdS1oYb2pVbKQ==" },
    "git": "2.56.1-wp.1"
  }
}
```

- 它对在包含该 `.webpod/` 的目录及其子目录中运行的命令生效：从工作目录向上找到的最近一个。
- 键是 spec 的名称（`jq`、`rg`、`@webpodjs/tool-jq`、`npm:<name>`），值是一个版本号或 `{ version, integrity }`（`--save` 写入的形式）。
- 被锁定的命令运行锁定的版本，无论默认版本是哪个。如果该版本没有安装：若锁定信息带有 integrity，则在首次运行时下载；否则命令以 127 退出：`jq: @webpodjs/tool-jq@1.8.2-wp.1 is not installed (/workspace/app/.webpod/tools.json pins it); run wpm install`。不带 spec 的 `wpm install` 安装该文件锁定的全部内容，`wpm install jq` 安装其锁定的 jq 版本（`jq@latest`：registry 上的最新版本）。
- 锁定只是在“其启动器被运行的那个包”的各版本之间进行选择：该包必须有某个版本已安装或已注册（即启动器存在），锁定也无法让一个命令改属另一个包。
- 请提交 `.webpod/tools.json`（以及宿主模式的回退表 `.webpod/host-exec.json`）；不要提交宿主模式的缓存 `/workspace/.webpod/cache/`。工具本身位于 `$HOME/.webpod`，不在项目中。

## 文件与 PATH

| 路径 | |
|---|---|
| `$HOME/.webpod/pkgs/<name>@<version>/` | 已安装的包（有源的工具存储时，见下文：指向其中条目的链接） |
| `$HOME/.webpod/pkgs/<name>@<version>/.wpm-files.json` | 它安装时的文件，每个文件的大小和 sha512（见上文“wpm”） |
| `$HOME/.webpod/bin/<command>` | 其命令的启动器 |
| `$HOME/.webpod/bin-low/<command>` | 排在镜像程序之后的命令（coreutils 的）的启动器 |
| `$HOME/.webpod/state.json` | 已安装与已注册的内容，以及每个命令的默认版本 |

- `node` 与 `node-fast` 镜像中的 `PATH`，也是宿主进程的默认值：`/usr/local/sbin:/root/.webpod/bin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/root/.webpod/bin-low`。安装后的 `git` 或 `sqlite3` 会优先于镜像自带的运行；coreutils 的 `ls` 或 `sort` 则不会，运行的是镜像（busybox）的，除非用 `--shadow` 安装 coreutils。
- 登录 shell（`sh -l`：webpod.top 的终端，`<PodTerminal command="sh" args={["-l"]} />`）会读取 `/etc/profile`，它会重设 `PATH`；镜像的 `/etc/profile.d/webpod.sh` 会把这两个目录按上述方式放回去。在 0.3.0 上，这样的 shell 两个目录都没有，也没有 `HOME`：请在其中执行 `export HOME=/root PATH="/root/.webpod/bin:$PATH:/root/.webpod/bin-low"`，或者对应用的终端使用 `<PodTerminal command="sh" env={{ HOME: "/root" }} />`（不是登录 shell：使用镜像的 `PATH`）。
- `WPM_HOME` 可替代 `$HOME/.webpod`。
- 使用 `node-fast` 与 `hostExec` 时，`$HOME` 是每个 Pod 各自保存在 OPFS 中的宿主共享目录：容器与宿主进程看到相同的工具，它们随 Pod 跨页面刷新保留。同一个 Pod 不带 `hostExec` 启动时，拥有另一个 `/root`（其数据盘上的），工具也不同。
- **源的工具存储**（0.6 的 `node-fast` 起，以及纯宿主 pod）：一个包在源中只保存一份，供所有 pod 使用，位于 `/run/webpod/tools/<hex>/`（其 tarball 的 sha512 的十六进制），pod 的 `$HOME/.webpod/pkgs/<name>@<version>` 是指向那里的链接。第一个 pod 下载它；之后的 pod 安装同一版本时只为校验而再次下载（存储不保存 tarball），它们的 `$HOME` 里没有它的任何文件。存储只收不需要 wpm 额外处理的包（自带 webpod manifest、没有依赖：webpod-tools 的包都是）；其他包，以及没有该存储的镜像上的 pod，仍像以前一样装进 `$HOME/.webpod/pkgs/`。源的存储快满时，存储会按最近最少使用的顺序交还没有标签页在用的包，包被交还的 pod 会在下次运行时重新安装它（没有网络时以 69 退出）。`wpm remove` 删除链接，不删存储中的副本。`Pod.listSharedStorage` 列出存储中的包，`Pod.deleteSharedStorage` 删除它们（[用户指南](guide.zh-CN.md)“列出与删除 pod”）；`Pod.deleteStorage` 不删它们。`cache: false` 的临时 pod 没有存储。设计：[design/tool-store.md](design/tool-store.md)。
- 删除 `$HOME/.webpod` 即删除全部工具。

## 在应用中：pod.tools

```ts
pod.tools.install(specs?: string | Array<string | ToolLock>, options?: { cwd?: string; save?: boolean; force?: boolean }): Promise<ToolPackage[]>;
pod.tools.register(locks: ToolLock[], options?: { force?: boolean }): Promise<ToolPackage[]>;
pod.tools.list(): Promise<ToolPackage[]>;
pod.tools.remove(names: string | string[]): Promise<string[]>;
pod.tools.which(command: string, options?: { cwd?: string }): Promise<ToolCommand | null>;
```

```js
await pod.tools.install(["git", "rg"]); // 各自的最新版本
await pod.tools.install(["jq"], { cwd: "/workspace/app", save: true }); // 并锁定在 /workspace/app/.webpod/tools.json 中
await pod.tools.install([], { cwd: "/workspace/app" }); // 安装 /workspace/app/.webpod/tools.json 锁定的内容
await pod.tools.which("git", { cwd: "/workspace/app" }); // { command, launcher, package, version, abi, file, installed, pinnedBy? }
await pod.tools.remove("rg");
```

- 它在 Pod 中以 `node` 在那里的运行方式运行 wpm：启用 `hostExec` 时在宿主上，否则由容器的 node 运行；工作目录为 `/workspace`，除非 `cwd` 另行指定（它读取的 `.webpod/tools.json` 和 `save` 写入的位置）。它的下载是 Pod 的下载，经由 Pod 的网络 Worker，受其路由与拒绝规则约束：页面自身不发出任何请求。
- `install([])` 安装最近的 `.webpod/tools.json` 锁定的内容；一个 `ToolLock`（`{ name, version, integrity, commands }`）会安装该版本并按其 integrity 校验，对于已注册的工具则立即下载。
- `register(locks)` 只写入启动器（见“首次使用时下载”）；`Pod.boot({ tools })` 会调用它。
- `ToolLock`：`name`、`version`、`integrity`、`commands`，以及 `low`（排在镜像程序之后的命令）。`ToolPackage`：`name`、`version`、`integrity`、`abi`（`wasip1`、`wasix-lite` 或 `node`；下载前为 null）、`commands`、`low`、`default`（它的某个命令运行的是这个版本）、`size`（解包后的字节数；下载前为 0）、`license`、`source`、`lazy`（已注册但尚未下载）。`ToolCommand`：`command`、`launcher`（运行它的东西）、`package`、`version`、`abi`、`file`（启动器运行的文件）、`installed`、`pinnedBy`；对于不属于任何工具的命令，`which` 返回 null。
- 错误为 `WebPodError`：Pod 的镜像没有 wpm 时为 `UNSUPPORTED`，否则为带 wpm 消息的 `EINVAL`（`wpm install: @webpodjs/tool-nope@latest: not in the registry (https://registry.npmjs.org)`）。
- 在 `node` 镜像上启用宿主模式时，wpm 在宿主上发现 `$HOME` 是只读的，便会在容器中重新运行自己（`WEBPOD_NODE=guest`，并传回其退出码）：`install`、`list` 与 `which` 操作的是容器中的包，这些工具在容器中运行（见“什么是工具包”）。

## 镜像的工具

自定义镜像可以为其 Pod 提供某些工具的启动器：webpodjs/webpod-images 中的 `<name>/tools`（或 `webpod-build build --tools <file>`），即一个 `{ name, version, integrity, commands }` 的 JSON 列表（格式与 `wpm install --json` 输出的相同），会成为其 build.json 的 `tools`，Vite 插件的 `bootPod` 会把它传给 `Pod.boot`（见“首次使用时下载”）。内置镜像不指定任何工具。

## 包列表

| 包 | 版本 | 命令 | 类型 | `memoryMB` | `needs` | 未启用宿主模式时 | 下载大小（解包后） |
|---|---|---|---|---|---|---|---|
| `@webpodjs/tool-ripgrep` | 16.0.0-wp.1 | `rg` | wasm | 112 | stdin | 由容器的 node 运行 wasm | 1.2 MB (3.9) |
| `@webpodjs/tool-jq` | 1.8.2-wp.1 | `jq` | wasm | 128 | stdin | 仅镜像自带的 `jq`（否则 exit 127） | 0.5 MB (1.6) |
| `@webpodjs/tool-sqlite` | 3.54.1-wp.1 | `sqlite3` | wasm | 96 | stdin | 由容器的 node 运行 wasm | 1.0 MB (2.7) |
| `@webpodjs/tool-coreutils` | 0.13.0-wp.1 | `coreutils` 及 73 个工具，排在镜像程序之后 | wasm | 112 | stdin | 仅镜像自带的（否则 exit 127） | 3.7 MB (11.4) |
| `@webpodjs/tool-git` | 2.56.1-wp.2 | `git` | wasm (wasix-lite) | 96 | stdin, spawn | 仅镜像自带的 `git`（否则 exit 127） | 1.7 MB (4.6) |
| `@webpodjs/tool-curl` | 8.23.0-wp.1 | `curl` | wasm (wasix-lite) | 80 | stdin, net | 仅镜像自带的 `curl`（否则 exit 127） | 1.5 MB (4.3) |
| `@webpodjs/tool-cpython` | 3.15.2-wp.6 | `python3.15`、`cpython`、`pip3.15` | wasm (wasix-lite) | 144 | stdin, threads | 仅镜像自带的 `python3.15`（否则 exit 126） | 12.4 MB (21.3) |
| `@webpodjs/tool-pyodide` | 314.0.8-wp.4 | `python`、`python3`、`python3.14`、`pip`、`pip3`、`pip3.14` | node | 220 | （JSPI，由其自行检查） | 容器的 node | 6.9 MB (14.4) |
| `@webpodjs/tool-postgres` | 19.0.0-wp.1 | `postgres` 与 `initdb`（各 800）、`psql` 与 `pg_isready`（各 48）、`pg_dump`（208） | node | 按命令 | stdin, net | 容器的 node | 7.9 MB (19.7) |
| `@webpodjs/tool-valkey` | 9.1.1-wp.1 | `valkey-server` 与 `redis-server`（各 144）、`valkey-cli` 与 `redis-cli`（各 48） | node | 按命令 | stdin, net | 容器的 node | 1.0 MB (2.9) |
| `@webpodjs/tool-php` | 8.4.28-wp.1 | `php`（160）、`composer`（320） | node | 按命令 | stdin, net | 容器的 node | 10.7 MB (30.9) |
| `@webpodjs/tool-duckdb` | 1.4.3-wp.1 | `duckdb` | node | 544 | stdin, net | 容器的 node | 11.3 MB (47.2) |
| `@webpodjs/tool-pandoc` | 3.14.0-wp.1 | `pandoc` | wasm | 192 | stdin | 仅镜像自带的 `pandoc`（否则 exit 127） | 17.5 MB (63.1) |

- **类型**：*wasm* 是 `wasm32-wasip1` 程序，运行在宿主的 WASI 上：abi 为 `wasip1`，或标为 *(wasix-lite)* 的 abi `wasix-lite`（带有 WASIX 进程、套接字与信号调用的 WASI，只有宿主模式的运行器支持：`docs/design/wasix-lite.md`）；*node* 是包装上游 WebAssembly 构建的 node 程序（abi `node`），作为宿主 node 进程运行。
- **`memoryMB`**：程序占用的内存，计入宿主模式的内存预算（见“内存与并发”）。
- **`needs`**：wasm 程序需要宿主提供的能力；宿主模式提供 `stdin`，并为 abi `wasix-lite` 的程序提供 `spawn`、`net` 与 `threads`。node 程序使用 node 自己的 stdin 与网络，因此在宿主上不检查其 `needs`。
- **未启用宿主模式时**：在容器中由什么运行该命令（清单中的 `guestRun`）。在任何情况下，`PATH` 上更靠后的镜像自带同名程序都会优先；容器的 node 是镜像的 node 22，运行在仿真 CPU 上，因此比宿主慢得多。“为什么 jq、coreutils、git 与 pandoc 在容器中需要镜像自带的程序”一节解释了为什么有些包不在那里运行其 wasm。

### ripgrep（`rg`）

与上游发布的二进制采用相同方式构建（`release-lto` profile，PCRE2）。

- PCRE2 在 wasm 上没有 JIT：`-P` 模式在其解释器中运行。
- 不指定路径时，若 stdin 是管道、文件或套接字，则搜索 stdin，与 Unix 上一致（上游的 WASI 构建从不搜索它）；`-L` 通过设备号与 inode 检测循环。
- 不支持 `--pre` 预处理器与 `-z` / `--search-zip`（它们需要运行其他程序），也不支持 `--one-file-system`。错误信息给出的是 WASI 的错误号（`os error 44` 即 ENOENT）。

### jq

与上游的静态构建一样，从发布的 tarball 构建（使用其自带的 Oniguruma 与 decNumber）。

- 本地时间为 UTC（`localtime`、`strflocaltime`、`mktime` 的结果与以 `TZ=UTC` 运行的原生 jq 一致）。
- 在容器中只运行镜像自带的 jq（`apk add jq`），否则 `jq` 以 127 退出。

### sqlite（`sqlite3`）

发布版的 shell，带有其 configure 默认启用的选项（FTS4、FTS5、R-Tree、DBSTAT、bytecode 与 statement 虚表、基于 zlib 的 `.archive`）；单线程，不支持可加载扩展。

- 锁使用 SQLite 的点文件锁（`<db>.lock`）：不支持 WAL 模式（它需要共享内存）。宿主进程的 `node:sqlite` 与 better-sqlite3 使用同样的锁并相互等待；容器中的原生 `sqlite3` 使用 POSIX 锁，看不到这种锁，因此不要从两边同时写同一个数据库。
- 没有行编辑；没有 `.system`、`.shell`、`.once -e` 或 `.excel`（没有进程：它们会报告失败）。

### coreutils

uutils coreutils，即上游为 WASI 构建的那些工具，合为一个程序：`coreutils <utility>` 以及以下命令：b2sum、base32、base64、basename、basenc、cat、cksum、comm、cp、csplit、cut、date、dd、dir、dircolors、dirname、echo、expand、expr、factor、false、fmt、fold、head、join、link、ln、ls、md5sum、mkdir、mktemp、mv、nl、numfmt、od、paste、pathchk、pr、printenv、printf、ptx、pwd、readlink、realpath、rm、rmdir、seq、sha1sum、sha224sum、sha256sum、sha384sum、sha512sum、shred、shuf、sleep、sort、split、sum、tac、tail、tee、test、touch、tr、true、truncate、tsort、unexpand、uniq、unlink、vdir、wc、yes。

- 它们在 `PATH` 上排在镜像程序之后（`$HOME/.webpod/bin-low`）：busybox 的 `ls`、`cat` 或 `sort` 保持不变，这些命令只在镜像没有对应程序时运行（`numfmt`、`b2sum` 等）。`wpm install --shadow coreutils` 会把它们排到前面。
- 不包含需要用户、权限、进程或文件系统统计信息的工具（chmod、chown、id、du、df、stat、env、nice、timeout、kill 等）。`arch`、`hostid`、`nproc`、`tty` 与 `uname` 存在于程序中，但不作为命令提供（它们描述的会是 WASI 运行时，而不是 Pod）。
- 没有文件模式或属主：`ls -l` 显示运行时报告的内容，`cp -p` 不保留模式。本地时间为 UTC。
- 在容器中只运行镜像自带的同名程序，否则以 127 退出。

### git

git 2.56.1，带 zlib，不带 curl、expat、OpenSSL、Perl、Python、Tcl/Tk、翻译、iconv、线程或 mmap，是一个 abi 为 `wasix-lite` 的程序：其本地命令（init、add、commit、status、diff、log、branch、switch、checkout、merge、rebase、cherry-pick、revert、reset、tag、grep、blame、archive 等）与远程操作的结果与同一源码构建的原生 git 一致。

- **子进程**与原生一样启动（`posix_spawn`、`waitpid`）：hooks（node hook 在宿主上运行，husky 等 shell 脚本 hook 在容器的 sh 中运行）、`!` 别名、`stash`、`gc`、`repack`、`worktree`、merge 与 rebase 自身调用的 git 命令、textconv 以及自动维护。子进程拿到的是管道，永远不是终端：输出不分页；若没有指定编辑器（`GIT_EDITOR`、`core.editor`、`VISUAL`、`EDITOR`），git 会提示使用 `-m` 或 `-F`。
- **远程仓库**：`http://` 与 `https://` 通过 JavaScript 编写的远程助手（`git-remote-https`，一个 node 程序）经由 Pod 的网络访问：smart HTTP 的协议 v0（不支持 dumb HTTP，不支持 v2）、`http.extraHeader`、`userAgent`、`followRedirects` 与 `sslVerify`（不支持代理、cookie 或客户端证书）；凭据来自 `git credential`（其助手、`GIT_ASKPASS`、URL 中的用户名与密码），且只发送给其 URL 的源，与 curl 一样。本地路径、`file://` 与 `ssh://`（容器的 ssh）不使用 sideband：服务器的消息（其 hooks 的消息）原样输出，不带 "remote: " 前缀，也没有进度信息。`git://` 使用 Pod 的套接字。
- **由容器自带的 git 运行**（需在容器中 `apk add git`；否则这些命令以 127 退出并给出说明）：`submodule`、`maintenance`、`credential`、`send-email`、`request-pull`、`difftool`、`mergetool`、`filter-branch`、`subtree`、`instaweb`、`help`、`lfs`、`--help`、签名（`commit -S`、`merge -S`、`tag -s` / `-u`）以及 `rebase -i`。外部的 clean 与 smudge 过滤器会失败。未启用宿主模式时，git 始终是镜像自带的（容器的 node 没有 `wasix_32v1`）。
- **模式位**：WASI 无法修改它们。索引中的模式会被保留，如同 `core.filemode=false`（新的可执行文件以 100644 添加；`git update-index --chmod=+x` 可设置），checkout、`git apply` 或 `git am` 创建的 100755 文件不具备可执行权限（需 `chmod +x`）。没有 x 位的 hook 会被跳过，与原生一致。
- 容器中的 git 写入索引后，不刷新索引的底层命令（`git diff-files`、`git diff-index --quiet HEAD`）会把文件报告为已修改，直到执行一次 `git status` 或 `git update-index --refresh`。
- 不读取 `/etc/gitconfig`。本地时间为 UTC。

### curl

curl 8.23.0，带 OpenSSL 3.5 与 zlib（`--compressed`），是运行在宿主模式套接字上的 abi `wasix-lite` 程序：支持 HTTP、HTTPS、FTP 与 FTPS、WebSocket（`ws`、`wss`）、`file` 以及 IPFS（经由网关）；不支持 HTTP/2 或 HTTP/3、IDN、brotli、zstd、SSH（`scp`、`sftp`）、LDAP 以及邮件协议。

- TLS 使用容器的 CA 证书包验证（`/etc/ssl/certs/ca-certificates.crt` 与 `/etc/ssl/certs`，含 Pod 的 CA），与 Alpine 的 curl 一致；`--cacert`、`--capath`、`CURL_CA_BUNDLE`、`SSL_CERT_FILE` 与 `SSL_CERT_DIR` 按 curl 的方式读取。
- 域名解析是同步的（没有线程）：`--connect-timeout` 与 `--max-time` 不限制解析时间，IPv4 与 IPv6 依次尝试。
- `.curlrc` 与 `.netrc` 读取 `$HOME` 中的。未启用宿主模式时 curl 是镜像自带的（没有则 exit 127）。

### cpython（`python3.15`、`cpython`、`pip3.15`）

CPython 官方的 WASI 构建，带 zlib、bz2、lzma、sqlite3、decimal 的 C 实现与 OpenSSL 3.5，是一个 abi 为 `wasix-lite` 的程序：一个用于运行脚本的轻量解释器（启动需 0.2 秒），自带 pip（`pip3.15`，自 3.15.2-wp.6 起）。`python`、`python3` 与 `pip` 属于 Pyodide（见下文）。

- **仅限宿主模式**：在容器中运行镜像自带的 `python3.15`，否则以 126 退出。
- **REPL**（3.15.2-wp.4，配合 0.3.2 的宿主模式，其进程的子进程拥有父进程的终端）：终端上的 `python3.15` 是 CPython 的行式 REPL（显示其 banner、`>>>`，^D 退出；不是 PyREPL，它需要 termios，而 WASI 没有）。`PYTHON_BASIC_REPL` 只为 CPython 的 main 设置（由标准库的 `sitecustomize` 设置），不出现在程序的 `os.environ` 中（其子进程的环境中有）；你的环境中已有的值会保留。使用 `-S`、`-E` 或 `-I` 时，或者你自己的 `sitecustomize` 位于 `sys.path` 前面时则不设置：此时会先出现警告。在 `>>>` 处、`input()` 中、等待中（sleep、子进程、套接字）以及计算中（`while True: pass`：求值循环每 1024 次检查进行一次系统调用，宿主模式在那里投递信号）按下 ^C 都会触发 KeyboardInterrupt。
- **进程**：`subprocess`（其子进程通过 `posix_spawn` 启动：与 node 进程的子进程一样是 Pod 中的程序，支持管道、cwd、env、退出码与信号）、`os.system` 与 `os.popen`（容器的 `sh -c`）、`os.posix_spawn`、`os.waitpid` 与 `os.kill`。没有 fork：`pass_fds` 会抛出 `ValueError`，也没有 `os.fork` 和 `multiprocessing`。`preexec_fn` 不会执行（3.15.2-wp.6；之前会抛出 `RuntimeError`），并会发出一次 `RuntimeWarning` 说明这一点。每个进程本身已是一个独立的进程组，这正是多数 `preexec_fn` 用 `setsid` 或 `setpgrp` 要做到的；`os.killpg` 会向该组的进程发送信号（3.15.2-wp.6）。`os.umask` 会保存传给它的掩码（初始为 0o022），但创建文件时不会应用它（3.15.2-wp.6；之前为 `AttributeError`）。
- **套接字**：TCP、UDP、IPv6 与 Unix 套接字（在宿主进程之间；代理程序支持 `host-unix` 时也可与客户机的程序相连）、`select.poll`、`socket.getaddrinfo` 以及经由 Pod 网络的 `ssl`，与 node 进程一样：`urllib` 与 `http.client` 支持 http 与 https URL，以及 `http.server` 的 `HTTPServer`。`ssl` 使用容器在 `/etc/ssl` 下的 CA 文件验证，宿主模式会把 Pod 的 CA 放在那里；`SSL_CERT_FILE` 与 `SSL_CERT_DIR` 按 OpenSSL 的方式读取。
- **线程**（3.15.2-wp.3）：`threading`、`queue`、`concurrent.futures` 的线程池、`socketserver` 的 `ThreadingMixIn` 与 `http.server` 的 `ThreadingHTTPServer`（`python -m http.server`），线程的套接字、子进程与文件与进程共用。每个线程是运行在进程共享内存上的一个 Worker：启动需 50–80 ms，占用页面约 5 MB（Chromium；WebKit 中处于其内存波动范围内），其 8 MiB 的栈位于 1 GiB 内存之内（同时约 120 个线程；更多可用 `threading.stack_size()`）。Ctrl-C 与 `kill` 能在 100 ms 内到达正在 join、锁或队列中等待的脚本（`KeyboardInterrupt`，或 SIGTERM 导致的结束）。启用线程后，程序的每次文件调用都经过其进程的 Worker：WebKit 启动它约需 0.8 秒（不带线程为 0.65 秒），Chromium 与之前相同。不支持 `pthread_exit`、`threading.get_native_id`、`signal.pthread_kill` 或 `sigwait`；没有 `ProcessPoolExecutor` 或 `multiprocessing`（没有 fork）。没有 `compression.zstd`；没有 `pwd`、`grp` 或 `fcntl`。
- **ctypes**（3.15.2-wp.6）没有外部函数接口：CPython 的 WASI 构建没有 `_ctypes`，因为 libffi 没有 WASI 移植。`import ctypes` 可以成功，其类型都可用（`c_int` 等、`Structure`、`POINTER`、按 wasm32 尺寸计算的 `sizeof`）。
  - 加载库会抛出 `OSError`，与库不存在时相同（`CDLL`、`cdll.<name>`；`ctypes.util.find_library` 什么也找不到）。
  - 需要内存或函数的调用同样如此（`addressof`、`cast`、`memmove`、`create_string_buffer`、`CFUNCTYPE` 的回调）。
  - `pythonapi` 的符号会抛出 `AttributeError`。
  - 遇到这些错误会回退的程序可以运行：debugpy 及其 pydevd（VS Code 的 Python 调试器），之前它会在启动器的 `import ctypes` 处停住。之前 `import ctypes` 本身就会失败（`ModuleNotFoundError: _ctypes`）。
- **pip**（3.15.2-wp.6）：CPython 自带的 pip（ensurepip 中的 wheel，pip 26.2.2），位于包的 `site-packages`。`pip3.15 install <name>`（或 `python3.15 -m pip`）经 Pod 的网络从 PyPI 下载，`ssl` 信任其 TLS（见上；自 0.6.0 起在纯宿主 pod 中也是如此）。包的目录是只读的，所以 pip 会安装到用户 site 目录 `~/.local/lib/python3.15/site-packages`：两个命令都把 `PYTHONUSERBASE` 设为 `~/.local`（WASI 构建没有它就没有用户 site 目录）。`--target <dir>` 与 `--user` 都可用，venv 也可以（`python3.15 -m venv .venv`，带自己的 pip：它的 `bin/python` 是指向包中 `python.wasm` 的链接）。只支持纯 Python 的包：带 C 扩展的包没有 WASI 的 wheel，从源码构建又需要编译器。
- 标准库是一个 zip，不含测试、IDLE 与 Tk。你自己的包放在 `PYTHONPATH` 上，或放进用户 site 目录。`sys.platform` 为 `"wasi"`；本地时间为 UTC。

### pyodide（`python`、`python3`、`pip`）

Pyodide 314.0.8，即为 emscripten 构建的 CPython 3.14.2，以 node 程序形式提供：CPython 自己的命令行（`-c`、`-m`、脚本、`-`、`-i`、REPL）、traceback 与退出码；`sys.platform` 为 `"emscripten"`，errno 编号为 emscripten 的（ENOENT 为 44）。

- **它需要 JSPI**（WebAssembly 的 JavaScript Promise Integration）：Chrome 137+、Firefox 153+、Safari 27+。在不支持它的浏览器中，`python` 与 `pip` 会给出说明并以 126 退出。在容器中由镜像的 node 22 以 `--experimental-wasm-jspi` 运行。
- **REPL**：终端上的 `python` 是 CPython 的行式 REPL（显示其 banner、`>>>`，^D 退出；不是 3.13 的 PyREPL，它需要 raw 模式的终端）。语句等待期间（`time.sleep`、子进程、套接字、服务器、`asyncio.run`）按下 ^C 会以 KeyboardInterrupt 中断该等待，与 CPython 的阻塞调用抛出它的方式相同：语句在那里结束并回到提示符（在其他等待中，即 Pyodide 自身的 `run_sync` 等待，例如 `pyodide.http.pyfetch`，会打印 KeyboardInterrupt 而语句继续执行）。在等待输入一行时（`>>>` 处、`input()` 中）以及不等待的计算中（`while True: pass`）按下 ^C，需要 webpod 0.3.2 的宿主模式，信号才能在 Python 读取或计算时到达它；在此之前它只显示为 `^C`（并且在 `>>>` 处按下的 ^C 不会中断下一条语句）。直到 314.0.8-wp.3，在那里按下的 ^C 可能反而让 `python` 以未捕获的 KeyboardInterrupt 结束（对信号的检查落在了 stdin 读取的回调之中）；自 314.0.8-wp.4 起，它是该次读取的 KeyboardInterrupt，在提示符处或 `input()` 中均如此。
- **`sys.executable`** 是 `PATH` 上该命令的启动器（`~/.webpod/bin/python`、venv 的 `bin/python`），VS Code 的 Python 扩展会把它认作解释器（314.0.8-wp.3；之前是包内的 `bin/python.mjs`）。
- **venv 与 pip**：`python -m venv` 是 CPython 的；`pip` 使用 Pyodide 的 micropip 解析依赖，并安装到它运行所在的环境、`--target`、`--prefix`，否则安装到 `~/.local`：支持 PyPI 的纯 Python wheel、Pyodide 构建的二进制包（numpy、pydantic-core 等：来自其锁文件，从 Pyodide 的 CDN 获取并校验 sha256），以及由其 PEP 517 后端构建的纯 Python sdist 与项目（`pip install .`、`-e .`）；不支持 C 扩展或其他平台的 wheel。下载内容缓存在 `~/.cache/webpod-python`。
- **服务器**：基于 node 套接字的 asyncio 服务器（uvicorn、FastAPI、aiohttp、websockets），客户端使用 node 的 TLS 的阻塞套接字（requests、urllib3、redis-py、`http.client`）；基于 node http 服务器的 WSGI 服务器，一次处理一个请求：`flask run`、Django 的 `runserver`、wsgiref、waitress、gunicorn（一个同步 worker）、`python -m http.server`。它们的重载器（`flask run --debug`、`uvicorn --reload`）在程序重启期间保持端口。不支持 TLS 服务器、UDP 或 Unix 套接字。
- **进程**：`subprocess`、`os.system` 与 `os.popen` 运行 Pod 中的程序（node 的 `child_process`）；不支持 `preexec_fn`、`pass_fds` 或进程组。没有线程：`threading.Thread.start` 会抛出 `RuntimeError`，multiprocessing 会失败。

### postgres（`postgres`、`psql`、`pg_dump`）

PGlite 0.6.1（PostgreSQL 19.0），在一个 TCP 端口上提供服务：Pod 中的 psql、pg、Prisma、Drizzle 或 Django 可以像连接 postgres 一样连接它。`postgres -D <dir>` 会自行初始化缺失或为空的数据目录；`-D memory://` 将数据库保存在内存中。

- **所有连接共用一个后端**：它们的事务不会交错执行，一个长事务会阻塞其他所有连接（在事务中等待另一个连接的客户端会永远等待；服务器会在 5 秒后发出警告）。一个会话持有的东西为所有连接共享：`SET`、临时表、`LISTEN` / `NOTIFY`、SQL 的 `PREPARE`。只有一个数据库（`CREATE DATABASE` 创建的数据库无法连接）。无论客户端启动时请求什么，会话始终为 UTF8 与 UTC。
- 扩展为 PGlite 所带的（pgcrypto、hstore、pg_trgm、uuid-ossp 等：`CREATE EXTENSION`）。
- 不支持 Unix 套接字、复制、TLS 或 `pg_hba.conf`：接受任何用户名与密码。它面向 Pod 自身的客户端（使用 `-h '*'` 时，也包括页面局域网中其他 Pod 的客户端）。
- `psql` 是 JavaScript 实现：支持 `-c`、`-f`、stdin 上的脚本、提示符、其输出格式（aligned、`-A`、`-t`、`-x`、`--csv`）、变量、`COPY` 与 `\copy`，以及元命令 `\d`、`\dt`、`\di`、`\dv`、`\ds`、`\dn`、`\du`、`\l`、`\x`、`\i`、`\set` 等；不支持 `\if`、`\gset`、`\o` 或 `\c`。
- `pg_dump` 是 PostgreSQL 19 的，仅支持纯文本格式（没有 `pg_restore`：请用 `psql -f` 恢复）。PostgreSQL 16 自带的 pg_dump 无法导出此服务器。
- 服务器与 `initdb` 声明 800 MB：在手机上（768 MB 预算）服务器单独运行；`psql` 与 `pg_isready`（48）可在为小进程保留的内存中与它并行启动，其他工具则要等待它（见“内存与并发”）。

### valkey（`valkey-server`、`valkey-cli`）

Valkey 9.1.1（也以 `redis-server` 与 `redis-cli` 提供）：Pod 中任何位置的 Redis 客户端都可以连接它的端口。Lua 脚本、streams、阻塞命令、pub/sub 与事务都是 Valkey 自身的实现。

- 与 valkey-server 一样的 RDB 持久化，保存在其工作目录中（`dump.rdb`）；保存会阻塞服务器（没有 fork）。不支持 AOF（`appendonly yes` 会被关闭并给出警告），不支持线程、TLS、集群或复制；日志输出到 stdout。未设置 `maxmemory` 时它会设置为 3 GB（32 位构建）。
- `valkey-cli` 是 JavaScript 实现：支持命令行上的命令、stdin 上的命令、提示符以及其选项（`-h` `-p` `-a` `--user` `-n` `-u` `-r` `-i` `-x` `-e` `-2` / `-3` `--raw`）；不支持其各种模式（`--scan`、`--bigkeys`、`--pipe`、`--cluster`、`--eval`）。

### php（`php`、`composer`）

PHP 8.4.28，基于 php-wasm 3.1.67（WordPress Playground 的构建），可访问 Pod 的文件、环境变量与退出码，并附带 Composer 2.11.3。

- 扩展：bcmath、calendar、ctype、curl、date、dom、exif、fileinfo、filter、gd、hash、iconv、imagick、json、libxml、mbstring、mysqli、mysqlnd、openssl、pcre、PDO、pdo_mysql、pdo_sqlite、Phar、random、Reflection、session、SimpleXML、soap、SPL、sqlite3、standard、tokenizer、xml、xmlreader、xmlwriter、zip、zlib 与 OPcache；不含 intl、xdebug、redis、memcached、pcntl、posix、sockets、sodium、gmp、bz2 或 ftp。
- `php -S` 与 `stream_socket_server` 监听 Pod 的端口；`proc_open`、`exec`、`system` 与 `shell_exec` 运行 Pod 中的程序；`PHP_BINARY` 指向这个 php（Laravel 的 `artisan serve`、Composer 的脚本）。使用 PHP 自己的 ini 默认值（`-c`、`-d` 与 `PHP_INI_SCAN_DIR` 均可用）。
- 与原生 PHP 的差异：不支持 Fibers（启动 Fiber 的脚本会停止，exit 255）；同一个 PHP 进程中的服务器与客户端无法相互访问；`popen()` 只能用于读取；`putenv()` 对子进程不可见；文件锁（`flock`、SQLite 的锁）只在单个进程内有效，因此两个写同一 SQLite 数据库的 PHP 进程不会互斥。
- 其库来自 php-wasm，有些版本较旧（OpenSSL 1.1.1t、libxml2 2.9.10：`SOURCES.md` 中列出了它们）。
- `composer` 可从 Packagist 与 path 仓库安装；vcs 仓库与 dist zip 需要 git 与 unzip，容器中有它们时会在容器中运行。

### duckdb

DuckDB 1.4.3，基于 duckdb-wasm 1.32.0，带 json、parquet 与 icu 扩展，以及 DuckDB 自己的 CLI（其选项、点命令、`~/.duckdbrc`、输出模式）：其输出与原生 CLI 一致。

- 只有一个线程：DuckDB 并行执行的操作会耗时更长。
- 数据库及其 WAL 是 DuckDB 自行写入的文件，与原生一致；它们不会同步到磁盘（不做 fsync）。查询的工作内存受限于一个 WebAssembly 内存能容纳的大小（约 2 GB）：不会溢写到磁盘。
- 本包的进程会像原生 DuckDB 一样锁定数据库（一个 `<db>.lock` 目录）；容器中的原生 `duckdb` 看不到这些锁。
- 远程文件（`https://`、`s3://`）会在首次使用时加载 httpfs 扩展（到 `~/.duckdb/extensions`）；在宿主上，它们需要服务器提供 CORS 头，或使用 Pod 的中继。
- 没有行编辑或历史记录；没有 `.excel`、`.once -e`、`.backup` / `.restore` / `.save`。

### pandoc

pandoc 3.14，由 GHC 的 WebAssembly 后端从其 tag 为 wasm32-wasi 构建，与 pandoc 官方的 wasm 构建方式相同：支持其 reader 与 writer、模板、defaults 文件、citeproc、Lua 过滤器与自定义 Lua writer，数据文件内置于 wasm 中。其输出与原生发行版一致（构建配方的测试：27 个用例，docx、ODT 与 EPUB 均回读验证）。

- 不能运行其他程序：PDF 输出（其引擎是外部程序）、可执行的 `--filter` 以及 Lua 的 `pandoc.pipe` 都会失败（`runInteractiveProcess: unsupported operation`）。没有网络：远程资源不会被获取（给出警告）。没有 `pandoc server` 或 `pandoc lua`（`Features: -server -lua`）。
- 小文档每次运行耗时 0.2–0.4 秒（原生为 0.05 秒）；页面中的首次运行需要编译其 63 MB 的模块，在 Chromium 中额外耗时 0.7 秒，Firefox 中 1.1 秒，WebKit 中 1.3 秒。其内存：几页的文档需要 45–115 MB。
- 在 WebKit（Safari、iOS）上，模块编译后页面多占用约 0.5–0.6 GB（Safari 27.2、iOS 26 与 18.6；Chromium 约 130 MB）：在内存较小的手机上——Pod 本身已经占用 1.4–2 GB——系统可能会终止页面。
- 在容器中只运行镜像自带的 pandoc（`apk add pandoc-cli`），否则 `pandoc` 以 127 退出。

## 命令在哪里运行

在宿主上（宿主模式），按以下顺序：

1. **版本**：启动器所属的包，或最近的 `.webpod/tools.json` 锁定的版本。若该版本不存在，在 integrity 已知时（锁定信息中带有、或注册时提供）立即下载，否则命令以 127 退出。
2. **清单中的容器参数**（git 的 `submodule`、`commit -S`）：命令从一开始就在容器中运行。
3. **宿主无法为 wasm 程序提供的 `needs`**（`stdin`、`net`、`spawn`、`threads`；宿主没有其运行器时的 wasix-lite abi）：从一开始就在容器中运行。需要 JSPI 的程序在浏览器不支持 JSPI 时以 126 退出（容器的 node 也不支持）。
4. **内存**：清单声明了 `memoryMB` 的命令会等待宿主模式的预算（对于小进程，或其保留区）有足够空间，等待过久则以 75 退出（见“内存与并发”）。
5. **运行**：`wasip1` 程序运行在轻量 WASI Worker 上（当启动器需要先做额外工作时——例如下载，或其环境中设置了 `WEBPOD_WASI=0`——则改由宿主 node 进程运行），node 程序作为宿主 node 进程运行。

在容器中（未启用宿主模式，或上述情形之一）：

1. 若 `PATH` 上更靠后有一个不是启动器的同名程序，则运行它：镜像自带的，或 `apk add` 安装的（环境中设置 `WPM_NATIVE=0` 可跳过）。
2. 否则按清单的 `guestRun`：`wasm`（默认）由容器的 node 运行同一个 wasm；`path` 以 127 退出并提示 `jq: this runs in the guest, which has no jq of its own on PATH; install the guest's (apk add jq)`；`none` 以 126 退出并提示 `python3.15: @webpodjs/tool-cpython runs on webpod's host only, ...`。node 程序由容器的 node 运行。
   - 当清单的 `guest` 字段没有说明原因时，这两种提示都会说明命令为什么在容器中运行。容器的 node shim（0.5 镜像中的 agent）通过 `WEBPOD_GUEST_REASON` 传递原因：`jq: this runs in the guest because its directory / is not in a host share (/workspace, /root, /tmp), and the guest has no jq of its own on PATH; cd into a host share, or install the guest's (apk add jq)`。其他原因包括宿主无法运行的情况（`jq's needs (spawn) is not supported in host mode`），以及没有宿主模式的 Pod。

在启用宿主模式的 `node-fast` Pod 中，`WEBPOD_NODE=guest <command>` 会让工具在容器中运行，与 node 的行为相同。从宿主转到容器的命令会产生一个 `fallback` 事件（`pod.hostExec.on("fallback", ...)`），并附带原因。

| 退出码 | |
|---|---|
| 69 | 其包尚未下载，且下载失败（没有网络） |
| 70 | node 程序在产生第一个可见效果之后遇到宿主模式无法处理的情况，因此无法改在容器中重新启动（`docs/host-exec.md`，“`pod.hostExec`”） |
| 75 | 它为等待内存等待了 `hostExec.memoryWaitMs` |
| 126 | 无法在此处运行：仅限宿主模式（CPython）、没有 JSPI（Pyodide）、未启用宿主模式却需要 wasix-lite abi |
| 127 | 其锁定的版本未安装且没有 integrity（请运行 `wpm install`），或者对于 `guestRun: "path"` 的命令，容器没有自己的对应程序（请 `apk add` 安装） |
| 134 | 其 wasm 触发了 trap（`<command>: wasm trap: ...`；在轻量 WASI 运行器上为 SIGABRT） |

## 内存与并发

- **进程**：每个工具进程都是一个宿主进程，同时最多存活 `hostExec.maxProcesses` 个（8 个，手机与小型设备上为 6 个）；更多的进程会等待某个进程结束。由三个工具组成的 shell 管道就是三个进程。
- **内存**：清单声明了 `memoryMB` 的命令在运行期间占用 `hostExec.memoryBudgetMB`（每个 Pod 2048 MB，手机与小型设备上为 768 MB）中相应的份额。放不下的命令会排队等待，先到先得；单独运行的命令总能得到它请求的量，即使超过预算。Node 进程（npm、vite）不做声明：只受 `maxProcesses` 限制。
- **小进程**：声明 64 MB 或更少的进程（`psql`、`pg_isready`、`valkey-cli` 与 `redis-cli`：48）在预算中找不到空间时，会在 `hostExec.memoryReserveMB`（独立于预算之外保留的 128 MB；0：不保留）中启动，只有保留区也满了才会等待。在那里运行的进程不占用预算：一个比整个预算还大的进程只需等待预算中没有其他进程，而无需等待小进程。
- **等待**：超过 `hostExec.memoryWaitMs`（120 秒）后，命令以 75 退出，并提示 `webpod: <command> needs <n> MB of host memory, and host processes' <budget> MB (hostExec.memoryBudgetMB) were taken for 120 s: <n> MB by <k> other processes`（小进程的提示还会加上 `, and the 128 MB kept for small ones (hostExec.memoryReserveMB): <n> MB by <k>`）。
- **服务器在运行期间一直占用其内存**：postgres 的 800 MB、valkey-server 的 144、`php -S` 的 160、Python 服务器的 220。在手机上，一个 postgres 服务器会占满整个预算：`psql` 与 `pg_isready` 可以在保留区中与它并行运行，但 `git` 与 `sqlite3`（96）、`rg` 与 coreutils（112）或 `jq`（128）要等它停止。若想在它运行时使用这些工具，且设备内存足够，可以提高预算：

  ```js
  const pod = await bootPod({ image: "node-fast", hostExec: { node: true, memoryBudgetMB: 1024 } });
  ```

- **每个进程的开销**：轻量 WASI Worker 上的 wasm 程序约 4 MB，宿主 node 进程约 48 MB，另加程序自身的内存。每个工具的模块只编译一次（首次启动时 60 至 150 ms），并由页面中的进程共享。
- **每次启动后包的第一次运行**：它的启动器先在宿主 node 上检查包的文件（见上文“wpm”）：git（解包后 4.6 MB）约多 0.5 s，pandoc（63 MB）约 1 s。之后的运行照旧在轻量 WASI Worker 上启动。

### Chromium 中的大量进程（0.2.5 及更早版本）

在 0.2.5 及更早版本中，只要 Pod 在运行，FS Worker 就会为每个已结束宿主进程的每个会话保留 4 MiB（因为进程留下了一个未完成的等待）：Chromium 的所有 ArrayBuffer 共享同一个上限（约 11 GB），于是在 `node-fast` 上约 900 个宿主进程之后（每个进程三个会话：工作区、`$HOME`、`/tmp`），或在 `node` 上约 2,700 个之后，无法再启动下一个进程（"Array buffer allocation failed"），之后的进程会挂起。每个工具命令都是一个宿主进程：0.2.6 与 0.3.0 会在进程结束时释放其会话，在 `node-fast` Pod 中用 shell 循环执行 1,000 次 `git rev-parse`，在 Chromium、Firefox 与 WebKit 中都能运行到底。

## 为什么 jq、coreutils、git 与 pandoc 在容器中需要镜像自带的程序

容器的 node 是镜像的 node 22，其 V8（12.4）在运行某些 wasm 程序、且其代码被优化之后会崩溃（SIGSEGV）：这是遍历 wasm 栈帧时的一个 bug，已在 node 24 中修复。它会在以下情况触发：jq 处理 3 MB 及以上的 JSON、coreutils 的 `sort` 处理 16 MB 的文件、git 对上百个提交执行 `log -p` 以及 `fsck`、CPython 运行持有数 MB 数据的脚本，以及 pandoc 的 DocBook writer 处理一页的文档。因此在容器中，这些包只运行镜像自带的程序（`guestRun: "path"`；CPython 为 `"none"`），而不运行它们的 wasm：在容器中 `apk add jq git coreutils pandoc-cli` 即可获得容器自己的版本。在宿主上由浏览器的引擎运行它们，不会崩溃。ripgrep 与 sqlite3 在容器中仍运行其 wasm。git、curl 与 CPython 的 abi 为 `wasix-lite`，本来就无法在那里运行：容器的 node 没有 `wasix_32v1`。

## 安全

- wpm 在 Pod 中运行，即作为宿主进程或由容器的 node 运行：它的请求经由 Pod 的网络，受其路由与拒绝规则约束，发往 `npm_config_registry`。
- 每个 tarball 的 sha512 都会与 registry 提供的值核对，并与锁定或注册时的 integrity 核对；不运行任何包脚本；包只解压到它自己的目录下，最多 `WPM_MAX_SIZE` 字节（1 GiB）；不符合 npm 与 semver 规范的名称与版本会被拒绝。
- 工具的 wasm 只能看到其进程的文件与 stdio，别无其他；node 程序与其他宿主进程一样（`docs/host-exec.md`，“Security”）。

## 许可证与源码

- 每个包的 `license`（一个 SPDX 表达式：涵盖程序本身及其捆绑的库），由 `wpm list` 与 `ToolPackage.license` 显示；许可证文本位于其 `licenses/` 中。
- 其 `SOURCES.md` 列出了它的构建来源：每个上游源码（发布 tarball 的 URL 与 sha256，或 git tag 与提交）、webpod-tools 中对应提交的构建配方、工具链（wasi-sdk 34.0、Rust 1.100.1，以及在构建会运行自身 wasm 时使用的 wasmtime 51.0.0），以及每个 wasm 的大小与 sha256。
- 每个版本的完整源码都是 **https://github.com/webpodjs/webpod-tools** 的一个 release，名为 `<tool>-<version>`（`git-2.56.1-wp.1`），包的 `webpod.source` 与 `SOURCES.md` 都链接到它，只要该版本还在 npm 上就会一直保留。其资源 `webpodjs-tool-<tool>-<version>-source.tar`（sha256 见该 release 的 `SHA256SUMS`）包含：
  - `upstream/`：按获取时原样逐字节保存的上游源码（发布 tarball，git tag 则保存为其 `git archive`）。
  - `scripts/tools/`：该版本的构建配方（`build.sh`、`common/` 以及该工具的目录，含其补丁）。
  - `SOURCES.md`。在该 tar 解开的目录中，`TOOLS_CACHE=$PWD/upstream scripts/tools/build.sh <tool> <out>` 只用其中的内容即可重新构建出相同的包。
- git（GPL-2.0-only）与 PHP（GPL-2.0-or-later，php-wasm）是 GPL 许可的。与所有工具一样，它们是独立的包，由 Pod 从 npm 下载，从不属于 webpod 的 Apache-2.0 包；上述 release 即其完整的对应源码。
