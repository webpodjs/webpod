// A one-way byte pipe in a SharedArrayBuffer: stdin of a host process. The writer is asynchronous (the page's or
// a parent Worker's event loop), the reader blocks in Atomics.wait (a host node Worker reading fd 0); a WASI program's
// pipe (fd_pipe) writes with writeSync, blocking too.
// Layout: Uint32 [0] bytes written, [1] bytes read (both wrap at 2^32), [2] closed by the writer (1), or one end of file
// for the reader to take (2: a terminal's ^D, the SDK's PipeWriter.eof), [3] the reader gone (PipeReader.close); the
// data after 16 bytes.
// The data capacity is a power of two, so a position is (count & (capacity - 1)) across the wrap. A pipe may be a part
// of a larger buffer (at, length: a FIFO's in the pod's pool, fifo.js).
const HDR = 16;
// The realm's timer, taken when the module loads (in a host node Worker, before node replaces the global).
const realmSetTimeout = globalThis.setTimeout;
const sleep = (ms) => new Promise((r) => realmSetTimeout(r, ms));

const view = (sab, at = 0, length = sab.byteLength - at) => {
  const i = new Int32Array(sab, at, 4), d = new Uint8Array(sab, at + HDR, length - HDR), cap = d.length;
  if (!cap || cap & (cap - 1)) throw new RangeError("pipe capacity must be a power of two, got " + cap);
  return { i, d, cap, mask: cap - 1 };
};
const used = (i) => (Atomics.load(i, 0) - Atomics.load(i, 1)) >>> 0;

// Atomics.wait for a host node Worker. JavaScriptCore (WebKit) keeps a thread's heap access while it blocks
// in Atomics.wait, so a garbage collection of its heap cannot end meanwhile, and the page's GC helper threads (one
// fewer than the cores, shared by every Worker) wait with it. With a few Workers blocked in the middle of a
// collection none is left, and one that then waits for its own collection (a WebAssembly.Memory past JSC's 8 fast
// memories, a Worker's heap shutting down) waits for ever: vite dev never listened. On WebKit a long wait goes in
// slices of 100 ms with an ArrayBuffer in between: its extra memory report is where JSC lets this thread take its
// collection to the end (bench/webcontainers/jsc-gc-repro/). The engine's threads do the same
// in their futex waits (engines/qemu-wasm/webpod-pre.js). On WebKit a host process's Atomics.wait is this as well, the
// program's and in a napi-rs substitute's Web Worker threads (worker.js): emnapi's async work threads idle in a
// condition variable's Atomics.wait, and five substitutes in one process stopped every time. A notify between
// two slices finds no waiter (it returns 0): one that leaves the value as it was wakes the wait only at the next notify
// or its timeout. Libraries change the value before they notify (emnapi, synckit, sync-message-port).
// A wait of SLICE_MS or less is one slice, and a program may wait so in a loop: @pnpm/wasm's threads wait 100 ms at a
// time for their supervisor's answers, so their collections did not end either, and the supervisor's instantiation of
// zlib's wasm (the update check's gzip) waited 50 s for its own. So a short wait that timed out lets a
// collection go on too, at most every SHORT_GC_MS.
const SLICE_MS = 100, SHORT_GC_MS = 50;
const ua = globalThis.navigator?.userAgent ?? "";
export const isWebKit = /AppleWebKit\//.test(ua) && !/(Chrome|Chromium|Edg)\//.test(ua);
// The realm's, taken when the module loads: on WebKit a host process's Atomics.wait is waitGC itself (worker.js), and a
// program may replace performance.
const realWait = Atomics.wait, now = performance.now.bind(performance);
const litter = new Array(8);
let litterAt = 0, shortGCAt = -Infinity;
/** Lets a garbage collection of this thread's heap that waits for the thread go on (WebKit; see waitGC). */
export const letGCRun = () => { litter[litterAt++ & 7] = new ArrayBuffer(4096); };
/**
 * Atomics.wait; on WebKit in slices with letGCRun between them, "ok" when the value changed between two slices, and
 * letGCRun after a short one that timed out (at most every SHORT_GC_MS).
 */
