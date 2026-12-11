import type { NetPortSink } from "../net/protocol.js";
import { type NetworkOptions, workerNetworkConfig } from "../net/options.js";
import { WebPodError } from "../errors.js";
import { constrainedDevice } from "../features.js";
import { hiddenNote, progressTimeout, visibleDeadline, visibleTimeout } from "../timers.js";
import type { BlockAttachment, DeviceRings, NetAttachment, ShareAttachment } from "./controller.js";
import type { HostIdentity, HostSession } from "../host-exec/protocol.js";
import { RING_HEADER_SIZE, initRing } from "./ring.js";

/**
 * Ring capacity of a host session (each way). A ring's largest message is half of it, less 4: a host process's msize is
 * 512 KiB - 64 with these (the controller's boot options). 1 MiB, not 2: JavaScriptCore lets a Worker make garbage
 * in proportion to the buffers it holds, and a host Worker holds its sessions' rings, the page and the FS Worker all of
 * them.
 */
const HOST_RING = 1 << 20;

/** `Worker` subset used for device Workers (node worker_threads in tests). */
export interface DeviceWorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  terminate(): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: { message?: string }) => void) | null;
}

export interface DeviceWorkerOptions {
  /** Defaults to `new Worker(url, { type: "module" })`. */
  createWorker?: (url: string) => DeviceWorkerLike;
  onLog?: (level: string, text: string) => void;
  /** Every message from the Worker (after the built-in handling). */
  onMessage?: (message: { type: string; [k: string]: unknown }) => void;
  /**
   * An error that names a client (a host session's) with no request of that client waiting: it ends
   * that session only, the Worker goes on. Without this hook it is logged.
   */
  onClientError?: (client: string, message: string) => void;
  /** Milliseconds to wait for each reply. Default 30000. */
  timeoutMs?: number;
}

type Reply = { type: string; [k: string]: unknown };

/**
 * How long `stop` waits for a Worker that says it is storing what the pod's next boot needs (`storing`: the FS
 * Worker, a boot snapshot's RAM, without which that boot is cold), counted from when it says so.
 */
const STORE_GRACE_MS = 20000;

const mb = (n: number) => (n / 1e6).toFixed(1);

/** A host-side device Worker speaking docs/design/host-engine.md §4 (attach / ready / stop). */
export class DeviceWorker {
  readonly #worker: DeviceWorkerLike;
  readonly #waiters = new Set<{ type: string; client?: unknown; match: (m: Reply) => boolean; resolve: (m: Reply) => void; reject: (e: unknown) => void }>();
  readonly #timeoutMs: number;
  #error: WebPodError | undefined;
  /** What the Worker last said it is doing (`{ type: "step", text }`), until a reply: a "no reply" error names it. */
  #step = "";
  #downloaded = 0;
  readonly #downloads = new Set<() => void>();
  /** The engine's memory this Worker got last (engineMemory). */
  #memory: SharedArrayBuffer | undefined;
  /** While `stop` waits: what extends its grace when the Worker says it is storing. */
  #storing: (() => void) | undefined;
  /** While `stop` waits for what the Worker stores (its ring waits are settled by then): ends that wait (stopNow). */
  #cutStore: (() => void) | undefined;

