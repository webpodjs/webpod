# webpod User Guide

[English](guide.md) | [简体中文](guide.zh-CN.md)

This guide covers how to embed and use **webpod** in web applications—from booting your first Linux container in a Vite app to managing files, networking, previews, fast Node.js host execution, and WebAssembly CLI tools.

---

## 1. Prerequisites & Browser Requirements

### Cross-Origin Isolation

`webpod` uses `SharedArrayBuffer` and WebAssembly threads for lock-free Worker communication and CPU emulation. Your application origin must be cross-origin isolated with the following HTTP response headers:

```http
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

If you use `@webpodjs/vite-plugin`, these headers are added automatically during `vite dev` and `vite preview`. For production deployments (CDNs, reverse proxies, static hosting), see [docs/deploy.md](deploy.md).

### Supported Browsers

- **Chromium** (Chrome / Edge): Full support (OPFS sync handles, JSPI, fast host execution).
- **Firefox**: Full support (OPFS, JSPI, workspace packs enabled by default).
- **Safari / WebKit (macOS & iOS)**: Supported with OPFS/IndexedDB fallback and workspace packs enabled by default. Pure guest emulation runs noticeably slower on WebKit; enable `hostExec` (`node-fast`) for Node.js workloads.

---

## 2. Installing Packages & Assets

A `webpod` deployment consists of three parts that must share the **same release version**:

1. **npm packages**: `@webpodjs/sdk`, `@webpodjs/fs-worker`, `@webpodjs/net-worker`, and optionally `@webpodjs/vite-plugin`, `@webpodjs/react`, `@webpodjs/host-exec`.
2. **Emulation engine**: `webpod-engine-qemu-wasm-<version>.tar.zst` (GPL-2.0, distributed separately).
3. **Container images**: Built-in images (`base`, `node`, `node-fast`, `python`) or custom images created with `webpod-build`.

> **Tip**: Keep the engine and images on the same release version. Each built-in image includes a boot snapshot bound to that release's engine build, enabling warm boots in a few seconds instead of a ~20 s cold Linux boot.

---

## 3. Booting a Pod

### With `@webpodjs/vite-plugin`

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
  id: "my-workspace",
});
```

### With `@webpodjs/sdk` Directly

```ts
import { Pod } from "@webpodjs/sdk";

const pod = await Pod.boot({
  id: "my-workspace",
  engine: {
    url: "/engine/engine-worker.js",
    manifestUrl: "/engine/engine-manifest.json",
  },
  image: "/images/node-fast/image-manifest.json",
  memoryMB: 1024,
  hostExec: { node: true },
});
```

Always call `await pod.dispose()` when tearing down a pod so pending OPFS/workspace writes are flushed cleanly.

---

## 4. Running Processes & Terminals

### One-shot Commands (`pod.exec`)

```ts
const res = await pod.exec("node", ["-e", "console.log(process.version)"], {
  cwd: "/workspace",
  env: { NODE_ENV: "development" },
});

console.log(res.exitCode, res.stdout, res.stderr);
```

`pod.exec` buffers up to `maxBuffer` (default 16 MiB) per stream. Pass `{ truncate: "tail" }` if you only want the trailing output of verbose commands.

### Streaming Processes & PTY (`pod.spawn`)

```ts
const proc = pod.spawn("sh", ["-l"], {
  cwd: "/workspace",
  pty: { cols: 80, rows: 24 },
});

// Pipe stdout to xterm.js or read chunks
const reader = proc.stdout.getReader();
const writer = proc.stdin.getWriter();

// Resize terminal or send signals
proc.resize?.(100, 30);
proc.kill("SIGINT");

const { exitCode, signal } = await proc.exit;
```

---

## 5. Filesystem, Persistence & Snapshots

A pod provides three storage layers:

| Mount | Backing Store | Behavior |
|---|---|---|
| `/` (root image) | Read-only EROFS chunks | Lazily fetched via HTTP Range and cached in OPFS |
| `/data` (overlay upper) | OPFS / IndexedDB block disk | Persistent across reloads; isolated per pod `id` |
| `/workspace` | Shared 9P volume (OPFS) | Directly readable/writable from both the page (`pod.fs`) and guest/host processes, with live change notifications and multi-tab sharing |

### File Operations

