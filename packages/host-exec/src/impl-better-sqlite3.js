// better-sqlite3's native addon (build/Release/better_sqlite3.node, prebuilds/<target>.node: node-gyp C++ on its own
// SQLite) in host mode: the binding below the package's lib/ (its src/*.cpp: Database, Statement, StatementIterator,
// Backup, with their argument checks, errors and conversions) mirrored here on SQLite's wasm build (@webpodjs/sqlite-wasm), the
// instance node:sqlite has (sqlite-wasm.js: the process's files, "unix-dotfile" locks, no WAL). The package's own lib/
// runs as it is (options, transactions, pragma, backup's steps, table definitions).
// User functions, aggregates, window functions and virtual tables are entries of the wasm's function table: one
// trampoline into JS per callback kind (installed once per wasm instance), the JS side found by sqlite's user data.
// Two binding generations: 11.x-12.x (nan-style: setErrorConstructor, 8 Database arguments) and 13.x (node-addon-api:
// initialize with the lib's row and record factories, 10 arguments, explain mode, Statement#toString).
// HostUnsupported: loadExtension (no native SQLite extension loads in wasm) and 13.x's databases opened from a file
// descriptor. The SQLite is the wasm build's (3.54), with better-sqlite3's features (FTS3, FTS4, GEOPOLY, STAT4,
// SOUNDEX, DELETE/UPDATE ... LIMIT); as in better-sqlite3's compile, foreign keys are on, a new database's pages are 4096 bytes
// (the wasm build's default is 8192), cache_size is -16000, a logged statement's long values are cut (TRACE_SIZE_LIMIT)
// and a "file:" name is a file unless SQLITE_USE_URI=1.
import { sqliteWasm } from "./sqlite-wasm.js";

const OK = 0, ERROR = 1, BUSY = 5, NOMEM = 7, TOOBIG = 18, CONSTRAINT = 19, RANGE = 25, ROW = 100, DONE = 101;
const INTEGER = 1, FLOAT = 2, TEXT = 3, BLOB = 4;
const OPEN_READONLY = 1, OPEN_READWRITE = 2, OPEN_CREATE = 4;
const TRANSIENT = -1, PREPARE_PERSISTENT = 1, STMTSTATUS_REPREPARE = 5;
const LIMIT_LENGTH = 0, LIMIT_SQL_LENGTH = 1;
const DBCONFIG_ENABLE_FKEY = 1002, DBCONFIG_ENABLE_LOAD_EXTENSION = 1005, DBCONFIG_DEFENSIVE = 1010;
const UTF8 = 1, DETERMINISTIC = 0x800, DIRECTONLY = 0x80000;
const DESERIALIZE_FREEONCLOSE = 1, DESERIALIZE_RESIZEABLE = 2, DESERIALIZE_READONLY = 4;
const VTAB_DIRECTONLY = 3, INDEX_CONSTRAINT_EQ = 2, INDEX_CONSTRAINT_LIMIT = 73, INDEX_CONSTRAINT_OFFSET = 74;
// V8's limits as better-sqlite3 sets them (sqlite3_limit at open): a string's length, a Buffer's (INT_MAX).
const MAX_STRING_SIZE = (1 << 29) - 24, MAX_BUFFER_SIZE = 2147483647;
// SQLite's TRACE_SIZE_LIMIT of better-sqlite3's compile: a logged statement's long bound text and blobs are cut.
const TRACE_SIZE_LIMIT = 32;
const FLAT = 0, PLUCK = 1, EXPAND = 2, RAW = 3;
// Prepared statements of a connection that keep their sqlite3_stmt (the least recently used others give theirs up, and
// prepare it again when used): a Statement's is finalized when it is garbage collected, which in a synchronous loop that
// prepares one statement per query (drizzle-orm's) only happens when the loop is over (a FinalizationRegistry's
// callbacks are tasks), about 2.6 KB of the wasm's memory each meanwhile; native code frees them during the loop.
const LIVE_STATEMENTS = 2048;
// The result codes better-sqlite3 names (util/constants.cpp), "SQLITE_" + name.
const CODES = {"0":"OK","1":"ERROR","2":"INTERNAL","3":"PERM","4":"ABORT","5":"BUSY","6":"LOCKED","7":"NOMEM","8":"READONLY","9":"INTERRUPT","10":"IOERR","11":"CORRUPT","12":"NOTFOUND","13":"FULL","14":"CANTOPEN","15":"PROTOCOL","16":"EMPTY","17":"SCHEMA","18":"TOOBIG","19":"CONSTRAINT","20":"MISMATCH","21":"MISUSE","22":"NOLFS","23":"AUTH","24":"FORMAT","25":"RANGE","26":"NOTADB","27":"NOTICE","28":"WARNING","100":"ROW","101":"DONE","256":"OK_LOAD_PERMANENTLY","257":"ERROR_MISSING_COLLSEQ","261":"BUSY_RECOVERY","262":"LOCKED_SHAREDCACHE","264":"READONLY_RECOVERY","266":"IOERR_READ","267":"CORRUPT_VTAB","270":"CANTOPEN_NOTEMPDIR","275":"CONSTRAINT_CHECK","279":"AUTH_USER","283":"NOTICE_RECOVER_WAL","284":"WARNING_AUTOINDEX","512":"OK_SYMLINK","513":"ERROR_RETRY","516":"ABORT_ROLLBACK","517":"BUSY_SNAPSHOT","518":"LOCKED_VTAB","520":"READONLY_CANTLOCK","522":"IOERR_SHORT_READ","523":"CORRUPT_SEQUENCE","526":"CANTOPEN_ISDIR","531":"CONSTRAINT_COMMITHOOK","539":"NOTICE_RECOVER_ROLLBACK","769":"ERROR_SNAPSHOT","776":"READONLY_ROLLBACK","778":"IOERR_WRITE","779":"CORRUPT_INDEX","782":"CANTOPEN_FULLPATH","787":"CONSTRAINT_FOREIGNKEY","795":"NOTICE_RBU","1032":"READONLY_DBMOVED","1034":"IOERR_FSYNC","1038":"CANTOPEN_CONVPATH","1043":"CONSTRAINT_FUNCTION","1288":"READONLY_CANTINIT","1290":"IOERR_DIR_FSYNC","1294":"CANTOPEN_DIRTYWAL","1299":"CONSTRAINT_NOTNULL","1544":"READONLY_DIRECTORY","1546":"IOERR_TRUNCATE","1550":"CANTOPEN_SYMLINK","1555":"CONSTRAINT_PRIMARYKEY","1802":"IOERR_FSTAT","1811":"CONSTRAINT_TRIGGER","2058":"IOERR_UNLOCK","2067":"CONSTRAINT_UNIQUE","2314":"IOERR_RDLOCK","2323":"CONSTRAINT_VTAB","2570":"IOERR_DELETE","2579":"CONSTRAINT_ROWID","2826":"IOERR_BLOCKED","2835":"CONSTRAINT_PINNED","3082":"IOERR_NOMEM","3091":"CONSTRAINT_DATATYPE","3338":"IOERR_ACCESS","3594":"IOERR_CHECKRESERVEDLOCK","3850":"IOERR_LOCK","4106":"IOERR_CLOSE","4362":"IOERR_DIR_CLOSE","4618":"IOERR_SHMOPEN","4874":"IOERR_SHMSIZE","5130":"IOERR_SHMLOCK","5386":"IOERR_SHMMAP","5642":"IOERR_SEEK","5898":"IOERR_DELETE_NOENT","6154":"IOERR_MMAP","6410":"IOERR_GETTEMPPATH","6666":"IOERR_CONVPATH","6922":"IOERR_VNODE","7178":"IOERR_AUTH","7434":"IOERR_BEGIN_ATOMIC","7690":"IOERR_COMMIT_ATOMIC","7946":"IOERR_ROLLBACK_ATOMIC","8202":"IOERR_DATA","8458":"IOERR_CORRUPTFS","8714":"IOERR_IN_PAGE"};
const codeName = (code) => (CODES[code] ? "SQLITE_" + CODES[code] : "UNKNOWN_SQLITE_ERROR_" + code);
const ORDINALS = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];
const isSkipped = (c) => c === 32 || c === 59 || (c >= 9 && c <= 13);
const isInt32 = (v) => typeof v === "number" && (v | 0) === v && !Object.is(v, -0);

