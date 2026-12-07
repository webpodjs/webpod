#!/usr/bin/env node
// psql of @webpodjs/tool-postgres: psql's common use in JavaScript (a WASI program cannot open a connection), over the
// protocol (pgwire.mjs): -c and -f, a script on stdin, a prompt on a terminal; psql's output formats (aligned, -A,
// -t, -x, --csv, -F, -R, -P null=), its errors, its meta-commands \q \d \dt \di \dv \ds \dn \du \l \x \echo \i
// \conninfo \set \unset \copy \restrict \unrestrict, its variables (-v, \set; :name, :'name', :"name" and :{?name} in a
// script's statements and in meta-commands' arguments; ON_ERROR_STOP, QUIET, ERROR, SQLSTATE, ROW_COUNT, ...), COPY
// FROM STDIN (its data from the script, up to a line \., or psql's stdin) and TO STDOUT, and its exit codes (1, 2 for a
// connection, 3 for ON_ERROR_STOP).
import { spawnSync } from "node:child_process";
import { closeSync, openSync, readFileSync, readSync, writeSync } from "node:fs";
import os from "node:os";
import readline from "node:readline";
import { isatty } from "node:tty";
import { connect, keepSession } from "./pgwire.mjs";

const VERSION = "psql (PostgreSQL) 19.0";
const argv = process.argv.slice(2);
const actions = [];
// "psql:<file>:<line>: " in a script of a file (-f, \i): errors' prefix
let where = null;
const conf = { host: process.env.PGHOST, port: process.env.PGPORT, user: process.env.PGUSER, db: process.env.PGDATABASE, format: "aligned", tuples: false, expanded: false, fsep: null, rsep: "\n", null: "", single: false };

// ---- variables (psql's variables.c): built-in ones with their defaults, set again at \unset ----
const DEFAULTS = { AUTOCOMMIT: "on", COMP_KEYWORD_CASE: "preserve-upper", ECHO: "none", ECHO_HIDDEN: "off", FETCH_COUNT: "0", HIDE_TABLEAM: "off", HIDE_TOAST_COMPRESSION: "off", HISTCONTROL: "none", HISTSIZE: "500", IGNOREEOF: "0", ON_ERROR_ROLLBACK: "off", ON_ERROR_STOP: "off", QUIET: "off", SHOW_ALL_RESULTS: "on", SHOW_CONTEXT: "errors", SINGLELINE: "off", SINGLESTEP: "off", VERBOSITY: "default" };
const BOOLS = new Set(["AUTOCOMMIT", "HIDE_TABLEAM", "HIDE_TOAST_COMPRESSION", "ON_ERROR_STOP", "QUIET", "SHOW_ALL_RESULTS", "SINGLELINE", "SINGLESTEP"]);
const vars = { ...DEFAULTS, ENCODING: "UTF8", LAST_ERROR_MESSAGE: "", LAST_ERROR_SQLSTATE: "00000", PROMPT1: "%/%R%x%# ", PROMPT2: "%/%R%x%# ", PROMPT3: ">> ", VERSION: "PostgreSQL 19.0 (psql of @webpodjs/tool-postgres, JavaScript)", VERSION_NAME: "19.0", VERSION_NUM: "190000" };
// (on, off, true, false, yes, no, 1, 0 and their unique prefixes, as ParseVariableBool)
const parseBool = (v) => {
  const s = String(v ?? "").toLowerCase();
  if (!s) return null;
  if ("true".startsWith(s) || "yes".startsWith(s) || (s.length > 1 && "on".startsWith(s)) || s === "1") return true;
  if ("false".startsWith(s) || "no".startsWith(s) || (s.length > 1 && "off".startsWith(s)) || s === "0") return false;
  return null;
};
const isOn = (name) => parseBool(vars[name]) === true;
const VAR_NAME = /^[A-Za-z0-9_\u0080-\uffff]+$/;
// A variable set (value null: unset); false, with psql's error, for a value its hook does not take.
const setVar = (name, value) => {
  if (value === null) { if (name in DEFAULTS) vars[name] = DEFAULTS[name]; else delete vars[name]; return true; }
  if (BOOLS.has(name) && parseBool(value) === null) { logError("unrecognized value \"" + value + "\" for \"" + name + "\": Boolean expected"); return false; }
  vars[name] = value;
  return true;
};

