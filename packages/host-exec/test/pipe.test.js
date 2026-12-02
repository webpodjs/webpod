// src/pipe.js: a host process's stdin (and its fds 3 and up from a parent) in a SharedArrayBuffer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PipeReader, PipeWriter } from "../src/pipe.js";

test("the bytes written right before the close are read before EOF", () => {
  const sab = PipeWriter.create(16), w = new PipeWriter(sab), r = new PipeReader(sab);
  // The writer's last write and its close come between the reader's look at the data (none) and its look at the close.
  const closed = r.closed.bind(r);
  let raced = false;
  r.closed = () => {
    if (!raced) { raced = true; w.write(new Uint8Array([98])); w.close(); }
    return closed();
  };
  const buf = new Uint8Array(4);
  assert.equal(r.read(buf, true), 1);
  assert.equal(buf[0], 98);
  assert.equal(r.read(buf, true), 0);
  assert.ok(raced);
});
