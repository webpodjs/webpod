// webpod.top: the mini IDE demo (examples/mini-ide) on Workers static assets, with the files
// static assets cannot hold (over 25 MiB, or read with Range requests: the pod images) in R2.
// Every response carries the headers of a cross-origin isolated page (SharedArrayBuffer).
const ISOLATION = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
};

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".map": "application/json",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
};

const YEAR = "public, max-age=31536000, immutable";

/** Cache-Control for a path: hashed Vite assets and versioned webpod assets never change. */
export function cacheControl(path) {
  if (path.startsWith("/assets/") || /^\/webpod\/v[^/]+\//.test(path)) return YEAR;
  return "no-cache";
}

export function contentType(path) {
  const dot = path.lastIndexOf(".");
  return (dot > path.lastIndexOf("/") && TYPES[path.slice(dot)]) || "application/octet-stream";
}

/** A single `bytes=` range as an R2 range, "bad", or null (none). */
export function parseRange(header) {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === "" && m[2] === "")) return "bad";
  if (m[1] === "") return Number(m[2]) > 0 ? { suffix: Number(m[2]) } : "bad";
  const offset = Number(m[1]);
  if (m[2] === "") return { offset };
  const end = Number(m[2]);
  return end < offset ? "bad" : { offset, length: end - offset + 1 };
}

function withHeaders(res, path, extra = {}) {
  const h = new Headers(res.headers);
  for (const [k, v] of Object.entries({ ...ISOLATION, ...extra })) h.set(k, v);
  if (res.status < 300) h.set("Cache-Control", cacheControl(path));
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

async function fromR2(req, env, path) {
  const key = path.slice(1);
  const base = { "Content-Type": contentType(path), "Accept-Ranges": "bytes", "Cache-Control": cacheControl(path), ...ISOLATION };
  const range = parseRange(req.headers.get("Range"));
  const unsatisfiable = async () => {
    const head = await env.BUCKET.head(key);
    if (!head) return null;
    return new Response(null, { status: 416, headers: { ...base, "Content-Range": `bytes */${head.size}` } });
  };
  if (range === "bad") return unsatisfiable();
  let obj;
  try {
    obj = req.method === "HEAD"
      ? await env.BUCKET.head(key)
      : await env.BUCKET.get(key, { onlyIf: req.headers, ...(range ? { range } : {}) });
  } catch (e) {
    // R2 rejects a range that starts past the end.
    if (range) return unsatisfiable();
    throw e;
  }
  if (!obj) return null;
  const h = new Headers(base);
  h.set("ETag", obj.httpEtag);
  h.set("Last-Modified", obj.uploaded.toUTCString());
  if (req.method === "HEAD") {
    h.set("Content-Length", String(obj.size));
    return new Response(null, { status: 200, headers: h });
  }
  // onlyIf did not match: no body.
  if (!("body" in obj)) return new Response(null, { status: req.headers.has("If-None-Match") || req.headers.has("If-Modified-Since") ? 304 : 412, headers: h });
  if (!range) {
    h.set("Content-Length", String(obj.size));
    return new Response(obj.body, { status: 200, headers: h });
  }
  const offset = "suffix" in range ? Math.max(0, obj.size - range.suffix) : range.offset;
  const length = Math.min(range.length ?? Infinity, obj.size - offset);
  h.set("Content-Range", `bytes ${offset}-${offset + length - 1}/${obj.size}`);
  h.set("Content-Length", String(length));
  return new Response(obj.body, { status: 206, headers: h });
}

export default {
  async fetch(req, env) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      return new Response("method not allowed\n", { status: 405, headers: { Allow: "GET, HEAD", ...ISOLATION } });
    }
    let path;
    try {
      path = decodeURIComponent(new URL(req.url).pathname);
    } catch {
      return new Response("bad request\n", { status: 400, headers: { "Content-Type": "text/plain", ...ISOLATION } });
    }
    const asset = await env.ASSETS.fetch(req);
    if (asset.status !== 404) return withHeaders(asset, path);
    const r2 = await fromR2(req, env, path);
    if (r2) return r2;
    return new Response("not found\n", { status: 404, headers: { "Content-Type": "text/plain", "Cache-Control": "no-cache", ...ISOLATION } });
  },
};
