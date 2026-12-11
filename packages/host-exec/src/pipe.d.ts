/** The reading end of a stdin pipe (a host node Worker's fd 0). */
export declare class PipeReader {
  constructor(sab: SharedArrayBuffer, at?: number, length?: number);
  available(): number;
  closed(): boolean;
  wait(ms: number): boolean;
  read(buf: Uint8Array, nonblock?: boolean): number;
}
/** The writing end of a stdin pipe (the controller, or a parent host process). */
export declare class PipeWriter {
  constructor(sab: SharedArrayBuffer, at?: number, length?: number);
  /** A new pipe's buffer: 16 header bytes plus the capacity rounded up to a power of two. */
  static create(capacity?: number): SharedArrayBuffer;
  write(data: Uint8Array): Promise<void>;
  close(): void;
}
