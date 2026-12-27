// pod.hostExec while the boot's host stage goes on (Pod.boot({ waitFor: "workspace" }), docs/design/staged-boot.md):
// the controller once it is up. Meanwhile its status says "starting"; what is set or subscribed is handed to it; a
// process waits for it and is then routed by it (a host process, or the backend's: the guest).
import { WebPodError } from "../errors.js";
import { deferredProcess } from "../host/backend.js";
import type { BackendProcess, BackendSpawnRequest, PodBackend, PodListenChange, PodListens } from "../types.js";
import { type AddTreeOptions, type DeferredHostTree, type HostExecController, type HostExecSide, type HostExecStatus, type HostMemReport, type HostRunner, type HostTree, refusedProcess } from "./controller.js";
import { noIpcHere } from "./ipc.js";
import { type HostExecEvent, type HostExecEvents, HostExecListeners } from "./events.js";
import type { RouteContext } from "./route.js";

type Listen = (change: PodListenChange) => void;

export class PendingHostExec implements HostExecSide {
  readonly #node: boolean;
  readonly #backend: PodBackend;
  #c: HostExecController | null = null;
  #error: Error | null = null;
  #enabled: boolean | null = null;
  /** Subscriptions made before the controller: their unsubscribe from it once it is up (null before). */
  readonly #events = new Set<{ event: HostExecEvent; listener: (event: never) => void; off: (() => void) | null }>();
  readonly #listens = new Map<Listen, (() => void) | null>();
  readonly #statusListeners = new Map<(s: HostExecStatus) => void, (() => void) | null>();
  #disposed = false;
  #dispose!: (e: Error) => void;
  /** The controller, once the host stage is done; rejects with why it is not (DISPOSED once the pod is). */
  readonly up: Promise<HostExecController>;

  constructor(up: Promise<HostExecController>, options: { node: boolean; backend: PodBackend }) {
    this.#node = options.node;
    this.#backend = options.backend;
    const disposed = new Promise<never>((_, reject) => (this.#dispose = reject));
    const ready = up.then(
      (c) => {
        // (a controller that comes after the pod was disposed goes too)
        if (this.#disposed) {
          void c.dispose();
          throw new WebPodError("DISPOSED", "pod has been disposed");
        }
        this.#c = c;
        if (this.#enabled !== null) c.enabled = this.#enabled;
        for (const s of this.#events) s.off = c.on(s.event, s.listener as never);
        for (const l of this.#listens.keys()) this.#listens.set(l, c.listens.watch(l));
        for (const l of this.#statusListeners.keys()) this.#statusListeners.set(l, c._onStatus(l));
        this.#statusChanged();
        return c;
      },
      (e) => {
        this.#error = e instanceof Error ? e : new Error(String(e));
        this.#statusChanged();
        throw e;
      },
    );
    this.up = Promise.race([ready, disposed]);
    this.up.catch(() => {});
  }

  get status(): HostExecStatus {
    if (this.#c) return this.#c.status;
    if (!this.#node) return { node: "off", runners: [] };
    if (this.#error) return { node: "unavailable", reason: this.#error.message, runners: [] };
    return { node: "starting", runners: [] };
  }

  get enabled(): boolean {
    return this.#c ? this.#c.enabled : (this.#enabled ?? this.#node) && !this.#error;
  }

  set enabled(on: boolean) {
    if (this.#c) {
      this.#c.enabled = on;
      return;
    }
    if (on !== true && this.#backend.guestState === "none") throw new WebPodError("EINVAL", "hostExec.enabled = false: a host-only pod (guest: false) runs nothing anywhere else");
    this.#enabled = on === true;
  }

  /** What routeTopLevel needs (an execution origin's app side): none until the controller is up. */
  get routeContext(): RouteContext | null {
    return this.#c?.routeContext ?? null;
  }

  async addTree(tree: HostTree | HostTree[] | DeferredHostTree, options?: AddTreeOptions): Promise<void> {
    return (await this.up).addTree(tree, options);
  }

  async prefetch(): Promise<void> {
    return (await this.up).prefetch();
  }

  on<E extends HostExecEvent>(event: E, listener: (event: HostExecEvents[E]) => void): () => void {
    if (this.#c) return this.#c.on(event, listener);
    HostExecListeners.check(event);
    const s = { event, listener: listener as (event: never) => void, off: null as (() => void) | null };
    this.#events.add(s);
    return () => {
      s.off?.();
      this.#events.delete(s);
    };
  }

  /** @internal `status` changed (an execution origin's mirror): "starting", then the controller's. */
  _onStatus(listener: (s: HostExecStatus) => void): () => void {
    return this.#subscribe(this.#statusListeners, listener, (c) => c._onStatus(listener));
  }

  async _memReport(options?: { timeoutMs?: number }): Promise<HostMemReport> {
    return (await this.up)._memReport(options);
  }

  get listens(): PodListens {
    return {
      watch: (listener) => this.#subscribe(this.#listens, listener, (c) => c.listens.watch(listener)),
      // (none before the controller: no host process runs yet)
      snapshot: async () => (this.#c ? this.#c.listens.snapshot() : []),
    };
  }

  /** A host process once the controller is up, else one that waits for it and is routed by it then. */
  spawn(req: BackendSpawnRequest): BackendProcess | null {
    if (this.#c) return this.#c.spawn(req);
    let runner: HostRunner | undefined;
    const started = this.up.then((c) => {
      const host = c.spawn(req);
      runner = host ? host.runner : "guest";
      return host ?? (req.ipc && !this.#backend.spawnsIpc ? refusedProcess(noIpcHere(req.command)) : this.#backend.spawn(req));
    });
    return Object.defineProperty(deferredProcess(started), "runner", { get: () => runner, enumerable: true });
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    this.#dispose(new WebPodError("DISPOSED", "pod has been disposed"));
    await this.#c?.dispose();
  }

  #subscribe<L>(map: Map<L, (() => void) | null>, listener: L, on: (c: HostExecController) => () => void): () => void {
    if (this.#c) return on(this.#c);
    map.set(listener, null);
    return () => {
      map.get(listener)?.();
      map.delete(listener);
    };
  }

  #statusChanged(): void {
    const s = this.status;
    for (const l of this.#statusListeners.keys()) l(s);
  }
}
