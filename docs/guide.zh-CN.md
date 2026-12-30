# webpod 使用文档（用户指南）

[English](guide.md) | [简体中文](guide.zh-CN.md)

本文档介绍如何在 Web 应用中集成和使用 **webpod**，涵盖跨源隔离配置、启动容器、进程与终端控制、文件系统与快照、网络与实时预览、高速 Node.js 宿主执行模式以及 WebAssembly 命令行工具生态。

---

## 1. 环境要求与浏览器支持

### 跨源隔离（Cross-Origin Isolation）

`webpod` 使用 `SharedArrayBuffer` 与 WebAssembly 多线程进行 Worker 间无锁通信和 CPU 仿真，因此宿主页面必须返回以下 HTTP 响应头以开启跨源隔离：

```http
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

使用 `@webpodjs/vite-plugin` 时，插件会在 `vite dev` 和 `vite preview` 阶段自动注入上述响应头。生产环境的 CDN、反向代理与静态托管配置请参阅 [docs/deploy.md](deploy.md)。没有隔离时，`Pod.boot` 以代码 `NOT_ISOLATED` reject，并说明怎样能让页面隔离；嵌入在未隔离的其他站点页面中的应用，可以用 `openIsolated()` 在独立窗口中打开自己（Firefox 和 Safari：[docs/deploy.zh-CN.md](deploy.zh-CN.md)“没有跨源隔离时”）。

### 浏览器兼容性

- **Chromium（Chrome / Edge）**：完整支持（OPFS 同步访问句柄、JSPI、宿主执行模式；自 0.5 起默认开启工作区小文件打包）。
- **Firefox**：完整支持（OPFS；Firefox 153 起支持 JSPI；默认开启工作区小文件打包）。
- **Safari / WebKit（macOS & iOS）**：支持，Safari 与 iOS 上默认开启工作区小文件打包。WebKit 下容器的 CPU 仿真明显较慢，Node.js 场景建议使用宿主执行模式（`node-fast` 镜像并启用 `hostExec`）。WebKit 的存储配额行为有所不同，详见 [docs/deploy.md](deploy.md) 的“Storage”一节。

pod 的磁盘与缓存保存在页面源的 OPFS 中（OPFS 不可用时使用 IndexedDB）。

---

## 2. 安装包与静态资源

一个完整的 `webpod` 运行环境由以下三部分组成，且三者**必须使用相同版本**：

1. **npm 包**：`@webpodjs/sdk`、`@webpodjs/fs-worker`、`@webpodjs/net-worker`，以及按需安装的 `@webpodjs/vite-plugin`、`@webpodjs/react`、`@webpodjs/host-exec`。
2. **仿真引擎**：`webpod-engine-qemu-wasm-<version>.tar.zst`（GPL-2.0 协议，独立分发）。
3. **容器镜像**：内置镜像（`base`、`node`、`node-fast`、`python`，由 [webpod-images](https://github.com/webpodjs/webpod-images) 以相同版本号发布），或通过 `webpod-build` 构建的自定义镜像。

> **提示**：请保持引擎与镜像版本一致。发布的镜像带有与该版本引擎构建绑定的启动快照（Boot Snapshot），pod 启动只需数秒即可从快照恢复，而无需约 20 秒的 Linux 冷启动；引擎构建不匹配时会冷启动。
>
> 在手机与平板上，如果镜像提供了小内存的启动快照（webpod-images 的 `node-fast` 与 `node`：`boot-384m/`，客户机内存 384 MiB 而不是 1 GiB；客户机内存是 pod 占用的大头，而这些设备上页面可用的内存很少），pod 会使用它：SDK 在 `bootSnapshot` 的多个 URL 中选择，应用给出 `memory` 时选与之相同的那个。
>
> 每次启动都会从快照恢复（自 0.5 起，快照在挂载 pod 的数据盘之前拍摄）：首次启动使用快照的数据盘，之后的启动使用 pod 自己的数据盘，保持上次留下的样子，前提是快照已在 pod 的存储中。尚未存有快照的 pod（镜像更新后的首次启动）会使用已缓存的镜像冷启动，并在后台获取快照，供下次启动使用。数据盘的大小必须与快照的相同（2 GiB，即 `bootPod` 的默认值）；大小不同时 pod 冷启动。0.4 及更早版本镜像的快照是在挂载数据盘之后拍摄的：只有 pod 的首次启动能从它恢复。设置 `bootSnapshotResume: "always"`（`bootPod` 的选项，或 `engine.bootSnapshotResume`）后，每次启动都重新使用快照的数据盘恢复：**容器在共享目录（`/workspace`、`$HOME`、`/tmp`）之外对根文件系统的改动会在每次启动时被丢弃**（`apk add`、`npm i -g`、其他位置的文件）。它要求工作区没有 `localPaths`（与宿主进程的要求相同）；有 `localPaths` 时，0.5 的快照以 pod 现有的数据盘恢复，更早的快照则冷启动。

下载方式请参阅 [docs/quickstart.md](quickstart.md) 以及 [docs/deploy.md](deploy.md) 的“Release assets”一节。

---

## 3. 启动一个 pod

### 通过 `@webpodjs/vite-plugin` 启动（推荐）

```js
// vite.config.js
import { defineConfig } from "vite";
import webpod from "@webpodjs/vite-plugin";

