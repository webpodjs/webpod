// @vscode/sqlite3 (VS Code's fork of sqlite3 5.1) on the host binding (impl-node-sqlite3.js, extended result codes on),
// its output compared with the native addon's: node-sqlite3's checks (that fixture's sq.cjs).
const sqlite3 = require("@vscode/sqlite3");
const fs = require("fs");
const out = [];
const log = (...a) => out.push(a.map((v) => (typeof v === "string" ? v : JSON.stringify(v, (k, x) => (Buffer.isBuffer(x) || (x && x.type === "Buffer") ? "buf:" + Buffer.from(x.data ?? x).toString("hex") : x)))).join(" "));
const errOf = (e) => (e ? [e.message, e.errno, e.code] : null);
const step = (f) => new Promise((res) => f(res));
(async () => {
  log("consts", typeof sqlite3.VERSION, sqlite3.OPEN_READWRITE, sqlite3.OPEN_CREATE, sqlite3.CONSTRAINT, sqlite3.LIMIT_LENGTH);
  try { fs.unlinkSync("t.db"); } catch {}
  const db = await step((res) => { const d = new sqlite3.Database("t.db", (e) => { log("open cb", errOf(e), d.open); res(d); }); log("open sync", d.open, d.filename, d.mode); });
  const events = [];
  db.on("trace", (s) => events.push("trace " + s));
  db.on("change", (...a) => events.push("change " + a.join(",")));
  db.on("profile", (s, ms) => events.push("profile " + s + " " + (typeof ms)));
  await step((res) => db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, a, b TEXT UNIQUE, c REAL, d BLOB)", (e) => { log("exec", errOf(e)); res(); }));
  await step((res) => db.run("INSERT INTO t (a, b, c, d) VALUES (?, ?, ?, ?)", [1, "x", 1.5, Buffer.from([1, 2, 255])], function (e) { log("run", errOf(e), this.lastID, this.changes, this.sql); res(); }));
  await step((res) => db.run("INSERT INTO t (a, b, c) VALUES ($a, $b, $c)", { $a: 2 ** 40, $b: "ünï ✓", $c: true }, function (e) { log("run named", errOf(e), this.lastID, this.changes); res(); }));
  await step((res) => db.run("INSERT INTO t (a, b, c) VALUES (?, ?, ?)", null, new Date(1e12), /re/g, function (e) { log("run pos", errOf(e), this.lastID); res(); }));
  await step((res) => db.run("INSERT INTO t (a, b) VALUES (:a, @b)", { ":a": { o: 1 }, "@b": "o" }, function (e) { log("run obj", errOf(e)); res(); }));
  await step((res) => db.run("INSERT INTO t (a, b) VALUES (?1, ?2)", { 1: "one", 2: "two" }, function (e) { log("run idx", errOf(e)); res(); }));
  await step((res) => db.run("INSERT INTO t (b) VALUES (?)", "x", function (e) { log("constraint", errOf(e)); res(); }));
  await step((res) => db.run("INSERT INTO t (b) VALUES (?)", undefined, function (e) { log("undefined", errOf(e), this.lastID); res(); }));
  await step((res) => db.get("SELECT * FROM t WHERE id = ?", 1, (e, r) => { log("get", errOf(e), r); res(); }));
  await step((res) => db.get("SELECT * FROM t WHERE id = 999", (e, r) => { log("get none", errOf(e), r); res(); }));
  await step((res) => db.all("SELECT id, a, b, c, typeof(a) ta, typeof(c) tc FROM t ORDER BY id", (e, rows) => { log("all", errOf(e), rows); res(); }));
  await step((res) => db.all("SELECT 1 AS x, 2 AS x, 9223372036854775807 AS big, -0.0 AS nz, x'00ff' AS bl", (e, rows) => { log("all dup", errOf(e), rows); res(); }));
  await step((res) => db.each("SELECT id FROM t ORDER BY id", (e, r) => log("each row", errOf(e), r), (e, n) => { log("each done", errOf(e), n); res(); }));
  await step((res) => db.map("SELECT id, b FROM t ORDER BY id", (e, m) => { log("map", errOf(e), m); res(); }));
  await step((res) => db.get("SELEC 1", (e) => { log("syntax", errOf(e)); res(); }));
  await step((res) => db.exec("BAD SQL; SELECT 1", (e) => { log("exec bad", errOf(e)); res(); }));
  // statement reuse
  const st = db.prepare("SELECT ? AS v", (e) => log("prepare cb", errOf(e)));
  await step((res) => st.get(1, (e, r) => { log("st get 1", r); st.get((e2, r2) => { log("st get again", errOf(e2), r2); st.get(2, (e3, r3) => { log("st get 2", r3); res(); }); }); }));
  await step((res) => st.reset((e) => { st.get((e2, r) => { log("after reset", r); res(); }); }));
  await step((res) => st.bind(5, (e) => { st.all((e2, rows) => { log("bind all", rows); res(); }); }));
  st.finalize(() => log("finalized"));
  await step((res) => st.get((e) => { log("after finalize", errOf(e)); res(); }));
  // order: parallelize vs serialize
  const order = [];
  db.serialize(() => {
    db.run("CREATE TABLE o (n)");
    for (let i = 0; i < 5; i++) db.run("INSERT INTO o VALUES (?)", i, () => order.push("s" + i));
  });
  await step((res) => db.serialize(() => db.all("SELECT n FROM o", (e, rows) => { log("serialized", errOf(e), order, rows && rows.map((r) => r.n)); res(); })));
  await step((res) => db.wait(() => { log("wait"); res(); }));
  db.configure("busyTimeout", 50);
  try { db.configure("bogus", 1); } catch (e) { log("configure bogus", e.constructor.name, e.message); }
  try { db.configure("limit", "x", 1); } catch (e) { log("configure limit", e.message); }
  db.configure("limit", sqlite3.LIMIT_SQL_LENGTH, 20);
  await step((res) => db.get("SELECT 1 + 1 + 1 + 1 + 1 + 1 + 1 AS z", (e) => { log("limit", errOf(e)); res(); }));
  db.configure("limit", sqlite3.LIMIT_SQL_LENGTH, 1000000);
  try { db.run("SELECT ?", Symbol("s")); log("symbol ok"); } catch (e) { log("symbol", e.message); }
  // second process sees the file
  await step((res) => require("child_process").execFile(process.execPath, ["-e", "const s=require('sqlite3'); const d=new s.Database('t.db', s.OPEN_READONLY); d.get('SELECT count(*) n FROM t', (e,r)=>{ console.log(JSON.stringify([e && e.code, r])); d.run('DELETE FROM t', (e2)=>{ console.log(e2 && e2.code); d.close(); }); })"], (e, so) => { log("child", e && e.code, so.trim()); res(); }));
  // close with an unfinalized statement
  const open = db.prepare("SELECT 1");
  await step((res) => db.close((e) => { log("close busy", errOf(e), db.open); res(); }));
  open.finalize();
  log("events", events.filter((e) => !e.startsWith("profile")).slice(0, 12), events.some((e) => e.startsWith("profile")));
  await step((res) => db.close((e) => { log("close", errOf(e), db.open); res(); }));
  await step((res) => db.get("SELECT 1", (e) => { log("after close", errOf(e)); res(); }));
  const mem = new sqlite3.Database(":memory:");
  await step((res) => mem.all("SELECT sqlite_version() IS NOT NULL ok", (e, r) => { log("memory", r); res(); }));
  const bad = new sqlite3.Database("/nonexistent/dir/x.db", (e) => log("open bad", errOf(e)));
  await step((res) => bad.on("error", () => {}) && setTimeout(res, 50));
  const ro = await step((res) => { const d = new sqlite3.Database("missing.db", sqlite3.OPEN_READONLY, (e) => { log("open ro missing", errOf(e)); res(d); }); });
  log("cached", sqlite3.cached.Database(":memory:") !== sqlite3.cached.Database(":memory:"));
  console.log(out.join("\n"));
})();
