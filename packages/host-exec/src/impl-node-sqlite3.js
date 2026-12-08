// node-sqlite3's native addon (sqlite3 5.x: build/Release/node_sqlite3.node, prebuild-install or node-gyp at install;
// @vscode/sqlite3's build/Release/vscode-sqlite3.node, VS Code's fork of 5.1, the same with extended result codes)
// in host mode: the binding below the package's lib/ (its src/*.cc: Database, Statement, with their queues, argument
// checks, errors and conversions) mirrored here on SQLite's official wasm build, the instance node:sqlite has
// (sqlite-wasm.js). The package's own lib/ runs as it is (EventEmitter, cached, map, verbose's traces).
// The addon runs each statement on libuv's thread pool and calls back on the loop; here the same work runs in a task
// of its own (setImmediate) in the order the addon's queues give it (serialize, parallelize, exclusive operations),
// so a callback comes after the call that scheduled it returned, as natively. Its trace, profile and change events
// come from sqlite3_trace_v2 and sqlite3_update_hook; interrupt() has no statement in flight to stop.
// HostUnsupported: Backup and loadExtension. The SQLite is the wasm build's (its version, sqlite3.VERSION; no FTS3/4).
import { sqliteWasm } from "./sqlite-wasm.js";

const OK = 0, MISUSE = 21, ROW = 100, DONE = 101;
const INTEGER = 1, FLOAT = 2, TEXT = 3, BLOB = 4, NULL = 5;
const OPEN_READONLY = 1, OPEN_READWRITE = 2, OPEN_CREATE = 4, OPEN_URI = 0x40, OPEN_FULLMUTEX = 0x10000, OPEN_SHAREDCACHE = 0x20000, OPEN_PRIVATECACHE = 0x40000;
const TRANSIENT = -1;
const TRACE_STMT = 1, TRACE_PROFILE = 2;
const CODES = ["OK", "ERROR", "INTERNAL", "PERM", "ABORT", "BUSY", "LOCKED", "NOMEM", "READONLY", "INTERRUPT", "IOERR", "CORRUPT", "NOTFOUND", "FULL", "CANTOPEN", "PROTOCOL", "EMPTY", "SCHEMA", "TOOBIG", "CONSTRAINT", "MISMATCH", "MISUSE", "NOLFS", "AUTH", "FORMAT", "RANGE", "NOTADB"];
// @vscode/sqlite3 (VS Code's fork of 5.1.x) turns extended result codes on and names them (its sqlite_code_string).
const EXTENDED = { 257: "ERROR_MISSING_COLLSEQ", 513: "ERROR_RETRY", 266: "IOERR_READ", 522: "IOERR_SHORT_READ", 778: "IOERR_WRITE", 1034: "IOERR_FSYNC", 1290: "IOERR_DIR_FSYNC", 1546: "IOERR_TRUNCATE", 1802: "IOERR_FSTAT", 2058: "IOERR_UNLOCK", 2314: "IOERR_RDLOCK", 2570: "IOERR_DELETE", 2826: "IOERR_BLOCKED", 3082: "IOERR_NOMEM", 3338: "IOERR_ACCESS", 3594: "IOERR_CHECKRESERVEDLOCK", 3850: "IOERR_LOCK", 4106: "IOERR_CLOSE", 4362: "IOERR_DIR_CLOSE", 4618: "IOERR_SHMOPEN", 4874: "IOERR_SHMSIZE", 5130: "IOERR_SHMLOCK", 5386: "IOERR_SHMMAP", 5642: "IOERR_SEEK", 5898: "IOERR_DELETE_NOENT", 6154: "IOERR_MMAP", 6410: "IOERR_GETTEMPPATH", 6666: "IOERR_CONVPATH", 6922: "IOERR_VNODE", 7178: "IOERR_AUTH", 7434: "IOERR_BEGIN_ATOMIC", 7690: "IOERR_COMMIT_ATOMIC", 7946: "IOERR_ROLLBACK_ATOMIC", 262: "LOCKED_SHAREDCACHE", 518: "LOCKED_VTAB", 261: "BUSY_RECOVERY", 517: "BUSY_SNAPSHOT", 270: "CANTOPEN_NOTEMPDIR", 526: "CANTOPEN_ISDIR", 782: "CANTOPEN_FULLPATH", 1038: "CANTOPEN_CONVPATH", 267: "CORRUPT_VTAB", 523: "CORRUPT_SEQUENCE", 264: "READONLY_RECOVERY", 520: "READONLY_CANTLOCK", 776: "READONLY_ROLLBACK", 1032: "READONLY_DBMOVED", 1288: "READONLY_CANTINIT", 1544: "READONLY_DIRECTORY", 516: "ABORT_ROLLBACK", 275: "CONSTRAINT_CHECK", 531: "CONSTRAINT_COMMITHOOK", 787: "CONSTRAINT_FOREIGNKEY", 1043: "CONSTRAINT_FUNCTION", 1299: "CONSTRAINT_NOTNULL", 1555: "CONSTRAINT_PRIMARYKEY", 1811: "CONSTRAINT_TRIGGER", 2067: "CONSTRAINT_UNIQUE", 2323: "CONSTRAINT_VTAB", 2579: "CONSTRAINT_ROWID", 283: "NOTICE_RECOVER_WAL", 539: "NOTICE_RECOVER_ROLLBACK", 284: "WARNING_AUTOINDEX", 279: "AUTH_USER", 256: "OK_LOAD_PERMANENTLY" };
const codeString = (c, extended = false) => (c >= 0 && c < CODES.length ? "SQLITE_" + CODES[c] : c === ROW ? "SQLITE_ROW" : c === DONE ? "SQLITE_DONE" : extended && EXTENDED[c] ? "SQLITE_" + EXTENDED[c] : "UNKNOWN");
const AUTHORIZER = { 18: "insert", 23: "update", 9: "delete" };
const isInt = (n) => n === (n | 0);