  constructor(
    readonly url: string,
    options: DeviceWorkerOptions = {},
  ) {
    this.#timeoutMs = options.timeoutMs ?? 30000;
    this.#worker = (options.createWorker ?? ((u) => new Worker(u, { type: "module" }) as unknown as DeviceWorkerLike))(url);
    const fail = (message: string) => {
      this.#error = new WebPodError("ENGINE_UNAVAILABLE", `device worker ${url}: ${message}`);
      for (const w of this.#waiters) w.reject(this.#error);
      this.#waiters.clear();
    };
    this.#worker.onmessage = ({ data }) => {
      const msg = data as Reply;
      if (msg.type === "log") options.onLog?.(String(msg.level ?? "info"), String(msg.text ?? ""));
      else if (msg.type === "step") this.#step = String(msg.text ?? "");
      else if (msg.type === "storing") {
        this.#step = `storing ${String(msg.what ?? "")}`;
        this.#storing?.();
      }
      else if (msg.type === "download") {
        this.#downloaded = Number(msg.bytes ?? 0);
        for (const l of this.#downloads) l();
      } else if (msg.type === "error") {
        // "<request type>: ..." fails that request only; anything else means the Worker is broken.
        const message = String(msg.message ?? "error");
        // A host session's error names its client (e.g. a second tab cannot open one).
        const waiter = [...this.#waiters].find((w) => (msg.client !== undefined ? w.client === msg.client : message.startsWith(`${w.type}:`)));
        if (waiter) {
          this.#waiters.delete(waiter);
          waiter.reject(new WebPodError(/no snapshot/.test(message) ? "ENOENT" : /need OPFS/.test(message) ? "UNSUPPORTED" : "EIO", message));
        } else if (msg.client !== undefined) {
          // One host session failed (its pump, after the attach): not the Worker.
          options.onLog?.("warn", message);
          options.onClientError?.(String(msg.client), message);
        } else fail(message);
        return;
      }
      for (const w of [...this.#waiters]) {
        if (w.match(msg)) {
          this.#waiters.delete(w);
          this.#step = "";
          w.resolve(msg);
        }
      }
      options.onMessage?.(msg);
    };
    this.#worker.onerror = (e) => fail(e.message ?? "worker error");
  }

  post(message: unknown, transfer: Transferable[] = []): void {
    this.#worker.postMessage(message, transfer);
  }

  /**
   * The `memory` field of a message to this Worker that works on the engine's memory: `{ memory }` the first time,
   * `{}` once the Worker has it (it keeps the last one it got: docs/design/host-engine.md §4). Each one a Worker gets is
   * another `SharedArrayBuffer` object there, which JavaScriptCore counts at its whole size (1.7 GB with a 512 MB pod)
   * in the Worker's heap: with one per attach the FS Worker made gigabytes of garbage before it collected.
   */
  engineMemory(memory: SharedArrayBuffer): { memory?: SharedArrayBuffer } {
    if (memory === this.#memory) return {};
    this.#memory = memory;
    return { memory };
  }

  /** Bytes the Worker downloaded so far, as it reports them (`download` messages: the FS Worker's). */
  get downloaded(): number {
    return this.#downloaded;
  }

  /** Calls `listener` whenever the Worker reports that its downloads made progress; returns the unsubscribe function. */
  onDownload(listener: () => void): () => void {
    this.#downloads.add(listener);
    return () => this.#downloads.delete(listener);
  }

  /**
   * Posts `message` and resolves with the first reply `match` accepts. With `downloadStallMs` the request is a
   * download (a boot snapshot's import): it fails only once the Worker's downloads made no progress for that
   * long, instead of after the Worker's timeoutMs, nor did `downloads` (others on the same network, which it may wait
   * behind: the engine's).
   */
  request(message: unknown, match: (m: Reply) => boolean, transfer: Transferable[] = [], options: { downloadStallMs?: number; downloads?: { onDownload(listener: () => void): () => void } } = {}): Promise<Reply> {
    if (this.#error) return Promise.reject(this.#error);
    return new Promise<Reply>((resolve, reject) => {
      const type = (message as Reply).type;
      const stallMs = options.downloadStallMs;
      let cancel: () => void;
      if (stallMs === undefined) {
        cancel = visibleTimeout(this.#timeoutMs, (hidden, busy) => {
          this.#waiters.delete(waiter);
          const step = this.#step ? ` (its last step: ${this.#step})` : "";
          reject(new WebPodError("ENGINE_UNAVAILABLE", `device worker ${this.url}: no reply to ${type}${step}${hiddenNote(hidden, busy)}`));
        });
      } else {
        const from = this.#downloaded;
        let unsubscribe = () => {};
        const watch = progressTimeout(stallMs, stallMs, (hidden, busy) => {
          unsubscribe();
          this.#waiters.delete(waiter);
          reject(new WebPodError("ENGINE_UNAVAILABLE", `device worker ${this.url}: ${type}: its download made no progress for ${Math.round(stallMs / 1000)} s (${mb(this.#downloaded - from)} MB downloaded)${hiddenNote(hidden, busy)}`));
        });
        const offs = [this.onDownload(watch.progress), options.downloads?.onDownload(watch.progress)];
        unsubscribe = () => offs.forEach((off) => off?.());
        cancel = () => {
          watch.cancel();
          unsubscribe();
        };
      }
      const waiter = {
        type: String((message as Reply).type),
        client: (message as Reply).client,
        match,
        resolve: (m: Reply) => {
          cancel();
          resolve(m);
        },
        reject: (e: unknown) => {
          cancel();
          reject(e);
        },
      };
      this.#waiters.add(waiter);
      this.post(message, transfer);
    });
  }

  #stopping: Promise<void> | undefined;

  /**
   * Asks the Worker to stop (it may flush), then terminates it. Idempotent. `quick`: it leaves undone what can wait
   * (the FS Worker: storing a boot snapshot's RAM, for a pod whose storage is deleted next).
   */
  stop(graceMs = 2000, options: { quick?: boolean } = {}): Promise<void> {
    this.#stopping ??= this.#stop(graceMs, options.quick === true);
    return this.#stopping;
  }

  /**
   * `stop`, at once: the page is going into the back/forward cache, where this Worker would be frozen with what it
   * has open (iOS Safari keeps it so). It stops leaving undone what can wait (`quick`), saying how far it got on words
   * this thread spins on (the page's event loop does not run again before it is frozen): its ring waits settled, `ms`
   * at most, then stopped, `graceMs` more at most. It is terminated then, which lets go of its locks and handles where
   * it could not get there itself (WebKit does part of a Worker's storage and Web Locks on the page's thread, which
   * spins), but not before its ring waits are settled: one pending hung iOS 26's `terminate()`. True once terminated.
   * A `stop` that waits for what the Worker stores (`storing`, its ring waits settled) ends at once, that store cut.
   */
  stopNow(ms = 1000, graceMs = 150): boolean {
    if (this.#cutStore) {
      this.#terminate();
      this.#cutStore();
      return true;
    }
    if (this.#stopping || this.#error) return true;
    const word = new Int32Array(new SharedArrayBuffer(8));
    this.post({ type: "stop", quick: true, done: word.buffer });
    const spin = (i: number, until: number) => {
      while (Atomics.load(word, i) === 0 && performance.now() < until);
      return Atomics.load(word, i) !== 0;
    };
    if (!spin(0, performance.now() + ms)) return false;
    spin(1, performance.now() + graceMs);
    this.#terminate();
    this.#error = new WebPodError("DISPOSED", `device worker ${this.url} stopped: the page went into the back/forward cache`);
    this.#stopping = Promise.resolve();
    for (const w of this.#waiters) w.reject(this.#error);
    this.#waiters.clear();
    return true;
  }

  /**
   * Terminates the Worker and lets go of what this object holds: WebKit kept a terminated Worker with its handlers as
   * long as the page lived (iOS 26), and theirs keep this, with the engine's memory it had.
   */
  #terminate(): void {
    this.#worker.terminate();
    this.#worker.onmessage = null;
    this.#worker.onerror = null;
    this.#memory = undefined;
    this.#downloads.clear();
  }

  async #stop(graceMs: number, quick: boolean): Promise<void> {
    if (!this.#error) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const grace = new Promise<void>((r) => {
        timer = setTimeout(r, graceMs);
        // (storing what the next boot needs: until STORE_GRACE_MS from then, or stopNow)
        this.#storing = () => {
          clearTimeout(timer);
          timer = setTimeout(r, Math.max(graceMs, STORE_GRACE_MS));
          this.#cutStore = r;
        };
      });
      await Promise.race([this.request({ type: "stop", ...(quick ? { quick: true } : {}) }, (m) => m.type === "stopped").catch(() => {}), grace]);
      clearTimeout(timer);
      this.#storing = this.#cutStore = undefined;
    }
    this.#terminate();
    // What it had not answered fails now, not at its timeout.
    this.#error ??= new WebPodError("DISPOSED", `device worker ${this.url} stopped`);
    for (const w of this.#waiters) w.reject(this.#error);
    this.#waiters.clear();
  }
}

export type { NetPortSink };

export type NetWorkerAttachment = NetAttachment &
  NetPortSink & {
    readonly worker: DeviceWorker;
    /** Sets the guest network options before the Worker starts (Pod.boot({ network })). */
    configure(network: NetworkOptions, caKey?: string | null): void;
    /**
     * Starts the stack without a NIC (docs/design/staged-boot.md): host sockets and the page's connections to their
     * ports work from then on, the CA is there. The Worker is the pod's then: an engine's detach takes its rings only,
     * `release` stops it. `guest: false`: no engine will attach. Once; an attach without it starts it too.
     */
    start(options?: { guest?: false }): Promise<void>;
    /** Stops a Worker the pod started (start), whatever engine is attached. */
    release(): Promise<void>;
    /** The pod CA certificate (PEM) the guest must trust for TLS interception. */
    caCertificate(): Promise<string>;
    /**
     * Gauges of the net Worker (connections, flows, buffered bytes, queued frames, wasm memory;
     * packages/net-worker/README.md), or null before it is started. For soak tests and leaks.
     */
    stats(): Promise<Record<string, number> | null>;
    /** A host process's sockets (hostExec): `port` speaks the host socket protocol until closed. */
    openHostSocket(id: string, port: MessagePort): void;
    closeHostSocket(id: string): void;
    /** Host socket `id` listens on `port` (0: any free one): the port, or rejects (EADDRINUSE). */
    hostListen(id: string, port: number): Promise<number>;
    hostUnlisten(id: string, port: number): void;
    /** How host processes reach the guest's localhost (the agent's HostConnect): resolves with the port to dial. */
    setHostConnector(connect: ((port: number) => Promise<number>) | null): void;
    /** The guest's NIC as the net Worker's DHCP sets it up: what host processes report besides loopback (os.networkInterfaces()). */
    guestInterface(): GuestInterface;
    /** Its build's version, as its started said it: null, an older one's that says none; undefined before. */
    version(): string | null | undefined;
  };

/** A network interface of the guest (eth0), IPv4. */
export interface GuestInterface {
  name: string;
  address: string;
  netmask: string;
  mac: string;
}

export interface NetWorkerOptions extends DeviceWorkerOptions {
  /**
   * The Worker's log records (warn and up unless `init.logLevel` says otherwise). Without it,
   * warnings and errors go to `console.warn`.
   */
  onLog?: (level: string, text: string) => void;
  mac?: string;
  network?: NetworkOptions;
  /** Name under which the Worker keeps the pod CA in OPFS (stable fingerprint across boots). */
  caKey?: string;
  /** Extra attach fields. */
  init?: Record<string, unknown>;
}

/** A pod on a page LAN (NET-506). */
interface LanMember {
  id: number;
  hostname: string;
  index: number;
  worker: DeviceWorker;
}

/** Page LANs by name: their members by id. */
const lans = new Map<string, Map<number, LanMember>>();
let nextMember = 1;

/**
 * The LAN link index (0..1023, a /26 in 198.19.0.0/16) for `hostname`: a hash of the name, so it
 * is the same in every session; the next free one if another member of the LAN already has it.
 */
export function lanIndex(hostname: string, taken: Set<number> = new Set()): number {
  let h = 0x811c9dc5;
  for (const c of hostname.toLowerCase()) h = Math.imul(h ^ c.codePointAt(0)!, 0x01000193) >>> 0;
  let i = h % 1024;
  while (taken.has(i)) i = (i + 1) % 1024;
  return i;
}

function lanHostname(n: NetworkOptions, persist: string | null): string {
  const raw = n.hostname ?? persist?.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 63) ?? "";
  const name = (raw || `pod-${nextMember}`).toLowerCase();
  if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(name)) throw new WebPodError("EINVAL", `network.hostname must be a DNS label: ${name}`);
  return name;
}

