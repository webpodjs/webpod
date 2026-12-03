// node --test 'engines/qemu-wasm/test/*.test.mjs': tb-regions.js on synthetic TB modules shaped like the ones
// tcg/wasm32 emits (prologue, block_ptr loop, goto_tb / exit_tb sequences, helper calls).
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

const here = new URL(".", import.meta.url);
const ctxVm = { Module: {} };
vm.runInNewContext(fs.readFileSync(new URL("../tb-regions.js", here), "utf8"), ctxVm);
const { merge } = ctxVm.Module.webpodTbRegions;

const CTX = 0x100; // struct wasmContext
const COUNT = 0x200; // executions per TB
const DOWN = 0x300; // loop counter decremented by TB 0
const SLOTS = 0x800; // tb->jmp_target_addr[2] per TB
const INFO = 0x400; // instance_info entries { tb, fidx, region }
const EXPORT_OFF = 8; // core 0's export slot in a TB code buffer
const REGION = 7;

const leb = (v) => {
  const o = [];
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v) b |= 0x80;
    o.push(b);
  } while (v);
  return o;
};
const sleb = (v) => {
  const o = [];
  v |= 0;
  for (;;) {
    const b = v & 0x7f;
    v >>= 7;
    if ((v === 0 && !(b & 0x40)) || (v === -1 && (b & 0x40))) return [...o, b];
    o.push(b | 0x80);
  }
};
const i32c = (v) => [0x41, ...sleb(v)];
const section = (id, body) => [id, ...leb(body.length), ...body];
const name = (s) => [...leb(s.length), ...[...s].map((c) => c.charCodeAt(0))];

// goto_tb n of TB tb, as tcg_wasm_out_goto_tb()
const gotoTb = (tb, n) => [
  ...i32c(SLOTS + 8 * tb + 4 * n), 0x28, 0x00, 0x00, 0x21, 0x02,
  0x20, 0x02, 0x41, 0x00, 0x47, 0x04, 0x40,
  0x20, 0x02, 0x20, 0x00, 0x28, 0x00, 0x08, 0x46, 0x04, 0x40, 0x42, 0x00, 0x24, 0x10, 0x0c, 0x03, 0x0b,
  0x20, 0x00, 0x20, 0x02, 0x36, 0x00, 0x08,
  0x20, 0x00, 0x41, 0x01, 0x36, 0x00, 0x10,
  0x41, 0x00, 0x0f, 0x0b,
];
// exit_tb: ctx.tb_ptr = 0, return v
const exitTb = (v) => [0x20, 0x00, 0x41, 0x00, 0x36, 0x00, 0x08, ...i32c(v), 0x0f];
// mem[a] += d
const add = (a, d) => [...i32c(a), ...i32c(a), 0x28, 0x02, 0x00, ...i32c(d), 0x6a, 0x36, 0x02, 0x00];

// A TB module: prologue, loop { if block_ptr == 0 { count; code } }, as tcg/tcg.c lays it out.
// With a helper, block 0 ends with a call to helper 0 (which may unwind) and block 1 holds code.
const tbModule = (id, code, { helper = false, pre = [] } = {}) => {
  const types = [0x60, 0x01, 0x7f, 0x01, 0x7f, 0x60, 0x01, 0x7f, 0x00];
  const imports = [...name("env"), ...name("buffer"), 0x02, 0x03, 0x00, ...leb(4)];
  if (helper) imports.push(...name("helper"), ...name("0"), 0x00, 0x01);
  let body = [
    0x02, 0x02, 0x7f, 0x05, 0x7e,
    0x20, 0x00, 0x28, 0x00, 0x10, 0x41, 0x00, 0x47, 0x04, 0x40,
    0x20, 0x00, 0x41, 0x00, 0x36, 0x00, 0x10, 0x42, 0x00, 0x24, 0x10, 0x0b,
    0x03, 0x40, 0x23, 0x10, 0x50, 0x04, 0x40, ...add(COUNT + 4 * id, 1), ...pre,
  ];
  if (helper) {
    body.push(
      0x42, 0x01, 0x24, 0x10, 0x0b, // block_ptr = 1, end of block 0
      0x23, 0x10, 0x42, 0x01, 0x58, 0x04, 0x40, // if block_ptr <= 1
      0x20, 0x00, 0x41, 0x00, 0x36, 0x00, 0x1c, // unwinding = 0
      0x20, 0x00, 0x10, 0x00, // call helper(ctx)
      0x41, 0x01, 0x20, 0x00, 0x28, 0x00, 0x1c, 0x46, 0x04, 0x40, 0x41, 0x00, 0x0f, 0x0b,
    );
  }
  body.push(...code, 0x0b, 0x0b, 0x00, 0x0b);
  const globals = [17];
  for (let i = 0; i < 17; i++) globals.push(0x7e, 0x01, 0x42, 0x00, 0x0b);
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...section(1, [2, ...types]),
    ...section(2, [helper ? 2 : 1, ...imports]),
    ...section(3, [1, 0]),
    ...section(6, globals),
    ...section(7, [1, ...name("start"), 0x00, helper ? 1 : 0]),
    ...section(10, [1, ...leb(body.length), ...body]),
  ]);
};

