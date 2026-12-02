#!/usr/bin/env node
// postgres and initdb of @webpodjs/tool-postgres: PostgreSQL 19 as PGlite (its wasm build, one backend), its data
// directory a real directory, served on a TCP port (pgserve.mjs) for any PostgreSQL client (psql, pg, Prisma, ...).
//   postgres [-D datadir] [-p port] [-h addresses] [-c name=value | --name=value] ...      (PGDATA, PGPORT)
//   initdb [-D] datadir [-U user] ...
// postgres initializes a missing or empty data directory itself (initdb's work); it logs as postgres does, and a
// smart (SIGTERM) or fast (SIGINT) shutdown request stops it.
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "./pglite/index.js";
import { serve } from "./pgserve.mjs";

const PG_VERSION = "19.0";
const [tool, ...argv] = process.argv.slice(2);
const stamp = () => new Date().toISOString().replace("T", " ").replace("Z", " UTC");
const log = (level, msg) => process.stderr.write(stamp() + " [" + process.pid + "] " + level + ":  " + msg + "\n");
const fail = (msg, code = 1) => { process.stderr.write(tool + ": " + msg + "\n"); process.exit(code); };

if (argv[0] === "-V" || argv[0] === "--version") { process.stdout.write(tool + " (PostgreSQL) " + PG_VERSION + "\n"); process.exit(0); }
if (argv[0] === "-?" || argv[0] === "--help") {
  process.stdout.write(tool === "initdb"
    ? "initdb initializes a PostgreSQL database cluster (webpod's: PGlite).\n\nUsage:\n  initdb [OPTION]... [DATADIR]\n\n  -D, --pgdata=DATADIR   location for this database cluster\n  -U, --username=NAME    database superuser name (PGlite's is postgres)\n"
    : "postgres is the PostgreSQL server (webpod's: PGlite).\n\nUsage:\n  postgres [OPTION]...\n\n  -D DATADIR         database directory (memory:// for one in memory)\n  -p PORT            port number to listen on\n  -h HOSTNAME        host name or IP address to listen on\n  -c NAME=VALUE      set run-time parameter\n  --NAME=VALUE       set run-time parameter\n");
  process.exit(0);
}

let dataDir = process.env.PGDATA, port = Number(process.env.PGPORT ?? 5432), host = "127.0.0.1";
const settings = [];
const positional = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  const val = (attached) => (attached ? attached : argv[++i]);
  if (a === "-D" || a.startsWith("-D")) dataDir = val(a.slice(2));
  else if (a.startsWith("--pgdata")) dataDir = a.includes("=") ? a.slice(a.indexOf("=") + 1) : argv[++i];
  else if (tool === "postgres" && (a === "-p" || a.startsWith("-p"))) port = Number(val(a.slice(2)));
  else if (tool === "postgres" && (a === "-h" || a.startsWith("-h"))) {
    const addrs = val(a.slice(2)).split(",").map((s) => s.trim());
    if (!addrs[0]) fail("this postgres listens on TCP only: -h ''");
    host = addrs[0] === "*" || addrs[0] === "0.0.0.0" ? "0.0.0.0" : addrs[0] === "localhost" ? "127.0.0.1" : addrs[0];
  }
  else if (tool === "postgres" && (a === "-c" || a.startsWith("-c"))) { const s = val(a.slice(2)), e = s.indexOf("="); settings.push([s.slice(0, e), s.slice(e + 1)]); }
  else if (tool === "postgres" && a.startsWith("--") && a.includes("=")) { const s = a.slice(2), e = s.indexOf("="); settings.push([s.slice(0, e).replaceAll("-", "_"), s.slice(e + 1)]); }
  else if (/^-[kBNSFi]/.test(a) || /^-[UAEW]/.test(a) || a.startsWith("--")) { if (/^-[kBNSUAE]$/.test(a)) i++; }
  else if (a.startsWith("-")) fail("invalid option -- '" + a.slice(1) + "'\nTry \"" + tool + " --help\" for more information.");
  else positional.push(a);
}
if (tool === "initdb" && !dataDir) dataDir = positional[0];
for (const [k, v] of settings) {
  if (k === "port") port = Number(v);
  else if (k === "listen_addresses") host = v === "*" ? "0.0.0.0" : v === "localhost" ? "127.0.0.1" : v.split(",")[0].trim();
}
if (!dataDir) fail(tool === "initdb" ? "no data directory specified\nYou must identify the directory where the data for this database system will reside.  Do this with either the invocation option -D or the environment variable PGDATA." : "postgres does not know where to find the server configuration file.\nYou must specify the --config-file or -D invocation option or set the PGDATA environment variable.", tool === "initdb" ? 1 : 2);
const memory = /^memory:\/*$/.test(dataDir);
const dir = memory ? null : resolve(dataDir);
const fresh = !memory && (!existsSync(dir) || readdirSync(dir).length === 0);
if (!memory && !fresh && !existsSync(dir + "/PG_VERSION")) fail("could not find the database system\nExpected to find it in the directory \"" + dir + "\",\nbut could not open file \"" + dir + "/global/pg_control\": No such file or directory");
if (tool === "initdb" && !fresh) fail("directory \"" + dir + "\" exists but is not empty\nIf you want to create a new database system, either remove or empty\nthe directory \"" + dir + "\" or run initdb\nwith an argument other than \"" + dir + "\".");
if (dir) mkdirSync(dir, { recursive: true });

const db = new PGlite(memory ? "memory://" : dir);
await db.waitReady;
if (tool === "initdb") {
  await db.close();
  process.stdout.write("The files belonging to this database system will be owned by user \"" + (process.env.USER ?? "root") + "\".\nThe database cluster will be initialized with PGlite's settings (PostgreSQL " + PG_VERSION + ", UTF8).\n\nSuccess. You can now start the database server using:\n\n    postgres -D " + dataDir + "\n\n");
  process.exit(0);
}
if (fresh) log("LOG", "initialized the database cluster in \"" + dir + "\" (no initdb was run)");
const version = (await db.query("select version() as v")).rows[0].v;
log("LOG", "starting " + version);
for (const [k, v] of settings) {
  if (k === "port" || k === "listen_addresses") continue;
  try { await db.query("SET " + k + " = " + "'" + String(v).replaceAll("'", "''") + "'"); }
  catch (e) { log("WARNING", "parameter \"" + k + "\" not set: " + e.message); }
}
let server;
try { server = await serve(db, { port, host, maxConnections: 100, log }); }
catch (e) { log("FATAL", e.code === "EADDRINUSE" ? "could not bind IPv4 address \"" + host + "\": Address already in use" : e.message); process.exit(1); }
log("LOG", "listening on IPv4 address \"" + host + "\", port " + port);
log("WARNING", "this postgres is PGlite: one backend for all connections. A transaction's connection is served alone until it ends (the others wait); the session's settings (SET), temporary tables and LISTEN are every connection's.");
log("LOG", "database system is ready to accept connections");

let stopping = false;
const stop = async (kind) => {
  if (stopping) return;
  stopping = true;
  log("LOG", "received " + kind + " shutdown request");
  await server.close();
  await db.close();
  log("LOG", "database system is shut down");
  process.exit(0);
};
process.on("SIGTERM", () => stop("smart"));
process.on("SIGINT", () => stop("fast"));
