// The execution origin's page (dist/exec-frame.html loads this): pods run here, in a cross-origin,
// cross-origin isolated iframe on a site of its own, apart from the app that embeds it. The app
// reaches them over one MessagePort (the control channel, exec/client.ts); nothing else of this
// origin is reachable from the app, nor the app's storage, cookies or DOM from here.
//
// Handshake (like preview-relay.ts): this page posts "webpod-exec-loaded" to its parent (nothing
// secret); the parent posts "webpod-exec-attach" with the control port. Only a parent whose origin
// is listed in webpod-exec.json next to this page ({ "hosts": ["https://app.example"] }, or "*" for
// a shared execution origin: browsers partition its storage by the embedding site) is answered;
// the page also sends Content-Security-Policy: frame-ancestors with the same origins. On a host namespaced by its
// embedder (<key>.<domain>, exec/namespace.ts), only the parent whose key that is: this frame's storage is that
// embedder's, under any top-level site.
//
// On the port the app may only call the ops below; this side only answers them, emits events
// (logs, console bytes, engine exit) and asks for relay tokens (the app's getToken).
import { Pod } from "../pod.js";
import { WebPodError } from "../errors.js";
import { deleteLocalSharedStorage, deleteLocalStorage, listLocalSharedStorage, listLocalStorage } from "../storage.js";
import { registryOff } from "../storage-registry.js";
import { keepPageOnRestore } from "../bfcache.js";
import type { BootOptions } from "../types.js";
import type { EngineBackend } from "../host/backend.js";
import type { NetworkOptions, NetworkRoute } from "../net/options.js";
import { type CallbackPath, engineFromSpecs, frameHostExec } from "./options.js";
import { resolveBuiltinImage } from "../images.js";
import { Rpc, toWireError } from "./wire.js";
import { guestInfo, hostExecState, podInfo, podOps } from "./pod-ops.js";
import { type PodShareServer, type ShareOptions, servePodShare } from "./share.js";
import { EXEC_PROTOCOL, FEATURES } from "./protocol.js";
import { executionKey, namespaceKeyOf } from "./namespace.js";
import type { HostExecController } from "../host-exec/controller.js";

const here = new URL(location.href);
// Where its pods' storage is, the app's page notes (pod.backend.storage.lost): this origin's is what the browser clears.
registryOff();
// Its pods let go of their storage as the page goes into the back/forward cache (bfcache.ts), here too; whether the
// page reloads once it is back is the app's page's (its pods' "released").
keepPageOnRestore();
const hosts: Promise<string[]> = fetch(new URL("./webpod-exec.json", here), { cache: "no-store" })
  .then((r) => (r.ok ? r.json() : {}))
  .then((j: { hosts?: unknown }) => (Array.isArray(j.hosts) ? j.hosts.filter((h): h is string => typeof h === "string") : []))
  .catch(() => []);

let attached = false;
/** The embedder this frame's host is namespaced for (its key), or null: any embedder that hosts lists. */
const namespace = namespaceKeyOf(here.hostname);

/** Why `origin` may not attach (a namespace of another embedder's), or null. */
async function namespaceRefusal(origin: string): Promise<string | null> {
  if (namespace === null) return null;
  const key = await executionKey(origin).catch(() => null);
  return key === namespace ? null : `${origin} is not the embedder of ${here.origin} (its execution origin is ${here.protocol}//${key ?? "?"}.${here.host.slice(namespace.length + 1)})`;
}

window.addEventListener("message", (event) => {
  const d = event.data as { type?: string; version?: number } | null;
  if (event.source !== parent || d?.type !== "webpod-exec-attach" || !event.ports[0]) return;
  const port = event.ports[0];
  void Promise.all([hosts, namespaceRefusal(event.origin)]).then(([allowed, refusal]) => {
    if (refusal) {
      port.postMessage({ type: "refused", message: refusal });
      return port.close();
    }
    if (!allowed.includes(event.origin) && !allowed.includes("*")) {
      port.postMessage({ type: "refused", message: `${event.origin} is not in ${new URL("./webpod-exec.json", here).href}` });
      return port.close();
    }
    if (attached) {
      port.postMessage({ type: "refused", message: "this execution frame is attached already" });
      return port.close();
    }
    if (d.version !== EXEC_PROTOCOL) {
      port.postMessage({ type: "refused", message: `protocol ${d.version} (this execution origin speaks ${EXEC_PROTOCOL}): serve the SDK version the app uses` });
      return port.close();
    }
    attached = true;
    serve(port, event.origin);
    // features: what this frame does beyond the protocol's version (an app checks before it asks for it).
    port.postMessage({ type: "ready", crossOriginIsolated: globalThis.crossOriginIsolated === true, protocol: EXEC_PROTOCOL, features: FEATURES });
  });
});