/** Net device served by the net Worker (packages/net-worker); also takes page connections. */
export function netWorker(url: string, options: NetWorkerOptions = {}): NetWorkerAttachment {
  let network = options.network ?? {};
  let caKey = options.caKey ?? null;
  let worker: DeviceWorker;
  let nextListen = 0;
  let hostConnector: ((port: number) => Promise<number>) | null = null;
  const onMessage = (m: { type: string; [k: string]: unknown }) => {
    options.onMessage?.(m);
    if (m.type === "host-connect-guest") {
      // A host process connects to the guest's localhost: the agent's one-time port for it, or why not.
      const req = m.req;
      const answer = (fields: Record<string, unknown>) => worker.post({ type: "host-connect-guest", req, ...fields });
      if (!hostConnector) return answer({ error: "connection refused" });
      hostConnector(Number(m.port)).then(
        (port) => answer({ port }),
        (e) => answer({ error: String((e as Error)?.message ?? e) }),
      );
      return;
    }
    if (m.type !== "relay-token-request") return;
    const id = m.id;
    const reply = (fields: Record<string, unknown>) => worker.post({ type: "relay-token", id, ...fields });
    const getToken = network.relay?.getToken;
    if (!getToken) return reply({ error: "no getToken configured" });
    Promise.resolve()
      .then(getToken)
      .then((token) => reply({ token: String(token) }), (e) => reply({ error: String((e as Error)?.message ?? e) }));
  };
  // A boot that ends detaches (stops) the Worker; the next attach (the cold boot after a warm
  // resume that failed, or a new Pod with the same attachment) starts a fresh one. A Worker the pod
  // started itself (start) is the pod's: an engine's detach only takes its rings, release stops it.
  let stopped = false;
  // The guest only sees a 502 when a fetch fails, and the browser does not say why: without a
  // handler the Worker's warnings (failed fetches, TLS, relays) still reach the console.
  const onLog =
    options.onLog ??
    ((level: string, text: string) => {
      if (level === "warn" || level === "error") console.warn(`webpod net: ${text}`);
    });
  const start = () => {
    worker = new DeviceWorker(url, { ...options, onLog, onMessage });
    stopped = false;
  };
  start();
  const mac = options.mac ?? "52:54:00:12:34:56";
  // The page LAN link this pod got (its index), if any.
  let lanLink: number | null = null;
  /** The stack is made (start, or the first attach): it has a CA, host sockets work. */
  let started: Promise<void> | null = null;
  let held = false;
  /** Its build's version, as its started said it (null: none, an older one's). */
  let version: string | null | undefined;
  let joining: { me: LanMember; lan: Map<number, LanMember> } | null = null;
  let member: { lan: Map<number, LanMember>; me: LanMember } | null = null;
  const leave = () => {
    joining = null;
    if (!member) return;
    member.lan.delete(member.me.id);
    for (const other of member.lan.values()) other.worker.post({ type: "peer-gone", id: member.me.id });
    member = null;
  };
  const startStack = (fields: Record<string, unknown>): Promise<void> => {
    try {
      return startNow(fields);
    } catch (e) {
      return Promise.reject(e);
    }
  };
  const startNow = (fields: Record<string, unknown>): Promise<void> => {
    if (stopped) start();
    const config = workerNetworkConfig(network);
    const lanName = typeof network.lan === "string" ? network.lan : network.lan?.name;
    if (lanName) {
      const lan = lans.get(lanName) ?? new Map<number, LanMember>();
      lans.set(lanName, lan);
      const hostname = lanHostname(network, caKey);
      const members = [...lan.values()];
      if (members.some((m) => m.hostname === hostname)) throw new WebPodError("EINVAL", `host name ${hostname} is already on LAN ${lanName}`);
      const me = { id: nextMember++, hostname, index: lanIndex(hostname, new Set(members.map((m) => m.index))), worker };
      const allow = typeof network.lan === "object" ? network.lan.allow : undefined;
      config.lan = { index: me.index, hostname, ...(allow ? { allow } : {}) };
      joining = { me, lan };
    }
    lanLink = joining?.me.index ?? null;
    const init = { ...options.init, network: config, caKey, ...fields };
    // (its build's version, which host-exec's controller compares with the SDK's; none: an older one)
    const p = worker.request({ type: "start", ...init }, (m) => m.type === "started").then((m) => {
      version = typeof m.version === "string" ? m.version : null;
    });
    p.catch(() => {
      if (started === p) started = null;
    });
    return p;
  };
  return {
    get worker() {
      return worker;
    },
    mac,
    version: () => version,
    configure(n, key) {
      network = n;
      if (key !== undefined) caKey = key;
    },
    start(opts = {}) {
      held = true;
      return (started ??= startStack(opts.guest === false ? { guest: false } : {}));
    },
    async attach(rings: DeviceRings) {
      await (started ??= startStack({}));
      await worker.request({ type: "attach", ...rings, mac }, (m) => m.type === "ready");
      if (joining) {
        // Worker to Worker: frames between the pods never touch this thread. Both ends hold the
        // route before the guest can send anything (Pod.boot resolves after this).
        const { me, lan } = joining;
        joining = null;
        const acks: Promise<unknown>[] = [];
        for (const other of lan.values()) {
          const { port1, port2 } = new MessageChannel();
          const added = (id: number) => (m: { type: string; [k: string]: unknown }) => m.type === "peer-added" && m.id === id;
          acks.push(worker.request({ type: "peer", id: other.id, hostname: other.hostname, index: other.index, port: port1 }, added(other.id), [port1]));
          acks.push(other.worker.request({ type: "peer", id: me.id, hostname: me.hostname, index: me.index, port: port2 }, added(me.id), [port2]));
        }
        lan.set(me.id, me);
        await Promise.all(acks);
        member = { lan, me };
      }
    },
    guestInterface() {
      // The gateway's DHCP lease (crates/webpod-net-wasm's pod.rs): 192.168.127.2/24, on a page LAN .2 of the pod's /26 of
      // 198.19.0.0/16.
      if (lanLink === null) return { name: "eth0", address: "192.168.127.2", netmask: "255.255.255.0", mac };
      return { name: "eth0", address: `198.19.${lanLink >> 2}.${((lanLink & 3) << 6) | 2}`, netmask: "255.255.255.192", mac };
    },
    async caCertificate() {
      // Only a started net Worker has a CA; one that cannot answer means no TLS interception.
      if (!started || !(await started.then(() => true, () => false))) return "";
      const timeout = visibleDeadline(5000, () => new Error("timeout"));
      try {
        const m = await Promise.race([worker.request({ type: "ca" }, (r) => r.type === "ca"), timeout.promise]);
        return String(m.pem ?? "");
      } catch {
        onLog("warn", "net worker did not provide a CA certificate; TLS interception will not be trusted");
        return "";
      } finally {
        timeout.cancel();
      }
    },
    async stats() {
      if (!started) return null;
      const m = await worker.request({ type: "stats" }, (r) => r.type === "stats");
      return (m.stats as Record<string, number> | null) ?? null;
    },
    openPort(port: MessagePort) {
      worker.post({ type: "inbound", port }, [port]);
    },
    openHostSocket(id, port) {
      worker.post({ type: "host-socket", id, port }, [port]);
    },
    closeHostSocket(id) {
      worker.post({ type: "host-socket-close", id });
    },
    async hostListen(id, port) {
      const req = ++nextListen;
      const m = await worker.request({ type: "host-listen", req, id, port }, (r) => r.type === "host-listen" && r.req === req);
      if (typeof m.error === "string") throw new Error(m.error);
      return Number(m.port);
    },
    hostUnlisten(id, port) {
      worker.post({ type: "host-unlisten", id, port });
    },
    setHostConnector(connect) {
      hostConnector = connect;
    },
    detach() {
      if (held && !stopped) {
        // The pod's: the engine's rings only.
        hostConnector = null;
        return worker.request({ type: "detach" }, (m) => m.type === "detached").then(() => {}, () => {});
      }
      stopped = true;
      started = null;
      leave();
      return worker.stop();
    },
    release() {
      held = false;
      stopped = true;
      started = null;
      leave();
      return worker.stop();
    },
  };
}

