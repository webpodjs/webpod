import { WebPodError } from "../errors.js";
import type { NetPortSink } from "./protocol.js";
import { PREVIEW_SEGMENT } from "./protocol.js";

export interface ExposeOptions {
  /**
   * URL of the preview service worker (dist/preview-serviceworker.js, or a combined worker that
   * imports it). Used only when no service worker controls the scope yet. Default
   * `"./preview-serviceworker.js"` relative to the document.
   */
  serviceWorker?: string;
  /** Registration scope; must contain the preview prefix. Default: the worker's directory. */
  scope?: string;
  /**
   * URL of dist/preview-relay.html on an origin of its own: previews then run on that origin, where
   * the guest's pages cannot reach this app's DOM, storage, OPFS or tokens. `{id}` in it is
   * replaced by an id of the preview (random, one per pod and port, kept in this origin's
   * localStorage), for an origin per preview: `https://{id}.preview.example-usercontent.com/preview-relay.html`.
   * Without `{id}`, previews of all pods share that origin
   * (`http://localhost:5174/preview-relay.html` next to an app on `http://localhost:5173`).
   * That origin serves the relay, its preview service worker and a `webpod-preview.json` listing
   * the app origins that may use it (`{ "hosts": [...] }`). Without `relay` (or `false`), previews
   * are served from this origin: only preview code you trust (docs/deploy.md).
   */
  relay?: string | false;
}

type Container = ServiceWorkerContainer;

/** Per-page registry of pods whose previews this page serves on its own origin. */
const owned = new Map<string, NetPortSink>();
let listening = false;

function onMessage(event: MessageEvent): void {
  const d = event.data as { type?: string; podId?: string } | null;
  if (!d || typeof d.podId !== "string") return;
  const sink = owned.get(d.podId);
  if (d.type === "webpod-open-port" && sink && event.ports[0]) sink.openPort(event.ports[0]);
  if (d.type === "webpod-ping") event.ports[0]?.postMessage({ owner: sink !== undefined });
}

function container(): Container {
  const c = (globalThis.navigator as Navigator | undefined)?.serviceWorker;
  if (!c) throw new WebPodError("UNSUPPORTED", "previews need service workers (secure context, not a private window in some browsers)");
  return c;
}

async function registration(c: Container, options: ExposeOptions): Promise<ServiceWorkerRegistration> {
  const existing = await c.getRegistration(options.scope);
  const reg = existing ?? (await c.register(options.serviceWorker ?? "./preview-serviceworker.js", options.scope ? { scope: options.scope } : undefined));
  // Not `c.ready`: it only resolves for a registration whose scope contains this document, and
  // the preview scope need not (e.g. a worker served from /sdk/ for a page elsewhere).
  if (!reg.active) await activated(reg);
  return reg;
}

function activated(reg: ServiceWorkerRegistration): Promise<void> {
  return new Promise((resolve, reject) => {
    const sw = reg.installing ?? reg.waiting;
    if (!sw) return reg.active ? resolve() : reject(new WebPodError("UNSUPPORTED", "preview service worker did not install"));
    const check = () => {
      if (sw.state === "activated") resolve();
      else if (sw.state === "redundant") reject(new WebPodError("UNSUPPORTED", "preview service worker failed to install"));
    };
    sw.addEventListener("statechange", check);
    check();
  });
}

/** A preview origin's relay page, embedded in a hidden iframe, and the bridge to it. */
interface Relay {
  bridge: MessagePort;
  frame: HTMLIFrameElement;
  /** The relay's directory: the preview worker's scope. */
  scope: string;
  /** Pods registered through it: the only ones it may open ports of. */
  pods: Map<string, NetPortSink>;
}

/** Relays by URL, while they attach; then also in `attached`. */
const relays = new Map<string, Promise<Relay>>();
const attached = new Map<string, Relay>();

const IDS_KEY = "webpod-preview-ids";
let memoryIds: Record<string, string> = {};

/** The id of the preview of `podId`:`port`: random, kept in localStorage (else for this page's life). */
function previewId(podId: string, port: number): string {
  const key = `${podId}:${port}`;
  let ids = memoryIds;
  try {
    ids = { ...JSON.parse(globalThis.localStorage?.getItem(IDS_KEY) ?? "{}"), ...memoryIds };
  } catch {
    // no storage: ids for this page's life
  }
  let id = ids[key];
  if (typeof id !== "string" || !/^[0-9a-f]{32}$/.test(id)) {
    id = crypto.randomUUID().replaceAll("-", "");
    ids[key] = id;
    memoryIds = { ...memoryIds, [key]: id };
    try {
      globalThis.localStorage?.setItem(IDS_KEY, JSON.stringify(ids));
    } catch {
      // as above
    }
  }
  return id;
}

