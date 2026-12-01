// internalBinding('serdes'): v8.Serializer / v8.Deserializer, V8's ValueSerializer wire format (version 15) in JS, so
// what v8.serialize writes in host mode reads in regular node and back (caches written by one, read by the other),
// and node's own users work: error_serdes (a worker thread's uncaught error), structured clone of host objects.
// The delegate methods are node's (lib/v8.js): _writeHostObject / _readHostObject (ArrayBufferViews, with
// _setTreatArrayBufferViewsAsHostObjects), _getDataCloneError, _getSharedArrayBufferId (unsupported: not here).
import { impls } from "./impls.js";

const VERSION = 15;
const T = Object.fromEntries([
  ["version", 0xff], ["padding", 0], ["undefined", 0x5f], ["null", 0x30], ["true", 0x54], ["false", 0x46],
  ["int32", 0x49], ["uint32", 0x55], ["double", 0x4e], ["bigint", 0x5a], ["utf8", 0x53], ["oneByte", 0x22], ["twoByte", 0x63],
  ["ref", 0x5e], ["object", 0x6f], ["endObject", 0x7b], ["dense", 0x41], ["endDense", 0x24], ["sparse", 0x61], ["endSparse", 0x40],
  ["date", 0x44], ["trueObject", 0x79], ["falseObject", 0x78], ["numberObject", 0x6e], ["bigintObject", 0x7a], ["stringObject", 0x73],
  ["regexp", 0x52], ["map", 0x3b], ["endMap", 0x3a], ["set", 0x27], ["endSet", 0x2c], ["arrayBuffer", 0x42], ["resizableArrayBuffer", 0x7e],
  ["transferred", 0x74], ["shared", 0x75], ["view", 0x56], ["host", 0x5c], ["hole", 0x2d], ["error", 0x72],
]);
const VIEW = [["b", Int8Array], ["B", Uint8Array], ["C", Uint8ClampedArray], ["w", Int16Array], ["W", Uint16Array], ["d", Int32Array], ["D", Uint32Array],
  ["f", Float32Array], ["F", Float64Array], ["q", BigInt64Array], ["Q", BigUint64Array], ["?", DataView], ...(globalThis.Float16Array ? [["h", globalThis.Float16Array]] : [])];
const ERRORS = { E: EvalError, R: RangeError, F: ReferenceError, S: SyntaxError, T: TypeError, U: URIError };
const REGEXP_FLAGS = "gimyusdv"; // g=1 i=2 m=4 y=8 u=16 s=32 (l=64 V8-only) d=128 v=256
const REGEXP_BITS = { g: 1, i: 2, m: 4, y: 8, u: 16, s: 32, d: 128, v: 256 };
const isIndex = (k) => /^(0|[1-9]\d*)$/.test(k) && Number(k) < 2 ** 32 - 1;
const toStringTag = (v) => Object.prototype.toString.call(v);

