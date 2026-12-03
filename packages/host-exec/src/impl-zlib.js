// internalBinding('zlib') on pako's port of zlib (the chunk "pako", src/lazy.js: loaded when first used), with
// node_zlib.cc's semantics: write/writeSync into the caller's buffers, writeState = [availOutAfter, availInAfter],
// UNZIP detects gzip, GUNZIP continues across concatenated members, errors through onerror.
// Brotli and zstd: the official C sources (brotli 1.1.0, zstd 1.5.7, the versions node 22 has) compiled to wasm
// (scripts/wasm-codecs.mjs), fetched when a process first uses one (host.codecWasm); without them HostUnsupported.
// Inflate runs on zlib 1.3.1 itself compiled to wasm (wasm/zlib/build.sh, embedded by build.mjs as zlibInflateWasm,
// base64) when the bundle has it: about 3x pako's speed. Deflate stays on pako (standard zlib's output).
import { impls } from "./impls.js";
import { lazy } from "./lazy.js";

// One inflate z_stream in the wasm module's memory (wasm32: z_stream is 56 bytes, uLong 4).
class WasmInflate {
  constructor(x, windowBits) {
    this.x = x;
    this.s = x.malloc(56);
    this.mem().fill(0, this.s, this.s + 56);
    this.inPtr = 0; this.inCap = 0; this.outPtr = 0; this.outCap = 0;
    const v = x.malloc(8);
    this.mem().set([0x31, 0x2e, 0x33, 0x2e, 0x31, 0], v); // "1.3.1"
    this.initErr = x.inflateInit2_(this.s, windowBits, v, 56);
    x.free(v);
  }
  mem() { return new Uint8Array(this.x.memory.buffer); }
  dv() { return new DataView(this.x.memory.buffer); }
  get availIn() { return this.dv().getUint32(this.s + 4, true); }
  get availOut() { return this.dv().getUint32(this.s + 16, true); }
  get msg() { const p = this.dv().getUint32(this.s + 24, true); if (!p) return ""; const m = this.mem(); let e = p; while (m[e]) e++; return new TextDecoder().decode(m.subarray(p, e)); }
  room(len, which) {
    if (which === "in" && len > this.inCap) this.last = null;
    const cap = which === "in" ? this.inCap : this.outCap;
    if (len <= cap) return;
    const n = Math.max(len, 16384);
    if (which === "in") { if (this.inPtr) this.x.free(this.inPtr); this.inPtr = this.x.malloc(n); this.inCap = n; }
    else { if (this.outPtr) this.x.free(this.outPtr); this.outPtr = this.x.malloc(n); this.outCap = n; }
  }
  // Inflates input into out (both Uint8Array views); returns zlib's code. Node hands the rest of the same input
  // back while the output fills chunk by chunk: that rest is still in wasm memory, so it is not copied again.
  inflate(flush, input, out, members) {
    const d0 = this.dv(), left = this.last && this.last.buffer === input.buffer && input.byteOffset === this.last.end - input.length && input.length <= this.last.left;
    let at;
    if (left) at = this.inPtr + (this.last.len - input.length);
    else { this.room(input.length, "in"); this.mem().set(input, this.inPtr); at = this.inPtr; }
    this.room(out.length, "out");
    const d = this.dv();
    d.setUint32(this.s, at, true); d.setUint32(this.s + 4, input.length, true);
    d.setUint32(this.s + 12, this.outPtr, true); d.setUint32(this.s + 16, out.length, true);
    let err = this.x.inflate(this.s, flush);
    // Concatenated gzip members (node keeps going while the next byte is not padding).
    while (members && err === 1 && this.availIn > 0 && input[input.length - this.availIn] !== 0) {
      this.x.inflateReset(this.s);
      err = this.x.inflate(this.s, flush);
    }
    const produced = out.length - this.availOut;
    out.set(this.mem().subarray(this.outPtr, this.outPtr + produced));
    // What a next call may pass again: the unconsumed tail of this input (as copied at inPtr).
    const base = left ? this.last : { buffer: input.buffer, end: input.byteOffset + input.length, len: input.length };
    this.last = { ...base, left: this.availIn };
    return err;
  }
  setDictionary(dict) { const p = this.x.malloc(dict.length); this.mem().set(dict, p); const e = this.x.inflateSetDictionary(this.s, p, dict.length); this.x.free(p); return e; }
  reset() { return this.x.inflateReset(this.s); }
  end() { this.x.inflateEnd(this.s); for (const p of [this.inPtr, this.outPtr, this.s]) if (p) this.x.free(p); this.s = 0; }
}

