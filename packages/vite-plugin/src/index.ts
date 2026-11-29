// @webpod/vite-plugin: run webpod pods in a Vite app.
//
// - Cross-origin isolation (COOP same-origin, COEP require-corp) on the dev and preview servers.
// - Hosts the engine build, the FS and net Workers, pod images and the preview service worker
//   under <base>webpod/ (Range requests, MIME types, CORP) and <base>webpod-sw.js, and copies
//   them into the build.
// - `virtual:webpod`: their URLs and bootPod(), built on @webpod/sdk's public API.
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
  /** Vite's base, ending in "/": the preview service worker's scope. */
  root: string;
  /** URL prefix, ending in "/". */
  prefix: string;
  /** [path under prefix ending in "/", directory]. */
  mounts: [string, string][];
  serviceWorker: string;
  images: string[];
  net: boolean;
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
  return {
    root,
    prefix,
    mounts,
    serviceWorker: sdkFile("preview-serviceworker.js", config.root),
    images: Object.keys(o.images ?? {}),
    net: netDir !== null,
  };
}

/** The connect middleware serving the assets of `l`. */
function middleware(l: Layout) {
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
    l.images.map((n) => [n, { imageUrl: `${l.prefix}images/${n}/root.erofs`, manifestUrl: `${l.prefix}images/${n}/root.erofs.wpim` }]),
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
/** Options for pod.net.expose(): the preview service worker served by the plugin, scoped to the app. */
export const preview = { serviceWorker: urls.serviceWorker, scope: ${JSON.stringify(l.root)} };

// The guest init does not configure eth0 yet (DHCP): give it the net Worker's defaults.
async function configureNetwork(pod) {
  await pod.exec("sh", ["-c",
    "ip -4 addr show dev eth0 2>/dev/null | grep -q inet || { ip link set eth0 up && ip addr add 192.168.127.2/24 dev eth0 && ip route add default via 192.168.127.1; }; " +
    "grep -q nameserver /etc/resolv.conf 2>/dev/null || echo nameserver 192.168.127.1 > /etc/resolv.conf"]);
}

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

/** Boots a pod on one of the plugin's images (default: the first). */
export async function bootPod(options = {}) {
  if (options.preview !== false) await registerPreview();
  const name = options.image ?? Object.keys(images)[0];
  const image = images[name];
  if (!image) throw new Error("webpod: unknown image " + name + "; add it to the Vite plugin's images");
  const id = options.id ?? "webpod";
  const log = options.onLog ? { onLog: options.onLog } : {};
  const fs = await fsWorker(urls.fsWorker, {
    // OPFS counts a sparse file at its full size, and mkfs.ext4 writes up to the end of the disk;
    // Chromium refuses writes past about 1 GiB per origin in some profiles.
    podId: id, ...image, dataSize: options.dataSize ?? 512 << 20, workspace: options.workspace ?? false, ...options.fs,
  }, log);
  const net = options.network === false || !urls.netWorker ? undefined : netWorker(urls.netWorker, log);
  const pod = await Pod.boot({
    memory: options.memory ?? "1GiB",
    cpus: options.cpus,
    persist: id,
    isolation: "require",
    network: options.network || undefined,
    engine: { manifestUrl: urls.engineManifest, fs, net, ...log, onConsole: options.onConsole },
  });
  if (net) await configureNetwork(pod);
  return pod;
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
      server.middlewares.use(middleware(l));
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
        if (existsSync(dir)) cpSync(dir, join(out, m), { recursive: true, dereference: true });
      }
      cpSync(l.serviceWorker, join(resolve(config.root, config.build.outDir), SW));
    },
  };
}
