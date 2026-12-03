// The duckdb command (@webpodjs/tool-duckdb): DuckDB's CLI (tools/shell of DuckDB v1.4.3: its options, dot commands,
// output modes and the box renderer of its default mode, duckbox) on duckdb-wasm's node build, its blocking API: the
// database (a file, :memory:) and the files SQL reads and writes are the real file system's, through node:fs.
// A statement is run by DuckDB as the CLI runs it, its result as the CLI prints it: a query's values are DuckDB's own
// text of them (CAST AS VARCHAR, as the CLI's renderers ask for), its column types DuckDB's (DESCRIBE).
import { execFileSync, execSync } from "node:child_process";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmdirSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import { userInfo } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const lib = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const VERSION = "v1.4.3", CODENAME = "Andium", SOURCE_ID = "d1dc88f950";
const enc = new TextEncoder(), dec = new TextDecoder();
const utf8 = (s) => enc.encode(s);
const blen = (s) => utf8(s).length;

// ---------------------------------------------------------------------------------------------------------------
// Output: stdout buffered (as the CLI's, a FILE), stderr written at once; .output's files.
class Out {
  constructor(fd) { this.fd = fd; this.parts = []; this.size = 0; this.tty = fd <= 2 && isatty(fd); }
  write(s) {
    if (!s || !s.length) return;
    this.parts.push(s); this.size += s.length;
    if (this.size > 65536 || this.tty) this.flush();
  }
  flush() {
    if (!this.parts.length) return;
    const b = this.parts.every((x) => typeof x === "string") ? utf8(this.parts.join("")) : Buffer.concat(this.parts.map((x) => typeof x === "string" ? utf8(x) : x));
    this.parts = []; this.size = 0;
    for (let o = 0; o < b.length;) {
      try { o += writeSync(this.fd, b, o, b.length - o); }
      catch (e) { if (e.code === "EAGAIN") continue; if (e.code === "EPIPE") process.exit(0); throw e; }
    }
  }
  close() { this.flush(); if (this.fd > 2) closeSync(this.fd); }
}
function isatty(fd) { try { return require("node:tty").isatty(fd); } catch { return false; } }
const stdout = new Out(1);
const errOut = { write(s) { if (stdout.tty) stdout.flush(); const b = utf8(s); for (let o = 0; o < b.length;) o += writeSync(2, b, o, b.length - o); } };
const eprint = (s) => errOut.write(s);

// ---------------------------------------------------------------------------------------------------------------
// Widths: utf8proc's, as DuckDB's box renderer and linenoise measure them (grapheme clusters, wide ones 2 columns).
const segmenter = typeof Intl !== "undefined" && Intl.Segmenter ? new Intl.Segmenter() : null;
function graphemes(s) {
  if (/^[\x20-\x7e]*$/.test(s)) return s.split("");
  return segmenter ? Array.from(segmenter.segment(s), (x) => x.segment) : Array.from(s);
}
function cpWidth(cp) {
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (cp >= 0x300 && cp <= 0x36f) return 0;
  if ((cp >= 0x1100 && cp <= 0x115f) || cp === 0x2329 || cp === 0x232a || (cp >= 0x231a && cp <= 0x231b) || (cp >= 0x23e9 && cp <= 0x23ec) || cp === 0x23f0 || cp === 0x23f3 ||
    (cp >= 0x25fd && cp <= 0x25fe) || (cp >= 0x2614 && cp <= 0x2615) || (cp >= 0x2648 && cp <= 0x2653) || cp === 0x267f || cp === 0x2693 || cp === 0x26a1 ||
    (cp >= 0x26aa && cp <= 0x26ab) || (cp >= 0x26bd && cp <= 0x26be) || (cp >= 0x26c4 && cp <= 0x26c5) || cp === 0x26ce || cp === 0x26d4 || cp === 0x26ea ||
    (cp >= 0x26f2 && cp <= 0x26f3) || cp === 0x26f5 || cp === 0x26fa || cp === 0x26fd || cp === 0x2705 || (cp >= 0x270a && cp <= 0x270b) || cp === 0x2728 ||
    cp === 0x274c || cp === 0x274e || (cp >= 0x2753 && cp <= 0x2755) || cp === 0x2757 || (cp >= 0x2795 && cp <= 0x2797) || cp === 0x27b0 || cp === 0x27bf ||
    (cp >= 0x2b1b && cp <= 0x2b1c) || cp === 0x2b50 || cp === 0x2b55 || (cp >= 0x2e80 && cp <= 0x303e) || (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0xa000 && cp <= 0xa4cf) || (cp >= 0xa960 && cp <= 0xa97f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe10 && cp <= 0xfe19) || (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x16fe0 && cp <= 0x18cff) || (cp >= 0x1b000 && cp <= 0x1b2ff) ||
    (cp >= 0x1f004 && cp <= 0x1f004) || cp === 0x1f0cf || cp === 0x1f18e || (cp >= 0x1f191 && cp <= 0x1f19a) || (cp >= 0x1f200 && cp <= 0x1f251) ||
    (cp >= 0x1f300 && cp <= 0x1f320) || (cp >= 0x1f32d && cp <= 0x1f335) || (cp >= 0x1f337 && cp <= 0x1f37c) || (cp >= 0x1f37e && cp <= 0x1f393) ||
    (cp >= 0x1f3a0 && cp <= 0x1f3ca) || (cp >= 0x1f3cf && cp <= 0x1f3d3) || (cp >= 0x1f3e0 && cp <= 0x1f3f0) || cp === 0x1f3f4 || (cp >= 0x1f3f8 && cp <= 0x1f43e) ||
    cp === 0x1f440 || (cp >= 0x1f442 && cp <= 0x1f4fc) || (cp >= 0x1f4ff && cp <= 0x1f53d) || (cp >= 0x1f54b && cp <= 0x1f54e) || (cp >= 0x1f550 && cp <= 0x1f567) ||
    cp === 0x1f57a || (cp >= 0x1f595 && cp <= 0x1f596) || cp === 0x1f5a4 || (cp >= 0x1f5fb && cp <= 0x1f64f) || (cp >= 0x1f680 && cp <= 0x1f6c5) || cp === 0x1f6cc ||
    (cp >= 0x1f6d0 && cp <= 0x1f6d2) || (cp >= 0x1f6d5 && cp <= 0x1f6d7) || (cp >= 0x1f6dc && cp <= 0x1f6df) || (cp >= 0x1f6eb && cp <= 0x1f6ec) ||
    (cp >= 0x1f6f4 && cp <= 0x1f6fc) || (cp >= 0x1f7e0 && cp <= 0x1f7eb) || cp === 0x1f7f0 || (cp >= 0x1f90c && cp <= 0x1f93a) || (cp >= 0x1f93c && cp <= 0x1f945) ||
    (cp >= 0x1f947 && cp <= 0x1f9ff) || (cp >= 0x1fa70 && cp <= 0x1faff) || (cp >= 0x20000 && cp <= 0x2fffd) || (cp >= 0x30000 && cp <= 0x3fffd)) return 2;
  if (/\p{Mn}|\p{Me}|\p{Cf}/u.test(String.fromCodePoint(cp))) return 0;
  return 1;
}
const gWidth = (g) => cpWidth(g.codePointAt(0));
function renderWidth(s) {
  if (/^[\x20-\x7e]*$/.test(s)) return s.length;
  let w = 0;
  for (const g of graphemes(s)) w += gWidth(g);
  return w;
}

