// Preview relay: the page of the preview origin (ExposeOptions.relay). Previews run on that
// origin, apart from the app, so a guest's HTML cannot reach the app's DOM, storage, OPFS or
// tokens. The app embeds this page in a hidden iframe and hands it a MessagePort (the bridge); the
// relay registers the preview service worker of its own origin and passes the worker's requests
// for a pod's guest ports to the app over the bridge, where the pod's net Worker serves them.
//
// Served standalone as dist/preview-relay.js, loaded by dist/preview-relay.html (classic script,
// no imports). Only app origins listed in webpod-preview.json next to the page may attach:
// { "hosts": ["https://app.example"] }, served by the preview origin itself (also send
// Content-Security-Policy: frame-ancestors with the same origins). "*" admits any app: for a
// shared domain of origins per preview (ExposeOptions.relay with {id}), whose names nobody else
// knows and whose service workers browsers partition by the embedding site. Query parameters of
// the page: coep=require-corp|credentialless|none, passed to the preview worker; root=<podId>:<port>
// (an origin per preview, net/preview.ts): the preview is the origin's root, the worker's scope "/"
// (it needs Service-Worker-Allowed: / when it is not at the root; without, the scope stays this
// directory and previews keep their prefix, which "ready" tells by its scope).
(() => {
  type Bridge = { type: "register" | "unregister"; podId: string; port?: number; startRetry?: number };
  const here = new URL(location.href);
  const worker = new URL("./preview-serviceworker.js", here);
  worker.searchParams.set("coep", here.searchParams.get("coep") ?? "require-corp");
  // Previews are embedded by another origin, which isolated (COEP) pages only allow with CORP.
  worker.searchParams.set("corp", "cross-origin");
  const root = here.searchParams.get("root");
  const rooted = new URL(worker);
  if (root) rooted.searchParams.set("root", root);

  const hosts: Promise<string[]> = fetch(new URL("./webpod-preview.json", here), { cache: "no-store" })
    .then((r) => (r.ok ? r.json() : {}))
    .then((j: { hosts?: unknown }) => (Array.isArray(j.hosts) ? j.hosts.filter((h): h is string => typeof h === "string") : []))
    .catch(() => []);
  const pods = new Set<string>();
  let bridge: MessagePort | null = null;

  const sw = navigator.serviceWorker;
  const registered: Promise<ServiceWorkerRegistration> = root
    ? sw.register(rooted.href, { scope: "/" }).catch((e: unknown) => {
        console.warn(`webpod preview relay: no preview worker at the root of ${here.origin} (${String((e as Error)?.message ?? e)}): previews keep their prefix`);
        return sw.register(worker.href, { scope: "./" });
      })
    : sw.register(worker.href, { scope: "./" });
  const active: Promise<ServiceWorker> = registered.then(
    (reg) =>
      new Promise<ServiceWorker>((resolve, reject) => {
        // A worker installing over the active one (another version's, at the root): wait for it.
        const w = reg.installing ?? reg.waiting;
        if (!w) return reg.active ? resolve(reg.active) : reject(new Error("preview service worker did not install"));
        const check = () => {
          if (w.state === "activated") resolve(w);
          else if (w.state === "redundant" && reg.active) resolve(reg.active);
          else if (w.state === "redundant") reject(new Error("preview service worker failed to install"));
        };
        w.addEventListener("statechange", check);
        check();
      }),
  );

  // Keeps the preview worker running while pods are served (net/preview.ts, KEEPALIVE_MS).
  setInterval(() => {
    if (pods.size) void active.then((w) => w.postMessage({ type: "webpod-keepalive" })).catch(() => {});
  }, 10_000);

  // The worker asks the page that owns a pod for a port per request (net/preview.ts does the same).
  sw.addEventListener("message", (event) => {
    const d = event.data as { type?: string; podId?: string } | null;
    if (!d || typeof d.podId !== "string") return;
    if (d.type === "webpod-open-port" && event.ports[0]) {
      // (its guest port: the page answers not-exposed for one whose preview was withdrawn)
      if (bridge && pods.has(d.podId)) bridge.postMessage({ type: "open-port", podId: d.podId, port: (d as { port?: unknown }).port }, [event.ports[0]]);
      else event.ports[0].postMessage({ t: "error", code: "pod-not-running", message: `pod ${d.podId} is not running` });
    }
    if (d.type === "webpod-ping") event.ports[0]?.postMessage({ owner: bridge !== null && pods.has(d.podId) });
  });
  sw.startMessages();

  window.addEventListener("message", (event) => {
    const d = event.data as { type?: string } | null;
    if (event.source !== parent || d?.type !== "webpod-bridge" || !event.ports[0]) return;
    const port = event.ports[0];
    void hosts.then(async (allowed) => {
      if (!allowed.includes(event.origin) && !allowed.includes("*")) {
        port.postMessage({ type: "refused", message: `${event.origin} is not in ${new URL("./webpod-preview.json", here).href}` });
        port.close();
        return;
      }
      try {
        const w = await active;
        // A new bridge (the page reloaded the frame's parent?): the old one's pods are not served.
        bridge?.close();
        for (const podId of pods) w.postMessage({ type: "webpod-unregister", podId });
        pods.clear();
        bridge = port;
        port.onmessage = (e: MessageEvent<Bridge>) => {
          const m = e.data;
          if (!m || typeof m.podId !== "string") return;
          if (m.type === "register") {
            const podId = m.podId;
            pods.add(podId);
            // Confirmed once the worker knows its owner, so the page hands out the URL only then.
            const ch = new MessageChannel();
            ch.port1.onmessage = () => {
              ch.port1.close();
              port.postMessage({ type: "registered", podId });
            };
            // (its port's start retry, ExposeOptions.startRetry: the worker's)
            w.postMessage({ type: "webpod-register", podId, port: m.port, startRetry: m.startRetry }, [ch.port2]);
          } else if (m.type === "unregister") {
            pods.delete(m.podId);
            w.postMessage({ type: "webpod-unregister", podId: m.podId });
          }
        };
        // The worker's scope; root: it serves the preview at the origin's root.
        const { scope } = await registered;
        port.postMessage({ type: "ready", scope, root: root !== null && scope === new URL("/", here).href });
      } catch (e) {
        port.postMessage({ type: "refused", message: String((e as Error)?.message ?? e) });
      }
    });
  });
  // Nothing secret here: tells the embedding page it can attach now.
  parent.postMessage({ type: "webpod-relay-loaded" }, "*");
})();
