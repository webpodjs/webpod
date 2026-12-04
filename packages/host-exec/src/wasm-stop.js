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
// checks' blocks would shift, are left out). Returns the module's bytes so rewritten (its custom section STOP_MARK says
// so), or null (no loop, an instruction or section this reader does not know, a dynamic library: the module as it is).
import { leb, skip, skipLeb, uleb } from "./wasm-gc.js";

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
  const STOP = uleb(STOP_FN);
  let [n, p] = leb(b, code[1]);
  if (n !== typeOf.length) return null;
  const bodies = [Uint8Array.from(uleb(n + 1))];
  let loops = 0;
  for (let i = 0; i < n; i++) {
    let size; [size, p] = leb(b, p);
    const end = p + size;
    let q = p, groups, nLocals = paramsOf[typeOf[i]] ?? 0;
    [groups, q] = leb(b, q);
    const groupsAt = q;
    for (let g = 0; g < groups; g++) { const [c, q1] = leb(b, q); nLocals += c; q = skipType(b, q1); }
    const localsEnd = q;
    // The counter: a local of its own (its last), every at its entry. Each loop's header:
    // local.get C, i32.const 1, i32.sub, local.tee C, i32.eqz, if (i32.const every, local.set C, call stop)
    const L = uleb(nLocals);
    const check = Uint8Array.of(0x20, ...L, 0x41, 0x01, 0x6b, 0x22, ...L, 0x45, 0x04, 0x40, 0x41, ...sleb(every), 0x21, ...L, 0x10, ...STOP, 0x0b);
    const parts = [];
    let from = localsEnd, here = 0;
    while (q < end) {
      const op = b[q], next = skip(b, q);
      if (next < 0 || next > end) return null;
      if (op === 0x10 || op === 0x12 || op === 0xd2) {
        const [idx] = leb(b, q + 1);
        if (idx >= nF) { parts.push(b.subarray(from, q), Uint8Array.of(op, ...uleb(idx + 1))); from = next; }
      } else if (op === 0x03) { parts.push(b.subarray(from, next), check); from = next; loops++; here++; }
      q = next;
    }
    parts.push(b.subarray(from, end));
    if (here) parts.unshift(Uint8Array.from(uleb(groups + 1)), b.subarray(groupsAt, localsEnd), Uint8Array.of(0x01, 0x7f, 0x41, ...sleb(every), 0x21, ...L));
    else parts.unshift(b.subarray(p, localsEnd));
    bodies.push(Uint8Array.from(uleb(parts.reduce((s, x) => s + x.length, 0))));
    append(bodies, parts);
    p = end;
  }
  if (!loops) return null;
  // stop: no locals; call poll, if (unreachable)
  const stopBody = Uint8Array.of(0x00, 0x10, ...uleb(POLL_FN), 0x04, 0x40, 0x00, 0x0b, 0x0b);
  bodies.push(Uint8Array.from(uleb(stopBody.length)), stopBody);
  // ---- the module again, section by section ----
  const out = [b.subarray(0, 8)];
  const pollImport = Uint8Array.from([...str(POLL[0]), ...str(POLL[1]), 0x00, ...uleb(i32Type)]);
  const ORDER = [1, 2, 3, 4, 5, 13, 6, 7, 8, 9, 12, 10, 11];
  const rank = (id) => ORDER.indexOf(id);
  const wrote = new Set();
  // (the type and import sections before a later one, when the module has none)
  const before = (id) => {
    if (!wrote.has(1) && rank(id) > rank(1)) { out.push(...section(1, [Uint8Array.from(uleb(newTypes.length)), ...newTypes])); wrote.add(1); }
    if (!wrote.has(2) && rank(id) > rank(2)) { out.push(...section(2, [Uint8Array.of(1), pollImport])); wrote.add(2); }
  };
  for (const s of sections) {
    const [id, start, end, at] = s;
    if (id === 0) {
      if (name(s) === "name") { const nm = names(b, s, fn); if (nm) out.push(nm); }
      else out.push(b.subarray(at, end));
      continue;
    }
    before(id);
    wrote.add(id);
    const rest = leb(b, start)[1];
    if (id === 1) out.push(...section(1, [Uint8Array.from(uleb(nTypes + newTypes.length)), b.subarray(rest, end), ...newTypes]));
    else if (id === 2) out.push(...section(2, [Uint8Array.from(uleb(nImports + 1)), b.subarray(rest, end), pollImport]));
    else if (id === 3) out.push(...section(3, [Uint8Array.from(uleb(typeOf.length + 1)), b.subarray(rest, end), Uint8Array.from(uleb(voidType))]));
    else if (id === 6) {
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
      append(out, section(6, items));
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
      append(out, section(7, items));
    } else if (id === 8) out.push(...section(8, [Uint8Array.from(uleb(fn(leb(b, start)[0])))]));
    else if (id === 9) {
      const el = elements(b, start, end, fn, constExpr);
      if (!el) return null;
      append(out, section(9, el));
    } else if (id === 10) append(out, section(10, bodies));
    else out.push(b.subarray(at, end));
  }
  before(99);
  const mark = new TextEncoder().encode(STOP_MARK);
  out.push(...section(0, [Uint8Array.from(uleb(mark.length)), mark]));
  return concat(out);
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
  p += l;
  const end = s[2];
  const subs = [];
  while (p < end) {
    const id = b[p];
    const [size, q] = leb(b, p + 1);
    const sEnd = q + size;
    if (id === 1 || id === 2) {
      let [m, r] = leb(b, q);
      const o = [...uleb(m)];
      for (let i = 0; i < m; i++) {
        const [idx, r1] = leb(b, r);
        let r2;
        if (id === 1) { const [nl, r3] = leb(b, r1); r2 = r3 + nl; }
        else { let [c, r3] = leb(b, r1); r2 = r3; for (let j = 0; j < c; j++) { const [, r4] = leb(b, r2); const [nl, r5] = leb(b, r4); r2 = r5 + nl; } }
        o.push(...uleb(fn(idx)), ...b.subarray(r1, r2));
        r = r2;
      }
      if (r !== sEnd) return null;
      subs.push(Uint8Array.of(id, ...uleb(o.length)), Uint8Array.from(o));
    } else if (id !== 3) subs.push(b.subarray(p, sEnd));
    p = sEnd;
  }
  const nm = new TextEncoder().encode("name");
  return concat(section(0, [Uint8Array.from(uleb(nm.length)), nm, ...subs]));
}
