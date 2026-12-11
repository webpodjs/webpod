// A pod's storage in this origin, by its id (the FS Worker's init.podId): Pod.listStorage and Pod.deleteStorage.
// The layout: docs/design/storage.md, "OPFS layout (per origin)".
import { WebPodError } from "./errors.js";

/** The pod's Web Locks, in the order its FS Worker takes them, and what each guards. */
const LOCKS: [string, string][] = [
  ["webpod:pod:", "data disk"],
  ["webpod:ws:", "workspace"],
  ["webpod:home:", "home share"],
];
/** OPFS directories that hold a directory per pod: data disk, snapshot store, workspace, home share. */
const POD_DIRS = ["webpod-pods", "webpod-snapshots", "webpod-ws", "webpod-home"];
/** IndexedDB databases of a pod, where OPFS does not work: the data disk's, the snapshot store's. */
const DB_PREFIXES = ["webpod-pod-", "webpod-snapshots-"];

export interface DeleteStorageOptions {
  /**
   * Where the pod ran: the same value as its `Pod.boot`'s (a pod with `hostExec.node` and no `executionOrigin` ran in
   * `Pod.defaultExecutionOrigin`). Unset or `false`: this page's origin.
   */
  executionOrigin?: string | false;
  /** While the pod is in use (a tab or this page has it): `false` (default) fails with `EBUSY`, `true` waits until it is free. */
  wait?: boolean;
  /** Gives up a wait (`ABORTED`). */
  signal?: AbortSignal;
  /** The name the pod CA is kept under (the net Worker's `caKey`: `BootOptions.persist`). Default: the pod id; `null` keeps it. */
  caKey?: string | null;
}

export interface ListStorageOptions {
  /** As `DeleteStorageOptions.executionOrigin`. */
  executionOrigin?: string | false;
  /** Adds `bytes`: the sizes of the pod's files added up, which reads each file's metadata (slower for large workspaces). */
  sizes?: boolean;
}

export interface PodStorageInfo {
  /** The pod id (the FS Worker's `init.podId`). */
  id: string;
  /** A tab or worker of the origin holds one of the pod's locks: it is booted (or still closing) somewhere. */
  inUse: boolean;
  /** With `sizes`: what its files hold, in bytes (shared snapshot chunks and the image cache not counted). */
  bytes?: number;
}

function checkId(podId: unknown): string {
  if (typeof podId !== "string" || podId === "" || podId === "." || podId === ".." || /[/\\\0]/.test(podId)) {
    throw new WebPodError("EINVAL", `not a pod id: ${JSON.stringify(podId)}`);
  }
  return podId;
}

const isNotFound = (e: unknown) => (e as { name?: string } | null)?.name === "NotFoundError";
const isTypeMismatch = (e: unknown) => (e as { name?: string } | null)?.name === "TypeMismatchError";

/** The origin's OPFS root, or null where there is none (no OPFS, or a context that refuses it). */
async function opfsRoot(): Promise<FileSystemDirectoryHandle | null> {
  try {
    return (await globalThis.navigator?.storage?.getDirectory?.()) ?? null;
  } catch {
    return null;
  }
}

async function dir(parent: FileSystemDirectoryHandle, name: string): Promise<FileSystemDirectoryHandle | null> {
  try {
    return await parent.getDirectoryHandle(name);
  } catch (e) {
    if (isNotFound(e) || isTypeMismatch(e)) return null;
    throw e;
  }
}

/** Removes `name` from `parent` (a directory with its tree): false when it was not there. */
async function remove(parent: FileSystemDirectoryHandle, name: string): Promise<boolean> {
  try {
    await parent.removeEntry(name, { recursive: true });
    return true;
  } catch (e) {
    if (isNotFound(e)) return false;
    throw e;
  }
}

/** The names of the origin's IndexedDB databases, or null where the browser does not list them. */
async function databases(): Promise<string[] | null> {
  const idb = globalThis.indexedDB as (IDBFactory & { databases?: () => Promise<IDBDatabaseInfo[]> }) | undefined;
  if (typeof idb?.databases !== "function") return null;
  try {
    return (await idb.databases()).map((d) => d.name ?? "").filter(Boolean);
  } catch {
    return null;
  }
}

