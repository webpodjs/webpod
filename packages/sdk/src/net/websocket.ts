// pod.net.webSocket: a WebSocket client (RFC 6455) to a server of the pod, on a TCP connection through the net Worker
// (connectOverPort), with the pod's cookies (cookies.ts). The page's own WebSocket cannot reach the pod's loopback;
// this one has the browser's WebSocket API (readyState, binaryType, send, close, open/message/error/close events), so
// code written for a WebSocket takes it as it is.
import { WebPodError } from "../errors.js";
import { connectOverPort, setCookies, type PodSocket } from "./client.js";
import type { CookieJar } from "./cookies.js";
import type { HeaderList, NetPortSink } from "./protocol.js";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const te = new TextEncoder();

/** Options of pod.net.webSocket beyond the browser's. */
export interface PodWebSocketOptions {
  /** Request headers for the opening handshake (Origin, Authorization, ...); not Cookie, which comes from the pod's jar. */
  headers?: Record<string, string>;
}

/** Parses `ws://localhost:PORT/path` (also http:, 127.0.0.1, [::1]) into its URL, port and origin-form target. */
export function webSocketTarget(url: string | URL): { url: URL; port: number; target: string } {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new WebPodError("EINVAL", `invalid URL: ${String(url)}`);
  }
  if (u.protocol === "http:") u.protocol = "ws:";
  if (u.protocol !== "ws:" || !["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) {
    throw new WebPodError("EINVAL", `pod.net.webSocket only reaches servers of the pod at ws://localhost:PORT, got ${String(url)}`);
  }
  if (u.hash) throw new WebPodError("EINVAL", `a WebSocket URL has no fragment: ${String(url)}`);
  return { url: u, port: u.port ? Number(u.port) : 80, target: (u.pathname || "/") + u.search };
}

function base64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

async function acceptKey(key: string): Promise<string> {
  return base64(new Uint8Array(await crypto.subtle.digest("SHA-1", te.encode(key + GUID))));
}

function closeEvent(code: number, reason: string, wasClean: boolean): Event {
  if (typeof CloseEvent === "function") return new CloseEvent("close", { code, reason, wasClean });
  return Object.assign(new Event("close"), { code, reason, wasClean });
}

function errorEvent(error: unknown): Event {
  return Object.assign(new Event("error"), { error });
}

const enum Op { Continuation = 0, Text = 1, Binary = 2, Close = 8, Ping = 9, Pong = 10 }