export function waitGC(ta, index, value, ms = Infinity) {
  if (Number.isNaN(ms)) ms = Infinity;
  if (!isWebKit) return realWait(ta, index, value, ms);
  if (!(ms > SLICE_MS)) {
    const r = realWait(ta, index, value, ms);
    if (r === "timed-out") { const t = now(); if (t - shortGCAt >= SHORT_GC_MS) { shortGCAt = t; letGCRun(); } }
    return r;
  }
  const end = now() + ms;
  let r = realWait(ta, index, value, SLICE_MS);
  for (let left; r === "timed-out" && (left = end - now()) > 0; ) {
    letGCRun();
    r = realWait(ta, index, value, Math.min(SLICE_MS, left));
    if (r === "not-equal") r = "ok";
  }
  return r;
}
/** Atomics.wait as waitGC (its timeout as Atomics.wait reads it): what a host process has as Atomics.wait on WebKit. */
export const atomicsWaitGC = function wait(typedArray, index, value, timeout) { return waitGC(typedArray, index, value, timeout === undefined ? Infinity : Number(timeout)); };

// A WASIX program's thread (wasi-worker.js): its signals, looked at after each wait of a pipe's reader or writer
// here, in slices of HOOK_SLICE_MS while it is set; the hook may end the wait by throwing (EINTR). Not set elsewhere.
const HOOK_SLICE_MS = 50;
// The writer's close leaves [0] as it was, which a reader waits on (the reader's close [1], which a writer waits on): a
// reader that looked at the flag just before the close and waits just after its notify slept for good (Chromium's
// wasi-stdin-children, a child's stdin ended right after its last write; 26 in 20000 such ends in node). So a wait is
// in slices of CLOSE_SLICE_MS, the flag looked at again after each.
const CLOSE_SLICE_MS = 100;
let waitHook = null;
export const setWaitHook = (fn) => { waitHook = fn; };

export class PipeReader {
  constructor(sab, at, length) { Object.assign(this, view(sab, at, length)); }
  available() { return used(this.i); }
  closed() { return Atomics.load(this.i, 2) !== 0; }
  /** Waits until data or EOF, at most ms (Infinity: no limit; with a hook, one slice); true if readable now. */
  wait(ms) {
    for (const end = now() + ms; ; ) {
      const w = Atomics.load(this.i, 0);
      if (this.available() > 0 || this.closed()) return true;
      const left = end - now();
      if (left <= 0) return false;
      waitGC(this.i, 0, w, Math.min(left, waitHook ? HOOK_SLICE_MS : CLOSE_SLICE_MS));
      if (waitHook) { waitHook(); return this.available() > 0 || this.closed(); }
      if (isWebKit) letGCRun();
    }
  }
  /** Reads into buf; blocks unless nonblock. Returns bytes read, 0 at EOF, -1 when it would block. */
  read(buf, nonblock = false) {
    for (;;) {
      const n = this.available();
      if (n > 0) {
        const r = Atomics.load(this.i, 1) >>> 0, k = Math.min(n, buf.length);
        for (let j = 0; j < k; j++) buf[j] = this.d[(r + j) & this.mask];
        Atomics.store(this.i, 1, (r + k) | 0);
        Atomics.notify(this.i, 1);
        return k;
      }
      // Closed: EOF unless the writer's last bytes came in after the look above (it writes before it closes). One end of
      // file (2) is taken: the next read waits again.
      if (this.closed()) { if (this.available() > 0) continue; Atomics.compareExchange(this.i, 2, 2, 0); return 0; }
      if (nonblock) return -1;
      if (this.onLongWait) { for (let s = 5; !this.wait(5000); s += 5) this.onLongWait(s); } else this.wait(Infinity);
    }
  }
  /** Copies up to buf.length bytes from offset bytes on into buf, leaving them there (a socket's MSG_PEEK). */
  peek(buf, offset = 0) {
    const n = Math.max(0, Math.min(this.available() - offset, buf.length)), r = (Atomics.load(this.i, 1) + offset) >>> 0;
    for (let j = 0; j < n; j++) buf[j] = this.d[(r + j) & this.mask];
    return n;
  }
  /** Takes n bytes (at most what there is) without copying them: a datagram's record, read or dropped. */
  skip(n) {
    const k = Math.min(n, this.available());
    Atomics.store(this.i, 1, (Atomics.load(this.i, 1) + k) | 0);
    Atomics.notify(this.i, 1);
    return k;
  }
  /** The reader is gone: a writeSync after it fails (EPIPE), one that waits for room wakes. */
  close() { Atomics.store(this.i, 3, 1); Atomics.notify(this.i, 1); }
  /** Whether close() was called (by this end's holder). */
  gone() { return Atomics.load(this.i, 3) !== 0; }
}

