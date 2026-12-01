// *.webpodsandbox.top: preview origins for webpod apps, one per preview
// (ExposeOptions.relay "https://{id}.webpodsandbox.top/v<version>/preview-relay.html",
// docs/deploy.md "Previews and isolation"). The SDK's relay page, its preview service worker and
// webpod-preview.json, per SDK version, are static assets (build.sh, _headers): they are answered
// without running this Worker. It only answers the rest: 405 for other methods, and 404 pages. The
// previews themselves never reach the domain: the preview service worker answers them in the
// browser, from the app's pod, through the relay.

/** /v<semver>/<file> of a version directory. */
const PATH = /^\/v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\/(preview-relay\.html|preview-relay\.js|preview-serviceworker\.js|webpod-preview\.json)$/;

/** Headers of every response: embedded by cross-origin isolated apps of any site (as _headers). */
const EMBED = {
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "cross-origin",
  "X-Content-Type-Options": "nosniff",
};

/** Host names the SDK uses: one 32-hex-digit label (its {id}) under the domain. */
export function previewHost(host, domain) {
  const suffix = "." + domain;
  if (!host.endsWith(suffix)) return false;
  return /^[0-9a-f]{32}$/.test(host.slice(0, -suffix.length));
}

/** Whether a path names a file of a version directory (whether or not that version is served). */
export function versionFile(path) {
  return PATH.test(path);
}

function notFound(text) {
  const html = `<!doctype html><meta charset="utf-8"><title>webpod preview</title><body style="font:15px system-ui;margin:2em"><p>${text}</p>`;
  return new Response(html, { status: 404, headers: { ...EMBED, "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" } });
}

export default {
  async fetch(req, env) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      return new Response("method not allowed\n", { status: 405, headers: { ...EMBED, Allow: "GET, HEAD" } });
    }
    const url = new URL(req.url);
    if (!previewHost(url.hostname, env.DOMAIN)) {
      return notFound(`This is where webpod apps show previews of their pods, each on a name of its own under ${env.DOMAIN}.`);
    }
    if (versionFile(url.pathname)) return notFound("No such file: an SDK version this domain does not serve.");
    // A preview URL opened outside the app's frames (another tab): the preview service worker
    // is partitioned under the app's site, so it is not here.
    return notFound("This preview is shown by the app that made it, in its own page. Open it from there.");
  },
};