export default defineConfig({
  plugins: [
    webpod({
      engine: "/path/to/engine-dist",
      images: {
        "node-fast": "/path/to/images/node-fast",
      },
      hostExec: true,
    }),
  ],
});
```

```js
import { bootPod, preview } from "virtual:webpod";

const pod = await bootPod({
  image: "node-fast",
  id: "my-workspace", // pod 的持久化存储：刷新后使用同一 id 即为同一个 pod
  hostExec: { node: true },
});
```

`bootPod` 会自动接好引擎、FS 与网络 Worker、镜像，以及（启用 `hostExec` 时）执行源。

### 直接使用 `@webpodjs/sdk`

按名称使用内置镜像（`base`、`node`、`node-fast`、`python`）时，应用无需托管任何文件（0.8.2 起）：pod 运行在 SDK 的执行源（`Pod.defaultExecutionOrigin`，webpodexec.top）中，那里有 SDK 当前版本的引擎、Worker 和镜像，并像 `bootPod` 一样带着启动快照在那里启动该镜像：

```ts
import { Pod } from "@webpodjs/sdk";

const pod = await Pod.boot({ image: "node-fast", persist: "my-workspace" });
await pod.exec("git", ["--version"]);
```

应用给出的选项优先于镜像的（`memory`、`engine.bootSnapshot`、`engine.fs` 的 `init` 字段、`tools` 等），`executionOrigin` 可指定自己的执行源（[deploy.zh-CN.md](deploy.zh-CN.md)，“执行源”）。

要让 pod 运行在应用页面中，需要自行托管引擎、Worker 与镜像，并传给 `Pod.boot`：

```ts
import { Pod, fsWorker, netWorker } from "@webpodjs/sdk";

