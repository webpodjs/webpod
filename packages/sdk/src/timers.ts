// Timeouts for waits on the guest, the engine and device Workers that count only while the page is
// visible. Hidden pages get their timers throttled (Chromium, Firefox: about 1 Hz) or their whole
// JS frozen (Safari freezes a background tab after about 7 s), and a deadline that kept running
// meanwhile would fire as soon as the page comes back, for a wait that never got its time. Outside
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

/**
 * Calls `onTimeout(hiddenMs)` once `ms` of visible time has passed and returns a cancel function.
 * `hiddenMs` is how long the page was hidden during the wait (time that did not count).
 */
export function visibleTimeout(ms: number, onTimeout: (hiddenMs: number) => void, doc: VisibilitySource | undefined = pageDocument()): () => void {
  if (!doc) {
    const t = setTimeout(() => onTimeout(0), ms);
    return () => clearTimeout(t);
  }
  let remaining = ms;
  let since = 0;
  let hiddenSince = 0;
  let hiddenMs = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = () => {
    since = performance.now();
    timer = setTimeout(() => {
      cancel();
      onTimeout(hiddenMs);
    }, Math.max(0, remaining));
  };
  const onChange = () => {
    if (doc.visibilityState === "hidden") {
      if (timer === undefined) return;
      clearTimeout(timer);
      timer = undefined;
      remaining -= performance.now() - since;
      hiddenSince = performance.now();
    } else if (timer === undefined) {
      hiddenMs += performance.now() - hiddenSince;
      run();
    }
  };
  const cancel = () => {
    clearTimeout(timer);
    doc.removeEventListener("visibilitychange", onChange);
  };
  doc.addEventListener("visibilitychange", onChange);
  if (doc.visibilityState === "hidden") hiddenSince = performance.now();
  else run();
  return cancel;
}

/** Appended to timeout messages: says that (and how long) the page was hidden during the wait. */
export function hiddenNote(hiddenMs: number): string {
  return hiddenMs >= 1000 ? ` (page hidden for ${Math.round(hiddenMs / 1000)} s meanwhile, not counted)` : "";
}

/** A promise rejected with `error(hiddenNote(...))` after `ms` of visible time; `cancel()` it once the wait is over. */
export function visibleDeadline(ms: number, error: (note: string) => Error): { promise: Promise<never>; cancel: () => void } {
  let cancel!: () => void;
  const promise = new Promise<never>((_, reject) => {
    cancel = visibleTimeout(ms, (hidden) => reject(error(hiddenNote(hidden))));
  });
  return { promise, cancel };
}

/**
 * A visibleTimeout for a wait on downloads (a boot snapshot's import, a cold boot's image reads, on a slow
 * network): `onTimeout(hiddenMs)` once `ms` of visible time has passed and the downloads have made no progress for
 * `stallMs` of it, which `progress()` says they did. `cancel()` it once the wait is over.
 */
export function progressTimeout(
  ms: number,
  stallMs: number,
  onTimeout: (hiddenMs: number) => void,
  doc: VisibilitySource | undefined = pageDocument(),
): { progress: () => void; cancel: () => void } {
  let due = false;
  let stalled = false;
  let over = false;
  let hidden = 0;
  const fire = (hiddenMs: number) => {
    hidden = Math.max(hidden, hiddenMs);
    if (!due || !stalled || over) return;
    over = true;
    stopDue();
    onTimeout(hidden);
  };
  const stall = () => visibleTimeout(stallMs, (h) => ((stalled = true), fire(h)), doc);
  const stopDue = visibleTimeout(ms, (h) => ((due = true), fire(h)), doc);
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