export class PipeWriter {
  constructor(sab, at, length) { Object.assign(this, view(sab, at, length)); }
  /** A new pipe's buffer; capacity is rounded up to a power of two. */
  static create(capacity = 1 << 20) {
    let cap = 1;
    while (cap < capacity) cap *= 2;
    return new SharedArrayBuffer(HDR + cap);
  }
  /** Writes all of data, waiting (asynchronously) for room. */
  async write(data) {
    let o = 0;
    while (o < data.length) {
      const r = Atomics.load(this.i, 1), w = Atomics.load(this.i, 0) >>> 0, free = this.cap - used(this.i);
      if (free === 0) {
        // Raced by a short sleep: WebKit sometimes never settles a waitAsync, notified or timed out.
        const x = Atomics.waitAsync(this.i, 1, r, 50);
        if (x.async) await Promise.race([x.value, sleep(20)]);
        continue;
      }
      const k = Math.min(free, data.length - o);
      for (let j = 0; j < k; j++) this.d[(w + j) & this.mask] = data[o + j];
      Atomics.store(this.i, 0, (w + k) | 0);
      Atomics.notify(this.i, 0);
      o += k;
    }
  }
  /** EOF for the reader once it has read what was written. */
  close() { Atomics.store(this.i, 2, 1); Atomics.add(this.i, 0, 0); Atomics.notify(this.i, 0); }
  /** Bytes it can take now. */
  free() { return this.cap - used(this.i); }
  readerClosed() { return Atomics.load(this.i, 3) !== 0; }
  /** Waits until there is room or the reader is gone, at most ms (with a hook, one slice); true if a write would not wait now. */
  waitRoom(ms) {
    for (const end = now() + ms; ; ) {
      const r = Atomics.load(this.i, 1);
      if (this.free() > 0 || this.readerClosed()) return true;
      const left = end - now();
      if (left <= 0) return false;
      waitGC(this.i, 1, r, Math.min(left, waitHook ? HOOK_SLICE_MS : CLOSE_SLICE_MS));
      if (waitHook) { waitHook(); return this.free() > 0 || this.readerClosed(); }
      if (isWebKit) letGCRun();
    }
  }
  /**
   * Writes data from this thread (a WASI program's write): all of it, waiting for room, or with nonblock what fits.
   * The bytes written; -1 when nonblock found no room, -2 when the reader is gone (EPIPE) before any was written.
   */
  writeSync(data, nonblock = false) {
    let o = 0;
    while (o < data.length) {
      if (this.readerClosed()) return o > 0 ? o : -2;
      const w = Atomics.load(this.i, 0) >>> 0, free = this.free();
      if (free === 0) {
        if (nonblock) return o > 0 ? o : -1;
        // In slices: the reader's close leaves [1] as it was (a notify between two of waitGC's slices finds no one). A
        // wait the hook ends after some bytes went: those (a short write).
        try { this.waitRoom(100); } catch (e) { if (o > 0) return o; throw e; }
        continue;
      }
      const k = Math.min(free, data.length - o);
      for (let j = 0; j < k; j++) this.d[(w + j) & this.mask] = data[o + j];
      Atomics.store(this.i, 0, (w + k) | 0);
      Atomics.notify(this.i, 0);
      o += k;
    }
    return o;
  }
}
