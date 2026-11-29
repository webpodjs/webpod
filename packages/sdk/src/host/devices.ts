import { WebPodError } from "../errors.js";
import type { BlockAttachment, DeviceRings, NetAttachment } from "./controller.js";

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
  /** Milliseconds to wait for each reply. Default 30000. */
  timeoutMs?: number;
}

type Reply = { type: string; [k: string]: unknown };

/** A host-side device Worker speaking docs/host-engine.md §4 (attach / ready / stop). */
export class DeviceWorker {
  readonly #worker: DeviceWorkerLike;
  readonly #waiters = new Set<{ match: (m: Reply) => boolean; resolve: (m: Reply) => void; reject: (e: unknown) => void }>();
  readonly #timeoutMs: number;
  #error: WebPodError | undefined;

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
      else if (msg.type === "error") fail(String(msg.message ?? "error"));
      for (const w of [...this.#waiters]) {
        if (w.match(msg)) {
          this.#waiters.delete(w);
          w.resolve(msg);
        }
      }
    };
    this.#worker.onerror = (e) => fail(e.message ?? "worker error");
  }

  post(message: unknown, transfer: Transferable[] = []): void {
    this.#worker.postMessage(message, transfer);
  }

  /** Posts `message` and resolves with the first reply `match` accepts. */
  request(message: unknown, match: (m: Reply) => boolean, transfer: Transferable[] = []): Promise<Reply> {
    if (this.#error) return Promise.reject(this.#error);
    return new Promise<Reply>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiters.delete(waiter);
        reject(new WebPodError("ENGINE_UNAVAILABLE", `device worker ${this.url}: no reply to ${(message as Reply).type}`));
      }, this.#timeoutMs);
      const waiter = {
        match,
        resolve: (m: Reply) => {
          clearTimeout(timer);
          resolve(m);
        },
        reject: (e: unknown) => {
          clearTimeout(timer);
          reject(e);
        },
      };
      this.#waiters.add(waiter);
      this.post(message, transfer);
    });
  }

  /** Asks the Worker to stop (it may flush), then terminates it. */
  async stop(graceMs = 2000): Promise<void> {
    if (!this.#error) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        this.request({ type: "stop" }, (m) => m.type === "stopped").catch(() => {}),
        new Promise((r) => (timer = setTimeout(r, graceMs))),
      ]);
      clearTimeout(timer);
    }
    this.#worker.terminate();
  }
}

export interface NetPortSink {
  openPort(port: MessagePort): void;
}

export type NetWorkerAttachment = NetAttachment & NetPortSink & { readonly worker: DeviceWorker };

/** Net device served by a Worker (webpod-net); also forwards page-initiated connections. */
export function netWorker(url: string, options: DeviceWorkerOptions & { mac?: string; init?: Record<string, unknown> } = {}): NetWorkerAttachment {
  const worker = new DeviceWorker(url, options);
  const mac = options.mac ?? "52:54:00:12:34:56";
  return {
    worker,
    mac,
    async attach(rings: DeviceRings) {
      await worker.request({ type: "attach", ...options.init, ...rings, mac }, (m) => m.type === "ready");
    },
    openPort(port: MessagePort) {
      worker.post({ type: "inbound", port }, [port]);
    },
    detach: () => worker.stop(),
  };
}

export interface FsVolumeDevice {
  serial: string;
  sizeBytes: number;
  readOnly: boolean;
}

/**
 * Block devices served by one FS Worker (webpod-fs PodVolumes + BlkServer). `init` is sent first;
 * the Worker answers with the volumes it serves, which become the engine's blk devices.
 */
export async function fsWorker(url: string, init: Record<string, unknown>, options: DeviceWorkerOptions = {}): Promise<BlockAttachment[]> {
  const worker = new DeviceWorker(url, options);
  let volumes: FsVolumeDevice[];
  try {
    const reply = await worker.request({ type: "init", ...init }, (m) => m.type === "volumes");
    volumes = reply.devices as FsVolumeDevice[];
  } catch (e) {
    await worker.stop(0);
    throw e;
  }
  let attached = 0;
  return volumes.map((v) => ({
    serial: v.serial,
    sizeBytes: v.sizeBytes,
    readOnly: v.readOnly,
    async attach(rings: DeviceRings) {
      await worker.request({ type: "attach", serial: v.serial, ...rings }, (m) => m.type === "ready" && m.serial === v.serial);
      attached++;
    },
    // One Worker serves all volumes: stop it with the last one.
    detach: () => (--attached <= 0 ? worker.stop() : Promise.resolve()),
  }));
}
