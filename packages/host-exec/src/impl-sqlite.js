// internalBinding('sqlite') (node:sqlite: DatabaseSync, StatementSync) on SQLite's official wasm build
// (@sqlite.org/sqlite-wasm's sqlite3.wasm, the SQLite node 22 has: process.versions.sqlite), its C API used directly:
// the wasm is instantiated here, synchronously, with its imports (emscripten's syscalls) on node's own fs, so that
// SQLite's unix VFS reads and writes the process's files. Databases open with the "unix-dotfile" VFS: its locks are
// <db>.lock directories, which every process of the pod sees (fcntl locks would not reach the others), and it has no
// shared memory, so journal_mode=WAL stays a rollback journal (no -shm mapping between Workers that cannot share one).
// What node_sqlite.cc does in C++ (argument checks, binding parameters, rows, errors) is mirrored after it. Not here:
// user functions and aggregates, sessions, extensions, backup (HostUnsupported).
import { impls } from "./impls.js";

// emscripten's errno values (its musl: WASI's numbering), by libuv's code.
const EM_ERRNO = { EPERM: 63, ENOENT: 44, EIO: 29, EBADF: 8, EAGAIN: 6, ENOMEM: 48, EACCES: 2, EBUSY: 10, EEXIST: 20, EXDEV: 75, ENOTDIR: 54, EISDIR: 31, EINVAL: 28, EMFILE: 33, ENOSPC: 51, EROFS: 69, ENAMETOOLONG: 37, ENOTEMPTY: 55, ELOOP: 32, ENOSYS: 52, ENOTTY: 59, ERANGE: 68 };
const SQLITE = { OK: 0, ROW: 100, DONE: 101, INTEGER: 1, FLOAT: 2, TEXT: 3, BLOB: 4, NULL: 5, OPEN_READONLY: 1, OPEN_READWRITE: 2, OPEN_CREATE: 4, OPEN_URI: 0x40, OPEN_MEMORY: 0x80, DBCONFIG_DQS_DML: 1013, DBCONFIG_DQS_DDL: 1014, DBCONFIG_ENABLE_FKEY: 1002 };

