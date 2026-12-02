// lmdb 2.8's and 3.x's API beyond 2.5's (api.cjs has what they share): asynchronous gets, ifVersion's ifLessThan,
// getRange's exclusiveStart and inclusiveEnd, a dupSort database backwards, asynchronous transaction callbacks; 3.x's
// getWriteTxnId, directWrite, locks, user shared buffers and the 'committed' event. LMDB=lmdb28|lmdb3 node api-new.cjs <dir>
const { open } = require(process.env.LMDB || "lmdb");
const fs = require("fs");
const dir = process.argv[2];
fs.rmSync(dir, { recursive: true, force: true });
const out = [];
const log = (name, v) => out.push(name + " " + JSON.stringify(v, (k, x) => (typeof x === "bigint" ? "big:" + x : x)));
(async () => {
  const root = open({ path: dir, compression: false });
  const db = root.openDB({ name: "a" });
  const dup = root.openDB({ name: "dup", dupSort: true });
  const ver = root.openDB({ name: "ver", useVersions: true });
  for (let i = 0; i < 20; i++) db.putSync("k" + String(i).padStart(2, "0"), { i, s: "v".repeat(i * 50) });
  db.putSync("big", "x".repeat(70000));
  // asynchronous gets
  log("getAsync", await db.getAsync("k03"));
  // (not a value over 4 KB: natively those come from the memory map, which crashes here)
  log("getAsync many", await Promise.all(["k01", "k05", "k10"].map((k) => db.getAsync(k).then((v) => v.i))));
  log("getMany", (await db.getMany(["k02", "nope", "k04"])).map((v) => v && v.i));
  log("prefetch", await new Promise((res) => db.prefetch(["k01", "k02"], () => res("done"))));
  // ranges
  log("range exclusiveStart", db.getKeys({ start: "k05", end: "k08", exclusiveStart: true }).asArray);
  log("range inclusiveEnd", db.getKeys({ start: "k05", end: "k08", inclusiveEnd: true }).asArray);
  log("range both", db.getKeys({ start: "k05", end: "k08", exclusiveStart: true, inclusiveEnd: true }).asArray);
  log("range reverse inclusiveEnd", db.getKeys({ start: "k08", end: "k05", reverse: true, inclusiveEnd: true }).asArray);
  log("range reverse exclusiveStart", db.getKeys({ start: "k08", end: "k05", reverse: true, exclusiveStart: true }).asArray);
  log("count inclusiveEnd", db.getCount({ start: "k05", end: "k08", inclusiveEnd: true }));
  for (const [k, v] of [["A", 1], ["A", 2], ["A", 3], ["B", 1], ["B", 2], ["C", 9]]) await dup.put(k, v);
  log("dup reverse from B", dup.getRange({ start: "B", reverse: true }).map((e) => [e.key, e.value]).asArray);
  const dupOrd = root.openDB({ name: "dupOrd", dupSort: true, encoding: "ordered-binary" });
  for (const v of [3, 1, 2, 5, 4]) dupOrd.putSync("A", v);
  log("dup values exclusiveStart", dupOrd.getValues("A", { start: 2, exclusiveStart: true }).asArray);
  log("dup values inclusiveEnd", dupOrd.getValues("A", { start: 1, end: 3, inclusiveEnd: true }).asArray);
  log("dup values reverse exclusiveStart", dupOrd.getValues("A", { start: 4, reverse: true, exclusiveStart: true }).asArray);
  log("dup keys reverse", dup.getKeys({ reverse: true }).asArray);
  // versions
  await ver.put("v", "one", 5);
  log("ifVersion lessThan ok", await ver.ifVersion("v", 6, { ifLessThan: true }, () => ver.put("v", "two", 6)));
  log("ifVersion lessThan bad", await ver.ifVersion("v", 3, { ifLessThan: true }, () => ver.put("v", "three", 7)));
  log("ifVersion allowNotFound", await ver.ifVersion("missing", 1, { allowNotFound: true }, () => ver.put("missing", "m", 1)));
  log("ver entries", ver.getRange({ versions: true }).map((e) => [e.key, e.value, e.version]).asArray);
  // asynchronous transaction callbacks
  const t = await db.transaction(async () => {
    db.put("t1", 1);
    await new Promise((r) => setTimeout(r, 20));
    db.put("t2", 2);
    return "async done";
  });
  log("async transaction", [t, db.get("t1"), db.get("t2")]);
  const both = await Promise.all([db.transaction(async () => { db.put("p1", 1); await null; db.put("p2", 2); return 1; }), db.put("p3", 3), db.transaction(() => { db.put("p4", 4); return 2; })]);
  log("transactions together", [both, ["p1", "p2", "p3", "p4"].map((k) => db.get(k))]);
  log("transactionSync async", await db.transactionSync(async () => { db.put("s1", 1); await new Promise((r) => setTimeout(r, 5)); db.put("s2", 2); return "s"; }));
  log("after transactionSync async", [db.get("s1"), db.get("s2")]);
  if (db.getWriteTxnId) {
    log("getWriteTxnId outside", (() => { try { return db.getWriteTxnId(); } catch (e) { return e.message; } })());
    log("getWriteTxnId inside", db.transactionSync(() => typeof db.getWriteTxnId()));
    db.putSync("dw", Buffer.from("abcdefgh"));
    const bin = root.openDB({ name: "bin", encoding: "binary" });
    bin.putSync("dw", Buffer.from("abcdefgh"));
    bin.directWrite("dw", { offset: 2, bytes: Buffer.from("XY") });
    log("directWrite", bin.get("dw").toString());
    log("attemptLock", [db.attemptLock("L", 1), db.attemptLock("L", 1), db.hasLock("L", 1)]);
    const unlocked = new Promise((res) => db.attemptLock("L", 1, () => res("callback")));
    log("unlock", [db.unlock("L", 1), db.hasLock("L", 1), db.unlock("L", 1), await unlocked]);
    const shared = db.getUserSharedBuffer("sb", new ArrayBuffer(8));
    new Uint32Array(shared)[0] = 7;
    log("user shared buffer", [new Uint32Array(db.getUserSharedBuffer("sb", new ArrayBuffer(8)))[0], shared.byteLength]);
    const committed = new Promise((res) => db.on("committed", () => res("committed event")));
    db.put("c1", 1);
    log("committed", await committed);
  }
  await root.close();
  console.log(out.join("\n"));
})().catch((e) => { console.log(out.join("\n")); console.log("ERROR", e && e.stack); process.exit(1); });
