// P9Vfs (src/p9-vfs.js) while another client changes the tree between its requests (npm installs at once on one
// cache): two sessions of p9-mem.js's tree, each change bumping the other's generation word, as the FS Worker's do.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { P9Vfs, p9Link } from "../src/p9-vfs.js";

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

// Clients of one tree whose posted requests reach the server only when the client next waits (call, drain), as a
// transport's do some time after they were sent; each change bumps the other's generation word.
function lazyClients() {
  const gens = [0, 1].map(() => new Int32Array(new SharedArrayBuffer(4)));
  const make = (i) => {
    const serve = session(() => Atomics.add(gens[1 - i], 0, 1), () => {});
    const queue = [];
    const flush = () => { while (queue.length) { const [msg, cb] = queue.shift(); const r = serve(msg).slice(); cb?.(r); } };
    return new P9Vfs({ call: (msg) => { msg = msg.slice(); flush(); return serve(msg).slice(); }, post: (msg, cb) => queue.push([msg.slice(), cb]), drain: flush, prefix: "/workspace", errname: (e) => ERR[e], creds: () => ({ uid: 0, gid: 0, umask: 0o22 }), gen: gens[i], msize: 65536 });
  };
  return { a: make(0), b: make(1) };
}

test("close: the fd's writes on their way reach the server before close returns, another client then reads them", { skip }, () => {
  const { a, b } = lazyClients(), d = "/workspace/close";
  a.mkdir(d);
  const fd = a.open(d + "/f", O.WRONLY | O.CREAT, 0o644);
  for (let i = 0; i < 4; i++) a.writeBehind(fd, te.encode("part" + i), 0, 5, i * 5);
  a.close(fd);
  assert.equal(read(b, d + "/f"), "part0part1part2part3");
  // A close with nothing on its way does not wait: what was posted before it reaches the server later, in order.
  const fd2 = a.open(d + "/g", O.WRONLY | O.CREAT, 0o644);
  a.write(fd2, te.encode("x"), 0, 1, 0);
  a.close(fd2);
  assert.equal(read(b, d + "/g"), "x");
});


test("read-ahead: a read-only open of what the caches say is no regular file reads nothing ahead", { skip }, () => {
  const gen = new Int32Array(new SharedArrayBuffer(4)), serve = session(() => {}, () => {});
  let reads = 0;
  const count = (msg) => { if (msg[4] === 116) reads++; return serve(msg.slice()).slice(); };
  const queue = [], flush = () => { while (queue.length) { const [msg, cb] = queue.shift(); cb?.(count(msg)); } };
  const v = new P9Vfs({ call: (msg) => { msg = msg.slice(); flush(); return count(msg); }, post: (msg, cb) => queue.push([msg.slice(), cb]), drain: flush, prefix: "/workspace", errname: (e) => ERR[e], creds: () => ({ uid: 0, gid: 0, umask: 0o22 }), gen, msize: 65536 });
  const d = "/workspace/ahead-kinds";
  v.mkdir(d);
  write(v, d + "/f", "x");
  v.mknod(d + "/fifo", 0o010644, 0);
  v.mkdir(d + "/sub");
  const opened = (p) => { const r0 = reads, fd = v.open(p, 0); v.close(fd); return reads - r0; };
  assert.equal(opened(d + "/f"), 1, "a file: its first bytes with the open");
  v.stat(d + "/fifo", true);
  assert.equal(opened(d + "/fifo"), 0, "a FIFO its stat says it is");
  assert.equal(opened(d + "/sub"), 0, "a directory this client made");
});

