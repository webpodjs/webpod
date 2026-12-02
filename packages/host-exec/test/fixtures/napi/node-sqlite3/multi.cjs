//: two processes writing one database file through sqlite3 (host mode: SQLite's dotfile locks on the mount),
// in transactions, while the first one reads: every row lands, and a reader never sees a transaction half done.
const sqlite3 = require("sqlite3"), fs = require("fs"), cp = require("child_process");
const N = 40;
if (process.argv[2] === "child") {
  const db = new sqlite3.Database("multi.db");
  db.configure("busyTimeout", 10000);
  let i = 0;
  const one = () => {
    if (i === N) return db.close(() => console.log("child done"));
    i++;
    db.exec("BEGIN IMMEDIATE; INSERT INTO t VALUES ('c', " + i + "); INSERT INTO t VALUES ('c', " + i + "); COMMIT", (err) => { if (err) { console.log("child error", err.message); process.exit(1); } setTimeout(one, 5); });
  };
  one();
} else {
  for (const f of ["multi.db", "multi.db-journal"]) fs.rmSync(f, { force: true });
  const db = new sqlite3.Database("multi.db");
  db.configure("busyTimeout", 10000);
  db.run("CREATE TABLE t (who, i)", () => {
    const child = cp.spawn(process.execPath, [__filename, "child"], { stdio: "inherit" });
    let i = 0, odd = 0, reads = 0;
    const one = () => {
      if (i === N) return;
      i++;
      db.exec("BEGIN IMMEDIATE; INSERT INTO t VALUES ('p', " + i + "); INSERT INTO t VALUES ('p', " + i + "); COMMIT", (err) => {
        if (err) { console.log("parent error", err.message); process.exit(1); }
        db.get("SELECT count(*) AS n FROM t", (err, row) => { reads++; if (err || row.n % 2) odd++; setTimeout(one, 5); });
      });
    };
    one();
    child.on("exit", (code) => {
      const finish = () => { if (i < N) return setTimeout(finish, 20); db.all("SELECT who, count(*) AS n, count(DISTINCT i) AS d FROM t GROUP BY who ORDER BY who", (err, rows) => { console.log("child exit", code, "rows", JSON.stringify(rows), "reads", reads, "odd counts", odd); db.close(); }); };
      finish();
    });
  });
}
