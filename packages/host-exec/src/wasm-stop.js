// WebKit: Worker.terminate() does not stop a Worker whose wasm loops without returning to JavaScript (Safari,
// iOS, WPE; probe), nor one whose loop calls an import that returns: JavaScriptCore ends a terminated Worker's
// wasm only once it throws or returns to its event loop. A killed tool that computes (jq, rg, sqlite, CPython) went on
// using a core until the page closed. stopLoops(bytes) rewrites such a module so that each call of a function with
// loops counts its loops' iterations down in a local of its own, and calls a function it adds, stop (() -> ()), every
// POLL_EVERY of them: stop calls an import, webpod.poll (() -> i32), the runner's, which says whether the program's
// stop word is set (wasi-worker.js), and traps then (unreachable, which no catch of the program's takes), which
// ends the program. A computation spread over calls each of whose loops turn fewer times (recursion, nested loops in
// functions of their own, each under POLL_EVERY a call) polls later or not at all, as one without loops: a counter of
// the instance's (a global) polls after so many iterations whatever loops, but cost sqlite more in WebKit (8 to 15 %
// against 5 to 10: a global's stores in its loops), and the trap in the loop rather than in stop 4 % more. The new
// import shifts the defined functions' indices by one: calls, ref.func, the element and export sections, global
// initializers, the start function and the name section's function and local names follow (its label names, which the
// checks' blocks would shift, are left out; a call's index in the bytes it had, where it fits: wasi-sdk's are padded).
// Returns the module's bytes so rewritten (its custom section STOP_MARK says so; about 2 % more of them: the checks),
// or null (no loop, an instruction or section this reader does not know, a table with an initializer, a dynamic
// library: the module as it is). In one pass into one buffer: 0.3 s for 58 MB in WebKit (12 MB: 70 ms).
import { KIND, leb, skip, skipLeb, uleb } from "./wasm-gc.js";

export const STOP_MARK = "webpod.stop-poll";
export const POLL_EVERY = 4096;
const POLL = ["webpod", "poll"];

const sleb = (n) => { const o = []; for (;;) { const x = n & 0x7f; n >>= 7; if ((n === 0 && !(x & 0x40)) || (n === -1 && x & 0x40)) { o.push(x); return o; } o.push(x | 0x80); } };
const str = (s) => { const b = new TextEncoder().encode(s); return [...uleb(b.length), ...b]; };
const section = (id, body) => [Uint8Array.of(id, ...uleb(body.reduce((n, x) => n + x.length, 0)))].concat(body);
// (many parts: no spread into a call's arguments, which engines limit)
const append = (to, xs) => { for (const x of xs) to.push(x); };
const concat = (parts) => { const out = new Uint8Array(parts.reduce((n, x) => n + x.length, 0)); let o = 0; for (const x of parts) { out.set(x, o); o += x.length; } return out; };
// (a value type: one byte, or a reference type's 0x63 / 0x64 and its heap type)
const skipType = (b, p) => (b[p] === 0x63 || b[p] === 0x64 ? skipLeb(b, p + 1) : p + 1);
const I32_TYPE = Uint8Array.of(0x60, 0x00, 0x01, 0x7f), VOID_TYPE = Uint8Array.of(0x60, 0x00, 0x00);
// wasm-gc.js's KIND with this reader's own: 6 a call (call, return_call, ref.func), 7 a loop
const STEP = KIND.slice();
STEP[0x10] = STEP[0x12] = STEP[0xd2] = 6;
STEP[0x03] = 7;
// (a u32 LEB at p: its value, its end in RP)
let RP = 0;
const readU = (b, p) => { let r = 0, s = 0, x; do { x = b[p++]; if (s < 35) r |= (x & 0x7f) << s; s += 7; } while (x & 0x80); RP = p; return r >>> 0; };
// A growing buffer: bytes copied in (small ranges byte by byte), u32 LEBs.
function writer(size) {
  const w = {
    buf: new Uint8Array(size + (size >> 3) + 64), o: 0,
    room(n) { if (w.o + n > w.buf.length) { const g = new Uint8Array(Math.max(w.buf.length * 2, w.o + n)); g.set(w.buf.subarray(0, w.o)); w.buf = g; } },
    copy(b, from, to) {
      const n = to - from;
      if (w.o + n > w.buf.length) w.room(n);
      const buf = w.buf;
      let o = w.o;
      if (n > 32) { buf.set(b.subarray(from, to), o); o += n; }
      else for (let i = from; i < to; i++) buf[o++] = b[i];
      w.o = o;
    },
    byte(x) { if (w.o + 1 > w.buf.length) w.room(1); w.buf[w.o++] = x; },
    bytes(xs) {
      if (w.o + xs.length > w.buf.length) w.room(xs.length);
      const buf = w.buf;
      let o = w.o;
      for (let i = 0; i < xs.length; i++) buf[o++] = xs[i];
      w.o = o;
    },
    u(n) {
      if (w.o + 5 > w.buf.length) w.room(5);
      const buf = w.buf;
      let o = w.o;
      do { let x = n & 0x7f; n >>>= 7; if (n) x |= 0x80; buf[o++] = x; } while (n);
      w.o = o;
    },
  };
  return w;
}

