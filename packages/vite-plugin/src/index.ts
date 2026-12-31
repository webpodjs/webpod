// @webpodjs/vite-plugin: run webpod pods in a Vite app.
//
// - Cross-origin isolation (COOP same-origin, COEP require-corp) on the dev and preview servers.
// - Hosts the engine build, the FS and net Workers, pod images and the preview service worker
//   under <base>webpod/v<version>/ (Range requests, MIME types, CORP; a release's packages cached
//   for good under vite preview) and <base>webpod-sw.js, and copies them into the build.
// - `hostExec`: @webpodjs/host-exec's node Worker and npm's read-only tree, for host processes.
// - `virtual:webpod`: their URLs and bootPod(), built on @webpodjs/sdk's public API.
// - `previewOrigin`: previews on an origin of their own (the SDK's preview relay), served next to
//   the dev and preview servers and written apart from the build.
import { createHash, createHmac } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { ServerOptions as HttpsOptions } from "node:https";
import { createRequire } from "node:module";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import type { Logger, Plugin, ResolvedConfig } from "vite";
import { ASSET_HEADERS, inside, sendFile } from "./serve.js";

export { parseRange } from "./serve.js";

/**
 * `data` as the gzip copy the SDK fetches first (`<file>.gz`: npm's tree for host processes, 17 MB, a quarter of
 * that gzipped, which CDNs do not compress as application/octet-stream): gzip (RFC 1952) with `data`'s size in the
 * header's extra field, subfield "WP" (8 bytes, little-endian), so the page decodes it straight into a buffer of that
 * size. Serve it as it is (application/octet-stream), not with Content-Encoding.
 */
