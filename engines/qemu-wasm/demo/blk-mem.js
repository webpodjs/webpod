// In-memory block server for the demo and tests: serves the webpod block request format
// (docs/design/abi.md, "Block requests") from a sparse Map of 64 KiB chunks. The real host uses
// webpod_fs::BlkServer in the FS Worker.
import { waitForMessage } from "./abi/index.js";

const CHUNK = 64 * 1024;
const OK = 0, IOERR = 1, UNSUPP = 2;

export class MemoryDisk {
  constructor(sizeBytes, { readOnly = false } = {}) {
    this.size = sizeBytes;
    this.readOnly = readOnly;
    this.chunks = new Map();
    this.stats = { reads: 0, writes: 0, flushes: 0, discards: 0, zeroes: 0, bytesRead: 0, bytesWritten: 0, maxQueued: 0 };
  }

  /** A read-only disk with the content of `bytes` (length must be a multiple of 512). */
  static fromBytes(bytes, options) {
    const disk = new MemoryDisk(bytes.length, options);
    disk.write(0, bytes);
    return disk;
  }

  read(off, len) {
    const out = new Uint8Array(len);
    for (let done = 0; done < len; ) {
      const pos = off + done, c = Math.floor(pos / CHUNK), at = pos % CHUNK;
      const n = Math.min(CHUNK - at, len - done);
      const chunk = this.chunks.get(c);
      if (chunk) out.set(chunk.subarray(at, at + n), done);
      done += n;
    }
    return out;
  }

  write(off, data) {
    for (let done = 0; done < data.length; ) {
      const pos = off + done, c = Math.floor(pos / CHUNK), at = pos % CHUNK;
      const n = Math.min(CHUNK - at, data.length - done);
      let chunk = this.chunks.get(c);
      if (!chunk) this.chunks.set(c, (chunk = new Uint8Array(CHUNK)));
      chunk.set(data.subarray(done, done + n), at);
      done += n;
    }
  }

  zero(off, len) {
    for (let done = 0; done < len; ) {
      const pos = off + done, c = Math.floor(pos / CHUNK), at = pos % CHUNK;
      const n = Math.min(CHUNK - at, len - done);
      if (n === CHUNK) this.chunks.delete(c);
      else this.chunks.get(c)?.fill(0, at, at + n);
      done += n;
    }
  }

  handle(msg) {
    const v = new DataView(msg.buffer, msg.byteOffset, msg.byteLength);
    const id = msg.length >= 4 ? v.getUint32(0, true) : 0;
    const done = (status, data) => {
      const out = new Uint8Array(12 + (data?.length ?? 0));
      const o = new DataView(out.buffer);
      o.setUint32(0, id, true);
      out[4] = status;
      o.setUint32(8, data?.length ?? 0, true);
      if (data) out.set(data, 12);
      return out;
    };
    if (msg.length < 24) return done(IOERR);
    const op = msg[4];
    const sector = Number(v.getBigUint64(8, true));
    const len = v.getUint32(16, true);
    const off = sector * 512;
    const range = (bytes) => off + bytes <= this.size;
    switch (op) {
      case 0: // IN
        if (len % 512 || !range(len) || msg.length !== 24) return done(IOERR);
        this.stats.reads++;
        this.stats.bytesRead += len;
        return done(OK, this.read(off, len));
      case 1: // OUT
        if (this.readOnly) return done(IOERR);
        if (len % 512 || !range(len) || msg.length !== 24 + len) return done(IOERR);
        this.stats.writes++;
        this.stats.bytesWritten += len;
        this.write(off, msg.subarray(24));
        return done(OK);
      case 4: // FLUSH
        this.stats.flushes++;
        return done(OK);
      case 11: // DISCARD
      case 13: // WRITE_ZEROES
        if (this.readOnly || !range(len * 512)) return done(IOERR);
        this.stats[op === 11 ? "discards" : "zeroes"]++;
        this.zero(off, len * 512);
        return done(OK);
      default:
        return done(UNSUPP);
    }
  }
}

/** Serves requests from `fromEngine` and pushes completions to `toEngine` until the page goes. */
export async function serveBlock(disk, fromEngine, toEngine, onError) {
  try {
    for (;;) {
      // Take everything queued (the engine keeps several requests in flight), then reply.
      const batch = [];
      for (let m = fromEngine.peek(); m; m = fromEngine.peek()) {
        batch.push(m.bytes.slice());
        m.release();
      }
      if (batch.length === 0) {
        await waitForMessage(fromEngine);
        continue;
      }
      disk.stats.maxQueued = Math.max(disk.stats.maxQueued, batch.length);
      for (const msg of batch) await toEngine.pushAsync(disk.handle(msg));
    }
  } catch (e) {
    onError?.(e);
  }
}