// Lay out TB code buffers in shared memory as tcg/wasm32 does and return their addresses.
const setup = (mods, helperIdx = []) => {
  const memory = new WebAssembly.Memory({ initial: 4, maximum: 4, shared: true });
  const dv = new DataView(memory.buffer);
  const u8 = new Uint8Array(memory.buffer);
  const tbs = [];
  let p = 0x1000;
  for (const m of mods) {
    tbs.push(p);
    dv.setInt32(p + 4, 4, true); // export vector: one core
    dv.setInt32(p + 12, 4, true); // counter vector
    dv.setInt32(p + 20, 0, true); // no TCI code
    dv.setInt32(p + 24, m.length, true);
    u8.set(m, p + 28);
    const iv = p + 28 + m.length;
    dv.setInt32(iv, 4 * helperIdx.length, true);
    helperIdx.forEach((t, i) => dv.setInt32(iv + 4 + 4 * i, t, true));
    p = (iv + 4 + 4 * helperIdx.length + 0x100) & ~0xff;
  }
  const chain = (from, n, to) => dv.setUint32(SLOTS + 8 * from + 4 * n, to === null ? 0 : tbs[to], true);
  // registered for the region: export slot -> instance_info { tb, fidx, region }
  const register = (k, region = REGION) => {
    const e = INFO + 12 * k;
    dv.setUint32(e, tbs[k], true);
    dv.setInt32(e + 4, 1, true);
    dv.setInt32(e + 8, region, true);
    dv.setUint32(tbs[k] + EXPORT_OFF, e, true);
  };
  return { memory, dv, tbs, chain, register };
};

const instantiate = (env, r, helpers = {}) => {
  const helper = {};
  for (const t of r.helperTable) helper["h" + t] = helpers[t];
  assert.ok(WebAssembly.validate(r.bytes));
  return new WebAssembly.Instance(new WebAssembly.Module(r.bytes), { env: { buffer: env.memory }, helper })
    .exports.start;
};
const enter = (env, k) => {
  env.dv.setUint32(CTX + 8, env.tbs[k], true);
  env.dv.setInt32(CTX + 16, 1, true);
};
const count = (env, k) => env.dv.getInt32(COUNT + 4 * k, true);

// TB 0: if (--down == 0) exit_tb(0x55) else goto_tb 0 (-> TB 1); TB 1: goto_tb 0 (-> TB 0)
const loopPair = () => [
  tbModule(0, [
    ...add(DOWN, -1), ...i32c(DOWN), 0x28, 0x02, 0x00, 0x45, 0x04, 0x40, ...exitTb(0x55), 0x0b,
    ...gotoTb(0, 0), ...exitTb(0x1000),
  ]),
  tbModule(1, [...gotoTb(1, 0), ...exitTb(0x1001)]),
];

for (const flags of [0, 2, 6]) {
  test(`a loop over two members runs in one call (flags ${flags})`, () => {
    const env = setup(loopPair());
    env.chain(0, 0, 1);
    env.chain(1, 0, 0);
    env.register(0);
    env.register(1);
    const r = merge(env.dv, env.tbs, EXPORT_OFF, REGION, flags);
    assert.equal(r.kept, 2);
    assert.equal(r.gotoSites, flags ? 2 : 0);
    assert.equal(r.directSites, flags ? 2 : 0);
    const start = instantiate(env, r);
    env.dv.setInt32(DOWN, 1000, true);
    enter(env, 0);
    assert.equal(start(CTX), 0x55);
    assert.equal(env.dv.getUint32(CTX + 8, true), 0);
    assert.equal(count(env, 0), 1000);
    assert.equal(count(env, 1), 999);
  });
}

test("the dispatcher leaves the region for a member that is no longer registered", () => {
  const env = setup(loopPair());
  env.chain(0, 0, 1);
  env.chain(1, 0, 0);
  env.register(0);
  env.register(1, REGION + 1); // TB 1 now belongs to another module
  const start = instantiate(env, merge(env.dv, env.tbs, EXPORT_OFF, REGION, 0));
  env.dv.setInt32(DOWN, 1000, true);
  enter(env, 0);
  assert.equal(start(CTX), 0);
  assert.equal(env.dv.getUint32(CTX + 8, true), env.tbs[1]);
  assert.equal(count(env, 0), 1);
  assert.equal(count(env, 1), 0);
});

test("a goto_tb that is no longer chained, or chained elsewhere, leaves the region", () => {
  const env = setup(loopPair());
  env.chain(0, 0, 1);
  env.chain(1, 0, 0);
  env.register(0);
  env.register(1);
  const start = instantiate(env, merge(env.dv, env.tbs, EXPORT_OFF, REGION, 2));
  env.dv.setInt32(DOWN, 1000, true);
  env.chain(1, 0, null); // unchained (tb_reset_jump)
  enter(env, 0);
  assert.equal(start(CTX), 0x1001);
  assert.equal(env.dv.getUint32(CTX + 8, true), 0);
  assert.equal(count(env, 1), 1);
  env.dv.setUint32(SLOTS + 8, 0x9000, true); // TB 1 -> a TB outside the region
  enter(env, 0);
  assert.equal(start(CTX), 0);
  assert.equal(env.dv.getUint32(CTX + 8, true), 0x9000);
  assert.equal(env.dv.getInt32(CTX + 16, true), 1);
});