test("a tree's change drops every cached entry below it, and nothing else (touched's index of keys)", { skip }, () => {
  const gen = new Int32Array(new SharedArrayBuffer(4)), serve = session(() => {}, () => {});
  const v = new P9Vfs({ call: (msg) => serve(msg.slice()).slice(), prefix: "/workspace", errname: (e) => ERR[e], creds: () => ({ uid: 0, gid: 0, umask: 0o22 }), gen, msize: 65536 });
  const d = "/workspace/tree";
  for (const p of [d, d + "/a", d + "/a/b", d + "/a/b/c", d + "/ab", d + "/k"]) v.mkdir(p);
  const files = [d + "/a/x", d + "/a/b/y", d + "/a/b/c/z", d + "/ab/q", d + "/k/w"];
  for (const p of files) write(v, p, "1");
  for (const p of [...files, d + "/a/b/c", d + "/ab"]) { v.stat(p, true); v.stat(p, false); }
  assert.throws(() => v.stat(d + "/a/b/none", true), { code: "ENOENT" });
  // (a walk through the directories: their fids cached)
  write(v, d + "/a/b/c/z2", "2");
  const key = v.keyOf(d + "/a");
  const below = (k) => [...v.stats.keys()].filter((s) => s.startsWith(k + "/")).length + [...v.dirs.keys(), ...v.listings.keys()].filter((s) => s === k || s.startsWith(k + "/")).length;
  assert.ok(below(key) > 2, "entries below " + key + ": " + below(key));
  const others = [...v.stats.keys()].filter((s) => !s.startsWith(key + "/") && !s.startsWith(key + "\0")).sort();
  v.touched(d + "/a", true);
  assert.equal(below(key), 0);
  // (its sibling "ab" and the rest kept: the parent's own entries go, as before)
  const parent = v.keyOf(d);
  assert.deepEqual([...v.stats.keys()].filter((s) => !s.startsWith(parent + "\0")).sort(), others.filter((s) => !s.startsWith(parent + "\0")));
  assert.equal(read(v, d + "/ab/q"), "1");
  assert.equal(read(v, d + "/a/b/c/z"), "1");
});

//: a directory renamed or removed drops what listed, kinds and making know below it (unnamed's index of their keys,
// dirKeys; it looked at every key before), and nothing of its siblings', a name with the same prefix's (a, ab) too.
test("rename and rmdir of a directory: listed, kinds and making below it go, nothing else's (unnamed's index)", { skip }, () => {
  const { a: v } = lazyClients(), d = "/workspace/unnamed", k = "unnamed";
  const deep = Array.from({ length: 24 }, (_, i) => "n" + i);
  v.mkdir(d);
  for (const p of ["a", "a/x", "a/x/y", "ab", "ab/x", "a-b", "b", "b/x", "c"]) v.mkdir(d + "/" + p);
  for (let i = 0; i < deep.length; i++) v.mkdir(d + "/a/" + deep.slice(0, i + 1).join("/"));
  const known = (key) => v.listed.has(k + "/" + key) && v.kinds.has(k + "/" + key);
  const gone = (key) => !v.listed.has(k + "/" + key) && !v.kinds.has(k + "/" + key);
  const kept = ["ab", "ab/x", "a-b", "b", "b/x", "c"];
  for (const key of ["a", "a/x", "a/x/y", "a/" + deep.join("/"), ...kept]) assert.ok(known(key), key);
  // (a batch's mkdir in flight below a, and below ab: the names made in them meanwhile)
  v.makingDir(k + "/a/x/m"); v.named(k + "/a/x/m/q"); v.makingDir(k + "/ab/m"); v.named(k + "/ab/m/q");
  v.rename(d + "/a", d + "/z");
  for (const key of ["a", "a/x", "a/x/y", "a/" + deep.slice(0, 12).join("/"), "a/" + deep.join("/")]) assert.ok(gone(key), key);
  for (const key of kept) assert.ok(known(key), key);
  assert.equal(v.making.get(k + "/a/x/m").names.size, 0);
  assert.deepEqual([...v.making.get(k + "/ab/m").names], ["q"]);
  // rmdir, and a batch's rename (renameBegin)
  v.mkdir(d + "/b/x/w");
  v.rmdir(d + "/b/x/w");
  assert.ok(gone("b/x/w") && known("b/x") && known("b"));
  const fin = v.begin("rename", d + "/ab", d + "/y");
  v.drain();
  fin();
  for (const key of ["ab", "ab/x"]) assert.ok(gone(key), key);
  for (const key of ["a-b", "b", "b/x", "c"]) assert.ok(known(key), key);
  assert.equal(v.making.get(k + "/ab/m").names.size, 0);
  // (every key listed has is in the index, under its directories from the root's)
  const reach = new Set();
  for (const todo = [""]; todo.length; ) for (const n of v.dirKeys.get(todo.pop()) ?? []) { reach.add(n); todo.push(n); }
  for (const key of v.listed.keys()) if (key) assert.ok(reach.has(key), key);
});