export function stopLoops(bytes, every = POLL_EVERY) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (b.length < 8 || b[0] !== 0 || b[1] !== 0x61 || b[2] !== 0x73 || b[3] !== 0x6d) return null;
  // Sections: [id, start of payload, end, start of the section].
  const sections = [];
  for (let p = 8; p < b.length;) { const id = b[p]; const [n, q] = leb(b, p + 1); sections.push([id, q, q + n, p]); p = q + n; }
  const sec = (id) => sections.find((s) => s[0] === id);
  const td = new TextDecoder();
  const name = (s) => { if (s[0] !== 0) return null; const [l, q] = leb(b, s[1]); return td.decode(b.subarray(q, q + l)); };
  if (sections.some((s) => { const n = name(s); return n === STOP_MARK || n === "dylink" || n === "dylink.0"; })) return null;
  const code = sec(10), funcs = sec(3);
  if (!code || !funcs) return null;
  // ---- types: () -> i32 (the poll's) and () -> () (stop's), appended when there are none ----
  const types = sec(1);
  let nTypes = 0, i32Type = -1, voidType = -1;
  const paramsOf = [];
  if (types) {
    let p; [nTypes, p] = leb(b, types[1]);
    for (let i = 0; i < nTypes; i++) {
      if (b[p] !== 0x60) return null; // (a recursive or sub type: not this reader's)
      let [np, q] = leb(b, p + 1);
      paramsOf.push(np);
      for (let j = 0; j < np; j++) q = skipType(b, q);
      let nr; [nr, q] = leb(b, q);
      if (np === 0 && nr === 1 && b[q] === 0x7f && i32Type < 0) i32Type = i;
      if (np === 0 && nr === 0 && voidType < 0) voidType = i;
      for (let j = 0; j < nr; j++) q = skipType(b, q);
      p = q;
    }
  }
  const newTypes = [];
  if (i32Type < 0) { i32Type = nTypes + newTypes.length; newTypes.push(I32_TYPE); }
  if (voidType < 0) { voidType = nTypes + newTypes.length; newTypes.push(VOID_TYPE); }
  // ---- imports: their functions and globals; the poll appended, the last imported function ----
  const imp = sec(2);
  let nImports = 0, nF = 0;
  if (imp) {
    let p; [nImports, p] = leb(b, imp[1]);
    const skipStr = () => { const [l, q] = leb(b, p); p = q + l; };
    const limits = () => { const [f, q] = leb(b, p); p = skipLeb(b, q); if (f & 1) p = skipLeb(b, p); };
    for (let i = 0; i < nImports; i++) {
      skipStr(); skipStr();
      const kind = b[p++];
      if (kind === 0) { nF++; p = skipLeb(b, p); }
      else if (kind === 1) { p = skipType(b, p); limits(); }
      else if (kind === 2) limits();
      else if (kind === 3) p = skipType(b, p) + 1;
      else if (kind === 4) p = skipLeb(b, p + 1);
      else return null;
    }
  }
  const POLL_FN = nF; // the new import's index; defined functions from nF on move up one
  const fn = (i) => (i >= nF ? i + 1 : i);
  // the defined functions' types; stop, the last of them
  const typeOf = [];
  { let [k, q] = leb(b, funcs[1]); for (let i = 0; i < k; i++) { let t; [t, q] = leb(b, q); typeOf.push(t); } }
  const STOP_FN = nF + 1 + typeOf.length;
  // A constant expression with its ref.func indices moved (to its end, 0x0b); null for one not known.
  const constExpr = (p) => {
    const out = [];
    for (;;) {
      const op = b[p];
      if (op === 0x0b) { out.push(0x0b); return [out, p + 1]; }
      const q = skip(b, p);
      if (q < 0) return null;
      if (op === 0xd2) { const [i] = leb(b, p + 1); out.push(0xd2, ...uleb(fn(i))); }
      else out.push(...b.subarray(p, q));
      p = q;
    }
  };
  // ---- the code: each loop's check, the calls' and ref.func's indices ----
  // Written into the module's buffer as it is read (a 60 MB module has millions of instructions: no array a call or a
  // loop). false: a body this reader does not follow, or no loop.
  const STOP = uleb(STOP_FN), EVERY = sleb(every);
  const rewriteCode = (w) => {
    let n = readU(b, code[1]), p = RP;
    if (n !== typeOf.length) return false;
    w.u(n + 1);
    let loops = 0;
    for (let i = 0; i < n; i++) {
      const size = readU(b, p);
      p = RP;
      const end = p + size;
      let q = p, nLocals = paramsOf[typeOf[i]] ?? 0;
      const groups = readU(b, q);
      q = RP;
      const groupsAt = q;
      for (let g = 0; g < groups; g++) { nLocals += readU(b, q); q = skipType(b, RP); }
      const localsEnd = q;
      // The counter: a local of its own (its last), every at its entry. Each loop's header:
      // local.get C, i32.const 1, i32.sub, local.tee C, i32.eqz, if (i32.const every, local.set C, call stop)
      const L = uleb(nLocals);
      const check = [0x20, ...L, 0x41, 0x01, 0x6b, 0x22, ...L, 0x45, 0x04, 0x40, 0x41, ...EVERY, 0x21, ...L, 0x10, ...STOP, 0x0b];
      // (room for the body's size and its locals, which come once its instructions are written: a loop's counter)
      const head = w.o, most = 5 + 5 + (localsEnd - groupsAt) + 2 + 1 + EVERY.length + 1 + L.length;
      w.room(most);
      w.o += most;
      const at = w.o;
      const here = body(b, w, localsEnd, end, nF, check);
      if (here < 0) return false;
      loops += here;
      const locals = here ? [...uleb(groups + 1), ...b.subarray(groupsAt, localsEnd), 0x01, 0x7f, 0x41, ...EVERY, 0x21, ...L] : [...b.subarray(p, localsEnd)];
      const len = w.o - at, sized = [...uleb(locals.length + len), ...locals];
      w.buf.set(sized, head);
      w.buf.copyWithin(head + sized.length, at, w.o);
      w.o = head + sized.length + len;
      p = end;
    }
    // stop: no locals; call poll, if (unreachable)
    const stopBody = [0x00, 0x10, ...uleb(POLL_FN), 0x04, 0x40, 0x00, 0x0b, 0x0b];
    w.u(stopBody.length);
    w.bytes(stopBody);
    return loops > 0;
  };
  // ---- the module again, section by section, into one buffer ----
  const W = writer(b.length);
  const emit = (x) => { if (x instanceof Uint8Array) { W.room(x.length); W.buf.set(x, W.o); W.o += x.length; } else W.bytes(x); };
  const emitAll = (xs) => { for (const x of xs) emit(x); };
  emit(b.subarray(0, 8));
  const pollImport = Uint8Array.from([...str(POLL[0]), ...str(POLL[1]), 0x00, ...uleb(i32Type)]);
  const ORDER = [1, 2, 3, 4, 5, 13, 6, 7, 8, 9, 12, 10, 11];
  const rank = (id) => ORDER.indexOf(id);
  const wrote = new Set();
  // (the type and import sections before a later one, when the module has none)
  const before = (id) => {
    if (!wrote.has(1) && rank(id) > rank(1)) { emitAll(section(1, [Uint8Array.from(uleb(newTypes.length)), ...newTypes])); wrote.add(1); }
    if (!wrote.has(2) && rank(id) > rank(2)) { emitAll(section(2, [Uint8Array.of(1), pollImport])); wrote.add(2); }
  };
  for (const s of sections) {
    const [id, start, end, at] = s;
    if (id === 0) {
      if (name(s) === "name") { const nm = names(b, s, fn); if (nm) emit(nm); }
      else emit(b.subarray(at, end));
      continue;
    }
    before(id);
    wrote.add(id);
    const rest = leb(b, start)[1];
    if (id === 1) emitAll(section(1, [Uint8Array.from(uleb(nTypes + newTypes.length)), b.subarray(rest, end), ...newTypes]));
    else if (id === 2) emitAll(section(2, [Uint8Array.from(uleb(nImports + 1)), b.subarray(rest, end), pollImport]));
    else if (id === 3) emitAll(section(3, [Uint8Array.from(uleb(typeOf.length + 1)), b.subarray(rest, end), Uint8Array.from(uleb(voidType))]));
    else if (id === 4) {
      // (a table with an initializer, 0x40 0x00: its ref.func not followed)
      let [k, q] = leb(b, start);
      for (let t = 0; t < k; t++) {
        if (b[q] === 0x40) return null;
        q = skipType(b, q);
        const [f, q1] = leb(b, q);
        q = skipLeb(b, q1);
        if (f & 1) q = skipLeb(b, q);
      }
      emit(b.subarray(at, end));
    } else if (id === 6) {
      // (their init expressions' ref.func too)
      let [k, q] = leb(b, start);
      const items = [Uint8Array.from(uleb(k))];
      for (let g = 0; g < k; g++) {
        const t0 = q;
        q = skipType(b, q) + 1; // (and its mutability)
        const e = constExpr(q);
        if (!e) return null;
        items.push(b.subarray(t0, q), Uint8Array.from(e[0]));
        q = e[1];
      }
      emitAll(section(6, items));
    } else if (id === 7) {
      let [k, q] = leb(b, start);
      const items = [Uint8Array.from(uleb(k))];
      for (let e = 0; e < k; e++) {
        const [l, q1] = leb(b, q);
        const kind = b[q1 + l];
        const [idx, q2] = leb(b, q1 + l + 1);
        items.push(b.subarray(q, q1 + l + 1), Uint8Array.from(uleb(kind === 0 ? fn(idx) : idx)));
        q = q2;
      }
      emitAll(section(7, items));
    } else if (id === 8) emitAll(section(8, [Uint8Array.from(uleb(fn(leb(b, start)[0])))]));
    else if (id === 9) {
      const el = elements(b, start, end, fn, constExpr);
      if (!el) return null;
      emitAll(section(9, el));
    } else if (id === 10) {
      // (its size once it is written: 5 bytes, a LEB as long as its u32 may be)
      W.byte(10);
      const sizeAt = W.o;
      W.room(5);
      W.o += 5;
      if (!rewriteCode(W)) return null;
      let size = W.o - sizeAt - 5;
      for (let j = 0; j < 5; j++, size >>>= 7) W.buf[sizeAt + j] = (size & 0x7f) | (j < 4 ? 0x80 : 0);
    } else emit(b.subarray(at, end));
  }
  before(99);
  const mark = new TextEncoder().encode(STOP_MARK);
  emitAll(section(0, [Uint8Array.from(uleb(mark.length)), mark]));
  return W.buf.subarray(0, W.o);
}

