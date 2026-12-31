# 部署 webpod 应用

[English](deploy.md) | [简体中文](deploy.zh-CN.md)

webpod 应用就是静态文件：页面、引擎和各 Worker 的构建、pod 镜像。主机需要提供的只是几个响应头和 Range 请求。

## 响应头

页面必须是跨源隔离的（`SharedArrayBuffer`：引擎的内存及其环形缓冲区）：

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

请使用 `require-corp`，而不是 `credentialless`：Safari 不支持 `credentialless`。这样每个子资源都必须同源、启用 CORS，或带有 `Cross-Origin-Resource-Policy: cross-origin`；Worker 及其脚本继承该策略，因此也要用同样的两个响应头提供它们。使用 `@webpodjs/vite-plugin` 时，`vite dev` 和 `vite preview` 已经会发送这两个头。

| 主机 | 方法 |
|---|---|
| Netlify、Cloudflare Pages | 一个 `_headers` 文件：先写 `/*`，然后缩进写这两个头 |
| Vercel | `vercel.json`：`{ "headers": [{ "source": "/(.*)", "headers": [{ "key": "Cross-Origin-Opener-Policy", "value": "same-origin" }, { "key": "Cross-Origin-Embedder-Policy", "value": "require-corp" }] }] }` |
| nginx | `add_header Cross-Origin-Opener-Policy same-origin always; add_header Cross-Origin-Embedder-Policy require-corp always;` |
| Caddy | `header { Cross-Origin-Opener-Policy same-origin; Cross-Origin-Embedder-Policy require-corp }` |
| GitHub Pages（不能自定义响应头） | SDK 的 `coi-serviceworker.js`：在启动前调用 `ensureCrossOriginIsolation({ serviceWorkerUrl: "/coi-serviceworker.js" })`，它会注册该 service worker 并重新加载一次；注册 `coi-serviceworker.js?preview` 来代替预览 worker（每个作用域只能有一个 worker），并在它旁边提供 `preview-serviceworker.js` |

在控制台中检查：`crossOriginIsolated === true`。

请通过 **HTTP/2 或 HTTP/3** 提供这些资源，并使用会按优先级调度响应的服务器（Cloudflare 以及大多数 CDN 都会）：pod 的客户机下载（引擎、镜像、启动快照）以低优先级进行，宿主进程的文件（node 的库、npm 的树、node Worker 的脚本）以高优先级进行。这样在慢速网络上宿主进程会先启动，而客户机就绪的时间与之前相同（Chromium，10 Mbit/s：第一个宿主进程在启动后 11 秒运行，此前为 37–41 秒）。在 HTTP/1.1 上，优先级的作用很小。自建的服务器只有在其套接字中待发送的数据很少时才能按优先级调度：请把 `TCP_NOTSENT_LOWAT` 设得较低（Linux 上 `net.ipv4.tcp_notsent_lowat = 16384`，Cloudflare 就是这样设置的）。否则已经排进套接字的低优先级数据会先发出：在 2 Mbit/s 的链路上，FS Worker 的 21 KB 镜像清单在引擎的数据之后等了 11 秒。

**两个大文件带有 gzip 副本**（自 0.5 起），首次打开时会改为获取它们：引擎的客户机包（`engine/webpod-guest.data.gz`：22.2 MB 中的 5.9 MB，位于引擎的 dist 中，并在其 `engine-manifest.json` 中列为 `dataGzip`），以及宿主进程使用的 npm 只读树（`host-exec/tree.bin.gz`：17.1 MB 中的 4.0 MB）。CDN 会压缩文本，但不压缩 `application/octet-stream`，因此在浏览器支持 `DecompressionStream` 时，引擎和 SDK 会获取这些副本并边下载边解码（只读树直接解码进它的 `SharedArrayBuffer`）。请按原样提供它们，使用 `application/octet-stream`（或 `application/gzip`），**不要带 `Content-Encoding`**：浏览器解码后交出的副本不会被采用，文件本身会被重新获取。没有副本时会直接获取文件本身（只读树在其副本返回 404 之后）。`vite build` 会随 `hostExec.tree` 写出只读树的副本；以其他方式提供 host-exec 时，可用 `gzip -9 -k tree.bin` 生成，或使用 vite 插件的 `gzipCopy`，后者还会把只读树的大小写进 gzip 头，页面因此无需多一次复制即可解码。在 10 Mbit/s 下（HTTP/1.1，Chromium），首次打开一个带宿主进程的 `node-fast` Pod 下载了 64.2 MB（原为 93.5 MB），第一个宿主进程在 49 s 时运行（原为 71 s），客户机在 53 s 时就绪（原为 76 s）。

### 没有跨源隔离时

pod 需要 `SharedArrayBuffer`（它的引擎和宿主进程），因此需要一个跨源隔离的运行位置：页面本身，或执行源的 iframe。没有这样的位置时，`Pod.boot` 会在下载任何东西之前立即 reject，错误为 `WebPodError`，代码 `NOT_ISOLATED`（0.6.0 起；此前为 `UNSUPPORTED`），其消息说明在当前浏览器中为什么不行，以及怎样能让页面隔离。`isolationStatus()` 无需启动即可给出同样的信息：`{ isolated, engine, version, embedded, frameIsolation, reason }`（`engine` 为 `"chromium"`、`"firefox"`、`"webkit"`（iOS 上的所有浏览器）或 `"unknown"`；`embedded`：页面位于 iframe 中；`frameIsolation`：在此页面下执行源的 iframe 能否被隔离）。

| 应用页面 | Chromium（Chrome、Edge） | Firefox、Safari |
|---|---|---|
| 顶层页面，带 COOP 和 COEP（或 `ensureCrossOriginIsolation()`） | 已隔离 | 已隔离 |
| 顶层页面，不带它们 | pod 在页面中：发送这两个头；在执行源中：由 iframe 自己的 `Document-Isolation-Policy` 隔离（137 及以后） | 发送这两个头 |
| 位于未隔离页面的 iframe 中（嵌入在其他站点页面中的组件） | pod 在页面中：应用页面发送 `Document-Isolation-Policy: isolate-and-require-corp`；在执行源中：同上，已隔离 | **应用发送什么都无法让它隔离**：在独立窗口中打开它 |

`openIsolated(url?, target?)` 在独立窗口中打开 `url`（默认：页面自身），需要在用户点击时调用（弹窗拦截），浏览器拦截时返回 `false`。该窗口是顶层页面，由它自己的 COOP 和 COEP 头隔离（请在那里发送它们）。它与原 iframe 断开（没有 opener），存储也不是原 iframe 的：浏览器按顶层站点对 iframe 的存储分区，因此那里的 pod 有自己的文件，看不到嵌入应用中的文件。

```js
import { Pod, isolationStatus, openIsolated } from "@webpodjs/sdk";

try {
  pod = await Pod.boot({ ... });
} catch (e) {
  if (e.code !== "NOT_ISOLATED") throw e;
  show(e.message); // 怎样能让页面隔离
  if (isolationStatus().embedded) button.onclick = () => openIsolated(); // “在新标签页中打开”：顶层的应用
}
```

没有隔离的 pod（单线程引擎、不用共享内存的宿主进程）不在 WebPod 之内：[design/noiso.md](design/noiso.md) 说明了它们需要什么，在有需求之前暂且搁置。自定义 `backend`（`@webpodjs/sdk/testing` 的 `createMemoryBackend()`）在任何地方都能启动。

## `vite build` 的产物

```
dist/index.html, dist/assets/... the app
dist/webpod-sw.js preview service worker (pod.net.expose), scope: the app
dist/webpod/v<version>/engine/        engine build (engine-manifest.json, .wasm, .data, ...)
dist/webpod/v<version>/fs-worker/, net-worker/ Workers (worker.js, pkg/*.wasm)
dist/webpod/v<version>/host-exec/     host processes' Worker and npm's tree.bin (hostExec)
dist/webpod/v<version>/images/<name>/ pod images, unless copy: { images: false }
```

