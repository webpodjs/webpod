// internalBinding('serdes'): v8.Serializer / v8.Deserializer (node_serdes.cc) on a JS implementation of V8's
// ValueSerializer wire format, version 15 (v8/src/objects/value-serializer.cc), so v8.serialize / deserialize and
// child_process's 'advanced' IPC serialization are node's own code. The bytes are V8's for the same value, except
// where JS cannot see V8's representation: a string is written one-byte when all its chars fit (V8: when its
// representation is one-byte), an array densely when it has no holes (V8: when its elements are packed).
// Not here: Wasm modules and memories, shared structs, host objects other than ArrayBufferViews (none exist).
import { impls } from "./impls.js";

const VERSION = 15;
const TAG = {
  version: 0xff, padding: 0x00, verifyCount: 0x3f, hole: 0x2d, undefined: 0x5f, null: 0x30, true: 0x54, false: 0x46,
  int32: 0x49, uint32: 0x55, double: 0x4e, bigint: 0x5a, utf8: 0x53, oneByte: 0x22, twoByte: 0x63, ref: 0x5e,
  object: 0x6f, endObject: 0x7b, sparse: 0x61, endSparse: 0x40, dense: 0x41, endDense: 0x24, date: 0x44,
  trueObject: 0x79, falseObject: 0x78, numberObject: 0x6e, bigintObject: 0x7a, stringObject: 0x73, regexp: 0x52,
  map: 0x3b, endMap: 0x3a, set: 0x27, endSet: 0x2c, arrayBuffer: 0x42, resizableArrayBuffer: 0x7e,
  transfer: 0x74, view: 0x56, shared: 0x75, host: 0x5c, error: 0x72,
};
// ErrorTag: the prototype (none: Error.prototype), message, stack, cause, end.
const ERROR_PROTO = { EvalError: 0x45, RangeError: 0x52, ReferenceError: 0x46, SyntaxError: 0x53, TypeError: 0x54, URIError: 0x55 };
const ERR_MESSAGE = 0x6d, ERR_STACK = 0x73, ERR_CAUSE = 0x63, ERR_END = 0x2e;
// ArrayBufferViewTag
const VIEW_TAGS = { Int8Array: 0x62, Uint8Array: 0x42, Uint8ClampedArray: 0x43, Int16Array: 0x77, Uint16Array: 0x57, Int32Array: 0x64, Uint32Array: 0x44, Float16Array: 0x68, Float32Array: 0x66, Float64Array: 0x46, BigInt64Array: 0x71, BigUint64Array: 0x51 };
const VIEW_DATA = 0x3f;
// JSRegExp::Flags, in bit order
const REGEXP_FLAGS = "gimyuslvd".split("");
const REGEXP_BITS = { g: 0, i: 1, m: 2, y: 3, u: 4, s: 5, l: 6, d: 7, v: 8 };