/** The shared workspace's 9P device (its mount tag). */
const WORKSPACE_SHARE = "webpod-ws";

export type FsVolume =
  | { class?: "blk"; serial: string; sizeBytes: number; readOnly: boolean; blockSize?: number; indirect?: boolean; indirectMin?: number }
  | { class: "9p"; id: string; msize: number; localPaths?: string[]; mountPoint?: string; trees?: boolean; tools?: boolean };

/**
 * Why storage is not persistent (from the FS Worker): "" = persistent. Workspace "shared": persistent,
 * but held by another tab of the pod, which serves it to this one (docs/design/workspace-fs.md §4).
 * "stalled": the site's storage did not answer (left inconsistent: its data deleted in part),
 * so this tab keeps it in memory; clearing the site's data fixes it.
 */
export interface FsEphemeral {
  data: "" | "locked" | "memory" | "stalled";
  workspace: "" | "locked" | "no-opfs" | "shared" | "stalled" | "memory";
  /** An ephemeral pod (init.ephemeral): nothing of it is kept in the origin's storage. */
  pod?: true;
  /**
   * Every store of the pod this tab opened from the origin's storage was new (its data disk never written, its workspace
   * without a log): the pod's first boot in this origin, or its storage gone since (`lost`). false when one held data or
   * another tab held it. Unset when none was opened from storage (in memory), and from FS Workers before 0.4.4.
   */
  fresh?: boolean;
  /**
   * The pod had storage in this origin, and this boot found none (`fresh`): the browser deleted it (Safari's tracking
   * prevention deletes a cross-site execution origin's storage), or something deleted it without the SDK. The pod
   * starts empty. When that storage was first seen and when a boot last found it (ms since the epoch), as the app's
   * page remembers them (its localStorage; docs/design/storage.md, "Storage the browser cleared"). Set on the app's
   * side of the pod only.
   */
  lost?: { since: number; seen: number };
}

