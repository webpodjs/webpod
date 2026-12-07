// SPSC message ring over a SharedArrayBuffer, byte-compatible with webpod_abi::ring (docs/design/abi.md).
// Source of truth for every TS user (engine Worker, host Workers, SDK); the SDK build copies it.

export const RING_MAGIC = 0x47525057; // "WPRG"
export const RING_VERSION = 1;
export const RING_HEADER_SIZE = 256;
const HEAD = 64 / 4;
const TAIL = 128 / 4;
const CONSUMER_WAITING = 192 / 4;
const PRODUCER_WAITING = 196 / 4;
const PAD = 0xffffffff;
const MIN_CAPACITY = 64;
const MAX_CAPACITY = 1 << 30;

export class RingError extends Error {
  constructor(
    readonly kind: "corrupt" | "too-large" | "bad-header",
    message: string,
  ) {
    super(message);
    this.name = "RingError";
  }
}

const padded = (len: number) => (len + 3) & ~3;

/** Formats a ring with `capacity` data bytes (power of two, 64 B .. 1 GiB) at `byteOffset`. */
export function initRing(buffer: SharedArrayBuffer, byteOffset: number, capacity: number): void {
  if (capacity < MIN_CAPACITY || capacity > MAX_CAPACITY || (capacity & (capacity - 1)) !== 0) {
    throw new RingError("bad-header", `bad ring capacity ${capacity}`);
  }
  if (byteOffset % 64 !== 0 || byteOffset + RING_HEADER_SIZE + capacity > buffer.byteLength) {
    throw new RingError("bad-header", "ring region is misaligned or too small");
  }
  const words = new Int32Array(buffer, byteOffset, RING_HEADER_SIZE / 4);
  for (let i = 0; i < words.length; i++) Atomics.store(words, i, 0);
  Atomics.store(words, 2, capacity);
  Atomics.store(words, 1, RING_VERSION);
  Atomics.store(words, 0, RING_MAGIC | 0);
}

/** Allocates a SharedArrayBuffer holding one formatted ring (tests, host-owned rings). */
export function createRing(capacity: number): SharedArrayBuffer {
  const sab = new SharedArrayBuffer(RING_HEADER_SIZE + capacity);
  initRing(sab, 0, capacity);
  return sab;
}

class RingView {
  readonly words: Int32Array;
  readonly data: Uint8Array;
  readonly view: DataView;
  readonly capacity: number;

  constructor(
    readonly buffer: SharedArrayBuffer,
    byteOffset: number,
  ) {
    if (byteOffset % 64 !== 0) throw new RingError("bad-header", "ring region is not 64-byte aligned");
    if (buffer.byteLength < byteOffset + RING_HEADER_SIZE) throw new RingError("bad-header", "ring region is too small");
    this.words = new Int32Array(buffer, byteOffset, RING_HEADER_SIZE / 4);
    const magic = Atomics.load(this.words, 0) >>> 0;
    if (magic !== RING_MAGIC) throw new RingError("bad-header", `bad ring magic 0x${magic.toString(16)}`);
    const version = Atomics.load(this.words, 1);
    if (version !== RING_VERSION) throw new RingError("bad-header", `unsupported ring version ${version}`);
    const capacity = Atomics.load(this.words, 2) >>> 0;
    if (capacity < MIN_CAPACITY || capacity > MAX_CAPACITY || (capacity & (capacity - 1)) !== 0) {
      throw new RingError("bad-header", `bad ring capacity ${capacity}`);
    }
    if (buffer.byteLength < byteOffset + RING_HEADER_SIZE + capacity) throw new RingError("bad-header", "ring region is too small");
    this.capacity = capacity;
    this.data = new Uint8Array(buffer, byteOffset + RING_HEADER_SIZE, capacity);
    this.view = new DataView(buffer, byteOffset + RING_HEADER_SIZE, capacity);
  }

  get maxMessageLen(): number {
    return this.capacity / 2 - 4;
  }

  head(): number {
    return Atomics.load(this.words, HEAD) >>> 0;
  }

  tail(): number {
    return Atomics.load(this.words, TAIL) >>> 0;
  }

  off(pos: number): number {
    return pos & (this.capacity - 1);
  }
}

/** Producer half. Only one producer may exist per ring. */
export class RingProducer {
  readonly #r: RingView;
  #head: number;
  /** The tail read by the last reload in #fit(); waitTarget() must wait on this value, not a fresh one. */
  #seenTail = 0;

  /** Attaches to a formatted ring at `byteOffset` (e.g. inside the engine's wasm memory). */
  constructor(buffer: SharedArrayBuffer, byteOffset = 0) {
    this.#r = new RingView(buffer, byteOffset);
    this.#head = this.#r.head();
    this.#seenTail = this.#r.tail();
  }

