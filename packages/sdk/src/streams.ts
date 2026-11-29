// ReadableStream async iteration without relying on the platform: iOS Safari (18.6, 26.0) has no
// ReadableStream.prototype[Symbol.asyncIterator],.values() or ReadableStream.from.

/**
 * Iterates a stream's chunks: `for await (const c of iterate(stream))`. Breaking out of the loop
 * cancels the stream and releases its reader, like native iteration (`preventCancel` keeps it open).
 */
export function iterate<T>(stream: ReadableStream<T>, options: { preventCancel?: boolean } = {}): AsyncIterableIterator<T> {
  const reader = stream.getReader();
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    reader.releaseLock();
  };
  return {
    async next(): Promise<IteratorResult<T>> {
      if (finished) return { done: true, value: undefined };
      try {
        const r = await reader.read();
        if (r.done) finish();
        return r.done ? { done: true, value: undefined } : { done: false, value: r.value };
      } catch (e) {
        finish();
        throw e;
      }
    },
    async return(value?: unknown): Promise<IteratorResult<T>> {
      if (!finished) {
        if (!options.preventCancel) await reader.cancel(value).catch(() => {});
        finish();
      }
      return { done: true, value: undefined };
    },
    [Symbol.asyncIterator]() {
      return this;
    },
  };
}

type IterableStream<T> = ReadableStream<T> & AsyncIterable<T>;

/**
 * Makes `for await (const c of stream)` work on this stream instance where the platform lacks it
 * (adds `[Symbol.asyncIterator]` and `values()` to the instance only, never to the prototype).
 */
export function withAsyncIterator<T>(stream: ReadableStream<T>): IterableStream<T> {
  const s = stream as IterableStream<T> & { values?: unknown };
  if (typeof s[Symbol.asyncIterator] !== "function") {
    const values = (options?: { preventCancel?: boolean }) => iterate(stream, options);
    Object.defineProperty(s, Symbol.asyncIterator, { value: values, configurable: true, writable: true });
    if (typeof s.values !== "function") Object.defineProperty(s, "values", { value: values, configurable: true, writable: true });
  }
  return s;
}
