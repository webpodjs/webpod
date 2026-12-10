import { RingConsumer, RingProducer, type WaitOptions, waitReadable, waitWritable } from "./ring.js";

/** A ring inside a shared buffer (usually the engine's wasm memory). */
export interface RingRef {
  buffer: SharedArrayBuffer;
  byteOffset: number;
}

export interface ByteChannel {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
}

export interface RingByteChannel extends ByteChannel {
  /** Ends both directions (the peer is gone): pending reads see EOF, writes are dropped. */
  close(): void;
}

/**
 * A byte stream over a ring pair (console, agent): ring message boundaries carry no meaning.
 * Reads drain the ring in batches; writes split into ring-sized messages and wait for room.
 */
export function ringByteChannel(toPeer: RingRef, fromPeer: RingRef, options: WaitOptions = {}): RingByteChannel {
  const producer = new RingProducer(toPeer.buffer, toPeer.byteOffset);
  const consumer = new RingConsumer(fromPeer.buffer, fromPeer.byteOffset);
  const max = producer.maxMessageLen;
  let closed = false;
  const readable = new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        if (closed || options.signal?.aborted) return controller.close();
        const batch = consumer.drain();
        if (batch.length > 0) {
          for (const m of batch) controller.enqueue(m);
          return;
        }
        await waitReadable(consumer, options);
      }
    },
    cancel() {
      closed = true;
    },
  });
  const writable = new WritableStream<Uint8Array>({
    async write(chunk) {
      for (let off = 0; off < chunk.length; off += max) {
        const part = chunk.subarray(off, off + max);
        while (!producer.tryPush(part)) {
          if (closed || options.signal?.aborted) return;
          await waitWritable(producer, part.length, options);
        }
      }
    },
    close() {
      closed = true;
    },
    abort() {
      closed = true;
    },
  });
  return {
    readable,
    writable,
    close() {
      closed = true;
    },
  };
}

/** The subset of `Worker` the pump needs (node worker_threads in tests). */
export interface PumpWorker {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  terminate(): void;
  onmessage: ((event: { data: any }) => void) | null;
}

/**
 * Byte channels whose rings are pumped by a dedicated Worker (dist/host/pump-worker.js), so the
 * guest keeps its I/O speed while the page is hidden; the page only exchanges messages with it.
 */
export class PumpChannels {
  readonly #worker: PumpWorker;
  /** The engine's memory the Worker has: an open's own the first time only (DeviceWorker.engineMemory). */
  #memory: SharedArrayBuffer | undefined;
  readonly #handlers = new Map<string, (m: { type: string; chunks?: ArrayBuffer[]; seq?: number; message?: string }) => void>();

  constructor(worker: PumpWorker) {
    this.#worker = worker;
    worker.onmessage = ({ data }) => {
      if (data.type === "stopped") this.#stopped?.();
      else this.#handlers.get(data.id)?.(data);
    };
  }

  open(id: string, memory: SharedArrayBuffer, toEngine: number, fromEngine: number): RingByteChannel {
    this.#worker.postMessage({ type: "open", id, ...(memory === this.#memory ? {} : { memory }), toEngine, fromEngine });
    this.#memory = memory;
    return this.#channel(id);
  }

  /**
   * The streams of an opened ring pair. Not made in open: their closures would keep its scope, the engine's memory with
   * it (JavaScriptCore keeps its arguments), as long as the streams live, which can be longer than the engine.
   */
  #channel(id: string): RingByteChannel {
    const worker = this.#worker;
    let closed = false;
    let error: Error | undefined;
    let onData: ((chunks: ArrayBuffer[] | null) => void) | undefined;
    const written = new Map<number, () => void>();
    let seq = 0;
    const end = () => {
      closed = true;
      onData?.(null);
      for (const w of written.values()) w();
      written.clear();
    };
    this.#handlers.set(id, (m) => {
      if (m.type === "data") onData?.(m.chunks ?? []);
      else if (m.type === "written") {
        written.get(m.seq!)?.();
        written.delete(m.seq!);
      } else if (m.type === "error") {
        error = new Error(m.message);
        end();
      }
    });
    const readable = new ReadableStream<Uint8Array>(
      {
        pull: (controller) =>
          new Promise<void>((resolve) => {
            if (closed) {
              if (error) controller.error(error);
              else controller.close();
              return resolve();
            }
            onData = (chunks) => {
              onData = undefined;
              if (chunks === null) {
                if (error) controller.error(error);
                else controller.close();
              } else for (const c of chunks) controller.enqueue(new Uint8Array(c));
              resolve();
            };
            worker.postMessage({ type: "demand", id });
          }),
        cancel: () => {
          worker.postMessage({ type: "close", id });
          end();
        },
      },
      { highWaterMark: 0 },
    );
    const writable = new WritableStream<Uint8Array>({
      write: (chunk) =>
        new Promise<void>((resolve) => {
          if (closed) return resolve();
          const s = seq++;
          written.set(s, resolve);
          const data = chunk.slice().buffer as ArrayBuffer;
          worker.postMessage({ type: "write", id, seq: s, data }, [data]);
        }),
      close: () => undefined,
      abort: () => {
        worker.postMessage({ type: "close", id });
        end();
      },
    });
    return {
      readable,
      writable,
      close: () => {
        worker.postMessage({ type: "close", id });
        end();
      },
    };
  }

  #stopped: (() => void) | undefined;

  /**
   * Stops the pump Worker: it settles its ring waits first (they have no timeout, and iOS 26 hung
   * `Worker.terminate()` while one was pending), then it is terminated, after at most 500 ms.
   */
  terminate(): void {
    if (this.#stopped) return;
    // (Its channels' streams can outlive it, and keep it: not the engine's memory with it.)
    this.#memory = undefined;
    const timer = setTimeout(() => this.#stopped?.(), 500);
    this.#stopped = () => {
      clearTimeout(timer);
      this.#stopped = () => {};
      this.#worker.terminate();
      // (WebKit kept a terminated Worker with its handler, which would keep this)
      this.#worker.onmessage = null;
      this.#handlers.clear();
    };
    this.#worker.postMessage({ type: "stop" });
  }
}