// The wasm's function table: trampolines into JS for the hooks (trace_v2, update_hook), once per instance.
const glues = new WeakMap();
function glueOf(w, x) {
  let g = glues.get(w);
  if (g) return g;
  const dbs = new Map();
  const kinds = [
    // trace_v2: int(mask, ctx, P, X)
    ["trace", [0x7f, 0x7f, 0x7f, 0x7f], true, (mask, ctx, p, xp) => { try { dbs.get(ctx)?.onTrace(mask, p, xp); } catch {} return 0; }],
    // update_hook: void(ctx, op, db name, table, rowid i64)
    ["update", [0x7f, 0x7f, 0x7f, 0x7f, 0x7e], false, (ctx, op, d, t, rowid) => { try { dbs.get(ctx)?.onUpdate(op, d, t, rowid); } catch {} }],
  ];
  const leb = (n) => { const o = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; o.push(b); } while (n); return o; };
  const name = (s) => [...leb(s.length), ...Array.from(s, (c) => c.charCodeAt(0))];
  const vec = (items) => [...leb(items.length), ...items.flat()];
  const section = (id, body) => [id, ...leb(body.length), ...body];
  const types = kinds.map(([, ps, r]) => [0x60, ...vec(ps.map((p) => [p])), ...(r ? [1, 0x7f] : [0])]);
  const bytes = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
    ...section(1, vec(types)),
    ...section(2, vec(kinds.map((k, i) => [...name("e"), ...name("f" + i), 0, ...leb(i)]))),
    ...section(7, vec(kinds.map((k, i) => [...name("f" + i), 0, ...leb(i)])))]);
  const inst = new WebAssembly.Instance(new WebAssembly.Module(bytes), { e: Object.fromEntries(kinds.map((k, i) => ["f" + i, k[3]])) });
  const table = x.__indirect_function_table, base = table.grow(kinds.length);
  g = { dbs, next: 1 };
  kinds.forEach(([n], i) => { table.set(base + i, inst.exports["f" + i]); g[n] = base + i; });
  glues.set(w, g);
  return g;
}

/**
 * node-sqlite3's addon object: { Database, Statement, Backup } and its constants. extended: @vscode/sqlite3's, whose
 * Database turns SQLite's extended result codes on at open (errno and code are the extended ones).
 */
