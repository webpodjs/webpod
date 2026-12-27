// The execution origin's page (dist/exec-frame.html loads this): pods run here, in a cross-origin,
// cross-origin isolated iframe on a site of its own, apart from the app that embeds it. The app
// reaches them over one MessagePort (the control channel, exec/client.ts); nothing else of this
// origin is reachable from the app, nor the app's storage, cookies or DOM from here.
//
// Handshake (like preview-relay.ts): this page posts "webpod-exec-loaded" to its parent (nothing
// secret); the parent posts "webpod-exec-attach" with the control port. Only a parent whose origin
// is listed in webpod-exec.json next to this page ({ "hosts": ["https://app.example"] }, or "*" for
// a shared execution origin: browsers partition its storage by the embedding site) is answered;
// the page also sends Content-Security-Policy: frame-ancestors with the same origins.
//
// On the port the app may only call the ops below; this side only answers them, emits events
// (logs, console bytes, engine exit) and asks for relay tokens (the app's getToken).
import { Pod } from "../pod.js";
import { WebPodError } from "../errors.js";
import { deleteLocalSharedStorage, deleteLocalStorage, listLocalSharedStorage, listLocalStorage } from "../storage.js";
import { registryOff } from "../storage-registry.js";
import { keepPageOnRestore } from "../bfcache.js";
import type { BackendProcess, BootOptions, FsWatchOptions, FsWatcher, PodFs, PtySize, Signal } from "../types.js";
import type { EngineBackend } from "../host/backend.js";
import type { NetworkOptions, NetworkRoute } from "../net/options.js";
import { type CallbackPath, engineFromSpecs, frameHostExec } from "./options.js";
import { Rpc, WithTransfer, portToWritable, readableToPort, toWireError } from "./wire.js";
import { EXEC_PROTOCOL, FEATURES } from "./protocol.js";
import { type AddTreeOptions, type DeferredHostTree, type HostExecController, type HostExecStatus, refusedProcess } from "../host-exec/controller.js";
import { noIpcHere } from "../host-exec/ipc.js";
import type { RouteContext } from "../host-exec/route.js";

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