const usage = () => { process.stderr.write("Try \"psql --help\" for more information.\n"); process.exit(1); };
const positional = [];
const cliVars = [];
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
    // (NAME=VALUE sets it, NAME alone unsets it)
    case "-v": case "--set": case "--variable": { const s = take(), e = s.indexOf("="); cliVars.push(e < 0 ? [s, null] : [s.slice(0, e), s.slice(e + 1)]); break; }
    case "-A": case "--no-align": conf.format = "unaligned"; break;
    case "-t": case "--tuples-only": conf.tuples = true; break;
    case "-x": case "--expanded": conf.expanded = true; break;
    case "-q": case "--quiet": vars.QUIET = "on"; break;
    case "-e": case "--echo-queries": vars.ECHO = "queries"; break;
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
if (conf.fsep === null) conf.fsep = conf.format === "csv" ? "," : "|";
for (const [k, v] of cliVars) if (!setVar(k, v)) process.exit(1);

let pg;
try { pg = await connect({ host: conf.host, port: conf.port, user: conf.user, database: conf.db, password }); }
catch (e) {
  const why = e.code === "ECONNREFUSED" ? "Connection refused\n\tIs the server running on that host and accepting TCP/IP connections?" : (e.fields ? e.fields.S + ":  " + e.fields.M : e.message);
  process.stderr.write("psql: error: connection to server at \"" + conf.host + "\", port " + conf.port + " failed: " + why + "\n");
  process.exit(2);
}
// (the session's settings and SQL PREPAREs put back at the end: PGlite's one backend keeps them for every connection)
const restore = await keepSession(pg);
// (the connection's, as psql's SyncVariables)
{
  const sv = pg.parameters.server_version ?? "";
  const [maj = 0, min = 0] = sv.split(/[^0-9]+/).map(Number);
  Object.assign(vars, { DBNAME: conf.db, USER: conf.user, HOST: conf.host, PORT: String(conf.port), SERVER_VERSION_NAME: sv, SERVER_VERSION_NUM: String(maj >= 10 ? maj * 10000 + min : maj * 10000 + min * 100) });
}

// ---- output (psql's print.c, border 1) ----
const WIDE = /[\u1100-\u115F\u2E80-\u303E\u3041-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA000-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]|[\u{1F300}-\u{1F64F}\u{1F900}-\u{1F9FF}\u{20000}-\u{3FFFD}]/u;
const width = (s) => { let w = 0; for (const ch of s) w += WIDE.test(ch) ? 2 : /\p{Mn}/u.test(ch) ? 0 : 1; return w; };
const NUMERIC = new Set([20, 21, 23, 700, 701, 1700, 26, 28, 5069, 29, 790]);
const out = (s) => process.stdout.write(s);
// The exit once stdout and stderr are written out: to a pipe node writes what does not fit at once later, and
// process.exit drops it (psql ... | less, a COPY TO STDOUT's data).
const exitWritten = (code) => { let n = 2; const done = () => --n || process.exit(code); process.stdout.write("", done); process.stderr.write("", done); };
const cellText = (v) => (v === null ? conf.null : v);
const rowsWord = (n) => "(" + n + (n === 1 ? " row)" : " rows)");
// A cell's lines as aligned output shows them (pg_wcsformat): a tab as spaces to the next multiple of 8 columns, \r
// and other control characters as \r and \xNN.
const lines = (s) => s.split("\n").map((l) => {
  if (!/[\x00-\x1f\x7f]/.test(l)) return l;
  let o = "", w = 0;
  for (const ch of l) {
    if (ch === "\t") do { o += " "; w++; } while (w % 8);
    else if (ch === "\r") { o += "\\r"; w += 2; }
    else if (ch < " " || ch === "\x7f") { o += "\\x" + ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"); w += 4; }
    else { o += ch; w += width(ch); }
  }
  return o;
});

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
  const headLines = fields.map((f) => lines(f.name));
  const cells = rows.map((r) => r.map((v) => lines(cellText(v))));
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
  const heads = fields.map((f) => lines(f.name)), cells = rows.map((r) => r.map((v) => lines(cellText(v))));
  const hw = Math.max(...heads.flat().map(width));
  // (print_aligned_vertical's widths: the data's at least what the record header lines need, a column more for the +
  // of a value's lines)
  const multi = cells.some((r) => r.some((c) => c.length > 1)), sw = multi ? 4 : 3;
  const dw = Math.max(hw + sw + Math.max(...cells.flat(2).map(width)), conf.tuples ? 0 : 12 + String(rows.length).length) - hw - sw;
  // A record's header line (print_aligned_vertical_line): "-[ RECORD n ]" (tuples only: none, between records), with
  // dashes to the header column's width, its +, then dashes to the data's.
  const rule = (n) => {
    const t = n ? "[ RECORD " + n + " ]" : "";
    let s = "-" + t, rec = t.length + 1;
    s += "-".repeat(Math.max(0, hw - rec));
    rec -= hw;
    if (rec-- <= 0) s += "-";
    if (rec-- <= 0) s += "+";
    if (rec-- <= 0) s += "-";
    rec = Math.max(rec, 0);
    return s + "-".repeat(Math.max(dw, rec) - rec) + "\n";
  };
  if (title && !conf.tuples) out(title + "\n");
  rows.forEach((r, k) => {
    if (!conf.tuples) out(rule(k + 1));
    else if (k) out(rule(0));
    r.forEach((v, j) => {
      const h = heads[j], d = cells[k][j];
      // (the column's name and its value, line by line: a line with more after it ends with +)
      for (let hl = 0, dl = 0; hl < h.length || dl < d.length; ) {
        let line = hl < h.length ? h[hl] + " ".repeat(hw - width(h[hl])) + (hl + 1 < h.length ? "+" : " ") : " ".repeat(hw + 1);
        hl++;
        line += "|";
        if (dl < d.length) { line += " " + d[dl] + (dl + 1 < d.length ? " ".repeat(dw - width(d[dl])) + "+" : ""); dl++; }
        out(line + "\n");
      }
    });
  });
  out("\n");
}

