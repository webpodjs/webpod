// *.sandbox.webpod.top: preview origins for webpod apps, one per preview
// (ExposeOptions.relay "https://{id}.sandbox.webpod.top/v<version>/preview-relay.html",
// docs/deploy.md "Previews and isolation"). It only serves the SDK's relay page, its preview
// service worker and webpod-preview.json, per SDK version, from R2 (deploy.sh uploads them). The
// previews themselves never reach it: the preview service worker answers them in the browser,
// from the app's pod, through the relay.

/** Files of a version directory, by name. */
const TYPES = {
  "preview-relay.html": "text/html; charset=utf-8",
  "preview-relay.js": "text/javascript; charset=utf-8",
  "preview-serviceworker.js": "text/javascript; charset=utf-8",
  "webpod-preview.json": "application/json",
};

/** /v<semver>/<file> */
const PATH = /^\/v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\/([a-z-]+\.(?:html|js|json))$/;

/** Headers of every response: embedded by cross-origin isolated apps of any site. */
const EMBED = {
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "cross-origin",
  "X-Content-Type-Options": "nosniff",
};

/** Host names served: one 32-hex-digit label (the SDK's {id}) under the domain. */
export function previewHost(host, domain) {
  const suffix = "." + domain;
  if (!host.endsWith(suffix)) return false;
  return /^[0-9a-f]{32}$/.test(host.slice(0, -suffix.length));
}

/** The R2 key of a request path, or null. */
export function objectKey(path) {
  const m = PATH.exec(path);
  return m && TYPES[m[2]] ? `v${m[1]}/${m[2]}` : null;
}

function notFound(status, text) {
  const html = `<!doctype html><meta charset="utf-8"><title>webpod preview</title><body style="font:15px system-ui;margin:2em"><p>${text}</p>`;
  return new Response(html, { status, headers: { ...EMBED, "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" } });
}

export default {
  async fetch(req, env) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      return new Response("method not allowed\n", { status: 405, headers: { ...EMBED, Allow: "GET, HEAD" } });
    }
    const url = new URL(req.url);
    if (!previewHost(url.hostname, env.DOMAIN)) {
      return notFound(404, `This is where webpod apps show previews of their pods, each on a name of its own under ${env.DOMAIN}.`);
    }
    const key = objectKey(url.pathname);
    // A preview URL opened outside the app's frames (another tab): the preview service worker
    // is partitioned under the app's site, so it is not here.
    if (!key) return notFound(404, "This preview is shown by the app that made it, in its own page. Open it from there.");
    const obj = req.method === "HEAD" ? await env.BUCKET.head(key) : await env.BUCKET.get(key, { onlyIf: req.headers });
    if (!obj) return notFound(404, "No such file: an SDK version this domain does not serve.");
    const h = new Headers({
      ...EMBED,
      "Content-Type": TYPES[key.slice(key.indexOf("/") + 1)],
      // A version's files never change; a day bounds what a revoked version keeps serving.
      "Cache-Control": "public, max-age=86400",
      ETag: obj.httpEtag,
    });
    if (req.method === "HEAD") {
      h.set("Content-Length", String(obj.size));
      return new Response(null, { status: 200, headers: h });
    }
    if (!("body" in obj)) return new Response(null, { status: 304, headers: h });
    h.set("Content-Length", String(obj.size));
    return new Response(obj.body, { status: 200, headers: h });
  },
};
