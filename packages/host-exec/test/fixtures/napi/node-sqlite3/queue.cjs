// node-sqlite3 binding: its queue, parameter binding (every kind of value, named and numbered), conversions and errors.
const sqlite3 = require("sqlite3");
const out = [];
const show = (v) => JSON.stringify(v, (k, x) => (typeof x === "bigint" ? x + "n" : x && x.type === "Buffer" ? "buf:" + Buffer.from(x.data).toString("hex") : Number.isNaN(x) ? "NaN" : x === Infinity ? "Inf" : x === -Infinity ? "-Inf" : Object.is(x, -0) ? "-0" : x));
const L = (...a) => out.push(a.map((x) => (typeof x === "string" ? x : show(x))).join(" "));
const E = (e) => (e ? [e.message, e.errno, e.code].join(" | ") : null);
const db = new sqlite3.Database(":memory:");
// configure() takes effect at once, for what is queued too.
db.configure("limit", sqlite3.LIMIT_LENGTH, 1000000);
db.serialize(() => {
  db.run("CREATE TABLE t (id INTEGER PRIMARY KEY, a, b TEXT UNIQUE)");
  const vals = [1, -1, 0, 2 ** 31, 2 ** 53 - 1, 2 ** 63, 1.5, -0, NaN, Infinity, -Infinity, "s", "", "é😀", "a\u0000b", null, undefined, true, false, Buffer.from([0, 1, 255]), new Uint8Array([7, 8]), new Float64Array([1.5]), new Uint8Array(new ArrayBuffer(8), 2, 3), new ArrayBuffer(2), new Date(86400000), [1, 2], { x: 1 }, 10n, function f() {}, Symbol.iterator];
  vals.forEach((v, i) => {
    try {
      db.run("INSERT INTO t (a) VALUES (?)", v, function (err) { L("insert", i, E(err), this && this.lastID, this && this.changes); });
    } catch (e) { L("insert throws", i, e.constructor.name, e.message); }
  });
  // (Not REAL's text: the wasm build's SQLite is another version, which prints some doubles otherwise.)
  db.all("SELECT id, a, typeof(a) AS ty, CASE WHEN typeof(a) IN ('blob', 'text') THEN hex(a) END AS hx FROM t ORDER BY id", (err, rows) => L("rows", E(err), rows));
  // Named and numbered parameters, several forms.
  db.run("INSERT INTO t (a, b) VALUES ($a, :b)", { $a: "dollar", ":b": "colon" }, (err) => L("named", E(err)));
  db.run("INSERT INTO t (a, b) VALUES (@a, ?)", { "@a": "at", 2: "two" }, (err) => L("named+index", E(err)));
  db.run("INSERT INTO t (a, b) VALUES (?2, ?1)", ["first", "second"], (err) => L("numbered", E(err)));
  db.run("INSERT INTO t (a, b) VALUES (?, ?)", 1, 2, 3, (err) => L("too many", E(err)));
  db.run("INSERT INTO t (a, b) VALUES (?, ?)", [9], (err) => L("too few", E(err)));
  db.run("INSERT INTO t (a, b) VALUES ($x, $y)", { $x: 1 }, (err) => L("named missing", E(err)));
  db.run("INSERT INTO t (b) VALUES ('colon')", (err) => L("unique", E(err)));
  db.run("SELEC 1", (err) => L("syntax", E(err)));
  db.run("INSERT INTO nope VALUES (1)", (err) => L("no table", E(err)));
  db.get("SELECT * FROM t WHERE id = -5", (err, row) => L("get none", E(err), row === undefined));
  db.get("SELECT 1 AS one, 'x' AS one", (err, row) => L("dup column", E(err), row));
  db.get("SELECT 9007199254740993 AS big, 1e308 * 10 AS inf, -0.0 AS negz, x'00ff' AS bl, NULL AS n", (err, row) => L("conversions", E(err), row));
  let n = 0;
  db.each("SELECT id FROM t WHERE id <= 5 ORDER BY id", (err, row) => { n++; }, (err, count) => L("each", E(err), n, count));
  db.each("SELECT bad syntax", (err, row) => L("each row err", E(err)), (err, count) => L("each done", E(err), count));
  // A statement: bind, reset, finalize.
  const st = db.prepare("SELECT ? AS v, ? AS w", (err) => L("prepare", E(err)));
  st.bind(1, "x", (err) => L("bind", E(err)));
  st.get((err, row) => L("stmt get", E(err), row));
  st.get(2, "y", (err, row) => L("stmt get args", E(err), row));
  st.reset((err) => L("reset", E(err)));
  st.all((err, rows) => L("stmt all", E(err), rows));
  st.finalize((err) => L("finalize", E(err)));
  try { st.run((err) => L("after finalize cb", E(err))); } catch (e) { L("after finalize throws", e.message); }
  const bad = db.prepare("SELECT * FROM missing", (err) => L("prepare bad", E(err)));
  bad.run((err) => L("run bad stmt", E(err)));
  bad.finalize();
  db.exec("CREATE TABLE u (x); INSERT INTO u VALUES (1); INSERT INTO nope VALUES (2); INSERT INTO u VALUES (3)", (err) => L("exec", E(err)));
  db.all("SELECT x FROM u", (err, rows) => L("after exec", E(err), rows));
  db.run("INSERT INTO u VALUES (?)", "x".repeat(2000000), (err) => L("limit length", E(err)));
  db.run("BEGIN");
  db.run("BEGIN", (err) => L("nested begin", E(err)));
  db.run("ROLLBACK");
  db.wait((err) => L("wait", E(err)));
});
db.parallelize(() => {
  const got = [];
  for (let i = 0; i < 5; i++) db.get("SELECT ? AS i", i, (err, row) => got.push(row.i));
  db.wait(() => L("parallel results", got.sort()));
});
db.close((err) => {
  L("close", E(err));
  db.run("SELECT 1", (err) => L("after close", E(err)));
  setTimeout(() => console.log(out.join("\n")), 50);
});
