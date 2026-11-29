// Static files for the webpod assets: Range requests (images are read lazily, chunk by chunk),
// MIME types, and the headers a cross-origin isolated page needs on its subresources.
import { createReadStream, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, resolve, sep } from "node:path";

const TYPES: Record<string, string> = {
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".html": "text/html",
  ".map": "application/json",
};

/** Headers for every webpod asset: usable from a `require-corp` page and its Workers. */
export const ASSET_HEADERS: Record<string, string> = {
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cross-Origin-Opener-Policy": "same-origin",
};

/** Resolves `rel` inside `dir`, or null if it escapes it. */
export function inside(dir: string, rel: string): string | null {
  const root = resolve(dir);
  const file = resolve(root, "." + sep + rel);
  return file === root || file.startsWith(root + sep) ? file : null;
}

/** Parses a single `bytes=` range against `size`: [start, end] inclusive, "bad", or null (none). */
export function parseRange(header: string | undefined, size: number): [number, number] | "bad" | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === "" && m[2] === "")) return "bad";
  let start: number;
  let end: number;
  if (m[1] === "") {
    const n = Number(m[2]);
    if (n === 0) return "bad";
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  return start > end || start >= size ? "bad" : [start, end];
}

/** Serves `file` (already resolved) with Range support. Returns false if it is not a file. */
export function sendFile(req: IncomingMessage, res: ServerResponse, file: string, extra: Record<string, string> = {}): boolean {
  let size: number;
  try {
    const st = statSync(file);
    if (!st.isFile()) return false;
    size = st.size;
  } catch {
    return false;
  }
  const headers: Record<string, string | number> = {
    ...ASSET_HEADERS,
    ...extra,
    "Content-Type": TYPES[extname(file)] ?? "application/octet-stream",
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-cache",
  };
  const range = parseRange(req.headers.range, size);
  if (range === "bad") {
    res.writeHead(416, { ...headers, "Content-Range": `bytes */${size}` }).end();
    return true;
  }
  const [start, end] = range ?? [0, size - 1];
  headers["Content-Length"] = size === 0 ? 0 : end - start + 1;
  if (range) headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
  res.writeHead(range ? 206 : 200, headers);
  if (req.method === "HEAD" || size === 0) {
    res.end();
    return true;
  }
  createReadStream(file, { start, end }).pipe(res);
  return true;
}