function deleteDatabase(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = globalThis.indexedDB.deleteDatabase(name);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error ?? new Error("deleteDatabase failed"));
    // Open elsewhere: it goes once that connection closes; this call does not wait for it.
    req.onblocked = () => reject(new WebPodError("EBUSY", `IndexedDB database ${name} is open in another tab or worker; it is deleted once that closes it`));
  });
}

/** The names of the locks the origin's tabs and workers hold or wait for. */
async function lockNamesInUse(): Promise<Set<string>> {
  const locks = globalThis.navigator?.locks;
  if (!locks) return new Set();
  const q = await locks.query();
  return new Set([...(q.held ?? []), ...(q.pending ?? [])].map((l) => l.name ?? ""));
}

/** `fn` with the pod's locks held: at once (EBUSY when one is held or waited for), or once they are free (`wait`). */
async function withPodLocks<T>(id: string, wait: boolean, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  const locks = globalThis.navigator?.locks;
  if (!locks) throw new WebPodError("UNSUPPORTED", "deleting a pod's storage needs Web Locks (navigator.locks)");
  if (signal?.aborted) throw new WebPodError("ABORTED", `deleteStorage ${id}: aborted`);
  const take = (i: number): Promise<T> => {
    if (i === LOCKS.length) return fn();
    const [prefix, what] = LOCKS[i];
    const name = prefix + id;
    const options: LockOptions = wait ? (signal ? { signal } : {}) : { ifAvailable: true };
    return locks.request(name, options, async (lock) => {
      if (!lock) {
        throw new WebPodError("EBUSY", `pod ${id} is in use: its ${what} (lock ${name}) is held by a tab or worker of this origin; dispose the pod, or close the tab that has it, or pass { wait: true }`);
      }
      return take(i + 1);
    }) as Promise<T>;
  };
  try {
    return await take(0);
  } catch (e) {
    if ((e as { name?: string } | null)?.name === "AbortError") throw new WebPodError("ABORTED", `deleteStorage ${id}: aborted while waiting for the pod`);
    throw e;
  }
}

/** Deletes the storage of pod `podId` in this origin (Pod.deleteStorage without an execution origin). */
export async function deleteLocalStorage(podId: string, options: Omit<DeleteStorageOptions, "executionOrigin"> = {}): Promise<{ removed: string[] }> {
  const id = checkId(podId);
  const caKey = options.caKey === undefined ? id : options.caKey;
  if (caKey !== null && (typeof caKey !== "string" || caKey === "" || /[/\\\0]/.test(caKey))) throw new WebPodError("EINVAL", `caKey: not a name: ${JSON.stringify(caKey)}`);
  return withPodLocks(id, options.wait === true, options.signal, async () => {
    const removed: string[] = [];
    const failed: string[] = [];
    const attempt = async (what: string, f: () => Promise<boolean>) => {
      try {
        if (await f()) removed.push(what);
      } catch (e) {
        failed.push(`${what}: ${(e as Error)?.message ?? e}`);
      }
    };
    const root = await opfsRoot();
    if (root) {
      for (const name of POD_DIRS) {
        await attempt(`${name}/${id}`, async () => {
          const parent = await dir(root, name);
          return parent !== null && (await remove(parent, id));
        });
      }
      if (caKey !== null) {
        await attempt(`webpod-net/${caKey}.ca.pem`, async () => {
          const net = await dir(root, "webpod-net");
          return net !== null && (await remove(net, `${caKey}.ca.pem`));
        });
      }
    }
    if (globalThis.indexedDB) {
      const listed = await databases();
      for (const name of DB_PREFIXES.map((p) => p + id)) {
        if (listed && !listed.includes(name)) continue;
        await attempt(`indexedDB ${name}`, async () => {
          await deleteDatabase(name);
          // A browser that does not list them: deleted if it was there, not known which.
          return listed !== null;
        });
      }
    }
    if (failed.length) throw new WebPodError("EIO", `deleteStorage ${id}: ${failed.join("; ")}${removed.length ? ` (removed: ${removed.join(", ")})` : ""}`);
    return { removed };
  });
}

