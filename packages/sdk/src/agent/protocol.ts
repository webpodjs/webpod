// TypeScript codec for the host <-> guest agent protocol (docs/agent-protocol.md).
// Must stay byte-compatible with crates/webpod-agent-proto.

export const PROTOCOL_VERSION = 1;
export const MAX_FRAME = 1 << 20;
export const MAX_CHUNK = 64 * 1024;
export const DEFAULT_WINDOW = 256 * 1024;

export type OutputStreamId = 1 | 2;
export interface PtySizeMsg {
  cols: number;
  rows: number;
}

export type HostMsg =
  | { type: "hello"; version: number }
  | {
      type: "spawn";
      id: number;
      command: string;
      args: string[];
      env: [string, string][];
      cwd: string | null;
      pty: PtySizeMsg | null;
    }
  | { type: "stdin"; id: number; data: Uint8Array }
  | { type: "closeStdin"; id: number }
  | { type: "signal"; id: number; signal: number }
  | { type: "resize"; id: number; size: PtySizeMsg }
  | { type: "outputAck"; id: number; stream: OutputStreamId; bytes: number };

export type GuestMsg =
  | { type: "hello"; version: number; agent: string }
  | { type: "spawned"; id: number; pid: number }
  | { type: "spawnFailed"; id: number; errno: number; message: string }
  | { type: "output"; id: number; stream: OutputStreamId; data: Uint8Array }
  | { type: "stdinAck"; id: number; bytes: number }
  | { type: "exited"; id: number; code: number | null; signal: number | null }
  | { type: "error"; message: string };

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

class Writer {
  #buf = new Uint8Array(64);
  #view = new DataView(this.#buf.buffer);
  #len = 4;

  #reserve(n: number): number {
    if (this.#len + n > this.#buf.length) {
      const next = new Uint8Array(Math.max(this.#buf.length * 2, this.#len + n));
      next.set(this.#buf.subarray(0, this.#len));
      this.#buf = next;
      this.#view = new DataView(next.buffer);
    }
    const at = this.#len;
    this.#len += n;
    return at;
  }
  // #reserve may reallocate, so it must run before #buf / #view are read.
  u8(v: number): this {
    const at = this.#reserve(1);
    this.#view.setUint8(at, v);
    return this;
  }
  u16(v: number): this {
    const at = this.#reserve(2);
    this.#view.setUint16(at, v, true);
    return this;
  }
  u32(v: number): this {
    const at = this.#reserve(4);
    this.#view.setUint32(at, v, true);
    return this;
  }
  bytes(v: Uint8Array): this {
    this.u32(v.length);
    const at = this.#reserve(v.length);
    this.#buf.set(v, at);
    return this;
  }
  str(v: string): this {
    return this.bytes(encoder.encode(v));
  }
  frame(): Uint8Array {
    this.#view.setUint32(0, this.#len - 4, true);
    return this.#buf.slice(0, this.#len);
  }
}

export function encodeHostMsg(msg: HostMsg): Uint8Array {
  const w = new Writer();
  switch (msg.type) {
    case "hello":
      w.u8(0x01).u16(msg.version);
      break;
    case "spawn":
      w.u8(0x02).u32(msg.id).str(msg.command).u32(msg.args.length);
      for (const a of msg.args) w.str(a);
      w.u32(msg.env.length);
      for (const [k, v] of msg.env) w.str(k).str(v);
      if (msg.cwd === null) w.u8(0);
      else w.u8(1).str(msg.cwd);
      if (msg.pty === null) w.u8(0);
      else w.u8(1).u16(msg.pty.cols).u16(msg.pty.rows);
      break;
    case "stdin":
      w.u8(0x03).u32(msg.id).bytes(msg.data);
      break;
    case "closeStdin":
      w.u8(0x04).u32(msg.id);
      break;
    case "signal":
      w.u8(0x05).u32(msg.id).u8(msg.signal);
      break;
    case "resize":
      w.u8(0x06).u32(msg.id).u16(msg.size.cols).u16(msg.size.rows);
      break;
    case "outputAck":
      w.u8(0x07).u32(msg.id).u8(msg.stream).u32(msg.bytes);
      break;
  }
  return w.frame();
}

export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProtocolError";
  }
}

class Reader {
  #pos = 0;
  readonly #view: DataView;
  constructor(readonly body: Uint8Array) {
    this.#view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  }
  #take(n: number): number {
    if (this.#pos + n > this.body.length) throw new ProtocolError("truncated message");
    const at = this.#pos;
    this.#pos += n;
    return at;
  }
  u8(): number {
    return this.#view.getUint8(this.#take(1));
  }
  u16(): number {
    return this.#view.getUint16(this.#take(2), true);
  }
  u32(): number {
    return this.#view.getUint32(this.#take(4), true);
  }
  i32(): number {
    return this.#view.getInt32(this.#take(4), true);
  }
  bytes(): Uint8Array {
    const n = this.u32();
    const at = this.#take(n);
    return this.body.slice(at, at + n);
  }
  str(): string {
    try {
      return decoder.decode(this.bytes());
    } catch {
      throw new ProtocolError("invalid UTF-8 string");
    }
  }
  stream(): OutputStreamId {
    const s = this.u8();
    if (s !== 1 && s !== 2) throw new ProtocolError("invalid output stream");
    return s;
  }
  finish<T>(v: T): T {
    if (this.#pos !== this.body.length) throw new ProtocolError("trailing bytes after message");
    return v;
  }
}

export function decodeGuestMsg(body: Uint8Array): GuestMsg {
  const r = new Reader(body);
  const tag = r.u8();
  switch (tag) {
    case 0x81:
      return r.finish({ type: "hello", version: r.u16(), agent: r.str() });
    case 0x82:
      return r.finish({ type: "spawned", id: r.u32(), pid: r.u32() });
    case 0x83:
      return r.finish({ type: "spawnFailed", id: r.u32(), errno: r.i32(), message: r.str() });
    case 0x84:
      return r.finish({ type: "output", id: r.u32(), stream: r.stream(), data: r.bytes() });
    case 0x85:
      return r.finish({ type: "stdinAck", id: r.u32(), bytes: r.u32() });
    case 0x86: {
      const id = r.u32();
      const kind = r.u8();
      if (kind === 0) return r.finish({ type: "exited", id, code: r.i32(), signal: null });
      if (kind === 1) return r.finish({ type: "exited", id, code: null, signal: r.u8() });
      throw new ProtocolError("invalid exit status");
    }
    case 0x87:
      return r.finish({ type: "error", message: r.str() });
    default:
      throw new ProtocolError(`unknown message tag 0x${tag.toString(16)}`);
  }
}

/** Splits a byte stream into frame bodies. */
export class FrameDecoder {
  #buf = new Uint8Array(0);

  push(chunk: Uint8Array): void {
    if (this.#buf.length === 0) {
      this.#buf = chunk.slice();
      return;
    }
    const next = new Uint8Array(this.#buf.length + chunk.length);
    next.set(this.#buf);
    next.set(chunk, this.#buf.length);
    this.#buf = next;
  }

  /** Next complete frame body, or null. Throws ProtocolError on a bad length. */
  next(): Uint8Array | null {
    if (this.#buf.length < 4) return null;
    const len = new DataView(this.#buf.buffer, this.#buf.byteOffset, 4).getUint32(0, true);
    if (len === 0 || len > MAX_FRAME) throw new ProtocolError(`bad frame length ${len}`);
    if (this.#buf.length < 4 + len) return null;
    const body = this.#buf.subarray(4, 4 + len);
    this.#buf = this.#buf.subarray(4 + len);
    return body;
  }
}