const pod = await Pod.boot({
  persist: "my-workspace",
  memory: "1GiB",
  engine: {
    manifestUrl: "/webpod/engine/engine-manifest.json",
    fs: () =>
      fsWorker("/webpod/fs-worker/worker.js", {
        podId: "my-workspace",
        imageUrl: "/webpod/images/node/root.erofs",
        manifestUrl: "/webpod/images/node/root.erofs.wpim",
        workspace: {},
      }),
    net: netWorker("/webpod/net-worker/worker.js"),
  },
});
```

引擎选项（启动快照、日志、超时）、宿主执行模式与执行源的说明见 [packages/sdk/README.md](../packages/sdk/README.md) 与 [docs/deploy.md](deploy.md)。

### 客户机就绪之前（`waitFor: "host"`）

`Pod.boot` 默认在客户机启动完成后才返回。传入 `waitFor: "host"` 后，只要 pod 自身这一侧就绪（FS Worker 与工作区、net Worker、宿主进程）就会返回，引擎在后台继续启动。这样编辑器可以在 Linux 启动完成之前就显示文件树，并启动宿主进程（`node`、`npm`、Node 扩展宿主）：

```js
const pod = await bootPod({ image: "node-fast", hostExec: { node: true }, waitFor: "host" });
pod.guestState; // "booting"
await pod.fs.readdir("/workspace"); // 立即可用：由 FS Worker 提供
const server = pod.spawn("node", ["server.js"], { cwd: "/workspace/app" }); // 立即可用：宿主进程
const git = pod.exec("git", ["status"]); // 等 guest 就绪后在 guest 中运行
await pod.ready.guest; // guest 已就绪：pod.guestState 为 "ready"
```

客户机就绪之前，需要客户机的操作会等待它：工作区以外路径的 `pod.fs`、在客户机中运行的进程（node、npm、npx 以及 wpm 工具以外的命令，后者由镜像对其 `PATH` 的清单路由到宿主：见 [host-exec.zh-CN.md](host-exec.zh-CN.md) 的“客户机就绪之前”；以及带 `pty` 的进程）、快照。连接只有客户机才能提供服务的端口会被直接拒绝（`ECONNREFUSED`）。如果客户机没能启动，`pod.ready.guest` 以 `Pod.boot` 本来会抛出的错误 reject，`pod.guestState` 变为 `"failed"`，所有需要客户机的调用都以同一错误 reject；工作区与宿主进程继续可用，直到 `pod.dispose()`。等待中的调用本身没有超时，需要时请让 `pod.ready.guest` 与自己的超时竞争（race）。详见 [design/staged-boot.md](design/staged-boot.md)。

**工作区优先**（`waitFor: "workspace"`）：FS Worker 一旦提供工作区（以及由它提供时的 `$HOME` 和 `/tmp`），`Pod.boot` 就返回，早于 net Worker 和宿主进程。在慢速网络上，net Worker 的下载不再与 FS Worker 的下载争抢带宽，因此编辑器的文件树会更早出现：10 Mbit/s 下约早 1.4 s，2 Mbit/s 下约早 6 s，而宿主进程就绪的时间与 `"host"` 大致相同。工作区上的 `pod.fs` 立即可用，包括 `watch`。进程、`pod.net` 和 `pod.tools` 会等待 `pod.ready.host`，在此之前 `pod.hostExec.status.node` 为 `"starting"`。在此期间启动的进程会在宿主阶段完成后才开始运行；在那之前它的 `runner` 为 `undefined`。

```js
const pod = await bootPod({ image: "node-fast", hostExec: { node: true }, waitFor: "workspace" });
await pod.fs.readdir("/workspace"); // 立即可用
pod.hostExec.status.node; // "starting"
await pod.ready.host; // 宿主进程、pod.net：与 waitFor "host" 之后相同
```

如果宿主阶段失败（net Worker 没能启动），`pod.ready.host` 以该错误 reject；等待它的进程和连接，以及 `pod.ready.guest`，也以同一错误 reject。工作区继续可用，因此应用可以提示“终端不可用”，同时保留编辑器。0.5 之前的执行源无法以这种方式启动：`Pod.boot` 会立即以 `UNSUPPORTED` reject（消息以 `UNSUPPORTED: waitFor "workspace":` 开头），此时可以改用 `waitFor: "host"` 启动。

### 把 Pod 共享给另一个页面（`pod.share`）

页面可以让另一个页面驱动它启动的 Pod：同一批进程、客户机、工作区和端口，而不是第二个 Pod。页面里 iframe 中的编辑器，或页面打开的窗口里的编辑器，就可以直接在这个 Pod 上工作。`pod.share({ allow })` 返回一个 share，把它的 `port` 用 `window.postMessage` 交给那个页面；那边 `Pod.attach(port)` 得到一个和其他 Pod 一样的 `Pod`。attach 的页面不启动任何东西，不持有 Pod 的存储，也不需要跨源隔离。

`allow` 列出另一个页面可以做的事；其他都不共享，调用会以 `EACCES` 失败。检查在 Pod 运行的地方进行：

| `allow` | |
|---|---|
| `fs` | `true`：`pod.fs`；`"read"`：只有读操作和 `watch` |
| `spawn` | `pod.spawn` 与 `pod.exec`（宿主进程、终端、`ipc`）；`kill` 和 `resize` 只能用于该页面自己启动的进程 |
| `net` | `pod.fetch`、`pod.net.connect`、`expose`、`webSocket` |
| `console`、`hostExec`、`attachGuest`、`snapshots` | 客户机控制台；`hostExec.enabled` 与 `addTree`；`attachGuest()`；快照 |

Pod 的配置和状态、`hostExec.status` 及其事件、监听端口总是可见。销毁 Pod 和删除它的存储永远不共享：attach 得到的 Pod 的 `dispose()` 只是断开。port 本身就是权限：只把它发给你要发的窗口，并以那个页面的源作为 `targetOrigin`。

一个 share 只给一个页面；每多一个页面就再 share 一次。那个页面离开时（dispose 它的 Pod、关闭、导航走、崩溃，或进入往返缓存），它启动的进程收到 `SIGHUP`，和关掉终端一样（`onDetach: "kill"` 发送 `SIGKILL`，`"keep"` 让它们继续运行）。`share.revoke()` 结束一个 share，dispose Pod 会结束它所有的 share；之后 attach 得到的 Pod 的调用以 `DISPOSED` 失败。

本页面的 iframe：

```ts
const share = pod.share({ allow: { fs: true, spawn: true, net: true } });
share.on("detach", () => console.log("编辑器离开了"));
iframe.contentWindow!.postMessage({ type: "webpod-pod" }, "https://code.example.com", [share.port]);

