// Timeouts for waits on the guest, the engine and device Workers that count only while the page is
// visible and its main thread free. Hidden pages get their timers throttled (Chromium, Firefox: about 1 Hz) or their
// whole JS frozen (Safari freezes a background tab after about 7 s), and a deadline that kept running meanwhile would
// fire as soon as the page comes back, for a wait that never got its time. So would one whose page ran a long task (a
// large app's startup): the answers it waits for are messages to this thread, held back until the task ends. Outside
// a document (Workers, Node) these are plain timers.

/** The part of `document` the timers watch (a fake one in tests). */
export interface VisibilitySource {
  readonly visibilityState: string;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

function pageDocument(): VisibilitySource | undefined {
  const d = (globalThis as { document?: Partial<VisibilitySource> }).document;
  return d && typeof d.addEventListener === "function" && typeof d.visibilityState === "string" ? (d as VisibilitySource) : undefined;
}

/** The busy meter's heartbeat, and the lateness of a beat past which its whole lateness counts as busy time. */
const BEAT_MS = 100;
const LATE_MS = 50;
/** A deadline that comes this soon after busy time lets the messages that came meanwhile run first (once). */
const RECENT_MS = 1000;

/**
 * The page's main thread's busy time (long tasks): a heartbeat of BEAT_MS while some deadline waits (none
 * otherwise), each beat's lateness past LATE_MS counted. Not while the page is hidden, nor a beat across a
 * visibility change: the hidden time is the timeouts' own to leave out (their timers' throttling is late too).
 */
class BusyMeter {
  /** Busy time seen so far, in ms. */
  total = 0;
  /** When busy time was last seen (performance.now()). */
  lastBusy = -Infinity;
  readonly #doc: VisibilitySource;
  #users = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #expected = 0;
  #skip = false;

  constructor(doc: VisibilitySource) {
    this.#doc = doc;
  }

  /** Counts while held; returns the release. */
  acquire(): () => void {
    if (this.#users++ === 0) {
      this.#doc.addEventListener("visibilitychange", this.#onVisibility);
      this.#arm();
    }
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      if (--this.#users > 0) return;
      clearTimeout(this.#timer);
      this.#timer = undefined;
      this.#doc.removeEventListener("visibilitychange", this.#onVisibility);
    };
  }

  recentlyBusy(): boolean {
    return performance.now() - this.lastBusy < RECENT_MS;
  }

  #arm(): void {
    this.#expected = performance.now() + BEAT_MS;
    this.#timer = setTimeout(this.#beat, BEAT_MS);
  }

  readonly #beat = () => {
    const now = performance.now(), late = now - this.#expected;
    if (!this.#skip && this.#doc.visibilityState !== "hidden" && late > LATE_MS) {
      this.total += late;
      this.lastBusy = now;
    }
    this.#skip = false;
    this.#arm();
  };

  readonly #onVisibility = () => {
    this.#skip = true;
  };
}

const meters = new WeakMap<VisibilitySource, BusyMeter>();
function meterOf(doc: VisibilitySource): BusyMeter {
  let m = meters.get(doc);
  if (!m) meters.set(doc, (m = new BusyMeter(doc)));
  return m;
}

/** Lets the messages already queued for this thread run, then calls `f` (a MessageChannel message, not a timer). */
function afterQueued(f: () => void): void {
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = () => {
    port1.close();
    f();
  };
  port2.postMessage(0);
}

/**
 * Calls `onTimeout(hiddenMs, busyMs)` once `ms` of visible time with the main thread free has passed and returns a
 * cancel function. `hiddenMs` is how long the page was hidden during the wait, `busyMs` how long its main thread was
 * busy (time that did not count). A deadline that comes right after busy time first lets the answers that came
 * meanwhile run (once).
 */
