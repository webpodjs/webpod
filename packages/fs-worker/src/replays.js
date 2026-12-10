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
//
// A host process's change (e.host) is not pending from the start: the guest may never replay it (the agent skips
// replays while nothing watches), and a host process must not wait for the agent's answer, a guest round trip,
// for every file it writes (npm install). It is expected instead, and becomes pending only when the guest starts
// to replay it (its first replay event: the file renamed to <path>.~wp, a deleted path made again); from then on
// host operations on the path wait as the page's do. Expected replays are given up when the agent answers past them
// (replayed) or the guest completes a later one, however long its backlog (the guest gets to them in order, and
// skips those whose path changed again without an event); with an agent that does not answer (FsNotify), after
// EXPECT_TIMEOUT_MS without progress. settle does not wait for them.

/** Pending replays are given up after this long without progress (no agent replaying them). */
export const REPLAY_TIMEOUT_MS = 2000;
/** Expected (not started) replays of host changes are forgotten after this long without progress, if the agent does not answer. */
export const EXPECT_TIMEOUT_MS = 60000;

/** The agent's temporary names (`<path>.~wp`): never reported. */
const TMP = ".~wp";

/** `a` and `b` are the same path, or one is under the other. */
export function related(a, b) {
  if (a === b) return true;
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  return long.startsWith(short.endsWith("/") ? short : `${short}/`);
}

/**
 * The guest's event `e` is the first of the replay of host change `x`: a created file renamed away (<path>.~wp
 * appears, or the path goes), a deleted path made again, a created directory made again or touched.
 */
function startsReplay(x, e, tmp) {
  if (x.type === "delete") return !tmp && e.type === "create";
  if (x.need.length === 2) return !tmp;
  return (tmp && e.type === "create") || (!tmp && e.type === "delete");
}

export class Replays {
  /** path -> { type, seq, at, need: alternatives, each the guest events that together complete it, seen } */
  #pending = new Map();
  /** path -> the same, for host changes whose replay has not started (see above) */
  #expected = new Map();
  /** { paths, read, resolve } (clear), { paths, children, resolve } (clearChildren) or { upTo, resolve } (settle) */
  #waiters = [];
  #seq = 0;
  #progress = -Infinity;
  /** The agent answers its replays (replayed): expected ones wait for its answer. */
  #answers = false;
  /**
   * Pending replays gone (done, given up, replaced), and how many were when the waiters were last looked at: a waiter
   * can go on only once one went. Each change taken looked at every waiter against every pending path: 200 page writes
   * waiting under a new directory, among 600 others the page had just made, kept the FS Worker busy for 1.2 s.
   */
  #gone = 0;
  #looked = 0;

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
    for (const [path, p] of this.#pending) if (p.seq <= seq) this.#drop(path);
    for (const [path, p] of this.#expected) if (p.seq <= seq) this.#expected.delete(path);
    this.#progress = now;
    this.#answers = true;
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
          const r = { type: e.type, seq: ++this.#seq, at: now, need, seen: new Set() };
          if (e.host) {
            this.#expected.set(e.path, r);
            this.#drop(e.path);
          } else {
            this.#drop(e.path);
            this.#pending.set(e.path, r);
            this.#expected.delete(e.path);
          }
        }
        const { host, ...rest } = e;
        out.push(host === undefined ? e : rest);
        continue;
      }
      const tmp = e.path.endsWith(TMP);
      const path = tmp ? e.path.slice(0, -TMP.length) : e.path;
      let r = this.#pending.get(path);
      if (!r) {
        // The guest starts to replay a host change: from now on it is pending.
        const x = this.#expected.get(path);
        if (x && startsReplay(x, e, tmp)) {
          this.#expected.delete(path);
          x.at = now;
          this.#pending.set(path, x);
          r = x;
        }
      }
      if (!r) {
        if (!tmp) out.push(e);
        continue;
      }
      // Part of the replay; its last event completes it, and every replay queued before it.
      r.seen.add(tmp ? `tmp-${e.type}` : e.type);
      if (r.need.some((keys) => keys.every((k) => r.seen.has(k)))) {
        for (const [q, p] of this.#pending) if (p.seq <= r.seq) this.#drop(q);
        for (const [q, p] of this.#expected) if (p.seq <= r.seq) this.#expected.delete(q);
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
   * Resolves once no replay of an entry of the directories `dirs` is pending; undefined if none is.
   * What can make a directory's removal ENOTEMPTY for a moment: a deleted path made again, a file
   * linked back while its temporary name is there too, a directory made again.
   */
  clearChildren(dirs) {
    if (!this.#blocksChildren(dirs)) return undefined;
    return new Promise((resolve) => this.#waiters.push({ paths: dirs, children: true, resolve }));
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

  #drop(path) {
    if (this.#pending.delete(path)) this.#gone++;
  }

  #blocks(paths, read) {
    for (const p of this.#pending.keys()) if (paths.some((q) => (read ? p === q : related(p, q)))) return true;
    return false;
  }

  #blocksChildren(dirs) {
    for (const p of this.#pending.keys()) if (dirs.includes(p.slice(0, p.lastIndexOf("/")))) return true;
    return false;
  }

  #update(now) {
    if (!this.#answers) {
      for (const [path, p] of this.#expected) if (now - Math.max(p.at, this.#progress) > EXPECT_TIMEOUT_MS) this.#expected.delete(path);
    }
    let first = Infinity;
    for (const [path, p] of this.#pending) {
      if (now - Math.max(p.at, this.#progress) > REPLAY_TIMEOUT_MS) this.#drop(path);
      else first = Math.min(first, p.seq);
    }
    if (this.#waiters.length === 0 || this.#gone === this.#looked) return;
    this.#looked = this.#gone;
    const waiting = this.#waiters;
    this.#waiters = [];
    for (const w of waiting) {
      if (w.children ? !this.#blocksChildren(w.paths) : w.paths ? !this.#blocks(w.paths, w.read) : first > w.upTo) w.resolve();
      else this.#waiters.push(w);
    }
  }
}
