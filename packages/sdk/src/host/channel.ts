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
        if (closed) return controller.close();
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
          if (closed) return;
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
