// A large file's gzip copy next to it (`<url>.gz`): CDNs compress text, not application/octet-stream, so npm's tree for
// host processes (tree.bin, 17 MB) went over the network whole; its gzip copy is a quarter of that. Fetched first where
// the browser has DecompressionStream, decoded as it comes; the file itself otherwise (none there, a format not known).
//
// The copy is gzip (RFC 1952) and may carry the file's size in its header's extra field, subfield "WP" (8 bytes,
// little-endian), as webpod's builds write it: the file is then decoded straight into a SharedArrayBuffer of that size.
// A plain gzip (`gzip -9 -k tree.bin`) is decoded too, through one more copy. A body that is not gzip (a host that
// sent the copy with Content-Encoding, which the browser decoded; an app's fallback page for a path it has not got)
// is not taken: the file itself is fetched.

/** `url` with `.gz` after its path (a query stays after it). */
export function gzipUrl(url: string): string {
  const u = new URL(url, globalThis.location?.href);
  u.pathname += ".gz";
  return u.href;
}

/**
 * What the first bytes of a body say: `undefined` until they hold the whole gzip header, `{ size }` for gzip (the
 * file's size from the "WP" subfield, or null), `null` for something else.
 */
export function gzipHeader(head: Uint8Array): { size: number | null } | null | undefined {
  if (head.length < 2) return head.length && head[0] !== 0x1f ? null : undefined;
  if (head[0] !== 0x1f || head[1] !== 0x8b) return null;
  if (head.length < 10) return undefined;
  if (head[2] !== 8) return null;
  if (!(head[3] & 4)) return { size: null };
  if (head.length < 12) return undefined;
  const end = 12 + (head[10] | (head[11] << 8));
  if (head.length < end) return undefined;
  for (let o = 12; o + 4 <= end; ) {
    const len = head[o + 2] | (head[o + 3] << 8);
    if (head[o] === 0x57 && head[o + 1] === 0x50 && len === 8 && o + 12 <= end) {
      const n = Number(new DataView(head.buffer, head.byteOffset + o + 4, 8).getBigUint64(0, true));
      return { size: Number.isSafeInteger(n) ? n : null };
    }
    o += 4 + len;
  }
  return { size: null };
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (!a.length) return b;
  const c = new Uint8Array(a.length + b.length);
  c.set(a);
  c.set(b, a.length);
  return c;
}

/** Every chunk of `stream` into a new SharedArrayBuffer (the chunks kept, then copied once). */
async function collectShared(stream: ReadableStream<Uint8Array>): Promise<SharedArrayBuffer> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
  }
  const sab = new SharedArrayBuffer(total), out = new Uint8Array(sab);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return sab;
}

/**
 * The file at `url` from its gzip copy (`<url>.gz`), on a SharedArrayBuffer; null when there is none (not ok: 404;
 * a body that is not gzip), or the browser has no DecompressionStream. Rejects when the copy is cut short or corrupt
 * (the caller then fetches the file itself).
 */
export async function fetchGzipShared(url: string, init?: RequestInit): Promise<SharedArrayBuffer | null> {
  if (typeof DecompressionStream !== "function") return null;
  const r = await fetch(gzipUrl(url), init);
  if (!r.ok || !r.body) {
    await r.body?.cancel().catch(() => {});
    return null;
  }
  const reader = r.body.getReader();
  let head: Uint8Array = new Uint8Array(0);
  let info: { size: number | null } | null | undefined;
  let ended = false;
  while ((info = gzipHeader(head)) === undefined) {
    const { done, value } = await reader.read();
    if (done) {
      ended = true;
      break;
    }
    head = concat(head, value);
  }
  if (info === undefined && head.length) throw new Error(`${gzipUrl(url)}: cut short in its header`);
  if (!info) {
    if (!ended) await reader.cancel().catch(() => {});
    return null;
  }
  // The bytes read, then the rest of the body.
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      if (head.length) c.enqueue(head);
      if (ended) c.close();
    },
    async pull(c) {
      const { done, value } = await reader.read();
      if (done) c.close();
      else c.enqueue(value);
    },
    cancel(why) {
      return reader.cancel(why);
    },
  });
  const out = body.pipeThrough(new DecompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>);
  if (info.size === null) return collectShared(out);
  const size = info.size, sab = new SharedArrayBuffer(size), bytes = new Uint8Array(sab);
  const dec = out.getReader();
  let at = 0;
  for (;;) {
    const { done, value } = await dec.read();
    if (done) break;
    if (at + value.length > size) {
      await dec.cancel().catch(() => {});
      throw new Error(`${gzipUrl(url)}: more than the ${size} bytes its header says`);
    }
    bytes.set(value, at);
    at += value.length;
  }
  if (at !== size) throw new Error(`${gzipUrl(url)}: ${at} of the ${size} bytes its header says`);
  return sab;
}