// ---- the wasm's function table: trampolines into JS, one per callback kind (all i32), for each wasm instance ----
const glues = new WeakMap();
function glueOf(w) {
  let g = glues.get(w);
  if (g) return g;
  const { x } = w;
  const dv = () => new DataView(w.mem.buffer);
  const reg = new Map();
  let next = 1;
  const put = (o) => { const id = next++; reg.set(id, o); return id; };
  const at = (p) => reg.get(dv().getUint32(p, true)); // a struct of ours: its id after sqlite's part
  // [name, parameters, returns an int, handler]: the handlers catch what they call (a throw must not unwind wasm).
  const kinds = [
    ["xFunc", 3, false, (c, n, v) => reg.get(x.sqlite3_user_data(c)).xFunc(c, n, v)],
    ["xStep", 3, false, (c, n, v) => reg.get(x.sqlite3_user_data(c)).xStep(c, n, v)],
    ["xInverse", 3, false, (c, n, v) => reg.get(x.sqlite3_user_data(c)).xInverse(c, n, v)],
    ["xValue", 1, false, (c) => reg.get(x.sqlite3_user_data(c)).xValue(c)],
    ["xFinal", 1, false, (c) => reg.get(x.sqlite3_user_data(c)).xFinal(c)],
    ["xDestroy", 1, false, (p) => { reg.delete(p); }],
    // xCreate does what xConnect does, but is another function (the same pointer would make the module eponymous).
    ["xCreate", 6, true, (db, aux, argc, argv, pp, pe) => reg.get(aux).xConnect(db, argc, argv, pp, pe)],
    ["xConnect", 6, true, (db, aux, argc, argv, pp, pe) => reg.get(aux).xConnect(db, argc, argv, pp, pe)],
    ["xBestIndex", 2, true, (vt, info) => at(vt + 12).xBestIndex(vt, info)],
    ["xDisconnect", 1, true, (vt) => { reg.delete(dv().getUint32(vt + 12, true)); x.sqlite3_free(vt); return OK; }],
    ["xOpen", 2, true, (vt, pp) => at(vt + 12).xOpen(pp)],
    ["xClose", 1, true, (c) => { reg.delete(dv().getUint32(c + 4, true)); x.sqlite3_free(c); return OK; }],
    ["xFilter", 5, true, (c, idxNum, idxStr, argc, argv) => at(c + 4).xFilter(idxNum, argc, argv)],
    ["xNext", 1, true, (c) => at(c + 4).xNext()],
    ["xEof", 1, true, (c) => (at(c + 4).done ? 1 : 0)],
    ["xColumn", 3, true, (c, ctx, i) => at(c + 4).xColumn(ctx, i)],
    ["xRowid", 2, true, (c, p) => { dv().setBigInt64(p, BigInt(at(c + 4).rowid), true); return OK; }],
  ];
  // A module whose exports are its imports (JS functions as wasm functions, which a table takes).
  const leb = (n) => { const o = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; o.push(b); } while (n); return o; };
  const name = (s) => [...leb(s.length), ...Array.from(s, (c) => c.charCodeAt(0))];
  const vec = (items) => [...leb(items.length), ...items.flat()];
  const section = (id, body) => [id, ...leb(body.length), ...body];
  const types = kinds.map(([, n, r]) => [0x60, ...vec(Array.from({ length: n }, () => [0x7f])), ...(r ? [1, 0x7f] : [0])]);
  const bytes = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
    ...section(1, vec(types)),
    ...section(2, vec(kinds.map((k, i) => [...name("e"), ...name("f" + i), 0, ...leb(i)]))),
    ...section(7, vec(kinds.map((k, i) => [...name("f" + i), 0, ...leb(i)])))]);
  const inst = new WebAssembly.Instance(new WebAssembly.Module(bytes), { e: Object.fromEntries(kinds.map((k, i) => ["f" + i, k[3]])) });
  const table = x.__indirect_function_table, base = table.grow(kinds.length);
  g = { reg, put };
  kinds.forEach(([n], i) => { table.set(base + i, inst.exports["f" + i]); g[n] = base + i; });
  // better-sqlite3's two sqlite3_module structs (custom-table.cpp): eponymous-only without xCreate.
  const module = (eponymous) => {
    const p = x.sqlite3_malloc(100), d = dv();
    for (let o = 0; o < 100; o += 4) d.setUint32(p + o, 0, true);
    [eponymous ? 0 : g.xCreate, g.xConnect, g.xBestIndex, g.xDisconnect, g.xDisconnect, g.xOpen, g.xClose, g.xFilter, g.xNext, g.xEof, g.xColumn, g.xRowid].forEach((f, i) => d.setUint32(p + 4 + 4 * i, f, true));
    return p;
  };
  g.MODULE = module(false);
  g.EPONYMOUS_MODULE = module(true);
  glues.set(w, g);
  return g;
}

/**
 * better-sqlite3's addon object for the package's version: { Database, Statement, StatementIterator, Backup } and
 * setErrorConstructor (11.x, 12.x) or initialize (13.x).
 */
