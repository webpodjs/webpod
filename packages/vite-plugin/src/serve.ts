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

/**
 * Whether the browser's copy (its If-None-Match, else its If-Modified-Since) is the file's: `etag`, or not modified since
 * `mtimeMs` (to the second, an HTTP date's).
 */
function unchanged(req: IncomingMessage, etag: string, mtimeMs: number): boolean {
  const match = req.headers["if-none-match"];
  if (match !== undefined) return match.split(",").some((t) => t.trim() === "*" || t.trim().replace(/^W\//, "") === etag.replace(/^W\//, ""));
  const since = Date.parse(req.headers["if-modified-since"] ?? "");
  return !Number.isNaN(since) && Math.floor(mtimeMs / 1000) * 1000 <= since;
}

/**
 * Serves `file` (already resolved) with Range support. Returns false if it is not a file. Validators (ETag, Last-Modified)
 * with `no-cache` unless `extra` has a Cache-Control: each use of a file asks whether it changed, and what did not is a
 * 304 (each host process's Worker loads host-exec's scripts again: without them every one of its files was downloaded
 * whole each time).
 */
export function sendFile(req: IncomingMessage, res: ServerResponse, file: string, extra: Record<string, string> = {}): boolean {
  let size: number, mtimeMs: number;
  try {
    const st = statSync(file);
    if (!st.isFile()) return false;
    size = st.size;
    mtimeMs = st.mtimeMs;
  } catch {
    return false;
  }
  const etag = `W/"${size.toString(16)}-${Math.floor(mtimeMs).toString(16)}"`;
  const headers: Record<string, string | number> = {
    ...ASSET_HEADERS,
    "Cache-Control": "no-cache",
    ...extra,
    "Content-Type": TYPES[extname(file)] ?? "application/octet-stream",
    "Accept-Ranges": "bytes",
    ETag: etag,
    "Last-Modified": new Date(mtimeMs).toUTCString(),
  };
  // (with the isolation headers too: WebKit takes a Worker script's from the 304)
  if (unchanged(req, etag, mtimeMs)) {
    const { "Content-Type": _, "Accept-Ranges": __, ...kept } = headers;
    res.writeHead(304, kept).end();
    return true;
  }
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