test("a directory renamed away and another renamed to its name: what is below the name is there", { skip }, () => {
  const { a: v } = lazyClients(), d = "/workspace/unnamed2";
  for (const p of [d, d + "/a", d + "/a/sub"]) v.mkdir(p);
  v.rename(d + "/a", d + "/c");
  for (const p of [d + "/b", d + "/b/sub"]) v.mkdir(p);
  write(v, d + "/b/sub/f", "x");
  v.rename(d + "/b", d + "/a");
  // (a/sub was made here, empty: had it stayed listed, the stat would be ENOENT without a request)
  assert.equal(v.stat(d + "/a/sub/f", true).isDir, false);
  assert.equal(read(v, d + "/a/sub/f"), "x");
  assert.equal(v.stat(d + "/c/sub", true).isDir, true);
});

// The transport: each reply to its request in the order they were sent, a call's too. Rings of a fake
// server that answers one request at each pop, in order.
const fakeRings = (serve) => {
  const reqs = [], word = new Int32Array(new SharedArrayBuffer(4));
  const tx = { tryPush: (m) => { reqs.push(m.slice()); return true; }, waitTarget: () => [word, 0, 0] };
  const rx = { tryPop: () => (reqs.length ? serve(reqs.shift()) : null), prepareWait: () => false, waitTarget: () => [word, 0, 0] };
  return { tx, rx };
};
const linkOf = (tx, rx) => p9Link(tx, rx, { st: { calls: 0, posts: 0, bytesOut: 0, waits: 0, waitMs: 0 }, defer: (f) => f(), diag: () => {}, letGCRun: () => {}, waitGC: () => {}, wait: () => {}, waitAsync: () => ({ async: false }), setTimer: () => 0, clearTimer: () => {}, label: "test" });

test("p9Link: what a reply's callback posts while a call waits goes after the call's request, its reply after the call's", () => {
  // a message is [size u32, type, tag u16, its name's byte]; the reply its name + 100
  const msg = (c) => Uint8Array.of(8, 0, 0, 0, 1, 0, 0, c.charCodeAt(0));
  const { tx, rx } = fakeRings((m) => Uint8Array.of(8, 0, 0, 0, 2, 0, 0, m[7] + 100));
  const l = linkOf(tx, rx), got = [];
  const name = (r) => String.fromCharCode(r[7] - 100);
  l.post(msg("A"), (r) => { got.push("A:" + name(r)); l.post(msg("C"), (r2) => got.push("C:" + name(r2))); });
  got.push("call B:" + name(l.call(msg("B"))));
  l.drain();
  assert.deepEqual(got, ["A:A", "call B:B", "C:C"]);
  // a call in a callback (nested): its own reply too
  l.post(msg("D"), () => got.push("nested E:" + name(l.call(msg("E")))));
  got.push("call F:" + name(l.call(msg("F"))));
  assert.deepEqual(got.slice(3), ["nested E:E", "call F:F"]);
});

