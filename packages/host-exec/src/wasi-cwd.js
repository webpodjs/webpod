// The current directory of a wasm32-wasip1 program's wasi-libc. WASI preview 1 has no current directory: wasi-libc
// keeps one of its own (__wasilibc_cwd, a char * that getcwd returns and relative paths are made absolute against),
// which starts at "/" and changes only with the program's chdir. A napi-rs addon's wasm build (rolldown's) then sees
// "/" as std::env::current_dir(), not the process's directory: rolldown keyed a Vite manifest's entries relative to "/".
// No symbol of it is exported, and the builds have no name section. So at compile time cwdCandidates notes the
// addresses its getcwd could read the pointer from: each `i32.const 0; i32.load offset=X` (a global's address) in a
// function that also has wasi's ERANGE (68), getcwd's error for a buffer too small; in a custom section CWD_MARK of the
// bytes, so that a Module shared by the page's processes carries them. After the instance's _initialize, setCwd takes
// the one candidate whose word points at the C string "/" (none or more than one: nothing changes) and points it at a
// copy of the process's directory, malloc'd by the instance (its malloc export). A module that exports chdir, or
// __wasilibc_cwd (its address, a global), is set through that instead. Whatever is not found for sure (no candidate,
// two, no malloc) changes nothing: the program starts in "/", as before.
import { leb, skip, skipLeb, uleb } from "./wasm-gc.js";

export const CWD_MARK = "webpod.wasi-cwd";
const ERANGE = 68;

/** The bytes with CWD_MARK appended (the candidates, u32 LEBs), or as they are when there are none or a section is not read. */
export function withCwdCandidates(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (b.length < 8 || b[0] !== 0 || b[1] !== 0x61 || b[2] !== 0x73 || b[3] !== 0x6d) return bytes;
  let code = null;
  for (let p = 8; p < b.length; ) {
    const id = b[p];
    const [n, q] = leb(b, p + 1);
    if (id === 10) code = [q, q + n];
    if (id === 0 && name(b, q) === CWD_MARK) return bytes;
    p = q + n;
  }
  if (!code) return bytes;
  const found = new Set();
  let [count, p] = leb(b, code[0]);
  for (let f = 0; f < count; f++) {
    const [size, q] = leb(b, p);
    const end = q + size;
    p = end;
    let [locals, i] = leb(b, q);
    for (let l = 0; l < locals; l++) {
      i = skipLeb(b, i);
      // a value type: one byte, or a reference type with its heap type (0x63 / 0x64)
      i = b[i] === 0x63 || b[i] === 0x64 ? skipLeb(b, i + 1) : i + 1;
    }
    const loads = [];
    let erange = false, zero = false;
    while (i < end) {
      const op = b[i];
      if (op === 0x41) {
        const [v, j] = sleb32(b, i + 1);
        if (v === ERANGE) erange = true;
        zero = v === 0;
        i = j;
        continue;
      }
      if (op === 0x28 && zero && b[i + 1] === 0x02) loads.push(leb(b, i + 2)[0]);
      zero = false;
      const j = skip(b, i);
      // an instruction this reader does not know: the module as it is
      if (j < 0) return bytes;
      i = j;
    }
    if (erange) for (const x of loads) if (x % 4 === 0) found.add(x);
  }
  if (!found.size) return bytes;
  const mark = new TextEncoder().encode(CWD_MARK);
  const body = [...uleb(mark.length), ...mark, ...uleb(found.size), ...[...found].flatMap(uleb)];
  const out = new Uint8Array(b.length + 1 + uleb(body.length).length + body.length);
  out.set(b);
  out.set([0x00, ...uleb(body.length), ...body], b.length);
  return out;
}

/**
 * Points the instance's wasi-libc current directory at cwd (an absolute path), from module's CWD_MARK, once its
 * _initialize ran; whether it did.
 */
export function setCwd(module, instance, cwd) {
  if (typeof cwd !== "string" || !cwd.startsWith("/") || cwd === "/") return false;
  const { memory, malloc, free, chdir, __wasilibc_cwd: exported } = instance?.exports ?? {};
  if (!(memory instanceof WebAssembly.Memory) || typeof malloc !== "function") return false;
  const path = new TextEncoder().encode(cwd);
  const copy = () => {
    const ptr = malloc(path.length + 1) >>> 0;
    if (!ptr) return 0;
    const u8 = new Uint8Array(memory.buffer);
    u8.set(path, ptr);
    u8[ptr + path.length] = 0;
    return ptr;
  };
  // wasi-libc's own chdir, when the module exports it (it checks the directory and copies the path).
  if (typeof chdir === "function") {
    const ptr = copy();
    if (!ptr) return false;
    try { return chdir(ptr) === 0; } finally { if (typeof free === "function") free(ptr); }
  }
  const isSlash = (x) => {
    const u8 = new Uint8Array(memory.buffer);
    if (x + 4 > u8.length) return false;
    const v = new DataView(memory.buffer).getUint32(x, true);
    return v + 1 < u8.length && u8[v] === 0x2f && u8[v + 1] === 0;
  };
  let at = -1;
  if (exported instanceof WebAssembly.Global) {
    // its address, exported: still "/" (the program has not moved), else as it is
    if (!isSlash(exported.value >>> 0)) return false;
    at = exported.value >>> 0;
  } else {
    const marks = module instanceof WebAssembly.Module ? WebAssembly.Module.customSections(module, CWD_MARK) : [];
    if (!marks.length) return false;
    const m = new Uint8Array(marks[0]);
    let [n, p] = leb(m, 0);
    for (let i = 0; i < n; i++) {
      let x;
      [x, p] = leb(m, p);
      if (!isSlash(x)) continue;
      // two pointers to "/": not knowing which, none
      if (at >= 0) return false;
      at = x;
    }
    if (at < 0) return false;
  }
  const ptr = copy();
  if (!ptr) return false;
  new DataView(memory.buffer).setUint32(at, ptr, true);
  return true;
}

function name(b, p) {
  const [l, q] = leb(b, p);
  return new TextDecoder().decode(b.subarray(q, q + l));
}

function sleb32(b, p) {
  let r = 0, s = 0, x;
  do { x = b[p++]; if (s < 32) r |= (x & 0x7f) << s; s += 7; } while (x & 0x80);
  if (s < 32 && x & 0x40) r |= -1 << s;
  return [r, p];
}