// iframe 中（https://code.example.com）：
addEventListener("message", async (e) => {
  if (e.source !== parent || e.origin !== "https://app.example.com" || e.data?.type !== "webpod-pod") return;
  const pod = await Pod.attach(e.ports[0]);
  await pod.exec("npm", ["test"], { cwd: "/workspace/app" });
});
```

本页面打开的窗口（WebDSH 的“在 WebCode 中打开”）：窗口加载完成前发给它的 port 会丢失，所以由窗口先打招呼，再收 port：

```ts
// 共享方页面（https://app.example.com）
const editor = "https://code.example.com";
const win = window.open(`${editor}/?attach=1`, "_blank");
addEventListener("message", function onHello(e) {
  if (e.source !== win || e.origin !== editor || e.data?.type !== "webpod-hello") return;
  removeEventListener("message", onHello);
  const share = pod.share({ allow: { fs: true, spawn: true, net: true } });
  win!.postMessage({ type: "webpod-pod" }, editor, [share.port]);
});

// 它打开的窗口（https://code.example.com/?attach=1）
const app = "https://app.example.com";
addEventListener("message", async function onPod(e) {
  if (e.source !== window.opener || e.origin !== app || e.data?.type !== "webpod-pod") return;
  removeEventListener("message", onPod);
  const pod = await Pod.attach(e.ports[0]);
  // ...
});
window.opener?.postMessage({ type: "webpod-hello" }, app);
```

`window.opener` 受 `Cross-Origin-Opener-Policy` 影响。两个页面不同源时，任何一方都不能发送 `same-origin`，否则打开的窗口拿到的 `opener` 是 `null`。共享方页面可以发送 `same-origin-allow-popups` 或不发送。被打开的窗口 attach 不需要跨源隔离，可以不用 `same-origin`。Chromium 可以改用 `Document-Isolation-Policy` 隔离任一页面，这样会保留 opener。share 的 port 不能经 `BroadcastChannel` 传递。

执行源中的 Pod 由执行源的 frame 共享，attach 的页面直接和那个 frame 通信。由于那个 frame 是共享方页面的 iframe，share 的寿命不超过共享方页面。0.8.0 之前的执行源不能共享（`UNSUPPORTED`）。往返缓存、`shareTabs` 等细节见 [design/pod-share.md](design/pod-share.md)。

在页面卸载或销毁容器时，请调用 `await pod.dispose()` 以确保未落盘的 OPFS 与工作区数据安全刷写。

Pod 首次从镜像的启动快照启动后不久，dispose 可能需要约 20 秒：它会存储快照的 RAM，使 Pod 下次启动时能够恢复而不必冷启动。Pod 空闲后（启动后 10–20 秒）也会自行存储，此后的 dispose 很快。如果不想等待，可以让 dispose 在后台完成（`void pod.dispose()`）。在此期间若在本页面或其他标签页中再次启动同一 Pod，这次启动不会等待存储：dispose 会在一秒内停止存储并释放该 Pod，那次启动可能为冷启动。`pod.dispose({ deleteStorage: true })` 不会存储它。

---

## 4. 运行进程与交互终端

### 执行单次命令（`pod.exec`）

```ts
const res = await pod.exec("node", ["-e", "console.log(process.version)"], {
  cwd: "/workspace",
  env: { NODE_ENV: "development" },
});

console.log(res.code, res.stdout, res.stderr);
```

`pod.exec` 默认对每个输出流最多缓存 16 MiB（`maxBuffer`），超出时进程会被终止，`exec` 以 `ENOBUFS` 拒绝。对于输出量极大的命令，可传入 `{ truncate: "tail" }` 仅保留末尾输出。

### 流式进程与伪终端 PTY（`pod.spawn`）

```ts
const proc = pod.spawn("sh", ["-l"], {
  cwd: "/workspace",
  pty: { cols: 80, rows: 24 },
});

// 读取输出流或写入标准输入
const reader = proc.stdout.getReader();
const writer = proc.stdin.getWriter();