// ---------------------------------------------------------------------------------------------------------------
// DuckDB's types, by their names (DESCRIBE's column_type, LogicalType::ToString): what the CLI and its sqlite3 API
// wrapper derive from a LogicalType.
const INT_NAMES = { TINYINT: "int8", SMALLINT: "int16", INTEGER: "int32", BIGINT: "int64", HUGEINT: "int128", UTINYINT: "uint8", USMALLINT: "uint16", UINTEGER: "uint32", UBIGINT: "uint64", UHUGEINT: "uint128" };
function typeId(t) {
  if (t === '"NULL"') return "INTEGER";
  if (/\[\]$/.test(t)) return "LIST";
  if (/\[\d+\]$/.test(t)) return "ARRAY";
  const m = /^([A-Za-z_][A-Za-z0-9_ ]*?)\s*(\(|$)/.exec(t);
  return m ? m[1].toUpperCase() : t.toUpperCase();
}
function renderType(t) {
  if (t === '"NULL"') return "int32";
  if (/\[\]$/.test(t)) return renderType(t.slice(0, -2)) + "[]";
  return INT_NAMES[t] ?? t.toLowerCase();
}
const NUMERIC = new Set([...Object.keys(INT_NAMES), "DECIMAL", "FLOAT", "DOUBLE"]);
const isNumeric = (t) => NUMERIC.has(typeId(t));
const SQLITE_INTEGER = 1, SQLITE_FLOAT = 2, SQLITE_TEXT = 3, SQLITE_BLOB = 4, SQLITE_NULL = 5;
function sqliteType(t) {
  const id = typeId(t);
  if (id === "JSON") return 0;
  if (["BOOLEAN", "TINYINT", "SMALLINT", "INTEGER", "BIGINT", "USMALLINT", "UINTEGER", "UBIGINT", "UHUGEINT", "HUGEINT", "BIGNUM", "VARINT"].includes(id)) return SQLITE_INTEGER;
  if (["FLOAT", "DOUBLE", "DECIMAL"].includes(id)) return SQLITE_FLOAT;
  if (id === "BLOB") return SQLITE_BLOB;
  return SQLITE_TEXT;
}
function declType(t) {
  const id = typeId(t);
  if (["BOOLEAN", "TINYINT", "SMALLINT", "INTEGER", "BIGINT", "FLOAT", "DOUBLE", "DECIMAL", "DATE", "TIME", "VARCHAR", "LIST", "MAP", "STRUCT", "BLOB"].includes(id)) return id;
  if (["TIMESTAMP", "TIMESTAMP_NS", "TIMESTAMP_MS", "TIMESTAMP_S"].includes(id)) return "TIMESTAMP";
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// The engine: duckdb-wasm's node build, blocking API (lib/node_modules/@duckdb/duckdb-wasm), its eh module.
let duckdb = null, engine = null;

// The wasm's HTTP (an extension's file, httpfs's requests) is a synchronous XMLHttpRequest: an extension the package has
// (lib/extensions: what the native CLI has linked in, json, parquet, icu) or has downloaded before (~/.duckdb/extensions,
// as duckdb-wasm's node build keeps them) is read; a request is made by a node child process (fetch). (Without an
// XMLHttpRequest, duckdb-wasm downloads in a worker that, on webpod's host, waits forever for a failed fetch.)
function httpSync(method, url, headers, body) {
  const script = "let d='';process.stdin.on('data',c=>d+=c).on('end',async()=>{const q=JSON.parse(d);try{const r=await fetch(q.url,{method:q.method,headers:q.headers,body:q.body?Buffer.from(q.body,'base64'):undefined,redirect:'follow'});const b=Buffer.from(await r.arrayBuffer());process.stdout.write(JSON.stringify({status:r.status,headers:Object.fromEntries(r.headers),body:b.toString('base64')}))}catch(e){process.stdout.write(JSON.stringify({status:599,headers:{},body:'',error:String(e)}))}})";
  try {
    const out = execFileSync(process.execPath, ["-e", script], { input: JSON.stringify({ method, url, headers, body: body ? Buffer.from(body).toString("base64") : null }), maxBuffer: 1 << 30, timeout: 300000, stdio: ["pipe", "pipe", "ignore"] });
    const r = JSON.parse(out.toString());
    return { status: r.status, headers: r.headers, body: Buffer.from(r.body, "base64") };
  } catch { return { status: 599, headers: {}, body: Buffer.alloc(0) }; }
}
class SyncXHR {
  open(method, url) { this.method = method; this.url = url; this.headers = {}; this.status = 0; this.response = null; this.responseHeaders = {}; }
  setRequestHeader(k, v) {
    if (k === "X-Host-Override") return;
    this.headers[k === "X-user-agent" ? "User-Agent" : k] = k === "Authorization" ? v : decodeURI(v);
  }
  send(body) {
    const ab = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    const ext = /^https?:\/\/([^/]+)\/(v[0-9][^/]*)\/([^/]+)\/([a-z0-9_]+\.duckdb_extension\.wasm)$/.exec(this.url);
    if (ext && this.method === "GET") {
      const cached = join(extensionHome(), ".duckdb", "extensions", ext[1], ext[2], ext[3], ext[4]);
      for (const f of [join(lib, "extensions", ext[2], ext[3], ext[4]), cached]) {
        if (existsSync(f)) { this.status = 200; this.response = ab(readFileSync(f)); return; }
      }
      const r = httpSync("GET", this.url, this.headers, null);
      this.status = r.status; this.response = ab(r.body);
      if (r.status === 200) { try { require("node:fs").mkdirSync(dirname(cached), { recursive: true }); require("node:fs").writeFileSync(cached, r.body); } catch {} }
      return;
    }
    // (the bytes as they are on the server: sizes and ranges are of those)
    const r = httpSync(this.method, this.url, { "Accept-Encoding": "identity", ...this.headers }, body ?? null);
    this.status = r.status; this.response = ab(r.body);
    this.responseHeaders = Object.fromEntries(Object.entries(r.headers).map(([k, v]) => [k.toLowerCase(), v]));
  }
  getResponseHeader(n) { return this.responseHeaders[n.toLowerCase()] ?? null; }
  getAllResponseHeaders() { return Object.entries(this.responseHeaders).map(([k, v]) => k + ": " + v + "\r\n").join(""); }
}
function userHome() {
  try { return userInfo().homedir || process.env.HOME || null; } catch { return process.env.HOME || null; }
}
// (the repository of extensions: the setting's, else DuckDB's)
function extensionRepository() {
  const t = S.db?.tryQuery("SELECT current_setting('custom_extension_repository')");
  return (t ? column(t, 0)[0] : "") || REPOSITORIES.core;
}
// (DuckDB's home directory for its extensions: $HOME's, as its FileSystem::GetHomeDirectory)
const extensionHome = () => process.env.HOME || userHome() || "/";
// An extension had where duckdb-wasm's LOAD finds it: in the package (lib/extensions), in the cache, or downloaded into
// the cache (INSTALL, which duckdb-wasm does not do; httpfs's autoload): null, or DuckDB's error when it cannot be had,
// as a native INSTALL's (extension_install.cpp: the existing extensions are extension_helper.cpp's).
const EXTENSIONS = ["core_functions", "icu", "excel", "parquet", "tpch", "tpcds", "httpfs", "json", "jemalloc", "autocomplete", "motherduck", "mysql_scanner", "sqlite_scanner", "postgres_scanner", "inet", "spatial", "aws", "azure", "encodings", "iceberg", "vss", "delta", "fts", "ui", "ducklake"];
const PLATFORM = "wasm_eh", REPOSITORIES = { core: "https://extensions.duckdb.org", core_nightly: "https://nightly-extensions.duckdb.org", community: "https://community-extensions.duckdb.org" };
function fetchExtension(name, repository, force) {
  const url = repository.replace(/\/+$/, "") + "/" + VERSION + "/" + PLATFORM + "/" + name + ".duckdb_extension.wasm";
  const host = /^https?:\/\/([^/]+)\//.exec(url)?.[1];
  if (!host) return 'IO Error: Failed to download extension "' + name + '" at URL "' + url + '"';
  const file = name + ".duckdb_extension.wasm", cached = join(extensionHome(), ".duckdb", "extensions", host, VERSION, PLATFORM, file);
  if (existsSync(join(lib, "extensions", VERSION, PLATFORM, file)) || (existsSync(cached) && !force)) return null;
  const r = httpSync("GET", url, {}, null);
  if (r.status === 200) {
    try { mkdirSync(dirname(cached), { recursive: true }); writeFileSync(cached, r.body); } catch {}
    return null;
  }
  const hint = (EXTENSIONS.includes(name.toLowerCase()) ? 'Extension "' + name + '" is an existing extension.\n' : "") + "\nFor more info, visit https://duckdb.org/docs/stable/extensions/troubleshooting?version=" + VERSION + "&platform=" + PLATFORM + "&extension=" + name;
  return r.status === 599 ? 'IO Error: Failed to download extension "' + name + '" at URL "' + url + '"\n' + hint + " (ERROR Could not establish connection)"
    : 'HTTP Error: Failed to download extension "' + name + '" at URL "' + url + '" (HTTP ' + r.status + ")\n" + hint;
}
async function startEngine() {
  globalThis.XMLHttpRequest = SyncXHR;
  duckdb = require("@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs");
  const dist = dirname(require.resolve("@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs"));
  const wasm = join(dist, "duckdb-eh.wasm");
  const e = await duckdb.createDuckDB({ eh: { mainModule: wasm, mainWorker: "" } }, new duckdb.VoidLogger(), nodeRuntime());
  // (the module compiled once per page in webpod's host mode: its cache, keyed by path, size and mtime)
  e.instantiateWasm = function (imports, done) {
    globalThis.DUCKDB_RUNTIME = {};
    for (const n of Object.getOwnPropertyNames(this._runtime)) if (n !== "constructor") globalThis.DUCKDB_RUNTIME[n] = Object.getOwnPropertyDescriptor(this._runtime, n).value;
    const compile = () => new WebAssembly.Module(readFileSync(wasm));
    const host = globalThis[Symbol.for("webpod.host")];
    let mod;
    if (host?.wasmModule) { const st = statSync(wasm); mod = host.wasmModule(wasm + ":" + st.size + ":" + st.mtimeMs, compile); }
    else mod = compile();
    WebAssembly.instantiate(mod, imports).then((instance) => done(instance, mod));
    return [];
  };
  await e.instantiate();
  engine = e;
}

// duckdb-wasm's file system for node (NODE_RUNTIME, what the wasm's WebFileSystem calls), as DuckDB needs it: a file
// is opened when asked for only if it exists (NULL_IF_NOT_EXISTS: so a WAL is replayed), read-only when not opened for
// writing, created as files are (0666 and the umask); one opened to append (a WAL) is written at its end, as with
// O_APPEND; a move moves the file; a WAL that DuckDB removes when it asks whether it exists (its TryRemoveFile: the
// wasm's RemoveFile does nothing) is removed, unless it is open.
//   A database file open for writing and its WAL are files of direct I/O (Database.direct): duckdb-wasm's page buffer
// writes a page of a file at the file's end, not at its offset (DuckDB's checkpoints would corrupt the database), and a
// file opened to append at the handle's position, from the file's start (a WAL appended to after its replay lost what
// it had). Writing such a database's header is its checkpoint (FS.headers: Database.walsGone).
const FS = { dbs: new Set(), writable: new Set(), appending: new Set(), headers: new Set() };
function nodeRuntime() {
  const fs = require("node:fs");
  const Z = duckdb.NODE_RUNTIME, R = { ...Z };
  const str = (m, p, n) => dec.decode(m.HEAPU8.subarray(p, p + n));
  // (DuckDB's message for the error: as its local file system's)
  const fail = (m, path, e) => m.ccall("duckdb_web_fail_with", null, ["string"], [ioMessage(path, e)]);
  const FLAG_WRITE = 2, FLAG_CREATE = 8, FLAG_CREATE_NEW = 16, FLAG_APPEND = 32, FLAG_NULL_IF_NOT_EXISTS = 128;
  const urlOf = (id) => Z._fileInfoCache.get(id)?.dataUrl;
  const forget = (fd) => { FS.writable.delete(fd); FS.appending.delete(fd); };
  const same = (fd, path) => { try { const a = fs.fstatSync(fd), b = fs.statSync(path); return a.ino === b.ino && a.dev === b.dev; } catch { return false; } };
  R.openFile = (m, fileId, flags) => {
    try {
      Z._fileInfoCache.delete(fileId);
      const info = Z.resolveFileInfo(m, fileId);
      if (info?.dataProtocol !== 1) { if (info) duckdb.failWith(m, "Unsupported data protocol"); return 0; }
      let fd = Z._files?.get(info.dataUrl);
      if (fd == null) {
        if ((flags & FLAG_NULL_IF_NOT_EXISTS) && !fs.existsSync(info.dataUrl)) return 0;
        // A file's reads and writes go by its id (WebFileSystem opens it again for each handle, a file of direct I/O
        // and closes it only when it is dropped): its descriptor is the last one opened, or one for writing that reads.
        const old = Z._filesById.get(info.fileId);
        if (old != null && !(flags & FLAG_WRITE) && FS.writable.has(old) && same(old, info.dataUrl)) fd = old;
        else {
          let o = flags & FLAG_WRITE ? fs.constants.O_RDWR : fs.constants.O_RDONLY;
          if ((flags & FLAG_WRITE) && (flags & (FLAG_CREATE | FLAG_CREATE_NEW))) o |= fs.constants.O_CREAT;
          if (flags & FLAG_CREATE_NEW) o |= fs.constants.O_TRUNC;
          try { fd = fs.openSync(info.dataUrl, o, 0o666); } catch (e) { fail(m, info.dataUrl, e); return 0; }
          if (old != null) { try { fs.closeSync(old); } catch {} forget(old); }
          Z._filesById.set(info.fileId, fd);
          if (flags & FLAG_WRITE) FS.writable.add(fd);
          if ((flags & FLAG_WRITE) && (flags & FLAG_APPEND)) FS.appending.add(fd);
        }
      }
      const size = fs.fstatSync(fd).size, ret = m._malloc(16);
      m.HEAPF64[(ret >> 3) + 0] = +size;
      m.HEAPF64[(ret >> 3) + 1] = 0;
      return ret;
    } catch (e) { if (e instanceof WebAssembly.Exception) throw e; fail(m, "", e); return 0; }
  };
  R.writeFile = (m, id, buf, bytes, location) => {
    const fd = Z._filesById.get(id);
    if (fd != null && FS.appending.has(fd)) {
      try { return fs.writeSync(fd, m.HEAPU8, buf, bytes, fs.fstatSync(fd).size); } catch (e) { fail(m, urlOf(id) ?? "", e); return 0; }
    }
    const url = urlOf(id);
    if (FS.dbs.has(url) && (location === 4096 || location === 8192)) FS.headers.add(url);
    return Z.writeFile(m, id, buf, bytes, location);
  };
  R.closeFile = (m, id) => { const fd = Z._filesById.get(id); if (fd != null) forget(fd); return Z.closeFile(m, id); };
  R.moveFile = (m, a, an, b, bn) => {
    try { fs.renameSync(str(m, a, an), str(m, b, bn)); } catch (e) { fail(m, str(m, a, an), e); return false; }
    return Z.moveFile(m, a, an, b, bn);
  };
  const isOpen = (path) => { for (const [id, info] of Z._fileInfoCache) if (info?.dataUrl === path && Z._filesById.has(id)) return true; return false; };
  R.checkFile = (m, p, n) => {
    const path = str(m, p, n);
    const exists = fs.existsSync(path);
    if (exists && path.endsWith(".wal") && !isOpen(path)) { try { fs.rmSync(path); } catch {} }
    return exists;
  };
  return R;
}

class DbError extends Error {}

// Cross-process locks of database files, as DuckDB takes them (fcntl, on the database file: a writer's excludes every
// other process, a reader's only writers, for as long as the database is open), which webpod's processes do not share:
// a lock is a file, <pid>-w or <pid>-r, in the directory <db>.lock next to the database (as SQLite's unix-dotfile VFS
// has <db>.lock), that says when its process started (where /proc says it), its program (DuckDB's message names the
// executable) and, on webpod's host, its owner as host-lock.js names one (its page session). A process makes its own first, then looks at the others': one that conflicts fails the open with
// DuckDB's message (after a few tries, for two that came at once see each other and step back). A process removes its
// own when it closes the database, and at its end; a killed one's stays until the next looks: its process is gone (no
// process has its pid, or one that started later).
const LOCK_NAME = /^(\d+)-([rw])$/;
const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function procStart(pid) {
  try { const s = readFileSync("/proc/" + pid + "/stat", "utf8"); return s.slice(s.lastIndexOf(")") + 2).split(" ")[19] ?? ""; } catch { return ""; }
}
// (webpod's host: the process as host-lock.js names a lock's owner, "<pid>.<tid>.<session>")
const lockOwner = () => { try { return globalThis[Symbol.for("webpod.host")]?.lockOwner?.() ?? ""; } catch { return ""; } };
const sessionOf = (owner) => /^\d+\.\d+\.([0-9a-f]+|-)$/.exec(owner ?? "")?.[1] ?? "-";
// Whether a lock's process runs: one of another page session is gone (webpod's host counts pids again after a reload),
// else as kill(pid, 0) says, and not a later process of its pid (its start time, where /proc says it).
function alive(pid, start, owner) {
  const theirs = sessionOf(owner), mine = sessionOf(lockOwner());
  if (theirs !== "-" && mine !== "-" && theirs !== mine) return false;
  try { process.kill(pid, 0); } catch (e) { if (e.code !== "EPERM") return false; }
  const now = start ? procStart(pid) : "";
  return !now || now === start;
}
const Locks = {
  held: new Map(), // a database's absolute path -> this process's lock file
  me: null,
  // file's lock for writing or reading: its absolute path (its links resolved: one lock for the file) when taken, null
  // when held already or none can be made (no directory to make it in: DuckDB fails to open the file); DuckDB's error
  // when another process has it.
  acquire(file, write) {
    let abs;
    try { abs = realpathSync(file); } catch { try { abs = join(realpathSync(dirname(resolve(file))), basename(file)); } catch { abs = resolve(file); } }
    if (this.held.has(abs)) return null;
    this.me ??= procStart(process.pid) + "\n" + (existsSync(join(lib, "../bin/duckdb")) ? resolve(lib, "../bin/duckdb") : process.argv[1] ?? "") + "\n" + lockOwner();
    const dir = abs + ".lock", me = join(dir, process.pid + (write ? "-w" : "-r"));
    for (let tries = 0, gone = 0; ;) {
      try { mkdirSync(dir); } catch (e) { if (e.code !== "EEXIST") return null; }
      try { writeFileSync(me, this.me); } catch (e) { if (e.code === "ENOENT" && ++gone < 100) continue; return null; } // (removed meanwhile)
      let writer = null, reader = null;
      for (const n of (() => { try { return readdirSync(dir); } catch { return []; } })()) {
        const m = LOCK_NAME.exec(n), f = join(dir, n);
        if (!m || f === me) continue;
        let info = null;
        try { info = readFileSync(f, "utf8").split("\n"); } catch {}
        if (info === null) continue;
        const pid = Number(m[1]);
        if (pid === process.pid || !alive(pid, info[0], info[2])) { try { unlinkSync(f); } catch {} continue; }
        if (m[2] === "w") writer ??= { pid, program: info[1] }; else reader ??= { pid, program: info[1] };
      }
      const other = writer ?? (write ? reader : null);
      if (!other) { this.held.set(abs, me); return abs; }
      this.release(abs, me);
      if (++tries < 4) { nap(5 + Math.random() * 20); continue; }
      throw new DbError('IO Error: Could not set lock on file "' + file + '": Conflicting lock is held in ' + (other.program ? other.program + " (PID " + other.pid + ")" : "PID " + other.pid) +
        (writer === null ? ". However, you would be able to open this database in read-only mode, e.g. by using the -readonly parameter in the CLI" : "") +
        ". See also https://duckdb.org/docs/stable/connect/concurrency");
    }
  },
  release(abs, me = this.held.get(abs)) {
    this.held.delete(abs);
    if (!me) return;
    try { unlinkSync(me); } catch {}
    try { rmdirSync(dirname(me)); } catch {}
  },
};
process.on("exit", () => { for (const abs of [...Locks.held.keys()]) Locks.release(abs); });

const ERRNO = { ENOENT: "No such file or directory", EACCES: "Permission denied", EPERM: "Operation not permitted", EISDIR: "Is a directory", ENOTDIR: "Not a directory", EEXIST: "File exists", EROFS: "Read-only file system", ENOSPC: "No space left on device", EMFILE: "Too many open files", ELOOP: "Too many levels of symbolic links", ENAMETOOLONG: "File name too long" };
const ioMessage = (path, e) => 'Cannot open file "' + path + '": ' + (ERRNO[e?.code] ?? String(e?.message ?? e));
// A database: opened as the CLI opens it (sqlite3_open_v2: a file or in-memory, read-only or not). A file opened for
// writing (and a file ATTACHed for writing) and its WAL are files of direct I/O (nodeRuntime), which DuckDB reads and
// writes as its own: what it commits is in the WAL (and blocks of the database it refers to), its checkpoints write the
// database, as natively.
class Database {
  constructor(file, readonly) {
    this.file = file;
    this.locks = new Map();
    const mem = !file || file === ":memory:";
    const opts = (path, ro) => ({ path, accessMode: ro ? duckdb.DuckDBAccessMode.READ_ONLY : duckdb.DuckDBAccessMode.READ_WRITE, query: { castBigIntToDouble: false, castDecimalToDouble: false, castTimestampToDate: false, castDurationToTime64: false } });
    try {
      if (!mem && (!readonly || existsSync(file))) this.lock(file, !readonly);
      if (mem || readonly) engine.open(opts(mem ? ":memory:" : file, readonly && !mem));
      else {
        if (!existsSync(file)) { engine.open(opts(file, false)); engine.reset(); } // (a new database: its headers, written in order)
        this.direct(file);
        engine.open(opts(file, false));
      }
      this.conn = engine.connect();
    } catch (e) { this.dropDirect(); this.unlock(); throw e instanceof DbError ? e : new DbError(errorText(e)); }
    this.tryQuery("SET temp_directory = ''");
    if (!mem && !readonly) this.walsGone([file]);
  }
  // A database file opened for writing and its WAL as files of direct I/O (nodeRuntime). (The file as DuckDB would
  // read it: its errors.)
  direct(file) {
    let fd;
    try { fd = openSync(file, "r"); } catch (e) { throw new DbError("IO Error: " + ioMessage(file, e)); }
    try { if (fstatSync(fd).isDirectory()) throw new DbError('IO Error: Could not read from file "' + file + '": Is a directory'); } finally { closeSync(fd); }
    for (const f of [file, file + ".wal"]) engine.registerFileHandle(f, null, duckdb.DuckDBDataProtocol.NODE_FS, true);
    FS.dbs.add(file);
  }
  dropDirect(keep) {
    for (const f of [...FS.dbs]) if (!keep?.has(f)) { for (const g of [f, f + ".wal"]) { try { engine.dropFile(g); } catch {} } FS.dbs.delete(f); }
  }
  // The WALs DuckDB has none of (wal_size 0: it checkpointed the database, or found its WAL empty or checkpointed
  // already when it opened it), emptied, as its RemoveFile would remove them (the wasm's does nothing): of the
  // databases just opened (files), and of those whose header was written since (a checkpoint, FS.headers); one no longer
  // attached was checkpointed when it was detached. (Emptied: DuckDB's WAL writer may still have it open; an empty WAL
  // is none to DuckDB. Removed at the end, or once its database is detached.)
  walsGone(files = []) {
    const todo = new Set([...files, ...FS.headers]);
    FS.headers.clear();
    if (!todo.size) return;
    const t = this.tryQuery("SELECT d.path, s.wal_size FROM pragma_database_size() s JOIN duckdb_databases() d USING (database_name) WHERE d.path IS NOT NULL");
    if (!t) return;
    const sizes = new Map(), p = column(t, 0), w = column(t, 1);
    p.forEach((x, i) => sizes.set(x, w[i]));
    for (const f of todo) {
      const s = sizes.get(f);
      if (s !== undefined && s !== "0 bytes") continue;
      try { if (statSync(f + ".wal").size > 0) require("node:fs").truncateSync(f + ".wal", 0); } catch {}
    }
  }
  // the empty WALs of the databases no longer open (keep: those that are), removed
  emptyWalsGone(keep) {
    for (const f of FS.dbs) if (!keep?.has(f)) { try { if (statSync(f + ".wal").size === 0) unlinkSync(f + ".wal"); } catch {} }
  }
  // the lock of a database file (Locks) this database has (path: as opened, attached), taken and released
  lock(path, write) { const abs = Locks.acquire(path, write); if (abs) this.locks.set(path, abs); }
  unlock(path) {
    for (const [p, abs] of this.locks) if (path === undefined || p === path) { Locks.release(abs); this.locks.delete(p); }
  }
  // after each statement: the WALs of what DuckDB checkpointed
  afterStatement() { if (FS.headers.size) this.walsGone(); }
  // ATTACH of a database file for writing: a file of direct I/O (a new file made first, by DuckDB)
  attach(text, toks, w) {
    let i = 1;
    if (w(i) === "DATABASE") i++;
    if (w(i) === "IF") i += 3;
    const t = toks[i];
    if (!t || t.type !== 2) return null;
    const lit = t.text.trim();
    if (!/^'([^']|'')*'$/.test(lit)) return null;
    const path = lit.slice(1, -1).replaceAll("''", "'");
    const rest = toks.slice(i + 1).map((x) => x.text.toUpperCase()).join(" ");
    if (!path || path === ":memory:" || /^[a-z0-9+.-]+:/i.test(path) || /\bTYPE\b/.test(rest) || FS.dbs.has(path)) return null;
    const had = this.locks.has(path), failed = (error) => { if (!had) this.unlock(path); return { error }; };
    if (/\b(READ_ONLY|READONLY)\b/.test(rest)) {
      if (!existsSync(path)) return null;
      try { this.lock(path, false); } catch (e) { return { error: e.message }; }
      try { this.conn.query(text); } catch (e) { return failed(errorText(e)); }
      return {};
    }
    try { this.lock(path, true); } catch (e) { return { error: e.message }; }
    let created = false;
    if (!existsSync(path)) {
      try { this.conn.query(text); } catch (e) { return failed(errorText(e)); }
      const t2 = this.tryQuery("SELECT database_name FROM duckdb_databases() WHERE path = " + sqlString(path));
      const name = t2 ? column(t2, 0)[0] : null;
      if (!name) return {};
      this.tryQuery("DETACH " + ident(name));
      created = true;
    }
    try { this.direct(path); } catch (e) { return failed(e.message); }
    try { this.conn.query(text); } catch (e) { if (!created) this.dropDirect(new Set([...FS.dbs].filter((f) => f !== path))); return failed(errorText(e)); }
    this.walsGone([path]);
    return {};
  }
  // after a DETACH: the databases no longer attached dropped (their empty WALs removed), their locks released
  detached() {
    this.walsGone();
    const t = this.tryQuery("SELECT path FROM duckdb_databases() WHERE path IS NOT NULL");
    const paths = new Set(t ? column(t, 0) : []);
    this.emptyWalsGone(paths);
    this.dropDirect(paths);
    for (const [p] of this.locks) if (!paths.has(p) && p !== this.file) this.unlock(p);
  }
  // A query's Arrow table, or a DbError with DuckDB's message.
  query(sql) {
    try { return this.conn.query(sql); } catch (e) { throw new DbError(errorText(e)); }
  }
  tryQuery(sql) { try { return this.conn.query(sql); } catch { return null; } }
  // the end: every writable database checkpointed (a transaction left open rolled back), as DuckDB does at its
  // shutdown, its WAL removed
  close() {
    if (FS.dbs.size) {
      const t = this.tryQuery("SELECT database_name FROM duckdb_databases() WHERE NOT internal AND NOT readonly AND path IS NOT NULL");
      const names = t ? column(t, 0) : [];
      for (const n of names) if (!this.tryQuery("CHECKPOINT " + ident(n))) { this.tryQuery("ROLLBACK"); this.tryQuery("CHECKPOINT " + ident(n)); }
      this.walsGone();
    }
    try { this.conn.close(); } catch {}
    try { engine.reset(); } catch {}
    this.emptyWalsGone();
    this.dropDirect();
    FS.headers.clear();
    this.unlock();
  }
}
// DuckDB's error text (duckdb-wasm repeats a parser error's "LINE n:" context: once, as DuckDB's own).
function errorText(e) {
  let m = String(e?.message ?? e);
  // (duckdb-wasm's wrappings: of an open's error, and of a file's, from its file system)
  const open = /^Opening the database failed with error: (\{[\s\S]*\})$/.exec(m);
  if (open) { try { const j = JSON.parse(open[1]); m = j.exception_type + " Error: " + j.exception_message; } catch {} }
  const file = /^Invalid Error: Opening file '[\s\S]*?' failed with error: (Cannot open file "[\s\S]*)$/.exec(m);
  if (file) m = "IO Error: " + file[1];
  const i = m.indexOf("\n\nLINE ");
  if (i >= 0) {
    const tail = m.slice(i);
    if (tail.length % 2 === 0 && tail.slice(0, tail.length / 2) === tail.slice(tail.length / 2)) m = m.slice(0, i) + tail.slice(0, tail.length / 2);
  }
  return m;
}

// A dollar-quoted string of s: a tag s does not contain.
function dollar(s) {
  let tag = "wp";
  for (let i = 0; s.includes("$" + tag + "$"); i++) tag = "wp" + i;
  return "$" + tag + "$" + s + "$" + tag + "$";
}
const sqlString = (s) => "'" + s.replaceAll("'", "''") + "'";
const ident = (s) => '"' + s.replaceAll('"', '""') + '"';

// The values of an Arrow vector, as strings (or null).
function column(t, i) {
  const v = t.getChildAt(i), out = new Array(t.numRows);
  for (let r = 0; r < t.numRows; r++) { const x = v.get(r); out[r] = x === null || x === undefined ? null : String(x); }
  return out;
}

// A query's result: { names, types (DuckDB's type names), rows ([string|null] per row), blobs (column -> bytes) }.
// DuckDB renders the values (CAST AS VARCHAR) and names the types (DESCRIBE) of the query q, run once.
function queryResult(database, q) {
  const body = q + "\n";
  const desc = database.tryQuery("DESCRIBE " + body) ?? database.tryQuery("DESCRIBE SELECT * FROM query(" + dollar(body) + ")");
  if (!desc) return null;
  const names = column(desc, 0), types = column(desc, 1);
  if (!names.length) return null;
  const cols = names.map((_, i) => "c" + i);
  const sel = cols.map((c, i) => "CAST(" + c + " AS VARCHAR)" + (typeId(types[i]) === "BLOB" ? ", hex(" + c + ")" : ""));
  const t = database.tryQuery("SELECT " + sel.join(", ") + " FROM query(" + dollar(body) + ") AS _wp(" + cols.join(", ") + ")");
  if (!t) return null;
  const rows = new Array(t.numRows), data = [], blobs = {};
  let k = 0;
  for (let i = 0; i < names.length; i++) {
    data.push(column(t, k++));
    if (typeId(types[i]) === "BLOB") blobs[i] = column(t, k++).map((h) => h === null ? null : Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16)));
  }
  for (let r = 0; r < t.numRows; r++) rows[r] = data.map((c) => c[r]);
  return { names, types, rows, blobs };
}

