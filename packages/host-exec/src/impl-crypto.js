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
    let [a, b, c, d] = this.h;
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
    let [a, b, c, d, e] = this.h;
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
    let [a, b, c, d, e, f, g, h] = this.h;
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
const IV512 = { 512: "6a09e667f3bcc908 bb67ae8584caa73b 3c6ef372fe94f82b a54ff53a5f1d36f1 510e527fade682d1 9b05688c2b3e6c1f 1f83d9abfb41bd6b 5be0cd19137e2179", 384: "cbbb9d5dc1059ed8 629a292a367cd507 9159015a3070dd17 152fecd8f70e5939 67332667ffc00b31 8eb44a8768581511 db0c2e0d64f98fa7 47b5481dbefa4fa4" };
class SHA512 extends MD {
  constructor(bits = 512) { super(128, bits / 8, true); this.bits = bits; this.h = Uint32Array.from(IV512[bits].split(" ").flatMap((h) => [parseInt(h.slice(0, 8), 16), parseInt(h.slice(8), 16)])); this.wh = new Int32Array(80); this.wl = new Int32Array(80); }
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
const ALGOS = { md5: () => new MD5(), sha1: () => new SHA1(), sha224: () => new SHA256(true), sha256: () => new SHA256(false), sha384: () => new SHA512(384), sha512: () => new SHA512(512) };
const ALIASES = { "rsa-md5": "md5", "rsa-sha1": "sha1", "sha-1": "sha1", "rsa-sha256": "sha256", "sha-256": "sha256", "rsa-sha224": "sha224", "sha-224": "sha224", "rsa-sha384": "sha384", "sha-384": "sha384", "rsa-sha512": "sha512", "sha-512": "sha512", ssl3_md5: "md5", ssl3_sha1: "sha1" };
const algo = (name) => { const n = String(name).toLowerCase(); return ALGOS[ALIASES[n] ?? n]; };
const BLOCK = { md5: 64, sha1: 64, sha224: 64, sha256: 64, sha384: 128, sha512: 128 };

Object.assign(impls, {
  crypto: (ctx) => {
    sha512Off = ctx.host.wasmCodecs === false; // A/B switch
    const { Buffer } = ctx.requireBuiltin("buffer");
    const errors = () => ctx.requireBuiltin("internal/errors");
    const bytes = (data, enc) => (typeof data === "string" ? Buffer.from(data, enc && enc !== "buffer" ? enc : "utf8") : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data));
    const out = (u8, enc) => { const b = Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength); return enc && enc !== "buffer" ? b.toString(enc) : b; };
    const unsupported = (what) => ctx.unsupported?.(what) ?? new Error(what + " is not supported in host mode");
    class Hash {
      constructor(algorithm, xofLen) {
        if (algorithm instanceof Hash) { this.h = algorithm.h.clone(); return; }
        const f = algo(algorithm);
        if (!f) throw new (errors().codes.ERR_OSSL_EVP_UNSUPPORTED ?? Error)("Digest method not supported");
        if (xofLen !== undefined && xofLen !== f().outLen) throw unsupported("XOF output length for " + algorithm);
        this.h = f();
      }
      update(data, enc) { this.h.update(bytes(data, enc)); return true; }
      digest(enc) { return out(this.h.digest(), enc); }
    }
    class KeyObjectHandle {
      init(type, data) { if (type !== 0) throw unsupported("asymmetric KeyObject"); this.type = 0; this.key = Uint8Array.from(bytes(data)); }
      getSymmetricKeySize() { return this.key.length; }
      export() { return Buffer.from(this.key); }
      equals(o) { return o.key && o.key.length === this.key.length && o.key.every((v, i) => v === this.key[i]); }
      exportJwk(obj) { obj.kty = "oct"; obj.k = Buffer.from(this.key).toString("base64url"); return obj; }
    }
    class Hmac {
      init(name, key) {
        const f = algo(name);
        if (!f) throw new (errors().codes.ERR_CRYPTO_INVALID_DIGEST ?? Error)("Invalid digest: " + name);
        let k = key instanceof KeyObjectHandle ? key.key : bytes(key);
        const block = BLOCK[ALIASES[String(name).toLowerCase()] ?? String(name).toLowerCase()];
        if (k.length > block) k = f().update(k).digest();
        const pad = (x) => { const p = new Uint8Array(block).fill(x); for (let i = 0; i < k.length; i++) p[i] ^= k[i]; return p; };
        this.inner = f().update(pad(0x36)); this.outer = f().update(pad(0x5c));
      }
      update(data, enc) { this.inner.update(bytes(data, enc)); return true; }
      digest(enc) { return out(this.outer.update(this.inner.digest()).digest(), enc); }
    }
    const fillRandom = (u8) => { for (let i = 0; i < u8.length; i += 65536) nativeCrypto.getRandomValues(u8.subarray(i, i + 65536)); };
    class RandomBytesJob {
      constructor(mode, buf, offset, size) { this.mode = mode; this.view = new Uint8Array(ArrayBuffer.isView(buf) ? buf.buffer : buf, (ArrayBuffer.isView(buf) ? buf.byteOffset : 0) + offset, size); }
      run() {
        fillRandom(this.view);
        if (this.mode === 1) return [undefined]; // kCryptoJobSync
        ctx.loop.ref();
        ctx.host.defer(() => { ctx.loop.refs--; ctx.loop.callback(() => this.ondone(undefined)); });
      }
    }
    return {
      Hash, Hmac, KeyObjectHandle, RandomBytesJob,
      getHashes: () => ["RSA-MD5", "RSA-SHA1", "RSA-SHA224", "RSA-SHA256", "RSA-SHA384", "RSA-SHA512", "md5", "sha1", "sha224", "sha256", "sha384", "sha512"],
      getCachedAliases: () => ({}),
      getCiphers: () => [], getSSLCiphers: () => [], getCurves: () => [],
      oneShotDigest: (algorithm, id, cache, input, normalized, encId) => { const f = algo(algorithm); if (!f) throw new Error("Digest method not supported"); return out(f().update(bytes(input)).digest(), normalized); },
      createNativeKeyObjectClass: (cb) => {
        class NativeKeyObject { constructor(handle) { this.handle = handle; } }
        return cb(NativeKeyObject);
      },
      secureBuffer: (n) => new Uint8Array(n),
      secureHeapUsed: () => undefined,
      timingSafeEqual: (a, b) => { const x = bytes(a), y = bytes(b); let d = 0; for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i]; return d === 0; },
      getFipsCrypto: () => 0, setFipsCrypto: () => {}, testFipsCrypto: () => false,
      getOpenSSLSecLevelCrypto: () => 1,
    };
  },
});
