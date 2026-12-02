#!/usr/bin/env node
// psql of @webpodjs/tool-postgres: psql's common use in JavaScript (a WASI program cannot open a connection), over the
// protocol (pgwire.mjs): -c and -f, a script on stdin, a prompt on a terminal; psql's output formats (aligned, -A,
// -t, -x, --csv, -F, -R, -P null=), its errors, its meta-commands \q \d \dt \di \dv \ds \dn \du \l \x \echo \i
// \conninfo, and its exit codes (1, 2 for a connection, 3 for ON_ERROR_STOP).
import { readFileSync } from "node:fs";
import os from "node:os";
import readline from "node:readline";
import { connect } from "./pgwire.mjs";

const VERSION = "psql (PostgreSQL) 19.0";
const argv = process.argv.slice(2);
const actions = [];
const conf = { host: process.env.PGHOST, port: process.env.PGPORT, user: process.env.PGUSER, db: process.env.PGDATABASE, format: "aligned", tuples: false, expanded: false, quiet: false, echo: false, fsep: null, rsep: "\n", null: "", single: false, vars: {} };
const usage = () => { process.stderr.write("Try \"psql --help\" for more information.\n"); process.exit(1); };
const positional = [];
for (let i = 0; i < argv.length; i++) {
  let a = argv[i], val = null;
  const take = () => { if (val !== null) return val; if (i + 1 >= argv.length) { process.stderr.write("psql: option requires an argument -- '" + a.replace(/^-+/, "") + "'\n"); usage(); } return argv[++i]; };
  if (a.startsWith("--") && a.includes("=")) { val = a.slice(a.indexOf("=") + 1); a = a.slice(0, a.indexOf("=")); }
  else if (/^-[cdfhpUvFRPo]./.test(a)) { val = a.slice(2); a = a.slice(0, 2); }
  else if (/^-[AtxqXe1wWn]{2,}$/.test(a)) { for (const f of a.slice(1)) argv.splice(i + 1, 0, "-" + f); continue; }
  switch (a) {
    case "-c": case "--command": actions.push(["c", take()]); break;
    case "-f": case "--file": actions.push(["f", take()]); break;
    case "-d": case "--dbname": conf.db = take(); break;
    case "-h": case "--host": conf.host = take(); break;
    case "-p": case "--port": conf.port = take(); break;
    case "-U": case "--username": conf.user = take(); break;
    case "-v": case "--set": case "--variable": { const s = take(), e = s.indexOf("="); conf.vars[e < 0 ? s : s.slice(0, e)] = e < 0 ? "" : s.slice(e + 1); break; }
    case "-A": case "--no-align": conf.format = "unaligned"; break;
    case "-t": case "--tuples-only": conf.tuples = true; break;
    case "-x": case "--expanded": conf.expanded = true; break;
    case "-q": case "--quiet": conf.quiet = true; break;
    case "-e": case "--echo-queries": conf.echo = true; break;
    case "-F": case "--field-separator": conf.fsep = take(); break;
    case "-R": case "--record-separator": conf.rsep = take(); break;
    case "-P": case "--pset": { const s = take(), e = s.indexOf("="); const k = s.slice(0, e < 0 ? s.length : e), v = e < 0 ? "" : s.slice(e + 1); if (k === "null") conf.null = v; else if (k === "format") conf.format = v; break; }
    case "-1": case "--single-transaction": conf.single = true; break;
    case "--csv": conf.format = "csv"; break;
    case "-X": case "--no-psqlrc": case "-w": case "--no-password": case "-W": case "--password": case "-n": case "--no-readline": break;
    case "-V": case "--version": process.stdout.write(VERSION + "\n"); process.exit(0);
    case "-?": case "--help": process.stdout.write("psql is the PostgreSQL interactive terminal (webpod's).\n\nUsage:\n  psql [OPTION]... [DBNAME [USERNAME]]\n\nOptions: -c COMMAND, -f FILE, -d DBNAME, -h HOST, -p PORT, -U USERNAME, -v NAME=VALUE,\n  -A, -t, -x, -q, -e, -F SEP, -R SEP, -P null=STR, -1, --csv, -X, -V, -?\n"); process.exit(0);
    default:
      if (a.startsWith("-") && a.length > 1) { process.stderr.write("psql: invalid option -- '" + a.replace(/^-+/, "") + "'\n"); usage(); }
      positional.push(a);
  }
}
if (positional[0] !== undefined && conf.db === undefined) conf.db = positional[0];
if (positional[1] !== undefined && conf.user === undefined) conf.user = positional[1];
let password = process.env.PGPASSWORD ?? null;
// A connection URI as the database.
if (conf.db && /^postgres(ql)?:\/\//.test(conf.db)) {
  const u = new URL(conf.db);
  conf.host = u.hostname || conf.host; conf.port = u.port || conf.port;
  if (u.username) conf.user = decodeURIComponent(u.username);
  if (u.password) password = decodeURIComponent(u.password);
  conf.db = u.pathname.length > 1 ? decodeURIComponent(u.pathname.slice(1)) : undefined;
}
conf.host ??= "127.0.0.1";
if (conf.host === "localhost" || conf.host.startsWith("/")) conf.host = "127.0.0.1";
conf.port = Number(conf.port ?? 5432);
conf.user ??= os.userInfo().username;
conf.db ??= conf.user;
const onErrorStop = /^(1|on|true|yes)$/i.test(conf.vars.ON_ERROR_STOP ?? "");
if (conf.fsep === null) conf.fsep = conf.format === "csv" ? "," : "|";

