import { WebPodError } from "../errors.js";
import type { HeaderList, InboundCommand, InboundReply, NetPortSink } from "./protocol.js";
import { HTTP_INITIAL_CREDIT, SKIP_REQUEST_HEADERS, SKIP_RESPONSE_HEADERS, TCP_INITIAL_CREDIT } from "./protocol.js";
import type { CookieJar } from "./cookies.js";

function send(port: MessagePort, cmd: InboundCommand, transfer: Transferable[] = []): void {
  port.postMessage(cmd, transfer);
}

function toBytes(chunk: ArrayBuffer | Uint8Array): Uint8Array {
  return chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
}

const NULL_BODY = new Set([101, 103, 204, 205, 304]);

/**
 * Parses `http://localhost:PORT/path` (or 127.0.0.1) into port and origin-form target. `https://localhost:PORT` is the
 * same request (plaintext, as the page's connections are): a host process's TLS server takes it (docs/host-exec.md,
 * "TLS servers"), a TLS server in the guest does not.
 */
export function guestTarget(url: string): { port: number; target: string } {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new WebPodError("EINVAL", `invalid URL: ${url}`);
  }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || !["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) {
    throw new WebPodError("EINVAL", `pod.fetch only reaches guest services at http(s)://localhost:PORT, got ${url}`);
  }
  return { port: u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80, target: u.pathname + u.search };
}

/**
 * Sends one HTTP request to a guest port through the net Worker. With `cookies`, the request carries the jar's cookies
 * for its URL (after a Cookie header of its own, where the Request keeps one: not in a browser) and the jar keeps those
 * the response sets.
 */
export async function fetchOverPort(sink: NetPortSink, input: RequestInfo | URL, init?: RequestInit, cookies?: CookieJar): Promise<Response> {
  const request = new Request(input, init);
  const { port, target } = guestTarget(request.url);
  const headers: HeaderList = [];
  request.headers.forEach((value, name) => {
    if (!SKIP_REQUEST_HEADERS.has(name) && !(cookies && name === "cookie")) headers.push([name, value]);
  });
  const cookie = [request.headers.get("cookie"), cookies?.header(request.url)].filter(Boolean).join("; ");
  if (cookie) headers.push(["cookie", cookie]);
  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  const body = hasBody ? new Uint8Array(await request.arrayBuffer()) : new Uint8Array(0);
  const channel = new MessageChannel();
  const local = channel.port1;
  send(local, { t: "http", port, method: request.method, target, headers, bodyLength: body.byteLength });
  if (body.byteLength > 0) send(local, { t: "body", chunk: body.buffer as ArrayBuffer }, [body.buffer as ArrayBuffer]);
  send(local, { t: "end" });
  sink.openPort(channel.port2);
  const url = request.url;
  return responseFromPort(local, request.method, request.signal, undefined, cookies && ((h) => cookies.store(url, setCookies(h))));
}

/** The values of a header list's Set-Cookie headers. */
export function setCookies(headers: HeaderList): string[] {
  return headers.filter(([name]) => name.toLowerCase() === "set-cookie").map(([, value]) => value);
}

/** Builds a streaming Response from replies on `port`. */
export function responseFromPort(port: MessagePort, method: string, signal?: AbortSignal, mapHeaders?: (headers: Headers) => void, onHead?: (headers: HeaderList) => void): Promise<Response> {
  // WebKit keeps a Response's body stream alive from native code, and the stream's callbacks
  // share this scope: nothing reachable from here may lead back to the Response, or the cycle is
  // never collected (every pod.fetch() kept about 10 KB until the page closed). So the
  // promise's resolvers are dropped once used, and the abort listener when the exchange ends.
  let settle: { resolve: (response: Response) => void; reject: (error: Error) => void } | null = null;
  const result = new Promise<Response>((resolve, reject) => {
    settle = { resolve, reject };
  });
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let done = false;
  let unacked = 0;
  const fail = (error: WebPodError) => {
    if (settle) settle.reject(error);
    else controller?.error(error);
    settle = null;
  };
  const onAbort = () => {
    send(port, { t: "cancel" });
    finish();
    fail(new WebPodError("ABORTED", "request aborted"));
  };
  const finish = () => {
    done = true;
    port.onmessage = null;
    port.close();
    signal?.removeEventListener("abort", onAbort);
  };
  // Credit-based backpressure: acknowledge bytes once the consumer has room for more.
  const ack = () => {
    if (unacked > 0 && !done) {
      send(port, { t: "ack", bytes: unacked });
      unacked = 0;
    }
  };
  signal?.addEventListener("abort", onAbort);
  port.onmessage = (event: MessageEvent<InboundReply>) => {
    const m = event.data;
    switch (m.t) {
      case "head": {
        onHead?.(m.headers);
        const headers = new Headers();
        for (const [name, value] of m.headers) {
          if (SKIP_RESPONSE_HEADERS.has(name.toLowerCase())) continue;
          try {
            headers.append(name, value);
          } catch {
            // invalid header value from the guest: drop it
          }
        }
        mapHeaders?.(headers);
        const nullBody = method === "HEAD" || NULL_BODY.has(m.status);
        const body = nullBody
          ? null
          : new ReadableStream<Uint8Array>(
              {
                start(c) {
                  controller = c;
                },
                pull() {
                  ack();
                },
                cancel() {
                  send(port, { t: "cancel" });
                  finish();
                },
              },
              { highWaterMark: HTTP_INITIAL_CREDIT, size: (chunk) => chunk.byteLength },
            );
        settle?.resolve(new Response(body, { status: m.status, statusText: m.statusText, headers }));
        settle = null;
        break;
      }
      case "data": {
        const bytes = toBytes(m.chunk);
        controller?.enqueue(bytes);
        unacked += bytes.byteLength;
        if ((controller?.desiredSize ?? 0) > 0) ack();
        break;
      }
      case "end":
        controller?.close();
        finish();
        break;
      case "error":
        finish();
        fail(new WebPodError(m.code === "EACCES" ? "EACCES" : settle ? "ECONNREFUSED" : "ECONNRESET", m.message));
        break;
    }
  };
  port.start();
  return result;
}

