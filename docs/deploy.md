# Deploying a webpod app

[English](deploy.md) | [简体中文](deploy.zh-CN.md)

A webpod app is static files: the page, the engine and Worker builds, pod images. What a host has to provide is a few headers and Range requests.

## Headers

The page must be cross-origin isolated (`SharedArrayBuffer`: the engine's memory, its rings):

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

Use `require-corp`, not `credentialless`: Safari has no `credentialless`. Every subresource then needs to be same-origin, or CORS, or carry `Cross-Origin-Resource-Policy: cross-origin`; Workers and their scripts inherit the policy, so serve them with the same two headers. `vite dev` and `vite preview` already send them with `@webpodjs/vite-plugin`.

| Host | How |
|---|---|
| Netlify, Cloudflare Pages | a `_headers` file: `/*` then the two headers, indented |
| Vercel | `vercel.json`: `{ "headers": [{ "source": "/(.*)", "headers": [{ "key": "Cross-Origin-Opener-Policy", "value": "same-origin" }, { "key": "Cross-Origin-Embedder-Policy", "value": "require-corp" }] }] }` |
| nginx | `add_header Cross-Origin-Opener-Policy same-origin always; add_header Cross-Origin-Embedder-Policy require-corp always;` |
| Caddy | `header { Cross-Origin-Opener-Policy same-origin; Cross-Origin-Embedder-Policy require-corp }` |
| GitHub Pages (no custom headers) | the SDK's `coi-serviceworker.js`: `ensureCrossOriginIsolation({ serviceWorkerUrl: "/coi-serviceworker.js" })` before booting registers it and reloads once; register `coi-serviceworker.js?preview` instead of the preview worker (one worker per scope) and serve `preview-serviceworker.js` next to it |

Check in the console: `crossOriginIsolated === true`.

Serve the assets over **HTTP/2 or HTTP/3** from a server that schedules responses by priority (Cloudflare does; most CDNs do): a pod's guest downloads (the engine, the image, the boot snapshot) go at low priority and its host processes' files (node's lib, npm's tree, a node Worker's scripts) at high priority, so on a slow network host processes start first and the guest comes as soon as before (Chromium, 10 Mbit/s: the first host process 11 s after the boot instead of 37–41 s). Over HTTP/1.1 the priorities change little. A server of your own schedules by priority only with little unsent data in its sockets: set `TCP_NOTSENT_LOWAT` low (Linux `net.ipv4.tcp_notsent_lowat = 16384`, as Cloudflare does). Without it, the low-priority bytes already queued in a socket go first: on a 2 Mbit/s link the FS Worker's 21 KB image manifest waited 11 s behind the engine's.

**Two large files have gzip copies** (from 0.5), which a first open fetches instead: the engine's guest package (`engine/webpod-guest.data.gz`: 5.9 MB of 22.2, in the engine's dist and in its `engine-manifest.json` as `dataGzip`) and npm's tree for host processes (`host-exec/tree.bin.gz`: 4.0 MB of 17.1). CDNs compress text, not `application/octet-stream`, so the engine and the SDK fetch these copies where the browser has `DecompressionStream` and decode them as they come (the tree straight into its `SharedArrayBuffer`). Serve each as it is, as `application/octet-stream` (or `application/gzip`), **without `Content-Encoding`**: a copy the browser hands over decoded is not taken, and the file itself is fetched again. Without a copy the file itself is fetched (the tree after a 404 for its copy). `vite build` writes the tree's copy with `hostExec.tree`; for a host-exec served otherwise, make it with `gzip -9 -k tree.bin`, or with the vite plugin's `gzipCopy`, which also writes the tree's size into the gzip header so that the page decodes it without one more copy. A first open of a `node-fast` pod with host processes fetched 64.2 MB instead of 93.5 at 10 Mbit/s (HTTP/1.1, Chromium), its first host process ran at 49 s instead of 71 s and the guest was up at 53 s instead of 76 s.

### Without cross-origin isolation

A pod needs `SharedArrayBuffer` (its engine, its host processes), so it needs a cross-origin isolated place to run: the page, or the execution origin's frame. Where there is none, `Pod.boot` rejects at once, before it downloads anything, with `WebPodError` code `NOT_ISOLATED` (from 0.6.0; `UNSUPPORTED` before), whose message says why in this browser and what would isolate the page. `isolationStatus()` tells it without booting: `{ isolated, engine, version, embedded, frameIsolation, reason }` (`engine` `"chromium"`, `"firefox"`, `"webkit"` (every browser on iOS) or `"unknown"`; `embedded`: the page is in a frame; `frameIsolation`: an execution origin's frame can be isolated under this page).