// The fallback for a statement whose result DuckDB cannot be asked to render (INSERT ... RETURNING, EXECUTE, a PRAGMA
// that is not a table function): its Arrow table, typed and rendered here as DuckDB would.
function fmtFloat(x, single) {
  if (Number.isNaN(x)) return "nan";
  if (x === Infinity) return "inf";
  if (x === -Infinity) return "-inf";
  if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0";
  let e = x.toExponential();
  if (single) for (let p = 0; p < 9; p++) { const c = x.toExponential(p); if (Math.fround(Number(c)) === x) { e = c; break; } }
  const [m, ex] = e.split("e"), exp = Number(ex), neg = m.startsWith("-"), digits = m.replace("-", "").replace(".", "");
  let s;
  if (exp >= -4 && exp < 16) {
    if (exp >= 0) { const ip = digits.slice(0, exp + 1).padEnd(exp + 1, "0"), fp = digits.slice(exp + 1); s = ip + "." + (fp || "0"); }
    else s = "0." + "0".repeat(-exp - 1) + digits;
  } else s = (digits.length > 1 ? digits[0] + "." + digits.slice(1) : digits) + "e" + (exp < 0 ? "-" : "+") + String(Math.abs(exp)).padStart(2, "0");
  return (neg ? "-" : "") + s;
}
const pad2 = (n) => String(n).padStart(2, "0");
function fmtDate(ms) { const d = new Date(ms); const y = d.getUTCFullYear(); return (y < 0 ? "-" + String(-y).padStart(4, "0") : String(y).padStart(4, "0")) + "-" + pad2(d.getUTCMonth() + 1) + "-" + pad2(d.getUTCDate()); }
function fmtTime(us) { // microseconds of a day
  const s = Math.floor(us / 1e6), f = us - s * 1e6;
  return pad2(Math.floor(s / 3600)) + ":" + pad2(Math.floor(s / 60) % 60) + ":" + pad2(s % 60) + (f ? "." + String(f).padStart(6, "0").replace(/0+$/, "") : "");
}
function fmtBlob(b) { let s = ""; for (const c of b) s += c >= 32 && c <= 126 && c !== 92 && c !== 39 && c !== 34 ? String.fromCharCode(c) : "\\x" + c.toString(16).toUpperCase().padStart(2, "0"); return s; }
function arrowType(t) {
  const T = duckdb.arrow?.Type ?? {};
  switch (t.typeId) {
    case 1: return '"NULL"';
    case 2: return (t.isSigned ? "" : "U") + ({ 8: "TINYINT", 16: "SMALLINT", 32: "INTEGER", 64: "BIGINT" }[t.bitWidth]);
    case 3: return t.precision === 2 ? "DOUBLE" : "FLOAT";
    case 4: case 19: case 15: return "BLOB";
    case 5: case 20: return "VARCHAR";
    case 6: return "BOOLEAN";
    case 7: return "DECIMAL(" + t.precision + "," + t.scale + ")";
    case 8: return "DATE";
    case 9: return "TIME";
    case 10: return t.timezone ? "TIMESTAMP WITH TIME ZONE" : "TIMESTAMP";
    case 11: case 18: return "INTERVAL";
    case 12: return arrowType(t.children[0].type) + "[]";
    case 16: return arrowType(t.children[0].type) + "[" + t.listSize + "]";
    case 13: return "STRUCT(" + t.children.map((c) => (/^[a-z_][a-z0-9_]*$/.test(c.name) ? c.name : ident(c.name)) + " " + arrowType(c.type)).join(", ") + ")";
    case 17: { const kv = t.children[0].type.children; return "MAP(" + arrowType(kv[0].type) + ", " + arrowType(kv[1].type) + ")"; }
    default: void T; return "VARCHAR";
  }
}
function arrowValue(t, v, nested) {
  if (v === null || v === undefined) return nested ? "NULL" : null;
  switch (t.typeId) {
    case 2: return String(v);
    case 3: return fmtFloat(Number(v), t.precision !== 2);
    case 4: case 19: case 15: return fmtBlob(v);
    case 5: case 20: return nested ? sqlString(v) : String(v);
    case 6: return v ? "true" : "false";
    case 7: {
      let n = 0n;
      for (let i = v.length - 1; i >= 0; i--) n = (n << 32n) | BigInt(v[i] >>> 0);
      if (n >= 1n << 127n) n -= 1n << 128n;
      const neg = n < 0n, d = (neg ? -n : n).toString().padStart(t.scale + 1, "0");
      return (neg ? "-" : "") + (t.scale ? d.slice(0, -t.scale) + "." + d.slice(-t.scale) : d);
    }
    case 8: return fmtDate(Number(v));
    case 10: { const ms = Number(v), day = Math.floor(ms / 86400000); return fmtDate(day * 86400000) + " " + fmtTime((ms - day * 86400000) * 1000) + (t.timezone ? "+00" : ""); }
    case 12: case 16: return "[" + Array.from(v, (x) => arrowValue(t.children[0].type, x, true)).join(", ") + "]";
    case 13: return "{" + t.children.map((c) => sqlString(c.name) + ": " + arrowValue(c.type, v[c.name], true)).join(", ") + "}";
    default: return String(v);
  }
}
function arrowResult(t) {
  const fields = t.schema.fields;
  const names = fields.map((f) => f.name), types = fields.map((f) => arrowType(f.type));
  const rows = [], blobs = {};
  const cols = fields.map((f, i) => { const v = t.getChildAt(i); return Array.from({ length: t.numRows }, (_, r) => v.get(r)); });
  for (let r = 0; r < t.numRows; r++) rows.push(fields.map((f, i) => arrowValue(f.type, cols[i][r], false)));
  fields.forEach((f, i) => { if (types[i] === "BLOB") blobs[i] = cols[i].map((x) => x ?? null); });
  return { names, types, rows, blobs };
}

// ---------------------------------------------------------------------------------------------------------------
// The shell's state (ShellState, main_init's defaults).
const MODES = ["line", "column", "list", "semi", "html", "insert", "quote", "tcl", "csv", "explain", "ascii", "prettyprint", "eqp", "json", "markdown", "table", "box", "latex", "trash", "jsonlines", "duckbox"];
const M = Object.fromEntries(MODES.map((m, i) => [m.toUpperCase(), i]));
const LN_NONE = 0, LN_FOOTER = 1, LN_ALL = 2, LN_DEFAULT = 3;
const S = {
  mode: M.DUCKBOX, cMode: M.DUCKBOX, showHeader: true, headerSet: false, echo: false, countChanges: false, newlines: false,
  colSep: "|", rowSep: "\n", nullValue: "NULL", colWidth: [], destTable: null, out: stdout, outfile: "", outCount: 0,
  maxRows: 40, maxWidth: 0, decimalSep: "", thousandSep: "", largeNumber: LN_DEFAULT, columns: 0,
  dbFile: "", readonly: false, db: null, bail: false, safe: false, timer: false, changes: 0, totalChanges: 0,
  stdinInteractive: false, stdoutConsole: false, mainPrompt: "D ", continuePrompt: "· ", in: null, lineno: 0,
};
const print = (s) => S.out.write(s);

