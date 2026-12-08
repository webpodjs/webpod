// The fork's extended result codes (errno and code): a UNIQUE, NOT NULL, CHECK and FOREIGN KEY constraint, an open
// that cannot open (a directory, a file under a missing directory), a write to a read-only database.
const sqlite3 = require("@vscode/sqlite3");
const fs = require("fs");
const errOf = (e) => (e ? [e.message, e.errno, e.code] : null);
const step = (f) => new Promise((res) => f(res));
(async () => {
  for (const f of ["e.db", "ro.db"]) try { fs.unlinkSync(f); } catch {}
  fs.mkdirSync("adir", { recursive: true });
  const db = await step((res) => { const d = new sqlite3.Database("e.db", () => res(d)); });
  await step((res) => db.exec("PRAGMA foreign_keys = ON; CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE c (id INTEGER PRIMARY KEY, p INTEGER REFERENCES p(id), u TEXT UNIQUE, n TEXT NOT NULL DEFAULT 'x', k INTEGER CHECK (k > 0))", res));
  for (const [what, sql, args] of [["unique", "INSERT INTO c (u) VALUES (?)", ["a"]], ["unique again", "INSERT INTO c (u) VALUES (?)", ["a"]], ["not null", "INSERT INTO c (n) VALUES (NULL)", []], ["check", "INSERT INTO c (k) VALUES (0)", []], ["foreign key", "INSERT INTO c (p) VALUES (5)", []], ["primary key", "INSERT INTO p (id) VALUES (1), (1)", []]])
    await step((res) => db.run(sql, args, (e) => { console.log(what, JSON.stringify(errOf(e))); res(); }));
  await step((res) => db.close(res));
  for (const [what, file, mode] of [["a directory", "adir", sqlite3.OPEN_READWRITE | sqlite3.OPEN_CREATE], ["a missing directory", "nodir/x.db", sqlite3.OPEN_READWRITE | sqlite3.OPEN_CREATE], ["read-only, missing", "nofile.db", sqlite3.OPEN_READONLY]])
    await step((res) => { const d = new sqlite3.Database(file, mode, (e) => { console.log("open " + what, JSON.stringify(errOf(e))); res(); }); });
  await step((res) => { const d = new sqlite3.Database("ro.db", () => d.exec("CREATE TABLE t (a)", () => d.close(res))); });
  const ro = await step((res) => { const d = new sqlite3.Database("ro.db", sqlite3.OPEN_READONLY, () => res(d)); });
  await step((res) => ro.run("INSERT INTO t VALUES (1)", (e) => { console.log("read-only write", JSON.stringify(errOf(e))); res(); }));
  ro.close();
})();
