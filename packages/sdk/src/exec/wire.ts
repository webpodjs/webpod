// Wire helpers of the execution-origin control channel (exec/client.ts <-> exec/frame.ts): errors
// as plain objects, byte streams over a MessagePort of their own (browsers do not all transfer
// ReadableStreams: WebKit does not), and a small request/reply layer.
import { WebPodError, type WebPodErrorCode } from "../errors.js";

export interface WireError {
  name: string;
  code?: string;
  message: string;
}

export function toWireError(e: unknown): WireError {
  if (e instanceof WebPodError) return { name: e.name, code: e.code, message: e.message.startsWith(`${e.code}: `) ? e.message.slice(e.code.length + 2) : e.message };
  if (e instanceof Error) return { name: e.name, message: e.message };
  return { name: "Error", message: String(e) };
}

export function fromWireError(w: WireError): Error {
  if (w.code) return new WebPodError(w.code as WebPodErrorCode, w.message);
  const e = new Error(w.message);
  e.name = w.name;
  return e;
}

/** A copy that owns its buffer: transferable, and the producer may reuse its own. */
function own(chunk: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(chunk) as Uint8Array<ArrayBuffer>;
}

/** Chunks the consumer asks for at a time: enough to keep a pipe busy, bounded memory. */
const WINDOW = 16;

type StreamMsg = { t: "data"; chunk: Uint8Array } | { t: "end" } | { t: "error"; error: WireError } | { t: "pull"; n: number } | { t: "cancel"; reason?: string } | { t: "ack" } | { t: "close" } | { t: "closed" } | { t: "abort"; reason?: string };

/** Producer end: sends `readable`'s chunks over `port` as the other end asks for them. */
export function readableToPort(readable: ReadableStream<Uint8Array>, port: MessagePort): void {
  const reader = readable.getReader();
  let credit = 0;
  let running = false;
  let done = false;
  const finish = () => {
    done = true;
    port.onmessage = null;
    port.close();
  };
  const pump = async () => {
    if (running || done) return;
    running = true;
    try {
      while (credit > 0 && !done) {
        const { done: end, value } = await reader.read();
        if (done) return;
        if (end) {
          port.postMessage({ t: "end" });
          return finish();
        }
        if (!value || value.length === 0) continue;
        credit--;
        const chunk = own(value);
        port.postMessage({ t: "data", chunk }, [chunk.buffer]);
      }
    } catch (e) {
      if (!done) {
        port.postMessage({ t: "error", error: toWireError(e) });
        finish();
      }
    } finally {
      running = false;
    }
  };
  port.onmessage = (e: MessageEvent<StreamMsg>) => {
    const m = e.data;
    if (m?.t === "pull") {
      credit += Math.max(0, Math.min(WINDOW, Number(m.n) || 0));
      void pump();
    } else if (m?.t === "cancel") {
      finish();
      void reader.cancel(m.reason).catch(() => {});
    }
  };
}

/**
 * Streams and calls that end when their channel does (the frame went away): `fail` errors them
 * all. Each one removes itself once it is over.
 */
export type Lifetime = Set<(error: Error) => void>;

/** Consumer end of readableToPort. */
export function readableFromPort(port: MessagePort, lifetime?: Lifetime): ReadableStream<Uint8Array> {
  let outstanding = 0;
  let wake: (() => void) | null = null;
  let settled = false;
  let fail: ((error: Error) => void) | undefined;
  const over = () => {
    settled = true;
    if (fail) lifetime?.delete(fail);
    port.close();
    wake?.();
    wake = null;
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      fail = (error) => {
        if (settled) return;
        over();
        controller.error(error);
      };
      lifetime?.add(fail);
      port.onmessage = (e: MessageEvent<StreamMsg>) => {
        const m = e.data;
        if (settled) return;
        if (m?.t === "data") {
          outstanding--;
          controller.enqueue(m.chunk);
        } else if (m?.t === "end") {
          over();
          controller.close();
        } else if (m?.t === "error") {
          over();
          controller.error(fromWireError(m.error));
        } else return;
        wake?.();
        wake = null;
      };
      outstanding = WINDOW;
      port.postMessage({ t: "pull", n: WINDOW });
    },
    pull() {
      if (settled) return;
      if (outstanding <= WINDOW / 2) {
        port.postMessage({ t: "pull", n: WINDOW - outstanding });
        outstanding = WINDOW;
      }
      // Resolves with the next message, so the stream does not call pull again meanwhile.
      return new Promise<void>((resolve) => (wake = resolve));
    },
    cancel(reason) {
      if (settled) return;
      port.postMessage({ t: "cancel", reason: reason === undefined ? undefined : String(reason) });
      over();
    },
  });
}