// The names node_zlib.cc's ZstdStrerror gives zstd's error codes (zstd_errors.h).
const ZSTD_ERRORS = { 1: "GENERIC", 10: "prefix_unknown", 12: "version_unsupported", 14: "frameParameter_unsupported", 16: "frameParameter_windowTooLarge", 20: "corruption_detected", 22: "checksum_wrong", 24: "literals_headerWrong", 30: "dictionary_corrupted", 32: "dictionary_wrong", 34: "dictionaryCreation_failed", 40: "parameter_unsupported", 41: "parameter_combination_unsupported", 42: "parameter_outOfBound", 44: "tableLog_tooLarge", 46: "maxSymbolValue_tooLarge", 48: "maxSymbolValue_tooSmall", 49: "cannotProduce_uncompressedBlock", 50: "stabilityCondition_notRespected", 60: "stage_wrong", 62: "init_missing", 64: "memory_allocation", 66: "workSpace_tooSmall", 70: "dstSize_tooSmall", 72: "srcSize_wrong", 74: "dstBuffer_null", 80: "noForwardProgress_destFull", 82: "noForwardProgress_inputEmpty", 100: "frameIndex_tooLarge", 102: "seekableIO", 104: "dstBuffer_wrong", 105: "srcBuffer_wrong", 106: "sequenceProducer_failed", 107: "externalSequences_invalid" };

/**
 * One brotli or zstd stream in its codec's wasm instance: node_zlib.cc's BrotliEncoderContext / BrotliDecoderContext /
 * ZstdCompressContext / ZstdDecompressContext. run(flush, input, output) -> [availIn, availOut] after, err() -> null or
 * [message, errno, code] (CompressionError). The input and output pass through buffers of the stream's own in wasm
 * memory, grown as needed (the allocator reuses freed blocks of one size only).
 */
