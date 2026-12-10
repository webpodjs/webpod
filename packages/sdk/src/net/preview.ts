import { WebPodError } from "../errors.js";
import { VERSION } from "../version.js";
import type { NetPortSink } from "./protocol.js";
import { PREVIEW_SEGMENT } from "./protocol.js";

/**
 * The SDK's own preview origins for this version (webpodjs/webpod-sandbox): an origin per preview,
 * on a site of its own, which any app may embed (docs/deploy.md, "Previews and isolation").
 * Unreleased builds (VERSION 0.0.0, which webpodsandbox.top does not serve) keep previews on the
 * app's origin.
 */
export const DEFAULT_PREVIEW_RELAY: string | false = (VERSION as string) === "0.0.0" ? false : `https://{id}.webpodsandbox.top/v${VERSION}/preview-relay.html`;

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
   * localStorage: a persistent pod's by its `persist` name, the same after a reload; held by the page while exposed,
   * so another tab of that pod gets its own meanwhile), for an origin per preview:
   * `https://{id}.preview.example-usercontent.com/preview-relay.html`.
   * With `{id}` in its host name, the preview is that origin's root (`https://<id>.preview.example-usercontent.com/`),
   * so the guest's pages see the paths the guest serves (client-side routers); its preview worker
   * then needs `Service-Worker-Allowed: /` when it is not at the root, else previews keep the prefix.
   * Without `{id}` there, previews of all pods share that origin, under `__webpod/<podId>/<port>/`
   * (`http://localhost:5174/preview-relay.html` next to an app on `http://localhost:5173`).
   * That origin serves the relay, its preview service worker and a `webpod-preview.json` listing
   * the app origins that may use it (`{ "hosts": [...] }`). Default `Pod.defaultPreviewRelay`: the
   * SDK's own preview origins, one per preview (`DEFAULT_PREVIEW_RELAY`). `false`: previews are served
   * from this origin (`serviceWorker`, `scope`): only preview code you trust (docs/deploy.md).
   */
  relay?: string | false;
  /**
   * A web server that is starting answers 502, 503 or 504 for a while after it listens (nitro's 503, 'Vite environment
   * "nitro" is unavailable'): a preview's navigation (a GET of a page) answered so within this many seconds of the
   * first answer of its port is retried, the preview showing that the server is starting meanwhile (after 0.5, 1, 2
   * and then every 4 s), and once the time is up, or another status comes, the server's own response is shown.
   * Subresources, other methods and `pod.fetch` are never retried. `false` (or 0): no retry. Default
   * `PREVIEW_START_RETRY_S` (20).
   */
  startRetry?: boolean | number;
}

/** ExposeOptions.startRetry's default, seconds. */
export const PREVIEW_START_RETRY_S = 20;
const startRetryOf = (o: ExposeOptions) => (o.startRetry === false ? 0 : typeof o.startRetry === "number" && o.startRetry >= 0 ? o.startRetry : PREVIEW_START_RETRY_S);

type Container = ServiceWorkerContainer;

/** Per-page registry of pods whose previews this page serves on its own origin, and the preview worker of each. */
const owned = new Map<string, NetPortSink>();
const ownedBy = new Map<string, ServiceWorkerRegistration>();
let listening = false;

/**
 * How often a page serving previews pings the preview worker. Browsers stop an idle service worker
 * after 30 s (Firefox also one whose fetch event runs past its extended timeout, such as the
 * guest's first, slow response of a vite dev server), and a restarted worker has forgotten which
 * documents are previews; an event every few seconds keeps it running.
 */
export const KEEPALIVE_MS = 10_000;
let keepalive: ReturnType<typeof setInterval> | undefined;

function keepAlive(reg: ServiceWorkerRegistration): void {
  if (keepalive !== undefined) return;
  keepalive = setInterval(() => {
    if (!owned.size) {
      clearInterval(keepalive);
      keepalive = undefined;
      return;
    }
    reg.active?.postMessage({ type: "webpod-keepalive" });
  }, KEEPALIVE_MS);
}

/**
 * Ports of a pod whose preview was withdrawn (unexposePort), until they are exposed again: a request for one, by whatever
 * serves the pod's previews (a preview page's WebSocket to it too), is answered `not-exposed`, which the preview worker
 * shows as it shows a pod that is not exposed (503, x-webpod-error: pod-not-running). A worker that restarted and
 * forgot what it knew still asks this page.
 */
