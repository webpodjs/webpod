// Two processes on one environment, taking turns and racing (transactions, async writes): node processes.cjs <dir>.
// LMDB: the package (lmdb28, lmdb3: package.json's aliases of 2.8.5 and 3.5.9), lmdb (2.5.3) without it.
const { open } = require(process.env.LMDB || "lmdb");
const { fork } = require("child_process");
const fs = require("fs");
const [dir, role = "parent"] = process.argv.slice(2);
const out = [];
const log = (name, v) => out.push(name + " " + JSON.stringify(v));
const ROUNDS = 10, COUNT = 300;
function dbs() {
  const root = open({ name: "root", path: dir, compression: true });
  return { root, db: root.openDB({ name: "shared" }), dup: root.openDB({ name: "dup", dupSort: true }), ver: root.openDB({ name: "ver", useVersions: true }) };
}
const increment = (db, n) => { for (let i = 0; i < n; i++) db.transactionSync(() => { db.put("counter", (db.get("counter") ?? 0) + 1); }); };
if (role === "parent") {
  fs.rmSync(dir, { recursive: true, force: true });
  const { root, db, dup, ver } = dbs();
  db.putSync("counter", 0);
  const child = fork(__filename, [dir, "child"], { execArgv: process.execArgv, env: process.env });
  const ask = (m) => new Promise((res) => { child.once("message", res); child.send(m); });
  (async () => {
    for (let r = 0; r < ROUNDS; r++) {
      await db.put("p" + r, { r, big: "x".repeat(r * 700) });
      await dup.put("T", "p" + r);
      await db.flushed;
      const reply = await ask({ round: r });
      if (process.env.SHORT) log("r" + r, [reply[0], reply[1].length, db.get("c" + r), dup.getValues("T").asArray.length, db.getKeys({ start: "c", end: "d" }).asArray.length]);
      else {
      log("round " + r + " child saw", reply);
      log("round " + r + " parent sees", [db.get("c" + r), dup.getValues("T").asArray.length, db.getKeys({ start: "c", end: "d" }).asArray]);
      }
    }
    // a big batch from the child, read here at once
    log("child batch", await ask({ batch: 3000 }));
    log("parent sees batch", [db.getCount({ start: "b", end: "c" }), process.env.SHORT ? db.get("b02999").i : db.get("b02999")]);
    // races: increments in transactions, from both at once
    const done = ask({ counter: COUNT });
    await new Promise((r) => setTimeout(r, 5));
    increment(db, COUNT);
    log("child counter", await done);
    log("counter", db.get("counter"));
    // async puts from both at once
    const wrote = ask({ asyncPuts: 500 });
    const mine = [];
    for (let i = 0; i < 500; i++) mine.push(db.put("ap" + i, i));
    await Promise.all(mine);
    log("child asyncPuts", await wrote);
    log("asyncPuts", [db.getCount({ start: "ap", end: "aq" }), db.getCount({ start: "ac", end: "ad" })]);
    // versions across processes
    await ver.put("v", "parent", 1);
    await ver.flushed;
    log("child ifVersion", await ask({ ifVersion: 1 }));
    log("ver", ver.getEntry("v"));
    // the child removes, clears
    log("child clear", await ask({ clear: true }));
    log("after clear", [dup.getValues("T").asArray, db.get("p0"), db.getCount()]);
    child.send({ exit: true });
    await new Promise((r) => child.once("exit", r));
    await root.close();
    console.log(out.join("\n"));
  })().catch((e) => { console.log(out.join("\n")); console.log("ERROR", e && e.stack); process.exit(1); });
} else {
  const { root, db, dup, ver } = dbs();
  process.on("message", async (m) => {
    if (m.exit) { await root.close(); process.exit(0); }
    if (m.round !== undefined) {
      const r = m.round;
      const saw = [db.get("p" + r)?.big.length, dup.getValues("T").asArray];
      await db.put("c" + r, "child " + r);
      await db.flushed;
      process.send(saw);
    } else if (m.batch) {
      for (let i = 0; i < m.batch; i++) db.put("b" + String(i).padStart(5, "0"), { i, s: "s".repeat(i % 200) });
      await db.flushed;
      process.send(db.getCount({ start: "b", end: "c" }));
    } else if (m.counter) {
      increment(db, m.counter);
      process.send("done");
    } else if (m.asyncPuts) {
      const all = [];
      for (let i = 0; i < m.asyncPuts; i++) all.push(db.put("ac" + i, i));
      await Promise.all(all);
      await db.flushed;
      process.send(db.getCount({ start: "ac", end: "ad" }));
    } else if (m.ifVersion) {
      const ok = await ver.ifVersion("v", m.ifVersion, () => ver.put("v", "child", 2));
      const bad = await ver.ifVersion("v", m.ifVersion, () => ver.put("v", "child-again", 3));
      await ver.flushed;
      process.send([ok, bad, ver.getEntry("v")]);
    } else if (m.clear) {
      await dup.remove("T", "p3");
      const after = dup.getValues("T").asArray;
      dup.clearSync();
      await db.remove("p0");
      await db.flushed;
      process.send([after, dup.getValues("T").asArray]);
    }
  });
}