const getter = (C, k) => Object.getOwnPropertyDescriptor(C.prototype, k).get;
// A brand check throws for every kind but its own: a TypeError, without a stack trace (most of its cost) when
// Error.stackTraceLimit can be set. A primitive is none of them.
const brand = (f) => (v) => {
  if (v === null || (typeof v !== "object" && typeof v !== "function")) return false;
  const limit = Error.stackTraceLimit;
  let set = false;
  try { Error.stackTraceLimit = 0; set = true; } catch {}
  try { f(v); return true; } catch { return false; } finally { if (set) Error.stackTraceLimit = limit; }
};
const typedArrayTag = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Int8Array.prototype), Symbol.toStringTag).get;
const abLength = getter(ArrayBuffer, "byteLength");
const isArrayBuffer = brand((v) => abLength.call(v));
const sabLength = typeof SharedArrayBuffer === "function" ? getter(SharedArrayBuffer, "byteLength") : null;
const isShared = sabLength ? brand((v) => sabLength.call(v)) : () => false;
const isDate = brand((v) => Date.prototype.getTime.call(v));
const isRegExp = brand((v) => getter(RegExp, "source").call(v));
const isMap = brand((v) => Map.prototype.has.call(v));
const isSet = brand((v) => Set.prototype.has.call(v));
const boxed = [
  [brand((v) => Number.prototype.valueOf.call(v)), "number"], [brand((v) => String.prototype.valueOf.call(v)), "string"],
  [brand((v) => Boolean.prototype.valueOf.call(v)), "boolean"], [brand((v) => BigInt.prototype.valueOf.call(v)), "bigint"],
  [brand((v) => Symbol.prototype.valueOf.call(v)), "symbol"],
];
const isError = (v) => (typeof Error.isError === "function" ? Error.isError(v) : v instanceof Error || Object.prototype.toString.call(v) === "[object Error]");
// Receivers V8 has no serialization for (DataCloneError).
const unclonable = [
  brand((v) => WeakMap.prototype.has.call(v, {})), brand((v) => WeakSet.prototype.has.call(v, {})),
  typeof WeakRef === "function" ? brand((v) => WeakRef.prototype.deref.call(v)) : () => false,
  typeof FinalizationRegistry === "function" ? brand((v) => FinalizationRegistry.prototype.unregister.call(v, {})) : () => false,
  (v) => ["Promise", "Arguments", "Generator", "AsyncGenerator", "Map Iterator", "Set Iterator", "Array Iterator", "String Iterator", "RegExp String Iterator", "Module"].includes(Object.prototype.toString.call(v).slice(8, -1)),
  // WebAssembly objects (v8 writes a Module or a shared Memory only through a delegate node's Serializer lacks): a
  // worker_threads message with one goes as the realm's structured clone (impl-messaging.js), as napi-rs's wasm
  // threads' "load" ({ wasmModule, wasmMemory }) must.
  (v) => Object.prototype.toString.call(v).startsWith("[object WebAssembly."),
];
const INDEX = /^(?:0|[1-9]\d*)$/;
const isIndex = (k) => INDEX.test(k) && Number(k) <= 2 ** 32 - 2;
const describe = (v) => {
  if (typeof v === "symbol") return v.toString();
  if (typeof v === "function") { try { return Function.prototype.toString.call(v); } catch { return "function"; } }
  let name = "Object";
  try { for (let p = Object.getPrototypeOf(v); p; p = Object.getPrototypeOf(p)) { const c = Object.getOwnPropertyDescriptor(p, "constructor")?.value; if (typeof c === "function" && c.name) { name = c.name; break; } } } catch {}
  return "#<" + name + ">";
};
const latin1 = new TextDecoder("latin1"), utf16 = new TextDecoder("utf-16le"), utf8 = new TextDecoder("utf-8");
const te = new TextEncoder();
//: an ASCII string written by TextEncoder in one pass, others' chars copied with a typed array (two JS loops over
// a 32 KB string's chars took 110 to 250 µs: worker_threads messages).
const NOT_ONE_BYTE = /[^\x00-\xff]/;
const littleEndian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
/**
 * A one-byte string's chars, ISO-8859-1 as V8's are: TextDecoder's "latin1" is windows-1252 (WHATWG Encoding), whose
 * 0x80 to 0x9F are other chars (0x80 "€", 0x85 "…"): those bytes' own codes then. A short one's codes at once (a call of
 * TextDecoder costs more); a long one's bytes looked at four at a time, a byte by itself where one of them has its top bit.
 */
const decodeOneByte = (b) => {
  if (b.length <= 64) return String.fromCharCode.apply(null, b);
  // (a Uint32Array at an offset not a multiple of 4 throws, of no words too)
  const n4 = b.byteOffset % 4 === 0 ? b.length >> 2 : 0, words = n4 ? new Uint32Array(b.buffer, b.byteOffset, n4) : null;
  for (let w = 0; w < n4; w++) if (words[w] & 0x80808080) for (let i = 4 * w; i < 4 * w + 4; i++) if ((b[i] & 0xe0) === 0x80) return fromCodes(b);
  for (let i = 4 * n4; i < b.length; i++) if ((b[i] & 0xe0) === 0x80) return fromCodes(b);
  return latin1.decode(b);
};
const fromCodes = (u) => {
  let out = "";
  for (let i = 0; i < u.length; i += 8192) out += String.fromCharCode.apply(null, u.subarray(i, i + 8192));
  return out;
};
/** A two-byte string's UTF-16 code units as they are (TextDecoder's "utf-16le" makes a lone surrogate U+FFFD). */
const decodeTwoByte = (b) => {
  const s = utf16.decode(b);
  return s.includes("\ufffd") ? fromCodes(littleEndian ? new Uint16Array(b.buffer, b.byteOffset, b.length / 2) : Uint16Array.from({ length: b.length / 2 }, (_, i) => b[2 * i] | (b[2 * i + 1] << 8))) : s;
};

