/**
 * A one-way byte pipe in a SharedArrayBuffer (stdin of host processes): the writer is asynchronous
 * (the page's event loop), the reader a host process blocked in `Atomics.wait`. Same layout as
 * @webpodjs/host-exec's reader: Int32 [0] bytes written, [1] bytes read (both wrap at 2^32),
 * [2] closed (1), or one end of file for the reader to take (2: a terminal's ^D); data after 16 bytes. The capacity is a power of two so the counters wrap cleanly.
 */
const HDR = 16;

export function createPipe(capacity = 1 << 16): SharedArrayBuffer {
  if (capacity < 1 || (capacity & (capacity - 1)) !== 0) throw new RangeError(`pipe capacity must be a power of two: ${capacity}`);
  return new SharedArrayBuffer(HDR + capacity);
}

class PipeEnd {
  protected readonly i: Int32Array;
  protected readonly d: Uint8Array;
  protected readonly mask: number;
  constructor(sab: SharedArrayBuffer) {
    this.i = new Int32Array(sab, 0, 4);
    this.d = new Uint8Array(sab, HDR);
    this.mask = this.d.length - 1;
  }
  /** Bytes written and not read yet. */
  available(): number {
    return (Atomics.load(this.i, 0) - Atomics.load(this.i, 1)) >>> 0;
  }
  closed(): boolean {
    return Atomics.load(this.i, 2) !== 0;
  }
}

export class PipeWriter extends PipeEnd {
  /** Writes all of `data`, waiting for the reader to make room. Rejects with EPIPE once closed. */
  async write(data: Uint8Array): Promise<void> {
    let o = 0;
    while (o < data.length) {
      if (Atomics.load(this.i, 2) === 1) throw Object.assign(new Error("EPIPE: pipe closed"), { code: "EPIPE" });
      const w = Atomics.load(this.i, 0);
      const r = Atomics.load(this.i, 1);
      const free = this.d.length - ((w - r) >>> 0);
      if (free === 0) {
        // A short poll: Atomics.waitAsync stalls Worker startup in node (worker_threads), and a
        // full pipe only waits for the reader's next read.
        await new Promise((res) => setTimeout(res, 1));
        continue;
      }
      const k = Math.min(free, data.length - o);
      for (let j = 0; j < k; j++) this.d[(w + j) & this.mask] = data[o + j];
      Atomics.store(this.i, 0, (w + k) | 0);
      Atomics.notify(this.i, 0);
      o += k;
    }
  }

  /**
   * One end of file: the reader's next read that finds nothing returns 0 once, and reads on after it (a terminal's ^D).
   * False when the pipe is closed or one is pending already.
   */
  eof(): boolean {
    const ok = Atomics.compareExchange(this.i, 2, 0, 2) === 0;
    if (ok) Atomics.notify(this.i, 0);
    return ok;
  }

  /** An end of file the reader has not taken yet. */
  eofPending(): boolean {
    return Atomics.load(this.i, 2) === 2;
  }

  /** End of input: the reader sees EOF once it has read what is buffered. */
  close(): void {
    Atomics.store(this.i, 2, 1);
    Atomics.notify(this.i, 0);
  }
}

export class PipeReader extends PipeEnd {
  /** Reads into `buf`: bytes read, 0 at EOF, -1 when nothing is there and `block` is false. */
  read(buf: Uint8Array, block = true): number {
    for (;;) {
      const w = Atomics.load(this.i, 0);
      const r = Atomics.load(this.i, 1);
      const n = (w - r) >>> 0;
      if (n > 0) {
        const k = Math.min(n, buf.length);
        for (let j = 0; j < k; j++) buf[j] = this.d[(r + j) & this.mask];
        Atomics.store(this.i, 1, (r + k) | 0);
        Atomics.notify(this.i, 1);
        return k;
      }
      // Closed: EOF unless the writer's last bytes came in after the look above (it writes before it closes).
      if (this.closed()) {
        if (this.available() > 0) continue;
        // (one end of file, eof(): taken)
        Atomics.compareExchange(this.i, 2, 2, 0);
        return 0;
      }
      if (!block) return -1;
      Atomics.wait(this.i, 0, w, 1000);
    }
  }
}
