// A file's gzip copy (src/host-exec/gzip.ts): its header read, decoded into a SharedArrayBuffer of the size the header
// says, a plain gzip and a copy the host decoded taken too, a missing copy null, a broken one an error.
import assert from "node:assert/strict";
import { test } from "node:test";
import zlib from "node:zlib";
import { fetchGzipShared, gzipHeader, gzipUrl } from "../dist/host-exec/gzip.js";

/** gzip with the size in the header's extra field ("WP"), as webpod's builds write it. */
function sized(data, size = data.length) {
  const head = Buffer.from([0x1f, 0x8b, 8, 4, 0, 0, 0, 0, 2, 0xff, 12, 0]);
  const extra = Buffer.alloc(12);
  extra.write("WP", 0, "latin1");
  extra.writeUInt16LE(8, 2);
  extra.writeBigUInt64LE(BigInt(size), 4);
  const tail = Buffer.alloc(8);
  tail.writeUInt32LE(zlib.crc32(data), 0);
  tail.writeUInt32LE(data.length >>> 0, 4);
  return Buffer.concat([head, extra, zlib.deflateRawSync(data, { level: 9 }), tail]);
}

const file = Buffer.from(Array.from({ length: 200_000 }, (_, i) => (i * 7) % 251));
// Small chunks first: the header comes in pieces.
const chunked = (b) => new ReadableStream({ start(c) { for (let i = 0; i < b.length; i += i < 40 ? 3 : 8192) c.enqueue(new Uint8Array(b.subarray(i, i + (i < 40 ? 3 : 8192)))); c.close(); } });

async function withFetch(bodies, f) {
  const real = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url, init) => {
    asked.push([String(url), init?.priority]);
    const b = bodies[String(url)];
    return b === undefined ? new Response("not found", { status: 404 }) : new Response(chunked(b));
  };
  try {
    return await f(asked);
  } finally {
    globalThis.fetch = real;
  }
}

test("gzipUrl puts .gz after the path", () => {
  assert.equal(gzipUrl("https://a.test/hx/tree.bin"), "https://a.test/hx/tree.bin.gz");
  assert.equal(gzipUrl("https://a.test/hx/tree.bin?v=2"), "https://a.test/hx/tree.bin.gz?v=2");
});

test("gzipHeader: the size of the WP subfield, none in a plain gzip, null for another format, undefined until whole", () => {
  const s = sized(file);
  assert.deepEqual(gzipHeader(s), { size: file.length });
  assert.equal(gzipHeader(s.subarray(0, 15)), undefined);
  assert.equal(gzipHeader(s.subarray(0, 1)), undefined);
  assert.deepEqual(gzipHeader(zlib.gzipSync(file)), { size: null });
  assert.equal(gzipHeader(file), null);
  assert.equal(gzipHeader(new Uint8Array([0x1f, 0x00])), null);
});

test("fetchGzipShared: the file from its copy, at the size its header says, or through a copy for a plain gzip", async () => {
  for (const body of [sized(file), zlib.gzipSync(file, { level: 9 })]) {
    const sab = await withFetch({ "https://a.test/t.bin.gz": body }, (asked) => fetchGzipShared("https://a.test/t.bin", { priority: "high" }).then((r) => (assert.deepEqual(asked, [["https://a.test/t.bin.gz", "high"]]), r)));
    assert.ok(sab instanceof SharedArrayBuffer);
    assert.deepEqual(Buffer.from(new Uint8Array(sab)), file);
  }
});

test("fetchGzipShared: null without a copy or for a body that is not gzip; an error when it is broken", async () => {
  assert.equal(await withFetch({}, () => fetchGzipShared("https://a.test/t.bin")), null);
  // (Content-Encoding: gzip on the copy, which the browser decoded; an app's fallback page: the file itself is fetched)
  assert.equal(await withFetch({ "https://a.test/t.bin.gz": file }, () => fetchGzipShared("https://a.test/t.bin")), null);
  assert.equal(await withFetch({ "https://a.test/t.bin.gz": Buffer.from("<!doctype html>") }, () => fetchGzipShared("https://a.test/t.bin")), null);
  assert.equal(await withFetch({ "https://a.test/t.bin.gz": Buffer.alloc(0) }, () => fetchGzipShared("https://a.test/t.bin")), null);
  const s = sized(file);
  await assert.rejects(withFetch({ "https://a.test/t.bin.gz": s.subarray(0, s.length - 100) }, () => fetchGzipShared("https://a.test/t.bin")));
  await assert.rejects(withFetch({ "https://a.test/t.bin.gz": sized(file, file.length - 1) }, () => fetchGzipShared("https://a.test/t.bin")), /more than the/);
  await assert.rejects(withFetch({ "https://a.test/t.bin.gz": sized(file, file.length + 1) }, () => fetchGzipShared("https://a.test/t.bin")), /of the/);
  await assert.rejects(withFetch({ "https://a.test/t.bin.gz": s.subarray(0, 14) }, () => fetchGzipShared("https://a.test/t.bin")), /cut short/);
});