// A function's instructions from q to end into w, each loop's header with check after it, the defined functions'
// indices (calls, return_call, ref.func) one up: the number of loops, or -1 for an instruction this reader does not
// know. A call's index moves up in the bytes it had (a LEB padded as long: most are, or have room), patched once the
// range it is in is copied (flush); one that needs more bytes ends that range. (A function of its own, not a closure:
// JITs take its loop at its fastest sooner.)
let patches = new Int32Array(3 * 1024);
function body(b, w, q, end, nF, check) {
  let from = q, here = 0, np = 0;
  const flush = (to) => {
    const base = w.o - from;
    w.copy(b, from, to);
    for (let j = 0; j < np; j += 3) {
      let v = patches[j + 1], at = base + patches[j];
      for (let len = patches[j + 2]; len > 1; len--, v >>>= 7) w.buf[at++] = (v & 0x7f) | 0x80;
      w.buf[at] = v & 0x7f;
    }
    np = 0;
  };
  while (q < end) {
    // (skip's, its commonest kinds here: STEP)
    const op = b[q], k = STEP[op];
    if (k === 0) { q++; continue; }
    if (k === 1) { q++; while (b[q++] & 0x80); continue; }
    if (k === 6) {
      // call, return_call, ref.func: a defined function's index moves up one
      const idx = readU(b, q + 1), next = RP;
      if (idx >= nF) {
        const len = next - q - 1, v = idx + 1;
        if (len >= 5 || v < 1 << (7 * len)) {
          if (np + 3 > patches.length) { const g = new Int32Array(patches.length * 2); g.set(patches); patches = g; }
          patches[np] = q + 1; patches[np + 1] = v; patches[np + 2] = len;
          np += 3;
        } else { flush(q); w.byte(op); w.u(v); from = next; }
      }
      q = next;
      continue;
    }
    const next = skip(b, q);
    if (next < 0 || next > end) return -1;
    if (k === 7) { flush(next); w.bytes(check); from = next; here++; }
    q = next;
  }
  if (q !== end) return -1;
  flush(end);
  return here;
}