let pg;
try { pg = await connect({ host: conf.host, port: conf.port, user: conf.user, database: conf.db, password }); }
catch (e) {
  const why = e.code === "ECONNREFUSED" ? "Connection refused\n\tIs the server running on that host and accepting TCP/IP connections?" : (e.fields ? e.fields.S + ":  " + e.fields.M : e.message);
  process.stderr.write("psql: error: connection to server at \"" + conf.host + "\", port " + conf.port + " failed: " + why + "\n");
  process.exit(2);
}

// ---- output (psql's print.c, border 1) ----
const WIDE = /[\u1100-\u115F\u2E80-\u303E\u3041-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA000-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]|[\u{1F300}-\u{1F64F}\u{1F900}-\u{1F9FF}\u{20000}-\u{3FFFD}]/u;
const width = (s) => { let w = 0; for (const ch of s) w += WIDE.test(ch) ? 2 : /\p{Mn}/u.test(ch) ? 0 : 1; return w; };
const NUMERIC = new Set([20, 21, 23, 700, 701, 1700, 26, 28, 5069, 29, 790]);
const out = (s) => process.stdout.write(s);
const cellText = (v) => (v === null ? conf.null : v);
const rowsWord = (n) => "(" + n + (n === 1 ? " row)" : " rows)");