Object.assign(impls, {
  sqlite: (ctx) => {
    const errors = () => ctx.requireBuiltin("internal/errors");
    const fs = () => ctx.requireBuiltin("fs");
    const { Buffer } = ctx.requireBuiltin("buffer");
    const nodeError = (code, message, C = Error) => Object.assign(new C(message), { code });
    const invalidState = (m) => nodeError("ERR_INVALID_STATE", m);
    const argType = (m) => nodeError("ERR_INVALID_ARG_TYPE", m, TypeError);
    let x = null, mem = null;
    const te = new TextEncoder(), td = new TextDecoder();
    const u8 = () => new Uint8Array(mem.buffer), dv = () => new DataView(mem.buffer);
    const cstr = (p) => { if (!p) return null; const m = u8(); let e = p; while (m[e]) e++; return td.decode(m.subarray(p, e)); };
    const alloc = (bytes, nul) => { const p = x.sqlite3_malloc(bytes.length + (nul ? 1 : 0)); const m = u8(); m.set(bytes, p); if (nul) m[p + bytes.length] = 0; return p; };
    const withStr = (s, f) => { const p = alloc(te.encode(s), true); try { return f(p); } finally { x.sqlite3_free(p); } };

    // ---- the wasm and its imports: emscripten's syscalls (library_syscall.js's conventions) on node's fs ----
    const load = () => {
      if (x) return x;
      const mod = ctx.host.codecWasm?.("sqlite3");
      if (!mod) throw ctx.unsupported?.("node:sqlite") ?? new Error("node:sqlite is not supported in host mode");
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
        __syscall_faccessat: sys((dirfd, path, amode) => { fs().accessSync(at(dirfd, path), amode); return 0; }),
        __syscall_getcwd: sys((buf, size) => { const c = te.encode(ctx.process.cwd()); if (c.length + 1 > size) return -EM_ERRNO.ERANGE; u8().set(c, buf); u8()[buf + c.length] = 0; return c.length + 1; }),
        __syscall_mkdirat: sys((dirfd, path, mode) => { fs().mkdirSync(at(dirfd, path), mode); return 0; }),
        __syscall_rmdir: sys((path) => { fs().rmdirSync(cstr(path)); return 0; }),
        __syscall_unlinkat: sys((dirfd, path, flags) => { (flags === 512 ? fs().rmdirSync : fs().unlinkSync)(at(dirfd, path)); return 0; }),
        __syscall_readlinkat: sys((dirfd, path, buf, size) => { const t = te.encode(fs().readlinkSync(at(dirfd, path))).subarray(0, size); u8().set(t, buf); return t.length; }),
        __syscall_fchmod: sys((fd, mode) => { fs().fchmodSync(file(fd).fd, mode); return 0; }),
        __syscall_chmod: sys((path, mode) => { fs().chmodSync(cstr(path), mode); return 0; }),
        __syscall_fchown32: () => 0,
        __syscall_utimensat: sys((dirfd, path) => { const now = Date.now() / 1000; fs().utimesSync(at(dirfd, path), now, now); return 0; }),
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
      return x;
    };

    // ---- node_sqlite.cc ----
    const sqliteError = (db, rc) => {
      const code = db ? x.sqlite3_extended_errcode(db) : rc;
      const e = new Error(db ? cstr(x.sqlite3_errmsg(db)) : cstr(x.sqlite3_errstr(rc)));
      return Object.assign(e, { code: "ERR_SQLITE_ERROR", errcode: code, errstr: cstr(x.sqlite3_errstr(code)) });
    };
    const check = (db, rc) => { if (rc !== SQLITE.OK) throw sqliteError(db, rc); };
    const slot = () => x.sqlite3_malloc(8);
    // A DatabaseSync's sqlite3* and options, a StatementSync's sqlite3_stmt*, database and flags: not properties of theirs.
    const kDb = Symbol("db"), kConfig = Symbol("config"), kStmt = Symbol("stmt"), kOwner = Symbol("database"), kFlags = Symbol("flags");
    const openDb = (d) => { if (!d[kDb]) throw invalidState("database is not open"); return d[kDb]; };
    // sqlite3_db_config(db, op, int, int*), variadic: the build's own non-variadic export of it.
    const dbConfig = (db, op, value) => check(db, x.sqlite3__wasm_db_config_ip(db, op, value, 0));
    let constructing = false;

    class DatabaseSync {
      constructor(path, options) {
        if (!new.target) throw nodeError("ERR_CONSTRUCT_CALL_REQUIRED", "Cannot call constructor without `new`", TypeError);
        let location = path;
        if (location instanceof URL || (location && typeof location === "object" && typeof location.href === "string" && typeof location.protocol === "string")) {
          if (location.protocol !== "file:") throw argType('The "path" argument must be a file URL object, a file URL string, or a Buffer.');
          location = location.href;
        } else if (ArrayBuffer.isView(location)) location = td.decode(location);
        if (typeof location !== "string" || location.includes("\0")) throw argType('The "path" argument must be a string, Uint8Array, or URL without null bytes.');
        if (options !== undefined && (options === null || typeof options !== "object")) throw argType('The "options" argument must be an object.');
        const o = options ?? {};
        const bool = (k, d) => { if (o[k] === undefined) return d; if (typeof o[k] !== "boolean") throw argType('The "options.' + k + '" argument must be a boolean.'); return o[k]; };
        this[kConfig] = { location, open: bool("open", true), readOnly: bool("readOnly", false), foreignKeys: bool("enableForeignKeyConstraints", true), dqs: bool("enableDoubleQuotedStringLiterals", false), readBigInts: bool("readBigInts", false), returnArrays: bool("returnArrays", false), bare: bool("allowBareNamedParameters", true), unknown: bool("allowUnknownNamedParameters", false) };
        if (o.allowExtension !== undefined) bool("allowExtension", false);
        if (o.timeout !== undefined && !Number.isInteger(o.timeout)) throw argType('The "options.timeout" argument must be an integer.');
        this[kConfig].timeout = o.timeout ?? 0;
        this[kDb] = 0;
        if (this[kConfig].open) this.open();
      }
      open() {
        if (this[kDb]) throw invalidState("database is already open");
        load();
        const c = this[kConfig], uri = c.location.startsWith("file:");
        const flags = (c.readOnly ? SQLITE.OPEN_READONLY : SQLITE.OPEN_READWRITE | SQLITE.OPEN_CREATE) | (uri ? SQLITE.OPEN_URI : 0);
        const pp = slot();
        try {
          const rc = withStr(c.location, (p) => withStr("unix-dotfile", (v) => x.sqlite3_open_v2(p, pp, flags, c.location === ":memory:" ? 0 : v)));
          const db = dv().getUint32(pp, true);
          if (rc !== SQLITE.OK) { const e = sqliteError(db || 0, rc); if (db) x.sqlite3_close_v2(db); throw e; }
          this[kDb] = db;
        } finally { x.sqlite3_free(pp); }
        const db = this[kDb];
        x.sqlite3_extended_result_codes(db, 1);
        dbConfig(db, SQLITE.DBCONFIG_DQS_DML, c.dqs ? 1 : 0); dbConfig(db, SQLITE.DBCONFIG_DQS_DDL, c.dqs ? 1 : 0);
        dbConfig(db, SQLITE.DBCONFIG_ENABLE_FKEY, c.foreignKeys ? 1 : 0);
        if (c.timeout > 0) x.sqlite3_busy_timeout(db, c.timeout);
      }
      get isOpen() { return this[kDb] !== 0; }
      get isTransaction() { return x.sqlite3_get_autocommit(openDb(this)) === 0; }
      close() { const db = openDb(this); check(db, x.sqlite3_close_v2(db)); this[kDb] = 0; }
      location(name = "main") {
        const db = openDb(this);
        if (typeof name !== "string") throw argType('The "dbName" argument must be a string.');
        const p = withStr(name, (n) => x.sqlite3_db_filename(db, n));
        const s = cstr(p);
        return s ? s : null;
      }
      exec(sql) {
        const db = openDb(this);
        if (typeof sql !== "string") throw argType('The "sql" argument must be a string.');
        const pe = slot();
        try {
          dv().setUint32(pe, 0, true);
          const rc = withStr(sql, (p) => x.sqlite3_exec(db, p, 0, 0, pe));
          const msg = dv().getUint32(pe, true);
          if (msg) x.sqlite3_free(msg);
          check(db, rc);
        } finally { x.sqlite3_free(pe); }
      }
      prepare(sql) {
        const db = openDb(this);
        if (typeof sql !== "string") throw argType('The "sql" argument must be a string.');
        const pp = slot();
        let stmt;
        try {
          const rc = withStr(sql, (p) => x.sqlite3_prepare_v2(db, p, -1, pp, 0));
          check(db, rc);
          stmt = dv().getUint32(pp, true);
        } finally { x.sqlite3_free(pp); }
        constructing = true;
        try { return new StatementSync(this, stmt); } finally { constructing = false; }
      }
    }
    for (const m of ["function", "aggregate", "createSession", "applyChangeset", "enableLoadExtension", "loadExtension"]) {
      DatabaseSync.prototype[m] = function () { throw ctx.unsupported?.("node:sqlite's DatabaseSync." + m) ?? new Error("DatabaseSync." + m + " is not supported in host mode"); };
    }

    const stmtOf = (st) => { openDb(st[kOwner]); if (!st[kStmt]) throw invalidState("statement has been finalized"); return st[kStmt]; };
    const bindOne = (db, s, i, v) => {
      let rc;
      if (v === null) rc = x.sqlite3_bind_null(s, i);
      else if (typeof v === "number") rc = x.sqlite3_bind_double(s, i, v);
      else if (typeof v === "bigint") {
        if (v > 9223372036854775807n || v < -9223372036854775808n) throw nodeError("ERR_INVALID_ARG_VALUE", "BigInt value is too large to bind.", TypeError);
        rc = x.sqlite3_bind_int64(s, i, v);
      } else if (typeof v === "string") { const b = te.encode(v), p = alloc(b, true); rc = x.sqlite3_bind_text(s, i, p, b.length, -1); x.sqlite3_free(p); }
      else if (ArrayBuffer.isView(v)) { const b = new Uint8Array(v.buffer, v.byteOffset, v.byteLength), p = alloc(b, true); rc = x.sqlite3_bind_blob(s, i, p, b.length, -1); x.sqlite3_free(p); }
      else throw argType("Provided value cannot be bound to SQLite parameter " + i + ".");
      check(db, rc);
    };
    // node_sqlite.cc BindParams: a plain object first binds the named parameters (with bare names, "x" finds "$x",
    // ":x" or "@x"), the other arguments the anonymous ones in order.
    const bind = (st, args) => {
      const s = stmtOf(st), db = st[kOwner][kDb], f = st[kFlags];
      x.sqlite3_reset(s); x.sqlite3_clear_bindings(s);
      let first = 0;
      const n = x.sqlite3_bind_parameter_count(s);
      if (args.length && args[0] !== null && typeof args[0] === "object" && !ArrayBuffer.isView(args[0])) {
        const named = args[0];
        first = 1;
        const bare = new Map();
        if (f.bare) for (let i = 1; i <= n; i++) { const name = cstr(x.sqlite3_bind_parameter_name(s, i)); if (name) bare.set(name.slice(1), name); }
        for (const key of Object.keys(named)) {
          let idx = withStr(key, (p) => x.sqlite3_bind_parameter_index(s, p));
          if (!idx && bare.has(key)) idx = withStr(bare.get(key), (p) => x.sqlite3_bind_parameter_index(s, p));
          if (!idx) { if (f.unknown) continue; throw invalidState("Unknown named parameter '" + key + "'"); }
          bindOne(db, s, idx, named[key]);
        }
      }
      let pos = 1;
      for (let a = first; a < args.length; a++) {
        while (pos <= n && x.sqlite3_bind_parameter_name(s, pos)) pos++;
        bindOne(db, s, pos, args[a]);
        pos++;
      }
      return s;
    };
    const value = (f, s, i) => {
      switch (x.sqlite3_column_type(s, i)) {
        case SQLITE.INTEGER: {
          const v = x.sqlite3_column_int64(s, i);
          if (f.readBigInts) return v;
          if (v > 9007199254740991n || v < -9007199254740991n) throw nodeError("ERR_OUT_OF_RANGE", "Value is too large to be represented as a JavaScript number: " + v, RangeError);
          return Number(v);
        }
        case SQLITE.FLOAT: return x.sqlite3_column_double(s, i);
        case SQLITE.TEXT: { const p = x.sqlite3_column_text(s, i), k = x.sqlite3_column_bytes(s, i); return td.decode(u8().subarray(p, p + k)); }
        case SQLITE.BLOB: { const p = x.sqlite3_column_blob(s, i), k = x.sqlite3_column_bytes(s, i); return new Uint8Array(u8().slice(p, p + k)); }
        default: return null;
      }
    };
    // A row: an object without a prototype (as node's), or an array with returnArrays.
    const row = (f, s) => {
      const n = x.sqlite3_column_count(s);
      if (f.returnArrays) { const a = []; for (let i = 0; i < n; i++) a.push(value(f, s, i)); return a; }
      const o = Object.create(null);
      for (let i = 0; i < n; i++) o[cstr(x.sqlite3_column_name(s, i))] = value(f, s, i);
      return o;
    };
    const step = (st, s) => { const rc = x.sqlite3_step(s); if (rc !== SQLITE.ROW && rc !== SQLITE.DONE) { const e = sqliteError(st[kOwner][kDb], rc); x.sqlite3_reset(s); throw e; } return rc; };
    class StatementSync {
      constructor(db, stmt) {
        if (!constructing) throw nodeError("ERR_ILLEGAL_CONSTRUCTOR", "Illegal constructor", TypeError);
        const c = db[kConfig];
        this[kOwner] = db; this[kStmt] = stmt; this[kFlags] = { readBigInts: c.readBigInts, returnArrays: c.returnArrays, bare: c.bare, unknown: c.unknown };
      }
      all(...args) { const s = bind(this, args), rows = []; while (step(this, s) === SQLITE.ROW) rows.push(row(this[kFlags], s)); x.sqlite3_reset(s); return rows; }
      get(...args) { const s = bind(this, args); const r = step(this, s) === SQLITE.ROW ? row(this[kFlags], s) : undefined; x.sqlite3_reset(s); return r; }
      run(...args) {
        const s = bind(this, args);
        while (step(this, s) === SQLITE.ROW);
        x.sqlite3_reset(s);
        const db = this[kOwner][kDb], changes = x.sqlite3_changes64(db), id = x.sqlite3_last_insert_rowid(db);
        return this[kFlags].readBigInts ? { lastInsertRowid: id, changes } : { lastInsertRowid: Number(id), changes: Number(changes) };
      }
      iterate(...args) {
        const s = bind(this, args), st = this;
        let done = false;
        const it = Object.create(StatementSyncIterator.prototype);
        Object.defineProperties(it, {
          next: { value: function next() {
            if (done) return { done: true, value: undefined };
            if (step(st, s) === SQLITE.ROW) return { done: false, value: row(st[kFlags], s) };
            done = true; x.sqlite3_reset(s); return { done: true, value: undefined };
          } },
          return: { value: function () { done = true; x.sqlite3_reset(s); return { done: true, value: undefined }; } },
        });
        return it;
      }
      columns() {
        const s = stmtOf(this), out = [];
        for (let i = 0; i < x.sqlite3_column_count(s); i++) out.push({ column: cstr(x.sqlite3_column_origin_name(s, i)), database: cstr(x.sqlite3_column_database_name(s, i)), name: cstr(x.sqlite3_column_name(s, i)), table: cstr(x.sqlite3_column_table_name(s, i)), type: cstr(x.sqlite3_column_decltype(s, i)) });
        return out;
      }
      get sourceSQL() { return cstr(x.sqlite3_sql(stmtOf(this))); }
      get expandedSQL() { const p = x.sqlite3_expanded_sql(stmtOf(this)); const r = cstr(p); x.sqlite3_free(p); return r; }
    }
    const setter = (field, what) => function (v) { if (typeof v !== "boolean") throw argType('The "' + what + '" argument must be a boolean.'); stmtOf(this); this[kFlags][field] = v; };
    Object.assign(StatementSync.prototype, { setReadBigInts: setter("readBigInts", "readBigInts"), setReturnArrays: setter("returnArrays", "returnArrays"), setAllowBareNamedParameters: setter("bare", "allowBareNamedParameters"), setAllowUnknownNamedParameters: setter("unknown", "enabled") });
    class StatementSyncIterator { constructor() { throw nodeError("ERR_ILLEGAL_CONSTRUCTOR", "Illegal constructor", TypeError); } }
    Object.setPrototypeOf(StatementSyncIterator.prototype, Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]())));
    Object.defineProperty(StatementSyncIterator.prototype, Symbol.toStringTag, { value: "Iterator" });
    return {
      DatabaseSync, StatementSync,
      constants: { SQLITE_CHANGESET_OMIT: 0, SQLITE_CHANGESET_REPLACE: 1, SQLITE_CHANGESET_ABORT: 2, SQLITE_CHANGESET_DATA: 1, SQLITE_CHANGESET_NOTFOUND: 2, SQLITE_CHANGESET_CONFLICT: 3, SQLITE_CHANGESET_CONSTRAINT: 4, SQLITE_CHANGESET_FOREIGN_KEY: 5 },
      backup: () => { throw ctx.unsupported?.("node:sqlite's backup") ?? new Error("sqlite backup is not supported in host mode"); },
    };
  },
});
