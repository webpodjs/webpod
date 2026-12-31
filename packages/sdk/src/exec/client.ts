// The app's side of an execution origin (BootOptions.executionOrigin): a hidden cross-origin
// iframe (exec/frame.ts) runs the pods, and the Pod the app gets is backed by RemoteBackend, which
// forwards over the frame's control port. One frame per executionOrigin URL, shared by the pods
// booted with it, removed with the last one.
import { WebPodError } from "../errors.js";
import { notIsolated } from "../isolation.js";
import type { AgentRestart, BackendProcess, BackendSpawnRequest, BootOptions, DirEntry, FsEvent, FsWatcher, PodBackend, PodConfig, PodFs, PodListen, PodListenChange, PodListens, Stat } from "../types.js";
import type { BootEvent, BootMessage, ChannelInfo, DeviceSpec, EngineExit, EngineManifest } from "../host/controller.js";
import type { FsEphemeral, NetPortSink, SnapshotInfo } from "../host/devices.js";
import type { PodSnapshots } from "../host/backend.js";
import type { PodStorageInfo, SharedStorageInfo } from "../storage.js";
import { visibleTimeout } from "../timers.js";
import { type CallbackPath, HINTS, splitBootOptions } from "./options.js";
import { ATTACH_GUEST, BUILTIN_IMAGE, EXEC_PROTOCOL, SHARE, SPAWN_IPC, WORKSPACE_FIRST } from "./protocol.js";
import { imageToResolve } from "../images.js";
import { type PodShare, SHARE_KEY, SHARE_PROTOCOL, type ShareOptions, type ShareState, podShare, shareOptions, watchPeer } from "./share.js";
import { holdUntilPageCached } from "../bfcache.js";
import { type AddTreeOptions, type DeferredHostTree, type HostExecSide, type HostExecStatus, type HostMemReport, type HostRunner, type HostTree, refusedProcess } from "../host-exec/controller.js";
import { type HostExecEvent, type HostExecEvents, HostExecListeners } from "../host-exec/events.js";
import { type RouteContext, hostShellRoute, routeTopLevel } from "../host-exec/route.js";
import { type Lifetime, Rpc, type WireError, fromWireError, readableFromPort, writableToPort } from "./wire.js";

/** What `pod.backend` is for a pod in an execution origin, or one another page shares (Pod.attach). */
export interface RemoteBackend extends PodBackend {
  /** The execution origin's page this pod runs in ("" for an attached pod: the sharing page's). */
  readonly executionOrigin: string;
  /** A pod another page shares (Pod.attach): its dispose detaches. */
  readonly attached?: true;
  /** What the sharing page's allow gives this page (an attached pod's). */
  readonly allow?: import("./share.js").ShareAllow;
  /** pod.share() of a pod in an execution origin: its frame serves the share. */
  share?(options: ShareOptions): PodShare;
  readonly config: PodConfig;
  readonly agent: string | null;
  readonly bootedFrom: "cold" | "snapshot" | null;
  readonly storage: FsEphemeral | null;
  /** Boot milestones as of the boot; `refreshTimeline()` fetches later ones. */
  readonly timeline: BootEvent[];
  refreshTimeline(): Promise<BootEvent[]>;
  /** What the engine was booted with (a copy; the PodHost itself lives in the execution origin). */
  readonly host: { boot: BootMessage; devices: (DeviceSpec & ChannelInfo)[]; manifest: EngineManifest } | null;
  readonly exited: Promise<EngineExit>;
  readonly snapshots: PodSnapshots | null;
  snapshotMemory(name: string, meta?: Record<string, unknown>): Promise<SnapshotInfo>;
  /** The pod CA certificate (PEM) of its net Worker, null without one. */
  caCertificate(): Promise<string | null>;
  /** `pod.hostExec` of this pod: the execution origin's controller, over the control port. */
  readonly hostExec: HostExecSide;
  /** Where its guest is (a boot with waitFor "host": "booting" until the guest event), and that promise. */
  readonly guestState: "booting" | "ready" | "failed" | "none";
  readonly guest: Promise<void>;
}

/** What the boot reply, and the guest event after a boot with waitFor "host", say of the guest and its engine. */
interface GuestInfo {
  agent: string | null;
  bootedFrom: "cold" | "snapshot" | null;
  timeline: BootEvent[];
  host: RemoteBackend["host"];
}

/** The boot reply's view of the execution origin's hostExec controller. */
interface RemoteHostExecState {
  status: HostExecStatus;
  enabled: boolean;
  route: RouteContext | null;
}

/**
 * pod.hostExec for a pod in an execution origin: the controller runs there (host Workers, their
 * sessions, the shared node lib and wasm Modules); this side mirrors its status, sets `enabled`
 * over the control port and relays its events (fallback, needsguest). The backend's spawn runs a request there,
 * where the controller routes it; `runnerOf` tells the same route here for PodProcess.runner.
 */
class RemoteHostExec implements HostExecSide {
  readonly #listeners = new HostExecListeners();
  #state: RemoteHostExecState;
  readonly #setEnabled: (on: boolean) => Promise<RemoteHostExecState>;
  readonly #memReport: (options?: { timeoutMs?: number }) => Promise<HostMemReport>;
  readonly #addTree: (tree: unknown, options: AddTreeOptions, transfer: Transferable[]) => Promise<void>;

  constructor(
    state: RemoteHostExecState,
    setEnabled: (on: boolean) => Promise<RemoteHostExecState>,
    memReport: (options?: { timeoutMs?: number }) => Promise<HostMemReport>,
    addTree: (tree: unknown, options: AddTreeOptions, transfer: Transferable[]) => Promise<void>,
  ) {
    this.#state = state;
    this.#setEnabled = setEnabled;
    this.#memReport = memReport;
    this.#addTree = addTree;
  }