function serve(port: MessagePort, appOrigin: string): void {
  const pods = new Map<string, Pod>();
  const nets = new Map<string, { caCertificate?(): Promise<string> }>();
  let rpc!: Rpc;
  const pod = (key: unknown): Pod => {
    const p = pods.get(String(key));
    if (!p) throw new WebPodError("DISPOSED", `no pod ${String(key)} in this execution frame`);
    return p;
  };
  const ops = podOps({ pod, emit: (ev, fields) => rpc.emit(ev, fields), caCertificate: (key) => nets.get(String(key))?.caCertificate?.() ?? null });
  /** The shares of each pod (pod.share()): revoked as it is disposed. */
  const shares = new Map<string, Map<number, PodShareServer>>();

  rpc = new Rpc(port, {
    ...ops.handlers,
    ping: () => "pong",
    // Pod.listStorage and Pod.deleteStorage with this execution origin: the pods' storage is this frame's (its
    // partition). A wait for the pod's locks ends when the app aborts it (a message on the port).
    "storage.list": ([options]) => listLocalStorage({ sizes: (options as { sizes?: unknown } | undefined)?.sizes === true }),
    async "storage.delete"([podId, options], ports) {
      const o = (options ?? {}) as { wait?: unknown; caKey?: unknown };
      const abort = new AbortController();
      const cancel = ports[0];
      if (cancel) cancel.onmessage = () => abort.abort();
      try {
        return await deleteLocalStorage(String(podId), { wait: o.wait === true, ...(cancel ? { signal: abort.signal } : {}), ...(o.caKey === undefined ? {} : { caKey: o.caKey as string | null }) });
      } finally {
        cancel?.close();
      }
    },
    // Pod.listSharedStorage and Pod.deleteSharedStorage with this execution origin: what its pods share in its storage.
    "storage.listShared": ([options]) => listLocalSharedStorage({ sizes: (options as { sizes?: unknown } | undefined)?.sizes === true }),
    "storage.deleteShared": ([options]) => deleteLocalSharedStorage({ tools: (options as { tools: true | string[] } | undefined)?.tools as true | string[] }),
    async boot([key, spec, callbacks]) {
      const k = String(key);
      if (pods.has(k)) throw new WebPodError("EINVAL", `pod ${k} exists`);
      const has = new Set(callbacks as CallbackPath[]);
      // A built-in image (BootOptions.image) with no FS Worker of the app's: this origin's copy of it.
      const options = bootOptions(k, await resolveBuiltinImage(spec as BootOptions, location.href), has, spec as BootOptions);
      const p = await Pod.boot(options);
      pods.set(k, p);
      const hx = p.hostExec as HostExecController;
      hx.on("fallback", (event) => rpc.emit("fallback", { key: k, event }));
      hx.on("needsguest", (event) => rpc.emit("needsguest", { key: k, event }));
      // Its status changes once this tab takes over the workspace another tab held.
      hx._onStatus(() => rpc.emit("hostExecState", { key: k, state: hostExecState(p) }));
      p.on("agent-restart", (event) => rpc.emit("agentRestart", { key: k, event }));
      const net = (options.engine as { net?: { caCertificate?(): Promise<string> } } | undefined)?.net;
      if (net) nets.set(k, net);
      const b = p.backend as Partial<EngineBackend>;
      void b.exited?.then((exit) => rpc.emit("exited", { key: k, exit }));
      // Booted with waitFor "workspace": the host stage's end comes with the host event (its controller's state first).
      const hostStarting = (spec as BootOptions).waitFor === "workspace";
      if (hostStarting)
        p.ready.host.then(
          () => rpc.emit("host", { key: k, state: "ready" }),
          (e) => rpc.emit("host", { key: k, state: "failed", error: toWireError(e) }),
        );
      // Booted with waitFor "host": what the guest brings comes with the guest event, once it is up (or why not).
      if (p.guestState === "booting")
        p.ready.guest.then(
          () => rpc.emit("guest", { key: k, state: "ready", ...guestInfo(p) }),
          (e) => rpc.emit("guest", { key: k, state: "failed", error: toWireError(e), timeline: b.timeline ?? [] }),
        );
      return podInfo(p, hostStarting);
    },
    async dispose([key, options]) {
      const p = pods.get(String(key));
      if (!p) return;
      pods.delete(String(key));
      nets.delete(String(key));
      for (const s of shares.get(String(key))?.values() ?? []) s.revoke();
      shares.delete(String(key));
      // (deleteStorage: the pod's storage is this frame's)
      await p.dispose({ deleteStorage: (options as { deleteStorage?: unknown } | undefined)?.deleteStorage === true });
    },
    // pod.share() of a pod here: the share's channel (its port, the other end the app's to hand to the page that
    // attaches) is served here (exec/share.ts); its attach and detach come as shareState events, by the app's id.
    share([key, id, options], ports) {
      const k = String(key), p = pod(k), sid = Number(id);
      if (!ports[0]) throw new WebPodError("EINVAL", "share: no port");
      const server = servePodShare(p, ports[0], (options ?? {}) as ShareOptions, { caCertificate: () => nets.get(k)?.caCertificate?.() ?? null, onState: (state) => rpc.emit("shareState", { key: k, share: sid, state }) });
      let of = shares.get(k);
      if (!of) shares.set(k, (of = new Map()));
      of.set(sid, server);
      void server.done.then(() => of.delete(sid));
    },
    "share.revoke"([key, id]) {
      shares.get(String(key))?.get(Number(id))?.revoke();
    },
  });

  // Turns the boot spec back into BootOptions: callbacks become events and calls to the app; the
  // guest may not reach the app's origin (its requests leave from here, but its WebSockets would
  // still carry the app's SameSite-less cookies on Firefox), unless the app routes it explicitly.
  function bootOptions(key: string, spec: BootOptions, has: Set<CallbackPath>, given: BootOptions): BootOptions {
    const log = (source: string) => (level: string, text: string) => rpc.emit("log", { key, source, level, text });
    // Host processes run here, next to the pod (executionOrigin: false: not another frame), on this
    // origin's host-exec/ unless the app names another (frameHostExec).
    const hostExec = spec.hostExec && frameHostExec({ ...spec.hostExec, ...(has.has("hostExec.onLog") ? { onLog: (level: string, text: string) => rpc.emit("hostExecLog", { key, level, text }) } : {}) }, location.href);
    const e = { ...(spec.engine ?? { manifestUrl: "" }) } as Record<string, unknown>;
    if (has.has("engine.onLog")) e.onLog = log("engine");
    if (has.has("engine.onConsole")) e.onConsole = (bytes: Uint8Array) => rpc.emit("console", { key, bytes: new Uint8Array(bytes) });
    const fs = e.fs as { options?: Record<string, unknown> } | undefined;
    // (the Workers of a resolved image, which the app did not give: their logs are the engine's onLog's)
    const own = given.engine as { fs?: unknown; net?: unknown } | undefined;
    if (fs && has.has("engine.fs.options.onLog")) e.fs = { ...fs, options: { ...fs.options, onLog: log("fs") } };
    else if (fs && own?.fs === undefined && has.has("engine.onLog")) e.fs = { ...fs, options: { ...fs.options, onLog: log("engine") } };
    const net = e.net as { options?: Record<string, unknown> } | undefined;
    if (net && has.has("engine.net.options.onLog")) e.net = { ...net, options: { ...net.options, onLog: log("net") } };
    else if (net && own?.net === undefined && has.has("engine.onLog")) e.net = { ...net, options: { ...net.options, onLog: log("engine") } };
    const app = new URL(appOrigin);
    const deny: NetworkRoute = { host: app.hostname.replace(/^\[|\]$/g, ""), ports: Number(app.port || (app.protocol === "https:" ? 443 : 80)), via: "deny" };
    const network: NetworkOptions = { ...spec.network, routes: [...(spec.network?.routes ?? []), deny] };
    if (spec.network?.relay && has.has("network.relay.getToken")) network.relay = { ...spec.network.relay, getToken: () => rpc.call<string>("getToken", [key]) };
    // (an ephemeral pod: its FS Worker's init says so; an on-demand pod's opens the image's volumes at its attach)
    const extra = { ...(spec.ephemeral ? { ephemeral: spec.ephemeral } : {}), ...(spec.guest === "on-demand" ? { volumes: "later" } : {}) };
    const fsInit = Object.keys(extra).length ? extra : undefined;
    return { ...spec, executionOrigin: false, network, ...(hostExec ? { hostExec } : {}), engine: engineFromSpecs(e as BootOptions["engine"] & object, fsInit) };
  }
}

// Nothing secret here: tells the embedding page it can attach now.
parent.postMessage({ type: "webpod-exec-loaded" }, "*");