export interface SnapshotInfo {
  name: string;
  /** Milliseconds since the epoch. */
  created: number;
  /** Manifest ids per volume (data, workspace, ...). */
  volumes: Record<string, string>;
  meta: Record<string, unknown>;
}

/** Disk snapshots kept by the FS Worker (data disk + workspace; content addressed in OPFS/IDB). */
export interface FsSnapshots {
  /** Takes a snapshot of the volumes as they are now (callers quiesce the guest first). */
  take(name: string, meta?: Record<string, unknown>): Promise<SnapshotInfo>;
  list(): Promise<SnapshotInfo[]>;
  delete(name: string): Promise<boolean>;
  /** One file (tar) with the snapshot's manifests and chunks. */
  export(name: string): Promise<File>;
  import(file: Blob, name?: string): Promise<SnapshotInfo>;
}

export interface FsWorkerAttachment {
  readonly worker: DeviceWorker;
  /** The pod id its init named (its storage's: `Pod.deleteStorage`), null without one. */
  readonly podId: string | null;
  readonly snapshots: FsSnapshots;
  readonly blocks: BlockAttachment[];
  readonly shares: ShareAttachment[];
  /** Why storage is not persistent; its workspace becomes "" once this tab takes over the workspace it shared. */
  readonly ephemeral: FsEphemeral | null;
  /** Called once this tab holds the workspace it shared (`ephemeral.workspace` was "shared"): it took it over. */
  onWorkspaceHeld?(listener: () => void): () => void;
  /**
   * Called when a call of the FS Worker to the site's storage has been pending for long (20 s): `what` (e.g.
   * `OPFS getFileHandle("…")`), for how long (ms), and what a user can do about it; at once with the last one, if
   * any. What waits for it (the guest's disk, its workspace) waits on.
   */
  onStorageStalled?(listener: (what: string, ms: number, advice: string) => void): () => void;
  /**
   * A lazy RAM restore's end (restore-memory's `lazy`): `ram-loaded` with its statistics, or `ram-failed` with why;
   * and meanwhile `ram-offline` when the network is gone (its chunks are waited for, the engine's waits without a
   * deadline), `ram-online` when they come again (`ms`: how long it was gone). Returns the unsubscribe function.
   */
  onLazyRam?(listener: (m: { type: "ram-loaded" | "ram-failed" | "ram-offline" | "ram-online"; name: string; message?: string; [k: string]: unknown }) => void): () => void;
  /** Mount point of the shared workspace (9p share), if any. */
  readonly workspaceMount: string | null;
  /**
   * The read-only trees' share (`webpod-trees`, an image that declares it; docs/design/agent-protocol.md "Read-only
   * trees in the guest"): `add` hands the FS Worker a tree for the guest (the SharedArrayBuffer itself), over the
   * ones before. Null without it.
   */
  readonly treesShare: { id: string; msize: number; add(tree: SharedArrayBuffer): Promise<void> } | null;
  /**
   * The host shares (`init.shares`: webpod-home at /root, webpod-tmp at /tmp; e4-integration.md §2.3): their
   * devices are attached whenever the FS Worker serves them, the guest mounts them for `hostExec` only.
   */
  /** `page: false`: no page side (webpod-tools: pod.fs does not see it). */
  readonly hostShares: { id: string; mountPoint: string; page?: false }[];
  /** The data disk was never written (and no restore was asked for): this pod's first boot. */
  readonly dataFresh: boolean;
  /**
   * An init with volumes "later" (a pod whose guest is attached later, docs/design/attach-guest.md): opens the image's
   * volumes, whose block devices join `blocks` (`dataFresh` and `ephemeral.data` theirs then). Absent otherwise.
   */
  openVolumes?(): Promise<void>;
  /** Hands the FS Worker a port for page-side file access (workspace RPC). */
  openPort(port: MessagePort): void;
  /** The same for host share `id` (an FS Worker that serves the host shares to the page). */
  openSharePort?(id: string, port: MessagePort): void;
  /**
   * Another 9P session of the shared workspace, for one host process (`hostExec`): its own fids,
   * checked as `identity`; its changes are the page's to the guest. Fails in a tab that does not
   * hold the workspace.
   */
  openHostSession(client: string, identity: HostIdentity, share?: string): Promise<HostSession>;
  /** The workspace and the data disk to storage; sent at once (pagehide cannot wait). */
  flush(): void;
  /**
   * The pod keeps the Worker whatever engine is attached (docs/design/staged-boot.md): when the engine's volumes are
   * detached its pumps end (detach-engine), and another engine may attach them again. `release` stops it.
   */
  hold(): void;
  /** `store: false`: what it stores at stop for the pod's next boot (a boot snapshot's RAM) is not, its storage deleted next. */
  release(options?: { store?: boolean }): Promise<void>;
}