export function betterSqlite3Binding(ctx, version) {
  const napi = Number(/^(\d+)\./.exec(version ?? "")?.[1] ?? 0) >= 13;
  const { Buffer } = ctx.requireBuiltin("buffer");
  const fs = () => ctx.requireBuiltin("fs");
  const unsupported = (what) => ctx.unsupported?.("better-sqlite3's " + what) ?? new Error("webpod: better-sqlite3's " + what + " is not supported in host mode");
  // Addon::ConfigureURI: SQLITE_USE_URI=1 makes "file:" names URIs (the wasm build's default), else they are files.
  const env = ctx.host.env ?? {};
  const useUri = env.SQLITE_USE_URI === "1";
  let w = null, x = null, g = null, heap = null;
  const load = () => { if (!x) { w = sqliteWasm(ctx, "better-sqlite3"); x = w.x; g = glueOf(w); } };
  const H = () => (heap && heap.buffer === w.mem.buffer ? heap : (heap = new Uint8Array(w.mem.buffer)));
  const dv = () => new DataView(w.mem.buffer);
  const u32 = (p) => dv().getUint32(p, true);
  const te = new TextEncoder(), td = new TextDecoder("utf-8", { ignoreBOM: true });
  const text = (p, n) => (n ? td.decode(H().subarray(p, p + n)) : "");
  const str = (p) => { if (!p) return null; const h = H(); let e = p; while (h[e]) e++; return td.decode(h.subarray(p, e)); };
  // UTF-8 of a string in sqlite3_malloc'd memory, NUL-terminated: [pointer, bytes] (free it).
  const utf8 = (s) => {
    const cap = s.length * 3 + 1, p = x.sqlite3_malloc(cap);
    if (!p) throw new Error("Out of memory");
    const { written } = te.encodeInto(s, H().subarray(p, p + cap - 1));
    H()[p + written] = 0;
    return [p, written];
  };
  const withStr = (s, f) => { const [p] = utf8(s); try { return f(p); } finally { x.sqlite3_free(p); } };
  // A string sqlite frees (an error message it is given).
  const mallocStr = (s) => utf8(s)[0];
  const bytesOf = (v) => (v instanceof Uint8Array ? v : new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
  const copyOf = (v) => Uint8Array.prototype.slice.call(bytesOf(v));
  const blobIn = (v) => { const b = bytesOf(v), p = x.sqlite3_malloc(Math.max(b.length, 1)); if (!p) throw new Error("Out of memory"); H().set(b, p); return [p, b.length]; };
  // A copy with an ArrayBuffer of its own (node::Buffer::Copy's).
  const bufferOf = (p, n) => Buffer.from(H().slice(p, p + n).buffer);
  let EMPTY = 0;

  // ---- errors (Database::ThrowSqliteError, ThrowDatabaseError) ----
  let SqliteError = null, rowFactory = null, recordFactory = null;
  const sqliteError = (message, code) => new SqliteError(message, codeName(code));
  const errorOf = (db) => sqliteError(str(x.sqlite3_errmsg(db)), x.sqlite3_extended_errcode(db));
  // A JS exception of a callback (a user function's, the logger's): thrown instead of SQLite's error it caused.
  const jsError = (st, e) => { if (!st.jsErr) { st.jsErr = true; st.jsValue = e; } };
  const dbError = (st) => {
    if (st.jsErr) { const e = st.jsValue; st.jsErr = false; st.jsValue = undefined; return e; }
    return errorOf(st.handle);
  };
  const notOpen = () => new TypeError("The database connection is not open");
  const busy = () => new TypeError("This database connection is busy executing a query");
  const locked = () => new TypeError("This statement is busy executing a query");
  // REQUIRE_ARGUMENT_*: a binding's own checks of what lib/ passes it.
  const arg = (args, i, test, what) => {
    if (args.length <= i || (test && !test(args[i]))) throw new TypeError(test ? "Expected " + ORDINALS[i] + " argument to be " + what : "Expected a " + ORDINALS[i] + " argument");
    return args[i];
  };
  const isString = (v) => typeof v === "string", isBool = (v) => typeof v === "boolean", isFn = (v) => typeof v === "function";
  const isObject = (v) => (typeof v === "object" && v !== null) || typeof v === "function";
  const string = (a, i) => arg(a, i, isString, "a string"), bool = (a, i) => arg(a, i, isBool, "a boolean");
  const int32 = (a, i) => arg(a, i, isInt32, "a 32-bit signed integer"), fn = (a, i) => arg(a, i, isFn, "a function");
  const object = (a, i) => arg(a, i, isObject, "an object"), any = (a, i) => arg(a, i);
  const frozen = (o, k, v) => Object.defineProperty(o, k, { value: v, writable: false, enumerable: true, configurable: false });
  // Prototype methods as V8 templates make them (enumerable), the constructor last.
  const methods = (C) => {
    const p = C.prototype, names = Object.getOwnPropertyNames(p).filter((k) => k !== "constructor" && typeof Object.getOwnPropertyDescriptor(p, k).value === "function");
    for (const k of names) { const f = p[k]; delete p[k]; Object.defineProperty(p, k, { value: f, writable: true, enumerable: true, configurable: true }); }
    delete p.constructor;
    Object.defineProperty(p, "constructor", { value: C, writable: true, enumerable: false, configurable: true });
  };

  // ---- values (util/data.cpp) ----
  const columnValue = (s, i, safe) => {
    switch (x.sqlite3_column_type(s, i)) {
      case INTEGER: if (safe) return x.sqlite3_column_int64(s, i); // falls through
      case FLOAT: return x.sqlite3_column_double(s, i);
      case TEXT: { const p = x.sqlite3_column_text(s, i); return text(p, x.sqlite3_column_bytes(s, i)); }
      case BLOB: { const p = x.sqlite3_column_blob(s, i); return bufferOf(p, x.sqlite3_column_bytes(s, i)); }
      default: return null;
    }
  };
  const valueOf = (v, safe) => {
    switch (x.sqlite3_value_type(v)) {
      case INTEGER: if (safe) return x.sqlite3_value_int64(v); // falls through
      case FLOAT: return x.sqlite3_value_double(v);
      case TEXT: { const p = x.sqlite3_value_text(v); return text(p, x.sqlite3_value_bytes(v)); }
      case BLOB: { const p = x.sqlite3_value_blob(v); return bufferOf(p, x.sqlite3_value_bytes(v)); }
      default: return null;
    }
  };
  const argsOf = (argc, argv, safe, into = []) => { for (let i = 0; i < argc; i++) into.push(valueOf(u32(argv + 4 * i), safe)); return into; };
  const lossless = (v) => BigInt.asIntN(64, v) === v;
  // Data::BindValueFromJS: SQLite's result code, -1 for a value it cannot bind.
  const bindValue = (s, i, v) => {
    switch (typeof v) {
      case "number": return x.sqlite3_bind_double(s, i, v);
      case "bigint": return lossless(v) ? x.sqlite3_bind_int64(s, i, v) : TOOBIG;
      case "string": { const [p, n] = utf8(v); try { return x.sqlite3_bind_text(s, i, p, n, TRANSIENT); } finally { x.sqlite3_free(p); } }
      case "undefined": return x.sqlite3_bind_null(s, i);
      case "object":
        if (v === null) return x.sqlite3_bind_null(s, i);
        if (ArrayBuffer.isView(v)) { const [p, n] = blobIn(v); try { return x.sqlite3_bind_blob(s, i, p, n, TRANSIENT); } finally { x.sqlite3_free(p); } }
    }
    return -1;
  };
  // Data::ResultValueFromJS: a user function's (a virtual table's column) value; conv.conversionError for another.
  const setResult = (c, v, conv) => {
    switch (typeof v) {
      case "number": return x.sqlite3_result_double(c, v);
      case "bigint": if (lossless(v)) return x.sqlite3_result_int64(c, v); return conv.conversionError(c, true);
      case "string": { const [p, n] = utf8(v); x.sqlite3_result_text(c, p, n, TRANSIENT); x.sqlite3_free(p); return; }
      case "undefined": return x.sqlite3_result_null(c);
      case "object":
        if (v === null) return x.sqlite3_result_null(c);
        if (ArrayBuffer.isView(v)) { const [p, n] = blobIn(v); x.sqlite3_result_blob(c, p, n, TRANSIENT); x.sqlite3_free(p); return; }
    }
    conv.conversionError(c, false);
  };
  const bindError = (rc) => (rc === -1 ? new TypeError("SQLite3 can only bind numbers, strings, bigints, buffers, and null")
    : rc === TOOBIG ? new RangeError("The bound string, buffer, or bigint is too big")
    : rc === RANGE ? new RangeError("Too many parameter values were provided")
    : rc === NOMEM ? new Error("Out of memory")
    : new Error("An unexpected error occured while trying to bind parameters"));

  // ---- rows (Data::GetRowJS, 13.x's RowBuilder) ----
  const flatRow = (r) => {
    const s = r.handle, safe = r.safeInts, rep = x.sqlite3_stmt_status(s, STMTSTATUS_REPREPARE, 0);
    if (rep !== r.reprepare) {
      r.reprepare = rep;
      r.names = [];
      for (let i = 0, n = x.sqlite3_column_count(s); i < n; i++) r.names.push(str(x.sqlite3_column_name(s, i)));
      r.make = napi ? rowFactory(...r.names) : null;
    }
    const names = r.names, n = names.length;
    if (r.make) { const v = new Array(n); for (let i = 0; i < n; i++) v[i] = columnValue(s, i, safe); return r.make(...v); }
    const row = {};
    for (let i = 0; i < n; i++) {
      const k = names[i], v = columnValue(s, i, safe);
      if (k === "__proto__") Object.defineProperty(row, k, { value: v, writable: true, enumerable: true, configurable: true });
      else row[k] = v;
    }
    return row;
  };
  const rowOf = (r) => {
    const s = r.handle, safe = r.safeInts;
    if (r.mode === FLAT) return flatRow(r);
    if (r.mode === PLUCK) return columnValue(s, 0, safe);
    const n = x.sqlite3_column_count(s);
    if (r.mode === RAW) { const v = []; for (let i = 0; i < n; i++) v.push(columnValue(s, i, safe)); return v; }
    const row = {};
    for (let i = 0; i < n; i++) {
      const table = str(x.sqlite3_column_table_name(s, i)) ?? "$", column = str(x.sqlite3_column_name(s, i)), v = columnValue(s, i, safe);
      if (Object.prototype.hasOwnProperty.call(row, table)) row[table][column] = v;
      else { const nested = {}; row[table] = nested; nested[column] = v; }
    }
    return row;
  };

  // ---- the logger (Database::Log): sqlite3_expanded_sql, its long bound values cut as TRACE_SIZE_LIMIT does ----
  const log = (st, s, r) => {
    let sql;
    const long = r?.values && r.values.some((v) => v && v.length > TRACE_SIZE_LIMIT);
    if (long) {
      // Each long value is bound as a marker integer while the SQL is expanded, then shown as SQLite shows it cut.
      const marks = new Map();
      r.values.forEach((v, i) => { if (v && v.length > TRACE_SIZE_LIMIT) { const m = -9223372036854000000n - BigInt(i); marks.set(String(m), v); x.sqlite3_bind_int64(s, i, m); } });
      const p = x.sqlite3_expanded_sql(s);
      sql = p ? str(p) : str(x.sqlite3_sql(s));
      if (p) x.sqlite3_free(p);
      r.values.forEach((v, i) => { if (v && v.length > TRACE_SIZE_LIMIT) bindValue(s, i, v.text ? v.value : v.bytes); });
      sql = sql.replace(/-9223372036854\d{6}/g, (m) => {
        const v = marks.get(m);
        if (!v) return m;
        let n = TRACE_SIZE_LIMIT;
        if (v.text) { while (n < v.bytes.length && (v.bytes[n] & 0xc0) === 0x80) n++; }
        const head = v.bytes.subarray(0, n);
        const lit = v.text ? "'" + td.decode(head).replace(/'/g, "''") + "'" : "x'" + Array.from(head, (b) => b.toString(16).padStart(2, "0")).join("") + "'";
        return lit + (n < v.bytes.length ? "/*+" + (v.bytes.length - n) + " bytes*/" : "");
      });
    } else {
      const p = x.sqlite3_expanded_sql(s);
      sql = p ? str(p) : str(x.sqlite3_sql(s));
      if (p) x.sqlite3_free(p);
    }
    try { st.logger.call(undefined, sql); return false; } catch (e) { jsError(st, e); return true; }
  };

  // ---- binding parameters (util/binder.cpp) ----
  // A plain object: its prototype null or some realm's Object.prototype (13.x's cross-realm rule).
  const isPlain = (o) => { const p = Object.getPrototypeOf(o); return p === null || Object.getPrototypeOf(p) === null; };
  const bindMap = (r) => {
    if (!r.bindMap) {
      r.bindMap = [];
      for (let i = 1, n = x.sqlite3_bind_parameter_count(r.handle); i <= n; i++) { const name = str(x.sqlite3_bind_parameter_name(r.handle, i)); if (name !== null) r.bindMap.push([name.slice(1), i]); }
    }
    return r.bindMap;
  };
  // keep: the values bound, for a statement that bind() bound (prepared again: live), [index, value or a blob's copy].
  const bindArgs = (r, args, keep) => {
    const s = r.handle, count0 = x.sqlite3_bind_parameter_count(s);
    const kept = keep ? [] : null;
    let anon = 0, count = 0, boundObject = false;
    const nextAnon = () => { while (x.sqlite3_bind_parameter_name(s, ++anon) !== 0); return anon; };
    const fail = (e) => { x.sqlite3_clear_bindings(s); if (r.values) r.values = []; throw e; };
    // The logger's copy of long values (log): only with a logger.
    r.values = r.st.logger ? [] : null;
    const one = (v, i) => {
      let rc;
      try { rc = bindValue(s, i, v); } catch (e) { fail(e); }
      if (rc !== OK) fail(bindError(rc));
      if (kept) kept.push([i, ArrayBuffer.isView(v) ? copyOf(v) : v]);
      if (r.values && (typeof v === "string" || ArrayBuffer.isView(v))) {
        const bytes = typeof v === "string" ? te.encode(v) : copyOf(v);
        if (bytes.length > TRACE_SIZE_LIMIT) r.values[i] = { value: v, text: typeof v === "string", bytes, length: bytes.length };
      }
    };
    for (const a of args) {
      if (Array.isArray(a)) {
        const len = a.length;
        for (let i = 0; i < len; i++) one(a[i], nextAnon());
        count += len;
        continue;
      }
      if (isObject(a) && !ArrayBuffer.isView(a)) {
        if (isPlain(a)) {
          if (boundObject) fail(new TypeError("You cannot specify named parameters in two different objects"));
          boundObject = true;
          const map = bindMap(r);
          for (const [key, index] of map) {
            if (!Object.prototype.hasOwnProperty.call(a, key)) fail(new RangeError('Missing named parameter "' + key + '"'));
            one(a[key], index);
          }
          count += map.length;
          continue;
        } else if (bindMap(r).length) fail(new TypeError("Named parameters can only be passed within plain objects"));
      }
      one(a, nextAnon());
      count += 1;
    }
    if (count !== count0) {
      if (count < count0) {
        if (!boundObject && bindMap(r).length) fail(new TypeError("Missing named parameters"));
        fail(new RangeError("Too few parameter values were provided"));
      }
      fail(new RangeError("Too many parameter values were provided"));
    }
    return kept;
  };

  // ---- statements (objects/statement.cpp, util/query-macros.cpp) ----
  const stmts = new WeakMap(), iters = new WeakMap(), dbs = new WeakMap(), backups = new WeakMap();
  const of = (map, o) => { const r = map.get(o); if (!r) throw new TypeError("Illegal invocation"); return r; };
  const stmtRegistry = new FinalizationRegistry((r) => { if (r.alive) { r.alive = false; r.st.stmts.delete(r); release(r); } });
  const release = (r) => { if (r.handle) { r.st.live.delete(r); x.sqlite3_finalize(r.handle); r.handle = 0; } };
  // A statement's sqlite3_stmt, prepared again if it gave it up (live), with what bind() bound; the most recent of live.
  const prepareHandle = (st, source, flags) => {
    const [p, n] = utf8(source), out = x.sqlite3_malloc(8);
    try {
      if (x.sqlite3_prepare_v3(st.handle, p, n + 1, flags, out, out + 4) !== OK) throw dbError(st);
      return [u32(out), u32(out + 4)];
    } finally { x.sqlite3_free(out); x.sqlite3_free(p); }
  };
  const live = (r) => {
    const st = r.st;
    if (!r.handle) {
      r.handle = prepareHandle(st, r.source, r.flags)[0];
      r.reprepare = -1;
      r.bindMap = null;
      for (const [i, v] of r.kept ?? []) bindValue(r.handle, i, v);
    } else st.live.delete(r);
    st.live.set(r, true);
    if (st.live.size > LIVE_STATEMENTS) for (const o of st.live.keys()) { if (!o.locked && o !== r) { release(o); break; } }
    return r;
  };
  let prepareArgs = null, iterateArgs = null, backupArgs = null;
  // STATEMENT_START_LOGIC: the checks, then the parameters bound (unless bind() did).
  const begin = (self, args, returnsData, mutates, addsIterator) => {
    const r = of(stmts, self), st = r.st;
    if (returnsData && !r.returnsData) throw new TypeError("This statement does not return data. Use run() instead");
    if (!st.open) throw notOpen();
    if (st.busy) throw busy();
    if (r.locked) throw locked();
    if (mutates && !st.unsafe && st.iterators) throw busy();
    if (addsIterator && st.iterators === 65535) throw new RangeError("Too many active database iterators");
    live(r);
    if (!r.bound) bindArgs(r, args);
    else if (args.length > 0) throw new TypeError("This statement already has bound parameters");
    return r;
  };
  // STATEMENT_START, STATEMENT_THROW, STATEMENT_RETURN.
  const enter = (r) => { r.st.busy = true; if (r.st.logger && log(r.st, r.handle, r)) fail(r); };
  const fail = (r) => { r.st.busy = false; const e = dbError(r.st); if (!r.bound) x.sqlite3_clear_bindings(r.handle); throw e; };
  const done = (r, v) => { r.st.busy = false; if (!r.bound) x.sqlite3_clear_bindings(r.handle); return v; };
  // 11.x-12.x: busy is a data property of the statement (a native data property's value), kept as it changes.
  const setBusy = (self, v) => { if (!napi) self.busy = v; };
  const busyGetter = (() => function () { const r = of(stmts, this); return r.alive && r.locked; })();
  // Only whitespace, semicolons and comments after the first statement (statement.cpp JS_new).
  const restIsEmpty = (p) => {
    const h = H();
    for (let i = p; ;) {
      const c = h[i];
      if (!c) return true;
      if (isSkipped(c)) { i++; continue; }
      if (c === 47 && h[i + 1] === 42) { i += 2; for (; h[i]; i++) if (h[i] === 42 && h[i + 1] === 47) { i += 2; break; } continue; }
      if (c === 45 && h[i + 1] === 45) { i += 2; for (; h[i]; i++) if (h[i] === 10) { i++; break; } continue; }
      return false;
    }
  };
  const modeMethod = (self, a, m, name) => {
    const r = of(stmts, self);
    if (!r.returnsData) throw new TypeError("The " + name + "() method is only for statements that return data");
    if (r.st.busy) throw busy();
    if (r.locked) throw locked();
    const use = a.length !== 0 ? bool(a, 0) : true;
    r.mode = use ? m : r.mode === m ? FLAT : r.mode;
    return self;
  };

  class Statement {
    constructor() {
      const pi = prepareArgs;
      prepareArgs = null;
      if (!pi) throw new TypeError("Statements can only be constructed by the db.prepare() method");
      const st = pi.st;
      if (!st.open) throw notOpen();
      if (st.busy) throw busy();
      let flags = PREPARE_PERSISTENT;
      if (pi.pragmaMode) { if (!st.unsafe && st.iterators) throw busy(); flags = 0; }
      if (pi.explainMode) flags = 0;
      firstUse(st);
      const [p, n] = utf8(pi.source), out = x.sqlite3_malloc(8);
      let handle;
      try {
        if (x.sqlite3_prepare_v3(st.handle, p, n + 1, flags, out, out + 4) !== OK) throw dbError(st);
        handle = u32(out);
        if (!handle) throw new RangeError("The supplied SQL string contains no statements");
        if (!restIsEmpty(u32(out + 4))) { x.sqlite3_finalize(handle); throw new RangeError("The supplied SQL string contains more than one statement"); }
      } finally { x.sqlite3_free(out); x.sqlite3_free(p); }
      const returnsData = x.sqlite3_column_count(handle) >= 1 || pi.pragmaMode;
      const r = { st, handle, source: pi.source, flags, alive: true, locked: false, bound: !!pi.explainMode, kept: null, safeInts: st.safeInts, mode: FLAT, returnsData, bindMap: null, values: null, reprepare: -1, names: null, make: null };
      stmts.set(this, r);
      st.stmts.add(r);
      live(r);
      stmtRegistry.register(this, r);
      if (!napi) Object.defineProperty(this, "busy", { value: false, writable: true, enumerable: true, configurable: true });
      frozen(this, "reader", returnsData);
      frozen(this, "readonly", x.sqlite3_stmt_readonly(handle) !== 0);
      frozen(this, "source", pi.source);
      frozen(this, "database", pi.database);
      if (napi) Object.defineProperty(this, "busy", { get: busyGetter, enumerable: true, configurable: false });
    }
    run(...args) {
      const r = begin(this, args, false, true, false);
      enter(r);
      const db = r.st.handle, before = x.sqlite3_total_changes(db);
      x.sqlite3_step(r.handle);
      if (x.sqlite3_reset(r.handle) === OK) {
        const changes = x.sqlite3_total_changes(db) === before ? 0 : x.sqlite3_changes(db), id = x.sqlite3_last_insert_rowid(db);
        return done(r, { changes, lastInsertRowid: r.safeInts ? id : Number(id) });
      }
      fail(r);
    }
    get(...args) {
      const r = begin(this, args, true, false, false);
      enter(r);
      const rc = x.sqlite3_step(r.handle);
      if (rc === ROW) { const row = rowOf(r); x.sqlite3_reset(r.handle); return done(r, row); }
      x.sqlite3_reset(r.handle);
      if (rc === DONE) return done(r, undefined);
      fail(r);
    }
    all(...args) {
      const r = begin(this, args, true, false, false);
      enter(r);
      const rows = [];
      while (x.sqlite3_step(r.handle) === ROW) rows.push(rowOf(r));
      if (x.sqlite3_reset(r.handle) === OK) return done(r, rows);
      fail(r);
    }
    iterate(...args) {
      of(stmts, this);
      iterateArgs = { self: this, args };
      try { return new StatementIterator(); } finally { iterateArgs = null; }
    }
    bind(...args) {
      const r = of(stmts, this);
      if (r.bound) throw new TypeError("The bind() method can only be invoked once per statement object");
      if (!r.st.open) throw notOpen();
      if (r.st.busy) throw busy();
      if (r.locked) throw locked();
      live(r);
      r.kept = bindArgs(r, args, true);
      r.bound = true;
      return this;
    }
    pluck(...a) { return modeMethod(this, a, PLUCK, "pluck"); }
    expand(...a) { return modeMethod(this, a, EXPAND, "expand"); }
    raw(...a) { return modeMethod(this, a, RAW, "raw"); }
    safeIntegers(...a) {
      const r = of(stmts, this);
      if (r.st.busy) throw busy();
      if (r.locked) throw locked();
      r.safeInts = a.length === 0 ? true : bool(a, 0);
      return this;
    }
    columns() {
      const r = of(stmts, this);
      if (!r.returnsData) throw new TypeError("The columns() method is only for statements that return data");
      if (!r.st.open) throw notOpen();
      if (r.st.busy) throw busy();
      const s = live(r).handle, out = [];
      for (let i = 0, n = x.sqlite3_column_count(s); i < n; i++) {
        out.push({ name: str(x.sqlite3_column_name(s, i)), column: str(x.sqlite3_column_origin_name(s, i)), table: str(x.sqlite3_column_table_name(s, i)), database: str(x.sqlite3_column_database_name(s, i)), type: str(x.sqlite3_column_decltype(s, i)) });
      }
      return out;
    }
    toString() {
      const r = of(stmts, this);
      if (r.alive && r.bound) { const p = x.sqlite3_expanded_sql(live(r).handle); if (p) { const s = str(p); x.sqlite3_free(p); return s; } }
      return this.source;
    }
  }
  if (!napi) delete Statement.prototype.toString;
  methods(Statement);

  // ---- iterators (objects/statement-iterator.cpp) ----
  const doneRecord = () => ({ value: undefined, done: true });
  const cleanup = (it) => { it.alive = false; it.r.locked = false; it.st.iterators -= 1; setBusy(it.self, false); x.sqlite3_reset(it.r.handle); };
  const returned = (it) => { cleanup(it); if (!it.bound) x.sqlite3_clear_bindings(it.r.handle); return doneRecord(); };
  const thrown = (it) => { cleanup(it); const e = dbError(it.st); if (!it.bound) x.sqlite3_clear_bindings(it.r.handle); throw e; };
  class StatementIterator {
    constructor() {
      const pi = iterateArgs;
      iterateArgs = null;
      if (!pi) throw new TypeError("Disabled constructor");
      const r = begin(pi.self, pi.args, true, false, true);
      const it = { r, st: r.st, self: pi.self, bound: r.bound, alive: true, logged: !r.st.logger };
      r.locked = true;
      r.st.iterators += 1;
      setBusy(pi.self, true);
      iters.set(this, it);
      frozen(this, "statement", pi.self);
    }
    next() {
      const it = of(iters, this), st = it.st;
      if (st.busy) throw busy();
      if (!it.alive) return doneRecord();
      st.busy = true;
      if (!it.logged) {
        it.logged = true;
        if (log(st, it.r.handle, it.r)) { st.busy = false; thrown(it); }
      }
      const rc = x.sqlite3_step(it.r.handle);
      st.busy = false;
      if (rc === ROW) { const row = rowOf(it.r); return napi ? recordFactory(row) : { value: row, done: false }; }
      if (rc === DONE) return returned(it);
      thrown(it);
    }
    return() {
      const it = of(iters, this);
      if (it.st.busy) throw busy();
      return it.alive ? returned(it) : doneRecord();
    }
    [Symbol.iterator]() { return this; }
  }
  methods(StatementIterator);

  // ---- user functions and aggregates (util/custom-function.cpp, custom-aggregate.cpp) ----
  const accs = new Map(); // an aggregate's accumulators, by the id in its sqlite3_aggregate_context
  let accNext = 1;
  class CustomFunction {
    constructor(st, name, f, safeInts) { this.st = st; this.name = name; this.fn = f; this.safeInts = safeInts; }
    xFunc(c, argc, argv) {
      try {
        let v;
        try { v = this.fn.apply(undefined, argsOf(argc, argv, this.safeInts)); } catch (e) { return this.propagate(c, e); }
        setResult(c, v, this);
      } catch (e) { this.propagate(c, e); }
    }
    propagate(c, e) { jsError(this.st, e); x.sqlite3_result_error(c, EMPTY, 0); }
    conversionError(c, big) { this.propagate(c, big ? new RangeError("User-defined function " + this.name + "() returned a bigint that was too big") : new TypeError("User-defined function " + this.name + "() returned an invalid value")); }
  }
  class CustomAggregate extends CustomFunction {
    constructor(st, name, start, step, inverse, result, safeInts) {
      super(st, name, step, safeInts);
      this.start = start; this.inverse = isFn(inverse) ? inverse : null; this.result = isFn(result) ? result : null;
    }
    // GetAccumulator: { initialized, is_window, id } in the aggregate context; its value here (none: destroyed).
    acc(c) {
      const p = x.sqlite3_aggregate_context(c, 8);
      if (!H()[p]) {
        H()[p] = 1;
        const id = accNext++;
        dv().setUint32(p + 4, id, true);
        if (isFn(this.start)) { try { accs.set(id, this.start.call(undefined)); } catch (e) { this.propagate(c, e); } }
        else accs.set(id, this.start);
      }
      return p;
    }
    destroy(c) { const p = x.sqlite3_aggregate_context(c, 8); if (p) accs.delete(u32(p + 4)); }
    propagate(c, e) { this.destroy(c); super.propagate(c, e); }
    stepBase(c, argc, argv, f) {
      try {
        const id = u32(this.acc(c) + 4);
        if (!accs.has(id)) return;
        let v;
        try { v = f.apply(undefined, argsOf(argc, argv, this.safeInts, [accs.get(id)])); } catch (e) { return this.propagate(c, e); }
        if (v !== undefined) accs.set(id, v);
      } catch (e) { this.propagate(c, e); }
    }
    valueBase(c, final) {
      try {
        const p = this.acc(c), id = u32(p + 4);
        if (!accs.has(id)) return;
        if (!final) H()[p + 1] = 1;
        else if (H()[p + 1]) { accs.delete(id); return; }
        let v = accs.get(id);
        if (this.result) { try { v = this.result.call(undefined, v); } catch (e) { return this.propagate(c, e); } }
        setResult(c, v, this);
        if (final) accs.delete(id);
      } catch (e) { this.propagate(c, e); }
    }
    xStep(c, argc, argv) { this.stepBase(c, argc, argv, this.fn); }
    xInverse(c, argc, argv) { this.stepBase(c, argc, argv, this.inverse); }
    xValue(c) { this.valueBase(c, false); }
    xFinal(c) { this.valueBase(c, true); }
  }

  // ---- virtual tables (util/custom-table.cpp) ----
  class CustomTable {
    constructor(st, name, factory) { this.st = st; this.name = name; this.factory = factory; }
    xConnect(db, argc, argv, pp, pe) {
      const st = this.st;
      try {
        const args = [];
        for (let i = 0; i < argc; i++) args.push(str(u32(argv + 4 * i)));
        let def;
        try { def = this.factory.apply(undefined, args); } catch (e) { jsError(st, e); return ERROR; }
        const [sql, generator, parameterNames, safe, directOnly] = def;
        const vtabError = (m) => { dv().setUint32(pe, mallocStr(m), true); return ERROR; };
        if (withStr(sql, (p) => x.sqlite3_declare_vtab(db, p)) !== OK) return vtabError('failed to declare virtual table "' + args[2] + '"');
        if (directOnly && x.sqlite3__wasm_vtab_config(db, VTAB_DIRECTONLY, 0) !== OK) return vtabError('failed to configure virtual table "' + args[2] + '"');
        const vt = x.sqlite3_malloc(16);
        for (let o = 0; o < 16; o += 4) dv().setUint32(vt + o, 0, true);
        dv().setUint32(vt + 12, g.put(new VTab(this, generator, [...parameterNames], safe < 2 ? !!safe : st.safeInts)), true);
        dv().setUint32(pp, vt, true);
        return OK;
      } catch (e) { jsError(st, e); return ERROR; }
    }
  }
  class VTab {
    constructor(table, generator, parameterNames, safeInts) { this.table = table; this.generator = generator; this.parameterNames = parameterNames; this.safeInts = safeInts; }
    xOpen(pp) {
      const c = x.sqlite3_malloc(8);
      dv().setUint32(c, 0, true);
      dv().setUint32(c + 4, g.put(new Cursor(this)), true);
      dv().setUint32(pp, c, true);
      return OK;
    }
    xBestIndex(vt, info) {
      try {
        const d = dv(), n = d.getInt32(info, true), constraints = d.getUint32(info + 4, true), usage = d.getUint32(info + 16, true);
        const count = this.parameterNames.length, forwarded = [];
        for (let i = 0; i < n; i++) {
          const c = constraints + 12 * i, column = d.getInt32(c, true), op = d.getUint8(c + 4), usable = d.getUint8(c + 5);
          if (op === INDEX_CONSTRAINT_LIMIT || op === INDEX_CONSTRAINT_OFFSET) continue;
          if (column >= 0 && column < count) {
            if (op !== INDEX_CONSTRAINT_EQ) {
              x.sqlite3_free(d.getUint32(vt + 8, true));
              dv().setUint32(vt + 8, mallocStr('virtual table parameter "' + this.parameterNames[column] + "\" can only be constrained by the '=' operator"), true);
              return ERROR;
            }
            if (!usable) return CONSTRAINT;
            forwarded.push([column, i]);
          }
        }
        forwarded.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
        let idxNum = d.getInt32(info + 20, true), argc = 0;
        for (const [column, i] of forwarded) {
          const bit = 1 << column;
          if (!(idxNum & bit)) { idxNum |= bit; d.setInt32(usage + 8 * i, ++argc, true); d.setUint8(usage + 8 * i + 4, 1); }
        }
        d.setInt32(info + 20, idxNum, true);
        const cost = Math.trunc(1000000000 / (argc + 1));
        d.setFloat64(info + 40, cost, true);
        d.setBigInt64(info + 48, BigInt(cost), true);
        return OK;
      } catch (e) { jsError(this.table.st, e); return ERROR; }
    }
  }
  class Cursor {
    constructor(vtab) { this.vtab = vtab; this.iterator = null; this.next = null; this.row = null; this.done = false; this.rowid = 0; }
    xFilter(idxNum, argc, argv) {
      const v = this.vtab, st = v.table.st;
      try {
        const count = v.parameterNames.length, args = new Array(count);
        let k = 0;
        for (let i = 0; i < count; i++) {
          if (idxNum & (1 << i)) {
            args[i] = valueOf(u32(argv + 4 * k++), v.safeInts);
            // A NULL argument: no rows, the generator is not run.
            if (args[i] === null) { this.done = true; return OK; }
          } else args[i] = undefined;
        }
        let iterator;
        try { iterator = v.generator.apply(undefined, args); } catch (e) { jsError(st, e); return ERROR; }
        this.iterator = iterator;
        this.next = iterator.next;
        this.rowid = 0;
        return this.xNext();
      } catch (e) { jsError(st, e); return ERROR; }
    }
    xNext() {
      const st = this.vtab.table.st;
      try {
        const record = this.next.call(this.iterator), done = !!record.done;
        if (!done) this.row = record.value;
        this.done = done;
        this.rowid += 1;
        return OK;
      } catch (e) { jsError(st, e); return ERROR; }
    }
    xColumn(c, column) {
      const t = this.vtab.table, conv = {
        status: OK,
        conversionError: (c, big) => { jsError(t.st, big ? new RangeError('Virtual table module "' + t.name + '" yielded a bigint that was too big') : new TypeError('Virtual table module "' + t.name + '" yielded an invalid value')); conv.status = ERROR; },
      };
      try { setResult(c, this.row[column], conv); } catch (e) { jsError(t.st, e); return ERROR; }
      return conv.status;
    }
  }

  // ---- backups (objects/backup.cpp) ----
  const backupRegistry = new FinalizationRegistry((b) => { if (b.alive) { b.st.backups.delete(b); closeBackup(b); } });
  const closeBackup = (b) => {
    if (!b.alive) return;
    b.alive = false;
    const file = withStr("main", (m) => str(x.sqlite3_db_filename(b.dest, m)));
    x.sqlite3_backup_finish(b.handle);
    x.sqlite3_close_v2(b.dest);
    if (b.unlink && file) { try { fs().unlinkSync(file); } catch {} }
  };
  class Backup {
    constructor() {
      const pi = backupArgs;
      backupArgs = null;
      if (!pi) throw new TypeError("Disabled constructor");
      const st = pi.st;
      if (!st.open) throw notOpen();
      if (st.busy) throw busy();
      const pp = x.sqlite3_malloc(4);
      let dest;
      try {
        const rc = withStr(pi.destFile, (f) => withStr("unix-dotfile", (v) => x.sqlite3_open_v2(f, pp, OPEN_READWRITE | OPEN_CREATE, v)));
        dest = u32(pp);
        if (rc !== OK) { const e = dest ? errorOf(dest) : sqliteError(str(x.sqlite3_errstr(rc)), rc); x.sqlite3_close_v2(dest); throw e; }
      } finally { x.sqlite3_free(pp); }
      x.sqlite3_extended_result_codes(dest, 1);
      x.sqlite3_limit(dest, LIMIT_LENGTH, MAX_BUFFER_SIZE);
      const handle = withStr("main", (m) => withStr(pi.attachedName, (a) => x.sqlite3_backup_init(dest, m, st.handle, a)));
      if (!handle) { const e = errorOf(dest); x.sqlite3_close_v2(dest); throw e; }
      const b = { st, dest, handle, alive: true, unlink: pi.unlink };
      backups.set(this, b);
      st.backups.add(b);
      backupRegistry.register(this, b);
      frozen(this, "database", pi.database);
    }
    transfer(...a) {
      const b = of(backups, this), pages = int32(a, 0);
      if (!b.st.open) throw notOpen();
      const status = x.sqlite3_backup_step(b.handle, pages) & 0xff;
      if (status === OK || status === DONE || status === BUSY) {
        const progress = { totalPages: x.sqlite3_backup_pagecount(b.handle), remainingPages: x.sqlite3_backup_remaining(b.handle) };
        if (status === DONE) b.unlink = false;
        return progress;
      }
      throw sqliteError(str(x.sqlite3_errstr(status)), status);
    }
    close() {
      const b = of(backups, this);
      if (b.alive) b.st.backups.delete(b);
      closeBackup(b);
      return this;
    }
  }
  methods(Backup);

  // ---- databases (objects/database.cpp) ----
  const closeDb = (st) => {
    if (!st.open) return;
    st.open = false;
    for (const r of st.stmts) if (r.alive) { r.alive = false; release(r); }
    for (const b of st.backups) closeBackup(b);
    st.stmts.clear();
    st.live.clear();
    st.backups.clear();
    x.sqlite3_close_v2(st.handle);
  };
  const dbRegistry = new FinalizationRegistry(closeDb);
  const dbConfig = (db, op, v) => x.sqlite3__wasm_db_config_ip(db, op, v, 0);
  const execInternal = (db, sql) => withStr(sql, (p) => x.sqlite3_exec(db, p, 0, 0, 0));
  const openGetter = (() => function () { return of(dbs, this).open; })();
  const inTransactionGetter = (() => function () { const st = of(dbs, this); return st.open && !x.sqlite3_get_autocommit(st.handle); })();
  // better-sqlite3's SQLITE_DEFAULT_CACHE_SIZE=-16000 (the wasm build's: -16384), before a connection's first statement:
  // the pragma reads the schema, which opening a database does not.
  const firstUse = (st) => { if (st.fresh) { st.fresh = false; execInternal(st.handle, "PRAGMA main.cache_size=-16000"); } };
  const requireIdle = (st) => { if (!st.open) throw notOpen(); if (st.busy) throw busy(); if (st.iterators) throw busy(); };
  class Database {
    constructor(...a) {
      const filename = string(a, 0), filenameGiven = string(a, 1), inMemory = bool(a, 2), readonly = bool(a, 3), mustExist = bool(a, 4), timeout = int32(a, 5);
      const logger = any(a, 6), buffer = any(a, 7);
      if (napi) {
        const databaseFd = any(a, 8), journalFd = any(a, 9);
        if (typeof databaseFd === "number") {
          if (!isInt32(databaseFd) || databaseFd < 0 || !isInt32(journalFd) || journalFd < 0) throw new TypeError("Expected file descriptors to be non-negative 32-bit integers");
          throw unsupported("databases opened from a file descriptor");
        }
      }
      load();
      if (!EMPTY) { EMPTY = x.sqlite3_malloc(1); H()[EMPTY] = 0; }
      const flags = readonly ? OPEN_READONLY : mustExist ? OPEN_READWRITE : OPEN_READWRITE | OPEN_CREATE;
      // better-sqlite3's SQLITE_USE_URI=0: "file:..." is a file's name (the wasm build reads URIs).
      const name = !useUri && filename.startsWith("file:") ? "./" + filename : filename;
      const pp = x.sqlite3_malloc(4);
      let db;
      try {
        const rc = withStr(name, (f) => (inMemory ? x.sqlite3_open_v2(f, pp, flags, 0) : withStr("unix-dotfile", (v) => x.sqlite3_open_v2(f, pp, flags, v))));
        db = u32(pp);
        if (rc !== OK) { const e = db ? errorOf(db) : sqliteError(str(x.sqlite3_errstr(rc)), rc); x.sqlite3_close_v2(db); throw e; }
      } finally { x.sqlite3_free(pp); }
      x.sqlite3_extended_result_codes(db, 1);
      x.sqlite3_busy_timeout(db, timeout);
      x.sqlite3_limit(db, LIMIT_LENGTH, Math.min(MAX_BUFFER_SIZE, MAX_STRING_SIZE));
      x.sqlite3_limit(db, LIMIT_SQL_LENGTH, MAX_STRING_SIZE);
      dbConfig(db, DBCONFIG_ENABLE_LOAD_EXTENSION, 1);
      dbConfig(db, DBCONFIG_DEFENSIVE, 1);
      // better-sqlite3's compile: SQLITE_DEFAULT_FOREIGN_KEYS=1, the default page size (4096).
      dbConfig(db, DBCONFIG_ENABLE_FKEY, 1);
      execInternal(db, "PRAGMA page_size=4096");
      if (ArrayBuffer.isView(buffer)) {
        const b = bytesOf(buffer), data = x.sqlite3_malloc64(BigInt(b.length));
        if (b.length) {
          if (!data) { x.sqlite3_close_v2(db); throw new Error("Out of memory"); }
          H().set(b, data);
        }
        const rc = withStr("main", (m) => x.sqlite3_deserialize(db, m, data, BigInt(b.length), BigInt(b.length), DESERIALIZE_FREEONCLOSE | DESERIALIZE_RESIZEABLE | (readonly ? DESERIALIZE_READONLY : 0)));
        if (rc !== OK) { const e = sqliteError(rc === ERROR ? "unable to deserialize database" : str(x.sqlite3_errstr(rc)), rc); x.sqlite3_close_v2(db); throw e; }
      }
      const st = { handle: db, fresh: true, open: true, busy: false, safeInts: false, unsafe: false, jsErr: false, jsValue: undefined, logger: isFn(logger) ? logger : null, iterators: 0, stmts: new Set(), live: new Map(), backups: new Set() };
      dbs.set(this, st);
      dbRegistry.register(this, st);
      // open and inTransaction: native data properties first (11.x-12.x), getters after the frozen ones (13.x).
      const getters = (configurable) => Object.defineProperties(this, { [napi ? "open" : "inTransaction"]: { get: napi ? openGetter : inTransactionGetter, enumerable: true, configurable }, [napi ? "inTransaction" : "open"]: { get: napi ? inTransactionGetter : openGetter, enumerable: true, configurable } });
      if (!napi) getters(true);
      frozen(this, "memory", inMemory);
      frozen(this, "readonly", readonly);
      frozen(this, "name", filenameGiven);
      if (napi) getters(false);
    }
    prepare(...a) {
      const st = of(dbs, this), source = string(a, 0), database = object(a, 1), pragmaMode = bool(a, 2), explainMode = napi ? bool(a, 3) : false;
      prepareArgs = { st, source, database, pragmaMode, explainMode };
      try { return new Statement(); } finally { prepareArgs = null; }
    }
    exec(...a) {
      const st = of(dbs, this), source = string(a, 0);
      if (!st.open) throw notOpen();
      if (st.busy) throw busy();
      if (!st.unsafe && st.iterators) throw busy();
      firstUse(st);
      st.busy = true;
      const [p0] = utf8(source), out = x.sqlite3_malloc(8);
      let rc = OK;
      try {
        for (let sql = p0; ;) {
          while (isSkipped(H()[sql])) sql++;
          rc = x.sqlite3_prepare_v2(st.handle, sql, -1, out, out + 4);
          sql = u32(out + 4);
          const handle = u32(out);
          if (!handle) break;
          if (st.logger && log(st, handle, null)) { x.sqlite3_finalize(handle); rc = -1; break; }
          do rc = x.sqlite3_step(handle); while (rc === ROW);
          rc = x.sqlite3_finalize(handle);
          if (rc !== OK) break;
        }
      } finally { x.sqlite3_free(out); x.sqlite3_free(p0); st.busy = false; }
      if (rc !== OK) throw dbError(st);
    }
    backup(...a) {
      const st = of(dbs, this), database = object(a, 0), attachedName = string(a, 1), destFile = string(a, 2), unlink = bool(a, 3);
      backupArgs = { st, database, attachedName, destFile, unlink };
      try { return new Backup(); } finally { backupArgs = null; }
    }
    serialize(...a) {
      const st = of(dbs, this), attached = string(a, 0);
      requireIdle(st);
      const pl = x.sqlite3_malloc(8);
      dv().setBigInt64(pl, -1n, true);
      const data = withStr(attached, (n) => x.sqlite3_serialize(st.handle, n, pl, 0)), length = Number(dv().getBigInt64(pl, true));
      x.sqlite3_free(pl);
      if (!data && length) throw new Error("Out of memory");
      const b = data ? bufferOf(data, length) : Buffer.alloc(0);
      if (data) x.sqlite3_free(data);
      return b;
    }
    function(...a) {
      const st = of(dbs, this), f = fn(a, 0), name = string(a, 1), argc = int32(a, 2), safe = int32(a, 3), deterministic = bool(a, 4), directOnly = bool(a, 5);
      requireIdle(st);
      const mask = UTF8 | (deterministic ? DETERMINISTIC : 0) | (directOnly ? DIRECTONLY : 0);
      const id = g.put(new CustomFunction(st, name, f, safe < 2 ? !!safe : st.safeInts));
      if (withStr(name, (n) => x.sqlite3_create_function_v2(st.handle, n, argc, mask, id, g.xFunc, 0, 0, g.xDestroy)) !== OK) throw dbError(st);
    }
    aggregate(...a) {
      const st = of(dbs, this), start = any(a, 0), step = fn(a, 1), inverse = any(a, 2), result = any(a, 3), name = string(a, 4), argc = int32(a, 5), safe = int32(a, 6), deterministic = bool(a, 7), directOnly = bool(a, 8);
      requireIdle(st);
      const mask = UTF8 | (deterministic ? DETERMINISTIC : 0) | (directOnly ? DIRECTONLY : 0);
      const xInverse = isFn(inverse) ? g.xInverse : 0, xValue = xInverse ? g.xValue : 0;
      const id = g.put(new CustomAggregate(st, name, start, step, inverse, result, safe < 2 ? !!safe : st.safeInts));
      if (withStr(name, (n) => x.sqlite3_create_window_function(st.handle, n, argc, mask, id, g.xStep, g.xFinal, xValue, xInverse, g.xDestroy)) !== OK) throw dbError(st);
    }
    table(...a) {
      const st = of(dbs, this), factory = fn(a, 0), name = string(a, 1), eponymous = bool(a, 2);
      requireIdle(st);
      st.busy = true;
      let rc;
      try { rc = withStr(name, (n) => x.sqlite3_create_module_v2(st.handle, n, eponymous ? g.EPONYMOUS_MODULE : g.MODULE, g.put(new CustomTable(st, name, factory)), g.xDestroy)); } finally { st.busy = false; }
      if (rc !== OK) throw dbError(st);
    }
    loadExtension(...a) {
      const st = of(dbs, this);
      string(a, 0);
      if (a.length > 1) string(a, 1);
      requireIdle(st);
      throw unsupported("loadExtension (a native SQLite extension cannot load in wasm)");
    }
    close() {
      const st = of(dbs, this);
      if (st.open) {
        if (st.busy) throw busy();
        if (st.iterators) throw busy();
        closeDb(st);
      }
    }
    defaultSafeIntegers(...a) { const st = of(dbs, this); st.safeInts = a.length === 0 ? true : bool(a, 0); }
    unsafeMode(...a) {
      const st = of(dbs, this);
      if (napi && !st.open) throw notOpen();
      st.unsafe = a.length === 0 ? true : bool(a, 0);
      if (st.open) dbConfig(st.handle, DBCONFIG_DEFENSIVE, st.unsafe ? 0 : 1);
    }
  }
  methods(Database);

  const addon = { Database, Statement, StatementIterator, Backup };
  if (napi) {
    addon.initialize = function initialize(...a) {
      const f = [0, 1, 2, 3, 4].map((i) => fn(a, i));
      [SqliteError, , , rowFactory, recordFactory] = f;
    };
  } else {
    addon.setErrorConstructor = function setErrorConstructor(...a) { SqliteError = fn(a, 0); };
  }
  return addon;
}
