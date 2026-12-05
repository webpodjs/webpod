// WebKit: a thread blocked in wasm's memory.atomic.wait32 / wait64 keeps its heap access, as in Atomics.wait
// (pipe.js waitGC): a collection of its heap cannot end, the page's GC helper
// threads wait in it, and another heap's synchronous collection (a WebAssembly.Memory past JSC's fast memories, a
// Worker's end) then waits for ever. napi-rs substitutes' wasm threads (rolldown's, oxc's: Rust's futexes) idle there:
// SolidStart's vite dev on WebKit stopped for good. Their modules are rewritten so: each wait waits in slices of
// SLICE_NS, and between two calls the module's wasi sched_yield, which allocates (letGCRun) at most every YIELD_MS:
// where JSC lets the thread take its collection to the end. What it returns is the instruction's: 1 (not equal) at
// once, 2 (timed out) once its own timeout is used up (each slice takes its part of it), 0 (woken); a wake-up between two
// slices is seen by the value it changed (Rust's std changes it before it wakes), which a later slice finds not equal:
// 0 then, as waitGC's "ok". A wait whose timeout runs out calls sched_yield too before it returns 2, as waitGC lets a
// collection go on after a short wait that timed out: a short timed wait is one slice, and a program may
// wait so in a loop.
// gcWaits(bytes): the rewritten module's bytes (its custom section MARK says so), or null (no wait, no sched_yield
// import of wasi's type, () -> i32, a 64-bit memory, or an instruction this reader does not know: the module is kept as
// it is). gcYield(module, imports): the imports with sched_yield allocating, for a module rewritten so.
// gcWaits(bytes, hook): the same with another import called between two slices instead, hook { module, name }, of
// type -> void or -> i32: emscripten's modules import no wasi (sharp's libvips threads idle in their
// futexes' waits, which have no timeout), and a function their glue makes an empty one is that (impl-worker.js
// emHook). MARK's content names it ("module\nname"), for gcYield.
const SLICE_NS = 100_000_000n; // 100 ms, as waitGC's slices
const YIELD_MS = 50;
export const MARK = "webpod.gc-wait";

export const leb = (b, p) => { let r = 0, s = 0, x; do { x = b[p++]; if (s < 35) r |= (x & 0x7f) << s; s += 7; } while (x & 0x80); return [r >>> 0, p]; };
export const skipLeb = (b, p) => { while (b[p++] & 0x80); return p; };
export const uleb = (n) => { const o = []; do { let x = n & 0x7f; n >>>= 7; if (n) x |= 0x80; o.push(x); } while (n); return o; };
const sleb64 = (n) => { const o = []; for (;;) { const x = Number(n & 0x7fn); n >>= 7n; if ((n === 0n && !(x & 0x40)) || (n === -1n && x & 0x40)) { o.push(x); return o; } o.push(x | 0x80); } };

// (a u32 LEB at p: its value, its end in RP; no array, as leb's, for skip's every instruction)
let RP = 0;
const readU = (b, p) => { let r = 0, s = 0, x; do { x = b[p++]; if (s < 35) r |= (x & 0x7f) << s; s += 7; } while (x & 0x80); RP = p; return r >>> 0; };
const memarg = (b, q) => { const a = readU(b, q); q = skipLeb(b, RP); return a & 0x40 ? skipLeb(b, q) : q; };
const blocktype = (b, q) => (b[q] === 0x40 || (b[q] >= 0x6f && b[q] <= 0x7f && b[q] !== 0x72 && b[q] !== 0x73) ? q + 1 : b[q] === 0x63 || b[q] === 0x64 ? skipLeb(b, q + 1) : skipLeb(b, q));

// Instructions by their immediates: 0 none, 1 a LEB, 2 a memarg, 3 a block type, 4 two LEBs, 5 the others (skipOther).
// (wasm 3.0's numbers: 0xd4 ref.as_non_null, 0xd5 br_on_null.)
export const KIND = new Uint8Array(256).fill(5);
for (const op of [0x00, 0x01, 0x05, 0x0a, 0x0b, 0x0f, 0x19, 0x1a, 0x1b, 0xd1, 0xd3, 0xd4]) KIND[op] = 0;
for (let op = 0x45; op <= 0xc4; op++) KIND[op] = 0;
for (const op of [0x07, 0x08, 0x09, 0x0c, 0x0d, 0x10, 0x12, 0x14, 0x15, 0x18, 0x3f, 0x40, 0x41, 0x42, 0xd2, 0xd5, 0xd6]) KIND[op] = 1;
for (let op = 0x20; op <= 0x26; op++) KIND[op] = 1;
for (let op = 0x28; op <= 0x3e; op++) KIND[op] = 2;
for (const op of [0x02, 0x03, 0x04, 0x06]) KIND[op] = 3;
KIND[0x11] = KIND[0x13] = 4;