export function visibleTimeout(ms: number, onTimeout: (hiddenMs: number, busyMs: number) => void, doc: VisibilitySource | undefined = pageDocument()): () => void {
  if (!doc) {
    const t = setTimeout(() => onTimeout(0, 0), ms);
    return () => clearTimeout(t);
  }
  const meter = meterOf(doc);
  const release = meter.acquire();
  let remaining = ms;
  let since = 0;
  let hiddenSince = 0;
  let hiddenMs = 0;
  let busyAt = meter.total;
  let busyMs = 0;
  let yielded = false;
  let done = false;
  let dueAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Busy time since the last look, the meter's or this timer's own lateness (a long task that ended past the deadline
  // before the meter's next beat ran): the deadline moves on by it.
  const busySince = () => {
    const late = performance.now() - dueAt;
    const b = Math.max(meter.total - busyAt, late > LATE_MS ? late : 0);
    busyAt = meter.total;
    busyMs += b;
    return b;
  };
  const due = () => {
    if (done) return;
    const b = busySince();
    if (b > 0) {
      remaining = b;
      return run();
    }
    if (!yielded && meter.recentlyBusy()) {
      yielded = true;
      return afterQueued(due);
    }
    cancel();
    onTimeout(hiddenMs, busyMs);
  };
  const run = () => {
    since = performance.now();
    dueAt = since + Math.max(0, remaining);
    timer = setTimeout(() => {
      timer = undefined;
      due();
    }, Math.max(0, remaining));
  };
  const onChange = () => {
    if (doc.visibilityState === "hidden") {
      if (timer === undefined) return;
      clearTimeout(timer);
      timer = undefined;
      remaining -= performance.now() - since;
      hiddenSince = performance.now();
    } else if (timer === undefined && !done) {
      hiddenMs += performance.now() - hiddenSince;
      run();
    }
  };
  const cancel = () => {
    done = true;
    clearTimeout(timer);
    doc.removeEventListener("visibilitychange", onChange);
    release();
  };
  doc.addEventListener("visibilitychange", onChange);
  if (doc.visibilityState === "hidden") hiddenSince = performance.now();
  else run();
  return cancel;
}

/** Appended to timeout messages: says that (and how long) the page was hidden, or its main thread busy, during the wait. */
export function hiddenNote(hiddenMs: number, busyMs = 0): string {
  const s = (ms: number) => Math.round(ms / 1000);
  return (hiddenMs >= 1000 ? ` (page hidden for ${s(hiddenMs)} s meanwhile, not counted)` : "") + (busyMs >= 1000 ? ` (main thread busy for ${s(busyMs)} s meanwhile, not counted)` : "");
}

/** A promise rejected with `error(hiddenNote(...))` after `ms` of visible time; `cancel()` it once the wait is over. */
export function visibleDeadline(ms: number, error: (note: string) => Error): { promise: Promise<never>; cancel: () => void } {
  let cancel!: () => void;
  const promise = new Promise<never>((_, reject) => {
    cancel = visibleTimeout(ms, (hidden, busy) => reject(error(hiddenNote(hidden, busy))));
  });
  return { promise, cancel };
}

/**
 * A visibleTimeout for a wait on downloads (a boot snapshot's import, a cold boot's image reads, on a slow
 * network): `onTimeout(hiddenMs, busyMs)` once `ms` of visible time has passed and the downloads have made no
 * progress for `stallMs` of it, which `progress()` says they did. `cancel()` it once the wait is over.
 */
export function progressTimeout(
  ms: number,
  stallMs: number,
  onTimeout: (hiddenMs: number, busyMs: number) => void,
  doc: VisibilitySource | undefined = pageDocument(),
): { progress: () => void; cancel: () => void } {
  let due = false;
  let stalled = false;
  let over = false;
  let hidden = 0;
  let busy = 0;
  const fire = (hiddenMs: number, busyMs: number) => {
    hidden = Math.max(hidden, hiddenMs);
    busy = Math.max(busy, busyMs);
    if (!due || !stalled || over) return;
    over = true;
    stopDue();
    onTimeout(hidden, busy);
  };
  const stall = () => visibleTimeout(stallMs, (h, b) => ((stalled = true), fire(h, b)), doc);
  const stopDue = visibleTimeout(ms, (h, b) => ((due = true), fire(h, b)), doc);
  let stopStall = stall();
  return {
    progress() {
      if (over) return;
      stalled = false;
      stopStall();
      stopStall = stall();
    },
    cancel() {
      over = true;
      stopDue();
      stopStall();
    },
  };
}
