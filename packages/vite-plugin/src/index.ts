// @webpod/vite-plugin: run webpod pods in a Vite app.
//
// - Cross-origin isolation (COOP same-origin, COEP require-corp) on the dev and preview servers.
// - Hosts the engine build, the FS and net Workers, pod images and the preview service worker
//   under <base>webpod/ (Range requests, MIME types, CORP) and <base>webpod-sw.js, and copies
//   them into the build.
// - `virtual:webpod`: their URLs and bootPod(), built on @webpod/sdk's public API.
import { createHmac } from "node:crypto";
import { cpSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join, resolve } from "node:path";
import type { Plugin, ResolvedConfig } from "vite";
import { ASSET_HEADERS, inside, sendFile } from "./serve.js";

export { parseRange } from "./serve.js";

export interface WebpodPluginOptions {
  /** Engine build directory: engine-manifest.json and the files it names. */
  engine: string;
  /**
   * Pod images by name: directories with `root.erofs` and `root.erofs.wpim` (and the optional
   * `root.erofs.wpz`, `root.erofs.prefetch.json`, `boot/`), as written by `webpod-build`.
   */
  images?: Record<string, string>;
  /** URL path of the assets under Vite's `base`. Default `"webpod"`. */
  path?: string;
  /** FS Worker build (default: the `dist` of the installed `@webpod/fs-worker`). */
  fsWorker?: string;
  /** Net Worker build (default: the `dist` of `@webpod/net-worker`); `false`: no guest networking. */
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
   * null: there your backend issues tokens (docs/relay-protocol.md, "Issuing tokens").
   */
  devRelay?: DevRelayOptions;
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

/** An HS256 relay token (docs/relay-protocol.md). */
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
      return createRequire(from).resolve(`@webpod/sdk/${file}`);
    } catch {
      // not installed there
    }
  }
  throw new Error(`@webpod/vite-plugin: cannot find @webpod/sdk/${file}; install @webpod/sdk`);
}

interface Layout {
  /** Images that have a boot snapshot (`<dir>/boot/boot.json`, `webpod-build snapshot`). */
  bootSnapshots: string[];
  /** Vite's base, ending in "/": the preview service worker's scope. */
  root: string;
  /** URL prefix, ending in "/". */
  prefix: string;
  /** [path under prefix ending in "/", directory]. */
  mounts: [string, string][];
  serviceWorker: string;
  images: string[];
  net: boolean;
  /** `vite dev` with `devRelay`: the relay URL and token settings. */
  devRelay: (Required<Pick<DevRelayOptions, "url" | "secretEnv">> & DevRelayOptions) | null;
}

function layout(o: WebpodPluginOptions, config: ResolvedConfig): Layout {
  const path = (o.path ?? "webpod").replace(/^\/+|\/+$/g, "");
  const root = config.base.endsWith("/") ? config.base : config.base + "/";
  const prefix = `${root}${path}/`;
  const fsDir = o.fsWorker ?? packageDist("@webpod/fs-worker", config.root);
  if (!fsDir) throw new Error("@webpod/vite-plugin: set fsWorker or install @webpod/fs-worker");
  const netDir = o.netWorker === false ? null : (o.netWorker ?? packageDist("@webpod/net-worker", config.root));
  const mounts: [string, string][] = [
    ["engine/", resolve(config.root, o.engine)],
    ["fs-worker/", resolve(config.root, fsDir)],
  ];
  if (netDir) mounts.push(["net-worker/", resolve(config.root, netDir)]);
  for (const [name, dir] of Object.entries(o.images ?? {})) {
    if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error(`@webpod/vite-plugin: bad image name ${name}`);
    mounts.push([`images/${name}/`, resolve(config.root, dir)]);
  }
  for (const [, dir] of mounts) {
    if (!existsSync(dir)) config.logger.warn(`[webpod] ${dir} does not exist`);
  }
  const bootSnapshots = Object.entries(o.images ?? {})
    .filter(([, dir]) => existsSync(join(resolve(config.root, dir), "boot", "boot.json")))
    .map(([name]) => name);
  return {
    bootSnapshots,
    root,
    prefix,
    mounts,
    serviceWorker: sdkFile("preview-serviceworker.js", config.root),
    images: Object.keys(o.images ?? {}),
    net: netDir !== null,
    devRelay:
      o.devRelay && config.command === "serve" && !config.isProduction
        ? { url: "ws://127.0.0.1:8790/v1/connect", secretEnv: "WEBPOD_RELAY_SECRET", ...o.devRelay }
        : null,
  };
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
    let path: string;
    try {
      path = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
    } catch {
      return next();
    }
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    if (path === `${l.root}${SW}` && sendFile(req, res, l.serviceWorker)) return;
    if (!path.startsWith(l.prefix)) return next();
    if (dev && l.devRelay && path === `${l.prefix}relay-token`) return relayTokenResponse(l, res);
    const rel = path.slice(l.prefix.length);
    const mount = l.mounts.find(([m]) => rel.startsWith(m));
    const file = mount && inside(mount[1], rel.slice(mount[0].length));
    if (file && sendFile(req, res, file)) return;
    res.writeHead(404, ASSET_HEADERS).end();
  };
}

