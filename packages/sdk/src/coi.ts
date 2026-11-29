export interface CrossOriginIsolationOptions {
  /** URL of `dist/coi-serviceworker.js`, served from the page's origin. Its directory is the SW scope. */
  serviceWorkerUrl: string;
  /** COEP value injected by the worker. `credentialless` is not supported by Safari. Default `require-corp`. */
  coep?: "require-corp" | "credentialless";
}

export type CrossOriginIsolationResult =
  | { isolated: true; via: "headers" | "service-worker" }
  | { isolated: false; reason: string };

const RELOAD_FLAG = "webpod:coi-reloaded";

function storage(): Storage | undefined {
  try {
    return typeof sessionStorage === "undefined" ? undefined : sessionStorage;
  } catch {
    return undefined;
  }
}

/**
 * Makes the page cross-origin isolated when the server does not send COOP/COEP (mode `coi-sw`):
 * registers a service worker that adds the headers and reloads once. Resolves with the outcome;
 * when a reload is needed the promise does not settle before navigation.
 */
export async function ensureCrossOriginIsolation(
  options: CrossOriginIsolationOptions,
): Promise<CrossOriginIsolationResult> {
  const store = storage();
  if (globalThis.crossOriginIsolated === true) {
    const reloaded = store?.getItem(RELOAD_FLAG) != null;
    store?.removeItem(RELOAD_FLAG);
    return { isolated: true, via: reloaded || navigator.serviceWorker?.controller ? "service-worker" : "headers" };
  }
  if (!globalThis.isSecureContext) return { isolated: false, reason: "not a secure context" };
  if (!("serviceWorker" in navigator)) return { isolated: false, reason: "service workers unavailable" };
  if (store?.getItem(RELOAD_FLAG)) {
    store.removeItem(RELOAD_FLAG);
    return { isolated: false, reason: "still not isolated after service worker reload" };
  }

  const url = new URL(options.serviceWorkerUrl, location.href);
  url.searchParams.set("coep", options.coep ?? "require-corp");
  let registration: ServiceWorkerRegistration;
  try {
    registration = await navigator.serviceWorker.register(url.href);
  } catch (e) {
    return { isolated: false, reason: `service worker registration failed: ${String(e)}` };
  }
  const worker = registration.installing ?? registration.waiting ?? registration.active;
  if (worker && worker.state !== "activated") {
    await new Promise<void>((resolve) => {
      worker.addEventListener("statechange", () => {
        if (worker.state === "activated" || worker.state === "redundant") resolve();
      });
    });
  }
  if (!store) return { isolated: false, reason: "sessionStorage unavailable; reload to activate isolation" };
  store.setItem(RELOAD_FLAG, "1");
  location.reload();
  return new Promise(() => {});
}
