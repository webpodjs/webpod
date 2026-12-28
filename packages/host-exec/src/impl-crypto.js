// internalBinding('crypto'), the parts plain JS can do synchronously: hashes and HMAC (MD5, SHA-1,
// SHA-2; WebCrypto's digest is async only), random bytes, secret KeyObjects, timingSafeEqual.
// Ciphers, asymmetric keys and TLS contexts are not here yet: calling them reports HostUnsupported.
import { impls } from "./impls.js";
const nativeCrypto = globalThis.crypto;
const rotl = (x, n) => (x << n) | (x >>> (32 - n));

// Merkle-Damgard core: 64- or 128-byte blocks, length in bits at the end.
class MD {
  constructor(block, outLen, bigEndian) { this.block = block; this.outLen = outLen; this.be = bigEndian; this.buf = new Uint8Array(block); this.pos = 0; this.len = 0; this.dv = new DataView(this.buf.buffer); }
  update(data) {
    let i = 0;
    this.len += data.length;
    if (this.pos) { const k = Math.min(this.block - this.pos, data.length); this.buf.set(data.subarray(0, k), this.pos); this.pos += k; i = k; if (this.pos === this.block) { this.compress(this.dv, 0); this.pos = 0; } }
    if (i < data.length && data.length - i >= this.block) {
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      for (; i + this.block <= data.length; i += this.block) this.compress(dv, i);
    }
    if (i < data.length) { this.buf.set(data.subarray(i), 0); this.pos = data.length - i; }
    return this;
  }
  digest() {
    const lenPos = this.block - (this.block === 128 ? 16 : 8);
    this.buf[this.pos++] = 0x80;
    if (this.pos > lenPos) { this.buf.fill(0, this.pos); this.compress(this.dv, 0); this.pos = 0; }
    this.buf.fill(0, this.pos);
    const bits = this.len * 8, hi = Math.floor(bits / 2 ** 32), lo = bits >>> 0;
    if (this.be) { this.dv.setUint32(this.block - 8, hi); this.dv.setUint32(this.block - 4, lo); }
    else { this.dv.setUint32(this.block - 8, lo, true); this.dv.setUint32(this.block - 4, hi, true); }
    this.compress(this.dv, 0);
    const out = new Uint8Array(this.outLen), o = new DataView(out.buffer), words = this.words();
    for (let i = 0; i < this.outLen / 4; i++) this.be ? o.setUint32(i * 4, words[i]) : o.setUint32(i * 4, words[i], true);
    return out;
  }
  copyTo(c) { c.buf.set(this.buf); c.pos = this.pos; c.len = this.len; c.h.set(this.h); return c; }
}