// 调整终端尺寸或发送信号
await proc.resize({ cols: 100, rows: 30 });
await proc.kill("SIGINT");

const { code, signal } = await proc.exit;
```

没有被读取的输出流只保留最后 `outputBuffer` 字节（默认 1 MiB）；请在进程运行期间读取输出，或使用 `pod.exec`。

---

## 5. 文件系统、持久化与快照

每个 pod 包含三层存储结构：

| 挂载点 | 底层存储 | 行为说明 |
|---|---|---|
| `/`（根文件系统） | 只读 EROFS 镜像，以数据盘作为 overlay 的可写上层 | 镜像按块通过 HTTP Range 懒加载并缓存在 OPFS 中；对 `/` 下任意位置的写入都落在数据盘上 |
| `/data`（数据盘） | 以 OPFS 分块存储的 ext4 块设备 | 跨刷新持久化，每个 pod `id` 一个 |
| `/workspace`（共享工作区） | 基于 9P 的共享卷（OPFS） | 页面（`pod.fs`）与容器/宿主进程均可直接读写，支持变更监听与多标签页共享 |

### 文件读写示例

```ts
await pod.fs.mkdir("/workspace/src", { recursive: true });
await pod.fs.writeFile("/workspace/src/index.js", "console.log('hi');\n");
const content = await pod.fs.readFile("/workspace/src/index.js", "utf8");
const entries = await pod.fs.readdir("/workspace/src");
```

批量写入大量文件时（例如导入模板），建议传入 `{ durable: false }` 并在写入完成后调用一次 `await pod.fs.sync()`，或者使用 SDK 的 `importTar` / `exportTar`：

```ts
import { exportTar, importTar } from "@webpodjs/sdk";

const tar = await new Response(exportTar(pod.fs, "/workspace")).blob();
await importTar(other.fs, tar, "/workspace");
```

要跟踪变更（例如编辑器的文件树、构建），可以用 `pod.fs.watch`，它按批调用监听函数。`/workspace` 和宿主共享目录（`/root`、`/tmp`）大约每 30 ms 最多送出一批，无论变更来自页面、客户机进程、宿主进程还是其他标签页。`exclude` 可以排除不需要的路径，例如依赖目录。其中的 glob 相对于被监视的路径，与 VS Code 的 `files.watcherExclude` 一致：

```ts
const watcher = await pod.fs.watch("/workspace", (events) => {
  for (const { type, path } of events) console.log(type, path); // "create" | "modify" | "delete" | "overflow"
}, { recursive: true, exclude: ["**/node_modules/*/**", "**/.git/objects/**"] });
await watcher.close();
```

### 快照保存与恢复

```ts
// 为数据盘与 /workspace 创建快照
await pod.snapshot("after-install");
await pod.snapshots.list(); // 另有 delete(name)、export(name)、import(file, name?)

// 恢复：用该快照重新启动 Pod
const restored = await bootPod({ image: "node-fast", id: "my-workspace", fs: { restore: "after-install" } });
```

快照与拍摄时的镜像绑定：在其他镜像上恢复会被拒绝。

### 列出与删除 pod

pod 的存储会一直留在浏览器中，直到被删除。`Pod.listStorage` 列出有存储的 pod：它们的 id、此刻是否有标签页在使用，以及（传入 `sizes: true` 时）大约占用多少字节。`Pod.deleteStorage` 删除一个 pod 的存储：数据盘、工作区、主目录、快照和 pod CA。之后用这个 id 启动会从空开始。pod 正在使用中时（在本页或其他标签页中）它会拒绝（`EBUSY`），除非传入 `wait: true`。请先 dispose 该 pod。对于在执行源中运行过的 pod（`hostExec`），请传入它启动时使用的同一个 `executionOrigin`：

```ts
import { Pod } from "@webpodjs/sdk";

