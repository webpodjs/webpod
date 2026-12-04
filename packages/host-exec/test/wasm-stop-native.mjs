// node test/wasm-stop-native.mjs: src/wasm-stop.js on hand-made modules, natively: what the rewritten functions
// give with a poll that says no (the same as before: calls, call_indirect through an element segment's and a ref.func's
// table slots, return_call, the start function, an exported table and global), how often they poll (every POLL
// iterations of a call's loops, each call a counter of its own), the trap once it says yes (not a catch_all's), the
// name section's function names; modules it leaves as they are. The main module, as WAT:
//   (import "env" "log" (func $log (param i32)))  (table (export "tbl") 2 funcref)  (elem (i32.const 0) $one)
//   (elem declare func $two)  (global $started (export "started") (mut i32) (i32.const 0))
//   (global $ref funcref (ref.func $two))  (start $init)
//   (func $init  i32.const 7 call $log  i32.const 1 global.get $ref table.set  i32.const 42 global.set $started)
//   (func $one (param i32) (result i32) i32.const 1)  (func $two (param i32) (result i32) i32.const 2)
//   (func $sum (export "sum") (param $n i32) (result i32) (local $i i32) (local $acc i32)
//     (block (loop (br_if 1 (i32.ge_u $i $n)) $acc += $i, $i++ (br 0))) $acc)
//   viaCall, viaTable, viaRef: the same loop, $acc += call $one / call_indirect 0 / call_indirect 1
//   (func $tail (export "tail") (param i32) (result i32) local.get 0 return_call $sum)
//   (func $nested (export "nested") (param $n i32) (result i32) ...: $n times $acc += call $sum (100))
import { stopLoops, STOP_MARK } from "../src/wasm-stop.js";
import assert from "node:assert/strict";

const uleb = (n) => { const o = []; do { let x = n & 0x7f; n >>>= 7; if (n) x |= 0x80; o.push(x); } while (n); return o; };
const sleb = (n) => { const o = []; for (;;) { const x = n & 0x7f; n >>= 7; if ((n === 0 && !(x & 0x40)) || (n === -1 && x & 0x40)) { o.push(x); return o; } o.push(x | 0x80); } };
const str = (s) => [...uleb(s.length), ...Buffer.from(s)];
const vec = (items) => [...uleb(items.length), ...items.flat()];
const section = (id, body) => [id, ...uleb(body.length), ...body];
const wasm = (...sections) => Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...sections.flat()]);
const I32 = 0x7f, FUNCREF = 0x70;
const get = (i) => [0x20, ...uleb(i)], set = (i) => [0x21, ...uleb(i)];
const body = (locals, code) => { const b = [...vec(locals.map(([n, t]) => [...uleb(n), t])), ...code, 0x0b]; return [...uleb(b.length), ...b]; };
// (block (loop (br_if 1 (i32.ge_u i n)) step... i++ (br 0))): n local 0, i local 1
const times = (step) => [0x02, 0x40, 0x03, 0x40, ...get(1), ...get(0), 0x4f, 0x0d, 0x01, ...step, ...get(1), 0x41, 0x01, 0x6a, ...set(1), 0x0c, 0x00, 0x0b, 0x0b];
const add = (value) => [...get(2), ...value, 0x6a, ...set(2)]; // acc += value

// types: 0 (i32) -> i32, 1 (i32) -> (), 2 () -> ()
const types = section(1, vec([[0x60, 1, I32, 1, I32], [0x60, 1, I32, 0], [0x60, 0, 0]]));
const imports = section(2, vec([[...str("env"), ...str("log"), 0x00, 0x01]]));
// functions (indices: log 0, then init 1, one 2, two 3, sum 4, viaCall 5, viaTable 6, viaRef 7, tail 8, nested 9)
const F = { init: 1, one: 2, two: 3, sum: 4, viaCall: 5, viaTable: 6, viaRef: 7, tail: 8, nested: 9 };
const funcs = section(3, vec([[2], [0], [0], [0], [0], [0], [0], [0], [0]]));
const table = section(4, vec([[FUNCREF, 0x00, 0x02]]));
const globals = section(6, vec([[I32, 0x01, 0x41, 0x00, 0x0b], [FUNCREF, 0x00, 0xd2, ...uleb(F.two), 0x0b]]));
const exportsOf = (names) => section(7, vec(names.map(([n, kind, i]) => [...str(n), kind, ...uleb(i)])));
const exports = exportsOf([["sum", 0, F.sum], ["viaCall", 0, F.viaCall], ["viaTable", 0, F.viaTable], ["viaRef", 0, F.viaRef], ["tail", 0, F.tail], ["nested", 0, F.nested], ["tbl", 1, 0], ["started", 3, 0]]);
const start = section(8, uleb(F.init));
const elems = section(9, vec([[0x00, 0x41, 0x00, 0x0b, ...vec([uleb(F.one)])], [0x03, 0x00, ...vec([uleb(F.two)])]]));
const L = [[2, I32]];
const code = section(10, vec([
  body([], [0x41, 0x07, 0x10, 0x00, 0x41, 0x01, 0x23, 0x01, 0x26, 0x00, 0x41, 0x2a, 0x24, 0x00]),
  body([], [0x41, 0x01]),
  body([], [0x41, 0x02]),
  body(L, [...times(add(get(1))), ...get(2)]),
  body(L, [...times(add([...get(1), 0x10, ...uleb(F.one)])), ...get(2)]),
  body(L, [...times(add([...get(1), 0x41, 0x00, 0x11, 0x00, 0x00])), ...get(2)]),
  body(L, [...times(add([...get(1), 0x41, 0x01, 0x11, 0x00, 0x00])), ...get(2)]),
  body([], [...get(0), 0x12, ...uleb(F.sum)]),
  body(L, [...times(add([0x41, 0xe4, 0x00, 0x10, ...uleb(F.sum)])), ...get(2)]),
]));
// the name section: the functions' names (subsection 1) and sum's locals' (2)
const fnames = [[0, "log"], ...Object.entries(F).map(([n, i]) => [i, n])];
const names = section(0, [...str("name"), ...section(1, vec(fnames.map(([i, n]) => [...uleb(i), ...str(n)]))), ...section(2, vec([[...uleb(F.sum), ...vec([[0, ...str("n")], [1, ...str("i")], [2, ...str("acc")]])]]))]);
const plain = wasm(types, imports, funcs, table, globals, exports, start, elems, code, names);
assert.ok(WebAssembly.validate(plain), "the hand-made module is valid");