const MD5_K = Uint32Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32));
const MD5_S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
class MD5 extends MD {
  constructor() { super(64, 16, false); this.h = Uint32Array.of(0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476); this.x = new Uint32Array(16); }
  words() { return this.h; }
  compress(dv, off) {
    const x = this.x; for (let i = 0; i < 16; i++) x[i] = dv.getUint32(off + i * 4, true);
    const h0 = this.h; let a = h0[0], b = h0[1], c = h0[2], d = h0[3];
    for (let i = 0; i < 64; i++) {
      let f, g; const r = i >> 4;
      if (r === 0) { f = (b & c) | (~b & d); g = i; } else if (r === 1) { f = (d & b) | (~d & c); g = (5 * i + 1) & 15; } else if (r === 2) { f = b ^ c ^ d; g = (3 * i + 5) & 15; } else { f = c ^ (b | ~d); g = (7 * i) & 15; }
      const t = d; d = c; c = b; b = (b + rotl((a + f + MD5_K[i] + x[g]) | 0, MD5_S[(r << 2) | (i & 3)])) | 0; a = t;
    }
    const h = this.h; h[0] += a; h[1] += b; h[2] += c; h[3] += d;
  }
  clone() { return this.copyTo(new MD5()); }
}
class SHA1 extends MD {
  constructor() { super(64, 20, true); this.h = Uint32Array.of(0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0); this.w = new Int32Array(80); }
  words() { return this.h; }
  compress(dv, off) {
    const w = this.w; for (let i = 0; i < 16; i++) w[i] = dv.getInt32(off + i * 4);
    for (let i = 16; i < 80; i++) w[i] = rotl(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    const h0 = this.h; let a = h0[0], b = h0[1], c = h0[2], d = h0[3], e = h0[4];
    for (let i = 0; i < 80; i++) {
      const f = i < 20 ? (b & c) | (~b & d) : i < 40 ? b ^ c ^ d : i < 60 ? (b & c) | (b & d) | (c & d) : b ^ c ^ d;
      const k = i < 20 ? 0x5a827999 : i < 40 ? 0x6ed9eba1 : i < 60 ? 0x8f1bbcdc : 0xca62c1d6;
      const t = (rotl(a, 5) + f + e + k + w[i]) | 0; e = d; d = c; c = rotl(b, 30); b = a; a = t;
    }
    const h = this.h; h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e;
  }
  clone() { return this.copyTo(new SHA1()); }
}
const K256 = Uint32Array.of(0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2);
class SHA256 extends MD {
  constructor(is224) { super(64, is224 ? 28 : 32, true); this.is224 = is224; this.h = is224 ? Uint32Array.of(0xc1059ed8, 0x367cd507, 0x3070dd17, 0xf70e5939, 0xffc00b31, 0x68581511, 0x64f98fa7, 0xbefa4fa4) : Uint32Array.of(0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19); this.w = new Int32Array(64); }
  words() { return this.h; }
  compress(dv, off) {
    const w = this.w; for (let i = 0; i < 16; i++) w[i] = dv.getInt32(off + i * 4);
    for (let i = 16; i < 64; i++) { const a = w[i - 15], b = w[i - 2]; w[i] = (((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3)) + w[i - 7] + (((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10)) + w[i - 16] | 0; }
    const h0 = this.h; let a = h0[0], b = h0[1], c = h0[2], d = h0[3], e = h0[4], f = h0[5], g = h0[6], h = h0[7];
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))) + ((e & f) ^ (~e & g)) + K256[i] + w[i]) | 0;
      const t2 = ((((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    const H = this.h; H[0] += a; H[1] += b; H[2] += c; H[3] += d; H[4] += e; H[5] += f; H[6] += g; H[7] += h;
  }
  clone() { return this.copyTo(new SHA256(this.is224)); }
}
// SHA-512 on hi/lo 32-bit halves.
const K512 = Uint32Array.from("428a2f98d728ae22 7137449123ef65cd b5c0fbcfec4d3b2f e9b5dba58189dbbc 3956c25bf348b538 59f111f1b605d019 923f82a4af194f9b ab1c5ed5da6d8118 d807aa98a3030242 12835b0145706fbe 243185be4ee4b28c 550c7dc3d5ffb4e2 72be5d74f27b896f 80deb1fe3b1696b1 9bdc06a725c71235 c19bf174cf692694 e49b69c19ef14ad2 efbe4786384f25e3 0fc19dc68b8cd5b5 240ca1cc77ac9c65 2de92c6f592b0275 4a7484aa6ea6e483 5cb0a9dcbd41fbd4 76f988da831153b5 983e5152ee66dfab a831c66d2db43210 b00327c898fb213f bf597fc7beef0ee4 c6e00bf33da88fc2 d5a79147930aa725 06ca6351e003826f 142929670a0e6e70 27b70a8546d22ffc 2e1b21385c26c926 4d2c6dfc5ac42aed 53380d139d95b3df 650a73548baf63de 766a0abb3c77b2a8 81c2c92e47edaee6 92722c851482353b a2bfe8a14cf10364 a81a664bbc423001 c24b8b70d0f89791 c76c51a30654be30 d192e819d6ef5218 d69906245565a910 f40e35855771202a 106aa07032bbd1b8 19a4c116b8d2d0c8 1e376c085141ab53 2748774cdf8eeb99 34b0bcb5e19b48a8 391c0cb3c5c95a63 4ed8aa4ae3418acb 5b9cca4f7763e373 682e6ff3d6b2b8a3 748f82ee5defb2fc 78a5636f43172f60 84c87814a1f0ab72 8cc702081a6439ec 90befffa23631e28 a4506cebde82bde9 bef9a3f7b2c67915 c67178f2e372532b ca273eceea26619c d186b8c721c0c207 eada7dd6cde0eb1e f57d4f7fee6ed178 06f067aa72176fba 0a637dc5a2c898a6 113f9804bef90dae 1b710b35131c471b 28db77f523047d84 32caab7b40c72493 3c9ebe0a15c9bebc 431d67c49c100d4c 4cc5d4becb3e42b6 597f299cfc657e2a 5fcb6fab3ad6faec 6c44198c4a475817".split(" ").flatMap((h) => [parseInt(h.slice(0, 8), 16), parseInt(h.slice(8), 16)]));
const K512H = Int32Array.from({ length: 80 }, (_, i) => K512[i * 2]), K512L = Int32Array.from({ length: 80 }, (_, i) => K512[i * 2 + 1]);
const IV512 = { "512/224": "8c3d37c819544da2 73e1996689dcd4d6 1dfab7ae32ff9c82 679dd514582f9fcf 0f6d2b697bd44da8 77e36f7304c48942 3f9d85a86a1d36c8 1112e6ad91d692a1", "512/256": "22312194fc2bf72c 9f555fa3c84c64c2 2393b86b6f53b151 963877195940eabd 96283ee2a88effe3 be5e1e2553863992 2b0199fc2c85b8aa 0eb72ddc81c52ca2", 512: "6a09e667f3bcc908 bb67ae8584caa73b 3c6ef372fe94f82b a54ff53a5f1d36f1 510e527fade682d1 9b05688c2b3e6c1f 1f83d9abfb41bd6b 5be0cd19137e2179", 384: "cbbb9d5dc1059ed8 629a292a367cd507 9159015a3070dd17 152fecd8f70e5939 67332667ffc00b31 8eb44a8768581511 db0c2e0d64f98fa7 47b5481dbefa4fa4" };
class SHA512 extends MD {
  constructor(bits = 512) { super(128, bits === "512/224" ? 28 : bits === "512/256" ? 32 : bits / 8, true); this.bits = bits; this.h = Uint32Array.from(IV512[bits].split(" ").flatMap((h) => [parseInt(h.slice(0, 8), 16), parseInt(h.slice(8), 16)])); this.wh = new Int32Array(80); this.wl = new Int32Array(80); }
  words() { return this.h; }
  // 64-bit adds as in noble-hashes: low halves summed as unsigned, carry folded into the high half.
  compress(dv, off) {
    const WH = this.wh, WL = this.wl, H = this.h;
    for (let i = 0; i < 16; i++) { WH[i] = dv.getUint32(off + i * 8); WL[i] = dv.getUint32(off + i * 8 + 4); }
    for (let i = 16; i < 80; i++) {
      const xh = WH[i - 15] | 0, xl = WL[i - 15] | 0;
      const s0h = ((xh >>> 1) | (xl << 31)) ^ ((xh >>> 8) | (xl << 24)) ^ (xh >>> 7);
      const s0l = ((xl >>> 1) | (xh << 31)) ^ ((xl >>> 8) | (xh << 24)) ^ ((xl >>> 7) | (xh << 25));
      const yh = WH[i - 2] | 0, yl = WL[i - 2] | 0;
      const s1h = ((yh >>> 19) | (yl << 13)) ^ ((yl >>> 29) | (yh << 3)) ^ (yh >>> 6);
      const s1l = ((yl >>> 19) | (yh << 13)) ^ ((yh >>> 29) | (yl << 3)) ^ ((yl >>> 6) | (yh << 26));
      const lo = (s0l >>> 0) + (s1l >>> 0) + (WL[i - 7] >>> 0) + (WL[i - 16] >>> 0);
      WH[i] = (s0h + s1h + WH[i - 7] + WH[i - 16] + ((lo / 4294967296) | 0)) | 0;
      WL[i] = lo | 0;
    }
    let ah = H[0] | 0, al = H[1] | 0, bh = H[2] | 0, bl = H[3] | 0, ch = H[4] | 0, cl = H[5] | 0, dh = H[6] | 0, dl = H[7] | 0;
    let eh = H[8] | 0, el = H[9] | 0, fh = H[10] | 0, fl = H[11] | 0, gh = H[12] | 0, gl = H[13] | 0, hh = H[14] | 0, hl = H[15] | 0;
    for (let i = 0; i < 80; i++) {
      const S1h = ((eh >>> 14) | (el << 18)) ^ ((eh >>> 18) | (el << 14)) ^ ((el >>> 9) | (eh << 23));
      const S1l = ((el >>> 14) | (eh << 18)) ^ ((el >>> 18) | (eh << 14)) ^ ((eh >>> 9) | (el << 23));
      const chh = (eh & fh) ^ (~eh & gh), chl = (el & fl) ^ (~el & gl);
      const t1ll = (hl >>> 0) + (S1l >>> 0) + (chl >>> 0) + (K512L[i] >>> 0) + (WL[i] >>> 0);
      const t1h = (hh + S1h + chh + K512H[i] + WH[i] + ((t1ll / 4294967296) | 0)) | 0, t1l = t1ll | 0;
      const S0h = ((ah >>> 28) | (al << 4)) ^ ((al >>> 2) | (ah << 30)) ^ ((al >>> 7) | (ah << 25));
      const S0l = ((al >>> 28) | (ah << 4)) ^ ((ah >>> 2) | (al << 30)) ^ ((ah >>> 7) | (al << 25));
      const mh = (ah & bh) ^ (ah & ch) ^ (bh & ch), ml = (al & bl) ^ (al & cl) ^ (bl & cl);
      hh = gh; hl = gl; gh = fh; gl = fl; fh = eh; fl = el;
      const el2 = (dl >>> 0) + (t1l >>> 0);
      eh = (dh + t1h + ((el2 / 4294967296) | 0)) | 0; el = el2 | 0;
      dh = ch; dl = cl; ch = bh; cl = bl; bh = ah; bl = al;
      const al2 = (t1l >>> 0) + (S0l >>> 0) + (ml >>> 0);
      ah = (t1h + S0h + mh + ((al2 / 4294967296) | 0)) | 0; al = al2 | 0;
    }
    const add = (i, h, l) => { const s = (H[i + 1] >>> 0) + (l >>> 0); H[i] = (H[i] + h + ((s / 4294967296) | 0)) | 0; H[i + 1] = s | 0; };
    add(0, ah, al); add(2, bh, bl); add(4, ch, cl); add(6, dh, dl); add(8, eh, el); add(10, fh, fl); add(12, gh, gl); add(14, hh, hl);
  }
  clone() { return this.copyTo(new SHA512(this.bits)); }
  // Whole blocks of a big update in the wasm compression function (sha512Wasm, embedded by build.mjs) when present.
  update(data) {
    const x = data.length >= 1024 && sha512Exports?.();
    if (!x) return super.update(data);
    let i = 0;
    if (this.pos) { const k = this.block - this.pos; super.update(data.subarray(0, k)); i = k; }
    const n = Math.floor((data.length - i) / 128);
    if (n) {
      if (x.cap < n * 128) { if (x.buf) x.free(x.buf); x.cap = Math.max(n * 128, 65536); x.buf = x.malloc(x.cap); x.st ??= x.malloc(64); }
      const m = new Uint8Array(x.memory.buffer), dv = new DataView(x.memory.buffer), H = this.h;
      for (let j = 0; j < 8; j++) { dv.setUint32(x.st + j * 8, H[j * 2 + 1], true); dv.setUint32(x.st + j * 8 + 4, H[j * 2], true); }
      m.set(data.subarray(i, i + n * 128), x.buf);
      x.sha512_blocks(x.st, x.buf, n);
      for (let j = 0; j < 8; j++) { H[j * 2 + 1] = dv.getUint32(x.st + j * 8, true); H[j * 2] = dv.getUint32(x.st + j * 8 + 4, true); }
      this.len += n * 128;
      i += n * 128;
    }
    if (i < data.length) super.update(data.subarray(i));
    return this;
  }
}
let sha512X, sha512Off = false;
const sha512Exports = () => {
  if (sha512X !== undefined) return sha512X;
  if (typeof sha512Wasm !== "string" || sha512Off) return (sha512X = null);
  const e = new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from(atob(sha512Wasm), (ch) => ch.charCodeAt(0))), {}).exports;
  return (sha512X = { sha512_blocks: e.sha512_blocks, malloc: e.malloc, free: e.free, memory: e.memory, cap: 0, buf: 0, st: 0 });
};

// Keccak-f[1600] on 32-bit halves (lane i: lo s[2i], hi s[2i + 1]); SHA-3 (FIPS 202, domain 0x06) and SHAKE (0x1f).
const KECCAK_RC = Uint32Array.from("1 0 8082 0 808a 80000000 80008000 80000000 808b 0 80000001 0 80008081 80000000 8009 80000000 8a 0 88 0 80008009 0 8000000a 0 8000808b 0 8b 80000000 8089 80000000 8003 80000000 8002 80000000 80 80000000 800a 0 8000000a 80000000 80008081 80000000 8080 80000000 80000001 0 80008008 80000000".split(" "), (h) => parseInt(h, 16));
// rho offsets by lane x + 5y, and pi: lane x + 5y goes to y + 5((2x + 3y) % 5)
const KECCAK_ROT = [0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14];
const KECCAK_PI = Array.from({ length: 25 }, (_, i) => { const x = i % 5, y = (i / 5) | 0; return y + 5 * ((2 * x + 3 * y) % 5); });
function keccakF(s) {
  const c = new Int32Array(10), b = new Int32Array(50);
  for (let round = 0; round < 24; round++) {
    for (let x = 0; x < 5; x++) { c[2 * x] = s[2 * x] ^ s[2 * x + 10] ^ s[2 * x + 20] ^ s[2 * x + 30] ^ s[2 * x + 40]; c[2 * x + 1] = s[2 * x + 1] ^ s[2 * x + 11] ^ s[2 * x + 21] ^ s[2 * x + 31] ^ s[2 * x + 41]; }
    for (let x = 0; x < 5; x++) {
      const p = (x + 4) % 5, n = (x + 1) % 5;
      const dl = c[2 * p] ^ ((c[2 * n] << 1) | (c[2 * n + 1] >>> 31)), dh = c[2 * p + 1] ^ ((c[2 * n + 1] << 1) | (c[2 * n] >>> 31));
      for (let y = 0; y < 25; y += 5) { s[2 * (x + y)] ^= dl; s[2 * (x + y) + 1] ^= dh; }
    }
    for (let i = 0; i < 25; i++) {
      let lo = s[2 * i], hi = s[2 * i + 1], r = KECCAK_ROT[i];
      if (r >= 32) { const t = lo; lo = hi; hi = t; r -= 32; }
      const j = KECCAK_PI[i];
      if (r) { b[2 * j] = (lo << r) | (hi >>> (32 - r)); b[2 * j + 1] = (hi << r) | (lo >>> (32 - r)); } else { b[2 * j] = lo; b[2 * j + 1] = hi; }
    }
    for (let y = 0; y < 25; y += 5) for (let x = 0; x < 5; x++) {
      const i = x + y, i1 = ((x + 1) % 5) + y, i2 = ((x + 2) % 5) + y;
      s[2 * i] = b[2 * i] ^ (~b[2 * i1] & b[2 * i2]); s[2 * i + 1] = b[2 * i + 1] ^ (~b[2 * i1 + 1] & b[2 * i2 + 1]);
    }
    s[0] ^= KECCAK_RC[2 * round]; s[1] ^= KECCAK_RC[2 * round + 1];
  }
}
class Keccak {
  constructor(rate, outLen, pad) { this.block = rate; this.outLen = outLen; this.pad = pad; this.s = new Int32Array(50); this.buf = new Uint8Array(rate); this.pos = 0; }
  absorb() { const dv = new DataView(this.buf.buffer); for (let i = 0; i < this.block / 4; i++) this.s[i] ^= dv.getInt32(i * 4, true); keccakF(this.s); this.pos = 0; }
  update(data) { for (let i = 0; i < data.length; ) { const k = Math.min(this.block - this.pos, data.length - i); this.buf.set(data.subarray(i, i + k), this.pos); this.pos += k; i += k; if (this.pos === this.block) this.absorb(); } return this; }
  digest() {
    this.buf.fill(0, this.pos); this.buf[this.pos] ^= this.pad; this.buf[this.block - 1] ^= 0x80; this.absorb();
    const out = new Uint8Array(this.outLen), lanes = new Uint8Array(this.s.buffer);
    for (let at = 0; ; ) { const k = Math.min(this.block, out.length - at); out.set(lanes.subarray(0, k), at); at += k; if (at >= out.length) break; keccakF(this.s); }
    return out;
  }
  clone() { const c = new Keccak(this.block, this.outLen, this.pad); c.s.set(this.s); c.buf.set(this.buf); c.pos = this.pos; return c; }
}
const sha3 = (bits) => () => new Keccak(200 - bits / 4, bits / 8, 0x06);
const shake = (bits) => (xofLen) => new Keccak(200 - bits / 4, xofLen ?? bits / 8, 0x1f);
const ALGOS = { md5: () => new MD5(), sha1: () => new SHA1(), sha224: () => new SHA256(true), sha256: () => new SHA256(false), sha384: () => new SHA512(384), sha512: () => new SHA512(512), "sha512-224": () => new SHA512("512/224"), "sha512-256": () => new SHA512("512/256"), "sha3-224": sha3(224), "sha3-256": sha3(256), "sha3-384": sha3(384), "sha3-512": sha3(512), shake128: shake(128), shake256: shake(256) };
const ALIASES = { "sha512/224": "sha512-224", "sha512/256": "sha512-256", "rsa-sha512/224": "sha512-224", "rsa-sha512/256": "sha512-256", "rsa-sha3-224": "sha3-224", "rsa-sha3-256": "sha3-256", "rsa-sha3-384": "sha3-384", "rsa-sha3-512": "sha3-512", "sha3_256": "sha3-256", "rsa-md5": "md5", "rsa-sha1": "sha1", "sha-1": "sha1", "rsa-sha256": "sha256", "sha-256": "sha256", "rsa-sha224": "sha224", "sha-224": "sha224", "rsa-sha384": "sha384", "sha-384": "sha384", "rsa-sha512": "sha512", "sha-512": "sha512", ssl3_md5: "md5", ssl3_sha1: "sha1" };
const algo = (name) => { const n = String(name).toLowerCase(); return ALGOS[ALIASES[n] ?? n]; };
// Digests OpenSSL 3 has that are not here: HostUnsupported (the process falls back), not "Digest method not supported".
const NATIVE_ONLY = new Set(["ripemd", "ripemd160", "rmd160", "rsa-ripemd160", "ripemd160withrsa", "blake2b512", "blake2s256", "sm3", "rsa-sm3", "sm3withrsaencryption", "md5-sha1"]);
// OpenSSL 3's legacy provider, which node does not load: error:0308010C (ERR_OSSL_EVP_UNSUPPORTED).
const LEGACY = new Set(["md4", "rsa-md4", "md4withrsaencryption", "whirlpool", "mdc2", "rsa-mdc2"]);


// AES (FIPS 197) with T-tables; decryption is the equivalent inverse cipher (InvMixColumns on the round keys).
const AES_TABLES = (() => {
  const sbox = new Uint8Array(256), inv = new Uint8Array(256), d = new Uint8Array(256), t = new Uint8Array(256);
  for (let i = 0, x = 1; i < 256; i++) { d[i] = x; t[x] = i; x ^= (x << 1) ^ (x & 0x80 ? 0x11b : 0); x &= 0xff; }
  for (let i = 0; i < 256; i++) {
    let x = i ? d[255 - t[i]] : 0;
    x ^= (x << 1) ^ (x << 2) ^ (x << 3) ^ (x << 4); x = (x ^ (x >> 8) ^ 0x63) & 0xff;
    sbox[i] = x; inv[x] = i;
  }
  const mul = (a, b) => (a && b ? d[(t[a] + t[b]) % 255] : 0);
  const Te = [0, 1, 2, 3].map(() => new Uint32Array(256)), Td = [0, 1, 2, 3].map(() => new Uint32Array(256));
  for (let i = 0; i < 256; i++) {
    const s = sbox[i], e = (mul(s, 2) << 24) | (s << 16) | (s << 8) | mul(s, 3);
    const v = inv[i], f = (mul(v, 14) << 24) | (mul(v, 9) << 16) | (mul(v, 13) << 8) | mul(v, 11);
    for (let k = 0; k < 4; k++) { Te[k][i] = (e >>> (8 * k)) | (e << (32 - 8 * k)); Td[k][i] = (f >>> (8 * k)) | (f << (32 - 8 * k)); }
  }
  return { sbox, inv, Te, Td };
})();
class AES {
  constructor(key) {
    const { sbox, Td } = AES_TABLES, nk = key.length / 4, nr = nk + 6, n = 4 * (nr + 1);
    const w = new Uint32Array(n), dv = new DataView(key.buffer, key.byteOffset, key.byteLength);
    for (let i = 0; i < nk; i++) w[i] = dv.getUint32(i * 4);
    for (let i = nk, rcon = 1; i < n; i++) {
      let x = w[i - 1];
      if (i % nk === 0) { x = (sbox[(x >>> 16) & 255] << 24) | (sbox[(x >>> 8) & 255] << 16) | (sbox[x & 255] << 8) | sbox[x >>> 24]; x ^= rcon << 24; rcon = (rcon << 1) ^ (rcon & 0x80 ? 0x11b : 0); }
      else if (nk > 6 && i % nk === 4) x = (sbox[x >>> 24] << 24) | (sbox[(x >>> 16) & 255] << 16) | (sbox[(x >>> 8) & 255] << 8) | sbox[x & 255];
      w[i] = w[i - nk] ^ x;
    }
    const dk = new Uint32Array(n);
    for (let r = 0; r <= nr; r++) for (let c = 0; c < 4; c++) {
      const x = w[4 * (nr - r) + c];
      dk[4 * r + c] = r === 0 || r === nr ? x : Td[0][sbox[x >>> 24]] ^ Td[1][sbox[(x >>> 16) & 255]] ^ Td[2][sbox[(x >>> 8) & 255]] ^ Td[3][sbox[x & 255]];
    }
    this.nr = nr; this.ek = w; this.dk = dk; this.s = new Uint32Array(4);
  }
  // One block of src at si into dst at di (Uint8Arrays).
  crypt(src, si, dst, di, decrypt) {
    const { Te, Td, sbox, inv } = AES_TABLES, T = decrypt ? Td : Te, S = decrypt ? inv : sbox, k = decrypt ? this.dk : this.ek, nr = this.nr;
    let a = ((src[si] << 24) | (src[si + 1] << 16) | (src[si + 2] << 8) | src[si + 3]) ^ k[0];
    let b = ((src[si + 4] << 24) | (src[si + 5] << 16) | (src[si + 6] << 8) | src[si + 7]) ^ k[1];
    let c = ((src[si + 8] << 24) | (src[si + 9] << 16) | (src[si + 10] << 8) | src[si + 11]) ^ k[2];
    let d = ((src[si + 12] << 24) | (src[si + 13] << 16) | (src[si + 14] << 8) | src[si + 15]) ^ k[3];
    // Encryption takes columns b, c, d after a; decryption d, c, b (InvShiftRows).
    for (let r = 1, o = 4; r < nr; r++, o += 4) {
      let a2, b2, c2, d2;
      if (!decrypt) {
        a2 = T[0][a >>> 24] ^ T[1][(b >>> 16) & 255] ^ T[2][(c >>> 8) & 255] ^ T[3][d & 255] ^ k[o];
        b2 = T[0][b >>> 24] ^ T[1][(c >>> 16) & 255] ^ T[2][(d >>> 8) & 255] ^ T[3][a & 255] ^ k[o + 1];
        c2 = T[0][c >>> 24] ^ T[1][(d >>> 16) & 255] ^ T[2][(a >>> 8) & 255] ^ T[3][b & 255] ^ k[o + 2];
        d2 = T[0][d >>> 24] ^ T[1][(a >>> 16) & 255] ^ T[2][(b >>> 8) & 255] ^ T[3][c & 255] ^ k[o + 3];
      } else {
        a2 = T[0][a >>> 24] ^ T[1][(d >>> 16) & 255] ^ T[2][(c >>> 8) & 255] ^ T[3][b & 255] ^ k[o];
        b2 = T[0][b >>> 24] ^ T[1][(a >>> 16) & 255] ^ T[2][(d >>> 8) & 255] ^ T[3][c & 255] ^ k[o + 1];
        c2 = T[0][c >>> 24] ^ T[1][(b >>> 16) & 255] ^ T[2][(a >>> 8) & 255] ^ T[3][d & 255] ^ k[o + 2];
        d2 = T[0][d >>> 24] ^ T[1][(c >>> 16) & 255] ^ T[2][(b >>> 8) & 255] ^ T[3][a & 255] ^ k[o + 3];
      }
      a = a2; b = b2; c = c2; d = d2;
    }
    const o = 4 * nr, cols = decrypt ? [[a, d, c, b], [b, a, d, c], [c, b, a, d], [d, c, b, a]] : [[a, b, c, d], [b, c, d, a], [c, d, a, b], [d, a, b, c]];
    for (let i = 0; i < 4; i++) {
      const [w0, w1, w2, w3] = cols[i], x = ((S[w0 >>> 24] << 24) | (S[(w1 >>> 16) & 255] << 16) | (S[(w2 >>> 8) & 255] << 8) | S[w3 & 255]) ^ k[o + i];
      dst[di + 4 * i] = x >>> 24; dst[di + 4 * i + 1] = x >>> 16; dst[di + 4 * i + 2] = x >>> 8; dst[di + 4 * i + 3] = x;
    }
  }
}
// GHASH (NIST SP 800-38D): Y = (Y ^ X) * H in GF(2^128), bit by bit.
class GHash {
  constructor(h) { const dv = new DataView(h.buffer, h.byteOffset, 16); this.h = [0, 4, 8, 12].map((i) => dv.getUint32(i)); this.y = [0, 0, 0, 0]; this.buf = new Uint8Array(16); this.pos = 0; }
  block(b, o) {
    const y = this.y;
    for (let i = 0; i < 4; i++) y[i] = (y[i] ^ ((b[o + 4 * i] << 24) | (b[o + 4 * i + 1] << 16) | (b[o + 4 * i + 2] << 8) | b[o + 4 * i + 3])) >>> 0;
    const h0 = this.h; let z0 = 0, z1 = 0, z2 = 0, z3 = 0, v0 = h0[0], v1 = h0[1], v2 = h0[2], v3 = h0[3];
    for (let i = 0; i < 128; i++) {
      if ((y[i >>> 5] >>> (31 - (i & 31))) & 1) { z0 ^= v0; z1 ^= v1; z2 ^= v2; z3 ^= v3; }
      const lsb = v3 & 1;
      v3 = (v3 >>> 1) | (v2 << 31); v2 = (v2 >>> 1) | (v1 << 31); v1 = (v1 >>> 1) | (v0 << 31); v0 >>>= 1;
      if (lsb) v0 ^= 0xe1000000;
    }
    y[0] = z0 >>> 0; y[1] = z1 >>> 0; y[2] = z2 >>> 0; y[3] = z3 >>> 0;
  }
  update(data) { for (let i = 0; i < data.length; ) { const k = Math.min(16 - this.pos, data.length - i); this.buf.set(data.subarray(i, i + k), this.pos); this.pos += k; i += k; if (this.pos === 16) { this.block(this.buf, 0); this.pos = 0; } } }
  pad() { if (this.pos) { this.buf.fill(0, this.pos); this.block(this.buf, 0); this.pos = 0; } }
  bytes() { const out = new Uint8Array(16), dv = new DataView(out.buffer); this.y.forEach((x, i) => dv.setUint32(4 * i, x)); return out; }
}
const lenBlock = (a, c) => { const b = new Uint8Array(16), dv = new DataView(b.buffer); dv.setUint32(0, Math.floor(a * 8 / 2 ** 32)); dv.setUint32(4, (a * 8) >>> 0); dv.setUint32(8, Math.floor(c * 8 / 2 ** 32)); dv.setUint32(12, (c * 8) >>> 0); return b; };
const incr32 = (ctr) => { for (let i = 15; i >= 12; i--) if (++ctr[i] & 0xff) break; else ctr[i] = 0; };
const incr128 = (ctr) => { for (let i = 15; i >= 0; i--) if (++ctr[i] & 0xff) break; else ctr[i] = 0; };
// The ciphers here: name -> [mode, key length, nid] (OpenSSL's names and nids).
const CIPHERS = {};
for (const [bits, nids] of [[128, { ecb: 418, cbc: 419, ctr: 904, gcm: 895 }], [192, { ecb: 422, cbc: 423, ctr: 905, gcm: 898 }], [256, { ecb: 426, cbc: 427, ctr: 906, gcm: 901 }]]) {
  for (const mode of ["ecb", "cbc", "ctr", "gcm"]) CIPHERS["aes-" + bits + "-" + mode] = { mode, keyLength: bits / 8, nid: nids[mode], name: mode === "gcm" ? "id-aes" + bits + "-GCM" : "aes-" + bits + "-" + mode };
  CIPHERS["aes" + bits] = CIPHERS["aes-" + bits + "-cbc"];
  CIPHERS["id-aes" + bits + "-gcm"] = CIPHERS["aes-" + bits + "-gcm"];
}
// OpenSSL 3's other ciphers: HostUnsupported, not "Unknown cipher".
const NATIVE_CIPHER = /^(?:aes-?(?:128|192|256)-(?:cfb\d*|ofb|ccm|ocb|xts|cbc-hmac-sha(?:1|256)|wrap(?:-pad)?)|aes(?:128|192|256)-wrap(?:-pad)?|id-aes(?:128|192|256)-(?:ccm|wrap(?:-pad)?)|chacha20(?:-poly1305)?|des.*|bf.*|blowfish|camellia.*|aria.*|sm4.*|cast.*|rc2.*|rc4.*|seed.*|idea.*)$/;

// ---- asymmetric keys: DER / PEM / JWK in JS, the cryptography in the browser's WebCrypto ----
// A minimal DER: read(bytes) -> { tag, body (Uint8Array), kids (constructed) }, and builders.
const DER = {
  read(b, at = 0) {
    const tag = b[at];
    let len = b[at + 1], o = at + 2;
    if (len & 0x80) { const n = len & 0x7f; len = 0; for (let i = 0; i < n; i++) len = len * 256 + b[o + i]; o += n; }
    if (o + len > b.length) throw new Error("bad DER");
    const body = b.subarray(o, o + len), node = { tag, body, end: o + len, raw: b.subarray(at, o + len) };
    if (tag & 0x20) { node.kids = []; for (let p = 0; p < body.length; ) { const k = DER.read(body, p); node.kids.push(k); p = k.end; } }
    return node;
  },
  tlv(tag, body) {
    const n = body.length, len = n < 128 ? [n] : n < 256 ? [0x81, n] : n < 65536 ? [0x82, n >> 8, n & 255] : [0x83, n >> 16, (n >> 8) & 255, n & 255];
    const out = new Uint8Array(1 + len.length + n); out[0] = tag; out.set(len, 1); out.set(body, 1 + len.length); return out;
  },
  cat(...parts) { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; },
  seq: (...k) => DER.tlv(0x30, DER.cat(...k)),
  // An unsigned big-endian integer (bytes or bigint) as INTEGER.
  int(v) {
    let b = typeof v === "bigint" ? bigBytes(v) : v;
    let i = 0; while (i < b.length - 1 && b[i] === 0) i++; b = b.subarray(i);
    return DER.tlv(0x02, b[0] & 0x80 ? DER.cat(Uint8Array.of(0), b) : b);
  },
  uint(node) { let b = node.body; while (b.length > 1 && b[0] === 0) b = b.subarray(1); return b; },
  oid(s) { const p = s.split(".").map(Number), out = [40 * p[0] + p[1]]; for (const v of p.slice(2)) { const t = []; let x = v; do { t.unshift(x & 127); x = Math.floor(x / 128); } while (x); for (let i = 0; i < t.length - 1; i++) t[i] |= 128; out.push(...t); } return DER.tlv(0x06, Uint8Array.from(out)); },
  oidOf(node) { const b = node.body, p = [Math.floor(b[0] / 40), b[0] % 40]; let v = 0; for (let i = 1; i < b.length; i++) { v = v * 128 + (b[i] & 127); if (!(b[i] & 128)) { p.push(v); v = 0; } } return p.join("."); },
  null: () => Uint8Array.of(5, 0),
  octet: (b) => DER.tlv(0x04, b),
  bits: (b) => DER.tlv(0x03, DER.cat(Uint8Array.of(0), b)),
  ctx: (n, b) => DER.tlv(0xa0 | n, b),
};
const bigBytes = (v) => { let h = v.toString(16); if (h.length & 1) h = "0" + h; return Uint8Array.from(h.match(/../g), (x) => parseInt(x, 16)); };
const bytesBig = (b) => b.reduce((n, x) => (n << 8n) | BigInt(x), 0n);
const OID = { rsa: "1.2.840.113549.1.1.1", "rsa-pss": "1.2.840.113549.1.1.10", ec: "1.2.840.10045.2.1", ed25519: "1.3.101.112", x25519: "1.3.101.110", ed448: "1.3.101.113", x448: "1.3.101.111", dsa: "1.2.840.10040.4.1", dh: "1.2.840.113549.1.3.1" };
const KIND_OF = Object.fromEntries(Object.entries(OID).map(([k, v]) => [v, k]));
// Curves: OpenSSL's name, its OID, WebCrypto's name (none: not in WebCrypto), field bytes.
const CURVES = { prime256v1: ["1.2.840.10045.3.1.7", "P-256", 32], secp384r1: ["1.3.132.0.34", "P-384", 48], secp521r1: ["1.3.132.0.35", "P-521", 66], secp256k1: ["1.3.132.0.10", null, 32] };
const CURVE_ALIASES = { "P-256": "prime256v1", "P-384": "secp384r1", "P-521": "secp521r1", secp256r1: "prime256v1" };
const curveByOid = (oid) => Object.keys(CURVES).find((k) => CURVES[k][0] === oid);
const pem = {
  decode(text) {
    const m = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/.exec(text);
    if (!m) return null;
    const head = m[2].includes(":") ? m[2].slice(0, m[2].lastIndexOf(":")) : "";
    return { label: m[1], encrypted: /ENCRYPTED/.test(m[1]) || /Proc-Type:\s*4,ENCRYPTED/.test(head), der: Uint8Array.from(atob(m[2].replace(/^[A-Za-z-]+:.*$/gm, "").replace(/\s+/g, "")), (c) => c.charCodeAt(0)) };
  },
  encode(label, der) { let b = ""; for (let i = 0; i < der.length; i += 0x8000) b += String.fromCharCode.apply(null, der.subarray(i, i + 0x8000)); const s = btoa(b); return "-----BEGIN " + label + "-----\n" + s.replace(/.{64}/g, "$&\n").replace(/\n?$/, "\n") + "-----END " + label + "-----\n"; },
};
const b64u = (b) => { let s = ""; for (const x of b) s += String.fromCharCode(x); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
const unb64u = (s) => Uint8Array.from(atob(String(s).replace(/-/g, "+").replace(/_/g, "/") + "===".slice((String(s).length + 3) % 4)), (c) => c.charCodeAt(0));
const pad = (b, n) => { if (b.length >= n) return b.subarray(b.length - n); const o = new Uint8Array(n); o.set(b, n - b.length); return o; };

// ---- X.509: certificates as tls's getPeerCertificate reports them, and a chain checked as OpenSSL would ----
// For TLS between host processes (impl-net.js): no signature is checked, the chain is the one the server was given.
const NAME_KEYS = { "2.5.4.3": "CN", "2.5.4.6": "C", "2.5.4.7": "L", "2.5.4.8": "ST", "2.5.4.10": "O", "2.5.4.11": "OU", "2.5.4.5": "serialNumber", "2.5.4.4": "SN", "2.5.4.42": "GN", "2.5.4.12": "title", "2.5.4.9": "street", "2.5.4.17": "postalCode", "2.5.4.46": "dnQualifier", "1.2.840.113549.1.9.1": "emailAddress", "0.9.2342.19200300.100.1.25": "DC", "0.9.2342.19200300.100.1.1": "UID" };
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const bytesEq = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const hexColons = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0").toUpperCase()).join(":");
const x509 = {
  /** The DER of each certificate in PEM text (a string or bytes), in order. */
  pemAll(text) {
    const s = typeof text === "string" ? text : new TextDecoder().decode(text);
    const out = [];
    for (const m of s.matchAll(/-----BEGIN (?:X509 |TRUSTED )?CERTIFICATE-----[\s\S]*?-----END (?:X509 |TRUSTED )?CERTIFICATE-----/g)) {
      try { const d = pem.decode(m[0]); if (d) { DER.read(d.der); out.push(d.der); } } catch {}
    }
    return out;
  },
  /** { der, subject, issuer (their DER), notBefore, notAfter (ms), tbs, k (tbs's fields from serialNumber on) }. */
  parse(der) {
    const tbs = DER.read(der).kids[0], i = tbs.kids[0].tag === 0xa0 ? 1 : 0, k = tbs.kids.slice(i);
    const time = (t) => {
      const s = new TextDecoder().decode(t.body);
      const m = (t.tag === 0x17 ? /^(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)?Z$/ : /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)?Z$/).exec(s);
      if (!m) return NaN;
      const y = t.tag === 0x17 ? Number(m[1]) + (Number(m[1]) < 50 ? 2000 : 1900) : Number(m[1]);
      return Date.UTC(y, m[2] - 1, m[3], m[4], m[5], m[6] ?? 0);
    };
    return { der, v1: i === 0, subject: k[4].raw, issuer: k[2].raw, notBefore: time(k[3].kids[0]), notAfter: time(k[3].kids[1]), tbs, k };
  },
  /** getPeerCertificate()'s object for parsed certificate c (Buf: node's Buffer). */
  info(c, Buf) {
    const { k, tbs } = c;
    const str = (n) => {
      const b = n.body;
      if (n.tag === 0x1e) { let s = ""; for (let i = 0; i + 1 < b.length; i += 2) s += String.fromCharCode((b[i] << 8) | b[i + 1]); return s; }
      if (n.tag === 0x14) return String.fromCharCode(...b);
      return new TextDecoder().decode(b);
    };
    const name = (n) => {
      const o = Object.create(null);
      for (const rdn of n.kids) for (const atv of rdn.kids) {
        const oid = DER.oidOf(atv.kids[0]), key = NAME_KEYS[oid] ?? oid, v = str(atv.kids[1]);
        o[key] = key in o ? [].concat(o[key], v) : v;
      }
      return o;
    };
    const exts = new Map();
    for (const e of tbs.kids.find((x) => x.tag === 0xa3)?.kids[0].kids ?? []) {
      try { exts.set(DER.oidOf(e.kids[0]), DER.read(e.kids[e.kids.length - 1].body)); } catch {}
    }
    const out = { subject: name(k[4]), issuer: name(k[2]) };
    const san = exts.get("2.5.29.17");
    if (san?.kids) {
      out.subjectaltname = san.kids.map((g) => {
        const t = g.tag & 0x1f, b = g.body, ascii = () => new TextDecoder().decode(b);
        if (t === 2) return "DNS:" + ascii();
        if (t === 1) return "email:" + ascii();
        if (t === 6) return "URI:" + ascii();
        if (t === 7) return "IP Address:" + (b.length === 4 ? [...b].join(".") : b.length === 16 ? Array.from({ length: 8 }, (_, j) => ((b[2 * j] << 8) | b[2 * j + 1]).toString(16).toUpperCase()).join(":") : "<invalid>");
        return "othername:<unsupported>";
      }).join(", ");
    }
    const bc = exts.get("2.5.29.19");
    out.ca = bc ? !!(bc.kids?.[0]?.tag === 0x01 && bc.kids[0].body[0]) : c.v1 && bytesEq(c.subject, c.issuer);
    const spki = k[5], alg = DER.oidOf(spki.kids[0].kids[0]), key = spki.kids[1].body.subarray(1);
    if (alg === OID.rsa) {
      const rsa = DER.read(key), n = DER.uint(rsa.kids[0]), e = DER.uint(rsa.kids[1]);
      out.modulus = Array.from(n, (x) => x.toString(16).padStart(2, "0")).join("").toUpperCase();
      out.bits = n.length * 8 - Math.clz32(n[0]) + 24;
      out.exponent = "0x" + bytesBig(e).toString(16);
      out.pubkey = Buf.from(spki.raw);
    } else if (alg === OID.ec) {
      const curve = curveByOid(DER.oidOf(spki.kids[0].kids[1]));
      out.bits = curve === "secp521r1" ? 521 : (CURVES[curve]?.[2] ?? 0) * 8;
      out.pubkey = Buf.from(key);
      if (curve) out.asn1Curve = curve;
      if (CURVES[curve]?.[1]) out.nistCurve = CURVES[curve][1];
    }
    const time = (ms) => { const d = new Date(ms); return MONTHS[d.getUTCMonth()] + " " + String(d.getUTCDate()).padStart(2, " ") + " " + [d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()].map((x) => String(x).padStart(2, "0")).join(":") + " " + d.getUTCFullYear() + " GMT"; };
    out.valid_from = time(c.notBefore);
    out.valid_to = time(c.notAfter);
    out.fingerprint = hexColons(ALGOS.sha1().update(c.der).digest());
    out.fingerprint256 = hexColons(ALGOS.sha256().update(c.der).digest());
    out.fingerprint512 = hexColons(ALGOS.sha512().update(c.der).digest());
    const eku = exts.get("2.5.29.37");
    if (eku?.kids) out.ext_key_usage = eku.kids.map((x) => DER.oidOf(x));
    out.serialNumber = Array.from(DER.uint(k[0]), (x) => x.toString(16).padStart(2, "0")).join("").toUpperCase();
    out.raw = Buf.from(c.der);
    return out;
  },
  /** The certificate of `pool` (parsed) that issued c, by name; c itself when it is self-signed. */
  issuer: (c, pool) => (bytesEq(c.subject, c.issuer) ? c : pool.find((x) => x !== c && bytesEq(x.subject, c.issuer))),
  /**
   * OpenSSL's verdict on the chain a server sent (parsed, leaf first) for a client trusting `trusted` (parsed):
   * null, or the error tls's verifyError gives (code, message). The path ends at a trusted certificate or at one a
   * trusted certificate issued (by name: signatures are not checked); each one on it within its dates.
   */
  verify(chain, trusted, now) {
    const err = (code, message) => Object.assign(new Error(message), { code });
    if (!chain.length) return err("UNABLE_TO_VERIFY_LEAF_SIGNATURE", "unable to verify the first certificate");
    const path = [chain[0]];
    for (let cur = chain[0]; !trusted.some((t) => bytesEq(t.der, cur.der)); ) {
      const anchor = trusted.find((t) => bytesEq(t.subject, cur.issuer));
      if (anchor) { path.push(anchor); break; }
      if (bytesEq(cur.subject, cur.issuer)) return path.length === 1 ? err("DEPTH_ZERO_SELF_SIGNED_CERT", "self-signed certificate") : err("SELF_SIGNED_CERT_IN_CHAIN", "self-signed certificate in certificate chain");
      const next = chain.find((c) => c !== cur && !path.includes(c) && bytesEq(c.subject, cur.issuer));
      if (!next) return path.length === 1 ? err("UNABLE_TO_VERIFY_LEAF_SIGNATURE", "unable to verify the first certificate") : err("UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "unable to get local issuer certificate");
      path.push(next);
      cur = next;
    }
    for (const c of path) {
      if (now < c.notBefore) return err("CERT_NOT_YET_VALID", "certificate is not yet valid");
      if (now > c.notAfter) return err("CERT_HAS_EXPIRED", "certificate has expired");
    }
    return null;
  },
};

/**
 * An asymmetric key as host mode keeps it: { kind, private: der of PKCS#8 | null, public: der of SPKI | null, curve }.
 * From PKCS#8 / SPKI / PKCS#1 / SEC1 DER: what node's ParsePrivateKey / ParsePublicKeyOrCertificate accept.
 */
const asymKey = {
  fromPkcs8(der) {
    const n = DER.read(der), alg = n.kids[1], kind = KIND_OF[DER.oidOf(alg.kids[0])];
    if (!kind) throw new Error("unsupported key");
    const k = { kind, private: der, public: null };
    if (kind === "ec") k.curve = curveByOid(DER.oidOf(alg.kids[1]));
    return k;
  },
  fromSpki(der) {
    const n = DER.read(der), alg = n.kids[0], kind = KIND_OF[DER.oidOf(alg.kids[0])];
    if (!kind) throw new Error("unsupported key");
    const k = { kind, private: null, public: der };
    if (kind === "ec") k.curve = curveByOid(DER.oidOf(alg.kids[1]));
    return k;
  },
  rsaAlg: (kind) => DER.seq(DER.oid(OID[kind]), ...(kind === "rsa" ? [DER.null()] : [])),
  fromPkcs1Private(der) { return asymKey.fromPkcs8(DER.seq(DER.int(Uint8Array.of(0)), asymKey.rsaAlg("rsa"), DER.octet(der))); },
  fromPkcs1Public(der) { return asymKey.fromSpki(DER.seq(asymKey.rsaAlg("rsa"), DER.bits(der))); },
  // SEC1 ECPrivateKey: in PKCS#8 without its [0] parameters (the algorithm names the curve), as OpenSSL writes it.
  fromSec1(der) {
    const n = DER.read(der), curveNode = n.kids.find((x) => x.tag === 0xa0);
    if (!curveNode) throw new Error("explicit curve");
    const oid = DER.oidOf(curveNode.kids[0]);
    return asymKey.fromPkcs8(DER.seq(DER.int(Uint8Array.of(0)), DER.seq(DER.oid(OID.ec), DER.oid(oid)), DER.octet(DER.seq(...n.kids.filter((x) => x.tag !== 0xa0).map((x) => x.raw)))));
  },
  fromCertificate(der) { const tbs = DER.read(der).kids[0]; const i = tbs.kids[0].tag === 0xa0 ? 1 : 0; return asymKey.fromSpki(tbs.kids[i + 5].raw); },
  // The private key's own structure (PKCS#1 RSAPrivateKey, SEC1 ECPrivateKey, or the curve's OCTET STRING).
  inner(k) { return DER.read(DER.read(k.private).kids[2].body); },
  // The public half when the private key has it in its DER (RSA always, EC when SEC1 has the point).
  publicFromPrivate(k) {
    const alg = DER.read(k.private).kids[1].raw;
    if (k.kind === "rsa" || k.kind === "rsa-pss") { const r = asymKey.inner(k).kids; return DER.seq(alg, DER.bits(DER.seq(r[1].raw, r[2].raw))); }
    if (k.kind === "ec") { const p = asymKey.inner(k).kids.find((x) => x.tag === 0xa1); return p ? DER.seq(alg, p.kids[0].raw) : null; }
    return null;
  },
  rsaParts(k) {
    if (k.private) { const r = asymKey.inner(k).kids; return { n: DER.uint(r[1]), e: DER.uint(r[2]), d: DER.uint(r[3]), p: DER.uint(r[4]), q: DER.uint(r[5]), dp: DER.uint(r[6]), dq: DER.uint(r[7]), qi: DER.uint(r[8]) }; }
    const r = DER.read(DER.read(k.public).kids[1].body.subarray(1)).kids;
    return { n: DER.uint(r[0]), e: DER.uint(r[1]) };
  },
  // The public point / raw public key (SPKI's BIT STRING).
  rawPublic(k) { return DER.read(k.public).kids[1].body.subarray(1); },
  rawPrivate(k) { const i = asymKey.inner(k); return k.kind === "ec" ? i.kids[1].body : i.body; },
  pkcs1(k) { return k.private ? DER.read(k.private).kids[2].body : DER.read(k.public).kids[1].body.subarray(1); },
  // SEC1 with its [0] parameters (the curve), as OpenSSL exports it.
  sec1(k) { const i = asymKey.inner(k); if (i.kids.some((x) => x.tag === 0xa0)) return i.raw; return DER.seq(i.kids[0].raw, i.kids[1].raw, DER.ctx(0, DER.oid(CURVES[k.curve][0])), ...i.kids.slice(2).map((x) => x.raw)); },
  details(k) {
    if (k.kind === "rsa" || k.kind === "rsa-pss") { const { n, e } = asymKey.rsaParts(k); return { modulusLength: n.length * 8 - Math.clz32(n[0]) + 24, publicExponent: e.slice().buffer }; }
    if (k.kind === "ec") return { namedCurve: k.curve };
    return {};
  },
};

/**
 * Runs WebCrypto calls in order: [{ op, args }], op one of WEBCRYPTO_OPS; an argument { ref: i, part? } is the
 * result of call i (a CryptoKey, or a pair's publicKey / privateKey). Resolves to the results, CryptoKeys as null.
 * The page runs the same for a host process's synchronous calls (worker.js host.webcrypto, the SDK's controller).
 * Imported keys are kept by their bytes and parameters (the last 32): jsonwebtoken signs with the same key every
 * time, and importing an RSA key costs about half as much as a signature.
 */
const WEBCRYPTO_OPS = ["importKey", "exportKey", "generateKey", "sign", "verify", "encrypt", "decrypt", "deriveBits"];
const importedKeys = new Map();
async function importKey(subtle, args) {
  const [format, data, ...rest] = args;
  let id = format + " " + JSON.stringify(rest) + " ";
  if (format === "jwk") id += JSON.stringify(data);
  else { const u = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data); for (let i = 0; i < u.length; i += 0x2000) id += String.fromCharCode.apply(null, u.subarray(i, i + 0x2000)); }
  let k = importedKeys.get(id);
  if (k) importedKeys.delete(id);
  else k = await subtle.importKey(...args);
  importedKeys.set(id, k);
  if (importedKeys.size > 32) importedKeys.delete(importedKeys.keys().next().value);
  return k;
}
async function webcryptoRun(subtle, calls) {
  const out = [];
  const arg = (a) => (a && typeof a === "object" && "ref" in a ? (a.part ? out[a.ref][a.part] : out[a.ref]) : a && typeof a === "object" && !ArrayBuffer.isView(a) && !(a instanceof ArrayBuffer) && !Array.isArray(a) ? Object.fromEntries(Object.entries(a).map(([k, v]) => [k, arg(v)])) : a);
  for (const c of calls) {
    if (!WEBCRYPTO_OPS.includes(c.op)) throw new TypeError("not a WebCrypto call: " + c.op);
    const args = c.args.map(arg);
    out.push(await (c.op === "importKey" ? importKey(subtle, args) : subtle[c.op](...args)));
  }
  return out.map((r) => (r instanceof ArrayBuffer || typeof r === "boolean" || (r && r.kty) ? r : null));
}

// HMAC (RFC 2104) on a digest constructor: the inner and outer states after the padded key, cloned per message.
function hmacKey(f, k) {
  const block = f().block;
  if (k.length > block) k = f().update(k).digest();
  const pad = (x) => { const p = new Uint8Array(block).fill(x); for (let i = 0; i < k.length; i++) p[i] ^= k[i]; return p; };
  return { inner: f().update(pad(0x36)), outer: f().update(pad(0x5c)) };
}
function hmac(f, key, data) { const { inner, outer } = hmacKey(f, key); return outer.update(inner.update(data).digest()).digest(); }
// PBKDF2 (RFC 8018 §5.2) with HMAC-f.
function pbkdf2(f, password, salt, iterations, keylen) {
  const { inner, outer } = hmacKey(f, password);
  const prf = (m) => outer.clone().update(inner.clone().update(m).digest()).digest();
  const out = new Uint8Array(keylen), hLen = f().outLen;
  for (let i = 1, at = 0; at < keylen; i++, at += hLen) {
    const s = new Uint8Array(salt.length + 4); s.set(salt); new DataView(s.buffer).setUint32(salt.length, i);
    let u = prf(s); const t = u.slice();
    for (let j = 1; j < iterations; j++) { u = prf(u); for (let k = 0; k < t.length; k++) t[k] ^= u[k]; }
    out.set(t.subarray(0, Math.min(hLen, keylen - at)), at);
  }
  return out;
}
// HKDF (RFC 5869): extract with salt (hLen zeros when empty), expand with info.
function hkdf(f, ikm, salt, info, length) {
  const hLen = f().outLen;
  const prk = hmac(f, salt.length ? salt : new Uint8Array(hLen), ikm);
  const out = new Uint8Array(length);
  let t = new Uint8Array(0);
  for (let i = 1, at = 0; at < length; i++, at += hLen) {
    const m = new Uint8Array(t.length + info.length + 1); m.set(t); m.set(info, t.length); m[m.length - 1] = i;
    t = hmac(f, prk, m);
    out.set(t.subarray(0, Math.min(hLen, length - at)), at);
  }
  return out;
}
// scrypt (RFC 7914): PBKDF2-HMAC-SHA256, ROMix with BlockMix over Salsa20/8, PBKDF2 again.
function salsa208(B, x) {
  for (let i = 0; i < 16; i++) x[i] = B[i];
  const R = (a, b) => (a << b) | (a >>> (32 - b));
  for (let i = 0; i < 8; i += 2) {
    x[4] ^= R(x[0] + x[12], 7); x[8] ^= R(x[4] + x[0], 9); x[12] ^= R(x[8] + x[4], 13); x[0] ^= R(x[12] + x[8], 18);
    x[9] ^= R(x[5] + x[1], 7); x[13] ^= R(x[9] + x[5], 9); x[1] ^= R(x[13] + x[9], 13); x[5] ^= R(x[1] + x[13], 18);
    x[14] ^= R(x[10] + x[6], 7); x[2] ^= R(x[14] + x[10], 9); x[6] ^= R(x[2] + x[14], 13); x[10] ^= R(x[6] + x[2], 18);
    x[3] ^= R(x[15] + x[11], 7); x[7] ^= R(x[3] + x[15], 9); x[11] ^= R(x[7] + x[3], 13); x[15] ^= R(x[11] + x[7], 18);
    x[1] ^= R(x[0] + x[3], 7); x[2] ^= R(x[1] + x[0], 9); x[3] ^= R(x[2] + x[1], 13); x[0] ^= R(x[3] + x[2], 18);
    x[6] ^= R(x[5] + x[4], 7); x[7] ^= R(x[6] + x[5], 9); x[4] ^= R(x[7] + x[6], 13); x[5] ^= R(x[4] + x[7], 18);
    x[11] ^= R(x[10] + x[9], 7); x[8] ^= R(x[11] + x[10], 9); x[9] ^= R(x[8] + x[11], 13); x[10] ^= R(x[9] + x[8], 18);
    x[12] ^= R(x[15] + x[14], 7); x[13] ^= R(x[12] + x[15], 9); x[14] ^= R(x[13] + x[12], 13); x[15] ^= R(x[14] + x[13], 18);
  }
  for (let i = 0; i < 16; i++) B[i] = (B[i] + x[i]) | 0;
}
function scrypt(password, salt, N, r, p, keylen) {
  const sha256 = () => new SHA256(false);
  const B = pbkdf2(sha256, password, salt, 1, p * 128 * r);
  const words = 32 * r, X = new Int32Array(words), Y = new Int32Array(words), V = new Int32Array(words * N), T = new Int32Array(16), x = new Int32Array(16);
  const dv = new DataView(B.buffer);
  const blockMix = (src, dst) => {
    T.set(src.subarray(words - 16));
    for (let i = 0; i < 2 * r; i++) {
      for (let k = 0; k < 16; k++) T[k] ^= src[i * 16 + k];
      salsa208(T, x);
      dst.set(T, ((i & 1) * r + (i >> 1)) * 16);
    }
  };
  for (let blk = 0; blk < p; blk++) {
    const off = blk * 128 * r;
    for (let i = 0; i < words; i++) X[i] = dv.getInt32(off + i * 4, true);
    for (let i = 0; i < N; i++) { V.set(X, i * words); blockMix(X, Y); X.set(Y); }
    for (let i = 0; i < N; i++) {
      const j = X[words - 16] & (N - 1);
      for (let k = 0; k < words; k++) X[k] ^= V[j * words + k];
      blockMix(X, Y); X.set(Y);
    }
    for (let i = 0; i < words; i++) dv.setInt32(off + i * 4, X[i], true);
  }
  return pbkdf2(sha256, password, B, 1, keylen);
}

Object.assign(impls, {
  crypto: (ctx, b) => {
    const { kCryptoJobSync, kCryptoJobWebCrypto, kSignJobModeSign } = b;
    // For tls between host processes (impl-net.js: SecureContext, TLSWrap).
    ctx.x509 = x509;
    sha512Off = ctx.host.wasmCodecs === false; // A/B switch
    const { Buffer } = ctx.requireBuiltin("buffer");
    const errors = () => ctx.requireBuiltin("internal/errors");
    const bytes = (data, enc) => (typeof data === "string" ? Buffer.from(data, enc && enc !== "buffer" ? enc : "utf8") : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data));
    const out = (u8, enc) => { const b = Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength); return enc && enc !== "buffer" ? b.toString(enc) : b; };
    const keyObjectHandles = new WeakMap(), cryptoKeySlots = new WeakMap();
    // node's lib's InternalCryptoKey (createCryptoKeyClass): a WebCrypto job's keys are made with it.
    let InternalCryptoKey;
    const unsupported = (what) => ctx.unsupported?.(what) ?? new Error(what + " is not supported in host mode");
    // A digest by name, as EVP_get_digestbyname: ours, or what OpenSSL would say.
    const digestOf = (name, invalid) => {
      const f = algo(name);
      if (f) return f;
      const n = String(name).toLowerCase();
      if (NATIVE_ONLY.has(n)) throw unsupported("the " + name + " digest");
      if (LEGACY.has(n)) throw Object.assign(new Error("error:0308010C:digital envelope routines::unsupported"), { library: "digital envelope routines", reason: "unsupported", code: "ERR_OSSL_EVP_UNSUPPORTED" });
      throw invalid();
    };
    const invalidDigest = (name) => () => new (errors().codes.ERR_CRYPTO_INVALID_DIGEST)(name);
    class Hash {
      constructor(algorithm, xofLen, algorithmId, cache, functionName, customization) {
        if (functionName?.byteLength || customization?.byteLength) throw unsupported("cSHAKE with a function name or customization");
        if (algorithm instanceof Hash) {
          if (algorithm.d) throw Object.assign(new Error("error:030000BD:digital envelope routines::update error"), { library: "digital envelope routines", reason: "update error", code: "ERR_OSSL_EVP_UPDATE_ERROR" });
          this.h = algorithm.h.clone(); if (xofLen !== undefined) this.h.outLen = xofLen; return;
        }
        const f = digestOf(algorithm, () => new Error("Digest method not supported"));
        const xof = /^shake/.test(ALIASES[String(algorithm).toLowerCase()] ?? String(algorithm).toLowerCase());
        if (xofLen !== undefined && !xof && xofLen !== f().outLen) throw unsupported("XOF output length for " + algorithm);
        this.h = f(xofLen);
      }
      // As node's: the digest is computed once (a piped Hash's _flush takes it, then digest() again), and kept.
      update(data, enc) { if (this.d) return false; this.h.update(bytes(data, enc)); return true; }
      digest(enc) { this.d ??= this.h.digest(); return out(this.d.slice(), enc); }
    }
    const { kKeyTypePublic, kKeyTypePrivate, kKeyFormatPEM, kKeyFormatDER, kKeyEncodingPKCS1, kKeyEncodingPKCS8, kKeyEncodingSPKI, kKeyEncodingSEC1, kSigEncP1363, kSignJobModeVerify: kVerify } = b;
    // WebCrypto, synchronously: the page runs the calls while this process waits (worker.js host.webcrypto); without
    // it (the vm spike) HostUnsupported. Asynchronously: this realm's own.
    const webcryptoSync = (calls, what) => {
      if (!ctx.host.webcrypto) throw unsupported(what);
      const r = ctx.host.webcrypto(calls);
      // What this browser's WebCrypto does not have (Ed25519 / X25519 in older ones): a fallback, not an error.
      if (r.error?.name === "NotSupportedError") throw unsupported(what + " (this browser's WebCrypto: " + r.error.message + ")");
      if (r.error) throw Object.assign(new Error(r.error.message), { name: r.error.name });
      return r.results;
    };
    const webcryptoAsync = (calls, what) => webcryptoRun(nativeCrypto.subtle, calls).catch((e) => { throw e?.name === "NotSupportedError" ? unsupported(what + " (this browser's WebCrypto: " + e.message + ")") : e; });
    const SHA = { sha1: "SHA-1", sha256: "SHA-256", sha384: "SHA-384", sha512: "SHA-512" };
    const webHash = (name, what) => { const n = String(name ?? "").toLowerCase(); const h = SHA[ALIASES[n] ?? n]; if (!h) throw unsupported(what + " with " + name); return h; };
    const webCurve = (k, what) => { const c = CURVES[k.curve]?.[1]; if (!c) throw unsupported(what + " on " + k.curve); return c; };
    const invalidKey = () => Object.assign(new Error("error:1E08010C:DECODER routines::unsupported"), { code: "ERR_OSSL_UNSUPPORTED", library: "DECODER routines", reason: "unsupported" });
    // PEM or DER of a public or private key, as node's ParsePublicKey / ParsePrivateKey take them (no encrypted ones).
    const parseKey = (keyType, data, format, type) => {
      let der = bytes(data), label = null;
      if (format === kKeyFormatPEM) {
        const p = pem.decode(typeof data === "string" ? data : new TextDecoder().decode(der));
        if (!p) throw invalidKey();
        if (p.encrypted) throw unsupported("an encrypted private key");
        der = p.der; label = p.label;
      }
      try {
        if (label === "PRIVATE KEY" || (!label && type === kKeyEncodingPKCS8)) return asymKey.fromPkcs8(der);
        if (label === "RSA PRIVATE KEY" || (!label && type === kKeyEncodingPKCS1 && keyType === kKeyTypePrivate)) return asymKey.fromPkcs1Private(der);
        if (label === "EC PRIVATE KEY" || (!label && type === kKeyEncodingSEC1)) return asymKey.fromSec1(der);
        if (label === "PUBLIC KEY" || (!label && type === kKeyEncodingSPKI)) return asymKey.fromSpki(der);
        if (label === "RSA PUBLIC KEY" || (!label && type === kKeyEncodingPKCS1)) return asymKey.fromPkcs1Public(der);
        if (label === "CERTIFICATE" || label === "X509 CERTIFICATE") return asymKey.fromCertificate(der);
      } catch (e) { if (e?.code === "ERR_WEBPOD_HOST_UNSUPPORTED") throw e; if (/unsupported key|explicit curve/.test(e?.message)) throw unsupported("this kind of key"); throw invalidKey(); }
      throw invalidKey();
    };
    // The public half of a private key: from its DER, else from WebCrypto (Ed25519 / X25519, EC without the point).
    const publicOf = (k) => {
      if (k.public) return k.public;
      let spki = asymKey.publicFromPrivate(k);
      if (!spki) {
        const alg = importAlg(k, "the public half of a key");
        const [, pub] = webcryptoSync([{ op: "importKey", args: ["pkcs8", k.private, alg, true, k.kind === "x25519" || alg.name === "ECDH" ? ["deriveBits"] : ["sign"]] }, { op: "exportKey", args: ["jwk", { ref: 0 }] }], "the public half of a key");
        spki = k.kind === "ec" ? DER.seq(DER.seq(DER.oid(OID.ec), DER.oid(CURVES[k.curve][0])), DER.bits(DER.cat(Uint8Array.of(4), unb64u(pub.x), unb64u(pub.y))))
          : DER.seq(DER.seq(DER.oid(OID[k.kind])), DER.bits(unb64u(pub.x)));
      }
      return (k.public = spki);
    };
    const importAlg = (k, what, use = "sign", hash = "SHA-256") => {
      switch (k.kind) {
        case "rsa": return use === "oaep" ? { name: "RSA-OAEP", hash } : use === "pss" ? { name: "RSA-PSS", hash } : { name: "RSASSA-PKCS1-v1_5", hash };
        case "rsa-pss": return { name: "RSA-PSS", hash };
        case "ec": return { name: use === "derive" ? "ECDH" : "ECDSA", namedCurve: webCurve(k, what) };
        case "ed25519": return { name: "Ed25519" };
        case "x25519": return { name: "X25519" };
        default: throw unsupported(what + " with a " + k.kind + " key");
      }
    };
    // WebCrypto takes RSA keys as rsaEncryption: an RSASSA-PSS key's DER with that OID.
    const webDer = (k, der) => {
      if (k.kind !== "rsa-pss") return der;
      const n = DER.read(der);
      return k.private ? DER.seq(n.kids[0].raw, asymKey.rsaAlg("rsa"), n.kids[2].raw) : DER.seq(asymKey.rsaAlg("rsa"), n.kids[1].raw);
    };
    const keyOf = (data, format, type, keyType, passphrase, namedCurve) => {
      if (!(data instanceof KeyObjectHandle) && (format === b.kKeyFormatJWK || format === b.kKeyFormatRawPublic || format === b.kKeyFormatRawPrivate || format === b.kKeyFormatRawSeed)) {
        const h = new KeyObjectHandle(); h.init(keyType, data, format, type, passphrase, namedCurve); data = h;
      }
      if (data instanceof KeyObjectHandle) { if (!data.asym) throw unsupported("a secret key here"); return data.asym; }
      return parseKey(keyType, data, format, type);
    };
    const invalidJwk = () => new (errors().codes.ERR_CRYPTO_INVALID_JWK)();
    class KeyObjectHandle {
      // (type, data, format, encoding or the raw key's type, passphrase, named curve): format is a PEM's or DER's (an
      // encoding), a JWK's (data the JWK: its kty says the key) or a raw key's (encType its type: ec, ed25519, ...).
      init(type, data, format, encType, passphrase, namedCurve) {
        if (format === b.kKeyFormatJWK) {
          const t = this.initJwk(data, namedCurve);
          if (t === undefined || (type === 0) !== (t === 0) || (type === kKeyTypePrivate && t !== kKeyTypePrivate)) throw invalidJwk();
          if (type === kKeyTypePublic && t === kKeyTypePrivate) { this.type = type; this.asym = { kind: this.asym.kind, curve: this.asym.curve, private: null, public: publicOf(this.asym) }; }
          return;
        }
        if (format === b.kKeyFormatRawPublic || format === b.kKeyFormatRawPrivate) {
          const priv = format === b.kKeyFormatRawPrivate;
          if (encType === "ec") {
            const name = CURVE_ALIASES[namedCurve] ?? namedCurve, c = CURVES[name];
            if (!c) throw invalidKey();
            if (!priv) { if (!this.initECRaw(name, data)) throw invalidKey(); }
            else { this.asym = asymKey.fromSec1(DER.seq(DER.int(Uint8Array.of(1)), DER.octet(pad(Uint8Array.from(bytes(data)), c[2])), DER.ctx(0, DER.oid(c[0])))); this.type = kKeyTypePrivate; }
          } else if (!this.initEDRaw(encType, data, priv ? kKeyTypePrivate : kKeyTypePublic)) throw unsupported("a raw " + encType + " key");
          if (type === kKeyTypePublic && priv) this.asym = { kind: this.asym.kind, curve: this.asym.curve, private: null, public: publicOf(this.asym) };
          this.type = type;
          return;
        }
        if (format === b.kKeyFormatRawSeed) throw unsupported("a raw seed key (ML-DSA, ML-KEM)");
        if (type === 0) { this.type = 0; this.key = Uint8Array.from(bytes(data)); return; }
        const k = data instanceof KeyObjectHandle ? data.asym : parseKey(type, data, format, encType);
        if (type === kKeyTypePrivate && !k.private) throw invalidKey();
        this.type = type;
        this.asym = type === kKeyTypePublic ? { kind: k.kind, curve: k.curve, private: null, public: publicOf(k) } : k;
      }
      // A JWK (secret: kty oct; RSA, EC with namedCurve), as node's ImportJWK*Key; the key type, undefined when invalid.
      initJwk(jwk, namedCurve) {
        if (jwk?.kty === "oct") { this.type = 0; this.key = Uint8Array.from(Buffer.from(String(jwk.k ?? ""), "base64url")); return 0; }
        try {
          if (jwk.kty === "OKP") {
            const priv = jwk.d !== undefined;
            if (!this.initEDRaw(jwk.crv, unb64u(priv ? jwk.d : jwk.x), priv ? kKeyTypePrivate : kKeyTypePublic)) return undefined;
            return this.type;
          }
          if (jwk.kty === "RSA") {
            const pub = DER.seq(DER.int(unb64u(jwk.n)), DER.int(unb64u(jwk.e)));
            if (jwk.d === undefined) { this.asym = asymKey.fromPkcs1Public(pub); return (this.type = kKeyTypePublic); }
            const f = ["n", "e", "d", "p", "q", "dp", "dq", "qi"].map((x) => DER.int(unb64u(jwk[x])));
            this.asym = asymKey.fromPkcs1Private(DER.seq(DER.int(Uint8Array.of(0)), ...f));
            return (this.type = kKeyTypePrivate);
          }
          if (jwk.kty === "EC") {
            const curve = CURVE_ALIASES[namedCurve ?? jwk.crv] ?? namedCurve ?? jwk.crv, c = CURVES[curve];
            if (!c) return undefined;
            const point = DER.cat(Uint8Array.of(4), pad(unb64u(jwk.x), c[2]), pad(unb64u(jwk.y), c[2]));
            const spki = DER.seq(DER.seq(DER.oid(OID.ec), DER.oid(c[0])), DER.bits(point));
            if (jwk.d === undefined) { this.asym = asymKey.fromSpki(spki); return (this.type = kKeyTypePublic); }
            this.asym = asymKey.fromSec1(DER.seq(DER.int(Uint8Array.of(1)), DER.octet(pad(unb64u(jwk.d), c[2])), DER.ctx(0, DER.oid(c[0])), DER.ctx(1, DER.bits(point))));
            this.asym.public = spki;
            return (this.type = kKeyTypePrivate);
          }
        } catch { return undefined; }
        return undefined;
      }
      // Ed25519 / X25519 / Ed448 / X448 from their raw key (JWK OKP, WebCrypto's raw import).
      initEDRaw(crv, data, keyType) {
        const kind = String(crv).toLowerCase(), raw = Uint8Array.from(bytes(data));
        if (!OID[kind]) return false;
        this.type = keyType;
        this.asym = keyType === kKeyTypePublic ? asymKey.fromSpki(DER.seq(DER.seq(DER.oid(OID[kind])), DER.bits(raw)))
          : asymKey.fromPkcs8(DER.seq(DER.int(Uint8Array.of(0)), DER.seq(DER.oid(OID[kind])), DER.octet(DER.octet(raw))));
        return true;
      }
      initECRaw(curve, data) {
        const name = CURVE_ALIASES[curve] ?? curve, c = CURVES[name];
        if (!c) return false;
        this.type = kKeyTypePublic;
        this.asym = asymKey.fromSpki(DER.seq(DER.seq(DER.oid(OID.ec), DER.oid(c[0])), DER.bits(Uint8Array.from(bytes(data)))));
        return true;
      }
      getKeyType() { return this.type; }
      // A key's raw bytes (Ed25519 / X25519 / Ed448 / X448: export({ format: 'raw-public' | 'raw-private' }), WebCrypto's
      // raw); an EC key's point (POINT_CONVERSION_COMPRESSED 2, UNCOMPRESSED 4, HYBRID 6) and scalar.
      rawPublicKey() { return Buffer.from(asymKey.rawPublic({ public: publicOf(this.asym) }).slice()); }
      rawPrivateKey() { if (!this.asym.private) throw invalidKey(); return Buffer.from(asymKey.rawPrivate(this.asym).slice()); }
      exportECPublicRaw(form) {
        const p = asymKey.rawPublic({ public: publicOf(this.asym) }), n = (p.length - 1) / 2;
        if (form === 4) return Buffer.from(p.slice());
        const out = Buffer.from(p.slice(0, form === 6 ? p.length : 1 + n));
        out[0] = (form === 6 ? 6 : 2) + (p[p.length - 1] & 1);
        return out;
      }
      exportECPrivateRaw() { return Buffer.from(pad(asymKey.rawPrivate(this.asym), CURVES[this.asym.curve][2]).slice()); }
      exportECPrivatePkcs8() { return Buffer.from(this.asym.private.slice()); }
      getAsymmetricKeyType() { return this.asym?.kind; }
      // WebCrypto's EC import checks the point: WebCrypto itself does when the key is used.
      checkEcKeyData() { return true; }
      keyDetail(o) { if (this.type === 0) { o.length = this.key.length * 8; return o; } return Object.assign(o, asymKey.details(this.asym)); }
      getSymmetricKeySize() { return this.key.length; }
      // A Buffer of its own ArrayBuffer (WebCrypto's exportKey takes .buffer), not a slice of the pool. Asymmetric:
      // (format, type, cipher, passphrase) as KeyObject.export.
      export(format, type, cipher) {
        if (this.type === 0) return Buffer.from(this.key.slice().buffer);
        if (cipher != null) throw unsupported("an encrypted private key export");
        const k = this.asym, priv = this.type === kKeyTypePrivate;
        let der, label;
        if (type === kKeyEncodingPKCS1) { if (k.kind !== "rsa") throw new (errors().codes.ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS)("pkcs1", "can only be used for RSA keys"); der = asymKey.pkcs1(priv ? k : { ...k, private: null }); label = priv ? "RSA PRIVATE KEY" : "RSA PUBLIC KEY"; }
        else if (type === kKeyEncodingSEC1) { if (k.kind !== "ec") throw new (errors().codes.ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS)("sec1", "can only be used for EC keys"); der = asymKey.sec1(k); label = "EC PRIVATE KEY"; }
        else if (priv) { der = k.private; label = "PRIVATE KEY"; }
        else { der = k.public; label = "PUBLIC KEY"; }
        return format === kKeyFormatPEM ? pem.encode(label, der) : Buffer.from(der.slice().buffer);
      }
      equals(o) {
        if (this.type === 0) return o.key && o.key.length === this.key.length && o.key.every((v, i) => v === this.key[i]);
        const a = this.type === kKeyTypePrivate ? this.asym.private : this.asym.public, z = o.asym ? (o.type === kKeyTypePrivate ? o.asym.private : o.asym.public) : null;
        return !!z && a.length === z.length && a.every((v, i) => v === z[i]);
      }
      exportJwk(obj) {
        if (this.type === 0) { obj.kty = "oct"; obj.k = Buffer.from(this.key).toString("base64url"); return obj; }
        const k = this.asym, priv = this.type === kKeyTypePrivate;
        if (k.kind === "rsa") { const r = asymKey.rsaParts(priv ? k : { ...k, private: null }); obj.kty = "RSA"; for (const f of priv ? ["n", "e", "d", "p", "q", "dp", "dq", "qi"] : ["n", "e"]) obj[f] = b64u(r[f]); return obj; }
        if (k.kind === "ec") {
          const c = CURVES[k.curve], point = asymKey.rawPublic({ public: publicOf(k) });
          Object.assign(obj, { kty: "EC", crv: c[1] ?? k.curve, x: b64u(point.subarray(1, 1 + c[2])), y: b64u(point.subarray(1 + c[2])) });
          if (priv) obj.d = b64u(pad(asymKey.rawPrivate(k), c[2]));
          return obj;
        }
        if (k.kind === "ed25519" || k.kind === "x25519" || k.kind === "ed448" || k.kind === "x448") {
          Object.assign(obj, { kty: "OKP", crv: { ed25519: "Ed25519", x25519: "X25519", ed448: "Ed448", x448: "X448" }[k.kind], x: b64u(asymKey.rawPublic({ public: publicOf(k) })) });
          if (priv) obj.d = b64u(asymKey.rawPrivate(k));
          return obj;
        }
        throw new (errors().codes.ERR_CRYPTO_JWK_UNSUPPORTED_KEY_TYPE)();
      }
    }
    class Hmac {
      init(name, key) {
        const f = digestOf(name, invalidDigest(name));
        Object.assign(this, hmacKey(f, key instanceof KeyObjectHandle ? key.key : bytes(key)));
      }
      // As node's: after the first digest (a piped Hmac's _flush), updates fail and digests are empty.
      update(data, enc) { if (this.done) return false; this.inner.update(bytes(data, enc)); return true; }
      digest(enc) {
        if (this.done) return out(new Uint8Array(0), enc);
        this.done = true;
        return out(this.outer.update(this.inner.digest()).digest(), enc);
      }
    }
    // A view of shared memory through a private buffer: getRandomValues rejects those, node fills any view (emscripten's
    // getentropy on a pthreads build's memory: sharp's SVG input, resvg's first HashMap, aborted).
    const fillRandom = (u8) => {
      const shared = typeof SharedArrayBuffer === "function" && u8.buffer instanceof SharedArrayBuffer;
      for (let i = 0; i < u8.length; i += 65536) {
        const part = u8.subarray(i, i + 65536);
        if (shared) part.set(nativeCrypto.getRandomValues(new Uint8Array(part.length)));
        else nativeCrypto.getRandomValues(part);
      }
    };
    class RandomBytesJob {
      constructor(mode, buf, offset, size) { this.mode = mode; this.view = new Uint8Array(ArrayBuffer.isView(buf) ? buf.buffer : buf, (ArrayBuffer.isView(buf) ? buf.byteOffset : 0) + offset, size); }
      run() {
        fillRandom(this.view);
        if (this.mode === 1) return [undefined]; // kCryptoJobSync
        ctx.loop.ref();
        ctx.host.defer(() => { ctx.loop.refs--; ctx.loop.callback(() => this.ondone(undefined)); });
      }
    }
    // A CryptoJob (crypto_util.h): run() computes; sync mode returns [err, result], async calls ondone(err, result) on
    // a later turn, as RandomBytesJob does; WebCrypto mode returns a promise of the result (an ArrayBuffer for bytes),
    // rejected with an OperationError whose cause is the error.
    // computeAsync (optional): a promise of the result, instead of compute on a later turn (WebCrypto in this realm).
    const job = (mode, compute, computeAsync) => ({
      run() {
        if (mode === kCryptoJobSync) { try { return [undefined, compute()]; } catch (e) { return [e]; } }
        let settle;
        const promise = mode === kCryptoJobWebCrypto ? new Promise((res, rej) => { settle = (err, result) => {
          if (err === undefined) res(result instanceof Uint8Array ? ab(result) : result);
          else rej(ctx.requireBuiltin("internal/util").lazyDOMException("The operation failed for an operation-specific reason", { name: "OperationError", cause: err }));
        }; }) : undefined;
        ctx.loop.ref();
        const done = (err, result) => { ctx.loop.refs--; ctx.loop.callback(() => (settle ? settle(err, result) : this.ondone(err, result))); };
        if (computeAsync) { let p; try { p = computeAsync(); } catch (e) { p = Promise.reject(e); } p.then((r) => done(undefined, r), (e) => done(e)); return promise; }
        ctx.host.defer(() => {
          let err, result;
          try { result = compute(); } catch (e) { err = e; }
          done(err, result);
        });
        return promise;
      },
    });
    // node_errors.h's errors (thrown from C++, not in internal/errors).
    const cppError = (C, code, message) => Object.assign(new C(message), { code });
    const keyBytes = (k) => (k instanceof KeyObjectHandle ? k.key : keyObjectHandles.get(k)?.key ?? bytes(k));
    const ab = (u8) => u8.buffer.byteLength === u8.byteLength ? u8.buffer : u8.slice().buffer;
    class CryptoJob { run() { return this.job.run.call(this); } }
    class PBKDF2Job extends CryptoJob {
      constructor(mode, password, salt, iterations, keylen, digest) {
        super();
        const f = digestOf(digest, invalidDigest(digest));
        this.job = job(mode, () => ab(pbkdf2(f, keyBytes(password), bytes(salt), iterations, keylen)));
      }
    }
    class HKDFJob extends CryptoJob {
      constructor(mode, hash, key, salt, info, length) {
        super();
        const f = digestOf(hash, invalidDigest(hash));
        this.job = job(mode, () => {
          if (length > 255 * f().outLen) throw cppError(RangeError, "ERR_CRYPTO_INVALID_KEYLEN", "Invalid key length");
          return ab(hkdf(f, keyBytes(key), bytes(salt), bytes(info), length));
        });
      }
    }
    class ScryptJob extends CryptoJob {
      constructor(mode, password, salt, N, r, p, maxmem, keylen) {
        super();
        // EVP_PBE_scrypt's checks: N a power of 2 above 1, p * r below 2^30, then B and V within maxmem.
        if (N < 2 || (N & (N - 1)) !== 0 || p * r >= 2 ** 30) throw cppError(RangeError, "ERR_CRYPTO_INVALID_SCRYPT_PARAMS", "Invalid scrypt params");
        if (128 * r * p + 128 * r * (N + 2) > maxmem) throw cppError(RangeError, "ERR_CRYPTO_INVALID_SCRYPT_PARAMS", "Invalid scrypt params: error:030000AC:digital envelope routines::memory limit exceeded");
        this.job = job(mode, () => ab(scrypt(keyBytes(password), bytes(salt), N, r, p, keylen)));
      }
    }
    class HashJob extends CryptoJob {
      constructor(mode, name, data, length, functionName, customization) {
        super();
        if (functionName?.byteLength || customization?.byteLength) throw unsupported("cSHAKE with a function name or customization");
        const f = digestOf(name, invalidDigest(name));
        this.job = job(mode, () => ab(f(length === undefined ? undefined : length / 8).update(bytes(data)).digest()));
      }
    }
    // kSignJobModeSign / kSignJobModeVerify: the MAC, or whether it matches signature.
    // crypto.Mac (EVP_MAC): HMAC, on Hmac.
    class Mac {
      constructor(name, id, cache, key, digest, ...extended) {
        if (String(name).toLowerCase() !== "hmac" || extended.some((x) => x !== undefined)) throw unsupported("crypto.Mac " + name + (extended.some((x) => x !== undefined) ? " with these options" : ""));
        if (digest === undefined) throw Object.assign(new Error("error:1C8000B0:Provider routines::missing digest"), { library: "Provider routines", reason: "missing digest", code: "ERR_OSSL_MISSING_DIGEST" });
        this.h = new Hmac(); this.h.init(digest, key);
      }
      update(data, enc) { return this.h.update(data, enc); }
      final(enc) { return this.h.digest(enc); }
    }
    class HmacJob extends CryptoJob {
      constructor(mode, signMode, hash, key, data, signature) {
        super();
        const f = digestOf(hash, invalidDigest(hash));
        this.job = job(mode, () => {
          const mac = hmac(f, keyBytes(key), bytes(data));
          if (signMode === kSignJobModeSign) return ab(mac);
          const sig = bytes(signature);
          let d = sig.length ^ mac.length;
          for (let i = 0; i < mac.length && i < sig.length; i++) d |= mac[i] ^ sig[i];
          return d === 0;
        });
      }
    }
    // WebCrypto mode: (mode, length in bits, algorithm, usages mask, extractable), a CryptoKey of length bits.
    class SecretKeyGenJob extends CryptoJob {
      constructor(mode, length, algorithm, usagesMask, extractable) {
        super();
        this.job = job(mode, () => {
          const h = new KeyObjectHandle(), k = new Uint8Array(Math.ceil(length / 8));
          fillRandom(k);
          if (length % 8) k[k.length - 1] &= 0xff << (8 - (length % 8));
          h.init(0, k);
          return mode === kCryptoJobWebCrypto ? new InternalCryptoKey(h, algorithm, usagesMask, extractable) : h;
        });
      }
    }
    const ossl = (lib, reason, code, hex) => Object.assign(new Error("error:" + hex + ":" + lib + "::" + reason), { library: lib, reason, code });
    // CipherBase (crypto_cipher.cc): AES in ECB, CBC (PKCS#7 padding unless setAutoPadding(false)), CTR and GCM.
    class CipherBase {
      // new CipherBase(true, ...): a Cipher; false: a Decipher. (encrypt, cipher, key, iv, authTagLength, ctsMode,
      // xtsStandard) as createCipheriv's; only encrypt, for initiv after.
      constructor(encrypt, name, key, iv, authTagLength, ctsMode, xtsStandard) {
        this.decrypt = !encrypt;
        if (name === undefined) return;
        if (ctsMode !== undefined || xtsStandard !== undefined) throw unsupported("the ctsMode / xtsStandard cipher options");
        this.initiv(name, key, iv, authTagLength);
      }
      initiv(name, key, iv, authTagLength) {
        if (authTagLength === -1) authTagLength = undefined; // kNoAuthTagLength
        const n = String(name).toLowerCase(), c = CIPHERS[n];
        if (!c) { if (NATIVE_CIPHER.test(n)) throw unsupported("the " + name + " cipher"); throw cppError(Error, "ERR_CRYPTO_UNKNOWN_CIPHER", "Unknown cipher"); }
        const k = keyBytes(key), v = iv == null ? null : bytes(iv);
        if (k.length !== c.keyLength) throw cppError(RangeError, "ERR_CRYPTO_INVALID_KEYLEN", "Invalid key length");
        if (c.mode === "ecb" ? v && v.length : c.mode === "gcm" ? !v || v.length === 0 : !v || v.length !== 16) throw cppError(TypeError, "ERR_CRYPTO_INVALID_IV", "Invalid initialization vector");
        if (c.mode === "gcm" && authTagLength !== undefined && !(authTagLength === 4 || authTagLength === 8 || (authTagLength >= 12 && authTagLength <= 16))) throw cppError(TypeError, "ERR_CRYPTO_INVALID_AUTH_TAG", "Invalid authentication tag length: " + authTagLength);
        Object.assign(this, { mode: c.mode, aes: new AES(k), padding: true, pending: new Uint8Array(0), done: false, tagLength: authTagLength });
        if (c.mode === "cbc") this.chain = Uint8Array.from(v);
        if (c.mode === "ctr") { this.ctr = Uint8Array.from(v); this.ks = new Uint8Array(16); this.ksPos = 16; }
        if (c.mode === "gcm") {
          const h = new Uint8Array(16); this.aes.crypt(new Uint8Array(16), 0, h, 0, false);
          let j0;
          if (v.length === 12) { j0 = new Uint8Array(16); j0.set(v); j0[15] = 1; }
          else { const g = new GHash(h); g.update(v); g.pad(); g.update(lenBlock(0, v.length)); j0 = g.bytes(); }
          this.j0 = j0; this.ghash = new GHash(h); this.aad = 0; this.len = 0; this.aadDone = false;
          this.ctr = Uint8Array.from(j0); incr32(this.ctr); this.ks = new Uint8Array(16); this.ksPos = 16;
        }
      }
      keystream(data) {
        const out = new Uint8Array(data.length);
        for (let i = 0; i < data.length; i++) {
          if (this.ksPos === 16) { this.aes.crypt(this.ctr, 0, this.ks, 0, false); this.mode === "gcm" ? incr32(this.ctr) : incr128(this.ctr); this.ksPos = 0; }
          out[i] = data[i] ^ this.ks[this.ksPos++];
        }
        return out;
      }
      blocks(data, keepLast) {
        const all = new Uint8Array(this.pending.length + data.length); all.set(this.pending); all.set(data, this.pending.length);
        let n = all.length - (all.length % 16);
        if (keepLast && n === all.length && n > 0) n -= 16;
        const out = new Uint8Array(n);
        for (let i = 0; i < n; i += 16) {
          if (this.mode === "cbc" && !this.decrypt) { for (let j = 0; j < 16; j++) this.chain[j] ^= all[i + j]; this.aes.crypt(this.chain, 0, out, i, false); this.chain.set(out.subarray(i, i + 16)); }
          else { this.aes.crypt(all, i, out, i, this.decrypt); if (this.mode === "cbc") { for (let j = 0; j < 16; j++) out[i + j] ^= this.chain[j]; this.chain.set(all.subarray(i, i + 16)); } }
        }
        this.pending = all.slice(n);
        return out;
      }
      update(data, enc) {
        if (this.done) throw new (errors().codes.ERR_CRYPTO_INVALID_STATE)("update");
        const d = bytes(data, enc);
        if (this.mode === "ctr") return out(this.keystream(d));
        if (this.mode === "gcm") {
          if (!this.aadDone) { this.ghash.pad(); this.aadDone = true; }
          const r = this.keystream(d);
          this.ghash.update(this.decrypt ? d : r); this.len += d.length;
          return out(r);
        }
        return out(this.blocks(d, this.decrypt && this.padding));
      }
      final() {
        if (this.done) throw new (errors().codes.ERR_CRYPTO_INVALID_STATE)("final");
        this.done = true;
        if (this.mode === "ctr") return out(new Uint8Array(0));
        if (this.mode === "gcm") {
          if (!this.aadDone) { this.ghash.pad(); this.aadDone = true; }
          this.ghash.pad(); this.ghash.update(lenBlock(this.aad, this.len));
          const s = this.ghash.bytes(), tag = new Uint8Array(16);
          this.aes.crypt(this.j0, 0, tag, 0, false);
          for (let i = 0; i < 16; i++) tag[i] ^= s[i];
          if (!this.decrypt) { this.tag = tag.subarray(0, this.tagLength ?? 16); return out(new Uint8Array(0)); }
          // In constant time, as the HMAC verify above: no early exit on the first differing byte.
          const want = this.expected;
          let d = !want || (this.tagLength !== undefined && want.length !== this.tagLength) ? 1 : 0;
          for (let i = 0; want && i < want.length; i++) d |= want[i] ^ tag[i];
          if (d) throw new Error("Unsupported state or unable to authenticate data");
          return out(new Uint8Array(0));
        }
        if (!this.decrypt) {
          let tail = this.pending;
          if (this.padding) { const n = 16 - (tail.length % 16); tail = new Uint8Array(tail.length + n).fill(n); tail.set(this.pending); }
          else if (tail.length) throw ossl("Provider routines", "wrong final block length", "ERR_OSSL_WRONG_FINAL_BLOCK_LENGTH", "1C80006B");
          this.pending = new Uint8Array(0);
          return out(this.blocks(tail, false));
        }
        if (this.pending.length % 16 || (this.padding && !this.pending.length)) throw ossl("Provider routines", "wrong final block length", "ERR_OSSL_WRONG_FINAL_BLOCK_LENGTH", "1C80006B");
        const last = this.blocks(new Uint8Array(0), false);
        if (!this.padding) return out(last);
        const n = last[last.length - 1];
        if (!n || n > 16 || last.subarray(last.length - n).some((x) => x !== n)) throw ossl("Provider routines", "bad decrypt", "ERR_OSSL_BAD_DECRYPT", "1C800064");
        return out(last.subarray(0, last.length - n));
      }
      setAutoPadding(on) { if (this.done) return false; this.padding = on; return true; }
      setAAD(data) { if (this.mode !== "gcm" || this.done || this.aadDone) return false; const d = bytes(data); this.ghash.update(d); this.aad += d.length; return true; }
      getAuthTag() { return !this.decrypt && this.tag ? Buffer.from(this.tag) : undefined; }
      setAuthTag(tag) {
        if (this.mode !== "gcm" || !this.decrypt || this.done || this.expected) return false;
        const t = bytes(tag);
        if (!(t.length === 4 || t.length === 8 || (t.length >= 12 && t.length <= 16))) throw cppError(TypeError, "ERR_CRYPTO_INVALID_AUTH_TAG", "Invalid authentication tag length: " + t.length);
        this.expected = Uint8Array.from(t);
        return true;
      }
    }
    // ---- signatures: the WebCrypto calls of a sign or verify, and DER <-> IEEE P1363 for ECDSA ----
    const RSA_PKCS1_PSS_PADDING = 6, RSA_PSS_SALTLEN_DIGEST = -1, RSA_PSS_SALTLEN_MAX = -2, RSA_PSS_SALTLEN_AUTO = -2;
    const HASH_BYTES = { "SHA-1": 20, "SHA-256": 32, "SHA-384": 48, "SHA-512": 64 };
    const signPlan = (k, verify, digest, data, padding, saltLength, sigEnc, signature) => {
      const what = verify ? "verify" : "sign";
      if (k.kind === "ed25519" || k.kind === "ed448") { if (digest != null && digest !== "") throw new (errors().codes.ERR_CRYPTO_INVALID_DIGEST)(digest); }
      const hash = k.kind === "ed25519" || k.kind === "ed448" ? undefined : webHash(digest ?? "sha256", what);
      const pss = k.kind === "rsa-pss" || padding === RSA_PKCS1_PSS_PADDING;
      const alg = importAlg(k, what, pss ? "pss" : "sign", hash);
      const der = verify ? webDer(k, k.public ?? publicOf(k)) : webDer(k, k.private);
      let signAlg = { name: alg.name };
      if (alg.name === "ECDSA") signAlg = { name: "ECDSA", hash };
      const calls = [{ op: "importKey", args: [verify ? "spki" : "pkcs8", der, alg, false, [what]] }];
      const fieldBytes = k.kind === "ec" ? CURVES[k.curve][2] : 0;
      let sig = signature && bytes(signature);
      if (verify && fieldBytes && sigEnc !== kSigEncP1363) sig = derToP1363(sig, fieldBytes);
      if (pss) {
        const em = Math.ceil((asymKey.details(k).modulusLength - 1) / 8), h = HASH_BYTES[hash];
        const salts = saltLength === undefined || saltLength === null ? [verify ? RSA_PSS_SALTLEN_AUTO : RSA_PSS_SALTLEN_MAX] : [saltLength];
        const real = (sl) => (sl === RSA_PSS_SALTLEN_DIGEST ? h : sl === RSA_PSS_SALTLEN_MAX ? em - h - 2 : sl);
        // RSA_PSS_SALTLEN_AUTO (verify): the salt lengths signers use, the digest's and the largest.
        const list = verify && salts[0] === RSA_PSS_SALTLEN_AUTO ? [h, em - h - 2] : [real(salts[0])];
        for (const sl of list) calls.push({ op: verify ? "verify" : "sign", args: verify ? [{ name: "RSA-PSS", saltLength: sl }, { ref: 0 }, sig, data] : [{ name: "RSA-PSS", saltLength: sl }, { ref: 0 }, data] });
      } else calls.push({ op: what, args: verify ? [signAlg, { ref: 0 }, sig ?? new Uint8Array(0), data] : [signAlg, { ref: 0 }, data] });
      const finish = (results) => {
        if (verify) return results.slice(1).some(Boolean);
        const out = new Uint8Array(results[1]);
        return fieldBytes && sigEnc !== kSigEncP1363 ? p1363ToDer(out, fieldBytes) : out;
      };
      return { calls, finish, bad: verify && sig === null };
    };
    const p1363ToDer = (s, n) => DER.seq(DER.int(s.subarray(0, n)), DER.int(s.subarray(n)));
    const derToP1363 = (s, n) => { try { const q = DER.read(s); if (q.tag !== 0x30 || q.kids.length !== 2) return null; return DER.cat(pad(DER.uint(q.kids[0]), n), pad(DER.uint(q.kids[1]), n)); } catch { return null; } };
    const signNow = (k, verify, ...a) => { const p = signPlan(k, verify, ...a); if (p.bad) return false; const r = webcryptoSync(p.calls, verify ? "verify" : "sign"); return p.finish(r); };
    class Sign {
      init(algorithm) { this.digest = String(algorithm); digestOf(this.digest, invalidDigest(this.digest)); this.chunks = []; }
      update(data, enc) { this.chunks.push(Uint8Array.from(bytes(data, enc))); return true; }
      sign(key, format, type, passphrase, namedCurve, rsaPadding, pssSaltLength, dsaSigEnc) {
        const k = keyOf(key, format, type, kKeyTypePrivate, passphrase, namedCurve);
        if (!k.private) throw invalidKey();
        return out(signNow(k, false, this.digest, DER.cat(...this.chunks), rsaPadding, pssSaltLength, dsaSigEnc));
      }
    }
    class Verify {
      init(algorithm) { this.digest = String(algorithm); digestOf(this.digest, invalidDigest(this.digest)); this.chunks = []; }
      update(data, enc) { this.chunks.push(Uint8Array.from(bytes(data, enc))); return true; }
      verify(key, format, type, passphrase, namedCurve, signature, rsaPadding, pssSaltLength, dsaSigEnc) {
        return signNow(keyOf(key, format, type, kKeyTypePublic, passphrase, namedCurve), true, this.digest, DER.cat(...this.chunks), rsaPadding, pssSaltLength, dsaSigEnc, signature);
      }
    }
    // A job whose result comes from WebCrypto: sync mode through the page, async in this realm.
    const webJob = (mode, plan, what) => job(mode, () => plan.finish(webcryptoSync(plan.calls, what)), () => webcryptoAsync(plan.calls, what).then(plan.finish));
    class SignJob extends CryptoJob {
      constructor(mode, signMode, key, format, type, passphrase, namedCurve, data, digest, saltLength, padding, sigEnc, context, signature) {
        super();
        if (context?.byteLength) throw unsupported("a signature context (Ed448, ML-DSA)");
        const verify = signMode === kVerify, k = keyOf(key, format, type, verify ? kKeyTypePublic : kKeyTypePrivate, passphrase, namedCurve);
        const plan = signPlan(k, verify, digest, Uint8Array.from(bytes(data)), padding, saltLength, sigEnc, signature);
        this.job = plan.bad ? job(mode, () => false) : webJob(mode, { calls: plan.calls, finish: (r) => { const x = plan.finish(r); return x instanceof Uint8Array ? ab(x) : x; } }, verify ? "verify" : "sign");
      }
    }
    // ---- key pairs: WebCrypto's, then node's encodings (keygen.js passes them to the job) ----
    // encoding: node's encodings of the keys or, in WebCrypto mode, [algorithm, public and private usages masks,
    // extractable]: the CryptoKeys.
    const pairJob = (mode, kind, alg, usages, encoding, curve) => {
      const calls = [{ op: "generateKey", args: [alg, true, usages] }, { op: "exportKey", args: ["spki", { ref: 0, part: "publicKey" }] }, { op: "exportKey", args: ["pkcs8", { ref: 0, part: "privateKey" }] }];
      const finish = (r) => {
        let pub = new Uint8Array(r[1]), priv = new Uint8Array(r[2]);
        if (kind === "rsa-pss") { const n = DER.read(priv), alg2 = asymKey.rsaAlg("rsa-pss"); priv = DER.seq(n.kids[0].raw, alg2, n.kids[2].raw); pub = DER.seq(alg2, DER.read(pub).kids[1].raw); }
        const handles = [[kKeyTypePublic, { kind, curve, private: null, public: pub }], [kKeyTypePrivate, { kind, curve, private: priv, public: pub }]].map(([t, a]) => { const h = new KeyObjectHandle(); h.type = t; h.asym = a; return h; });
        if (mode === kCryptoJobWebCrypto) {
          const [algorithm, pubMask, privMask, extractable] = encoding;
          return { publicKey: new InternalCryptoKey(handles[0], algorithm, pubMask, true), privateKey: new InternalCryptoKey(handles[1], algorithm, privMask, extractable) };
        }
        const [pubFormat, pubType, privFormat, privType, cipher, passphrase] = encoding;
        return [pubFormat === undefined ? handles[0] : handles[0].export(pubFormat, pubType), privFormat === undefined ? handles[1] : handles[1].export(privFormat, privType, cipher, passphrase)];
      };
      return webJob(mode, { calls, finish }, "generating a " + kind + " key pair");
    };
    const rsaAlgFor = (modulusLength, publicExponent) => {
      if (publicExponent !== 65537 && publicExponent !== 3) throw unsupported("an RSA public exponent of " + publicExponent);
      return { name: "RSASSA-PKCS1-v1_5", modulusLength, publicExponent: bigBytes(BigInt(publicExponent)), hash: "SHA-256" };
    };
    class RsaKeyPairGenJob extends CryptoJob {
      constructor(mode, variant, modulusLength, publicExponent, ...rest) {
        super();
        const pss = variant === b.kKeyVariantRSA_PSS, encoding = pss ? rest.slice(3) : rest;
        if (pss && rest.slice(0, 3).some((x) => x !== undefined)) throw unsupported("RSA-PSS key parameters");
        this.job = pairJob(mode, pss ? "rsa-pss" : "rsa", rsaAlgFor(modulusLength, publicExponent), ["sign", "verify"], encoding);
      }
    }
    class EcKeyPairGenJob extends CryptoJob {
      constructor(mode, namedCurve, paramEncoding, ...encoding) {
        super();
        const curve = CURVE_ALIASES[namedCurve] ?? namedCurve;
        if (!CURVES[curve]) throw new (errors().codes.ERR_CRYPTO_INVALID_CURVE)();
        if (mode !== kCryptoJobWebCrypto && paramEncoding !== b.OPENSSL_EC_NAMED_CURVE) throw unsupported("explicit EC parameters");
        this.job = pairJob(mode, "ec", { name: "ECDSA", namedCurve: webCurve({ curve }, "generating an EC key pair") }, ["sign", "verify"], encoding, curve);
      }
    }
    // (mode, the key type's name: ed25519, x25519, ..., or WebCrypto's Ed25519, ...; then the encoding).
    class NamedKeyPairGenJob extends CryptoJob {
      constructor(mode, name, ...encoding) {
        super();
        const n = String(name), kind = mode === kCryptoJobWebCrypto ? n.toLowerCase() : n;
        if (kind !== "ed25519" && kind !== "x25519") {
          if (!["ed448", "x448", "ml-dsa-44", "ml-dsa-65", "ml-dsa-87", "ml-kem-512", "ml-kem-768", "ml-kem-1024"].includes(kind.toLowerCase())) throw new (errors().codes.ERR_INVALID_ARG_VALUE)("type", n, "must be a supported key type");
          throw unsupported(n + " keys");
        }
        this.job = pairJob(mode, kind, { name: kind === "ed25519" ? "Ed25519" : "X25519" }, kind === "ed25519" ? ["sign", "verify"] : ["deriveBits"], encoding);
      }
    }
    // ---- RSA-OAEP (publicEncrypt / privateDecrypt's default padding, WebCrypto's RSA-OAEP), ECDH / X25519 ----
    const RSA_PKCS1_OAEP_PADDING = 4;
    const oaepPlan = (k, decrypt, data, padding, oaepHash, label) => {
      if (padding !== RSA_PKCS1_OAEP_PADDING) throw unsupported("RSA " + (padding === 1 ? "PKCS#1 v1.5" : "no-padding") + " encryption");
      if (k.kind !== "rsa") throw unsupported("RSA-OAEP with a " + k.kind + " key");
      const hash = webHash(oaepHash ?? "sha1", "RSA-OAEP");
      const calls = [{ op: "importKey", args: [decrypt ? "pkcs8" : "spki", decrypt ? k.private : publicOf(k), { name: "RSA-OAEP", hash }, false, [decrypt ? "decrypt" : "encrypt"]] },
        { op: decrypt ? "decrypt" : "encrypt", args: [{ name: "RSA-OAEP", ...(label?.byteLength ? { label: bytes(label) } : {}) }, { ref: 0 }, bytes(data)] }];
      return { calls, finish: (r) => new Uint8Array(r[1]) };
    };
    const rsaCall = (decrypt) => (key, format, type, passphrase, namedCurve, buffer, padding, oaepHash, oaepLabel, mgf1Hash) => {
      const k = keyOf(key, format, type, decrypt ? kKeyTypePrivate : kKeyTypePublic, passphrase, namedCurve);
      if (mgf1Hash !== undefined && webHash(mgf1Hash, "RSA-OAEP") !== webHash(oaepHash ?? "sha1", "RSA-OAEP")) throw unsupported("RSA-OAEP with an MGF1 digest other than the OAEP digest");
      const p = oaepPlan(k, decrypt, buffer, padding, oaepHash, oaepLabel);
      return out(p.finish(webcryptoSync(p.calls, "RSA-OAEP")));
    };
    class RSACipherJob extends CryptoJob {
      constructor(mode, cipherMode, key, data, variant, hash, label) {
        super();
        const p = oaepPlan(key.asym, cipherMode === b.kWebCryptoCipherDecrypt, data, RSA_PKCS1_OAEP_PADDING, hash, label);
        this.job = webJob(mode, { calls: p.calls, finish: (r) => ab(p.finish(r)) }, "RSA-OAEP");
      }
    }
    const dhPlan = (k, pub) => {
      const what = "Diffie-Hellman";
      if (k.kind !== pub.kind) throw new (errors().codes.ERR_CRYPTO_INCOMPATIBLE_KEY)("key types", k.kind + " and " + pub.kind);
      const alg = importAlg(k, what, "derive"), bits = k.kind === "ec" ? CURVES[k.curve][2] * 8 - (k.curve === "secp521r1" ? 7 : 0) : 256;
      const calls = [{ op: "importKey", args: ["pkcs8", k.private, alg, false, ["deriveBits"]] }, { op: "importKey", args: ["spki", publicOf(pub), alg, false, []] }, { op: "deriveBits", args: [{ ...alg, public: { ref: 1 } }, { ref: 0 }, bits] }];
      return { calls, finish: (r) => new Uint8Array(r[2]) };
    };
    // crypto.diffieHellman and WebCrypto's ECDH / X25519: the public key's (data, format, type, passphrase, named
    // curve), then the private key's.
    class DHBitsJob extends CryptoJob {
      constructor(mode, pubData, pubFormat, pubType, pubPassphrase, pubCurve, privData, privFormat, privType, privPassphrase, privCurve) {
        super();
        const p = dhPlan(keyOf(privData, privFormat, privType, kKeyTypePrivate, privPassphrase, privCurve), keyOf(pubData, pubFormat, pubType, kKeyTypePublic, pubPassphrase, pubCurve));
        this.job = webJob(mode, { calls: p.calls, finish: (r) => ab(p.finish(r)) }, "Diffie-Hellman");
      }
    }
    // WebCrypto's AES (AESCipherJob): CTR, CBC, GCM through CipherBase, AES-KW (RFC 3394) on the AES core.
    const aesKw = (key, data, decrypt) => {
      const A = new AES(key), d = Uint8Array.from(bytes(data)), blk = new Uint8Array(16), IV = [0xa6, 0xa6, 0xa6, 0xa6, 0xa6, 0xa6, 0xa6, 0xa6];
      const fail = () => Object.assign(new Error("The operation failed for an operation-specific reason"), { name: "OperationError" });
      if (d.length % 8 || d.length < (decrypt ? 24 : 16)) throw fail();
      const n = d.length / 8 - (decrypt ? 1 : 0), r = [];
      let a = decrypt ? d.slice(0, 8) : Uint8Array.from(IV);
      for (let i = 0; i < n; i++) r.push(d.slice((decrypt ? 8 : 0) + i * 8, (decrypt ? 16 : 8) + i * 8));
      const xt = (t) => { for (let k = 7; k >= 0 && t; k--, t = Math.floor(t / 256)) a[k] ^= t & 255; };
      if (!decrypt) for (let j = 0; j < 6; j++) for (let i = 0; i < n; i++) { blk.set(a); blk.set(r[i], 8); A.crypt(blk, 0, blk, 0, false); a = blk.slice(0, 8); xt(n * j + i + 1); r[i] = blk.slice(8); }
      else for (let j = 5; j >= 0; j--) for (let i = n - 1; i >= 0; i--) { xt(n * j + i + 1); blk.set(a); blk.set(r[i], 8); A.crypt(blk, 0, blk, 0, true); a = blk.slice(0, 8); r[i] = blk.slice(8); }
      if (decrypt) { if (a.some((x, i) => x !== IV[i])) throw fail(); return DER.cat(...r); }
      return DER.cat(a, ...r);
    };
    class AESCipherJob extends CryptoJob {
      // (mode, cipher mode, key, data, variant, the IV or counter, GCM's tag length in bytes or CTR's counter length,
      // GCM's additional data); a decrypt's data ends with the tag.
      constructor(mode, cipherMode, key, data, variant, ivOrCounter, tagLength, aad) {
        super();
        const decrypt = cipherMode === b.kWebCryptoCipherDecrypt, k = key.key;
        let input = Uint8Array.from(bytes(data));
        if (variant >= b.kKeyVariantAES_OCB_128) throw unsupported("AES-OCB");
        this.job = job(mode, () => {
          const bits = k.length * 8;
          if (variant >= b.kKeyVariantAES_KW_128) return ab(aesKw(k, input, decrypt));
          const m = variant >= b.kKeyVariantAES_GCM_128 ? "gcm" : variant >= b.kKeyVariantAES_CBC_128 ? "cbc" : "ctr";
          let tag;
          if (m === "gcm" && decrypt) {
            if (input.length < tagLength) throw Object.assign(new Error("The provided data is too small."), { name: "OperationError" });
            tag = input.subarray(input.length - tagLength); input = input.subarray(0, input.length - tagLength);
          }
          const c = new CipherBase(!decrypt);
          c.initiv("aes-" + bits + "-" + m, k, bytes(ivOrCounter), m === "gcm" ? tagLength : undefined);
          if (m === "gcm" && aad !== undefined) c.setAAD(bytes(aad));
          if (m === "gcm" && decrypt) c.setAuthTag(tag);
          let r;
          try { r = DER.cat(c.update(input), c.final()); } catch { throw Object.assign(new Error("The operation failed for an operation-specific reason"), { name: "OperationError" }); }
          if (m === "gcm" && !decrypt) r = DER.cat(r, c.getAuthTag());
          return ab(r);
        });
      }
    }
    return {
      CipherBase, AESCipherJob,
      getCipherInfo: (o, nameOrNid, keyLength, ivLength) => {
        const c = typeof nameOrNid === "number" ? Object.values(CIPHERS).find((x) => x.nid === nameOrNid) : CIPHERS[String(nameOrNid).toLowerCase()];
        if (!c) return undefined;
        const iv = c.mode === "ecb" ? undefined : c.mode === "gcm" ? 12 : 16;
        if (keyLength !== undefined && keyLength !== c.keyLength) return undefined;
        if (ivLength !== undefined && (c.mode === "gcm" ? ivLength < 1 : ivLength !== iv)) return undefined;
        Object.assign(o, { mode: c.mode, name: c.name, nid: c.nid, blockSize: c.mode === "ecb" || c.mode === "cbc" ? 16 : 1 });
        if (iv !== undefined) o.ivLength = ivLength ?? iv;
        o.keyLength = c.keyLength;
        return o;
      },
      randomFillSync: (buf, offset, size) => { fillRandom(new Uint8Array(ArrayBuffer.isView(buf) ? buf.buffer : buf, (ArrayBuffer.isView(buf) ? buf.byteOffset : 0) + offset, size)); },
      Hash, Hmac, KeyObjectHandle, RandomBytesJob, PBKDF2Job, HKDFJob, ScryptJob, HashJob, HmacJob, SecretKeyGenJob,
      Sign, Verify, SignJob, RsaKeyPairGenJob, EcKeyPairGenJob, NamedKeyPairGenJob, RSACipherJob, DHBitsJob,
      publicEncrypt: rsaCall(false), privateDecrypt: rsaCall(true),
      privateEncrypt: () => { throw unsupported("privateEncrypt (RSA PKCS#1 v1.5 signing without a digest)"); },
      publicDecrypt: () => { throw unsupported("publicDecrypt (RSA PKCS#1 v1.5 signing without a digest)"); },
      getHashes: () => ["RSA-MD5", "RSA-SHA1", "RSA-SHA224", "RSA-SHA256", "RSA-SHA3-224", "RSA-SHA3-256", "RSA-SHA3-384", "RSA-SHA3-512", "RSA-SHA384", "RSA-SHA512", "RSA-SHA512/224", "RSA-SHA512/256", "md5", "sha1", "sha224", "sha256", "sha3-224", "sha3-256", "sha3-384", "sha3-512", "sha384", "sha512", "sha512-224", "sha512-256", "shake128", "shake256"],
      getCachedAliases: () => ({}),
      Mac, getMacs: () => ["hmac"], getCachedMacAliases: () => ({}),
      // The key types EVP_PKEY knows here: those this realm's WebCrypto has (keygen, sign, ECDH).
      isKeyAlgorithmAvailable: (name) => ["Ed25519", "X25519"].includes(String(name)),
      getCurves: () => Object.keys(CURVES).filter((c) => CURVES[c][1]),
      getCiphers: () => Object.keys(CIPHERS).filter((n) => !n.startsWith("id-")).concat(["id-aes128-GCM", "id-aes192-GCM", "id-aes256-GCM"]).sort(),
      getSSLCiphers: () => [],
      oneShotDigest: (algorithm, id, cache, input, normalized, encId, outputLength, functionName, customization) => {
        if (functionName?.byteLength || customization?.byteLength) throw unsupported("cSHAKE with a function name or customization");
        return out(digestOf(algorithm, () => new Error("Digest method not supported"))(outputLength).update(bytes(input)).digest(), normalized);
      },
      // KeyObject's and CryptoKey's native base classes: their slots (a KeyObject's type and handle; a CryptoKey's type,
      // extractable, algorithm, usages mask, handle, secondary handle and seed) are kept here, out of sight. node's lib
      // caches them in private fields of its subclasses; these are read for the instances it did not construct.
      createNativeKeyObjectClass: (cb) => {
        class NativeKeyObject { constructor(handle) { keyObjectHandles.set(this, handle); } }
        return cb(NativeKeyObject);
      },
      getKeyObjectSlots: (key) => { const h = keyObjectHandles.get(key); return [h.getKeyType(), h]; },
      isKeyObject: (key) => keyObjectHandles.has(key),
      createCryptoKeyClass: (cb) => {
        class NativeCryptoKey {
          constructor(handle, algorithm, usagesMask, extractable, secondaryHandle, seedData) {
            cryptoKeySlots.set(this, [handle.getKeyType(), extractable, algorithm, usagesMask, handle, secondaryHandle, seedData]);
          }
        }
        const classes = cb(NativeCryptoKey);
        InternalCryptoKey = classes[1];
        return classes;
      },
      getCryptoKeySlots: (key) => [...cryptoKeySlots.get(key)],
      isCryptoKey: (key) => cryptoKeySlots.has(key),
      // X509Certificate's native class: its methods are not (a certificate's parse is not written).
      createX509CertificateClass: (cb) => {
        class NativeX509Certificate { constructor() { throw unsupported("crypto.X509Certificate"); } }
        for (const m of ["checkCA", "checkEmail", "checkHost", "checkIP", "checkIssued", "checkPrivateKey", "fingerprint", "fingerprint256", "fingerprint512", "getIssuerCert", "infoAccess", "issuer", "keyUsage", "pem", "publicKey", "raw", "serialNumber", "signatureAlgorithm", "signatureAlgorithmOid", "subject", "subjectAltName", "toLegacy", "validFrom", "validFromDate", "validTo", "validToDate", "verify"]) {
          NativeX509Certificate.prototype[m] = function () { throw unsupported("crypto.X509Certificate"); };
        }
        return cb(NativeX509Certificate);
      },
      isX509Certificate: () => false,
      secureBuffer: (n) => new Uint8Array(n),
      secureHeapUsed: () => undefined,
      timingSafeEqual: (a, b) => { const x = bytes(a), y = bytes(b); let d = 0; for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i]; return d === 0; },
      getFipsCrypto: () => 0, setFipsCrypto: () => {}, testFipsCrypto: () => false, getFipsCryptoGeneration: () => 0,
      getOpenSSLSecLevelCrypto: () => 1,
    };
  },
});
