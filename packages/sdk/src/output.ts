// A process's output stream until it is read: a pull stream (highWaterMark 0) that tells its producer, chunk by
// chunk, when it may write more (each chunk's took). The guest agent's processes and host processes (a pipe's:
// "hold") take that as their flow control; pod.spawn's streams ("drop") do not hold a process nothing reads.

type Chunk = { data: Uint8Array; took: (() => void) | undefined };

export interface ProcessOutputOptions {
  /** Bytes queued for the reader before a chunk's took waits for the reader. Default 0: each took once it is read. */
  limit?: number;
  /**
   * The stream without a reader (not locked: no getReader, for await, pipeTo, Response, or released): "hold" (a pipe's,
   * the default) as with one; "drop" (pod.spawn's) takes every chunk at once and keeps the last limit bytes, the oldest
   * dropped (counted in dropped).
   */
  unread?: "hold" | "drop";
  /** Called at the first drop past the limit (not at a cancel's). */
  onDrop?: () => void;
}

/**
 * When a "drop" stream whose reader holds its producer back looks whether it still has one (a releaseLock is no event):
 * after RELOOK_MS, then twice as long each time up to RELOOK_MAX_MS while the reader does not read.
 */
const RELOOK_MS = 250;
const RELOOK_MAX_MS = 2000;

export class ProcessOutput {
  readonly stream: ReadableStream<Uint8Array>;
  /** Bytes it discarded: past limit with nothing reading it ("drop"), and what came after its reader cancelled. */
  dropped = 0;
  readonly #limit: number;
  readonly #drop: boolean;
  #onDrop: (() => void) | undefined;
  /** The queue: from #head on (shifted by moving #head, compacted from time to time). */
  #chunks: Chunk[] = [];
  #head = 0;
  #bytes = 0;
  /** Queued chunks from the head whose took ran, and their bytes. */
  #taken = 0;
  #takenBytes = 0;
  #ended = false;
  #error: unknown;
  #cancelled = false;
  #wake: (() => void) | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #relookMs = RELOOK_MS;

  constructor(options: ProcessOutputOptions = {}) {
    this.#limit = options.limit ?? 0;
    this.#drop = options.unread === "drop";
    this.#onDrop = options.onDrop;
    this.stream = new ReadableStream<Uint8Array>(
      {
        pull: async (controller) => {
          while (this.#head === this.#chunks.length && !this.#ended) await new Promise<void>((r) => (this.#wake = r));
          if (this.#cancelled) return;
          const c = this.#shift();
          if (c) {
            controller.enqueue(c.data);
            this.#relookMs = RELOOK_MS;
            this.#settle();
          } else if (this.#error !== undefined) controller.error(this.#error);
          else controller.close();
        },
        cancel: () => {
          this.#cancelled = true;
          for (let c = this.#shift(); c; c = this.#shift()) this.dropped += c.data.length;
        },
      },
      { highWaterMark: 0 },
    );
  }

  /** A chunk the process wrote; took runs once it may write more (at once while nothing reads a "drop" stream). */
  push(data: Uint8Array, took?: () => void): void {
    if (this.#cancelled || this.#ended || data.length === 0) {
      if (this.#cancelled) this.dropped += data.length;
      took?.();
      return;
    }
    this.#chunks.push({ data, took });
    this.#bytes += data.length;
    this.#settle();
    const wake = this.#wake;
    this.#wake = undefined;
    wake?.();
  }

  /** No more output: the reader gets what is queued, then the end (or error). */
  end(error?: unknown): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#error = error;
    const wake = this.#wake;
    this.#wake = undefined;
    wake?.();
  }

  /** The head chunk, out of the queue (its took run if it had not). */
  #shift(): Chunk | undefined {
    if (this.#head === this.#chunks.length) return undefined;
    const c = this.#chunks[this.#head++];
    if (this.#head === this.#chunks.length) {
      this.#chunks = [];
      this.#head = 0;
    } else if (this.#head >= 1024 && this.#head * 2 >= this.#chunks.length) {
      this.#chunks = this.#chunks.slice(this.#head);
      this.#head = 0;
    }
    this.#bytes -= c.data.length;
    if (this.#taken > 0) {
      this.#taken--;
      this.#takenBytes -= c.data.length;
    }
    const took = c.took;
    c.took = undefined;
    took?.();
    return c;
  }

  /** Runs the took of queued chunks, in order, while those taken are fewer than limit bytes. */
  #take(limit: number): void {
    while (this.#head + this.#taken < this.#chunks.length && this.#takenBytes < limit) {
      const c = this.#chunks[this.#head + this.#taken++];
      this.#takenBytes += c.data.length;
      const took = c.took;
      c.took = undefined;
      took?.();
    }
  }

  #settle(): void {
    if (this.#cancelled) return;
    if (this.#drop && !this.stream.locked) {
      // Nothing reads it: the process goes on, the last limit bytes stay.
      this.#take(Infinity);
      let over = this.#bytes - this.#limit;
      if (over <= 0) return;
      while (over > 0) {
        const c = this.#chunks[this.#head];
        if (c.data.length <= over) {
          over -= c.data.length;
          this.dropped += c.data.length;
          this.#shift();
        } else {
          c.data = c.data.subarray(over);
          this.#bytes -= over;
          this.#takenBytes -= over;
          this.dropped += over;
          over = 0;
        }
      }
      const onDrop = this.#onDrop;
      this.#onDrop = undefined;
      onDrop?.();
      return;
    }
    // A reader (or a pipe's stream): the process goes on while less than limit is not read.
    this.#take(this.#limit);
    if (this.#drop && this.#head + this.#taken < this.#chunks.length) this.#relook();
  }

  #relook(): void {
    if (this.#timer !== undefined) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#relookMs = Math.min(this.#relookMs * 2, RELOOK_MAX_MS);
      this.#settle();
    }, this.#relookMs);
    (this.#timer as { unref?: () => void }).unref?.();
  }
}
