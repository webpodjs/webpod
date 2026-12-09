// Which pods had storage where (docs/design/storage.md, "Storage the browser cleared"). The app's page keeps, in its
// own localStorage, an entry for each pod it booted with storage in an origin (an execution origin's, or its own): a
// later boot whose FS Worker found every store of the pod new (`storage.fresh`) tells the pod's first boot there from
// its storage deleted since, as Safari's tracking prevention deletes a cross-site execution origin's. The execution
// origin's frame keeps none (registryOff): its storage is what goes.
import type { FsEphemeral } from "./host/devices.js";

/** When a pod's storage in an origin was first seen, and when a boot last found it: ms since the epoch. */
export interface StorageSeen {
  since: number;
  seen: number;
}

const PREFIX = "webpod-storage:";
let off = false;

/** The execution origin's frame: the app's page keeps the registry of the pods it runs. */
export function registryOff(): void {
  off = true;
}

function local(): Storage | null {
  if (off) return null;
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** `webpod-storage:<origin>/<name>`: a name is the pod's persist name, or else its pod id (no "/" in either). */
const key = (origin: string, name: string) => `${PREFIX}${origin}/${name}`;

function entry(s: Storage, k: string): StorageSeen | null {
  try {
    const v = JSON.parse(s.getItem(k) ?? "null") as Partial<StorageSeen> | null;
    return v && Number.isFinite(v.since) && Number.isFinite(v.seen) ? { since: v.since!, seen: v.seen! } : null;
  } catch {
    return null;
  }
}

const date = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");

/**
 * After a boot of pod `name` whose storage is in `origin`: its entry, made or found (`seen` now). Every store new
 * (`storage.fresh`) while an entry says an earlier boot found them: `storage.lost` (that storage's dates), a warning,
 * and the entry starts again. Nothing where the FS Worker does not say (`fresh` unset: an ephemeral pod, a pod in
 * memory, an FS Worker before 0.4.4) or without localStorage.
 */
export function noteStorage(origin: string, name: string, storage: FsEphemeral | null, warn: (text: string) => void, now = Date.now()): void {
  if (!storage || storage.pod || typeof storage.fresh !== "boolean") return;
  const s = local();
  if (!s) return;
  const k = key(origin, name);
  const was = entry(s, k);
  if (storage.fresh && was) {
    storage.lost = was;
    warn(
      `storage: pod ${name} had storage in ${origin} (first seen ${date(was.since)}, last at a boot ${date(was.seen)}) and this boot found none: it starts empty. ` +
        "The browser deleted it (Safari's tracking prevention deletes a cross-site execution origin's storage: docs/deploy.md, \"Storage in an execution origin\"), or something deleted it without the SDK",
    );
  }
  try {
    s.setItem(k, JSON.stringify({ since: storage.fresh || !was ? now : was.since, seen: now }));
  } catch {
    // (localStorage full or refused: not noted)
  }
}

/** The storage of pod `names` in `origin` deleted (Pod.deleteStorage): its next boot there is a first one. */
export function forgetStorage(origin: string, names: string[]): void {
  const s = local();
  if (!s) return;
  for (const n of names) {
    try {
      s.removeItem(key(origin, n));
    } catch {
      // (refused: the next boot of the pod reports its storage lost)
    }
  }
}

/** The origin of `url` (an execution origin's page), or this page's (undefined). */
export function originOf(url: string | undefined): string | undefined {
  try {
    return url === undefined ? globalThis.location?.origin : new URL(url, globalThis.location?.href).origin;
  } catch {
    return undefined;
  }
}
