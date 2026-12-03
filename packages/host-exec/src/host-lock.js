// Locks host processes take on files that every process of the pod sees: SQLite's unix-dotfile locks
// (sqlite-wasm.js: node:sqlite, better-sqlite3's binding) and lmdb's write lock (impl-lmdb.js). A lock is a symlink
// to its owner, "<pid>.<thread id>.<session>.<time>.<random>", made in one step (symlink: one thread makes it, the
// others get EEXIST) and removed by its owner (unlink): one round trip each. One whose owner is gone is taken over, as
// the kernel drops a dead process's fcntl locks: removed, under the lock's takeover lock, by the thread that finds it
// still the gone owner's, then made again (whoever makes it first holds it). Gone: an owner of another page session
// (the controller's, in the pids SharedArrayBuffer: a reload counts the pids again), of another process that is not
// running (kill(pid, 0); a guest's process never takes these locks), of another thread of this process that ended
// (host.threadAlive), of this thread when it does not hold the lock (one left from before); what is not a lock of this
// form is nobody's (a directory once OWNERLESS_MS old: SQLite's own dotfile lock, an older host mode's). A process's
// locks are released when it ends (its exit, a fallback), as the kernel does with its fcntl locks.
//   The takeover lock (<lock>.takeover, taken only to take a lock over) is a directory with its owners in it,
// directories named as above. A thread comes in by making it (mkdir, then its owner in it), by renaming a gone owner
// to its own (only one of those who found it gone does), or by putting its owner in one that has had none for
// OWNERLESS_MS (left by a process that ended between the two mkdirs, or being made by one that takes that long: its
// mtime is the file server's clock); then it reads it again and holds it if no other owner in it runs (the gone ones
// are removed), else it takes its owner out (as does one that found another owner running). The later of two owners
// reads the earlier, which leaves only when it releases or does not hold the lock, and an owner is only removed by
// its thread, or once gone: two never hold it. Releasing takes the owner out, then removes the directory.

const OWNERLESS_MS = 10000;
const OWNER = /^(\d+)\.(\d+)\.([0-9a-f]+|-)\.[0-9a-z]+\.[0-9a-z]+$/;
const states = new WeakMap();

/** This thread as a lock's owner, before the time and random parts: "<pid>.<thread id>.<session>" (WASI programs get it as WEBPOD_LOCK_OWNER, impl-wasi.js). */
export const lockOwner = (ctx) => ctx.process.pid + "." + (ctx.host.thread?.tid ?? 0) + "." + (ctx.host.session || "-");

