#!/usr/bin/env node
// pg_dump of @webpodjs/tool-postgres: PostgreSQL 19's pg_dump as pglite-tools builds it for wasm (its libpq reads and
// writes through two callbacks instead of a socket), in a thread of this program's, its main thread the socket to the
// server: a read of the dump's waits (Atomics.wait) for the bytes the server sends, as on a blocking socket. Plain
// text only (there is no pg_restore here), to a file (-f) or stdout. PGlite is one backend for all connections: what
// pg_dump set for its session (search_path, ...) and the statements it prepared are put back when it is done.
//   pg_dump [-h host] [-p port] [-U user] [-d] [dbname | URI] [-f file] [pg_dump's other options]
import { writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

const OUT = "/tmp/out.sql";

if (!isMainThread) {
  // The dump: pg_dump's main, its libpq's reads and writes the main thread's (data: what a read got, its length ctl[1]).
  const { args, sab } = workerData, ctl = new Int32Array(sab, 0, 2), data = new Uint8Array(sab, 8);
  const { factory } = await import("./pg_dump/pg_dump.mjs");
  let stdout = "", stderr = "";
  const mod = await factory({
    noExitRuntime: false,
    thisProgram: "/usr/bin/pg_dump",
    print: (t) => { stdout += t + "\n"; },
    printErr: (t) => { stderr += t + "\n"; },
    preRun: [(m) => {
      // (pg_dump finds its own program, as find_my_exec)
      m.FS.mkdirTree("/usr/bin");
      m.FS.writeFile("/usr/bin/pg_dump", "");
      m.FS.chmod("/usr/bin/pg_dump", 0o755);
      m.ENV.PATH = "/usr/bin";
      m.onRuntimeInitialized = () => {
        const write = m.addFunction((ptr, len) => { parentPort.postMessage({ write: m.HEAPU8.slice(ptr, ptr + len) }); return len; }, "ipi");
        const read = m.addFunction((ptr, max) => {
          if (max <= 0) return 0;
          Atomics.store(ctl, 0, 0);
          parentPort.postMessage({ want: Math.min(max, data.length) });
          Atomics.wait(ctl, 0, 0);
          const n = ctl[1];
          m.HEAPU8.set(data.subarray(0, n), ptr);
          return n;
        }, "ipi");
        m._pgl_set_rw_cbs(read, write);
      };
    }],
  });
  const status = mod.callMain(args);
  let dump = null;
  if (status === 0) try { dump = mod.FS.readFile(OUT); } catch {}
  parentPort.postMessage({ status, stdout, stderr, dump }, dump ? [dump.buffer] : []);
} else {
  const argv = process.argv.slice(2);
  const fail = (msg) => { process.stderr.write("pg_dump: error: " + msg + "\n"); process.exit(1); };
  // pg_dump's options that take an argument (the rest are flags)
  const SHORT = "dEefFhjnNpStTUZ";
  const LONG = new Set(["dbname", "encoding", "extension", "file", "format", "host", "jobs", "schema", "exclude-schema", "port", "superuser", "table", "exclude-table", "username", "compress", "lock-wait-timeout", "sync-method", "exclude-extension", "exclude-table-and-children", "exclude-table-data", "exclude-table-data-and-children", "extra-float-digits", "filter", "include-foreign-data", "restrict-key", "rows-per-insert", "section", "snapshot", "table-and-children", "role"]);
  const conn = { host: process.env.PGHOST, port: process.env.PGPORT, user: process.env.PGUSER, db: process.env.PGDATABASE };
  let file = null, format = "p", info = false;
  const pass = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    let opt = null, val;
    if (a.startsWith("--") && a.length > 2) {
      const e = a.indexOf("="), name = e < 0 ? a.slice(2) : a.slice(2, e);
      if (LONG.has(name)) { opt = name; val = e < 0 ? argv[++i] : a.slice(e + 1); if (val === undefined) fail("option '--" + name + "' requires an argument"); }
      else { if (name === "help" || name === "version") info = true; if (name !== "password" && name !== "no-password") pass.push(a); continue; }
    } else if (a.startsWith("-") && a.length > 1) {
      // (getopt's: flags together, the last one's argument after it or next)
      for (let k = 1; k < a.length; k++) {
        const f = a[k];
        if (SHORT.includes(f)) { val = k + 1 < a.length ? a.slice(k + 1) : argv[++i]; if (val === undefined) fail("option requires an argument -- '" + f + "'"); opt = { d: "dbname", E: "encoding", e: "extension", f: "file", F: "format", h: "host", j: "jobs", n: "schema", N: "exclude-schema", p: "port", S: "superuser", t: "table", T: "exclude-table", U: "username", Z: "compress" }[f]; break; }
        if (f === "V" || f === "?") info = true;
        if (f !== "w" && f !== "W") pass.push("-" + f);
      }
      if (!opt) continue;
    } else { conn.db = a; continue; }
    if (opt === "host") conn.host = val;
    else if (opt === "port") conn.port = val;
    else if (opt === "username") conn.user = val;
    else if (opt === "dbname") conn.db = val;
    else if (opt === "file") file = val;
    else if (opt === "format") format = val;
    else pass.push("--" + opt + "=" + val);
  }

  const run = (args, server) => new Promise((resolve) => {
    let settled = false;
    const done = (m) => { if (!settled) { settled = true; resolve(m); } };
    const sab = new SharedArrayBuffer(8 + (1 << 20)), ctl = new Int32Array(sab, 0, 2), data = new Uint8Array(sab, 8);
    const worker = new Worker(new URL(import.meta.url), { workerData: { args, sab } });
    const queue = [];
    let want = 0, closed = !server;
    // The bytes the dump waits for: as many as it asked for that came (none: the server closed the connection).
    const deliver = () => {
      if (!want || (!queue.length && !closed)) return;
      let n = 0;
      while (queue.length && n < want) {
        const c = queue[0], k = Math.min(c.length, want - n);
        data.set(c.subarray(0, k), n);
        n += k;
        if (k === c.length) queue.shift(); else queue[0] = c.subarray(k);
      }
      want = 0;
      Atomics.store(ctl, 1, n);
      Atomics.store(ctl, 0, 1);
      Atomics.notify(ctl, 0);
    };
    server?.on("data", (d) => { queue.push(d); deliver(); });
    server?.on("close", () => { closed = true; deliver(); });
    worker.on("message", (m) => {
      if ("write" in m) { if (server && !server.destroyed) server.write(m.write); }
      else if ("want" in m) { want = m.want; deliver(); }
      else { worker.terminate(); server?.destroy(); done(m); }
    });
    worker.on("error", (e) => { server?.destroy(); done({ status: 1, stdout: "", stderr: "pg_dump: error: " + (e?.message ?? e) + "\n" }); });
    // (a worker gone without its result: a wasm abort)
    worker.on("exit", (code) => { server?.destroy(); done({ status: code || 1, stdout: "", stderr: "pg_dump: error: the dump ended without its result (exit code " + code + ")\n" }); });
  });
  const finish = (r) => { process.stdout.write(r.stdout); process.stderr.write(r.stderr); };
  // (the exit once stdout and stderr are written out: to a pipe, pg_dump | psql, node writes what does not fit at once
  // later, and process.exit drops it)
  const exitWritten = (code) => { let n = 2; const done = () => --n || process.exit(code); process.stdout.write("", done); process.stderr.write("", done); };

  if (info) { const r = await run(pass, null); finish(r); exitWritten(r.status); await new Promise(() => {}); }
  if (!/^p(lain)?$/i.test(format)) fail("this pg_dump writes plain text only (-Fp): there is no pg_restore here to read another format");
  // A connection URI as the database.
  if (conn.db && /^postgres(ql)?:\/\//.test(conn.db)) {
    const u = new URL(conn.db);
    conn.host = u.hostname || conn.host; conn.port = u.port || conn.port;
    if (u.username) conn.user = decodeURIComponent(u.username);
    conn.db = u.pathname.length > 1 ? decodeURIComponent(u.pathname.slice(1)) : undefined;
  }
  let host = conn.host ?? "127.0.0.1";
  if (host === "localhost" || host.startsWith("/")) host = "127.0.0.1";
  const port = Number(conn.port ?? 5432), user = conn.user ?? os.userInfo().username, db = conn.db ?? user;
  const refused = (e) => fail("connection to server at \"" + host + "\", port " + port + " failed: " + (e?.code === "ECONNREFUSED" ? "Connection refused\n\tIs the server running on that host and accepting TCP/IP connections?" : e?.message ?? e));

  // The session as it was (its settings, its SQL PREPAREs), on a connection of this program's.
  const { connect, keepSession } = await import("./pgwire.mjs");
  let pg, restore;
  try { pg = await connect({ host, port, user, database: db, application: "pg_dump" }); } catch (e) {
    // (no server: pg_dump's own word first on its options, as it reads them before it connects)
    const r = await run([...pass, "-U", user, "-f", OUT, db], null);
    if (r.status !== 0 && !/connection|server/i.test(r.stderr)) { finish(r); exitWritten(r.status); await new Promise(() => {}); }
    refused(e);
  }
  try { restore = await keepSession(pg); } catch (e) { pg.close(); fail("connection to server at \"" + host + "\", port " + port + " failed: " + (e?.message ?? e)); }

  const server = net.connect(port, host);
  try { await new Promise((ok, no) => { server.once("connect", ok); server.once("error", no); }); } catch (e) { pg.close(); refused(e); }
  server.on("error", () => {});
  const r = await run([...pass, "-U", user, "-f", OUT, db], server);

  // (pg_dump's own SETs and PREPAREs undone: PGlite's session is every connection's)
  // (a server gone meanwhile has no session to put back: pg_dump says what happened)
  try { await restore(); } catch {}
  pg.close();

  finish(r);
  if (r.status === 0 && r.dump) {
    if (file !== null && file !== "-") writeFileSync(file, r.dump);
    else process.stdout.write(r.dump);
  }
  exitWritten(r.status);
}