/** What the files under `d` hold, in bytes. */
async function treeBytes(d: FileSystemDirectoryHandle): Promise<number> {
  let total = 0;
  const pending: Promise<void>[] = [];
  for await (const entry of (d as unknown as { values(): AsyncIterable<FileSystemHandle> }).values()) {
    if (entry.kind === "directory") pending.push(treeBytes(entry as FileSystemDirectoryHandle).then((n) => void (total += n)));
    else pending.push((entry as FileSystemFileHandle).getFile().then((f) => void (total += f.size), () => {}));
    // A bounded number of reads at a time.
    if (pending.length >= 64) await Promise.all(pending.splice(0));
  }
  await Promise.all(pending);
  return total;
}

/** The pods with storage in this origin (Pod.listStorage without an execution origin), sorted by id. */
export async function listLocalStorage(options: Omit<ListStorageOptions, "executionOrigin"> = {}): Promise<PodStorageInfo[]> {
  const ids = new Map<string, FileSystemDirectoryHandle[]>();
  const add = (id: string, d?: FileSystemDirectoryHandle) => {
    const dirs = ids.get(id) ?? [];
    if (d) dirs.push(d);
    ids.set(id, dirs);
  };
  const root = await opfsRoot();
  if (root) {
    for (const name of POD_DIRS) {
      const parent = await dir(root, name);
      if (!parent) continue;
      for await (const entry of (parent as unknown as { values(): AsyncIterable<FileSystemHandle> }).values()) {
        if (entry.kind === "directory") add(entry.name, entry as FileSystemDirectoryHandle);
      }
    }
  }
  for (const name of (await databases()) ?? []) {
    const prefix = DB_PREFIXES.find((p) => name.startsWith(p) && name.length > p.length);
    if (prefix) add(name.slice(prefix.length));
  }
  const inUse = await lockNamesInUse();
  const out: PodStorageInfo[] = [];
  for (const [id, dirs] of [...ids].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const info: PodStorageInfo = { id, inUse: LOCKS.some(([prefix]) => inUse.has(prefix + id)) };
    if (options.sizes) info.bytes = (await Promise.all(dirs.map(treeBytes))).reduce((a, b) => a + b, 0);
    out.push(info);
  }
  return out;
}

/** The origin's store of wpm's tool packages, kept once for every pod (docs/design/tool-store.md; the FS Worker's src/tools.js). */
const TOOLS_DIR = "webpod-tools";
/** Held shared by each FS Worker that served a tool package, while it lives: the package is in use. */
const TOOLS_USE_LOCK = "webpod:tools:use:";
const TOOL_KEY = /^[0-9a-f]{128}$/;

export interface ListSharedStorageOptions {
  /** As `DeleteStorageOptions.executionOrigin`. */
  executionOrigin?: string | false;
  /** Adds `imageChunks` and `snapshotChunks`: the bytes of the origin's image and snapshot caches (reads each file's metadata). */
  sizes?: boolean;
}

/** A tool package in the origin's store. */
export interface SharedToolInfo {
  name: string;
  version: string;
  /** Its tarball's sha512 (`sha512-<base64>`), which names it in the store. */
  integrity: string;
  /** What its files hold. */
  bytes: number;
  /** When a pod last used it (ms since the epoch). */
  lastUsed: number;
  /** An FS Worker of the origin has used it while it lives: `deleteSharedStorage` leaves it. */
  inUse: boolean;
}

/** What the pods of an origin share there: its tool packages, and with `sizes` its image and snapshot caches' bytes. */
export interface SharedStorageInfo {
  tools: SharedToolInfo[];
  imageChunks?: number;
  snapshotChunks?: number;
}

export interface DeleteSharedStorageOptions {
  /** As `DeleteStorageOptions.executionOrigin`. */
  executionOrigin?: string | false;
  /** The tool packages to delete: `true` for all of them, else their integrities. */
  tools: true | string[];
}