// The end of the instruction at p, or -1 for one this reader does not know.
export function skip(b, p) {
  const k = KIND[b[p]];
  if (k === 0) return p + 1;
  if (k === 1) return skipLeb(b, p + 1);
  if (k === 2) return memarg(b, p + 1);
  if (k === 3) return blocktype(b, p + 1);
  if (k === 4) return skipLeb(b, skipLeb(b, p + 1));
  return skipOther(b, p);
}

function skipOther(b, p) {
  const op = b[p++];
  if (op === 0x0e) { const n = readU(b, p); let q = RP; for (let i = 0; i <= n; i++) q = skipLeb(b, q); return q; }
  if (op === 0x1c) { const n = readU(b, p), q = RP; return n === 1 && b[q] < 0x80 && b[q] !== 0x63 && b[q] !== 0x64 ? q + 1 : -1; }
  if (op === 0x1f) {
    let q = blocktype(b, p);
    const n = readU(b, q);
    q = RP;
    for (let i = 0; i < n; i++) { const k = b[q++]; if (k <= 1) q = skipLeb(b, q); q = skipLeb(b, q); }
    return q;
  }
  if (op === 0x43) return p + 4;
  if (op === 0x44) return p + 8;
  if (op === 0xd0) return b[p] >= 0x69 && b[p] <= 0x74 ? p + 1 : skipLeb(b, p);
  if (op === 0xfc) {
    const s = readU(b, p), q = RP;
    if (s <= 7) return q;
    if (s === 8) return skipLeb(b, skipLeb(b, q));
    if (s === 9 || s === 11 || s === 13 || (s >= 15 && s <= 17)) return skipLeb(b, q);
    if (s === 10 || s === 12 || s === 14) return skipLeb(b, skipLeb(b, q));
    return -1;
  }
  if (op === 0xfd) {
    const s = readU(b, p), q = RP;
    if (s <= 11 || s === 92 || s === 93) return memarg(b, q);
    if (s === 12 || s === 13) return q + 16;
    if (s >= 21 && s <= 34) return q + 1;
    if (s >= 84 && s <= 91) return memarg(b, q) + 1;
    return s <= 0x113 ? q : -1;
  }
  if (op === 0xfe) {
    const s = readU(b, p), q = RP;
    if (s === 3) return q + 1;
    if (s <= 2 || (s >= 0x10 && s <= 0x4e)) return memarg(b, q);
    return -1;
  }
  return -1;
}

// What replaces a wait (stack: address i32, expected i32 / i64, timeout i64 -> i32), its memarg bytes as they were.
// L: the new locals (A, E32, R, F: i32; E64, T, S: i64). F: a slice timed out before (a later slice's 1 is 0).
function sliced(wide, memarg, L, yieldFn, drop) {
  const get = (i) => [0x20, ...uleb(i)], set = (i) => [0x21, ...uleb(i)], tee = (i) => [0x22, ...uleb(i)];
  const E = wide ? L.E64 : L.E32, SLICE = [0x42, ...sleb64(SLICE_NS)];
  return [
    ...set(L.T), ...set(E), ...set(L.A), 0x41, 0x00, ...set(L.F),
    0x02, 0x7f, // block (result i32)
    0x03, 0x40, // loop
    ...get(L.T), 0x42, 0x00, 0x53, ...get(L.T), ...SLICE, 0x55, 0x72, // T < 0 | T > SLICE
    0x04, 0x7e, ...SLICE, 0x05, ...get(L.T), 0x0b, ...set(L.S),
    ...get(L.A), ...get(E), ...get(L.S), 0xfe, wide ? 0x02 : 0x01, ...memarg,
    // woken or not equal: that, but 0 for a later slice's not equal
    ...tee(L.R), 0x41, 0x02, 0x47, 0x04, 0x40, ...get(L.R), ...get(L.F), 0x71, 0x04, 0x7f, 0x41, 0x00, 0x05, ...get(L.R), 0x0b, 0x0c, 0x02, 0x0b,
    ...get(L.T), 0x42, 0x00, 0x59, 0x04, 0x40, // a timeout of its own: what is left of it
    ...get(L.T), ...get(L.S), 0x7d, ...tee(L.T), 0x50, 0x04, 0x40, 0x10, ...uleb(yieldFn), ...(drop ? [0x1a] : []), 0x41, 0x02, 0x0c, 0x03, 0x0b,
    0x0b,
    0x41, 0x01, ...set(L.F),
    0x10, ...uleb(yieldFn), ...(drop ? [0x1a] : []), // sched_yield (the hook)
    0x0c, 0x00, // again
    0x0b, 0x00, 0x0b, // end loop, unreachable, end block
  ];
}

