// Locks host processes take on files that every process of the pod sees: lmdb's write lock
// (impl-lmdb.js). A lock is a directory; its owners are the directories in it named
// "<pid>.<thread id>.<session>.<time>.<random>". A thread comes in by making the lock (mkdir, then its owner in it),
// by renaming a gone owner to its own (only one of those who found it gone does), or by putting its owner in a lock
// that has had none for OWNERLESS_MS (left by a process that ended between the two mkdirs, or being made by one that
// takes that long: its mtime is the file server's clock); then it reads the lock again and holds it if no other owner
// in it runs (the gone ones are removed), else it takes its owner out and waits (as does one that found another owner
// running). So two threads never hold it: the later of two owners reads the earlier, which leaves only when it
// releases or does not hold the lock; and an owner is only removed by its thread, or once gone. Gone: an owner of
// another page session (the controller's, in the pids SharedArrayBuffer: a reload counts the pids again), of another
// process that is not running (kill(pid, 0); a guest's process never takes these locks), of another thread of this
// process that ended (host.threadAlive), of this thread when it does not hold the lock (one left from before).
// Releasing takes the thread's owner out, then removes the lock (another owner came in meanwhile: the lock is its
// own). A process's locks are released when it ends (its exit, a fallback), as the kernel does with its fcntl locks.
// Round trips to the file server: taking a free lock 3, releasing it 2.

const OWNERLESS_MS = 10000;
const OWNER = /^(\d+)\.(\d+)\.([0-9a-f]+|-)\.[0-9a-z]+\.[0-9a-z]+$/;
const states = new WeakMap();

export function hostLocks(ctx) {
  let st = states.get(ctx);
  if (st) return st;
  const fs = () => ctx.requireBuiltin("fs");
  const held = new Map(); // lock path -> this thread's owner in it
  const self = () => ({ pid: ctx.process.pid, tid: ctx.host.thread?.tid ?? 0, session: ctx.host.session || "-" });
  const rand = () => Math.floor(Math.random() * 2 ** 32).toString(36);
  const ownerName = () => { const o = self(); return o.pid + "." + o.tid + "." + o.session + "." + Date.now().toString(36) + "." + rand(); };
  const ownerOf = (name) => { const m = OWNER.exec(name); return { pid: +m[1], tid: +m[2], session: m[3] }; };
  // Whether the owner, name, of the lock at path still runs.
  const alive = (path, name) => {
    const o = ownerOf(name), me = self();
    if (me.session !== "-" && o.session !== "-" && o.session !== me.session) return false;
    if (o.pid === me.pid) return o.tid === me.tid ? held.get(path) === name : o.tid === 0 || (ctx.host.threadAlive?.(o.tid) ?? true);
    try { ctx.process.kill(o.pid, 0); return true; } catch (e) { return e?.code === "EPERM"; }
  };
  // The lock at path exists: this thread's owner, me, put in it when its owners are gone ("in"); "busy" when one runs
  // (or the lock is new), "again" when the lock went away meanwhile.
  const enter = (path, me) => {
    let names;
    try { names = fs().readdirSync(path); } catch (e) {
      // (not a directory, or a dangling symlink: not a lock of this form, nobody's; unlink removes no directory)
      if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR") throw e;
      try { fs().unlinkSync(path); } catch {}
      return "again";
    }
    const owners = names.filter((n) => OWNER.test(n)).sort();
    if (owners.length) {
      if (owners.some((n) => alive(path, n))) return "busy";
      try { fs().renameSync(path + "/" + owners[0], path + "/" + me); } catch { return "busy"; }
      return "in";
    }
    let st;
    try { st = fs().statSync(path); } catch { return "again"; }
    if (Date.now() - st.mtimeMs < OWNERLESS_MS) return "busy";
    // (what else is in it is no owner: an older form's)
    for (const n of names) { try { fs().rmSync(path + "/" + n, { recursive: true, force: true }); } catch {} }
    try { fs().mkdirSync(path + "/" + me); } catch { return "again"; }
    return "in";
  };
  // This thread's owner, me, is in the lock at path: whether it holds it now (no other owner in it runs).
  const settle = (path, me) => {
    let others;
    try { others = fs().readdirSync(path).filter((n) => n !== me && OWNER.test(n)); } catch { return false; }
    if (others.some((n) => alive(path, n))) {
      try { fs().rmdirSync(path + "/" + me); } catch {}
      try { fs().rmdirSync(path); } catch {} // (when no owner is left in it)
      return false;
    }
    for (const n of others) { try { fs().rmdirSync(path + "/" + n); } catch {} }
    held.set(path, me);
    return true;
  };
  st = {
    /** The lock at path (absolute): true once this thread holds it, false while another does. */
    take(path, mode = 0o777) {
      if (held.has(path)) return false;
      for (let tries = 0; tries < 3; tries++) {
        const me = ownerName();
        try { fs().mkdirSync(path, mode); } catch (e) {
          if (e?.code !== "EEXIST") throw e;
          const r = enter(path, me);
          if (r === "busy") return false;
          if (r === "again") continue;
          return settle(path, me);
        }
        // (the lock went away meanwhile: emptied and removed by one that did not hold it)
        try { fs().mkdirSync(path + "/" + me); } catch { continue; }
        return settle(path, me);
      }
      return false;
    },
    /** The lock at path let go (rmdir of it: SQLite's unlock), this thread's or not. */
    release(path) {
      const name = held.get(path);
      if (name === undefined) return fs().rmdirSync(path);
      held.delete(path);
      try { fs().rmdirSync(path + "/" + name); } catch {}
      try { fs().rmdirSync(path); } catch (e) { if (e?.code !== "ENOTEMPTY" && e?.code !== "ENOENT") throw e; }
    },
    holds: (path) => held.has(path),
  };
  states.set(ctx, st);
  // The locks this thread holds go when its process ends (its exit, a fallback), as a kernel's do.
  for (const end of ["exit", "fallback"]) {
    const f = ctx.host[end];
    if (typeof f === "function") ctx.host[end] = (...a) => { for (const p of [...held.keys()]) { try { st.release(p); } catch {} } return f.apply(ctx.host, a); };
  }
  return st;
}
