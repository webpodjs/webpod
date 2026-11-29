// iOS has no ReadableStream async iteration: simulate that by hiding the prototype methods.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Pod, iterate, withAsyncIterator } from "../dist/index.js";
import { createMemoryBackend } from "../dist/testing/index.js";

function withoutNativeIteration(fn) {
  const proto = ReadableStream.prototype;
  const saved = [Symbol.asyncIterator, "values"].map((k) => [k, Object.getOwnPropertyDescriptor(proto, k)]);
  for (const [k] of saved) delete proto[k];
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [k, d] of saved) if (d) Object.defineProperty(proto, k, d);
    });
}

const streamOf = (...chunks) =>
  new ReadableStream({
    start(c) {
      for (const x of chunks) c.enqueue(x);
      c.close();
    },
  });

test("iterate() works without native iteration; break cancels and releases", () =>
  withoutNativeIteration(async () => {
    assert.equal(typeof streamOf()[Symbol.asyncIterator], "undefined");
    const got = [];
    for await (const c of iterate(streamOf(1, 2, 3))) got.push(c);
    assert.deepEqual(got, [1, 2, 3]);
    let cancelled = false;
    const s = new ReadableStream({ pull: (c) => c.enqueue(9), cancel: () => void (cancelled = true) });
    for await (const c of iterate(s)) {
      assert.equal(c, 9);
      break;
    }
    assert.ok(cancelled);
    assert.equal(s.locked, false);
    const kept = new ReadableStream({ pull: (c) => c.enqueue(1) });
    for await (const _ of iterate(kept, { preventCancel: true })) break;
    assert.equal(kept.locked, false);
    await assert.rejects(async () => {
      for await (const _ of iterate(new ReadableStream({ pull: (c) => c.error(new Error("boom")) }))) void _;
    }, /boom/);
  }));

test("withAsyncIterator patches the instance only", () =>
  withoutNativeIteration(async () => {
    const s = withAsyncIterator(streamOf("a", "b"));
    const got = [];
    for await (const c of s) got.push(c);
    assert.deepEqual(got, ["a", "b"]);
    assert.equal(typeof streamOf()[Symbol.asyncIterator], "undefined");
    assert.equal(Object.hasOwn(s, Symbol.asyncIterator), true);
  }));

test("SDK streams support for-await without native iteration", () =>
  withoutNativeIteration(async () => {
    const pod = await Pod.boot({ backend: createMemoryBackend() });
    let out = "";
    for await (const c of pod.spawn("echo", ["hi"]).stdout) out += new TextDecoder().decode(c);
    assert.equal(out, "hi\n");
    await pod.fs.writeFile("/f", streamOf(new Uint8Array([1, 2]), new Uint8Array([3])));
    let n = 0;
    for await (const c of pod.fs.createReadStream("/f")) n += c.length;
    assert.equal(n, 3);
    assert.equal((await pod.exec("cat", [], { stdin: "x" })).stdout, "x");
  }));