export function gcWaits(bytes, hook = null) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (b.length < 8 || b[0] !== 0 || b[1] !== 0x61 || b[2] !== 0x73 || b[3] !== 0x6d) return null;
  // Sections: [id, start of payload, end].
  const sections = [];
  for (let p = 8; p < b.length;) { const id = b[p]; const [n, q] = leb(b, p + 1); sections.push([id, q, q + n, p]); p = q + n; }
  const sec = (id) => sections.find((s) => s[0] === id);
  const code = sec(10), imp = sec(2), types = sec(1), funcs = sec(3);
  if (!code || !imp || !types || !funcs) return null;
  // Where a wait may be in the code, found with indexOf (the engine's loop, not one in JS over every byte): 0xfe 0x01 /
  // 0xfe 0x02 and its memarg's alignment, which an atomic access's must be its natural one (2 for wait32, 3 for wait64;
  // with 0x40, a memory index follows). Most modules have none (pnpm 12's pnpm.wasm, 58 MB, has 1581 of the two bytes in
  // 610 bodies, and no wait: 0.28 s on WebKit for nothing), and then nothing else is read; nor is any body without
  // one.
  const at = [];
  for (let q = b.indexOf(0xfe, code[1]); q >= 0 && q < code[2] - 2; q = b.indexOf(0xfe, q + 1)) { const op = b[q + 1]; if ((op === 0x01 || op === 0x02) && (b[q + 2] & 0x3f) === op + 1) at.push(q); }
  if (!at.length) return null;
  // sched_yield's (the hook's) function index and type; the number of imported functions.
  const [ymod, yname] = hook ? [hook.module, hook.name] : ["wasi_snapshot_preview1", "sched_yield"];
  let yieldFn = -1, yieldType = -1, nImported = 0, drop = true;
  {
    let [n, p] = leb(b, imp[1]);
    const td = new TextDecoder();
    const str = () => { const [l, q] = leb(b, p); const s = td.decode(b.subarray(q, q + l)); p = q + l; return s; };
    for (let i = 0; i < n; i++) {
      const mod = str(), name = str(), kind = b[p++];
      if (kind === 0) { const [t, q] = leb(b, p); if (mod === ymod && name === yname) { yieldFn = nImported; yieldType = t; } nImported++; p = q; }
      else if (kind === 1) { p++; const [f, q] = leb(b, p); p = skipLeb(b, q); if (f & 1) p = skipLeb(b, p); }
      // A 64-bit memory's waits take an i64 address: not this rewrite's.
      else if (kind === 2) { const [f, q] = leb(b, p); if (f & 4) return null; p = skipLeb(b, q); if (f & 1) p = skipLeb(b, p); }
      else if (kind === 3) { p += 2; }
      else if (kind === 4) { p++; p = skipLeb(b, p); }
      else return null;
    }
  }
  if (yieldFn < 0) return null;
  {
    const mem = sec(5);
    if (mem) { let [n, p] = leb(b, mem[1]); for (let i = 0; i < n; i++) { const [f, q] = leb(b, p); if (f & 4) return null; p = skipLeb(b, q); if (f & 1) p = skipLeb(b, p); } }
  }
  // Parameter counts of the types, the type of each defined function; sched_yield's must be () -> i32 (its call is
  // dropped), a hook's that or () -> void.
  const params = [];
  {
    let [n, p] = leb(b, types[1]);
    for (let i = 0; i < n; i++) {
      if (b[p++] !== 0x60) return null;
      let k; [k, p] = leb(b, p); params.push(k);
      const nParams = k;
      for (let j = 0; j < k; j++) { if (b[p] === 0x63 || b[p] === 0x64) return null; p++; }
      [k, p] = leb(b, p);
      if (i === yieldType) {
        if (nParams !== 0 || (k !== 1 && !(hook && k === 0)) || (k === 1 && b[p] !== 0x7f)) return null;
        drop = k === 1;
      }
      for (let j = 0; j < k; j++) { if (b[p] === 0x63 || b[p] === 0x64) return null; p++; }
    }
  }
  const typeOf = [];
  { let [n, p] = leb(b, funcs[1]); for (let i = 0; i < n; i++) { let t; [t, p] = leb(b, p); typeOf.push(t); } }
  // The code section's bodies, those with a wait rewritten.
  let [n, p] = leb(b, code[1]);
  if (n !== typeOf.length) return null;
  const out = [];
  let changed = 0;
  for (let i = 0, k = 0; i < n; i++) {
    const sizeAt = p;
    let size; [size, p] = leb(b, p);
    const start = p, end = p + size;
    p = end;
    // Only bodies with one of those in them (at) may have one.
    while (k < at.length && at[k] < start) k++;
    if (!(k < at.length && at[k] < end - 2)) { out.push(b.subarray(sizeAt, end)); continue; }
    let q = start, groups, nLocals = params[typeOf[i]];
    [groups, q] = leb(b, q);
    for (let g = 0; g < groups; g++) { let c; [c, q] = leb(b, q); nLocals += c; if (b[q] === 0x63 || b[q] === 0x64) q = skipLeb(b, q + 1); else q++; }
    const localsEnd = q;
    const L = { A: nLocals, E32: nLocals + 1, R: nLocals + 2, F: nLocals + 3, E64: nLocals + 4, T: nLocals + 5, S: nLocals + 6 };
    const parts = [];
    let from = localsEnd, waits = 0;
    while (q < end) {
      const at = q, next = skip(b, q);
      if (next < 0 || next > end) return null;
      if (b[at] === 0xfe && (b[at + 1] === 0x01 || b[at + 1] === 0x02)) {
        parts.push(b.subarray(from, at), Uint8Array.from(sliced(b[at + 1] === 0x02, b.subarray(at + 2, next), L, yieldFn, drop)));
        from = next;
        waits++;
      }
      q = next;
    }
    if (!waits) { out.push(b.subarray(sizeAt, end)); continue; }
    parts.push(b.subarray(from, end));
    const body = [Uint8Array.from(uleb(groups + 2)), b.subarray(skipLeb(b, start), localsEnd), Uint8Array.of(0x04, 0x7f, 0x03, 0x7e), ...parts];
    const len = body.reduce((s, x) => s + x.length, 0);
    out.push(Uint8Array.from(uleb(len)), ...body);
    changed += waits;
  }
  if (!changed) return null;
  const codeBody = [Uint8Array.from(uleb(n)), ...out];
  const codeLen = codeBody.reduce((s, x) => s + x.length, 0);
  const mark = new TextEncoder().encode(MARK), named = hook ? new TextEncoder().encode(hook.module + "\n" + hook.name) : new Uint8Array(0);
  const custom = [0x00, ...uleb(mark.length + uleb(mark.length).length + named.length), ...uleb(mark.length), ...mark, ...named];
  const pieces = [b.subarray(0, code[3]), Uint8Array.of(10, ...uleb(codeLen)), ...codeBody, b.subarray(code[2]), Uint8Array.from(custom)];
  const total = pieces.reduce((s, x) => s + x.length, 0);
  const res = new Uint8Array(total);
  let o = 0;
  for (const x of pieces) { res.set(x, o); o += x.length; }
  return res;
}

