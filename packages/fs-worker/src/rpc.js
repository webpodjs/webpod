// PodFs RPC served on a MessagePort (the page side is createWorkspaceFs in @webpod/sdk).
//
// page -> worker: { id, op, args: [...] }
// worker -> page: { id, ok: true, value } | { id, ok: false, error: { code, errno, message } }
//                 { type: "events", events: [{ origin: "page" | "guest", type, path }] }
//
// ops map 1:1 onto WorkspaceFs methods: readFile(path), readAt(path, offset, len),
// write(path, offset, data, create, truncate, mode), readdir(path), mkdir(path, recursive, mode),
// rm(path, recursive, force), stat(path, follow), rename(from, to), chmod(path, mode),
// symlink(target, path), readlink(path).

const OPS = new Set(["readFile", "readAt", "write", "readdir", "mkdir", "rm", "stat", "rename", "chmod", "symlink", "readlink"]);

/** Serves `ws` (a WorkspaceFs) on `port`. Returns a function that broadcasts change events. */
export function serveWorkspace(ws, port) {
  port.onmessage = async ({ data }) => {
    const { id, op, args } = data ?? {};
    if (!OPS.has(op) || !Array.isArray(args)) {
      port.postMessage({ id, ok: false, error: { code: "EINVAL", errno: 22, message: `unknown op ${op}` } });
      return;
    }
    try {
      const value = await ws[op](...args);
      const transfer = value instanceof Uint8Array ? [value.buffer] : [];
      port.postMessage({ id, ok: true, value }, transfer);
    } catch (e) {
      port.postMessage({ id, ok: false, error: { code: e?.code ?? "EIO", errno: e?.errno ?? 5, message: String(e?.message ?? e) } });
    }
  };
  port.start?.();
  return (events) => port.postMessage({ type: "events", events });
}