function openRelay(url: string): Promise<Relay> {
  let r = relays.get(url);
  if (!r) {
    r = attachRelay(url);
    relays.set(url, r);
    r.then(
      (relay) => attached.set(url, relay),
      () => relays.delete(url),
    );
  }
  return r;
}

function attachRelay(url: string): Promise<Relay> {
  const target = new URL(url, globalThis.location?.href);
  const doc = (globalThis as { document?: Document }).document;
  if (!doc) return Promise.reject(new WebPodError("UNSUPPORTED", "a preview relay needs a page (document)"));
  if (target.origin === globalThis.location?.origin) {
    return Promise.reject(new WebPodError("EINVAL", `preview relay ${target.href} is on this page's origin; it needs one of its own`));
  }
  return new Promise<Relay>((resolve, reject) => {
    const frame = doc.createElement("iframe");
    frame.hidden = true;
    frame.setAttribute("aria-hidden", "true");
    // What the relay needs (its origin's storage for the service worker), not navigating this page.
    frame.setAttribute("sandbox", "allow-scripts allow-same-origin");
    frame.title = "webpod preview relay";
    const pods = new Map<string, NetPortSink>();
    const timer = setTimeout(() => fail(new WebPodError("UNSUPPORTED", `preview relay ${target.href} did not load`)), 20000);
    const fail = (e: Error) => {
      clearTimeout(timer);
      removeEventListener("message", onLoaded);
      frame.remove();
      reject(e);
    };
    const onLoaded = (event: MessageEvent) => {
      if (event.source !== frame.contentWindow || event.origin !== target.origin) return;
      if ((event.data as { type?: string } | null)?.type !== "webpod-relay-loaded") return;
      removeEventListener("message", onLoaded);
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = (e: MessageEvent<{ type: string; podId?: string; scope?: string; message?: string }>) => {
        const m = e.data;
        if (m.type === "ready") {
          let scope: URL | null = null;
          try {
            scope = new URL(String(m.scope));
          } catch {
            // checked below
          }
          if (scope?.origin !== target.origin) return fail(new WebPodError("EACCES", `preview relay ${target.href} answered for another origin`));
          clearTimeout(timer);
          resolve({ bridge: port1, frame, scope: scope.href, pods });
        } else if (m.type === "refused") {
          fail(new WebPodError("EACCES", `preview relay refused this page: ${m.message}`));
        } else if (m.type === "open-port" && typeof m.podId === "string" && e.ports[0]) {
          // Only pods this page registered through this relay: whatever runs on the preview
          // origin cannot reach other pods. Any port of such a pod is the guest's own.
          const sink = pods.get(m.podId);
          if (sink) sink.openPort(e.ports[0]);
          else e.ports[0].postMessage({ t: "error", message: `pod ${m.podId} is not running` });
        }
      };
      frame.contentWindow?.postMessage({ type: "webpod-bridge" }, target.origin, [port2]);
    };
    addEventListener("message", onLoaded);
    frame.src = target.href;
    doc.body.appendChild(frame);
  });
}

/** Registers `podId` with the preview worker and returns the preview base URL for `port`. */
export async function exposePort(podId: string, sink: NetPortSink, port: number, options: ExposeOptions = {}): Promise<string> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new WebPodError("EINVAL", `invalid port: ${port}`);
  if (options.relay) {
    const relay = await openRelay(options.relay.replaceAll("{id}", previewId(podId, port)));
    relay.pods.set(podId, sink);
    relay.bridge.postMessage({ type: "register", podId });
    return new URL(`${PREVIEW_SEGMENT}/${encodeURIComponent(podId)}/${port}/`, relay.scope).href;
  }
  const c = container();
  if (!listening) {
    c.addEventListener("message", onMessage);
    c.startMessages();
    listening = true;
  }
  owned.set(podId, sink);
  const reg = await registration(c, options);
  reg.active?.postMessage({ type: "webpod-register", podId });
  return new URL(`${PREVIEW_SEGMENT}/${encodeURIComponent(podId)}/${port}/`, reg.scope).href;
}

/** Stops serving previews of `podId` from this page. */
export function unexposePod(podId: string): void {
  for (const [url, relay] of attached) {
    if (!relay.pods.delete(podId)) continue;
    relay.bridge.postMessage({ type: "unregister", podId });
    if (relay.pods.size) continue;
    // Its last pod: the preview origin's documents get "Pod not running".
    attached.delete(url);
    relays.delete(url);
    relay.bridge.close();
    relay.frame.remove();
  }
  if (!owned.delete(podId)) return;
  const c = (globalThis.navigator as Navigator | undefined)?.serviceWorker;
  c?.controller?.postMessage({ type: "webpod-unregister", podId });
  void c?.getRegistration().then((r) => r?.active?.postMessage({ type: "webpod-unregister", podId }));
}