// The imports of a module gcWaits rewrote, its sched_yield (its hook, MARK's content) allocating at most every
// YIELD_MS (letGCRun).
export function gcYield(module, imports, letGCRun) {
  const marks = module instanceof WebAssembly.Module ? WebAssembly.Module.customSections(module, MARK) : [];
  if (!marks.length) return imports;
  const named = new TextDecoder().decode(marks[0]);
  const [mod, name] = named ? named.split("\n") : ["wasi_snapshot_preview1", "sched_yield"];
  const orig = imports?.[mod]?.[name];
  if (typeof orig !== "function") return imports;
  let last = 0;
  const hook = (...a) => { const t = performance.now(); if (t - last >= YIELD_MS) { last = t; letGCRun(); } return orig(...a); };
  return { ...imports, [mod]: { ...imports[mod], [name]: hook } };
}

// WebAssembly.Instance and instantiate of this realm with gcYield's imports for a module gcWaits rewrote (a process's
// Worker, a napi-rs substitute's thread: worker.js).
export function patchWasmYield(letGCRun) {
  const W = globalThis.WebAssembly, Inst = W.Instance, inst = W.instantiate;
  if (Inst.webpodGcYield) return;
  function Instance(module, imports) { return new Inst(module, gcYield(module, imports, letGCRun)); }
  Instance.prototype = Inst.prototype;
  Object.setPrototypeOf(Instance, Inst);
  Object.defineProperty(Instance, "webpodGcYield", { value: true });
  const instantiate = { instantiate(source, imports) { return inst.call(W, source, source instanceof W.Module ? gcYield(source, imports, letGCRun) : imports); } }.instantiate;
  for (const [k, v] of [["Instance", Instance], ["instantiate", instantiate]]) Object.defineProperty(W, k, { value: v, writable: true, enumerable: true, configurable: true });
}
