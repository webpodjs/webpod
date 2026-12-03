//: V8 turns a division by a constant into a multiply-high (x86's one-operand MUL / IMUL r32: EDX:EAX = EAX * r/m32);
// the guest's engine computed EDX wrong in its wasm JIT. Hot, in JS and in wasm, checked against BigInt.
'use strict';
const N = Number(process.argv[2] || 300000);
const xs = new Int32Array(4096);
let s = 0x2545f491;
for (let i = 0; i < xs.length; i++) { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; xs[i] = s | 0; }
function sdiv(x) { return (x / 7) | 0; }
function udiv(x) { return ((x >>> 0) / 10) >>> 0; }
function srem(x) { return (x % 1000) | 0; }
// wasm: (i32.div_s x 7) ^ (i32.div_u x 10) + (i32.rem_s x 1000)
const wasm = new Uint8Array([0,97,115,109,1,0,0,0,1,6,1,96,1,127,1,127,3,2,1,0,7,5,1,1,102,0,0,10,22,1,20,0,32,0,65,7,109,32,0,65,10,110,115,32,0,65,232,7,111,106,11]);
const wf = new WebAssembly.Instance(new WebAssembly.Module(wasm)).exports.f;
let a = 0, b = 0, c = 0, w = 0;
for (let k = 0; k < N; k++) {
  const x = xs[k & 4095];
  a = (a + sdiv(x)) | 0; b = (b + udiv(x)) | 0; c = (c + srem(x)) | 0; w = (w + wf(x)) | 0;
}
// the same with BigInt, once per value (cold: no multiply-high)
const B = (v) => BigInt.asIntN(32, v);
let ea = 0n, eb = 0n, ec = 0n, ew = 0n;
const counts = new Map();
for (let k = 0; k < N; k++) counts.set(k & 4095, (counts.get(k & 4095) || 0n) + 1n);
for (const [i, n] of counts) {
  const x = BigInt(xs[i]), ux = BigInt(xs[i] >>> 0);
  const q7 = x / 7n, q10 = ux / 10n, r = x % 1000n;
  ea += q7 * n; eb += q10 * n; ec += r * n; ew += B((q7 ^ q10) + r) * n;
}
const got = [a, b, c, w].map((v) => v | 0), want = [ea, eb, ec, ew].map((v) => Number(B(v)));
console.log(got.join(' ') === want.join(' ') ? 'divisions by constants ok' : 'divisions by constants WRONG: ' + got.join(' ') + ' != ' + want.join(' '));