// The element section's segments with their function indices moved (fn), or null.
function elements(b, start, end, fn, constExpr) {
  let [k, q] = leb(b, start);
  const items = [Uint8Array.from(uleb(k))];
  const idxVec = () => {
    let [m, r] = leb(b, q);
    const o = [...uleb(m)];
    for (let i = 0; i < m; i++) { const [x, r2] = leb(b, r); o.push(...uleb(fn(x))); r = r2; }
    q = r;
    return Uint8Array.from(o);
  };
  const exprVec = () => {
    let [m, r] = leb(b, q);
    const o = [...uleb(m)];
    for (let i = 0; i < m; i++) { const e = constExpr(r); if (!e) return null; o.push(...e[0]); r = e[1]; }
    q = r;
    return Uint8Array.from(o);
  };
  const expr = () => { const e = constExpr(q); if (!e) return null; q = e[1]; return Uint8Array.from(e[0]); };
  const raw = (to) => { const x = b.subarray(q, to); q = to; return x; };
  for (let s = 0; s < k; s++) {
    const [flags, q1] = leb(b, q);
    const parts = [raw(q1)];
    // flags: bit 0 passive or declarative, bit 1 a table index (active) or declarative, bit 2 expressions
    if (flags > 7) return null;
    if (!(flags & 1) && flags & 2) parts.push(raw(skipLeb(b, q)));
    if (!(flags & 1)) { const e = expr(); if (!e) return null; parts.push(e); }
    if (flags & 3) parts.push(raw(flags & 4 ? skipType(b, q) : q + 1));
    const v = flags & 4 ? exprVec() : idxVec();
    if (!v) return null;
    parts.push(v);
    append(items, parts);
  }
  return q === end ? items : null;
}