/** A tool package's entry: its index (.store.json) and last use (.used), or null when it is not complete. */
async function toolEntry(d: FileSystemDirectoryHandle): Promise<{ name: string; version: string; integrity: string; bytes: number; used: number } | null> {
  const text = async (name: string) => {
    try {
      return await (await (await d.getFileHandle(name)).getFile()).text();
    } catch {
      return null;
    }
  };
  let index: { format?: unknown; name?: unknown; version?: unknown; integrity?: unknown; bytes?: unknown; published?: unknown } | null = null;
  try {
    index = JSON.parse((await text(".store.json")) ?? "null");
  } catch {}
  if (!index || index.format !== 1 || typeof index.integrity !== "string") return null;
  const used = Number(await text(".used")) || Number(index.published) || 0;
  return { name: String(index.name), version: String(index.version), integrity: index.integrity, bytes: Number(index.bytes) || 0, used };
}

/** What the pods of this origin share in its storage (Pod.listSharedStorage without an execution origin). */
export async function listLocalSharedStorage(options: Omit<ListSharedStorageOptions, "executionOrigin"> = {}): Promise<SharedStorageInfo> {
  const root = await opfsRoot();
  const out: SharedStorageInfo = { tools: [] };
  if (!root) return out;
  const inUse = await lockNamesInUse();
  const tools = await dir(root, TOOLS_DIR);
  for await (const entry of tools ? (tools as unknown as { values(): AsyncIterable<FileSystemHandle> }).values() : []) {
    if (entry.kind !== "directory" || !TOOL_KEY.test(entry.name)) continue;
    const e = await toolEntry(entry as FileSystemDirectoryHandle);
    if (e) out.tools.push({ name: e.name, version: e.version, integrity: e.integrity, bytes: e.bytes, lastUsed: e.used, inUse: inUse.has(TOOLS_USE_LOCK + entry.name) });
  }
  out.tools.sort((a, b) => (a.name + "@" + a.version < b.name + "@" + b.version ? -1 : 1));
  if (options.sizes) {
    const bytesOf = async (name: string) => {
      const d = await dir(root, name);
      return d ? treeBytes(d) : 0;
    };
    out.imageChunks = await bytesOf("webpod-chunks");
    out.snapshotChunks = await bytesOf("webpod-snapshot-chunks");
  }
  return out;
}

/**
 * Deletes tool packages from this origin's store (Pod.deleteSharedStorage without an execution origin): those no FS
 * Worker uses, each under its use lock; the others are left, and said. A pod whose package went downloads it again
 * the next time it runs one of its commands.
 */
export async function deleteLocalSharedStorage(options: Omit<DeleteSharedStorageOptions, "executionOrigin">): Promise<{ removed: string[]; inUse: string[] }> {
  const which = options?.tools;
  if (which !== true && !(Array.isArray(which) && which.every((i) => typeof i === "string"))) throw new WebPodError("EINVAL", "deleteSharedStorage: tools is true or a list of integrities");
  const locks = globalThis.navigator?.locks;
  if (!locks) throw new WebPodError("UNSUPPORTED", "deleting the origin's tool packages needs Web Locks (navigator.locks)");
  const out = { removed: [] as string[], inUse: [] as string[] };
  const root = await opfsRoot();
  const tools = root && (await dir(root, TOOLS_DIR));
  if (!tools) return out;
  const names: string[] = [];
  for await (const entry of (tools as unknown as { values(): AsyncIterable<FileSystemHandle> }).values()) if (entry.kind === "directory" && TOOL_KEY.test(entry.name)) names.push(entry.name);
  const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel("webpod:tools") : null;
  try {
    for (const key of names) {
      const e = await toolEntry(await tools.getDirectoryHandle(key));
      if (!e || (which !== true && !which.includes(e.integrity))) continue;
      const gone = await locks.request(TOOLS_USE_LOCK + key, { ifAvailable: true }, async (lock) => {
        if (!lock) return false;
        await remove(tools, key);
        return true;
      });
      if (gone) {
        out.removed.push(e.integrity);
        channel?.postMessage({ type: "removed", key });
      } else out.inUse.push(e.integrity);
    }
  } finally {
    channel?.close();
  }
  return out;
}

