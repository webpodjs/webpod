import { WebPodError } from "./errors.js";
import type { PodFs } from "./types.js";

function normalize(prefix: string): string {
  if (!prefix.startsWith("/")) throw new WebPodError("EINVAL", `mount point must be absolute: ${prefix}`);
  return prefix.length > 1 ? prefix.replace(/\/+$/, "") : prefix;
}

/**
 * Routes each path to the file system mounted at its longest matching prefix, falling back to
 * `root` (e.g. the agent, which sees the whole guest). A `null` mount gives its subtree back to
 * `root` (a guest directory inside another mount). Paths are passed through unchanged. Renames
 * across mounts fail with EXDEV; a watch only sees changes inside its own mount.
 */
export function createFsRouter(root: PodFs, mounts: Record<string, PodFs | null> = {}): PodFs {
  const table = Object.entries(mounts)
    .map(([prefix, fs]) => [normalize(prefix), fs ?? root] as const)
    .sort((a, b) => b[0].length - a[0].length);
  if (table.length === 0) return root;
  const route = (path: string): PodFs => {
    for (const [prefix, fs] of table) {
      if (prefix === "/" || path === prefix || path.startsWith(`${prefix}/`)) return fs;
    }
    return root;
  };
  return {
    readFile: ((path: string, encoding?: "utf8") =>
      encoding ? route(path).readFile(path, encoding) : route(path).readFile(path)) as PodFs["readFile"],
    createReadStream: (path) => route(path).createReadStream(path),
    writeFile: (path, data, options) => route(path).writeFile(path, data, options),
    readdir: (path) => route(path).readdir(path),
    mkdir: (path, options) => route(path).mkdir(path, options),
    rm: (path, options) => route(path).rm(path, options),
    stat: (path) => route(path).stat(path),
    lstat: (path) => route(path).lstat(path),
    rename: async (from, to) => {
      const fs = route(from);
      if (fs !== route(to)) throw new WebPodError("EXDEV", `rename across mounts: ${from} -> ${to}`);
      return fs.rename(from, to);
    },
    chmod: (path, mode) => route(path).chmod(path, mode),
    symlink: (target, path) => route(path).symlink(target, path),
    readlink: (path) => route(path).readlink(path),
    watch: (path, listener, options) => route(path).watch(path, listener, options),
    sync: async () => {
      await Promise.all([...new Set([root, ...table.map(([, fs]) => fs)])].map((fs) => fs.sync?.()));
    },
  };
}
