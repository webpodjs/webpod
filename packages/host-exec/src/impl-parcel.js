// Parcel 2's small native addons in host mode:
// @parcel/fs-search and @parcel/hash on JS of their own (the functions of their Rust: the same results, XXH3-64 for
// the hash), @parcel/source-map's napi binding on the package's own wasm-bindgen build (parcel_sourcemap_wasm,
// dist-node), its JSON-string arguments and results as the napi one has them. (@parcel/watcher: impl-napi.js.)

// ---- @parcel/fs-search (fs-search/src/lib.rs): Rust's Path::ancestors and join, is_file / is_dir (symlinks followed) ----
export function parcelFsSearchBinding(ctx) {
  const fs = ctx.requireBuiltin("fs");
  const stat = (p) => { try { return fs.statSync(p === "" ? "." : p, { throwIfNoEntry: false }) ?? null; } catch { return null; } };
  const isFile = (p) => !!stat(p)?.isFile(), isDir = (p) => !!stat(p)?.isDirectory();
  const parts = (p) => p.split("/").filter((c) => c && c !== ".");
  // Path::parent: the path without its last component ("/" for "/a", "" for "a"; none for "/" and "").
  const parent = (p) => {
    const abs = p.startsWith("/"), c = parts(p);
    if (!c.length) return null;
    c.pop();
    return abs ? "/" + c.join("/") : c.join("/");
  };
  function* ancestors(p) { for (let d = p; d !== null; d = parent(d)) yield d; }
  const join = (dir, name) => (name.startsWith("/") || dir === "" ? name : dir.endsWith("/") ? dir + name : dir + "/" + name);
  const fileName = (p) => parts(p).pop();
  const same = (a, b) => a.startsWith("/") === b.startsWith("/") && parts(a).join("/") === parts(b).join("/");
  return {
    findAncestorFile(filenames, from, root) {
      for (const dir of ancestors(String(from))) {
        if (fileName(dir) === "node_modules") return null;
        for (const name of filenames) { const full = join(dir, String(name)); if (isFile(full)) return full; }
        if (same(dir, String(root))) break;
      }
      return null;
    },
    findFirstFile(names) {
      for (const name of names) if (isFile(String(name))) return String(name);
      return null;
    },
    findNodeModule(module, from) {
      for (const dir of ancestors(String(from))) {
        if (fileName(dir) === "node_modules") continue;
        const full = join(join(dir, "node_modules"), String(module));
        if (isDir(full)) return full;
      }
      return null;
    },
  };
}