function printTable({ title = null, fields, rows, footer = true }) {
  const fmt = conf.format;
  if (fmt === "csv") {
    const q = (s) => (/[",\n\r]/.test(s) || s.includes(conf.fsep) ? "\"" + s.replaceAll("\"", "\"\"") + "\"" : s);
    if (!conf.tuples) out(fields.map((f) => q(f.name)).join(conf.fsep) + "\n");
    for (const r of rows) out(r.map((v) => (v === null ? conf.null : q(v))).join(conf.fsep) + "\n");
    return;
  }
  if (fmt === "unaligned") {
    if (conf.expanded) {
      rows.forEach((r, k) => { if (k) out(conf.rsep); out(r.map((v, j) => fields[j].name + conf.fsep + cellText(v)).join(conf.rsep)); out(conf.rsep); });
      if (!rows.length && !conf.tuples) out(rowsWord(0) + "\n");
      return;
    }
    if (title && !conf.tuples) out(title + "\n");
    if (!conf.tuples) out(fields.map((f) => f.name).join(conf.fsep) + conf.rsep);
    for (const r of rows) out(r.map(cellText).join(conf.fsep) + conf.rsep);
    if (footer && !conf.tuples) out(rowsWord(rows.length) + "\n");
    return;
  }
  if (conf.expanded) return printExpanded({ title, fields, rows });
  // aligned
  const cols = fields.length, right = fields.map((f) => NUMERIC.has(f.type));
  const headLines = fields.map((f) => f.name.split("\n"));
  const cells = rows.map((r) => r.map((v) => cellText(v).split("\n")));
  const w = fields.map((_, j) => Math.max(...headLines[j].map(width), ...cells.map((r) => Math.max(...r[j].map(width)))));
  const total = w.reduce((t, x) => t + x, 0) + 3 * cols - 1;
  if (title && !conf.tuples) { const tw = width(title); out((tw < total ? " ".repeat(Math.floor((total - tw) / 2)) : "") + title + "\n"); }
  const line = (parts, center) => {
    const n = Math.max(...parts.map((p) => p.length));
    for (let k = 0; k < n; k++) {
      let s = "";
      for (let j = 0; j < cols; j++) {
        const t = parts[j][k] ?? "", pad = w[j] - width(t), more = k < parts[j].length - 1;
        s += j === 0 ? " " : (parts[j - 1][k] !== undefined && k < parts[j - 1].length - 1 ? "" : "") + "| ";
        const last = j === cols - 1;
        if (center) { const l = Math.floor(pad / 2); s += " ".repeat(l) + t + " ".repeat(pad - l); s += more ? "+" : " "; }
        else if (right[j]) { s += " ".repeat(pad) + t; s += more ? "+" : last ? "" : " "; }
        else { s += t; if (!last || more) s += " ".repeat(pad) + (more ? "+" : " "); }
      }
      out(s + "\n");
    }
  };
  if (!conf.tuples) {
    line(headLines, true);
    out(w.map((x) => "-".repeat(x + 2)).join("+") + "\n");
  }
  for (const r of cells) line(r, false);
  if (!conf.tuples && footer) out(rowsWord(rows.length) + "\n");
  out("\n");
}

function printExpanded({ title, fields, rows }) {
  if (!rows.length) { if (!conf.tuples) out(rowsWord(0) + "\n"); out("\n"); return; }
  const nw = Math.max(...fields.map((f) => width(f.name)));
  const vw = Math.max(...rows.flatMap((r) => r.map((v) => Math.max(...cellText(v).split("\n").map(width)))));
  if (title && !conf.tuples) out(title + "\n");
  rows.forEach((r, k) => {
    if (!conf.tuples) {
      const head = "-[ RECORD " + (k + 1) + " ]";
      out(head.length < nw + 1 ? head + "-".repeat(nw + 1 - head.length) + "+" + "-".repeat(vw + 1) + "\n" : head + "-".repeat(Math.max(0, nw + 3 + vw - head.length)) + "\n");
    }
    r.forEach((v, j) => {
      const lines = cellText(v).split("\n");
      lines.forEach((t, m) => {
        const name = m === 0 ? fields[j].name : "";
        const more = m < lines.length - 1;
        const cw = Math.max(...lines.map(width));
        out(name + " ".repeat(nw - width(name)) + " | " + t + (more ? " ".repeat(cw - width(t)) + " +" : "") + "\n");
      });
    });
  });
  out("\n");
}

// ---- errors and notices ----
let where = null; // "psql:<file>:<line>: " for -f
const report = (f, sql) => {
  let s = (where ?? "") + f.S + ":  " + f.M + "\n";
  if (f.P && sql) {
    const pos = Number(f.P) - 1, before = sql.slice(0, pos), lineNo = before.split("\n").length, start = before.lastIndexOf("\n") + 1;
    const text = sql.slice(start).split("\n")[0];
    const prefix = "LINE " + lineNo + ": ";
    s += prefix + text + "\n" + " ".repeat(width(prefix) + width(sql.slice(start, pos))) + "^\n";
  }
  if (f.D) s += "DETAIL:  " + f.D + "\n";
  if (f.H) s += "HINT:  " + f.H + "\n";
  process.stderr.write(s);
};

// One query (one -c, or a statement of a script): its results printed; whether it succeeded.
async function run(sql) {
  if (conf.echo) out(sql + "\n");
  const { results } = await pg.query(sql);
  let ok = true;
  for (const r of results) {
    if (r.error) { report(r.error, sql); ok = false; }
    else if (r.notice) report(r.notice, null);
    else if (r.fields) printTable({ fields: r.fields, rows: r.rows });
    else if (r.command && !conf.quiet) out(r.command + "\n");
  }
  return ok;
}

// ---- meta-commands ----
const REL = (kinds, extra = "", table = false) => "SELECT n.nspname as \"Schema\",\n  c.relname as \"Name\",\n  CASE c.relkind WHEN 'r' THEN 'table' WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized view' WHEN 'i' THEN 'index' WHEN 'S' THEN 'sequence' WHEN 't' THEN 'TOAST table' WHEN 'f' THEN 'foreign table' WHEN 'p' THEN 'partitioned table' WHEN 'I' THEN 'partitioned index' END as \"Type\",\n  pg_catalog.pg_get_userbyid(c.relowner) as \"Owner\"" + (table ? ",\n  c2.relname as \"Table\"" : "") + "\nFROM pg_catalog.pg_class c\n     LEFT JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace" + (table ? "\n     LEFT JOIN pg_catalog.pg_index i ON i.indexrelid = c.oid\n     LEFT JOIN pg_catalog.pg_class c2 ON i.indrelid = c2.oid" : "") + "\nWHERE c.relkind IN (" + kinds + ")\n      AND n.nspname <> 'pg_catalog'\n      AND n.nspname !~ '^pg_toast'\n      AND n.nspname <> 'information_schema'\n  AND pg_catalog.pg_table_is_visible(c.oid)" + extra + "\nORDER BY 1,2;";
const like = (pat) => pat ? "\n  AND c.relname OPERATOR(pg_catalog.~) '^(" + pat.replace(/'/g, "''").replace(/\*/g, ".*").replace(/\?/g, ".") + ")$' COLLATE pg_catalog.default" : "";
async function listing(sql, title, empty) {
  const { results } = await pg.query(sql);
  const r = results.find((x) => x.error || x.fields);
  if (r?.error) { report(r.error, null); return false; }
  if (!r.rows.length && empty) { process.stderr.write(empty + "\n"); return true; }
  printTable({ title, fields: r.fields, rows: r.rows });
  return true;
}
async function meta(line) {
  const [cmd, ...args] = line.trim().slice(1).split(/\s+/);
  switch (cmd) {
    case "q": case "quit": return "quit";
    case "x": conf.expanded = args[0] ? /^(on|1|true)$/i.test(args[0]) : !conf.expanded; out("Expanded display is " + (conf.expanded ? "on" : "off") + ".\n"); return true;
    case "echo": out(args.join(" ") + "\n"); return true;
    case "conninfo": out("You are connected to database \"" + conf.db + "\" as user \"" + conf.user + "\" on host \"" + conf.host + "\" at port \"" + conf.port + "\".\n"); return true;
    case "dt": case "dt+": return listing(REL("'r','p',''", like(args[0])), "List of relations", "Did not find any " + (args[0] ? "relation named \"" + args[0] + "\"" : "relations") + ".");
    case "di": return listing(REL("'i','I',''", like(args[0]), true), "List of relations", "Did not find any relations.");
    case "dv": return listing(REL("'v',''", like(args[0])), "List of relations", "Did not find any relations.");
    case "ds": return listing(REL("'S',''", like(args[0])), "List of relations", "Did not find any relations.");
    case "dn": return listing("SELECT n.nspname AS \"Name\",\n  pg_catalog.pg_get_userbyid(n.nspowner) AS \"Owner\"\nFROM pg_catalog.pg_namespace n\nWHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'\nORDER BY 1;", "List of schemas");
    case "l": case "list": return listing("SELECT d.datname as \"Name\", pg_catalog.pg_get_userbyid(d.datdba) as \"Owner\", pg_catalog.pg_encoding_to_char(d.encoding) as \"Encoding\", CASE d.datlocprovider WHEN 'b' THEN 'builtin' WHEN 'c' THEN 'libc' WHEN 'i' THEN 'icu' END AS \"Locale Provider\", d.datcollate as \"Collate\", d.datctype as \"Ctype\", d.datlocale as \"Locale\", d.daticurules as \"ICU Rules\", pg_catalog.array_to_string(d.datacl, E'\\n') AS \"Access privileges\" FROM pg_catalog.pg_database d ORDER BY 1;", "List of databases");
    case "du": case "dg": {
      const { results } = await pg.query("SELECT r.rolname, r.rolsuper, r.rolinherit, r.rolcreaterole, r.rolcreatedb, r.rolcanlogin, r.rolconnlimit, r.rolvaliduntil, r.rolreplication, r.rolbypassrls FROM pg_catalog.pg_roles r WHERE r.rolname !~ '^pg_' ORDER BY 1;");
      const rows = results.find((x) => x.fields).rows.map((r) => {
        const a = [];
        if (r[1] === "t") a.push("Superuser"); if (r[2] !== "t") a.push("No inheritance"); if (r[3] === "t") a.push("Create role"); if (r[4] === "t") a.push("Create DB"); if (r[5] !== "t") a.push("Cannot login"); if (r[8] === "t") a.push("Replication"); if (r[9] === "t") a.push("Bypass RLS");
        return [r[0], a.join(", ")];
      });
      printTable({ title: "List of roles", fields: [{ name: "Role name", type: 25 }, { name: "Attributes", type: 25 }], rows, footer: false });
      return true;
    }
    case "d": case "d+": {
      if (!args[0]) return listing(REL("'r','p','v','m','S','f',''"), "List of relations", "Did not find any relations.");
      return describeFull(args[0]);
    }
    case "i": case "include": { const text = readFileSync(args[0], "utf8"); return script(text, args[0]); }
    case "?": out("General\n  \\q                     quit psql\nInformational\n  \\d[t|i|v|s|n|u] [NAME] describe\n  \\l                     list databases\nFormatting\n  \\x [on|off]            toggle expanded output\n  \\echo [STRING]         write string to standard output\nConnection\n  \\conninfo              display information about current connection\n"); return true;
    default: process.stderr.write((where ?? "") + "invalid command \\" + cmd + "\nTry \\? for help.\n"); return false;
  }
}

// \d NAME, psql's form: its columns, then Indexes, Check constraints, Foreign-key constraints, Referenced by.
async function describeFull(name) {
  const q = async (sql) => { const { results } = await pg.query(sql); const r = results.find((x) => x.error || x.fields); if (r.error) throw r.error; return r.rows; };
  const pat = name.replace(/'/g, "''").replace(/\*/g, ".*").replace(/\?/g, ".");
  const found = await q("SELECT c.oid, n.nspname, c.relname, c.relkind FROM pg_catalog.pg_class c LEFT JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE c.relname OPERATOR(pg_catalog.~) '^(" + pat + ")$' COLLATE pg_catalog.default AND pg_catalog.pg_table_is_visible(c.oid) ORDER BY 2, 3;");
  if (!found.length) { process.stderr.write((where ?? "") + "Did not find any relation named \"" + name + "\".\n"); return false; }
  for (const [oid, nsp, rel, relkind] of found) {
    const kind = { r: "Table", v: "View", m: "Materialized view", i: "Index", S: "Sequence", p: "Partitioned table", f: "Foreign table" }[relkind] ?? "Relation";
    const cols = await q("SELECT a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod), (SELECT pg_catalog.pg_get_expr(d.adbin, d.adrelid, true) FROM pg_catalog.pg_attrdef d WHERE d.adrelid = a.attrelid AND d.adnum = a.attnum AND a.atthasdef), a.attnotnull, (SELECT c.collname FROM pg_catalog.pg_collation c, pg_catalog.pg_type t WHERE c.oid = a.attcollation AND t.oid = a.atttypid AND a.attcollation <> t.typcollation) AS attcollation, a.attidentity, a.attgenerated FROM pg_catalog.pg_attribute a WHERE a.attrelid = '" + oid + "' AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum;");
    const t = (n) => ({ name: n, type: 25 });
    const rows = cols.map(([n, type, def, notnull, coll, ident, gen]) => [n, type, coll ?? "", notnull === "t" ? "not null" : "", ident === "a" ? "generated always as identity" : ident === "d" ? "generated by default as identity" : gen === "s" ? "generated always as (" + def + ") stored" : def ?? ""]);
    const save = conf.tuples;
    // (the table without its blank line: the sections come before it)
    const realOut = process.stdout.write.bind(process.stdout);
    let buf = "";
    process.stdout.write = (s) => { buf += s; return true; };
    try { printTable({ title: kind + " \"" + nsp + "." + rel + "\"", fields: relkind === "S" ? [t("Type"), t("Start"), t("Minimum"), t("Maximum"), t("Increment"), t("Cycles?"), t("Cache")] : [t("Column"), t("Type"), t("Collation"), t("Nullable"), t("Default")], rows: relkind === "S" ? await q("SELECT pg_catalog.format_type(seqtypid, NULL), seqstart, seqmin, seqmax, seqincrement, CASE WHEN seqcycle THEN 'yes' ELSE 'no' END, seqcache FROM pg_catalog.pg_sequence WHERE seqrelid = '" + oid + "';") : rows, footer: false }); }
    finally { process.stdout.write = realOut; conf.tuples = save; }
    out(buf.endsWith("\n\n") ? buf.slice(0, -1) : buf);
    if (relkind === "r" || relkind === "p") {
      const idx = await q("SELECT c2.relname, i.indisprimary, i.indisunique, i.indisclustered, i.indisvalid, pg_catalog.pg_get_indexdef(i.indexrelid, 0, true), pg_catalog.pg_get_constraintdef(con.oid, true), contype, condeferrable, condeferred, i.indisreplident, c2.reltablespace FROM pg_catalog.pg_class c, pg_catalog.pg_class c2, pg_catalog.pg_index i LEFT JOIN pg_catalog.pg_constraint con ON (conrelid = i.indrelid AND conindid = i.indexrelid AND contype IN ('p','u','x')) WHERE c.oid = '" + oid + "' AND c.oid = i.indrelid AND i.indexrelid = c2.oid ORDER BY i.indisprimary DESC, c2.relname;");
      if (idx.length) {
        out("Indexes:\n");
        for (const [iname, primary, unique, clustered, valid, indexdef, condef, contype, deferrable, deferred] of idx) {
          let s = "    \"" + iname + "\"";
          if (contype === "x") s += " " + condef;
          else {
            if (primary === "t") s += " PRIMARY KEY,"; else if (unique === "t") s += contype === "u" ? " UNIQUE CONSTRAINT," : " UNIQUE,";
            const usingAt = indexdef.indexOf(" USING ");
            s += " " + (usingAt >= 0 ? indexdef.slice(usingAt + 7) : indexdef);
            if (deferrable === "t") s += " DEFERRABLE"; if (deferred === "t") s += " INITIALLY DEFERRED";
          }
          if (clustered === "t") s += " CLUSTER"; if (valid !== "t") s += " INVALID";
          out(s + "\n");
        }
      }
      const checks = await q("SELECT r.conname, pg_catalog.pg_get_constraintdef(r.oid, true) FROM pg_catalog.pg_constraint r WHERE r.conrelid = '" + oid + "' AND r.contype = 'c' ORDER BY 1;");
      if (checks.length) { out("Check constraints:\n"); for (const [n, d] of checks) out("    \"" + n + "\" " + d + "\n"); }
      const fks = await q("SELECT true as sametable, conname, pg_catalog.pg_get_constraintdef(r.oid, true) as condef, conrelid::pg_catalog.regclass AS ontable FROM pg_catalog.pg_constraint r WHERE r.conrelid = '" + oid + "' AND r.contype = 'f' AND conparentid = 0 ORDER BY conname");
      if (fks.length) { out("Foreign-key constraints:\n"); for (const [, n, d] of fks) out("    \"" + n + "\" " + d + "\n"); }
      const refs = await q("SELECT conname, conrelid::pg_catalog.regclass AS ontable, pg_catalog.pg_get_constraintdef(oid, true) AS condef FROM pg_catalog.pg_constraint c WHERE confrelid IN (SELECT pg_catalog.pg_partition_ancestors('" + oid + "') UNION ALL VALUES ('" + oid + "'::pg_catalog.regclass)) AND contype = 'f' AND conparentid = 0 ORDER BY conname;");
      if (refs.length) { out("Referenced by:\n"); for (const [n, t2, d] of refs) out("    TABLE \"" + t2 + "\" CONSTRAINT \"" + n + "\" " + d + "\n"); }
    } else if (relkind === "v" || relkind === "m") {}
    out("\n");
  }
  return true;
}

// ---- scripts: statements and meta-commands, as psql's lexer splits them ----
async function script(text, file) {
  const saveWhere = where;
  where = file && file !== "-" ? "psql:" + file + ":" : null;
  let sql = "", startLine = 1, lineNo = 0, ok = true;
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  let inq = null, dollar = null, block = 0;
  const flush = async () => {
    const s = sql.trim();
    sql = "";
    if (!s) return true;
    if (where !== null) where = "psql:" + file + ":" + startLine + ": ";
    const r = await run(s.endsWith(";") ? s : s);
    return r;
  };
  for (const line of lines) {
    lineNo++;
    if (!sql.trim() && !inq && !dollar && block === 0 && line.trimStart().startsWith("\\")) {
      if (where !== null) where = "psql:" + file + ":" + lineNo + ": ";
      const r = await meta(line);
      if (r === "quit") { where = saveWhere; return "quit"; }
      if (!r) { ok = false; if (onErrorStop) { where = saveWhere; return "stop"; } }
      continue;
    }
    if (!sql.trim()) startLine = lineNo;
    for (let k = 0; k < line.length; k++) {
      const c = line[k];
      if (inq) { sql += c; if (c === inq) inq = null; continue; }
      if (dollar) { if (line.startsWith(dollar, k)) { sql += dollar; k += dollar.length - 1; dollar = null; } else sql += c; continue; }
      if (block) { sql += c; if (c === "*" && line[k + 1] === "/") { sql += "/"; k++; block--; } else if (c === "/" && line[k + 1] === "*") { sql += "*"; k++; block++; } continue; }
      if (c === "-" && line[k + 1] === "-") { if (sql.trim()) sql += line.slice(k); break; }
      if (c === "/" && line[k + 1] === "*") { block++; sql += "/*"; k++; continue; }
      if (c === "'" || c === "\"") { inq = c; sql += c; continue; }
      if (c === "$") { const m = /^\$([A-Za-z_][A-Za-z_0-9]*)?\$/.exec(line.slice(k)); if (m && !/[A-Za-z_0-9]/.test(line[k - 1] ?? "")) { dollar = m[0]; sql += m[0]; k += m[0].length - 1; continue; } }
      if (c === ";") {
        sql += ";";
        if (!(await flush())) { ok = false; if (onErrorStop) { where = saveWhere; return "stop"; } }
        startLine = lineNo;
        continue;
      }
      sql += c;
    }
    sql += "\n";
  }
  if (sql.trim()) { if (!(await flush())) { ok = false; if (onErrorStop) { where = saveWhere; return "stop"; } } }
  where = saveWhere;
  return ok;
}

let code = 0;
if (conf.single) await pg.query("BEGIN");
if (actions.length) {
  for (const [kind, arg] of actions) {
    let r;
    if (kind === "c") r = arg.trimStart().startsWith("\\") ? await meta(arg) : await run(arg);
    else r = await script(arg === "-" ? readFileSync(0, "utf8") : readFileSync(arg, "utf8"), arg);
    if (r === "quit") break;
    if (r === "stop") { code = 3; break; }
    // (a script's errors do not make its exit code, as psql's: ON_ERROR_STOP does, 3)
    code = r || kind === "f" ? 0 : 1;
    if (!r && kind === "c" && onErrorStop) break;
  }
} else if (process.stdin.isTTY) {
  out("psql (" + VERSION.split(" ")[2] + ", server " + (pg.parameters.server_version ?? "?") + ")\nType \"help\" for help.\n\n");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  let buf = "";
  const prompt = () => { rl.setPrompt(conf.db + (buf ? "-# " : "=# ")); rl.prompt(); };
  prompt();
  for await (const line of rl) {
    if (!buf && line.trim() === "help") out("You are using psql, the command-line interface to PostgreSQL.\nType:  \\q to quit\n");
    else if (!buf && line.trimStart().startsWith("\\")) { if ((await meta(line)) === "quit") break; }
    else { buf += (buf ? "\n" : "") + line; if (/;\s*$/.test(line)) { await script(buf, null); buf = ""; } }
    prompt();
  }
  rl.close();
} else {
  const r = await script(readFileSync(0, "utf8"), null);
  if (r === "stop") code = 3;
}
if (conf.single) await pg.query(code === 0 ? "COMMIT" : "ROLLBACK");
pg.close();
process.exit(code);
