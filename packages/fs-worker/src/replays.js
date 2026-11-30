// Page changes the guest replays for its inotify watchers (the agent's FsNotify,
// docs/design/workspace-fs.md §3), tracked by path from the workspace's events.
//
// A page create or delete is pending until the guest's own events for the path come through the 9P
// server: a created file renamed away and linked back, then its temporary name removed (create, and
// delete of <path>.~wp), a created directory made again or touched (create or modify), a deleted
// path created and unlinked again (delete). The agent replays in order, so the guest completing one
// replay means every earlier one is done too (or was skipped: its path had changed since). While
// pending, a file is away for a moment: page operations on the path, under it or above it wait
// (`clear`; reads only on the path itself, and a directory listing shows the page's view instead:
// `pendingType`), and settle (before a guest process starts) waits for the replays (`settle`).
// The guest's own replay events are not reported to watchers.

/** Pending replays are given up after this long without progress (no agent replaying them). */
export const REPLAY_TIMEOUT_MS = 2000;

/** The agent's temporary names (`<path>.~wp`): never reported. */
const TMP = ".~wp";

/** `a` and `b` are the same path, or one is under the other. */
export function related(a, b) {
  if (a === b) return true;
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  return long.startsWith(short.endsWith("/") ? short : `${short}/`);
}

export class Replays {
  /** path -> { type, seq, at, need: alternatives, each the guest events that together complete it, seen } */
  #pending = new Map();
  /** { paths, read, resolve } (clear) or { upTo, resolve } (settle) */
  #waiters = [];
  #seq = 0;
  #progress = -Infinity;

  constructor(now = () => performance.now()) {
    this.now = now;
  }

  get size() {
    return this.#pending.size;
  }

  /** The last page change taken (the `seq` of the events broadcast so far). */
  get seq() {
    return this.#seq;
  }

  /**
   * The guest has replayed the page changes up to `seq` (the agent answered their FsReplay; it
   * skips them while nothing watches): no guest event needed.
   */
  replayed(seq) {
    const now = this.now();
    for (const [path, p] of this.#pending) if (p.seq <= seq) this.#pending.delete(path);
    this.#progress = now;
    this.#update(now);
  }

  /**
   * Takes workspace events (`takeEvents()`): page creates and deletes become pending when
   * `replayed` (the guest has the share mounted), the guest's events complete them. Returns the
   * events to report to watchers, without the guest's replay events.
   */
  record(events, replayed) {
    const now = this.now();
    const out = [];
    for (const e of events) {
      if (e.origin === "page") {
        if (replayed && e.type !== "modify") {
          const need = e.type === "delete" ? [["delete"]] : e.dir ? [["create"], ["modify"]] : [["create", "tmp-delete"]];
          this.#pending.set(e.path, { type: e.type, seq: ++this.#seq, at: now, need, seen: new Set() });
        }
        out.push(e);
        continue;
      }
      const tmp = e.path.endsWith(TMP);
      const path = tmp ? e.path.slice(0, -TMP.length) : e.path;
      const r = this.#pending.get(path);
      if (!r) {
        if (!tmp) out.push(e);
        continue;
      }
      // Part of the replay; its last event completes it, and every replay queued before it.
      r.seen.add(tmp ? `tmp-${e.type}` : e.type);
      if (r.need.some((keys) => keys.every((k) => r.seen.has(k)))) {
        for (const [q, p] of this.#pending) if (p.seq <= r.seq) this.#pending.delete(q);
        this.#progress = now;
      }
    }
    this.#update(now);
    return out;
  }

  /** Expires replays without progress and wakes the waiters that can go on. */
  tick() {
    this.#update(this.now());
  }

  /**
   * Resolves once no pending replay is on, under or above one of `paths`; undefined if none is.
   * `read`: only one on the paths themselves counts (a replay moves only its own entry away and
   * hides no tree: an empty directory is made again, one with entries touched).
   */
  clear(paths, read = false) {
    if (!this.#blocks(paths, read)) return undefined;
    return new Promise((resolve) => this.#waiters.push({ paths, read, resolve }));
  }

  /**
   * "create" or "delete" while the replay of that page change to `path` is pending (its entry may
   * be under `<path>.~wp`, or back for a moment), else undefined.
   */
  pendingType(path) {
    return this.#pending.get(path)?.type;
  }

  /** Resolves once the replays pending now are done (or given up). */
  settle() {
    if (this.#pending.size === 0) return Promise.resolve();
    return new Promise((resolve) => this.#waiters.push({ upTo: this.#seq, resolve }));
  }

  /** Pending replays or waiters: `tick()` has work to do. */
  get busy() {
    return this.#pending.size > 0 || this.#waiters.length > 0;
  }

  #blocks(paths, read) {
    for (const p of this.#pending.keys()) if (paths.some((q) => (read ? p === q : related(p, q)))) return true;
    return false;
  }

  #update(now) {
    let first = Infinity;
    for (const [path, p] of this.#pending) {
      if (now - Math.max(p.at, this.#progress) > REPLAY_TIMEOUT_MS) this.#pending.delete(path);
      else first = Math.min(first, p.seq);
    }
    if (this.#waiters.length === 0) return;
    const waiting = this.#waiters;
    this.#waiters = [];
    for (const w of waiting) {
      if (w.paths ? !this.#blocks(w.paths, w.read) : first > w.upTo) w.resolve();
      else this.#waiters.push(w);
    }
  }
}