export function gzipCopy(data: Uint8Array): Buffer {
  const head = Buffer.from([0x1f, 0x8b, 8, 4, 0, 0, 0, 0, 2, 0xff, 12, 0, 0x57, 0x50, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  head.writeBigUInt64LE(BigInt(data.length), 16);
  const tail = Buffer.alloc(8);
  tail.writeUInt32LE(crc32(data), 0);
  tail.writeUInt32LE(data.length >>> 0, 4);
  return Buffer.concat([head, deflateRawSync(data, { level: 9 }), tail]);
}

/** The layout's single files into `out`, npm's tree with its gzip copy (gzipCopy). */
function copyFiles(files: [string, string][], out: string): void {
  for (const [p, file] of files) {
    if (!existsSync(file)) continue;
    cpSync(file, join(out, p), { dereference: true });
    if (p === "host-exec/tree.bin") writeFileSync(join(out, p + ".gz"), gzipCopy(readFileSync(file)));
  }
}

export interface WebpodPluginOptions {
  /**
   * Engine build directory: engine-manifest.json and the files it names. Unset: no engine, for an app whose pods are
   * all host-only (`bootPod({ guest: false })`, needs `hostExec`).
   */
  engine?: string;
  /**
   * Pod images by name: directories with `root.erofs` and `root.erofs.wpim` (and the optional
   * `root.erofs.wpz`, `root.erofs.prefetch.json`, `boot/`), as written by `webpod-build`.
   */
  images?: Record<string, string>;
  /**
   * URL path of the assets under Vite's `base`. Default `"webpod"`. They are in its `v<version>/` (the installed
   * @webpodjs/sdk's), as webpodexec.top's: `<base>webpod/v0.5.0/fs-worker/`, ...
   */
  path?: string;
  /** FS Worker build (default: the `dist` of the installed `@webpodjs/fs-worker`). */
  fsWorker?: string;
  /** Net Worker build (default: the `dist` of `@webpodjs/net-worker`); `false`: no guest networking. */
  netWorker?: string | false;
  /** Send COOP/COEP from the dev and preview servers. Default true. */
  isolation?: boolean;
  /** Copy the assets into the build output. Default true; `{ images: false }` leaves the images out. */
  copy?: boolean | { images?: boolean };
  /**
   * Development only (`vite dev`): tokens for a local webpod-relay, so pods get raw TCP / UDP
   * without a backend. The dev server answers `<base>webpod/relay-token` with an HS256 token signed
   * with the secret in `secretEnv` (default `WEBPOD_RELAY_SECRET`, >= 32 bytes; the relay runs with
   * `--secret-env` on the same variable), and `virtual:webpod` exports `devRelay` (`{ url, getToken }`)
   * for `bootPod({ network: { relay: devRelay } })`. In a build and in `vite preview` `devRelay` is
   * null: there your backend issues tokens (docs/design/relay-protocol.md, "Issuing tokens").
   */
  devRelay?: DevRelayOptions;
  /**
   * Previews (`pod.net.expose`, `<PodPreview>`) on an origin of their own, so that the pages a
   * guest serves cannot reach the app's DOM, storage, OPFS or tokens (docs/deploy.md, "Previews
   * and isolation"). `vite dev` and `vite preview` serve it on the next port of the same host; a
   * build writes it to `outDir`, for a static host of its own at `url`. `preview` from
   * `virtual:webpod` then points `pod.net.expose` at it. Unset: the SDK's default
   * (`Pod.defaultPreviewRelay`, its own preview origins); `false`: previews on the app's origin, through
   * the preview service worker the plugin serves (only preview code you trust).
   */
  previewOrigin?: boolean | PreviewOriginOptions;
  /**
   * Pods in an execution origin (`Pod.boot({ executionOrigin })`): the engine, the FS and net Workers
   * and the guest run in a cross-origin iframe on a site of their own, so neither the pod's code nor
   * its storage share the app's origin (docs/deploy.md, "Execution origin"). `vite dev` and `vite
   * preview` serve it on another port of the other loopback name (127.0.0.1 for an app on
   * localhost, and the other way round: another site); a build writes it to `outDir`, for a static
   * host of its own at `url`. `bootPod` from `virtual:webpod` then boots there. Default true
   * with `hostExec`; `false` then runs host processes in the app's page (only for code you trust).
   */
  executionOrigin?: boolean | ExecutionOriginOptions;
  /**
   * Host processes (experimental, `Pod.boot({ hostExec })`: node, npm and npx run in the browser
   * next to the guest): @webpodjs/host-exec's node Worker under <base>webpod/v<version>/host-exec/ and
   * in the execution origin's webpod/v<version>/host-exec/, where its CSP lets it send no request at all
   * (its sockets go through the net Worker). `bootPod({ hostExec: { node: true } })` fills in its URLs.
   */
  hostExec?: boolean | HostExecPluginOptions;
}

export interface HostExecPluginOptions {
  /** host-exec build (default: the `dist` of the installed `@webpodjs/host-exec`). */
  dir?: string;
  /**
   * The read-only tree host processes see at "/" (npm and its dependencies, as host-exec's
   * test/npm-tree.mjs packs it), a file, served as host-exec/tree.bin (its URL with its content hash:
   * `urls.hostExecTree`). Without it node runs, npm does not.
   */
  tree?: string;
}

export interface ExecutionOriginOptions {
  /** Its port under `vite dev` and `vite preview`. Default: the app's port + 2. */
  port?: number;
  /**
   * Builds: the URL where the execution origin's files (`outDir`) are hosted, e.g.
   * `"https://exec.example-sandbox.net/"`, on another site than the app's. They are under
   * `webpod/v<version>/` as webpodexec.top's (the frame: `<url>webpod/v<version>/sdk/exec-frame.html`), so
   * `"https://webpodexec.top/"` boots there instead, with its own copies of the files.
   */
  url?: string;
  /** Builds: origins of the deployed app, which may use it (`webpod-exec.json`, `frame-ancestors`); `["*"]` for any. */
  hosts?: string[];
  /** Builds: where its files go, relative to the root. Default `"dist-exec"`. */
  outDir?: string;
  /**
   * `vite dev` and `vite preview`: an execution origin of the app's page's own, `<key>.localhost` on `port`
   * (`executionKey(location.origin)`; `{key}` in `virtual:webpod`'s `executionOrigin`), as
   * `https://{key}.webpodexec.top/` gives one per embedder (docs/deploy.md, "An execution origin per embedder"). Its
   * pages are served only to the embedder whose key the host has (the request's `Referer`). For a build, put `{key}`
   * in `url` instead. Needs a browser that resolves `*.localhost` to loopback.
   */
  namespace?: boolean;
}

export interface PreviewOriginOptions {
  /** Its port under `vite dev` and `vite preview`. Default: the app's port + 1. */
  port?: number;
  /**
   * Builds: the URL of the deployed preview origin (the directory of its files), e.g.
   * `"https://preview.example-usercontent.com/"`, or with `{id}` an origin per preview
   * (`"https://{id}.preview.example-usercontent.com/"`, wildcard DNS). Default: the app's host on
   * `port`, as with `vite preview`.
   */
  url?: string;
  /**
   * Builds: origins of the deployed app, which may use it (`webpod-preview.json`,
   * `frame-ancestors`); `["*"]` for any, with an origin per preview.
   */
  hosts?: string[];
  /** Builds: where its files go, relative to the root. Default `"dist-preview"`. */
  outDir?: string;
}

export interface DevRelayOptions {
  /** Default `ws://127.0.0.1:8790/v1/connect` (`webpod-relay serve --listen 127.0.0.1:8790`). */
  url?: string;
  secretEnv?: string;
  /** Token claims: `sub` (default "dev"), `allow` (host:port patterns), lifetime in seconds (600). */
  sub?: string;
  allow?: string[];
  ttl?: number;
}

/** An HS256 relay token (docs/design/relay-protocol.md). */
export function relayToken(secret: string, { sub = "dev", allow, ttl = 600 }: { sub?: string; allow?: string[]; ttl?: number } = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const body = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub, aud: "webpod-relay", iat: now, exp: now + ttl, ...(allow ? { allow } : {}) })}`;
  return `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`;
}

/** Headers that make a page cross-origin isolated (`SharedArrayBuffer`). */
export const ISOLATION_HEADERS = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

const VIRTUAL = "virtual:webpod";
/** The preview service worker, at the app's root: its scope must contain the page (`ready`). */
const SW = "webpod-sw.js";
const RESOLVED = "\0" + VIRTUAL;

/** `<pkg>/dist`, resolved from the app first, then from this plugin. */
function packageDist(name: string, appRoot: string): string | null {
  for (const from of [join(appRoot, "package.json"), import.meta.url]) {
    try {
      return join(dirname(createRequire(from).resolve(`${name}/package.json`)), "dist");
    } catch {
      // not installed there
    }
  }
  return null;
}

function sdkFile(file: string, appRoot: string): string {
  for (const from of [join(appRoot, "package.json"), import.meta.url]) {
    try {
      return createRequire(from).resolve(`@webpodjs/sdk/${file}`);
    } catch {
      // not installed there
    }
  }
  throw new Error(`@webpodjs/vite-plugin: cannot find @webpodjs/sdk/${file}; install @webpodjs/sdk`);
}

/** The `@webpodjs/` package `dir` is the dist of (its package.json, or its parent's), or null. */
function packageOf(dir: string): { name: string; version: string } | null {
  for (const p of [join(dir, "package.json"), join(dir, "..", "package.json")]) {
    try {
      const { name, version } = JSON.parse(readFileSync(p, "utf8")) as { name?: unknown; version?: unknown };
      if (typeof name === "string" && name.startsWith("@webpodjs/") && typeof version === "string") return { name, version };
    } catch {
      // none there
    }
  }
  return null;
}

/** The files of a version (the SDK's) under a release's path: never changed, so cached for good. */
const IMMUTABLE = "public, max-age=31536000, immutable";

/** Files of a preview origin, by path: the SDK's relay page and its preview service worker. */
const PREVIEW_FILES = ["preview-relay.html", "preview-relay.js", "preview-serviceworker.js"];

interface Layout {
  /** Images that have a boot snapshot (`<dir>/boot/boot.json`, `webpod-build snapshot`). */
  bootSnapshots: string[];
  /** The images' boot snapshot variants (boot-<ram>/ directories next to boot/). */
  bootVariants: Record<string, string[]>;
  /** Host shares an image declares (build.json `shares`, `webpod-build build --share`): its FS Worker serves them. */
  shares: Record<string, string[]>;
  /** Tool packages an image's pods get launchers for (build.json `tools`, `webpod-build build --tools`). */
  tools: Record<string, unknown[]>;
  /** What an image's PATH directories hold (build.json `guestPath`): hostExec routes with it before the guest is up. */
  guestPath: Record<string, Record<string, string[]>>;
  /** Vite's base, ending in "/": the preview service worker's scope. */
  root: string;
  /** URL prefix, ending in "/" (the dev relay's tokens are under it). */
  prefix: string;
  /** The app's asset URLs: prefix + "v<version>/", the installed @webpodjs/sdk's version (webpodexec.top's layout). */
  assets: string;
  /** [path under assets (and under the execution origin's root) ending in "/", directory]. */
  mounts: [string, string][];
  /**
   * Mounts (and the execution origin's "sdk/") whose files are cached for good under `vite preview` and in the
   * execution origin's _headers: the packages of a release (not the repository's 0.0.0) at the SDK's version.
   */
  immutable: Set<string>;
  /** hostExec.tree's content hash: its URL's query, so that it changes with it. */
  treeHash: string | null;
  serviceWorker: string;
  images: string[];
  net: boolean;
  /** `vite dev` with `devRelay`: the relay URL and token settings. */
  devRelay: (Required<Pick<DevRelayOptions, "url" | "secretEnv">> & DevRelayOptions) | null;
  /** `vite build`. */
  build: boolean;
  /** `previewOrigin`: its options and files (name -> path). */
  previewOrigin: { options: PreviewOriginOptions; files: Record<string, string> } | null;
  /** `previewOrigin: false`: previews on the app's origin, whatever the SDK's default. */
  previewOff: boolean;
  /** `executionOrigin`: its options, the SDK's dist (served as `sdk/`) and the directory of its files ("webpod/v<version>/", as webpodexec.top's). */
  executionOrigin: { options: ExecutionOriginOptions; sdk: string; root: string } | null;
  /** `executionOrigin: false` given: host processes run in the app's page. */
  hostInPage: boolean;
  /** Single files under assets: [path, file] (host-exec/tree.bin). */
  files: [string, string][];
  /** `hostExec`: whether there is a tree. */
  hostExec: { tree: boolean } | null;
}

function layout(o: WebpodPluginOptions, config: ResolvedConfig): Layout {
  const path = (o.path ?? "webpod").replace(/^\/+|\/+$/g, "");
  const root = config.base.endsWith("/") ? config.base : config.base + "/";
  const prefix = `${root}${path}/`;
  const fsDir = o.fsWorker ?? packageDist("@webpodjs/fs-worker", config.root);
  if (!fsDir) throw new Error("@webpodjs/vite-plugin: set fsWorker or install @webpodjs/fs-worker");
  const netDir = o.netWorker === false ? null : (o.netWorker ?? packageDist("@webpodjs/net-worker", config.root));
  if (!o.engine && !o.hostExec) throw new Error("@webpodjs/vite-plugin: set engine, or hostExec for host-only pods (bootPod({ guest: false }))");
  const sdkDist = dirname(sdkFile("preview-serviceworker.js", config.root));
  const version = packageOf(sdkDist)?.version ?? "0.0.0";
  const mounts: [string, string][] = [...(o.engine ? [["engine/", resolve(config.root, o.engine)] as [string, string]] : []), ["fs-worker/", resolve(config.root, fsDir)]];
  if (netDir) mounts.push(["net-worker/", resolve(config.root, netDir)]);
  const hx = o.hostExec === true ? {} : o.hostExec || null;
  const files: [string, string][] = [];
  if (hx) {
    const hostDir = hx.dir ?? packageDist("@webpodjs/host-exec", config.root);
    if (!hostDir) throw new Error("@webpodjs/vite-plugin: set hostExec.dir or install @webpodjs/host-exec");
    mounts.push(["host-exec/", resolve(config.root, hostDir)]);
    if (hx.tree) files.push(["host-exec/tree.bin", resolve(config.root, hx.tree)]);
  }
  // Host processes run apart from the app unless it says otherwise.
  const exec = o.executionOrigin ?? (hx ? true : undefined);
  for (const [name, dir] of Object.entries(o.images ?? {})) {
    if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error(`@webpodjs/vite-plugin: bad image name ${name}`);
    mounts.push([`images/${name}/`, resolve(config.root, dir)]);
  }
  for (const [, dir] of [...mounts, ...files]) {
    if (!existsSync(dir)) config.logger.warn(`[webpod] ${dir} does not exist`);
  }
  // A release's packages at its version: their files never change under v<version>/. The engine, the images and the
  // tree are the app's own files, which may.
  const immutable = new Set<string>();
  if (version !== "0.0.0") {
    for (const [m, dir] of mounts) {
      const p = /^(fs-worker|net-worker|host-exec)\/$/.test(m) ? packageOf(dir) : null;
      if (p && p.name === `@webpodjs/${m.slice(0, -1)}` && p.version === version) immutable.add(m);
    }
    immutable.add("sdk/");
  }
  let treeHash: string | null = null;
  const tree = files.find(([p]) => p === "host-exec/tree.bin")?.[1];
  if (tree && existsSync(tree)) treeHash = createHash("sha256").update(readFileSync(tree)).digest("hex").slice(0, 16);
  const bootSnapshots = Object.entries(o.images ?? {})
    .filter(([, dir]) => existsSync(join(resolve(config.root, dir), "boot", "boot.json")))
    .map(([name]) => name);
  // Its variants (webpod-images' boot-<ram>/: another guest RAM), which the SDK chooses among (a constrained device's).
  const bootVariants: Record<string, string[]> = {};
  for (const name of bootSnapshots) {
    const dir = resolve(config.root, o.images![name]);
    const variants = readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && /^boot-[A-Za-z0-9._-]+$/.test(e.name) && existsSync(join(dir, e.name, "boot.json")))
      .map((e) => e.name)
      .sort();
    if (variants.length) bootVariants[name] = variants;
  }
  // build.json's shares: the 9P devices of the image's boot snapshot besides the workspace (webpod-home, webpod-tmp,
  // webpod-trees).
  // build.json's tools: wpm's launchers for its pods (bootPod's tools).
  // build.json's guestPath: its PATH directories' names (hostExec's routes before the guest is up).
  const shares: Record<string, string[]> = {}, tools: Record<string, unknown[]> = {}, guestPath: Record<string, Record<string, string[]>> = {};
  for (const [name, dir] of Object.entries(o.images ?? {})) {
    try {
      const b = JSON.parse(readFileSync(join(resolve(config.root, dir), "build.json"), "utf8")) as { shares?: unknown; tools?: unknown; guestPath?: unknown };
      if (Array.isArray(b.shares) && b.shares.length) shares[name] = b.shares.filter((x): x is string => typeof x === "string");
      if (Array.isArray(b.tools) && b.tools.length) tools[name] = b.tools;
      if (b.guestPath && typeof b.guestPath === "object" && !Array.isArray(b.guestPath)) {
        const g = Object.entries(b.guestPath).filter(([d, n]) => d.startsWith("/") && Array.isArray(n) && n.every((x) => typeof x === "string"));
        if (g.length) guestPath[name] = Object.fromEntries(g) as Record<string, string[]>;
      }
    } catch {
      // no build.json: no shares
    }
  }
  return {
    bootSnapshots,
    bootVariants,
    shares,
    tools,
    guestPath,
    root,
    prefix,
    assets: `${prefix}v${version}/`,
    mounts,
    immutable,
    treeHash,
    serviceWorker: sdkFile("preview-serviceworker.js", config.root),
    images: Object.keys(o.images ?? {}),
    net: netDir !== null,
    devRelay:
      o.devRelay && config.command === "serve" && !config.isProduction
        ? { url: "ws://127.0.0.1:8790/v1/connect", secretEnv: "WEBPOD_RELAY_SECRET", ...o.devRelay }
        : null,
    build: config.command === "build",
    previewOff: o.previewOrigin === false,
    previewOrigin: o.previewOrigin
      ? {
          options: o.previewOrigin === true ? {} : o.previewOrigin,
          files: Object.fromEntries(PREVIEW_FILES.map((f) => [f, sdkFile(f, config.root)])),
        }
      : null,
    executionOrigin: exec ? { options: exec === true ? {} : exec, sdk: dirname(sdkFile("exec-frame.html", config.root)), root: `webpod/v${version}/` } : null,
    hostInPage: o.executionOrigin === false,
    files,
    hostExec: hx ? { tree: files.length > 0 } : null,
  };
}

/**
 * Host process Workers: no request leaves them (connect-src 'none'; their sockets go through the
 * net Worker); node's builtins and CommonJS modules are compiled with new Function, ES modules
 * load from blob: URLs (the small ones host-exec makes, from data: URLs), napi-wasm substitutes are wasm.
 */
export const HOST_EXEC_CSP = "default-src 'self'; script-src 'self' blob: data: 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'none'";

/**
 * Headers of an execution origin's files (docs/deploy.md, "Execution origin"): embedded by the
 * app's isolated page (COEP and CORP), or isolated by its own Document-Isolation-Policy where the
 * browser has it (Chromium: under a page isolated by DIP rather than COOP / COEP too); the frame's
 * page loads and connects to this origin only and evaluates no script (a shared one, hosts ["*"],
 * also connects to https: for the apps' own images), but takes the wasm modules host process Workers
 * compiled, to hand them to the others (Firefox deserializes one only where wasm may run); Workers compile wasm; the engine's Worker
 * also evaluates its file packager's loader; host process Workers send no requests
 * (HOST_EXEC_CSP).
 */
export function executionHeaders(path: string, hosts: string[]): Record<string, string> {
  const h: Record<string, string> = {
    "Cross-Origin-Embedder-Policy": "require-corp",
    "Cross-Origin-Resource-Policy": "cross-origin",
    "Document-Isolation-Policy": "isolate-and-require-corp",
  };
  if (path.endsWith("/exec-frame.html")) {
    // A shared execution origin (any app) loads the apps' own images and boot snapshots (with
    // CORS and CORP cross-origin) from their hosts.
    const connect = hosts.includes("*") ? "'self' https:" : "'self'";
    // 'wasm-unsafe-eval': host-exec's Workers share their compiled wasm modules through the frame, and Firefox refuses
    // to deserialize a WebAssembly.Module in a page whose CSP does not allow wasm (messageerror).
    h["Content-Security-Policy"] = `frame-ancestors ${hosts.length ? hosts.join(" ") : "'none'"}; default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src ${connect}`;
  } else if (/(^|\/)host-exec\//.test(path)) {
    h["Content-Security-Policy"] = HOST_EXEC_CSP;
  } else if (/\.m?js$/.test(path)) {
    h["Content-Security-Policy"] = /(^|\/)engine\//.test(path) ? "script-src 'self' 'wasm-unsafe-eval' 'unsafe-eval'" : "script-src 'self' 'wasm-unsafe-eval'";
  }
  return h;
}

/** The key an execution origin's host name is namespaced for (`<key>.<domain>`, the SDK's exec/namespace.ts), or null. */
export function namespaceKeyOf(host: string): string | null {
  const name = host.replace(/:\d+$/, "").toLowerCase();
  const first = name.split(".")[0];
  return name.includes(".") && /^[0-9a-f]{32}$/.test(first) ? first : null;
}

/** The key (the SDK's executionKey) of the origin a `Referer` names, or null. */
export function refererKey(referer: string | undefined): string | null {
  if (!referer) return null;
  let origin: string;
  try {
    origin = new URL(referer).origin;
  } catch {
    return null;
  }
  return origin === "null" ? null : createHash("sha256").update(origin).digest("hex").slice(0, 32);
}

/**
 * The execution origin's file at `path` (from its root), under webpod/v<version>/: `sdk/` (the SDK's dist, with
 * exec-frame.html) and the asset mounts; and the mount it is in ("sdk/", "host-exec/", ...).
 */
function executionFile(l: Layout, path: string): { file: string | null; mount: string | null } {
  const root = l.executionOrigin!.root;
  if (!path.startsWith(root)) return { file: null, mount: null };
  const rel = path.slice(root.length);
  if (rel.startsWith("sdk/")) return { file: inside(l.executionOrigin!.sdk, rel.slice(4)), mount: "sdk/" };
  const single = l.files.find(([p]) => p === rel);
  if (single) return { file: single[1], mount: null };
  const mount = l.mounts.find(([m]) => rel.startsWith(m));
  return mount ? { file: inside(mount[1], rel.slice(mount[0].length)), mount: mount[0] } : { file: null, mount: null };
}

/**
 * The Cache-Control of a file of `mount` (null: a single file, hostExec.tree), asked for with `search` (the URL's
 * query): a release's packages are cached for good (`vite preview`, not `vite dev`), as the tree with its content
 * hash next to them; else revalidated (sendFile's no-cache).
 */
function cacheControl(l: Layout, mount: string | null, search: string, dev: boolean): Record<string, string> {
  if (dev) return {};
  const tree = mount === null && l.treeHash !== null && search === `?${l.treeHash}` && l.immutable.has("host-exec/");
  return tree || (mount !== null && l.immutable.has(mount)) ? { "Cache-Control": IMMUTABLE } : {};
}

/**
 * Serves the execution origin next to the dev or preview server `app` (once it listens): the
 * other loopback name (another site than the app's), on `port`. Its files are under its root's
 * webpod/v<version>/; a release's packages cached for good unless `dev`.
 */
function serveExecutionOrigin(l: Layout, app: Server, https: HttpsOptions | undefined, logger: Logger, dev: boolean): void {
  app.once("listening", () => {
    const addr = app.address() as AddressInfo;
    const port = l.executionOrigin!.options.port ?? addr.port + 2;
    const scheme = https ? "https" : "http";
    const hosts = [`${scheme}://localhost:${addr.port}`, `${scheme}://127.0.0.1:${addr.port}`];
    const handler = (req: IncomingMessage, res: ServerResponse) => {
      let path: string, search: string;
      try {
        const u = new URL(req.url ?? "/", "http://x");
        path = decodeURIComponent(u.pathname);
        search = u.search;
      } catch {
        res.writeHead(400).end();
        return;
      }
      const headers = executionHeaders(path, hosts);
      // A host of an embedder's own (<key>.localhost): its pages for that embedder only, as webpodexec.top's.
      const key = namespaceKeyOf(req.headers.host ?? "");
      if (key !== null && /\.(html?|xhtml|svg|xml)$/i.test(path) && refererKey(req.headers.referer) !== key) {
        res.writeHead(403, { ...headers, "Content-Type": "text/plain; charset=utf-8" }).end(`this execution origin is the one of the embedder whose key is ${key}\n`);
        return;
      }
      if (path === `/${l.executionOrigin!.root}sdk/webpod-exec.json`) {
        res.writeHead(200, { ...headers, "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify({ hosts }));
        return;
      }
      const { file, mount } = executionFile(l, path.slice(1));
      if (file && (req.method === "GET" || req.method === "HEAD") && sendFile(req, res, file, { ...headers, ...cacheControl(l, mount, search, dev) })) return;
      res.writeHead(404, headers).end();
    };
    const server = https ? createHttpsServer(https, handler) : createServer(handler);
    server.on("error", (e) => logger.error(`[webpod] execution origin on port ${port}: ${e.message}`));
    const shown = l.executionOrigin!.options.namespace ? `${scheme}://<key>.localhost:${port}/${l.executionOrigin!.root} (<key>: the app page's, executionKey)` : `${scheme}://127.0.0.1:${port}/${l.executionOrigin!.root} (localhost:${port} for an app on 127.0.0.1)`;
    server.listen(port, "127.0.0.1", () => logger.info(`  webpod execution origin: ${shown}`));
    app.once("close", () => server.close());
  });
}