export function hostLocks(ctx) {
  let st = states.get(ctx);
  if (st) return st;
  const fs = () => ctx.requireBuiltin("fs");
  const held = new Map(); // lock path -> this thread's owner name (its symlink's target)
  const heldDirs = new Map(); // takeover lock path -> this thread's owner in it
  const self = () => ({ pid: ctx.process.pid, tid: ctx.host.thread?.tid ?? 0, session: ctx.host.session || "-" });
  const rand = () => Math.floor(Math.random() * 2 ** 32).toString(36);
  const ownerName = () => lockOwner(ctx) + "." + Date.now().toString(36) + "." + rand();
  // Whether the owner, name, of the lock at path (this thread's: mine) still runs.
  const alive = (mine, path, name) => {
    const m = OWNER.exec(name), me = self();
    if (!m) return false;
    const o = { pid: +m[1], tid: +m[2], session: m[3] };
    if (me.session !== "-" && o.session !== "-" && o.session !== me.session) return false;
    if (o.pid === me.pid) return o.tid === me.tid ? mine.get(path) === name : o.tid === 0 || (ctx.host.threadAlive?.(o.tid) ?? true);
    try { ctx.process.kill(o.pid, 0); return true; } catch (e) { return e?.code === "EPERM"; }
  };

  // ---- the takeover lock: a directory with its owners in it ----
  // It exists: this thread's owner, me, put in it when its owners are gone ("in"); "busy" when one runs (or it is
  // new), "again" when it went away meanwhile.
  const enter = (path, me) => {
    let names;
    try { names = fs().readdirSync(path); } catch (e) {
      // (not a directory, or a dangling symlink: not of this form, nobody's; unlink removes no directory)
      if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR") throw e;
      try { fs().unlinkSync(path); } catch {}
      return "again";
    }
    const owners = names.filter((n) => OWNER.test(n)).sort();
    if (owners.length) {
      if (owners.some((n) => alive(heldDirs, path, n))) return "busy";
      try { fs().renameSync(path + "/" + owners[0], path + "/" + me); } catch { return "busy"; }
      return "in";
    }
    let s;
    try { s = fs().statSync(path); } catch { return "again"; }
    if (Date.now() - s.mtimeMs < OWNERLESS_MS) return "busy";
    for (const n of names) { try { fs().rmSync(path + "/" + n, { recursive: true, force: true }); } catch {} }
    try { fs().mkdirSync(path + "/" + me); } catch { return "again"; }
    return "in";
  };
  // This thread's owner, me, is in it: whether it holds it now (no other owner in it runs).
  const settle = (path, me) => {
    let others;
    try { others = fs().readdirSync(path).filter((n) => n !== me && OWNER.test(n)); } catch { return false; }
    if (others.some((n) => alive(heldDirs, path, n))) {
      try { fs().rmdirSync(path + "/" + me); } catch {}
      try { fs().rmdirSync(path); } catch {} // (when no owner is left in it)
      return false;
    }
    for (const n of others) { try { fs().rmdirSync(path + "/" + n); } catch {} }
    heldDirs.set(path, me);
    return true;
  };
  const takeDir = (path) => {
    if (heldDirs.has(path)) return false;
    for (let tries = 0; tries < 3; tries++) {
      const me = ownerName();
      try { fs().mkdirSync(path); } catch (e) {
        if (e?.code !== "EEXIST") throw e;
        const r = enter(path, me);
        if (r === "busy") return false;
        if (r === "again") continue;
        return settle(path, me);
      }
      // (it went away meanwhile: emptied and removed by one that did not hold it)
      try { fs().mkdirSync(path + "/" + me); } catch { continue; }
      return settle(path, me);
    }
    return false;
  };
  const releaseDir = (path) => {
    const name = heldDirs.get(path);
    heldDirs.delete(path);
    try { fs().rmdirSync(path + "/" + name); } catch {}
    try { fs().rmdirSync(path); } catch {} // (another owner came in meanwhile: its own)
  };

  // ---- the lock: a symlink to its owner ----
  // What is at path: { target } (a symlink), { ino, dir, mtimeMs } (something else), null (nothing).
  const what = (path) => {
    try { return { target: fs().readlinkSync(path) }; } catch (e) { if (e?.code === "ENOENT") return null; if (e?.code !== "EINVAL") throw e; }
    try { const s = fs().lstatSync(path); return { ino: s.ino, dir: s.isDirectory(), mtimeMs: s.mtimeMs }; } catch (e) { if (e?.code === "ENOENT") return null; throw e; }
  };
  const same = (a, b) => !!a && !!b && (a.target !== undefined ? a.target === b.target : a.ino === b.ino);
  const gone = (path, w) => (w.target !== undefined ? !alive(held, path, w.target) : !w.dir || Date.now() - w.mtimeMs >= OWNERLESS_MS);
  // A gone owner's lock (w) removed, if it is still that.
  const takeOver = (path, w) => {
    const t = path + ".takeover";
    if (!takeDir(t)) return;
    try {
      if (!same(what(path), w)) return;
      if (!w.dir) { fs().unlinkSync(path); return; }
      // (a directory: what is in it, then it; rmdir does not remove a symlink made there meanwhile)
      for (const n of fs().readdirSync(path)) { try { fs().rmSync(path + "/" + n, { recursive: true, force: true }); } catch {} }
      fs().rmdirSync(path);
    } catch {} finally { releaseDir(t); }
  };
  st = {
    /** The lock at path (absolute): true once this thread holds it, false while another does. */
    take(path) {
      if (held.has(path)) return false;
      for (let tries = 0; tries < 3; tries++) {
        const me = ownerName();
        try { fs().symlinkSync(me, path); held.set(path, me); return true; } catch (e) { if (e?.code !== "EEXIST") throw e; }
        const w = what(path);
        if (!w) continue;
        if (!gone(path, w)) return false;
        takeOver(path, w);
      }
      return false;
    },
    /** The lock at path let go, this thread's (true) or not (false: nothing done). */
    release(path) {
      if (!held.delete(path)) return false;
      try { fs().unlinkSync(path); } catch {}
      return true;
    },
    holds: (path) => held.has(path),
  };
  states.set(ctx, st);
  // The locks this thread holds go when its process ends (its exit, a fallback), as a kernel's do.
  for (const end of ["exit", "fallback"]) {
    const f = ctx.host[end];
    if (typeof f === "function") ctx.host[end] = (...a) => { for (const p of [...held.keys()]) st.release(p); for (const p of [...heldDirs.keys()]) releaseDir(p); return f.apply(ctx.host, a); };
  }
  return st;
}
