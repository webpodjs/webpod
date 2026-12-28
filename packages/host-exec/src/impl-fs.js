// internalBinding('fs'), 'fs_dir', 'modules' over a synchronous VFS (ctx.host.vfs): the 9P client in the
// browser, node's own fs in the vm spike. VFS errors carry { code, errno } (negative errno, libuv style).
import { impls } from "./impls.js";
const te = new TextEncoder();
const td = new TextDecoder();
// uv_dirent_type_t
const DT = { unknown: 0, file: 1, dir: 2, link: 3, fifo: 4, socket: 5, char: 6, block: 7 };
const TEMP_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const tempSuffix = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), (x) => TEMP_CHARS[x % 62]).join("");
const pathStr = (p) => (typeof p === "string" ? p : p instanceof Uint8Array ? td.decode(p) : String(p));

// fs.cpSync's C++ parts (node_file.cc CpSyncCheckPaths, CpSyncCopyDir, CpSyncOverrideFile; lib/internal/fs/cp/cp-sync.js
// does the rest), on node's own sync fs, with the checks and errors of lib/internal/fs/cp/cp.js.
function cpSync(ctx) {
  const fs = () => ctx.requireBuiltin("fs");
  const path = () => ctx.requireBuiltin("path");
  const codes = () => ctx.requireBuiltin("internal/errors").codes;
  const errno = () => ctx.internalBinding("constants").os.errno;
  const cpError = (code, message, p, err) => new (codes()[code])({ message, path: p, syscall: "cp", errno: errno()[err], code: err });
  const statOf = (p, deref) => (deref ? fs().statSync : fs().lstatSync)(p, { bigint: true, throwIfNoEntry: false });
  const identical = (a, b) => b.ino && b.dev && b.ino === a.ino && b.dev === a.dev;
  const isSubdir = (src, dest) => { const { resolve, sep } = path(); const s = resolve(src).split(sep).filter(Boolean), d = resolve(dest).split(sep).filter(Boolean); return s.every((x, i) => d[i] === x); };
  const copyLink = (src, dest, destStat, verbatim) => {
    const { isAbsolute, resolve, dirname } = path();
    let target = fs().readlinkSync(src);
    if (!verbatim && !isAbsolute(target)) target = resolve(dirname(src), target);
    if (!destStat) return fs().symlinkSync(target, dest);
    let destTarget;
    try { destTarget = fs().readlinkSync(dest); } catch (e) { if (e.code === "EINVAL") { fs().unlinkSync(dest); return fs().symlinkSync(target, dest); } throw e; }
    if (!isAbsolute(destTarget)) destTarget = resolve(dirname(dest), destTarget);
    if (fs().statSync(src).isDirectory() && isSubdir(target, destTarget)) throw cpError("ERR_FS_CP_EINVAL", "cannot copy " + target + " to a subdirectory of self " + destTarget, dest, "EINVAL");
    if (fs().statSync(dest).isDirectory() && isSubdir(destTarget, target)) throw cpError("ERR_FS_CP_SYMLINK_TO_SUBDIRECTORY", "cannot overwrite " + destTarget + " with " + target, dest, "EINVAL");
    fs().unlinkSync(dest);
    return fs().symlinkSync(target, dest);
  };
  const overrideFile = (src, dest, mode, preserveTimestamps) => {
    fs().unlinkSync(dest);
    fs().copyFileSync(src, dest, mode);
    if (preserveTimestamps) { const st = fs().statSync(src); fs().utimesSync(dest, st.atime, st.mtime); }
  };
  const copyDir = (src, dest, force, deref, errorOnExist, verbatim, preserveTimestamps) => {
    if (!statOf(dest, false)) fs().mkdirSync(dest, { recursive: true });
    for (const name of fs().readdirSync(src)) {
      const s = src + "/" + name, d = dest + "/" + name;
      const st = statOf(s, deref), dst = statOf(d, deref);
      if (st.isDirectory()) copyDir(s, d, force, deref, errorOnExist, verbatim, preserveTimestamps);
      else if (st.isSymbolicLink()) copyLink(s, d, dst, verbatim);
      else if (!dst) { fs().copyFileSync(s, d); if (preserveTimestamps) fs().utimesSync(d, Number(st.atimeMs) / 1000, Number(st.mtimeMs) / 1000); }
      else if (force) overrideFile(s, d, 0, preserveTimestamps);
      else if (errorOnExist) throw cpError("ERR_FS_CP_EEXIST", d + " already exists", d, "EEXIST");
    }
  };
  // fs.rmSync (node_file.cc RmSync: std::filesystem::remove / remove_all, symlinks not followed): retried on EBUSY,
  // EMFILE, ENFILE, ENOTEMPTY and EPERM, maxRetries times (no wait: node's is sleep() of whole seconds); its errors.
  const RM_MESSAGES = { EPERM: "Operation not permitted:", ENOTEMPTY: "Directory not empty:", ENOTDIR: "Not a directory:", EACCES: "Permission denied:" };
  const rmSync = (p, maxRetries, recursive) => {
    p = pathStr(p);
    const st = fs().lstatSync(p, { throwIfNoEntry: false });
    if (!st) return;
    if (st.isDirectory() && !recursive) throw Object.assign(new Error("Path is a directory: " + p), { code: "ERR_FS_EISDIR" });
    const remove = (q) => {
      if (fs().lstatSync(q).isDirectory()) { for (const n of fs().readdirSync(q)) remove(q + "/" + n); fs().rmdirSync(q); }
      else fs().unlinkSync(q);
    };
    let err;
    for (; maxRetries >= 0; maxRetries--) {
      try { remove(p); return; } catch (e) { err = e; }
      if (err.code === "ENOENT") return;
      if (!["EBUSY", "EMFILE", "ENFILE", "ENOTEMPTY", "EPERM"].includes(err.code)) break;
    }
    const known = RM_MESSAGES[err.code], code = known ? err.code : "UNKNOWN";
    const e = new Error(code + ", " + (known ?? "Unknown error: " + err.message) + " '" + p + "'");
    throw Object.assign(e, { errno: known ? errno()[code] : -4094, code, path: p, syscall: "rm" });
  };
  return {
    rmSync,
    cpSyncCheckPaths: (src, dest, deref, recursive) => {
      src = String(src); dest = String(dest);
      const srcStat = statOf(src, deref);
      if (!srcStat) throw new (ctx.requireBuiltin("internal/errors").UVException)({ errno: errno().ENOENT ? -errno().ENOENT : -2, code: "ENOENT", syscall: "cp", path: src });
      const destStat = statOf(dest, deref);
      if (destStat) {
        if (identical(srcStat, destStat)) throw cpError("ERR_FS_CP_EINVAL", "src and dest cannot be the same " + dest, dest, "EINVAL");
        if (srcStat.isDirectory() && !destStat.isDirectory()) throw cpError("ERR_FS_CP_DIR_TO_NON_DIR", "cannot overwrite non-directory " + dest + " with directory " + src, dest, "EISDIR");
        if (!srcStat.isDirectory() && destStat.isDirectory()) throw cpError("ERR_FS_CP_NON_DIR_TO_DIR", "cannot overwrite directory " + dest + " with non-directory " + src, dest, "ENOTDIR");
      }
      if (srcStat.isDirectory() && !recursive) throw cpError("ERR_FS_EISDIR", "Recursive option is required to copy a directory: " + src, src, "EISDIR");
      if (srcStat.isDirectory() && isSubdir(src, dest)) throw cpError("ERR_FS_CP_EINVAL", "cannot copy " + src + " to a subdirectory of self " + dest, dest, "EINVAL");
      // A dest parent that is src itself (through a link) is a subdirectory too; a missing parent is made.
      const { resolve, dirname } = path();
      const srcParent = resolve(dirname(src));
      for (let p = resolve(dirname(dest)); p !== srcParent && p !== "/"; p = dirname(p)) {
        const st = statOf(p, true);
        if (!st) continue;
        if (identical(srcStat, st)) throw cpError("ERR_FS_CP_EINVAL", "cannot copy " + src + " to a subdirectory of self " + dest, dest, "EINVAL");
      }
      if (!statOf(dirname(resolve(dest)), true)) fs().mkdirSync(dirname(resolve(dest)), { recursive: true });
    },
    cpSyncCopyDir: (src, dest, force, deref, errorOnExist, verbatim, preserveTimestamps) => copyDir(String(src), String(dest), force, deref, errorOnExist, verbatim, preserveTimestamps),
    cpSyncOverrideFile: (src, dest, mode, preserveTimestamps) => overrideFile(String(src), String(dest), mode, preserveTimestamps),
  };
}

