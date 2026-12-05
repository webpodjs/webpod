// node test/wasm-gc-native.mjs: src/wasm-gc.js on hand-made modules,
// natively: what a rewritten memory.atomic.wait32 / wait64 returns (not equal, timed out after its timeout, woken by
// another thread), with an offset, in a function with locals of its own, and its sched_yield calls; modules it leaves
// as they are. The module, as WAT:
//   (import "wasi_snapshot_preview1" "sched_yield" (func (result i32)))  (import "env" "memory" (memory 1 1 shared))
//   (func (export "wait32") (param i32 i32 i64) (result i32) local.get 0 local.get 1 local.get 2 memory.atomic.wait32)
//   (func (export "wait32o") ... memory.atomic.wait32 offset=8)  (func (export "wait64") (param i32 i64 i64) ... wait64)
//   (func (export "nested") (param i32 i32 i64) (result i32) (local i32 i64) i32.const 1000 local.set 3 i64.const 7
//     local.set 4 (block (result i32) (loop (result i32) ... memory.atomic.wait32)) local.get 3 i32.mul local.get 4
//     i32.wrap_i64 i32.add)
import { gcWaits, gcYield, MARK } from "../src/wasm-gc.js";
import { Worker } from "node:worker_threads";
import assert from "node:assert/strict";

const uleb = (n) => { const o = []; do { let x = n & 0x7f; n >>>= 7; if (n) x |= 0x80; o.push(x); } while (n); return o; };
const str = (s) => [...uleb(s.length), ...Buffer.from(s)];
const vec = (items) => [...uleb(items.length), ...items.flat()];
const section = (id, body) => [id, ...uleb(body.length), ...body];
const I32 = 0x7f, I64 = 0x7e;
// funcs: [{ name, params, results, locals: [[n, type]], code: [bytes without end] }]; imports sched_yield unless noYield,
// or hook instead: [module, name, its type's params, results] (an emscripten module's).
function module({ funcs, noYield = false, hook = null }) {
  const types = funcs.map((f) => [0x60, ...vec(f.params.map((t) => [t])), ...vec(f.results.map((t) => [t]))]);
  types.push(hook ? [0x60, ...vec(hook[2].map((t) => [t])), ...vec(hook[3].map((t) => [t]))] : [0x60, 0x00, 0x01, I32]);
  const yieldType = types.length - 1;
  const imports = [];
  if (hook) imports.push([...str(hook[0]), ...str(hook[1]), 0x00, ...uleb(yieldType)]);
  else if (!noYield) imports.push([...str("wasi_snapshot_preview1"), ...str("sched_yield"), 0x00, ...uleb(yieldType)]);
  imports.push([...str("env"), ...str("memory"), 0x02, 0x03, 0x01, 0x01]);
  const nImp = noYield ? 0 : 1;
  const bodies = funcs.map((f) => { const b = [...vec((f.locals ?? []).map(([n, t]) => [...uleb(n), t])), ...f.code, 0x0b]; return [...uleb(b.length), ...b]; });
  return Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...section(1, vec(types)), ...section(2, vec(imports)), ...section(3, vec(funcs.map((_, i) => uleb(i)))),
    ...section(7, vec(funcs.map((f, i) => [...str(f.name), 0x00, ...uleb(i + nImp)]))), ...section(10, vec(bodies))]);
}
const get = (i) => [0x20, ...uleb(i)];
const wait32 = (offset = 0) => [0xfe, 0x01, 0x02, ...uleb(offset)], wait64 = (offset = 0) => [0xfe, 0x02, 0x03, ...uleb(offset)];
const funcs = [
  { name: "wait32", params: [I32, I32, I64], results: [I32], code: [...get(0), ...get(1), ...get(2), ...wait32()] },
  { name: "wait32o", params: [I32, I32, I64], results: [I32], code: [...get(0), ...get(1), ...get(2), ...wait32(8)] },
  { name: "wait64", params: [I32, I64, I64], results: [I32], code: [...get(0), ...get(1), ...get(2), ...wait64()] },
  // locals of its own around a wait in a block in a loop: (a + 1000 * result), the locals intact after it
  { name: "nested", params: [I32, I32, I64], results: [I32], locals: [[1, I32], [1, I64]],
    code: [0x41, 0xe8, 0x07, 0x21, 0x03, 0x42, 0x07, 0x21, 0x04, // l3 = 1000, l4 = 7
      0x02, 0x7f, 0x03, 0x7f, ...get(0), ...get(1), ...get(2), ...wait32(), 0x0b, 0x0b, // block (loop (wait))
      ...get(3), 0x6c, ...get(4), 0xa7, 0x6a] }, // result * l3 + i32(l4)
];
const plain = module({ funcs }), rewritten = gcWaits(plain);
assert.ok(rewritten, "rewritten");
assert.ok(WebAssembly.validate(rewritten), "valid");
assert.equal(WebAssembly.Module.customSections(new WebAssembly.Module(rewritten), MARK).length, 1);
assert.equal(gcWaits(module({ funcs, noYield: true })), null, "no sched_yield: kept");
assert.equal(gcWaits(module({ funcs: [{ name: "f", params: [], results: [I32], code: [0x41, 0x01] }] })), null, "no wait: kept");
assert.equal(gcWaits(new Uint8Array([1, 2, 3])), null, "not wasm: kept");
// sched_yield of another type than wasi's () -> i32 (its call's result is dropped), a 64-bit memory (its waits take an
// i64 address): kept.
const odd = module({ funcs });
const yt = funcs.length; // sched_yield's type, the last: 0x60 0x00 0x01 0x7f
const at = odd.findIndex((x, i) => odd[i] === 0x60 && odd[i + 1] === 0x00 && odd[i + 2] === 0x01 && odd[i + 3] === I32);
assert.ok(yt >= 0 && at > 0);
const oddType = Uint8Array.from(odd); oddType[at + 3] = I64;
assert.equal(gcWaits(oddType), null, "sched_yield () -> i64: kept");
const m64 = Uint8Array.from(odd), mi = m64.findIndex((x, i) => x === 0x02 && m64[i + 1] === 0x03 && m64[i + 2] === 0x01 && m64[i + 3] === 0x01 && m64[i - 1] === 0x79);
assert.ok(mi > 0); m64[mi + 1] = 0x07;
assert.equal(gcWaits(m64), null, "memory64: kept");

