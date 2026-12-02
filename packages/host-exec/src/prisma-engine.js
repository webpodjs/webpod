// prisma's schema engine for host processes: the program PRISMA_SCHEMA_ENGINE_BINARY names for prisma's CLI
// (compat.js) when no schema-engine binary is installed, a node script (#!/usr/bin/env node, so a host node child) in
// the workspace's cache, one per engines and CLI version. prisma makes sure the binary is there before generate,
// validate, format, migrate, db, version and init, and would download it from binaries.prisma.sh otherwise (no CORS
// headers: it fails); generate, validate and format never run it, db, migrate and introspection do. The script is the
// binary's command line on the engine's official wasm build (@prisma/schema-engine-wasm, the engines' version) and
// prisma's own SQLite driver adapter (@prisma/adapter-better-sqlite3, the CLI's version), better-sqlite3 (a node-gyp
// addon) replaced by the part of its API the adapter uses, on node:sqlite. Both packages are fetched into the cache on
// first use (substitutes.js FETCH, better-sqlite3 left out). What the CLI sees is the binary's protocol:
//   --version                    schema-engine-cli <hash>
//   --datasource <json> cli <c>  can-connect-to-database, create-database, drop-database on SQLite's file, log lines
//                                (JSON) on stderr, an error's with its code (P1003: no database)
//   [--datamodels <path>]... [--datasource <json>]
//                                JSON-RPC 2.0 on stdin and stdout, a message per line: the binary's methods, its
//                                "print" requests (migrations applied, diff's script) and its errors (code 4466, data:
//                                is_panic, message, error_code)
// Other providers than SQLite get an error saying so.
import { CACHE, FETCH } from "./substitutes.js";