const pods = await Pod.listStorage({ sizes: true }); // [{ id: "my-workspace", inUse: false, bytes: 52428800 }, ...]
await pod.dispose();
await Pod.deleteStorage("my-workspace"); // { removed: ["webpod-pods/my-workspace", "webpod-ws/my-workspace", ...] }
```

`pod.dispose({ deleteStorage: true })` 一次完成这两步：先 dispose 该 pod，再在它运行的地方删除它的存储。

源中各 pod 共享的内容不属于任何一个 pod，`Pod.deleteStorage` 不会删除它们：镜像和快照的缓存，以及为所有 pod 只保存一份的 wpm 工具包（[tools.zh-CN.md](tools.zh-CN.md)“文件与 PATH”）。`Pod.listSharedStorage` 列出这些工具包（`{ name, version, integrity, bytes, lastUsed, inUse }`），传入 `sizes: true` 时还给出缓存的字节数；`Pod.deleteSharedStorage` 删除工具包（`tools: true`，或它们的 integrity），此刻有标签页在用的除外。包被删除的 pod 会在下次运行其命令时重新下载它。两者都像上面一样接受 `executionOrigin`：

```ts
const shared = await Pod.listSharedStorage({ sizes: true }); // { tools: [{ name: "@webpodjs/tool-cpython", bytes: 22300000, inUse: false, ... }], imageChunks, snapshotChunks }
await Pod.deleteSharedStorage({ tools: true }); // { removed: ["sha512-..."], inUse: [] }
```

### 浏览器清除的存储

浏览器可能在应用没有要求的情况下清除 pod 的存储。Safari 的跟踪防护会删除跨站执行源的存储，其中的每个 pod，至多每小时一次（见 [docs/deploy.zh-CN.md](deploy.zh-CN.md) 的“执行源中的存储”），用户也可能清除某个站点的数据。此后 pod 会以空的状态启动，如同新的 pod。在 Safari 和 iOS 上，在与应用不同站点的执行源中启动的 pod（默认的 `webpodexec.top` 就是这样）每个页面会就此警告一次；位于应用子域名上的执行源（`Pod.allowSameSiteExecutionOrigin`）中的 pod 则会保留。为了把这种情况与首次启动区分开，应用页面会在它自己的 localStorage 中记下它启动的每个 pod 的存储所在的位置：执行源，或者页面自己的源。

之后的某次启动如果发现 pod 的所有存储都是新的，就会把 `pod.backend.storage.lost` 设为 `{ since, seen }`：这份存储最初被记下的时间，以及上一次启动找到它的时间（自 epoch 起的毫秒数）。它还会通过 `engine.onLog` 记录一条警告，没有 `engine.onLog` 时使用 `console.warn`。请告知用户，而不是只显示一个空项目：

```ts
import type { FsEphemeral } from "@webpodjs/sdk";