service worker 必须留在应用的根路径（它的作用域必须包含页面）。`.wasm` 必须以 `application/wasm` 提供（用于流式编译）。

`<version>` 是所安装的 `@webpodjs/sdk` 的版本，与 webpodexec.top（`/webpod/v<version>/`）相同，所以每个新版本都有新的路径。
- **永久缓存**：某个发布版本的 `fs-worker/`、`net-worker/` 和 `host-exec/`，它们在该路径下永不改变（`Cache-Control: public, max-age=31536000, immutable`）。对于版本与 SDK 相同的已安装包，`vite preview` 会发送这个响应头。npm 只读树（`host-exec/tree.bin`）的 URL 带有其内容哈希（`?<hash>`），所以 `host-exec/` 的规则对它同样安全。
- **重新验证**：其余文件。`engine/` 和 `images/` 是你自己的目录，新的引擎或镜像构建会在同一路径下改变它们；HTML 同样需要重新验证。

## 镜像

一个镜像包括 `root.erofs`（磁盘）、`root.erofs.wpim`（它的块清单），可选的 `root.erofs.wpz`（同样的块经过 deflate 压缩，大约是原大小的三分之一，存在时优先读取它）、`root.erofs.prefetch.json`（启动剖析）和 `boot/`（启动快照）。FS Worker 通过 HTTP Range 请求按需读取磁盘，对照清单校验每个块，并将其缓存到 OPFS 中，所以主机只需要支持 Range（所有静态主机和对象存储都支持），别无其他要求。镜像很大（node：175 MB，打包后 60 MB）：把它们在 CDN 上托管一次，而不是放进每次构建，并为应用的源配置 CORS：

```
Access-Control-Allow-Origin: https://app.example
Access-Control-Expose-Headers: Content-Range, Content-Length
```

（只含单个范围的 `Range` 是 CORS 安全列表中的请求头：不会触发预检。）然后让 pod 指向它：

```js
await bootPod({
  image: "node",
  fs: { imageUrl: "https://cdn.example/images/node/root.erofs", manifestUrl: "https://cdn.example/images/node/root.erofs.wpim" },
});
```

文件通过清单按内容寻址：可以永久缓存它们，新镜像发布到新的路径下。启动快照（`webpod-build snapshot`，`docs/design/snapshot.md`）放在镜像旁边的 `boot/` 中，使用同样的 CORS 头：`boot.json`、`devstate.bin`，以及 `ram.img` / `data.img` 的 `.wpim` 和 `.wpz`（原始文件是稀疏文件，只作后备）。其他 guest 内存的变体放在它旁边（`boot-384m/`：`webpod-build snapshot --ram 384` 写出的是 `boot/`，再把它移到那里，webpod-images 的 `build.sh` 对镜像的 `boot-variants` 就是这样做的）：把它们都传入（`boot: [".../boot/", ".../boot-384m/"]`），SDK 会选与 `memory` 相同的那个，未给出时在手机或平板上选内存最小的那个。它们与引擎构建绑定：每个新引擎都要重新制作，并将其 URL 与镜像的一起传入（`bootPod({..., boot: "https://cdn.example/images/node/boot/" })`）。pod 每次启动都会从它恢复（0.5 的快照在挂载 pod 的数据盘之前拍摄）：首次启动使用快照的数据盘，之后的启动使用 pod 自己的数据盘，其大小必须与快照的相同（`webpod-build snapshot --data`，默认 2 GiB，与 `bootPod` 的 `dataSize` 相同；大小不同时冷启动），前提是快照已在 pod 的存储中。镜像的快照更新后的首次启动，会使用已缓存的镜像冷启动，并以低优先级在后台获取新快照，供下次启动使用。如果镜像的 `build.json` 中有 `shares`（`node-fast`：`["webpod-home", "webpod-tmp"]`，即宿主进程的 `$HOME` 和 `/tmp`），它的启动快照是带着这些 9P 设备制作的：要把它们交给它的 FS Worker（`init.shares`；`bootPod` 会这样做），否则快照无法恢复（SDK 会在日志中说明），pod 将冷启动。

## 发布资产