Object.assign(impls, {
  serdes: (ctx) => {
    const { Buffer } = ctx.requireBuiltin("buffer");
    class Serializer {
      constructor() {
        this.buf = new Uint8Array(64);
        this.len = 0;
        this.ids = new Map();
        this.nextId = 0;
        this.hostViews = false;
        this.transfers = new Map();
      }
      ensure(n) {
        if (this.len + n <= this.buf.length) return;
        const b = new Uint8Array(Math.max(this.buf.length * 2, this.len + n));
        b.set(this.buf.subarray(0, this.len));
        this.buf = b;
      }
      byte(b) { this.ensure(1); this.buf[this.len++] = b; }
      varint(n) {
        if (typeof n === "bigint") { do { let b = Number(n & 0x7fn); n >>= 7n; if (n) b |= 0x80; this.byte(b); } while (n); return; }
        do { let b = n % 128; n = Math.floor(n / 128); if (n) b |= 0x80; this.byte(b); } while (n);
      }
      zigzag(n) { this.varint(n >= 0 ? n * 2 : -n * 2 - 1); }
      doubleRaw(d) { this.ensure(8); new DataView(this.buf.buffer, this.len, 8).setFloat64(0, d, true); this.len += 8; }
      raw(u8) { this.ensure(u8.length); this.buf.set(u8, this.len); this.len += u8.length; }
      cloneError(message) {
        const E = typeof this._getDataCloneError === "function" ? this._getDataCloneError : Error;
        return new E(message);
      }
      string(s) {
        let one = true;
        for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 0xff) { one = false; break; }
        if (one) {
          this.byte(T.oneByte);
          this.varint(s.length);
          this.ensure(s.length);
          for (let i = 0; i < s.length; i++) this.buf[this.len++] = s.charCodeAt(i);
          return;
        }
        const bytes = s.length * 2;
        let vl = 1;
        for (let n = bytes; n >= 128; n = Math.floor(n / 128)) vl++;
        // V8 aligns two-byte strings: a padding byte when they would start at an odd offset.
        if ((this.len + 1 + vl) & 1) this.byte(T.padding);
        this.byte(T.twoByte);
        this.varint(bytes);
        this.ensure(bytes);
        for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); this.buf[this.len++] = c & 0xff; this.buf[this.len++] = c >> 8; }
      }
      number(n) {
        if (Number.isInteger(n) && n >= -(2 ** 30) && n < 2 ** 30 && !Object.is(n, -0)) { this.byte(T.int32); this.zigzag(n); }
        else { this.byte(T.double); this.doubleRaw(n); }
      }
      bigint(v) {
        const neg = v < 0n;
        let m = neg ? -v : v;
        const digits = [];
        while (m > 0n) { digits.push(m & 0xffffffffffffffffn); m >>= 64n; }
        this.varint(digits.length * 8 * 2 + (neg ? 1 : 0));
        this.ensure(digits.length * 8);
        for (const d of digits) { new DataView(this.buf.buffer, this.len, 8).setBigUint64(0, d, true); this.len += 8; }
      }
      key(k) { if (isIndex(k)) this.number(Number(k)); else this.string(k); }
      properties(o, keys) {
        let n = 0;
        for (const k of keys) {
          if (!Object.prototype.propertyIsEnumerable.call(o, k)) continue;
          this.key(k);
          this.value(o[k]);
          n++;
        }
        return n;
      }
      arrayBuffer(ab) {
        if (this.transfers.has(ab)) { this.byte(T.transferred); this.varint(this.transfers.get(ab)); return; }
        if (ab.resizable) { this.byte(T.resizableArrayBuffer); this.varint(ab.byteLength); this.varint(ab.maxByteLength); }
        else { this.byte(T.arrayBuffer); this.varint(ab.byteLength); }
        this.raw(new Uint8Array(ab));
      }
      value(v) {
        switch (typeof v) {
          case "undefined": return this.byte(T.undefined);
          case "boolean": return this.byte(v ? T.true : T.false);
          case "number": return this.number(v);
          case "bigint": this.byte(T.bigint); return this.bigint(v);
          case "string": return this.string(v);
          case "symbol": case "function": throw this.cloneError(String(typeof v === "function" ? v : v.toString()) + " could not be cloned.");
        }
        if (v === null) return this.byte(T.null);
        if (this.ids.has(v)) { this.byte(T.ref); return this.varint(this.ids.get(v)); }
        const tag = toStringTag(v);
        const isView = ArrayBuffer.isView(v);
        if (isView && this.hostViews) {
          this.ids.set(v, this.nextId++);
          this.byte(T.host);
          return this._writeHostObject(v);
        }
        if (tag === "[object SharedArrayBuffer]") {
          if (typeof this._getSharedArrayBufferId !== "function") throw this.cloneError("#<SharedArrayBuffer> could not be cloned.");
          this.ids.set(v, this.nextId++);
          this.byte(T.shared);
          return this.varint(this._getSharedArrayBufferId(v));
        }
        if (isView) {
          // Its buffer first (an object of its own), then the view on it.
          if (!this.ids.has(v.buffer)) { this.ids.set(v.buffer, this.nextId++); this.arrayBuffer(v.buffer); }
          else { this.byte(T.ref); this.varint(this.ids.get(v.buffer)); }
          this.ids.set(v, this.nextId++);
          this.byte(T.view);
          const sub = VIEW.find(([, C]) => v instanceof C)?.[0] ?? "?";
          this.byte(sub.charCodeAt(0));
          this.varint(v.byteOffset);
          this.varint(v.byteLength);
          return this.varint(0);
        }
        this.ids.set(v, this.nextId++);
        switch (tag) {
          case "[object ArrayBuffer]": return this.arrayBuffer(v);
          case "[object Date]": this.byte(T.date); return this.doubleRaw(v.getTime());
          case "[object RegExp]": {
            this.byte(T.regexp);
            this.string(v.source);
            let f = 0;
            for (const c of v.flags) f |= REGEXP_BITS[c] ?? 0;
            return this.varint(f);
          }
          case "[object Map]": {
            this.byte(T.map);
            let n = 0;
            for (const [k, x] of v) { this.value(k); this.value(x); n += 2; }
            this.byte(T.endMap);
            return this.varint(n);
          }
          case "[object Set]": {
            this.byte(T.set);
            let n = 0;
            for (const x of v) { this.value(x); n++; }
            this.byte(T.endSet);
            return this.varint(n);
          }
          case "[object Boolean]": return this.byte(v.valueOf() ? T.trueObject : T.falseObject);
          case "[object Number]": this.byte(T.numberObject); return this.doubleRaw(v.valueOf());
          case "[object BigInt]": this.byte(T.bigintObject); return this.bigint(v.valueOf());
          case "[object String]": this.byte(T.stringObject); return this.string(v.valueOf());
          case "[object Error]": {
            this.byte(T.error);
            const proto = Object.getPrototypeOf(v);
            for (const [t, C] of Object.entries(ERRORS)) if (proto === C.prototype) { this.byte(t.charCodeAt(0)); break; }
            const m = Object.getOwnPropertyDescriptor(v, "message");
            if (m && "value" in m) { this.byte(0x6d); this.string(String(m.value)); }
            const stack = v.stack;
            if (typeof stack === "string") { this.byte(0x73); this.string(stack); }
            const c = Object.getOwnPropertyDescriptor(v, "cause");
            if (c && "value" in c) { this.byte(0x63); this.value(c.value); }
            return this.byte(0x2e);
          }
        }
        if (Array.isArray(v)) {
          const len = v.length;
          let holes = false;
          for (let i = 0; i < len; i++) if (!(i in v)) { holes = true; break; }
          const extra = Object.keys(v).filter((k) => !isIndex(k));
          if (!holes) {
            this.byte(T.dense);
            this.varint(len);
            for (let i = 0; i < len; i++) this.value(v[i]);
            const n = this.properties(v, extra);
            this.byte(T.endDense);
            this.varint(n);
            return this.varint(len);
          }
          this.byte(T.sparse);
          this.varint(len);
          const n = this.properties(v, Object.keys(v));
          this.byte(T.endSparse);
          this.varint(n);
          return this.varint(len);
        }
        if (typeof v.then === "function" && tag === "[object Promise]") throw this.cloneError("#<Promise> could not be cloned.");
        if (tag !== "[object Object]" && tag !== "[object Arguments]" && !(Symbol.toStringTag in v)) throw this.cloneError("#<" + (v.constructor?.name ?? "Object") + "> could not be cloned.");
        this.byte(T.object);
        const n = this.properties(v, Object.keys(v));
        this.byte(T.endObject);
        this.varint(n);
      }
      writeHeader() { this.byte(T.version); this.varint(VERSION); }
      writeValue(v) { this.value(v); return true; }
      releaseBuffer() { const out = Buffer.from(this.buf.buffer, 0, this.len); this.buf = new Uint8Array(64); this.len = 0; return out; }
      transferArrayBuffer(id, ab) { this.transfers.set(ab, id); }
      writeUint32(n) { this.varint(n >>> 0); }
      writeUint64(hi, lo) { this.varint((BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0)); }
      writeDouble(d) { this.doubleRaw(d); }
      writeRawBytes(src) {
        if (!ArrayBuffer.isView(src)) throw new TypeError("source must be a TypedArray or a DataView");
        this.raw(new Uint8Array(src.buffer, src.byteOffset, src.byteLength));
      }
      _setTreatArrayBufferViewsAsHostObjects(on) { this.hostViews = !!on; }
      _writeHostObject() { throw this.cloneError("Unserializable host object"); }
    }

    class Deserializer {
      constructor(buffer) {
        if (!ArrayBuffer.isView(buffer)) throw new TypeError("buffer must be a TypedArray or a DataView");
        this.buffer = buffer;
        this.u8 = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
        this.pos = 0;
        this.version = 0;
        this.objects = [];
        this.transfers = new Map();
      }
      fail() { return new Error("Unable to deserialize cloned data."); }
      byte() { if (this.pos >= this.u8.length) throw this.fail(); return this.u8[this.pos++]; }
      peek() { return this.pos < this.u8.length ? this.u8[this.pos] : -1; }
      varint() { let n = 0, f = 1, b; do { b = this.byte(); n += (b & 0x7f) * f; f *= 128; } while (b & 0x80); return n; }
      varint64() { let n = 0n, s = 0n, b; do { b = this.byte(); n |= BigInt(b & 0x7f) << s; s += 7n; } while (b & 0x80); return n; }
      zigzag() { const n = this.varint(); return n % 2 ? -(n + 1) / 2 : n / 2; }
      doubleRaw() { if (this.pos + 8 > this.u8.length) throw this.fail(); const d = new DataView(this.u8.buffer, this.u8.byteOffset + this.pos, 8).getFloat64(0, true); this.pos += 8; return d; }
      take(n) { if (this.pos + n > this.u8.length) throw this.fail(); const b = this.u8.subarray(this.pos, this.pos + n); this.pos += n; return b; }
      bigint() {
        const bits = this.varint();
        const bytes = this.take(Math.floor(bits / 2));
        let v = 0n;
        for (let i = bytes.length - 1; i >= 0; i--) v = (v << 8n) | BigInt(bytes[i]);
        return bits & 1 ? -v : v;
      }
      oneByte() { const b = this.take(this.varint()); let s = ""; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode.apply(null, b.subarray(i, i + 8192)); return s; }
      twoByte() { const b = this.take(this.varint()); let s = ""; for (let i = 0; i + 1 < b.length; i += 2) s += String.fromCharCode(b[i] | (b[i + 1] << 8)); return s; }
      tag() { let t; do t = this.byte(); while (t === T.padding); return t; }
      add(o) { this.objects.push(o); return o; }
      props(o, end) {
        let n = 0;
        for (;;) {
          let t;
          do t = this.peek(); while (t === T.padding && ++this.pos);
          if (t === end) { this.pos++; return n; }
          const k = this.value();
          o[k] = this.value();
          n++;
        }
      }
      value() {
        const t = this.tag();
        switch (t) {
          case T.undefined: return undefined;
          case T.null: return null;
          case T.true: return true;
          case T.false: return false;
          case T.int32: return this.zigzag();
          case T.uint32: return this.varint();
          case T.double: return this.doubleRaw();
          case T.bigint: return this.bigint();
          case T.utf8: return new TextDecoder().decode(this.take(this.varint()));
          case T.oneByte: return this.oneByte();
          case T.twoByte: return this.twoByte();
          case T.ref: { const id = this.varint(); if (id >= this.objects.length) throw this.fail(); return this.objects[id]; }
          case T.object: { const o = this.add({}); this.props(o, T.endObject); this.varint(); return o; }
          case T.dense: {
            const len = this.varint();
            const a = this.add(new Array(len));
            for (let i = 0; i < len; i++) { if (this.peek() === T.hole) { this.pos++; continue; } a[i] = this.value(); }
            this.props(a, T.endDense);
            this.varint(); this.varint();
            return a;
          }
          case T.sparse: { const len = this.varint(); const a = this.add(new Array(len)); this.props(a, T.endSparse); this.varint(); this.varint(); return a; }
          case T.date: return this.add(new Date(this.doubleRaw()));
          case T.trueObject: return this.add(Object(true));
          case T.falseObject: return this.add(Object(false));
          case T.numberObject: return this.add(Object(this.doubleRaw()));
          case T.bigintObject: return this.add(Object(this.bigint()));
          case T.stringObject: return this.add(Object(this.readString()));
          case T.regexp: {
            const id = this.objects.length;
            this.objects.push(null);
            const src = this.readString(), bits = this.varint();
            const flags = [...REGEXP_FLAGS].filter((c) => bits & REGEXP_BITS[c]).join("");
            return (this.objects[id] = new RegExp(src, flags));
          }
          case T.map: {
            const m = this.add(new Map());
            while (this.peek() !== T.endMap) { const k = this.value(); m.set(k, this.value()); }
            this.pos++; this.varint();
            return m;
          }
          case T.set: {
            const s = this.add(new Set());
            while (this.peek() !== T.endSet) s.add(this.value());
            this.pos++; this.varint();
            return s;
          }
          case T.arrayBuffer: case T.resizableArrayBuffer: {
            const len = this.varint();
            const max = t === T.resizableArrayBuffer ? this.varint() : undefined;
            const ab = max === undefined ? new ArrayBuffer(len) : new ArrayBuffer(len, { maxByteLength: max });
            new Uint8Array(ab).set(this.take(len));
            this.add(ab);
            return this.peek() === T.view ? (this.pos++, this.view(ab)) : ab;
          }
          case T.transferred: {
            const ab = this.transfers.get(this.varint());
            if (!ab) throw this.fail();
            this.add(ab);
            return this.peek() === T.view ? (this.pos++, this.view(ab)) : ab;
          }
          case T.view: throw this.fail();
          case T.host: {
            const id = this.objects.length;
            this.objects.push(null);
            return (this.objects[id] = this._readHostObject());
          }
          case T.error: {
            const id = this.objects.length;
            this.objects.push(null);
            let C = Error, message, stack, cause, hasCause = false;
            for (;;) {
              const s = this.byte();
              if (ERRORS[String.fromCharCode(s)]) C = ERRORS[String.fromCharCode(s)];
              else if (s === 0x6d) message = this.readString();
              else if (s === 0x73) stack = this.readString();
              else if (s === 0x63) { hasCause = true; cause = this.value(); }
              else if (s === 0x2e) break;
              else throw this.fail();
            }
            const e = message === undefined ? new C() : new C(message);
            if (hasCause) Object.defineProperty(e, "cause", { value: cause, writable: true, configurable: true, enumerable: false });
            if (stack !== undefined) Object.defineProperty(e, "stack", { value: stack, writable: true, configurable: true, enumerable: false });
            else delete e.stack;
            return (this.objects[id] = e);
          }
          case T.shared: throw new Error("SharedArrayBuffer cannot be deserialized here");
          default: throw this.fail();
        }
      }
      readString() {
        const t = this.tag();
        if (t === T.oneByte) return this.oneByte();
        if (t === T.twoByte) return this.twoByte();
        if (t === T.utf8) return new TextDecoder().decode(this.take(this.varint()));
        throw this.fail();
      }
      view(ab) {
        const sub = String.fromCharCode(this.byte());
        const off = this.varint(), len = this.varint();
        if (this.version >= 14) this.varint();
        const C = VIEW.find(([c]) => c === sub)?.[1];
        if (!C) throw this.fail();
        const v = C === DataView ? new DataView(ab, off, len) : new C(ab, off, len / C.BYTES_PER_ELEMENT);
        return this.add(v);
      }
      readHeader() {
        if (this.peek() === T.version) { this.pos++; this.version = this.varint(); }
        if (this.version > VERSION) throw new Error("Unable to deserialize cloned data due to invalid or unsupported version.");
        return true;
      }
      readValue() { return this.value(); }
      getWireFormatVersion() { return this.version; }
      transferArrayBuffer(id, ab) { this.transfers.set(id, ab instanceof ArrayBuffer ? ab : ab.buffer); }
      readUint32() { return this.varint() >>> 0; }
      readUint64() { const n = this.varint64(); return [Number(n >> 32n) >>> 0, Number(n & 0xffffffffn) >>> 0]; }
      readDouble() { return this.doubleRaw(); }
      _readRawBytes(n) { const off = this.pos; this.take(n); return off; }
      _readHostObject() { throw new Error("Unable to deserialize cloned data."); }
    }
    return { Serializer, Deserializer };
  },
});