window.addEventListener("message", (event) => {
  const d = event.data as { type?: string; version?: number } | null;
  if (event.source !== parent || d?.type !== "webpod-exec-attach" || !event.ports[0]) return;
  const port = event.ports[0];
  void hosts.then((allowed) => {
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
  /** The pods whose listening ports the app watches (net.watch): their unsubscribe. */
  const netWatches = new Map<string, () => void>();
  // A process stays here until the app has asked for its pid and its exit (it does right after spawn).
  const procs = new Map<number, { proc: BackendProcess; asked: number }>();
  const watchers = new Map<number, FsWatcher>();
  let nextId = 1;
  const pod = (key: unknown): Pod => {
    const p = pods.get(String(key));
    if (!p) throw new WebPodError("DISPOSED", `no pod ${String(key)} in this execution frame`);
    return p;
  };
  const engine = (key: unknown): EngineBackend => pod(key).backend as EngineBackend;
  const settle = async <T>(id: unknown, get: (p: BackendProcess) => Promise<T>): Promise<T> => {
    const e = procs.get(Number(id));
    if (!e) throw new WebPodError("EINVAL", `no process ${String(id)}`);
    try {
      return await get(e.proc);
    } finally {
      if (++e.asked === 2) procs.delete(Number(id));
    }
  };
  const fsOp =
    (name: keyof PodFs) =>
    ([key, ...args]: unknown[]) =>
      (pod(key).fs[name] as (...a: unknown[]) => Promise<unknown>)(...args);

  const rpc: Rpc = new Rpc(port, {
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
      const options = bootOptions(k, spec as BootOptions, has);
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
      return {
        config: p.config,
        storage: b.storage ?? null,
        has: { console: !!b.console, net: !!b.net, snapshots: !!b.snapshots, snapshotMemory: typeof b.snapshotMemory === "function" },
        hostExec: hostExecState(p),
        hostState: hostStarting ? "starting" : "ready",
        guestState: p.guestState,
        ...guestInfo(p),
      };
    },
    // An on-demand pod's guest (pod.attachGuest()): what it brings comes with the guest event, before the answer.
    async attachGuest([key]) {
      const k = String(key), p = pod(k), b = p.backend as Partial<EngineBackend>;
      // (the app's routes of its spawns: a pod with a guest's from now on)
      const off = p.on("guest-state", (s) => s === "booting" && rpc.emit("hostExecState", { key: k, state: hostExecState(p) }));
      try {
        await p.attachGuest();
      } catch (e) {
        off();
        rpc.emit("guest", { key: k, state: "failed", error: toWireError(e), timeline: b.timeline ?? [] });
        throw e;
      }
      off();
      rpc.emit("guest", { key: k, state: "ready", ...guestInfo(p) });
    },
    // The app watches the pod's listening ports (pod.net.on("listen" | "close")): this frame's Pod merges the host
    // processes' and the guest's, and its events go to the app as netListen.
    "net.watch"([key, on]) {
      const k = String(key), p = pod(k);
      if (on !== true) return void netWatches.get(k)?.();
      if (netWatches.has(k)) return;
      const offs = (["listen", "close"] as const).map((type) => p.net.on(type, (e) => rpc.emit("netListen", { key: k, change: { type, ...e } })));
      netWatches.set(k, () => {
        netWatches.delete(k);
        for (const off of offs) off();
      });
    },
    "net.listening": ([key]) => pod(key).net.listening(),
    "hostExec.enabled"([key, on]) {
      const p = pod(key);
      p.hostExec.enabled = on === true;
      return hostExecState(p);
    },
    //
    // A tree for its host processes (pod.hostExec.addTree): an ArrayBuffer transferred here, or a URL fetched here; or
    // several (the parts of a tree, fetched here in parallel); or a deferred tree's entries, its parts' bytes asked of
    // the app over the port that comes with it, as they are needed.
    "hostExec.addTree"([key, tree, options], ports) {
      const deferred = (tree as { deferred?: Omit<DeferredHostTree, "load"> } | null)?.deferred;
      if (deferred && ports[0]) {
        const port = ports[0], waiting = new Map<number, { resolve: (b: ArrayBuffer) => void; reject: (e: Error) => void }>();
        port.onmessage = ({ data }) => {
          const m = data as { part: number; bytes?: ArrayBuffer; error?: string };
          const w = waiting.get(m.part);
          waiting.delete(m.part);
          if (m.bytes) w?.resolve(m.bytes);
          else w?.reject(new Error(m.error ?? "no bytes"));
        };
        const load = (part: number) =>
          new Promise<ArrayBuffer>((resolve, reject) => {
            waiting.set(part, { resolve, reject });
            port.postMessage({ part });
          });
        return (pod(key).hostExec as HostExecController).addTree({ ...deferred, load }, (options ?? {}) as AddTreeOptions);
      }
      return (pod(key).hostExec as HostExecController).addTree(tree as ArrayBuffer | string | (ArrayBuffer | string)[], (options ?? {}) as AddTreeOptions);
    },
    "hostExec.prefetch"([key]) {
      return (pod(key).hostExec as HostExecController).prefetch();
    },
    "hostExec.memReport"([key, options]) {
      return (pod(key).hostExec as HostExecController)._memReport((options ?? {}) as { timeoutMs?: number });
    },
    async dispose([key, options]) {
      const p = pods.get(String(key));
      if (!p) return;
      pods.delete(String(key));
      nets.delete(String(key));
      netWatches.get(String(key))?.();
      // (deleteStorage: the pod's storage is this frame's)
      await p.dispose({ deleteStorage: (options as { deleteStorage?: unknown } | undefined)?.deleteStorage === true });
    },
    timeline: ([key]) => engine(key).timeline ?? [],
    "console.open"([key], ports) {
      const c = pod(key).console;
      readableToPort(c.readable, ports[0]);
      portToWritable(ports[1], c.writable);
    },
    spawn([key, request], ports) {
      const r = request as { command: string; args: string[]; cwd?: string; env?: Record<string, string>; pty?: PtySize; user?: string };
      const ipc = ports[3];
      const req = { command: String(r.command), args: (r.args ?? []).map(String), cwd: r.cwd, env: r.env, pty: r.pty, user: r.user, ...(ipc ? { ipc } : {}) };
      // The pod's hostExec controller routes it (host node, or the guest), as Pod.spawn does.
      const pp = pod(key);
      const p = (pp.hostExec as HostExecController).spawn(req) ?? (ipc ? refusedProcess(noIpcHere(req.command)) : pp.backend.spawn(req));
      const id = nextId++;
      procs.set(id, { proc: p, asked: 0 });
      portToWritable(ports[0], p.stdin);
      readableToPort(p.stdout, ports[1]);
      readableToPort(p.stderr, ports[2]);
      return id;
    },
    "proc.pid": ([id]) => settle(id, (p) => p.pid),
    "proc.exit": ([id]) => settle(id, (p) => p.exit),
    "proc.kill": ([id, signal]) => procs.get(Number(id))?.proc.kill(signal as Signal),
    "proc.resize": ([id, size]) => procs.get(Number(id))?.proc.resize(size as PtySize),
    async "fs.readFile"([key, path, encoding]) {
      const data = await pod(key).fs.readFile(String(path));
      if (encoding === "utf8") return new TextDecoder().decode(data);
      return new WithTransfer(data, data.buffer instanceof ArrayBuffer && data.byteLength === data.buffer.byteLength ? [data.buffer] : []);
    },
    "fs.createReadStream"([key, path], ports) {
      readableToPort(pod(key).fs.createReadStream(String(path)), ports[0]);
    },
    async "fs.writeFile"([key, path, data, options], ports) {
      const body = ports[0] ? streamFrom(ports[0]) : (data as Uint8Array | string);
      await pod(key).fs.writeFile(String(path), body, options as { mode?: number; durable?: boolean } | undefined);
    },
    "fs.readdir": fsOp("readdir"),
    "fs.mkdir": fsOp("mkdir"),
    "fs.rm": fsOp("rm"),
    "fs.stat": fsOp("stat"),
    "fs.lstat": fsOp("lstat"),
    "fs.rename": fsOp("rename"),
    "fs.chmod": fsOp("chmod"),
    "fs.symlink": fsOp("symlink"),
    "fs.readlink": fsOp("readlink"),
    "fs.sync": ([key]) => pod(key).fs.sync?.(),
    async "fs.watch"([key, path, options], ports) {
      const events = ports[0];
      const w = await pod(key).fs.watch(String(path), (e) => events.postMessage(e), options as FsWatchOptions | undefined);
      const id = nextId++;
      watchers.set(id, {
        close: async () => {
          events.close();
          await w.close();
        },
      });
      return id;
    },
    async "fs.unwatch"([id]) {
      const w = watchers.get(Number(id));
      watchers.delete(Number(id));
      await w?.close();
    },
    "net.caCertificate": ([key]) => (pod(key), nets.get(String(key))?.caCertificate?.() ?? null),
    "net.open"([key], ports) {
      const net = pod(key).backend.net;
      if (!net) throw new WebPodError("UNSUPPORTED", "this pod has no inbound networking");
      net.openPort(ports[0]);
    },
    "snapshots.take": ([key, name, meta]) => pod(key).snapshot(String(name), meta as Record<string, unknown> | undefined),
    "snapshots.list": ([key]) => pod(key).snapshots.list(),
    "snapshots.delete": ([key, name]) => pod(key).snapshots.delete(String(name)),
    "snapshots.export": ([key, name]) => pod(key).snapshots.export(String(name)),
    "snapshots.import": ([key, file, name]) => pod(key).snapshots.import(file as Blob, name === undefined ? undefined : String(name)),
    snapshotMemory([key, name, meta]) {
      const b = engine(key);
      if (typeof b.snapshotMemory !== "function") throw new WebPodError("UNSUPPORTED", "this backend cannot take memory snapshots");
      return b.snapshotMemory(String(name), meta as Record<string, unknown> | undefined);
    },
  });

  // Turns the boot spec back into BootOptions: callbacks become events and calls to the app; the
  // guest may not reach the app's origin (its requests leave from here, but its WebSockets would
  // still carry the app's SameSite-less cookies on Firefox), unless the app routes it explicitly.
  function bootOptions(key: string, spec: BootOptions, has: Set<CallbackPath>): BootOptions {
    const log = (source: string) => (level: string, text: string) => rpc.emit("log", { key, source, level, text });
    // Host processes run here, next to the pod (executionOrigin: false: not another frame), on this
    // origin's host-exec/ unless the app names another (frameHostExec).
    const hostExec = spec.hostExec && frameHostExec({ ...spec.hostExec, ...(has.has("hostExec.onLog") ? { onLog: (level: string, text: string) => rpc.emit("hostExecLog", { key, level, text }) } : {}) }, location.href);
    const e = { ...(spec.engine ?? { manifestUrl: "" }) } as Record<string, unknown>;
    if (has.has("engine.onLog")) e.onLog = log("engine");
    if (has.has("engine.onConsole")) e.onConsole = (bytes: Uint8Array) => rpc.emit("console", { key, bytes: new Uint8Array(bytes) });
    const fs = e.fs as { options?: Record<string, unknown> } | undefined;
    if (fs && has.has("engine.fs.options.onLog")) e.fs = { ...fs, options: { ...fs.options, onLog: log("fs") } };
    const net = e.net as { options?: Record<string, unknown> } | undefined;
    if (net && has.has("engine.net.options.onLog")) e.net = { ...net, options: { ...net.options, onLog: log("net") } };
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

/** What the boot reply (or the guest event, after a boot with waitFor "host") says of the guest and its engine. */
function guestInfo(p: Pod) {
  const b = p.backend as Partial<EngineBackend>;
  let host: { boot: unknown; devices: unknown; manifest: unknown } | null = null;
  try {
    host = b.host ? { boot: b.host.boot, devices: b.host.devices, manifest: b.host.manifest } : null;
  } catch {
    // no engine yet
  }
  return { agent: b.agent || null, bootedFrom: b.bootedFrom ?? null, timeline: b.timeline ?? [], host };
}

function hostExecState(p: Pod): { status: HostExecStatus; enabled: boolean; route: RouteContext | null } {
  const hx = p.hostExec as HostExecController;
  return { status: hx.status, enabled: hx.enabled, route: hx.routeContext };
}

function streamFrom(port: MessagePort): ReadableStream<Uint8Array> {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  portToWritable(port, writable);
  return readable;
}

// Nothing secret here: tells the embedding page it can attach now.
parent.postMessage({ type: "webpod-exec-loaded" }, "*");