const POLL = 256;
const rewritten = stopLoops(plain, POLL);
assert.ok(rewritten && WebAssembly.validate(rewritten), "rewritten, valid");
const mod = new WebAssembly.Module(rewritten);
assert.equal(WebAssembly.Module.customSections(mod, STOP_MARK).length, 1);
assert.deepEqual(WebAssembly.Module.imports(mod).map((i) => i.module + "." + i.name + " " + i.kind), ["env.log function", "webpod.poll function"]);
assert.equal(stopLoops(rewritten), null, "rewritten once");

const run = (m, stop = () => 0) => {
  const logged = [], polls = { n: 0 };
  const x = new WebAssembly.Instance(m, { env: { log: (v) => logged.push(v) }, webpod: { poll: () => { polls.n++; return stop(polls.n); } } }).exports;
  return { x, logged, polls };
};
// The same results as the module as it was; the start function ran (its import called, the table's slot 1 set).
const a = run(new WebAssembly.Module(plain), null), b = run(mod);
assert.deepEqual(b.logged, [7]);
assert.equal(b.x.started.value, 42);
for (const [f, arg] of [["sum", 1000], ["viaCall", 300], ["viaTable", 300], ["viaRef", 300], ["tail", 1000], ["nested", 10]]) assert.equal(b.x[f](arg), a.x[f](arg), f);
assert.deepEqual([b.x.viaCall(5), b.x.viaTable(5), b.x.viaRef(5), b.x.tbl.get(0)(9), b.x.tbl.get(1)(9)], [5, 5, 10, 1, 2]);
// How often: each loop's header (its entry and each turn) counts its call's counter down. sum(1000): 1001 of them, 3
// polls; nested(10): 11 of its own and 10 calls of sum(100), each 101 of its own: none; nested(300): 301 of its own, 1.
for (const [f, arg, n] of [["sum", 1000, 3], ["nested", 10, 0], ["nested", 300, 1]]) { const r = run(mod); r.x[f](arg); assert.equal(r.polls.n, n, f + "(" + arg + ") polls"); }
// A stop: the loop's next poll traps (unreachable), its name in the stack (the name section's, moved with its index).
const s = run(mod, (n) => (n >= 2 ? 1 : 0));
assert.throws(() => s.x.sum(2 ** 30), (e) => e instanceof WebAssembly.RuntimeError && /unreachable/.test(e.message) && /at sum \(wasm/.test(e.stack));
assert.equal(s.polls.n, 2);

// A module without imports, globals and a () -> i32 type (all added), whose loop never ends and is in a try with
// catch_all (legacy exception handling): the trap is no exception it takes, where a poll that throws would be.
//   (func (export "spin") (result i32) try (result i32) loop br 0 end i32.const 0 catch_all i32.const 99 end)
const spin = wasm(section(1, vec([[0x60, 0, 1, I32]])), section(3, vec([[0]])), exportsOf([["spin", 0, 0]]),
  section(10, vec([body([], [0x06, I32, 0x03, 0x40, 0x0c, 0x00, 0x0b, 0x41, 0x00, 0x19, 0x41, 0xe3, 0x00, 0x0b])])));
assert.ok(WebAssembly.validate(spin));
const sr = stopLoops(spin, POLL);
assert.ok(sr && WebAssembly.validate(sr), "spin rewritten, valid");
const st = run(new WebAssembly.Module(sr), () => 1);
assert.throws(() => st.x.spin(), (e) => e instanceof WebAssembly.RuntimeError);
assert.equal(st.polls.n, 1);
const thrown = new WebAssembly.Instance(new WebAssembly.Module(sr), { webpod: { poll: () => { throw new Error("stop"); } } }).exports;
assert.equal(thrown.spin(), 99, "(a poll that throws: caught by the program's catch_all)");

// Typed function references' instructions in a loop (wasm 3.0's numbers: 0xd4 ref.as_non_null, no immediate; 0xd5
// br_on_null, a label), ref.as_non_null right before an i32.const 16 (a 0x10, call's opcode, which a reader that takes
// a byte after ref.as_non_null reads as a call: skip did, aspen's case):
//   (func (export "nn") (param funcref) (result i32) (block (loop local.get 0 br_on_null 1 ref.as_non_null
//     i32.const 16 i32.const 0 i32.add drop drop br 1)) i32.const 7)
const refs = wasm(section(1, vec([[0x60, 1, FUNCREF, 1, I32]])), section(3, vec([[0]])), exportsOf([["nn", 0, 0]]),
  section(10, vec([body([], [0x02, 0x40, 0x03, 0x40, ...get(0), 0xd5, 0x01, 0xd4, 0x41, 0x10, 0x41, 0x00, 0x6a, 0x1a, 0x1a, 0x0c, 0x01, 0x0b, 0x0b, 0x41, 0x07])])));
assert.ok(WebAssembly.validate(refs), "ref.as_non_null and br_on_null: a valid module");
const rr = stopLoops(refs, POLL);
assert.ok(rr && WebAssembly.validate(rr), "rewritten past ref.as_non_null and br_on_null, valid");
const nn = run(new WebAssembly.Module(rr)).x;
assert.deepEqual([nn.nn(null), nn.nn(nn.nn)], [7, 7]);

// Calls' indices in the bytes they had: one padded to 5 bytes (moved up in them), and one of 127 (128 takes two bytes).
// (import "env" "log") (func $f1 (export "f") (result i32) (loop) call $f3 (padded) call $f127 i32.add) $f2.. $f129:
//   each (result i32) i32.const <its index>
const many = [[0x60, 0, 1, I32], [0x60, 1, I32, 0]];
const fBodies = [body([], [0x03, 0x40, 0x0b, 0x10, 0x83, 0x80, 0x80, 0x80, 0x00, 0x10, 0x7f, 0x6a])];
for (let i = 2; i <= 129; i++) fBodies.push(body([], [0x41, ...sleb(i)]));
const calls = wasm(section(1, vec(many)), section(2, vec([[...str("env"), ...str("log"), 0x00, 0x01]])), section(3, vec(fBodies.map(() => [0]))), exportsOf([["f", 0, 1]]), section(10, vec(fBodies)));
assert.ok(WebAssembly.validate(calls));
const cr = stopLoops(calls, POLL);
assert.ok(cr && WebAssembly.validate(cr), "calls rewritten, valid");
const cx = new WebAssembly.Instance(new WebAssembly.Module(cr), { env: { log () {} }, webpod: { poll: () => 0 } }).exports;
assert.equal(cx.f(), 3 + 127, "f3 + f127, both calls moved up one");
assert.equal(cr.length - calls.length, stopLoops(calls, POLL).length - calls.length, "(the same twice)");

// A table with an initializer (0x40 0x00: function references): left as it is (its ref.func not followed).
//   (table 1 funcref (ref.func $g)) (func $g) (func (loop))
const tinit = wasm(section(1, vec([[0x60, 0, 0]])), section(3, vec([[0], [0]])), section(4, vec([[0x40, 0x00, FUNCREF, 0x00, 0x01, 0xd2, 0x00, 0x0b]])),
  section(9, vec([[0x03, 0x00, ...vec([[0]])]])), section(10, vec([body([], []), body([], [0x03, 0x40, 0x0b])])));
if (WebAssembly.validate(tinit)) assert.equal(stopLoops(tinit), null, "a table with an initializer: kept");

// Left as they are: no loop, not wasm, a dynamic library (dylink.0).
const noLoop = wasm(section(1, vec([[0x60, 0, 1, I32]])), section(3, vec([[0]])), section(10, vec([body([], [0x41, 0x01])])));
assert.equal(stopLoops(noLoop), null, "no loop");
assert.equal(stopLoops(new Uint8Array([1, 2, 3])), null, "not wasm");
const dylink = wasm(section(0, [...str("dylink.0")]), section(1, vec([[0x60, 0, 1, I32]])), section(3, vec([[0]])), section(10, vec([body([], [0x03, 0x40, 0x0b, 0x41, 0x01])])));
assert.ok(WebAssembly.validate(dylink));
assert.equal(stopLoops(dylink), null, "a dynamic library");
console.log("wasm-stop: ok");