  /**
   * The execution origin's controller's addTree: an ArrayBuffer moves there (transferred, no copy), a URL is fetched
   * there (several: in parallel, there).
   */
  async addTree(tree: HostTree | HostTree[] | DeferredHostTree, options: AddTreeOptions = {}): Promise<void> {
    // A deferred tree: its entries go there, its parts' bytes from here as it asks for them (a port of their own).
    if (typeof tree === "object" && tree !== null && !Array.isArray(tree) && typeof (tree as DeferredHostTree).load === "function") {
      const d = tree as DeferredHostTree;
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = ({ data }) => {
        const part = (data as { part?: unknown } | null)?.part;
        if (typeof part !== "number") return void port1.close();
        void (async () => d.load(part))().then(
          (bytes) => {
            const buf = bytes instanceof ArrayBuffer ? bytes : bytes.slice().buffer;
            port1.postMessage({ part, bytes: buf }, [buf]);
          },
          (e) => port1.postMessage({ part, error: String((e as Error)?.message ?? e) }),
        );
      };
      return this.#addTree({ deferred: { size: d.size, entries: d.entries, parts: d.parts } }, options, [port2]);
    }
    const parts = Array.isArray(tree) ? tree : [tree];
    if (typeof SharedArrayBuffer === "function" && parts.some((t) => t instanceof SharedArrayBuffer)) throw new WebPodError("UNSUPPORTED", `addTree in execution-origin mode: ${HINTS["hostExec.tree"]}`);
    return this.#addTree(tree, options, parts.filter((t): t is ArrayBuffer => t instanceof ArrayBuffer));
  }

  /** @internal The execution origin's controller's _memReport. */
  _memReport(options?: { timeoutMs?: number }): Promise<HostMemReport> {
    return this.#memReport(options);
  }

