// internalBinding('sqlite') (node:sqlite: DatabaseSync, StatementSync) on SQLite's official wasm build (sqlite-wasm.js:
// its C API, the process's files through SQLite's unix VFS, "unix-dotfile" locks, no WAL). What node_sqlite.cc does in
// C++ (argument checks, binding parameters, rows, errors) is mirrored after it. Not here: user functions and
// aggregates, sessions, extensions, backup (HostUnsupported).
import { impls } from "./impls.js";
import { sqliteWasm } from "./sqlite-wasm.js";

const SQLITE = { OK: 0, ROW: 100, DONE: 101, INTEGER: 1, FLOAT: 2, TEXT: 3, BLOB: 4, NULL: 5, OPEN_READONLY: 1, OPEN_READWRITE: 2, OPEN_CREATE: 4, OPEN_URI: 0x40, OPEN_MEMORY: 0x80, DBCONFIG_DQS_DML: 1013, DBCONFIG_DQS_DDL: 1014, DBCONFIG_ENABLE_FKEY: 1002 };

Object.assign(impls, {
  sqlite: (ctx) => {
    const errors = () => ctx.requireBuiltin("internal/errors");
    const { Buffer } = ctx.requireBuiltin("buffer");
    const nodeError = (code, message, C = Error) => Object.assign(new C(message), { code });
    const invalidState = (m) => nodeError("ERR_INVALID_STATE", m);
    const argType = (m) => nodeError("ERR_INVALID_ARG_TYPE", m, TypeError);
    let x = null, u8, dv, cstr, alloc, withStr;
    const te = new TextEncoder(), td = new TextDecoder();
    const load = () => { if (!x) ({ x, u8, dv, cstr, alloc, withStr } = sqliteWasm(ctx)); return x; };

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
