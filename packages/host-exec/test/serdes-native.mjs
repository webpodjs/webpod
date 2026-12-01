// src/impl-serdes.js against this node's own V8: the same bytes for the same values, and each reads the other's.
// node packages/host-exec/test/serdes-native.mjs
import v8 from "node:v8";
import { inspect } from "node:util";
import { makeSerdes } from "../src/impl-serdes.js";
const { Serializer, Deserializer } = makeSerdes((b) => Buffer.from(b.buffer, b.byteOffset, b.byteLength));
// What node's lib/v8.js adds to the binding's classes.
Serializer.prototype._getDataCloneError = Error;
Deserializer.prototype.readRawBytes = v8.Deserializer.prototype.readRawBytes;
class S extends Serializer { constructor() { super(); this._setTreatArrayBufferViewsAsHostObjects(true); } }
S.prototype._writeHostObject = v8.DefaultSerializer.prototype._writeHostObject;
class D extends Deserializer {}
D.prototype._readHostObject = v8.DefaultDeserializer.prototype._readHostObject;
const ser = (v) => { const s = new S(); s.writeHeader(); s.writeValue(v); return s.releaseBuffer(); };
const de = (b) => { const d = new D(b); d.readHeader(); return d.readValue(); };
const cyc = { a: 1 }; cyc.self = cyc;
const arr = [1, 2]; arr.extra = "x";
const holey = [1, , 3];
const e1 = new TypeError("bad"); e1.stack = "TypeError: bad\n    at x";
const e2 = new Error("outer", { cause: e1 }); e2.stack = "s2";
const ab = new ArrayBuffer(8); const u = new Uint8Array(ab, 2, 4); u.set([1, 2, 3, 4]);
const values = {
  prims: [undefined, null, true, false, 0, -0, 1, -1, 2 ** 31 - 1, -(2 ** 31), 2 ** 31, 1.5, NaN, Infinity, -Infinity],
  bigints: [0n, 1n, -1n, 2n ** 64n, -(2n ** 70n) - 5n, 12345678901234567890123n],
  strings: ["", "abc", "caf\u00e9", "\u4f60\u597d", "a\u{1F600}b", "x".repeat(300)],
  object: { a: 1, b: "two", 3: "idx", c: { d: [1, 2, 3] } },
  cyc, arr, holey, sparse: Object.assign(new Array(10), { 5: "five" }),
  date: new Date(1700000000000), re: /ab+c/gimsuy, re2: /x/dv,
  map: new Map([[1, "a"], ["k", { z: 1 }]]), set: new Set([1, "s", null]),
  boxed: [Object(1.5), Object("s"), Object(true), Object(false), Object(10n)],
  buf: Buffer.from("hello"), u8: u, f64: new Float64Array([1.5, -2]), dv: new DataView(new ArrayBuffer(4)),
  ab, nested: { list: [new Map([[{ k: 1 }, new Set([[1]])]])] },
  errors: [e1, e2], cls: new (class Foo { constructor() { this.x = 1; } })(), nullProto: Object.assign(Object.create(null), { q: 1 }),
  shared: (() => { const o = { n: 1 }; return [o, o, { o }]; })(),
  bigArr: Array.from({ length: 1000 }, (_, i) => i * 1.1),
};
let fail = 0;
for (const [k, v] of Object.entries(values)) {
  const a = v8.serialize(v), b = ser(v);
  // V8 writes every element of a packed-double array as a double (0 too); JS cannot see the elements kind.
  if (!a.equals(b) && k !== "bigArr") { fail++; console.log("BYTES DIFFER", k, "\n native", a.toString("hex").slice(0, 200), "\n mine  ", b.toString("hex").slice(0, 200)); }
  for (const [name, back] of [["mine<-native", () => de(a)], ["native<-mine", () => v8.deserialize(b)]]) {
    let r; try { r = back(); } catch (e) { fail++; console.log("READ FAIL", k, name, e.message); continue; }
    const want = v8.deserialize(a);
    if (inspect(r, { depth: 10 }) !== inspect(want, { depth: 10 })) { fail++; console.log("VALUE DIFFER", k, name, inspect(r), "vs", inspect(want)); }
  }
}
for (const bad of [() => {}, Symbol("q"), Promise.resolve(), new WeakMap(), { f() {} }]) {
  let m1, m2;
  try { v8.serialize(bad); } catch (e) { m1 = e.constructor.name + ": " + e.message; }
  try { ser(bad); } catch (e) { m2 = e.constructor.name + ": " + e.message; }
  if (m1 !== m2) { fail++; console.log("ERROR DIFFERS", JSON.stringify(m1), JSON.stringify(m2)); }
}
// The raw Serializer (views not host objects: the buffer, then 'V'), its primitives, and the version header.
{
  const ab2 = new ArrayBuffer(16), views = [new Uint8Array(ab2, 4, 8), new DataView(ab2, 0, 4), new Float32Array(ab2, 8, 2)];
  const raw = (S2) => { const x = new S2(); x.writeHeader(); x.writeValue({ views, again: views[0] }); x.writeUint32(300); x.writeUint64(5, 7); x.writeDouble(0.25); x.writeRawBytes(Buffer.from("raw")); return x.releaseBuffer(); };
  const a = raw(v8.Serializer), b = raw(Serializer);
  if (!a.equals(b)) { fail++; console.log("RAW BYTES DIFFER\n native", a.toString("hex"), "\n mine  ", b.toString("hex")); }
  const read = (D2, buf) => { const d = new D2(buf); d.readHeader(); const v = d.readValue(); return [inspect(v), v.again === v.views[0], d.readUint32(), d.readUint64(), d.readDouble(), Buffer.from(d.readRawBytes(3)).toString(), d.getWireFormatVersion()]; };
  if (inspect(read(v8.Deserializer, a)) !== inspect(read(Deserializer, a))) { fail++; console.log("RAW READ DIFFERS", inspect(read(v8.Deserializer, a)), inspect(read(Deserializer, a))); }
}
for (const hex of ["ff0d42040102030456420004", "ff0e4204010203045642000400", "ff0f4204010203045642000400", "4902", "ff104902"]) {
  const buf = Buffer.from(hex, "hex"), get = (D2) => { try { const d = new D2(buf); d.readHeader(); return inspect([d.getWireFormatVersion(), d.readValue()]); } catch (e) { return e.message; } };
  if (get(v8.Deserializer) !== get(Deserializer)) { fail++; console.log("VERSION", hex, get(v8.Deserializer), get(Deserializer)); }
}
console.log(fail ? fail + " failed" : "serdes: " + Object.keys(values).length + " values, 5 errors, the raw Serializer and 5 headers as node's");
process.exitCode = fail ? 1 : 0;
