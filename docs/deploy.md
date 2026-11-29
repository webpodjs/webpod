# Deploying a webpod app

A webpod app is static files: the page, the engine and Worker builds, pod images. What a host has
to provide is a few headers and Range requests.

## Headers

The page must be cross-origin isolated (`SharedArrayBuffer`: the engine's memory, its rings):

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

Use `require-corp`, not `credentialless`: Safari has no `credentialless`. Every subresource then
needs to be same-origin, or CORS, or carry `Cross-Origin-Resource-Policy: cross-origin`; Workers
and their scripts inherit the policy, so serve them with the same two headers. `vite dev` and
`vite preview` already send them with `@webpod/vite-plugin`.

| Host | How |
|---|---|
| Netlify, Cloudflare Pages | a `_headers` file: `/*` then the two headers, indented |
| Vercel | `vercel.json`: `{ "headers": [{ "source": "/(.*)", "headers": [{ "key": "Cross-Origin-Opener-Policy", "value": "same-origin" }, { "key": "Cross-Origin-Embedder-Policy", "value": "require-corp" }] }] }` |
| nginx | `add_header Cross-Origin-Opener-Policy same-origin always; add_header Cross-Origin-Embedder-Policy require-corp always;` |
| Caddy | `header { Cross-Origin-Opener-Policy same-origin; Cross-Origin-Embedder-Policy require-corp }` |
| GitHub Pages (no custom headers) | the SDK's `coi-serviceworker.js`: `ensureCrossOriginIsolation({ serviceWorkerUrl: "/coi-serviceworker.js" })` before booting registers it and reloads once; register `coi-serviceworker.js?preview` instead of the preview worker (one worker per scope) and serve `preview-serviceworker.js` next to it |

Check in the console: `crossOriginIsolated === true`.

## What `vite build` produces

```
dist/index.html, dist/assets/...      the app
dist/webpod-sw.js                     preview service worker (pod.net.expose), scope: the app
dist/webpod/engine/                   engine build (engine-manifest.json, .wasm, .data, ...)
dist/webpod/fs-worker/, net-worker/   Workers (worker.js, pkg/*.wasm)
dist/webpod/images/<name>/            pod images, unless copy: { images: false }
```

The service worker must stay at the app's root (its scope has to contain the page). `.wasm`
must be served as `application/wasm` (streaming compilation).

## Images

An image is `root.erofs` (the disk), `root.erofs.wpim` (its chunk manifest), optionally
`root.erofs.wpz` (the same chunks deflate-compressed, about a third of the size, read instead when
present), `root.erofs.prefetch.json` (boot profile) and `boot/` (a boot snapshot). The FS Worker
reads the disk lazily with HTTP Range requests, verifies every chunk against the manifest and caches
it in OPFS, so the host needs Range support (all static hosts and object stores have it) and
nothing else. Images are large (node: 175 MB, 60 MB packed): host them once on a CDN rather than
in every build, with CORS for the app's origin:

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

Files are content-addressed through the manifest: cache them forever and publish a new image under
a new path. Boot snapshots (`webpod-build snapshot`, `docs/design/snapshot.md`) go next to the image
in `boot/`, with the same CORS headers: `boot.json`, `devstate.bin`, and `ram.img` / `data.img`
as their `.wpim` and `.wpz` (the raw files are sparse and only a fallback). They are tied to the
engine build: make them again with each new engine, and pass their URL with the image's
(`bootPod({ ..., boot: "https://cdn.example/images/node/boot/" })`).

## Guest networking: CORS proxy and relay

Guest HTTP(S) goes through the browser's `fetch()`, so it only reaches servers that allow the app's
origin (CORS). For the rest (package registries, git, arbitrary APIs) deploy the CORS proxy, and for
raw TCP (databases, SSH) the L4 relay: `edge/cloudflare` is both, on Cloudflare Workers
(`npx wrangler deploy`); `crates/webpod-cors-proxy` and `crates/webpod-relay` are self-hosted
versions. Protocols: `docs/cors-proxy-protocol.md`, `docs/relay-protocol.md`. Both take tokens
issued by your backend, so only your app's users can use them:

```js
await bootPod({
  image: "node",
  network: {
    corsProxy: { url: "https://edge.example/v1/fetch", token },
    relay: { url: "wss://edge.example/v1/connect", getToken: () => fetch("/api/relay-token").then((r) => r.text()) },
    routes: [{ host: "registry.npmjs.org", via: "cors-proxy" }],
  },
});
```

## Storage

Pods keep their data disk and caches in the origin's OPFS (IndexedDB where OPFS does not work).
Browsers count an OPFS file at its full size, so a formatted data disk uses its whole
`dataSize` of quota (default 512 MiB in `bootPod`). Ask for persistent storage
(`navigator.storage.persist()`) so the browser does not evict it.
