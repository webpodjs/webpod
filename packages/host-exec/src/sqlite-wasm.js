// SQLite's wasm build (@webpodjs/sqlite-wasm's sqlite3.wasm: ext/wasm's, as @sqlite.org/sqlite-wasm publishes it, with
// better-sqlite3's FTS3, FTS4, GEOPOLY, STAT4, soundex() and UPDATE / DELETE ... LIMIT; the SQLite node 22 has:
// process.versions.sqlite) in
// a process, its C API used directly: the wasm is instantiated here, synchronously, with its imports (emscripten's
// syscalls) on node's own fs, so that SQLite's unix VFS reads and writes the process's files. One instance per process,
// for node:sqlite (impl-sqlite.js) and better-sqlite3's binding (impl-better-sqlite3.js). Their databases open with the
// "unix-dotfile" VFS: its locks are <db>.lock files, which every process of the pod sees (fcntl locks would not reach the
// others): here symlinks to their owner, one whose owner is gone taken over (host-lock.js); and it has no shared
// memory, so journal_mode=WAL stays a rollback journal (no -shm mapping between Workers that cannot share one).

import { hostLocks } from "./host-lock.js";

// emscripten's errno values (its musl: WASI's numbering), by libuv's code.
const EM_ERRNO = { EPERM: 63, ENOENT: 44, EIO: 29, EBADF: 8, EAGAIN: 6, ENOMEM: 48, EACCES: 2, EBUSY: 10, EEXIST: 20, EXDEV: 75, ENOTDIR: 54, EISDIR: 31, EINVAL: 28, EMFILE: 33, ENOSPC: 51, EROFS: 69, ENAMETOOLONG: 37, ENOTEMPTY: 55, ELOOP: 32, ENOSYS: 52, ENOTTY: 59, ERANGE: 68 };

