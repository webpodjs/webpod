// Service worker for previews: serves <scope>__webpod/<podId>/<port>/... from guest port <port>
// of the pod owned by a page, through that page's net Worker. Served standalone as
// dist/preview-serviceworker.js (classic script, no imports; the port protocol mirrors
// net/protocol.ts). Query parameters: coep=require-corp|credentialless|none (header added to
// preview responses so they can load inside cross-origin isolated pages; default require-corp).
//
// - Absolute-path subresources and links from a preview document (`/assets/app.js`) are routed to
//   the same pod/port by client id or Referer; navigations are redirected back under the prefix.
// - Location headers pointing at the guest (`/x`, `http://localhost:PORT/x`) are rewritten.
// - If no page owns the pod (closed or reloaded), a 503 page explains it instead of hanging.
(() => {
  const sw = self as unknown as ServiceWorkerGlobalScope & { __webpodPreview?: boolean };
  if (sw.__webpodPreview) return;
  sw.__webpodPreview = true;

  type HeaderList = [string, string][];
  type Reply =
    | { t: "head"; status: number; statusText: string; headers: HeaderList }
    | { t: "data"; chunk: ArrayBuffer | Uint8Array }
    | { t: "end" }
    | { t: "error"; message: string };

  const coep = new URL(sw.location.href).searchParams.get("coep") ?? "require-corp";
  const scopePath = () => new URL(sw.registration.scope).pathname;
  const prefix = () => scopePath() + "__webpod/";
  const SKIP_REQ = new Set(["host", "connection", "keep-alive", "transfer-encoding", "te", "upgrade", "content-length", "accept-encoding"]);
  const SKIP_RESP = new Set(["connection", "keep-alive", "transfer-encoding", "te", "trailer", "upgrade", "set-cookie", "set-cookie2", "content-encoding"]);
  const NULL_BODY = new Set([101, 103, 204, 205, 304]);
  const HEAD_TIMEOUT_MS = 120_000;

  /** podId -> id of the window client that owns the pod. */
  const owners = new Map<string, string>();
  /** client id of a preview document -> its base path (<prefix><podId>/<port>). */
  const previewClients = new Map<string, string>();

  sw.addEventListener("install", () => void sw.skipWaiting());
  sw.addEventListener("activate", (event) => event.waitUntil(sw.clients.claim()));

  sw.addEventListener("message", (event) => {
    const d = event.data as { type?: string; podId?: string } | null;
    const source = event.source as Client | null;
    if (!d || typeof d.podId !== "string" || !source) return;
    if (d.type === "webpod-register") owners.set(d.podId, source.id);
    if (d.type === "webpod-unregister" && owners.get(d.podId) === source.id) owners.delete(d.podId);
  });

  function baseOf(pathname: string): string | null {
    const p = prefix();
    if (!pathname.startsWith(p)) return null;
    const m = /^([^/]+)\/(\d+)(?:\/|$)/.exec(pathname.slice(p.length));
    return m ? `${p}${m[1]}/${m[2]}` : null;
  }

  function baseFromReferrer(referrer: string): string | null {
    if (!referrer) return null;
    try {
      const r = new URL(referrer);
      return r.origin === sw.location.origin ? baseOf(r.pathname) : null;
    } catch {
      return null;
    }
  }

  sw.addEventListener("fetch", (event) => {
    const request = event.request;
    const url = new URL(request.url);
    if (url.origin !== sw.location.origin) return;
    let base = baseOf(url.pathname);
    let target: string;
    if (base) {
      target = url.pathname.slice(base.length) || "/";
    } else {
      base = previewClients.get(event.clientId) ?? baseFromReferrer(request.referrer);
      if (!base) return;
      if (request.mode === "navigate") {
        // Keep preview documents under the prefix so reloads and relative URLs keep working.
        (event as FetchEvent & { webpodHandled?: boolean }).webpodHandled = true;
        event.respondWith(Response.redirect(base + url.pathname + url.search, 302));
        return;
      }
      target = url.pathname;
    }
    target += url.search;
    (event as FetchEvent & { webpodHandled?: boolean }).webpodHandled = true;
    // Only navigations have a resulting client: remember which preview it belongs to.
    if (event.resultingClientId) previewClients.set(event.resultingClientId, base);
    event.respondWith(serve(request, base, target));
  });

  async function findOwner(podId: string): Promise<Client | null> {
    const id = owners.get(podId);
    if (id) {
      const c = await sw.clients.get(id);
      if (c) return c;
      owners.delete(podId);
    }
    // The worker may have been restarted and lost its table: ask every window.
    const all = await sw.clients.matchAll({ type: "window", includeUncontrolled: true });
    const answers = await Promise.all(
      all.map(
        (c) =>
          new Promise<Client | null>((resolve) => {
            const ch = new MessageChannel();
            const timer = setTimeout(() => {
              ch.port1.close();
              resolve(null);
            }, 1000);
            ch.port1.onmessage = (e) => {
              clearTimeout(timer);
              ch.port1.close();
              resolve((e.data as { owner?: boolean })?.owner ? c : null);
            };
            c.postMessage({ type: "webpod-ping", podId }, [ch.port2]);
          }),
      ),
    );
    const owner = answers.find((c) => c !== null) ?? null;
    if (owner) owners.set(podId, owner.id);
    return owner;
  }

  function page(status: number, title: string, detail: string): Response {
    const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
    const html = `<!doctype html><meta charset="utf-8"><title>${esc(title)}</title><body style="font:15px system-ui;margin:2em"><h1>${esc(title)}</h1><p>${esc(detail)}</p>`;
    return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", "x-webpod-error": status === 503 ? "pod-not-running" : "guest" } });
  }

  function rewriteLocation(value: string, base: string, port: string): string {
    if (value.startsWith("/") && !value.startsWith("//")) return base + value;
    try {
      const u = new URL(value);
      const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname) && (u.port || "80") === port;
      return local ? base + u.pathname + u.search + u.hash : value;
    } catch {
      return value;
    }
  }

  async function serve(request: Request, base: string, target: string): Promise<Response> {
    const [podId, port] = base.slice(prefix().length).split("/");
    const owner = await findOwner(podId);
    if (!owner) {
      return page(503, "Pod not running", `No open page runs pod ${podId}: it was closed or reloaded. Start the pod again to restore the preview.`);
    }
    const headers: HeaderList = [];
    request.headers.forEach((value, name) => {
      if (!SKIP_REQ.has(name)) headers.push([name, value]);
    });
    // Synthetic responses are not decoded by the browser: ask the guest for identity bodies.
    headers.push(["accept-encoding", "identity"]);
    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    const body = hasBody ? new Uint8Array(await request.arrayBuffer()) : new Uint8Array(0);
    const ch = new MessageChannel();
    const local = ch.port1;
    local.postMessage({ t: "http", port: Number(port), method: request.method, target, headers, bodyLength: body.byteLength });
    if (body.byteLength > 0) local.postMessage({ t: "body", chunk: body.buffer }, [body.buffer]);
    local.postMessage({ t: "end" });
    owner.postMessage({ type: "webpod-open-port", podId }, [ch.port2]);

    return new Promise<Response>((resolve) => {
      let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        local.postMessage({ t: "cancel" });
        local.close();
        resolve(page(504, "Guest did not answer", `No response from port ${port} within ${HEAD_TIMEOUT_MS / 1000} s.`));
      }, HEAD_TIMEOUT_MS);
      const finish = () => {
        local.onmessage = null;
        local.close();
      };
      local.onmessage = (e: MessageEvent<Reply>) => {
        const m = e.data;
        if (m.t === "head") {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const h = new Headers();
          for (const [name, value] of m.headers) {
            const n = name.toLowerCase();
            if (SKIP_RESP.has(n)) continue;
            try {
              h.append(name, n === "location" ? rewriteLocation(value, base, port) : value);
            } catch {
              // invalid value from the guest
            }
          }
          if (coep !== "none") h.set("cross-origin-embedder-policy", coep);
          if (!h.has("cross-origin-resource-policy")) h.set("cross-origin-resource-policy", "same-origin");
          const nullBody = request.method === "HEAD" || NULL_BODY.has(m.status);
          const stream = nullBody
            ? null
            : new ReadableStream<Uint8Array>({
                start(c) {
                  controller = c;
                },
                cancel() {
                  local.postMessage({ t: "cancel" });
                  finish();
                },
              });
          resolve(new Response(stream, { status: m.status, statusText: m.statusText, headers: h }));
        } else if (m.t === "data") {
          controller?.enqueue(m.chunk instanceof Uint8Array ? m.chunk : new Uint8Array(m.chunk));
        } else if (m.t === "end") {
          controller?.close();
          finish();
        } else if (m.t === "error") {
          finish();
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(page(502, "Guest service unavailable", m.message));
          } else {
            controller?.error(new Error(m.message));
          }
        }
      };
      local.start();
    });
  }
})();