// ---- errors and notices ----
// An error's position in its query (libpq's reportErrorPosition): "LINE n: " and the line (tabs as spaces), cut to 60
// columns with "..." about the position (10 columns kept after it when it can), then the caret under it.
function position(sql, loc) {
  const ch = Array.from(sql), scr = [];
  let line = 1, ibeg = 0, iend = -1, col = 0, cno = 0;
  for (; cno < ch.length; cno++) {
    scr[cno] = col;
    const c = ch[cno];
    if (c === "\t") ch[cno] = " ";
    else if (c === "\r" || c === "\n") {
      if (cno < loc) { if (c === "\r" || cno === 0 || ch[cno - 1] !== "\r") line++; ibeg = cno + 1; }
      else { iend = cno; break; }
    }
    col += Math.max(1, width(ch[cno]));
  }
  if (iend < 0) { iend = cno; scr[iend] = col; }
  if (loc < 0 || loc > cno) return "";
  let begCut = false, endCut = false;
  if (scr[iend] - scr[ibeg] > 60) {
    if (scr[ibeg] + 60 >= scr[loc] + 10) { while (scr[iend] - scr[ibeg] > 60) iend--; endCut = true; }
    else {
      while (scr[loc] + 10 < scr[iend]) { iend--; endCut = true; }
      while (scr[iend] - scr[ibeg] > 60) { ibeg++; begCut = true; }
    }
  }
  const prefix = "LINE " + line + ": " + (begCut ? "..." : "");
  return prefix + ch.slice(ibeg, iend).join("") + (endCut ? "..." : "") + "\n" + " ".repeat(width(prefix) + scr[loc] - scr[ibeg]) + "^\n";
}
const report = (f, sql) => {
  let s = (where ?? "") + f.S + ":  " + f.M + "\n";
  if (f.P && sql) s += position(sql, Number(f.P) - 1);
  if (f.D) s += "DETAIL:  " + f.D + "\n";
  if (f.H) s += "HINT:  " + f.H + "\n";
  // (an error's, as SHOW_CONTEXT errors: not a notice's)
  if (f.q && f.S !== "NOTICE" && f.S !== "WARNING" && f.S !== "INFO") s += "QUERY:  " + f.q + "\n";
  if (f.W && /^(ERROR|FATAL|PANIC)$/.test(f.S)) s += "CONTEXT:  " + f.W + "\n";
  process.stderr.write(s);
};
// psql's own errors (pg_log_error): "psql:<file>:<line>: error: " before them in a file's script.
function logError(msg) { process.stderr.write((where ? where + "error: " : "") + msg + "\n"); }
// ---- meta-commands ----
const REL = (kinds, extra = "", table = false) => "SELECT n.nspname as \"Schema\",\n  c.relname as \"Name\",\n  CASE c.relkind WHEN 'r' THEN 'table' WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized view' WHEN 'i' THEN 'index' WHEN 'S' THEN 'sequence' WHEN 't' THEN 'TOAST table' WHEN 'f' THEN 'foreign table' WHEN 'p' THEN 'partitioned table' WHEN 'I' THEN 'partitioned index' END as \"Type\",\n  pg_catalog.pg_get_userbyid(c.relowner) as \"Owner\"" + (table ? ",\n  c2.relname as \"Table\"" : "") + "\nFROM pg_catalog.pg_class c\n     LEFT JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace" + (table ? "\n     LEFT JOIN pg_catalog.pg_index i ON i.indexrelid = c.oid\n     LEFT JOIN pg_catalog.pg_class c2 ON i.indrelid = c2.oid" : "") + "\nWHERE c.relkind IN (" + kinds + ")\n      AND n.nspname <> 'pg_catalog'\n      AND n.nspname !~ '^pg_toast'\n      AND n.nspname <> 'information_schema'\n  AND pg_catalog.pg_table_is_visible(c.oid)" + extra + "\nORDER BY 1,2;";
const like = (pat) => pat ? "\n  AND c.relname OPERATOR(pg_catalog.~) '^(" + pat.replace(/'/g, "''").replace(/\*/g, ".*").replace(/\?/g, ".") + ")$' COLLATE pg_catalog.default" : "";
const oneKind = (kinds, pattern) => ["List of " + kinds, "Did not find any " + kinds + (pattern ? " named \"" + pattern + "\"" : "") + "."];
async function listing(sql, title, empty) {
  const { results } = await pg.query(sql);
  const r = results.find((x) => x.error || x.fields);
  if (r?.error) { report(r.error, null); return false; }
  if (!r.rows.length && empty) { if (!isOn("QUIET")) logError(empty); return true; }
  printTable({ title, fields: r.fields, rows: r.rows });
  return true;
}
// A meta-command's arguments as psql's lexer splits them (OT_NORMAL): words; 'text' with its escapes (\n, \t, \b, \r,
// \f, octal, \xHH; '' a quote); "text" kept with its quotes; `command` its output (less one newline); :name, :'name',
// :"name" and :{?name} outside quotes; \\ the end of them.
const ESC = { n: "\n", t: "\t", b: "\b", r: "\r", f: "\f" };
function metaArgs(s) {
  const args = [];
  let i = 0;
  for (;;) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length || s.startsWith("\\\\", i)) break;
    let arg = "";
    while (i < s.length && !/\s/.test(s[i]) && !s.startsWith("\\\\", i)) {
      const c = s[i];
      if (c === "'") {
        for (i++; i < s.length; ) {
          if (s[i] === "'") { if (s[i + 1] === "'") { arg += "'"; i += 2; continue; } i++; break; }
          if (s[i] === "\\" && i + 1 < s.length) {
            const d = s[i + 1];
            let m;
            if (d in ESC) { arg += ESC[d]; i += 2; }
            else if ((m = /^[0-7]{1,3}/.exec(s.slice(i + 1)))) { arg += String.fromCharCode(parseInt(m[0], 8)); i += 1 + m[0].length; }
            else if (d === "x" && (m = /^[0-9a-fA-F]{1,2}/.exec(s.slice(i + 2)))) { arg += String.fromCharCode(parseInt(m[0], 16)); i += 2 + m[0].length; }
            else { arg += d; i += 2; }
            continue;
          }
          arg += s[i++];
        }
        continue;
      }
      if (c === "\"") {
        const from = i;
        for (i++; i < s.length; i++) if (s[i] === "\"") { if (s[i + 1] === "\"") i++; else { i++; break; } }
        arg += s.slice(from, i);
        continue;
      }
      if (c === "`") {
        const e = s.indexOf("`", i + 1), cmd = s.slice(i + 1, e < 0 ? s.length : e);
        i = e < 0 ? s.length : e + 1;
        const r = spawnSync("/bin/sh", ["-c", cmd], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
        arg += (r.stdout ?? "").replace(/\n$/, "");
        continue;
      }
      if (c === ":") { const v = interpolate(s, i); if (v) { arg += v.text; i = v.end; continue; } }
      arg += c; i++;
    }
    args.push(arg);
  }
  return args;
}
// A variable's value at s[k] (":"): :name its text (raw: the statement's lexer goes on through it), :'name' a literal,
// :"name" an identifier, :{?name} TRUE or FALSE; null for another colon or a variable not set (the text stays).
const VAR_RE = /^:(?:\{\?([A-Za-z0-9_\u0080-\uffff]+)\}|'([A-Za-z0-9_\u0080-\uffff]+)'|"([A-Za-z0-9_\u0080-\uffff]+)"|([A-Za-z0-9_\u0080-\uffff]+))/;
// (PQescapeLiteral's and PQescapeIdentifier's quoting: a value with a backslash as E'...')
const escLiteral = (v) => (v.includes("\\") ? " E'" + v.replaceAll("\\", "\\\\").replaceAll("'", "''") + "'" : "'" + v.replaceAll("'", "''") + "'");
const escIdent = (v) => "\"" + v.replaceAll("\"", "\"\"") + "\"";
function interpolate(s, k) {
  const m = VAR_RE.exec(s.slice(k, k + 200));
  if (!m) return null;
  const end = k + m[0].length;
  if (m[1] !== undefined) return { text: m[1] in vars ? "TRUE" : "FALSE", end };
  const name = m[2] ?? m[3] ?? m[4];
  if (!(name in vars)) return null;
  return { text: m[2] !== undefined ? escLiteral(vars[name]) : m[3] !== undefined ? escIdent(vars[name]) : vars[name], end, raw: m[4] !== undefined };
}
const strerror = (e) => ({ ENOENT: "No such file or directory", EACCES: "Permission denied", EISDIR: "Is a directory", ENOTDIR: "Not a directory", EEXIST: "File exists" })[e?.code] ?? String(e?.message ?? e);