// ---- @parcel/hash (hash/src/lib.rs): XXH3-64 with the default secret and seed 0, as 16 hex digits ----
const M64 = (1n << 64n) - 1n;
const P32_1 = 0x9e3779b1n, P32_2 = 0x85ebca77n, P32_3 = 0xc2b2ae3dn;
const P64_1 = 0x9e3779b185ebca87n, P64_2 = 0xc2b2ae3d27d4eb4fn, P64_3 = 0x165667b19e3779f9n, P64_4 = 0x85ebca77c2b2ae63n, P64_5 = 0x27d4eb2f165667c5n;
const PMX1 = 0x165667919e3779f9n, PMX2 = 0x9fb21c651e98df25n;
const SECRET = Uint8Array.from("b8fe6c3923a44bbe7c01812cf721ad1cded46de9839097db7240a4a4b7b3671fcb79e64eccc0e578825ad07dccff7221b8084674f743248ee03590e6813a264c3c2852bb91c300cb88d0658b1b532ea371644897a20df94e3819ef46a9deacd8a8fa763fe39c343ff9dcbbc7c70b4f1d8a51e04bcdb45931c89f7ec9d9787364eac5ac8334d3ebc3c581a0fffa1363eb170ddd51b7f0da49d316552629d4689e2b16be587d47a1fc8ff8b8d17ad031ce45cb3a8f95160428afd7fbcabb4b407e".match(/../g), (h) => parseInt(h, 16));
const SV = new DataView(SECRET.buffer);
const s64 = (o) => SV.getBigUint64(o, true), s32 = (o) => BigInt(SV.getUint32(o, true));
const mul = (a, b) => (a * b) & M64;
const rotl = (x, r) => ((x << BigInt(r)) | (x >> BigInt(64 - r))) & M64;
const swap64 = (x) => { let r = 0n; for (let i = 0; i < 8; i++) { r = (r << 8n) | (x & 0xffn); x >>= 8n; } return r; };
const fold = (a, b) => { const p = a * b; return (p & M64) ^ (p >> 64n); };
const xxh64Avalanche = (h) => { h ^= h >> 33n; h = mul(h, P64_2); h ^= h >> 29n; h = mul(h, P64_3); return h ^ (h >> 32n); };
const avalanche = (h) => { h ^= h >> 37n; h = mul(h, PMX1); return h ^ (h >> 32n); };
const rrmxmx = (h, len) => { h ^= rotl(h, 49) ^ rotl(h, 24); h = mul(h, PMX2); h ^= (h >> 35n) + BigInt(len); h = mul(h, PMX2); return h ^ (h >> 28n); };
function xxh3(b) {
  const len = b.length, v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const r64 = (o) => v.getBigUint64(o, true), r32 = (o) => BigInt(v.getUint32(o, true));
  const mix16 = (i, s) => fold(r64(i) ^ s64(s), r64(i + 8) ^ s64(s + 8));
  if (len <= 16) {
    if (len > 8) {
      const lo = r64(0) ^ (s64(24) ^ s64(32)), hi = r64(len - 8) ^ (s64(40) ^ s64(48));
      return avalanche((BigInt(len) + swap64(lo) + hi + fold(lo, hi)) & M64);
    }
    if (len >= 4) return rrmxmx(((r32(len - 4) + (r32(0) << 32n)) ^ (s64(8) ^ s64(16))) & M64, len);
    if (len > 0) return xxh64Avalanche(BigInt(((b[0] << 16) | (b[len >> 1] << 24) | b[len - 1] | (len << 8)) >>> 0) ^ (s32(0) ^ s32(4)));
    return xxh64Avalanche(s64(56) ^ s64(64));
  }
  if (len <= 128) {
    let acc = mul(BigInt(len), P64_1);
    if (len > 32) {
      if (len > 64) {
        if (len > 96) { acc += mix16(48, 96); acc += mix16(len - 64, 112); }
        acc += mix16(32, 64); acc += mix16(len - 48, 80);
      }
      acc += mix16(16, 32); acc += mix16(len - 32, 48);
    }
    acc += mix16(0, 0); acc += mix16(len - 16, 16);
    return avalanche(acc & M64);
  }
  if (len <= 240) {
    let acc = mul(BigInt(len), P64_1);
    const rounds = len >> 4;
    for (let i = 0; i < 8; i++) acc += mix16(16 * i, 16 * i);
    acc = avalanche(acc & M64);
    for (let i = 8; i < rounds; i++) acc += mix16(16 * i, 16 * (i - 8) + 3);
    acc += mix16(len - 16, 136 - 17);
    return avalanche(acc & M64);
  }
  const acc = [P32_3, P64_1, P64_2, P64_3, P64_4, P32_2, P64_5, P32_1];
  const stripe = (p, s) => {
    for (let i = 0; i < 8; i++) {
      const data = r64(p + 8 * i), key = data ^ s64(s + 8 * i);
      acc[i ^ 1] = (acc[i ^ 1] + data) & M64;
      acc[i] = (acc[i] + (key & 0xffffffffn) * (key >> 32n)) & M64;
    }
  };
  const scramble = () => { for (let i = 0; i < 8; i++) { let a = acc[i]; a ^= a >> 47n; a ^= s64(128 + 8 * i); acc[i] = mul(a, P32_1); } };
  const blocks = Math.floor((len - 1) / 1024);
  for (let n = 0; n < blocks; n++) { for (let s = 0; s < 16; s++) stripe(n * 1024 + s * 64, s * 8); scramble(); }
  const stripes = Math.floor((len - 1 - 1024 * blocks) / 64);
  for (let s = 0; s < stripes; s++) stripe(blocks * 1024 + s * 64, s * 8);
  stripe(len - 64, 192 - 64 - 7);
  let result = mul(BigInt(len), P64_1);
  for (let i = 0; i < 4; i++) result += fold(acc[2 * i] ^ s64(11 + 16 * i), acc[2 * i + 1] ^ s64(11 + 16 * i + 8));
  return avalanche(result & M64);
}
export function parcelHashBinding(ctx) {
  const te = new TextEncoder();
  const hex = (h) => h.toString(16).padStart(16, "0");
  const bytes = (b) => (b instanceof Uint8Array ? b : ArrayBuffer.isView(b) ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : new Uint8Array(b));
  class Hash {
    #parts = [];
    #n = 0;
    writeString(s) { const b = te.encode(String(s)); this.#parts.push(b); this.#n += b.length; }
    writeBuffer(b) { const x = bytes(b).slice(); this.#parts.push(x); this.#n += x.length; }
    finish() {
      const all = new Uint8Array(this.#n);
      let o = 0;
      for (const p of this.#parts) { all.set(p, o); o += p.length; }
      this.#parts = []; this.#n = 0;
      return hex(xxh3(all));
    }
  }
  return { hashString: (s) => hex(xxh3(te.encode(String(s)))), hashBuffer: (b) => hex(xxh3(bytes(b))), Hash };
}

// ---- @parcel/source-map (parcel_sourcemap_node/src/lib.rs) on parcel_sourcemap_wasm: sources, sources' content and
// names as JSON strings in, getSources and getNames' as JSON strings out, toBuffer a Buffer; the wasm instance freed
// when its wrapper is collected (the napi one's delete() does nothing) ----
export function parcelSourceMapBinding(ctx, wasm) {
  const { Buffer } = ctx.requireBuiltin("buffer");
  const freed = new FinalizationRegistry((w) => { try { w.free(); } catch {} });
  const inner = Symbol("wasm");
  const ordered = (m) => { const o = { generated: m.generated }; for (const k of ["original", "source", "name"]) if (k in m) o[k] = m[k]; return o; };
  class SourceMap {
    constructor(projectRoot, buffer) {
      const w = buffer === undefined || buffer === null ? new wasm.SourceMap(projectRoot) : new wasm.SourceMap(projectRoot, buffer);
      this[inner] = w;
      freed.register(this, w);
    }
    addVLQMap(mappings, sources, sourcesContent, names, lineOffset, columnOffset) { return this[inner].addVLQMap(mappings, JSON.parse(sources), JSON.parse(sourcesContent), JSON.parse(names), lineOffset, columnOffset); }
    getSources() { return JSON.stringify(this[inner].getSources()); }
    getNames() { return JSON.stringify(this[inner].getNames()); }
    toBuffer() { return Buffer.from(this[inner].toBuffer()); }
    // (a mapping's keys in the napi one's order)
    getMappings() { return this[inner].getMappings().map(ordered); }
    findClosestMapping(line, column) { const m = this[inner].findClosestMapping(line, column); return m && ordered(m); }
    addSourceMap(map, lineOffset) { return this[inner].addSourceMap(map[inner], lineOffset); }
    extends(map) { return this[inner].extends(map[inner]); }
  }
  for (const k of ["getProjectRoot", "toVLQ", "getSourcesContent", "addName", "addSource", "getName", "getSource", "getNameIndex", "getSourceIndex", "addIndexedMappings", "setSourceContentBySource", "getSourceContentBySource", "addEmptyMap", "offsetLines", "offsetColumns"]) {
    if (!SourceMap.prototype[k]) SourceMap.prototype[k] = function (...a) { return this[inner][k](...a); };
  }
  return { SourceMap };
}
