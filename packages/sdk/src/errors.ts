export type WebPodErrorCode =
  | "ENOENT"
  | "EEXIST"
  | "ENOTDIR"
  | "EISDIR"
  | "ENOTEMPTY"
  | "EINVAL"
  | "EACCES"
  | "EPERM"
  | "EROFS"
  | "EXDEV"
  | "EBUSY"
  | "EIO"
  | "ENOSPC"
  | "ENOBUFS"
  | "ECONNREFUSED"
  | "ECONNRESET"
  | "ABORTED"
  | "SPAWN_FAILED"
  | "PROTOCOL"
  | "ENGINE_UNAVAILABLE"
  | "UNSUPPORTED"
  | "NOT_ISOLATED"
  | "DISPOSED"
  | "AGENT_RESTARTED";

export class WebPodError extends Error {
  readonly code: WebPodErrorCode;

  constructor(code: WebPodErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "WebPodError";
    this.code = code;
  }
}