export function nodeSqlite3Binding(ctx, { extended = false } = {}) {
  const { Buffer } = ctx.requireBuiltin("buffer");
  const unsupported = (what) => ctx.unsupported?.("sqlite3's " + what) ?? new Error("webpod: sqlite3's " + what + " is not supported in host mode");
  let w = null, x = null, g = null, heap = null;
  const load = () => { if (!x) { w = sqliteWasm(ctx, "sqlite3"); x = w.x; g = glueOf(w, x); } };
  const H = () => (heap && heap.buffer === w.mem.buffer ? heap : (heap = new Uint8Array(w.mem.buffer)));
  const u32 = (p) => new DataView(w.mem.buffer).getUint32(p, true);
  const te = new TextEncoder(), td = new TextDecoder("utf-8", { ignoreBOM: true });
  const str = (p) => { if (!p) return ""; const h = H(); let e = p; while (h[e]) e++; return td.decode(h.subarray(p, e)); };
  const utf8 = (s) => {
    const cap = s.length * 3 + 1, p = x.sqlite3_malloc(cap);
    if (!p) throw new Error("Out of memory");
    const { written } = te.encodeInto(s, H().subarray(p, p + cap - 1));
    H()[p + written] = 0;
    return [p, written];
  };
  const withStr = (s, f) => { const [p, n] = utf8(s); try { return f(p, n); } finally { x.sqlite3_free(p); } };
  const later = (f) => setImmediate(f);
  // EXCEPTION(msg, errno): "SQLITE_X: msg", with errno and code.
  const exception = (msg, errno) => Object.assign(new Error(codeString(errno, extended) + ": " + msg), { errno, code: codeString(errno, extended) });
  const call = (fn, self, ...a) => fn.apply(self, a);
  const isFn = (f) => typeof f === "function";
  const emit = (obj, ...a) => obj.emit(...a);

  const S = Symbol("sqlite3");
  class Database {
    constructor(filename, ...rest) {
      if (typeof filename !== "string") throw new TypeError("String expected");
      let pos = 0, mode;
      if (typeof rest[pos] === "number" && isInt(rest[pos])) mode = rest[pos++] | 0;
      else mode = OPEN_READWRITE | OPEN_CREATE | OPEN_FULLMUTEX;
      let callback;
      if (isFn(rest[pos])) callback = rest[pos++];
      Object.defineProperty(this, "filename", { value: filename });
      Object.defineProperty(this, "mode", { value: mode });
      const st = { handle: 0, open: false, closing: false, locked: false, pending: 0, serialize: false, queue: [], trace: false, profile: false, change: false, statements: new Set(), id: 0 };
      this[S] = st;
      load();
      // Work_BeginOpen: the open in a task, then Work_AfterOpen.
      later(() => {
        let status, message;
        const pp = x.sqlite3_malloc(4);
        try {
          // The addon's SQLite reads URIs only with OPEN_URI (the wasm build always does): else "file:..." is a file's name.
          const uri = (mode & OPEN_URI) !== 0;
          const name = !uri && filename.startsWith("file:") ? "./" + filename : filename;
          const memory = name === "" || name === ":memory:" || (uri && (/^file::memory:/.test(name) || /[?&]mode=memory(&|$)/.test(name)));
          status = withStr(name, (f) => (memory ? x.sqlite3_open_v2(f, pp, mode, 0) : withStr("unix-dotfile", (v) => x.sqlite3_open_v2(f, pp, mode, v))));
          st.handle = u32(pp);
        } finally { x.sqlite3_free(pp); }
        if (status !== OK) {
          if (extended) status = x.sqlite3_extended_errcode(st.handle);
          message = str(x.sqlite3_errmsg(st.handle));
          x.sqlite3_close_v2(st.handle);
          st.handle = 0;
        } else {
          x.sqlite3_busy_timeout(st.handle, 1000);
          if (extended) x.sqlite3_extended_result_codes(st.handle, 1);
          st.id = g.next++;
          g.dbs.set(st.id, st);
          st.onTrace = (mask, p, xp) => {
            if (mask === TRACE_STMT && st.legacyTrace) {
              const t = str(xp);
              const sql = t.startsWith("--") ? t : (() => { const e = x.sqlite3_expanded_sql(p); const q = str(e); x.sqlite3_free(e); return q; })();
              emit(this, "trace", sql);
            } else if (mask === TRACE_PROFILE && st.legacyProfile) {
              const ns = new DataView(w.mem.buffer).getBigInt64(xp, true);
              emit(this, "profile", str(x.sqlite3_sql(p)), Number(ns) / 1e6);
            }
          };
          st.onUpdate = (op, d, t, rowid) => { if (st.change) emit(this, "change", AUTHORIZER[op] ?? "", str(d), str(t), Number(rowid)); };
        }
        const err = status !== OK ? exception(message, status) : null;
        if (!err) st.open = true;
        if (isFn(callback)) call(callback, this, err);
        else if (!st.open) emit(this, "error", err);
        if (st.open) { emit(this, "open"); process(this); }
      });
    }
    get open() { return this[S].open; }
    close(callback) {
      if (callback !== undefined && !isFn(callback)) throw new TypeError("Argument 0 must be a function");
      schedule(this, () => beginClose(this, callback), callback, true);
      return this;
    }
    exec(sql, callback) {
      if (typeof sql !== "string") throw new TypeError("Argument 0 must be a string");
      if (callback !== undefined && !isFn(callback)) throw new TypeError("Argument 1 must be a function");
      schedule(this, () => work(this, () => {
        const st = this[S];
        const pe = x.sqlite3_malloc(4);
        let status, message = "";
        try {
          new DataView(w.mem.buffer).setUint32(pe, 0, true);
          status = withStr(sql, (p) => x.sqlite3_exec(st.handle, p, 0, 0, pe));
          const m = u32(pe);
          if (status !== OK && m) { message = str(m); }
          if (m) x.sqlite3_free(m);
        } finally { x.sqlite3_free(pe); }
        return () => afterDb(this, status, message, callback);
      }), callback, true);
      return this;
    }
    wait(callback) {
      if (callback !== undefined && !isFn(callback)) throw new TypeError("Argument 0 must be a function");
      schedule(this, () => { if (isFn(callback)) call(callback, this, null); process(this); }, callback, true);
      return this;
    }
    loadExtension(filename, callback) {
      if (typeof filename !== "string") throw new TypeError("Argument 0 must be a string");
      throw unsupported("loadExtension (no native SQLite extension loads in wasm)");
    }
    serialize(callback) { return mode(this, true, callback); }
    parallelize(callback) { return mode(this, false, callback); }
    configure(option, value, value2) {
      if (arguments.length < 2) throw new TypeError("Expected 2arguments");
      const st = this[S];
      if (option === "trace" || option === "profile" || option === "change") {
        schedule(this, () => {
          st[option] = !st[option];
          // The addon's sqlite3_trace and sqlite3_profile (legacy): each one's registration ends the other's (SQLite's
          // mTrace), and removing either ends both.
          if (option === "trace") { st.legacyTrace = st.trace; st.legacyProfile = false; }
          else if (option === "profile") { st.legacyProfile = st.profile; st.legacyTrace = false; }
          hooks(this);
        }, undefined);
      } else if (option === "busyTimeout") {
        if (typeof value !== "number") throw new TypeError("Value must be an integer");
        schedule(this, () => x.sqlite3_busy_timeout(st.handle, value | 0), undefined);
      } else if (option === "limit") {
        if (arguments.length < 3) throw new TypeError("Expected 3arguments");
        if (typeof value !== "number") throw new TypeError("limit id must be an integer");
        if (typeof value2 !== "number") throw new TypeError("limit value must be an integer");
        schedule(this, () => x.sqlite3_limit(st.handle, value | 0, value2 | 0), undefined);
      } else {
        throw new TypeError(String(option) + " is not a valid configuration option");
      }
      process(this);
      return this;
    }
    interrupt() {
      const st = this[S];
      if (!st.open) throw new Error("Database is not open");
      if (st.closing) throw new Error("Database is closing");
      // A statement here runs to its end within its task: none is in flight when JavaScript runs, and the addon's
      // sqlite3_interrupt does nothing then either (its statement has not started on the thread pool yet).
      return this;
    }
  }

  function mode(db, serialize, callback) {
    if (callback !== undefined && !isFn(callback)) throw new TypeError("Argument 0 must be a function");
    const st = db[S];
    const before = st.serialize;
    st.serialize = serialize;
    if (isFn(callback)) { call(callback, db); st.serialize = before; }
    process(db);
    return db;
  }

  function hooks(db) {
    const st = db[S];
    const mask = (st.legacyTrace ? TRACE_STMT : 0) | (st.legacyProfile ? TRACE_PROFILE : 0);
    x.sqlite3_trace_v2(st.handle, mask, mask ? g.trace : 0, mask ? st.id : 0);
    x.sqlite3_update_hook(st.handle, st.change ? g.update : 0, st.change ? st.id : 0);
  }

  // Database::Schedule: run now, or queue (closed, or an exclusive / serialized call while work is pending).
  function schedule(db, fn, callback, exclusive = false) {
    const st = db[S];
    if (!st.open && st.locked) {
      const e = exception("Database is closed", MISUSE);
      if (isFn(callback)) call(callback, db, e);
      else emit(db, "error", e);
      return;
    }
    if (!st.open || ((st.locked || exclusive || st.serialize) && st.pending > 0)) {
      st.queue.push({ fn, callback, exclusive: exclusive || st.serialize });
    } else {
      st.locked = exclusive;
      fn();
    }
  }
  // Database::Process
  function process(db) {
    const st = db[S];
    if (!st.open && st.locked && st.queue.length) {
      const e = exception("Database handle is closed", MISUSE);
      let called = false;
      while (st.queue.length) {
        const c = st.queue.shift();
        if (isFn(c.callback)) { call(c.callback, db, e); called = true; }
      }
      if (!called) emit(db, "error", e);
      return;
    }
    while (st.open && (!st.locked || st.pending === 0) && st.queue.length) {
      const c = st.queue[0];
      if (c.exclusive && st.pending > 0) break;
      st.queue.shift();
      st.locked = c.exclusive;
      c.fn();
      if (st.locked) break;
    }
  }
  // A Database work: pending while it runs in its own task; its after function then runs there too.
  function work(db, run) {
    const st = db[S];
    st.pending++;
    later(() => {
      const after = run();
      after();
    });
  }
  function afterDb(db, status, message, callback) {
    const st = db[S];
    st.pending--;
    if (status !== OK) {
      const e = exception(message, status);
      if (isFn(callback)) call(callback, db, e);
      else emit(db, "error", e);
    } else if (isFn(callback)) call(callback, db, null);
    process(db);
  }
  function beginClose(db, callback) {
    const st = db[S];
    st.pending++;
    st.trace = st.profile = st.change = st.legacyTrace = st.legacyProfile = false;
    st.closing = true;
    later(() => {
      let status = OK, message;
      // sqlite3_close (not _v2): busy while statements are not finalized.
      if ([...st.statements].some((s) => s[S].handle)) { status = 5; message = "unable to close due to unfinalized statements or unfinished backups"; }
      else {
        if (st.handle) { x.sqlite3_trace_v2(st.handle, 0, 0, 0); x.sqlite3_update_hook(st.handle, 0, 0); }
        status = x.sqlite3_close_v2(st.handle);
        if (status !== OK) message = str(x.sqlite3_errmsg(st.handle));
        else { g.dbs.delete(st.id); st.handle = 0; }
      }
      st.pending--;
      st.closing = false;
      const err = status !== OK ? exception(message, status) : null;
      if (!err) st.open = false;
      if (isFn(callback)) call(callback, db, err);
      else if (st.open) emit(db, "error", err);
      if (!st.open) { emit(db, "close"); process(db); }
    });
  }

  // Statement::BindParameter: [type, value, index or name], or null (skipped).
  function parameter(v, pos) {
    if (typeof v === "string") return [TEXT, v, pos];
    if (v instanceof RegExp) return [TEXT, String(v), pos];
    if (typeof v === "number") return isInt(v) ? [INTEGER, v, pos] : [FLOAT, v, pos];
    if (typeof v === "boolean") return [INTEGER, v ? 1 : 0, pos];
    if (v === null) return [NULL, null, pos];
    // napi's IsBuffer: any ArrayBuffer view (node::Buffer::HasInstance), its bytes.
    if (ArrayBuffer.isView(v)) return [BLOB, new Uint8Array(v.buffer, v.byteOffset, v.byteLength), pos];
    if (v instanceof Date) return [FLOAT, Number(v), pos];
    if (typeof v === "object") return [TEXT, "[object Object]", pos];
    return null;
  }
  // Statement::Bind<T>(info, start, last): the parameters and the callback of a call.
  function bindArgs(args, start = 0, last = args.length) {
    let callback;
    if (last > start && isFn(args[last - 1])) { callback = args[last - 1]; last--; }
    const params = [];
    if (start < last) {
      const a = args[start];
      if (Array.isArray(a)) a.forEach((v, i) => params.push(parameter(v, i + 1)));
      else if (typeof a !== "object" || a === null || a instanceof RegExp || a instanceof Date || ArrayBuffer.isView(a)) {
        for (let i = start, pos = 1; i < last; i++, pos++) params.push(parameter(args[i], pos));
      } else {
        for (const k of Object.keys(a)) {
          const n = Number(k);
          params.push(parameter(a[k], (n | 0) === n ? n | 0 : k));
        }
      }
    }
    return { params, callback };
  }

  class Statement {
    constructor(db, sql, callback) {
      if (!(db instanceof Database)) throw new TypeError("Database object expected");
      if (typeof sql !== "string") throw new TypeError("SQL query expected");
      if (callback !== undefined && !isFn(callback)) throw new TypeError("Callback expected");
      Object.defineProperty(this, "sql", { value: sql });
      const s = { db, handle: 0, status: OK, message: "", prepared: false, locked: true, finalized: false, queue: [] };
      this[S] = s;
      db[S].statements.add(this);
      // Work_BeginPrepare, scheduled on the database.
      schedule(db, () => {
        db[S].pending++;
        later(() => {
          const dbs = db[S];
          if (!dbs.handle) { s.status = MISUSE; s.message = "Database handle is closed"; }
          else {
            const pp = x.sqlite3_malloc(4);
            try {
              s.status = withStr(sql, (p, n) => x.sqlite3_prepare_v2(dbs.handle, p, n, pp, 0));
              s.handle = s.status === OK ? u32(pp) : 0;
              if (s.status !== OK) s.message = str(x.sqlite3_errmsg(dbs.handle));
            } finally { x.sqlite3_free(pp); }
          }
          if (s.status !== OK) { stmtError(this, callback); finalize(this); }
          else { s.prepared = true; if (isFn(callback)) call(callback, this, null); }
          stmtEnd(this);
        });
      }, callback);
    }
    bind(...args) {
      const { params, callback } = bindArgs(args);
      stmtSchedule(this, () => stmtWork(this, () => { bindNow(this, params); }, () => {
        if (this[S].status !== OK) stmtError(this, callback);
        else if (isFn(callback)) call(callback, this, null);
      }), callback);
      return this;
    }
    get(...args) {
      const { params, callback } = bindArgs(args);
      stmtSchedule(this, () => {
        let row;
        stmtWork(this, () => {
          const s = this[S];
          if (s.status !== DONE || params.length) {
            if (!s.db[S].handle) { s.status = MISUSE; s.message = "Database handle is closed"; return; }
            if (bindNow(this, params)) {
              s.status = x.sqlite3_step(s.handle);
              if (!(s.status === ROW || s.status === DONE)) s.message = str(x.sqlite3_errmsg(s.db[S].handle));
            }
            if (s.status === ROW) row = rowOf(s.handle);
          }
        }, () => {
          const s = this[S];
          if (s.status !== ROW && s.status !== DONE) stmtError(this, callback);
          else if (isFn(callback)) { if (s.status === ROW) call(callback, this, null, row); else call(callback, this, null); }
        });
      }, callback);
      return this;
    }
    run(...args) {
      const { params, callback } = bindArgs(args);
      stmtSchedule(this, () => {
        let id = 0, changes = 0;
        stmtWork(this, () => {
          const s = this[S], dbh = s.db[S].handle;
          if (!dbh) { s.status = MISUSE; s.message = "Database handle is closed"; return; }
          if (!params.length) x.sqlite3_reset(s.handle);
          if (bindNow(this, params)) {
            s.status = x.sqlite3_step(s.handle);
            if (!(s.status === ROW || s.status === DONE)) s.message = str(x.sqlite3_errmsg(dbh));
            else { id = Number(x.sqlite3_last_insert_rowid(dbh)); changes = x.sqlite3_changes(dbh); }
          }
        }, () => {
          const s = this[S];
          if (s.status !== ROW && s.status !== DONE) stmtError(this, callback);
          else if (isFn(callback)) { this.lastID = id; this.changes = changes; call(callback, this, null); }
        });
      }, callback);
      return this;
    }
    all(...args) {
      const { params, callback } = bindArgs(args);
      stmtSchedule(this, () => {
        const rows = [];
        stmtWork(this, () => {
          const s = this[S], dbh = s.db[S].handle;
          if (!dbh) { s.status = MISUSE; s.message = "Database handle is closed"; return; }
          if (!params.length) x.sqlite3_reset(s.handle);
          if (bindNow(this, params)) {
            while ((s.status = x.sqlite3_step(s.handle)) === ROW) rows.push(rowOf(s.handle));
            if (s.status !== DONE) s.message = str(x.sqlite3_errmsg(dbh));
          }
        }, () => {
          if (this[S].status !== DONE) stmtError(this, callback);
          else if (isFn(callback)) call(callback, this, null, rows);
        });
      }, callback);
      return this;
    }
    each(...args) {
      let last = args.length, completed;
      if (last >= 2 && isFn(args[last - 1]) && isFn(args[last - 2])) completed = args[--last];
      const { params, callback } = bindArgs(args, 0, last);
      stmtSchedule(this, () => {
        const rows = [];
        stmtWork(this, () => {
          const s = this[S], dbh = s.db[S].handle;
          if (!dbh) { s.status = MISUSE; s.message = "Database handle is closed"; return; }
          if (!params.length) x.sqlite3_reset(s.handle);
          if (bindNow(this, params)) {
            while ((s.status = x.sqlite3_step(s.handle)) === ROW) rows.push(rowOf(s.handle));
            if (s.status !== DONE) s.message = str(x.sqlite3_errmsg(dbh));
          }
        }, () => {
          // AsyncEach: the rows, then completed; then Work_AfterEach's error.
          let retrieved = 0;
          if (isFn(callback)) for (const r of rows) { retrieved++; call(callback, this, null, r); }
          else retrieved = rows.length;
          if (isFn(completed)) call(completed, this, null, retrieved);
          if (this[S].status !== DONE) stmtError(this, callback);
        });
      }, callback);
      return this;
    }
    reset(callback) {
      if (callback !== undefined && !isFn(callback)) throw new TypeError("Argument 0 must be a function");
      stmtSchedule(this, () => stmtWork(this, () => { x.sqlite3_reset(this[S].handle); this[S].status = OK; }, () => {
        if (isFn(callback)) call(callback, this, null);
      }), callback);
      return this;
    }
    finalize(callback) {
      if (callback !== undefined && !isFn(callback)) throw new TypeError("Argument 0 must be a function");
      stmtSchedule(this, () => { finalize(this); if (isFn(callback)) call(callback, this); }, callback);
      return this[S].db;
    }
  }

  // Statement::Schedule / Process / CleanQueue
  function stmtSchedule(stmt, fn, callback) {
    const s = stmt[S];
    if (s.finalized) { s.queue.push({ fn, callback }); cleanQueue(stmt); }
    else if (!s.prepared || s.locked) s.queue.push({ fn, callback });
    else fn();
  }
  function stmtProcess(stmt) {
    const s = stmt[S];
    if (s.finalized && s.queue.length) return cleanQueue(stmt);
    while (s.prepared && !s.locked && s.queue.length) s.queue.shift().fn();
  }
  function cleanQueue(stmt) {
    const s = stmt[S];
    if (s.prepared && s.queue.length) {
      const e = exception("Statement is already finalized", MISUSE);
      let called = false;
      while (s.queue.length) {
        const c = s.queue.shift();
        if (isFn(c.callback)) { call(c.callback, stmt, e); called = true; }
      }
      if (!called) emit(stmt, "error", e);
    } else s.queue.length = 0;
  }
  // STATEMENT_BEGIN ... STATEMENT_END around a work in its own task.
  function stmtWork(stmt, run, after) {
    const s = stmt[S], dbs = s.db[S];
    s.locked = true;
    dbs.pending++;
    later(() => {
      run();
      after();
      stmtEnd(stmt);
    });
  }
  function stmtEnd(stmt) {
    const s = stmt[S], db = s.db;
    s.locked = false;
    db[S].pending--;
    stmtProcess(stmt);
    process(db);
  }
  function stmtError(stmt, callback) {
    const s = stmt[S];
    const e = exception(s.message, s.status);
    if (isFn(callback)) call(callback, stmt, e);
    else emit(stmt, "error", e);
  }
  function finalize(stmt) {
    const s = stmt[S];
    s.finalized = true;
    cleanQueue(stmt);
    if (s.handle) x.sqlite3_finalize(s.handle);
    s.handle = 0;
    s.db[S].statements.delete(stmt);
  }
  // Statement::Bind(parameters): reset and clear, then each (null ones skipped); its status and message.
  function bindNow(stmt, params) {
    if (!params.length) return true;
    const s = stmt[S], h = s.handle;
    x.sqlite3_reset(h);
    x.sqlite3_clear_bindings(h);
    const dbs = s.db[S];
    for (const f of params) {
      if (f === null) continue;
      const [type, v, at] = f;
      const pos = typeof at === "number" && at > 0 ? at : withStr(typeof at === "number" ? "" : at, (p) => x.sqlite3_bind_parameter_index(h, p));
      let status;
      if (type === INTEGER) status = x.sqlite3_bind_int(h, pos, v);
      else if (type === FLOAT) status = x.sqlite3_bind_double(h, pos, v);
      else if (type === TEXT) status = withStr(v, (p, n) => x.sqlite3_bind_text(h, pos, p, n, TRANSIENT));
      else if (type === BLOB) {
        const p = x.sqlite3_malloc(v.length || 1);
        H().set(v, p);
        status = x.sqlite3_bind_blob(h, pos, p, v.length, TRANSIENT);
        x.sqlite3_free(p);
      } else status = x.sqlite3_bind_null(h, pos);
      s.status = status;
      if (status !== OK) { s.message = str(x.sqlite3_errmsg(dbs.handle)); return false; }
    }
    return true;
  }
  // Statement::GetRow + RowToJS: the columns by name (a later one of the same name wins).
  function rowOf(h) {
    const row = {};
    const n = x.sqlite3_column_count(h);
    for (let i = 0; i < n; i++) {
      const name = str(x.sqlite3_column_name(h, i));
      const t = x.sqlite3_column_type(h, i);
      let v;
      if (t === INTEGER) v = Number(x.sqlite3_column_int64(h, i));
      else if (t === FLOAT) v = x.sqlite3_column_double(h, i);
      else if (t === TEXT) { const p = x.sqlite3_column_text(h, i), len = x.sqlite3_column_bytes(h, i); v = td.decode(H().subarray(p, p + len)); }
      else if (t === BLOB) { const p = x.sqlite3_column_blob(h, i), len = x.sqlite3_column_bytes(h, i); v = Buffer.from(H().slice(p, p + len)); }
      else v = null;
      row[name] = v;
    }
    return row;
  }

  class Backup {
    constructor() { throw unsupported("Backup"); }
  }

  load();
  const exports = { Database, Statement, Backup };
  const def = (k, v) => Object.defineProperty(exports, k, { value: v, enumerable: true, configurable: true });
  def("OPEN_READONLY", OPEN_READONLY); def("OPEN_READWRITE", OPEN_READWRITE); def("OPEN_CREATE", OPEN_CREATE);
  def("OPEN_FULLMUTEX", OPEN_FULLMUTEX); def("OPEN_URI", OPEN_URI); def("OPEN_SHAREDCACHE", OPEN_SHAREDCACHE); def("OPEN_PRIVATECACHE", OPEN_PRIVATECACHE);
  def("VERSION", str(x.sqlite3_libversion())); def("SOURCE_ID", str(x.sqlite3_sourceid())); def("VERSION_NUMBER", x.sqlite3_libversion_number());
  CODES.forEach((c, i) => def(c, i));
  ["LENGTH", "SQL_LENGTH", "COLUMN", "EXPR_DEPTH", "COMPOUND_SELECT", "VDBE_OP", "FUNCTION_ARG", "ATTACHED", "LIKE_PATTERN_LENGTH", "VARIABLE_NUMBER", "TRIGGER_DEPTH", "WORKER_THREADS"].forEach((n, i) => def("LIMIT_" + n, i));
  return exports;
}