/**
 * A build's execution origin, in `outDir` (default dist-exec), for a static host of its own: its files under
 * webpod/v<version>/, as webpodexec.top's.
 */
function writeExecutionOrigin(l: Layout, config: ResolvedConfig, images: boolean): void {
  const { options, sdk, root } = l.executionOrigin!;
  const out = resolve(config.root, options.outDir ?? "dist-exec");
  const files = join(out, root);
  const hosts = options.hosts ?? [];
  if (!options.url) config.logger.warn(`[webpod] executionOrigin.url is not set: this build expects its execution origin on port + 2 of the other loopback name (vite preview)`);
  if (!hosts.length) config.logger.warn(`[webpod] executionOrigin.hosts is not set: ${out} lets no app use it; list the app's origins`);
  mkdirSync(files, { recursive: true });
  cpSync(sdk, join(files, "sdk"), { recursive: true, dereference: true, filter: (src) => !src.endsWith(".map") && !src.endsWith(".d.ts") });
  for (const [m, dir] of l.mounts) {
    if (!images && m.startsWith("images/")) continue;
    const filter = (src: string) => !(/[\\/]boot(-[^\\/]+)?[\\/](ram|data)\.img$/.test(src) && existsSync(src + ".wpz"));
    if (existsSync(dir)) cpSync(dir, join(files, m), { recursive: true, dereference: true, filter });
  }
  copyFiles(l.files, files);
  writeFileSync(join(files, "sdk", "webpod-exec.json"), JSON.stringify({ hosts }, null, 2) + "\n");
  // Netlify and Cloudflare Pages; other hosts need the same headers configured. Paths that match
  // several blocks get every block's headers, and a second CSP would only narrow the first: so
  // each CSP is on paths no other CSP block matches. A release's packages are cached for good
  // (webpod-exec.json too, which the frame reads with cache: "no-store").
  const at = `/${root}`;
  const csp = (path: string) => ({ "Content-Security-Policy": executionHeaders(path, hosts)["Content-Security-Policy"] });
  const cache = (m: string): Record<string, string> => (l.immutable.has(m) ? { "Cache-Control": IMMUTABLE } : {});
  const block = (path: string, h: Record<string, string>) => `${path}\n${Object.entries(h).map(([k, v]) => `  ${k}: ${v}\n`).join("")}`;
  writeFileSync(
    join(out, "_headers"),
    [
      block("/*", executionHeaders("/", hosts)),
      block(`${at}sdk/exec-frame.html`, csp(`${at}sdk/exec-frame.html`)),
      ...(l.immutable.has("sdk/") ? [block(`${at}sdk/*`, cache("sdk/"))] : []),
      block(`${at}engine/*`, csp(`${at}engine/x.js`)),
      ...l.mounts.filter(([m]) => m.endsWith("-worker/") || m === "host-exec/").map(([m]) => block(`${at}${m}*`, { ...csp(`${at}${m}x.js`), ...cache(m) })),
    ].join(""),
  );
}

