// Built-in images by name (BootOptions.image): a pod of one that names no FS Worker of its own (engine.fs) gets the
// image's files from the execution origin it runs in, as the Vite plugin's bootPod gets them from the app's build.
import { WebPodError } from "./errors.js";
import type { BootOptions } from "./types.js";
import type { ToolLock } from "./tools.js";

/**
 * The images an execution origin serves under `images/<name>/` (webpod-images, the release of the SDK's version), with
 * their boot snapshots' variants of another guest RAM (`boot-<ram>m/` next to `boot/`, webpod-images' `boot-variants`).
 */
export const BUILTIN_IMAGES: Readonly<Record<string, { readonly bootVariants: readonly string[] }>> = Object.freeze({
  base: { bootVariants: [] },
  node: { bootVariants: ["boot-384m"] },
  "node-fast": { bootVariants: ["boot-384m"] },
  python: { bootVariants: [] },
});

/** The built-in image `image` names (`node-fast`, or `webpod/node-fast`), or null. */
export function builtinImageName(image: unknown): string | null {
  if (typeof image !== "string") return null;
  const name = image.startsWith("webpod/") ? image.slice("webpod/".length) : image;
  return Object.hasOwn(BUILTIN_IMAGES, name) ? name : null;
}

/**
 * The built-in image a boot resolves where it runs (an execution origin), or null: one named in `image`, for a pod with
 * a guest (now or on demand) on the engine, whose FS Worker is not given (`engine.fs`) or is given as data with no
 * `init.imageUrl`.
 */
export function imageToResolve(options: BootOptions): string | null {
  if (options.guest === false || options.backend !== undefined) return null;
  const name = builtinImageName(options.image);
  if (!name) return null;
  const fs = (options.engine as { fs?: unknown } | undefined)?.fs;
  if (fs === undefined) return name;
  const init = typeof fs === "object" && fs !== null && typeof (fs as { url?: unknown }).url === "string" ? (fs as { init?: Record<string, unknown> }).init : undefined;
  return init && typeof init === "object" && init.imageUrl === undefined ? name : null;
}

/** The FS Worker's pod id of a pod whose image is resolved: its persist name, else bootPod's default id. */
export function resolvedPodId(options: BootOptions): string {
  const init = ((options.engine as { fs?: { init?: { podId?: unknown } } } | undefined)?.fs?.init ?? {}) as { podId?: unknown };
  return typeof init.podId === "string" && init.podId !== "" ? init.podId : (options.persist ?? "webpod");
}

/** What an image's build.json says that a pod of it needs. */
interface BuildJson {
  shares?: unknown;
  tools?: unknown;
  guestPath?: unknown;
}

/** The JSON files of images this page fetched (build.json, boot.json): once per page, those that loaded. */
const fetched = new Map<string, Promise<unknown>>();

/** Forgets the files fetched (tests). */
export function clearImageCache(): void {
  fetched.clear();
}

/** `url`'s JSON, fetched once; rejects with `status` set for an HTTP error, without it for a failed request. */
function fetchJson(url: string): Promise<unknown> {
  let p = fetched.get(url);
  if (!p) {
    p = fetch(url).then(async (res) => {
      if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
      return res.json();
    });
    fetched.set(url, p);
    p.catch(() => fetched.delete(url));
  }
  return p;
}

/**
 * `options` with the built-in image it names resolved against the execution origin's page `page`
 * (`<base>sdk/exec-frame.html`, the image in `<base>images/<name>/`), as the Vite plugin's bootPod does with its own
 * copies: the engine (`<base>engine/`), the FS Worker with the image's disk and its build.json's `shares`, the net
 * Worker, the image's boot snapshot and its variants, `hostExec.guestPath` and `tools` from its build.json. What the
 * options give wins, field by field. Unchanged when they name no built-in image to resolve (imageToResolve).
 */
export async function resolveBuiltinImage(options: BootOptions, page: string): Promise<BootOptions> {
  const name = imageToResolve(options);
  if (!name) return options;
  const base = new URL("../", page).href;
  const dir = new URL(`images/${name}/`, base).href;
  let build: BuildJson;
  try {
    build = (await fetchJson(`${dir}build.json`)) as BuildJson;
  } catch (e) {
    const status = (e as { status?: number }).status;
    // Not there (404, 410): an origin without the image; else it may be there, not reachable now.
    if (status === 404 || status === 410) throw new WebPodError("ENOENT", `image ${String(options.image)}: ${dir}build.json: ${(e as Error).message} (the execution origin does not serve this image: give engine.fs with the image's URLs, or an executionOrigin that serves it)`);
    throw new WebPodError("EIO", `image ${String(options.image)}: ${dir}build.json: ${(e as Error).message}`);
  }
  const shares = Array.isArray(build.shares) ? build.shares.filter((s): s is string => typeof s === "string") : [];
  const guestPath = build.guestPath && typeof build.guestPath === "object" && !Array.isArray(build.guestPath) ? Object.fromEntries(Object.entries(build.guestPath).filter(([d, n]) => d.startsWith("/") && Array.isArray(n) && n.every((x) => typeof x === "string"))) as Record<string, string[]> : null;
  const tools = Array.isArray(build.tools) && build.tools.length ? (build.tools as ToolLock[]) : undefined;

  const engine = { ...(options.engine ?? {}) } as Record<string, unknown>;
  if (!engine.manifestUrl) engine.manifestUrl = new URL("engine/engine-manifest.json", base).href;
  const fs = (engine.fs ?? { url: new URL("fs-worker/worker.js", base).href }) as { url: string; init?: Record<string, unknown>; options?: Record<string, unknown> };
  engine.fs = {
    ...fs,
    init: {
      podId: resolvedPodId(options),
      imageUrl: `${dir}root.erofs`,
      manifestUrl: `${dir}root.erofs.wpim`,
      // The shared /workspace (9p), as the images' boot snapshots have it; host processes need all of it shared.
      dataSize: 2 ** 31,
      workspace: options.hostExec?.node === true ? { localPaths: [] } : {},
      // The image's host shares: their devices are in its boot snapshot's layout.
      ...(shares.length ? { shares } : {}),
      ...fs.init,
    },
  };
  if (engine.net === undefined) engine.net = { url: new URL("net-worker/worker.js", base).href };
  // The image's boot snapshot and its variants (the SDK chooses: the app's memory, a constrained device's), those served.
  if (engine.bootSnapshot === undefined && engine.snapshot === undefined) {
    const candidates = ["boot", ...BUILTIN_IMAGES[name].bootVariants].map((d) => `${dir}${d}/`);
    const served = (await Promise.all(candidates.map((u) => fetchJson(`${u}boot.json`).then(() => u, () => null)))).filter((u): u is string => u !== null);
    if (served.length) engine.bootSnapshot = served.length === 1 ? served[0] : served;
  }
  // (one the app turned off, bootSnapshot "" or [], is none)
  const snapshot = (Array.isArray(engine.bootSnapshot) ? engine.bootSnapshot.length > 0 : !!engine.bootSnapshot) || !!engine.snapshot;
  return {
    ...options,
    // Left unset with a boot snapshot: the SDK takes it from its boot.json; without one, bootPod's.
    ...(options.memory === undefined && !snapshot ? { memory: "1GiB" } : {}),
    engine: engine as BootOptions["engine"],
    ...(options.hostExec && guestPath && options.hostExec.guestPath === undefined ? { hostExec: { ...options.hostExec, guestPath } } : {}),
    ...(options.tools === undefined && tools ? { tools } : {}),
  };
}
