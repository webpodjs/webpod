// Timings of lmdb operations (on stderr), 100k entries: node perf.cjs <dir>.
// LMDB: the package (lmdb28, lmdb3: package.json's aliases of 2.8.5 and 3.5.9), lmdb (2.5.3) without it.
const { open } = require(process.env.LMDB || "lmdb");
const fs = require("fs");
const dir = process.argv[2];
fs.rmSync(dir, { recursive: true, force: true });
const t = (name, n, f) => { const s = process.hrtime.bigint(); const r = f(); const ms = Number(process.hrtime.bigint() - s) / 1e6; console.error(name.padEnd(36), (ms.toFixed(1) + " ms").padStart(12), ((ms * 1000) / n).toFixed(2).padStart(10) + " us/op"); return r; };
const ta = async (name, n, f) => { const s = process.hrtime.bigint(); await f(); const ms = Number(process.hrtime.bigint() - s) / 1e6; console.error(name.padEnd(36), (ms.toFixed(1) + " ms").padStart(12), ((ms * 1000) / n).toFixed(2).padStart(10) + " us/op"); };
(async () => {
  const root = open({ name: "root", path: dir, compression: true });
  const db = root.openDB({ name: "nodes" });
  const N = 100000;
  const obj = (i) => ({ id: "node-" + i, internal: { type: "T" + (i % 10), contentDigest: "d" + i }, title: "Title " + i, n: i });
  t("putSync (own txn) x2000", 2000, () => { for (let i = 0; i < 2000; i++) db.putSync("s" + i, obj(i)); });
  t("transactionSync 100k puts", N, () => db.transactionSync(() => { for (let i = 0; i < N; i++) db.put("k" + String(i).padStart(6, "0"), obj(i)); }));
  await ta("async put x100k + committed", N, async () => { for (let i = 0; i < N; i++) db.put("a" + String(i).padStart(6, "0"), obj(i)); await db.committed; });
  t("get x100k (sequential keys)", N, () => { let n = 0; for (let i = 0; i < N; i++) n += db.get("k" + String(i).padStart(6, "0")).n; return n; });
  t("get x100k (random keys)", N, () => { let n = 0; for (let i = 0; i < N; i++) n += db.get("a" + String((i * 7919) % N).padStart(6, "0")).n; return n; });
  t("get missing x100k", N, () => { for (let i = 0; i < N; i++) db.get("zz" + i); });
  t("getRange 100k (values)", N, () => { let n = 0; for (const { value } of db.getRange({ start: "k", end: "l" })) n += value.n; return n; });
  t("getKeys 100k", N, () => { let n = 0; for (const k of db.getKeys({ start: "k", end: "l" })) n++; return n; });
  t("getRange limit 10 x10k", 10000 * 10, () => { for (let i = 0; i < 10000; i++) db.getRange({ start: "k" + String(i * 10).padStart(6, "0"), limit: 10 }).asArray; });
  const big = root.openDB({ name: "big" });
  t("transactionSync 2k puts 20KB", 2000, () => big.transactionSync(() => { for (let i = 0; i < 2000; i++) big.put("b" + i, { s: "x".repeat(20000), i }); }));
  t("get 2k 20KB values x5", 10000, () => { for (let r = 0; r < 5; r++) for (let i = 0; i < 2000; i++) big.get("b" + i); });
  await root.close();
  const s = process.hrtime.bigint();
  const root2 = open({ name: "root", path: dir, compression: true });
  const db2 = root2.openDB({ name: "nodes" });
  db2.get("k000001");
  console.error("reopen + first get".padEnd(36), (Number(process.hrtime.bigint() - s) / 1e6).toFixed(1).padStart(9) + " ms");
  let files = fs.readdirSync(dir).map((f) => f + " " + fs.statSync(dir + "/" + f).size);
  console.error("files", files.join(", "), "rss", (process.memoryUsage().rss / 1048576).toFixed(0) + " MB");
  await root2.close();
})();
