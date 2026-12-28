// internalBinding('buffer') (node_buffer.cc semantics).
import { impls, unshared, encodeInto } from "./impls.js";
const te = new TextEncoder();
const utf8d = new TextDecoder("utf-8");
const u16d = new TextDecoder("utf-16le");
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64U = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const B64REV = new Int16Array(256).fill(-1);
for (let i = 0; i < 64; i++) { B64REV[B64.charCodeAt(i)] = i; B64REV[B64U.charCodeAt(i)] = i; }
const u8 = (v) => (v instanceof Uint8Array ? v : new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
export function latin1(bytes, s = 0, e = bytes.length) { let out = ""; for (let i = s; i < e; i += 8192) out += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(e, i + 8192))); return out; }
export function b64encode(bytes, url) {
  const A = url ? B64U : B64; let out = "", i = 0;
  for (; i + 2 < bytes.length; i += 3) { const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2]; out += A[n >> 18] + A[(n >> 12) & 63] + A[(n >> 6) & 63] + A[n & 63]; }
  if (i < bytes.length) { const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8); out += A[n >> 18] + A[(n >> 12) & 63] + (i + 1 < bytes.length ? A[(n >> 6) & 63] : url ? "" : "=") + (url ? "" : "="); }
  return out;
}
/** Lenient base64/base64url decode as node does (skips characters outside the alphabet, stops at '='). */
export function b64decode(str) {
  const out = new Uint8Array(((str.length + 3) >> 2) * 3); let n = 0, acc = 0, bits = 0;
  for (let i = 0; i < str.length; i++) { const c = str.charCodeAt(i); if (c === 61) break; const v = c < 256 ? B64REV[c] : -1; if (v < 0) continue; acc = (acc << 6) | v; bits += 6; if (bits >= 8) { bits -= 8; out[n++] = (acc >> bits) & 255; } }
  return out.subarray(0, n);
}
export function hexdecode(str) { const out = new Uint8Array(str.length >> 1); let n = 0; for (; n < out.length; n++) { const v = parseInt(str.substr(n * 2, 2), 16); if (!/^[0-9a-fA-F]{2}$/.test(str.substr(n * 2, 2))) break; out[n] = v; } return out.subarray(0, n); }
export function encodeString(str, enc) {
  switch (enc) {
    case "utf8": case "utf-8": return te.encode(str);
    case "ucs2": case "ucs-2": case "utf16le": case "utf-16le": { const o = new Uint8Array(str.length * 2); for (let i = 0; i < str.length; i++) { const c = str.charCodeAt(i); o[i * 2] = c & 255; o[i * 2 + 1] = c >> 8; } return o; }
    case "latin1": case "binary": case "ascii": { const o = new Uint8Array(str.length); for (let i = 0; i < str.length; i++) o[i] = str.charCodeAt(i) & 255; return o; }
    case "base64": case "base64url": return b64decode(str);
    case "hex": return hexdecode(str);
    default: return te.encode(str);
  }
}
const ENC = ["ascii", "utf8", "base64", "ucs2", "latin1", "hex", "buffer", "base64url"]; // internal/util enum encodings? (node: enum encoding)
function indexOf(hay, needle, from, forward) {
  const n = hay.length, m = needle.length;
  if (from < 0) from += n; if (from < 0) from = forward ? 0 : -1; if (from >= n && forward) return m === 0 ? n : -1;
  if (m === 0) return Math.min(Math.max(from, 0), n);
  if (forward) { outer: for (let i = Math.max(from, 0); i <= n - m; i++) { for (let j = 0; j < m; j++) if (hay[i + j] !== needle[j]) continue outer; return i; } }
  else { outer2: for (let i = Math.min(from, n - m); i >= 0; i--) { for (let j = 0; j < m; j++) if (hay[i + j] !== needle[j]) continue outer2; return i; } }
  return -1;
}
const writeAt = (buf, bytes, offset, length) => { const k = Math.min(bytes.length, length ?? buf.length - offset, buf.length - offset); buf.set(bytes.subarray(0, k), offset); return k; };
Object.assign(impls, {
  buffer: (ctx, b) => ({
    setBufferPrototype: (p) => { ctx.bufferPrototype = p; },
    // ReadableByteStreamController's copies (webstreams/readablestream.js), ArrayBuffers.
    copyArrayBuffer: (dest, destOffset, src, srcOffset, n) => { new Uint8Array(dest, destOffset, n).set(new Uint8Array(src, srcOffset, n)); },
    createUnsafeArrayBuffer: (size) => new ArrayBuffer(size),
    // V8's detach key: an untransferable ArrayBuffer (markAsUntransferable) is one only the key detaches. Not here.
    setDetachKey: () => {},
    // The length of the bytes as a string (UTF-16 code units), each invalid sequence a U+FFFD (Buffer.byteLength's
    // inverse, buffer.isUtf8's neighbour).
    stringLengthUtf8: (bytes) => (bytes.byteLength === 0 ? 0 : new TextDecoder().decode(unshared(ArrayBuffer.isView(bytes) ? u8(bytes) : new Uint8Array(bytes))).length),
    byteLengthUtf8: (s) => { let n = 0; for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if (c < 0x80) n += 1; else if (c < 0x800) n += 2; else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) { n += 4; i++; } else n += 3; } return n; },
    compare: (a, c) => { a = u8(a); c = u8(c); const n = Math.min(a.length, c.length); for (let i = 0; i < n; i++) if (a[i] !== c[i]) return a[i] < c[i] ? -1 : 1; return a.length === c.length ? 0 : a.length < c.length ? -1 : 1; },
    compareOffset: (src, tgt, ts, ss, te_, se) => { src = u8(src); tgt = u8(tgt); const a = src.subarray(ss, se), c = tgt.subarray(ts, te_); const n = Math.min(a.length, c.length); for (let i = 0; i < n; i++) if (a[i] !== c[i]) return a[i] < c[i] ? -1 : 1; return a.length === c.length ? 0 : a.length < c.length ? -1 : 1; },
    copy: (src, tgt, ts, ss, nb) => { u8(tgt).set(u8(src).subarray(ss, ss + nb), ts); return nb; },
    fill: (buf, val, start, end, encoding) => {
      buf = u8(buf); if (end > buf.length || start > end) return -2;
      if (typeof val === "number") { buf.fill(val & 255, start, end); return; }
      const bytes = typeof val === "string" ? encodeString(val, encoding) : u8(val);
      if (bytes.length === 0) return -1;
      for (let i = start; i < end; i += bytes.length) buf.set(bytes.subarray(0, Math.min(bytes.length, end - i)), i);
    },
    isAscii: (v) => u8(v).every((x) => x < 128),
    isUtf8: (v) => { try { new TextDecoder("utf-8", { fatal: true }).decode(unshared(u8(v))); return true; } catch { return false; } },
    indexOfString: (buf, val, from, enc, dir) => indexOf(u8(buf), encodeString(val, ENC[enc] ?? enc), from, dir),
    indexOfBuffer: (buf, val, from, enc, dir) => indexOf(u8(buf), u8(val), from, dir),
    indexOfNumber: (buf, num, from, dir) => indexOf(u8(buf), new Uint8Array([num & 255]), from, dir),
    swap16: (x) => { x = u8(x); for (let i = 0; i + 1 < x.length; i += 2) { const t = x[i]; x[i] = x[i + 1]; x[i + 1] = t; } },
    swap32: (x) => { x = u8(x); for (let i = 0; i + 3 < x.length; i += 4) { x.subarray(i, i + 4).reverse(); } },
    swap64: (x) => { x = u8(x); for (let i = 0; i + 7 < x.length; i += 8) { x.subarray(i, i + 8).reverse(); } },
    atob: (s) => { s = String(s).replace(/[\t\n\f\r ]/g, ""); if (s.length % 4 === 0) s = s.replace(/==?$/, ""); if (s.length % 4 === 1) return -1; if (/[^A-Za-z0-9+/]/.test(s)) return -2; return latin1(b64decode(s)); },
    btoa: (s) => { s = String(s); for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 255) return -1; return b64encode(encodeString(s, "latin1")); },
    asciiSlice(buf, s, e) { const x = u8(buf); let o = ""; for (let i = s; i < e; i++) o += String.fromCharCode(x[i] & 127); return o; },
    latin1Slice(buf, s, e) { return latin1(u8(buf), s, e); },
    utf8Slice(buf, s, e) { return utf8d.decode(unshared(u8(buf).subarray(s, e))); },
    ucs2Slice(buf, s, e) { const x = unshared(u8(buf).subarray(s, e)); return u16d.decode(x.subarray(0, x.length & ~1)); },
    hexSlice(buf, s, e) { const x = u8(buf); let o = ""; for (let i = s; i < e; i++) o += (x[i] < 16 ? "0" : "") + x[i].toString(16); return o; },
    base64Slice(buf, s, e) { return b64encode(u8(buf).subarray(s, e), false); },
    base64urlSlice(buf, s, e) { return b64encode(u8(buf).subarray(s, e), true); },
    // The slices and writes take the buffer first (node 24's lib/internal/buffer.js calls them so).
    asciiWriteStatic: (x, str, off, len) => writeAt(u8(x), encodeString(str, "latin1"), off, len),
    latin1WriteStatic: (x, str, off, len) => writeAt(u8(x), encodeString(str, "latin1"), off, len),
    base64Write(buf, str, off, len) { return writeAt(u8(buf), b64decode(str), off, len); },
    base64urlWrite(buf, str, off, len) { return writeAt(u8(buf), b64decode(str), off, len); },
    hexWrite(buf, str, off, len) { return writeAt(u8(buf), hexdecode(str), off, len); },
    ucs2Write(buf, str, off, len) { const x = u8(buf); len = Math.min(len ?? x.length - off, x.length - off) & ~1; return writeAt(x, encodeString(str, "ucs2"), off, len); },
    utf8WriteStatic(x, str, off, len) {
      x = u8(x); len = Math.min(len ?? x.length - off, x.length - off);
      const r = encodeInto(te, str, x.subarray(off, off + len)); return r.written;
    },
  }),
  // internalBinding('blob') (node_blob.cc): a Blob's handle is its parts, bytes (copied by internal/blob.js's getSource)
  // or a range of a file (fs.openAsBlob), read when the blob is; slices share them. A reader's pull(cb) calls cb(1,
  // ArrayBuffer) for each part, then cb(0) (bob::Status EOS); a file that changed since is cb(-1) (NotReadableError).
  blob: (ctx) => {
    class BlobHandle {
      constructor(parts) { this.parts = parts; }
      get length() { return this.parts.reduce((n, p) => n + p.length, 0); }
      slice(start, end) {
        const out = [];
        let at = 0;
        for (const p of this.parts) {
          const s = Math.max(start - at, 0), e = Math.min(end - at, p.length);
          if (s < e) out.push(p.bytes ? { bytes: p.bytes.subarray(s, e), length: e - s } : { ...p, offset: p.offset + s, length: e - s });
          at += p.length;
        }
        return new BlobHandle(out);
      }
      getReader() {
        let i = 0;
        return {
          pull: (cb) => {
            if (i >= this.parts.length) return cb(0, undefined);
            const p = this.parts[i++];
            let bytes = p.bytes;
            if (!bytes) {
              try { bytes = readRange(p); } catch { return cb(-1, undefined); }
            }
            cb(1, bytes.slice().buffer);
          },
        };
      }
    }
    const fs = () => ctx.requireBuiltin("fs");
    const readRange = (p) => {
      const st = fs().statSync(p.path);
      if (st.size !== p.size || st.mtimeMs !== p.mtimeMs) throw new Error("changed");
      const fd = fs().openSync(p.path, "r");
      try { const b = new Uint8Array(p.length); let n = 0; while (n < p.length) { const k = fs().readSync(fd, b, n, p.length - n, p.offset + n); if (!k) break; n += k; } return b.subarray(0, n); } finally { fs().closeSync(fd); }
    };
    const store = new Map();
    const objectId = (url) => { const m = /^blob:nodedata:(.+)$/.exec(String(url)); return m ? m[1] : null; };
    return {
      createBlob: (sources, length) => new BlobHandle(sources.flatMap((x) => (x instanceof BlobHandle ? x.parts : [{ bytes: x, length: x.byteLength }]))),
      createBlobFromFilePath: (path) => {
        let st;
        try { st = fs().statSync(path); } catch { return undefined; }
        if (!st.isFile()) return undefined;
        return [new BlobHandle([{ path: String(path), offset: 0, length: st.size, size: st.size, mtimeMs: st.mtimeMs }]), st.size];
      },
      concat: (buffers) => {
        const views = buffers.map((x) => (x instanceof ArrayBuffer ? new Uint8Array(x) : new Uint8Array(x.buffer, x.byteOffset, x.byteLength)));
        const out = new Uint8Array(views.reduce((n, v) => n + v.length, 0));
        let at = 0;
        for (const v of views) { out.set(v, at); at += v.length; }
        return out.buffer;
      },
      storeDataObject: (id, handle, length, type) => { store.set(String(id), [handle, length, type]); },
      getDataObject: (id) => store.get(String(id)),
      revokeObjectURL: (url) => { const id = objectId(url); if (id !== null) store.delete(id); },
    };
  },
});
