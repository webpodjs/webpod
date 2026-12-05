// PodFs RPC served on a MessagePort (the page side is createWorkspaceFs in @webpodjs/sdk).
//
// page -> worker: { id, op, args: [...], settle? } | { id, op: "settle" } | { op: "replayed", args: [seq] }
// worker -> page: { id, ok: true, value } | { id, ok: false, error: { code, errno, message } }
//                 { type: "events", events: [{ origin: "page" | "guest", type, path, dir? }], seq }
//
// ops map 1:1 onto WorkspaceFs methods: readFile(path), readAt(path, offset, len),
// write(path, offset, data, create, truncate, mode, last), readdir(path), mkdir(path, recursive, mode),
// rm(path, recursive, force), stat(path, follow), rename(from, to), chmod(path, mode),
// symlink(target, path), readlink(path), sync() (contents and metadata to storage: a durable
// writeFile).
//
// The agent's FsNotify replay of a page create hides the file for a moment. An op on a path that is
// being replayed (the path, under it or above it; a read only the path itself) first waits for that
// replay, and a directory listing shows the page's view meanwhile: a created entry under its own
// name (not the agent's temporary one), a deleted one not back for a moment. The "settle" op is
// answered once the ops sent before it are done and the guest has replayed the creates and deletes
// made so far, or gave up (replays.js): the SDK sends it before starting a guest process. An op
// with settle: true (older SDKs) is answered that way too.

const OPS = new Set(["readFile", "readAt", "write", "readdir", "mkdir", "rm", "stat", "rename", "chmod", "symlink", "readlink", "sync"]);
const READS = new Set(["readFile", "readAt", "readdir", "stat", "readlink"]);
/** The agent's temporary name suffix (replays.js). */
const TMP = ".~wp";

/** The workspace paths an op touches. */
const paths = (op, args) => (op === "rename" ? [args[0], args[1]] : op === "symlink" ? [args[1]] : [args[0]]);

/**
 * Serves `ws` (a WorkspaceFs) on `port`. Hooks: `settle()` resolves once the guest has replayed
 * the page changes so far; `clear(paths, read)` (when it returns a promise) once nothing on those
 * paths is being replayed; `pending(path)`: "create" or "delete" while that replay is pending;
 * `hidden(path)`: left out of directory listings (the workspace's local paths, which the guest
 * keeps on its data disk); `replayed(seq)`: the page says the guest has replayed the events
 * broadcast up to `seq` (`{ op: "replayed", args: [seq] }`, no answer); `changed()`: after an op
 * that may have changed the tree, before it is answered. Returns a function that broadcasts change
 * events (and the seq they reach).
 */
export function serveWorkspace(ws, port, { settle = async () => {}, clear = () => undefined, pending = () => undefined, hidden = () => false, replayed = () => {}, changed = () => {} } = {}) {
  const running = new Set();
  const serve = async (data) => {
    const { id, op, args } = data ?? {};
    if (op === "replayed") {
      if (Number.isInteger(args?.[0])) replayed(args[0]);
      return;
    }
    if (op === "settle") {
      await Promise.allSettled([...running]);
      await settle();
      port.postMessage({ id, ok: true, value: null });
      return;
    }
    if (!OPS.has(op) || !Array.isArray(args)) {
      port.postMessage({ id, ok: false, error: { code: "EINVAL", errno: 22, message: `unknown op ${op}` } });
      return;
    }
    try {
      // Called at once when nothing waits: ops then reach the workspace in arrival order.
      const gate = clear(paths(op, args).filter((p) => typeof p === "string"), READS.has(op));
      if (gate) await gate;
      let value = await ws[op](...args);
      if (op === "readdir") value = listing(String(args[0]).replace(/\/+$/, ""), value, pending, hidden);
      if (!READS.has(op)) changed();
      if (data.settle) await settle();
      const transfer = value instanceof Uint8Array ? [value.buffer] : [];
      port.postMessage({ id, ok: true, value }, transfer);
    } catch (e) {
      if (!READS.has(op)) changed(); // it may have changed some of the tree
      port.postMessage({ id, ok: false, error: { code: e?.code ?? "EIO", errno: e?.errno ?? 5, message: String(e?.message ?? e) } });
    }
  };
  port.onmessage = ({ data }) => {
    const run = serve(data);
    if (data?.op === "settle") return;
    running.add(run);
    void run.finally(() => running.delete(run));
  };
  port.start?.();
  return (events, seq) => port.postMessage({ type: "events", events, seq });
}

/** `entries` of `dir` as the page sees them: without local paths, and replays in progress. */
function listing(dir, entries, pending, hidden) {
  const names = new Set(entries.map((e) => e.name));
  const out = [];
  for (const e of entries) {
    const path = `${dir}/${e.name}`;
    if (hidden(path) || pending(path) === "delete") continue;
    if (e.name.endsWith(TMP)) {
      const name = e.name.slice(0, -TMP.length);
      if (pending(`${dir}/${name}`) === "create") {
        if (!names.has(name)) out.push({ ...e, name });
        continue;
      }
    }
    out.push(e);
  }
  return out;
}
