// lmdb 2.8's and 3.x's getAsync: values of each encoding and with versions, many at once and one after
// another, as get's; the values got first unchanged after many more reads. (Not a value over 4 KB nor a missing key:
// natively those crash here.) LMDB=lmdb28|lmdb3 node async.cjs <dir>
const { open } = require(process.env.LMDB || "lmdb");
const fs = require("fs");
const dir = process.argv[2];
fs.rmSync(dir, { recursive: true, force: true });
const out = [];
const hex = (b) => Buffer.from(b).toString("hex");
const log = (name, v) => out.push(name + " " + JSON.stringify(v, (k, x) => (x instanceof Uint8Array ? "bin:" + hex(x) : x)));
(async () => {
  const root = open({ path: dir, compression: false });
  const bin = root.openDB({ name: "bin", encoding: "binary" });
  const str = root.openDB({ name: "str", encoding: "string" });
  const json = root.openDB({ name: "json", encoding: "json" });
  const mp = root.openDB({ name: "mp" });
  const ver = root.openDB({ name: "ver", useVersions: true });
  const verBin = root.openDB({ name: "verBin", useVersions: true, encoding: "binary" });
  const verStr = root.openDB({ name: "verStr", useVersions: true, encoding: "string" });
  const N = 500, keys = Array.from({ length: N }, (_, i) => "k" + i);
  keys.forEach((k, i) => {
    bin.putSync(k, Buffer.alloc(1 + ((i * 37) % 4000), i & 255));
    mp.putSync(k, { i, b: Buffer.alloc(i % 64, i & 255), s: "s".repeat(i % 100) });
  });
  bin.putSync("zero", Buffer.alloc(0));
  str.putSync("s", "héllo wörld");
  str.putSync("empty", "");
  json.putSync("j", { a: [1, "2", null] });
  await ver.put("v", { x: 1 }, 42);
  await verBin.put("v", Buffer.from([9, 8, 7]), 7);
  await verStr.put("v", "versioned", 3);
  log("binary", await bin.getAsync("k3"));
  log("binary empty", await bin.getAsync("zero"));
  log("string", [await str.getAsync("s"), await str.getAsync("empty")]);
  log("json", await json.getAsync("j"));
  log("msgpack", await mp.getAsync("k70"));
  log("versions", [await ver.getAsync("v"), await verBin.getAsync("v"), await verStr.getAsync("v")]);
  log("versions entry", [ver.getEntry("v").version, verBin.getEntry("v").version, verStr.getEntry("v").version]);
  const same = (a, b) => Buffer.from(a).equals(Buffer.from(b));
  const all = await Promise.all(keys.map((k) => bin.getAsync(k)));
  log("at once", all.every((v, i) => same(v, bin.get(keys[i]))));
  let inTurn = true;
  for (const k of keys) inTurn = same(await bin.getAsync(k), bin.get(k)) && inTurn;
  log("one after another", inTurn);
  const mixed = await Promise.all(keys.map((k, i) => (i % 3 === 0 ? mp : i % 3 === 1 ? bin : str).getAsync(i % 3 === 2 ? "s" : k)));
  log("mixed", mixed.every((v, i) => (i % 3 === 0 ? v.i === i : i % 3 === 1 ? same(v, bin.get(keys[i])) : v === "héllo wörld")));
  // the values got first, unchanged after twenty times as many reads
  const kept = all.slice(0, 50), keptHex = kept.map(hex);
  const keptMp = await Promise.all(keys.slice(0, 50).map((k) => mp.getAsync(k))), keptMpJson = JSON.stringify(keptMp);
  for (let r = 0; r < 20; r++) await Promise.all([...keys.map((k) => bin.getAsync(k)), ...keys.map((k) => mp.getAsync(k))]);
  log("kept", kept.every((v, i) => hex(v) === keptHex[i]));
  log("kept msgpack", JSON.stringify(keptMp) === keptMpJson);
  // a value changed between two reads of it
  const before = await bin.getAsync("k5");
  await bin.put("k5", Buffer.from("changed"));
  log("changed", [hex(before.subarray(0, 4)), before.length, await bin.getAsync("k5")]);
  await root.close();
  console.log(out.join("\n"));
})().catch((e) => { console.log(out.join("\n")); console.log("ERROR", e && e.stack); process.exit(1); });