test("a helper that unwinds returns to the caller, which resumes the member", () => {
  // TB 0 calls the helper, then goto_tb 0 -> TB 1, which exits
  const mods = [
    tbModule(0, [...gotoTb(0, 0), ...exitTb(0x1000)], { helper: true }),
    tbModule(1, [...exitTb(0x77)]),
  ];
  const env = setup(mods, [5]);
  env.chain(0, 0, 1);
  env.register(0);
  env.register(1);
  let calls = 0;
  const helpers = { 5: (ctx) => { if (++calls === 1) env.dv.setInt32(ctx + 28, 1, true); } };
  const start = instantiate(env, merge(env.dv, env.tbs, EXPORT_OFF, REGION, 2), helpers);
  enter(env, 0);
  assert.equal(start(CTX), 0); // unwound in the helper
  assert.equal(env.dv.getUint32(CTX + 8, true), env.tbs[0]);
  assert.equal(env.dv.getInt32(CTX + 16, true), 0);
  assert.equal(start(CTX), 0x77); // resumed: the helper again, not the start of TB 0
  assert.equal(calls, 2);
  assert.equal(count(env, 0), 1);
  assert.equal(count(env, 1), 1);
});

// global n = v; *(i32 *)a = (i32)global n
const setReg = (n, v) => [0x42, ...sleb(v), 0x24, n];
const storeReg = (a, n) => [...i32c(a), 0x23, n, 0xa7, 0x36, 0x02, 0x00];
const OUT = 0x380;

for (const flags of [2, 6]) {
  test(`registers between TBs and across helper calls (flags ${flags})`, () => {
    // TB 0: R3 = 5, R15 = 9, R5 = 42, helper, store R5, goto_tb 0 -> TB 1: store R3 and R15
    const mods = [
      tbModule(0, [...storeReg(OUT + 8, 5), ...gotoTb(0, 0), ...exitTb(0x1000)],
        { helper: true, pre: [...setReg(3, 5), ...setReg(15, 9), ...setReg(5, 42)] }),
      tbModule(1, [...storeReg(OUT, 3), ...storeReg(OUT + 4, 15), ...exitTb(0x77)]),
    ];
    const env = setup(mods, [5]);
    env.chain(0, 0, 1);
    env.register(0);
    env.register(1);
    const start = instantiate(env, merge(env.dv, env.tbs, EXPORT_OFF, REGION, flags), { 5: () => {} });
    enter(env, 0);
    assert.equal(start(CTX), 0x77);
    // R2-R13 are kept across helper calls; R0-R13 are dead between TBs (locals: zeroed), R14/R15
    // stay module globals
    assert.equal(env.dv.getInt32(OUT + 8, true), 42);
    assert.equal(env.dv.getInt32(OUT, true), flags & 4 ? 0 : 5);
    assert.equal(env.dv.getInt32(OUT + 4, true), 9);
  });
}

test("members are dropped at the size limit, the first one is always kept", () => {
  const pad = [];
  for (let i = 0; i < 9000; i++) pad.push(0x41, 0x00, 0x1a); // i32.const 0, drop
  const mods = [0, 1, 2, 3].map((id) => tbModule(id, [...pad, ...exitTb(id)]));
  const env = setup(mods);
  const r = merge(env.dv, env.tbs, EXPORT_OFF, REGION, 2);
  assert.equal(r.kept, 2);
  assert.ok(WebAssembly.validate(r.bytes));
});

test("merges reuse their buffers: each one's bytes are its own until the next merge", () => {
  // a small region, a large one (its buffers grow), then the small one again
  const small = setup(loopPair());
  small.chain(0, 0, 1);
  small.chain(1, 0, 0);
  const first = merge(small.dv, small.tbs, EXPORT_OFF, REGION, 2);
  const bytes = Array.from(first.bytes);
  const pad = [];
  for (let i = 0; i < 9000; i++) pad.push(0x41, 0x00, 0x1a);
  const big = setup([0, 1].map((id) => tbModule(id, [...pad, ...exitTb(id)])));
  const large = merge(big.dv, big.tbs, EXPORT_OFF, REGION, 2);
  assert.ok(large.bytes.length > 50000);
  assert.ok(WebAssembly.validate(large.bytes));
  const again = merge(small.dv, small.tbs, EXPORT_OFF, REGION, 2);
  assert.deepEqual(Array.from(again.bytes), bytes);
  assert.ok(WebAssembly.validate(again.bytes));
  small.register(0);
  small.register(1);
  const start = instantiate(small, again);
  small.dv.setInt32(DOWN, 10, true);
  enter(small, 0);
  assert.equal(start(CTX), 0x55);
});
