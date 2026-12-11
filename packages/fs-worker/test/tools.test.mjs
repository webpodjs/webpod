// The webpod-tools share's store (src/tools.js): publishing a package's tarball over 9P, reading it back, what it
// refuses, eviction.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ToolStore, digest, memoryBackend, untar } from "../src/tools.js";

const te = new TextEncoder(), td = new TextDecoder();

/** A gzip'd tarball of entries [path, data, mode?] under package/, as npm packs one. */
async function tgz(entries) {
  const blocks = [];
  const header = (name, size, mode, type) => {
    const h = new Uint8Array(512);
    h.set(te.encode(name).subarray(0, 100), 0);
    const oct = (v, n) => te.encode(v.toString(8).padStart(n - 1, "0") + "\0");
    h.set(oct(mode, 8), 100);
    h.set(oct(0, 8), 108);
    h.set(oct(0, 8), 116);
    h.set(oct(size, 12), 124);
    h.set(oct(0, 12), 136);
    h.set(te.encode("        "), 148);
    h[156] = type.charCodeAt(0);
    h.set(te.encode("ustar\0"), 257);
    h.set(te.encode("00"), 263);
    let sum = 0;
    for (const b of h) sum += b;
    h.set(te.encode(sum.toString(8).padStart(6, "0") + "\0 "), 148);
    return h;
  };
  for (const [p, data, mode = 0o644] of entries) {
    const body = typeof data === "string" ? te.encode(data) : data;
    blocks.push(header("package/" + p, body.length, mode, "0"), body, new Uint8Array((512 - (body.length % 512)) % 512));
  }
  blocks.push(new Uint8Array(1024));
  const tar = new Blob(blocks);
  return new Uint8Array(await new Response(tar.stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
}

const PJ = JSON.stringify({ name: "@webpodjs/tool-demo", version: "1.0.0-wp.1", webpod: { abi: "wasip1", commands: { demo: { wasm: "bin/demo.wasm" } } } });

/** A 9P request: type, then [kind, value] fields (u8 u16 u32 u64 s bytes). */
function msg(type, ...fields) {
  const bytes = [0, 0, 0, 0, type, 1, 0];
  const push = (n, v) => { for (let i = 0; i < n; i++) bytes.push(Number((BigInt(v) >> BigInt(8 * i)) & 0xffn)); };
  for (const [k, v] of fields) {
    if (k === "s") { const b = te.encode(v); push(2, b.length); bytes.push(...b); }
    else if (k === "bytes") bytes.push(...v);
    else push({ u8: 1, u16: 2, u32: 4, u64: 8 }[k], v);
  }
  const m = Uint8Array.from(bytes);
  new DataView(m.buffer).setUint32(0, m.length, true);
  return m;
}

/** A session that speaks 9P to the store: walk, open, read, write, close by path. */
function client(session) {
  let next = 10;
  const ask = async (m) => {
    const r = await session.p9Fast(m);
    const v = new DataView(r.buffer, r.byteOffset);
    if (r[4] === 7) { const e = new Error("errno " + v.getUint32(7, true)); e.errno = v.getUint32(7, true); throw e; }
    return { r, v };
  };
  const attach = async () => { await ask(msg(100, ["u32", 65536], ["s", "9P2000.L"])); await ask(msg(104, ["u32", 1], ["u32", 0], ["s", ""], ["s", ""], ["u32", 0])); };
  const walk = async (path) => {
    const names = path.split("/").filter(Boolean), fid = next++;
    const { v } = await ask(msg(110, ["u32", 1], ["u32", fid], ["u16", names.length], ...names.map((n) => ["s", n])));
    if (v.getUint16(7, true) !== names.length) { const e = new Error("ENOENT"); e.errno = 2; throw e; }
    return fid;
  };
  return {
    attach,
    walk,
    async read(path) {
      const fid = await walk(path);
      await ask(msg(12, ["u32", fid], ["u32", 0]));
      const parts = [];
      for (let off = 0; ; ) {
        const { r, v } = await ask(msg(116, ["u32", fid], ["u64", off], ["u32", 4096]));
        const n = v.getUint32(7, true);
        if (!n) break;
        parts.push(r.slice(11, 11 + n));
        off += n;
      }
      await ask(msg(120, ["u32", fid]));
      return new Uint8Array(await new Blob(parts).arrayBuffer());
    },
    async create(dir, name, data) {
      const fid = await walk(dir);
      await ask(msg(14, ["u32", fid], ["s", name], ["u32", 0o1101], ["u32", 0o644], ["u32", 0]));
      for (let off = 0; off < data.length; off += 1000) await ask(msg(118, ["u32", fid], ["u64", off], ["u32", Math.min(1000, data.length - off)], ["bytes", data.subarray(off, off + 1000)]));
      await ask(msg(120, ["u32", fid]));
    },
    async list(path) {
      const fid = await walk(path);
      await ask(msg(12, ["u32", fid], ["u32", 0]));
      const { r, v } = await ask(msg(40, ["u32", fid], ["u64", 0], ["u32", 8192]));
      const n = v.getUint32(7, true), names = [];
      for (let o = 11; o < 11 + n; ) { const l = v.getUint16(o + 22, true); names.push(td.decode(r.subarray(o + 24, o + 24 + l))); o += 24 + l; }
      await ask(msg(120, ["u32", fid]));
      return names.filter((x) => x !== "." && x !== "..");
    },
    ask,
  };
}

test("a package published over 9P is in the store under its own sha512, its files as wpm unpacks them", async () => {
  const backend = memoryBackend();
  const store = new ToolStore({ backend });
  const c = client(store.forHost("h"));
  await c.attach();
  assert.deepEqual(JSON.parse(td.decode(await c.read(".webpod-store.json"))), { version: 1, writable: true });
  const pkg = await tgz([["package.json", PJ], ["bin/demo.wasm", new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]), 0o755], ["README.md", "# demo\n"]]);
  const { key } = await digest(pkg);
  await c.create(".incoming", "x.tgz", pkg);
  assert.deepEqual((await c.list("")).sort(), [".incoming", ".webpod-store.json", key]);
  assert.deepEqual(await c.list(".incoming"), []);
  assert.equal(td.decode(await c.read(key + "/package.json")), PJ);
  assert.deepEqual([...await c.read(key + "/bin/demo.wasm")], [0, 97, 115, 109, 1, 0, 0, 0]);
  assert.deepEqual(await c.list(key), ["README.md", "bin", "package.json"]);
  const index = JSON.parse(td.decode(backend.entries.get(key).get(".store.json")));
  assert.equal(index.name, "@webpodjs/tool-demo");
  assert.deepEqual(index.files["bin/demo.wasm"], [8, 0o755]);
  // Another Worker (another tab) finds it there; publishing it again changes nothing.
  const other = new ToolStore({ backend });
  const again = await other.publish(pkg);
  assert.equal(again.key, key);
  const c2 = client(other.forHost("g"));
  await c2.attach();
  assert.equal(td.decode(await c2.read(key + "/README.md")), "# demo\n");
});

