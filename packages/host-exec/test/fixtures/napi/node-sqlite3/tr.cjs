// trace, profile and change events (sorted: natively they come from the thread pool in either order).
const sqlite3 = require("sqlite3");
const db = new sqlite3.Database(":memory:");
const ev = [];
db.on("trace", (s) => ev.push("trace " + s));
db.on("profile", (s, t) => ev.push("profile " + s));
db.on("change", (...a) => ev.push("change " + a.join(",")));
db.serialize(() => {
  db.run("CREATE TABLE t (a)");
  db.run("INSERT INTO t VALUES (?)", 5);
  db.run("UPDATE t SET a = 6");
  db.run("DELETE FROM t");
  db.get("SELECT ? AS x", "s'q", () => { setTimeout(() => { console.log(ev.sort().join("\n")); db.close(); }, 50); });
});