/** Writer end: a WritableStream whose chunks go over `port` to portToWritable. */
export function writableToPort(port: MessagePort, lifetime?: Lifetime): WritableStream<Uint8Array> {
  let inflight = 0;
  let waiting: { resolve: () => void; reject: (e: unknown) => void } | null = null;
  let closing: { resolve: () => void; reject: (e: unknown) => void } | null = null;
  let failed: Error | null = null;
  const fail = (error: Error) => {
    if (failed) return;
    failed = error;
    lifetime?.delete(fail);
    waiting?.reject(failed);
    closing?.reject(failed);
    waiting = closing = null;
    port.close();
  };
  lifetime?.add(fail);
  port.onmessage = (e: MessageEvent<StreamMsg>) => {
    const m = e.data;
    if (m?.t === "ack") {
      inflight--;
      if (waiting && inflight < WINDOW) {
        waiting.resolve();
        waiting = null;
      }
    } else if (m?.t === "closed") {
      lifetime?.delete(fail);
      closing?.resolve();
      closing = null;
      port.close();
    } else if (m?.t === "error") fail(fromWireError(m.error));
  };
  return new WritableStream<Uint8Array>({
    write(chunk) {
      if (failed) throw failed;
      if (!(chunk instanceof Uint8Array)) throw new WebPodError("EINVAL", "write Uint8Array chunks");
      const owned = own(chunk);
      inflight++;
      port.postMessage({ t: "data", chunk: owned }, [owned.buffer]);
      if (inflight < WINDOW) return;
      return new Promise<void>((resolve, reject) => (waiting = { resolve, reject }));
    },
    close() {
      if (failed) throw failed;
      return new Promise<void>((resolve, reject) => {
        closing = { resolve, reject };
        port.postMessage({ t: "close" });
      });
    },
    abort(reason) {
      lifetime?.delete(fail);
      if (failed) return;
      port.postMessage({ t: "abort", reason: reason === undefined ? undefined : String(reason) });
      port.close();
    },
  });
}

/** Reader end of writableToPort: writes what arrives to `writable`, in order. */
export function portToWritable(port: MessagePort, writable: WritableStream<Uint8Array>): void {
  const writer = writable.getWriter();
  let chain = Promise.resolve();
  let failed = false;
  const fail = (e: unknown) => {
    if (failed) return;
    failed = true;
    port.postMessage({ t: "error", error: toWireError(e) });
    port.close();
  };
  port.onmessage = (e: MessageEvent<StreamMsg>) => {
    const m = e.data;
    if (failed) return;
    if (m?.t === "data") {
      const chunk = m.chunk;
      chain = chain.then(() => writer.write(chunk)).then(() => port.postMessage({ t: "ack" }), fail);
    } else if (m?.t === "close") {
      chain = chain.then(() => writer.close()).then(() => {
        port.postMessage({ t: "closed" });
        port.close();
      }, fail);
    } else if (m?.t === "abort") {
      failed = true;
      port.close();
      void chain.then(() => writer.abort(m.reason)).catch(() => {});
    }
  };
}

type Call = { id: number; op: string; args: unknown[] };
type Reply = { id: number; ok: true; value: unknown } | { id: number; ok: false; error: WireError };
export type Handler = (args: unknown[], ports: readonly MessagePort[]) => unknown;
/** What a handler returns to send transferables with its value. */
export class WithTransfer {
  constructor(
    readonly value: unknown,
    readonly transfer: Transferable[],
  ) {}
}

/**
 * Requests and replies over one MessagePort, plus one-way events. Only ops in `handlers` are
 * served: an unknown op is answered with an error, never looked up anywhere else.
 */
export class Rpc {
  #next = 1;
  readonly #pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>();
  #closed: Error | null = null;

  constructor(
    readonly port: MessagePort,
    readonly handlers: Record<string, Handler>,
    readonly onEvent: (event: { ev: string; [k: string]: unknown }) => void = () => {},
  ) {
    port.onmessage = (e: MessageEvent) => this.#receive(e.data, e.ports);
  }

  call<T = unknown>(op: string, args: unknown[] = [], transfer: Transferable[] = []): Promise<T> {
    if (this.#closed) return Promise.reject(this.#closed);
    const id = this.#next++;
    return new Promise<T>((resolve, reject) => {
      this.#pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.port.postMessage({ id, op, args } satisfies Call, transfer);
    });
  }

  emit(ev: string, fields: Record<string, unknown> = {}, transfer: Transferable[] = []): void {
    if (!this.#closed) this.port.postMessage({ ...fields, ev }, transfer);
  }

  /** Fails every pending and later call with `error`. */
  close(error: Error): void {
    if (this.#closed) return;
    this.#closed = error;
    for (const p of this.#pending.values()) p.reject(error);
    this.#pending.clear();
    this.port.onmessage = null;
    this.port.close();
  }

  get closed(): Error | null {
    return this.#closed;
  }

  #receive(m: unknown, ports: readonly MessagePort[]): void {
    if (!m || typeof m !== "object") return;
    const msg = m as Partial<Call & Reply & { ev: string }>;
    if (typeof msg.ev === "string") return this.onEvent(msg as { ev: string });
    if (typeof msg.id !== "number") return;
    if (typeof msg.op === "string") return void this.#serve(msg as Call, ports);
    const p = this.#pending.get(msg.id);
    if (!p) return;
    this.#pending.delete(msg.id);
    const r = msg as Reply;
    if (r.ok) p.resolve(r.value);
    else p.reject(fromWireError(r.error));
  }

  async #serve({ id, op, args }: Call, ports: readonly MessagePort[]): Promise<void> {
    const handler = Object.hasOwn(this.handlers, op) ? this.handlers[op] : undefined;
    try {
      if (!handler) throw new WebPodError("PROTOCOL", `unknown op ${op}`);
      const result = await handler(Array.isArray(args) ? args : [], ports);
      if (this.#closed) return;
      if (result instanceof WithTransfer) this.port.postMessage({ id, ok: true, value: result.value } satisfies Reply, result.transfer);
      else this.port.postMessage({ id, ok: true, value: result } satisfies Reply);
    } catch (e) {
      if (!this.#closed) this.port.postMessage({ id, ok: false, error: toWireError(e) } satisfies Reply);
    }
  }
}