```ts
await pod.fs.mkdir("/workspace/src", { recursive: true });
await pod.fs.writeFile("/workspace/src/index.js", "console.log('hi');\n");
const content = await pod.fs.readFile("/workspace/src/index.js", "utf8");
const entries = await pod.fs.readdir("/workspace/src");
```

For bulk writes (e.g., importing a template), pass `{ durable: false }` and call `await pod.fs.sync()` once at the end, or use `pod.fs.importTar()` / `pod.fs.exportTar()`.

### Snapshots

```ts
// Save a snapshot of memory + disk state
const snap = await pod.snapshot("after-install");

// Restore later or export/import across sessions
await pod.restore(snap.id);
```

See [docs/design/storage.md](design/storage.md) for quota management, workspace packs, and IndexedDB fallback behavior.

---

## 6. Networking & Live Previews

### Outbound Networking (Egress)

By default, guest and host processes route HTTP(S) and WebSocket traffic through the browser's `fetch()` and `WebSocket` APIs via a transparent per-pod CA. This works out of the box for CORS-enabled endpoints (including npm and PyPI).

For endpoints without CORS headers or raw TCP/UDP protocols, configure a CORS proxy or L4 relay:

```ts
const pod = await bootPod({
  image: "node-fast",
  network: {
    corsProxy: "https://cors.example.com",
    relay: {
      url: "wss://relay.example.com",
      token: "<jwt>",
    },
  },
});
```

For untrusted workloads, restrict egress with `mode: "none"` and explicit allowlist routes (see [docs/deploy.md](deploy.md)).

### Inbound Previews (`pod.net.expose` & `pod.fetch`)

Expose any TCP port listening inside the pod (either a guest process or a host-exec server):

```ts
// Expose port 5173 on an isolated preview origin for an <iframe>
const url = await pod.net.expose(5173, preview);

// Or call the pod's HTTP server directly from your app
const resp = await pod.fetch("http://localhost:5173/api/health");
```

By default, previews run on an isolated preview origin so guest-served pages cannot access your app's DOM, cookies, or OPFS storage.

---

## 7. Fast Node.js (`hostExec`) & Wasm CLI Tools (`wpm`)

### Host Execution Mode

Pure x86-64 CPU emulation is great for compatibility, but Node.js package installs and bundlers are much faster on the browser's native JS engine. Using the `node-fast` image with `hostExec: { node: true }`:

- `node`, `npm`, `npx`, `pnpm`, `yarn`, `corepack`, and major bundlers/frameworks (Vite, Next.js, Angular, Astro, Nuxt, SvelteKit, Gatsby, Jest, Vitest, Prisma, TypeScript) run in dedicated host Web Workers inside an isolated execution origin.
- Native addons with WebAssembly substitutes (`esbuild`, `rollup`, `rolldown`, `lightningcss`, `@swc/core`, `better-sqlite3`, `sqlite3`, `sharp`, `oxlint`, `oxfmt`, etc.) load automatically.
- Anything unsupported transparently falls back to the Linux guest.

See [docs/host-exec.md](host-exec.md) for options, security isolation, and known differences from native Node.js.

### Installing WebAssembly CLI Tools (`wpm`)

Built-in Node images include `wpm`, a lightweight package manager for WebAssembly CLI tools that run at near-native speed:

```sh
# Inside the pod shell:
wpm install git ripgrep jq sqlite
wpm install pyodide     # Python 3.14 + pip + uvicorn/FastAPI/Flask/Django
wpm install cpython     # Fast CPython 3.15 script runtime
wpm install postgres    # PostgreSQL (PGlite) server + psql
wpm install valkey      # Valkey/Redis server + CLI
wpm install php duckdb curl pandoc
```

You can also install tools programmatically via `pod.tools.install("git")` or pin versions per project in `.webpod/tools.json`. See [docs/tools.md](tools.md).

---

## 8. React Components (`@webpodjs/react`)

`@webpodjs/react` provides ready-made UI primitives:

- `<PodProvider boot={...} preview={...}>`: Manages pod lifecycle and context.
- `<PodTerminal />`: Interactive xterm.js terminal attached to a shell PTY.
- `<PodPreview port={3000} />`: Sandboxed iframe preview with loading and retry UI.
- `<PodFileTree />`: Live file explorer bound to `/workspace`.
- `usePod()` / `useProcess()`: Hooks for interacting with the active pod.

Check out `mini-ide` and `agent-sandbox` in [webpod-examples](https://github.com/webpodjs/webpod-examples) for complete working applications.
