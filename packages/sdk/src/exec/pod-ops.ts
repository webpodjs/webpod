// The ops of one pod over a control channel (exec/wire.ts Rpc): what an execution origin's frame serves its app for
// each pod it booted there (exec/frame.ts), and what a pod's share serves the page that attached to it (exec/share.ts,
// pod.share()). Each op's first argument is the pod's key on that channel. The processes a channel started, its file
// watchers and its watch of the pod's listening ports are that channel's: `close` ends them.
import { WebPodError } from "../errors.js";
import type { Pod } from "../pod.js";
import type { BackendProcess, FsWatchOptions, FsWatcher, PodFs, PtySize, Signal } from "../types.js";
import type { EngineBackend } from "../host/backend.js";
import { type AddTreeOptions, type DeferredHostTree, type HostExecController, type HostExecStatus, refusedProcess } from "../host-exec/controller.js";
import { noIpcHere } from "../host-exec/ipc.js";
import type { RouteContext } from "../host-exec/route.js";
import { type Handler, WithTransfer, portToWritable, readableToPort, toWireError } from "./wire.js";

/** What the ops need of where they run. */
export interface PodOpsEnv {
  /** The pod of a key (throws DISPOSED for one that is not there). */
  pod(key: unknown): Pod;
  /** An event to the other end. */
  emit(ev: string, fields: Record<string, unknown>): void;
  /** The pod CA of the pod's net Worker, null without one. */
  caCertificate(key: unknown): Promise<string | null> | string | null;
}

/** The ops, and what they hold for the channel. */
export interface PodOps {
  readonly handlers: Record<string, Handler>;
  /** The processes the channel started that have not exited yet (their pid and exit not both asked for). */
  readonly processes: () => BackendProcess[];
  /** Ends the channel's file watchers and listening-port watches (its processes are the caller's to end). */
  close(): Promise<void>;
}

/** What the boot reply (or the guest event, after a boot with waitFor "host") says of the guest and its engine. */
export function guestInfo(p: Pod) {
  const b = p.backend as Partial<EngineBackend>;
  let host: { boot: unknown; devices: unknown; manifest: unknown } | null = null;
  try {
    host = b.host ? { boot: b.host.boot, devices: b.host.devices, manifest: b.host.manifest } : null;
  } catch {
    // no engine yet
  }
  return { agent: b.agent || null, bootedFrom: b.bootedFrom ?? null, timeline: b.timeline ?? [], host };
}

export function hostExecState(p: Pod): { status: HostExecStatus; enabled: boolean; route: RouteContext | null } {
  const hx = p.hostExec as HostExecController;
  return { status: hx.status, enabled: hx.enabled, route: hx.routeContext };
}

/**
 * What a channel's other end needs of a pod to drive it (exec/client.ts's remote backend): the frame's boot reply, and
 * a share's ready message. `hostStarting`: the host stage is still on (a boot with waitFor "workspace").
 */
export function podInfo(p: Pod, hostStarting: boolean) {
  const b = p.backend as Partial<EngineBackend>;
  return {
    config: p.config,
    storage: b.storage ?? null,
    has: { console: !!b.console, net: !!b.net, snapshots: !!b.snapshots, snapshotMemory: typeof b.snapshotMemory === "function" },
    hostExec: hostExecState(p),
    hostState: hostStarting ? "starting" : "ready",
    guestState: p.guestState,
    ...guestInfo(p),
  };
}

function streamFrom(port: MessagePort): ReadableStream<Uint8Array> {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  portToWritable(port, writable);
  return readable;
}

export function podOps(env: PodOpsEnv): PodOps {
  const { pod, emit } = env;
  // A process stays here until the other end has asked for its pid and its exit (it does right after spawn).
  const procs = new Map<number, { proc: BackendProcess; asked: number; exited: boolean }>();
  const watchers = new Map<number, FsWatcher>();
  /** The pods whose listening ports the other end watches (net.watch): their unsubscribe. */
  const netWatches = new Map<string, () => void>();
  let nextId = 1;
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
  const handlers: Record<string, Handler> = {
    // An on-demand pod's guest (pod.attachGuest()): what it brings comes with the guest event, before the answer.
    async attachGuest([key]) {
      const k = String(key), p = pod(k), b = p.backend as Partial<EngineBackend>;
      // (the other end's routes of its spawns: a pod with a guest's from now on)
      const off = p.on("guest-state", (s) => s === "booting" && emit("hostExecState", { key: k, state: hostExecState(p) }));
      try {
        await p.attachGuest();
      } catch (e) {
        off();
        emit("guest", { key: k, state: "failed", error: toWireError(e), timeline: b.timeline ?? [] });
        throw e;
      }
      off();
      emit("guest", { key: k, state: "ready", ...guestInfo(p) });
    },
    // The other end watches the pod's listening ports (pod.net.on("listen" | "close")): the Pod here merges the host
    // processes' and the guest's, and its events go there as netListen.
    "net.watch"([key, on]) {
      const k = String(key), p = pod(k);
      if (on !== true) return void netWatches.get(k)?.();
      if (netWatches.has(k)) return;
      const offs = (["listen", "close"] as const).map((type) => p.net.on(type, (e) => emit("netListen", { key: k, change: { type, ...e } })));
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
    // A tree for its host processes (pod.hostExec.addTree): an ArrayBuffer transferred here, or a URL fetched here; or
    // several (the parts of a tree, fetched here in parallel); or a deferred tree's entries, its parts' bytes asked of
    // the other end over the port that comes with it, as they are needed.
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
    "hostExec.memReport"([key, options]) {
      return (pod(key).hostExec as HostExecController)._memReport((options ?? {}) as { timeoutMs?: number });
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
      const p = (pp.hostExec as HostExecController).spawn(req) ?? (ipc && !pp.backend.spawnsIpc ? refusedProcess(noIpcHere(req.command)) : pp.backend.spawn(req));
      const id = nextId++;
      const entry = { proc: p, asked: 0, exited: false };
      procs.set(id, entry);
      p.exit.then(() => (entry.exited = true), () => (entry.exited = true));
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
    "net.caCertificate": ([key]) => (pod(key), env.caCertificate(key)),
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
  };
  return {
    handlers,
    processes: () => [...procs.values()].filter((e) => !e.exited).map((e) => e.proc),
    async close() {
      for (const off of [...netWatches.values()]) off();
      const ws = [...watchers.values()];
      watchers.clear();
      await Promise.allSettled(ws.map((w) => w.close()));
    },
  };
}