test("p9Link: a mkdir's cached walk, the tree changed meanwhile, then a call: the walk's clunk does not take the call's reply", { skip }, () => {
  const gens = [0, 1].map(() => new Int32Array(new SharedArrayBuffer(4)));
  const serve = [0, 1].map((i) => session(() => Atomics.add(gens[1 - i], 0, 1), () => {}));
  const { tx, rx } = fakeRings((m) => serve[0](m).slice());
  const { call, post, drain } = linkOf(tx, rx);
  const opts = { prefix: "/workspace", errname: (e) => ERR[e], creds: () => ({ uid: 0, gid: 0, umask: 0o22 }), msize: 65536 };
  const a = new P9Vfs({ ...opts, call, post, drain, gen: gens[0] });
  const b = new P9Vfs({ ...opts, call: (m) => serve[1](m.slice()).slice(), gen: gens[1] });
  const d = "/workspace/link";
  b.mkdir(d);
  write(b, d + "/f", "from b");
  // a's mkdir caches the new directory with a walk it posts (cacheMade); b changes the tree before a takes its reply
  a.mkdir(d + "/made");
  write(b, d + "/g", "b again");
  // a's next call (another mkdir's walk to its parent): the walk's reply, whose callback clunks its
  // fid (the tree changed), then the call's own
  a.mkdir(d + "/made2");
  assert.equal(read(a, d + "/f"), "from b");
  assert.deepEqual(a.readdir(d).map((e) => e[0]).sort(), ["f", "g", "made", "made2"]);
});

test("a stat the cache answers takes only the replies already in; one of a name a prefetch asked for waits for it, not asking again", { skip }, () => {
  const gen = new Int32Array(new SharedArrayBuffer(4)), serve = session(() => {}, () => {});
  const walked = new Map();
  const count = (msg) => {
    if (msg[4] === WALK && msg[15] > 0) { const d = new DataView(msg.buffer, msg.byteOffset); let at = 17, name; for (let i = 0; i < msg[15]; i++) { const n = d.getUint16(at, true); name = td.decode(msg.subarray(at + 2, at + 2 + n)); at += 2 + n; } walked.set(name, (walked.get(name) ?? 0) + 1); }
    return serve(msg.slice()).slice();
  };
  const queue = [], flush = () => { while (queue.length) { const [msg, cb] = queue.shift(); const r = count(msg); cb?.(r); } };
  // (poll: no reply is in yet)
  const v = new P9Vfs({ call: (msg) => { msg = msg.slice(); flush(); return count(msg); }, post: (msg, cb) => queue.push([msg.slice(), cb]), drain: flush, poll: () => {}, prefix: "/workspace", errname: (e) => ERR[e], creds: () => ({ uid: 0, gid: 0, umask: 0o22 }), gen, msize: 65536 });
  const d = "/workspace/prefetch-wait", names = Array.from({ length: 48 }, (_, i) => "f" + String(i).padStart(2, "0"));
  v.mkdir(d);
  for (const n of names) write(v, d + "/" + n, n);
  // (another client's change: what this one knows of the directory goes, the stats come from the server again)
  Atomics.add(gen, 0, 1);
  v.readdir(d);
  walked.clear();
  let posted = false;
  for (const n of names) {
    const before = queue.length;
    assert.equal(v.stat(d + "/" + n, false).size, 3, n);
    // a hit that sent the next prefetch left its replies on their way
    if (queue.length > before) posted = true;
  }
  assert.ok(posted, "a hit sent a prefetch and did not wait for it");
  assert.deepEqual([...walked].filter(([, k]) => k > 1), [], "a name walked twice");
  assert.equal(walked.size, names.length);
});