const withdrawn = new Map<string, Set<number>>();

/** Hands a preview worker's request for `port` (an older worker's: undefined) of `podId` to the pod, unless withdrawn. */
function openPreviewPort(podId: string, port: unknown, sink: NetPortSink, channel: MessagePort): void {
  if (typeof port === "number" && withdrawn.get(podId)?.has(port)) {
    channel.postMessage({ t: "error", code: "not-exposed", message: `port ${port} of pod ${podId} is not exposed` });
    channel.close();
    return;
  }
  sink.openPort(channel);
}

function onMessage(event: MessageEvent): void {
  const d = event.data as { type?: string; podId?: string; port?: unknown } | null;
  if (!d || typeof d.podId !== "string") return;
  const sink = owned.get(d.podId);
  if (d.type === "webpod-open-port" && event.ports[0]) {
    // (a pod this page no longer serves, the worker not told yet: as one not running)
    if (sink) openPreviewPort(d.podId, d.port, sink, event.ports[0]);
    else event.ports[0].postMessage({ t: "error", code: "pod-not-running", message: `pod ${d.podId} is not running` });
  }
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
  /** The preview worker's scope: the relay's directory, or the origin's root (`root`). */
  scope: string;
  /** Its worker serves the preview at the origin's root (root=<podId>:<port>, an origin per preview). */
  root: boolean;
  /** Pods registered through it: the only ones it may open ports of. */
  pods: Map<string, NetPortSink>;
  /** Registrations the relay has not confirmed yet, by pod. */
  registering: Map<string, () => void>;
}

/** Relays by URL, while they attach; then also in `attached`. */
const relays = new Map<string, Promise<Relay>>();
const attached = new Map<string, Relay>();
/** Counts unexposePod calls by pod: an exposePort that awaited across one registers nothing. */
const generations = new Map<string, number>();
/** The ports of a pod this page exposed, and the relay each one's preview goes through (its URL; null: this origin). */
const exposures = new Map<string, Map<number, string | null>>();
/** Counts unexposePort calls by "<podId>:<port>": an exposePort that awaited across one is withdrawn again. */
const portGenerations = new Map<string, number>();

