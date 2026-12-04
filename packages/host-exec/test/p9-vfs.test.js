// P9Vfs (src/p9-vfs.js) while another client changes the tree between its requests (npm installs at once on one
// cache): two sessions of p9-mem.js's tree, each change bumping the other's generation word, as the FS Worker's do.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { P9Vfs } from "../src/p9-vfs.js";

// p9-mem.js is the browser tests' server Worker (it imports dist/abi).
const built = existsSync(new URL("../dist/abi/index.js", import.meta.url));
globalThis.self ??= {};
const { session } = built ? await import("./p9-mem.js") : {};
const skip = !built && "dist/ is not built";
const ERR = { 2: "ENOENT", 9: "EBADF", 17: "EEXIST", 20: "ENOTDIR", 21: "EISDIR", 39: "ENOTEMPTY" };
const O = { WRONLY: 1, CREAT: 0o100, APPEND: 0o2000 };
const WALK = 110, LCREATE = 14;
const te = new TextEncoder(), td = new TextDecoder();

/** Clients a and b of one tree; a's requests go through hook.f first (where b changes the tree). */
function clients() {
  const gens = [0, 1].map(() => new Int32Array(new SharedArrayBuffer(4)));
  const serve = [0, 1].map((i) => session(() => Atomics.add(gens[1 - i], 0, 1), () => {}));
  const hook = { f: null };
  // Copies: a client's messages are views of its encoder's buffer, which the other's use too (one realm here).
  const make = (i) => new P9Vfs({ call: (msg) => { msg = msg.slice(); if (i === 0) hook.f?.(msg); return serve[i](msg).slice(); }, prefix: "/workspace", errname: (e) => ERR[e], creds: () => ({ uid: 0, gid: 0, umask: 0o22 }), gen: gens[i], msize: 65536 });
  return { a: make(0), b: make(1), hook };
}
/** At a's first request of this type, b's change first. */
const at = (hook, type, change) => { hook.f = (msg) => { if (msg[4] === type) { hook.f = null; change(); } }; };
const write = (v, path, text, flags = O.WRONLY | O.CREAT) => { const fd = v.open(path, flags, 0o644); try { v.write(fd, te.encode(text), 0, text.length, -1); } finally { v.close(fd); } };
const read = (v, path) => { const fd = v.open(path, 0); try { return td.decode(v.readAll(fd)); } finally { v.close(fd); } };

for (const over of [false, true]) {
  test("rename" + (over ? " over a file" : "") + ": another client's changes while it looks the two parents up", { skip }, () => {
    const { a, b, hook } = clients(), d = "/workspace/rename" + (over ? "-over" : "");
    for (const p of [d, d + "/tmp", d + "/out"]) a.mkdir(p);
    write(a, d + "/tmp/x", "new");
    if (over) write(a, d + "/out/x", "old");
    // b's change: a's next lookup drops its caches and walks to the source's parent; another one there: its lookup of
    // the destination's parent drops them again (the source's parent's fid with them, before: the walk to the
    // destination's took it, and the rename looked its source up there).
    write(b, d + "/b1", "b");
    at(hook, WALK, () => write(b, d + "/b2", "b"));
    a.rename(d + "/tmp/x", d + "/out/x");
    assert.equal(read(b, d + "/out/x"), "new");
    assert.throws(() => read(b, d + "/tmp/x"), { code: "ENOENT" });
  });
}

test("open with O_CREAT, no O_EXCL: the file another client made between the walk and the create is opened", { skip }, () => {
  const { a, b, hook } = clients(), d = "/workspace/append";
  a.mkdir(d);
  at(hook, LCREATE, () => write(b, d + "/log", "b\n", O.WRONLY | O.CREAT | O.APPEND));
  write(a, d + "/log", "a\n", O.WRONLY | O.CREAT | O.APPEND);
  assert.equal(read(b, d + "/log"), "b\na\n");
});