// The name section with its function names (subsection 1) and locals' (2) moved (fn); its label names (3) left out,
// the rest as it was. null (the section left out) for one this reader does not follow.
function names(b, s, fn) {
  let [l, p] = leb(b, s[1]);
  const w = writer(s[2] - s[1]);
  w.copy(b, s[1], p + l);
  p += l;
  const end = s[2];
  while (p < end) {
    const id = b[p];
    const size = readU(b, p + 1), q = RP, sEnd = q + size;
    if (id === 1 || id === 2) {
      // (its size once it is written)
      w.byte(id);
      const head = w.o;
      w.room(5);
      w.o += 5;
      const at = w.o;
      const m = readU(b, q);
      let r = RP;
      w.u(m);
      for (let i = 0; i < m; i++) {
        const idx = readU(b, r), r1 = RP;
        let r2;
        if (id === 1) { const nl = readU(b, r1); r2 = RP + nl; }
        else { const c = readU(b, r1); r2 = RP; for (let j = 0; j < c; j++) { readU(b, r2); const nl = readU(b, RP); r2 = RP + nl; } }
        w.u(fn(idx));
        w.copy(b, r1, r2);
        r = r2;
      }
      if (r !== sEnd) return null;
      const len = w.o - at, L = uleb(len);
      w.buf.set(L, head);
      w.buf.copyWithin(head + L.length, at, w.o);
      w.o = head + L.length + len;
    } else if (id !== 3) w.copy(b, p, sEnd);
    p = sEnd;
  }
  return concat(section(0, [w.buf.subarray(0, w.o)]));
}
