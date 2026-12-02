// internalBinding('encoding_binding') and 'icu' on the realm's own TextEncoder/TextDecoder
// (captured before node's bootstrap replaces the globals with its own, built on these bindings).
import { impls, unshared, encodeInto } from "./impls.js";
const NativeEncoder = globalThis.TextEncoder, NativeDecoder = globalThis.TextDecoder;
const enc = new NativeEncoder();
const view = (b) => (b instanceof ArrayBuffer || (typeof SharedArrayBuffer !== "undefined" && b instanceof SharedArrayBuffer) ? new Uint8Array(b) : ArrayBuffer.isView(b) ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : b);
// Display width as ICU's u_getIntPropertyValue(UCHAR_EAST_ASIAN_WIDTH) gives it for common text:
// wide/fullwidth ranges count 2, combining marks and zero-width characters 0.
const wide = (c) => (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0x303e) || (c >= 0x3041 && c <= 0x33ff) || (c >= 0x3400 && c <= 0x4dbf) || (c >= 0x4e00 && c <= 0x9fff) || (c >= 0xa000 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6) || (c >= 0x1f300 && c <= 0x1f64f) || (c >= 0x1f900 && c <= 0x1f9ff) || (c >= 0x20000 && c <= 0x3fffd);
const zero = /^[\p{Mn}\p{Me}\p{Cf}\u200b]$/u;
Object.assign(impls, {
  encoding_binding: (ctx, b) => {
    const invalid = (e) => new (ctx.requireBuiltin("internal/errors").codes.ERR_ENCODING_INVALID_ENCODED_DATA)(e, undefined);
    return {
      encodeIntoResults: b.encodeIntoResults,
      encodeInto: (src, dest) => { const r = encodeInto(enc, src, dest); b.encodeIntoResults[0] = r.read; b.encodeIntoResults[1] = r.written; },
      // The spike's encoder belongs to another realm: keep the bytes, use this realm's Uint8Array.
      encodeUtf8String: (s) => { const u = enc.encode(s); return u instanceof Uint8Array ? u : new Uint8Array(u.buffer, u.byteOffset, u.length); },
      decodeUTF8: (input, ignoreBOM, fatal) => { try { return new NativeDecoder("utf-8", { ignoreBOM, fatal }).decode(unshared(view(input))); } catch { throw invalid("utf-8"); } },
      decodeWindows1252: (input, ignoreBOM, fatal) => new NativeDecoder("windows-1252", { ignoreBOM, fatal }).decode(unshared(view(input))),
      toASCII: (s) => { try { return new URL("ws://" + s).hostname; } catch { return s; } },
      toUnicode: (s) => ctx.internalBinding("url").domainToUnicode(s) || s,
    };
  },
  // string_decoder.cc: the state buffer holds the incomplete character's bytes [0, 4), kMissingBytes 4,
  // kBufferedBytes 5, kEncodingField 6 (an index into encodings).
  string_decoder: (ctx) => {
    const ENC = ["ascii", "utf8", "base64", "utf16le", "latin1", "hex", "buffer", "base64url"];
    const UTF8 = 1, BASE64 = 2, UCS2 = 3, BASE64URL = 7;
    const make = (bytes, start, end, enc) => ctx.requireBuiltin("buffer").Buffer.from(bytes.buffer, bytes.byteOffset + start, end - start).toString(ENC[enc]);
    return {
      decode: (state, buf) => {
        const data = view(buf), enc = state[6];
        if (enc !== UTF8 && enc !== UCS2 && enc !== BASE64 && enc !== BASE64URL) return make(data, 0, data.length, enc);
        let pos = 0, nread = data.length, prepend = "";
        if (state[4] > 0) {
          if (enc === UTF8) {
            for (let i = 0; i < nread && i < state[4]; i++) {
              if ((data[i] & 0xc0) !== 0x80) { state[4] = 0; state.set(data.subarray(0, i), state[5]); state[5] += i; pos += i; nread -= i; break; }
            }
          }
          const found = Math.min(nread, state[4]);
          state.set(data.subarray(pos, pos + found), state[5]);
          pos += found; nread -= found;
          state[4] -= found; state[5] += found;
          if (state[4] === 0) { prepend = make(state, 0, state[5], enc); state[5] = 0; }
        }
        if (nread === 0) return prepend;
        const end = pos + nread;
        if (enc === UTF8 && data[end - 1] & 0x80) {
          for (let i = end - 1; ; i--) {
            state[5]++;
            if ((data[i] & 0xc0) === 0x80) {
              if (state[5] >= 4 || i === pos) { state[5] = 0; break; }
            } else {
              if ((data[i] & 0xe0) === 0xc0) state[4] = 2;
              else if ((data[i] & 0xf0) === 0xe0) state[4] = 3;
              else if ((data[i] & 0xf8) === 0xf0) state[4] = 4;
              else { state[5] = 0; break; }
              if (state[5] >= state[4]) { state[4] = 0; state[5] = 0; }
              state[4] -= state[5];
              break;
            }
          }
        } else if (enc === UCS2) {
          if (nread % 2 === 1) { state[5] = 1; state[4] = 1; }
          else if ((data[end - 1] & 0xfc) === 0xd8) { state[5] = 2; state[4] = 2; }
        } else if (enc === BASE64 || enc === BASE64URL) {
          state[5] = nread % 3;
          if (state[5] > 0) state[4] = 3 - state[5];
        }
        if (state[5] > 0) { state.set(data.subarray(end - state[5], end), 0); nread -= state[5]; }
        const body = nread > 0 ? make(data, pos, pos + nread, enc) : "";
        return prepend + body;
      },
      flush: (state) => {
        const enc = state[6];
        if (enc === UCS2 && state[5] % 2 === 1) { state[4]--; state[5]--; }
        if (state[5] === 0) return "";
        const s = make(state, 0, state[5], enc);
        state[4] = 0; state[5] = 0;
        return s;
      },
    };
  },
  icu: (ctx) => ({
    getConverter: (encoding, flags) => { try { return { d: new NativeDecoder(encoding, { fatal: !!(flags & 2), ignoreBOM: !!(flags & 4) }), encoding }; } catch { return undefined; } },
    hasConverter: (encoding) => { try { new NativeDecoder(encoding); return true; } catch { return false; } },
    decode: (h, input, flags, encoding) => {
      try { return h.d.decode(unshared(view(input)), { stream: !(flags & 1) }); }
      catch { throw new (ctx.requireBuiltin("internal/errors").codes.ERR_ENCODING_INVALID_ENCODED_DATA)(encoding, undefined); }
    },
    getStringWidth: (s, ambiguousAsFullWidth, expandEmojiSequence) => {
      let w = 0;
      for (const ch of String(s)) { const c = ch.codePointAt(0); w += zero.test(ch) ? 0 : wide(c) ? 2 : 1; }
      return w;
    },
    icuErrName: (e) => "U_ERROR_" + e,
    transcode: () => { throw ctx.unsupported?.("buffer.transcode") ?? new Error("buffer.transcode is not supported in host mode"); },
  }),
});