const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
const i32 = new Int32Array(memory.buffer), i64 = new BigInt64Array(memory.buffer);
let yields = 0;
const inst = (bytes) => new WebAssembly.Instance(new WebAssembly.Module(bytes), { wasi_snapshot_preview1: { sched_yield: () => { yields++; return 0; } }, env: { memory } }).exports;
const P = inst(plain), R = inst(rewritten);
const timed = (f) => { const t0 = performance.now(); const r = f(); return [r, performance.now() - t0]; };
// a thread that stores v at index i (of 32 or 64 bits) and notifies after ms
const later = (ms, i, v, wide) => new Worker("const { workerData: { sab, ms, i, v, wide } } = require('worker_threads'); setTimeout(() => { if (wide) Atomics.store(new BigInt64Array(sab), i, BigInt(v)); else Atomics.store(new Int32Array(sab), i, v); Atomics.notify(new Int32Array(sab), wide ? i * 2 : i); }, ms);", { eval: true, workerData: { sab: memory.buffer, ms, i, v, wide } });
const out = [];
for (const [name, E] of [["plain", P], ["rewritten", R]]) {
  i32[0] = 5; i32[2] = 9; i64[2] = 11n;
  out.push(name + " not-equal " + E.wait32(0, 4, -1n) + " " + E.wait32o(0, 8, -1n) + " " + E.wait64(16, 10n, -1n));
  let [r, ms] = timed(() => E.wait32(0, 5, 0n));
  out.push(name + " timeout 0: " + r + " " + (ms < 50));
  [r, ms] = timed(() => E.wait32(0, 5, 250_000_000n));
  out.push(name + " timeout 250 ms: " + r + " " + (ms >= 245 && ms < 1000));
  [r, ms] = timed(() => E.wait64(16, 11n, 120_000_000n));
  out.push(name + " wait64 timeout 120 ms: " + r + " " + (ms >= 115 && ms < 1000));
  yields = 0;
  const w = later(350, 0, 6, false);
  [r, ms] = timed(() => E.wait32(0, 5, -1n));
  out.push(name + " woken after 350 ms: " + r + " " + (ms >= 300 && ms < 2000) + (name === "rewritten" ? " sched_yield " + (yields >= 3) : ""));
  await w.terminate();
  i32[0] = 5;
  const w1 = later(40, 0, 6, false);
  [r, ms] = timed(() => E.wait32(0, 5, -1n));
  out.push(name + " woken in the first slice: " + r + " " + (ms >= 30));
  await w1.terminate();
  i32[2] = 9;
  const w8 = later(150, 2, 10, false);
  [r, ms] = timed(() => E.wait32o(0, 9, -1n));
  out.push(name + " offset 8 woken: " + r + " " + (ms >= 120));
  await w8.terminate();
  const w64 = later(150, 2, 12, true);
  [r, ms] = timed(() => E.wait64(16, 11n, -1n));
  out.push(name + " wait64 woken: " + r + " " + (ms >= 120));
  await w64.terminate();
  i32[0] = 5;
  out.push(name + " nested " + E.nested(0, 4, -1n) + " " + E.nested(0, 5, 1_000_000n));
  // timeouts: two slices exactly, one far beyond any wait (not equal; woken), and another negative one (for ever)
  i32[0] = 5;
  [r, ms] = timed(() => E.wait32(0, 5, 200_000_000n));
  out.push(name + " timeout 200 ms: " + r + " " + (ms >= 195 && ms < 1000));
  out.push(name + " not-equal, timeout 2^62: " + E.wait32(0, 4, 1n << 62n));
  const wh = later(150, 0, 6, false);
  [r, ms] = timed(() => E.wait32(0, 5, 1n << 62n));
  out.push(name + " timeout 2^62 woken: " + r + " " + (ms >= 120));
  await wh.terminate();
  i32[0] = 5;
  const wn = later(150, 0, 6, false);
  [r, ms] = timed(() => E.wait32(0, 5, -5n));
  out.push(name + " timeout -5 woken: " + r + " " + (ms >= 120));
  await wn.terminate();
}
// The one difference: a value changed without a notify. The instruction waits for its timeout; the rewritten wait sees
// the change at its next slice, as woken (waitGC's rule: Rust's std changes the value before it wakes).
const quiet = (ms) => new Worker("const { workerData: { sab, ms } } = require('worker_threads'); setTimeout(() => Atomics.store(new Int32Array(sab), 0, 6), ms);", { eval: true, workerData: { sab: memory.buffer, ms } });
for (const [name, E] of [["plain", P], ["rewritten", R]]) {
  i32[0] = 5;
  const w = quiet(50);
  const [r] = timed(() => E.wait32(0, 5, 300_000_000n));
  out.push(name + " changed, no notify: " + r);
  await w.terminate();
}
console.log(out.join("\n"));
const exp = ["not-equal 1 1 1", "timeout 0: 2 true", "timeout 250 ms: 2 true", "wait64 timeout 120 ms: 2 true", "woken after 350 ms: 0 true", "woken in the first slice: 0 true", "offset 8 woken: 0 true", "wait64 woken: 0 true", "nested 1007 2007", "timeout 200 ms: 2 true", "not-equal, timeout 2^62: 1", "timeout 2^62 woken: 0 true", "timeout -5 woken: 0 true"];
for (const [i, e] of exp.entries()) { assert.equal(out[i], "plain " + e); assert.equal(out[i + exp.length].replace(" sched_yield true", ""), "rewritten " + e); }
assert.ok(out.some((l) => l.endsWith("sched_yield true")));
assert.equal(out.at(-2), "plain changed, no notify: 2");
assert.equal(out.at(-1), "rewritten changed, no notify: 0");
// A timeout that runs out: sched_yield once more before the 2, in its last slice too (a short timed wait is
// one slice: in a loop of those no collection of the thread's heap ended), and not when not equal or woken.
const yieldsOf = (f) => { yields = 0; const r = f(); return [r, yields]; };
i32[0] = 5; i64[2] = 11n;
assert.deepEqual(yieldsOf(() => R.wait32(0, 5, 20_000_000n)), [2, 1], "short timeout: one sched_yield");
assert.deepEqual(yieldsOf(() => R.wait32(0, 5, 0n)), [2, 1], "timeout 0: one sched_yield");
assert.deepEqual(yieldsOf(() => R.wait64(16, 11n, 150_000_000n)), [2, 2], "two slices: two");
assert.deepEqual(yieldsOf(() => R.wait32(0, 4, 20_000_000n)), [1, 0], "not equal: none");
assert.deepEqual(yieldsOf(() => P.wait32(0, 5, 20_000_000n)), [2, 0], "plain: none");

