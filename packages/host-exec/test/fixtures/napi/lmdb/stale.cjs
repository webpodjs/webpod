// A process killed in a write transaction: the next writer gets the lock, the transaction is not there.
// LMDB: the package (lmdb28, lmdb3: package.json's aliases of 2.8.5 and 3.5.9), lmdb (2.5.3) without it.
const { open } = require(process.env.LMDB || "lmdb");
const { fork } = require("child_process");
const fs = require("fs");
const [dir, role = "parent"] = process.argv.slice(2);
const marker = dir + "-held";
if (role === "child") {
  const db = open({ path: dir }).openDB({ name: "d" });
  db.transactionSync(() => {
    db.put("x", "uncommitted");
    fs.writeFileSync(marker, "1");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  });
} else if (role === "parent") {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(marker, { force: true });
  const root = open({ path: dir }), db = root.openDB({ name: "d" });
  db.putSync("before", 1);
  const child = fork(__filename, [dir, "child"]);
  const t0 = Date.now();
  const poll = setInterval(() => {
    if (!fs.existsSync(marker)) return;
    clearInterval(poll);
    child.kill("SIGKILL");
    child.on("exit", async (code, sig) => {
      console.log("child", code, sig);
      db.putSync("after", 2);
      console.log("sync write", db.get("before"), db.get("after"), db.get("x"));
      await db.put("async", 3);
      console.log("async write", db.get("async"));
      const again = fork(__filename, [dir, "reader"]);
      again.on("exit", () => { root.close(); fs.rmSync(marker, { force: true }); });
    });
  }, 20);
}
if (role === "reader") {
  const db = open({ path: dir }).openDB({ name: "d" });
  db.putSync("reader", 4);
  console.log("other process", db.get("before"), db.get("after"), db.get("async"), db.get("x"), db.get("reader"));
}