/** Source of `virtual:webpod`. */
function client(l: Layout): string {
  const images = Object.fromEntries(
    l.images.map((n) => [
      n,
      {
        imageUrl: `${l.prefix}images/${n}/root.erofs`,
        manifestUrl: `${l.prefix}images/${n}/root.erofs.wpim`,
        ...(l.bootSnapshots.includes(n) ? { boot: `${l.prefix}images/${n}/boot/` } : {}),
      },
    ]),
  );
  return `import { Pod, fsWorker, netWorker } from "@webpod/sdk";

export const base = ${JSON.stringify(l.prefix)};
export const urls = {
  engineManifest: base + "engine/engine-manifest.json",
  fsWorker: base + "fs-worker/worker.js",
  netWorker: ${l.net ? 'base + "net-worker/worker.js"' : "null"},
  serviceWorker: ${JSON.stringify(`${l.root}${SW}?coep=require-corp`)},
};
export const images = ${JSON.stringify(images)};
/** Development relay (plugin option devRelay, vite dev only): bootPod({ network: { relay: devRelay } }). */
export const devRelay = ${
    l.devRelay
      ? `{ url: ${JSON.stringify(l.devRelay.url)}, getToken: () => fetch(base + "relay-token").then(async (r) => { if (!r.ok) throw new Error(await r.text()); return r.text(); }) }`
      : "null"
  };
/** Options for pod.net.expose(): the preview service worker served by the plugin, scoped to the app. */
export const preview = { serviceWorker: urls.serviceWorker, scope: ${JSON.stringify(l.root)} };

/**
 * Registers the preview service worker and waits until it is active. bootPod does it first: a
 * worker activating while the pod's Workers run can stay "activating" in Firefox (clients.claim).
 */
export async function registerPreview() {
  const c = globalThis.navigator?.serviceWorker;
  if (!c) return null;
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
  const name = options.image ?? Object.keys(images)[0];
  const image = images[name];
  if (!image) throw new Error("webpod: unknown image " + name + "; add it to the Vite plugin's images");
  const id = options.id ?? "webpod";
  const log = {
    onLog: options.onLog ?? ((level, text) => (level === "warn" || level === "error") && console.warn("[webpod]", text)),
  };
  let volumes = null;
  const init = {
    podId: id, imageUrl: image.imageUrl, manifestUrl: image.manifestUrl,
    // The shared /workspace (9p) by default, as webpod-build's boot snapshots have it.
    dataSize: options.dataSize ?? 2 ** 31, workspace: options.workspace === false ? false : {}, ...options.fs,
  };
  const openFs = () => fsWorker(urls.fsWorker, init, { ...log, onMessage: (m) => m.type === "volumes" && (volumes = m) });
  const boot = (fs, snapshot) =>
    Pod.boot({
      memory: options.memory ?? "1GiB",
      cpus: options.cpus,
      persist: id,
      isolation: "require",
      network: options.network || undefined,
      engine: {
        manifestUrl: urls.engineManifest,
        fs,
        // A net Worker serves one engine: every boot gets its own.
        net: options.network === false || !urls.netWorker ? undefined : netWorker(urls.netWorker, log),
        snapshot,
        snapshotFallback: false,
        // Boot snapshots are made with it (webpod-build snapshot's default): the binding matches.
        cmdline: options.cmdline ?? "init_on_free=1",
        ...log,
        onConsole: options.onConsole,
      },
    });
  let fs = await openFs();
  // A new pod of an image with a boot snapshot: its data disk, then its memory. Anything that
  // does not match (engine, memory, cmdline, devices, image) boots cold instead.
  const bootUrl = options.boot ?? image.boot;
  if (bootUrl && volumes?.dataFresh === true) {
    try {
      await fs.worker.request({ type: "fetch-boot-snapshot", url: bootUrl, name: "boot" }, (m) => m.type === "boot-snapshot");
      await fs.worker.request({ type: "restore", name: "boot" }, (m) => m.type === "restored");
      // Taken with no DHCP server: udhcpc is still asking, and the net Worker answers (as on a
      // cold boot, the lease comes shortly after the agent is ready).
      return await boot(fs, "boot");
    } catch (e) {
      log.onLog("warn", "boot snapshot not resumed (" + (e?.message ?? e) + "); cold boot");
      await fs.worker.stop();
      fs = await openFs();
    }
  }
  return boot(fs, undefined);
}
`;
}

export default function webpod(options: WebpodPluginOptions): Plugin {
  let config: ResolvedConfig;
  let l: Layout;
  return {
    name: "webpod",
    config() {
      if (options.isolation === false) return;
      return { server: { headers: ISOLATION_HEADERS }, preview: { headers: ISOLATION_HEADERS } };
    },
    configResolved(c) {
      config = c;
      l = layout(options, c);
    },
    configureServer(server) {
      server.middlewares.use(middleware(l, true));
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware(l));
    },
    resolveId(id) {
      return id === VIRTUAL ? RESOLVED : undefined;
    },
    load(id) {
      return id === RESOLVED ? client(l) : undefined;
    },
    writeBundle() {
      if (config.command !== "build" || config.build.ssr || options.copy === false) return;
      const images = typeof options.copy === "object" ? options.copy.images !== false : true;
      const out = join(resolve(config.root, config.build.outDir), l.prefix.slice(config.base.length));
      for (const [m, dir] of l.mounts) {
        if (!images && m.startsWith("images/")) continue;
        // A boot snapshot's raw RAM and data disk are sparse (GiBs once copied) and only a fallback
        // for their packs.
        const filter = (src: string) => !(/[\\/]boot[\\/](ram|data)\.img$/.test(src) && existsSync(src + ".wpz"));
        if (existsSync(dir)) cpSync(dir, join(out, m), { recursive: true, dereference: true, filter });
      }
      cpSync(l.serviceWorker, join(resolve(config.root, config.build.outDir), SW));
    },
  };
}