test("opens of a directory's files in readdir order: the next ones go ahead, each opened once; a change meanwhile is read as it is", { skip }, () => {
  const gens = [0, 1].map(() => new Int32Array(new SharedArrayBuffer(4)));
  const serves = [0, 1].map((i) => session(() => Atomics.add(gens[1 - i], 0, 1), () => {}));
  const lopens = new Map(), held = new Set(), walks = new Map();
  // a's requests: its Tlopens by name (its walks' last names by fid), the fids it holds
  const count = (msg) => {
    const d = new DataView(msg.buffer, msg.byteOffset);
    if (msg[4] === WALK) { const newfid = d.getUint32(11, true), k = d.getUint16(15, true); let at = 17, name = ""; for (let i = 0; i < k; i++) { const n = d.getUint16(at, true); name = td.decode(msg.subarray(at + 2, at + 2 + n)); at += 2 + n; } walks.set(newfid, name); }
    if (msg[4] === 12) { const name = walks.get(d.getUint32(7, true)); lopens.set(name, (lopens.get(name) ?? 0) + 1); }
    if (msg[4] === 120) held.delete(d.getUint32(7, true));
    const r = serves[0](msg.slice()).slice();
    if (msg[4] === WALK && r[4] === WALK + 1 && new DataView(r.buffer).getUint16(7, true) === d.getUint16(15, true)) held.add(d.getUint32(11, true));
    return r;
  };
  const queue = [], flush = () => { while (queue.length) { const [msg, cb] = queue.shift(); const r = count(msg); cb?.(r); } };
  const opts = { prefix: "/workspace", errname: (e) => ERR[e], creds: () => ({ uid: 0, gid: 0, umask: 0o22 }), msize: 65536 };
  const a = new P9Vfs({ ...opts, call: (msg) => { msg = msg.slice(); flush(); return count(msg); }, post: (msg, cb) => queue.push([msg.slice(), cb]), drain: flush, poll: () => {}, gen: gens[0] });
  const b = new P9Vfs({ ...opts, call: (msg) => serves[1](msg.slice()).slice(), gen: gens[1] });
  const d = "/workspace/opens-ahead", names = Array.from({ length: 40 }, (_, i) => "f" + String(i).padStart(2, "0"));
  b.mkdir(d);
  b.mkdir(d + "/sub");
  for (const n of names) write(b, d + "/" + n, "was " + n);
  const listed = a.readdir(d).map((e) => e[0]);
  const got = [];
  for (const n of listed) {
    if (n === "sub") continue;
    // another client's change of the next file, this client's of the one after it, while their opens are on their way
    if (n === "f10") write(a, d + "/f11", "now f11", O.WRONLY | 0o1000);
    if (n === "f30") write(b, d + "/f31", "now f31");
    a.stat(d + "/" + n, true);
    got.push(read(a, d + "/" + n));
  }
  assert.deepEqual(got, names.map((n) => (n === "f11" ? "now f11" : n === "f31" ? "now f31" : "was " + n)));
  assert.ok(a.cstats.opened >= 15, "opened ahead: " + a.cstats.opened);
  // (those opened ahead before a change, this client's in the directory or another's, again after it)
  assert.deepEqual([...lopens].filter(([n, k]) => k > 1 && n < "f10").map(([n]) => n), [], "opened twice");
  a.drain();
  // (but the directories' it caches)
  assert.equal(held.size, a.dirs.size, "fids left held");
});

