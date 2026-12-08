// Service worker for previews: serves <scope>__webpod/<podId>/<port>/... from guest port <port>
// of the pod owned by a page, through that page's net Worker. Served standalone as
// dist/preview-serviceworker.js (classic script, no imports; the port protocol mirrors
// net/protocol.ts). Query parameters: coep=require-corp|credentialless|none (header added to
// preview responses so they can load inside cross-origin isolated pages; default require-corp),
// corp=same-origin|cross-origin (Cross-Origin-Resource-Policy of responses without one; default
// same-origin, cross-origin on a preview origin of its own, see preview-relay.ts), root=<podId>:<port>
// (an origin per preview, preview-relay.ts: its root is that guest port; the worker's scope is "/").
//
// - With a root, every request of the origin but <scope>__webpod/ and the relay's own files goes to
//   that port, path and query as they are: the guest's pages see the paths the guest serves
// (client-side routers). The relay's files are its four names in any directory: another
//   SDK version's relay (/v<version>/) must load on an origin this worker serves, to register its own.
//
// - Absolute-path subresources and links from a preview document (`/assets/app.js`) are routed to
//   the same pod/port by client id or Referer; navigations are redirected back under the prefix.
// - Location headers pointing at the guest (`/x`, `http://localhost:PORT/x`) are rewritten.
// - If no page owns the pod (closed or reloaded), a 503 page explains it instead of hanging.
// - HTML documents get a small shim (<prefix>__shim.js) that routes WebSockets aimed at the
//   preview origin or localhost (HMR) to the guest through the owning page's net Worker.
(() => {
  const sw = self as unknown as ServiceWorkerGlobalScope & { __webpodPreview?: boolean };
  if (sw.__webpodPreview) return;
  sw.__webpodPreview = true;

  type HeaderList = [string, string][];
  type Reply =
    | { t: "head"; status: number; statusText: string; headers: HeaderList }
    | { t: "data"; chunk: ArrayBuffer | Uint8Array }
    | { t: "end" }
    | { t: "error"; message: string; code?: string };

  const coep = new URL(sw.location.href).searchParams.get("coep") ?? "require-corp";
  const corp = new URL(sw.location.href).searchParams.get("corp") === "cross-origin" ? "cross-origin" : "same-origin";
  // In the worker's URL, not in memory: a restarted worker still knows it.
  const rootParam = new URL(sw.location.href).searchParams.get("root") ?? "";
  const rootAt = rootParam.lastIndexOf(":");
  const root = rootAt > 0 && /^\d+$/.test(rootParam.slice(rootAt + 1)) ? { podId: rootParam.slice(0, rootAt), port: rootParam.slice(rootAt + 1) } : null;
  /** Names of the relay's own files, in any directory (any version's): never the guest's with a root. */
  const OWN = new Set(["preview-relay.html", "preview-relay.js", "preview-serviceworker.js", "webpod-preview.json"]);
  const scopePath = () => new URL(sw.registration.scope).pathname;
  const prefix = () => scopePath() + "__webpod/";
  const SKIP_REQ = new Set(["host", "connection", "keep-alive", "transfer-encoding", "te", "upgrade", "content-length", "accept-encoding"]);
  const SKIP_RESP = new Set(["connection", "keep-alive", "transfer-encoding", "te", "trailer", "upgrade", "set-cookie", "set-cookie2", "content-encoding"]);
  const NULL_BODY = new Set([101, 103, 204, 205, 304]);
  const HEAD_TIMEOUT_MS = 120_000;
  /** Response credit granted by the net Worker before the first ack (HTTP_INITIAL_CREDIT). */
  const CREDIT = 256 * 1024;

  // Runs in preview documents: WebSockets to the preview origin or localhost go to the guest.
  const SHIM = `(() => {
  const script = document.currentScript;
  if (!script || window.__webpodShim) return;
  window.__webpodShim = true;
  const pod = script.dataset.pod, previewPort = Number(script.dataset.port), base = script.dataset.base;
  const prefix = script.dataset.prefix ?? base.slice(0, base.length - (pod.length + String(previewPort).length + 1));
  const Native = window.WebSocket;
  const local = (h) => h === "localhost" || h === "127.0.0.1" || h === "[::1]";
  function route(u) {
    if (u.host === location.host) {
      const m = /^([^/]+)\\/(\\d+)(\\/.*)?$/.exec(u.pathname.startsWith(prefix) ? u.pathname.slice(prefix.length) : "");
      if (m && m[1] === pod) return { port: Number(m[2]), target: (m[3] || "/") + u.search };
      return { port: previewPort, target: u.pathname + u.search };
    }
    if (local(u.hostname)) return { port: Number(u.port) || (u.protocol === "wss:" || u.protocol === "https:" ? 443 : 80), target: u.pathname + u.search };
    return null;
  }
  class PodWebSocket extends EventTarget {
    constructor(url, protocols, r) {
      super();
      this.url = url; this.readyState = 0; this.protocol = ""; this.extensions = "";
      this.binaryType = "blob"; this.bufferedAmount = 0;
      this.onopen = this.onmessage = this.onclose = this.onerror = null;
      const ch = new MessageChannel();
      this._port = ch.port1;
      ch.port1.onmessage = (e) => this._on(e.data);
      const list = protocols === undefined ? [] : [].concat(protocols);
      ch.port1.postMessage({ t: "ws", port: r.port, target: r.target, protocols: list, headers: [["origin", "http://localhost:" + r.port]] });
      const sw = navigator.serviceWorker && navigator.serviceWorker.controller;
      if (sw) sw.postMessage({ type: "webpod-ws", podId: pod, port: r.port }, [ch.port2]);
      else setTimeout(() => this._on({ t: "error", message: "no service worker controls this preview" }));
    }
    _emit(type, init) {
      const ev = type === "message" ? new MessageEvent("message", init) : type === "close" ? new CloseEvent("close", init) : new Event(type);
      const h = this["on" + type];
      if (typeof h === "function") h.call(this, ev);
      this.dispatchEvent(ev);
    }
    _on(m) {
      if (m.t === "open") { this.readyState = 1; this.protocol = m.protocol || ""; this._emit("open"); }
      else if (m.t === "message") {
        let data = m.text;
        if (data === undefined) data = this.binaryType === "arraybuffer" ? m.chunk : new Blob([m.chunk]);
        this._emit("message", { data, origin: location.origin });
      } else if (m.t === "closed" || m.t === "error") {
        const wasOpen = this.readyState === 1 || this.readyState === 2;
        this.readyState = 3;
        this._port.close();
        if (m.t === "error") this._emit("error");
        this._emit("close", { code: m.t === "error" ? 1006 : m.code || 1005, reason: m.reason || "", wasClean: m.t !== "error" && wasOpen });
      }
    }
    send(data) {
      if (this.readyState === 0) throw new DOMException("WebSocket is still connecting", "InvalidStateError");
      if (this.readyState !== 1) return;
      if (typeof data === "string") return this._port.postMessage({ t: "send", text: data });
      if (data instanceof Blob) { data.arrayBuffer().then((b) => this._port.postMessage({ t: "send", chunk: b }, [b])); return; }
      const bytes = data instanceof ArrayBuffer ? new Uint8Array(data.slice(0)) : new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
      this._port.postMessage({ t: "send", chunk: bytes.buffer }, [bytes.buffer]);
    }
    close(code, reason) {
      if (this.readyState >= 2) return;
      this.readyState = 2;
      this._port.postMessage({ t: "close", code, reason });
    }
  }
  for (const [k, v] of Object.entries({ CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 })) { PodWebSocket[k] = v; PodWebSocket.prototype[k] = v; }
  function WebSocket(url, protocols) {
    const u = new URL(String(url).replace(/^http/, "ws"), location.href);
    const r = (u.protocol === "ws:" || u.protocol === "wss:") && route(u);
    return r ? new PodWebSocket(u.href, protocols, r) : new Native(url, protocols);
  }
  WebSocket.prototype = Native.prototype;
  Object.assign(WebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  window.WebSocket = WebSocket;
})();`;

  /** podId -> id of the window client that owns the pod. */
  const owners = new Map<string, string>();
  /** client id of a preview document -> its base path (<prefix><podId>/<port>). */
  const previewClients = new Map<string, string>();
  /** Client ids found not to be preview documents (looked up once per worker run, see `byClient`). */
  const otherClients = new Set<string>();
  /**
   * A preview's start (ExposeOptions.startRetry): by "<podId>:<port>", the seconds its page gave (20 when it gave
   * none: an older page, a restarted worker), and since when its port answers a navigation here and how many of them
   * were retried.
   */
  const startRetry = new Map<string, number>();
  const starts = new Map<string, { since: number; tries: number }>();
  const START_RETRY_S = 20;
  const STARTING = new Set([502, 503, 504]);

  sw.addEventListener("install", () => void sw.skipWaiting());
  // Claim in the background, not in waitUntil: Firefox does not finish claim() while a Worker
  // client in scope is blocked in Atomics.wait (the engine's threads), which would leave the
  // worker activating and every preview request hanging. New preview iframes are controlled
  // through their navigation anyway.
  sw.addEventListener("activate", () => void sw.clients.claim().catch(() => {}));

  sw.addEventListener("message", (event) => {
    const d = event.data as { type?: string; podId?: string } | null;
    // Sent every few seconds by pages serving previews: an event keeps the worker running, and with it
    // the tables above (Firefox stops an idle worker after 30 s, and one whose fetch event outlasts
    // its extended timeout, such as a guest's first, slow response).
    if (d?.type === "webpod-keepalive") return;
    const source = event.source as Client | null;
    if (!d || typeof d.podId !== "string" || !source) return;
    if (d.type === "webpod-register") {
      owners.set(d.podId, source.id);
      const r = d as { port?: unknown; startRetry?: unknown };
      if (typeof r.port === "number" && typeof r.startRetry === "number") startRetry.set(`${d.podId}:${r.port}`, r.startRetry);
      // The page waits for it before handing out preview URLs.
      event.ports?.[0]?.postMessage({ registered: d.podId });
    }
    if (d.type === "webpod-unregister" && owners.get(d.podId) === source.id) owners.delete(d.podId);
    if (d.type === "webpod-ws" && event.ports[0]) {
      // A preview document's WebSocket (shim): hand its port to the page that owns the pod.
      const port = event.ports[0];
      const podId = d.podId, to = (d as { port?: unknown }).port;
      event.waitUntil(
        findOwner(podId).then((owner) => {
          // (its guest port: the page answers not-exposed for one whose preview was withdrawn)
          if (owner) owner.postMessage({ type: "webpod-open-port", podId, port: to }, [port]);
          else port.postMessage({ t: "error", message: `pod ${podId} is not running` });
        }),
      );
    }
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
    if (url.pathname === prefix() + "__shim.js") {
      (event as FetchEvent & { webpodHandled?: boolean }).webpodHandled = true;
      event.respondWith(new Response(SHIM, { headers: { "content-type": "text/javascript", "cross-origin-resource-policy": corp } }));
      return;
    }
    let base = baseOf(url.pathname);
    let target: string;
    if (base) {
      target = url.pathname.slice(base.length) || "/";
    } else if (root) {
      // The origin's root is the preview: everything but the relay's own files is the guest's.
      if (OWN.has(url.pathname.slice(url.pathname.lastIndexOf("/") + 1))) return;
      base = "";
      target = url.pathname;
    } else {
      base = previewClients.get(event.clientId) ?? baseFromReferrer(request.referrer);
      if (!base) {
        // A restarted worker has lost previewClients, and a module imported by another module has
        // that module as its Referer (/@vite/client imports /node_modules/vite/dist/client/env.mjs):
        // ask the client itself where it is, once per client and worker run.
        const id = event.clientId;
        if (request.mode === "navigate" || !id || otherClients.has(id) || [...owners.values()].includes(id)) return;
        (event as FetchEvent & { webpodHandled?: boolean }).webpodHandled = true;
        event.respondWith(byClient(request, id, url.pathname + url.search));
        return;
      }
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
    if (event.resultingClientId && base) previewClients.set(event.resultingClientId, base);
    event.respondWith(request.mode === "navigate" && request.method === "GET" ? navigate(request, base, target) : serve(request, base, target));
  });

  /** A request of client `id`, which no table names: served from its preview if it is one, else fetched. */
  async function byClient(request: Request, id: string, target: string): Promise<Response> {
    // Window clients only: a preview document is one. clients.get() of a module Worker that is
    // still fetching its imports (this request) waits until the Worker runs, which never happens
    // (Firefox: the pod's Workers, booted in a page this worker controls, hung).
    const windows = await sw.clients.matchAll({ type: "window" }).catch(() => [] as readonly Client[]);
    const client = windows.find((c) => c.id === id);
    let base: string | null = null;
    try {
      base = client ? baseOf(new URL(client.url).pathname) : null;
    } catch {
      base = null;
    }
    if (!base) {
      if (otherClients.size > 1000) otherClients.clear();
      otherClients.add(id);
      return fetch(request);
    }
    previewClients.set(id, base);
    return serve(request, base, target);
  }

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
    const headers: Record<string, string> = { "content-type": "text/html; charset=utf-8", "x-webpod-error": status === 503 ? "pod-not-running" : "guest", "cross-origin-resource-policy": corp };
    // Like guest responses: without it an isolated page blocks the error page instead of showing it.
    if (coep !== "none") headers["cross-origin-embedder-policy"] = coep;
    return new Response(html, { status, headers });
  }

  /**
   * A preview's navigation (GET), served: a 502, 503 or 504 of a server that is starting, within the seconds of
   * startRetry since its port first answered a navigation here, is a page that says so and loads it again (after 0.5,
   * 1, 2, then every 4 s); after them, or another status, the server's own response. Not the worker's `Pod not
   * running` (its page is gone).
   */
  async function navigate(request: Request, base: string, target: string): Promise<Response> {
    const response = await serve(request, base, target);
    const [podId, port] = base ? base.slice(prefix().length).split("/") : [root!.podId, root!.port];
    const key = `${podId}:${port}`;
    let start = starts.get(key);
    if (!start) starts.set(key, (start = { since: Date.now(), tries: 0 }));
    if (!STARTING.has(response.status) || response.headers.get("x-webpod-error") === "pod-not-running") return response;
    const left = start.since + (startRetry.get(key) ?? START_RETRY_S) * 1000 - Date.now();
    if (left <= 0) return response;
    void response.body?.cancel().catch(() => {});
    const ms = Math.min(left, 500 * 2 ** Math.min(start.tries++, 3));
    return startingPage(port, ms, start.tries);
  }

  /** The page of a preview whose server is starting (navigate): it says so, and loads the preview again in ms. */
  function startingPage(port: string, ms: number, tries: number): Response {
    const html =
      `<!doctype html><meta charset="utf-8"><title>Starting…</title><meta http-equiv="refresh" content="${Math.ceil(ms / 1000)}">` +
      `<body style="font:15px system-ui;margin:2em;color:#555"><p>The server on port ${port} is starting…</p><script>setTimeout(() => location.reload(), ${ms})</script>`;
    const headers: Record<string, string> = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-webpod-starting": String(tries), "cross-origin-resource-policy": corp };
    if (coep !== "none") headers["cross-origin-embedder-policy"] = coep;
    return new Response(html, { status: 503, headers });
  }

  function rewriteLocation(value: string, base: string, port: string): string {
    if (value.startsWith("/") && !value.startsWith("//")) return base + value;
    try {
      const u = new URL(value);
      const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname) && (u.port || (u.protocol === "https:" ? "443" : "80")) === port;
      return local ? base + u.pathname + u.search + u.hash : value;
    } catch {
      return value;
    }
  }

  /** Inserts the WebSocket shim after <head> (or the doctype) of an HTML document. */
  function injectShim(podId: string, port: string, base: string): TransformStream<Uint8Array, Uint8Array> {
    const attr = (v: string) => v.replace(/[&"<]/g, (c) => `&#${c.charCodeAt(0)};`);
    const tag = new TextEncoder().encode(
      `<script src="${attr(prefix())}__shim.js" data-pod="${attr(podId)}" data-port="${attr(port)}" data-base="${attr(base)}" data-prefix="${attr(prefix())}"></script>`,
    );
    let head: Uint8Array | null = new Uint8Array(0);
    const LIMIT = 8192;
    const flush = (ctl: TransformStreamDefaultController<Uint8Array>, final: boolean) => {
      if (!head) return;
      // ASCII view is enough to find tags; offsets are byte offsets.
      let text = "";
      for (let i = 0; i < head.length; i++) text += String.fromCharCode(head[i]);
      const h = /<head(\s[^>]*)?>/i.exec(text);
      let at = -1;
      if (h) at = h.index + h[0].length;
      else if (final || head.length >= LIMIT) {
        const d = /<!doctype[^>]*>/i.exec(text);
        at = d ? d.index + d[0].length : 0;
      }
      if (at < 0) return;
      ctl.enqueue(head.slice(0, at));
      ctl.enqueue(tag);
      ctl.enqueue(head.slice(at));
      head = null;
    };
    return new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, ctl) {
        if (!head) return ctl.enqueue(chunk);
        const merged = new Uint8Array(head.length + chunk.length);
        merged.set(head);
        merged.set(chunk, head.length);
        head = merged;
        flush(ctl, false);
      },
      flush(ctl) {
        flush(ctl, true);
      },
    });
  }

  /** base: <prefix><podId>/<port>, or "" for the root. */
  async function serve(request: Request, base: string, target: string): Promise<Response> {
    const [podId, port] = base ? base.slice(prefix().length).split("/") : [root!.podId, root!.port];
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
    owner.postMessage({ type: "webpod-open-port", podId, port: Number(port) }, [ch.port2]);

    // WebKit keeps a Response's body stream alive from native code, and the stream's callbacks
    // share this scope: nothing reachable from here may lead back to the Response, or the cycle is
    // never collected. So the promise's resolver is dropped once used.
    let settle: ((response: Response) => void) | null = null;
    const result = new Promise<Response>((resolve) => {
      settle = resolve;
    });
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    let open = true;
    let unacked = 0;
    // Credit-based backpressure (InboundBridge): acknowledge bytes as the page consumes them.
    const ack = () => {
      if (unacked > 0 && open) {
        local.postMessage({ t: "ack", bytes: unacked });
        unacked = 0;
      }
    };
    const timer = setTimeout(() => {
      if (!settle) return;
      local.postMessage({ t: "cancel" });
      local.close();
      settle(page(504, "Guest did not answer", `No response from port ${port} within ${HEAD_TIMEOUT_MS / 1000} s.`));
      settle = null;
    }, HEAD_TIMEOUT_MS);
    const finish = () => {
      open = false;
      local.onmessage = null;
      local.close();
    };
    local.onmessage = (e: MessageEvent<Reply>) => {
      const m = e.data;
      if (m.t === "head") {
        if (!settle) return;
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
        if (!h.has("cross-origin-resource-policy")) h.set("cross-origin-resource-policy", corp);
        const nullBody = request.method === "HEAD" || NULL_BODY.has(m.status);
        let stream: ReadableStream<Uint8Array> | null = nullBody
          ? null
          : new ReadableStream<Uint8Array>(
              {
                start(c) {
                  controller = c;
                },
                pull() {
                  ack();
                },
                cancel() {
                  local.postMessage({ t: "cancel" });
                  finish();
                },
              },
              { highWaterMark: CREDIT, size: (chunk) => chunk.byteLength },
            );
        const isDocument = request.mode === "navigate" || request.destination === "document" || request.destination === "iframe";
        if (stream && isDocument && /^text\/html/i.test(h.get("content-type") ?? "")) {
          stream = stream.pipeThrough(injectShim(podId, port, base));
          h.delete("content-length");
        }
        settle(new Response(stream, { status: m.status, statusText: m.statusText, headers: h }));
        settle = null;
      } else if (m.t === "data") {
        const bytes = m.chunk instanceof Uint8Array ? m.chunk : new Uint8Array(m.chunk);
        controller?.enqueue(bytes);
        unacked += bytes.byteLength;
        if ((controller?.desiredSize ?? 0) > 0) ack();
      } else if (m.t === "end") {
        controller?.close();
        finish();
      } else if (m.t === "error") {
        finish();
        if (settle) {
          clearTimeout(timer);
          // A port whose preview was withdrawn (pod.net.unexpose): as a pod that is not exposed.
          if (m.code === "not-exposed") settle(page(503, "Preview not exposed", `Port ${port} of pod ${podId} is not exposed. Expose it again to restore the preview.`));
          else if (m.code === "pod-not-running") settle(page(503, "Pod not running", `No open page runs pod ${podId}: it was closed or reloaded. Start the pod again to restore the preview.`));
          else settle(page(502, "Guest service unavailable", m.message));
          settle = null;
        } else {
          controller?.error(new Error(m.message));
        }
      }
    };
    local.start();
    return result;
  }
})();
