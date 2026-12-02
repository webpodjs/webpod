// interrupt() right after a query is scheduled: natively its statement has not started on the thread pool, so it
// runs to its end (sqlite3_interrupt does nothing), as here.
const sqlite3 = require("sqlite3");
const db = new sqlite3.Database(":memory:", () => {
  db.all("WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 2000000) SELECT count(*) n FROM c", (e, r) => {
    console.log("interrupted", e && e.code, r);
    db.all("SELECT 1 AS one", (e2, r2) => { console.log("after", e2 && e2.code, JSON.stringify(r2)); db.close(); });
  });
  db.interrupt();
});
