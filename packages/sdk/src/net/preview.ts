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
   * URL of dist/preview-relay.html on an origin of its own (e.g. `https://preview.example-usercontent.com/preview-relay.html`,
   * or `http://localhost:5174/preview-relay.html` next to an app on `http://localhost:5173`):
   * previews then run on that origin, where the guest's pages cannot reach this app's DOM,
   * storage, OPFS or tokens. `{pod}` in the URL is replaced by the pod id (a DNS label), for an
   * origin per pod. That origin serves the relay with its preview service worker and a
   * `webpod-preview.json` that lists this app's origin (`{ "hosts": [...] }`). Without `relay`,
   * previews are served from this origin: only preview code you trust (docs/deploy.md).
   */
  relay?: string;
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
  /** The relay's directory: the preview worker's scope. */
  scope: string;
}

/** Relays by URL, and the pods whose previews this page serves through one. */
const relays = new Map<string, Promise<Relay>>();
const relayed = new Map<string, { url: string; sink: NetPortSink }>();

function relayUrl(template: string, podId: string): string {
  if (!template.includes("{pod}")) return template;
  const label = podId.toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) {
    throw new WebPodError("EINVAL", `pod id ${podId} is not a DNS label, as {pod} in a preview relay URL needs`);
  }
  return template.replaceAll("{pod}", label);
}

function openRelay(url: string): Promise<Relay> {
  let r = relays.get(url);
  if (!r) {
    r = attachRelay(url);
    relays.set(url, r);
    r.catch(() => relays.delete(url));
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
    frame.title = "webpod preview relay";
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
          resolve({ bridge: port1, scope: scope.href });
        } else if (m.type === "refused") {
          fail(new WebPodError("EACCES", `preview relay refused this page: ${m.message}`));
        } else if (m.type === "open-port" && typeof m.podId === "string" && e.ports[0]) {
          // Only pods this page registered with this relay.
          const r = relayed.get(m.podId);
          if (r && r.url === url) r.sink.openPort(e.ports[0]);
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
    const url = relayUrl(options.relay, podId);
    const relay = await openRelay(url);
    relayed.set(podId, { url, sink });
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
  const relay = relayed.get(podId);
  if (relay) {
    relayed.delete(podId);
    void relays.get(relay.url)?.then((r) => r.bridge.postMessage({ type: "unregister", podId }));
  }
  if (!owned.delete(podId)) return;
  const c = (globalThis.navigator as Navigator | undefined)?.serviceWorker;
  c?.controller?.postMessage({ type: "webpod-unregister", podId });
  void c?.getRegistration().then((r) => r?.active?.postMessage({ type: "webpod-unregister", podId }));
}