/** A WebSocket to a server of the pod. */
export class PodWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  readonly url: string;
  readonly extensions = "";
  binaryType: BinaryType = "blob";
  onopen: ((this: PodWebSocket, ev: Event) => unknown) | null = null;
  onmessage: ((this: PodWebSocket, ev: MessageEvent) => unknown) | null = null;
  onerror: ((this: PodWebSocket, ev: Event) => unknown) | null = null;
  onclose: ((this: PodWebSocket, ev: CloseEvent) => unknown) | null = null;

  #readyState = 0;
  #protocol = "";
  #buffered = 0;
  #socket: PodSocket | undefined;
  #writer: WritableStreamDefaultWriter<Uint8Array> | undefined;
  /** Frames sent before the handshake's answer came. */
  readonly #pending: Uint8Array[] = [];
  /** The message being received in fragments: its opcode and parts. */
  #fragments: { op: Op; parts: Uint8Array[] } | undefined;
  #closeSent = false;
  #finished = false;
  #closeTimer: ReturnType<typeof setTimeout> | undefined;
  /** Messages waiting for an earlier Blob's bytes. */
  #chain: Promise<void> | undefined;

  constructor(sink: NetPortSink, url: string | URL, protocols?: string | string[], cookies?: CookieJar, options: PodWebSocketOptions = {}) {
    super();
    const t = webSocketTarget(url);
    this.url = t.url.href;
    const list = protocols === undefined ? [] : typeof protocols === "string" ? [protocols] : [...protocols];
    if (new Set(list).size !== list.length || list.some((p) => !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(p))) {
      throw new WebPodError("EINVAL", `invalid WebSocket subprotocols: ${list.join(", ")}`);
    }
    for (const [name, value] of Object.entries(options.headers ?? {})) {
      if (/^(host|upgrade|connection|cookie|sec-websocket-.*)$/i.test(name)) throw new WebPodError("EINVAL", `pod.net.webSocket sets the ${name} header itself`);
      if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name) || /[\r\n\0]/.test(value)) throw new WebPodError("EINVAL", `invalid header ${name}`);
    }
    void this.#run(sink, t, list, cookies, options).catch((e) => this.#fail(e));
  }

  get readyState(): number {
    return this.#readyState;
  }

  /** The subprotocol the server chose ("" until open, or when it chose none). */
  get protocol(): string {
    return this.#protocol;
  }

  /** Bytes given to send() not yet handed to the connection. */
  get bufferedAmount(): number {
    return this.#buffered;
  }

  async #run(sink: NetPortSink, t: { url: URL; port: number; target: string }, protocols: string[], cookies: CookieJar | undefined, options: PodWebSocketOptions): Promise<void> {
    const socket = await connectOverPort(sink, t.port);
    if (this.#readyState !== 0) {
      socket.abort();
      return;
    }
    this.#socket = socket;
    const writer = (this.#writer = socket.writable.getWriter());
    const key = base64(crypto.getRandomValues(new Uint8Array(16)));
    const lines = [
      `GET ${t.target} HTTP/1.1`, `Host: localhost:${t.port}`, "Upgrade: websocket", "Connection: Upgrade",
      `Sec-WebSocket-Key: ${key}`, "Sec-WebSocket-Version: 13",
    ];
    if (protocols.length) lines.push(`Sec-WebSocket-Protocol: ${protocols.join(", ")}`);
    for (const [name, value] of Object.entries(options.headers ?? {})) lines.push(`${name}: ${value}`);
    const cookie = cookies?.header(new URL(t.url.href.replace(/^ws/, "http")));
    if (cookie) lines.push(`Cookie: ${cookie}`);
    await writer.write(te.encode(lines.join("\r\n") + "\r\n\r\n"));
    const reader = socket.readable.getReader();
    let buf: Uint8Array = new Uint8Array(0);
    const append = (chunk: Uint8Array) => {
      const merged = new Uint8Array(buf.length + chunk.length);
      merged.set(buf);
      merged.set(chunk, buf.length);
      buf = merged;
    };
    // The handshake's answer.
    let end = -1;
    while (end < 0) {
      const { value, done } = await reader.read();
      if (done) throw new WebPodError("ECONNRESET", "the server closed the connection before it answered the WebSocket handshake");
      append(value);
      for (let i = 0; i + 3 < buf.length; i++) if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) { end = i; break; }
      if (end < 0 && buf.length > 65536) throw new WebPodError("PROTOCOL", "the WebSocket handshake's answer has no end");
    }
    const [status, ...headerLines] = new TextDecoder().decode(buf.subarray(0, end)).split("\r\n");
    buf = buf.slice(end + 4);
    const headers: HeaderList = headerLines.map((l) => { const i = l.indexOf(":"); return [l.slice(0, i).trim().toLowerCase(), l.slice(i + 1).trim()] as [string, string]; });
    const get = (name: string) => headers.find(([n]) => n === name)?.[1];
    cookies?.store(new URL(t.url.href.replace(/^ws/, "http")), setCookies(headers));
    if (!/^HTTP\/1\.1 101\b/.test(status)) throw new WebPodError("PROTOCOL", `the server refused the WebSocket: ${status}`);
    if (get("upgrade")?.toLowerCase() !== "websocket" || !/\bupgrade\b/i.test(get("connection") ?? "")) throw new WebPodError("PROTOCOL", "the server's answer is not a WebSocket upgrade");
    if (get("sec-websocket-accept") !== (await acceptKey(key))) throw new WebPodError("PROTOCOL", "the server's Sec-WebSocket-Accept does not match the key");
    if (get("sec-websocket-extensions")) throw new WebPodError("PROTOCOL", "the server chose a WebSocket extension, none was offered");
    const chosen = get("sec-websocket-protocol") ?? "";
    if (chosen ? !protocols.includes(chosen) : false) throw new WebPodError("PROTOCOL", `the server chose a subprotocol not offered: ${chosen}`);
    if (this.#readyState !== 0) return;
    this.#protocol = chosen;
    this.#readyState = 1;
    for (const frame of this.#pending.splice(0)) this.#write(frame);
    this.#dispatch(new Event("open"));
    // Frames.
    for (;;) {
      while (this.#frame(buf, (rest) => (buf = rest)));
      if (this.#finished) return;
      const { value, done } = await reader.read();
      if (done) break;
      append(value);
    }
    this.#finish(1006, "", false);
  }

  /** Reads one frame from the front of `buf` (giving the rest to `rest`): false when `buf` has no whole frame. */
  #frame(buf: Uint8Array, rest: (b: Uint8Array) => void): boolean {
    if (this.#finished || buf.length < 2) return false;
    const fin = (buf[0] & 0x80) !== 0, op = buf[0] & 0x0f;
    if (buf[0] & 0x70) return this.#protocolError("a frame with reserved bits set");
    if (buf[1] & 0x80) return this.#protocolError("a masked frame from the server");
    let len = buf[1] & 0x7f, at = 2;
    if (len === 126) {
      if (buf.length < 4) return false;
      len = (buf[2] << 8) | buf[3];
      at = 4;
    } else if (len === 127) {
      if (buf.length < 10) return false;
      const hi = (buf[2] << 24 >>> 0) + (buf[3] << 16) + (buf[4] << 8) + buf[5];
      if (hi > 0x1fffff) return this.#protocolError("a frame too large");
      len = hi * 2 ** 32 + ((buf[6] << 24 >>> 0) + (buf[7] << 16) + (buf[8] << 8) + buf[9]);
      at = 10;
    }
    if (buf.length < at + len) return false;
    const payload = buf.slice(at, at + len);
    rest(buf.subarray(at + len));
    if (op >= 8) {
      if (!fin || len > 125) return this.#protocolError("a fragmented or long control frame");
      if (op === Op.Ping) this.#send(Op.Pong, payload);
      else if (op === Op.Close) this.#receivedClose(payload);
      else if (op !== Op.Pong) return this.#protocolError(`a frame of opcode ${op}`);
      return true;
    }
    if (op === Op.Continuation) {
      if (!this.#fragments) return this.#protocolError("a continuation frame with no message");
      this.#fragments.parts.push(payload);
    } else if (op === Op.Text || op === Op.Binary) {
      if (this.#fragments) return this.#protocolError("a new message within a fragmented one");
      this.#fragments = { op, parts: [payload] };
    } else return this.#protocolError(`a frame of opcode ${op}`);
    if (fin) {
      const { op: kind, parts } = this.#fragments!;
      this.#fragments = undefined;
      const size = parts.reduce((n, p) => n + p.length, 0);
      const data = parts.length === 1 ? parts[0] : new Uint8Array(size);
      if (parts.length > 1) { let o = 0; for (const p of parts) { data.set(p, o); o += p.length; } }
      if (this.#readyState !== 1) return true;
      if (kind === Op.Text) {
        let text: string;
        try {
          text = new TextDecoder("utf-8", { fatal: true }).decode(data);
        } catch {
          this.#closeWith(1007, "invalid UTF-8");
          return false;
        }
        this.#dispatch(new MessageEvent("message", { data: text, origin: new URL(this.url).origin }));
      } else {
        const ab = data.buffer.byteLength === data.byteLength ? (data.buffer as ArrayBuffer) : (data.slice().buffer as ArrayBuffer);
        this.#dispatch(new MessageEvent("message", { data: this.binaryType === "arraybuffer" ? ab : new Blob([ab]), origin: new URL(this.url).origin }));
      }
    }
    return true;
  }

  #receivedClose(payload: Uint8Array): void {
    let code = 1005, reason = "";
    if (payload.length === 1) return void this.#protocolError("a close frame of one byte");
    if (payload.length >= 2) {
      code = (payload[0] << 8) | payload[1];
      try {
        reason = new TextDecoder("utf-8", { fatal: true }).decode(payload.subarray(2));
      } catch {
        return void this.#protocolError("a close reason not in UTF-8");
      }
    }
    if (!this.#closeSent) this.#send(Op.Close, payload.length >= 2 ? payload.subarray(0, 2) : new Uint8Array(0));
    this.#readyState = 2;
    this.#finish(code, reason, true);
  }

  #protocolError(what: string): false {
    this.#closeWith(1002, "protocol error: " + what);
    return false;
  }

  /** Fails the connection (RFC 6455 7.1.7): a close frame, then no more. */
  #closeWith(code: number, reason: string): void {
    if (!this.#closeSent) this.#send(Op.Close, closePayload(code, reason));
    this.#dispatch(errorEvent(new WebPodError("PROTOCOL", reason)));
    this.#finish(1006, reason, false);
  }

  #send(op: Op, payload: Uint8Array): void {
    if (op === Op.Close) this.#closeSent = true;
    const len = payload.length;
    const head = len < 126 ? 2 : len < 65536 ? 4 : 10;
    const frame = new Uint8Array(head + 4 + len);
    frame[0] = 0x80 | op;
    if (len < 126) frame[1] = 0x80 | len;
    else if (len < 65536) { frame[1] = 0x80 | 126; frame[2] = len >> 8; frame[3] = len & 0xff; }
    else { frame[1] = 0x80 | 127; const hi = Math.floor(len / 2 ** 32); frame[2] = hi >>> 24; frame[3] = (hi >>> 16) & 0xff; frame[4] = (hi >>> 8) & 0xff; frame[5] = hi & 0xff; frame[6] = len >>> 24; frame[7] = (len >>> 16) & 0xff; frame[8] = (len >>> 8) & 0xff; frame[9] = len & 0xff; }
    const mask = crypto.getRandomValues(new Uint8Array(4));
    frame.set(mask, head);
    for (let i = 0; i < len; i++) frame[head + 4 + i] = payload[i] ^ mask[i & 3];
    if (this.#readyState === 0) this.#pending.push(frame);
    else this.#write(frame);
  }

  #write(frame: Uint8Array): void {
    if (!this.#writer || this.#finished) return;
    this.#buffered += frame.length;
    this.#writer.write(frame).then(() => { this.#buffered -= frame.length; }, (e) => this.#fail(e));
  }

  /** Sends a message: a string as text, binary data as it is. */
  send(data: string | ArrayBufferLike | ArrayBufferView | Blob): void {
    if (this.#readyState === 0) throw new DOMException("the WebSocket is still connecting", "InvalidStateError");
    if (this.#readyState !== 1) return;
    const frame: () => [Op, Uint8Array] | Promise<[Op, Uint8Array]> =
      typeof data === "string" ? () => [Op.Text, te.encode(data)]
      : data instanceof Blob ? async () => [Op.Binary, new Uint8Array(await data.arrayBuffer())]
      : ((bytes) => () => [Op.Binary, bytes])((ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data as ArrayBuffer)).slice());
    // A Blob's bytes come later: what is sent after it waits for them, in order.
    if (!this.#chain && !(data instanceof Blob)) {
      const [op, bytes] = frame() as [Op, Uint8Array];
      return this.#send(op, bytes);
    }
    const chain: Promise<void> = (this.#chain ?? Promise.resolve()).then(async () => {
      const [op, bytes] = await frame();
      if (this.#readyState === 1) this.#send(op, bytes);
    }).finally(() => { if (this.#chain === chain) this.#chain = undefined; });
    this.#chain = chain;
  }

  /** Starts the closing handshake (code 1000 or 3000-4999; a reason of at most 123 bytes). */
  close(code?: number, reason?: string): void {
    if (code !== undefined && code !== 1000 && (code < 3000 || code > 4999)) throw new DOMException(`invalid close code ${code}`, "InvalidAccessError");
    const why = reason ?? "";
    if (te.encode(why).length > 123) throw new DOMException("the close reason is longer than 123 bytes", "SyntaxError");
    if (this.#readyState >= 2) return;
    if (this.#readyState === 0) {
      this.#readyState = 2;
      this.#dispatch(errorEvent(new WebPodError("ABORTED", "closed before the connection was established")));
      this.#finish(1006, "", false);
      return;
    }
    this.#readyState = 2;
    this.#send(Op.Close, code === undefined ? new Uint8Array(0) : closePayload(code, why));
    // The server answers with its close frame and closes the connection; not waited for forever.
    this.#closeTimer = setTimeout(() => this.#finish(1006, "", false), 5000);
  }

  #fail(e: unknown): void {
    if (this.#finished) return;
    this.#dispatch(errorEvent(e));
    this.#finish(1006, "", false);
  }

  #finish(code: number, reason: string, wasClean: boolean): void {
    if (this.#finished) return;
    this.#finished = true;
    clearTimeout(this.#closeTimer);
    this.#readyState = 3;
    const socket = this.#socket;
    if (socket) {
      // After the close frame is written.
      void this.#writer?.close().catch(() => {}).finally(() => socket.abort());
    }
    this.#dispatch(closeEvent(code, reason, wasClean));
  }

  #dispatch(event: Event): void {
    const handler = (this as unknown as Record<string, unknown>)["on" + event.type];
    this.dispatchEvent(event);
    if (typeof handler === "function") {
      try {
        handler.call(this, event);
      } catch (e) {
        queueMicrotask(() => { throw e; });
      }
    }
  }
}

function closePayload(code: number, reason: string): Uint8Array {
  const r = te.encode(reason);
  const p = new Uint8Array(2 + r.length);
  p[0] = code >> 8;
  p[1] = code & 0xff;
  p.set(r, 2);
  return p;
}
