// Inbound networking: messages exchanged with the net Worker over a dedicated MessagePort per
// request or connection (see crates/webpod-net/src/web/inbound.rs, InboundBridge).

/** Hands a MessagePort to the net Worker (implemented by the host backend). */
export interface NetPortSink {
  openPort(port: MessagePort): void;
}

export type HeaderList = [string, string][];

/** Page → net Worker. */
export type InboundCommand =
  | { t: "http"; port: number; method: string; target: string; headers: HeaderList; bodyLength: number | null }
  | { t: "body"; chunk: ArrayBuffer }
  | { t: "end" }
  | { t: "cancel" }
  | { t: "connect"; port: number }
  | { t: "data"; chunk: ArrayBuffer }
  | { t: "close" }
  | { t: "abort" }
  | { t: "ack"; bytes: number };

/** Net Worker → page. */
export type InboundReply =
  | { t: "head"; status: number; statusText: string; headers: HeaderList }
  | { t: "data"; chunk: ArrayBuffer | Uint8Array }
  | { t: "end" }
  /** code "EACCES": refused before it reached the net Worker (a pod share whose allow has no net). */
  | { t: "error"; message: string; code?: "EACCES" }
  | { t: "connected" }
  | { t: "closed" }
  | { t: "reset" };

/** Receive credit the net Worker grants a TCP connection before the first ack. */
export const TCP_INITIAL_CREDIT = 256 * 1024;
/** Response credit the net Worker grants an HTTP request before the first ack. */
export const HTTP_INITIAL_CREDIT = 256 * 1024;

/** Path segment under the Service Worker scope that carries previews. */
export const PREVIEW_SEGMENT = "__webpod";

/** Request headers never forwarded to guest services. */
export const SKIP_REQUEST_HEADERS = new Set(["host", "connection", "keep-alive", "transfer-encoding", "te", "upgrade", "content-length", "accept-encoding"]);

/** Response headers dropped when building a Response (hop-by-hop or forbidden). */
export const SKIP_RESPONSE_HEADERS = new Set(["connection", "keep-alive", "transfer-encoding", "te", "trailer", "upgrade", "set-cookie", "set-cookie2"]);
