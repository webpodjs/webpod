// PodFs RPC served on a MessagePort (the page side is createWorkspaceFs in @webpod/sdk).
//
// page -> worker: { id, op, args: [...], settle? } | { id, op: "settle" }
// worker -> page: { id, ok: true, value } | { id, ok: false, error: { code, errno, message } }
//                 { type: "events", events: [{ origin: "page" | "guest", type, path }] }
//
// ops map 1:1 onto WorkspaceFs methods: readFile(path), readAt(path, offset, len),
// write(path, offset, data, create, truncate, mode), readdir(path), mkdir(path, recursive, mode),
// rm(path, recursive, force), stat(path, follow), rename(from, to), chmod(path, mode),
// symlink(target, path), readlink(path).
//
// The agent's FsNotify replay of a page create hides the file for a moment. An op on a path that is
// being replayed (the path, under it or above it) first waits for that replay. The "settle" op is
// answered once the ops sent before it are done and the guest has replayed the creates and deletes
// made so far, or gave up (replays.js): the SDK sends it before starting a guest process. An op
// with settle: true (older SDKs) is answered that way too.

const OPS = new Set(["readFile", "readAt", "write", "readdir", "mkdir", "rm", "stat", "rename", "chmod", "symlink", "readlink"]);

/** The workspace paths an op touches. */
const paths = (op, args) => (op === "rename" ? [args[0], args[1]] : op === "symlink" ? [args[1]] : [args[0]]);

/**
 * Serves `ws` (a WorkspaceFs) on `port`; `settle` resolves once the guest has replayed the page
 * changes so far, `clear(paths)` (when it returns a promise) once nothing on those paths is being
 * replayed; `hidden(path)`: left out of directory listings (the workspace's local paths, which
 * the guest keeps on its data disk). Returns a function that broadcasts change events.
 */
export function serveWorkspace(ws, port, settle = async () => {}, clear = () => undefined, hidden = () => false) {
  const running = new Set();
  const serve = async (data) => {
    const { id, op, args } = data ?? {};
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
      const gate = clear(paths(op, args).filter((p) => typeof p === "string"));
      if (gate) await gate;
      let value = await ws[op](...args);
      if (op === "readdir") {
        const dir = String(args[0]).replace(/\/+$/, "");
        value = value.filter((e) => !hidden(`${dir}/${e.name}`));
      }
      if (data.settle) await settle();
      const transfer = value instanceof Uint8Array ? [value.buffer] : [];
      port.postMessage({ id, ok: true, value }, transfer);
    } catch (e) {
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
  return (events) => port.postMessage({ type: "events", events });
}