const lost = (pod.backend as { storage?: FsEphemeral | null }).storage?.lost;
if (lost) showNotice(`浏览器清除了这个项目的文件（上次打开于 ${new Date(lost.seen).toLocaleString()}）。`);
```

- 每次发现 pod 的存储全部是新的启动，`pod.backend.storage.fresh` 都为 true，首次启动也是如此。只有发现存储已丢失的那一次启动会报告 `lost`，之后的启动都是正常启动。
- 记录按 pod 的 `persist` 名称保存，没有时按它的 id 保存。`Pod.deleteStorage` 和 `pod.dispose({ deleteStorage: true })` 会删除这条记录，因此下一次启动是首次启动。对于 `persist` 名称与 id 不同的 pod，请把该名称作为 `caKey` 传给 `Pod.deleteStorage`。
- 临时 pod 从不被记录。
- 清除应用自身站点的数据时，这些记录也会一起被清除，因此在页面中运行的 pod 此时不会被报告。

### 往返缓存中的页面

浏览器可能把用户离开的页面冻结后保留在往返缓存（back/forward cache）中，以便用户点“后退”时立即显示。iOS Safari 会把页面的 Worker 连同它们打开的 pod 存储（Web Lock 和 OPFS 句柄）一起冻结，于是同一 pod 的另一个页面无法启动（`pod "..." is already open in another tab or worker`），直到结束 Safari。因此，当页面进入往返缓存时（`persisted` 为真的 `pagehide`），pod 会主动释放：

- 它的宿主进程结束；
- 它的 FS Worker 关闭 pod 的存储并被终止；
- pod 拒绝之后的调用（`DISPOSED`）。

执行源的 iframe 会收到自己的 `pagehide`，同样如此。页面恢复时（`persisted` 为真的 `pageshow`），pod 已被 dispose，并发出 `released` 事件；随后页面重新加载，从而重新启动 pod，除非某个监听器调用了 `preventDefault()`：

```ts
pod.on("released", (event) => {
  event.preventDefault(); // 保留页面原样：自行重新启动 Pod
  void bootAgain();
});
```

当另一个页面持有 pod 的存储时，正在启动的页面会先等待最多 3 s，以防那个页面仍在释放。若之后存储仍被持有，启动会以 `EIO` 失败；若持有者也没有应答，错误信息会说明原因：旧版 SDK 的页面留在往返缓存中，或是被冻结的标签页。请关闭那个标签页或结束浏览器，然后重新加载。纯宿主 pod 则会改为在内存中使用工作区，并给出说明同样原因的警告。

### 临时 pod

用 `ephemeral: true` 启动的 pod 不保留任何东西。它的数据盘、工作区和主目录都在内存中，pod 被 dispose 或页面关闭后即消失。它不持有锁，所以即使 id 相同，每个标签页也会得到各自独立的 pod，`Pod.listStorage` 也永远不会列出它。适合用于嵌入和一次性沙箱。镜像和启动快照的下载仍会进入源级共享缓存，因此同一镜像的下一个 pod 启动更快；`ephemeral: { cache: false }` 会把这些也留在内存中，这样完全不会向浏览器存储写入任何内容。`maxBytes` 限制工作区和主目录各自最多能存放的数据量，超出后写入会以 `ENOSPC` 失败：

```ts
const pod = await bootPod({ image: "node-fast", ephemeral: { maxBytes: 512 << 20 } });
```

更多关于配额管理、工作区小文件打包与 IndexedDB 回退的细节，请参阅 [docs/design/storage.md](design/storage.md)。

---

## 6. 网络与服务实时预览

### 出站网络（Egress）

默认情况下，容器及宿主进程的 HTTP(S) 与 WebSocket 流量会通过浏览器原生 `fetch()` / `WebSocket` 透明发出，并由每个 pod 独立的 CA 证书完成 TLS 拦截与信任。对于已开放 CORS 的源（如 npm、PyPI）可开箱即用。

如需访问未开放 CORS 的站点或使用原始 TCP/UDP 协议，可配置 CORS 代理或 L4 中继：

```ts
const pod = await bootPod({
  image: "node-fast",
  network: {
    corsProxy: "https://cors.example.com",
    relay: {
      url: "wss://relay.example.com/v1/connect",
      getToken: () => myBackend.relayToken(), // 或固定的 token
    },
  },
});
```

若运行不可信代码，建议设置 `mode: "none"` 并配置显式白名单路由（详见 [docs/deploy.md](deploy.md) 的“Guest networking”一节）。

### 入站预览（`pod.net.expose` 与 `pod.fetch`）

可将容器内或宿主执行进程监听的任意 TCP 端口暴露为可嵌入 `<iframe>` 的预览地址，或在页面中直接发起请求：

```ts
// 在独立预览源上暴露 5173 端口，供 iframe 加载
const url = await pod.net.expose(5173, preview);

// 直接从宿主页面调用容器内 HTTP 接口
const resp = await pod.fetch("http://localhost:5173/api/health");

// 撤销该端口的预览：其 URL（包括已打开的预览）返回 503，与未暴露的 pod 相同；其他端口的预览不受影响
pod.net.unexpose(5173);
```

要列出 pod 中进程正在监听的端口，并在端口打开或关闭时得到通知（例如 IDE 的端口转发），可以使用 `pod.net.listening()` 和 `pod.net.on("listen" | "close")`：

```ts
// 新的监听函数会先收到所有已经打开的端口，然后是之后的每次变化
const off = pod.net.on("listen", ({ port, address, runner, pid, command }) => showPort(port, command));
pod.net.on("close", ({ port }) => hidePort(port));
const open = await pod.net.listening(); // [{ port: 5173, address: "::", runner: "host", pid: 32770, command: "node ..." }]
```

连接 pod 中服务器的 WebSocket：`pod.net.webSocket(url, protocols?, { headers }?)`，接口与浏览器的 WebSocket 相同（页面自己的 `WebSocket` 连不到 pod 的回环地址）：

```ts
const ws = pod.net.webSocket("ws://localhost:8000/socket");
ws.binaryType = "arraybuffer";
ws.onmessage = (e) => console.log(e.data);
ws.onopen = () => ws.send("hello");
```

`pod.fetch` 与 `pod.net.webSocket` 共用 pod 的 Cookie 存储 `pod.net.cookies`：pod 中服务器设置的 Cookie（`Set-Cookie`）会像浏览器那样发回给它（按主机和端口、路径、过期时间；`Secure` 的只发往 `https://localhost`），在 `Pod` 对象存在期间一直保留。浏览器的 `fetch()` 做不到这一点：`Cookie` 和 `Set-Cookie` 不允许页面设置或读取，所以 `Response` 上也没有。用 Cookie 登录客户端的服务器（登录地址返回一个 Cookie）通过 pod 也能像在浏览器标签页中一样工作。`pod.fetch` 不跟随重定向：3xx 就是它的结果。

