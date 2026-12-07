// webpod relay protocol v1 frames (docs/design/relay-protocol.md), mirroring crates/webpod-relay-proto.

export const VERSION = 1;
export const SUBPROTOCOL = "webpod-relay.v1";
export const DEFAULT_WINDOW = 256 * 1024;
export const MAX_DATA = 65536;
export const FEATURE_UDP = 1;

export const T = {
  HELLO: 0x01, WELCOME: 0x02, GOAWAY: 0x03, PING: 0x08, PONG: 0x09,
  OPEN: 0x10, OPENED: 0x11, RST: 0x12, DATA: 0x20, FIN: 0x21, WINDOW: 0x22,
};

export const Code = {
  Refused: 1, Unreachable: 2, Timeout: 3, Denied: 4, DnsFailed: 5, Quota: 6, Protocol: 7,
  PeerReset: 8, TooManyStreams: 9, Unsupported: 10, AuthFailed: 11, ShuttingDown: 12,
};

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });

function head(type, stream, extra) {
  const b = new Uint8Array(6 + extra);
  b[0] = type;
  new DataView(b.buffer).setUint32(2, stream >>> 0);
  return b;
}

export function encode(f) {
  switch (f.type) {
    case T.HELLO: {
      const t = enc.encode(f.token);
      const b = head(T.HELLO, 0, 4 + t.length);
      const v = new DataView(b.buffer);
      v.setUint16(6, f.version);
      v.setUint16(8, t.length);
      b.set(t, 10);
      return b;
    }
    case T.WELCOME: {
      const b = head(T.WELCOME, 0, 12);
      const v = new DataView(b.buffer);
      v.setUint16(6, f.version);
      v.setUint32(8, f.window);
      v.setUint16(12, f.maxStreams);
      v.setUint32(14, f.features);
      return b;
    }
    case T.GOAWAY:
    case T.RST: {
      const r = enc.encode(f.reason ?? "");
      const b = head(f.type, f.stream ?? 0, 2 + r.length);
      new DataView(b.buffer).setUint16(6, f.code);
      b.set(r, 8);
      return b;
    }
    case T.PING:
    case T.PONG: {
      const b = head(f.type, 0, 8);
      new DataView(b.buffer).setBigUint64(6, BigInt(f.nonce));
      return b;
    }
    case T.OPEN: {
      const h = enc.encode(f.host).slice(0, 255);
      const b = head(T.OPEN, f.stream, 4 + h.length);
      const v = new DataView(b.buffer);
      b[6] = f.proto;
      v.setUint16(7, f.port);
      b[9] = h.length;
      b.set(h, 10);
      return b;
    }
    case T.OPENED: {
      const a = f.addr;
      const b = head(T.OPENED, f.stream, 1 + a.length);
      b[6] = a.length === 4 ? 4 : 6;
      b.set(a, 7);
      return b;
    }
    case T.DATA: {
      const b = head(T.DATA, f.stream, f.data.length);
      b.set(f.data, 6);
      return b;
    }
    case T.FIN:
      return head(T.FIN, f.stream, 0);
    case T.WINDOW: {
      const b = head(T.WINDOW, f.stream, 4);
      new DataView(b.buffer).setUint32(6, f.increment);
      return b;
    }
  }
  throw new Error(`cannot encode frame type ${f.type}`);
}

export function decode(buf) {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (b.length < 6) throw new Error("truncated");
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const type = b[0];
  const stream = v.getUint32(2);
  const need = (n) => {
    if (b.length < n) throw new Error("truncated");
  };
  switch (type) {
    case T.HELLO: {
      need(10);
      const n = v.getUint16(8);
      need(10 + n);
      return { type, version: v.getUint16(6), token: dec.decode(b.subarray(10, 10 + n)) };
    }
    case T.WELCOME:
      need(18);
      return { type, version: v.getUint16(6), window: v.getUint32(8), maxStreams: v.getUint16(12), features: v.getUint32(14) };
    case T.GOAWAY:
    case T.RST:
      need(8);
      return { type, stream, code: v.getUint16(6), reason: dec.decode(b.subarray(8)) };
    case T.PING:
    case T.PONG:
      need(14);
      return { type, nonce: v.getBigUint64(6) };
    case T.OPEN: {
      need(10);
      const n = b[9];
      need(10 + n);
      const host = dec.decode(b.subarray(10, 10 + n));
      if (!host || !/^[\x21-\x7e]+$/.test(host)) throw new Error("bad host");
      if (b[6] !== 1 && b[6] !== 2) throw new Error("bad proto");
      return { type, stream, proto: b[6], port: v.getUint16(7), host };
    }
    case T.OPENED:
      return { type, stream, addr: b.subarray(7) };
    case T.DATA:
      return { type, stream, data: b.subarray(6) };
    case T.FIN:
      return { type, stream };
    case T.WINDOW:
      need(10);
      return { type, stream, increment: v.getUint32(6) };
  }
  throw new Error(`unknown frame type ${type}`);
}
