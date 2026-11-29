// Service worker for mode `coi-sw`: adds COOP/COEP (and CORP on cross-origin responses) so the
// page becomes cross-origin isolated. Served standalone as dist/coi-serviceworker.js.
(() => {
  const sw = self as unknown as ServiceWorkerGlobalScope;
  const coep = new URL(sw.location.href).searchParams.get("coep") === "credentialless" ? "credentialless" : "require-corp";

  sw.addEventListener("install", () => void sw.skipWaiting());
  sw.addEventListener("activate", (event) => event.waitUntil(sw.clients.claim()));

  sw.addEventListener("fetch", (event) => {
    const request = event.request;
    if (request.cache === "only-if-cached" && request.mode !== "same-origin") return;
    const forwarded = coep === "credentialless" && request.mode === "no-cors" ? new Request(request, { credentials: "omit" }) : request;
    event.respondWith(
      fetch(forwarded).then((response) => {
        if (response.status === 0) return response;
        const headers = new Headers(response.headers);
        headers.set("Cross-Origin-Embedder-Policy", coep);
        headers.set("Cross-Origin-Opener-Policy", "same-origin");
        if (!headers.has("Cross-Origin-Resource-Policy")) headers.set("Cross-Origin-Resource-Policy", "cross-origin");
        return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
      }),
    );
  });
})();