class CodecStream {
  constructor(x, kind) { this.x = x; this.kind = kind; this.bufs = { in: [0, 0], out: [0, 0] }; this.scratch = x.malloc(32); this.error = null; this.last = 1; }
  mem() { return new Uint8Array(this.x.memory.buffer); }
  dv() { return new DataView(this.x.memory.buffer); }
  buf(which, n) {
    const b = this.bufs[which];
    if (n > b[1]) { if (b[0]) this.x.free(b[0]); b[1] = Math.max(n, 16384); b[0] = this.x.malloc(b[1]); }
    return b[0];
  }
  cstr(p) { const m = this.mem(); let e = p; while (m[e]) e++; return new TextDecoder().decode(m.subarray(p, e)); }
  init(params, pledged, dict) {
    const x = this.x, k = this.kind;
    this.flush = 0;
    if (k === "brotli-enc" || k === "brotli-dec") this.s = k === "brotli-enc" ? x.BrotliEncoderCreateInstance(0, 0, 0) : x.BrotliDecoderCreateInstance(0, 0, 0);
    else {
      this.s = k === "zstd-c" ? x.ZSTD_createCCtx() : x.ZSTD_createDCtx();
      if (this.s && dict?.length) {
        const p = x.malloc(dict.length); this.mem().set(dict, p);
        const r = k === "zstd-c" ? x.ZSTD_CCtx_loadDictionary(this.s, p, dict.length) : x.ZSTD_DCtx_loadDictionary(this.s, p, dict.length);
        x.free(p);
        if (x.ZSTD_isError(r)) return ["Failed to load zstd dictionary", -1, "ERR_ZLIB_DICTIONARY_LOAD_FAILED"];
      }
      if (this.s && k === "zstd-c" && x.ZSTD_isError(x.ZSTD_CCtx_setPledgedSrcSize(this.s, pledged ?? 0xffffffffffffffffn))) return ["Could not set pledged src size", -1, "ERR_ZLIB_INITIALIZATION_FAILED"];
    }
    if (!this.s) return ["Could not initialize " + (k.startsWith("brotli") ? "Brotli" : "zstd") + " instance", -1, "ERR_ZLIB_INITIALIZATION_FAILED"];
    for (let i = 0; i < (params?.length ?? 0); i++) {
      if (params[i] === 0xffffffff) continue;
      const ok = k === "brotli-enc" ? x.BrotliEncoderSetParameter(this.s, i, params[i]) : k === "brotli-dec" ? x.BrotliDecoderSetParameter(this.s, i, params[i])
        : !x.ZSTD_isError(k === "zstd-c" ? x.ZSTD_CCtx_setParameter(this.s, i, params[i] | 0) : x.ZSTD_DCtx_setParameter(this.s, i, params[i] | 0));
      if (!ok) return ["Setting parameter failed", -1, k.startsWith("brotli") ? "ERR_BROTLI_PARAM_SET_FAILED" : "ERR_ZSTD_PARAM_SET_FAILED"];
    }
    return null;
  }
  run(flush, input, output) {
    const x = this.x, k = this.kind, inP = this.buf("in", input.length), outP = this.buf("out", output.length), sc = this.scratch;
    this.mem().set(input, inP);
    this.flush = flush;
    let availIn, availOut;
    if (k.startsWith("brotli")) {
      const d = this.dv();
      d.setUint32(sc, input.length, true); d.setUint32(sc + 4, inP, true); d.setUint32(sc + 8, output.length, true); d.setUint32(sc + 12, outP, true);
      if (k === "brotli-enc") this.last = x.BrotliEncoderCompressStream(this.s, flush, sc, sc + 4, sc + 8, sc + 12, 0);
      else {
        this.last = x.BrotliDecoderDecompressStream(this.s, sc, sc + 4, sc + 8, sc + 12, 0);
        if (this.last === 0) { const code = x.BrotliDecoderGetErrorCode(this.s); this.error = ["Decompression failed", code, "ERR_" + this.cstr(x.BrotliDecoderErrorString(code))]; }
      }
      const d2 = this.dv();
      availIn = d2.getUint32(sc, true); availOut = d2.getUint32(sc + 8, true);
    } else {
      const d = this.dv(), inB = sc, outB = sc + 12;
      d.setUint32(inB, inP, true); d.setUint32(inB + 4, input.length, true); d.setUint32(inB + 8, 0, true);
      d.setUint32(outB, outP, true); d.setUint32(outB + 4, output.length, true); d.setUint32(outB + 8, 0, true);
      const r = k === "zstd-c" ? x.ZSTD_compressStream2(this.s, outB, inB, flush) : x.ZSTD_decompressStream(this.s, outB, inB);
      if (x.ZSTD_isError(r)) { const code = x.ZSTD_getErrorCode(r); this.error = [this.cstr(x.ZSTD_getErrorName(r)), code, "ZSTD_error_" + (ZSTD_ERRORS[code] ?? "GENERIC")]; }
      const d2 = this.dv();
      availIn = input.length - d2.getUint32(inB + 8, true); availOut = output.length - d2.getUint32(outB + 8, true);
    }
    output.set(this.mem().subarray(outP, outP + output.length - availOut));
    return [availIn, availOut];
  }
  err() {
    if (this.error) return this.error;
    if (this.kind === "brotli-enc" && !this.last) return ["Compression failed", -1, "ERR_BROTLI_COMPRESSION_FAILED"];
    // BROTLI_OPERATION_FINISH with BROTLI_DECODER_RESULT_NEEDS_MORE_INPUT: zlib's error for it.
    if (this.kind === "brotli-dec" && this.flush === 2 && this.last === 2) return ["unexpected end of file", -5, "Z_BUF_ERROR"];
    return null;
  }
  close() {
    const x = this.x, k = this.kind;
    if (this.s) { if (k === "brotli-enc") x.BrotliEncoderDestroyInstance(this.s); else if (k === "brotli-dec") x.BrotliDecoderDestroyInstance(this.s); else if (k === "zstd-c") x.ZSTD_freeCCtx(this.s); else x.ZSTD_freeDCtx(this.s); this.s = 0; }
    for (const b of Object.values(this.bufs)) if (b[0]) { x.free(b[0]); b[0] = 0; b[1] = 0; }
    if (this.scratch) { x.free(this.scratch); this.scratch = 0; }
  }
}