/** Resolves once the preview worker knows the owner (`registered`), or after `ms` (older workers). */
function confirmed(register: (done: () => void) => void, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    register(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** Removes a relay that serves no pod any more: its documents get "Pod not running". */
function dropRelay(url: string, relay: Relay): void {
  attached.delete(url);
  relays.delete(url);
  relay.bridge.close();
  relay.frame.remove();
}

const IDS_KEY = "webpod-preview-ids";
let memoryIds: Record<string, string> = {};

/**
 * The id of the preview of `key`:`port` (`key`: the pod's persist name, else its id): random, kept in localStorage
 * (else, and without `keep`: an ephemeral pod's, for this page's life).
 */
function previewId(key0: string, port: number, keep = true): string {
  const key = `${key0}:${port}`;
  let ids = memoryIds;
  try {
    if (keep) ids = { ...JSON.parse(globalThis.localStorage?.getItem(IDS_KEY) ?? "{}"), ...memoryIds };
  } catch {
    // no storage: ids for this page's life
  }
  let id = ids[key];
  if (typeof id !== "string" || !/^[0-9a-f]{32}$/.test(id)) {
    id = crypto.randomUUID().replaceAll("-", "");
    ids[key] = id;
    memoryIds = { ...memoryIds, [key]: id };
    try {
      if (keep) globalThis.localStorage?.setItem(IDS_KEY, JSON.stringify(ids));
    } catch {
      // as above
    }
  }
  return id;
}

/** The preview ids this page holds, by "<podId>:<port>": each with its Web Lock's release. */
const claims = new Map<string, { id: string; release: () => void }>();

/**
 * The id of the preview of `podId`'s `port`, held by this page while it is exposed (the Web Lock
 * `webpod:preview:<id>`): the one kept for `key` (a persistent pod's persist name: the same preview origin after a
 * reload), unless another page holds it (another tab of that pod, which keeps it), then a new one for this exposure.
 * Without Web Locks, the kept one.
 */
export async function claimPreviewId(key: string, podId: string, port: number, keep = true): Promise<string> {
  const mine = claims.get(`${podId}:${port}`);
  if (mine) return mine.id;
  const kept = previewId(key, port, keep);
  const locks = (globalThis.navigator as Navigator | undefined)?.locks;
  if (!locks) return kept;
  for (const id of [kept, crypto.randomUUID().replaceAll("-", "")]) {
    const release = await new Promise<(() => void) | null>((resolve) => {
      locks.request(`webpod:preview:${id}`, { ifAvailable: true }, (lock) => (lock ? new Promise<void>((done) => resolve(done)) : resolve(null))).catch(() => resolve(null));
    });
    if (!release) continue;
    // (claimed meanwhile by another exposure of this port: that one's)
    const other = claims.get(`${podId}:${port}`);
    if (other) {
      release();
      return other.id;
    }
    claims.set(`${podId}:${port}`, { id, release });
    return id;
  }
  return kept;
}

/** Lets go of the preview id of `podId`'s `port` (all its ports without one). */
function unclaim(podId: string, port?: number): void {
  for (const [k, c] of claims) {
    if (port === undefined ? !k.startsWith(`${podId}:`) : k !== `${podId}:${port}`) continue;
    claims.delete(k);
    c.release();
  }
}

/** `{id}` in the host name of a relay URL: an origin per preview, whose root the preview can be. */
const perPreviewOrigin = (relay: string) => /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*\{id\}/i.test(relay);
let warnedPrefix = false;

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
    const registering = new Map<string, () => void>();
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
      port1.onmessage = (e: MessageEvent<{ type: string; podId?: string; port?: number; scope?: string; root?: boolean; message?: string }>) => {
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
          resolve({ bridge: port1, frame, scope: scope.href, root: m.root === true, pods, registering });
        } else if (m.type === "registered" && typeof m.podId === "string") {
          registering.get(m.podId)?.();
          registering.delete(m.podId);
        } else if (m.type === "refused") {
          fail(new WebPodError("EACCES", `preview relay refused this page: ${m.message}`));
        } else if (m.type === "open-port" && typeof m.podId === "string" && e.ports[0]) {
          // Only pods this page registered through this relay: whatever runs on the preview
          // origin cannot reach other pods. Any port of such a pod is the guest's own.
          const sink = pods.get(m.podId);
          if (sink) openPreviewPort(m.podId, m.port, sink, e.ports[0]);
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

const checkPort = (port: number) => {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new WebPodError("EINVAL", `invalid port: ${port}`);
};

/**
 * Registers `podId` with the preview worker and returns the preview base URL for `port`; `idKey`: what its preview id
 * is kept by (a persistent pod's persist name, for the same preview origin after a reload; default its id).
 */
export async function exposePort(podId: string, sink: NetPortSink, port: number, options: ExposeOptions = {}, idKey = podId, keepIds = true): Promise<string> {
  checkPort(port);
  const key = `${podId}:${port}`, generation = generations.get(podId) ?? 0, portGeneration = portGenerations.get(key) ?? 0;
  const { url, via } = await register(podId, sink, port, options, idKey, keepIds);
  if ((generations.get(podId) ?? 0) !== generation) return url;
  let ports = exposures.get(podId);
  if (!ports) exposures.set(podId, (ports = new Map()));
  ports.set(port, via);
  if ((portGenerations.get(key) ?? 0) !== portGeneration) {
    // Unexposed while it registered.
    release(podId, port);
    throw new WebPodError("ABORTED", `port ${port} of pod ${podId} was unexposed while it was being exposed`);
  }
  withdrawn.get(podId)?.delete(port);
  return url;
}

/** exposePort's registration: the preview's URL, and the relay it goes through (its URL; null: this origin). */
async function register(podId: string, sink: NetPortSink, port: number, options: ExposeOptions, idKey: string, keepIds: boolean): Promise<{ url: string; via: string | null }> {
  if (options.relay) {
    const rooted = perPreviewOrigin(options.relay);
    let url = options.relay.includes("{id}") ? options.relay.replaceAll("{id}", await claimPreviewId(idKey, podId, port, keepIds)) : options.relay;
    if (rooted) {
      // The origin is this preview's alone: its relay serves it at the root (preview-relay.ts).
      const u = new URL(url, globalThis.location?.href);
      u.searchParams.set("root", `${podId}:${port}`);
      url = u.href;
    }
    const generation = generations.get(podId) ?? 0;
    const relay = await openRelay(url);
    if ((generations.get(podId) ?? 0) !== generation) {
      // Disposed while its relay attached.
      if (!relay.pods.size && attached.get(url) === relay) dropRelay(url, relay);
      throw new WebPodError("DISPOSED", `pod ${podId} is gone`);
    }
    relay.pods.set(podId, sink);
    // Before the URL is out: a preview loading at once finds its owner.
    await confirmed((done) => {
      relay.registering.set(podId, done);
      relay.bridge.postMessage({ type: "register", podId, port, startRetry: startRetryOf(options) });
    }, 5000);
    if (rooted && relay.root) return { url: new URL("/", relay.scope).href, via: url };
    if (rooted && !warnedPrefix) {
      // An older relay, or its worker not allowed at the root (Service-Worker-Allowed: /).
      warnedPrefix = true;
      console.warn(`webpod: preview relay ${url} does not serve previews at its origin's root: they keep the ${PREVIEW_SEGMENT}/ prefix`);
    }
    return { url: new URL(`${PREVIEW_SEGMENT}/${encodeURIComponent(podId)}/${port}/`, relay.scope).href, via: url };
  }
  const c = container();
  if (!listening) {
    c.addEventListener("message", onMessage);
    c.startMessages();
    listening = true;
  }
  owned.set(podId, sink);
  const reg = await registration(c, options);
  if (owned.has(podId)) ownedBy.set(podId, reg);
  keepAlive(reg);
  const active = reg.active;
  if (active) {
    await confirmed((done) => {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => {
        ch.port1.close();
        done();
      };
      active.postMessage({ type: "webpod-register", podId, port, startRetry: startRetryOf(options) }, [ch.port2]);
    }, 1000);
  }
  return { url: new URL(`${PREVIEW_SEGMENT}/${encodeURIComponent(podId)}/${port}/`, reg.scope).href, via: null };
}

/**
 * Withdraws the preview of `podId`'s `port` from this page (pod.net.unexpose): its requests are answered as those of a
 * pod that is not exposed, its other ports' previews stay. Again: nothing more.
 */
export function unexposePort(podId: string, port: number): void {
  checkPort(port);
  const key = `${podId}:${port}`;
  portGenerations.set(key, (portGenerations.get(key) ?? 0) + 1);
  let ports = withdrawn.get(podId);
  if (!ports) withdrawn.set(podId, (ports = new Set()));
  ports.add(port);
  release(podId, port);
}

/**
 * Forgets port's exposure of podId; what served only that preview stops serving the pod: its relay (one of its own, an
 * origin per preview), or this origin's worker once no other port of the pod is served through it.
 */
function release(podId: string, port: number): void {
  unclaim(podId, port);
  const ports = exposures.get(podId);
  const via = ports?.get(port);
  if (!ports || via === undefined) return;
  ports.delete(port);
  if (!ports.size) exposures.delete(podId);
  if ([...ports.values()].includes(via)) return;
  if (via === null) return unregisterOwned(podId);
  const relay = attached.get(via);
  if (!relay?.pods.delete(podId)) return;
  relay.registering.delete(podId);
  relay.bridge.postMessage({ type: "unregister", podId });
  if (!relay.pods.size) dropRelay(via, relay);
}

/** Stops serving previews of `podId` from this page. */
export function unexposePod(podId: string): void {
  generations.set(podId, (generations.get(podId) ?? 0) + 1);
  unclaim(podId);
  exposures.delete(podId);
  withdrawn.delete(podId);
  for (const key of portGenerations.keys()) if (key.startsWith(podId + ":")) portGenerations.delete(key);
  for (const [url, relay] of attached) {
    if (!relay.pods.delete(podId)) continue;
    relay.registering.delete(podId);
    relay.bridge.postMessage({ type: "unregister", podId });
    if (!relay.pods.size) dropRelay(url, relay);
  }
  unregisterOwned(podId);
}

/** Stops serving previews of `podId` from this origin's preview worker. */
function unregisterOwned(podId: string): void {
  if (!owned.delete(podId)) return;
  const c = (globalThis.navigator as Navigator | undefined)?.serviceWorker;
  // Its worker's scope need not contain this page (ExposeOptions.scope, a worker served from elsewhere).
  const reg = ownedBy.get(podId);
  ownedBy.delete(podId);
  reg?.active?.postMessage({ type: "webpod-unregister", podId });
  c?.controller?.postMessage({ type: "webpod-unregister", podId });
  void c?.getRegistration().then((r) => (r && r !== reg ? r.active?.postMessage({ type: "webpod-unregister", podId }) : undefined));
}