function prismaSchemaEngine(cfg, FETCH) {
  const fs = require("fs"), path = require("path");
  const args = process.argv.slice(2);
  if (args[0] === "--version" || args[0] === "-V") { process.stdout.write("schema-engine-cli " + cfg.hash + "\n"); return; }
  const log = (level, fields, target) => process.stderr.write(JSON.stringify({ timestamp: new Date().toISOString(), level, fields, target: target ?? "schema_engine" }) + "\n");
  const datamodels = [];
  let datasource = null, cli;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--datamodels") datamodels.push(args[++i]);
    else if (args[i] === "--datasource") datasource = JSON.parse(args[++i]);
    else if (args[i] === "--enabled-preview-features" || args[i] === "--extension-types") i++;
    else if (args[i] === "cli") { cli = args[i + 1] ?? ""; break; }
  }
  const schemas = datamodels.map((p) => [p, fs.readFileSync(p, "utf8")]);
  const url = datasource?.url;
  const provider = url ? (/^file:/.test(url) ? "sqlite" : url.slice(0, url.indexOf(":"))) : /datasource\s+\w+\s*\{[^}]*?\bprovider\s*=\s*"([^"]*)"/.exec(schemas.map(([, s]) => s).join("\n"))?.[1];
  const other = provider && provider !== "sqlite" ? "webpod: prisma's schema engine in host mode is for SQLite only (provider " + provider + "): there is no wasm build of the other connectors' drivers here" : null;
  // SQLite's file of a file: URL, relative to the cwd (the config's directory), without the URL's parameters; a new
  // database is a file of no bytes (what opening one creates), its directory made too.
  const sqliteFile = (u) => u.replace(/^file:/, "").replace(/\?.*$/, "");
  const touch = (file) => { fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true }); fs.closeSync(fs.openSync(file, "a")); };

  if (cli !== undefined) {
    log("INFO", { message: "Starting schema engine CLI", git_hash: cfg.hash });
    const fail = (message, code) => { log("ERROR", { is_panic: false, ...(code ? { error_code: code } : {}), message }, "schema_engine::logger"); process.exitCode = 1; };
    if (other) return fail(other);
    if (!url) return fail("webpod: no datasource URL");
    const file = sqliteFile(url);
    if (cli === "can-connect-to-database") {
      if (fs.existsSync(file)) log("INFO", { message: "Connection successful" }, "schema_engine::commands");
      else fail("Database \x60" + path.basename(file) + "\x60 does not exist", "P1003");
    } else if (cli === "create-database") {
      touch(file);
      log("INFO", { message: "Database '" + file + "' was successfully created." }, "schema_engine::commands");
    } else if (cli === "drop-database") {
      fs.rmSync(file, { force: true });
      log("INFO", { message: "The database was successfully dropped." }, "schema_engine::commands");
    } else fail("webpod: unknown schema engine command " + cli);
    return;
  }

  log("INFO", { message: "Starting schema engine RPC server", git_hash: cfg.hash });
  const send = (o) => process.stdout.write(JSON.stringify(o) + "\n");
  const print = (content) => send({ jsonrpc: "2.0", method: "print", params: { content }, id: 0 });
  // <pkg>@<version> in the cache, fetched first if need be (FETCH: exit 2 when the registry has no such version).
  const pkg = (name, version, skip) => {
    const dir = cfg.cache + "/" + name + "@" + version;
    if (fs.existsSync(dir + "/package.json")) return dir;
    if (fs.existsSync(dir + ".none")) throw new Error("webpod: " + name + "@" + version + " is not in the registry");
    const registry = process.env.npm_config_registry || process.env.NPM_CONFIG_REGISTRY || "https://registry.npmjs.org";
    const r = require("child_process").spawnSync(process.execPath, ["-e", FETCH, name, version, cfg.cache, registry, skip ?? ""], { stdio: ["ignore", "ignore", "pipe"], encoding: "utf8" });
    if (r.status !== 0 || !fs.existsSync(dir + "/package.json")) throw new Error("webpod: fetching " + name + "@" + version + " failed: " + ((r.stderr ?? "").trim() || "exit " + r.status));
    return dir;
  };
  const setup = async () => {
    if (other) throw new Error(other);
    const wasmDir = pkg("@prisma/schema-engine-wasm", cfg.version), adapterDir = pkg("@prisma/adapter-better-sqlite3", cfg.prisma, "better-sqlite3");
    // better-sqlite3 for the adapter: its require of it gets ours.
    Database = betterSqlite3();
    const Module = require("module"), load = Module._load;
    Module._load = function (request) { return request === "better-sqlite3" ? Database : load.apply(this, arguments); };
    const { PrismaBetterSqlite3 } = require(adapterDir);
    const utils = Module.createRequire(adapterDir + "/package.json")("@prisma/driver-adapter-utils");
    const bg = await import(require("url").pathToFileURL(wasmDir + "/schema_engine_bg.js").href);
    const { instance } = await WebAssembly.instantiate(fs.readFileSync(wasmDir + "/schema_engine_bg.wasm"), { "./schema_engine_bg.js": bg });
    bg.__wbg_set_wasm(instance.exports);
    instance.exports.__wbindgen_start();
    const file = url && sqliteFile(url);
    const factory = new PrismaBetterSqlite3({ url: file ? "file:" + file : ":memory:" }, datasource?.shadowDatabaseUrl ? { shadowDatabaseUrl: "file:" + sqliteFile(datasource.shadowDatabaseUrl) } : undefined);
    // The binary opens an existing database only, and when a command needs it (P1003, error below), where
    // better-sqlite3 creates the file and the wasm engine connects at its start: without the file, a connection whose
    // every query fails.
    const connect = factory.connect.bind(factory);
    factory.connect = async () => {
      if (!file || fs.existsSync(file)) return connect();
      missing = path.basename(file);
      const fail = async () => { throw new utils.DriverAdapterError({ kind: "DatabaseDoesNotExist", db: missing }); };
      return { provider: "sqlite", adapterName: "@prisma/adapter-better-sqlite3", queryRaw: fail, executeRaw: fail, executeScript: fail, startTransaction: fail, dispose: async () => {} };
    };
    return bg.SchemaEngine.new({ datamodels: schemas.length ? schemas : undefined }, (line) => process.stderr.write(String(line).replace(/\n$/, "") + "\n"), utils.bindMigrationAwareSqlAdapterFactory(factory));
  };
  // The binary's methods on the wasm engine's: getDatabaseVersion is version; createDatabase (none in wasm) is
  // SQLite's file; reset truncates it, as the binary's does (the wasm engine's, D1's, deletes the rows and keeps the
  // tables); applyMigrations and diff print what the binary prints.
  const call = async (engine, method, params) => {
    switch (method) {
      case "reset": {
        const file = url && sqliteFile(url);
        if (!file) return engine.reset(params);
        if (fs.existsSync(file)) fs.truncateSync(file, 0);
        return null;
      }
      case "getDatabaseVersion": return engine.version(params);
      case "createDatabase": {
        const file = sqliteFile(params?.datasource?.url ?? url);
        touch(file);
        return { databaseName: path.basename(file) };
      }
      case "applyMigrations": {
        const r = await engine.applyMigrations(params);
        for (const name of r.appliedMigrationNames ?? []) print("Applying migration \x60" + name + "\x60");
        return r;
      }
      case "diff": {
        const { stdout, ...r } = await engine.diff(params);
        if (stdout) print(stdout.replace(/\n$/, ""));
        return { ...r, stdout: null };
      }
      default:
        if (method === "constructor" || method === "free" || typeof engine[method] !== "function") throw Object.assign(new Error("webpod: the schema engine's wasm build has no method " + method), { rpcCode: -32601 });
        return engine[method](params);
    }
  };
  // The binary's db execute: the script on the database, created when missing, its errors SQLite's (the adapter's are
  // P1014 and the like); no wasm engine to start.
  const dbExecute = (params) => {
    if (other) throw new Error(other);
    const file = sqliteFile(params?.datasourceType?.url ?? url ?? "");
    if (!file) throw new Error("webpod: no datasource URL");
    touch(file);
    const db = new (nodeSqlite().DatabaseSync)(file, { timeout: 5000 });
    try { db.exec(params.script); } catch (e) { throw Object.assign(new Error("SQLite database error\n" + e.message + "\n"), { backtrace: null }); } finally { db.close(); }
    return null;
  };
  let missing = null;
  const error = (e) => {
    if (e?.rpcCode) return { code: e.rpcCode, message: e.message };
    if (missing && /Database does not exist/.test(String(e?.message))) {
      const db = missing;
      return { code: 4466, message: "An error happened. Check the data field for details.", data: { is_panic: false, message: "Database \x60" + db + "\x60 does not exist", meta: { database_name: db }, error_code: "P1003" } };
    }
    const panic = e instanceof WebAssembly.RuntimeError;
    const data = { is_panic: panic, message: String(e?.message ?? e) };
    if (panic) data.backtrace = String(e.stack ?? "");
    else if (e?.backtrace === null) data.backtrace = null;
    else {
      if (e?.meta !== undefined) data.meta = e.meta;
      if (typeof e?.code === "string") data.error_code = e.code;
    }
    return { code: 4466, message: "An error happened. Check the data field for details.", data };
  };
  let Database, engine;
  const handle = async (line) => {
    let req;
    try { req = JSON.parse(line); } catch { return; }
    if (typeof req?.method !== "string") return; // the CLI's answer to a print
    try {
      const result = req.method === "dbExecute" ? dbExecute(req.params) : await call(await (engine ??= setup()), req.method, req.params);
      send({ jsonrpc: "2.0", result: result === undefined ? null : result, id: req.id });
    } catch (e) {
      send({ jsonrpc: "2.0", error: error(e), id: req.id });
    }
  };
  let queue = Promise.resolve();
  require("readline").createInterface({ input: process.stdin, crlfDelay: Infinity })
    .on("line", (line) => { queue = queue.then(() => handle(line)); })
    .on("close", () => { queue = queue.then(() => Database?.closeAll()); });
  // The CLI kills the engine once it has its answers (and closes its stdin).
  process.on("SIGTERM", () => { Database?.closeAll(); process.exit(143); });

  // better-sqlite3's API as prisma's adapter uses it (new Database(file), defaultSafeIntegers, prepare, Statement's
  // bind, reader, run, columns, raw().all(), exec, close), on node:sqlite; the rest throws. Its errors are SqliteErrors
  // whose code is SQLite's result code's name (the adapter maps them); a locked database is waited for up to 5 s, as
  // better-sqlite3's default timeout. The engine's PRAGMA main.locking_mode=EXCLUSIVE (the binary keeps the database
  // locked while it runs) is left out: host mode's SQLite locks with lock files (node:sqlite, impl-sqlite.js), which
  // stay when a process is killed holding one, and the CLI kills the engine.
  function betterSqlite3() {
    const sqlite = nodeSqlite();
    const PRIMARY = ["OK", "ERROR", "INTERNAL", "PERM", "ABORT", "BUSY", "LOCKED", "NOMEM", "READONLY", "INTERRUPT", "IOERR", "CORRUPT", "NOTFOUND", "FULL", "CANTOPEN", "PROTOCOL", "EMPTY", "SCHEMA", "TOOBIG", "CONSTRAINT", "MISMATCH", "MISUSE", "NOLFS", "AUTH", "FORMAT", "RANGE", "NOTADB", "NOTICE", "WARNING"];
    const EXTENDED = { 257: "ERROR_MISSING_COLLSEQ", 279: "AUTH_USER", 513: "ERROR_RETRY", 516: "ABORT_ROLLBACK", 261: "BUSY_RECOVERY", 517: "BUSY_SNAPSHOT", 773: "BUSY_TIMEOUT", 262: "LOCKED_SHAREDCACHE", 518: "LOCKED_VTAB", 264: "READONLY_RECOVERY", 520: "READONLY_CANTLOCK", 776: "READONLY_ROLLBACK", 1032: "READONLY_DBMOVED", 1288: "READONLY_CANTINIT", 1544: "READONLY_DIRECTORY", 266: "IOERR_READ", 522: "IOERR_SHORT_READ", 778: "IOERR_WRITE", 1034: "IOERR_FSYNC", 1290: "IOERR_DIR_FSYNC", 1546: "IOERR_TRUNCATE", 1802: "IOERR_FSTAT", 2058: "IOERR_UNLOCK", 2314: "IOERR_RDLOCK", 2570: "IOERR_DELETE", 2826: "IOERR_BLOCKED", 3082: "IOERR_NOMEM", 3338: "IOERR_ACCESS", 3594: "IOERR_CHECKRESERVEDLOCK", 3850: "IOERR_LOCK", 4106: "IOERR_CLOSE", 4362: "IOERR_DIR_CLOSE", 4618: "IOERR_SHMOPEN", 4874: "IOERR_SHMSIZE", 5130: "IOERR_SHMLOCK", 5386: "IOERR_SHMMAP", 5642: "IOERR_SEEK", 5898: "IOERR_DELETE_NOENT", 6154: "IOERR_MMAP", 6410: "IOERR_GETTEMPPATH", 6666: "IOERR_CONVPATH", 6922: "IOERR_VNODE", 7178: "IOERR_AUTH", 267: "CORRUPT_VTAB", 523: "CORRUPT_SEQUENCE", 779: "CORRUPT_INDEX", 270: "CANTOPEN_NOTEMPDIR", 526: "CANTOPEN_ISDIR", 782: "CANTOPEN_FULLPATH", 1038: "CANTOPEN_CONVPATH", 1294: "CANTOPEN_DIRTYWAL", 1550: "CANTOPEN_SYMLINK", 275: "CONSTRAINT_CHECK", 531: "CONSTRAINT_COMMITHOOK", 787: "CONSTRAINT_FOREIGNKEY", 1043: "CONSTRAINT_FUNCTION", 1299: "CONSTRAINT_NOTNULL", 1555: "CONSTRAINT_PRIMARYKEY", 1811: "CONSTRAINT_TRIGGER", 2067: "CONSTRAINT_UNIQUE", 2323: "CONSTRAINT_VTAB", 2579: "CONSTRAINT_ROWID", 2835: "CONSTRAINT_PINNED", 3091: "CONSTRAINT_DATATYPE", 283: "NOTICE_RECOVER_WAL", 539: "NOTICE_RECOVER_ROLLBACK", 284: "WARNING_AUTOINDEX" };
    const codeName = (n) => (EXTENDED[n] ? "SQLITE_" + EXTENDED[n] : n >= 0 && n < PRIMARY.length ? "SQLITE_" + PRIMARY[n] : "UNKNOWN_SQLITE_ERROR_" + n);
    const sqliteError = (e) => (e?.code === "ERR_SQLITE_ERROR" ? Object.assign(new Error(e.message), { name: "SqliteError", code: codeName(e.errcode) }) : e);
    const guard = (f) => { try { return f(); } catch (e) { throw sqliteError(e); } };
    const EXCLUSIVE = /^\s*PRAGMA\s+(?:main\.)?locking_mode\s*=\s*EXCLUSIVE\s*;?\s*$/i;
    const unsupported = (what) => function () { throw new TypeError("webpod: better-sqlite3's " + what + " is not supported here (prisma's schema engine on node:sqlite)"); };
    const blobs = (row) => { for (let i = 0; i < row.length; i++) if (row[i] instanceof Uint8Array) row[i] = Buffer.from(row[i].buffer, row[i].byteOffset, row[i].byteLength); return row; };
    class Statement {
      #stmt; #args = []; #raw = false; #safe;
      constructor(database, stmt, safe) {
        this.#stmt = stmt;
        this.#safe = safe;
        stmt.setReadBigInts(safe);
        this.database = database;
        this.source = stmt.sourceSQL;
        this.reader = stmt.columns().length > 0;
      }
      bind(...params) { this.#args = params.flat(); return this; }
      raw(toggle = true) { this.#raw = toggle; return this; }
      columns() { return this.#stmt.columns().map(({ name, column, table, database, type }) => ({ name, column, table, database, type })); }
      // changes a number, lastInsertRowid a BigInt with safe integers (node:sqlite: both BigInts with readBigInts).
      run(...params) {
        const r = guard(() => this.#stmt.run(...(params.length ? params.flat() : this.#args)));
        return { changes: Number(r.changes), lastInsertRowid: this.#safe ? BigInt(r.lastInsertRowid) : Number(r.lastInsertRowid) };
      }
      all(...params) {
        return guard(() => {
          this.#stmt.setReturnArrays(this.#raw);
          const rows = this.#stmt.all(...(params.length ? params.flat() : this.#args));
          return this.#raw ? rows.map(blobs) : rows;
        });
      }
    }
    for (const m of ["get", "iterate", "pluck", "expand", "safeIntegers"]) Statement.prototype[m] = unsupported("Statement." + m);
    class Script {
      #sql; #safe;
      constructor(database, sql, safe) { this.database = database; this.source = sql; this.reader = false; this.#sql = sql; this.#safe = safe; }
      bind(...params) { if (params.flat().length) throw new RangeError("The supplied SQL string contains more than one statement, or none"); return this; }
      raw() { return this; }
      columns() { return []; }
      run(...params) { this.bind(...params); this.database.exec(this.#sql); return { changes: 0, lastInsertRowid: this.#safe ? 0n : 0 }; }
      all(...params) { this.run(...params); return []; }
    }
    class Database {
      #db; #safe = false;
      constructor(filename, options) {
        const given = Object.keys(options ?? {});
        if (given.length) throw new TypeError("webpod: better-sqlite3's option " + given[0] + " is not supported here (prisma's schema engine on node:sqlite)");
        this.#db = guard(() => new sqlite.DatabaseSync(filename, { timeout: 5000 }));
        this.name = filename;
        this.open = true;
        Database.all.add(this);
      }
      static all = new Set();
      static closeAll() { for (const d of Database.all) d.close(); }
      defaultSafeIntegers(toggle = true) { this.#safe = toggle; return this; }
      // One statement, as better-sqlite3's (node:sqlite prepares the first and ignores the rest): after it only blanks,
      // semicolons and comments. A script of several or of none, without parameters (better-sqlite3 throws), runs as
      // sqlite3_exec runs one: the wasm engine replays migrations into the shadow database with the adapter's queryRaw
      // (the binary's raw_cmd; an empty migration is a comment).
      prepare(sql) {
        if (EXCLUSIVE.test(sql)) sql = "PRAGMA main.locking_mode";
        const stmt = guard(() => this.#db.prepare(sql));
        let head;
        try { head = stmt.sourceSQL; } catch {}
        if (typeof head !== "string") return new Script(this, sql, this.#safe);
        const tail = Buffer.from(sql).subarray(Buffer.byteLength(head)).toString();
        for (let i = 0; i < tail.length; ) {
          const c = tail[i];
          if (c === " " || c === ";" || (c >= "\t" && c <= "\r")) i++;
          else if (c === "/" && tail[i + 1] === "*") { const e = tail.indexOf("*/", i + 2); i = e < 0 ? tail.length : e + 2; }
          else if (c === "-" && tail[i + 1] === "-") { const e = tail.indexOf("\n", i + 2); i = e < 0 ? tail.length : e + 1; }
          else return new Script(this, sql, this.#safe);
        }
        return new Statement(this, stmt, this.#safe);
      }
      exec(sql) { if (!EXCLUSIVE.test(sql)) guard(() => this.#db.exec(sql)); return this; }
      close() { if (this.open) { this.#db.close(); this.open = false; Database.all.delete(this); } return this; }
    }
    for (const m of ["transaction", "pragma", "backup", "serialize", "function", "aggregate", "table", "loadExtension", "unsafeMode"]) Database.prototype[m] = unsupported("Database." + m);
    return Database;
  }
  // node:sqlite without its experimental warning.
  function nodeSqlite() {
    const emit = process.emitWarning;
    process.emitWarning = function (w) { if (!/SQLite/.test(String(w?.message ?? w))) return emit.apply(this, arguments); };
    try { return require("node:sqlite"); } finally { process.emitWarning = emit; }
  }
}

/** The engine's script: engines, @prisma/engines-version's { version, hash }; prisma, the CLI's version. */
export const prismaEngineScript = (engines, prisma) => "#!/usr/bin/env node\n\"use strict\";\n(" + prismaSchemaEngine.toString() + ")(" + JSON.stringify({ ...engines, prisma, cache: CACHE }) + ", " + JSON.stringify(FETCH) + ");\n";