// The instance of a process (ctx), instantiated on first use, with helpers on its memory. what: the API that asks for it (HostUnsupported when there is no wasm).
const instances = new WeakMap();
export function sqliteWasm(ctx, what = "node:sqlite") {
  const known = instances.get(ctx);
  if (known) return known;
  const mod = ctx.host.codecWasm?.("sqlite3");
  if (!mod) throw ctx.unsupported?.(what) ?? new Error(what + " is not supported in host mode");
  const fs = () => ctx.requireBuiltin("fs");
  let x = null, mem = null;
  const te = new TextEncoder(), td = new TextDecoder();
  const u8 = () => new Uint8Array(mem.buffer), dv = () => new DataView(mem.buffer);
  const cstr = (p) => { if (!p) return null; const m = u8(); let e = p; while (m[e]) e++; return td.decode(m.subarray(p, e)); };
  const alloc = (bytes, nul) => { const p = x.sqlite3_malloc(bytes.length + (nul ? 1 : 0)); const m = u8(); m.set(bytes, p); if (nul) m[p + bytes.length] = 0; return p; };
  const withStr = (s, f) => { const p = alloc(te.encode(s), true); try { return f(p); } finally { x.sqlite3_free(p); } };

  // The unix-dotfile locks: SQLite's mkdir of <db>.lock takes host-lock.js's lock there (EEXIST while another thread
  // holds it), its rmdir lets it go; its access of one (CheckReservedLock) sees the lock in any form, and the touch
  // of its own (utimes when it locks more) is not needed. A process's are released when it ends, as the kernel
  // releases a process's fcntl locks: one that exits in a transaction, or with a statement running, would otherwise
  // leave the database locked for every other; one killed leaves it to be taken over.
  const locks = hostLocks(ctx);
  const abs = (p) => (p.startsWith("/") ? p : ctx.process.cwd().replace(/\/$/, "") + "/" + p);
  const lockPath = (p) => p.endsWith(".lock");
  const busy = () => Object.assign(new Error("EEXIST"), { code: "EEXIST" });

  // ---- the wasm's imports: emscripten's syscalls (library_syscall.js's conventions) on node's fs ----
  mem = new WebAssembly.Memory({ initial: 256, maximum: 32768 });
  const fds = new Map(); // fd -> { fd (node's), path, pos, flags }
  const err = (e) => -(EM_ERRNO[e?.code] ?? 29);
  const sys = (f) => (...a) => { try { return f(...a); } catch (e) { if (typeof e?.errno !== "number" && !e?.code) throw e; return err(e); } };
  const wasi = (f) => (...a) => { try { return f(...a); } catch (e) { if (typeof e?.errno !== "number" && !e?.code) throw e; return -err(e); } };
  const at = (dirfd, p) => { const s = cstr(p); return s.startsWith("/") || dirfd === -100 ? s : fds.get(dirfd).path + "/" + s; };
  const file = (fd) => { const f = fds.get(fd); if (!f) throw Object.assign(new Error("EBADF"), { code: "EBADF" }); return f; };
  const writeStat = (buf, st) => {
    const d = dv();
    d.setUint32(buf, st.dev >>> 0, true); d.setUint32(buf + 4, st.mode, true); d.setUint32(buf + 8, st.nlink, true);
    d.setUint32(buf + 12, st.uid, true); d.setUint32(buf + 16, st.gid, true); d.setUint32(buf + 20, st.rdev >>> 0, true);
    d.setBigInt64(buf + 24, BigInt(st.size), true); d.setInt32(buf + 32, 4096, true); d.setInt32(buf + 36, st.blocks ?? Math.ceil(st.size / 512), true);
    for (const [o, t] of [[40, st.atimeMs], [56, st.mtimeMs], [72, st.ctimeMs]]) { d.setBigInt64(buf + o, BigInt(Math.floor(t / 1000)), true); d.setUint32(buf + o + 8, Math.floor((t % 1000) * 1e6), true); }
    d.setBigInt64(buf + 88, BigInt(st.ino), true);
    return 0;
  };
  const iov = (ptr, n, f) => { let total = 0; for (let i = 0; i < n; i++) { const b = dv().getUint32(ptr + i * 8, true), len = dv().getUint32(ptr + i * 8 + 4, true); const k = f(b, len); total += k; if (k < len) break; } return total; };
  const O_CLOEXEC = 0o2000000, O_LARGEFILE = 0o100000;
  const env = {
    memory: mem,
    __syscall_openat: sys((dirfd, path, flags, varargs) => {
      const p = at(dirfd, path), mode = varargs ? dv().getInt32(varargs, true) : 0;
      const fd = fs().openSync(p, flags & ~(O_CLOEXEC | O_LARGEFILE), mode);
      fds.set(fd, { fd, path: p, pos: 0 });
      return fd;
    }),
    __syscall_fcntl64: sys((fd, cmd, varargs) => {
      file(fd);
      if (cmd === 12) { dv().setInt16(dv().getUint32(varargs, true), 2, true); return 0; } // F_GETLK: F_UNLCK
      return cmd === 3 ? 0 : 0;
    }),
    __syscall_ioctl: () => -EM_ERRNO.ENOTTY,
    __syscall_fstat64: sys((fd, buf) => writeStat(buf, fs().fstatSync(file(fd).fd))),
    __syscall_stat64: sys((path, buf) => writeStat(buf, fs().statSync(cstr(path)))),
    __syscall_lstat64: sys((path, buf) => writeStat(buf, fs().lstatSync(cstr(path)))),
    __syscall_newfstatat: sys((dirfd, path, buf, flags) => writeStat(buf, (flags & 256 ? fs().lstatSync : fs().statSync)(at(dirfd, path)))),
    __syscall_ftruncate64: sys((fd, len) => { fs().ftruncateSync(file(fd).fd, Number(len)); return 0; }),
    __syscall_faccessat: sys((dirfd, path, amode) => { const p = at(dirfd, path); if (lockPath(p) && !amode) fs().lstatSync(p); else fs().accessSync(p, amode); return 0; }),
    __syscall_getcwd: sys((buf, size) => { const c = te.encode(ctx.process.cwd()); if (c.length + 1 > size) return -EM_ERRNO.ERANGE; u8().set(c, buf); u8()[buf + c.length] = 0; return c.length + 1; }),
    __syscall_mkdirat: sys((dirfd, path, mode) => { const p = at(dirfd, path); if (!lockPath(p)) fs().mkdirSync(p, mode); else if (!locks.take(abs(p))) throw busy(); return 0; }),
    __syscall_rmdir: sys((path) => { const p = cstr(path); if (!lockPath(p) || !locks.release(abs(p))) fs().rmdirSync(p); return 0; }),
    __syscall_unlinkat: sys((dirfd, path, flags) => { const p = at(dirfd, path); if (flags !== 512) fs().unlinkSync(p); else if (!lockPath(p) || !locks.release(abs(p))) fs().rmdirSync(p); return 0; }),
    __syscall_readlinkat: sys((dirfd, path, buf, size) => { const t = te.encode(fs().readlinkSync(at(dirfd, path))).subarray(0, size); u8().set(t, buf); return t.length; }),
    __syscall_fchmod: sys((fd, mode) => { fs().fchmodSync(file(fd).fd, mode); return 0; }),
    __syscall_chmod: sys((path, mode) => { fs().chmodSync(cstr(path), mode); return 0; }),
    __syscall_fchown32: () => 0,
    // (unix VFS's osGeteuid: the pod's processes are root)
    __syscall_geteuid32: () => 0,
    __syscall_utimensat: sys((dirfd, path) => { const p = at(dirfd, path); if (lockPath(p) && locks.holds(abs(p))) return 0; const now = Date.now() / 1000; fs().utimesSync(p, now, now); return 0; }),
    _mmap_js: () => -EM_ERRNO.ENOSYS,
    _munmap_js: () => -EM_ERRNO.ENOSYS,
    _tzset_js: (timezone, daylight, std, dst) => {
      const y = new Date().getFullYear(), w = new Date(y, 0, 1).getTimezoneOffset(), s = new Date(y, 6, 1).getTimezoneOffset(), d = dv();
      d.setUint32(timezone, Math.max(w, s) * 60, true); d.setInt32(daylight, Number(w !== s), true);
      const name = (o) => te.encode("UTC" + (o >= 0 ? "-" : "+") + String(Math.floor(Math.abs(o) / 60)).padStart(2, "0") + String(Math.abs(o) % 60).padStart(2, "0") + "\0");
      u8().set(name(s < w ? w : s), std); u8().set(name(s < w ? s : w), dst);
    },
    _localtime_js: (time, tm) => {
      const t = new Date(Number(time) * 1000), d = dv(), y0 = new Date(t.getFullYear(), 0, 1);
      [t.getSeconds(), t.getMinutes(), t.getHours(), t.getDate(), t.getMonth(), t.getFullYear() - 1900, t.getDay(), Math.floor((t - y0) / 864e5)].forEach((v, i) => d.setInt32(tm + i * 4, v, true));
      const s = new Date(t.getFullYear(), 6, 1).getTimezoneOffset(), w = y0.getTimezoneOffset();
      d.setInt32(tm + 32, Number(s !== w && t.getTimezoneOffset() === Math.min(w, s)), true); d.setInt32(tm + 36, -t.getTimezoneOffset() * 60, true);
    },
    emscripten_date_now: () => Date.now(),
    emscripten_get_now: () => performance.now(),
    emscripten_get_heap_max: () => 2147483648,
    emscripten_resize_heap: (size) => { try { mem.grow(Math.ceil((size - mem.buffer.byteLength) / 65536)); return 1; } catch { return 0; } },
  };
  const wasiImports = {
    fd_close: wasi((fd) => { fs().closeSync(file(fd).fd); fds.delete(fd); return 0; }),
    fd_read: wasi((fd, ptr, n, pnum) => { const f = file(fd); const k = iov(ptr, n, (b, len) => { const r = fs().readSync(f.fd, u8(), b, len, f.pos); f.pos += r; return r; }); dv().setUint32(pnum, k, true); return 0; }),
    fd_write: wasi((fd, ptr, n, pnum) => {
      const k = fd <= 2 ? iov(ptr, n, (b, len) => { ctx.host.write(fd, u8().slice(b, b + len)); return len; })
        : iov(ptr, n, (b, len) => { const f = file(fd); const r = fs().writeSync(f.fd, u8(), b, len, f.pos); f.pos += r; return r; });
      dv().setUint32(pnum, k, true); return 0;
    }),
    fd_seek: wasi((fd, offset, whence, out) => { const f = file(fd); const o = Number(offset); f.pos = whence === 0 ? o : whence === 1 ? f.pos + o : fs().fstatSync(f.fd).size + o; dv().setBigInt64(out, BigInt(f.pos), true); return 0; }),
    fd_sync: wasi((fd) => { fs().fsyncSync(file(fd).fd); return 0; }),
    fd_fdstat_get: wasi((fd, buf) => { const f = fd <= 2 ? null : file(fd); const d = dv(); d.setUint8(buf, f ? (fs().fstatSync(f.fd).isDirectory() ? 3 : 4) : 2); d.setUint16(buf + 2, 0, true); d.setBigInt64(buf + 8, 0n, true); d.setBigInt64(buf + 16, 0n, true); return 0; }),
    environ_sizes_get: (count, size) => { dv().setUint32(count, 0, true); dv().setUint32(size, 0, true); return 0; },
    environ_get: () => 0,
    clock_time_get: (id, precision, out) => { dv().setBigInt64(out, BigInt(Math.round((id === 0 ? Date.now() : performance.now()) * 1e6)), true); return 0; },
  };
  x = new WebAssembly.Instance(mod, { env, wasi_snapshot_preview1: wasiImports }).exports;
  x.__wasm_call_ctors();
  const w = { x, mem, te, td, u8, dv, cstr, alloc, withStr };
  instances.set(ctx, w);
  return w;
}
