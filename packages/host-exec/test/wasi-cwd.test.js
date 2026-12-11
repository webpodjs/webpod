// wasi-cwd.js: a wasm32-wasip1 program's wasi-libc current directory set to the process's, on a module made here as
// wasi-libc's getcwd and malloc are compiled (a global's address read with i32.const 0; i32.load offset=X, ERANGE).
import assert from "node:assert/strict";
import { test } from "node:test";
import { CWD_MARK, setCwd, withCwdCandidates } from "../src/wasi-cwd.js";

const uleb = (n) => { const o = []; do { let x = n & 0x7f; n >>>= 7; if (n) x |= 0x80; o.push(x); } while (n); return o; };
const str = (s) => [...uleb(s.length), ...new TextEncoder().encode(s)];
const section = (id, body) => [id, ...uleb(body.length), ...body];
const vec = (items) => [...uleb(items.length), ...items.flat()];
const body = (code) => [...uleb(code.length + 1), 0x00, ...code];

/**
 * A module with a getcwd (the pointer at 32, and ERANGE's 68 in the same function), malloc (a bump allocator), and
 * data: "/" at 16 and a pointer to it at 32; `others`: more pointers to that "/" read by the getcwd function too;
 * `chdir`: a chdir export (it stores its argument at 32); `exportCwd`: __wasilibc_cwd exported (its address, 32);
 * `malloc: false`: none exported.
 */
function program({ erange = true, others = [], chdir = false, exportCwd = false, malloc = true } = {}) {
  const loads = [32, ...others].flatMap((x) => [0x41, 0x00, 0x28, 0x02, ...uleb(x), 0x1a]);
  const getcwd = [...loads, ...(erange ? [0x41, 0xc4, 0x00, 0x1a] : []), 0x41, 0x00, 0x28, 0x02, 32, 0x0b];
  const bump = [0x23, 0x00, 0x23, 0x00, 0x20, 0x00, 0x6a, 0x24, 0x00, 0x0b];
  const setter = [0x41, 0x00, 0x20, 0x00, 0x36, 0x02, 32, 0x41, 0x00, 0x0b];
  const data = [[0x00, 0x41, 16, 0x0b, ...uleb(2), 0x2f, 0x00], [0x00, 0x41, 32, 0x0b, ...uleb(4), 16, 0, 0, 0], ...others.map((x) => [0x00, 0x41, ...uleb(x), 0x0b, ...uleb(4), 16, 0, 0, 0])];
  const exports = [[...str("memory"), 0x02, 0x00], [...str("getcwd"), 0x00, 0x00], ...(malloc ? [[...str("malloc"), 0x00, 0x01]] : []), ...(chdir ? [[...str("chdir"), 0x00, 0x02]] : []), ...(exportCwd ? [[...str("__wasilibc_cwd"), 0x03, 0x01]] : [])];
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...section(1, vec([[0x60, 0x00, 0x01, 0x7f], [0x60, 0x01, 0x7f, 0x01, 0x7f]])),
    ...section(3, vec([[0x00], [0x01], [0x01]])),
    ...section(5, vec([[0x00, 0x01]])),
    ...section(6, vec([[0x7f, 0x01, 0x41, ...uleb(1024), 0x0b], [0x7f, 0x00, 0x41, 32, 0x0b]])),
    ...section(7, vec(exports)),
    ...section(10, vec([body(getcwd), body(bump), body(setter)])),
    ...section(11, vec(data)),
  ]);
}

const cString = (memory, p) => { const u8 = new Uint8Array(memory.buffer); let e = p; while (u8[e]) e++; return new TextDecoder().decode(u8.subarray(p, e)); };

test("the cwd candidates go into a custom section; setCwd points wasi-libc's cwd at the process's directory", () => {
  const bytes = withCwdCandidates(program());
  const module = new WebAssembly.Module(bytes);
  assert.equal(WebAssembly.Module.customSections(module, CWD_MARK).length, 1);
  const instance = new WebAssembly.Instance(module);
  assert.equal(cString(instance.exports.memory, instance.exports.getcwd()), "/");
  assert.equal(setCwd(module, instance, "/workspace/app"), true);
  assert.equal(cString(instance.exports.memory, instance.exports.getcwd()), "/workspace/app");
  // Once is enough: the bytes keep their section, the module its candidates.
  assert.equal(withCwdCandidates(bytes), bytes);
});

test("nothing changes without a getcwd, with two pointers to \"/\", for \"/\" or without the section", () => {
  const plain = program({ erange: false });
  assert.equal(withCwdCandidates(plain), plain);
  const two = new WebAssembly.Module(withCwdCandidates(program({ others: [48] })));
  const i2 = new WebAssembly.Instance(two);
  assert.equal(setCwd(two, i2, "/workspace/app"), false);
  assert.equal(cString(i2.exports.memory, i2.exports.getcwd()), "/");
  const one = new WebAssembly.Module(withCwdCandidates(program()));
  assert.equal(setCwd(one, new WebAssembly.Instance(one), "/"), false);
  const none = new WebAssembly.Module(program());
  assert.equal(setCwd(none, new WebAssembly.Instance(none), "/workspace/app"), false);
  assert.equal(withCwdCandidates(new Uint8Array([1, 2, 3])).length, 3);
  // no malloc to copy the path into
  const noMalloc = new WebAssembly.Module(withCwdCandidates(program({ malloc: false })));
  const i3 = new WebAssembly.Instance(noMalloc);
  assert.equal(setCwd(noMalloc, i3, "/workspace/app"), false);
  assert.equal(cString(i3.exports.memory, i3.exports.getcwd()), "/");
});

test("an exported chdir or __wasilibc_cwd is used rather than the candidates", () => {
  // chdir: no candidates needed (no ERANGE in getcwd)
  const viaChdir = new WebAssembly.Module(program({ erange: false, chdir: true }));
  const i1 = new WebAssembly.Instance(viaChdir);
  assert.equal(setCwd(viaChdir, i1, "/workspace/app"), true);
  assert.equal(cString(i1.exports.memory, i1.exports.getcwd()), "/workspace/app");
  // __wasilibc_cwd's address, though the candidates would be ambiguous
  const viaGlobal = new WebAssembly.Module(withCwdCandidates(program({ exportCwd: true, others: [48] })));
  const i2 = new WebAssembly.Instance(viaGlobal);
  assert.equal(setCwd(viaGlobal, i2, "/workspace/app"), true);
  assert.equal(cString(i2.exports.memory, i2.exports.getcwd()), "/workspace/app");
});