| The app's page | Chromium (Chrome, Edge) | Firefox, Safari |
|---|---|---|
| top-level, with COOP and COEP (or `ensureCrossOriginIsolation()`) | isolated | isolated |
| top-level, without them | a pod in the page: send the headers; in an execution origin: isolated by the frame's `Document-Isolation-Policy` (137 and later) | send the headers |
| in a frame of a page that is not isolated (a widget in another site's page) | a pod in the page: `Document-Isolation-Policy: isolate-and-require-corp` on the app's page; in an execution origin: isolated as above | **nothing the app sends isolates it**: open it in a window of its own |

`openIsolated(url?, target?)` opens `url` (default: the page itself) in a window of its own, from a user's click (popup blockers), and returns `false` when the browser blocked it. That window is a top-level page, which its own COOP and COEP headers isolate (serve them there). It is cut off from the frame (no opener), and its storage is not the frame's: browsers partition a frame's storage by the top-level site, so a pod there has its own files, not the embedded app's.

```js
import { Pod, isolationStatus, openIsolated } from "@webpodjs/sdk";

try {
  pod = await Pod.boot({ ... });
} catch (e) {
  if (e.code !== "NOT_ISOLATED") throw e;
  show(e.message); // what would isolate the page
  if (isolationStatus().embedded) button.onclick = () => openIsolated(); // "Open in a new tab": the app, top-level
}
```

Pods without isolation (a single-threaded engine, host processes without shared memory) are not part of WebPod: [design/noiso.md](design/noiso.md) has what they would take, set aside until there is a need. A custom `backend` (`createMemoryBackend()` of `@webpodjs/sdk/testing`) boots anywhere.

## What `vite build` produces

```
dist/index.html, dist/assets/... the app
dist/webpod-sw.js preview service worker (pod.net.expose), scope: the app
dist/webpod/v<version>/engine/        engine build (engine-manifest.json, .wasm, .data, ...)
dist/webpod/v<version>/fs-worker/, net-worker/ Workers (worker.js, pkg/*.wasm)
dist/webpod/v<version>/host-exec/     host processes' Worker and npm's tree.bin (hostExec)
dist/webpod/v<version>/images/<name>/ pod images, unless copy: { images: false }
```

The service worker must stay at the app's root (its scope has to contain the page). `.wasm` must be served as `application/wasm` (streaming compilation).

`<version>` is the version of the installed `@webpodjs/sdk`, as on webpodexec.top (`/webpod/v<version>/`), so each new version gets a new path.
- **Cache for good**: `fs-worker/`, `net-worker/` and `host-exec/` of a release, which never change at that path (`Cache-Control: public, max-age=31536000, immutable`). `vite preview` sends this for installed packages at the SDK's version. npm's tree (`host-exec/tree.bin`) is fetched with its content hash in the URL (`?<hash>`), so the `host-exec/` rule is safe for it too.
- **Revalidate**: the rest. `engine/` and `images/` are your own directories, which a new engine or image build changes under the same path; the HTML is revalidated as well.

## Images

An image is `root.erofs` (the disk), `root.erofs.wpim` (its chunk manifest), optionally `root.erofs.wpz` (the same chunks deflate-compressed, about a third of the size, read instead when present), `root.erofs.prefetch.json` (boot profile) and `boot/` (a boot snapshot). The FS Worker reads the disk lazily with HTTP Range requests, verifies every chunk against the manifest and caches it in OPFS, so the host needs Range support (all static hosts and object stores have it) and nothing else. Images are large (node: 175 MB, 60 MB packed): host them once on a CDN rather than in every build, with CORS for the app's origin:

```
Access-Control-Allow-Origin: https://app.example
Access-Control-Expose-Headers: Content-Range, Content-Length
```

(`Range` with a single range is a CORS-safelisted header: no preflight.) Then point the pod at it:

```js
await bootPod({
  image: "node",
  fs: { imageUrl: "https://cdn.example/images/node/root.erofs", manifestUrl: "https://cdn.example/images/node/root.erofs.wpim" },
});
```

Files are content-addressed through the manifest: cache them forever and publish a new image under a new path. Boot snapshots (`webpod-build snapshot`, `docs/design/snapshot.md`) go next to the image in `boot/`, with the same CORS headers: `boot.json`, `devstate.bin`, and `ram.img` / `data.img` as their `.wpim` and `.wpz` (the raw files are sparse and only a fallback). They are tied to the engine build: make them again with each new engine, and pass their URL with the image's (`bootPod({..., boot: "https://cdn.example/images/node/boot/" })`). A pod resumes one at every boot (0.5's are taken before the pod's data disk is mounted): its first boot with the snapshot's data disk, later ones with its own, whose size must be the snapshot's (`webpod-build snapshot --data`, default 2 GiB as `bootPod`'s `dataSize`; another size boots cold), once the snapshot is in the pod's storage. The first boot after an image's snapshot changed boots cold from the cached image and fetches the new snapshot in the background, at low priority, for the next boot. Variants of another guest RAM go next to it (`boot-384m/`: `webpod-build snapshot --ram 384` writes `boot/`, which is then moved there, as webpod-images' `build.sh` does for an image's `boot-variants`): pass them all (`boot: [".../boot/", ".../boot-384m/"]`) and the SDK takes the one of `memory`, else on a phone or tablet the one of the least memory. An image whose `build.json` has `shares` (`node-fast`: `["webpod-home", "webpod-tmp"]`, host processes' `$HOME` and `/tmp`) took its boot snapshot with those 9P devices: give them to its FS Worker (`init.shares`; `bootPod` does it), or the snapshot does not resume (the SDK says so in the log) and the pod boots cold.

## Release assets

Each release carries everything prebuilt, made for each other, in two GitHub releases with the tag `vX.Y.Z`: webpodjs/webpod's (`scripts/release/build-assets.sh`, `.github/workflows/release.yml`) and [webpodjs/webpod-images](https://github.com/webpodjs/webpod-images)' (its `release.sh`), built from the first, whose engine its boot snapshots are bound to. Up to 0.3.2 webpodjs/webpod's release had the images and npm's tree too, and its `release.json` and `SHA256SUMS` covered them: there `images` is `base` below.

| Asset | Release | What |
|---|---|---|
| `webpod-engine-qemu-wasm-X.Y.Z.tar.zst` | webpod | the engine dist (`engine-manifest.json` and the files it names; from 0.5 with the guest package's gzip copy, `webpod-guest.data.gz`, and the ROM package a resume loads instead, `webpod-guest-roms.data` with its gzip copy and loaders). QEMU-Wasm is GPL-2.0, distributed separately from the Apache-2.0 packages |
| `webpodjs-<package>-X.Y.Z.tgz` | webpod | the npm packages: `@webpodjs/sdk`, `react`, `vite-plugin`, `fs-worker`, `net-worker`, `abi` |
| `webpodjs-host-exec-X.Y.Z.tgz` | webpod | `@webpodjs/host-exec` (from 0.2.0): the host processes' node Worker, packed only, not on npm |
| `release.json`, `SHA256SUMS` | webpod | the index (engine build id, packages) and checksums |
| `webpod-image-<name>-X.Y.Z.tar.zst` | webpod-images | built-in images (`base`, `node`, `node-fast`, `python`): `root.erofs`, `.wpim`, `.wpz`, `image.json`, `build.json` and `boot/` (a boot snapshot for this release's engine). `node-fast` (from 0.2.0) is `node` for host processes (`docs/host-exec.md`) |
| `webpod-npm-tree-X.Y.Z.bin` | webpod-images | npm's read-only tree for host processes (`hostExec.tree`, from 0.2.0): the node image's own npm, its corepack from 0.3.0, and its yarn 1 from 0.3.2. Serve its gzip copy next to it as `tree.bin.gz` (above) |
| `images.json`, `SHA256SUMS` | webpod-images | the index (the engine build, the images, the engine each boot snapshot is bound to, the tree's npm version) and checksums |

```sh
v=X.Y.Z   # a release's version: https://github.com/webpodjs/webpod/releases
base=https://github.com/webpodjs/webpod/releases/download/v$v
images=https://github.com/webpodjs/webpod-images/releases/download/v$v   # up to 0.3.2: images=$base
curl -LO "$base/webpod-engine-qemu-wasm-$v.tar.zst" && curl -L "$base/SHA256SUMS" | sha256sum --ignore-missing -c
curl -LO "$images/webpod-image-node-$v.tar.zst" && curl -L "$images/SHA256SUMS" | sha256sum --ignore-missing -c
mkdir -p webpod/engine webpod/images/node
tar --zstd -xf webpod-engine-qemu-wasm-$v.tar.zst -C webpod/engine
tar --zstd -xf webpod-image-node-$v.tar.zst -C webpod/images/node
```

Point `@webpodjs/vite-plugin` at the directories (`webpod({ engine: "webpod/engine", images: { node: "webpod/images/node" } })`), or upload them to a CDN as described above: the engine with the page's headers (same origin, or CORS plus `Cross-Origin-Resource-Policy: cross-origin`), images with CORS and Range. Use the engine and the images of one version: a boot snapshot only resumes on the engine build it was made with (`images.json` names it); with another engine the first boot is a cold one. `docs/contributing/release.md` describes how a release is made.

## Guest networking

Out of the box the guest's HTTP(S) goes through the browser's `fetch()` (HTTPS is intercepted with the pod CA, which the agent installs in the guest's trust stores, so `curl`, npm, pip and git need no flags) and WebSocket upgrades through the browser's `WebSocket`. That only reaches servers that allow the app's origin (CORS). Requests carry the browser's `User-Agent`, not the guest tool's (`curl`, `pip`, ...): Chromium never sends a page-set one, and in Firefox and Safari it would make every request need a preflight; the CORS proxy route passes the guest's on. Everything is configured with `network` (`bootPod({ network })` or `Pod.boot({ network })`; reference: `packages/net-worker/README.md`).

These requests come from the app's page, so they can also reach the app's own origin (same-origin: responses are readable without CORS; cookies are never sent), `localhost` and the user's local network, and they carry the app's `Origin`. WebSockets are not limited by CORS at all. There is no built-in filter yet: a pod that runs untrusted code should use `mode: "none"` with one route per host it may reach (webpod-examples' `agent-sandbox`), and services that trust the app's `Origin` should not rely on it alone.

### CORS proxy and relay

For servers without CORS (package registries, git hosts, most APIs) deploy the CORS proxy; for raw TCP and UDP (databases, SSH, git over SSH, DNS to a chosen server) the L4 relay. Both take tokens issued by your backend for a user it has authenticated (`docs/design/relay-protocol.md`, "Issuing tokens"), so only your app's users can use them.

| Deployment | How |
|---|---|
| Cloudflare (both) | [webpod-edge](https://github.com/webpodjs/webpod-edge): its Deploy to Cloudflare button, or from a checkout `npm ci && npx wrangler secret put RELAY_SECRET && npx wrangler secret put CORS_SECRET && npm run deploy`; `ALLOWED_ORIGINS` in its `wrangler.toml`. No UDP (Workers have no UDP sockets). |
| Self-hosted relay | `webpod-relay serve --listen 0.0.0.0:8790 --secret-env WEBPOD_RELAY_SECRET` (`crates/webpod-relay`, `Dockerfile` there) behind a TLS terminator for `wss://`; TCP and UDP |
| Self-hosted CORS proxy | `webpod-cors-proxy --listen 0.0.0.0:8791 --secret-env WEBPOD_CORS_SECRET --allow-origin https://app.example` (`crates/webpod-cors-proxy`) |

Both refuse private, loopback, link-local and metadata addresses after DNS resolution (SSRF; `docs/design/relay-protocol.md` §5). `--allow-private` lifts that for a development machine only; a token's `allow` claim narrows what one user may reach.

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

npm and pip work without a proxy for public packages: by default the npm and PyPI registries (`registry.npmjs.org`, `registry.yarnpkg.com`, `pypi.org`, `files.pythonhosted.org`) go through `fetch()` with `stripHeaders: "non-safelisted"`, which sends only CORS-safelisted request headers. These registries answer simple requests with `Access-Control-Allow-Origin: *` but refuse the preflights that the package managers' own headers (`npm-session`, `Cache-Control`, ...) would trigger. Every other header is dropped, `Authorization` included: for private packages or `npm publish` route the registry through the CORS proxy (`{ host: "registry.npmjs.org", via: "cors-proxy" }`; your routes come first). Other origins that refuse preflights can get the same option on a `via: "fetch"` route.

With a relay, raw TCP and UDP use it by default (`ssh`, `psql`, `nc`); DNS stays with the pod (fake IPs, so HTTP routes keep working) unless a route sends port 53 elsewhere. `mode: "none"` turns the defaults off: only the routes' hosts are reachable, which suits sandboxes for untrusted code.

With a relay the pod also has the DNS records other than A and AAAA (SRV, TXT, MX, CAA,...: a `mongodb+srv://` connection string, `dig -t txt`, `dns.resolveSrv` in host processes): the gateway asks `network.dns.upstream` (default `9.9.9.9:53`, Quad9) for them over DNS over TCP through the relay and caches the answers (their TTL, at most 5 minutes; no data at most 1 minute). A and AAAA records stay the pod's own (fake IPs), taken out of the answers. The relay's destination policy must allow the upstream on port 53 (`webpod-relay` and the Cloudflare relay do by default; a token's `allow` list must include it, `docs/design/relay-protocol.md` §5); if it refuses, the queries fail at once (SERVFAIL; ESERVFAIL in host processes, with the reason under `WEBPOD_NODE_TRACE=1`). It follows the routes, as the TCP connection to the upstream it is: a rule that denies it (`{ host: "9.9.9.9", via: "deny" }`, a `*` one), or `mode: "none"` without a route that sends it to the relay, turns it off. Privacy: the names asked go to the relay's operator and to the upstream resolver, which sees the relay's address, not the user's. `network.dns: false` keeps them in the pod (no such records, as without a relay).

TLS tunnelled end to end (`protocol: "tls", via: "relay"`) is verified against the guest's public roots, not the pod CA. OpenSSL clients find them in `/etc/webpod/certs` through `SSL_CERT_DIR`, which the agent sets once it has indexed the system bundle (`SSL_CERT_FILE` names only the pod CA, so that each start parses one certificate instead of the whole bundle, about 1.7 s under emulation). A client that reads `SSL_CERT_FILE` but not `SSL_CERT_DIR` trusts only the pod CA and fails on such a route: give it the full bundle (`/etc/ssl/certs/ca-certificates.crt` on Debian and Alpine).

For development run the relay on your machine (`cargo run -p webpod-relay -- serve --listen 127.0.0.1:8790 --secret-env WEBPOD_RELAY_SECRET`); with `@webpodjs/vite-plugin`'s `devRelay` the dev server signs the tokens (`bootPod({ network: { relay: devRelay } })`, webpod-examples' `agent-sandbox`), else issue them with `webpod-relay token --secret-env WEBPOD_RELAY_SECRET --sub dev`. Never ship a token or a secret in a built page.

### Pods talking to each other

Pods of one page with the same `network.lan` reach each other by host name over any protocol (`psql -h db`, `curl http://api:8000`), each on a stable address derived from its `hostname`. `lan: { name, allow: ["db:5432"] }` limits what a pod may open, e.g. an agent's pod that may only reach one service. Nothing leaves the page for this traffic.

## Previews and isolation

Previews (`pod.net.expose`, `<PodPreview>`) are pages the guest serves, shown in an iframe. Where they run decides what they can reach.

**By default** (from 0.2.0 on) they run on the SDK's own preview origins: `relay` defaults to `Pod.defaultPreviewRelay`, `https://{id}.webpodsandbox.top/v<version>/preview-relay.html` (`DEFAULT_PREVIEW_RELAY`, webpodjs/webpod-sandbox), an origin per preview on a site of its own that any app may embed, as described next; from 0.3.0 the preview is that origin's root. Set `Pod.defaultPreviewRelay` (or `relay`) to a preview origin of your own, or to `false` for previews on the app's origin. Unreleased builds of the SDK (`VERSION` 0.0.0, which webpodsandbox.top does not serve) default to the app's origin.

**On a preview origin of their own** (`pod.net.expose(port, { relay })`, or the vite plugin's `previewOrigin`). The app embeds that origin's relay page in a hidden iframe and hands it a `MessagePort`; the relay registers the preview origin's own service worker, which passes preview requests back to the app over the port, and the app's net Worker serves them from the pod. On an origin per preview (`{id}` in the relay's host name, as in the default) a preview is that origin's root, `https://<id>.webpodsandbox.top/`; on a preview origin that previews share, it is `<preview origin>/__webpod/<podId>/<port>/` ("Paths in a preview" below). The guest's pages run on the preview origin, so they cannot reach the app's DOM, pods or tokens, nor its storage (OPFS holds the pod disks and each pod's interception CA). The relay only accepts the app origins listed in its `webpod-preview.json`, and the app only opens ports of pods it registered with that relay.

A preview origin is a static host serving one directory:

| File | |
|---|---|
| `preview-relay.html`, `preview-relay.js`, `preview-serviceworker.js` | from `@webpodjs/sdk/dist` |
| `webpod-preview.json` | `{ "hosts": ["https://app.example.com"] }`: the app origins that may use it |

with these headers on every file: `Cross-Origin-Embedder-Policy: require-corp` and `Cross-Origin-Resource-Policy: cross-origin` (a cross-origin isolated app embeds it), and `Content-Security-Policy: frame-ancestors https://app.example.com` (the same origins). When the files are not at the origin's root, `preview-serviceworker.js` also needs `Service-Worker-Allowed: /`: on an origin per preview the relay registers the worker for the whole origin, to serve the preview at its root (without the header the worker stays in the files' directory and previews keep the prefix, with a warning in the console). `vite build` with `previewOrigin: { url, hosts }` writes that directory (`dist-preview/`, with a `_headers` file for Netlify and Cloudflare Pages); the app then uses `relay: "<url>preview-relay.html"`.

- **Use another site**, a host name under another registrable domain (`example-usercontent.com` for `app.example.com`), not a subdomain of the app's: subdomains share cookies set for the parent domain and count as same-site.
- **An origin per preview**: put `{id}` in the relay URL (`https://{id}.preview.example-usercontent.com/preview-relay.html`) and serve the same files on every subdomain (wildcard DNS and certificate). The SDK replaces `{id}` with a random id per pod and port, kept in the app origin's localStorage: a pod booted with `persist` keeps its ids by that name, so its previews get the same origins after a reload (another pod's id is new at each boot). A page holds its preview ids while it exposes them (a Web Lock), so a second tab of the same persistent pod gets ids of its own meanwhile. Each preview origin then serves one pod: the app opens ports of that pod only, so one pod's pages cannot reach another pod or its previews. Nobody else knows these names, and browsers partition the frames' service workers by the embedding site, so a domain shared by many apps can admit any of them (`{ "hosts": ["*"] }`, `frame-ancestors *`). With the domain on the Public Suffix List, the previews' cookies stay apart too.
- **Without `{id}`, one preview origin serves all of the app's pods**: a page any pod serves can reach every port of every pod previewed on that origin (through the relay frame, which is same-origin with it), script their previews and answer for them in the shared service worker.
- A guest's page is same-origin with its own relay frame either way: it can unregister that origin's service worker, which breaks its own preview only.
- `<PodPreview>` sandboxes previews on a preview origin (`PREVIEW_SANDBOX` of `@webpodjs/react`: scripts, same origin, forms, modals, popups, downloads, but no top-level navigation), so a guest's page cannot navigate the app's page away; the SDK's relay frame gets `allow-scripts allow-same-origin` only. Frames of your own can use the same `sandbox`.
- **Frames only**: browsers partition the service workers of embedded cross-site frames by the top-level site, so preview URLs work in the app's frames, not opened in a tab of their own.
- **Development**: `vite dev` and `vite preview` with `previewOrigin: true` serve it on the next port of the same host (`http://localhost:5174` for an app on `:5173`). Another origin, so the guest's pages cannot reach the app's DOM or storage, but the same site: cookies are shared across ports. All previews share that origin, so they are under the prefix.

### Paths in a preview

The guest's server sees the paths it serves wherever the preview runs. What its pages see in `location` depends on where that is:

- **The root of an origin per preview** (from 0.3.0; a relay with `{id}` in its host name, so the default too): `location.pathname` is the guest's path, as when its server is opened directly. Client-side routers (react-router, vue-router, Next.js, SvelteKit) match it, reloads and deep links work, and a page's `Path=/` cookie covers that preview only. Every path is the guest's but `/__webpod/` (`/__webpod/<podId>/<port>/` for the pod's other ports, and the WebSocket shim) and the relay's four file names (`preview-relay.html`, `preview-relay.js`, `preview-serviceworker.js`, `webpod-preview.json`) in any directory, so that another SDK version's relay loads there too.
- **Under a prefix**: on a preview origin that previews share (no `{id}` in the host name, as `previewOrigin: true` under `vite dev`) and on the app's origin (`relay: false`), a preview is `<scope>__webpod/<podId>/<port>/`. The service worker strips the prefix before the guest sees the path, but `location.pathname` keeps it, so a client-side router sees a path it has no route for (the app's 404 page, or a hydration mismatch after server rendering) unless it is given the prefix as its base: a single-page app's `createBrowserRouter(routes, { basename })` or vue-router's `createWebHistory(base)`, with `location.pathname.match(/^.*\/__webpod\/[^/]+\/\d+/)?.[0]`. Server-rendering frameworks (react-router's framework mode, Next.js, Nuxt) render with a base of their own, which does not know the prefix: show them on an origin per preview.
- **Cookies**: previews on a preview origin are cross-site frames of the app, so their pages' cookies follow the browser's third-party cookie policy (Firefox keeps them partitioned by the app's site, Chromium only `Partitioned` ones, Safari none). A guest's `Set-Cookie` never reaches the browser (a service worker's response cannot set cookies), nor the browser's cookies the guest.
- **Header bytes**: a response's header values and reason phrase reach the preview's page as the guest sent them, one char per byte, as a browser's `fetch()` has them (raw UTF-8 such as a `Content-Disposition`'s `filename="..."`, latin1), and a page's request header values reach the guest as their bytes. Chromium's service worker converts what goes through it: in a Chromium preview such a value or status text comes as its chars' UTF-8 (a byte from 0x80 as two), and a request header's bytes reach the worker decoded as UTF-8 (nothing when they are not UTF-8). `pod.fetch`, and Firefox's and Safari's previews, have the bytes.

**On the app's origin** (`relay: false`; before 0.2.0 the default): the preview service worker serves previews under the app's own origin (`<scope>__webpod/<podId>/<port>/`), in an iframe without `sandbox`. Whatever the guest serves there, HTML and scripts included, runs as the app:

- it can reach the app through `window.parent`: its DOM, its pods (`pod.exec`, files) and the `getToken` callbacks of relays and CORS proxies;
- it can read and write the origin's cookies, localStorage, IndexedDB and OPFS: pod disks, workspaces, and each pod's interception CA (certificate and private key, `webpod-net/*.ca.pem`);
- it can register as the owner of another pod's previews in the service worker.

So such a preview is as trusted as the app itself. Running untrusted code in a pod is fine (it stays in the guest, and `pod.fetch` or `pod.exec` only hand bytes to the page), but showing what it serves in a preview on the app's origin is not. An app that previews untrusted code (an agent's web server, a user's project) should use a preview origin; whatever previews it shows, issue relay and CORS proxy tokens with narrow `allow` lists and short lifetimes.

## Execution origin

`Pod.boot({ executionOrigin })` runs the pod in another place than the app's page: a hidden, cross-origin and cross-origin isolated iframe on a site of its own (the execution origin, the SDK's `exec-frame.html`). The engine, the FS and net Workers and the guest agent connection all run there: the engine and the FS Worker share memory, and memory cannot be shared across origins. The app's page keeps a `Pod` with the same API, which forwards each call over one `MessagePort` (the control channel); hot paths (9P, the disks' rings, the console and agent channels) stay inside the frame. Previews and `pod.fetch` are unchanged: the app hands their ports to the frame's net Worker.

What it buys: whatever runs in the pod's place (the SDK's Workers, host processes with the code npm installs) has the execution origin's privileges, not the app's. It cannot read the app's OPFS, IndexedDB, Cache Storage, cookies or DOM, nor reach its BroadcastChannels; the app's cookies do not go with its requests; the app accepts nothing from it but answers on the control channel. The guest may not reach the app's origin either: the frame adds a `deny` route for it after the app's own `network.routes` (route it explicitly to allow it). And the app's own CSP no longer needs `'wasm-unsafe-eval'`: no wasm is compiled in its page.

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

- **Functions cannot cross origins.** `engine.fs` and `engine.net` are given as data (`{ url, init, options }`, `{ url, options }`; top-level boots take them too). The callbacks `engine.onLog`, `engine.onConsole`, the Workers' `options.onLog` and `network.relay.getToken` stay in the app and are called over the control channel. Any other function (`createWorker`, `loadManifest`, an `fsWorker()` attachment, `prepared`, `blocks`, `mounts`, a custom `backend`) is refused with `UNSUPPORTED` and what to pass instead.
- **URLs** are resolved in the execution origin (by its page; image URLs by the FS Worker, against its script's URL): Worker scripts must be the execution origin's (Workers are same-origin with their page). Images and boot snapshots may be on a CDN with CORS and `Cross-Origin-Resource-Policy: cross-origin`; the frame's CSP must then list them in `connect-src` (boot.json is fetched by the page, the image chunks by the FS Worker).
- `pod.backend` is a `RemoteBackend`: `config`, `agent`, `bootedFrom`, `storage`, `timeline` (`refreshTimeline()`), `snapshots`, `snapshotMemory()`, `caCertificate()`, `exited`, and `host` as a copy of what the engine was booted with (`boot`, `devices`, `manifest`): the `PodHost` itself lives in the frame.
- **One frame per `executionOrigin` URL**, shared by the pods booted with it and removed with the last one. Pods on one LAN (`network.lan`) must share it: a pod in another place than the LAN's other pods is refused (`EINVAL`).
- **A frame that stops answering** (crashed, out of memory, navigated away) fails its pods: their calls and streams reject with `ENGINE_UNAVAILABLE` after 20 s without an answer (visible time with the app's main thread free: neither a hidden page nor a long task of the app's counts).
- **The page going away** (reload, close): the frame gets `pagehide` too and the FS Worker flushes there, as on a top-level page.
- **A busy main thread.** The engine and the Workers run off the main thread, but the SDK's side of the guest agent and of the engine (QMP) runs on the main thread of the page that boots the pod. That is the app's page with `executionOrigin: false` (or without one, for a pod without `hostExec`). A long task there (a large app's startup, such as an IDE workbench parsing and running megabytes of script) holds back each answer until it ends. The guest keeps running meanwhile, but a boot or a boot snapshot's resume, which wait for many answers in turn, take that much longer. Their deadlines (30 s for a QMP command and for a resume's steps, the agent's hello, 60 s after it) count neither the time the page is hidden nor the time its main thread is busy: a long task moves them on, and an answer that came during it is taken before a deadline that fell within it (the error of one that passes says how long the page was hidden or busy). So a busy page slows its pod's boot down without failing it. Where the browser runs a cross-site frame in a process of its own (site isolation: Chromium and Firefox on desktop), an execution origin gives the pod a main thread of its own: an app with a heavy page should boot the pod in one, the default with `hostExec`. Elsewhere (Safari; Chrome on Android, which isolates only some sites), the frame shares the page's main thread: boot the pod before the app's heavy work starts, or after it.

### Host processes

Host node processes (`hostExec`, experimental) run the code npm installs, install scripts included, in browser Workers: in the app's page they would have its privileges (its OPFS and IndexedDB, same-origin requests with its cookies). So **a pod with `hostExec.node` runs in an execution origin unless `executionOrigin` says otherwise**: by default the SDK's own, `Pod.defaultExecutionOrigin` (`https://webpodexec.top/webpod/v<SDK version>/sdk/exec-frame.html`, webpodjs/webpod-exec: per SDK version its `sdk/`, `engine/`, `fs-worker/`, `net-worker/`, `host-exec/` and the built-in images under `images/<name>/`, for any app), or one of yours. `executionOrigin: false` runs them in the app's page: **only for code you trust**. Pods without `hostExec.node` are not affected.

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

**A built-in image by name** (`Pod.boot({ image: "node-fast", hostExec: { node: true } })`, from 0.8.2) needs none of the `engine` above: with no `engine.fs` of the app's (or one as data without `init.imageUrl`), the frame takes the execution origin's copy of the image, `images/<name>/` next to its `sdk/`, and boots it as the Vite plugin's `bootPod` does: its `engine/`, its `fs-worker/` with the image's `root.erofs` and `root.erofs.wpim`, a 2 GiB data disk, the shared workspace (all of it with `hostExec.node`) and the host shares of the image's build.json, its `net-worker/`, the image's boot snapshot and its variants (`boot/`, `boot-384m/`, those it serves), and build.json's `guestPath` (`hostExec`) and `tools`. Each field the app gives wins; the FS Worker's `podId` is `persist`, else `"webpod"` (`bootPod`'s id). The names: `base`, `node`, `node-fast`, `python`, or `webpod/<name>`. Such a pod runs in `Pod.defaultExecutionOrigin` even without `hostExec` (an execution origin of your own with `executionOrigin`, laid out as webpodexec.top's), since its files are there; an image that origin does not serve fails with `ENOENT` (`EIO` when its build.json does not load), an execution origin of an SDK before 0.8.2 with `UNSUPPORTED`. In the app's page (`executionOrigin: false`) the app serves the image itself and passes `engine.fs` (`bootPod` does).

With `node-fast`, the FS Worker serves the host shares its build.json declares (0.5's: `webpod-home`, `webpod-tmp` and `webpod-trees`), whatever `init.shares` names: host processes then have a writable `$HOME` and `/tmp`, which the guest mounts too (packages/fs-worker/README.md "Host shares"), and its boot snapshot, whose devices they are, resumes.

- The controller runs in the frame, next to the FS and net Workers: the host Workers and their pool, node's lib (`node-lib.json` and its chunks, fetched once by the frame's page and shared, as the Workers may not fetch), the compiled wasm Modules, and the npm wasm cache in the workspace. `pod.hostExec` in the app is its proxy: `status` comes with the boot, `enabled` and the `fallback` events go over the control channel, `PodProcess.runner` is known at the spawn.
- `hostExec` crosses as data: `workerUrl`, `tree` (a URL or an `ArrayBuffer`, not a `SharedArrayBuffer`) and `sources` are resolved by the frame's page; `onLog` stays in the app; `createWorker`, `preflight` and `sources: false` are refused (`UNSUPPORTED`). The Worker defaults to the execution origin's `host-exec/worker.js`, npm's tree to its `host-exec/tree.bin` (the release's `webpod-npm-tree-<version>.bin`; without one, node runs there and npm does not).
- Their sockets go through the frame's net Worker, under its routes and the `deny` route for the app: npm reaches the registry, not the app.
- They do no TLS themselves: their HTTPS goes out through the browser's `fetch()` (the browser checks the certificate), and TLS that would cross the network as TLS bytes (a relay route) is refused. Their TLS servers (`https`, vite's `--https`) take plaintext: what connects to them comes from inside the browser (previews, `pod.fetch`, the guest, other host processes), never from the network, so the app's and the preview origin's HTTPS is what protects it. A host process's TLS to the pod's localhost is plaintext only to such a server; to any other server there (a proxy, a tunnel) it is refused (`docs/host-exec.md`, "Security").
- The default execution origin of a version answers only once that version is deployed (`docs/contributing/release.md`): before, a boot fails with `ENGINE_UNAVAILABLE` (the frame did not answer).

### Hosting it

A static host on **another site** than the app (another registrable domain: not a subdomain, which shares the app's cookies and counts as same-site; the SDK refuses an execution origin on the app's site, and warns when it cannot tell, such as two names under `co.uk`; an app that offers one knowingly, to have its pods use the app's storage where a browser limits a third-party frame's (Safari's quota, and its tracking prevention, which deletes a cross-site frame's storage, below), sets `Pod.allowSameSiteExecutionOrigin = true`: the pod's code there then gets the app's SameSite cookies with its requests and can set cookies for the app's domain, and the SDK warns of it). Its files sit in one directory per version, `webpod/v<version>/` (webpodexec.top and the vite plugin's `dist-exec/`), and the paths below are relative to that directory. It serves the SDK's `dist/` (as `sdk/`, with `exec-frame.html`), the engine, the FS and net Workers and the images, host-exec's `dist/` as a whole (as `host-exec/`: besides `worker.js` and `host-node.js`, the files the frame fetches for its Workers, `node-lib.json`, the wasm builds and host-node.js's chunks `host-node-*.js`, which `host-node-chunks.json` lists; a missing chunk is a warning naming it and its URL, and the process that needed it falls back to the guest), and `sdk/webpod-exec.json` listing the app origins that may attach (`{ "hosts": ["https://app.example.com"] }`; the frame refuses others). Headers:

| Path | Headers |
|---|---|
| everything | `Cross-Origin-Embedder-Policy: require-corp`, `Cross-Origin-Resource-Policy: cross-origin`, `Document-Isolation-Policy: isolate-and-require-corp` |
| `sdk/exec-frame.html` | `Content-Security-Policy: frame-ancestors <the app origins>; default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'` (a shared one: `connect-src 'self' https:`, below; `'wasm-unsafe-eval'`: the frame hands host processes' compiled wasm modules on, which Firefox refuses without it) |
| `fs-worker/*`, `net-worker/*` | `Content-Security-Policy: script-src 'self' 'wasm-unsafe-eval'` |
| `engine/*` | `Content-Security-Policy: script-src 'self' 'wasm-unsafe-eval' 'unsafe-eval'` |
| `host-exec/*` | `Content-Security-Policy: default-src 'self'; script-src 'self' blob: data: 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'none'` |

A release's `sdk/`, `fs-worker/`, `net-worker/` and `host-exec/` never change under their version's directory, so they can be cached for good (`Cache-Control: public, max-age=31536000, immutable`), as webpodexec.top and the vite plugin's `_headers` do. The frame reads `sdk/webpod-exec.json` with `cache: "no-store"`.

The engine's Worker needs `'unsafe-eval'`: `engine-worker.js` runs emscripten's file packager loader (`webpod-guest-load.js`) with `new Function`. Host process Workers need `'unsafe-eval'` too (node's builtins and CommonJS modules are compiled with `new Function`), and may not connect anywhere: `connect-src 'none'` blocks `fetch`, `WebSocket`, `XMLHttpRequest` and `EventSource` whatever npm's code does with them (their sockets go through the net Worker, `node-lib.json` comes from the frame's page; `blob:` for the ESM loader). The net Worker must keep `connect-src` open: the guest's requests are its `fetch()`. Give each path one CSP: a second one only narrows the first. The app's iframe gets `allow="cross-origin-isolated"` from the SDK. Through COOP and COEP a frame is isolated only in an isolated page, so in Firefox and Safari the app's page stays cross-origin isolated. Chromium (Chrome and Edge 137 and later) isolates the frame by its own `Document-Isolation-Policy`, whatever the page: one isolated by `Document-Isolation-Policy` rather than COOP and COEP (an app embedded in another site's page, which cannot send COOP), or one not isolated at all; the frame's Workers are isolated with it. Browsers without it ignore the header; COEP and CORP keep the frame isolated under a COOP / COEP page.

With `@webpodjs/vite-plugin`, `executionOrigin: true` serves it under `vite dev` and `vite preview` (port + 2 of the other loopback name: `127.0.0.1` for an app on `localhost`, another site), and `executionOrigin: { url, hosts }` makes `vite build` write it to `dist-exec/`, its files under `webpod/v<version>/`, with a `_headers` file (Netlify, Cloudflare Pages). `url` is where `dist-exec/` is hosted: `bootPod()` then boots in `<url>webpod/v<version>/sdk/exec-frame.html`. Its `hostExec` option serves @webpodjs/host-exec's Worker (and npm's tree) there with the CSP above and turns `executionOrigin` on unless it is `false`; `bootPod({ hostExec: { node: true } })` fills in their URLs.

**A shared execution origin** (one domain for many apps, like a preview domain) may admit any app (`{ "hosts": ["*"] }`, `frame-ancestors *`): browsers partition an embedded frame's storage by the top-level site, so each app gets an empty, separate execution origin of its own. Its frame's page also gets `connect-src 'self' https:` (`executionHeaders(path, ["*"])` of the vite plugin), since the apps' own images and boot snapshots are elsewhere (with CORS and `Cross-Origin-Resource-Policy: cross-origin`); the frame's page runs only the SDK's own scripts (`script-src 'self'`).

### An execution origin per embedder

Partitioning by the top-level site is not enough where many embedders share one: pages that are top-level pages of one domain (an IDE's tabs, one per site, on subdomains of a shared domain such as `<site>.apps.example`) would all frame one execution origin under that domain's site, so their pods would share one storage partition, and any one of them could boot, read or delete the others' pods. An execution origin namespaced by its embedder gives each embedding page's origin its own: `{key}` as the first label of the host name, such as `NAMESPACED_EXECUTION_ORIGIN` (`https://{key}.webpodexec.top/webpod/v<SDK version>/sdk/exec-frame.html`), is the key of the page that boots the pod. Browsers key a frame's storage by its origin as well as the top-level site, so `<key>.webpodexec.top` has storage of its own under any top-level site.

```js
import { NAMESPACED_EXECUTION_ORIGIN, Pod } from "@webpodjs/sdk";

Pod.defaultExecutionOrigin = NAMESPACED_EXECUTION_ORIGIN; // or executionOrigin: NAMESPACED_EXECUTION_ORIGIN for one boot
const pod = await Pod.boot({ image: "node-fast", hostExec: { node: true } });
// Pod.listStorage, deleteStorage, listSharedStorage and deleteSharedStorage take the same template.
const pods = await Pod.listStorage({ executionOrigin: NAMESPACED_EXECUTION_ORIGIN });
```

- **The key**: `executionKey(origin)`, the first 16 bytes of SHA-256 over the embedder's serialized origin, as 32 lowercase hex digits (`location.origin` of the page that boots the pod; an opaque origin has none). `resolveExecutionOrigin(url)` gives the URL with this page's key, and any URL without `{key}` as it is.
- **Only its embedder attaches.** The frame of a host whose first label is 32 hex digits answers only the page whose key that is, before it opens any storage (another embedder gets `UNSUPPORTED`: "is not the embedder of"). Its host also serves its pages (HTML) only to a request whose `Referer` is of that embedder's origin; the SDK's iframe sends its page's origin as the referrer (`referrerPolicy="origin"`), whatever the page's own policy.
- **It is opt-in.** `Pod.defaultExecutionOrigin` stays `https://webpodexec.top/...`: pods in it keep their storage there and do not move to a namespaced one, which starts empty.
- **Hosting one of your own**: the same files on every name `<key>.<domain>` (a wildcard DNS record and a wildcard route; a certificate for `*.<domain>`), with the check of the `Referer` above for the pages, and only of SDK versions whose frame checks its embedder (those that export `NAMESPACED_EXECUTION_ORIGIN`): an older frame admits any app its `webpod-exec.json` lists, `"*"` included, so another embedder would get into the key's storage. webpodjs/webpod-exec does this for webpodexec.top.
- With the vite plugin, `executionOrigin: { namespace: true }` serves it on `<key>.localhost` (port + 2) under `vite dev` and `vite preview`, in browsers that resolve `*.localhost` to loopback; for a build, give `{key}` in `url` (`url: "https://{key}.exec.example-sandbox.net/"`).

### Storage in an execution origin

The pods' storage (data disks, workspaces, snapshots, the pod CA) is the execution origin's, **partitioned by the embedding app's site**: the same pod embedded by another site starts empty; an app that moves to another domain loses its pods; clearing the app's site data clears them. Today's pods live in the app's own origin; for a single app nothing changes. `Pod.listStorage({ executionOrigin })` and `Pod.deleteStorage(id, { executionOrigin })` run in the frame, so they reach these pods; an execution origin deployed before 0.5 answers them `UNSUPPORTED`.

**Safari deletes a cross-site execution origin's storage**: WebKit's tracking prevention (ITP) deletes all the script-written storage (OPFS, IndexedDB, localStorage, Cache Storage) of a site the user has not interacted with as a first party, for weeks of browser use or ever, in every partition. It does so at its website-data removal: at most once an hour, set off by navigations and at the browser's launch. A cross-site execution origin is such a site, as the user only ever sees it in a frame: every pod in it, under every app, is deleted, while the app's own storage stays, and a pod open in a tab goes on with only what it has in memory. On iOS 26 (a simulator) it happened at the first reload after about an hour without a tap, and after Safari was ended and started again (ITP's records showed each removal). This is every Safari (macOS, iOS, iPadOS) and every browser on iOS and iPadOS, which are all WebKit. Those pods then boot empty, as new ones (the SDK says so: `pod.backend.storage.lost`, below). The default execution origin, `webpodexec.top`, is another site for every app. For pods that must persist in Safari, use a same-site execution origin: a subdomain of the app's own (`https://exec.app.example` for `https://app.example`) with `Pod.allowSameSiteExecutionOrigin = true` ("Hosting it" above), whose site is the app's, which the user interacts with. Its pods' code then gets the app's cookies that are set for the whole domain (`Domain=app.example`) with its requests: keep such cookies off it (cookies of the app's host only, without `Domain`, are not sent there), or give the app a domain whose cookies it can spare. Or run the pod in the app's page (`executionOrigin: false`: only for code you trust, "Host processes" above). In WebKit, a boot of a pod that keeps its storage (not `ephemeral`) in an execution origin of another site, `webpodexec.top` included, warns of this once per page (`engine.onLog`, else `console.warn`).

**WebKit gives a cross-origin frame a tenth of the top-level origin's quota**: gigabytes on Safari and iOS, 100 MB in Playwright's WebKit on Linux. A storage-heavy pod (images, snapshots, a large data disk) on a small iPhone can hit it earlier than the app would. A full origin is `ENOSPC`, in the guest (`No space left on device`) and for `pod.fs`, not `EIO`, also while many small files are written (npm): the write or create that finds no room gets it at once, and the workspace goes on working (remove files and write again; the few files accepted just before are written at its next sync).

**WebKit counts quota in 1 MiB blocks for each file written through a sync access handle** (its data included), which the FS Worker uses for workspace files past 16 KiB, the data disk's chunks and the image cache: Safari 27.2, iOS 18.6 and 26.0 (simulators) and Playwright's WebKit on Linux alike, top-level and in a cross-site frame. It is not given back when the handle is closed or the file removed, only once the page is gone: the next page starts from what the files hold. A handle opened only to read costs nothing; `createWritable` costs the bytes written (iOS 18 has no `createWritable`). Chromium reserves the same while a handle is open and gives it back on close. So where WebKit has `createWritable` and a small quota (Playwright's WebKit on Linux: about 1 GB, 100 MB in a frame of another site), the FS Worker writes new files with it: a workspace file past 16 KiB once it is closed (or fsynced, or at the next sync), whole; image cache chunks and snapshot blobs at once. A later change to such a file goes through a sync access handle and costs its MiB then; the data disk's chunks (4 MiB, written in place) and the metadata logs still use sync access handles. In Playwright's WebKit (a top-level page), booting node-fast from its snapshot counts 22.6 MB instead of 47 MB, and a host-mode `npm ci` of 154 packages after it 190 MB instead of 880 MB (the files hold 135 MB). But every `createWritable` stream leaves a copy of the whole file in the browser's temporary directory, which WebKit does not remove (macOS clears files unused for three days, iOS when it needs the room). Safari and iOS, whose quota is tens of GB (a few GB in a frame of another site) and grows with the usage, measure the origin's files before they refuse a request: there every file goes through a sync access handle (0.3.2), no copy is left, and `navigator.storage.estimate()` counts a MiB or more for each file written since WebKit last measured (an npm install's thousands of files: GB while the page lives), not what the files hold. iOS 18 has no `createWritable`. `packages/fs-worker/test/quota-cap.html` measures it in a browser, top-level or embedded by another site.

**Playwright's WebKit on Linux gives a top-level page about 1 GB** (Safari on a Mac, tens of GB): with each file written through a sync access handle counted as at least 1 MiB until the page is gone, a project of many small files can fill it. A host-mode `npm install` there then fails with `ENOSPC` part way, which npm logs as a warning of tar's: with `--loglevel=error` all that is left is an `exit 1` without a message. A new page starts from what the files hold.

**A pod whose storage the browser cleared** boots empty, as a new one, and the SDK tells it apart from a first boot. The app's page, whose own storage stays, notes where each pod it boots has storage. The boot that finds it gone sets `pod.backend.storage.lost` and logs a warning ([User Guide](guide.md), "Storage the Browser Cleared").

## Storage

Pods keep their data disk and caches in the origin's OPFS (IndexedDB where OPFS does not work). The data disk is stored in chunks, so the quota used follows what the guest wrote, not `dataSize` (default 2 GiB in `bootPod`; a freshly formatted disk takes about 20 MiB, `docs/design/storage.md`). Ask for persistent storage (`navigator.storage.persist()`) so the browser does not evict it.

iOS pays once per page load when the first pod opens its volumes: WebKit's first sync access handle operations after a page load take 0.3–0.55 s on the iOS 18.6 and 26.0 simulators, whatever the number of files in the origin's OPFS (none, or hundreds), but in the origin's very first page load; Safari on a Mac pays a few milliseconds, Playwright's WebKit on Linux about a second, also with 0 or 1000 files. Pass `engine.fs` as a factory (`fs: () => fsWorker(url, spec)`, or as data in an execution origin) rather than an attachment awaited before `Pod.boot`: the engine then starts while the FS Worker opens the volumes, and a boot snapshot is imported while the engine starts.