// An emscripten module's: no wasi, another import between two slices (impl-worker.js emHook: the glue's empty
// _emscripten_check_blocking_allowed), () -> void or () -> i32; MARK names it, gcYield wraps that one.
const em = module({ funcs, hook: ["a", "b", [], []] }), emI32 = module({ funcs, hook: ["a", "b", [], [I32]] });
assert.equal(gcWaits(em), null, "no sched_yield, no hook: kept");
assert.equal(gcWaits(em, { module: "a", name: "zz" }), null, "no such import: kept");
assert.equal(gcWaits(module({ funcs, hook: ["a", "b", [I32], []] }), { module: "a", name: "b" }), null, "a hook (i32) -> void: kept");
const emR = gcWaits(em, { module: "a", name: "b" }), emI32R = gcWaits(emI32, { module: "a", name: "b" });
assert.ok(emR && WebAssembly.validate(emR) && emI32R && WebAssembly.validate(emI32R), "hooked: rewritten");
assert.equal(new TextDecoder().decode(WebAssembly.Module.customSections(new WebAssembly.Module(emR), MARK)[0]), "a\nb");
let hooks = 0;
const emOut = [];
for (const [name, bytes, ret] of [["void hook", emR, undefined], ["i32 hook", emI32R, 0]]) {
  const E = new WebAssembly.Instance(new WebAssembly.Module(bytes), { a: { b: () => { hooks++; return ret; } }, env: { memory } }).exports;
  i32[0] = 5;
  hooks = 0;
  const w = later(350, 0, 6, false);
  let [r, ms] = timed(() => E.wait32(0, 5, -1n));
  emOut.push(name + " woken after 350 ms: " + r + " " + (ms >= 300 && ms < 2000) + " hook " + (hooks >= 3));
  await w.terminate();
  i32[0] = 5;
  [r, ms] = timed(() => E.wait32(0, 5, 250_000_000n));
  emOut.push(name + " timeout 250 ms: " + r + " " + (ms >= 245 && ms < 1000) + ", not-equal " + E.wait32(0, 4, -1n) + ", nested " + E.nested(0, 4, -1n));
  hooks = 0;
  assert.deepEqual([E.wait32(0, 5, 20_000_000n), hooks], [2, 1], name + ": a short timeout's hook");
}
console.log(emOut.join("\n"));
assert.deepEqual(emOut, ["void hook woken after 350 ms: 0 true hook true", "void hook timeout 250 ms: 2 true, not-equal 1, nested 1007", "i32 hook woken after 350 ms: 0 true hook true", "i32 hook timeout 250 ms: 2 true, not-equal 1, nested 1007"]);
// gcYield: the hook MARK names, calling letGCRun at most every 50 ms; a module without MARK, or imports without the
// hook, as they are
let ran = 0, called = 0;
const imports = { a: { b: () => { called++; }, c: 1 }, env: { memory } };
const y = gcYield(new WebAssembly.Module(emR), imports, () => ran++);
assert.notEqual(y.a.b, imports.a.b);
assert.equal(y.a.c, 1);
y.a.b(); y.a.b();
assert.equal(called, 2);
assert.equal(ran, 1);
assert.equal(gcYield(new WebAssembly.Module(em), imports, () => ran++), imports);
assert.equal(gcYield(new WebAssembly.Module(emR), { env: { memory } }, () => ran++).a, undefined);
console.log("wasm-gc: ok");