// \copy (psql's copy.c): { table [(columns)] | (query) } { from | to } { 'file' | file | stdin | stdout | pstdin |
// pstdout | program 'command' } [options], as COPY ... FROM STDIN or TO STDOUT whose data psql reads or writes.
function parseCopy(s) {
  let i = 0;
  const skipQuoted = (q) => { for (i++; i < s.length; i++) if (s[i] === q) { if (s[i + 1] === q) i++; else { i++; return; } } };
  while (i < s.length && /\s/.test(s[i])) i++;
  if (i >= s.length) return "\\copy: arguments required";
  const start = i;
  let depth = 0, dir = null;
  while (i < s.length) {
    const c = s[i];
    if (c === "'" || c === "\"") { skipQuoted(c); continue; }
    if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (depth === 0 && (i === start || /[\s)]/.test(s[i - 1]))) {
      const m = /^(from|to)(?=\s|$)/i.exec(s.slice(i));
      if (m) { dir = m[1].toLowerCase(); break; }
    }
    i++;
  }
  if (!dir || i === start) return "\\copy: parse error at " + (dir ? "\"" + dir + "\"" : "end of line");
  const before = s.slice(start, i).trim();
  i += dir.length;
  while (i < s.length && /\s/.test(s[i])) i++;
  if (i >= s.length) return "\\copy: parse error at end of line";
  const word = () => {
    if (s[i] === "'") { const from = i; skipQuoted("'"); return { quoted: true, text: s.slice(from + 1, i - 1).replaceAll("''", "'") }; }
    const from = i;
    while (i < s.length && !/[\s;]/.test(s[i])) i++;
    return { quoted: false, text: s.slice(from, i) };
  };
  const target = word(), kw = target.quoted ? "" : target.text.toLowerCase();
  const p = { before, from: dir === "from", file: null, program: null, stdio: false, psqlInout: false };
  if (kw === "stdin" || kw === "stdout") p.stdio = true;
  else if (kw === "pstdin" || kw === "pstdout") { p.stdio = true; p.psqlInout = true; }
  else if (kw === "program") {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (s[i] !== "'") return "\\copy: parse error at " + (i < s.length ? "\"" + s.slice(i).split(/\s/)[0] + "\"" : "end of line");
    p.program = word().text;
  } else p.file = target.text;
  p.after = s.slice(i);
  return p;
}
async function slashCopy(text, src, file) {
  const p = parseCopy(text);
  if (typeof p === "string") { logError(p); return false; }
  const sql = "COPY " + p.before + (p.from ? " FROM STDIN " : " TO STDOUT ") + p.after;
  let data = null, fd = null;
  const CHUNK = 1 << 16, chunks = (b) => { const a = []; for (let o = 0; o < b.length; o += CHUNK) a.push(b.subarray(o, o + CHUNK)); return a; };
  // (a program's exit that is not 0 fails the command, after its COPY's count, as psql's pclose_check)
  let progErr = null;
  const exited = (r) => { if (r.status !== 0) progErr = p.program + ": " + (r.signal ? "child process was terminated by signal " + (os.constants.signals[r.signal] ?? r.signal) : "child process exited with exit code " + r.status); };
  if (p.from && p.program !== null) {
    const r = spawnSync("/bin/sh", ["-c", p.program], { stdio: ["ignore", "pipe", "inherit"], maxBuffer: 1 << 30 });
    if (r.error) { logError("could not execute command \"" + p.program + "\": " + strerror(r.error)); return false; }
    exited(r);
    data = chunks(r.stdout);
  } else if (p.from && p.file !== null) {
    try { data = chunks(readFileSync(p.file)); } catch (e) { logError(p.file + ": " + strerror(e)); return false; }
  } else if (!p.from && p.file !== null) {
    try { fd = openSync(p.file, "w"); } catch (e) { logError(p.file + ": " + strerror(e)); return false; }
  }
  // (stdin: the script's own lines, its command source's; pstdin: psql's stdin)
  const { results } = await pg.query(sql, { in: () => data ?? (p.psqlInout ? stdinSource() : src).copy(file) });
  track(results);
  let ok = true;
  for (const r of results) {
    if (r.error) { report(r.error, sql); ok = false; continue; }
    if (r.notice) { report(r.notice, null); continue; }
    if (r.copyOut) {
      if (fd !== null) for (const d of r.copyOut) writeSync(fd, d);
      else if (p.program === null) for (const d of r.copyOut) process.stdout.write(d);
    }
    // (COPY n, but for data written to stdout; a program's output after it, as psql's at its pclose)
    if (r.command && !isOn("QUIET") && (p.from || !p.stdio)) out(r.command + "\n");
    if (r.copyOut && fd === null && p.program !== null) exited(spawnSync("/bin/sh", ["-c", p.program], { input: Buffer.concat(r.copyOut), stdio: ["pipe", "inherit", "inherit"] }));
  }
  if (fd !== null) closeSync(fd);
  if (progErr !== null) { logError(progErr); ok = false; }
  return ok;
}