test("lookups under a directory whose next directory is missing: it is listed at the fourth, the next ones answered here; another client's change is seen", { skip }, () => {
  const gens = [0, 1].map(() => new Int32Array(new SharedArrayBuffer(4)));
  const serves = [0, 1].map((i) => session(() => Atomics.add(gens[1 - i], 0, 1), () => {}));
  let requests = 0;
  const count = (msg) => { requests++; return serves[0](msg.slice()).slice(); };
  const queue = [], flush = () => { while (queue.length) { const [msg, cb] = queue.shift(); const r = count(msg); cb?.(r); } };
  const opts = { prefix: "/workspace", errname: (e) => ERR[e], creds: () => ({ uid: 0, gid: 0, umask: 0o22 }), msize: 65536 };
  const a = new P9Vfs({ ...opts, call: (msg) => { msg = msg.slice(); flush(); return count(msg); }, post: (msg, cb) => queue.push([msg.slice(), cb]), drain: flush, poll: () => {}, gen: gens[0] });
  const b = new P9Vfs({ ...opts, call: (msg) => serves[1](msg.slice()).slice(), gen: gens[1] });
  // git's loose objects of a clone whose objects are in a pack: <gitdir>/objects/<xx>/<rest>, no <xx> there
  const d = "/workspace/absent-dirs/objects";
  b.mkdir("/workspace/absent-dirs");
  b.mkdir(d);
  b.mkdir(d + "/pack");
  let before = 0;
  for (let i = 0; i < 16; i++) {
    const p = d + "/" + (10 + i).toString(16) + "/" + "0".repeat(38);
    if (i === 4) before = requests;
    assert.throws(() => a.stat(p, false), { code: "ENOENT" });
    assert.throws(() => a.open(p, 0), { code: "ENOENT" });
  }
  assert.equal(requests - before, 0, "requests once the directory was listed");
  // its own directory made there: there, and found
  a.mkdir(d + "/ff");
  write(a, d + "/ff/obj", "own");
  assert.equal(read(a, d + "/ff/obj"), "own");
  // another client's: seen (its change drops what this one knows)
  b.mkdir(d + "/aa");
  write(b, d + "/aa/obj", "other");
  assert.equal(read(a, d + "/aa/obj"), "other");
  assert.equal(a.stat(d + "/aa/obj", false).size, 5);
});

test("a write to a file its fd made brings the attributes for the fstat after it; a change since sends the fstat", { skip }, () => {
  const gens = [0, 1].map(() => new Int32Array(new SharedArrayBuffer(4)));
  const serves = [0, 1].map((i) => session(() => Atomics.add(gens[1 - i], 0, 1), () => {}));
  const getattrs = { n: 0 };
  const count = (msg) => { if (msg[4] === 24) getattrs.n++; return serves[0](msg.slice()).slice(); };
  const queue = [], flush = () => { while (queue.length) { const [msg, cb] = queue.shift(); const r = count(msg); cb?.(r); } };
  const opts = { prefix: "/workspace", errname: (e) => ERR[e], creds: () => ({ uid: 0, gid: 0, umask: 0o22 }), msize: 65536 };
  const a = new P9Vfs({ ...opts, call: (msg) => { msg = msg.slice(); flush(); return count(msg); }, post: (msg, cb) => queue.push([msg.slice(), cb]), drain: flush, poll: () => {}, gen: gens[0] });
  const b = new P9Vfs({ ...opts, call: (msg) => serves[1](msg.slice()).slice(), gen: gens[1] });
  const d = "/workspace/wrote-stat";
  a.mkdir(d);
  // a checkout's file: open, write, fstat, close
  const fd = a.open(d + "/f", O.WRONLY | O.CREAT, 0o644);
  a.write(fd, te.encode("hello"), 0, 5, -1);
  const g0 = getattrs.n, st = a.fstat(fd);
  assert.equal(getattrs.n, g0, "a getattr of its own");
  assert.equal(st.size, 5);
  assert.deepEqual(st, b.stat(d + "/f", false));
  // written again: the new size; another client's change of it: asked again
  a.write(fd, te.encode("!!"), 0, 2, -1);
  assert.equal(a.fstat(fd).size, 7);
  const g1 = getattrs.n;
  write(b, d + "/f", "other", O.WRONLY | O.CREAT | 0o1000);
  assert.equal(a.fstat(fd).size, 5);
  assert.equal(getattrs.n, g1 + 1);
  a.close(fd);
  // a file opened to read and write, not made: no getattr with its writes
  const fd2 = a.open(d + "/f", 2, 0);
  const g2 = getattrs.n;
  a.write(fd2, te.encode("x"), 0, 1, 0);
  assert.equal(getattrs.n, g2);
  a.close(fd2);
});