// ---------------------------------------------------------------------------------------------------------------
// Value output (ShellState's Output* functions).
function isNumber(z) {
  const m = /^[-+]?[0-9]+(\.[0-9]+)?([eE][-+]?[0-9]+)?$/.exec(z);
  return m !== null;
}
function quoted(z) { return "'" + z.replaceAll("'", "''") + "'"; }
function unusedString(z, a, b) {
  if (!z.includes(a)) return a;
  if (!z.includes(b)) return b;
  for (let i = 0; ; i++) { const s = "(" + a + i + ")"; if (!z.includes(s)) return s; }
}
function quotedEscaped(z) {
  if (!/['\n\r]/.test(z)) return "'" + z + "'";
  const nNL = z.includes("\n"), nCR = z.includes("\r");
  const zNL = nNL ? unusedString(z, "\\n", "\\012") : "", zCR = nCR ? unusedString(z, "\\r", "\\015") : "";
  let s = (nNL ? "replace(" : "") + (nCR ? "replace(" : "") + "'";
  s += z.replaceAll("'", "''").replaceAll("\n", zNL).replaceAll("\r", zCR) + "'";
  if (nCR) s += ",'" + zCR + "',char(13))";
  if (nNL) s += ",'" + zNL + "',char(10))";
  return s;
}
function cString(z) {
  let s = '"';
  for (const c of utf8(z)) {
    if (c === 92) s += "\\\\";
    else if (c === 34) s += '\\"';
    else if (c === 9) s += "\\t";
    else if (c === 10) s += "\\n";
    else if (c === 13) s += "\\r";
    else if (c < 32 || c > 126) s += "\\" + c.toString(8).padStart(3, "0");
    else s += String.fromCharCode(c);
  }
  return s + '"';
}
function jsonString(z) {
  let s = '"';
  for (const ch of z) {
    const c = ch.charCodeAt(0);
    if (ch === "\\" || ch === '"') s += "\\" + ch;
    else if (c <= 0x1f) s += "\\" + ({ 8: "b", 12: "f", 10: "n", 13: "r", 9: "t" }[c] ?? "u" + c.toString(16).padStart(4, "0"));
    else s += ch;
  }
  return s + '"';
}
function jsonBytes(b) { // a blob's bytes, as OutputJSONString writes them
  const out = [34];
  for (const c of b) {
    if (c === 92 || c === 34) out.push(92, c);
    else if (c <= 0x1f) { const e = { 8: "b", 12: "f", 10: "n", 13: "r", 9: "t" }[c]; for (const x of "\\" + (e ?? "u" + c.toString(16).padStart(4, "0"))) out.push(x.charCodeAt(0)); }
    else out.push(c);
  }
  out.push(34);
  return Uint8Array.from(out);
}
const NEED_CSV_QUOTE = (c) => c < 32 || c === 34 || c === 39 || c >= 128;
function csvValue(z) {
  if (z === null) return S.nullValue;
  const b = utf8(z), sep = utf8(S.colSep);
  let quote = false;
  for (let i = 0; i < b.length; i++) {
    if (NEED_CSV_QUOTE(b[i]) || (sep.length && b[i] === sep[0] && (sep.length === 1 || b.subarray(0, sep.length).every((x, k) => x === sep[k])))) { quote = true; break; }
  }
  return quote ? '"' + z.replaceAll('"', '""') + '"' : z;
}
let keywords = null;
function isKeyword(s) {
  if (!keywords) {
    if (!S.db) openDB(false);
    const t = S.db.tryQuery("SELECT keyword_name FROM duckdb_keywords()");
    if (!t) return false;
    keywords = new Set(column(t, 0).map((k) => k.toLowerCase()));
  }
  return keywords.has(s.toLowerCase());
}
function quoteChar(z) {
  if (!/^[A-Za-z_]/.test(z)) return '"';
  if (!/^[A-Za-z0-9_]*$/.test(z)) return '"';
  return isKeyword(z) ? '"' : "";
}
const optQuotedIdent = (z) => quoteChar(z) ? '"' + z.replaceAll('"', '""') + '"' : z;
function setTableName(z) {
  if (z === null) { S.destTable = null; return; }
  const q = quoteChar(z);
  S.destTable = q ? q + z.replaceAll(q, q + q) + q : z;
}

// ---------------------------------------------------------------------------------------------------------------
// Row renderers (shell_renderer.cpp): a row at a time; nothing for a result without rows.
function rowRender(res, mode) {
  const { names, types, rows, blobs } = res;
  if (!rows.length) return;
  const showHeader = S.showHeader, colSep = S.colSep, rowSep = S.rowSep;
  const typeOf = (r, i) => rows[r][i] === null ? SQLITE_NULL : sqliteType(types[i]);
  const val = (v) => v === null ? S.nullValue : v;
  if (mode === M.LINE) {
    let hw = 5;
    for (const n of names) hw = Math.max(hw, blen(n));
    rows.forEach((row, r) => {
      if (r > 0) print(S.rowSep);
      row.forEach((v, i) => print(" ".repeat(Math.max(0, hw - blen(names[i]))) + names[i] + " = " + val(v) + S.rowSep));
    });
    return;
  }
  if (mode === M.EXPLAIN) {
    for (const row of rows) {
      if (row.length !== 2) continue;
      const title = { logical_plan: "││ Unoptimized Logical Plan  ││\n", logical_opt: "││  Optimized Logical Plan   ││\n", physical_plan: "││       Physical Plan       ││\n" }[row[0]];
      if (title) print("\n┌─────────────────────────────┐\n│┌───────────────────────────┐│\n" + title + "│└───────────────────────────┘│\n└─────────────────────────────┘\n");
      print(row[1] ?? S.nullValue);
    }
    return;
  }
  const html = (z) => z.replace(/[<&>"']/g, (c) => ({ "<": "&lt;", "&": "&amp;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  let first = true;
  rows.forEach((row, r) => {
    switch (mode) {
      case M.LIST:
        if (first && showHeader) print(names.join(colSep) + rowSep);
        print(row.map(val).join(colSep) + rowSep);
        break;
      case M.HTML:
        if (first && showHeader) print("<tr>" + names.map((n) => "<th>" + html(n) + "</th>\n").join("") + "</tr>\n");
        print("<tr>" + row.map((v) => "<td>" + html(val(v)) + "</td>\n").join("") + "</tr>\n");
        break;
      case M.TCL:
        if (first && showHeader) print(names.map(cString).join(colSep) + rowSep);
        print(row.map((v) => cString(val(v))).join(colSep) + rowSep);
        break;
      case M.CSV:
        if (first && showHeader) print(names.map((n, i) => csvValue(n) + (i < names.length - 1 ? S.colSep : "")).join("") + rowSep);
        print(row.map((v, i) => csvValue(v) + (i < row.length - 1 ? S.colSep : "")).join("") + rowSep);
        break;
      case M.ASCII:
        if (first && showHeader) print(names.join("\n") + "\n");
        print(row.map(val).join("\n") + "\n");
        break;
      case M.QUOTE:
        if (first && showHeader) print(names.map(quoted).join(colSep) + rowSep);
        print(row.map((v, i) => {
          const t = typeOf(r, i);
          if (v === null || t === SQLITE_NULL) return "NULL";
          if (t === SQLITE_TEXT || t === SQLITE_BLOB) return quoted(v);
          if (t === SQLITE_INTEGER || t === SQLITE_FLOAT) return v;
          return isNumber(v) ? v : quoted(v);
        }).join(colSep) + rowSep);
        break;
      case M.JSON: case M.JSONLINES: {
        const arr = mode === M.JSON;
        print(first ? (arr ? "[{" : "{") : (arr ? ",\n{" : "\n{"));
        names.forEach((n, i) => {
          const v = row[i], t = typeOf(r, i);
          print((i > 0 ? "," : "") + jsonString(n) + ":");
          if (v === null || t === SQLITE_NULL) print("null");
          else if (t === SQLITE_FLOAT) print({ inf: "1e999", "-inf": "-1e999", nan: "null", "-nan": "null" }[v] ?? v);
          else if (t === SQLITE_BLOB && blobs[i]?.[r]) S.out.write(jsonBytes(blobs[i][r]));
          else if (t === SQLITE_TEXT) print(jsonString(v));
          else print(v);
        });
        print("}");
        break;
      }
      case M.INSERT:
        print("INSERT INTO " + S.destTable + (showHeader ? "(" + names.map(optQuotedIdent).join(",") + ")" : ""));
        row.forEach((v, i) => {
          print(i > 0 ? "," : " VALUES(");
          if (v === null || typeOf(r, i) === SQLITE_NULL) print("NULL");
          else if (isNumber(v)) print(v);
          else if (S.newlines) print(quoted(v));
          else print(quotedEscaped(v));
        });
        print(");\n");
        break;
      case M.SEMI:
        if (row[0] !== null) print(row[0] + "\n");
        break;
    }
    first = false;
  });
  if (mode === M.JSON) print("]\n");
  else if (mode === M.JSONLINES) print("\n");
}

// ---------------------------------------------------------------------------------------------------------------
// Columnar renderers (box, table, markdown, column, latex): all rows first, for the widths.
function widthPrint(w, s, right) {
  let n = 0, cut = s.length, pos = 0;
  for (const g of graphemes(s)) { const cw = gWidth(g); if (n + cw > w) { cut = pos; break; } pos += g.length; n += cw; }
  if (n >= w) return s.slice(0, cut);
  return right ? " ".repeat(w - n) + s : s + " ".repeat(w - n);
}
function boxNewline(z) { // strdup_handle_newline: box mode's \n, and at most 80 bytes (then "...")
  const b = utf8(z), out = [];
  let count = 0, cut = false;
  for (const c of b) {
    if (c === 10) out.push(92, 110); else out.push(c);
    count++;
    if (count >= 80 && (c & 0xc0) !== 0x80) { cut = true; break; }
  }
  return dec.decode(Uint8Array.from(out)) + (cut ? "..." : "");
}
const isColumnar = (m) => [M.COLUMN, M.TABLE, M.BOX, M.MARKDOWN, M.LATEX].includes(m);
function columnarRender(res, mode) {
  const { names, types, rows } = res;
  if (!rows.length) return;
  const n = names.length, box = mode === M.BOX;
  const conv = (z) => z === null ? S.nullValue : box ? boxNewline(z) : z;
  const head = names.map(conv), body = rows.map((row) => row.map(conv));
  const sqlTypes = rows[0].map((v, i) => v === null ? SQLITE_NULL : sqliteType(types[i]));
  const widths = [], right = [];
  for (let i = 0; i < n; i++) { const w = S.colWidth[i] ?? 0; right.push(w < 0); widths.push(Math.abs(w)); }
  for (const r of [head, ...body]) r.forEach((d, i) => { widths[i] = Math.max(widths[i], renderWidth(d)); });
  const aligned = (s, i) => { const w = widths[i], k = renderWidth(s); return " ".repeat(Math.floor((w - k) / 2)) + s + " ".repeat(Math.floor((w - k + 1) / 2)); };
  const dashes = (k) => "-".repeat(k);
  const rowSepLine = (sep) => sep + widths.map((w) => dashes(w + 2)).join(sep) + sep + "\n";
  const boxLine = (a, b, c) => a + widths.map((w) => "─".repeat(w + 2)).join(b) + c + "\n";
  let colSep, rowSep, rowStart = "";
  if (mode === M.COLUMN) {
    if (S.showHeader) {
      print(head.map((h, i) => widthPrint(widths[i], h, right[i]) + (i === n - 1 ? "\n" : "  ")).join(""));
      print(widths.map((w, i) => dashes(w) + (i === n - 1 ? "\n" : "  ")).join(""));
    }
    colSep = "  "; rowSep = "\n";
  } else if (mode === M.TABLE) {
    print(rowSepLine("+") + "| " + head.map((h, i) => aligned(h, i) + (i === n - 1 ? " |\n" : " | ")).join("") + rowSepLine("+"));
    colSep = " | "; rowSep = " |\n"; rowStart = "| ";
  } else if (mode === M.MARKDOWN) {
    print("| " + head.map((h, i) => aligned(h, i)).join(" | ") + " |\n");
    print(widths.map((w, i) => "|" + (sqlTypes[i] === SQLITE_INTEGER || sqlTypes[i] === SQLITE_FLOAT ? dashes(w + 1) + ":" : dashes(w + 2))).join("") + "|\n");
    colSep = " | "; rowSep = " |\n"; rowStart = "| ";
  } else if (mode === M.BOX) {
    print(boxLine("┌", "┬", "┐") + "│ " + head.map((h, i) => aligned(h, i) + (i === n - 1 ? " │\n" : " │ ")).join("") + boxLine("├", "┼", "┤"));
    colSep = " │ "; rowSep = " │\n"; rowStart = "│ ";
  } else {
    print("\\begin{tabular}{|" + types.map((t) => ["TINYINT", "SMALLINT", "INTEGER", "BIGINT", "FLOAT", "DOUBLE", "DECIMAL"].includes(declType(t)) ? "r" : "l").join("") + "|}\n\\hline\n");
    print(head.map((h, i) => aligned(h, i) + (i === n - 1 ? " \\\\\n" : " & ")).join("") + "\\hline\n");
    colSep = " & "; rowSep = " \\\\\n";
  }
  for (const r of body) print(rowStart + r.map((d, i) => widthPrint(widths[i], d, right[i]) + (i === n - 1 ? rowSep : colSep)).join(""));
  if (mode === M.TABLE) print(rowSepLine("+"));
  else if (mode === M.BOX) print(boxLine("└", "┴", "┘"));
  else if (mode === M.LATEX) print("\\hline\n\\end{tabular}\n");
}

// ---------------------------------------------------------------------------------------------------------------
// duckbox: DuckDB's BoxRenderer (src/common/box_renderer.cpp), as the CLI configures it.
const DOTS = "…", DOT = "·";
function tryLargeNumber(numeric, decimalSep) {
  if (numeric.length <= 5) return "";
  let number = 0n, i = 0;
  const negative = numeric[0] === "-";
  if (negative) i++;
  for (; i < numeric.length; i++) {
    const c = numeric[i];
    if (c === ".") break;
    if (c < "0" || c > "9") return "";
    if (number >= 1000000000000000000n) return "";
    number = number * 10n + BigInt(c.charCodeAt(0) - 48);
  }
  const bases = [[1000000n, "million"], [1000000000n, "billion"], [1000000000000n, "trillion"], [1000000000000000n, "quadrillion"], [1000000000000000000n, "quintillion"]];
  let base = 0n, unit = "";
  for (const [b, name] of bases) if (number + b / 100n / 2n >= b) { base = b; unit = name; }
  if (!unit) return "";
  number += base / 100n / 2n;
  const d = String(number / (base / 100n));
  return (negative ? "-" : "") + d.slice(0, d.length - 2) + (decimalSep || ".") + d.slice(-2) + " " + unit;
}
function duckbox(res, cfg) {
  const { names, types, rows } = res;
  const rowCount = rows.length;
  let largeNumber = cfg.largeNumber;
  const formatNumber = (input) => {
    if (largeNumber === LN_ALL) { const n = tryLargeNumber(input, cfg.decimalSep); if (n) return n; }
    if (!cfg.decimalSep && !cfg.thousandSep) return input;
    let k = 0;
    while (k < input.length && input[k] >= "0" && input[k] <= "9") k++;
    let sepPos = k % 3 === 0 ? 3 : k % 3, out = "";
    for (let c = 0; c < k; c++) { if (c === sepPos && cfg.thousandSep) { out += cfg.thousandSep; sepPos += 3; } out += input[c]; }
    for (let c = k; c < input.length; c++) out += input[c] === "." && cfg.decimalSep ? cfg.decimalSep : input[c];
    return out;
  };
  const escape = (s) => s.replace(/[\x00-\x1f]/g, (c) => "\\" + ({ 7: "a", 8: "b", 9: "t", 10: "n", 11: "v", 12: "f", 13: "r", 27: "e" }[c.charCodeAt(0)] ?? String(c.charCodeAt(0))));
  const convert = (s, t) => isNumeric(t) ? formatNumber(s) : escape(s);
  const maxWidth = Math.max(80, cfg.maxWidth === 0 ? (process.stdout.columns || 120) : cfg.maxWidth);
  let rowsToRender = Math.min(rowCount, cfg.maxRows);
  if (rowCount <= cfg.maxRows + 3) rowsToRender = rowCount;
  let top, bottom;
  if (rowsToRender === rowCount) { top = rowCount; bottom = 0; }
  else { top = Math.floor(rowsToRender / 2) + (rowsToRender % 2 ? 1 : 0); bottom = rowsToRender - top; }
  let rowCountStr = formatNumber(String(rowCount)) + " rows";
  let readableRows = "";
  if (largeNumber === LN_FOOTER) { readableRows = tryLargeNumber(String(rowCount), cfg.decimalSep); if (readableRows) readableRows += " rows"; }
  let shown = "";
  let hasHiddenRows = top < rowCount;
  if (hasHiddenRows) shown = formatNumber(String(top + bottom)) + " shown";
  const minimumRowLength = Math.max(rowCountStr.length, shown.length + 2, readableRows.length + 2) + 4;
  // the top and bottom rows (FetchRenderCollections), and the readable large numbers of a single row
  if (largeNumber === LN_FOOTER && (cfg.columns || rowCount !== 1)) largeNumber = LN_NONE;
  let topRows = rows.slice(0, top), bottomRows = bottom ? rows.slice(rowCount - bottom).reverse() : [];
  if (largeNumber === LN_FOOTER && topRows.length === 1) {
    const readable = [];
    for (let c = 0; c < names.length; c++) {
      if (!isNumeric(types[c])) break;
      const v = topRows[0][c];
      const n = v === null ? "" : tryLargeNumber(v, cfg.decimalSep);
      if (!n) break;
      readable.push("(" + n + ")");
    }
    if (readable.length === names.length) topRows = [topRows[0], readable];
  }
  let colNames = names, colTypes = types;
  if (cfg.columns && rowsToRender > 0) { // PivotCollections
    const newNames = ["Column", "Type"];
    for (let r = 0; r < topRows.length; r++) newNames.push("Row " + (r + 1));
    for (let r = 0; r < bottomRows.length; r++) newNames.push("Row " + (rowCount - bottomRows.length + r + 1));
    const pivot = names.map((n, c) => [n, renderType(types[c]), ...topRows.map((row) => row[c]), ...bottomRows.map((row) => row[c])]);
    colNames = newNames; colTypes = newNames.map(() => "VARCHAR"); topRows = pivot; bottomRows = [];
  }
  const cell = (row, c) => row[c] === null ? { s: cfg.nullValue, nul: true } : { s: convert(row[c], colTypes[c]), nul: false };
  // ComputeRenderWidths
  const minWidth = hasHiddenRows || rowCount === 0 ? minimumRowLength : 0;
  let widths = colNames.map((n, c) => Math.max(renderWidth(escape(n)), renderWidth(renderType(colTypes[c]))));
  for (const row of [...topRows, ...bottomRows]) for (let c = 0; c < colNames.length; c++) widths[c] = Math.max(widths[c], renderWidth(cell(row, c).s));
  let totalLength = 1 + widths.reduce((a, w) => a + w + 3, 0);
  if (totalLength < minWidth) { widths[0] += minWidth - totalLength; totalLength = minWidth; }
  const pruned = new Set();
  if (totalLength > maxWidth) {
    for (let c = 0; c < widths.length; c++) {
      const w = widths[c];
      if (w > 20) {
        const maxDiff = w - 20;
        if (totalLength - maxDiff <= maxWidth) { widths[c] = w - (totalLength - maxWidth); totalLength = maxWidth; break; }
        widths[c] = 20; totalLength -= maxDiff;
      }
    }
    if (totalLength > maxWidth) {
      totalLength += 3 + 1;
      let offset = 0;
      while (totalLength > maxWidth) {
        const c = Math.floor(colNames.length / 2) + offset;
        totalLength -= widths[c] + 3;
        pruned.add(c);
        offset = offset >= 0 ? -offset - 1 : -offset;
      }
    }
  }
  const SPLIT = -1, map = [], w = [];
  let addedSplit = false;
  for (let c = 0; c < colNames.length; c++) {
    if (!pruned.has(c)) { map.push(c); w.push(widths[c]); }
    else if (!addedSplit) { map.push(SPLIT); w.push(1); addedSplit = true; }
  }
  const boundaries = [];
  for (let c = 0; c < w.length; c++) boundaries.push(c === 0 ? w[c] + 2 : boundaries[c - 1] + w[c] + 3);
  let o = "";
  const value = (v, width, align) => { // RenderValue
    let rw = renderWidth(v), s = v;
    if (rw > width) {
      let pos = 0, cur = 1;
      for (const g of graphemes(v)) { const cs = gWidth(g); if (cur + cs >= width) break; cur += cs; pos += g.length; }
      s = v.slice(0, pos) + DOTS; rw = cur;
    }
    const padding = width - rw + 2;
    const [l, r] = align === "L" ? [1, padding - 1] : align === "R" ? [padding - 1, 1] : [Math.floor(padding / 2), padding - Math.floor(padding / 2)];
    o += "│" + " ".repeat(l) + s + " ".repeat(r);
  };
  const line = (left, mid, right, cols) => {
    o += left;
    let ci = 0;
    for (let k = 0; k < totalLength - 2; k++) {
      if (ci + 1 < cols && k === boundaries[ci]) { o += mid; ci++; } else o += "─";
    }
    o += right + "\n";
  };
  // RenderHeader
  line("┌", "┬", "┐", map.length);
  map.forEach((c, i) => value(c === SPLIT ? DOTS : escape(colNames[c]), w[i], "M"));
  o += "│\n";
  if (!cfg.columns) { map.forEach((c, i) => value(c === SPLIT ? "" : renderType(colTypes[c]), w[i], "M")); o += "│\n"; }
  line("├", rowCount > 0 ? "┼" : "┴", "┤", map.length);
  // RenderValues
  const footerNumbers = largeNumber === LN_FOOTER;
  const typeAlign = (t) => isNumeric(t) ? "R" : "L";
  const aligns = cfg.columns ? [] : map.map((c) => c === SPLIT ? "M" : footerNumbers && isNumeric(colTypes[c]) ? "M" : typeAlign(colTypes[c]));
  topRows.forEach((row) => {
    map.forEach((c, i) => {
      const s = c === SPLIT ? DOTS : cell(row, c).s;
      const align = cfg.columns ? (i < 2 ? "L" : "R") : aligns[i];
      value(s, w[i], align);
    });
    o += "│\n";
  });
  if (bottomRows.length) {
    for (let k = 0; k < 3; k++) {
      map.forEach((c, i) => {
        let s, align = aligns[i];
        if (align === "M" || c === SPLIT) s = DOT;
        else {
          const tl = Math.min(w[i], renderWidth(cell(topRows[topRows.length - 1], c).s));
          const bl = Math.min(w[i], renderWidth(cell(bottomRows[bottomRows.length - 1], c).s));
          let dl = Math.min(tl, bl);
          if (tl === 0) dl = bl; else if (bl === 0) dl = tl;
          if (dl > 1) {
            const padding = dl - 1;
            let lp, rp;
            if (align === "L") { lp = Math.floor(padding / 2); rp = padding - lp; } else { rp = Math.floor(padding / 2); lp = padding - rp; }
            s = " ".repeat(lp) + DOT + " ".repeat(rp);
          } else { if (dl === 0) align = "M"; s = DOT; }
        }
        value(s, w[i], align);
      });
      o += "│\n";
    }
    for (let r = 0; r < bottomRows.length; r++) {
      const row = bottomRows[bottomRows.length - r - 1];
      map.forEach((c, i) => value(c === SPLIT ? DOTS : cell(row, c).s, w[i], aligns[i]));
      o += "│\n";
    }
  }
  // the row and column counts (RenderRowCount)
  let columnCountStr = names.length + " column" + (names.length > 1 ? "s" : "");
  const hasHiddenColumns = map.includes(SPLIT);
  let columnCount = map.length;
  if (cfg.columns) {
    if (hasHiddenColumns) { hasHiddenRows = true; shown = (columnCount - 3) + " shown"; } else shown = "";
  } else if (hasHiddenColumns) { columnCount--; columnCountStr += " (" + columnCount + " shown)"; }
  const minimumLength = rowCountStr.length + columnCountStr.length + 6;
  const renderRowsAndColumns = totalLength >= minimumLength && ((hasHiddenColumns && rowCount > 0) || (rowCount >= 10 && columnCount > 1));
  const renderRows = totalLength >= minimumRowLength && (rowCount === 0 || rowCount >= 10);
  const renderAnything = renderRows || renderRowsAndColumns;
  if (rowCount > 0) {
    o += renderAnything ? "├" : "└";
    let ci = 0;
    for (let k = 0; k < totalLength - 2; k++) {
      if (ci + 1 < boundaries.length && k === boundaries[ci]) { o += "┴"; ci++; } else o += "─";
    }
    o += (renderAnything ? "┤" : "┘") + "\n";
  }
  if (renderAnything) {
    let padding = totalLength - rowCountStr.length - 4;
    if (renderRowsAndColumns) padding -= columnCountStr.length;
    let extra = "";
    const shownSize = readableRows.length + shown.length + (readableRows ? 5 : 3);
    if (hasHiddenRows && padding >= shownSize) {
      extra = " (" + (readableRows ? readableRows + ", " : "") + shown + ")";
      padding -= shownSize;
      readableRows = ""; shown = "";
    }
    o += "│ ";
    if (renderRowsAndColumns) o += rowCountStr + extra + " ".repeat(padding) + columnCountStr;
    else if (renderRows) { const lp = Math.floor(padding / 2); o += " ".repeat(lp) + rowCountStr + extra + " ".repeat(padding - lp); }
    o += " │\n";
    if (readableRows || shown) {
      const combined = readableRows.length + shown.length + 4;
      if (readableRows && shown && combined <= totalLength) {
        o += "│ " + readableRows + " ".repeat(totalLength - combined) + shown + " │\n";
        readableRows = ""; shown = "";
      }
      const align = renderRowsAndColumns ? "L" : "M";
      if (readableRows) { value("(" + readableRows + ")", totalLength - 4, align); o += "│\n"; }
      if (shown) { value("(" + shown + ")", totalLength - 4, align); o += "│\n"; }
    }
    o += "└" + "─".repeat(totalLength - 2) + "┘\n";
  }
  print(o);
}

// ---------------------------------------------------------------------------------------------------------------
// Running SQL (ShellState::ExecuteSQL and the sqlite3 API wrapper's prepare/step): the statements of a text one at a
// time, until the first error; a syntax error anywhere in the text runs none of it, as DuckDB's parser fails on all.
function openDB(keepalive) {
  if (S.db) return;
  try { S.db = new Database(S.dbFile, S.readonly); }
  catch (e) {
    eprint('Error: unable to open database "' + S.dbFile + '": ' + e.message + "\n");
    if (keepalive) { S.db = new Database(":memory:", false); return; }
    throw new ExitNow(1);
  }
  if (S.safe) S.db.tryQuery("SET enable_external_access=false");
  // (the native CLI's ICU, linked in, has the system's time zone; here ICU loads when it is needed)
  let tz = "UTC";
  try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch {}
  if (!/^(UTC|Etc\/UTC|Etc\/GMT|GMT|Etc\/Universal|Universal|Etc\/Zulu|Zulu)$/.test(tz)) S.db.tryQuery("SET TimeZone = " + sqlString(tz));
}
const PARAMS_MSG = "Prepared statement parameters cannot be used directly\nTo use prepared statement parameters, use PREPARE to prepare a statement, followed by EXECUTE";
const QUERY_WORDS = new Set(["SELECT", "WITH", "VALUES", "FROM", "TABLE", "DESCRIBE", "DESC", "SHOW", "SUMMARIZE", "PIVOT", "UNPIVOT", "PIVOT_WIDER", "PIVOT_LONGER"]);
const SPACE = (c) => c === 32 || (c >= 9 && c <= 13);

function splitStatements(sql) {
  const bytes = utf8(sql);
  let tok;
  try { tok = engine.tokenize(sql); } catch { tok = { offsets: [], types: [] }; }
  const stmts = [];
  let cur = [], prevSemi = -1;
  for (let i = 0; i < tok.offsets.length; i++) {
    const off = tok.offsets[i];
    if (tok.types[i] === 3 && bytes[off] === 59) {
      if (cur.length) stmts.push({ toks: cur, start: prevSemi, end: off });
      cur = []; prevSemi = off;
    } else cur.push(i);
  }
  if (cur.length) stmts.push({ toks: cur, start: prevSemi, end: bytes.length });
  for (const s of stmts) {
    if (s.start < 0) s.start = 0;
    else { s.start++; while (s.start < bytes.length && SPACE(bytes[s.start])) s.start++; }
  }
  const word = (i) => {
    const off = tok.offsets[i], next = i + 1 < tok.offsets.length ? tok.offsets[i + 1] : bytes.length;
    return dec.decode(bytes.subarray(off, Math.min(next, off + 256)));
  };
  return { bytes, tok, stmts, word };
}

function executeSQL(sql) {
  openDB(false);
  const { bytes, tok, stmts, word } = splitStatements(sql);
  if (!stmts.length) return { rc: 0, err: null };
  // the parser on the whole text first
  const ser = S.profiling ? null : S.db.tryQuery("SELECT json_serialize_sql(" + dollar(sql) + ")::VARCHAR");
  if (ser) {
    let j = null;
    try { j = JSON.parse(column(ser, 0)[0]); } catch {}
    if (j?.error && j.error_type === "parser") {
      try { const p = S.db.conn.prepare(sql); p.close(); } catch (e) { return { rc: 1, err: errorText(e) }; }
    }
  }
  let err = null;
  for (let k = 0; k < stmts.length; k++) {
    const st = stmts[k], last = k === stmts.length - 1;
    const text = dec.decode(bytes.subarray(st.start, last ? bytes.length : st.end));
    if (S.echo) print(dec.decode(bytes.subarray(st.start)) + "\n");
    const bare = bytes.subarray(st.start, st.end);
    const r = runStatement(text, bare, st.toks.map((i) => ({ type: tok.types[i], text: word(i), off: tok.offsets[i] - st.start })));
    if (r.params) { err = PARAMS_MSG; continue; }
    if (r.error) return { rc: 1, err: r.error };
    if (r.result) renderResult(r.result, r.explain ? M.EXPLAIN : S.mode);
  }
  return { rc: 0, err };
}

// One statement (its text, and its bytes without the ";"): { result } to print, {} for none, { error }, or { params }
// (it has parameters). A query (and CALL, and a PRAGMA that is a table function) is rendered by DuckDB (queryResult).
function runStatement(text, bare, toks) {
  const w = (i) => (/^[A-Za-z_][A-Za-z0-9_]*/.exec(toks[i]?.text ?? "") ?? [""])[0].toUpperCase();
  const r = runStatementOn(text, bare, toks, w);
  S.db.afterStatement();
  return r;
}
function runStatementOn(text, bare, toks, w) {
  const from = (i) => dec.decode(bare.subarray(toks[i].off));
  const first = w(0);
  if (first === "ATTACH") { const a = S.db.attach(text, toks, w); if (a) return a; }
  // INSTALL (duckdb-wasm's does nothing): the extension downloaded into the cache now, its error a native INSTALL's
  if (first === "INSTALL" || (first === "FORCE" && w(1) === "INSTALL")) {
    const i = first === "FORCE" ? 2 : 1, name = toks[i]?.text.trim() ?? "";
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      let repository = extensionRepository();
      if (w(i + 1) === "FROM") {
        const r = toks[i + 2]?.text.trim() ?? "";
        repository = REPOSITORIES[r.toLowerCase()] ?? (/^'.*'$/.test(r) ? r.slice(1, -1).replaceAll("''", "'") : repository);
      }
      const e = fetchExtension(name.toLowerCase(), repository, first === "FORCE");
      if (e) return { error: e };
    }
  }
  // (a remote file: httpfs loaded first, as DuckDB autoloads it, for duckdb-wasm's own file system has no HTTP on node)
  if (!S.db.httpfs && !["SET", "RESET", "INSTALL", "FORCE", "LOAD", "PRAGMA"].includes(first) && toks.some((t) => t.type === 2 && /^'(https?|s3[an]?|gcs|gs|r2|hf):\/\//i.test(t.text.trim()))) {
    const e = fetchExtension("httpfs", extensionRepository());
    if (e) return { error: "Extension Autoloading Error: An error occurred while trying to automatically install the required extension 'httpfs':\n" + e.replace(/^(IO|HTTP) Error: /, "") };
    S.db.httpfs = !!S.db.tryQuery("LOAD httpfs");
  }
  let q = null;
  if (QUERY_WORDS.has(first) || /^\(/.test(toks[0]?.text ?? "")) q = dec.decode(bare);
  else if (first === "CALL" && toks.length > 1) q = "FROM " + from(1);
  else if (first === "PRAGMA" && toks.length > 1 && /^[A-Za-z_][A-Za-z0-9_]*\s*$/.test(toks[1].text) && !toks.some((t) => t.type === 3 && t.text.startsWith("="))) {
    q = "FROM pragma_" + toks[1].text.trim() + (toks.length > 2 && toks[2].text.startsWith("(") ? from(2) : "()");
  }
  // (profiling on: DuckDB prints a statement's profile, so the statement only is run, and rendered here)
  const lower = dec.decode(bare).toLowerCase();
  if (/^\s*(pragma|set|reset)\b/.test(lower) && /\b(enable_profil|disable_profil|enable_profile|profiling_mode|profile_output)/.test(lower)) S.profiling = !/disable_profil|^\s*reset\b/.test(lower) && !/enable_profiling\s*=\s*(false|'?no'?)\b/.test(lower);
  if (q !== null && !S.profiling) {
    const res = queryResult(S.db, q);
    if (res) return { result: res };
  }
  let t;
  try { t = S.db.query(text); }
  catch (e) {
    if (/^Invalid Input Error: Expected \d+ parameters?, but none were supplied/.test(e.message)) return { params: true };
    return { error: e.message };
  }
  if (first === "DETACH") S.db.detached();
  const f = t.schema.fields;
  if (first === "EXPLAIN") return { result: arrowResult(t), explain: true };
  if (!f.length) return {};
  if (f.length === 1 && f[0].name === "Count" && f[0].type.typeId === 2 && f[0].type.bitWidth === 64 && !toks.some((x) => x.type === 4 && /^returning\b/i.test(x.text))) {
    if (t.numRows > 0) {
      const n = Number(t.getChildAt(0).get(0) ?? 0);
      S.changes = n; S.totalChanges += n;
    }
    return {};
  }
  const assigns = toks.some((x) => x.type === 3 && x.text.startsWith("="));
  if (f.length === 1 && f[0].name === "Success" && f[0].type.typeId === 6 && t.numRows === 0 && first !== "CHECKPOINT" && first !== "FORCE" && (first !== "PRAGMA" || assigns)) return {};
  return { result: arrowResult(t) };
}

function boxConfig() {
  let maxRows = S.maxRows, maxWidth = S.maxWidth;
  if (S.outfile && S.outfile[0] !== "|") { maxRows = Infinity; maxWidth = Infinity; }
  if (!S.stdoutConsole) maxWidth = Infinity;
  let ln = S.largeNumber;
  if (ln === LN_DEFAULT) ln = S.stdoutConsole ? LN_FOOTER : LN_NONE;
  return { maxRows: maxRows || 20, maxWidth, nullValue: S.nullValue, decimalSep: S.decimalSep, thousandSep: S.thousandSep, largeNumber: ln, columns: !!S.columns };
}
function renderResult(res, mode) {
  S.cMode = mode;
  if (mode === M.DUCKBOX) duckbox(res, boxConfig());
  else if (mode === M.TRASH) return;
  else if (isColumnar(mode)) columnarRender(res, mode);
  else rowRender(res, mode);
}

// ---------------------------------------------------------------------------------------------------------------
// Dot commands (DoMetaCommand and the metadata_commands table).
const HELP = [
  ".bail on|off             Stop after hitting an error.  Default OFF",
  ".binary on|off           Turn binary output on or off.  Default OFF",
  ".cd DIRECTORY            Change the working directory to DIRECTORY",
  ".changes on|off          Show number of rows changed by SQL",
  ".check GLOB              Fail if output since .testcase does not match",
  ".columns                 Column-wise rendering of query results",
  ".constant ?COLOR?        Sets the syntax highlighting color used for constant values",
  "   COLOR is one of:",
  "     red|green|yellow|blue|magenta|cyan|white|brightblack|brightred|brightgreen",
  "     brightyellow|brightblue|brightmagenta|brightcyan|brightwhite",
  ".constantcode ?CODE?     Sets the syntax highlighting terminal code used for constant values",
  ".databases               List names and files of attached databases",
  ".decimal_sep SEP         Sets the decimal separator used when rendering numbers. Only for duckbox mode.",
  ".dump ?TABLE?            Render database content as SQL",
  "   Options:",
  "     --preserve-rowids      Include ROWID values in the output",
  "     --newlines             Allow unescaped newline characters in output",
  "   TABLE is a LIKE pattern for the tables to dump",
  "   Additional LIKE patterns can be given in subsequent arguments",
  ".echo on|off             Turn command echo on or off",
  ".excel                   Display the output of next command in spreadsheet",
  "   --bom                   Put a UTF8 byte-order mark on intermediate file",
  ".edit                    Opens an external text editor to edit a query.",
  "   Notes:",
  "     *  The editor is read from the environment variables",
  "        DUCKDB_EDITOR, EDITOR, VISUAL in-order",
  "     * If none of these are set, the default editor is vi",
  "   * \\e can be used as an alias for .edit",
  ".exit ?CODE?             Exit this program with return-code CODE",
  ".explain ?on|off|auto?   Change the EXPLAIN formatting mode.  Default: auto",
  ".fullschema ?--indent?   Show schema and the content of sqlite_stat tables",
  ".headers on|off          Turn display of headers on or off",
  ".help ?-all? ?PATTERN?   Show help text for PATTERN",
  ".highlight [on|off]      Toggle syntax highlighting in the shell on/off",
  ".highlight_colors [element] [color]  ([bold])? Configure highlighting colors",
  ".highlight_errors [on|off] Toggle highlighting of errors in the shell on/off",
  ".highlight_results [on|off] Toggle highlighting of results in the shell on/off",
  ".import FILE TABLE       Import data from FILE into TABLE",
  "   Options:",
  "     --ascii               Use \\037 and \\036 as column and row separators",
  "     --csv                 Use , and \\n as column and row separators",
  "     --skip N              Skip the first N rows of input",
  "     -v                    \"Verbose\" - increase auxiliary output",
  "   Notes:",
  "     *  If TABLE does not exist, it is created.  The first row of input",
  "        determines the column names.",
  "     *  If neither --csv or --ascii are used, the input mode is derived",
  "        from the \".mode\" output mode",
  "     *  If FILE begins with \"|\" then it is a command that generates the",
  "        input text.",
  ".indexes ?TABLE?         Show names of indexes",
  "                           If TABLE is specified, only show indexes for",
  "                           tables matching TABLE using the LIKE operator.",
  ".keyword ?COLOR?         Sets the syntax highlighting color used for keywords",
  "   COLOR is one of:",
  "     red|green|yellow|blue|magenta|cyan|white|brightblack|brightred|brightgreen",
  "     brightyellow|brightblue|brightmagenta|brightcyan|brightwhite",
  ".keywordcode ?CODE?      Sets the syntax highlighting terminal code used for keywords",
  ".large_number_rendering all|footer|off Toggle readable rendering of large numbers (duckbox only)",
  ".log FILE|off            Turn logging on or off.  FILE can be stderr/stdout",
  ".maxrows COUNT           Sets the maximum number of rows for display (default: 40). Only for duckbox mode.",
  ".maxwidth COUNT          Sets the maximum width in characters. 0 defaults to terminal width. Only for duckbox mode.",
  ".mode MODE ?TABLE?       Set output mode",
  "   MODE is one of:",
  "     ascii     Columns/rows delimited by 0x1F and 0x1E",
  "     box       Tables using unicode box-drawing characters",
  "     csv       Comma-separated values",
  "     column    Output in columns.  (See .width)",
  "     duckbox   Tables with extensive features",
  "     html      HTML <table> code",
  "     insert    SQL insert statements for TABLE",
  "     json      Results in a JSON array",
  "     jsonlines Results in a NDJSON",
  "     latex     LaTeX tabular environment code",
  "     line      One value per line",
  "     list      Values delimited by \"|\"",
  "     markdown  Markdown table format",
  "     quote     Escape answers as for SQL",
  "     table     ASCII-art table",
  "     tabs      Tab-separated values",
  "     tcl       TCL list elements",
  "     trash     No output",
  ".nullvalue STRING        Use STRING in place of NULL values",
  ".once ?OPTIONS? ?FILE?   Output for the next SQL command only to FILE",
  "     If FILE begins with '|' then open as a pipe",
  "       --bom  Put a UTF8 byte-order mark at the beginning",
  "       -e     Send output to the system text editor",
  "       -x     Send output as CSV to a spreadsheet (same as \".excel\")",
  ".open ?OPTIONS? ?FILE?   Close existing database and reopen FILE",
  "     Options:",
  "        --new           Initialize FILE to an empty database",
  "        --nofollow      Do not follow symbolic links",
  "        --readonly      Open FILE readonly",
  ".output ?FILE?           Send output to FILE or stdout if FILE is omitted",
  "   If FILE begins with '|' then open it as a pipe.",
  "   Options:",
  "     --bom                 Prefix output with a UTF8 byte-order mark",
  "     -e                    Send output to the system text editor",
  "     -x                    Send output as CSV to a spreadsheet",
  ".print STRING...         Print literal STRING",
  ".prompt MAIN CONTINUE    Replace the standard prompts",
  ".quit                    Exit this program",
  ".read FILE               Read input from FILE",
  ".rows                    Row-wise rendering of query results (default)",
  ".safe_mode               Enable safe-mode",
  ".schema ?PATTERN?        Show the CREATE statements matching PATTERN",
  "     Options:",
  "         --indent            Try to pretty-print the schema",
  ".separator COL ?ROW?     Change the column and row separators",
  ".shell CMD ARGS...       Run CMD ARGS... in a system shell",
  ".show                    Show the current values for various settings",
  ".system CMD ARGS...      Run CMD ARGS... in a system shell",
  ".tables ?TABLE?          List names of tables matching LIKE pattern TABLE",
  ".testcase NAME           Begin redirecting output to 'testcase-out.txt'",
  ".thousand_sep SEP        Sets the thousand separator used when rendering numbers. Only for duckbox mode.",
  ".timer on|off            Turn SQL timer on or off",
  ".width NUM1 NUM2 ...     Set minimum column widths for columnar output",
  "     Negative values right-justify",
];
const reEscape = (c) => c.replace(/[.*+?^\${}()|[\]\\]/g, "\\$&");
// sqlite3_strglob (*, ?, [...]) and sqlite3_strlike (%, _; case-insensitive for ASCII)
function globMatch(pat, s) {
  let re = "^";
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i];
    if (c === "*") re += "[\\s\\S]*";
    else if (c === "?") re += "[\\s\\S]";
    else if (c === "[") {
      const j = pat.indexOf("]", i + 2);
      if (j < 0) re += "\\[";
      else { let cls = pat.slice(i + 1, j); const neg = cls[0] === "^"; if (neg) cls = cls.slice(1); re += "[" + (neg ? "^" : "") + cls.replace(/[\\\]]/g, "\\$&") + "]"; i = j; }
    } else re += reEscape(c);
  }
  return new RegExp(re + "$").test(s);
}
function likeMatch(pat, s) {
  let re = "^";
  for (const c of pat) re += c === "%" ? "[\\s\\S]*" : c === "_" ? "[\\s\\S]" : reEscape(c);
  return new RegExp(re + "$", "i").test(s);
}
function showHelp(pattern) {
  let n = 0;
  if (pattern === null || pattern[0] === "0" || ["-a", "-all", "--all"].includes(pattern)) {
    for (const h of HELP) if (h[0] === "." || pattern) { print(h + "\n"); n++; }
    return n;
  }
  let j = 0;
  for (let i = 0; i < HELP.length; i++) if (globMatch("." + pattern + "*", HELP[i])) { print(HELP[i] + "\n"); j = i + 1; n++; }
  if (n) {
    if (n === 1) while (j < HELP.length - 1 && HELP[j][0] !== ".") { print(HELP[j] + "\n"); j++; }
    return n;
  }
  for (let i = 0; i < HELP.length; i++) {
    if (HELP[i][0] === ".") j = i;
    if (likeMatch("%" + pattern + "%", HELP[i])) {
      print(HELP[j] + "\n");
      while (j < HELP.length - 1 && HELP[j + 1][0] !== ".") { j++; print(HELP[j] + "\n"); }
      i = j; n++;
    }
  }
  return n;
}
function integerValue(z) {
  let neg = false, v = 0n, i = 0;
  if (z[0] === "-") { neg = true; i++; } else if (z[0] === "+") i++;
  if (z[i] === "0" && z[i + 1] === "x") { i += 2; while (i < z.length && /[0-9a-fA-F]/.test(z[i])) v = v * 16n + BigInt(parseInt(z[i++], 16)); }
  else while (i < z.length && z[i] >= "0" && z[i] <= "9") v = v * 10n + BigInt(z.charCodeAt(i++) - 48);
  const mult = { kib: 1024n, mib: 1048576n, gib: 1073741824n, kb: 1000n, mb: 1000000n, gb: 1000000000n, k: 1000n, m: 1000000n, g: 1000000000n }[z.slice(i).toLowerCase()];
  if (mult) v *= mult;
  return Number(BigInt.asIntN(64, neg ? -v : v));
}
function booleanValue(z) {
  if (/^(0x[0-9a-fA-F]*|[0-9]+)$/.test(z) && z !== "0x") return (integerValue(z) & 0xffffffff) !== 0;
  if (/^(on|yes)$/i.test(z)) return true;
  if (/^(off|no)$/i.test(z)) return false;
  eprint('ERROR: Not a boolean value: "' + z + '". Assuming "no".\n');
  return false;
}
function resolveBackslashes(z) {
  if (!z.includes("\\")) return z;
  let out = "";
  for (let i = 0; i < z.length; i++) {
    let c = z[i];
    if (c === "\\" && i + 1 < z.length) {
      c = z[++i];
      const m = { a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r", '"': '"', "'": "'", "\\": "\\" }[c];
      if (m !== undefined) c = m;
      else if (c >= "0" && c <= "7") {
        let v = c.charCodeAt(0) - 48;
        if (z[i + 1] >= "0" && z[i + 1] <= "7") { v = v * 8 + z.charCodeAt(++i) - 48; if (z[i + 1] >= "0" && z[i + 1] <= "7") v = v * 8 + z.charCodeAt(++i) - 48; }
        c = String.fromCharCode(v & 0xff);
      }
    }
    out += c;
  }
  return out;
}
function parseMetaLine(line) {
  const args = [];
  let h = 1;
  const sp = (c) => c === " " || (c >= "\t" && c <= "\r");
  while (h < line.length && args.length < 51) {
    while (h < line.length && sp(line[h])) h++;
    if (h >= line.length) break;
    if (line[h] === "'" || line[h] === '"') {
      const delim = line[h++];
      let a = "";
      while (h < line.length && line[h] !== delim) {
        if (line[h] === "\\" && delim === '"' && h + 1 < line.length) a += line[h++];
        a += line[h++];
      }
      if (line[h] === delim) h++;
      args.push(delim === '"' ? resolveBackslashes(a) : a);
    } else {
      let a = "";
      while (h < line.length && !sp(line[h])) a += line[h++];
      if (h < line.length) h++;
      args.push(resolveBackslashes(a));
    }
  }
  return args;
}

function setOutputMode(m, tbl) {
  const c = m[0], pre = (full) => full.startsWith(m);
  if (tbl !== undefined && !(c === "i" && pre("insert"))) { eprint("TABLE argument can only be used with .mode insert"); return false; }
  if (c === "l" && m.length > 2 && pre("lines")) { S.mode = M.LINE; S.rowSep = "\n"; }
  else if (c === "c" && pre("columns")) { S.mode = M.COLUMN; if (!S.headerSet) S.showHeader = true; S.rowSep = "\n"; }
  else if (c === "l" && m.length > 2 && pre("list")) { S.mode = M.LIST; S.colSep = "|"; S.rowSep = "\n"; }
  else if (c === "h" && pre("html")) S.mode = M.HTML;
  else if (c === "t" && pre("tcl")) { S.mode = M.TCL; S.colSep = " "; S.rowSep = "\n"; }
  else if (c === "c" && pre("csv")) { S.mode = M.CSV; S.colSep = ","; S.rowSep = "\r\n"; }
  else if (c === "t" && pre("tabs")) { S.mode = M.LIST; S.colSep = "\t"; }
  else if (c === "i" && pre("insert")) { S.mode = M.INSERT; setTableName(tbl ?? "table"); }
  else if (c === "q" && pre("quote")) { S.mode = M.QUOTE; S.colSep = ","; S.rowSep = "\n"; }
  else if (c === "a" && pre("ascii")) { S.mode = M.ASCII; S.colSep = "\x1f"; S.rowSep = "\x1e"; }
  else if (c === "m" && pre("markdown")) S.mode = M.MARKDOWN;
  else if (c === "t" && pre("table")) S.mode = M.TABLE;
  else if (c === "b" && pre("box")) S.mode = M.BOX;
  else if (c === "d" && pre("duckbox")) S.mode = M.DUCKBOX;
  else if (c === "j" && pre("json")) S.mode = M.JSON;
  else if (c === "l" && pre("latex")) S.mode = M.LATEX;
  else if (c === "t" && pre("trash")) S.mode = M.TRASH;
  else if (c === "j" && pre("jsonlines")) S.mode = M.JSONLINES;
  else { eprint("Error: mode should be one of: ascii box column csv duckbox html insert json jsonlines latex line list markdown quote table tabs tcl trash \n"); return false; }
  S.cMode = S.mode;
  return true;
}

// .output and .once: a file (or stdout, stderr), or a pipe to a command (its input written when the output ends)
class PipeOut { constructor() { this.parts = []; } write(s) { this.parts.push(typeof s === "string" ? utf8(s) : s); } flush() {} data() { return Buffer.concat(this.parts); } close() {} }
function resetOutput() {
  if (S.out !== stdout) {
    if (S.outPipe) { stdout.flush(); try { execSync(S.outfile.slice(1), { input: S.out.data(), stdio: ["pipe", "inherit", "inherit"] }); } catch {} }
    else S.out.close();
  }
  S.out = stdout; S.outfile = ""; S.outPipe = false;
  S.stdoutConsole = stdout.tty;
}
function setOutputFile(args, kind) {
  if (S.safe) { eprint(".output/.once/.excel cannot be used in -safe mode\n"); return false; }
  let file = null, bom = false;
  for (let i = 1; i < args.length; i++) {
    let z = args[i];
    if (z[0] === "-") {
      if (z[1] === "-") z = z.slice(1);
      if (z === "-bom") bom = true;
      else if (kind !== "e" && (z === "-x" || z === "-e")) { eprint("Error: .output's -x and -e (a spreadsheet, an editor) are not supported\n"); return false; }
      else { print('ERROR: unknown option: "' + args[i] + '".  Usage:\n'); showHelp(args[0]); return false; }
    } else if (file === null) file = z;
    else { print('ERROR: extra parameter: "' + args[i] + '".  Usage:\n'); showHelp(args[0]); return false; }
  }
  if (kind === "e") { eprint("Error: .excel (a spreadsheet) is not supported\n"); return false; }
  if (file === null) file = "stdout";
  S.outCount = kind === "o" ? 2 : 0;
  resetOutput();
  if (file[0] === "|") { S.out = new PipeOut(); S.outPipe = true; if (bom) S.out.write("\ufeff"); }
  else if (file === "stdout") { if (bom) S.out.write("\ufeff"); }
  else if (file === "stderr") { S.out = { write: (s) => errOut.write(typeof s === "string" ? s : dec.decode(s)), flush() {}, close() {} }; if (bom) S.out.write("\ufeff"); }
  else if (file === "off") return false;
  else {
    let fd;
    try { fd = openSync(file, "w"); } catch { eprint('Error: cannot open "' + file + '"\n'); eprint('Error: cannot write to "' + file + '"\n'); return false; }
    S.out = new Out(fd);
    if (bom) S.out.write("\ufeff");
  }
  S.outfile = file;
  S.stdoutConsole = false;
  return true;
}

// .tables (DisplayEntries 't') and .indexes ('i')
function displayEntries(args, type) {
  openDB(false);
  if (args.length > 2) return "usage";
  const pattern = args.length > 1 ? args[1] : "%";
  let schema = "", table = pattern;
  const comps = splitQualified(pattern);
  if (comps && comps.length >= 2) { schema = comps[0]; table = comps[1] || "%"; }
  let sql;
  if (type === "t") {
    const sf = schema ? "  WHERE schema_name LIKE " + sqlString(schema) : "";
    sql = "WITH all_objects AS (  SELECT schema_name, table_name as name FROM duckdb_tables" + sf + "  UNION ALL  SELECT schema_name, view_name as name FROM duckdb_views" + sf + "),name_counts AS (  SELECT name, COUNT(*) as count FROM all_objects  GROUP BY name),disambiguated AS (  SELECT    CASE      WHEN nc.count > 1 THEN ao.schema_name || '.' || ao.name      ELSE ao.name    END as display_name  FROM all_objects ao  JOIN name_counts nc ON ao.name = nc.name  WHERE ao.name LIKE " + sqlString(schema ? table : pattern) + ")SELECT DISTINCT display_name FROM disambiguated ORDER BY display_name";
  } else sql = "SELECT name FROM sqlite_schema  WHERE type='index'   AND tbl_name LIKE " + sqlString(args.length > 1 ? args[1] : "%") + " ORDER BY 1";
  let t;
  try { t = S.db.query(sql); } catch (e) { eprint(e.message + "\n"); return "fail"; }
  const names = column(t, 0).map((x) => x ?? "");
  if (names.length) {
    const maxlen = Math.max(...names.map(blen));
    const nPrintCol = Math.max(1, Math.floor(80 / (maxlen + 2)));
    const nPrintRow = Math.ceil(names.length / nPrintCol);
    for (let i = 0; i < nPrintRow; i++) {
      let line = "";
      for (let j = i; j < names.length; j += nPrintRow) line += (j < nPrintRow ? "" : "  ") + names[j] + " ".repeat(Math.max(0, maxlen - blen(names[j])));
      print(line + "\n");
    }
  }
  return "ok";
}
// QualifiedName::ParseComponents: a.b, "a.b".c (null when it cannot be parsed)
function splitQualified(s) {
  const out = [];
  let cur = "", i = 0, quoted = false;
  for (; i < s.length; i++) {
    const c = s[i];
    if (quoted) { if (c === '"') { if (s[i + 1] === '"') { cur += '"'; i++; } else quoted = false; } else cur += c; }
    else if (c === '"') quoted = true;
    else if (c === ".") { out.push(cur); cur = ""; }
    else cur += c;
  }
  if (quoted) return null;
  out.push(cur);
  return out;
}

// .dump: the tables' CREATE statements and their rows as INSERTs, then the indexes and views
const schemaLine = (z) => globMatch("CREATE TABLE ['\"]*", z) ? "CREATE TABLE IF NOT EXISTS " + z.slice(13) : z;
// an internal query's rows, rendered as sqlite3_exec with the shell's callback renders them (a row renderer)
function execRows(sql, mode, opts = {}) {
  let res;
  try { res = arrowResult(S.db.query(sql)); } catch (e) { return e.message; }
  const saved = { showHeader: S.showHeader, colSep: S.colSep };
  if (opts.noHeader) S.showHeader = false;
  if (opts.colSep !== undefined) S.colSep = opts.colSep;
  try { rowRender(res, mode); } finally { S.showHeader = saved.showHeader; S.colSep = saved.colSep; }
  return null;
}
function dumpTables(args) {
  const savedHeader = S.showHeader, savedNewlines = S.newlines, savedEcho = S.echo;
  S.newlines = false; S.echo = false;
  let like = null;
  for (let i = 1; i < args.length; i++) {
    if (args[i][0] === "-") {
      let z = args[i].slice(1);
      if (z[0] === "-") z = z.slice(1);
      if (z === "newlines") S.newlines = true;
      else { eprint('Unknown option "' + args[i] + '" on ".dump"\n'); S.newlines = savedNewlines; S.echo = savedEcho; return "fail"; }
    } else like = (like ? like + " OR " : "") + "name LIKE " + sqlString(args[i]) + " ESCAPE '\\'";
  }
  openDB(false);
  print("BEGIN TRANSACTION;\n");
  S.showHeader = false;
  let nErr = 0;
  const where = like ?? "true";
  let tables = [];
  try { tables = arrowResult(S.db.query("SELECT name, type, sql FROM sqlite_schema WHERE (" + where + ") AND type=='table'  AND sql NOT NULL ORDER BY tbl_name='sqlite_sequence'")).rows; } catch { tables = []; }
  for (const [name, type, sql] of tables) {
    if (name === "sqlite_sequence") print("DELETE FROM sqlite_sequence;\n");
    else if (globMatch("sqlite_stat?", name)) print("ANALYZE sqlite_schema;\n");
    else if (name.startsWith("sqlite_")) continue;
    else print(schemaLine(sql) + ";\n");
    if (type !== "table") continue;
    let cols;
    try { cols = column(S.db.query("PRAGMA table_info=" + sqlString(name)), 1); } catch { nErr++; continue; }
    const q = quoteChar(name), table = q ? q + name.replaceAll(q, q + q) + q : name;
    const select = "SELECT " + cols.map((c) => { const k = quoteChar(c); return k ? k + c.replaceAll(k, k + k) + k : c; }).join(",") + " FROM " + table;
    const savedDest = S.destTable, savedMode = S.mode;
    S.destTable = table; S.mode = S.cMode = M.INSERT;
    const r = executeSQL(select);
    S.destTable = savedDest; S.mode = savedMode;
    if (r.rc) nErr++;
  }
  let rest = [];
  try { rest = column(S.db.query("SELECT sql FROM sqlite_schema WHERE (" + where + ") AND sql NOT NULL  AND type IN ('index','trigger','view')"), 0); } catch { nErr++; }
  for (const z of rest) print((z ?? "") + (/--/.test(z ?? "") ? "\n;\n" : ";\n"));
  print(nErr ? "ROLLBACK; -- due to errors\n" : "COMMIT;\n");
  S.showHeader = savedHeader; S.newlines = savedNewlines; S.echo = savedEcho;
  return "ok";
}

// .schema
function displaySchemas(args) {
  openDB(false);
  let pretty = false, debug = false, name = null;
  for (let i = 1; i < args.length; i++) {
    const a = args[i].replace(/^--?/, "");
    if (args[i][0] === "-" && a === "indent") pretty = true;
    else if (args[i][0] === "-" && a === "debug") debug = true;
    else if (name === null) name = args[i];
    else { eprint("Usage: .schema ?--indent? ?LIKE-PATTERN?\n"); return "fail"; }
  }
  let sel = "SELECT sql FROM sqlite_master WHERE ";
  if (name !== null) {
    const glob = /[*?[]/.test(name);
    sel += (name.includes(".") ? "lower(printf('%s.%s',sname,tbl_name))" : "lower(tbl_name)") + (glob ? " GLOB " : " LIKE ") + sqlString(name) + (glob ? "" : " ESCAPE '\\' ") + " AND ";
  }
  sel += "type!='meta' AND sql IS NOT NULL ORDER BY name";
  if (debug) { print("SQL: " + sel + ";\n"); return "ok"; }
  let rows;
  try { rows = column(S.db.query(sel), 0); } catch (e) { eprint(e.message + "\n"); return "fail"; }
  for (const z of rows) if (z !== null) print(pretty ? prettySchema(z) : schemaLine(z) + "\n");
  return "ok";
}
function prettySchema(z0) { // ModePrettyRenderer
  if (likeMatch("CREATE VIEW%", z0) || likeMatch("CREATE TRIG%", z0)) return z0 + ";\n";
  const sp = (c) => c === " " || (c >= "\t" && c <= "\r");
  let z = "", i = 0;
  while (i < z0.length && sp(z0[i])) i++;
  for (; i < z0.length; i++) {
    const c = z0[i];
    if (sp(c)) {
      if (z.endsWith("\r")) z = z.slice(0, -1) + "\n";
      if (sp(z[z.length - 1] ?? "") || z.endsWith("(")) continue;
    } else if ((c === "(" || c === ")") && z.length > 0 && sp(z[z.length - 1])) z = z.slice(0, -1);
    z += c;
  }
  z = z.replace(/[ \t\n\v\f\r]+$/, "");
  let out = "";
  if (blen(z) >= 79) {
    let cur = "", nParen = 0, cEnd = "", nLine = 0;
    const wsToEol = (k) => { for (; k < z.length; k++) { if (z[k] === "\n") return true; if (sp(z[k])) continue; if (z[k] === "-" && z[k + 1] === "-") return true; return false; } return true; };
    for (let k = 0; k < z.length; k++) {
      const c = z[k];
      if (c === cEnd) cEnd = "";
      else if (c === '"' || c === "'" || c === "\x60") cEnd = c;
      else if (c === "[") cEnd = "]";
      else if (c === "-" && z[k + 1] === "-") cEnd = "\n";
      else if (c === "(") nParen++;
      else if (c === ")") { nParen--; if (nLine > 0 && nParen === 0 && cur.length > 0) { out += schemaLine(cur) + "\n"; cur = ""; } }
      cur += c;
      if (nParen === 1 && cEnd === "" && (c === "(" || c === "\n" || (c === "," && !wsToEol(k + 1)))) {
        if (c === "\n") cur = cur.slice(0, -1);
        out += schemaLine(cur) + "\n  "; cur = ""; nLine++;
        while (k + 1 < z.length && sp(z[k + 1])) k++;
      }
    }
    z = cur;
  }
  return out + schemaLine(z) + ";\n";
}

// .import FILE TABLE: rows of CSV (RFC 4180, or the output mode's separators) or ASCII-delimited text, inserted one
// at a time; TABLE created (its columns TEXT, named by the first row) when it does not exist.
function importData(args) {
  if (S.safe) { eprint(".import cannot be used in -safe mode\n"); return "fail"; }
  let table = null, file = null, verbose = 0, skip = 0, useOutputMode = true, ascii = S.mode === M.ASCII, colSep = 0, rowSep = 0;
  for (let i = 1; i < args.length; i++) {
    let z = args[i];
    if (z[0] === "-" && z[1] === "-") z = z.slice(1);
    if (z[0] !== "-") {
      if (file === null) file = z; else if (table === null) table = z;
      else { print('ERROR: extra argument: "' + z + '".  Usage:\n'); showHelp("import"); return "fail"; }
    } else if (z === "-v") verbose++;
    else if (z === "-skip" && i < args.length - 1) skip = integerValue(args[++i]);
    else if (z === "-ascii") { colSep = 0x1f; rowSep = 0x1e; ascii = true; useOutputMode = false; }
    else if (z === "-csv") { colSep = 44; rowSep = 10; ascii = false; useOutputMode = false; }
    else { print('ERROR: unknown option: "' + z + '".  Usage:\n'); showHelp("import"); return "fail"; }
  }
  if (table === null) { print("ERROR: missing " + (file === null ? "FILE" : "TABLE") + " argument. Usage:\n"); showHelp("import"); return "fail"; }
  openDB(false);
  if (useOutputMode) {
    const cs = utf8(S.colSep);
    if (!cs.length) { eprint("Error: non-null column separator required for import\n"); return "fail"; }
    if (cs.length > 1) { eprint("Error: multi-character column separators not allowed for import\n"); return "fail"; }
    if (!S.rowSep.length) { eprint("Error: non-null row separator required for import\n"); return "fail"; }
    if (S.mode === M.CSV && S.rowSep === "\r\n") S.rowSep = "\n";
    const rs = utf8(S.rowSep);
    if (rs.length > 1) { eprint("Error: multi-character row separators not allowed for import\n"); return "fail"; }
    colSep = cs[0]; rowSep = rs[0];
  }
  let data, name = file;
  try {
    if (file[0] === "|") { data = execSync(file.slice(1), { stdio: ["ignore", "pipe", "inherit"] }); name = "<pipe>"; }
    else data = readFileSync(file);
  } catch { eprint('Error: cannot open "' + file + '"\n'); return "fail"; }
  const p = { pos: 0, nLine: 1, term: -1, notFirst: false };
  const getc = () => p.pos < data.length ? data[p.pos++] : -1;
  const readField = () => {
    let c = getc();
    if (c < 0) { p.term = -1; return null; }
    const z = [];
    if (ascii) {
      while (c >= 0 && c !== colSep && c !== rowSep) { z.push(c); c = getc(); }
      if (c === rowSep) p.nLine++;
      p.term = c;
      return dec.decode(Uint8Array.from(z));
    }
    if (c === 34) {
      let pc = 0, ppc = 0;
      const startLine = p.nLine;
      for (;;) {
        c = getc();
        if (c === rowSep) p.nLine++;
        if (c === 34 && pc === 34) { pc = 0; continue; }
        if ((c === colSep && pc === 34) || (c === rowSep && pc === 34) || (c === rowSep && pc === 13 && ppc === 34) || (c < 0 && pc === 34)) {
          let last;
          do { last = z.pop(); } while (last !== 34 && z.length);
          p.term = c;
          break;
        }
        if (pc === 34 && c !== 13) eprint(name + ":" + p.nLine + ': unescaped " character\n');
        if (c < 0) { eprint(name + ":" + startLine + ': unterminated "-quoted field\n'); p.term = c; break; }
        z.push(c); ppc = pc; pc = c;
      }
    } else {
      if (c === 0xef && !p.notFirst && data[p.pos] === 0xbb && data[p.pos + 1] === 0xbf) { p.pos += 2; p.notFirst = true; return readField(); }
      while (c >= 0 && c !== colSep && c !== rowSep) { z.push(c); c = getc(); }
      if (c === rowSep) { p.nLine++; if (z.length && z[z.length - 1] === 13) z.pop(); }
      p.term = c;
    }
    p.notFirst = true;
    return dec.decode(Uint8Array.from(z));
  };
  if (verbose >= 2 || (verbose >= 1 && useOutputMode)) print("Column separator " + cString(String.fromCharCode(colSep)) + ", row separator " + cString(String.fromCharCode(rowSep)) + "\n");
  while (skip-- > 0) { while (readField() !== null && p.term === colSep); }
  const probe = () => { try { return S.db.query("DESCRIBE SELECT * FROM " + table).numRows; } catch (e) { return e; } };
  let nCol = probe();
  if (nCol instanceof Error && globMatch("Catalog Error: Table with name *", nCol.message)) {
    let create = "CREATE TABLE " + table, sep = "(", f;
    while ((f = readField()) !== null) { create += sep + "\n  " + ident(f) + " TEXT"; sep = ","; if (p.term !== colSep) break; }
    if (sep === "(") { eprint(name + ": empty file\n"); return "fail"; }
    create += "\n)";
    if (verbose >= 1) print(create + "\n");
    try { S.db.query(create); } catch (e) { eprint("CREATE TABLE " + table + "(...) failed: " + e.message + "\n"); return "fail"; }
    nCol = probe();
  }
  if (nCol instanceof Error) { eprint(nCol.message + "\n"); return "fail"; }
  if (nCol === 0) return "ok";
  const ins = "INSERT INTO " + ident(table) + " VALUES(" + Array(nCol).fill("?").join(",") + ")";
  if (verbose >= 2) print("Insert using: " + ins + "\n");
  let stmt;
  try { stmt = S.db.conn.prepare(ins); } catch (e) { eprint(errorText(e) + "\n"); return "fail"; }
  let began = false;
  try { S.db.conn.query("BEGIN"); began = true; } catch {}
  let nRow = 0, nErr = 0;
  do {
    const startLine = p.nLine, vals = [];
    let i;
    for (i = 0; i < nCol; i++) {
      const z = readField();
      if (z === null && i === 0) break;
      if (S.mode === M.ASCII && (z === null || z === "") && i === 0) break;
      vals[i] = z;
      if (i < nCol - 1 && p.term !== colSep) {
        eprint(name + ":" + startLine + ": expected " + nCol + " columns but found " + (i + 1) + " - filling the rest with NULL\n");
        i += 2;
        while (i <= nCol) { vals[i - 1] = null; i++; }
      }
    }
    if (p.term === colSep) {
      do { readField(); i++; } while (p.term === colSep);
      eprint(name + ":" + startLine + ": expected " + nCol + " columns but found " + i + " - extras ignored\n");
    }
    if (i >= nCol) {
      try { stmt.query(...Array.from({ length: nCol }, (_, k) => vals[k] ?? null)); nRow++; }
      catch (e) { eprint(name + ":" + startLine + ": INSERT failed: " + errorText(e) + "\n"); nErr++; }
    }
  } while (p.term !== -1);
  try { stmt.close(); } catch {}
  if (began) { try { S.db.conn.query("COMMIT"); } catch {} }
  S.db.afterStatement();
  if (verbose > 0) print("Added " + nRow + " rows with " + nErr + " errors using " + (p.nLine - 1) + " lines of input\n");
  return "ok";
}

// The commands: [name, argument count (0: any), handler, usage, match size]; a handler returns "ok", "fail", "exit"
// or "usage".
const COLORS = ["red", "green", "yellow", "blue", "magenta", "cyan", "white", "brightblack", "brightred", "brightgreen", "brightyellow", "brightblue", "brightmagenta", "brightcyan", "brightwhite"];
const setSep = (args, name, key) => {
  if (args.length === 1) { print("current " + name + " separator: " + (S[key] || "\0") + "\n"); return "ok"; }
  if (args.length !== 2) return "usage";
  if (args[1] === "space") S[key] = " ";
  else if (args[1] === "none") S[key] = "";
  else if (blen(args[1]) !== 1) { eprint("." + name + "_sep SEP must be one byte, \"space\" or \"none\"\n"); return "fail"; }
  else S[key] = args[1];
  return "ok";
};
const COMMANDS = [
  ["backup", 0, null, "?DB? FILE", 3],
  ["bail", 2, (a) => { S.bail = booleanValue(a[1]); return "ok"; }, "on|off", 3],
  ["binary", 2, (a) => { booleanValue(a[1]); return "ok"; }, "on|off", 3],
  ["cd", 2, (a) => {
    if (S.safe) { eprint(".cd cannot be used in -safe mode\n"); return "fail"; }
    try { process.chdir(a[1]); process.env.PWD = process.cwd(); return "ok"; } catch { eprint('Cannot change to directory "' + a[1] + '"\n'); return "fail"; }
  }, "DIRECTORY", 0],
  ["changes", 2, (a) => { S.countChanges = booleanValue(a[1]); return "ok"; }, "on|off", 3],
  ["columns", 1, () => { S.columns = 1; return "ok"; }, "", 0],
  ["decimal_sep", 0, (a) => setSep(a, "decimal", "decimalSep"), "SEP", 3],
  ["databases", 1, () => {
    openDB(false);
    const e = execRows("SELECT name, file FROM pragma_database_list", M.LIST, { noHeader: true, colSep: ": " });
    if (e) { eprint(e + "\n"); return "fail"; }
    return "ok";
  }, "", 2],
  ["dump", 0, dumpTables, "?TABLE?", 0],
  ["echo", 2, (a) => { S.echo = booleanValue(a[1]); return "ok"; }, "on|off", 3],
  ["excel", 0, (a) => setOutputFile(a, "e") ? "ok" : "fail", "", 0],
  ["exit", 0, (a) => {
    if (a.length > 2) return "usage";
    const rc = a.length > 1 ? integerValue(a[1]) : 0;
    if (rc !== 0) throw new ExitNow(rc);
    return "exit";
  }, "?CODE?", 0],
  ["fullschema", 0, null, "", 0],
  ["headers", 2, (a) => { S.showHeader = booleanValue(a[1]); S.headerSet = true; return "ok"; }, "on|off", 0],
  ["help", 0, (a) => { if (a.length >= 2) { if (showHelp(a[1]) === 0) print("Nothing matches '" + a[1] + "'\n"); } else showHelp(null); return "ok"; }, "?-all? ?PATTERN?", 0],
  ["highlight_colors", 0, (a) => a.length < 3 || a.length > 4 ? "usage" : "ok", "[element] [color] ([bold])?", 0],
  ["highlight_errors", 2, (a) => { booleanValue(a[1]); return "ok"; }, "on|off", 0],
  ["highlight_results", 2, (a) => { booleanValue(a[1]); return "ok"; }, "on|off", 0],
  ["import", 0, importData, "FILE TABLE", 0],
  ["indexes", 0, (a) => displayEntries(a, "i"), "?TABLE?", 0],
  ["indices", 0, (a) => displayEntries(a, "i"), "?TABLE?", 0],
  ["large_number_rendering", 2, (a) => {
    if (a[1] === "all") S.largeNumber = LN_ALL;
    else if (a[1] === "footer") S.largeNumber = LN_FOOTER;
    else S.largeNumber = booleanValue(a[1]) ? LN_DEFAULT : LN_NONE;
    return "ok";
  }, "all|footer|off", 0],
  ["log", 2, (a) => { if (S.safe) { eprint(".log cannot be used in -safe mode\n"); return "fail"; } if (!["stdout", "stderr", "off"].includes(a[1])) { try { closeSync(openSync(a[1], "w")); } catch { eprint('Error: cannot open "' + a[1] + '"\n'); } } return "ok"; }, "FILE|off", 0],
  ["maxrows", 0, (a) => { if (a.length > 2) return "usage"; if (a.length === 1) print("current max rows: " + S.maxRows + "\n"); else S.maxRows = Math.max(0, integerValue(a[1])); return "ok"; }, "COUNT", 0],
  ["maxwidth", 0, (a) => { if (a.length > 2) return "usage"; if (a.length === 1) print("current max rows: " + S.maxWidth + "\n"); else S.maxWidth = Math.max(0, integerValue(a[1])); return "ok"; }, "COUNT", 0],
  ["mode", 0, (a) => {
    if (a.length > 3) return "usage";
    if (a.length === 1) { print("current output mode: " + MODES[S.mode] + "\n"); return "ok"; }
    return setOutputMode(a[1], a.length > 2 ? a[2] : undefined) ? "ok" : "fail";
  }, "MODE ?TABLE?", 0],
  ["nullvalue", 2, (a) => { S.nullValue = a[1]; return "ok"; }, "STRING", 0],
  ["open", 0, openDatabase, "?OPTIONS? ?FILE?", 2],
  ["once", 0, (a) => setOutputFile(a, "o") ? "ok" : "fail", "?FILE?", 0],
  ["output", 0, (a) => setOutputFile(a, "") ? "ok" : "fail", "?FILE?", 0],
  ["print", 0, (a) => { print(a.slice(1).join(" ") + "\n"); return "ok"; }, "STRING...", 3],
  ["prompt", 0, (a) => { if (a.length >= 2) S.mainPrompt = a[1].slice(0, 19); if (a.length >= 3) S.continuePrompt = a[2].slice(0, 19); return "ok"; }, "MAIN CONTINUE", 0],
  ["quit", 0, () => "exit", "", 0],
  ["read", 2, (a) => {
    if (S.safe) { eprint(".read cannot be used in -safe mode\n"); return "fail"; }
    let text;
    try { if (!statSync(a[1]).isFile()) throw new Error(); text = readFileSync(a[1]); } catch { eprint('Error: cannot open "' + a[1] + '"\n'); return "fail"; }
    return processInput(new LineReader(text), false).errors === 0 ? "ok" : "fail";
  }, "FILE", 3],
  ["rows", 1, () => { S.columns = 0; return "ok"; }, "", 0],
  ["restore", 0, null, "", 3],
  ["save", 0, null, "?DB? FILE", 3],
  ["safe_mode", 0, () => { S.safe = true; S.db?.tryQuery("SET enable_external_access=false"); return "ok"; }, "", 0],
  ["separator", 0, (a) => { if (a.length < 2 || a.length > 3) return "usage"; S.colSep = a[1]; if (a.length >= 3) S.rowSep = a[2]; return "ok"; }, "COL ?ROW?", 0],
  ["schema", 0, displaySchemas, "?PATTERN?", 0],
  ["shell", 0, runShell, "CMD ARGS...", 0],
  ["show", 1, () => {
    const l = (k, v) => print(k.slice(0, 12).padStart(12) + ": " + v + "\n");
    l("echo", S.echo ? "on" : "off"); l("headers", S.showHeader ? "on" : "off"); l("mode", MODES[S.mode]);
    l("nullvalue", cString(S.nullValue)); l("output", S.outfile || "stdout"); l("colseparator", cString(S.colSep));
    l("rowseparator", cString(S.rowSep)); l("width", S.colWidth.map((w) => w + " ").join("")); l("filename", S.dbFile);
    return "ok";
  }, "", 0],
  ["system", 0, runShell, "CMD ARGS...", 0],
  ["tables", 0, (a) => displayEntries(a, "t"), "?TABLE?", 2],
  ["thousand_sep", 0, (a) => setSep(a, "thousand", "thousandSep"), "SEP", 4],
  ["timeout", 0, null, "", 5],
  ["timer", 2, (a) => { S.timer = booleanValue(a[1]); return "ok"; }, "on|off", 0],
  ["ui_command", 0, () => "ok", "[command]", 0],
  ["version", 1, () => { print("DuckDB " + VERSION + " (" + CODENAME + ") " + SOURCE_ID + "\n" + "clang-" + "wasm" + "\n"); return "ok"; }, "", 0],
  ["width", 0, (a) => { S.colWidth = a.slice(1).map(integerValue); return "ok"; }, "NUM1 NUM2 ...", 0],
];
function runShell(a) {
  if (S.safe) { eprint(".sh/.system cannot be used in -safe mode\n"); return "fail"; }
  if (a.length < 2) return "usage";
  const cmd = a.slice(1).map((x) => x.includes(" ") ? '"' + x + '"' : x).join(" ");
  stdout.flush();
  try { execSync(cmd, { stdio: "inherit" }); } catch (e) { eprint("System command returns " + (e.status !== null && e.status !== undefined ? e.status << 8 : 256) + "\n"); }
  return "ok";
}
function openDatabase(a) {
  if (S.safe) { eprint(".open cannot be used in -safe mode\n"); return "fail"; }
  if (S.db) { closeDB(); }
  S.dbFile = ""; S.readonly = false;
  let i = 1, isNew = false;
  for (; i < a.length && a[i][0] === "-"; i++) {
    const z = a[i].replace(/^--?/, "");
    if (z === "new") isNew = true;
    else if (z === "readonly") S.readonly = true;
    else if (z === "nofollow") {}
    else { eprint("unknown option: " + a[i] + "\n"); return "fail"; }
  }
  if (i < a.length) {
    const f = a[i];
    if (isNew) { try { require("node:fs").unlinkSync(f); } catch {} }
    S.dbFile = f;
    openDB(true);
  }
  if (!S.db) { S.dbFile = ""; openDB(false); }
  return "ok";
}
function linenoiseOption(a) {
  const c = a[0], onoff = a.length === 2 && ["on", "off", "0", "1"].includes(a[1]);
  if (c === "highlight") return onoff ? "" : "Expected usage: .highlight [off|on]";
  if (c === "render_errors") return onoff ? "" : "Expected usage: .render_errors [off|on]";
  if (c === "render_completion") return onoff ? "" : "Expected usage: .render_completion [off|on]";
  if (["keyword", "constant", "comment", "error", "cont", "cont_sel"].includes(c)) return a.length === 2 && COLORS.includes(a[1]) ? "" : "Expected usage: .[keyword|constant|comment|error|cont|cont_sel] [red|green|yellow|blue|magenta|cyan|white|brightblack|brightred|brightgreen|brightyellow|brightblue|brightmagenta|brightcyan|brightwhite]";
  if (["keywordcode", "constantcode", "commentcode", "errorcode", "contcode", "cont_selcode"].includes(c)) return a.length === 2 ? "" : "Expected usage: .[keywordcode|constantcode|commentcode|errorcode|contcode|cont_selcode] [terminal_code]";
  if (c === "multiline" || c === "singleline") return "";
  return null;
}
// A dot command's line: 0, 1 (an error) or 2 (exit).
function doMetaCommand(line) {
  const a = parseMetaLine(line);
  if (!a.length) return 0;
  const n = a[0].length, c = a[0][0];
  let rc = 0, found = false;
  for (const [name, argc, fn, usage, match] of COMMANDS) {
    if (n < (match || n) || c !== name[0] || !name.startsWith(a[0])) continue;
    found = true;
    let r = "usage";
    if (!fn) { eprint('Command "' + name + '" is unsupported in the current version of the CLI\n'); r = "fail"; }
    else if (argc === 0 || argc === a.length) r = fn(a);
    if (r === "usage") { eprint("Usage: ." + name + " " + usage + "\n"); r = "fail"; }
    rc = r === "fail" ? 1 : r === "exit" ? 2 : 0;
    break;
  }
  if (!found) {
    const err = linenoiseOption(a);
    if (err === null) { eprint('Error: unknown command or invalid arguments:  "' + a[0] + '". Enter ".help" for help\n'); rc = 1; }
    else if (err) { eprint(err + "\n"); rc = 1; }
  }
  if (S.outCount) { S.outCount--; if (S.outCount === 0) resetOutput(); }
  return rc;
}

// ---------------------------------------------------------------------------------------------------------------
// Input (ProcessInput): lines, a statement run when a line with a ";" completes it (sqlite3_complete), dot commands
// on lines of their own.
class LineReader {
  constructor(bytes) { this.text = typeof bytes === "string" ? bytes : dec.decode(bytes); this.pos = 0; }
  next() {
    if (this.pos >= this.text.length) return null;
    let i = this.text.indexOf("\n", this.pos), line;
    if (i < 0) { line = this.text.slice(this.pos); this.pos = this.text.length; }
    else { line = this.text.slice(this.pos, i); this.pos = i + 1; }
    if (line.endsWith("\r")) line = line.slice(0, -1);
    return line;
  }
}
// stdin, a line at a time as it comes (a program at the other end of a pipe may wait for the output before it writes
// more); at the terminal, after its prompt.
class InputReader {
  constructor(prompt) { this.prompt = prompt; this.parts = []; this.rest = null; this.eof = false; }
  next(cont) {
    if (this.prompt) { stdout.write(cont ? S.continuePrompt : S.mainPrompt); stdout.flush(); }
    const line = (b) => { const s = b.toString("utf8"); return s.endsWith("\r") ? s.slice(0, -1) : s; };
    for (;;) {
      if (this.rest) {
        const i = this.rest.indexOf(10);
        if (i >= 0) {
          const l = line(Buffer.concat([...this.parts, this.rest.subarray(0, i)]));
          this.parts = []; this.rest = i + 1 < this.rest.length ? this.rest.subarray(i + 1) : null;
          return l;
        }
        this.parts.push(this.rest); this.rest = null;
      }
      if (this.eof) { if (!this.parts.length) return null; const l = line(Buffer.concat(this.parts)); this.parts = []; return l; }
      const b = Buffer.allocUnsafe(65536);
      let n = 0;
      try { n = readSync(0, b, 0, b.length, null); } catch (e) { if (e.code === "EAGAIN") { nap(1); continue; } n = 0; }
      if (n === 0) this.eof = true; else this.rest = b.subarray(0, n);
    }
  }
}
function sqlComplete(z) {
  let state = "N";
  for (let i = 0; i < z.length; i++) {
    const c = z[i];
    let next;
    if (c === ";") next = "S";
    else if (c === " " || c === "\r" || c === "\t" || c === "\n" || c === "\f") next = "W";
    else if (c === "/") {
      if (z[i + 1] !== "*") next = "N";
      else { i += 2; while (i < z.length && !(z[i] === "*" && z[i + 1] === "/")) i++; if (i >= z.length) return false; i++; next = "W"; }
    } else if (c === "-") {
      if (z[i + 1] !== "-") next = "N";
      else { while (i < z.length && z[i] !== "\n") i++; if (i >= z.length) return state === "S"; next = "W"; }
    } else if (c === "$") {
      let nd = 0;
      for (let k = 1; i + k < z.length; k++) {
        const d = z[i + k];
        if (d === "$") { nd = k; break; }
        if (/[A-Za-z]/.test(d) || d.charCodeAt(0) >= 0x80 || (k > 1 && d >= "0" && d <= "9")) continue;
        break;
      }
      if (!nd) next = "N";
      else {
        const tag = "$" + z.slice(i + 1, i + nd) + "$";
        const j = z.indexOf(tag, i + nd + 1);
        if (j < 0) return false;
        i = j + tag.length - 1; next = "W";
      }
    } else if (c === '"' || c === "'") {
      const j = z.indexOf(c, i + 1);
      if (j < 0) return false;
      i = j; next = "W";
    } else next = "N";
    if (next !== "W") state = next;
  }
  return state === "S";
}
const allWhitespace = (z) => {
  for (let i = 0; i < z.length; i++) {
    const c = z[i];
    if (c === " " || (c >= "\t" && c <= "\r")) continue;
    if (c === "/" && z[i + 1] === "*") { i += 2; while (i < z.length && !(z[i] === "*" && z[i + 1] === "/")) i++; if (i >= z.length) return false; i++; continue; }
    if (c === "-" && z[i + 1] === "-") { i += 2; while (i < z.length && z[i] !== "\n") i++; if (i >= z.length) return true; continue; }
    return false;
  }
  return true;
};
function runOneSqlLine(sql) {
  openDB(false);
  const t0 = S.timer ? [performance.now(), process.cpuUsage()] : null;
  const { rc, err } = executeSQL(sql);
  if (t0) { const u = process.cpuUsage(t0[1]); print("Run Time (s): real " + ((performance.now() - t0[0]) / 1000).toFixed(3) + " user " + (u.user / 1e6).toFixed(6) + " sys " + (u.system / 1e6).toFixed(6) + "\n"); }
  if (rc || err) { eprint((err ?? "Unknown error") + "\n"); return 1; }
  if (S.countChanges) print("changes: " + String(S.changes).padStart(3) + "   total_changes: " + S.totalChanges + "\n");
  return 0;
}
// The input's lines; the number of errors > 0 (1) or none (0). interactive: the terminal's (errors do not stop it).
function processInput(reader, interactive) {
  let sql = "", errCnt = 0, sqlPrior = 0;
  S.lineno = 0;
  while (errCnt === 0 || !S.bail || interactive) {
    S.out.flush?.();
    const line = reader.next(sql.length > 0);
    if (line === null) { if (interactive) stdout.write("\n"); break; }
    S.lineno++;
    if (!sql.length && allWhitespace(line)) { if (S.echo) stdout.write(line + "\n"); continue; }
    if ((line[0] === "." || line[0] === "#") && !sql.length) {
      if (S.echo) stdout.write(line + "\n");
      if (line[0] === ".") {
        const rc = doMetaCommand(line);
        if (rc === 2) return { errors: errCnt > 0 ? 1 : 0, exit: true };
        if (rc) errCnt++;
      }
      continue;
    }
    sqlPrior = sql.length;
    if (!sql.length) sql = line.replace(/^[ \t\n\v\f\r]+/, "");
    else sql += "\n" + line;
    if (sql.length && sql.slice(sqlPrior).includes(";") && sqlComplete(sql)) {
      errCnt += runOneSqlLine(sql);
      sql = "";
      if (S.outCount) { resetOutput(); S.outCount = 0; }
    } else if (sql.length && allWhitespace(sql)) {
      if (S.echo) stdout.write(sql + "\n");
      sql = "";
    }
  }
  if (sql.length && !allWhitespace(sql)) errCnt += runOneSqlLine(sql);
  return { errors: errCnt > 0 ? 1 : 0, exit: false };
}

// ---------------------------------------------------------------------------------------------------------------
// The end: the database closed (a file database's WAL checkpointed into it, as DuckDB does at shutdown).
function closeDB() {
  const db = S.db;
  S.db = null;
  if (db) db.close();
}
// (an exit from within: the one process.exit is the end's)
class ExitNow { constructor(code) { this.code = code; } }
function exitShell(code) {
  try { resetOutput(); } catch {}
  try { closeDB(); } catch {}
  stdout.flush();
  process.exit(code);
}

// ---------------------------------------------------------------------------------------------------------------
// main: the CLI's options, its two passes over them.
const OPTIONS = [
  "   -ascii               set output mode to 'ascii'",
  "   -bail                stop after hitting an error",
  "   -batch               force batch I/O",
  "   -box                 set output mode to 'box'",
  "   -column              set output mode to 'column'",
  "   -cmd COMMAND         run \"COMMAND\" before reading stdin",
  "   -c COMMAND           run \"COMMAND\" and exit",
  "   -csv                 set output mode to 'csv'",
  "   -echo                print commands before execution",
  "   -f FILENAME          read/process named file and exit",
  "   -init FILENAME       read/process named file",
  "   -[no]header          turn headers on or off",
  "   -help                show this message",
  "   -html                set output mode to HTML",
  "   -interactive         force interactive I/O",
  "   -json                set output mode to 'json'",
  "   -line                set output mode to 'line'",
  "   -list                set output mode to 'list'",
  "   -markdown            set output mode to 'markdown'",
  "   -newline SEP         set output row separator. Default: '\\n'",
  "   -no-stdin            exit after processing options instead of reading stdin",
  "   -nullvalue TEXT      set text string for NULL values. Default 'NULL'",
  "   -quote               set output mode to 'quote'",
  "   -readonly            open the database read-only",
  "   -s COMMAND           run \"COMMAND\" and exit",
  "   -safe                enable safe-mode",
  "   -separator SEP       set output column separator. Default: '|'",
  "   -storage-version V   database storage compatibility version to use. Default: 'v0.10.0'",
  "   -table               set output mode to 'table'",
  "   -ui                  launches a web interface using the ui extension (configurable with .ui_command)",
  "   -unredacted          allow printing unredacted secrets",
  "   -unsigned            allow loading of unsigned extensions",
  "   -version             show DuckDB version",
].join("\n") + "\n";

function runInitialCommand(sql, bail) {
  if (sql[0] === ".") {
    const rc = doMetaCommand(sql);
    if (rc && bail) return rc === 2 ? 0 : rc;
    return 0;
  }
  openDB(false);
  const t0 = S.timer ? [performance.now(), process.cpuUsage()] : null;
  const { rc, err } = executeSQL(sql);
  if (t0) { const u = process.cpuUsage(t0[1]); print("Run Time (s): real " + ((performance.now() - t0[0]) / 1000).toFixed(3) + " user " + (u.user / 1e6).toFixed(6) + " sys " + (u.system / 1e6).toFixed(6) + "\n"); }
  if (err !== null) { eprint(err + "\n"); if (bail) return rc || 1; }
  else if (rc) { eprint('Error: unable to process SQL: "' + sql + '"\n'); if (bail) return rc; }
  return 0;
}

async function main(argv) {
  const prog = process.env.WEBPOD_ARGV0 || "duckdb";
  S.stdinInteractive = isatty(0);
  S.stdoutConsole = stdout.tty;
  let readStdin = true, initFile = null;
  const cmds = [];
  const value = (i) => { if (i >= argv.length) { eprint(prog + ": Error: missing argument to " + argv[argv.length - 1] + "\n"); throw new ExitNow(1); } return argv[i]; };
  for (let i = 0; i < argv.length; i++) {
    let z = argv[i];
    if (z[0] !== "-") { if (!S.dbFile) S.dbFile = z; else { readStdin = false; cmds.push(z); } }
    if (z[1] === "-") z = z.slice(1);
    if (["-separator", "-nullvalue", "-newline", "-cmd"].includes(z)) value(++i);
    else if (["-c", "-s", "-f"].includes(z)) { value(++i); S.stdinInteractive = false; }
    else if (z === "-init") initFile = value(++i);
    else if (z === "-batch") S.stdinInteractive = false;
    else if (z === "-readonly") S.readonly = true;
    else if (z === "-safe") S.safe = true;
    else if (z === "-storage_version" || z === "-storage-version") { const v = value(++i); if (v !== "latest") eprint(prog + ": Error: unknown argument (" + v + ") for '-storage-version', only 'latest' is supported currently\n"); }
    else if (z === "-bail") S.bail = true;
  }
  const warnInMemory = !S.dbFile && argv.length === 0;
  if (!S.dbFile) S.dbFile = ":memory:";
  // (the -version and -help of the second pass, before the engine)
  for (let i = 0; i < argv.length; i++) {
    let z = argv[i];
    if (z[0] !== "-") continue;
    if (z[1] === "-") z = z.slice(1);
    if (["-init", "-separator", "-newline", "-nullvalue", "-storage_version", "-storage-version"].includes(z)) { i++; continue; }
    if (z === "-version") { stdout.write(VERSION + " (" + CODENAME + ") " + SOURCE_ID + "\n"); stdout.flush(); return 0; }
    if (z === "-help") { eprint("Usage: " + prog + " [OPTIONS] FILENAME [SQL]\nFILENAME is the name of a DuckDB database. A new database is created\nif the file does not previously exist.\nOPTIONS include:\n" + OPTIONS); return 1; }
    if (!["-html", "-list", "-quote", "-line", "-column", "-json", "-jsonlines", "-markdown", "-table", "-box", "-latex", "-csv", "-readonly", "-ascii", "-header", "-noheader", "-echo", "-unsigned", "-unredacted", "-bail", "-interactive", "-batch", "-no-stdin", "-safe", "-ui"].includes(z)) break;
  }
  await startEngine();
  if (S.dbFile !== ":memory:" && existsSync(S.dbFile)) openDB(false);
  // ~/.duckdbrc (or -init's file)
  const home = userHome();
  const rc = initFile ?? (home ? join(home, ".duckdbrc") : null);
  if (rc !== null) {
    let text = null;
    try { text = readFileSync(rc); } catch {}
    if (text !== null) {
      if (S.stdinInteractive && initFile === null) eprint("-- Loading resources from " + rc + "\n");
      if (processInput(new LineReader(text), false).errors && S.bail) return 1;
    } else if (initFile !== null) { eprint('Failed to read file "' + rc + '"\n'); if (S.bail) return 1; }
  }
  for (let i = 0; i < argv.length; i++) {
    let z = argv[i];
    if (z[0] !== "-") continue;
    if (z[1] === "-") z = z.slice(1);
    const modes = { "-html": M.HTML, "-list": M.LIST, "-quote": M.QUOTE, "-line": M.LINE, "-column": M.COLUMN, "-json": M.JSON, "-jsonlines": M.JSONLINES, "-markdown": M.MARKDOWN, "-table": M.TABLE, "-box": M.BOX, "-latex": M.LATEX };
    if (z === "-init") i++;
    else if (modes[z] !== undefined) S.mode = modes[z];
    else if (z === "-csv") { S.mode = M.CSV; S.colSep = ","; }
    else if (z === "-readonly") S.readonly = true;
    else if (z === "-ascii") { S.mode = M.ASCII; S.colSep = "\x1f"; S.rowSep = "\x1e"; }
    else if (z === "-separator") S.colSep = value(++i);
    else if (z === "-newline") S.rowSep = value(++i);
    else if (z === "-nullvalue") S.nullValue = value(++i);
    else if (z === "-header") S.showHeader = true;
    else if (z === "-noheader") S.showHeader = false;
    else if (z === "-echo") S.echo = true;
    else if (z === "-unsigned" || z === "-unredacted") {}
    else if (z === "-bail") S.bail = true;
    else if (z === "-version") { stdout.write(VERSION + " (" + CODENAME + ") " + SOURCE_ID + "\n"); return 0; }
    else if (z === "-interactive") S.stdinInteractive = true;
    else if (z === "-batch") S.stdinInteractive = false;
    else if (z === "-help") { eprint("Usage: " + prog + " [OPTIONS] FILENAME [SQL]\nFILENAME is the name of a DuckDB database. A new database is created\nif the file does not previously exist.\nOPTIONS include:\n" + OPTIONS); return 1; }
    else if (z === "-no-stdin") readStdin = false;
    else if (z === "-f") {
      readStdin = false;
      if (i === argv.length - 1) break;
      const oldBail = S.bail;
      S.bail = true;
      const f = value(++i);
      let text = null;
      try { text = readFileSync(f); } catch {}
      if (text === null) { eprint('Failed to read file "' + f + '"\n'); return 1; }
      if (processInput(new LineReader(text), false).errors) return 1;
      S.bail = oldBail;
    } else if (z === "-cmd" || z === "-c" || z === "-s") {
      if (z !== "-cmd") readStdin = false;
      if (i === argv.length - 1) break;
      const bail = S.bail || z !== "-cmd";
      const r = runInitialCommand(value(++i), bail);
      if (r !== 0) return r;
    } else if (z === "-safe" || z === "-storage_version") {}
    else if (z === "-storage-version") i++;
    else if (z === "-ui") { const r = runInitialCommand("CALL start_ui()", true); if (r !== 0) return r; }
    else { eprint(prog + ": Error: unknown option: " + z + "\nUse -help for a list of options.\n"); return 1; }
    S.cMode = S.mode;
  }
  if (!readStdin) {
    for (const c of cmds) {
      if (c[0] === ".") { const r = doMetaCommand(c); if (r) return r === 2 ? 0 : r; }
      else {
        openDB(false);
        const { rc, err } = executeSQL(c);
        if (err !== null) { eprint(err + "\n"); return rc || 1; }
        if (rc) { eprint("Error: unable to process SQL: " + c + "\n"); return rc; }
      }
    }
    return 0;
  }
  if (S.stdinInteractive) {
    stdout.write("DuckDB " + VERSION + " (" + CODENAME + ") " + SOURCE_ID + "\nEnter \".help\" for usage hints.\n");
    if (warnInMemory) stdout.write("Connected to a transient in-memory database.\nUse \".open FILENAME\" to reopen on a persistent database.\n");
    return processInput(new InputReader(true), true).errors;
  }
  return processInput(new InputReader(false), false).errors;
}

console.log = (...a) => stdout.write(a.join(" ") + "\n");
console.error = console.warn = (...a) => eprint(a.join(" ") + "\n");
process.on("uncaughtException", (e) => { try { stdout.flush(); } catch {} eprint("INTERNAL Error: " + (e?.stack ?? e) + "\n"); process.exit(1); });
let code;
try { code = await main(process.argv.slice(2)); } catch (e) { if (!(e instanceof ExitNow)) throw e; code = e.code; }
exitShell(code);