  get maxMessageLen(): number {
    return this.#r.maxMessageLen;
  }

  /**
   * Room for a `len`-byte message: the skip to the start (0 if none), or -1 when full. Uses the
   * cached tail while it shows enough room (tail only grows, so the cache can only under-report
   * free space) and reloads it otherwise, or always when `fresh` (prepareWait).
   */
  #fit(len: number, fresh = false): number {
    const r = this.#r;
    if (len > r.maxMessageLen) throw new RingError("too-large", `message of ${len} bytes does not fit the ring`);
    if (!fresh) {
      const record = 4 + padded(len);
      const toEnd = r.capacity - r.off(this.#head);
      const skip = toEnd < record ? toEnd : 0;
      if (skip + record <= r.capacity - ((this.#head - this.#seenTail) >>> 0)) return skip;
    }
    const tail = r.tail();
    this.#seenTail = tail;
    const used = (this.#head - tail) >>> 0;
    if (used > r.capacity || tail % 4 !== 0) throw new RingError("corrupt", "ring corrupted by peer");
    const record = 4 + padded(len);
    const toEnd = r.capacity - r.off(this.#head);
    const skip = toEnd < record ? toEnd : 0;
    return skip + record > r.capacity - used ? -1 : skip;
  }

  /** Pushes `msg`, waiting (without blocking the thread) while the ring is full. */
  async pushAsync(msg: Uint8Array, options: WaitOptions = {}): Promise<void> {
    while (!this.tryPush(msg)) await waitWritable(this, msg.length, options);
  }

  /** Pushes one message; false when the ring is full. Wakes a sleeping consumer. */
  tryPush(msg: Uint8Array): boolean {
    const skip = this.#fit(msg.length);
    if (skip < 0) return false;
    const r = this.#r;
    if (skip > 0) r.view.setUint32(r.off(this.#head), PAD, true);
    const start = (this.#head + skip) >>> 0;
    r.data.set(msg, r.off(start) + 4);
    r.view.setUint32(r.off(start), msg.length, true);
    this.#head = (start + 4 + padded(msg.length)) >>> 0;
    Atomics.store(r.words, HEAD, this.#head | 0);
    // Plain load first: the exchange (a write to the flag line both sides use) only when set.
    if (Atomics.load(r.words, CONSUMER_WAITING) !== 0 && Atomics.exchange(r.words, CONSUMER_WAITING, 0) !== 0) {
      Atomics.notify(r.words, HEAD);
    }
    return true;
  }

  /** Announces that the producer will sleep until `len` bytes fit; false if they already do. */
  prepareWait(len: number): boolean {
    Atomics.store(this.#r.words, PRODUCER_WAITING, 1);
    if (this.#fit(len, true) >= 0) {
      Atomics.store(this.#r.words, PRODUCER_WAITING, 0);
      return false;
    }
    return true;
  }

  /**
   * The word and value to wait on after a successful prepareWait: the tail that prepareWait saw
   * the ring full at. Re-reading tail here would lose the wake-up when the consumer frees space
   * in between (it clears producer_waiting and notifies before we sleep, then never again).
   */
  waitTarget(): [Int32Array, number, number] {
    return [this.#r.words, TAIL, this.#seenTail | 0];
  }
}

/** Consumer half. Only one consumer may exist per ring. */
export class RingConsumer {
  readonly #r: RingView;
  #tail: number;
  /** Last head read from shared memory; reloaded only when it shows the ring empty. */
  #seenHead: number;
  /** #locate()'s answer: the message's offset in data, its length, and the tail after it. */
  #start = 0;
  #len = 0;
  #next = 0;

  constructor(buffer: SharedArrayBuffer, byteOffset = 0) {
    this.#r = new RingView(buffer, byteOffset);
    this.#tail = this.#r.tail();
    this.#seenHead = this.#tail;
  }

  hasMessages(): boolean {
    return this.#r.head() !== this.#tail;
  }

  /**
   * The next message without copying, or null when empty. `bytes` views shared memory and is valid
   * until `release()`, which consumes it and wakes a waiting producer (returns whether it did).
   * Not releasing leaves the message in place: the next peek returns it again.
   *
   * head is cached and reloaded (and validated) only when the cached value shows the ring empty,
   * so a producer that corrupts head is detected at that reload rather than on the very next peek.
   * Records are validated either way, so a corrupt peer can never cause an out-of-bounds access.
   */
  peek(): RingMessage | null {
    if (!this.#locate()) return null;
    const r = this.#r, start = this.#start, next = this.#next;
    const expected = this.#tail;
    return {
      bytes: r.data.subarray(start, start + this.#len),
      release: () => {
        if (this.#tail !== expected) throw new RingError("corrupt", "message released twice or out of order");
        return this.#release(next);
      },
    };
  }

  /** Pops (copies and releases) the next message, or null when empty. Wakes a waiting producer. */
  tryPop(): Uint8Array | null {
    // peek()'s work without its message object and release closure (one of each per 9P reply)
    if (!this.#locate()) return null;
    const copy = this.#r.data.slice(this.#start, this.#start + this.#len);
    this.#release(this.#next);
    return copy;
  }

  /** The next message's place (#start, #len, #next: the tail after it), validated; false when empty. */
  #locate(): boolean {
    const r = this.#r;
    const cap = r.capacity;
    let tail = this.#tail;
    let avail = (this.#seenHead - tail) >>> 0;
    if (avail === 0) {
      this.#seenHead = r.head();
      avail = (this.#seenHead - tail) >>> 0;
      if (avail === 0) return false;
    }
    if (avail > cap || avail % 4 !== 0) throw new RingError("corrupt", "ring corrupted by peer");
    let len = r.view.getUint32(r.off(tail), true);
    if (len === PAD) {
      const skip = cap - r.off(tail);
      if (skip >= avail) throw new RingError("corrupt", "ring corrupted by peer");
      tail = (tail + skip) >>> 0;
      avail -= skip;
      len = r.view.getUint32(r.off(tail), true);
    }
    if (len > cap / 2 - 4) throw new RingError("corrupt", "ring corrupted by peer");
    const record = 4 + padded(len);
    if (record > avail || r.off(tail) + record > cap) throw new RingError("corrupt", "ring corrupted by peer");
    this.#start = r.off(tail) + 4;
    this.#len = len;
    this.#next = (tail + record) >>> 0;
    return true;
  }

  /** Consumes up to `next` and wakes a waiting producer (returns whether it did). */
  #release(next: number): boolean {
    const r = this.#r;
    this.#tail = next;
    Atomics.store(r.words, TAIL, next | 0);
    // Plain load first: the exchange (a write to the flag line both sides use) only when set.
    if (Atomics.load(r.words, PRODUCER_WAITING) === 0 || Atomics.exchange(r.words, PRODUCER_WAITING, 0) === 0) {
      return false;
    }
    Atomics.notify(r.words, TAIL);
    return true;
  }

  /** Alias of `tryPop` (webpod_abi naming). */
  pop(): Uint8Array | null {
    return this.tryPop();
  }

  /** Pops everything currently in the ring. */
  drain(max = Infinity): Uint8Array[] {
    const out: Uint8Array[] = [];
    for (let m = out.length < max ? this.tryPop() : null; m; m = out.length < max ? this.tryPop() : null) out.push(m);
    return out;
  }

  /** Announces that the consumer will sleep; false if messages arrived meanwhile. */
  prepareWait(): boolean {
    Atomics.store(this.#r.words, CONSUMER_WAITING, 1);
    if (this.hasMessages()) {
      Atomics.store(this.#r.words, CONSUMER_WAITING, 0);
      return false;
    }
    return true;
  }

  waitTarget(): [Int32Array, number, number] {
    return [this.#r.words, HEAD, this.#tail | 0];
  }
}

export interface RingMessage {
  readonly bytes: Uint8Array;
  release(): boolean;
}

export interface WaitOptions {
  /** Upper bound on one sleep: WebKit can lose waitAsync wake-ups. Default 50 ms. */
  watchdogMs?: number;
  signal?: AbortSignal;
  /**
   * Called with what ends the sleep early, once it sleeps: a wake without an AbortController and its abort event for
   * each sleep (the net Worker's pump sleeps and wakes thousands of times a second under load).
   */
  onSleep?: (end: () => void) => void;
}

type WaitAsync = (a: Int32Array, i: number, v: number, t?: number) => { async: boolean; value: Promise<string> | string };

/** An Atomics.waitAsync still pending on a word, and the sleeps it ends when it settles. */
interface Waiter {
  words: Int32Array;
  index: number;
  sleepers: Set<() => void>;
  settled: Promise<void>;
}

/** At most one outstanding waiter per word (see waitWord). */
const waiters = new WeakMap<Int32Array, Map<number, Waiter>>();
/** This thread's waiters that have not settled yet, given up ones included. */
const pending = new Set<Waiter>();

/**
 * Settles this thread's outstanding ring waits (a notify on each word) and resolves once they have
 * settled, or after `timeoutMs`. A Worker calls it before it is terminated: the waits have no
 * timeout, and iOS 26 hung `Worker.terminate()` on the page while one was pending.
 */
export async function settleWaits(timeoutMs = 200): Promise<void> {
  if (pending.size === 0) return;
  const all = [...pending];
  for (const w of all) Atomics.notify(w.words, w.index);
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([Promise.all(all.map((w) => w.settled)), new Promise<void>((r) => (timer = setTimeout(r, timeoutMs)))]);
  clearTimeout(timer);
}

/**
 * Settles the waits that sleeps on this ring left (a notify on its words), for a ring done with. A
 * waitAsync outlives its sleep (see waitWord), and on a ring nobody writes again it stays pending:
 * it kept the ring's memory, with its waiter, for as long as the thread lived (the FS Worker
 * kept each ended host process's rings, 4 MiB, until Chromium had no room for an ArrayBuffer).
 * Sleeps on the ring wake.
 */
export function releaseWaits(ring: RingConsumer | RingProducer): void {
  const [words] = ring.waitTarget();
  for (const w of pending) if (w.words === words) Atomics.notify(w.words, w.index);
}

/**
 * Sleeps until the word changes from `value`, a notify, the signal aborts, or the watchdog fires.
 * Never blocks the thread.
 *
 * The waitAsync has no timeout and outlives the sleep: a notify wakes every waiter on the word
 * whatever value it waited for, so the next sleep on the same word reuses it, and a new one is
 * made only once it has settled. A waitAsync with a timeout per sleep, raced with a timer as
 * before, made iOS 26 slower with every sleep: wake-ups took 16x longer within five minutes of a
 * busy ring ( wa-pace.html), where one outstanding waiter stays flat. The watchdog
 * still bounds each sleep (WebKit can lose waitAsync wake-ups); when it finds the word
 * changed under a waiter that never fired, that waiter is given up and the next sleep makes a
 * fresh one.
 */
async function waitWord(words: Int32Array, index: number, value: number, options: WaitOptions): Promise<void> {
  const ms = options.watchdogMs ?? 50;
  const signal = options.signal;
  if (signal?.aborted) {
    // As before: an aborted signal still sleeps to the watchdog, a macrotask. Callers that loop on
    // other conditions (channel.ts) would otherwise spin in microtasks and freeze the page.
    await new Promise((r) => setTimeout(r, ms));
    return;
  }
  const waitAsync = (Atomics as { waitAsync?: WaitAsync }).waitAsync;
  let waiter: Waiter | undefined;
  if (typeof waitAsync === "function") {
    let byIndex = waiters.get(words);
    if (!byIndex) waiters.set(words, (byIndex = new Map()));
    waiter = byIndex.get(index);
    if (!waiter) {
      const res = waitAsync(words, index, value);
      if (!res.async) return;
      const map = byIndex;
      const w: Waiter = { words, index, sleepers: new Set(), settled: Promise.resolve() };
      // One reaction per waiter: it may outlive many sleeps, and a reaction per sleep would pile
      // up on it while the ring is quiet.
      w.settled = (res.value as Promise<string>).then(() => {
        pending.delete(w);
        if (map.get(index) === w) map.delete(index);
        for (const wake of w.sleepers) wake();
      });
      pending.add(w);
      byIndex.set(index, w);
      waiter = w;
    } else if (Atomics.load(words, index) !== value) return;
  }
  let timedOut = false;
  await new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout>;
    const end = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", end);
      waiter?.sleepers.delete(end);
      resolve();
    };
    timer = setTimeout(() => {
      timedOut = true;
      end();
    }, ms);
    signal?.addEventListener("abort", end, { once: true });
    waiter?.sleepers.add(end);
    options.onSleep?.(end);
  });
  if (timedOut && waiter && Atomics.load(words, index) !== value) {
    const byIndex = waiters.get(words);
    if (byIndex?.get(index) === waiter) byIndex.delete(index);
  }
}

/** Waits until the consumer has a message (or the watchdog fires; callers just re-check). */
export async function waitReadable(c: RingConsumer, options: WaitOptions = {}): Promise<void> {
  if (!c.prepareWait()) return;
  const [words, index, value] = c.waitTarget();
  await waitWord(words, index, value, options);
}

/** Waits until `len` bytes may fit (or the watchdog fires). */
export async function waitWritable(p: RingProducer, len: number, options: WaitOptions = {}): Promise<void> {
  if (!p.prepareWait(len)) return;
  const [words, index, value] = p.waitTarget();
  await waitWord(words, index, value, options);
}

/** Names matching webpod_abi (`Ring::init` / `Ring::attach`), for engine-side code. */
export const Ring = {
  init: initRing,
  /** Validates an existing ring at `byteOffset` (never rewrites its header). */
  attach(buffer: SharedArrayBuffer, byteOffset = 0) {
    const producer = () => new RingProducer(buffer, byteOffset);
    const consumer = () => new RingConsumer(buffer, byteOffset);
    producer(); // validates
    return { producer, consumer };
  },
};

export const waitForMessage = waitReadable;
export const waitForSpace = waitWritable;