/** The Serializer and Deserializer classes; toBuffer turns released bytes into the realm's Buffer. */
export function makeSerdes(toBuffer) {
  class Serializer {
    #buf = new Uint8Array(64);
    #len = 0;
    #ids = new Map();
    #nextId = 0;
    #transfers = new Map();
    #viewsAsHost = false;

    #reserve(n) {
      if (this.#len + n <= this.#buf.length) return;
      const b = new Uint8Array(Math.max(this.#buf.length * 2, this.#len + n));
      b.set(this.#buf.subarray(0, this.#len));
      this.#buf = b;
    }
    #byte(b) { this.#reserve(1); this.#buf[this.#len++] = b; }
    #varint(n) {
      // n: a non-negative number or bigint (up to 64 bits)
      if (typeof n === "bigint") { do { let b = Number(n & 0x7fn); n >>= 7n; if (n) b |= 0x80; this.#byte(b); } while (n); return; }
      do { let b = n % 128; n = Math.floor(n / 128); if (n) b |= 0x80; this.#byte(b); } while (n);
    }
    #raw(bytes) { this.#reserve(bytes.length); this.#buf.set(bytes, this.#len); this.#len += bytes.length; }
    #double(d) { const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, d, true); this.#raw(b); }
    #cloneError(v) {
      const message = describe(v) + " could not be cloned.";
      const f = this._getDataCloneError;
      return typeof f === "function" ? f.call(this, message) : new Error(message);
    }

    writeHeader() { this.#byte(TAG.version); this.#varint(VERSION); }
    writeValue(v) { this.#object(v); return true; }
    releaseBuffer() {
      const out = this.#buf.slice(0, this.#len);
      this.#buf = new Uint8Array(64);
      this.#len = 0;
      return toBuffer(out);
    }
    transferArrayBuffer(id, ab) { this.#transfers.set(ab, id >>> 0); }
    writeUint32(n) { this.#varint(n >>> 0); }
    writeUint64(hi, lo) { this.#varint((BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0)); }
    writeDouble(d) { this.#double(Number(d)); }
    writeRawBytes(source) {
      if (!ArrayBuffer.isView(source)) throw new TypeError("source must be a TypedArray or a DataView");
      this.#raw(new Uint8Array(source.buffer, source.byteOffset, source.byteLength));
    }
    _setTreatArrayBufferViewsAsHostObjects(on) { this.#viewsAsHost = !!on; }

    #object(v) {
      switch (typeof v) {
        case "undefined": return this.#byte(TAG.undefined);
        case "boolean": return this.#byte(v ? TAG.true : TAG.false);
        case "number": return this.#number(v);
        case "bigint": this.#byte(TAG.bigint); return this.#bigint(v);
        case "string": return this.#string(v);
        case "symbol": case "function": throw this.#cloneError(v);
      }
      if (v === null) return this.#byte(TAG.null);
      // A view not written yet is preceded by its buffer (which takes the id before the view's).
      if (ArrayBuffer.isView(v) && !this.#viewsAsHost && !this.#ids.has(v)) this.#receiver(v.buffer);
      this.#receiver(v);
    }
    #number(n) {
      if (Number.isInteger(n) && n >= -(2 ** 31) && n < 2 ** 31 && !Object.is(n, -0)) {
        this.#byte(TAG.int32);
        return this.#varint(((n << 1) ^ (n >> 31)) >>> 0);
      }
      this.#byte(TAG.double);
      this.#double(n);
    }
    #bigint(n) {
      const neg = n < 0n;
      let m = neg ? -n : n;
      const digits = [];
      while (m) { digits.push(m & 0xffffffffffffffffn); m >>= 64n; }
      this.#varint((digits.length * 8 * 2) | (neg ? 1 : 0));
      const b = new Uint8Array(digits.length * 8), dv = new DataView(b.buffer);
      digits.forEach((d, i) => dv.setBigUint64(i * 8, d, true));
      this.#raw(b);
    }
    #string(s) {
      const length = s.length, start = this.#len;
      this.#byte(TAG.oneByte);
      this.#varint(length);
      this.#reserve(length);
      let buf = this.#buf, at = this.#len;
      if (length <= 64) {
        // Short (keys, paths): a loop, which TextEncoder's call costs more than.
        let i = 0;
        for (; i < length; i++) { const c = s.charCodeAt(i); if (c > 0xff) break; buf[at + i] = c; }
        if (i === length) { this.#len = at + length; return; }
      } else {
        // ASCII: as many UTF-8 bytes as chars; a char past 0x7F stops it short (it takes two or more).
        const r = te.encodeInto(s, buf.subarray(at, at + length));
        if (r.read === length && r.written === length) { this.#len = at + length; return; }
      }
      if (length > 64 && !NOT_ONE_BYTE.test(s)) {
        for (let i = 0; i < length; i++) buf[at + i] = s.charCodeAt(i);
        this.#len = at + length;
        return;
      }
      this.#len = start;
      const bytes = length * 2;
      let n = 1;
      for (let x = bytes; x >= 128; x = Math.floor(x / 128)) n++;
      // The reader expects two-byte strings aligned.
      if ((this.#len + 1 + n) & 1) this.#byte(TAG.padding);
      this.#byte(TAG.twoByte);
      this.#varint(bytes);
      this.#reserve(bytes);
      buf = this.#buf; at = this.#len;
      if (littleEndian && (buf.byteOffset + at) % 2 === 0) {
        const u16 = new Uint16Array(buf.buffer, buf.byteOffset + at, length);
        for (let i = 0; i < length; i++) u16[i] = s.charCodeAt(i);
      } else for (let i = 0; i < length; i++) { const c = s.charCodeAt(i); buf[at + 2 * i] = c & 0xff; buf[at + 2 * i + 1] = c >> 8; }
      this.#len = at + bytes;
    }
    #receiver(v) {
      const seen = this.#ids.get(v);
      if (seen !== undefined) { this.#byte(TAG.ref); return this.#varint(seen); }
      this.#ids.set(v, this.#nextId++);
      if (Array.isArray(v)) return this.#array(v);
      if (ArrayBuffer.isView(v)) return this.#view(v);
      // A plain object (the common case: a worker_threads message's envelope) without the brand checks below, each
      // of which throws for it (napi-rs's / pnpm's wasm threads post one per system call: most of their time).
      // Arguments, module namespaces and errors have another tag; a Map or a Set whose prototype was made
      // Object.prototype is what this gets wrong.
      const proto = Object.getPrototypeOf(v);
      if ((proto === Object.prototype || proto === null) && Object.prototype.toString.call(v) === "[object Object]") return this.#plain(v);
      return this.#branded(v);
    }
    #branded(v) {
      // ArrayBuffer's byteLength getter throws for a SharedArrayBuffer (a message's usual one) with a message of its
      // receiver: the tag says which of the two to check.
      const tag = Object.prototype.toString.call(v);
      if (tag !== "[object SharedArrayBuffer]" && isArrayBuffer(v)) return this.#arrayBuffer(v);
      if (isShared(v)) {
        const f = this._getSharedArrayBufferId;
        if (typeof f !== "function") throw this.#cloneError(v);
        this.#byte(TAG.shared);
        return this.#varint(f.call(this, v) >>> 0);
      }
      if (isDate(v)) { this.#byte(TAG.date); return this.#double(Date.prototype.getTime.call(v)); }
      if (isRegExp(v)) {
        this.#byte(TAG.regexp);
        this.#string(getter(RegExp, "source").call(v));
        let flags = 0;
        for (const f of getter(RegExp, "flags").call(v)) if (f in REGEXP_BITS) flags |= 1 << REGEXP_BITS[f];
        return this.#varint(flags);
      }
      if (isMap(v)) {
        const entries = [...Map.prototype.entries.call(v)];
        this.#byte(TAG.map);
        for (const [k, x] of entries) { this.#object(k); this.#object(x); }
        this.#byte(TAG.endMap);
        return this.#varint(entries.length * 2);
      }
      if (isSet(v)) {
        const values = [...Set.prototype.values.call(v)];
        this.#byte(TAG.set);
        for (const x of values) this.#object(x);
        this.#byte(TAG.endSet);
        return this.#varint(values.length);
      }
      for (const [is, kind] of boxed) {
        if (!is(v)) continue;
        if (kind === "number") { this.#byte(TAG.numberObject); return this.#double(Number.prototype.valueOf.call(v)); }
        if (kind === "boolean") return this.#byte(Boolean.prototype.valueOf.call(v) ? TAG.trueObject : TAG.falseObject);
        if (kind === "bigint") { this.#byte(TAG.bigintObject); return this.#bigint(BigInt.prototype.valueOf.call(v)); }
        if (kind === "string") { this.#byte(TAG.stringObject); return this.#string(String.prototype.valueOf.call(v)); }
        throw this.#cloneError(v);
      }
      if (isError(v)) return this.#error(v);
      if (typeof v === "function" || unclonable.some((t) => t(v))) throw this.#cloneError(v);
      this.#plain(v);
    }
    #plain(v) {
      this.#byte(TAG.object);
      const n = this.#properties(v, Object.keys(v));
      this.#byte(TAG.endObject);
      this.#varint(n);
    }
    #properties(v, keys) {
      let n = 0;
      for (const k of keys) {
        const x = v[k];
        // A getter may have deleted it.
        if (!Object.prototype.hasOwnProperty.call(v, k)) continue;
        if (isIndex(k)) this.#number(Number(k));
        else this.#string(k);
        this.#object(x);
        n++;
      }
      return n;
    }
    #array(a) {
      const length = a.length;
      let dense = true;
      for (let i = 0; i < length; i++) if (!(i in a)) { dense = false; break; }
      if (dense) {
        this.#byte(TAG.dense);
        this.#varint(length);
        for (let i = 0; i < length; i++) {
          if (!Object.prototype.hasOwnProperty.call(a, i)) { this.#byte(TAG.hole); continue; }
          this.#object(a[i]);
        }
        const n = this.#properties(a, Object.keys(a).filter((k) => !isIndex(k)));
        this.#byte(TAG.endDense);
        this.#varint(n);
        return this.#varint(length);
      }
      this.#byte(TAG.sparse);
      this.#varint(length);
      const n = this.#properties(a, Object.keys(a));
      this.#byte(TAG.endSparse);
      this.#varint(n);
      this.#varint(length);
    }
    #arrayBuffer(ab) {
      const id = this.#transfers.get(ab);
      if (id !== undefined) { this.#byte(TAG.transfer); return this.#varint(id); }
      if (ab.detached) throw this.#cloneError(ab);
      if (ab.resizable) {
        this.#byte(TAG.resizableArrayBuffer);
        this.#varint(ab.byteLength);
        this.#varint(ab.maxByteLength);
      } else {
        this.#byte(TAG.arrayBuffer);
        this.#varint(ab.byteLength);
      }
      this.#raw(new Uint8Array(ab));
    }
    #view(v) {
      if (this.#viewsAsHost) {
        const f = this._writeHostObject;
        if (typeof f !== "function") throw this.#cloneError(v);
        this.#byte(TAG.host);
        f.call(this, v);
        return;
      }
      const name = typedArrayTag.call(v);
      this.#byte(TAG.view);
      this.#byte(name === undefined ? VIEW_DATA : VIEW_TAGS[name]);
      this.#varint(v.byteOffset);
      this.#varint(v.byteLength);
      this.#varint(v.buffer.resizable ? 2 : 0);
    }
    #error(e) {
      const message = Object.getOwnPropertyDescriptor(e, "message");
      const cause = Object.getOwnPropertyDescriptor(e, "cause");
      this.#byte(TAG.error);
      const proto = ERROR_PROTO[String(e.name)];
      if (proto) this.#varint(proto);
      if (message && "value" in message) { this.#varint(ERR_MESSAGE); this.#string(String(message.value)); }
      const stack = e.stack;
      if (typeof stack === "string") { this.#varint(ERR_STACK); this.#string(stack); }
      if (cause && "value" in cause) { this.#varint(ERR_CAUSE); this.#object(cause.value); }
      this.#varint(ERR_END);
    }
  }

  const failed = () => new Error("Unable to deserialize cloned data.");
  class Deserializer {
    #bytes;
    #pos = 0;
    #version = 0;
    #ids = new Map();
    #nextId = 0;
    #transfers = new Map();

    constructor(buffer) {
      if (!ArrayBuffer.isView(buffer)) throw new TypeError("buffer must be a TypedArray or a DataView");
      this.buffer = buffer;
      this.#bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    }
    readHeader() {
      if (this.#bytes[this.#pos] === TAG.version) {
        this.#pos++;
        this.#version = this.#varint();
      }
      // V8 reads versions 13 to its own (no header: version 0).
      if (this.#version < 13 || this.#version > VERSION) throw new Error("Unable to deserialize cloned data due to invalid or unsupported version.");
      return true;
    }
    getWireFormatVersion() { return this.#version; }
    readValue() {
      const v = this.#object();
      return v;
    }
    readUint32() { return Number(this.#varint64() & 0xffffffffn); }
    readUint64() { const n = this.#varint64(); return [Number(n >> 32n), Number(n & 0xffffffffn)]; }
    readDouble() { return this.#double(); }
    _readRawBytes(length) {
      const at = this.#pos;
      if (length < 0 || at + length > this.#bytes.length) throw failed();
      this.#pos += length;
      return at;
    }
    transferArrayBuffer(id, ab) { this.#transfers.set(id >>> 0, ab); }

    #byte() { if (this.#pos >= this.#bytes.length) throw failed(); return this.#bytes[this.#pos++]; }
    // In Numbers up to seven bytes (49 bits: lengths, ids, counts), else as BigInt.
    #varint() {
      const at = this.#pos, bytes = this.#bytes;
      let n = 0, mul = 1;
      for (let i = 0; i < 7; i++) {
        if (this.#pos >= bytes.length) throw failed();
        const b = bytes[this.#pos++];
        n += (b & 0x7f) * mul;
        if (!(b & 0x80)) return n;
        mul *= 128;
      }
      this.#pos = at;
      return Number(this.#varint64());
    }
    #varint64() {
      let n = 0n, shift = 0n;
      for (;;) {
        const b = this.#byte();
        n |= BigInt(b & 0x7f) << shift;
        if (!(b & 0x80)) return n;
        shift += 7n;
      }
    }
    #double() {
      if (this.#pos + 8 > this.#bytes.length) throw failed();
      const d = new DataView(this.#bytes.buffer, this.#bytes.byteOffset + this.#pos, 8).getFloat64(0, true);
      this.#pos += 8;
      return d;
    }
    #rawCopy(n) {
      if (this.#pos + n > this.#bytes.length) throw failed();
      const b = this.#bytes.slice(this.#pos, this.#pos + n);
      this.#pos += n;
      return b;
    }
    #tag() { let t; do t = this.#byte(); while (t === TAG.padding); return t; }
    #peek() { let p = this.#pos; while (p < this.#bytes.length && this.#bytes[p] === TAG.padding) p++; return p < this.#bytes.length ? this.#bytes[p] : -1; }
    #consume(t) { if (this.#tag() !== t) throw failed(); }
    #id() { return this.#nextId++; }
    #add(id, v) { this.#ids.set(id, v); return v; }

    #object() {
      let v = this.#inner();
      // An ArrayBuffer (or a SharedArrayBuffer) may be followed by a view of it; the brand check, which throws for
      // every other value, only then.
      if (typeof v === "object" && v !== null && this.#peek() === TAG.view && (v instanceof ArrayBuffer || isShared(v))) { this.#consume(TAG.view); v = this.#view(v); }
      return v;
    }
    #stringOf(t) {
      const n = this.#varint();
      const b = this.#rawCopy(n);
      if (t === TAG.oneByte) return decodeOneByte(b);
      if (t === TAG.twoByte) { if (n & 1) throw failed(); return decodeTwoByte(b); }
      return utf8.decode(b);
    }
    #string() {
      const t = this.#tag();
      if (t !== TAG.oneByte && t !== TAG.twoByte && t !== TAG.utf8) throw failed();
      return this.#stringOf(t);
    }
    #bigint() {
      const bits = this.#varint();
      const bytes = bits >>> 1, b = this.#rawCopy(bytes);
      let n = 0n;
      for (let i = bytes - 1; i >= 0; i--) n = (n << 8n) | BigInt(b[i]);
      return bits & 1 ? -n : n;
    }
    #inner() {
      const t = this.#tag();
      switch (t) {
        case TAG.verifyCount: this.#varint(); return this.#inner();
        case TAG.undefined: return undefined;
        case TAG.null: return null;
        case TAG.true: return true;
        case TAG.false: return false;
        case TAG.int32: { const z = this.#varint() >>> 0; return (z >>> 1) ^ -(z & 1); }
        case TAG.uint32: return this.#varint() >>> 0;
        case TAG.double: return this.#double();
        case TAG.bigint: return this.#bigint();
        case TAG.oneByte: case TAG.twoByte: case TAG.utf8: return this.#stringOf(t);
        case TAG.ref: {
          const id = this.#varint();
          if (!this.#ids.has(id)) throw failed();
          return this.#ids.get(id);
        }
        case TAG.object: {
          const o = this.#add(this.#id(), {});
          const n = this.#props(o, TAG.endObject);
          if (this.#varint() !== n) throw failed();
          return o;
        }
        case TAG.sparse: {
          const length = this.#varint();
          const a = this.#add(this.#id(), new Array(length));
          const n = this.#props(a, TAG.endSparse);
          if (this.#varint() !== n || this.#varint() !== length) throw failed();
          return a;
        }
        case TAG.dense: {
          const length = this.#varint();
          const a = this.#add(this.#id(), new Array(length));
          for (let i = 0; i < length; i++) {
            if (this.#peek() === TAG.hole) { this.#consume(TAG.hole); continue; }
            a[i] = this.#object();
          }
          const n = this.#props(a, TAG.endDense);
          if (this.#varint() !== n || this.#varint() !== length) throw failed();
          return a;
        }
        case TAG.date: { const id = this.#id(); return this.#add(id, new Date(this.#double())); }
        case TAG.trueObject: return this.#add(this.#id(), Object(true));
        case TAG.falseObject: return this.#add(this.#id(), Object(false));
        case TAG.numberObject: { const id = this.#id(); return this.#add(id, Object(this.#double())); }
        case TAG.bigintObject: { const id = this.#id(); return this.#add(id, Object(this.#bigint())); }
        case TAG.stringObject: { const id = this.#id(); return this.#add(id, Object(this.#string())); }
        case TAG.regexp: {
          const id = this.#id();
          const source = this.#string(), bits = this.#varint();
          let flags = "";
          for (const f of "dgimsuvy") if (f !== "l" && bits & (1 << REGEXP_BITS[f])) flags += f;
          try { return this.#add(id, new RegExp(source, flags)); } catch { throw failed(); }
        }
        case TAG.map: {
          const m = this.#add(this.#id(), new Map());
          let n = 0;
          while (this.#peek() !== TAG.endMap) { const k = this.#object(); m.set(k, this.#object()); n += 2; }
          this.#consume(TAG.endMap);
          if (this.#varint() !== n) throw failed();
          return m;
        }
        case TAG.set: {
          const s = this.#add(this.#id(), new Set());
          let n = 0;
          while (this.#peek() !== TAG.endSet) { s.add(this.#object()); n++; }
          this.#consume(TAG.endSet);
          if (this.#varint() !== n) throw failed();
          return s;
        }
        case TAG.arrayBuffer: {
          const id = this.#id(), n = this.#varint();
          return this.#add(id, this.#rawCopy(n).buffer);
        }
        case TAG.resizableArrayBuffer: {
          const id = this.#id(), n = this.#varint(), max = this.#varint();
          if (n > max) throw failed();
          const ab = new ArrayBuffer(n, { maxByteLength: max });
          new Uint8Array(ab).set(this.#rawCopy(n));
          return this.#add(id, ab);
        }
        case TAG.transfer: case TAG.shared: {
          const id = this.#id(), key = this.#varint();
          if (!this.#transfers.has(key)) throw failed();
          return this.#add(id, this.#transfers.get(key));
        }
        case TAG.host: {
          const id = this.#id();
          const f = this._readHostObject;
          if (typeof f !== "function") throw failed();
          const v = f.call(this);
          if (v === null || typeof v !== "object") throw new TypeError("readHostObject must return an object");
          return this.#add(id, v);
        }
        case TAG.error: return this.#error();
        default: throw failed();
      }
    }
    #props(o, end) {
      let n = 0;
      while (this.#peek() !== end) {
        const k = this.#object();
        if (typeof k !== "string" && typeof k !== "number") throw failed();
        const v = this.#object();
        Object.defineProperty(o, k, { value: v, writable: true, enumerable: true, configurable: true });
        n++;
      }
      this.#consume(end);
      return n;
    }
    #view(buffer) {
      const sub = this.#byte(), offset = this.#varint(), length = this.#varint();
      if (this.#version >= 14) this.#varint();
      const id = this.#id();
      if (offset + length > buffer.byteLength) throw failed();
      if (sub === VIEW_DATA) return this.#add(id, new DataView(buffer, offset, length));
      const name = Object.keys(VIEW_TAGS).find((k) => VIEW_TAGS[k] === sub);
      const C = name && globalThis[name];
      if (!C || length % C.BYTES_PER_ELEMENT) throw failed();
      return this.#add(id, new C(buffer, offset, length / C.BYTES_PER_ELEMENT));
    }
    #error() {
      const id = this.#id();
      let proto = Error.prototype, message, stack, cause, hasCause = false;
      for (;;) {
        const t = this.#varint();
        if (t === ERR_END) break;
        if (t === ERR_MESSAGE) message = this.#string();
        else if (t === ERR_STACK) stack = this.#string();
        else if (t === ERR_CAUSE) { cause = this.#object(); hasCause = true; }
        else {
          const name = Object.keys(ERROR_PROTO).find((k) => ERROR_PROTO[k] === t);
          if (!name) throw failed();
          proto = globalThis[name].prototype;
        }
      }
      const e = new Error();
      Object.setPrototypeOf(e, proto);
      if (message !== undefined) Object.defineProperty(e, "message", { value: message, writable: true, enumerable: false, configurable: true });
      if (hasCause) Object.defineProperty(e, "cause", { value: cause, writable: true, enumerable: false, configurable: true });
      Object.defineProperty(e, "stack", { value: stack, writable: true, enumerable: false, configurable: true });
      return this.#add(id, e);
    }
  }
  return { Serializer, Deserializer };
}

Object.assign(impls, {
  serdes: (ctx) => makeSerdes((bytes) => { const B = ctx.requireBuiltin("buffer").Buffer; return B.from(bytes.buffer, bytes.byteOffset, bytes.byteLength); }),
  // child_process' advanced serialization (node_ipc_serdes.cc): v8's serializer, a typed array or Buffer as v8's
  // DefaultSerializer writes it (host object tag 0), another host object as a plain copy of its own properties (tag 1);
  // the message after 4 bytes of its length (big-endian).
  ipc_serdes: (ctx) => {
    const v8 = ctx.requireBuiltin("v8"), { isArrayBufferView } = ctx.requireBuiltin("internal/util/types");
    const kArrayBufferViewTag = 0, kNotArrayBufferViewTag = 1;
    class IpcSerializer extends v8.DefaultSerializer {
      _writeHostObject(object) {
        if (isArrayBufferView(object)) { this.writeUint32(kArrayBufferViewTag); return super._writeHostObject(object); }
        this.writeUint32(kNotArrayBufferViewTag);
        const copy = {};
        for (const k of Object.getOwnPropertyNames(object)) copy[k] = object[k];
        this.writeValue(copy);
      }
    }
    class IpcDeserializer extends v8.DefaultDeserializer {
      _readHostObject() {
        const tag = this.readUint32();
        if (tag === kArrayBufferViewTag) return super._readHostObject();
        if (tag !== kNotArrayBufferViewTag) throw new (ctx.requireBuiltin("internal/errors").codes.ERR_INVALID_STATE)("Invalid host object tag");
        const value = this.readValue();
        if (value === null || typeof value !== "object") throw new (ctx.requireBuiltin("internal/errors").codes.ERR_INVALID_STATE)("Host object must be an object");
        return value;
      }
    }
    return {
      serialize: (message) => {
        const ser = new IpcSerializer();
        ser.writeRawBytes(new Uint8Array(4));
        ser.writeHeader();
        ser.writeValue(message);
        const out = ser.releaseBuffer(), n = out.length - 4;
        out.set([(n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255], 0);
        return out;
      },
      deserialize: (bytes) => { const d = new IpcDeserializer(bytes); d.readHeader(); return d.readValue(); },
    };
  },
});