/**
 * The FS Worker (webpod-fs: disks + shared workspace). `init` is sent first; the Worker answers
 * with the volumes it serves, which become the engine's blk / 9p devices.
 */
export async function fsWorker(url: string, init: Record<string, unknown>, options: DeviceWorkerOptions = {}): Promise<FsWorkerAttachment> {
  // A host session that fails after its attach (its pump) ends that session's process only.
  const sessionErrors = new Map<string, (message: string) => void>();
  // What the init reported (its workspace "shared": another tab holds it), and who waits for this tab to hold it.
  let ephemeral: FsEphemeral | null = null;
  const heldListeners = new Set<() => void>();
  const stallListeners = new Set<(what: string, ms: number, advice: string) => void>();
  const lazyListeners = new Set<Parameters<NonNullable<FsWorkerAttachment["onLazyRam"]>>[0]>();
  let stalled: [string, number, string] | null = null;
  const worker = new DeviceWorker(url, {
    ...options,
    onClientError: (client, message) => {
      sessionErrors.get(client)?.(message);
      options.onClientError?.(client, message);
    },
    onMessage: (m) => {
      // This tab took the workspace over from the one that held it.
      if (m.type === "workspace-held") {
        if (ephemeral) ephemeral.workspace = "";
        for (const l of [...heldListeners]) l();
      }
      if (m.type === "storage-stalled") {
        stalled = [String(m.what), Number(m.ms), String(m.advice ?? "")];
        for (const l of [...stallListeners]) l(...stalled);
      }
      if (m.type === "ram-loaded" || m.type === "ram-failed" || m.type === "ram-offline" || m.type === "ram-online") {
        for (const l of [...lazyListeners]) l(m as Parameters<typeof l>[0]);
      }
      options.onMessage?.(m);
    },
  });
  let reply: Awaited<ReturnType<DeviceWorker["request"]>>;
  try {
    // constrained: the page's view (a Worker cannot tell an iPad from a Mac), for its memory budgets.
    reply = await worker.request({ type: "init", constrained: constrainedDevice(), ...init }, (m) => m.type === "volumes");
  } catch (e) {
    await worker.stop(0);
    throw e;
  }
  const volumes = reply.devices as FsVolume[];
  ephemeral = (reply.ephemeral as FsEphemeral | undefined) ?? null;
  // One Worker serves every volume: stop it once no attached volume remains (detach is per volume,
  // idempotent; volumes the engine skipped detach without ever attaching).
  // A Worker the pod holds (hold) serves its page and host processes whatever engine is attached: the engine's
  // detach only ends its pumps then (detach-engine), and release stops it.
  const live = new Set<string>();
  let stopping: Promise<void> | undefined;
  let held = false;
  let engineDetach: Promise<void> | undefined;
  const stop = (quick = false) => (stopping ??= worker.stop(undefined, { quick }));
  const detachVolume = (key: string) => () => {
    const had = live.delete(key);
    if (live.size > 0) return stopping ?? Promise.resolve();
    if (!held) return stop();
    if (!had) return engineDetach ?? Promise.resolve();
    engineDetach = worker.request({ type: "detach-engine" }, (m) => m.type === "engine-detached").then(() => {}, () => {});
    return engineDetach;
  };
  const blocks: BlockAttachment[] = [];
  const shares: ShareAttachment[] = [];
  const blockOf = (v: Exclude<FsVolume, { class: "9p" }>): BlockAttachment => ({
    serial: v.serial,
    sizeBytes: v.sizeBytes,
    readOnly: v.readOnly,
    blockSize: v.blockSize,
    indirect: v.indirect,
    indirectMin: v.indirectMin,
    async attach({ memory, toEngine, fromEngine }: DeviceRings) {
      live.add(`blk:${v.serial}`);
      await worker.request({ type: "attach", serial: v.serial, ...worker.engineMemory(memory), toEngine, fromEngine }, (m) => m.type === "ready" && m.serial === v.serial);
    },
    detach: detachVolume(`blk:${v.serial}`),
  });
  let dataFresh = reply.dataFresh === true;
  const ws = (init.workspace as { mountPoint?: string } | undefined) ?? undefined;
  const hostShares: { id: string; mountPoint: string; page?: false }[] = [];
  let treesShare: FsWorkerAttachment["treesShare"] = null;
  let treeReqs = 0;
  for (const v of volumes) {
    if (v.class === "9p" && v.trees === true) {
      // Its device is the snapshot's; the host-exec controller mounts it in the guest once it has a tree there.
      shares.push({
        id: v.id,
        msize: v.msize,
        trees: true,
        async attach({ memory, toEngine, fromEngine }: DeviceRings) {
          live.add(`9p:${v.id}`);
          await worker.request({ type: "attach", id: v.id, ...worker.engineMemory(memory), toEngine, fromEngine }, (m) => m.type === "ready" && m.id === v.id);
        },
        detach: detachVolume(`9p:${v.id}`),
      });
      treesShare = {
        id: v.id,
        msize: v.msize,
        async add(tree) {
          const req = ++treeReqs;
          const m = await worker.request({ type: "tree-add", req, share: v.id, tree }, (r) => r.type === "tree-added" && r.req === req);
          if (typeof m.error === "string") throw new WebPodError("EINVAL", `${v.id}: ${m.error}`);
        },
      };
    } else if (v.class === "9p") {
      const host = v.id !== WORKSPACE_SHARE && v.mountPoint !== undefined;
      if (host) hostShares.push({ id: v.id, mountPoint: v.mountPoint!, ...(v.tools ? { page: false as const } : {}) });
      shares.push({
        id: v.id,
        msize: v.msize,
        mountPoint: host ? v.mountPoint : (ws?.mountPoint ?? "/workspace"),
        ...(host ? { host: true } : {}),
        localPaths: v.localPaths ?? [],
        async attach({ memory, toEngine, fromEngine }: DeviceRings) {
          live.add(`9p:${v.id}`);
          await worker.request({ type: "attach", id: v.id, ...worker.engineMemory(memory), toEngine, fromEngine }, (m) => m.type === "ready" && m.id === v.id);
        },
        detach: detachVolume(`9p:${v.id}`),
      });
    } else blocks.push(blockOf(v));
  }
  let opening: Promise<void> | undefined;
  return {
    worker,
    podId: typeof init.podId === "string" ? init.podId : null,
    blocks,
    shares,
    ephemeral,
    onWorkspaceHeld(listener) {
      heldListeners.add(listener);
      return () => heldListeners.delete(listener);
    },
    onLazyRam(listener) {
      lazyListeners.add(listener);
      return () => lazyListeners.delete(listener);
    },
    onStorageStalled(listener) {
      stallListeners.add(listener);
      if (stalled) listener(...stalled);
      return () => stallListeners.delete(listener);
    },
    get dataFresh() {
      return dataFresh;
    },
    ...(init.volumes === "later"
      ? {
          openVolumes: () =>
            (opening ??= (async () => {
              const r = await worker.request({ type: "open-volumes" }, (m) => m.type === "volumes");
              for (const v of r.devices as FsVolume[]) if (v.class !== "9p" && !blocks.some((b) => b.serial === v.serial)) blocks.push(blockOf(v));
              dataFresh = r.dataFresh === true;
              const data = (r.ephemeral as FsEphemeral | undefined)?.data;
              if (ephemeral && data !== undefined) ephemeral.data = data;
            })()),
        }
      : {}),
    workspaceMount: shares.some((s) => s.id === WORKSPACE_SHARE) ? (ws?.mountPoint ?? "/workspace") : null,
    treesShare,
    hostShares,
    openPort: (port) => worker.post({ type: "fs-port", port }, [port]),
    ...(reply.sharePorts === true ? { openSharePort: (id: string, port: MessagePort) => worker.post({ type: "fs-port", port, share: id }, [port]) } : {}),
    async openHostSession(client, { uid, gid, groups }, share = WORKSPACE_SHARE) {
      const id = shares.find((s) => s.id === share)?.id;
      if (!id) throw new WebPodError("UNSUPPORTED", share === WORKSPACE_SHARE ? "this FS Worker has no workspace" : `this FS Worker has no share ${share}`);
      // [request ring][reply ring][generation word]
      const req = 0;
      const rep = RING_HEADER_SIZE + HOST_RING;
      const gen = 2 * (RING_HEADER_SIZE + HOST_RING);
      // An Int32 the FS Worker increments before each events message: a watch started later skips older ones.
      const eventSeq = gen + 4;
      // An Int32 the process sets while nothing on it watches: the FS Worker posts no events messages then.
      const quiet = gen + 8;
      // WEBPOD_HOST_STATS: an Int32 the process sets while it profiles, and 8 bytes on the FS Worker's account of the
      // session's requests meanwhile ([count, ms] by 9P message type: 256 Float64 pairs).
      const prof = gen + 64;
      const memory = new SharedArrayBuffer(prof + 8 + 256 * 16);
      initRing(memory, req, HOST_RING);
      initRing(memory, rep, HOST_RING);
      // The session's change events (fs.watch in host processes): one end to the FS Worker, the other to the process.
      const events = new MessageChannel();
      await worker.request(
        { type: "attach", id, client, memory, fromEngine: req, toEngine: rep, gen, uid, gid, ...(groups ? { groups } : {}), events: events.port2, eventSeq, quiet, prof },
        (m) => m.type === "ready" && m.client === client,
        [events.port2],
      );
      let closed = false;
      const session: HostSession = {
        client,
        memory,
        req,
        rep,
        gen,
        eventSeq,
        quiet,
        prof,
        // This FS Worker's P9Server places the writes of fids opened with O_APPEND at the end itself.
        append: true,
        events: events.port1,
        onerror: null,
        close() {
          if (closed) return;
          closed = true;
          sessionErrors.delete(client);
          worker.request({ type: "detach", ...(id === WORKSPACE_SHARE ? {} : { id }), client }, (m) => m.type === "detached" && m.client === client).catch(() => {});
        },
      };
      sessionErrors.set(client, (message) => session.onerror?.(message));
      return session;
    },
    flush: () => worker.post({ type: "flush" }),
    hold() {
      held = true;
    },
    release(options) {
      held = false;
      return stop(options?.store === false);
    },
    snapshots: {
      take: async (name, meta = {}) => (await worker.request({ type: "snapshot", name, meta }, (m) => m.type === "snapshot")).info as SnapshotInfo,
      list: async () => (await worker.request({ type: "snapshots" }, (m) => m.type === "snapshots")).list as SnapshotInfo[],
      delete: async (name) =>
        (await worker.request({ type: "delete-snapshot", name }, (m) => m.type === "snapshot-deleted" && m.name === name)).deleted as boolean,
      export: async (name) => (await worker.request({ type: "export-snapshot", name }, (m) => m.type === "exported" && m.name === name)).file as File,
      import: async (file, name) => (await worker.request({ type: "import-snapshot", file, name }, (m) => m.type === "imported")).info as SnapshotInfo,
    },
  };
}