Object.assign(impls, {
  fs: (ctx, b) => {
    const vfs = ctx.host.vfs;
    // libuv resolves relative paths against the process cwd; the VFS takes absolute ones.
    const abs = (p) => {
      const s = pathStr(p);
      if (s.startsWith("/")) return s;
      const out = [];
      for (const c of (ctx.host.cwd + "/" + s).split("/")) { if (!c || c === ".") continue; if (c === "..") out.pop(); else out.push(c); }
      // (a trailing slash, or "/.", kept: the path names a directory then)
      return "/" + out.join("/") + (out.length && s !== "." && /(?:^|\/)\.$/.test(s) ? "/." : out.length && s.endsWith("/") ? "/" : "");
    };
    // mkdir -p's path without a trailing slash (but for an end that is no directory, mkdirp's slash), in a batch or not.
    const mkdirpOf = (path, mode, batch) => {
      const p = abs(path), q = p.replace(/\/\.?$/, "") || "/", slow = (x) => mkdirp(x, mode, q !== p);
      return batch ? vfs.begin("mkdirp", q, mode, slow) : slow(q);
    };
    const errors = () => ctx.requireBuiltin("internal/errors");
    const uvErr = (e, syscall, path, dest) => {
      if (!e || typeof e.errno !== "number") return e;
      const ctxo = { errno: e.errno, code: e.code, syscall };
      if (path !== undefined) ctxo.path = pathStr(path);
      if (dest !== undefined) ctxo.dest = pathStr(dest);
      const err = new (errors().UVException)(ctxo);
      // (a read of stdin a signal interrupted: which)
      if (e.signal) err.signal = e.signal;
      return err;
    };
    const { kUsePromises } = b;
    class FSReqCallback { constructor(bigint) { this.bigint = bigint; } }
    // close(): in a batch, as fs.close.
    class FileHandle { constructor(fd) { this.fd = fd; } getAsyncId() { return -1; } close() { const fd = this.fd; return batched(kUsePromises, "close", undefined, undefined, () => (vfs.begin ? vfs.begin("close", fd) : () => vfs.close(fd))); } releaseFD() { const fd = this.fd; this.fd = -1; return fd; } }
    // Runs op synchronously; delivers the result as node would for req (sync: throw / return,
    // FSReqCallback: oncomplete on a later turn, kUsePromises: a promise).
    const call = (req, syscall, path, dest, op) => {
      let result, error;
      ctx.host.fsOp = syscall + (req === undefined ? "Sync" : "");
      ctx.host.diagOps?.push(ctx.host.fsOp + " " + (path === undefined ? "" : pathStr(path)));
      try { result = op(); } catch (e) { error = uvErr(e, syscall, path, dest); }
      ctx.host.fsOp = undefined;
      if (req === undefined) { if (error) throw error; return result; }
      if (req === kUsePromises) return error ? Promise.reject(error) : Promise.resolve(result);
      // A pending request keeps the loop alive, as a libuv fs request does; completion is a callback into JS.
      ctx.loop.ref();
      ctx.host.defer(() => { ctx.loop.refs--; ctx.loop.callback(() => (error ? req.oncomplete(error) : req.oncomplete(null, result))); });
    };
    // Asynchronous calls that the VFS can do in two phases (vfs.begin: stat, lstat, open, close, fstat, mkdir) are queued
    // for the end of this turn: the batch sends all its requests, waits once, then finishes each. As with
    // libuv's thread pool, concurrent asynchronous calls have no order among themselves; each completes as above.
    const batch = [];
    const flush = () => {
      const items = batch.splice(0);
      const bs = (ctx.host.batchSizes ??= {}); const bk = items.length > 8 ? "9+" : String(items.length); bs[bk] = (bs[bk] ?? 0) + 1;
      ctx.host.fsOp = "batch";
      // (each one's finish, or what its begin threw, on the item)
      for (let i = 0; i < items.length; i++) { const it = items[i]; try { it.fin = it.begin(); } catch (e) { it.e = e; } }
      ctx.host.fsOp = undefined;
      // Once their replies are in: at once (vfs.drain) or on a later turn (vfs.whenDrained), as libuv's thread
      // pool completes them while the loop goes on.
      if (vfs.whenDrained) vfs.whenDrained(() => finish(items)); else { vfs.drain?.(); finish(items); }
    };
    const finish = (items) => {
      if (ctx.loop.exiting) return;
      items.forEach((it) => {
        let result, error;
        try { if (it.e) throw it.e; result = it.then(it.fin()); } catch (e) { error = uvErr(e, it.syscall, it.path, it.dest); }
        ctx.loop.refs--;
        // A settled promise is a callback too: the loop must look again once its reactions ran (they may have been
        // the last work; without this the process stays alive with nothing to wait for, as prettier with two files).
        if (it.req === kUsePromises) ctx.loop.callback(() => (error ? it.reject(error) : it.resolve(result)));
        else ctx.loop.callback(() => (error ? it.req.oncomplete(error) : it.req.oncomplete(null, result)));
      });
    };
    const same = (x) => x;
    const batched = (req, syscall, path, dest, begin, then = same) => {
      if (req === undefined || !vfs.begin) return call(req, syscall, path, dest, () => { const fin = begin(); vfs.drain?.(); return then(fin()); });
      ctx.loop.ref();
      if (!batch.length) (ctx.host.deferIdle ?? ctx.host.defer)(flush);
      ctx.host.diagOps?.push("batch " + syscall + " " + (path === undefined ? "" : pathStr(path)));
      const it = { req, syscall, path, dest, begin, then, fin: null, e: undefined };
      batch.push(it);
      if (req === kUsePromises) return new Promise((resolve, reject) => Object.assign(it, { resolve, reject }));
    };
    // node's stat array: dev, mode, nlink, uid, gid, rdev, blksize, ino, size, blocks, then the times as [sec, nsec]
    // (straight from st, through one array of this binding's:, an array of each and a closure per stat before)
    const sv = new Float64Array(18);
    const nsAt = (i, ms) => { sv[i] = Math.floor(ms / 1000); sv[i + 1] = Math.round((ms % 1000) * 1e6); };
    const statFill = (st, bigint, out = bigint ? b.bigintStatValues : b.statValues, offset = 0) => {
      sv[0] = st.dev; sv[1] = st.mode; sv[2] = st.nlink; sv[3] = st.uid; sv[4] = st.gid; sv[5] = st.rdev; sv[6] = st.blksize; sv[7] = st.ino; sv[8] = st.size; sv[9] = st.blocks;
      nsAt(10, st.atimeMs); nsAt(12, st.mtimeMs); nsAt(14, st.ctimeMs); nsAt(16, st.birthtimeMs ?? st.ctimeMs);
      for (let i = 0; i < 18; i++) out[offset + i] = bigint ? BigInt(Math.trunc(sv[i])) : sv[i];
      return out;
    };
    // Sync calls return the shared stat array (as node); an async result is delivered later, after other
    // calls may have reused that array, so it gets its own (node fills the shared one right before the callback).
    const own = (req, bigint) => (req === undefined ? undefined : bigint ? new BigInt64Array(18) : new Float64Array(18));
    const statOp = (follow) => (path, bigint, req, throwIfNoEntry) => {
      if (req === undefined && throwIfNoEntry === false) { try { return statFill(vfs.stat(abs(path), follow), bigint); } catch (e) { if (e?.code === "ENOENT" || e?.code === "ENOTDIR") return undefined; throw uvErr(e, follow ? "stat" : "lstat", path); } }
      return batched(req, follow ? "stat" : "lstat", path, undefined, () => vfs.begin ? vfs.begin("stat", abs(path), follow) : () => vfs.stat(abs(path), follow), (st) => statFill(st, bigint, own(req, bigint)));
    };
    // Names in the requested encoding: 'buffer' gives Buffers, as node's StringBytes::Encode.
    const encName = (s, encoding) => (encoding === "buffer" ? ctx.requireBuiltin("buffer").Buffer.from(s) : s);
    const direntsOf = (list, encoding, withTypes) => {
      const names = list.map((e) => encName(e[0], encoding));
      return withTypes ? [names, list.map((e) => DT[e[1]] ?? 0)] : names;
    };
    const dirents = (path, encoding, withTypes) => direntsOf(vfs.readdir(abs(path)), encoding, withTypes);
    // libuv's MKDirpSync: the full path first, parents only on ENOENT (one call when the parent exists).
    // Returns the first directory created, as node's mkdir({ recursive }) does. slash: the path had a trailing one,
    // which an end that is no directory makes ENOTDIR (node's stat of "file/" after the EEXIST).
    const mkdirp = (p, mode, slash) => {
      try { vfs.mkdir(p, mode); return p; } catch (e) {
        if (e.code === "EEXIST") { if (!vfs.knownDir?.(p) && !vfs.stat(p, true).isDir) throw slash ? Object.assign(new Error("ENOTDIR"), { code: "ENOTDIR", errno: -20 }) : Object.assign(new Error("EEXIST"), { code: "EEXIST", errno: -17 }); return undefined; }
        if (e.code !== "ENOENT") throw e;
        const parent = p.slice(0, p.lastIndexOf("/")) || "/";
        if (parent === p) throw e;
        const first = mkdirp(parent, mode);
        try { vfs.mkdir(p, mode); } catch (e2) { if (e2.code !== "EEXIST") throw e2; }
        return first ?? p;
      }
    };
    // fs.watchFile: libuv's uv_fs_poll. A stat now and then every interval; the first only records (an error is
    // reported), then a change of what libuv compares (not atime) or of the error is onchange(status, stats) with
    // stats the current values then the previous ones (zeros for a file that is not there).
    const ZERO = { dev: 0, mode: 0, nlink: 0, uid: 0, gid: 0, rdev: 0, blksize: 0, ino: 0, size: 0, blocks: 0, atimeMs: 0, mtimeMs: 0, ctimeMs: 0, birthtimeMs: 0 };
    const sameStat = (a, b) => ["ctimeMs", "mtimeMs", "birthtimeMs", "size", "mode", "uid", "gid", "ino", "dev"].every((k) => (a[k] ?? a.ctimeMs) === (b[k] ?? b.ctimeMs));
    class StatWatcher {
      constructor(bigint) { this.bigint = bigint; this.timer = null; this.refd = true; this.counted = false; this.busy = 0; this.last = ZERO; }
      live() { const want = this.refd && this.timer !== null; if (want !== this.counted) { this.counted = want; if (want) ctx.loop.ref(); else ctx.loop.unref(); } }
      start(path, interval) {
        if (this.timer !== null) return 0;
        this.path = abs(path); this.interval = Math.max(1, interval);
        // libuv starts the first stat at once; its result comes on a later turn.
        const first = this.stat();
        this.timer = ctx.host.setTimeout(() => this.poll(first), 0);
        this.live();
        return 0;
      }
      stat() { try { return { st: vfs.stat(this.path, true), err: 0 }; } catch (e) { return { st: null, err: typeof e?.errno === "number" ? e.errno : -2 }; } }
      poll(result = this.stat()) {
        const { st, err } = result;
        if (err) { if (this.busy !== err) { this.busy = err; this.emit(err, ZERO, this.last); } }
        else {
          const prev = this.last, report = this.busy < 0 || (this.busy > 0 && !sameStat(prev, st));
          this.last = st;
          this.busy = 1;
          if (report) this.emit(0, st, prev);
        }
        if (this.timer !== null) this.timer = ctx.host.setTimeout(() => this.poll(), this.interval);
      }
      emit(status, curr, prev) {
        const arr = this.bigint ? new BigInt64Array(36) : new Float64Array(36);
        statFill(curr, this.bigint, arr, 0);
        statFill(prev, this.bigint, arr, 18);
        ctx.loop.callback(() => this.onchange?.(status, arr));
      }
      close() { if (this.timer !== null) ctx.host.clearTimeout(this.timer); this.timer = null; this.live(); }
      ref() { this.refd = true; this.live(); }
      unref() { this.refd = false; this.live(); }
      hasRef() { return this.refd && this.timer !== null; }
      getAsyncId() { return -1; }
    }
    ctx.fsCore = { abs, call, encName };
    return {
      FSReqCallback, FileHandle, StatWatcher,
      statValues: b.statValues, bigintStatValues: b.bigintStatValues,
      access: (path, mode, req) => call(req, "access", path, undefined, () => vfs.access(abs(path), mode)),
      existsSync: (path) => { try { vfs.stat(abs(path), true); return true; } catch { return false; } },
      open: (path, flags, mode, req) => batched(req, "open", path, undefined, () => (vfs.begin ? vfs.begin("open", abs(path), flags, mode) : () => vfs.open(abs(path), flags, mode))),
      openFileHandle: (path, flags, mode, req) => batched(req, "open", path, undefined, () => (vfs.begin ? vfs.begin("open", abs(path), flags, mode) : () => vfs.open(abs(path), flags, mode)), (fd) => new FileHandle(fd)),
      // closeSync waits only when the fd has writes on their way (P9Vfs.close: their failure is its error), not for the
      // Tclunk alone.
      close: (fd, req) => (req === undefined ? call(req, "close", undefined, undefined, () => vfs.close(fd)) : batched(req, "close", undefined, undefined, () => (vfs.begin ? vfs.begin("close", fd) : () => vfs.close(fd)))),
      read: (fd, buffer, offset, length, position, req) => {
        const op = () => vfs.read(fd, buffer, offset, length, position === null || position < 0 ? -1 : Number(position));
        // An asynchronous read of an empty stdin pipe waits without blocking the thread, as libuv's thread pool
        // read does: the process keeps running meanwhile (esbuild-wasm's Go runtime answers on stdout while its
        // stdin read is pending).
        // So does one of a pipe at fd 3 and up that the parent gave this process.
        if (fd === 0 && req !== undefined && ctx.host.stdinBlocked?.()) {
          ctx.loop.ref();
          const later = new Promise((resolve) => ctx.host.whenStdin(() => { ctx.loop.refs--; resolve(call(req, "read", undefined, undefined, op)); }));
          return req === kUsePromises ? later : undefined;
        }
        if (fd > 2 && req !== undefined && ctx.host.fdBlocked?.(fd)) {
          ctx.loop.ref();
          const later = new Promise((resolve) => ctx.host.whenFd(fd, () => { ctx.loop.refs--; resolve(call(req, "read", undefined, undefined, op)); }));
          return req === kUsePromises ? later : undefined;
        }
        return call(req, "read", undefined, undefined, op);
      },
      readBuffers: (fd, buffers, position, req) => call(req, "read", undefined, undefined, () => { let n = 0; for (const bf of buffers) { const k = vfs.read(fd, bf, 0, bf.byteLength, position < 0 || position == null ? -1 : position + n); n += k; if (k < bf.byteLength) break; } return n; }),
      // An asynchronous write does not wait for the server (P9Vfs.writeBehind; errors at close/fsync).
      writeBuffer: (fd, buffer, offset, length, position, req) => call(req, "write", undefined, undefined, () => (req && vfs.writeBehind ? vfs.writeBehind : vfs.write).call(vfs, fd, buffer, offset, length, position === null || position < 0 ? -1 : Number(position))),
      writeBuffers: (fd, buffers, position, req) => call(req, "write", undefined, undefined, () => { let n = 0; for (const bf of buffers) n += vfs.write(fd, bf, 0, bf.byteLength, position == null || position < 0 ? -1 : position + n); return n; }),
      writeString: (fd, str, pos, enc, req) => call(req, "write", undefined, undefined, () => { const bytes = enc && enc !== "utf8" && enc !== "utf-8" ? ctx.requireBuiltin("buffer").Buffer.from(str, enc) : te.encode(str); return vfs.write(fd, bytes, 0, bytes.length, pos == null || pos < 0 ? -1 : pos); }),
      stat: statOp(true), lstat: statOp(false),
      fstat: (fd, bigint, req, shouldNotThrow) => batched(req, "fstat", undefined, undefined, () => (vfs.begin ? vfs.begin("fstat", fd) : () => vfs.fstat(fd)), (st) => statFill(st, bigint, own(req, bigint))),
      statfs: (path, bigint, req) => call(req, "statfs", path, undefined, () => { const o = req === undefined ? (bigint ? b.bigintStatFsValues : b.statFsValues) : bigint ? new BigInt64Array(7) : new Float64Array(7); const v = [0x01021997, 4096, 1e6, 5e5, 5e5, 1e6, 5e5]; v.forEach((x, i) => (o[i] = bigint ? BigInt(x) : x)); return o; }),
      readdir: (path, encoding, withTypes, req) => !vfs.begin ? call(req, "scandir", path, undefined, () => dirents(path, encoding, withTypes))
        : batched(req, "scandir", path, undefined, () => vfs.begin("readdir", abs(path)), (list) => direntsOf(list, encoding, withTypes)),
      // In a batch, in one round trip; mkdir -p falls back to libuv's order, the full path
      // first, then the parents on ENOENT.
      mkdir: (path, mode, recursive, req) => !vfs.begin ? call(req, "mkdir", path, undefined, () => (recursive ? mkdirpOf(path, mode, false) : vfs.mkdir(abs(path), mode)))
        : batched(req, "mkdir", path, undefined, () => (recursive ? mkdirpOf(path, mode, true) : vfs.begin("mkdir", abs(path), mode)), (x) => (recursive ? x : undefined)),
      // mkdtemp(3): the prefix and six random characters, relative to the cwd as given.
      mkdtemp: (prefix, enc, req) => call(req, "mkdtemp", prefix, undefined, () => { for (;;) { const p = pathStr(prefix) + tempSuffix(); try { vfs.mkdir(abs(p), 0o700); return encName(p, enc); } catch (e) { if (e.code !== "EEXIST") throw e; } } }),
      rmdir: (path, req) => call(req, "rmdir", path, undefined, () => vfs.rmdir(abs(path))),
      unlink: (path, req) => call(req, "unlink", path, undefined, () => vfs.unlink(abs(path))),
      rename: (from, to, req) => !vfs.begin ? call(req, "rename", from, to, () => vfs.rename(abs(from), abs(to))) : batched(req, "rename", from, to, () => vfs.begin("rename", abs(from), abs(to))),
      readlink: (path, enc, req) => call(req, "readlink", path, undefined, () => encName(vfs.readlink(abs(path)), enc)),
      symlink: (target, path, flags, req) => call(req, "symlink", target, path, () => vfs.symlink(pathStr(target), abs(path))),
      link: (from, to, req) => call(req, "link", from, to, () => vfs.link(abs(from), abs(to))),
      realpath: (path, enc, req) => call(req, "realpath", path, undefined, () => encName(vfs.realpath(abs(path)), enc)),
      chmod: (path, mode, req) => call(req, "chmod", path, undefined, () => vfs.chmod(abs(path), mode)),
      fchmod: (fd, mode, req) => call(req, "fchmod", undefined, undefined, () => vfs.fchmod(fd, mode)),
      chown: (path, uid, gid, req) => call(req, "chown", path, undefined, () => vfs.chown(abs(path), uid, gid, true)),
      lchown: (path, uid, gid, req) => call(req, "lchown", path, undefined, () => vfs.chown(abs(path), uid, gid, false)),
      fchown: (fd, uid, gid, req) => call(req, "fchown", undefined, undefined, () => vfs.fchown(fd, uid, gid)),
      utimes: (path, at, mt, req) => call(req, "utime", path, undefined, () => vfs.utimes(abs(path), at, mt, true)),
      lutimes: (path, at, mt, req) => call(req, "lutime", path, undefined, () => vfs.utimes(abs(path), at, mt, false)),
      futimes: (fd, at, mt, req) => call(req, "futime", undefined, undefined, () => vfs.futimes(fd, at, mt)),
      ftruncate: (fd, len, req) => call(req, "ftruncate", undefined, undefined, () => vfs.ftruncate(fd, len)),
      fsync: (fd, req) => call(req, "fsync", undefined, undefined, () => vfs.fsync(fd)),
      fdatasync: (fd, req) => call(req, "fdatasync", undefined, undefined, () => vfs.fsync(fd)),
      copyFile: (src, dest, mode, req) => call(req, "copyfile", src, dest, () => vfs.copyFile(abs(src), abs(dest), mode)),
      // As node's: open's errors with the path, read's (EISDIR) without.
      readFileUtf8: (path, flags) => {
        let fd = typeof path === "number" ? path : undefined;
        if (fd === undefined) {
          try {
            const all = !(flags & 3) && vfs.readFile?.(abs(path));
            if (all) return td.decode(all);
            fd = vfs.open(abs(path), flags, 0o666);
          } catch (e) { throw uvErr(e, "open", path); }
        }
        try { return td.decode(vfs.readAll(fd)); } catch (e) { throw uvErr(e, "read"); } finally { if (typeof path !== "number") vfs.close(fd); }
      },
      writeFileUtf8: (path, data, flag, mode) => {
        const fd = typeof path === "number" ? path : call(undefined, "open", path, undefined, () => vfs.open(abs(path), flag, mode));
        try { const bytes = te.encode(data); let off = 0; while (off < bytes.length) off += vfs.write(fd, bytes, off, bytes.length - off, -1); } catch (e) { throw uvErr(e, "write"); } finally { if (typeof path !== "number") vfs.close(fd); }
      },
      // From its directory's listing where the VFS has it (P9Vfs.entryType), else a stat.
      internalModuleStat: (...a) => {
        const p = abs(a[a.length - 1]), t = vfs.entryType?.(p);
        if (t !== undefined) return t === "dir" ? 1 : t === "file" ? 0 : -2;
        try { return vfs.stat(p, true).isDir ? 1 : 0; } catch { return -2; }
      },
      // Index into esm/resolve.js legacyMainResolveExtensions of the first candidate that is a file.
      legacyMainResolve: (pkgPath, main, base) => {
        const isFile = (p) => { try { return !vfs.stat(p, true).isDir; } catch { return false; } };
        const dir = pkgPath.endsWith("/") ? pkgPath : pkgPath + "/";
        if (typeof main === "string") {
          const m = main.startsWith("/") ? main : dir + main;
          const exts = ["", ".js", ".json", ".node", "/index.js", "/index.json", "/index.node"];
          for (let i = 0; i < exts.length; i++) if (isFile(m + exts[i])) return i;
        }
        const idx = ["index.js", "index.json", "index.node"];
        for (let i = 0; i < idx.length; i++) if (isFile(dir + idx[i])) return 7 + i;
        throw new (ctx.requireBuiltin("internal/errors").codes.ERR_MODULE_NOT_FOUND)(dir, base && ctx.requireBuiltin("internal/url").fileURLToPath(base), "package");
      },
      getFormatOfExtensionlessFile: (path) => { try { const fd = vfs.open(abs(path), 0, 0); const h = new Uint8Array(4); vfs.read(fd, h, 0, 4, 0); vfs.close(fd); return h[0] === 0 && h[1] === 0x61 && h[2] === 0x73 && h[3] === 0x6d ? 1 : 0; } catch { return 0; } },
      ...cpSync(ctx),
    };
  },
  // fs.opendir / Dir (lib/internal/fs/dir.js loads 'fs' first). A handle lists the directory when opened, as one
  // uv_fs_scandir; read() hands out bufferSize entries at a time as [name, type, name, type, ...], null at the end.
  fs_dir: (ctx) => {
    const fs = () => ctx.fsCore;
    class DirHandle {
      constructor(entries) { this.entries = entries; this.pos = 0; }
      read(encoding, bufferSize, req) {
        return fs().call(req, "scandir", undefined, undefined, () => {
          if (!this.entries) throw Object.assign(new Error("EBADF"), { code: "EBADF", errno: -9 });
          if (this.pos >= this.entries.length) return null;
          const out = [];
          for (const [name, type] of this.entries.slice(this.pos, this.pos + Math.max(1, bufferSize))) out.push(fs().encName(name, encoding), DT[type] ?? 0);
          this.pos += out.length / 2;
          return out;
        });
      }
      close(req) { return fs().call(req, "closedir", undefined, undefined, () => { this.entries = null; }); }
    }
    const open = (path, req) => fs().call(req, "opendir", path, undefined, () => new DirHandle(ctx.host.vfs.readdir(fs().abs(path))));
    return { DirHandle, opendir: (path, encoding, req) => open(path, req), opendirSync: (path) => open(path, undefined) };
  },
  modules: (ctx) => {
    const vfs = ctx.host.vfs;
    const cache = new Map();
    const read = (path) => {
      if (cache.has(path)) return cache.get(path);
      let text;
      try {
        const all = vfs.readFile?.(path);
        if (all) text = td.decode(all);
        else { const fd = vfs.open(path, 0, 0); try { text = td.decode(vfs.readAll(fd)); } finally { vfs.close(fd); } }
      } catch { cache.set(path, undefined); return undefined; }
      let j;
      try { j = JSON.parse(text); } catch (e) { const err = new (ctx.requireBuiltin("internal/errors").codes.ERR_INVALID_PACKAGE_CONFIG)(path, undefined, e.message); throw err; }
      const s = (v) => (v === undefined ? undefined : typeof v === "string" ? v : JSON.stringify(v));
      const r = [typeof j.name === "string" ? j.name : undefined, typeof j.main === "string" ? j.main : undefined, j.type === "module" || j.type === "commonjs" ? j.type : "none", s(j.imports), s(j.exports), path];
      cache.set(path, r);
      return r;
    };
    const fromUrl = (u) => (u.startsWith("file://") ? decodeURIComponent(new URL(u).pathname) : u);
    const scope = (resolved) => {
      let dir = fromUrl(resolved);
      let last;
      for (;;) {
        const i = dir.lastIndexOf("/");
        if (i < 0) break;
        dir = dir.slice(0, i);
        if (dir.endsWith("/node_modules")) break;
        last = (dir || "") + "/package.json";
        const r = read(last);
        if (r) return r;
        if (!dir) break;
      }
      return last ?? "/package.json";
    };
    return {
      readPackageJSON: (path) => read(path),
      getNearestParentPackageJSON: (p) => { const r = scope(p); return Array.isArray(r) ? r : undefined; },
      getNearestParentPackageJSONType: (p) => { const r = scope(p); return Array.isArray(r) ? r[2] : "none"; },
      getPackageScopeConfig: (u) => scope(u),
      getPackageType: (u) => { const r = scope(u); return Array.isArray(r) ? r[2] : undefined; },
      enableCompileCache: () => [3], getCompileCacheDir: () => undefined, flushCompileCache: () => {}, setLazyPathHelpers: () => {},
      // The compile cache (TypeScript's transpiled sources too): none.
      getCompileCacheEntry: () => undefined, saveCompileCacheEntry: () => {},
    };
  },
});