  get status(): HostExecStatus {
    return { ...this.#state.status, runners: [...this.#state.status.runners] };
  }

  get enabled(): boolean {
    return this.#state.enabled;
  }

  set enabled(on: boolean) {
    on = on === true && this.#state.status.node === "on";
    if (on === this.#state.enabled) return;
    // At once here (spawns after this follow it), then confirmed by the execution origin.
    this.#state = { ...this.#state, enabled: on };
    void this.#setEnabled(on).then((s) => (this.#state = s), () => {});
  }

  on<E extends HostExecEvent>(event: E, listener: (event: HostExecEvents[E]) => void): () => void {
    return this.#listeners.add(event, listener);
  }

  /** @internal The execution origin's controller changed its status (this tab took the workspace over). */
  _state(s: RemoteHostExecState): void {
    this.#state = s;
  }

  /** @internal An event of the execution origin's controller. */
  _event<E extends HostExecEvent>(event: E, e: HostExecEvents[E]): void {
    this.#listeners.emit(event, e);
  }

  spawn(): null {
    return null;
  }

  runnerOf(req: BackendSpawnRequest): HostRunner | undefined {
    const { route } = this.#state;
    // (before the host stage is done: not known yet)
    if (this.#state.status.node === "starting") return undefined;
    if (!this.#state.enabled || !route) return "guest";
    if (route.noGuest && hostShellRoute(req, route) && !("reason" in hostShellRoute(req, route)!)) return "host";
    return routeTopLevel(req, route)?.runner === "host" ? "host" : "guest";
  }

  async dispose(): Promise<void> {
    this.#listeners.clear();
  }
}

interface Frame {
  url: string;
  origin: string;
  iframe: HTMLIFrameElement;
  rpc: Rpc;
  lifetime: Lifetime;
  pods: Map<string, PodLink>;
  crossOriginIsolated: boolean;
  /** What the frame does beyond its protocol's version (its ready message's features). */
  features: Set<string>;
  stopPing: () => void;
}

/** A control channel a remote backend drives its pod over: an execution origin's frame, or a share's port. */
interface RemoteChannel {
  url: string;
  rpc: Rpc;
  lifetime: Lifetime;
  features: Set<string>;
  /** The pod of `key` is done with the channel. */
  release(key: string): void;
  /** A share's channel (Pod.attach): one pod, which this page does not own. */
  attached?: boolean;
}

interface PodLink {
  callbacks: Partial<Record<CallbackPath, (...a: never[]) => unknown>>;
  exited: (exit: EngineExit) => void;
  hostExecEvent?: <E extends HostExecEvent>(event: E, e: HostExecEvents[E]) => void;
  hostExecState?: (s: RemoteHostExecState) => void;
  agentRestart?: (e: AgentRestart) => void;
  guest?: (e: { state: "ready" | "failed"; error?: WireError } & Partial<GuestInfo>) => void;
  host?: (e: { state: "ready" | "failed"; error?: WireError }) => void;
  netListen?: (c: PodListenChange) => void;
  /** A share of the pod changed its state (pod.share() in an execution origin). */
  shareState?: (share: number, state: ShareState) => void;
  /** Events of the boot's host stage that came before the boot's reply (the handlers are set after it). */
  early?: { ev: string; [k: string]: unknown }[];
}

const frames = new Map<string, Promise<Frame>>();
let nextKey = 1;

/** Milliseconds of visible time without an answer after which the frame counts as gone (crashed, hung). */
const PING_EVERY = 2000;
const DEAD_AFTER = 20000;
const ATTACH_TIMEOUT = 30000;

function hostOf(origin: string): string {
  return new URL(origin).hostname.replace(/^\[|\]$/g, "").toLowerCase();
}

/**
 * Same site as the app (a subdomain, another port of the same host)? Such an origin gets the app's
 * SameSite cookies with its requests: refused. Without a public suffix list, two hosts that end in
 * the same two labels are taken for one site unless the second last is short (co.uk, com.au, ...),
 * which only warns.
 */
export function checkSite(appOrigin: string, execOrigin: string): "other" | "same" | "unsure" {
  const a = hostOf(appOrigin);
  const b = hostOf(execOrigin);
  if (a === b) return "same";
  const ip = (h: string) => /^[\d.]+$/.test(h) || h.includes(":");
  if (ip(a) || ip(b)) return "other";
  const la = a.split(".");
  const lb = b.split(".");
  if (la.length < 2 || lb.length < 2) return "other";
  const tail = (l: string[]) => l.slice(-2).join(".");
  if (tail(la) !== tail(lb)) return "other";
  const second = la[la.length - 2];
  if (second.length <= 3 && la[la.length - 1].length === 2) {
    // e.g. app.example.co.uk and exec.other.co.uk: one site only if the third last label matches too.
    if (la.length < 3 || lb.length < 3) return "unsure";
    return la.slice(-3).join(".") === lb.slice(-3).join(".") ? "unsure" : "other";
  }
  return "same";
}

/** Pod.allowSameSiteExecutionOrigin: an execution origin on the app's own site is accepted, with a warning. */
export const sameSiteExecution = { allowed: false };

/**
 * What openFrame does with an execution origin on `appOrigin`'s page: refuse it (`error`), warn (`warn`), or neither.
 * One on the app's site is refused unless `allowSameSite` (Pod.allowSameSiteExecutionOrigin), then warned of.
 */
export function execSiteCheck(appOrigin: string, execOrigin: string, allowSameSite: boolean): { error?: string; warn?: string } {
  const site = checkSite(appOrigin, execOrigin);
  if (site === "same" && !allowSameSite) return { error: `executionOrigin ${execOrigin} is the same site as this app (${appOrigin}): it would get the app's cookies with its requests; use a site of its own (or set Pod.allowSameSiteExecutionOrigin to accept that)` };
  if (site === "same") return { warn: `webpod: executionOrigin ${execOrigin} is the same site as this app (${appOrigin}): it gets the app's SameSite cookies with its requests, and can set cookies for the app's domain (Pod.allowSameSiteExecutionOrigin)` };
  if (site === "unsure") return { warn: `webpod: executionOrigin ${execOrigin} may be the same site as ${appOrigin}; use a site of its own` };
  return {};
}

/** WebKit's (Safari, and every browser on iOS and iPadOS), by its user agent. */
export function isWebKitAgent(ua: string): boolean {
  return /AppleWebKit\//.test(ua) && !/(Chrome|Chromium|Edg)\//.test(ua);
}

/**
 * The warning a boot of a pod that keeps its storage gives in WebKit when its execution origin is another site than
 * the app's (or may be): Safari's tracking prevention deletes such a frame's storage, every pod in it (docs/deploy.md,
 * "Storage in an execution origin"). None elsewhere, nor for an execution origin on the app's site.
 */
export function itpWarning(appOrigin: string, execOrigin: string, ua: string): string | undefined {
  if (!isWebKitAgent(ua) || checkSite(appOrigin, execOrigin) === "same") return undefined;
  return (
    `executionOrigin ${execOrigin} is another site than this app (${appOrigin}): Safari's tracking prevention deletes its storage, every pod in it, once the user has not visited that site itself for a while ` +
    `(pod.backend.storage.lost says when it did; docs/deploy.md, "Storage in an execution origin"). For pods that must keep their files in Safari and on iOS, use an execution origin on the app's site ` +
    `(Pod.allowSameSiteExecutionOrigin), or executionOrigin: false`
  );
}

/** The execution origins whose WebKit warning this page gave (once each). */
const itpWarned = new Set<string>();

function attachFrame(url: string): Promise<Frame> {
  const existing = frames.get(url);
  if (existing) return existing;
  const p = openFrame(url);
  frames.set(url, p);
  p.catch(() => frames.delete(url));
  return p;
}

async function openFrame(url: string): Promise<Frame> {
  const doc = globalThis.document;
  if (!doc) throw new WebPodError("UNSUPPORTED", "executionOrigin needs a page (an iframe of the execution origin)");
  const origin = new URL(url, location.href).origin;
  if (origin === "null") throw new WebPodError("EINVAL", `executionOrigin ${url}: not an http(s) URL`);
  const site = execSiteCheck(location.origin, origin, sameSiteExecution.allowed);
  if (site.error) throw new WebPodError("EINVAL", site.error);
  if (site.warn) console.warn(site.warn);
  const iframe = doc.createElement("iframe");
  iframe.title = "webpod execution origin";
  iframe.allow = "cross-origin-isolated";
  // Its request names this page's origin whatever the page's referrer policy: an execution origin namespaced by its
  // embedder (exec/namespace.ts) serves its frame only to the embedder whose key its host has.
  iframe.referrerPolicy = "origin";
  iframe.setAttribute("aria-hidden", "true");
  iframe.style.cssText = "position:absolute;width:0;height:0;border:0;visibility:hidden";
  iframe.src = new URL(url, location.href).href;
  const { port1, port2 } = new MessageChannel();
  let cleanup = () => {};
  const ready = new Promise<{ crossOriginIsolated: boolean; features: string[] }>((resolve, reject) => {
    const cancel = visibleTimeout(ATTACH_TIMEOUT, () => {
      cleanup();
      reject(new WebPodError("ENGINE_UNAVAILABLE", `execution origin ${url} did not answer (is it served, with CORP cross-origin and COEP, and does its CSP frame-ancestors list ${location.origin}?)`));
    });
    const onWindow = (event: MessageEvent) => {
      // Only that frame, from that origin; the attach message goes to that origin only.
      if (event.source !== iframe.contentWindow || event.origin !== origin || (event.data as { type?: string } | null)?.type !== "webpod-exec-loaded") return;
      removeEventListener("message", onWindow);
      iframe.contentWindow!.postMessage({ type: "webpod-exec-attach", version: EXEC_PROTOCOL }, origin, [port2]);
    };
    port1.onmessage = (e: MessageEvent<{ type?: string; message?: string; crossOriginIsolated?: boolean; features?: unknown }>) => {
      cleanup();
      if (e.data?.type === "ready") resolve({ crossOriginIsolated: e.data.crossOriginIsolated === true, features: Array.isArray(e.data.features) ? e.data.features.map(String) : [] });
      else reject(new WebPodError("UNSUPPORTED", `execution origin ${url} refused this app: ${e.data?.message ?? "no reason"}`));
    };
    cleanup = () => {
      cancel();
      removeEventListener("message", onWindow);
    };
    addEventListener("message", onWindow);
  });
  doc.body.appendChild(iframe);
  let info: { crossOriginIsolated: boolean; features: string[] };
  try {
    info = await ready;
  } catch (e) {
    iframe.remove();
    port1.close();
    throw e;
  }
  const lifetime: Lifetime = new Set();
  const pods = new Map<string, PodLink>();
  const frame: Frame = {
    url,
    origin,
    iframe,
    lifetime,
    pods,
    crossOriginIsolated: info.crossOriginIsolated,
    features: new Set(info.features),
    stopPing: () => {},
    rpc: new Rpc(
      port1,
      {
        // The only thing the frame may ask of this page: a relay token from the app's getToken.
        async getToken([key]) {
          const get = pods.get(String(key))?.callbacks["network.relay.getToken"] as (() => string | Promise<string>) | undefined;
          if (!get) throw new WebPodError("EINVAL", "no getToken configured");
          return String(await get());
        },
      },
      (event) => {
        const link = pods.get(String(event.key));
        if (!link) return;
        if (event.ev === "log") {
          const cb = link.callbacks[`${event.source === "engine" ? "engine" : `engine.${String(event.source)}.options`}.onLog` as CallbackPath] as ((level: string, text: string) => void) | undefined;
          cb?.(String(event.level), String(event.text));
        } else if (event.ev === "console") (link.callbacks["engine.onConsole"] as ((b: Uint8Array) => void) | undefined)?.(event.bytes as Uint8Array);
        else if (event.ev === "exited") link.exited(event.exit as EngineExit);
        else if (event.ev === "fallback" || event.ev === "needsguest") link.hostExecEvent?.(event.ev, event.event as HostExecEvents[typeof event.ev]);
        else if (event.ev === "hostExecState" || event.ev === "host") {
          // (before the boot's reply: kept for its handlers)
          if (event.ev === "hostExecState" && link.hostExecState) link.hostExecState(event.state as RemoteHostExecState);
          else if (event.ev === "host" && link.host) link.host(event as unknown as Parameters<NonNullable<PodLink["host"]>>[0]);
          else (link.early ??= []).push(event as { ev: string });
        }
        else if (event.ev === "agentRestart") link.agentRestart?.(event.event as AgentRestart);
        else if (event.ev === "guest") link.guest?.(event as unknown as Parameters<NonNullable<PodLink["guest"]>>[0]);
        else if (event.ev === "netListen") link.netListen?.(event.change as PodListenChange);
        else if (event.ev === "shareState") link.shareState?.(Number(event.share), event.state as ShareState);
        else if (event.ev === "hostExecLog") (link.callbacks["hostExec.onLog"] as ((level: string, text: string) => void) | undefined)?.(String(event.level), String(event.text));
      },
    ),
  };
  frame.stopPing = watchFrame(frame);
  return frame;
}

/** Pings the frame; one that stops answering (crashed, hung, removed) fails its pods. */
function watchFrame(frame: Frame): () => void {
  let lastPong = performance.now();
  let lastTick = performance.now();
  let hiddenAt = 0;
  const timer = setInterval(() => {
    // A tick this late found the page's main thread busy (a long task): the frame's pong, which waits for this thread
    // too, may be queued behind it. That time does not count, as hidden time does not.
    const late = performance.now() - lastTick - PING_EVERY;
    lastTick = performance.now();
    const hidden = globalThis.document?.visibilityState === "hidden";
    if (hidden) {
      hiddenAt ||= performance.now();
      return;
    }
    if (hiddenAt) {
      // Hidden time does not count: the frame may have been throttled or frozen with the page.
      lastPong += performance.now() - hiddenAt;
      hiddenAt = 0;
    } else if (late > PING_EVERY / 2) lastPong += late;
    if (performance.now() - lastPong > DEAD_AFTER) return void killFrame(frame, new WebPodError("ENGINE_UNAVAILABLE", `execution origin ${frame.url} stopped answering (crashed or hung)`));
    frame.rpc.call("ping").then(() => (lastPong = performance.now()), () => {});
  }, PING_EVERY);
  return () => clearInterval(timer);
}

function killFrame(frame: Frame, error: Error): void {
  frame.stopPing();
  frames.delete(frame.url);
  frame.rpc.close(error);
  for (const fail of [...frame.lifetime]) fail(error);
  for (const link of frame.pods.values()) link.exited({ reason: "error", message: error.message });
  frame.pods.clear();
  frame.iframe.remove();
}

/** Boots a pod in the execution origin `options.executionOrigin`. */
export async function bootRemote(options: BootOptions & { executionOrigin: string }): Promise<RemoteBackend> {
  const url = options.executionOrigin;
  const execOrigin = new URL(url, location.href).origin;
  const { spec, callbacks } = splitBootOptions(options, execOrigin);
  if (!options.ephemeral && !itpWarned.has(execOrigin)) {
    const warn = itpWarning(location.origin, execOrigin, globalThis.navigator?.userAgent ?? "");
    if (warn) {
      itpWarned.add(execOrigin);
      const onLog = options.engine?.onLog;
      try {
        if (onLog) onLog("warn", warn);
        else console.warn(`webpod: ${warn}`);
      } catch {
        // (the app's onLog threw: the boot goes on)
      }
    }
  }
  const frame = await attachFrame(url);
  // Every pod of an execution origin needs SharedArrayBuffer there (its engine or its host processes).
  if (!frame.crossOriginIsolated) throw notIsolated(url);
  if (options.guest === "on-demand" && !frame.features.has(ATTACH_GUEST)) {
    throw new WebPodError("UNSUPPORTED", `guest "on-demand": the execution origin ${url} is of an SDK before 0.6, which cannot attach a guest later`);
  }
  if (imageToResolve(options) && !frame.features.has(BUILTIN_IMAGE)) {
    throw new WebPodError("UNSUPPORTED", `image ${options.image}: the execution origin ${url} is of an SDK before 0.8.2, which does not resolve built-in images: give engine.manifestUrl and engine.fs with the image's URLs (the Vite plugin's bootPod does)`);
  }
  if (options.waitFor === "workspace" && !frame.features.has(WORKSPACE_FIRST)) {
    throw new WebPodError("UNSUPPORTED", `waitFor "workspace": the execution origin ${url} is of an SDK before 0.5, which boots to "host" at the earliest`);
  }
  const key = `p${nextKey++}`;
  let exited!: (exit: EngineExit) => void;
  const exitedP = new Promise<EngineExit>((resolve) => (exited = resolve));
  frame.pods.set(key, { callbacks, exited });
  let reply: BootReply;
  try {
    reply = await frame.rpc.call<BootReply>("boot", [key, spec, Object.keys(callbacks)]);
  } catch (e) {
    release(frame, key);
    throw e;
  }
  const restartListeners = new Set<(e: AgentRestart) => void>();
  const listenWatchers = new Set<(c: PodListenChange) => void>();
  const link = frame.pods.get(key)!;
  link.netListen = (c) => listenWatchers.forEach((l) => l(c));
  const channel: RemoteChannel = { url: frame.url, rpc: frame.rpc, lifetime: frame.lifetime, features: frame.features, release: (k) => release(frame, k) };
  const backend = remoteBackend(channel, key, reply, exitedP, restartListeners, listenWatchers, link);
  link.hostExecEvent = (event, e) => (backend.hostExec as RemoteHostExec)._event(event, e);
  link.hostExecState = (s) => (backend.hostExec as RemoteHostExec)._state(s);
  link.agentRestart = (e) => restartListeners.forEach((l) => l(e));
  for (const e of link.early?.splice(0) ?? []) {
    if (e.ev === "hostExecState") link.hostExecState(e.state as RemoteHostExecState);
    else link.host?.(e as unknown as Parameters<NonNullable<PodLink["host"]>>[0]);
  }
  return backend;
}

/**
 * Calls `op` of the execution origin `url`'s frame outside any pod (Pod.listStorage, Pod.deleteStorage): a frame
 * opened for it goes once no pod uses it. A frame from before the op: UNSUPPORTED.
 */
async function frameCall<T>(url: string, op: string, args: unknown[], transfer: Transferable[] = []): Promise<T> {
  const frame = await attachFrame(url);
  const key = `s${nextKey++}`;
  frame.pods.set(key, { callbacks: {}, exited: () => {} });
  try {
    return await frame.rpc.call<T>(op, args, transfer);
  } catch (e) {
    if (e instanceof WebPodError && e.code === "PROTOCOL" && e.message.includes(`unknown op ${op}`)) {
      throw new WebPodError("UNSUPPORTED", `the execution origin ${url} is older than this SDK: it has no ${op} (update its deployment)`);
    }
    throw e;
  } finally {
    release(frame, key);
  }
}

/** Pod.listStorage of the pods that ran in execution origin `url`. */
export function listRemoteStorage(url: string, options: { sizes?: boolean }): Promise<PodStorageInfo[]> {
  return frameCall(url, "storage.list", [{ sizes: options.sizes === true }]);
}

/** Pod.listSharedStorage of execution origin `url`. */
export function listRemoteSharedStorage(url: string, options: { sizes?: boolean }): Promise<SharedStorageInfo> {
  return frameCall(url, "storage.listShared", [{ sizes: options.sizes === true }]);
}

/** Pod.deleteSharedStorage of execution origin `url`: the frame deletes them (its storage partition). */
export function deleteRemoteSharedStorage(url: string, options: { tools: true | string[] }): Promise<{ removed: string[]; inUse: string[] }> {
  return frameCall(url, "storage.deleteShared", [{ tools: options.tools }]);
}

/** Pod.deleteStorage of a pod that ran in execution origin `url`: the frame deletes it (its storage partition). */
export async function deleteRemoteStorage(url: string, podId: string, options: { wait?: boolean; signal?: AbortSignal; caKey?: string | null }): Promise<{ removed: string[] }> {
  const { signal } = options;
  if (signal?.aborted) throw new WebPodError("ABORTED", `deleteStorage ${podId}: aborted`);
  const transfer: Transferable[] = [];
  let onAbort: (() => void) | undefined;
  if (signal) {
    const { port1, port2 } = new MessageChannel();
    onAbort = () => port1.postMessage("abort");
    signal.addEventListener("abort", onAbort, { once: true });
    transfer.push(port2);
  }
  try {
    return await frameCall(url, "storage.delete", [podId, { wait: options.wait === true, ...(options.caKey === undefined ? {} : { caKey: options.caKey }) }], transfer);
  } finally {
    if (onAbort) signal!.removeEventListener("abort", onAbort);
  }
}

function release(frame: Frame, key: string): void {
  frame.pods.delete(key);
  if (frame.pods.size > 0 || frames.get(frame.url) === undefined) return;
  frame.stopPing();
  frames.delete(frame.url);
  frame.rpc.close(new WebPodError("DISPOSED", "pod has been disposed"));
  frame.iframe.remove();
}

/** The frame's answer to boot (a share's ready message, with what its allow gives). */
type BootReply = GuestInfo & {
  allow?: import("./share.js").ShareAllow;
  config: PodConfig;
  storage: FsEphemeral | null;
  has: { console: boolean; net: boolean; snapshots: boolean; snapshotMemory: boolean };
  hostExec: RemoteHostExecState;
  /** "starting": booted with waitFor "workspace", its end comes with the host event. Absent: done. */
  hostState?: "starting" | "ready";
  /** Absent from a frame that boots to the guest only (the same version answers it). */
  guestState?: "booting" | "ready" | "failed" | "none";
};

function remoteBackend(
  frame: RemoteChannel,
  key: string,
  reply: BootReply,
  exited: Promise<EngineExit>,
  restartListeners: Set<(e: AgentRestart) => void>,
  listenWatchers: Set<(c: PodListenChange) => void>,
  link: PodLink,
): RemoteBackend {
  // What the guest brings: in the reply, or with the guest event (waitFor "host").
  const info: GuestInfo = { agent: reply.agent, bootedFrom: reply.bootedFrom, timeline: reply.timeline, host: reply.host };
  let guestState = reply.guestState ?? "ready";
  // An on-demand pod's (its config's guest): no guest until its attach, which the frame's guest event then settles.
  const onDemand = reply.config.guest === "on-demand";
  const stateListeners = new Set<(s: "booting" | "ready" | "failed" | "none") => void>();
  const setState = (s: "booting" | "ready" | "failed" | "none") => {
    guestState = s;
    for (const l of [...stateListeners]) l(s);
  };
  let settleGuest!: (e?: Error) => void;
  const nextGuest = () => {
    const p = new Promise<void>((resolve, reject) => (settleGuest = (e) => (e ? reject(e) : resolve())));
    p.catch(() => {});
    return p;
  };
  let guest = nextGuest();
  if (guestState === "ready") settleGuest();
  else if (guestState === "none" && !onDemand) settleGuest(new WebPodError("UNSUPPORTED", "this pod has no guest"));
  else if (guestState === "failed") settleGuest(new WebPodError("ENGINE_UNAVAILABLE", "the guest did not come up"));
  link.guest = (e) => {
    if (guestState !== "booting") return;
    if (e.timeline) info.timeline = e.timeline;
    if (e.state === "ready") {
      Object.assign(info, { agent: e.agent ?? null, bootedFrom: e.bootedFrom ?? null, host: e.host ?? null });
      setState("ready");
      settleGuest();
    } else {
      setState("failed");
      settleGuest(e.error ? fromWireError(e.error) : new WebPodError("ENGINE_UNAVAILABLE", "the guest did not come up"));
    }
  };
  let attaching: Promise<void> | null = null;
  const attachGuest = (): Promise<void> => {
    if (guestState === "ready") return Promise.resolve();
    if (attaching) return attaching;
    if (guestState === "failed") guest = nextGuest();
    setState("booting");
    const g = guest;
    attaching = frame.rpc
      .call("attachGuest", [key])
      .then(() => g, (e) => {
        // (the frame's guest event came first, unless the call itself failed)
        if (guestState === "booting") {
          setState("failed");
          settleGuest(e as Error);
        }
        return g;
      })
      .finally(() => (attaching = null));
    attaching.catch(() => {});
    return attaching;
  };
  // The host stage (waitFor "workspace"): done in the reply, or with the host event.
  let settleHost!: (e?: Error) => void;
  const hostStage = new Promise<void>((resolve, reject) => (settleHost = (e) => (e ? reject(e) : resolve())));
  hostStage.catch(() => {});
  if (reply.hostState !== "starting") settleHost();
  link.host = (e) => settleHost(e.state === "ready" ? undefined : e.error ? fromWireError(e.error) : new WebPodError("ENGINE_UNAVAILABLE", "the host stage did not complete"));
  const { rpc, lifetime } = frame;
  const call = <T>(op: string, args: unknown[] = [], transfer: Transferable[] = []) => rpc.call<T>(op, [key, ...args], transfer);
  // The pod's listening ports, host and guest: the frame's Pod watches them while someone here does (net.watch), and
  // its events (the open ones first) come as netListen.
  const listens: PodListens = {
    watch(listener) {
      listenWatchers.add(listener);
      if (listenWatchers.size === 1) call("net.watch", [true]).catch(() => {});
      return () => {
        if (listenWatchers.delete(listener) && listenWatchers.size === 0) call("net.watch", [false]).catch(() => {});
      };
    },
    snapshot: () => call<PodListen[]>("net.listening"),
  };
  const channel = () => new MessageChannel();
  let console_: { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> } | undefined;
  const readFile = (async (path: string, encoding?: "utf8") => call("fs.readFile", [path, encoding])) as PodFs["readFile"];
  const fs: PodFs = {
    readFile,
    createReadStream(path) {
      const ch = channel();
      const stream = readableFromPort(ch.port1, lifetime);
      call("fs.createReadStream", [path], [ch.port2]).catch((e) => void stream.cancel(e).catch(() => {}));
      return stream;
    },
    async writeFile(path, data, options) {
      if (data instanceof ReadableStream) {
        const ch = channel();
        const done = call<void>("fs.writeFile", [path, null, options], [ch.port2]);
        await Promise.all([data.pipeTo(writableToPort(ch.port1, lifetime)), done]);
        return;
      }
      await call("fs.writeFile", [path, data, options]);
    },
    readdir: (path) => call<DirEntry[]>("fs.readdir", [path]),
    mkdir: (path, options) => call<void>("fs.mkdir", [path, options]),
    rm: (path, options) => call<void>("fs.rm", [path, options]),
    stat: (path) => call<Stat>("fs.stat", [path]),
    lstat: (path) => call<Stat>("fs.lstat", [path]),
    rename: (from, to) => call<void>("fs.rename", [from, to]),
    chmod: (path, mode) => call<void>("fs.chmod", [path, mode]),
    symlink: (target, path) => call<void>("fs.symlink", [target, path]),
    readlink: (path) => call<string>("fs.readlink", [path]),
    async watch(path, listener, options): Promise<FsWatcher> {
      const ch = channel();
      ch.port1.onmessage = (e: MessageEvent<FsEvent[]>) => listener(e.data);
      const id = await call<number>("fs.watch", [path, options], [ch.port2]);
      return {
        close: async () => {
          ch.port1.close();
          await rpc.call("fs.unwatch", [id]);
        },
      };
    },
    sync: () => call<void>("fs.sync"),
  };
  const net: NetPortSink | null = reply.has.net
    ? {
        openPort(port) {
          call("net.open", [], [port]).catch(() => port.close());
        },
      }
    : null;
  const snapshots: PodSnapshots | null = reply.has.snapshots
    ? {
        take: (name, meta) => call("snapshots.take", [name, meta]),
        list: () => call("snapshots.list"),
        delete: (name) => call("snapshots.delete", [name]),
        export: (name) => call("snapshots.export", [name]),
        import: (file, name) => call("snapshots.import", [file, name]),
      }
    : null;
  const hostExec = new RemoteHostExec(
    reply.hostExec,
    (on) => call<RemoteHostExecState>("hostExec.enabled", [on]),
    (options) => call<HostMemReport>("hostExec.memReport", [options ?? {}]),
    (tree, options, transfer) => call<void>("hostExec.addTree", [tree, options], transfer),
  );
  return {
    executionOrigin: frame.url,
    ...(frame.attached ? { attached: true as const, allow: reply.allow ?? {} } : {}),
    ...(!frame.attached && frame.features.has(SHARE) ? { share: (options: ShareOptions) => shareRemote(frame, key, link, options) } : {}),
    hostExec,
    onAgentRestart(listener) {
      restartListeners.add(listener);
      return () => void restartListeners.delete(listener);
    },
    listens,
    config: reply.config,
    get agent() {
      return info.agent;
    },
    get bootedFrom() {
      return info.bootedFrom;
    },
    storage: reply.storage,
    get timeline() {
      return info.timeline;
    },
    async refreshTimeline() {
      info.timeline = await call<BootEvent[]>("timeline");
      return info.timeline;
    },
    get host() {
      return info.host;
    },
    get guestState() {
      return guestState;
    },
    get guest() {
      return guest;
    },
    onGuestState(listener) {
      stateListeners.add(listener);
      return () => stateListeners.delete(listener);
    },
    ...(onDemand ? { attachGuest } : {}),
    hostStage,
    exited,
    fs,
    net,
    snapshots,
    get console() {
      if (!reply.has.console) return undefined as never;
      if (!console_) {
        const out = channel();
        const inp = channel();
        console_ = { readable: readableFromPort(out.port1, lifetime), writable: writableToPort(inp.port1, lifetime) };
        call("console.open", [], [out.port2, inp.port2]).catch(() => {});
      }
      return console_;
    },
    snapshotMemory(name, meta) {
      return call("snapshotMemory", [name, meta]);
    },
    caCertificate: () => call<string | null>("net.caCertificate"),
    spawnsIpc: frame.features.has(SPAWN_IPC),
    spawn(request: BackendSpawnRequest): BackendProcess {
      if (request.ipc && !frame.features.has(SPAWN_IPC)) return refusedProcess(`${request.command}: an IPC channel (ipc: true) needs an execution origin of webpod 0.7.0 or later`);
      const stdin = channel();
      const stdout = channel();
      const stderr = channel();
      // (its IPC channel's port, the app's end's peer, goes over too: the frame relays nothing of it)
      const { ipc, ...rest } = request;
      const id = call<number>("spawn", [rest], [stdin.port2, stdout.port2, stderr.port2, ...(ipc ? [ipc] : [])]);
      // Its streams end with the channel (forward), and when the spawn is refused there (a share's allow: EACCES).
      const own: Lifetime = new Set();
      const forward = (e: Error) => [...own].forEach((f) => f(e));
      lifetime.add(forward);
      id.catch((e: Error) => forward(e));
      // (forward goes once the process exited and its streams are over)
      let over = false;
      const settled = () => over && own.size === 0 && lifetime.delete(forward);
      const remove = own.delete.bind(own);
      own.delete = (f) => {
        const r = remove(f);
        settled();
        return r;
      };
      // Both asked for at once: the frame forgets the process once it answered both.
      const exit = id.then((i) => rpc.call<{ code: number | null; signal: never }>("proc.exit", [i]));
      const pid = id.then((i) => rpc.call<number>("proc.pid", [i]));
      exit.catch(() => {});
      pid.catch(() => {});
      void exit.then(() => ((over = true), settled()), () => ((over = true), settled()));
      return {
        pid,
        stdin: writableToPort(stdin.port1, own),
        stdout: readableFromPort(stdout.port1, own),
        stderr: readableFromPort(stderr.port1, own),
        exit,
        kill: async (signal) => void (await rpc.call("proc.kill", [await id, signal])),
        resize: async (size) => void (await rpc.call("proc.resize", [await id, size])),
      };
    },
    async dispose(options) {
      // An attached pod is the sharing page's: this page only detaches.
      if (frame.attached && options?.deleteStorage === true) throw new WebPodError("EINVAL", "deleteStorage: an attached pod is the sharing page's (pod.dispose() detaches)");
      try {
        if (frame.attached) await (rpc.closed ? undefined : call("detach").catch(() => {}));
        else if (!rpc.closed) await call("dispose", [{ deleteStorage: options?.deleteStorage === true }]);
      } finally {
        frame.release(key);
      }
    },
  };
}

let nextShareId = 1;

/** pod.share() of a pod in an execution origin: its frame serves the share's channel, whose other end is the share's port. */
function shareRemote(frame: RemoteChannel, key: string, link: PodLink, options: ShareOptions): PodShare {
  const checked = shareOptions(options);
  const id = nextShareId++;
  const { port1, port2 } = new MessageChannel();
  const share = podShare(port2, () => void frame.rpc.call("share.revoke", [key, id]).catch(() => {}));
  const shares = ((link as PodLink & { shares?: Map<number, ReturnType<typeof podShare>> }).shares ??= new Map());
  shares.set(id, share);
  frame.rpc.call("share", [key, id, checked], [port1]).catch(() => {
    shares.delete(id);
    share.set("detached");
    port2.close();
  });
  link.shareState = (sid, state) => {
    const s = shares.get(sid);
    if (!s) return;
    s.set(state);
    if (state === "detached") shares.delete(sid);
  };
  return share;
}

/** Milliseconds Pod.attach waits for the sharing page's answer by default. */
const SHARE_ATTACH_TIMEOUT = 10000;

/**
 * Pod.attach: the pod another page shares on `port` (pod.share()), driven over it as an execution origin's pod is.
 * Rejects when nothing answers within `timeoutMs`, or the share refuses (revoked, attached already, another SDK).
 */
export async function attachRemote(port: MessagePort, options: { timeoutMs?: number } = {}): Promise<RemoteBackend> {
  if (!(port instanceof MessagePort)) throw new WebPodError("EINVAL", "Pod.attach: a MessagePort (pod.share()'s port)");
  const timeoutMs = options.timeoutMs ?? SHARE_ATTACH_TIMEOUT;
  const ready = await new Promise<BootReply & { features?: unknown }>((resolve, reject) => {
    const timer = setTimeout(() => {
      port.onmessage = null;
      port.close();
      reject(new WebPodError("ENGINE_UNAVAILABLE", `Pod.attach: no pod answered on this port within ${timeoutMs} ms (is it a pod.share() port, and is the sharing page still there?)`));
    }, timeoutMs);
    port.onmessage = (e: MessageEvent<{ type?: string; message?: string } | null>) => {
      const d = e.data;
      if (d?.type !== "ready" && d?.type !== "refused") return;
      clearTimeout(timer);
      port.onmessage = null;
      if (d.type === "ready") return resolve(d as unknown as BootReply & { features?: unknown });
      port.close();
      reject(new WebPodError("UNSUPPORTED", `Pod.attach: the share refused: ${d.message ?? "no reason"}`));
    };
    port.postMessage({ type: "webpod-share-attach", version: SHARE_PROTOCOL });
  });
  const lifetime: Lifetime = new Set();
  let exited!: (exit: EngineExit) => void;
  const exitedP = new Promise<EngineExit>((resolve) => (exited = resolve));
  const link: PodLink = { callbacks: {}, exited };
  const restartListeners = new Set<(e: AgentRestart) => void>();
  const listenWatchers = new Set<(c: PodListenChange) => void>();
  let peerHidden = false;
  let stop = () => {};
  const end = (error: Error) => {
    stop();
    rpc.close(error);
    for (const fail of [...lifetime]) fail(error);
    link.exited({ reason: "error", message: error.message });
  };
  const rpc: Rpc = new Rpc(port, { ping: () => "pong" }, (event) => {
    if (event.ev === "visibility") peerHidden = event.hidden === true;
    else if (event.ev === "revoked") end(new WebPodError("DISPOSED", `the sharing page ended the share: ${String(event.reason ?? "revoked")}`));
    else if (event.ev === "exited") link.exited(event.exit as EngineExit);
    else if (event.ev === "fallback" || event.ev === "needsguest") link.hostExecEvent?.(event.ev, event.event as HostExecEvents[typeof event.ev]);
    else if (event.ev === "hostExecState") link.hostExecState?.(event.state as RemoteHostExecState);
    else if (event.ev === "host") link.host?.(event as unknown as Parameters<NonNullable<PodLink["host"]>>[0]);
    else if (event.ev === "agentRestart") link.agentRestart?.(event.event as AgentRestart);
    else if (event.ev === "guest") link.guest?.(event as unknown as Parameters<NonNullable<PodLink["guest"]>>[0]);
    else if (event.ev === "netListen") link.netListen?.(event.change as PodListenChange);
  });
  const unwatch = watchPeer(rpc, () => end(new WebPodError("ENGINE_UNAVAILABLE", "the sharing page stopped answering (closed, crashed or hung)")), () => peerHidden);
  // (Chromium: the sharing page's document is gone)
  const onClose = () => end(new WebPodError("ENGINE_UNAVAILABLE", "the sharing page's port closed"));
  port.addEventListener("close", onClose);
  // This page going into the back/forward cache: it detaches (a frozen page answers no ping); its pod is disposed
  // once it is back (Pod's own hold), and says so with "released".
  const unhold = holdUntilPageCached({
    release: () => {
      rpc.emit("visibility", { hidden: true });
      void rpc.call("detach").catch(() => {});
      end(new WebPodError("DISPOSED", "this page went into the back/forward cache"));
    },
  });
  // This page unloading (closed, navigated, its iframe removed): it detaches. Its document says it is hidden first
  // (visibilitychange), which would hold the sharing page's wait for its pings.
  const onPageHide = (e: Event) => {
    if ((e as PageTransitionEvent).persisted) return;
    void rpc.call("detach").catch(() => {});
  };
  globalThis.addEventListener?.("pagehide", onPageHide);
  stop = () => {
    unwatch();
    unhold();
    port.removeEventListener("close", onClose);
    globalThis.removeEventListener?.("pagehide", onPageHide);
  };
  const channel: RemoteChannel = {
    url: "",
    rpc,
    lifetime,
    features: new Set(Array.isArray(ready.features) ? ready.features.map(String) : []),
    attached: true,
    release: () => {
      stop();
      const error = new WebPodError("DISPOSED", "pod has been disposed");
      rpc.close(error);
      for (const fail of [...lifetime]) fail(error);
    },
  };
  link.netListen = (c) => listenWatchers.forEach((l) => l(c));
  const backend = remoteBackend(channel, SHARE_KEY, ready, exitedP, restartListeners, listenWatchers, link);
  link.hostExecEvent = (event, e) => (backend.hostExec as RemoteHostExec)._event(event, e);
  link.hostExecState = (st) => (backend.hostExec as RemoteHostExec)._state(st);
  link.agentRestart = (e) => restartListeners.forEach((l) => l(e));
  return backend;
}
