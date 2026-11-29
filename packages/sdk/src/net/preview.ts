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
}

type Container = ServiceWorkerContainer;

/** Per-page registry of pods whose previews this page serves. */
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
  const ready = await c.ready;
  return reg.active ? reg : ready;
}

/** Registers `podId` with the preview worker and returns the preview base URL for `port`. */
export async function exposePort(podId: string, sink: NetPortSink, port: number, options: ExposeOptions = {}): Promise<string> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new WebPodError("EINVAL", `invalid port: ${port}`);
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
  if (!owned.delete(podId)) return;
  const c = (globalThis.navigator as Navigator | undefined)?.serviceWorker;
  c?.controller?.postMessage({ type: "webpod-unregister", podId });
  void c?.getRegistration().then((r) => r?.active?.postMessage({ type: "webpod-unregister", podId }));
}