/** Headers of a preview origin's files: embedded by the app (`hosts`), cross-origin isolated or not. */
function previewHeaders(hosts: string[]): Record<string, string> {
  return {
    ...ASSET_HEADERS,
    "Cross-Origin-Resource-Policy": "cross-origin",
    "Content-Security-Policy": `frame-ancestors ${hosts.length ? hosts.join(" ") : "'none'"}`,
  };
}

/**
 * Serves the preview origin next to the dev or preview server `app` (once it listens): same host
 * and address, the next port. The app is the same host name on the app's port.
 */
function servePreviewOrigin(l: Layout, app: Server, https: HttpsOptions | undefined, logger: Logger): void {
  const files = l.previewOrigin!.files;
  app.once("listening", () => {
    const addr = app.address() as AddressInfo;
    const port = l.previewOrigin!.options.port ?? addr.port + 1;
    const scheme = https ? "https" : "http";
    const handler = (req: IncomingMessage, res: ServerResponse) => {
      let path: string;
      let hostname: string;
      try {
        path = new URL(req.url ?? "/", "http://x").pathname;
        hostname = new URL(`http://${req.headers.host ?? "localhost"}`).hostname;
      } catch {
        res.writeHead(400).end();
        return;
      }
      const hosts = [`${scheme}://${hostname}:${addr.port}`];
      const headers = previewHeaders(hosts);
      if (path === "/webpod-preview.json") {
        res.writeHead(200, { ...headers, "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify({ hosts }));
        return;
      }
      const file = files[path.slice(1)];
      if (file && (req.method === "GET" || req.method === "HEAD") && sendFile(req, res, file, headers)) return;
      res.writeHead(404, { ...headers, "Content-Type": "text/html" }).end(
        `<!doctype html><meta charset="utf-8"><title>webpod previews</title><p>This is the webpod preview origin of the app on port ${addr.port}. Previews open from the app.</p>`,
      );
    };
    const server = https ? createHttpsServer(https, handler) : createServer(handler);
    server.on("error", (e) => logger.error(`[webpod] preview origin on port ${port}: ${e.message}`));
    server.listen(port, addr.address, () => logger.info(`  webpod previews: ${scheme}://localhost:${port}/`));
    app.once("close", () => server.close());
  });
}

/** A build's preview origin, in `outDir` (default dist-preview), for a static host of its own. */
function writePreviewOrigin(l: Layout, config: ResolvedConfig): void {
  const { options, files } = l.previewOrigin!;
  const out = resolve(config.root, options.outDir ?? "dist-preview");
  const hosts = options.hosts ?? [];
  if (!options.url) config.logger.warn(`[webpod] previewOrigin.url is not set: this build expects its preview origin on the port after the app's (vite preview)`);
  if (!hosts.length) config.logger.warn(`[webpod] previewOrigin.hosts is not set: ${out} lets no app use it; list the app's origins`);
  mkdirSync(out, { recursive: true });
  for (const [name, file] of Object.entries(files)) copyFileSync(file, join(out, name));
  writeFileSync(join(out, "webpod-preview.json"), JSON.stringify({ hosts }, null, 2) + "\n");
  // Netlify and Cloudflare Pages; other hosts need the same headers configured.
  const headers = Object.entries(previewHeaders(hosts)).filter(([k]) => k !== "Cross-Origin-Opener-Policy");
  writeFileSync(join(out, "_headers"), `/*\n${headers.map(([k, v]) => `  ${k}: ${v}\n`).join("")}`);
}

/** `<base>webpod/relay-token` on the dev server (`devRelay`). */
function relayTokenResponse(l: Layout, res: ServerResponse): void {
  const r = l.devRelay!;
  const secret = process.env[r.secretEnv] ?? "";
  const headers = { ...ASSET_HEADERS, "Content-Type": "text/plain", "Cache-Control": "no-store" };
  if (Buffer.byteLength(secret) < 32) {
    res.writeHead(500, headers).end(`webpod devRelay: set ${r.secretEnv} (>= 32 bytes) for vite and for webpod-relay serve --secret-env ${r.secretEnv}\n`);
    return;
  }
  res.writeHead(200, headers).end(relayToken(secret, r));
}

/** The connect middleware serving the assets of `l` (and, on the dev server, dev relay tokens). */
function middleware(l: Layout, dev = false) {
  return (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    let path: string, search: string;
    try {
      const u = new URL(req.url ?? "/", "http://x");
      path = decodeURIComponent(u.pathname);
      search = u.search;
    } catch {
      return next();
    }
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    if (path === `${l.root}${SW}` && sendFile(req, res, l.serviceWorker)) return;
    if (!path.startsWith(l.prefix)) return next();
    if (dev && l.devRelay && path === `${l.prefix}relay-token`) return relayTokenResponse(l, res);
    if (!path.startsWith(l.assets)) {
      res.writeHead(404, ASSET_HEADERS).end();
      return;
    }
    const rel = path.slice(l.assets.length);
    const single = l.files.find(([p]) => p === rel)?.[1];
    const mount = single ? undefined : l.mounts.find(([m]) => rel.startsWith(m));
    const file = single ?? (mount && inside(mount[1], rel.slice(mount[0].length)));
    if (file && sendFile(req, res, file, cacheControl(l, mount?.[0] ?? null, search, dev))) return;
    res.writeHead(404, ASSET_HEADERS).end();
  };
}

/** Expression for the relay URL of `previewOrigin`: `url` in a build, else the app's host on `port`. */
function previewRelay(l: Layout): string {
  const { url, port } = l.previewOrigin!.options;
  // Not new URL(): `{id}` (an origin per preview) is no valid host name.
  if (url && l.build) return JSON.stringify((url.endsWith("/") ? url : url + "/") + "preview-relay.html");
  const p = port ?? '((Number(location.port) || (location.protocol === "https:" ? 443 : 80)) + 1)';
  return `location.protocol + "//" + location.hostname + ":" + ${p} + "/preview-relay.html"`;
}

/** Expression for the URL of the execution origin's exec-frame.html: `url` in a build, else the other loopback name on `port`. */
function executionFrame(l: Layout): string {
  const { options: { url, port, namespace }, root } = l.executionOrigin!;
  // (`{key}`, an execution origin per embedder, stays as it is: the URL parser keeps it)
  if (url && l.build) return JSON.stringify(new URL(`${root}sdk/exec-frame.html`, url.endsWith("/") ? url : url + "/").href);
  const p = port ?? '((Number(location.port) || (location.protocol === "https:" ? 443 : 80)) + 2)';
  if (namespace) return `location.protocol + "//{key}.localhost:" + ${p} + ${JSON.stringify(`/${root}sdk/exec-frame.html`)}`;
  return `location.protocol + "//" + (location.hostname === "127.0.0.1" ? "localhost" : "127.0.0.1") + ":" + ${p} + ${JSON.stringify(`/${root}sdk/exec-frame.html`)}`;
}

/** Source of `virtual:webpod`. */
function client(l: Layout): string {
  const images = Object.fromEntries(
    l.images.map((n) => [
      n,
      {
        imageUrl: `${l.assets}images/${n}/root.erofs`,
        manifestUrl: `${l.assets}images/${n}/root.erofs.wpim`,
        ...(l.bootSnapshots.includes(n) ? { boot: `${l.assets}images/${n}/boot/` } : {}),
        ...(l.bootVariants[n] ? { bootVariants: l.bootVariants[n].map((v) => `${l.assets}images/${n}/${v}/`) } : {}),
        ...(l.shares[n] ? { shares: l.shares[n] } : {}),
        ...(l.tools[n] ? { tools: l.tools[n] } : {}),
        ...(l.guestPath[n] ? { guestPath: l.guestPath[n] } : {}),
      },
    ]),
  );
  return `import { Pod, fsWorker, netWorker, resolveExecutionOrigin } from "@webpodjs/sdk";

/** The plugin's assets, as webpodexec.top's under the SDK's version: <base>webpod/v<version>/. */
export const base = ${JSON.stringify(l.assets)};
/** URL of the execution origin's page (plugin option executionOrigin), or null: pods boot in this page. */
export const executionOrigin = ${l.executionOrigin ? executionFrame(l) : "null"};
export const urls = {
  engineManifest: ${l.mounts.some(([m]) => m === "engine/") ? 'base + "engine/engine-manifest.json"' : "null"},
  fsWorker: base + "fs-worker/worker.js",
  netWorker: ${l.net ? 'base + "net-worker/worker.js"' : "null"},
  /** Host processes (plugin option hostExec): the node Worker and npm's read-only tree. */
  hostExec: ${l.hostExec ? 'base + "host-exec/worker.js"' : "null"},
  hostExecTree: ${l.hostExec?.tree ? `base + ${JSON.stringify(`host-exec/tree.bin${l.treeHash ? `?${l.treeHash}` : ""}`)}` : "null"},
  serviceWorker: ${JSON.stringify(`${l.root}${SW}?coep=require-corp`)},
};
export const images = ${JSON.stringify(images)};
/** Development relay (plugin option devRelay, vite dev only): bootPod({ network: { relay: devRelay } }). */
export const devRelay = ${
    l.devRelay
      ? `{ url: ${JSON.stringify(l.devRelay.url)}, getToken: () => fetch(${JSON.stringify(`${l.prefix}relay-token`)}).then(async (r) => { if (!r.ok) throw new Error(await r.text()); return r.text(); }) }`
      : "null"
  };
${
    l.previewOrigin
      ? `/** Options for pod.net.expose(): previews on the plugin's preview origin (previewOrigin). */
export const preview = { relay: ${previewRelay(l)} };`
      : `/**
 * Options for pod.net.expose(): the SDK's default preview origin (Pod.defaultPreviewRelay), or with
 * previewOrigin: false (or an SDK without one) the preview service worker the plugin serves, scoped to the app.
 */
export const preview = { serviceWorker: urls.serviceWorker, scope: ${JSON.stringify(l.root)}${l.previewOff ? ", relay: false" : ""} };`
  }

/**
 * Registers the preview service worker and waits until it is active. bootPod does it first: a
 * worker activating while the pod's Workers run can stay "activating" in Firefox (clients.claim).
 * With a preview origin (previewOrigin, or the SDK's default) the app's origin has none: the preview
 * origin registers its own.
 */
export async function registerPreview() {
  const c = globalThis.navigator?.serviceWorker;
  if (!c || (preview.relay ?? Pod.defaultPreviewRelay)) return null;
  const reg = (await c.getRegistration(preview.scope)) ?? (await c.register(urls.serviceWorker, { scope: preview.scope }));
  const w = reg.installing ?? reg.waiting ?? reg.active;
  if (w && w.state !== "activated") {
    await new Promise((resolve) => {
      const check = () => (w.state === "activated" || w.state === "redundant") && resolve();
      w.addEventListener("statechange", check);
      check();
    });
  }
  return reg;
}

/**
 * Boots a pod on one of the plugin's images (default: the first). A new pod of an image with a
 * boot snapshot resumes it instead of booting Linux (and boots cold if it does not match).
 */
export async function bootPod(options = {}) {
  if (options.preview !== false) await registerPreview();
  // A host-only pod (guest: false): no engine and no image, host processes only.
  const hostOnly = options.guest === false;
  // (guest "on-demand": host-only until pod.attachGuest(), with the image's engine and volumes for then)
  const onDemand = options.guest === "on-demand";
  const name = options.image ?? Object.keys(images)[0];
  const image = hostOnly ? {} : images[name];
  if (!image) throw new Error("webpod: unknown image " + name + "; add it to the Vite plugin's images");
  if (!hostOnly && !urls.engineManifest) throw new Error("webpod: the Vite plugin has no engine: set its engine, or bootPod({ guest: false, hostExec: { node: true } }) for a host-only pod");
  const id = options.id ?? "webpod";
  const log = {
    onLog: options.onLog ?? ((level, text) => (level === "warn" || level === "error") && console.warn("[webpod]", text)),
  };
  // In the execution origin (unless options.executionOrigin is false) its own copies of the
  // assets, the Workers passed as data: the plugin's, or the one of the URL of an exec-frame.html given
  // here (another deploy of the same files, chosen at run time).
  // (with {key} in its host name: this page's own, whose URLs the assets' are)
  const given = typeof options.executionOrigin === "string" ? new URL(options.executionOrigin, location.href).href : executionOrigin;
  const frame = given && options.executionOrigin !== false ? await resolveExecutionOrigin(given) : given;
  const exec = options.executionOrigin === false ? null : frame && new URL("../", frame).href;
  const at = (url) => (exec ? exec + url.slice(base.length) : url);
  // Host processes: the plugin's Worker and tree, where the pod runs. In this page only when the
  // app says so (executionOrigin: false here or in the plugin's options): code npm installs would
  // run with the app's privileges.
  // (a host-only pod's are node's at once; host-exec's logs onLog's too, unless hostExec has an onLog of its own)
  const hostExec = (options.hostExec || hostOnly || onDemand) && {
    ...(urls.hostExec ? { workerUrl: at(urls.hostExec), ...(urls.hostExecTree ? { tree: at(urls.hostExecTree) } : {}) } : {}),
    ...(hostOnly || onDemand ? { node: true } : {}),
    // (what the image's PATH holds: a wpm tool spawned before the guest is up is routed as once it is)
    ...(image?.guestPath ? { guestPath: image.guestPath } : {}),
    ...log,
    ...options.hostExec,
  };
  if (hostExec?.node && !exec && options.executionOrigin !== false && !${l.hostInPage}) {
    throw new Error("webpod: host processes run in an execution origin: set the Vite plugin's hostExec (or executionOrigin), or bootPod({ executionOrigin: false }) to run them in this page, only for code you trust");
  }
  const init = hostOnly ? {
    // No disks; all of the workspace shared, the host shares ($HOME, /tmp) of node-fast, and the origin's tool store.
    podId: id, imageUrl: null, workspace: { localPaths: [] }, shares: ["webpod-home", "webpod-tmp", "webpod-tools"], ...options.fs,
  } : {
    podId: id, imageUrl: at(image.imageUrl), manifestUrl: at(image.manifestUrl),
    // The shared /workspace (9p) by default, as webpod-build's boot snapshots have it; host
    // processes need all of it shared (node_modules too).
    dataSize: options.dataSize ?? 2 ** 31, workspace: options.workspace === false ? false : hostExec?.node ? { localPaths: [] } : {},
    // The image's host shares (hostExec's $HOME and /tmp): their devices are in its boot snapshot's layout.
    ...(image.shares ? { shares: image.shares } : {}), ...(onDemand ? { volumes: "later" } : {}), ...options.fs,
  };
  // An ephemeral pod (nothing of it kept: its storage in memory): no persist name, its FS Worker's init says so.
  if (options.ephemeral) init.ephemeral = options.ephemeral;
  const persist = options.ephemeral ? {} : { persist: id };
  // A new pod of an image with a boot snapshot resumes it instead of booting Linux (the SDK boots
  // cold if anything does not match: engine, memory, cmdline, devices, image).
  // The image's boot snapshot and its variants (the SDK chooses: the app's memory, a constrained device's).
  const bootSnapshot = (options.boot ?? (image.boot && (image.bootVariants ? [image.boot, ...image.bootVariants].map(at) : at(image.boot)))) || undefined;
  const noNet = options.network === false || !urls.netWorker;
  // The image's tools (build.json): their launchers, downloaded on first use; options.tools replaces them.
  const tools = options.tools ?? image.tools;
  if (hostOnly) {
    const fs = exec ? { url: at(urls.fsWorker), init, options: log } : () => fsWorker(urls.fsWorker, init, log);
    const net = noNet ? undefined : exec ? { url: at(urls.netWorker), options: log } : netWorker(urls.netWorker, log);
    return Pod.boot({
      guest: false,
      executionOrigin: exec ? frame : false,
      waitFor: options.waitFor,
      ...persist,
      ephemeral: options.ephemeral,
      isolation: "require",
      network: options.network || undefined,
      engine: { fs, net, ...log },
      hostExec,
      tools: options.tools,
    });
  }
  if (exec) {
    return Pod.boot({
      executionOrigin: frame,
      ...(onDemand ? { guest: "on-demand" } : {}),
      waitFor: options.waitFor,
      memory: options.memory ?? (bootSnapshot ? undefined : "1GiB"),
      cpus: options.cpus,
      ...persist,
      ephemeral: options.ephemeral,
      isolation: "require",
      network: options.network || undefined,
      engine: {
        manifestUrl: at(urls.engineManifest),
        fs: { url: at(urls.fsWorker), init, options: log },
        net: noNet ? undefined : { url: at(urls.netWorker), options: log },
        bootSnapshot,
        bootSnapshotResume: options.bootSnapshotResume,
        cmdline: options.cmdline,
        ...log,
        onConsole: options.onConsole,
      },
      hostExec,
      tools,
    });
  }
  return Pod.boot({
    executionOrigin: false,
    ...(onDemand ? { guest: "on-demand" } : {}),
    waitFor: options.waitFor,
    // Left unset with a boot snapshot: the SDK takes it from its boot.json (as the vCPUs and cmdline).
    memory: options.memory ?? (bootSnapshot ? undefined : "1GiB"),
    cpus: options.cpus,
    ...persist,
    ephemeral: options.ephemeral,
    isolation: "require",
    network: options.network || undefined,
    engine: {
      manifestUrl: urls.engineManifest,
      // A factory: the FS Worker opens while the engine starts (and a boot snapshot's boot.json loads).
      fs: () => fsWorker(urls.fsWorker, init, log),
      net: noNet ? undefined : netWorker(urls.netWorker, log),
      bootSnapshot,
      bootSnapshotResume: options.bootSnapshotResume,
      cmdline: options.cmdline,
      ...log,
      onConsole: options.onConsole,
    },
    hostExec,
    tools,
  });
}
`;
}

/**
 * The isolation headers on every response of a server, before Vite's own middlewares: Vite adds server.headers (and
 * preview.headers) to its 200s only, not to the 304s that revalidate a static file, a public file or a transformed
 * module, and WebKit takes the headers of a Worker script revalidated under a service worker (the preview one, or the
 * app's own) from the 304: it refused the Worker under require-corp.
 */
const isolate = (_req: IncomingMessage, res: ServerResponse, next: () => void) => {
  for (const [k, v] of Object.entries(ISOLATION_HEADERS)) res.setHeader(k, v);
  next();
};

export default function webpod(options: WebpodPluginOptions): Plugin {
  let config: ResolvedConfig;
  let l: Layout;
  return {
    name: "webpod",
    config() {
      // Vite before 8 bundles the SDK into node_modules/.vite/deps/ under vite dev, where its ring pumps' Worker (`new
      // URL("./pump-worker.js", import.meta.url)`) has no file: a pod in the page never had its engine's channels
      // pumped. Vite merges this with the app's own exclude. (Vite 5 and 6 give no version here.)
      const major = Number(this?.meta?.viteVersion?.split(".")[0] ?? 0);
      const deps = major < 8 ? { optimizeDeps: { exclude: ["@webpodjs/sdk"] } } : {};
      if (options.isolation === false) return deps;
      return { ...deps, server: { headers: ISOLATION_HEADERS }, preview: { headers: ISOLATION_HEADERS } };
    },
    configResolved(c) {
      config = c;
      l = layout(options, c);
    },
    configureServer(server) {
      if (options.isolation !== false) server.middlewares.use(isolate);
      server.middlewares.use(middleware(l, true));
      if (l.previewOrigin && server.httpServer) servePreviewOrigin(l, server.httpServer as Server, config.server.https, config.logger);
      if (l.executionOrigin && server.httpServer) serveExecutionOrigin(l, server.httpServer as Server, config.server.https, config.logger, true);
    },
    configurePreviewServer(server) {
      if (options.isolation !== false) server.middlewares.use(isolate);
      server.middlewares.use(middleware(l));
      if (l.previewOrigin) servePreviewOrigin(l, server.httpServer as Server, config.preview.https, config.logger);
      if (l.executionOrigin) serveExecutionOrigin(l, server.httpServer as Server, config.preview.https, config.logger, false);
    },
    resolveId(id) {
      return id === VIRTUAL ? RESOLVED : undefined;
    },
    load(id) {
      return id === RESOLVED ? client(l) : undefined;
    },
    writeBundle() {
      if (config.command !== "build" || config.build.ssr) return;
      if (l.previewOrigin) writePreviewOrigin(l, config);
      const images = typeof options.copy === "object" ? options.copy.images !== false : true;
      if (l.executionOrigin) writeExecutionOrigin(l, config, images);
      if (options.copy === false) return;
      const out = join(resolve(config.root, config.build.outDir), l.assets.slice(config.base.length));
      for (const [m, dir] of l.mounts) {
        if (!images && m.startsWith("images/")) continue;
        // A boot snapshot's raw RAM and data disk are sparse (GiBs once copied) and only a fallback
        // for their packs.
        const filter = (src: string) => !(/[\\/]boot(-[^\\/]+)?[\\/](ram|data)\.img$/.test(src) && existsSync(src + ".wpz"));
        if (existsSync(dir)) cpSync(dir, join(out, m), { recursive: true, dereference: true, filter });
      }
      copyFiles(l.files, out);
      cpSync(l.serviceWorker, join(resolve(config.root, config.build.outDir), SW));
    },
  };
}