test("what the store refuses: not a gzip, no webpod manifest, dependencies; writes outside .incoming", async () => {
  const store = new ToolStore({ backend: memoryBackend() });
  const c = client(store.forHost("h"));
  await c.attach();
  await assert.rejects(c.create(".incoming", "a", te.encode("not a tarball")), (e) => e.errno === 22);
  await assert.rejects(c.create(".incoming", "b", await tgz([["package.json", JSON.stringify({ name: "x", version: "1.0.0" })]])), (e) => e.errno === 22);
  await assert.rejects(c.create(".incoming", "c", await tgz([["package.json", JSON.stringify({ name: "x", version: "1.0.0", webpod: { commands: {} }, dependencies: { y: "1" } })]])), (e) => e.errno === 22);
  assert.deepEqual((await c.list("")).sort(), [".incoming", ".webpod-store.json"]);
  await assert.rejects(c.create("", "y", te.encode("x")), (e) => e.errno === 30);
});

test("no store (an ephemeral pod without the origin's caches): the marker says so, nothing is taken", async () => {
  const store = new ToolStore({ backend: null });
  const c = client(store.forHost("h"));
  await c.attach();
  assert.deepEqual(JSON.parse(td.decode(await c.read(".webpod-store.json"))), { version: 1, writable: false });
  await assert.rejects(c.create(".incoming", "x", te.encode("x")), (e) => e.errno === 30);
});

test("untar: the first directory stripped, nothing outside, modes 0755 or 0644", async () => {
  const { files } = await untar(await tgz([["a/b.txt", "b", 0o600], ["../evil", "x"], ["x.sh", "#!/bin/sh", 0o700]]));
  assert.deepEqual([...files.keys()].sort(), ["a/b.txt", "x.sh"]);
  assert.equal(files.get("a/b.txt").mode, 0o644);
  assert.equal(files.get("x.sh").mode, 0o755);
});

test("eviction: least recently used first, never an entry a Worker uses", async () => {
  const backend = memoryBackend();
  let now = 1000;
  const held = new Set();
  // Web Locks as far as the store uses them: shared use locks held, an ifAvailable exclusive one refused while held.
  const locks = {
    async request(name, options, f) {
      if (typeof options === "function") return options({ name });
      if (options.mode === "shared") { held.add(name); return f({ name }); }
      if (options.ifAvailable) return f(held.has(name) ? null : { name });
      return f({ name });
    },
  };
  const user = new ToolStore({ backend, locks, now: () => now });
  const make = async (n) => tgz([["package.json", JSON.stringify({ name: "@webpodjs/tool-p" + n, version: "1.0.0", webpod: { abi: "wasip1", commands: { ["p" + n]: { wasm: "p.wasm" } } } })], ["p.wasm", new Uint8Array(1000)]]);
  const keys = [];
  for (const n of [1, 2, 3]) { now += 1000; keys.push((await user.publish(await make(n))).key); }
  // The second is read (used) by a Worker that lives on: kept.
  const c = client(user.forHost("h"));
  await c.attach();
  await c.read(keys[1] + "/p.wasm");
  const evictor = new ToolStore({ backend, locks });
  const removed = await evictor.evict(1500);
  assert.equal(removed >= 1500, true);
  const left = await backend.keys();
  assert.equal(left.includes(keys[1]), true);
  assert.equal(left.includes(keys[0]), false);
});
