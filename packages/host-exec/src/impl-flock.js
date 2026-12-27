// flock(2) for host processes: DeepSeek Harness' @deepseek-ai/node-addon-system (its lib/flock.js loads
// bin/<libc>/system.node, whose tryLock(fd, callback) takes an exclusive, nonblocking flock on fd and calls back with
// 0 or the errno, positive: substitutes.js NAPI). A chunk (lazy.js), loaded at the addon's dlopen.
//   The lock of a file is one of host-lock.js's, the locks every host process of the pod sees (a symlink to its owner,
// taken in one round trip, taken over from an owner that is gone), at LOCK_DIR/<dev>.<ino> (the file's device and
// inode: one lock per file, whatever its path), held by the open file (MountVfs's entry, which dup'd fds share), as
// flock's are by the open file description:
// - tryLock on an fd whose open file holds the lock: granted again (flock converts a lock it holds);
// - on another open file of the same file, in this process or another: EWOULDBLOCK (11), as LOCK_NB;
// - released when the last fd of its open file closes (MountVfs's unlock), and when the process ends (host-lock.js:
//   its exit, a fallback; a process that is gone without either, its Worker ended, loses it to the next taker).
// Limits: the guest's flock does not see these locks, nor the other way round (the FS Worker's 9P server grants every
// Tlock); a thread holds its own (host-lock.js's owner is a thread). Without the workspace's directory for them (no
// /workspace) the locks are the process's own: its open files exclude each other only.
import { hostLocks } from "./host-lock.js";

const LOCK_DIR = "/workspace/.webpod/locks/flock";
const EBADF = 9, EWOULDBLOCK = 11;
// A VFS error's errno (negative, as libuv's), as the binding gives it.
const errnoOf = (e, other) => (typeof e?.errno === "number" && e.errno !== 0 ? Math.abs(e.errno) : other);
const states = new WeakMap();

function flockState(ctx) {
  let st = states.get(ctx);
  if (st) return st;
  const vfs = ctx.host.vfs;
  // open file (MountVfs entry) -> its lock's path; path -> open file, for a process without LOCK_DIR
  const held = new Map(), local = new Map();
  let dir;
  const lockDir = () => {
    if (dir !== undefined) return dir;
    try { ctx.requireBuiltin("fs").mkdirSync(LOCK_DIR, { recursive: true }); dir = LOCK_DIR; } catch (e) {
      ctx.host.trace?.("flock", LOCK_DIR + ": " + (e?.code ?? e) + "; this process's locks only");
      dir = null;
    }
    return dir;
  };
  const unlock = (f) => {
    const path = held.get(f);
    if (path === undefined) return;
    held.delete(f);
    f.unlock = undefined;
    if (local.get(path) === f) local.delete(path);
    else try { hostLocks(ctx).release(path); } catch {}
  };
  st = { vfs, held, local, lockDir, unlock };
  states.set(ctx, st);
  return st;
}

/** The binding of node-addon-system's system.node: tryLock(fd, callback(errno)). */
export function flockBinding(ctx) {
  return {
    tryLock(fd, callback) {
      if (typeof callback !== "function") throw new TypeError("tryLock(fd, callback): callback must be a function");
      const st = flockState(ctx);
      // Called back as node's async work is, in a later turn; the request keeps the loop alive until then.
      ctx.loop.ref();
      const done = (errno) => ctx.host.defer(() => { ctx.loop.refs--; ctx.loop.callback(callback, errno); });
      const f = Number.isInteger(fd) ? st.vfs.fds.get(fd) : undefined;
      if (!f) return done(EBADF);
      if (st.held.has(f)) return done(0);
      let s;
      try { s = st.vfs.fstat(fd); } catch (e) { return done(errnoOf(e, EBADF)); }
      const dir = st.lockDir();
      const path = (dir ?? "") + "/" + s.dev + "." + s.ino;
      let got;
      if (dir === null) {
        got = !st.local.has(path);
        if (got) st.local.set(path, f);
      } else {
        try { got = hostLocks(ctx).take(path); } catch (e) { return done(errnoOf(e, EWOULDBLOCK)); }
      }
      if (!got) return done(EWOULDBLOCK);
      st.held.set(f, path);
      f.unlock = () => st.unlock(f);
      done(0);
    },
  };
}