let restricted = null;
async function meta(line, src, file) {
  const m = /^\s*\\([^\s\\]*)/.exec(line), cmd = m[1], rest = line.slice(m[0].length);
  // (pg_dump's \restrict: until its \unrestrict, no other meta-command)
  if (restricted !== null && cmd !== "unrestrict") { logError("backslash commands are restricted; only \\unrestrict is allowed"); return false; }
  const args = () => metaArgs(rest);
  switch (cmd) {
    case "q": case "quit": return "quit";
    case "x": { const a = args(); conf.expanded = a[0] ? /^(on|1|true)$/i.test(a[0]) : !conf.expanded; out("Expanded display is " + (conf.expanded ? "on" : "off") + ".\n"); return true; }
    case "echo": { const a = args(), nl = a[0] !== "-n"; if (!nl) a.shift(); out(a.join(" ") + (nl ? "\n" : "")); return true; }
    case "conninfo": out("You are connected to database \"" + conf.db + "\" as user \"" + conf.user + "\" on host \"" + conf.host + "\" at port \"" + conf.port + "\".\n"); return true;
    case "set": {
      const a = args();
      if (!a.length) { for (const k of Object.keys(vars).sort()) out(k + " = '" + vars[k] + "'\n"); return true; }
      if (!VAR_NAME.test(a[0])) { logError("invalid variable name: \"" + a[0] + "\""); return false; }
      return setVar(a[0], a.slice(1).join(""));
    }
    case "unset": { const a = args(); if (!a.length) { logError("\\unset: missing required argument"); return false; } return setVar(a[0], null); }
    case "copy": return slashCopy(rest, src, file);
    case "restrict": { const a = args(); if (!a.length) { logError("\\restrict: missing required argument"); return false; } restricted = a[0]; return true; }
    case "unrestrict": {
      const a = args();
      if (restricted === null) { logError("\\unrestrict: not currently in restricted mode"); return false; }
      if (!a.length) { logError("\\unrestrict: missing required argument"); return false; }
      if (a[0] !== restricted) { logError("\\unrestrict: wrong key"); return false; }
      restricted = null;
      return true;
    }
    // One kind of relation: psql 18's title and message name it.
    case "dt": case "dt+": { const a = args(); return listing(REL("'r','p',''", like(a[0])), ...oneKind("tables", a[0])); }
    case "di": { const a = args(); return listing(REL("'i','I',''", like(a[0]), true), ...oneKind("indexes", a[0])); }
    case "dv": { const a = args(); return listing(REL("'v',''", like(a[0])), ...oneKind("views", a[0])); }
    case "ds": { const a = args(); return listing(REL("'S',''", like(a[0])), ...oneKind("sequences", a[0])); }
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
      const a = args();
      if (!a[0]) return listing(REL("'r','p','v','m','S','f',''"), "List of relations", "Did not find any relations.");
      return describeFull(a[0]);
    }
    case "i": case "include": {
      const a = args();
      if (!a.length) { logError("\\" + cmd + ": missing required argument"); return false; }
      let text;
      try { text = readFileSync(a[0], "utf8"); } catch (e) { logError(a[0] + ": " + strerror(e)); return false; }
      return script(source(text), a[0]);
    }
    case "?": out("General\n  \\q                     quit psql\nInformational\n  \\d[t|i|v|s|n|u] [NAME] describe\n  \\l                     list databases\nFormatting\n  \\x [on|off]            toggle expanded output\n  \\echo [-n] [STRING]    write string to standard output\nInput/Output\n  \\copy ...              perform SQL COPY with data stream to the client host\n  \\i FILE                execute commands from file\nVariables\n  \\set [NAME [VALUE]]    set internal variable, or list all if no parameters\n  \\unset NAME            unset (delete) internal variable\nConnection\n  \\conninfo              display information about current connection\n"); return true;
    default:
      logError("invalid command \\" + cmd);
      if (isatty(0) && !actions.length) process.stderr.write("Try \\? for help.\n");
      return false;
  }
}