/** A TCP connection to a guest port. */
export interface PodSocket {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  /** Resets the connection. */
  abort(): void;
}

/** Opens a TCP connection to a guest port through the net Worker. */
export function connectOverPort(sink: NetPortSink, guestPort: number): Promise<PodSocket> {
  if (!Number.isInteger(guestPort) || guestPort < 1 || guestPort > 65535) {
    return Promise.reject(new WebPodError("EINVAL", `invalid port: ${guestPort}`));
  }
  const channel = new MessageChannel();
  const port = channel.port1;
  return new Promise((resolve, reject) => {
    let readCtl: ReadableStreamDefaultController<Uint8Array> | undefined;
    let unacked = 0;
    let connected = false;
    let done = false;
    const end = () => {
      done = true;
      port.onmessage = null;
      port.close();
    };
    const readable = new ReadableStream<Uint8Array>(
      {
        start(c) {
          readCtl = c;
        },
        pull() {
          if (unacked > 0 && !done) {
            send(port, { t: "ack", bytes: unacked });
            unacked = 0;
          }
        },
        cancel() {
          if (!done) send(port, { t: "abort" });
          end();
        },
      },
      { highWaterMark: TCP_INITIAL_CREDIT, size: (chunk) => chunk.byteLength },
    );
    const writable = new WritableStream<Uint8Array>({
      write(chunk) {
        if (done) throw new WebPodError("ECONNRESET", "connection closed");
        const copy = chunk.slice();
        send(port, { t: "data", chunk: copy.buffer as ArrayBuffer }, [copy.buffer as ArrayBuffer]);
      },
      close() {
        if (!done) send(port, { t: "close" });
      },
      abort() {
        if (!done) send(port, { t: "abort" });
        end();
      },
    });
    port.onmessage = (event: MessageEvent<InboundReply>) => {
      const m = event.data;
      switch (m.t) {
        case "connected":
          connected = true;
          resolve({
            readable,
            writable,
            abort: () => {
              if (!done) send(port, { t: "abort" });
              end();
              readCtl?.error(new WebPodError("ECONNRESET", "aborted"));
            },
          });
          break;
        case "data": {
          const bytes = toBytes(m.chunk);
          readCtl?.enqueue(bytes);
          unacked += bytes.byteLength;
          if ((readCtl?.desiredSize ?? 0) > 0) {
            send(port, { t: "ack", bytes: unacked });
            unacked = 0;
          }
          break;
        }
        case "closed":
          readCtl?.close();
          break;
        case "reset":
          end();
          if (!connected) reject(new WebPodError("ECONNREFUSED", `nothing is listening on guest port ${guestPort}`));
          else readCtl?.error(new WebPodError("ECONNRESET", "connection reset by the guest"));
          break;
        case "error":
          end();
          if (!connected) reject(new WebPodError(m.code === "EACCES" ? "EACCES" : "EINVAL", m.message));
          else readCtl?.error(new WebPodError("ECONNRESET", m.message));
          break;
      }
    };
    port.start();
    send(port, { t: "connect", port: guestPort });
    sink.openPort(channel.port2);
  });
}