每个发布版都带有全部预构建、相互匹配的组件，分布在两个标签同为 `vX.Y.Z` 的 GitHub 发布中：webpodjs/webpod 的（`scripts/release/build-assets.sh`、`.github/workflows/release.yml`）和 [webpodjs/webpod-images](https://github.com/webpodjs/webpod-images) 的（它的 `release.sh`），后者基于前者构建，其启动快照绑定到前者的引擎。直到 0.3.2，webpodjs/webpod 的发布中也包含镜像和 npm 只读树，其 `release.json` 和 `SHA256SUMS` 也涵盖它们：这时下面的 `images` 就是 `base`。

| 资产 | 发布 | 内容 |
|---|---|---|
| `webpod-engine-qemu-wasm-X.Y.Z.tar.zst` | webpod | 引擎 dist（`engine-manifest.json` 及其列出的文件；自 0.5 起包括客户机包的 gzip 副本 `webpod-guest.data.gz`，以及恢复时改为加载的 ROM 包 `webpod-guest-roms.data` 及其 gzip 副本和加载器）。QEMU-Wasm 采用 GPL-2.0 许可，与 Apache-2.0 许可的各个包分开分发 |
| `webpodjs-<package>-X.Y.Z.tgz` | webpod | npm 包：`@webpodjs/sdk`、`react`、`vite-plugin`、`fs-worker`、`net-worker`、`abi` |
| `webpodjs-host-exec-X.Y.Z.tgz` | webpod | `@webpodjs/host-exec`（自 0.2.0 起）：宿主进程的 node Worker，只打包，不发布到 npm |
| `release.json`、`SHA256SUMS` | webpod | 索引（引擎构建 id、各个包）和校验和 |
| `webpod-image-<name>-X.Y.Z.tar.zst` | webpod-images | 内置镜像（`base`、`node`、`node-fast`、`python`）：`root.erofs`、`.wpim`、`.wpz`、`image.json`、`build.json` 和 `boot/`（针对本发布版引擎的启动快照）。`node-fast`（自 0.2.0 起）是用于宿主进程的 `node`（`docs/host-exec.md`） |
| `webpod-npm-tree-X.Y.Z.bin` | webpod-images | 宿主进程使用的 npm 只读树（`hostExec.tree`，自 0.2.0 起）：node 镜像自带的 npm，自 0.3.0 起包括它的 corepack，自 0.3.2 起包括它的 yarn 1。请把它的 gzip 副本以 `tree.bin.gz` 的名字放在旁边（见上文） |
| `images.json`、`SHA256SUMS` | webpod-images | 索引（引擎构建、各镜像、每个启动快照绑定的引擎、只读树的 npm 版本）和校验和 |

```sh
v=X.Y.Z   # 某个发布版的版本号：https://github.com/webpodjs/webpod/releases
base=https://github.com/webpodjs/webpod/releases/download/v$v
images=https://github.com/webpodjs/webpod-images/releases/download/v$v   # 0.3.2 及以前：images=$base
curl -LO "$base/webpod-engine-qemu-wasm-$v.tar.zst" && curl -L "$base/SHA256SUMS" | sha256sum --ignore-missing -c
curl -LO "$images/webpod-image-node-$v.tar.zst" && curl -L "$images/SHA256SUMS" | sha256sum --ignore-missing -c
mkdir -p webpod/engine webpod/images/node
tar --zstd -xf webpod-engine-qemu-wasm-$v.tar.zst -C webpod/engine
tar --zstd -xf webpod-image-node-$v.tar.zst -C webpod/images/node
```

让 `@webpodjs/vite-plugin` 指向这些目录（`webpod({ engine: "webpod/engine", images: { node: "webpod/images/node" } })`），或按上文所述把它们上传到 CDN：引擎使用页面的响应头（同源，或 CORS 加 `Cross-Origin-Resource-Policy: cross-origin`），镜像使用 CORS 和 Range。请使用同一版本的引擎和镜像：启动快照只能在制作它的那个引擎构建上恢复（`images.json` 中写明了是哪个）；换用其他引擎时，首次启动是冷启动。发布流程见 `docs/contributing/release.md`。

## 客户机网络

默认情况下，客户机（guest，pod 中仿真的 Linux）的 HTTP(S) 请求通过浏览器的 `fetch()` 发出（HTTPS 由 pod CA 拦截，代理程序会把该 CA 安装到客户机的信任库中，因此 `curl`、npm、pip 和 git 无需额外参数），WebSocket 升级则通过浏览器的 `WebSocket` 发出。这样只能访问允许应用源的服务器（CORS）。请求带的是浏览器的 `User-Agent`，而不是客户机中工具（`curl`、`pip` 等）的：Chromium 从不发送页面设置的 User-Agent，而在 Firefox 和 Safari 中设置它会让每个请求都需要预检；CORS 代理路由会传递客户机的 User-Agent。所有这些都通过 `network` 配置（`bootPod({ network })` 或 `Pod.boot({ network })`；参考：`packages/net-worker/README.md`）。

这些请求来自应用的页面，因此也能访问应用自身的源（同源：无需 CORS 即可读取响应；从不发送 cookie）、`localhost` 和用户的本地网络，并且带有应用的 `Origin`。WebSocket 完全不受 CORS 限制。目前没有内置过滤：运行不受信任代码的 pod 应使用 `mode: "none"`，并为它可以访问的每个主机配置一条路由（webpod-examples 的 `agent-sandbox`），信任应用 `Origin` 的服务也不应只依赖它。

### CORS 代理和中继

对于没有 CORS 的服务器（软件包注册表、git 托管、大多数 API），部署 CORS 代理；对于原始 TCP 和 UDP（数据库、SSH、基于 SSH 的 git、发往指定服务器的 DNS），部署 L4 中继。两者都接受由你的后端为其已认证用户签发的令牌（`docs/design/relay-protocol.md` 的“Issuing tokens”），因此只有你的应用的用户才能使用它们。

| 部署方式 | 方法 |
|---|---|
| Cloudflare（两者） | [webpod-edge](https://github.com/webpodjs/webpod-edge)：使用它的 Deploy to Cloudflare 按钮，或在其检出目录中执行 `npm ci && npx wrangler secret put RELAY_SECRET && npx wrangler secret put CORS_SECRET && npm run deploy`；在它的 `wrangler.toml` 中设置 `ALLOWED_ORIGINS`。不支持 UDP（Workers 没有 UDP 套接字）。 |
| 自托管中继 | `webpod-relay serve --listen 0.0.0.0:8790 --secret-env WEBPOD_RELAY_SECRET`（`crates/webpod-relay`，其中有 `Dockerfile`），放在 TLS 终结器后面以提供 `wss://`；支持 TCP 和 UDP |
| 自托管 CORS 代理 | `webpod-cors-proxy --listen 0.0.0.0:8791 --secret-env WEBPOD_CORS_SECRET --allow-origin https://app.example`（`crates/webpod-cors-proxy`） |

两者都会在 DNS 解析后拒绝私有、回环、链路本地和元数据地址（SSRF；`docs/design/relay-protocol.md` §5）。`--allow-private` 解除这一限制，仅用于开发机；令牌的 `allow` 声明可以缩小单个用户能访问的范围。

```js
await bootPod({
  image: "node",
  network: {
    corsProxy: { url: "https://edge.example", token }, // the client adds /v1/fetch
    relay: { url: "wss://edge.example/v1/connect", getToken: () => fetch("/api/relay-token").then((r) => r.text()) },
    routes: [
      { host: "npm.example.com", via: "cors-proxy" }, // a private registry (Authorization)
      { host: "github.com", protocol: "tls", via: "relay" }, // HTTPS tunnelled end to end (git)
      { host: "8.8.8.8", ports: 53, protocol: "udp", via: "relay" }, // DNS to a chosen server
    ],
  },
});
```

公开的软件包无需代理即可用 npm 和 pip 安装：默认情况下，npm 和 PyPI 的注册表（`registry.npmjs.org`、`registry.yarnpkg.com`、`pypi.org`、`files.pythonhosted.org`）通过 `fetch()` 访问，并带有 `stripHeaders: "non-safelisted"`，即只发送 CORS 安全列表中的请求头。这些注册表对简单请求回应 `Access-Control-Allow-Origin: *`，但拒绝包管理器自己的请求头（`npm-session`、`Cache-Control` 等）会触发的预检。其他所有请求头都会被丢弃，包括 `Authorization`：对于私有包或 `npm publish`，请把注册表路由到 CORS 代理（`{ host: "registry.npmjs.org", via: "cors-proxy" }`；你的路由优先）。其他拒绝预检的源也可以在 `via: "fetch"` 路由上使用同样的选项。

有中继时，原始 TCP 和 UDP 默认走中继（`ssh`、`psql`、`nc`）；DNS 仍由 pod 处理（假 IP，使 HTTP 路由继续有效），除非有路由把 53 端口发往别处。`mode: "none"` 关闭这些默认行为：只有路由中的主机可以访问，适合运行不受信任代码的沙箱。

有中继时，pod 还能查询 A 和 AAAA 以外的 DNS 记录（SRV、TXT、MX、CAA 等：`mongodb+srv://` 连接字符串、`dig -t txt`、宿主进程中的 `dns.resolveSrv`）：网关通过中继以 TCP 上的 DNS 向 `network.dns.upstream`（默认 `9.9.9.9:53`，Quad9）查询这些记录，并缓存应答（按其 TTL，最长 5 分钟；无数据的应答最长 1 分钟）。A 和 AAAA 记录仍是 pod 自己的（假 IP），会从应答中去掉。中继的目标策略必须允许访问上游的 53 端口（`webpod-relay` 和 Cloudflare 中继默认允许；令牌的 `allow` 列表必须包含它，`docs/design/relay-protocol.md` §5）；如果被拒绝，查询会立即失败（SERVFAIL；宿主进程中为 ESERVFAIL，设置 `WEBPOD_NODE_TRACE=1` 可看到原因）。它遵循路由，因为它本身就是一条到上游的 TCP 连接：拒绝它的规则（`{ host: "9.9.9.9", via: "deny" }`、一条 `*` 规则），或者 `mode: "none"` 且没有把它发往中继的路由，都会关闭这一功能。隐私：查询的名称会发给中继的运营方和上游解析器，后者看到的是中继的地址，而不是用户的地址。`network.dns: false` 让这些查询留在 pod 内（没有这类记录，与没有中继时相同）。

端到端隧道传输的 TLS（`protocol: "tls", via: "relay"`）会对照客户机的公共根证书校验，而不是 pod CA。OpenSSL 客户端通过 `SSL_CERT_DIR` 在 `/etc/webpod/certs` 中找到它们，代理程序在为系统证书包建立索引后会设置该变量（`SSL_CERT_FILE` 只指向 pod CA，这样每次启动只解析一个证书，而不是整个证书包，在仿真下约为 1.7 秒）。只读取 `SSL_CERT_FILE` 而不读取 `SSL_CERT_DIR` 的客户端只信任 pod CA，在这类路由上会失败：请为它指定完整的证书包（Debian 和 Alpine 上为 `/etc/ssl/certs/ca-certificates.crt`）。

开发时可以在本机运行中继（`cargo run -p webpod-relay -- serve --listen 127.0.0.1:8790 --secret-env WEBPOD_RELAY_SECRET`）；使用 `@webpodjs/vite-plugin` 的 `devRelay` 时由开发服务器签发令牌（`bootPod({ network: { relay: devRelay } })`，见 webpod-examples 的 `agent-sandbox`），否则用 `webpod-relay token --secret-env WEBPOD_RELAY_SECRET --sub dev` 签发。切勿在构建出的页面中包含令牌或密钥。

### pod 之间互相通信

同一页面中 `network.lan` 相同的 pod 可以通过主机名以任何协议互相访问（`psql -h db`、`curl http://api:8000`），每个 pod 都有一个由其 `hostname` 派生的稳定地址。`lan: { name, allow: ["db:5432"] }` 限制一个 pod 能打开的连接，例如只允许某个代理的 pod 访问一个服务。这类流量不会离开页面。

## 预览与隔离

预览（`pod.net.expose`、`<PodPreview>`）是客户机提供、显示在 iframe 中的页面。它们在哪里运行，决定了它们能访问什么。

**默认情况下**（自 0.2.0 起），它们运行在 SDK 自己的预览源上：`relay` 默认为 `Pod.defaultPreviewRelay`，即 `https://{id}.webpodsandbox.top/v<version>/preview-relay.html`（`DEFAULT_PREVIEW_RELAY`，webpodjs/webpod-sandbox），每个预览一个源，位于一个独立的站点上，任何应用都可以嵌入，详见下文；自 0.3.0 起，预览位于该源的根路径。把 `Pod.defaultPreviewRelay`（或 `relay`）设为你自己的预览源，或设为 `false` 让预览运行在应用的源上。SDK 的未发布构建（`VERSION` 为 0.0.0，webpodsandbox.top 不提供它）默认使用应用的源。

**在独立的预览源上**（`pod.net.expose(port, { relay })`，或 vite 插件的 `previewOrigin`）。应用在一个隐藏的 iframe 中嵌入该源的中继页面，并把一个 `MessagePort` 交给它；中继注册预览源自己的 service worker，后者通过该端口把预览请求传回应用，再由应用的 net Worker 从 pod 中提供响应。在每个预览一个源的情况下（中继的主机名中含 `{id}`，默认即如此），预览位于该源的根路径 `https://<id>.webpodsandbox.top/`；在多个预览共享的预览源上，预览位于 `<preview origin>/__webpod/<podId>/<port>/`（见下文“预览中的路径”）。客户机的页面运行在预览源上，因此无法访问应用的 DOM、pod 或令牌，也无法访问它的存储（OPFS 中保存着 pod 磁盘和每个 pod 的拦截 CA）。中继只接受其 `webpod-preview.json` 中列出的应用源，而应用只打开它在该中继上注册过的 pod 的端口。

预览源是一个提供单个目录的静态主机：

| 文件 | |
|---|---|
| `preview-relay.html`、`preview-relay.js`、`preview-serviceworker.js` | 来自 `@webpodjs/sdk/dist` |
| `webpod-preview.json` | `{ "hosts": ["https://app.example.com"] }`：可以使用它的应用源 |

每个文件都要带上这些响应头：`Cross-Origin-Embedder-Policy: require-corp` 和 `Cross-Origin-Resource-Policy: cross-origin`（由跨源隔离的应用嵌入），以及 `Content-Security-Policy: frame-ancestors https://app.example.com`（同样的源）。如果这些文件不在源的根路径，`preview-serviceworker.js` 还需要 `Service-Worker-Allowed: /`：在每个预览一个源的情况下，中继为整个源注册该 worker，以便在根路径提供预览（没有这个头时，worker 只作用于文件所在的目录，预览保留前缀，并在控制台中给出警告）。带 `previewOrigin: { url, hosts }` 运行 `vite build` 会写出该目录（`dist-preview/`，附带一个供 Netlify 和 Cloudflare Pages 使用的 `_headers` 文件）；应用随后使用 `relay: "<url>preview-relay.html"`。

- **使用另一个站点**，即另一个可注册域名下的主机名（为 `app.example.com` 使用 `example-usercontent.com`），而不是应用的子域名：子域名共享为父域设置的 cookie，并且属于同站。
- **每个预览一个源**：在中继 URL 中加入 `{id}`（`https://{id}.preview.example-usercontent.com/preview-relay.html`），并在每个子域名上提供相同的文件（通配符 DNS 和证书）。SDK 为每个 pod 和端口用一个随机 id 替换 `{id}`，保存在应用源的 localStorage 中：用 `persist` 启动的 pod 按该名称保存这些 id，因此重新加载后其预览得到同样的源（其他 pod 的 id 每次启动都是新的）。页面在暴露预览期间持有这些 id（Web Lock），因此同一个持久 pod 的第二个标签页在此期间会得到它自己的 id。这样每个预览源只服务一个 pod：应用只打开该 pod 的端口，因此一个 pod 的页面无法访问另一个 pod 或其预览。别人不知道这些名称，而且浏览器按嵌入站点对 iframe 的 service worker 进行分区，所以多个应用共享的域名可以接纳其中任何一个（`{ "hosts": ["*"] }`、`frame-ancestors *`）。如果该域名在公共后缀列表（Public Suffix List）上，预览的 cookie 也会相互隔离。
- **不含 `{id}` 时，一个预览源服务应用的所有 pod**：任何 pod 提供的页面都能访问在该源上预览的每个 pod 的每个端口（通过与它同源的中继 iframe），可以操纵它们的预览，并在共享的 service worker 中替它们作答。
- 无论哪种情况，客户机的页面都与它自己的中继 iframe 同源：它可以注销该源的 service worker，但这只会破坏它自己的预览。
- `<PodPreview>` 会对预览源上的预览启用沙箱（`@webpodjs/react` 的 `PREVIEW_SANDBOX`：允许脚本、同源、表单、模态框、弹出窗口、下载，但不允许顶层导航），因此客户机的页面无法把应用页面导航走；SDK 的中继 iframe 只有 `allow-scripts allow-same-origin`。你自己的 iframe 也可以使用同样的 `sandbox`。
- **只能在 iframe 中使用**：浏览器按顶层站点对嵌入的跨站 iframe 的 service worker 进行分区，所以预览 URL 在应用的 iframe 中可用，在单独的标签页中打开则不可用。
- **开发**：带 `previewOrigin: true` 的 `vite dev` 和 `vite preview` 在同一主机的下一个端口上提供预览源（应用在 `:5173` 时为 `http://localhost:5174`）。这是另一个源，因此客户机的页面无法访问应用的 DOM 或存储，但属于同一站点：不同端口之间共享 cookie。所有预览共享这个源，因此它们都在前缀之下。

### 预览中的路径

无论预览在哪里运行，客户机的服务器看到的都是它自己提供的路径。客户机页面在 `location` 中看到什么，则取决于预览在哪里运行：

- **每个预览一个源的根路径**（自 0.3.0 起；中继的主机名中含 `{id}`，因此默认也是如此）：`location.pathname` 就是客户机的路径，与直接打开其服务器时相同。客户端路由（react-router、vue-router、Next.js、SvelteKit）能够匹配它，重新加载和深层链接都能正常工作，页面设置的 `Path=/` cookie 只作用于该预览。除了 `/__webpod/`（pod 其他端口的 `/__webpod/<podId>/<port>/`，以及 WebSocket 垫片）和任意目录下中继的四个文件名（`preview-relay.html`、`preview-relay.js`、`preview-serviceworker.js`、`webpod-preview.json`）之外，所有路径都属于客户机，这样其他 SDK 版本的中继也能在那里加载。
- **在前缀之下**：在多个预览共享的预览源上（主机名中不含 `{id}`，例如 `vite dev` 下的 `previewOrigin: true`）以及应用的源上（`relay: false`），预览位于 `<scope>__webpod/<podId>/<port>/`。service worker 在客户机看到路径之前会去掉前缀，但 `location.pathname` 保留它，因此客户端路由会看到一个它没有对应路由的路径（应用的 404 页面，或服务端渲染后的水合不匹配），除非把前缀作为它的 base：单页应用的 `createBrowserRouter(routes, { basename })` 或 vue-router 的 `createWebHistory(base)`，取值为 `location.pathname.match(/^.*\/__webpod\/[^/]+\/\d+/)?.[0]`。服务端渲染框架（react-router 的框架模式、Next.js、Nuxt）使用它们自己的 base 渲染，并不知道这个前缀：请在每个预览一个源的方式下展示它们。
- **Cookie**：预览源上的预览是应用的跨站 iframe，因此其页面的 cookie 遵循浏览器的第三方 cookie 策略（Firefox 按应用的站点分区保存，Chromium 只保存 `Partitioned` 的，Safari 一概不保存）。客户机的 `Set-Cookie` 永远不会到达浏览器（service worker 的响应不能设置 cookie），浏览器的 cookie 也不会到达客户机。
- **响应头字节**：响应头的值和原因短语会按客户机发送时的样子到达预览页面，每个字节对应一个字符，与浏览器 `fetch()` 中的表现一致（原始 UTF-8，例如 `Content-Disposition` 的 `filename="..."`，按 latin1），页面请求头的值也以其字节到达客户机。Chromium 的 service worker 会转换经过它的内容：在 Chromium 预览中，这样的值或状态文本会变成其字符的 UTF-8（0x80 及以上的字节变成两个字节），而请求头的字节到达 worker 时被按 UTF-8 解码（不是 UTF-8 时则为空）。`pod.fetch` 以及 Firefox 和 Safari 的预览保留原始字节。

**在应用的源上**（`relay: false`；0.2.0 之前的默认值）：预览 service worker 在应用自己的源下提供预览（`<scope>__webpod/<podId>/<port>/`），显示在不带 `sandbox` 的 iframe 中。客户机在那里提供的任何内容，包括 HTML 和脚本，都以应用的身份运行：

- 它可以通过 `window.parent` 访问应用：应用的 DOM、pod（`pod.exec`、文件），以及中继和 CORS 代理的 `getToken` 回调；
- 它可以读写该源的 cookie、localStorage、IndexedDB 和 OPFS：pod 磁盘、工作区，以及每个 pod 的拦截 CA（证书和私钥，`webpod-net/*.ca.pem`）；
- 它可以在 service worker 中把自己注册为另一个 pod 的预览的所有者。

因此这样的预览与应用本身一样受信任。在 pod 中运行不受信任的代码没有问题（代码留在客户机中，`pod.fetch` 或 `pod.exec` 只是把字节交给页面），但把它提供的内容显示在应用源上的预览中则不行。预览不受信任代码的应用（代理的 Web 服务器、用户的项目）应使用预览源；无论显示什么预览，签发中继和 CORS 代理令牌时都应使用范围窄的 `allow` 列表和较短的有效期。

## 执行源

`Pod.boot({ executionOrigin })` 让 pod 运行在应用页面以外的地方：一个隐藏的、跨源且跨源隔离的 iframe，位于一个独立的站点上（执行源，即 SDK 的 `exec-frame.html`）。引擎、FS 和 net Worker 以及与客户机代理程序的连接都在那里运行：引擎与 FS Worker 共享内存，而内存无法跨源共享。应用页面保留一个 API 相同的 `Pod`，它通过一个 `MessagePort`（控制通道）转发每个调用；热路径（9P、磁盘的环形缓冲区、控制台和代理程序通道）留在 iframe 内部。预览和 `pod.fetch` 不受影响：应用把它们的端口交给 iframe 中的 net Worker。

它带来的好处：在 pod 所在位置运行的一切（SDK 的 Worker、宿主进程以及 npm 安装的代码）拥有的是执行源的权限，而不是应用的权限。它无法读取应用的 OPFS、IndexedDB、Cache Storage、cookie 或 DOM，也无法访问应用的 BroadcastChannel；它的请求不会带上应用的 cookie；应用除了控制通道上的应答之外不接受它的任何东西。客户机也不能访问应用的源：iframe 会在应用自己的 `network.routes` 之后为它添加一条 `deny` 路由（要允许访问，请显式为它添加路由）。而且应用自己的 CSP 不再需要 `'wasm-unsafe-eval'`：它的页面中不编译任何 wasm。

```js
const pod = await Pod.boot({
  executionOrigin: "https://exec.example-sandbox.net/sdk/exec-frame.html",
  engine: {
    // Paths on the execution origin: its own copies.
    manifestUrl: "/engine/engine-manifest.json",
    // The Workers as data (the arguments of fsWorker() and netWorker()): created there.
    fs: { url: "/fs-worker/worker.js", init: { podId: "app", imageUrl: "/images/node/root.erofs", manifestUrl: "/images/node/root.erofs.wpim", dataSize: 2 ** 31 } },
    net: { url: "/net-worker/worker.js", options: { onLog } },
    onLog,
  },
  network: { relay: { url: "wss://relay.example/v1/connect", getToken } },
});
```

- **函数无法跨源传递。** `engine.fs` 和 `engine.net` 以数据形式给出（`{ url, init, options }`、`{ url, options }`；顶层启动也接受这种形式）。回调 `engine.onLog`、`engine.onConsole`、各 Worker 的 `options.onLog` 和 `network.relay.getToken` 留在应用中，通过控制通道调用。其他任何函数（`createWorker`、`loadManifest`、`fsWorker()` 附件、`prepared`、`blocks`、`mounts`、自定义 `backend`）都会以 `UNSUPPORTED` 被拒绝，并说明应该改传什么。
- **URL** 在执行源中解析（由其页面解析；镜像 URL 由 FS Worker 相对其脚本的 URL 解析）：Worker 脚本必须属于执行源（Worker 与其页面同源）。镜像和启动快照可以放在带 CORS 和 `Cross-Origin-Resource-Policy: cross-origin` 的 CDN 上；此时 iframe 的 CSP 必须在 `connect-src` 中列出它们（boot.json 由页面获取，镜像块由 FS Worker 获取）。
- `pod.backend` 是一个 `RemoteBackend`：包含 `config`、`agent`、`bootedFrom`、`storage`、`timeline`（`refreshTimeline()`）、`snapshots`、`snapshotMemory()`、`caCertificate()`、`exited`，以及 `host`，它是引擎启动时所用内容（`boot`、`devices`、`manifest`）的副本：`PodHost` 本身位于 iframe 中。
- **每个 `executionOrigin` URL 一个 iframe**，由用它启动的 pod 共享，随最后一个 pod 一起移除。同一 LAN（`network.lan`）上的 pod 必须共享它：与该 LAN 其他 pod 不在同一位置的 pod 会被拒绝（`EINVAL`）。
- **iframe 停止响应**（崩溃、内存耗尽、被导航走）会使其 pod 失败：20 秒无应答后，它们的调用和流以 `ENGINE_UNAVAILABLE` 拒绝（按页面可见且应用主线程空闲的时间计算：页面隐藏和应用的长任务都不计入）。
- **页面离开**（重新加载、关闭）：iframe 同样会收到 `pagehide`，FS Worker 在那时刷新数据，与顶层页面中相同。
- **主线程繁忙。** 引擎和各个 Worker 不在主线程上运行，但 SDK 与客户机 agent 和引擎（QMP）通信的一侧，运行在启动 pod 的页面的主线程上：使用 `executionOrigin: false` 时（对于没有 `hostExec` 的 pod，未设置 `executionOrigin` 时也是如此）就是应用自己的页面。那里的长任务（大型应用的启动，例如 IDE 的 workbench 解析和执行数 MB 的脚本）会把每个应答都推迟到它结束之后。客户机在此期间继续运行，但启动或启动快照的恢复要依次等待许多应答，会被拖慢同样长的时间。它们的期限（QMP 命令和恢复的各个步骤为 30 秒，agent 的 hello，hello 之后 60 秒）既不计页面隐藏的时间，也不计主线程繁忙的时间：长任务会让期限顺延，长任务期间到达的应答会先于落在其中的期限处理（真正超时的错误信息会说明页面隐藏或繁忙了多久）。因此繁忙的页面只会拖慢 pod 的启动，不会使它失败。在会把跨站 iframe 放进独立进程的浏览器中（站点隔离：桌面版 Chromium 和 Firefox），执行源会让 pod 拥有自己的主线程：页面负载重的应用应在执行源中启动 pod（使用 `hostExec` 时默认如此）。在其他浏览器中（Safari；Android 上的 Chrome 只隔离部分站点），iframe 与页面共用主线程：请在应用的繁重工作开始之前或结束之后启动 pod。

### 宿主进程

宿主 node 进程（`hostExec`，实验性）在浏览器 Worker 中运行 npm 安装的代码，包括安装脚本：如果在应用页面中运行，它们会拥有应用的权限（应用的 OPFS 和 IndexedDB，以及带应用 cookie 的同源请求）。因此，**带有 `hostExec.node` 的 pod 默认运行在执行源中，除非 `executionOrigin` 另有指定**：默认是 SDK 自己的 `Pod.defaultExecutionOrigin`（`https://webpodexec.top/webpod/v<SDK version>/sdk/exec-frame.html`，webpodjs/webpod-exec：按 SDK 版本提供其 `sdk/`、`engine/`、`fs-worker/`、`net-worker/`、`host-exec/` 以及 `images/<name>/` 下的内置镜像，任何应用都可以使用），也可以是你自己的执行源。`executionOrigin: false` 让它们在应用页面中运行：**仅用于你信任的代码**。没有 `hostExec.node` 的 pod 不受影响。

```js
const pod = await Pod.boot({
  // No executionOrigin: Pod.defaultExecutionOrigin. URLs are relative to its page.
  engine: {
    manifestUrl: "../engine/engine-manifest.json",
    fs: { url: "../fs-worker/worker.js", init: { podId: "app", imageUrl: "../images/node/root.erofs", manifestUrl: "../images/node/root.erofs.wpim", dataSize: 2 ** 31, workspace: { localPaths: [] } } },
    net: { url: "../net-worker/worker.js" },
  },
  hostExec: { node: true, onLog },
});
```

**按名称给出的内置镜像**（`Pod.boot({ image: "node-fast", hostExec: { node: true } })`，0.8.2 起）不需要上面的 `engine`：应用没有给出 `engine.fs`（或以数据形式给出但没有 `init.imageUrl`）时，frame 使用执行源上该镜像的副本，即其 `sdk/` 旁的 `images/<name>/`，并像 Vite 插件的 `bootPod` 一样启动它：执行源的 `engine/`、带镜像 `root.erofs` 与 `root.erofs.wpim` 的 `fs-worker/`、2 GiB 数据盘、共享工作区（有 `hostExec.node` 时整个共享）与镜像 build.json 中的宿主共享、`net-worker/`、镜像的启动快照及其变体（`boot/`、`boot-384m/`，以执行源实际提供的为准），以及 build.json 的 `guestPath`（`hostExec`）和 `tools`。应用给出的每个字段都优先；FS Worker 的 `podId` 是 `persist`，否则为 `"webpod"`（`bootPod` 的 id）。名称：`base`、`node`、`node-fast`、`python`，或 `webpod/<name>`。这样的 pod 即使没有 `hostExec` 也运行在 `Pod.defaultExecutionOrigin` 中（或用 `executionOrigin` 指定按 webpodexec.top 布局的自建执行源），因为它的文件在那里；执行源不提供的镜像以 `ENOENT` 失败（build.json 加载失败时为 `EIO`），0.8.2 之前 SDK 的执行源以 `UNSUPPORTED` 失败。在应用页面中（`executionOrigin: false`）由应用自行托管镜像并传入 `engine.fs`（`bootPod` 会这样做）。

使用 `node-fast` 时，无论 `init.shares` 列出什么，FS Worker 都会提供其 build.json 声明的宿主共享（0.5 中为 `webpod-home`、`webpod-tmp` 和 `webpod-trees`）：这样宿主进程就有可写的 `$HOME` 和 `/tmp`，客户机也会挂载它们（packages/fs-worker/README.md 的“Host shares”），它的启动快照（这些共享正是其设备）也可以恢复。

- 控制器运行在 iframe 中，与 FS 和 net Worker 相邻：宿主 Worker 及其池、node 的 lib（`node-lib.json` 及其分块，由 iframe 的页面获取一次并共享，因为 Worker 不能自行获取）、编译好的 wasm Module，以及工作区中的 npm wasm 缓存。应用中的 `pod.hostExec` 是它的代理：`status` 随启动一起到达，`enabled` 和 `fallback` 事件通过控制通道传递，`PodProcess.runner` 在 spawn 时即可知。
- `hostExec` 以数据形式传递：`workerUrl`、`tree`（URL 或 `ArrayBuffer`，不能是 `SharedArrayBuffer`）和 `sources` 由 iframe 的页面解析；`onLog` 留在应用中；`createWorker`、`preflight` 和 `sources: false` 会被拒绝（`UNSUPPORTED`）。Worker 默认为执行源的 `host-exec/worker.js`，npm 只读树默认为其 `host-exec/tree.bin`（即发布版的 `webpod-npm-tree-<version>.bin`；没有它时，node 可以在那里运行，npm 则不能）。
- 它们的套接字经过 iframe 中的 net Worker，受其路由以及针对应用的 `deny` 路由约束：npm 能访问注册表，但不能访问应用。
- 它们自己不做 TLS：它们的 HTTPS 通过浏览器的 `fetch()` 发出（由浏览器检查证书），而需要以 TLS 字节形式穿越网络的 TLS（中继路由）会被拒绝。它们的 TLS 服务器（`https`、vite 的 `--https`）接收的是明文：连接它们的一方来自浏览器内部（预览、`pod.fetch`、客户机、其他宿主进程），从不来自网络，因此保护它的是应用和预览源的 HTTPS。宿主进程到 pod 的 localhost 的 TLS 只有在对端是这样的服务器时才是明文；对那里的其他任何服务器（代理、隧道），它都会被拒绝（`docs/host-exec.md` 的“Security”）。
- 某个版本的默认执行源只有在该版本部署后才会响应（`docs/contributing/release.md`）：在此之前启动会以 `ENGINE_UNAVAILABLE` 失败（iframe 没有应答）。

### 托管执行源

一个位于与应用**不同站点**上的静态主机（另一个可注册域名：不能是子域名，子域名共享应用的 cookie 且属于同站；SDK 会拒绝位于应用站点上的执行源，在无法判断时给出警告，例如 `co.uk` 下的两个名称；有意提供同站执行源的应用（让 pod 使用应用自身的存储，以避开浏览器对第三方 iframe 存储的限制，如 Safari 的配额，以及它会删除跨站 iframe 存储的跟踪防护，见下文）可设置 `Pod.allowSameSiteExecutionOrigin = true`：此时 pod 在那里运行的代码发出的请求会带上应用的 SameSite cookie，并且可以为应用的域名设置 cookie，SDK 会给出警告）。它的文件按版本各放在一个目录中，即 `webpod/v<version>/`（webpodexec.top 和 vite 插件的 `dist-exec/` 都如此），下文的路径都相对于这个目录。它提供 SDK 的 `dist/`（作为 `sdk/`，含 `exec-frame.html`）、引擎、FS 和 net Worker 以及镜像，完整的 host-exec `dist/`（作为 `host-exec/`：除了 `worker.js` 和 `host-node.js`，还有 iframe 为其 Worker 获取的文件 `node-lib.json`、wasm 构建，以及 `host-node-chunks.json` 列出的 host-node.js 分块 `host-node-*.js`；缺少某个分块时会给出一条指明它及其 URL 的警告，需要它的进程回退到客户机中运行），以及列出可以接入的应用源的 `sdk/webpod-exec.json`（`{ "hosts": ["https://app.example.com"] }`；iframe 会拒绝其他源）。响应头：

| 路径 | 响应头 |
|---|---|
| 全部 | `Cross-Origin-Embedder-Policy: require-corp`、`Cross-Origin-Resource-Policy: cross-origin`、`Document-Isolation-Policy: isolate-and-require-corp` |
| `sdk/exec-frame.html` | `Content-Security-Policy: frame-ancestors <the app origins>; default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'`（共享的执行源：`connect-src 'self' https:`，见下文；`'wasm-unsafe-eval'`：iframe 会把宿主进程编译好的 wasm 模块转交出去，没有它 Firefox 会拒绝） |
| `fs-worker/*`、`net-worker/*` | `Content-Security-Policy: script-src 'self' 'wasm-unsafe-eval'` |
| `engine/*` | `Content-Security-Policy: script-src 'self' 'wasm-unsafe-eval' 'unsafe-eval'` |
| `host-exec/*` | `Content-Security-Policy: default-src 'self'; script-src 'self' blob: data: 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'none'` |

某个发布版本的 `sdk/`、`fs-worker/`、`net-worker/` 和 `host-exec/` 在其版本目录下永不改变，因此可以永久缓存（`Cache-Control: public, max-age=31536000, immutable`），webpodexec.top 和 vite 插件的 `_headers` 都是这样做的。iframe 以 `cache: "no-store"` 读取 `sdk/webpod-exec.json`。

引擎的 Worker 需要 `'unsafe-eval'`：`engine-worker.js` 用 `new Function` 运行 emscripten 文件打包器的加载器（`webpod-guest-load.js`）。宿主进程的 Worker 也需要 `'unsafe-eval'`（node 的内置模块和 CommonJS 模块用 `new Function` 编译），并且不能连接任何地方：无论 npm 的代码如何使用，`connect-src 'none'` 都会阻止 `fetch`、`WebSocket`、`XMLHttpRequest` 和 `EventSource`（它们的套接字经过 net Worker，`node-lib.json` 来自 iframe 的页面；`blob:` 用于 ESM 加载器）。net Worker 必须保持 `connect-src` 开放：客户机的请求就是它的 `fetch()`。每个路径只设一个 CSP：第二个 CSP 只会进一步收紧第一个。应用的 iframe 由 SDK 设置 `allow="cross-origin-isolated"`。通过 COOP 和 COEP，iframe 只有在隔离的页面中才能被隔离，因此在 Firefox 和 Safari 中应用页面本身需保持跨源隔离。Chromium（Chrome 和 Edge 137 及以后）依据 iframe 自己的 `Document-Isolation-Policy` 隔离它，与所在页面无关：无论该页面是通过 `Document-Isolation-Policy` 而非 COOP 和 COEP 隔离的（嵌入在另一站点页面中的应用，无法发送 COOP），还是完全没有隔离；iframe 的 Worker 也随之隔离。不支持它的浏览器会忽略该响应头；在 COOP / COEP 页面下，COEP 和 CORP 仍使 iframe 保持隔离。

使用 `@webpodjs/vite-plugin` 时，`executionOrigin: true` 在 `vite dev` 和 `vite preview` 下提供执行源（另一个回环名称上的端口 + 2：应用在 `localhost` 时为 `127.0.0.1`，属于另一个站点），`executionOrigin: { url, hosts }` 让 `vite build` 把它写到 `dist-exec/`（文件位于 `webpod/v<version>/` 下），并附带一个 `_headers` 文件（Netlify、Cloudflare Pages）。`url` 是 `dist-exec/` 的托管位置：之后 `bootPod()` 就在 `<url>webpod/v<version>/sdk/exec-frame.html` 中启动。它的 `hostExec` 选项在那里以上述 CSP 提供 @webpodjs/host-exec 的 Worker（以及 npm 只读树），并开启 `executionOrigin`（除非它为 `false`）；`bootPod({ hostExec: { node: true } })` 会填入它们的 URL。

**共享的执行源**（一个域名服务多个应用，类似预览域名）可以接纳任何应用（`{ "hosts": ["*"] }`、`frame-ancestors *`）：浏览器按顶层站点对嵌入 iframe 的存储进行分区，因此每个应用都会得到一个空的、独立的执行源。它的 iframe 页面还会得到 `connect-src 'self' https:`（vite 插件的 `executionHeaders(path, ["*"])`），因为各应用自己的镜像和启动快照位于别处（带 CORS 和 `Cross-Origin-Resource-Policy: cross-origin`）；iframe 的页面只运行 SDK 自己的脚本（`script-src 'self'`）。

### 按嵌入方划分的执行源

当许多嵌入方共用同一个顶层站点时，按顶层站点分区并不够：同一个域名下的各个顶层页面（例如 IDE 为每个站点打开的标签页，位于 `<site>.apps.example` 这样的共享域名的子域上）都会在该域名的站点下嵌入同一个执行源，于是它们的 pod 共用一个存储分区，其中任何一个都能启动、读取或删除其他页面的 pod。按嵌入方划分命名空间的执行源为每个嵌入页面的源提供各自的执行源：主机名第一段为 `{key}` 时，例如 `NAMESPACED_EXECUTION_ORIGIN`（`https://{key}.webpodexec.top/webpod/v<SDK 版本>/sdk/exec-frame.html`），`{key}` 即启动 pod 的页面的 key。浏览器按 iframe 自己的源以及顶层站点为其存储分区，所以 `<key>.webpodexec.top` 在任何顶层站点下都有自己的存储。

```js
import { NAMESPACED_EXECUTION_ORIGIN, Pod } from "@webpodjs/sdk";

Pod.defaultExecutionOrigin = NAMESPACED_EXECUTION_ORIGIN; // 或者只对一次启动使用 executionOrigin: NAMESPACED_EXECUTION_ORIGIN
const pod = await Pod.boot({ image: "node-fast", hostExec: { node: true } });
// Pod.listStorage、deleteStorage、listSharedStorage 和 deleteSharedStorage 接受同样的模板。
const pods = await Pod.listStorage({ executionOrigin: NAMESPACED_EXECUTION_ORIGIN });
```

- **key**：`executionKey(origin)`，对嵌入方序列化后的源做 SHA-256，取前 16 字节，写成 32 位小写十六进制（启动 pod 的页面的 `location.origin`；不透明源没有 key）。`resolveExecutionOrigin(url)` 返回填入本页面 key 的 URL，不含 `{key}` 的 URL 原样返回。
- **只有它的嵌入方能连接。** 主机名第一段为 32 位十六进制的执行源，其 iframe 只应答 key 与之相符的页面，并且在打开任何存储之前就做这项检查（其他嵌入方得到 `UNSUPPORTED`："is not the embedder of"）。该主机也只把页面（HTML）提供给 `Referer` 属于该嵌入方源的请求；SDK 创建的 iframe 总是把本页面的源作为 referrer 发送（`referrerPolicy="origin"`），不受页面自身策略影响。
- **需要显式启用。** `Pod.defaultExecutionOrigin` 仍为 `https://webpodexec.top/...`：其中的 pod 保留原有存储，不会迁移到按嵌入方划分的执行源，后者从空开始。
- **自行托管**：在每个 `<key>.<domain>` 名称上提供同样的文件（通配 DNS 记录和通配路由；`*.<domain>` 的证书），对页面做上述 `Referer` 检查，并且只提供其 iframe 会检查嵌入方的 SDK 版本（导出 `NAMESPACED_EXECUTION_ORIGIN` 的版本）：更早的 iframe 接纳其 `webpod-exec.json` 列出的任何应用（包括 `"*"`），其他嵌入方就能进入该 key 的存储。webpodjs/webpod-exec 为 webpodexec.top 做了这些。
- 使用 vite 插件时，`executionOrigin: { namespace: true }` 在 `vite dev` 和 `vite preview` 下于 `<key>.localhost`（端口 + 2）上提供执行源，需要浏览器把 `*.localhost` 解析到回环地址；构建时在 `url` 中写 `{key}`（`url: "https://{key}.exec.example-sandbox.net/"`）。

### 执行源中的存储

pod 的存储（数据磁盘、工作区、快照、pod CA）属于执行源，**并按嵌入它的应用站点分区**：同一个 pod 被另一个站点嵌入时从空开始；迁移到另一个域名的应用会丢失它的 pod；清除应用站点的数据会清除它们。目前的 pod 位于应用自己的源中；对单个应用而言没有任何变化。`Pod.listStorage({ executionOrigin })` 和 `Pod.deleteStorage(id, { executionOrigin })` 在 iframe 中运行，因此能找到这些 pod；0.5 之前部署的执行源对它们回答 `UNSUPPORTED`。

**Safari 会删除跨站执行源的存储**：WebKit 的跟踪防护（ITP）会删除用户未以第一方身份交互过的站点（数周的浏览器使用期间没有交互，或从未交互）的所有脚本写入的存储（OPFS、IndexedDB、localStorage、Cache Storage），而且是在每个分区中删除。这发生在它的网站数据清除时：至多每小时一次，由导航以及浏览器启动触发。跨站执行源正是这样的站点，因为用户只会在 iframe 中看到它：其中的每个 pod，在每个应用之下，都会被删除，而应用自己的存储仍然保留；在标签页中打开着的 pod 只能凭它内存中的内容继续运行。在 iOS 26（模拟器）上，这发生在约一小时没有点击之后的第一次重新加载时，以及 Safari 结束并重新启动之后（ITP 的记录显示了每一次清除）。所有 Safari（macOS、iOS、iPadOS）以及 iOS 和 iPadOS 上的所有浏览器（都基于 WebKit）都是如此。这些 pod 之后会以空的状态启动，如同新的 pod（SDK 会指出这一点：`pod.backend.storage.lost`，见下文）。默认执行源 `webpodexec.top` 对任何应用而言都是另一个站点。需要在 Safari 中持久保存的 pod，请使用同站执行源：应用自身域名下的子域名（`https://app.example` 用 `https://exec.app.example`），并设置 `Pod.allowSameSiteExecutionOrigin = true`（见上文“托管执行源”），其站点就是应用的站点，用户会与之交互。这样，pod 的代码发出的请求会带上应用为整个域名设置的 cookie（`Domain=app.example`）：不要让这类 cookie 到达执行源（只属于应用主机、不带 `Domain` 的 cookie 不会发送到那里），或者给应用一个其 cookie 可以让出的域名。也可以在应用页面中运行 pod（`executionOrigin: false`：仅用于你信任的代码，见上文“宿主进程”）。在 WebKit 中，保留存储（非 `ephemeral`）的 pod 在另一个站点的执行源（包括 `webpodexec.top`）中启动时，每个页面会就此警告一次（`engine.onLog`，没有时用 `console.warn`）。

**WebKit 给跨源 iframe 的配额只有顶层源的十分之一**：在 Safari 和 iOS 上为若干 GB，在 Linux 上的 Playwright WebKit 中为 100 MB。在小容量 iPhone 上，存储量大的 pod（镜像、快照、大数据磁盘）可能比应用本身更早达到上限。源的存储满了会报 `ENOSPC`，无论在客户机中（`No space left on device`）还是对 `pod.fs`，而不是 `EIO`，在写入许多小文件时（npm）也是如此：找不到空间的那次写入或创建会立即得到它，工作区继续正常工作（删除文件后重新写入；在此之前刚被接受的少数文件会在下次同步时写入）。

**WebKit 对通过同步访问句柄写入的每个文件按 1 MiB 的块计算配额**（包括其数据），FS Worker 对超过 16 KiB 的工作区文件、数据磁盘的块和镜像缓存使用同步访问句柄：Safari 27.2、iOS 18.6 和 26.0（模拟器）以及 Linux 上的 Playwright WebKit 都是如此，无论顶层页面还是跨站 iframe。关闭句柄或删除文件时这些配额不会归还，只有在页面关闭后才会归还：下一个页面从文件实际占用的大小开始计算。只用于读取的句柄不占用配额；`createWritable` 占用的是写入的字节数（iOS 18 没有 `createWritable`）。Chromium 在句柄打开期间预留同样的配额，关闭时归还。因此在 WebKit 支持 `createWritable` 且配额较小的地方（Linux 上的 Playwright WebKit：约 1 GB，在其他站点的 iframe 中为 100 MB），FS Worker 用它写入新文件：超过 16 KiB 的工作区文件在关闭时（或 fsync 时，或在下次同步时）整体写入；镜像缓存块和快照数据块立即写入。之后对这类文件的修改通过同步访问句柄进行，届时才计入其 MiB；数据磁盘的块（4 MiB，原地写入）和元数据日志仍使用同步访问句柄。在 Playwright WebKit（顶层页面）中，从快照启动 node-fast 计入 22.6 MB 而不是 47 MB，之后宿主模式下对 154 个包执行 `npm ci` 计入 190 MB 而不是 880 MB（文件实际占用 135 MB）。但每个 `createWritable` 流都会在浏览器的临时目录中留下整个文件的副本，WebKit 不会删除它们（macOS 会清理三天未使用的文件，iOS 在需要空间时清理）。Safari 和 iOS 的配额有数十 GB（在其他站点的 iframe 中为几 GB），并且会随使用量增长，它们会在拒绝请求之前测量源中的文件：在那里每个文件都通过同步访问句柄写入（0.3.2），不会留下副本，而 `navigator.storage.estimate()` 对自 WebKit 上次测量以来写入的每个文件计入 1 MiB 或更多（一次 npm 安装的数千个文件：页面存活期间可达数 GB），而不是文件实际占用的大小。iOS 18 没有 `createWritable`。`packages/fs-worker/test/quota-cap.html` 可在浏览器中测量这一点，无论顶层页面还是被其他站点嵌入。

**Linux 上的 Playwright WebKit 给顶层页面的配额约为 1 GB**（Mac 上的 Safari 为数十 GB）：由于通过同步访问句柄写入的每个文件在页面关闭前至少按 1 MiB 计算，包含许多小文件的项目可能会把它填满。这时宿主模式下的 `npm install` 会在中途以 `ENOSPC` 失败，npm 把它记录为 tar 的一条警告：使用 `--loglevel=error` 时只剩下一个没有消息的 `exit 1`。新页面从文件实际占用的大小开始计算。

**存储被浏览器清除的 pod** 会以空的状态启动，如同新的 pod，而 SDK 能把它与首次启动区分开。应用页面自己的存储仍然保留，它会记下它启动的每个 pod 的存储所在的位置。发现存储已丢失的那次启动会设置 `pod.backend.storage.lost` 并记录一条警告（[用户指南](guide.zh-CN.md) 的“浏览器清除的存储”）。

## 存储

pod 把数据磁盘和缓存保存在源的 OPFS 中（OPFS 不可用时使用 IndexedDB）。数据磁盘按块存储，因此占用的配额取决于客户机写入的内容，而不是 `dataSize`（`bootPod` 中默认为 2 GiB；新格式化的磁盘约占 20 MiB，`docs/design/storage.md`）。请申请持久化存储（`navigator.storage.persist()`），以免浏览器将其清除。

iOS 在每次页面加载、第一个 pod 打开其卷时付出一次性开销：在 iOS 18.6 和 26.0 模拟器上，页面加载后 WebKit 最初的同步访问句柄操作耗时 0.3–0.55 秒，与源的 OPFS 中有多少文件无关（没有，或数百个），但在源的第一次页面加载中不会这样；Mac 上的 Safari 只需几毫秒，Linux 上的 Playwright WebKit 约一秒，同样与 0 个或 1000 个文件无关。请把 `engine.fs` 作为工厂函数传入（`fs: () => fsWorker(url, spec)`，或在执行源中以数据形式传入），而不是在 `Pod.boot` 之前就 await 的附件：这样引擎会在 FS Worker 打开卷的同时启动，启动快照也会在引擎启动的同时导入。