// \d NAME, psql's form: its columns, then Indexes, Check constraints, Foreign-key constraints, Referenced by.
async function describeFull(name) {
  const q = async (sql) => { const { results } = await pg.query(sql); const r = results.find((x) => x.error || x.fields); if (r.error) throw r.error; return r.rows; };
  const pat = name.replace(/'/g, "''").replace(/\*/g, ".*").replace(/\?/g, ".");
  const found = await q("SELECT c.oid, n.nspname, c.relname, c.relkind FROM pg_catalog.pg_class c LEFT JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE c.relname OPERATOR(pg_catalog.~) '^(" + pat + ")$' COLLATE pg_catalog.default AND pg_catalog.pg_table_is_visible(c.oid) ORDER BY 2, 3;");
  if (!found.length) { if (!isOn("QUIET")) logError("Did not find any relation named \"" + name + "\"."); return false; }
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
// A source of lines (a file's, stdin's): its statements', and COPY FROM STDIN's data (to a line \. or its end; the
// script's errors then at that line).
function source(text) {
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const src = { lines, pos: 0 };
  src.copy = (file) => {
    const data = [];
    while (src.pos < src.lines.length) {
      const l = src.lines[src.pos++];
      if (l === "\\." || l === "\\.\r") break;
      data.push(Buffer.from(l + "\n"));
    }
    if (file) where = "psql:" + (file === "-" ? "<stdin>" : file) + ":" + src.pos + ": ";
    return data;
  };
  return src;
}
let stdinSrc = null;
// stdin whole, to its end: a pipe's writer may not have written all yet (and node makes stdin's pipe non-blocking once
// process.stdin is touched: a read is EAGAIN then, not the end of the script)
function readStdin() {
  const chunks = [], buf = Buffer.alloc(1 << 16), wait = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    let n;
    try { n = readSync(0, buf, 0, buf.length, null); } catch (e) {
      if (e.code === "EAGAIN") { Atomics.wait(wait, 0, 0, 5); continue; }
      break; // (EOF; no stdin, a directory)
    }
    if (n === 0) break;
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks).toString("utf8");
}
const stdinSource = () => (stdinSrc ??= source(readStdin()));
// (-c's: stdin read when a COPY wants its data, not before)
const stdinLater = { copy: (file) => stdinSource().copy(file) };

// psql's variables after a query: ERROR, SQLSTATE, ROW_COUNT, and LAST_ERROR_MESSAGE and LAST_ERROR_SQLSTATE.
function track(results) {
  const err = results.find((r) => r.error)?.error, last = results.findLast((r) => r.command);
  vars.ERROR = err ? "true" : "false";
  vars.SQLSTATE = err ? err.C ?? "XX000" : "00000";
  vars.ROW_COUNT = err ? "0" : String(Number(/ (\d+)$/.exec(last?.command ?? "")?.[1] ?? 0));
  if (err) { vars.LAST_ERROR_MESSAGE = err.M; vars.LAST_ERROR_SQLSTATE = err.C ?? "XX000"; }
}

// One query (one -c, or a statement of a script; its COPY FROM STDIN's data from src): its results printed (COPY TO
// STDOUT's data as it is); whether it succeeded.
async function run(sql, src, file) {
  if (vars.ECHO === "queries" || vars.ECHO === "all") out(sql + "\n");
  const { results } = await pg.query(sql, { in: () => src.copy(file) });
  track(results);
  let ok = true;
  for (const r of results) {
    if (r.error) { report(r.error, sql); ok = false; }
    else if (r.notice) report(r.notice, null);
    else if (r.copyOut) for (const d of r.copyOut) process.stdout.write(d);
    else if (r.fields) printTable({ fields: r.fields, rows: r.rows });
    else if (r.command && !isOn("QUIET")) out(r.command + "\n");
  }
  return ok;
}

// A script's statements and meta-commands, from src's next line on (file: its name, for errors' prefix; "-" stdin's):
// true, false (an error), "quit" (\q) or "stop" (an error with ON_ERROR_STOP). A statement's :name, :'name', :"name"
// and :{?name} are its variables' (not in quotes, dollar quotes or comments; a :name's value read on as the statement's
// text, its variables not again).
async function script(src, file) {
  const saveWhere = where;
  const name = file === "-" ? "<stdin>" : file;
  const at = (n) => { if (name) where = "psql:" + name + ":" + n + ": "; };
  where = null;
  let sql = "", ok = true, lineNo = 0;
  let inq = null, dollar = null, block = 0;
  const done = (r) => { where = saveWhere; return r; };
  const flush = async () => {
    const s = sql.trim();
    sql = "";
    if (!s) return true;
    at(lineNo);
    return run(s, src, file);
  };
  while (src.pos < src.lines.length) {
    let line = src.lines[src.pos++];
    lineNo = src.pos;
    if (!sql.trim() && !inq && !dollar && block === 0 && line.trimStart().startsWith("\\")) {
      at(lineNo);
      const r = await meta(line, src, file);
      if (r === "quit" || r === "stop") return done(r);
      if (!r) { ok = false; if (isOn("ON_ERROR_STOP")) return done("stop"); }
      continue;
    }
    let plain = 0;
    for (let k = 0; k < line.length; k++) {
      const c = line[k];
      if (inq) { sql += c; if (c === inq) inq = null; continue; }
      if (dollar) { if (line.startsWith(dollar, k)) { sql += dollar; k += dollar.length - 1; dollar = null; } else sql += c; continue; }
      if (block) { sql += c; if (c === "*" && line[k + 1] === "/") { sql += "/"; k++; block--; } else if (c === "/" && line[k + 1] === "*") { sql += "*"; k++; block++; } continue; }
      if (c === "-" && line[k + 1] === "-") { if (sql.trim()) sql += line.slice(k); break; }
      if (c === "/" && line[k + 1] === "*") { block++; sql += "/*"; k++; continue; }
      if (c === "'" || c === "\"") { inq = c; sql += c; continue; }
      if (c === "$") { const m = /^\$([A-Za-z_][A-Za-z_0-9]*)?\$/.exec(line.slice(k)); if (m && !/[A-Za-z_0-9]/.test(line[k - 1] ?? "")) { dollar = m[0]; sql += m[0]; k += m[0].length - 1; continue; } }
      if (c === ":" && k >= plain) {
        if (line[k + 1] === ":") { sql += "::"; k++; continue; }
        const v = interpolate(line, k);
        if (v?.raw) { line = line.slice(0, k) + v.text + line.slice(v.end); plain = k + v.text.length; k--; continue; }
        if (v) { sql += v.text; k = v.end - 1; continue; }
      }
      if (c === ";") {
        sql += ";";
        if (!(await flush())) { ok = false; if (isOn("ON_ERROR_STOP")) return done("stop"); }
        continue;
      }
      sql += c;
    }
    sql += "\n";
  }
  if (sql.trim()) { if (!(await flush())) { ok = false; if (isOn("ON_ERROR_STOP")) return done("stop"); } }
  return done(ok);
}

let code = 0;
if (conf.single) await pg.query("BEGIN");
if (actions.length) {
  for (const [kind, arg] of actions) {
    let r;
    // (-c: the statement as it is, no variables; a meta-command's arguments have theirs)
    if (kind === "c") r = arg.trimStart().startsWith("\\") ? await meta(arg, stdinLater, null) : await run(arg, stdinLater, null);
    else if (arg === "-") r = await script(stdinSource(), arg);
    else {
      let text;
      try { text = readFileSync(arg, "utf8"); } catch (e) { process.stderr.write("psql: error: " + arg + ": " + strerror(e) + "\n"); code = 1; break; }
      r = await script(source(text), arg);
    }
    if (r === "quit") break;
    if (r === "stop") { code = 3; break; }
    // (a script's errors do not make its exit code, as psql's: ON_ERROR_STOP does, 3)
    code = r || kind === "f" ? 0 : 1;
    if (!r && kind === "c" && isOn("ON_ERROR_STOP")) break;
  }
} else if (isatty(0)) {
  out("psql (" + VERSION.split(" ")[2] + ", server " + (pg.parameters.server_version ?? "?") + ")\nType \"help\" for help.\n\n");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const lines = rl[Symbol.asyncIterator]();
  // (COPY FROM STDIN's data from the terminal, psql's prompt for it)
  const tty = { copy: async () => {
    out("Enter data to be copied followed by a newline.\nEnd with a backslash and a period on a line by itself, or an EOF signal.\n");
    const data = [];
    for (;;) {
      rl.setPrompt(vars.PROMPT3); rl.prompt();
      const { value, done } = await lines.next();
      if (done || value === "\\.") break;
      data.push(Buffer.from(value + "\n"));
    }
    return data;
  } };
  let buf = "";
  const prompt = () => { rl.setPrompt(conf.db + (buf ? "-# " : "=# ")); rl.prompt(); };
  prompt();
  for (;;) {
    const { value: line, done } = await lines.next();
    if (done) break;
    if (!buf && line.trim() === "help") out("You are using psql, the command-line interface to PostgreSQL.\nType:  \\q to quit\n");
    else if (!buf && line.trimStart().startsWith("\\")) { if ((await meta(line, tty, null)) === "quit") break; }
    else { buf += (buf ? "\n" : "") + line; if (/;\s*$/.test(line)) { const src = source(buf); src.copy = tty.copy; await script(src, null); buf = ""; } }
    prompt();
  }
  rl.close();
} else {
  const r = await script(stdinSource(), null);
  if (r === "stop") code = 3;
}
if (conf.single) await pg.query(code === 0 ? "COMMIT" : "ROLLBACK");
// (a server gone meanwhile has no session to put back)
try { await restore(); } catch {}
pg.close();
exitWritten(code);