// zlib's configuration_table (deflate.c) by level: good_length, max_lazy, nice_length, max_chain.
const DEFLATE_CONFIG = [[0, 0, 0, 0], [4, 4, 8, 4], [4, 5, 16, 8], [4, 6, 32, 32], [4, 4, 16, 16], [8, 16, 32, 32], [8, 16, 128, 128], [8, 32, 128, 256], [32, 128, 258, 1024], [32, 258, 258, 4096]];
// zlib's slide_hash on pako's deflate state.
function slideHash(s) {
  const w = s.w_size;
  for (let p = 0; p < s.hash_size; p++) { const m = s.head[p]; s.head[p] = m >= w ? m - w : 0; }
  for (let p = 0; p < w; p++) { const m = s.prev[p]; s.prev[p] = m >= w ? m - w : 0; }
}

Object.assign(impls, {
  zlib: (ctx, b) => {
    // pako's port of zlib (the chunk "pako", src/lazy.js): deflate, and inflate without the wasm one, loaded when first
    // used.
    let I, D, ZStream, crc, messages;
    const pako = () => { if (!D) ({ inflate: I, deflate: D, ZStream, crc32: crc, messages } = lazy("pako")); };
    const NONE = 0, DEFLATE = 1, INFLATE = 2, GZIP = 3, GUNZIP = 4, DEFLATERAW = 5, INFLATERAW = 6, UNZIP = 7;
    const Z_OK = 0, Z_STREAM_END = 1, Z_NEED_DICT = 2, Z_BUF_ERROR = -5, Z_FINISH = 4;
    const codes = { 1: "Z_STREAM_END", 2: "Z_NEED_DICT", "-1": "Z_ERRNO", "-2": "Z_STREAM_ERROR", "-3": "Z_DATA_ERROR", "-4": "Z_MEM_ERROR", "-5": "Z_BUF_ERROR", "-6": "Z_VERSION_ERROR" };
    let ids = 7000;
    let wasm;
    const inflateWasm = () => {
      if (wasm !== undefined) return wasm;
      if (typeof zlibInflateWasm !== "string" || ctx.host.wasmCodecs === false) return (wasm = null);
      const compile = () => new WebAssembly.Module(Uint8Array.from(atob(zlibInflateWasm), (c) => c.charCodeAt(0)));
      return (wasm = new WebAssembly.Instance(ctx.host.wasmModule?.("zlib-inflate", compile) ?? compile(), {}).exports);
    };
    const u8 = (v) => (v instanceof Uint8Array ? v : new Uint8Array(v.buffer ?? v, v.byteOffset ?? 0, v.byteLength));
    class Zlib {
      constructor(mode) { this.mode = mode; this.strm = null; this.pending = false; this.closed = false; }
      init(windowBits, level, memLevel, strategy, writeState, callback, dictionary) {
        this.args = [windowBits, level, memLevel, strategy];
        this.writeState = writeState; this.callback = callback;
        this.dictionary = dictionary ? Uint8Array.from(u8(dictionary)) : undefined;
        this.setup();
      }
      setup() {
        let [wb, level, memLevel, strategy] = this.args;
        const m = this.mode;
        if (m === GZIP || m === GUNZIP) wb += 16;
        if (m === UNZIP) wb += 32;
        if (m === DEFLATERAW || m === INFLATERAW) wb = -wb;
        let err;
        const x = !this.isDeflate() && inflateWasm();
        if (x) {
          this.w = new WasmInflate(x, wb);
          err = this.w.initErr;
          if (err !== Z_OK) return this.fail(err, "Init error");
          if (this.dictionary && m === INFLATERAW) this.w.setDictionary(this.dictionary);
          return;
        }
        pako();
        this.strm = new ZStream();
        if (m === DEFLATE || m === GZIP || m === DEFLATERAW) err = D.deflateInit2(this.strm, level, 8, wb, memLevel, strategy);
        else err = I.inflateInit2(this.strm, wb);
        if (err !== Z_OK) return this.fail(err, "Init error");
        if (this.dictionary && (m === DEFLATE || m === DEFLATERAW)) D.deflateSetDictionary(this.strm, this.dictionary);
        if (this.dictionary && m === INFLATERAW) I.inflateSetDictionary(this.strm, this.dictionary);
      }
      isDeflate() { return this.mode === DEFLATE || this.mode === GZIP || this.mode === DEFLATERAW; }
      run(flush, input, inOff, inLen, out, outOff, outLen) {
        if (this.w) {
          const w = this.w, inp = input ? u8(input).subarray(inOff, inOff + inLen) : new Uint8Array(0), dst = u8(out).subarray(outOff, outOff + outLen);
          let err = w.inflate(flush, inp, dst, this.mode === GUNZIP || this.mode === UNZIP);
          if (this.mode !== INFLATERAW && err === Z_NEED_DICT && this.dictionary) {
            err = w.setDictionary(this.dictionary);
            if (err === Z_OK) err = w.inflate(flush, inp.subarray(inp.length - w.availIn), dst.subarray(dst.length - w.availOut), false);
            else if (err === -3) err = Z_NEED_DICT;
          }
          this.writeState[0] = w.availOut;
          this.writeState[1] = w.availIn;
          return this.check(err, flush);
        }
        const s = this.strm;
        s.input = input ? u8(input).subarray(inOff, inOff + inLen) : new Uint8Array(0);
        s.next_in = 0; s.avail_in = input ? inLen : 0;
        s.output = u8(out).subarray(outOff, outOff + outLen);
        s.next_out = 0; s.avail_out = outLen;
        let err;
        if (this.isDeflate()) err = D.deflate(s, flush);
        else {
          err = I.inflate(s, flush);
          if (this.mode !== INFLATERAW && err === Z_NEED_DICT && this.dictionary) {
            err = I.inflateSetDictionary(s, this.dictionary);
            if (err === Z_OK) err = I.inflate(s, flush);
            else if (err === -3) err = Z_NEED_DICT;
          }
          // Concatenated gzip members (node keeps going while the next byte is not padding).
          while (s.avail_in > 0 && (this.mode === GUNZIP || this.mode === UNZIP) && err === Z_STREAM_END && s.input[s.next_in] !== 0) {
            I.inflateReset(s);
            err = I.inflate(s, flush);
          }
        }
        this.writeState[0] = s.avail_out;
        this.writeState[1] = s.avail_in;
        return this.check(err, flush);
      }
      check(err, flush) {
        const s = this.w ? { avail_out: this.w.availOut, msg: this.w.msg } : this.strm;
        if (err === Z_OK || err === Z_STREAM_END) return null;
        if (err === Z_BUF_ERROR) return s.avail_out !== 0 && flush === Z_FINISH ? ["unexpected end of file", err] : null;
        if (err === Z_NEED_DICT) return [this.dictionary ? "Bad dictionary" : "Missing dictionary", err];
        return [s.msg || (pako(), messages[err]) || "Zlib error", err];
      }
      fail(err, msg) { this.onerror?.(msg, err, codes[err] ?? "Z_UNKNOWN"); }
      writeSync(flush, input, inOff, inLen, out, outOff, outLen) {
        const e = this.run(flush, input, inOff, inLen, out, outOff, outLen);
        if (e) this.onerror?.(e[0], e[1], codes[e[1]] ?? "Z_UNKNOWN");
      }
      write(flush, input, inOff, inLen, out, outOff, outLen) {
        this.pending = true;
        ctx.loop.ref();
        ctx.host.defer(() => {
          ctx.loop.refs--;
          ctx.loop.callback(() => {
            this.pending = false;
            if (this.closed) return;
            const e = this.run(flush, input, inOff, inLen, out, outOff, outLen);
            if (e) this.onerror?.(e[0], e[1], codes[e[1]] ?? "Z_UNKNOWN");
            else this.callback.call(this);
            if (this.closeAfter) this.close();
          });
        });
      }
      // zlib's deflateParams on pako's state (pako has none). node_zlib.cc's SetParams: deflate and deflate-raw only.
      params(level, strategy) {
        if (this.mode !== DEFLATE && this.mode !== DEFLATERAW) return;
        const s = this.strm.state, kind = (l) => (l === 0 ? 0 : l <= 3 ? 1 : 2);
        if (level === -1) level = 6;
        if (!(level >= 0 && level <= 9) || !(strategy >= 0 && strategy <= 4)) return this.fail(-2, "Failed to set parameters");
        // node flushed (Z_SYNC_FLUSH) first: a change of the compression function has nothing left to flush.
        if ((strategy !== s.strategy || kind(s.level) !== kind(level)) && s.last_flush !== -2) {
          if (D.deflate(this.strm, 5 /* Z_BLOCK */) === -2) return this.fail(-2, "Failed to set parameters");
          if (this.strm.avail_in || s.strstart - s.block_start + s.lookahead) return;
        }
        if (s.level !== level) {
          if (s.level === 0 && s.matches !== 0) {
            if (s.matches === 1) slideHash(s);
            else s.head.fill(0);
            s.matches = 0;
          }
          s.level = level;
          [s.good_match, s.max_lazy_match, s.nice_match, s.max_chain_length] = DEFLATE_CONFIG[level];
        }
        s.strategy = strategy;
      }
      reset() { if (this.w) this.w.reset(); else if (this.isDeflate()) D.deflateReset(this.strm); else I.inflateReset(this.strm); }
      close() {
        if (this.pending) { this.closeAfter = true; return; }
        if (this.closed) return;
        this.closed = true;
        if (this.w) this.w.end();
        else if (this.strm) { if (this.isDeflate()) D.deflateEnd(this.strm); else I.inflateEnd(this.strm); }
      }
      getAsyncId() { return (this._id ??= ids++); }
      asyncReset() {}
      getProviderType() { return 0; }
    }
    // The codec's instance, one per process (env.log2: brotli's encoder's fast_log.h).
    const codecs = {};
    const codec = (name) => {
      if (codecs[name] !== undefined) return codecs[name];
      const mod = ctx.host.wasmCodecs === false ? null : ctx.host.codecWasm?.(name);
      return (codecs[name] = mod ? new WebAssembly.Instance(mod, { env: { log2: Math.log2, log: Math.log } }).exports : null);
    };
    // BrotliEncoder / BrotliDecoder / ZstdCompress / ZstdDecompress (node_zlib.cc's CompressionStream): init, then
    // write / writeSync as Zlib's, errors through onerror; reset makes a new instance (ResetStream), as node's.
    const codecClass = (name, kind, zstd) => class {
      constructor() {
        const x = codec(name);
        if (!x) throw ctx.unsupported?.(name) ?? new Error(name + " is not supported in host mode");
        this.c = new CodecStream(x, kind); this.pending = false; this.closed = false;
      }
      init(params, ...rest) {
        // brotli: (params, writeState, callback); zstd: (params, pledgedSrcSize, writeState, callback, dictionary)
        const [pledged, writeState, callback, dict] = zstd ? rest : [undefined, ...rest];
        this.writeState = writeState; this.callback = callback;
        this.params = params; this.pledged = typeof pledged === "number" ? BigInt(pledged) : undefined; this.dict = dict ? Uint8Array.from(u8(dict)) : undefined;
        const e = this.c.init(params, this.pledged, this.dict);
        if (e) { this.onerror?.(...e); throw new (ctx.requireBuiltin("internal/errors").codes.ERR_ZLIB_INITIALIZATION_FAILED)(); }
      }
      run(flush, input, inOff, inLen, out, outOff, outLen) {
        const [availIn, availOut] = this.c.run(flush, input ? u8(input).subarray(inOff, inOff + inLen) : new Uint8Array(0), u8(out).subarray(outOff, outOff + outLen));
        this.writeState[0] = availOut; this.writeState[1] = availIn;
        return this.c.err();
      }
      writeSync(...a) { const e = this.run(...a); if (e) this.onerror?.(...e); }
      write(...a) {
        this.pending = true;
        ctx.loop.ref();
        ctx.host.defer(() => {
          ctx.loop.refs--;
          ctx.loop.callback(() => {
            this.pending = false;
            if (this.closed) return;
            const e = this.run(...a);
            if (e) this.onerror?.(...e); else this.callback.call(this);
            if (this.closeAfter) this.close();
          });
        });
      }
      params() {}
      reset() { const x = this.c.x; this.c.close(); this.c = new CodecStream(x, kind); const e = this.c.init(undefined, this.pledged, undefined); if (e) this.onerror?.(...e); }
      close() { if (this.pending) { this.closeAfter = true; return; } if (this.closed) return; this.closed = true; this.c.close(); }
      getAsyncId() { return (this._id ??= ids++); }
      asyncReset() {}
      getProviderType() { return 0; }
    };
    return {
      ...b, Zlib,
      BrotliEncoder: codecClass("brotli", "brotli-enc", false), BrotliDecoder: codecClass("brotli", "brotli-dec", false),
      ZstdCompress: codecClass("zstd", "zstd-c", true), ZstdDecompress: codecClass("zstd", "zstd-d", true),
      crc32: (data, value = 0) => { pako(); const bytes = typeof data === "string" ? new TextEncoder().encode(data) : u8(data); return crc(value, bytes, bytes.length, 0) >>> 0; },
    };
  },
});