宿主进程的端口总会上报。客户机中进程的端口需要一个能监视监听套接字的 agent（带 `listen-watch` 的镜像），并且只在有函数监听这些事件时才会监视。

默认情况下每个预览运行在各自独立的预览源（Preview Origin）上：容器内页面无法访问宿主应用的 DOM、Cookie 或 OPFS 存储，客户端路由看到的也是容器服务的原始路径（详见 [docs/deploy.md](deploy.md) 的“Previews and isolation”一节）。

在 Firefox 中，如果预览页面上有尚未结束的流式响应，预览每次重新加载时控制台都会输出 `Failed to load ''. A ServiceWorker intercepted the request and encountered an unexpected error.`。开发服务器的实时重载就是这样的响应（`EventSource`）。只要页面离开由 Service Worker 提供的流式响应，Firefox 就会输出这条信息，并没有出错。

---

## 7. 高速 Node.js（`hostExec`）与 Wasm 工具（`wpm`）

### 宿主执行模式（Host Exec，实验性）

容器内的 x86-64 仿真兼容性极高，而 Node.js 依赖安装与构建工具在浏览器自身的 JavaScript 引擎上运行要快得多。使用 `node-fast` 镜像并开启 `hostExec: { node: true }` 后：

- `node`、`npm`、`npx`、`pnpm`、`yarn`、`corepack` 以及常见前端框架与工具链（Vite、Next.js、Angular、Astro、Nuxt、SvelteKit、Gatsby、Jest、Vitest、Prisma、TypeScript）会在独立执行源（Execution Origin）的宿主 Web Worker 中运行。
- 常见原生插件会自动加载对应的 WebAssembly 替代实现（如 `esbuild`、`rollup`、`rolldown`、`lightningcss`、`@swc/core`、`better-sqlite3`、`sqlite3`、`sharp`、`oxlint`、`oxfmt` 等）。
- 遇到不支持的功能时，会自动透明回退到 Linux 容器内执行。

完整选项、安全隔离与和原生 Node.js 的差异请参阅 [docs/host-exec.md](host-exec.md)。

### 安装 WebAssembly 命令行工具（`wpm`）

`node` 与 `node-fast` 镜像预装了 `wpm`，一个面向 WebAssembly 命令行工具（npm 上的 `@webpodjs/tool-<name>`）的小型包管理器。启用宿主执行模式时，这些工具运行在浏览器自身的 WebAssembly 引擎上，而不是仿真 CPU 上：

```sh
# 在容器终端中执行：
wpm install git ripgrep jq sqlite
wpm install pyodide     # Python 3.14 + pip + uvicorn/FastAPI/Flask/Django
wpm install cpython     # 启动迅速的 CPython 3.15 脚本解释器
wpm install postgres    # PostgreSQL (PGlite) 服务与 psql 客户端
wpm install valkey      # Valkey/Redis 服务与 CLI
wpm install php duckdb curl pandoc
```

也可以通过 SDK 的 `pod.tools.install("git")` 以编程方式安装，用 `bootPod({ tools })` 在启动时注册（首次使用时下载），或在项目 `.webpod/tools.json` 中锁定工具版本。详见 [docs/tools.zh-CN.md](tools.zh-CN.md)。

---

## 8. React 组件套件（`@webpodjs/react`）

`@webpodjs/react` 提供开箱即用的 UI 组件与 Hooks：

- `<PodProvider boot={...} preview={...}>`：管理容器生命周期并提供上下文。
- `<PodTerminal />`：基于 xterm.js 的交互式终端，在 PTY 上运行命令（默认 `sh`）；需在应用中引入一次 `@xterm/xterm/css/xterm.css`。
- `<PodPreview port={3000} />`：沙箱化的预览 iframe，等待端口可连接后再加载。
- `<PodFileTree root="/workspace" />`：实时同步指定目录的文件树组件。
- `usePod()` / `useProcess()`：获取当前容器、以及进程输出与退出状态的 Hooks。

完整应用范例可参考 [webpod-examples](https://github.com/webpodjs/webpod-examples) 仓库中的 `mini-ide`（迷你在线 IDE）与 `agent-sandbox`（AI Agent 代码执行沙箱）。
