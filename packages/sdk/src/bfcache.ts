// The page going into the back/forward cache (pagehide with persisted): the browser keeps it frozen with what it holds,
// and iOS Safari keeps such a page with its Workers, their OPFS sync access handles and Web Locks: another page of the
// same pod could not boot until the browser ended ("pod ... is already open in another tab or worker"). So what holds
// a pod's storage and processes lets go of it there (release: the host processes end, the FS Worker closes its
// stores). When the page comes back (pageshow with persisted), its pods are disposed and emit "released", and the page
// reloads unless a listener calls preventDefault().

/** `pod.on("released")`'s event. */
export interface PodReleased {
  /** The page went into the back/forward cache (pagehide), and came back from it (pageshow). */
  readonly reason: "back-forward-cache";
  /** Keeps the page as it is: by default it reloads once the listeners ran. */
  preventDefault(): void;
  readonly defaultPrevented: boolean;
}

/** What lets go of a pod at pagehide; `late` after the others (the FS Worker, after the processes that use it). */
export interface PageHolder {
  release(): void;
  restored?(event: PodReleased): void;
  late?: boolean;
}

const holders = new Set<PageHolder>();
let released: PageHolder[] = [];
let installed = false;
let reloadOnRestore = true;

/** Holds `holder` until the page goes into the back/forward cache; returns the unsubscribe (a pod disposed). */
export function holdUntilPageCached(holder: PageHolder): () => void {
  install();
  holders.add(holder);
  return () => void holders.delete(holder);
}

/**
 * The page's pagehide and pageshow listeners, once. They are made here, not in holdUntilPageCached: a closure keeps
 * the scope it was made in, and theirs would keep that call's `holder` (the page's first pod, with its engine's
 * memory) for as long as the page lives.
 */
function install(): void {
  const g = globalThis as { addEventListener?: (type: string, listener: (e: Event) => void) => void };
  if (installed || typeof g.addEventListener !== "function") return;
  installed = true;
  g.addEventListener("pagehide", (e) => (e as PageTransitionEvent).persisted && onCached());
  g.addEventListener("pageshow", (e) => (e as PageTransitionEvent).persisted && onRestored());
}

/** The execution origin's frame: its app's page decides whether to reload (its own pageshow). */
export function keepPageOnRestore(): void {
  reloadOnRestore = false;
}

function onCached(): void {
  const all = [...holders];
  holders.clear();
  released.push(...all);
  for (const h of [...all.filter((x) => !x.late), ...all.filter((x) => x.late)]) {
    try {
      h.release();
    } catch {
      // (the others still let go)
    }
  }
}

function onRestored(): void {
  if (!released.length) return;
  const all = released;
  released = [];
  let prevented = false;
  const event: PodReleased = {
    reason: "back-forward-cache",
    preventDefault: () => void (prevented = true),
    get defaultPrevented() {
      return prevented;
    },
  };
  for (const h of all) {
    try {
      h.restored?.(event);
    } catch {
      // (a listener's error: the others still run)
    }
  }
  if (!prevented && reloadOnRestore) globalThis.location?.reload();
}
